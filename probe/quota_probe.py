#!/usr/bin/env python3
"""飞牛 NAS 额度探针（仅使用 Python 3 标准库）。

读取本机 New API 的 sqlite DB 中的 OpenCode 渠道 Key，请求官方用量接口，
并把契约 JSON 推送给局域网主电脑的 PhoneBox。

同时支持机场流量查询：从手动配置或 OpenClash 克隆体读取订阅地址，
通过 subscription-userinfo 响应头获取已用/总量/到期，推送到 PhoneBox。

安全约束：Key 只随 Authorization 头发送给 usage_url 对应的官方接口，
不打印、不写日志、不写入推送内容。
订阅地址（含令牌）只在内存中使用，不打印、不写日志、不写入推送内容。
"""

import argparse
import datetime
import json
import logging
import os
import re
import signal
import sqlite3
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

BROWSER_UA = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
)

DEFAULT_CONFIG_PATH = str(Path(__file__).resolve().parent / "config.json")

DEFAULTS = {
    "db_path": "/path/to/new-api/data/one-api.db",
    "channel_id": None,
    "channel_match": "opencode",
    "token_name_like": "MUSE%",
    "quota_per_usd": 500000,
    "usage_url": "https://opencode.ai/zen/go/v1/usage",
    "proxy_url": None,
    "phonebox_url": "https://<phonebox-host>:8766",
    "webhook_key": "",
    "interval_s": 60,
    "timeout_s": 15,
    "airports_enabled": True,
    "airports_interval_s": 600,
    "airports_openclash_container": "openwrt-clone",
    "airports_subscriptions": [],
}

QUOTA_PUSH_KEY = "pbon-ai-status.quota"
QUOTA_PUSH_TTL = 600
AIRPORTS_PUSH_KEY = "pbon-ai-status.airports"
AIRPORTS_PUSH_TTL = 1800
DEFAULT_SUB_UA = "clash-verge/v2.4.5"

# 允许从 OpenClash 中取用的订阅段（小写），以及显示名映射与顺序
OPENCLASH_ALLOWED = ["toconect", "ikuuu"]
OPENCLASH_DISPLAY = {"toconect": "ToConect", "ikuuu": "iKuuu"}

log = logging.getLogger("quota_probe")

_running = True


def _setup_logging():
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(
        logging.Formatter("%(asctime)s %(levelname)s %(message)s", "%Y-%m-%d %H:%M:%S")
    )
    log.setLevel(logging.INFO)
    log.handlers[:] = [handler]


def load_config(path):
    cfg = dict(DEFAULTS)
    p = Path(path)
    if not p.exists():
        raise FileNotFoundError(f"配置文件不存在: {path}")
    with p.open("r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError("配置文件顶层必须是 JSON 对象")
    for k, v in data.items():
        cfg[k] = v
    return cfg


def _normalize_key(raw):
    if raw is None:
        return None
    if isinstance(raw, (bytes, bytearray)):
        try:
            raw = raw.decode("utf-8")
        except Exception:
            return None
    if not isinstance(raw, str):
        return None
    s = raw.strip()
    if not s:
        return None
    # New API 渠道 key 可能多行存多个，取第一个非空行
    for line in s.splitlines():
        line = line.strip()
        if line:
            return line
    return None


def read_channel_key(cfg):
    db_path = cfg["db_path"]
    if not os.path.exists(db_path):
        raise RuntimeError(f"数据库文件不存在: {db_path}")

    # 只读方式打开（URI mode=ro）
    uri = "file:" + urllib.parse.quote(os.path.abspath(db_path)) + "?mode=ro"
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=10)
    except sqlite3.Error as e:
        raise RuntimeError(f"无法只读打开数据库: {e}")

    try:
        cur = conn.cursor()
        # 检查 channels 表及所需列
        cur.execute("PRAGMA table_info(channels)")
        cols = {row[1] for row in cur.fetchall()}
        if not cols:
            raise RuntimeError("数据库缺少 channels 表")
        for need in ("id", "name", "key", "base_url"):
            if need not in cols:
                raise RuntimeError(f"channels 表缺少列: {need}")

        channel_id = cfg.get("channel_id")
        match = str(cfg.get("channel_match") or "").strip().lower()

        if channel_id is not None and str(channel_id).strip() != "":
            try:
                cid = int(channel_id)
            except (TypeError, ValueError):
                raise RuntimeError(f"channel_id 不是有效整数: {channel_id!r}")
            cur.execute("SELECT id, name, key, base_url FROM channels WHERE id = ?", (cid,))
            row = cur.fetchone()
            if row is None:
                raise RuntimeError(f"未找到 id={cid} 的渠道")
        else:
            if not match:
                raise RuntimeError("channel_id 为空且 channel_match 为空，无法定位渠道")
            cur.execute("SELECT id, name, key, base_url FROM channels")
            rows = cur.fetchall()
            row = None
            for r in rows:
                name = (r[1] or "").lower()
                base_url = (r[3] or "").lower()
                if match in name or match in base_url:
                    row = r
                    break
            if row is None:
                raise RuntimeError(f"未找到 name 或 base_url 含 {match!r} 的渠道")

        key = _normalize_key(row[2])
        if not key:
            raise RuntimeError("目标渠道的 key 为空")
        return key
    finally:
        try:
            conn.close()
        except Exception:
            pass


def read_muse_token(cfg):
    pattern = cfg.get("token_name_like") or ""
    if not str(pattern).strip():
        return None
    quotas = cfg.get("quota_per_usd")
    try:
        quotas = float(quotas)
    except (TypeError, ValueError):
        raise RuntimeError(f"quota_per_usd 无效: {quotas!r}")
    if quotas <= 0:
        raise RuntimeError("quota_per_usd 必须大于 0")

    db_path = cfg["db_path"]
    uri = "file:" + urllib.parse.quote(os.path.abspath(db_path)) + "?mode=ro"
    try:
        conn = sqlite3.connect(uri, uri=True, timeout=10)
    except sqlite3.Error:
        # 令牌表读取失败不应影响主流程
        return None
    try:
        cur = conn.cursor()
        cur.execute("PRAGMA table_info(tokens)")
        cols = {row[1] for row in cur.fetchall()}
        if not cols:
            return None
        for need in ("name", "used_quota", "remain_quota", "unlimited_quota"):
            if need not in cols:
                return None

        cur.execute(
            "SELECT used_quota, remain_quota, unlimited_quota FROM tokens "
            "WHERE name LIKE ? ORDER BY id DESC LIMIT 1",
            (pattern,),
        )
        row = cur.fetchone()
        if row is None:
            return None
        used_quota, remain_quota, unlimited = row
        unlimited = bool(unlimited)
        if unlimited:
            return None
        used_quota = float(used_quota or 0)
        remain_quota = float(remain_quota or 0)
        used_usd = round(used_quota / quotas, 6)
        limit_usd = round((used_quota + remain_quota) / quotas, 6)
        return {"usedUsd": used_usd, "limitUsd": limit_usd}
    except sqlite3.Error:
        return None
    finally:
        try:
            conn.close()
        except Exception:
            pass


def _build_opener(cfg, for_request):
    handlers = []
    # 推送走局域网直连，绝不走代理；只有查官方接口才用 proxy_url
    proxy = None if for_request else cfg.get("proxy_url")
    if proxy:
        handlers.append(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
    else:
        # 显式禁用环境变量代理，保证行为可预期
        handlers.append(urllib.request.ProxyHandler({}))
    if for_request:
        # 局域网推送目标通常是自签证书：不校验证书（仅用于内网 PhoneBox）
        ctx = ssl.create_default_context()
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
        handlers.append(urllib.request.HTTPSHandler(context=ctx))
    return urllib.request.build_opener(*handlers)


def _build_airport_opener():
    # 订阅请求直连，不走代理
    return urllib.request.build_opener(urllib.request.ProxyHandler({}))


def _extract_bucket(obj, name):
    if not isinstance(obj, dict):
        return None
    b = obj.get(name)
    if not isinstance(b, dict):
        return None
    try:
        percent = float(b.get("percent"))
    except (TypeError, ValueError):
        return None
    resets_at = b.get("resetsAt")
    status = b.get("status")
    return {
        "percent": percent,
        "resetsAt": resets_at,
        "status": status,
    }


def query_usage(cfg, key):
    url = cfg.get("usage_url")
    if not url:
        raise RuntimeError("usage_url 未配置")
    timeout = float(cfg.get("timeout_s") or 15)

    req = urllib.request.Request(url, method="GET")
    req.add_header("Authorization", "Bearer " + key)
    req.add_header("User-Agent", BROWSER_UA)
    req.add_header("Accept", "application/json")

    opener = _build_opener(cfg, for_request=False)
    try:
        with opener.open(req, timeout=timeout) as resp:
            status = getattr(resp, "status", resp.getcode())
            if status != 200:
                raise RuntimeError(f"HTTP {status}")
            raw = resp.read()
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"HTTP {e.code}")
    except urllib.error.URLError as e:
        reason = getattr(e, "reason", None)
        if isinstance(reason, TimeoutError) or "timed out" in str(reason).lower():
            raise RuntimeError("请求超时")
        raise RuntimeError("网络错误")
    except TimeoutError:
        raise RuntimeError("请求超时")
    except Exception:
        raise RuntimeError("请求失败")

    try:
        data = json.loads(raw.decode("utf-8"))
    except Exception:
        raise RuntimeError("响应不是合法 JSON")
    if not isinstance(data, dict):
        raise RuntimeError("响应结构不正确")

    usage = data.get("usage") if isinstance(data.get("usage"), dict) else data

    rolling = _extract_bucket(usage, "rolling")
    weekly = _extract_bucket(usage, "weekly")
    monthly = _extract_bucket(usage, "monthly")

    if rolling is None or weekly is None or monthly is None:
        raise RuntimeError("响应缺少 rolling/weekly/monthly 或 percent 无效")

    return {"rolling": rolling, "weekly": weekly, "monthly": monthly}


def _now_ms():
    return int(time.time() * 1000)


def make_ok_payload(cfg, usage, muse):
    return {
        "v": 1,
        "ok": True,
        "at": _now_ms(),
        "rolling": usage["rolling"],
        "weekly": usage["weekly"],
        "monthly": usage["monthly"],
        "museToken": muse,
    }


def make_error_payload(reason):
    return {
        "v": 1,
        "ok": False,
        "at": _now_ms(),
        "error": reason,
    }


def push_to_phonebox(cfg, payload, key=QUOTA_PUSH_KEY, ttl=QUOTA_PUSH_TTL):
    base = str(cfg.get("phonebox_url") or "").rstrip("/")
    if not base:
        raise RuntimeError("phonebox_url 未配置")
    url = f"{base}/api/push/{key}?ttl={int(ttl)}"
    timeout = float(cfg.get("timeout_s") or 15)

    body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    req = urllib.request.Request(url, data=body, method="POST")
    req.add_header("Content-Type", "application/json")
    req.add_header("User-Agent", BROWSER_UA)
    webhook_key = cfg.get("webhook_key")
    if isinstance(webhook_key, str) and webhook_key.strip():
        req.add_header("Authorization", "Bearer " + webhook_key.strip())

    opener = _build_opener(cfg, for_request=True)
    try:
        with opener.open(req, timeout=timeout) as resp:
            status = getattr(resp, "status", resp.getcode())
            resp.read()
            if status < 200 or status >= 300:
                raise RuntimeError(f"HTTP {status}")
    except urllib.error.HTTPError as e:
        raise RuntimeError(f"HTTP {e.code}")
    except urllib.error.URLError as e:
        reason = getattr(e, "reason", None)
        if isinstance(reason, TimeoutError) or "timed out" in str(reason).lower():
            raise RuntimeError("推送超时")
        raise RuntimeError("推送网络错误")
    except TimeoutError:
        raise RuntimeError("推送超时")
    except RuntimeError:
        raise
    except Exception:
        raise RuntimeError("推送失败")


# ---------------------------------------------------------------------------
# 机场流量
# ---------------------------------------------------------------------------

def _parse_openclash_uci(text):
    """解析 UCI 文本中的 config_subscribe 段，返回 {name_lower: {name, address, sub_ua}}。"""
    sections = []
    cur = None
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parts = line.split(None, 2)
        if len(parts) >= 2 and parts[0] == "config":
            if parts[1] == "config_subscribe":
                cur = {"name": "", "address": "", "sub_ua": ""}
                sections.append(cur)
            else:
                cur = None
            continue
        if cur is None:
            continue
        if parts[0] == "option" and len(parts) >= 3:
            opt_key = parts[1].strip()
            opt_val = parts[2].strip()
            if opt_val.startswith("'") and opt_val.endswith("'") and len(opt_val) >= 2:
                opt_val = opt_val[1:-1]
            elif opt_val.startswith('"') and opt_val.endswith('"') and len(opt_val) >= 2:
                opt_val = opt_val[1:-1]
            if opt_key in ("name", "address", "sub_ua"):
                cur[opt_key] = opt_val
        elif parts[0] == "list" and len(parts) >= 3:
            # 非订阅段不关心 list；订阅段偶有 list 项，忽略
            pass

    result = {}
    for sec in sections:
        name = (sec.get("name") or "").strip()
        if not name:
            continue
        result[name.lower()] = {
            "name": name,
            "address": (sec.get("address") or "").strip(),
            "sub_ua": (sec.get("sub_ua") or "").strip(),
        }
    return result


def _read_openclash_config(cfg):
    container = str(cfg.get("airports_openclash_container") or "").strip()
    if not container:
        raise RuntimeError("未配置 airports_openclash_container")
    timeout = float(cfg.get("timeout_s") or 15)
    try:
        proc = subprocess.run(
            ["docker", "exec", container, "cat", "/etc/config/openclash"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        raise RuntimeError("读取 OpenClash 配置超时")
    except FileNotFoundError:
        raise RuntimeError("未找到 docker 命令")
    except Exception:
        raise RuntimeError("读取 OpenClash 配置失败")
    if proc.returncode != 0:
        raise RuntimeError(f"docker exec 退出码 {proc.returncode}")
    try:
        return proc.stdout.decode("utf-8", errors="replace")
    except Exception:
        raise RuntimeError("OpenClash 配置解码失败")


def load_airports(cfg):
    """返回机场列表 [{id,name,url,ua}]。url 含令牌，仅在内存使用。"""
    manual = cfg.get("airports_subscriptions")
    if isinstance(manual, list) and manual:
        out = []
        for item in manual:
            if not isinstance(item, dict):
                continue
            aid = str(item.get("id") or "").strip()
            name = str(item.get("name") or aid).strip()
            url = str(item.get("url") or "").strip()
            ua = str(item.get("sub_ua") or "").strip()
            if not aid or not url:
                continue
            out.append({"id": aid, "name": name or aid, "url": url, "ua": ua})
        if out:
            return out

    # 从 OpenClash 克隆体读取
    text = _read_openclash_config(cfg)
    sections = _parse_openclash_uci(text)
    out = []
    for key in OPENCLASH_ALLOWED:
        sec = sections.get(key)
        if not sec:
            continue
        url = sec.get("address") or ""
        if not url:
            continue
        out.append(
            {
                "id": key,
                "name": OPENCLASH_DISPLAY.get(key, sec.get("name") or key),
                "url": url,
                "ua": sec.get("sub_ua") or "",
            }
        )
    return out


def _parse_subscription_header(value):
    """解析 subscription-userinfo 头，返回 dict(key -> int)。无法解析返回 None。"""
    if not value:
        return None
    res = {}
    for part in value.split(";"):
        part = part.strip()
        if not part or "=" not in part:
            continue
        k, v = part.split("=", 1)
        k = k.strip().lower()
        v = v.strip()
        try:
            res[k] = int(float(v))
        except (TypeError, ValueError):
            continue
    return res


def query_airport(cfg, airport):
    """查询单个机场流量。成功返回 {id,name,ok,usedBytes,totalBytes,expire}，失败抛 RuntimeError。"""
    url = airport.get("url")
    if not url:
        raise RuntimeError("缺少订阅地址")
    timeout = float(cfg.get("timeout_s") or 15)
    ua = airport.get("ua") or DEFAULT_SUB_UA

    req = urllib.request.Request(url, method="GET")
    req.add_header("User-Agent", ua)
    req.add_header("Accept", "*/*")

    opener = _build_airport_opener()
    try:
        resp = opener.open(req, timeout=timeout)
    except urllib.error.HTTPError as e:
        try:
            e.close()
        except Exception:
            pass
        raise RuntimeError(f"HTTP {e.code}")
    except urllib.error.URLError as e:
        reason = getattr(e, "reason", None)
        if isinstance(reason, TimeoutError) or "timed out" in str(reason).lower():
            raise RuntimeError("请求超时")
        raise RuntimeError("网络错误")
    except TimeoutError:
        raise RuntimeError("请求超时")
    except Exception:
        raise RuntimeError("请求失败")

    try:
        status = getattr(resp, "status", resp.getcode())
        if status != 200:
            raise RuntimeError(f"HTTP {status}")
        header_val = resp.headers.get("subscription-userinfo")
        if not header_val:
            raise RuntimeError("缺少 subscription-userinfo")
    finally:
        # 只读响应头，立即关闭响应体，不下载全文
        try:
            resp.close()
        except Exception:
            pass

    info = _parse_subscription_header(header_val)
    if not info:
        raise RuntimeError("订阅头无法解析")
    upload = int(info.get("upload", 0) or 0)
    download = int(info.get("download", 0) or 0)
    total = int(info.get("total", 0) or 0)
    expire = info.get("expire")
    if total <= 0:
        raise RuntimeError("total 无效")
    used = upload + download
    return {
        "id": airport["id"],
        "name": airport["name"],
        "ok": True,
        "usedBytes": used,
        "totalBytes": total,
        "expire": expire,
    }


def _fmt_gb(num_bytes):
    try:
        return f"{float(num_bytes) / (1024.0 ** 3):.1f}G"
    except (TypeError, ValueError):
        return "0.0G"


def _fmt_expire_date(expire):
    if expire is None:
        return "未知"
    try:
        ts = float(expire)
    except (TypeError, ValueError):
        return "未知"
    if ts <= 0:
        return "未知"
    if ts > 1e12:
        ts /= 1000.0
    try:
        return datetime.datetime.fromtimestamp(ts).strftime("%Y-%m-%d")
    except Exception:
        return "未知"


def run_airports(cfg, dry_run):
    """执行一轮机场流量查询与推送。返回至少一家成功则为 True。"""
    try:
        airports = load_airports(cfg)
    except Exception as e:
        reason = str(e) or "加载机场失败"
        log.info("本轮机场失败: %s", reason)
        if dry_run:
            print("AIRPORTS ERROR:", reason)
        else:
            payload = {"v": 1, "ok": False, "at": _now_ms(), "airports": []}
            try:
                push_to_phonebox(cfg, payload, key=AIRPORTS_PUSH_KEY, ttl=AIRPORTS_PUSH_TTL)
            except Exception:
                log.info("机场推送失败")
        return False

    if not airports:
        reason = "未找到机场订阅"
        log.info("本轮机场失败: %s", reason)
        if dry_run:
            print("AIRPORTS ERROR:", reason)
        else:
            payload = {"v": 1, "ok": False, "at": _now_ms(), "airports": []}
            try:
                push_to_phonebox(cfg, payload, key=AIRPORTS_PUSH_KEY, ttl=AIRPORTS_PUSH_TTL)
            except Exception:
                log.info("机场推送失败")
        return False

    results = []
    any_ok = False
    for ap in airports:
        try:
            r = query_airport(cfg, ap)
            results.append(r)
            any_ok = True
        except Exception as e:
            err = str(e) or "查询失败"
            results.append(
                {
                    "id": ap["id"],
                    "name": ap["name"],
                    "ok": False,
                    "error": err,
                }
            )

    payload = {
        "v": 1,
        "ok": any_ok,
        "at": _now_ms(),
        "airports": results,
    }

    if dry_run:
        for r in results:
            if r.get("ok"):
                used = r["usedBytes"]
                total = r["totalBytes"]
                remain = max(0, total - used)
                print(
                    f"{r['name']} 已用/总量 {_fmt_gb(used)}/{_fmt_gb(total)} "
                    f"剩余 {_fmt_gb(remain)} 到期 {_fmt_expire_date(r.get('expire'))}"
                )
            else:
                print(f"{r['name']} 失败: {r.get('error')}")
        print(json.dumps(payload, ensure_ascii=False))
        return any_ok

    try:
        push_to_phonebox(cfg, payload, key=AIRPORTS_PUSH_KEY, ttl=AIRPORTS_PUSH_TTL)
    except Exception:
        log.info("机场推送失败")
        return any_ok

    parts = []
    for r in results:
        if r.get("ok"):
            remain = max(0, r["totalBytes"] - r["usedBytes"])
            parts.append(f"{r['id']} 剩{_fmt_gb(remain)}")
    if parts:
        log.info("机场推送成功 %s", " ".join(parts))
    else:
        log.info("机场推送成功（全部失败）")
    return any_ok


def _fmt_ts(value):
    if value is None:
        return "未知"
    if isinstance(value, (int, float)):
        try:
            ts = float(value)
        except (TypeError, ValueError):
            return str(value)
        if ts > 1e12:
            ts /= 1000.0
        try:
            return datetime.datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M:%S")
        except Exception:
            return str(value)
    return str(value)


def print_human(usage, muse):
    for name in ("rolling", "weekly", "monthly"):
        b = usage[name]
        print(f"{name:8s} {b['percent']:.2f}%  resetsAt={_fmt_ts(b.get('resetsAt'))}  status={b.get('status')}")
    if muse is None:
        print("museToken 无（未找到令牌或不限额度）")
    else:
        remaining = muse["limitUsd"] - muse["usedUsd"]
        print(
            f"museToken 已用 ${muse['usedUsd']:.4f} / 上限 ${muse['limitUsd']:.4f} "
            f"剩余 ${remaining:.4f}"
        )


def run_once(cfg, dry_run):
    try:
        key = read_channel_key(cfg)
    except Exception as e:
        reason = "读 Key 失败: " + str(e)
        log.info("本轮失败: %s", reason)
        payload = make_error_payload(reason)
        if dry_run:
            print("ERROR:", reason)
        else:
            try:
                push_to_phonebox(cfg, payload)
                log.info("已推送失败状态")
            except Exception as pe:
                log.info("推送失败: %s", str(pe))
        return False

    try:
        usage = query_usage(cfg, key)
    except Exception as e:
        reason = str(e) or "用量查询失败"
        log.info("本轮失败: %s", reason)
        payload = make_error_payload(reason)
        if dry_run:
            print("ERROR:", reason)
        else:
            try:
                push_to_phonebox(cfg, payload)
                log.info("已推送失败状态")
            except Exception as pe:
                log.info("推送失败: %s", str(pe))
        return False
    finally:
        # 丢弃 key 引用（不参与日志/推送）
        key = None

    try:
        muse = read_muse_token(cfg)
    except Exception:
        muse = None

    payload = make_ok_payload(cfg, usage, muse)

    if dry_run:
        print_human(usage, muse)
        print(json.dumps(payload, ensure_ascii=False))
        return True

    try:
        push_to_phonebox(cfg, payload)
        log.info(
            "推送成功 rolling=%.2f%% weekly=%.2f%% monthly=%.2f%%",
            usage["rolling"]["percent"],
            usage["weekly"]["percent"],
            usage["monthly"]["percent"],
        )
        return True
    except Exception as pe:
        # 只记一行，循环模式下由主循环去重
        log.info("推送失败: %s", str(pe))
        return False


def _handle_signal(signum, frame):
    global _running
    _running = False


def main(argv=None):
    parser = argparse.ArgumentParser(description="飞牛 NAS 额度探针")
    parser.add_argument("--config", default=DEFAULT_CONFIG_PATH, help="配置文件路径")
    parser.add_argument("--once", action="store_true", help="只运行一次")
    parser.add_argument("--dry-run", action="store_true", help="只查不推，打印人读结果")
    args = parser.parse_args(argv)

    _setup_logging()
    signal.signal(signal.SIGINT, _handle_signal)
    try:
        signal.signal(signal.SIGTERM, _handle_signal)
    except Exception:
        pass

    try:
        cfg = load_config(args.config)
    except Exception as e:
        log.error("加载配置失败: %s", e)
        return 2

    interval = float(cfg.get("interval_s") or 60)
    if interval <= 0:
        interval = 60

    airports_enabled = bool(cfg.get("airports_enabled", True))
    airports_interval = float(cfg.get("airports_interval_s") or 600)
    if airports_interval <= 0:
        airports_interval = 600

    if args.once:
        run_once(cfg, args.dry_run)
        if airports_enabled:
            run_airports(cfg, args.dry_run)
        return 0

    # 循环模式：同一推送错误只记首次，恢复时记一行
    last_push_error = None

    # 启动时先各跑一次
    start_time = time.monotonic()
    last_airports_run = start_time

    next_quota_run = start_time
    next_airports_run = start_time if airports_enabled else None

    while _running:
        now = time.monotonic()

        if now >= next_quota_run:
            ok = run_once(cfg, args.dry_run)
            if not args.dry_run:
                if ok:
                    if last_push_error is not None:
                        log.info("推送已恢复")
                        last_push_error = None
            next_quota_run = time.monotonic() + interval

        if airports_enabled and next_airports_run is not None and now >= next_airports_run:
            try:
                run_airports(cfg, args.dry_run)
            except Exception:
                pass
            next_airports_run = time.monotonic() + airports_interval

        # 计算下一个最近触发点
        candidates = [next_quota_run]
        if airports_enabled and next_airports_run is not None:
            candidates.append(next_airports_run)
        next_due = min(candidates)
        sleep_for = max(0.0, next_due - time.monotonic())
        # 可分步睡眠以便及时响应信号
        while _running and sleep_for > 0:
            step = min(0.5, sleep_for)
            time.sleep(step)
            sleep_for -= step

    log.info("已退出")
    return 0


if __name__ == "__main__":
    sys.exit(main())

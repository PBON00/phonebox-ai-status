(function () {
  "use strict";

  var pb = window.phonebox || null;

  function t(key, fallback) {
    try {
      if (pb && typeof pb.t === "function") {
        var v = pb.t(key);
        if (v && v !== key) return v;
      }
    } catch (e) {}
    if (pb && pb.strings && typeof pb.strings === "object") {
      var s = pb.strings[key];
      if (typeof s === "string" && s) return s;
    }
    return fallback;
  }

  function getWarn() {
    var def = 80;
    try {
      if (pb && pb.options && pb.options.warnPercent !== undefined && pb.options.warnPercent !== null) {
        var n = Number(pb.options.warnPercent);
        if (!isNaN(n)) return Math.min(100, Math.max(1, n));
      }
    } catch (e) {}
    return def;
  }

  var $ = function (id) { return document.getElementById(id); };

  var els = {
    root: $("root"),
    quotaTitle: $("quota-title"),
    quotaMuse: $("quota-muse"),
    quotaStale: $("quota-stale"),
    quotaBody: $("quota-body"),
    quotaCols: $("quota-cols"),
    quotaMsg: $("quota-msg"),
    quotaSub: $("quota-sub"),
    pcRow: $("row-pc"),
    pcDot: $("dot-pc"),
    pcName: $("name-pc"),
    pcState: $("state-pc"),
    pcDetail: $("detail-pc"),
    pcElapsed: $("elapsed-pc"),
    pcStep: $("step-pc"),
    pcHint: $("expand-hint-pc"),
    pcEvents: $("events-pc"),
    airToCell: $("air-toconect"),
    airToRing: $("ring-toconect"),
    airToCenter: $("center-toconect"),
    airToName: $("air-name-toconect"),
    airToUsed: $("air-used-toconect"),
    airToExp: $("air-exp-toconect"),
    airIkuCell: $("air-ikuuu"),
    airIkuRing: $("ring-ikuuu"),
    airIkuCenter: $("center-ikuuu"),
    airIkuName: $("air-name-ikuuu"),
    airIkuUsed: $("air-used-ikuuu"),
    airIkuExp: $("air-exp-ikuuu"),
    line: document.querySelector(".view-line"),
    lineQuota: $("line-quota"),
    lineDsh: $("line-dsh")
  };

  var numRolling = $("num-rolling");
  var numWeekly = $("num-weekly");
  var numMonthly = $("num-monthly");
  var fillRolling = $("fill-rolling");
  var fillWeekly = $("fill-weekly");
  var fillMonthly = $("fill-monthly");
  var resetRolling = $("reset-rolling");
  var resetWeekly = $("reset-weekly");
  var resetMonthly = $("reset-monthly");

  var state = {
    quota: null,
    quotaAt: 0,
    dshPc: null,
    airports: null,
    airportsAt: 0
  };

  /* per-card runtime for elapsed timer (only seconds element refreshed) */
  var elapsedRuntime = {
    pc: { anchor: 0, active: false, el: els.pcElapsed }
  };

  var DSH_STATES = {
    idle: 1, thinking: 1, running: 1, waiting: 1, done: 1, error: 1
  };

  var EV_TYPES = {
    thinking: 1, tool: 1, reply: 1, waiting: 1, done: 1, error: 1
  };

  var STALE_QUOTA_MS = 180000;
  var STALE_DSH_MS = 90000;
  var DONE_IDLE_MS = 60000;
  var STALE_AIRPORTS_MS = 1500000;

  var RING_R = 42;
  var RING_C = 2 * Math.PI * RING_R;

  /* expand state lives outside renderAll so push refreshes keep it */
  var pcExpanded = false;
  /* last rendered event signature to avoid rebuilding DOM when unchanged */
  var pcEventsSig = null;

  function nowMs() { return Date.now(); }

  function safeNum(v) {
    if (v === null || v === undefined || v === "") return null;
    var n = Number(v);
    return isNaN(n) ? null : n;
  }

  function clampPercent(v) {
    var n = safeNum(v);
    if (n === null) return null;
    if (n < 0) n = 0;
    if (n > 100) n = 100;
    return n;
  }

  /* big status text */
  function stateBigLabel(st) {
    return t("ui.stateBig." + st, {
      idle: "空闲",
      thinking: "思考中",
      running: "执行中",
      waiting: "等你授权",
      done: "完成",
      error: "出错"
    }[st] || "空闲");
  }

  function stateDefaultLabel(st) {
    return t("ui.state." + st, {
      idle: "空闲",
      thinking: "思考中",
      running: "运行中",
      waiting: "等待中",
      done: "已完成",
      error: "出错"
    }[st] || st || "空闲");
  }

  function quotaAtOf(q) {
    if (!q) return 0;
    var a = safeNum(q.at);
    if (a !== null) return a;
    return state.quotaAt || 0;
  }

  function quotaIsStale() {
    if (!state.quota) return false;
    var at = quotaAtOf(state.quota);
    if (!at) return false;
    return nowMs() - at > STALE_QUOTA_MS;
  }

  function effectiveState(dsh) {
    if (!dsh) return { state: "idle", offline: false, empty: true, anchor: 0 };
    var at = safeNum(dsh.at) || 0;
    var offline = at > 0 && nowMs() - at > STALE_DSH_MS;
    var st = dsh.state || "idle";
    if (!DSH_STATES[st]) st = "idle";
    if (st === "done") {
      var since0 = safeNum(dsh.since) || at;
      if (since0 > 0 && nowMs() - since0 > DONE_IDLE_MS) st = "idle";
    }
    var startedAt = safeNum(dsh.startedAt);
    var since = safeNum(dsh.since);
    var anchor = 0;
    if (startedAt !== null && startedAt > 0) anchor = startedAt;
    else if (since !== null && since > 0) anchor = since;
    else if (at > 0) anchor = at;
    return { state: st, offline: offline, empty: false, anchor: anchor };
  }

  function setClass(el, name, on) {
    if (!el) return;
    if (on) el.classList.add(name); else el.classList.remove(name);
  }

  function resetCardStateClasses(card) {
    if (!card) return;
    var list = ["state-idle", "state-thinking", "state-running", "state-waiting", "state-done", "state-error"];
    for (var i = 0; i < list.length; i++) card.classList.remove(list[i]);
  }

  /* ---------- reset countdown ---------- */
  function fmtReset(iso) {
    if (!iso || typeof iso !== "string") return "";
    var ts = Date.parse(iso);
    if (isNaN(ts)) return "";
    var diff = ts - nowMs();
    if (diff <= 0) return t("ui.resetNow", "即将重置");
    var mins = Math.floor(diff / 60000);
    var days = Math.floor(mins / 1440);
    var hours = Math.floor((mins % 1440) / 60);
    var rem = mins % 60;
    var out;
    if (days > 0) out = days + "d" + hours + "h";
    else if (hours > 0) out = hours + "h" + rem + "m";
    else out = rem + "m";
    return out + t("ui.resetAfter", "后重置");
  }

  function applyReset(resetEl, resetIso) {
    if (!resetEl) return;
    resetEl.textContent = fmtReset(resetIso);
  }

  function renderResets() {
    var q = state.quota;
    if (!q || q.ok === false) {
      if (resetRolling) resetRolling.textContent = "";
      if (resetWeekly) resetWeekly.textContent = "";
      if (resetMonthly) resetMonthly.textContent = "";
      return;
    }
    applyReset(resetRolling, (q.rolling || {}).resetsAt);
    applyReset(resetWeekly, (q.weekly || {}).resetsAt);
    applyReset(resetMonthly, (q.monthly || {}).resetsAt);
  }

  /* ---------- quota ---------- */
  function renderQuota() {
    var q = state.quota;
    var warn = getWarn();
    if (!q) {
      els.quotaCols.style.display = "none";
      els.quotaMsg.hidden = false;
      els.quotaMsg.textContent = t("ui.waitingQuota", "等待额度数据");
      els.quotaMsg.style.opacity = "0.75";
      els.quotaMsg.style.fontWeight = "500";
      els.quotaSub.hidden = true;
      els.quotaStale.hidden = true;
      if (els.quotaMuse) els.quotaMuse.hidden = true;
      setClass(els.quotaBody, "is-stale", false);
      renderResets();
      return;
    }
    if (q.ok === false) {
      els.quotaCols.style.display = "none";
      els.quotaMsg.hidden = false;
      els.quotaMsg.textContent = t("ui.quotaError", "额度查询失败");
      els.quotaMsg.style.opacity = "1";
      els.quotaMsg.style.fontWeight = "600";
      if (q.error) {
        els.quotaSub.hidden = false;
        els.quotaSub.textContent = String(q.error);
      } else {
        els.quotaSub.hidden = true;
      }
      if (els.quotaMuse) els.quotaMuse.hidden = true;
      setStaleVisibility();
      renderResets();
      return;
    }
    els.quotaCols.style.display = "";
    els.quotaMsg.hidden = true;
    els.quotaSub.hidden = true;

    if (els.quotaMuse) {
      var mt = q.museToken;
      if (mt && safeNum(mt.limitUsd) !== null) {
        els.quotaMuse.hidden = false;
        els.quotaMuse.textContent = "Muse $" + Number(mt.usedUsd || 0).toFixed(2) +
          " / $" + Number(mt.limitUsd).toFixed(0);
      } else {
        els.quotaMuse.hidden = true;
      }
    }

    var rolling = q.rolling || {};
    var weekly = q.weekly || {};
    var monthly = q.monthly || {};
    applyRow("rolling", numRolling, fillRolling, rolling.percent, warn);
    applyRow("weekly", numWeekly, fillWeekly, weekly.percent, warn);
    applyRow("monthly", numMonthly, fillMonthly, monthly.percent, warn);

    applyRowLabel("rolling", "5h");
    applyRowLabel("weekly", t("ui.week", "周"));
    applyRowLabel("monthly", t("ui.month", "月"));
    renderResets();
    setStaleVisibility();
  }

  function applyRowLabel(k, text) {
    var el = document.querySelector('.qlabel[data-k-label="' + k + '"]');
    if (el) el.textContent = text;
  }

  function applyRow(k, numEl, fillEl, percent, warn) {
    var col = document.querySelector('.qcol[data-k="' + k + '"]');
    var p = clampPercent(percent);
    if (numEl) numEl.textContent = p === null ? "--" : (Math.round(p) + "%");
    if (fillEl) fillEl.style.width = (p === null ? 0 : p) + "%";
    if (col) {
      var isHot = p !== null && p >= 95;
      var isWarn = p !== null && p >= warn && !isHot;
      setClass(col, "warn", isWarn);
      setClass(col, "hot", isHot);
    }
  }

  function setStaleVisibility() {
    var stale = quotaIsStale();
    els.quotaStale.hidden = !stale;
    els.quotaStale.textContent = t("ui.stale", "数据过期");
    setClass(els.quotaBody, "is-stale", stale);
  }

  /* ---------- elapsed timer ---------- */
  function fmtElapsed(ms) {
    if (ms === null || ms === undefined || isNaN(ms)) return "";
    if (ms < 0) ms = 0;
    var total = Math.floor(ms / 1000);
    if (total < 60) return total + "s";
    var mins = Math.floor(total / 60);
    var secs = total % 60;
    var mm = String(mins);
    var ss = secs < 10 ? "0" + secs : String(secs);
    return mm + "m" + ss + "s";
  }

  function setElapsedActive(key, active, anchor) {
    var rt = elapsedRuntime[key];
    if (!rt) return;
    rt.active = !!active;
    rt.anchor = anchor > 0 ? anchor : 0;
    if (!rt.el) return;
    if (!rt.active || !rt.anchor) {
      rt.el.textContent = "";
      return;
    }
    rt.el.textContent = fmtElapsed(nowMs() - rt.anchor);
  }

  function tickElapsed() {
    var keys = ["pc"];
    for (var i = 0; i < keys.length; i++) {
      var rt = elapsedRuntime[keys[i]];
      if (!rt || !rt.active || !rt.anchor || !rt.el) continue;
      rt.el.textContent = fmtElapsed(nowMs() - rt.anchor);
    }
  }

  /* ---------- dsh ---------- */
  function renderDshCard(card, dot, nameEl, stateEl, detailEl, stepEl, runtimeKey, dsh, emptyText, nameText) {
    var eff = effectiveState(dsh);
    if (nameEl && nameText) nameEl.textContent = nameText;

    resetCardStateClasses(card);
    setClass(card, "is-empty", false);
    setClass(card, "is-offline", false);
    setClass(card, "is-waiting", false);
    if (dot) dot.className = "dot";

    if (eff.empty) {
      if (dot) dot.className = "dot is-offline";
      if (stateEl) stateEl.textContent = t("ui.notConnectedBig", "未接入");
      if (detailEl) detailEl.textContent = emptyText;
      if (stepEl) stepEl.textContent = "";
      setClass(card, "is-empty", true);
      setClass(card, "state-empty", true);
      setElapsedActive(runtimeKey, false, 0);
      return eff;
    }

    var st = eff.state;
    if (dot) {
      dot.className = "dot state-" + st;
      if (eff.offline) dot.classList.add("is-offline");
    }
    setClass(card, "is-empty", false);
    setClass(card, "is-offline", eff.offline);
    setClass(card, "is-waiting", !eff.offline && st === "waiting");
    setClass(card, "state-" + st, true);
    if (eff.offline) setClass(card, "state-offline", true);

    if (stateEl) {
      var big = stateBigLabel(st);
      if (eff.offline) big = big + " · " + t("ui.offline", "离线");
      stateEl.textContent = big;
      stateEl.className = "dsh-state";
    }

    if (detailEl) {
      var detail = (typeof dsh.detail === "string" && dsh.detail) ? dsh.detail : "";
      var lbl = (typeof dsh.label === "string" && dsh.label) ? dsh.label : stateDefaultLabel(st);
      var txt = detail || lbl;
      detailEl.textContent = txt;
    }

    if (stepEl) {
      var step = safeNum(dsh.step);
      if (step !== null && step > 0) {
        stepEl.textContent = t("ui.stepPrefix", "第 ") + Math.floor(step) + t("ui.stepSuffix", " 步");
      } else {
        stepEl.textContent = "";
      }
    }

    var showElapsed = !eff.offline && (st === "thinking" || st === "running" || st === "waiting") && eff.anchor > 0;
    setElapsedActive(runtimeKey, showElapsed, eff.anchor);

    return eff;
  }

  /* ---------- dsh events ---------- */
  function eventTypeLabel(tp) {
    return t("ui.ev." + tp, {
      thinking: "思考",
      tool: "工具",
      reply: "回复",
      waiting: "等授权",
      done: "完成",
      error: "出错"
    }[tp] || tp || "事件");
  }

  function fmtClock(ms) {
    var n = safeNum(ms);
    if (n === null || n <= 0) return "--:--:--";
    var d = new Date(n);
    if (isNaN(d.getTime())) return "--:--:--";
    var hh = d.getHours();
    var mm = d.getMinutes();
    var ss = d.getSeconds();
    return (hh < 10 ? "0" + hh : String(hh)) + ":" +
      (mm < 10 ? "0" + mm : String(mm)) + ":" +
      (ss < 10 ? "0" + ss : String(ss));
  }

  function normalizeEvents(dsh) {
    if (!dsh || !Array.isArray(dsh.events)) return null;
    var out = [];
    for (var i = 0; i < dsh.events.length; i++) {
      var e = dsh.events[i];
      if (!e || typeof e !== "object") continue;
      var tp = typeof e.type === "string" && EV_TYPES[e.type] ? e.type : "";
      var txt = (typeof e.text === "string") ? e.text : (e.text === null || e.text === undefined ? "" : String(e.text));
      var at = safeNum(e.at);
      out.push({ type: tp, text: txt, at: at === null ? 0 : at });
    }
    return out;
  }

  function eventsSignature(list) {
    if (!list) return "missing";
    var parts = [];
    for (var i = 0; i < list.length; i++) {
      parts.push(list[i].type + "|" + list[i].at + "|" + list[i].text);
    }
    return parts.join("\u0001");
  }

  function buildEventRow(ev) {
    var row = document.createElement("div");
    row.className = "ev-row";

    var timeEl = document.createElement("span");
    timeEl.className = "ev-time";
    timeEl.textContent = fmtClock(ev.at);
    row.appendChild(timeEl);

    var tag = document.createElement("span");
    tag.className = "ev-tag" + (ev.type ? " type-" + ev.type : "");
    var dot = document.createElement("span");
    dot.className = "ev-dot";
    tag.appendChild(dot);
    var tagText = document.createElement("span");
    tagText.textContent = eventTypeLabel(ev.type);
    tag.appendChild(tagText);
    row.appendChild(tag);

    var textEl = document.createElement("span");
    textEl.className = "ev-text";
    textEl.textContent = ev.text;
    row.appendChild(textEl);

    return row;
  }

  function renderDshEvents(force) {
    var box = els.pcEvents;
    if (!box) return;
    if (!pcExpanded) {
      box.hidden = true;
      return;
    }
    box.hidden = false;

    var list = normalizeEvents(state.dshPc);
    var sig = eventsSignature(list);
    var emptyText = t("ui.eventsEmpty", "暂无流水");

    if (!force && sig === pcEventsSig) {
      /* events unchanged: keep DOM and scroll position as-is */
      return;
    }

    /* capture whether we should follow the bottom before rebuilding */
    var nearBottom = true;
    try {
      nearBottom = (box.scrollHeight - box.scrollTop - box.clientHeight) <= 24;
    } catch (e) {}
    var hadRows = box.childElementCount > 0;
    var follow = !hadRows ? true : nearBottom;

    while (box.firstChild) box.removeChild(box.firstChild);

    if (!list) {
      var emptyEl = document.createElement("div");
      emptyEl.className = "dsh-events-empty";
      emptyEl.textContent = emptyText;
      box.appendChild(emptyEl);
      pcEventsSig = sig;
      return;
    }

    if (list.length === 0) {
      var emptyEl2 = document.createElement("div");
      emptyEl2.className = "dsh-events-empty";
      emptyEl2.textContent = emptyText;
      box.appendChild(emptyEl2);
      pcEventsSig = sig;
      return;
    }

    var frag = document.createDocumentFragment();
    for (var i = 0; i < list.length; i++) {
      frag.appendChild(buildEventRow(list[i]));
    }
    box.appendChild(frag);
    pcEventsSig = sig;

    if (follow) {
      try { box.scrollTop = box.scrollHeight; } catch (e) {}
    }
  }

  function applyPcExpanded() {
    if (els.pcRow) {
      if (pcExpanded) els.pcRow.classList.add("is-expanded");
      else els.pcRow.classList.remove("is-expanded");
    }
    if (els.pcHint) {
      els.pcHint.textContent = pcExpanded
        ? t("ui.eventsCollapse", "收起 ▴")
        : t("ui.eventsExpand", "流水 ▾");
    }
    if (!pcExpanded) {
      if (els.pcEvents) els.pcEvents.hidden = true;
      return;
    }
    renderDshEvents(true);
  }

  function togglePcExpanded() {
    pcExpanded = !pcExpanded;
    pcEventsSig = null;
    applyPcExpanded();
  }

  function isInsideEvents(node) {
    var box = els.pcEvents;
    if (!box || !node) return false;
    var cur = node;
    while (cur) {
      if (cur === box) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  function bindDshClick() {
    var card = els.pcRow;
    if (!card || typeof card.addEventListener !== "function") return;
    card.addEventListener("click", function (ev) {
      var target = ev && ev.target;
      /* clicks inside the scrollable events list should not toggle */
      if (isInsideEvents(target)) return;
      togglePcExpanded();
    }, false);
  }

  function renderDsh() {
    renderDshCard(els.pcRow, els.pcDot, els.pcName, els.pcState, els.pcDetail, els.pcStep, "pc",
      state.dshPc, t("ui.notConnected", "未接入"), t("ui.pc", "主电脑"));
    applyPcExpandedHintOnly();
    renderDshEvents(false);
  }

  /* keeps hint text in sync on push without forcing event rebuild */
  function applyPcExpandedHintOnly() {
    if (els.pcHint) {
      els.pcHint.textContent = pcExpanded
        ? t("ui.eventsCollapse", "收起 ▴")
        : t("ui.eventsExpand", "流水 ▾");
    }
    if (els.pcRow) {
      if (pcExpanded) els.pcRow.classList.add("is-expanded");
      else els.pcRow.classList.remove("is-expanded");
    }
    if (els.pcEvents) els.pcEvents.hidden = !pcExpanded;
  }

  /* ---------- airports ---------- */
  function airportsIsStale() {
    if (!state.airports) return false;
    var at = safeNum(state.airports.at);
    if (at === null || at <= 0) at = state.airportsAt || 0;
    if (!at) return false;
    return nowMs() - at > STALE_AIRPORTS_MS;
  }

  function fmtGB(bytes) {
    var n = safeNum(bytes);
    if (n === null || n < 0) return "--";
    var gb = n / (1024 * 1024 * 1024);
    if (gb >= 100) return Math.round(gb) + "G";
    return gb.toFixed(1) + "G";
  }

  function fmtGBShort(bytes) {
    var n = safeNum(bytes);
    if (n === null || n < 0) return "--";
    var gb = n / (1024 * 1024 * 1024);
    if (gb >= 100) return String(Math.round(gb));
    return gb.toFixed(1);
  }

  function fmtExpire(epochSec) {
    var s = safeNum(epochSec);
    if (s === null || s <= 0) return "";
    var d = new Date(s * 1000);
    if (isNaN(d.getTime())) return "";
    var m = d.getMonth() + 1;
    var day = d.getDate();
    var mm = m < 10 ? "0" + m : String(m);
    var dd = day < 10 ? "0" + day : String(day);
    return mm + "-" + dd + t("ui.expireSuffix", "到期");
  }

  function findByKey(list, ids) {
    if (!list || !list.length) return null;
    for (var i = 0; i < list.length; i++) {
      var a = list[i];
      if (!a || typeof a !== "object") continue;
      var id = String(a.id || "").toLowerCase();
      for (var j = 0; j < ids.length; j++) {
        if (id === ids[j]) return a;
      }
    }
    return null;
  }

  function setRingOffset(ringEl, ratio) {
    if (!ringEl) return;
    var r = ratio;
    if (r === null || isNaN(r)) r = 0;
    if (r < 0) r = 0;
    if (r > 1) r = 1;
    try {
      ringEl.style.strokeDasharray = RING_C.toFixed(2);
      ringEl.style.strokeDashoffset = (RING_C * (1 - r)).toFixed(2);
    } catch (e) {
      ringEl.setAttribute("stroke-dasharray", RING_C.toFixed(2));
      ringEl.setAttribute("stroke-dashoffset", (RING_C * (1 - r)).toFixed(2));
    }
  }

  function setCenter(center, txt) {
    if (!center) return;
    center.textContent = txt;
    try { center.setAttribute("data-len", String(Math.min(txt.length, 7))); } catch (e) {}
  }

  function renderAirCell(cell, ring, center, nameEl, usedEl, expEl, data, defaultName, emptyReason, reasonMsg) {
    if (nameEl) nameEl.textContent = (data && typeof data.name === "string" && data.name) ? data.name : defaultName;

    setClass(cell, "warn", false);
    setClass(cell, "hot", false);
    setClass(cell, "is-nodata", false);

    if (!data) {
      setRingOffset(ring, 0);
      setCenter(center, "--");
      if (usedEl) usedEl.textContent = emptyReason || t("ui.waitingData", "等待数据");
      if (expEl) expEl.textContent = "";
      setClass(cell, "is-nodata", true);
      return;
    }
    if (data.ok === false) {
      setRingOffset(ring, 0);
      setCenter(center, "--");
      if (usedEl) usedEl.textContent = t("ui.airportError", "查询失败");
      if (expEl) expEl.textContent = (data.error && reasonMsg) ? String(data.error) : "";
      setClass(cell, "is-nodata", true);
      return;
    }
    var used = safeNum(data.usedBytes);
    var total = safeNum(data.totalBytes);
    if (used === null || total === null || total <= 0) {
      setRingOffset(ring, 0);
      setCenter(center, "--");
      if (usedEl) usedEl.textContent = emptyReason || t("ui.waitingData", "等待数据");
      if (expEl) expEl.textContent = "";
      setClass(cell, "is-nodata", true);
      return;
    }
    if (used < 0) used = 0;
    if (used > total) used = total;
    var remain = total - used;
    var ratio = remain / total;
    setRingOffset(ring, ratio);
    setCenter(center, fmtGBShort(remain) + "G");
    if (usedEl) {
      usedEl.textContent = fmtGBShort(used) + "/" + fmtGBShort(total) + "G";
    }
    if (expEl) expEl.textContent = fmtExpire(data.expire);

    var hot = ratio < 0.05;
    var warn = ratio < 0.15 && !hot;
    setClass(cell, "hot", hot);
    setClass(cell, "warn", warn);
  }

  function renderAirports() {
    var pack = state.airports;
    var stale = airportsIsStale();
    var to = null;
    var iku = null;
    var staleReason = t("ui.dataStale", "数据过期");

    if (pack && pack.ok !== false && pack.airports && pack.airports.length) {
      to = findByKey(pack.airports, ["toconect", "to"]);
      iku = findByKey(pack.airports, ["ikuuu"]);
    }

    if (stale) {
      renderAirCell(els.airToCell, els.airToRing, els.airToCenter, els.airToName, els.airToUsed, els.airToExp,
        null, "ToConect", staleReason, "ToConect");
      renderAirCell(els.airIkuCell, els.airIkuRing, els.airIkuCenter, els.airIkuName, els.airIkuUsed, els.airIkuExp,
        null, "iKuuu", staleReason, "iKuuu");
      return;
    }

    if (pack && pack.ok === false) {
      var fail = t("ui.airportPackError", "查询失败");
      renderAirCell(els.airToCell, els.airToRing, els.airToCenter, els.airToName, els.airToUsed, els.airToExp,
        null, "ToConect", fail, "ToConect");
      renderAirCell(els.airIkuCell, els.airIkuRing, els.airIkuCenter, els.airIkuName, els.airIkuUsed, els.airIkuExp,
        null, "iKuuu", fail, "iKuuu");
      return;
    }

    if (!pack) {
      var waiting = t("ui.waitingData", "等待数据");
      renderAirCell(els.airToCell, els.airToRing, els.airToCenter, els.airToName, els.airToUsed, els.airToExp,
        null, "ToConect", waiting, "ToConect");
      renderAirCell(els.airIkuCell, els.airIkuRing, els.airIkuCenter, els.airIkuName, els.airIkuUsed, els.airIkuExp,
        null, "iKuuu", waiting, "iKuuu");
      return;
    }

    renderAirCell(els.airToCell, els.airToRing, els.airToCenter, els.airToName, els.airToUsed, els.airToExp,
      to, "ToConect", t("ui.waitingData", "等待数据"), "ToConect");
    renderAirCell(els.airIkuCell, els.airIkuRing, els.airIkuCenter, els.airIkuName, els.airIkuUsed, els.airIkuExp,
      iku, "iKuuu", t("ui.waitingData", "等待数据"), "iKuuu");
  }

  /* ---------- line view ---------- */
  function computeLine() {
    var q = state.quota;
    var qText = "--";
    if (q && q.ok !== false) {
      var best = null;
      var bestV = -1;
      var cands = [
        { key: "5h", v: clampPercent((q.rolling || {}).percent) },
        { key: t("ui.week", "周"), v: clampPercent((q.weekly || {}).percent) },
        { key: t("ui.month", "月"), v: clampPercent((q.monthly || {}).percent) }
      ];
      for (var i = 0; i < cands.length; i++) {
        if (cands[i].v !== null && cands[i].v > bestV) {
          bestV = cands[i].v;
          best = cands[i];
        }
      }
      if (best) qText = best.key + " " + Math.round(bestV) + "%";
      else if (quotaIsStale() && q.ok !== false && !q.rolling && !q.weekly && !q.monthly) {
        qText = "--";
      }
    } else if (q && q.ok === false) {
      qText = t("ui.quotaError", "额度查询失败");
    } else {
      qText = t("ui.waitingQuota", "等待额度数据");
    }

    var pcEff = effectiveState(state.dshPc);
    var lineText = t("ui.dshIdle", "DSH 空闲");
    var isWaiting = false;
    var chosen = null;

    if (!pcEff.empty && !pcEff.offline && pcEff.state === "waiting") {
      chosen = { eff: pcEff, dsh: state.dshPc, label: t("ui.pc", "主电脑") };
    }
    if (!chosen) {
      if (!pcEff.empty && !pcEff.offline && pcEff.state !== "idle") {
        chosen = { eff: pcEff, dsh: state.dshPc, label: t("ui.pc", "主电脑") };
      }
    }

    if (chosen) {
      var st = chosen.eff.state;
      isWaiting = st === "waiting";
      var txt;
      if (typeof chosen.dsh.detail === "string" && chosen.dsh.detail) {
        txt = chosen.dsh.detail;
      } else if (typeof chosen.dsh.label === "string" && chosen.dsh.label) {
        txt = chosen.dsh.label;
      } else {
        txt = stateDefaultLabel(st);
      }
      lineText = chosen.label + " · " + txt;
    }

    if (els.lineQuota) els.lineQuota.textContent = qText;
    if (els.lineDsh) {
      els.lineDsh.textContent = lineText;
      setClass(els.lineDsh, "is-waiting", isWaiting);
    }
  }

  /* ---------- attention ---------- */
  var attentionOn = false;
  function applyAttention() {
    var effPc = effectiveState(state.dshPc);
    var waiting = (!effPc.empty && !effPc.offline && effPc.state === "waiting");
    setClass(els.root, "is-waiting", waiting);
    if (pb && typeof pb.attention === "function") {
      if (waiting && !attentionOn) {
        attentionOn = true;
        try { pb.attention(true); } catch (e) {}
      } else if (!waiting && attentionOn) {
        attentionOn = false;
        try { pb.attention(false); } catch (e) {}
      }
    }
  }

  /* ---------- responsive font sizing ---------- */
  function fitFont() {
    try {
      var root = els.root || document.documentElement;
      if (!root || !root.getBoundingClientRect) return;
      var rect = root.getBoundingClientRect();
      var w = rect.width || 0;
      var h = rect.height || 0;
      if (w <= 0 || h <= 0) return;
      var base = (w > h) ? Math.min(w / 30, h / 12) : Math.min(w / 24, h / 14);
      if (base < 9) base = 9;
      if (base > 30) base = 30;
      document.documentElement.style.setProperty("--pbon-font", base.toFixed(2) + "px");
    } catch (e) {}
  }

  /* ---------- render ---------- */
  function renderAll() {
    fitFont();
    renderQuota();
    renderDsh();
    renderAirports();
    computeLine();
    applyAttention();
  }

  function handlePush(items) {
    if (!items || typeof items !== "object") return;
    var changed = false;
    var ks = Object.keys(items);
    for (var i = 0; i < ks.length; i++) {
      var key = ks[i];
      var item = items[key];
      if (!item) continue;
      var data = item.data;
      var arrived = safeNum(item.at);
      if (arrived === null) arrived = nowMs();
      if (key === "pbon-ai-status.quota") {
        state.quota = data || null;
        var qa = data ? safeNum(data.at) : null;
        state.quotaAt = qa !== null ? qa : arrived;
        changed = true;
      } else if (key === "pbon-ai-status.dsh-pc") {
        state.dshPc = data || null;
        changed = true;
      } else if (key === "pbon-ai-status.airports") {
        state.airports = data || null;
        var aa = data ? safeNum(data.at) : null;
        state.airportsAt = aa !== null ? aa : arrived;
        changed = true;
      }
    }
    if (changed) renderAll();
  }

  function subscribe() {
    if (!pb || typeof pb.on !== "function") return;
    pb.on("push", function (items) { handlePush(items); });
  }

  var resizeTimer = null;
  function onResize() {
    if (resizeTimer) { try { clearTimeout(resizeTimer); } catch (e) {} }
    resizeTimer = setTimeout(function () {
      resizeTimer = null;
      fitFont();
      if (pcExpanded) renderDshEvents(false);
    }, 80);
  }

  try {
    window.addEventListener("resize", onResize, false);
  } catch (e) {}

  bindDshClick();
  subscribe();
  renderAll();
  setInterval(function () { tickElapsed(); }, 1000);
  setInterval(function () { renderAll(); }, 5000);
  setInterval(function () {
    renderResets();
    renderAll();
  }, 30000);
})();

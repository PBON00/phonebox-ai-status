// DSH minimal status plugin.
// Read-only observer: subscribes to notification events only, never touches approval/request waterfalls.
// Defensive about payload shapes (event shape not fully verified on 0.2.1-rc.3).
// v0.3.0

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

const DEFAULTS = {
  phoneboxUrl: 'http://127.0.0.1:8765',
  pushKey: 'pbon-ai-status.dsh-pc',
  pushTtl: 180,
  heartbeatMs: 30 * 1000,
  chunkThrottleMs: 500,
  doneToIdleMs: 60 * 1000,
};

const TOOL_LABELS = {
  bash: '正在执行命令',
  shell: '正在执行命令',
  edit: '正在改文件',
  write: '正在改文件',
  read: '正在读文件',
};

const DETAIL_MAX = 80;
const TRANSCRIPT_MAX = 4000;
const EVENT_TEXT_MAX = 200;
const EVENTS_MAX = 20;

const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{6,}/i,
  /\bBearer\s+[A-Za-z0-9._~+/-]{6,}=*/i,
  /(?:access[_-]?token|token)\s*[=:]\s*[^\s,;]+/i,
  /\bpassword\s*[=:]\s*[^\s,;]+/i,
  /\bapi[_-]?key\s*[=:]\s*[^\s,;]+/i,
  /\bsecret\s*[=:]\s*[^\s,;]+/i,
  /\bghp_[A-Za-z0-9]{10,}/,
  /\bAKIA[0-9A-Z]{12,}/,
];

function firstString(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.length > 0) return v;
  }
  return undefined;
}

function firstValue(...vals) {
  for (const v of vals) {
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function maybeParseJson(v) {
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (!s || (s[0] !== '{' && s[0] !== '[')) return v;
  try {
    return JSON.parse(s);
  } catch {
    return v;
  }
}

function hasSecret(s) {
  if (typeof s !== 'string' || !s) return false;
  for (const re of SECRET_PATTERNS) {
    try {
      if (re.test(s)) return true;
    } catch {}
  }
  return false;
}

function cleanText(raw) {
  if (typeof raw !== 'string') return '';
  let s = raw.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (hasSecret(s)) return '***';
  if (s.length > DETAIL_MAX) s = s.slice(0, DETAIL_MAX);
  return s;
}

function summaryLine(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const parts = text
    .split(/(?<=[。！？.!?])|\n+/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const last = parts.length ? parts[parts.length - 1] : '';
  return cleanText(last);
}

function shortSession(session, event) {
  const raw = firstString(
    firstValue(
      session?.id,
      session?.sessionId,
      session?.session_id,
      event?.sessionId,
      event?.session_id,
    ),
  );
  if (!raw) return '';
  // If it is a path-like identifier, take basename first.
  const base = raw.includes('/') || raw.includes('\\')
    ? raw.split(/[\\/]/).filter(Boolean).pop() || raw
    : raw;
  return base.slice(0, 8);
}

function dirNameOf(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) return '';
  const parts = cwd.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

function pendingCwd() {
  try {
    return process.cwd();
  } catch {
    return '';
  }
}

function postJson(baseUrl, pathname, payload, timeoutMs = 4000) {
  return new Promise((resolve) => {
    let url;
    try {
      url = new URL(pathname, baseUrl.endsWith('/') ? baseUrl : baseUrl + '/');
    } catch {
      resolve({ ok: false, error: 'bad-url' });
      return;
    }
    const lib = url.protocol === 'https:' ? https : http;
    const body = Buffer.from(JSON.stringify(payload));
    let req;
    try {
      req = lib.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || (url.protocol === 'https:' ? 443 : 80),
          path: url.pathname + url.search,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': body.length,
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode }));
        },
      );
    } catch (err) {
      resolve({ ok: false, error: 'request-failed:' + (err && err.message ? err.message : 'unknown') });
      return;
    }
    req.setTimeout(timeoutMs, () => {
      try { req.destroy(); } catch {}
      resolve({ ok: false, error: 'timeout' });
    });
    req.on('error', (err) => {
      resolve({ ok: false, error: 'net:' + (err && err.code ? err.code : 'error') });
    });
    try {
      req.write(body);
      req.end();
    } catch (err) {
      resolve({ ok: false, error: 'write:' + (err && err.message ? err.message : 'error') });
    }
  });
}

export const name = 'dsh-pc-status';
export const inject = {};

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...(config && typeof config === 'object' ? config : {}) };
  const phoneboxUrl = typeof cfg.phoneboxUrl === 'string' && cfg.phoneboxUrl ? cfg.phoneboxUrl : DEFAULTS.phoneboxUrl;
  const pushKey = typeof cfg.pushKey === 'string' && cfg.pushKey ? cfg.pushKey : DEFAULTS.pushKey;
  const logEvents = Boolean(cfg.logEvents) || process.env.PBON_DSH_LOG === '1';

  let state = 'idle';
  let label = '';
  let tool = '';
  let detail = '';
  let step = 0;
  let startedAt = 0;
  let since = Date.now();
  let session = '';
  let cwd = '';
  let transcript = '';
  let events = [];
  let lastPushAt = 0;
  let lastChunkPushAt = 0;
  let lastErrorKey = '';
  let waitingNotified = false;
  let doneTimer = null;
  let disposed = false;

  // ---- cleanup registration (best-effort across ctx shapes) ----
  function registerDispose(fn) {
    try {
      if (ctx && typeof ctx.onDispose === 'function') {
        ctx.onDispose(fn);
        return;
      }
      if (ctx && typeof ctx.effect === 'function') {
        ctx.effect(() => fn);
        return;
      }
    } catch {}
  }

  function keysOf(obj) {
    if (!isPlainObject(obj)) return [];
    try {
      return Object.keys(obj);
    } catch {
      return [];
    }
  }

  function logEvent(evtName, event) {
    if (!logEvents) return;
    try {
      const isObj = isPlainObject(event);
      const topKeys = isObj ? keysOf(event) : [event === null ? 'null' : typeof event];
      const type = isObj ? String(firstValue(event.type, event.event, '-')) : '-';
      const subNames = ['args', 'arguments', 'input', 'params', 'call', 'toolCall', 'request', 'result', 'message'];
      const subParts = [];
      for (const n of subNames) {
        if (isObj && event[n] !== undefined && event[n] !== null) {
          const sub = maybeParseJson(event[n]);
          if (isPlainObject(sub)) subParts.push(`${n}{${keysOf(sub).join(',')}}`);
          else if (Array.isArray(sub)) subParts.push(`${n}[${sub.length}]`);
          else subParts.push(`${n}:${typeof sub}`);
        }
      }
      const line = `${new Date().toISOString()} event=${evtName} type=${type} keys=[${topKeys.join(',')}]${subParts.length ? ' sub=' + subParts.join(' ') : ''}\n`;
      fs.appendFileSync(path.join(HERE, 'dsh-events.log'), line);
    } catch {
      // never let logging break the plugin
    }
  }

  function noteError(result) {
    // Log the same error only once to avoid spamming.
    const key = String((result && result.error) || (result && result.status) || 'error');
    if (key === lastErrorKey) return;
    lastErrorKey = key;
    try {
      // eslint-disable-next-line no-console
      console.warn(`[dsh-pc-status] push failed (${key}); will stay silent until it changes.`);
    } catch {}
  }

  function noteSuccess() {
    lastErrorKey = '';
  }

  // ---- events ring buffer ----
  function eventText(raw) {
    const cleaned = cleanText(raw);
    if (!cleaned) return '';
    return cleaned.length > EVENT_TEXT_MAX ? cleaned.slice(0, EVENT_TEXT_MAX) : cleaned;
  }

  function trimEvents() {
    if (events.length > EVENTS_MAX) {
      events = events.slice(events.length - EVENTS_MAX);
    }
  }

  function pushEvent(type, rawText) {
    const text = eventText(rawText);
    if (!text) return;
    events.push({ type, text, at: Date.now() });
    trimEvents();
  }

  function recordThinking(rawText) {
    const text = eventText(rawText);
    if (!text) return;
    const last = events.length ? events[events.length - 1] : null;
    if (last && last.type === 'thinking') {
      // Consecutive thinking: update the last entry instead of spamming rows.
      last.text = text.slice(0, EVENT_TEXT_MAX);
      last.at = Date.now();
      return;
    }
    events.push({ type: 'thinking', text, at: Date.now() });
    trimEvents();
  }

  function cloneEvents() {
    return events.map((e) => ({ type: e.type, text: e.text, at: e.at }));
  }

  function buildPayload() {
    const now = Date.now();
    return {
      v: 1,
      state,
      label,
      tool,
      since,
      at: now,
      session,
      cwd,
      detail,
      step,
      startedAt: state === 'idle' ? 0 : startedAt,
      events: cloneEvents(),
    };
  }

  function pushStatus(force = false) {
    if (disposed) return;
    const now = Date.now();
    if (!force && now - lastPushAt < 250) return; // tiny debounce
    lastPushAt = now;
    const urlPath = `/api/push/${encodeURIComponent(pushKey)}?ttl=${encodeURIComponent(String(cfg.pushTtl))}`;
    postJson(phoneboxUrl, urlPath, buildPayload()).then((res) => {
      if (res && res.ok) noteSuccess();
      else noteError(res);
    });
  }

  function pushNotify(text) {
    if (disposed) return;
    postJson(phoneboxUrl, '/api/notify', {
      title: 'DSH 等你授权',
      text: text || '等你授权',
      level: 'warn',
      vibrate: true,
    }).then((res) => {
      if (res && res.ok) noteSuccess();
      else noteError(res);
    });
  }

  function clearDoneTimer() {
    if (doneTimer) {
      clearTimeout(doneTimer);
      doneTimer = null;
    }
  }

  function setState(next, nextLabel, nextTool, nextDetail) {
    if (disposed) return;
    const nTool = typeof nextTool === 'string' ? nextTool : tool;
    const nDetail = typeof nextDetail === 'string' ? nextDetail : detail;
    const changed = next !== state || nextLabel !== label || nTool !== tool || nDetail !== detail;
    if (changed) {
      state = next;
      label = typeof nextLabel === 'string' ? nextLabel : '';
      tool = nTool;
      detail = nDetail;
      since = Date.now();
      if (state !== 'waiting') waitingNotified = false;
    }
    if (state === 'done') {
      clearDoneTimer();
      doneTimer = setTimeout(() => {
        if (disposed) return;
        if (state === 'done') {
          step = 0;
          startedAt = 0;
          transcript = '';
          setState('idle', '', '', '');
          pushStatus(true);
        }
      }, Math.max(1000, Number(cfg.doneToIdleMs) || DEFAULTS.doneToIdleMs));
      try { if (doneTimer && typeof doneTimer.unref === 'function') doneTimer.unref(); } catch {}
    } else {
      clearDoneTimer();
    }
    if (changed) pushStatus(true);
  }

  function toolLabel(toolName) {
    const t = typeof toolName === 'string' ? toolName.trim() : '';
    if (!t) return { label: '正在用工具', tool: '' };
    const low = t.toLowerCase();
    const known = TOOL_LABELS[low];
    if (known) return { label: known, tool: t };
    // Map common aliases without exposing parameters.
    if (low.includes('bash') || low.includes('shell') || low.includes('command')) return { label: TOOL_LABELS.bash, tool: t };
    if (low.includes('edit') || low.includes('write') || low.includes('patch')) return { label: TOOL_LABELS.edit, tool: t };
    if (low.includes('read') || low.includes('cat') || low.includes('view')) return { label: TOOL_LABELS.read, tool: t };
    return { label: `正在用 ${t}`, tool: t };
  }

  // Defensive description extraction from common payload containers.
  // Never reads command/cmd/script/code/content as description.
  function extractDescription(obj, toolName) {
    const containers = [];
    const add = (c) => {
      if (c === undefined || c === null) return;
      const parsed = maybeParseJson(c);
      if (isPlainObject(parsed)) containers.push(parsed);
      else if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const p = maybeParseJson(item);
          if (isPlainObject(p)) containers.push(p);
        }
      }
    };
    if (isPlainObject(obj)) {
      add(obj);
      add(obj.call);
      add(obj.toolCall);
      add(obj.args);
      add(obj.arguments);
      add(obj.input);
      add(obj.params);
      add(obj.request);
      add(obj.tool);
      if (isPlainObject(obj.call)) {
        add(obj.call.args);
        add(obj.call.arguments);
        add(obj.call.input);
      }
      if (isPlainObject(obj.toolCall)) {
        add(obj.toolCall.args);
        add(obj.toolCall.arguments);
        add(obj.toolCall.input);
      }
      if (isPlainObject(obj.request)) {
        add(obj.request.args);
        add(obj.request.arguments);
        add(obj.request.input);
      }
    }
    const fields = ['description', 'desc', 'title', 'summary', 'label', 'caption'];
    const tLow = typeof toolName === 'string' ? toolName.trim().toLowerCase() : '';
    for (const c of containers) {
      for (const f of fields) {
        const v = c[f];
        if (typeof v === 'string' && v.trim()) {
          const cleaned = cleanText(v);
          if (cleaned) return cleaned;
        }
      }
    }
    // name only when it is not the tool name itself
    for (const c of containers) {
      const v = c.name;
      if (typeof v === 'string' && v.trim()) {
        const low = v.trim().toLowerCase();
        if (tLow && low === tLow) continue;
        if (TOOL_LABELS[low]) continue;
        const cleaned = cleanText(v);
        if (cleaned) return cleaned;
      }
    }
    return '';
  }

  // Defensive assistant text extraction.
  function extractChunkText(evt) {
    const candidates = [];
    const pushStr = (v) => {
      if (typeof v === 'string' && v.length) candidates.push(v);
    };
    const collectContent = (c) => {
      if (typeof c === 'string') {
        pushStr(c);
        return;
      }
      if (Array.isArray(c)) {
        for (const item of c) collectContent(item);
        return;
      }
      if (isPlainObject(c)) {
        if (typeof c.text === 'string') pushStr(c.text);
        else if (typeof c.content === 'string') pushStr(c.content);
        else if (Array.isArray(c.parts)) collectContent(c.parts);
        else if (Array.isArray(c.content)) collectContent(c.content);
      }
    };
    pushStr(evt.text);
    pushStr(evt.delta);
    if (typeof evt.content === 'string') pushStr(evt.content);
    else collectContent(evt.content);
    pushStr(evt.chunk);
    if (isPlainObject(evt.message)) {
      pushStr(evt.message.text);
      collectContent(evt.message.content);
      if (Array.isArray(evt.message.parts)) collectContent(evt.message.parts);
    }
    if (Array.isArray(evt.parts)) {
      for (const p of evt.parts) {
        if (typeof p === 'string') pushStr(p);
        else if (isPlainObject(p) && typeof p.text === 'string') pushStr(p.text);
      }
    }
    if (!candidates.length) return '';
    const joined = candidates.join('');
    return joined;
  }

  function appendTranscript(text) {
    if (!text) return;
    transcript += text;
    if (transcript.length > TRANSCRIPT_MAX) {
      transcript = transcript.slice(transcript.length - TRANSCRIPT_MAX);
    }
  }

  function updateContext(sessionObj, event) {
    const s = shortSession(sessionObj, event);
    if (s) session = s;
    const rawCwd = firstString(
      firstValue(
        sessionObj?.cwd,
        sessionObj?.workdir,
        sessionObj?.workspace,
        event?.cwd,
        event?.workdir,
      ),
    );
    const d = dirNameOf(rawCwd);
    if (d) cwd = d;
    if (!cwd) {
      const c = dirNameOf(pendingCwd());
      if (c) cwd = c;
    }
  }

  function isErrorEvent(event) {
    const t = String(firstValue(event?.type, event?.event, ''));
    if (t === 'agent/error') return true;
    if (t === 'turn/end') {
      const status = firstString(event?.status, event?.state);
      if (status && /error|fail/i.test(status)) return true;
      if (event?.error || event?.err || event?.errorMessage) return true;
    }
    return false;
  }

  function handleSessionEvent(sessionObj, event) {
    const evt = event && typeof event === 'object' ? event : {};
    const type = String(firstValue(evt.type, evt.event, ''));
    logEvent('session/event', evt);
    updateContext(sessionObj, evt);

    if (isErrorEvent(evt)) {
      const keep = detail || '出错了';
      pushEvent('done', '出错了');
      setState('error', '出错了', tool, keep);
      return;
    }

    switch (type) {
      case 'turn/start': {
        step = 0;
        startedAt = Date.now();
        transcript = '';
        events = [];
        setState('thinking', '思考中', '', '');
        break;
      }
      case 'step/start': {
        step += 1;
        setState('thinking', '思考中');
        break;
      }
      case 'assistant/chunk': {
        const text = extractChunkText(evt);
        if (text) appendTranscript(text);
        const now = Date.now();
        const line = text ? summaryLine(transcript) : '';
        if (line) recordThinking(line);
        const nextDetail = line || detail;
        if (state !== 'thinking' || !label) {
          setState('thinking', '思考中', tool, nextDetail);
        } else if (now - lastChunkPushAt >= (Number(cfg.chunkThrottleMs) || DEFAULTS.chunkThrottleMs)) {
          lastChunkPushAt = now;
          if (line && line !== detail) {
            detail = line;
            since = Date.now();
          }
          pushStatus(true);
        }
        break;
      }
      case 'assistant/message': {
        // Only downgrade if we are not doing something more specific.
        const msgText = extractChunkText(evt);
        const msgLine = msgText ? summaryLine(msgText) : '';
        pushEvent('reply', msgLine || '回复了一段');
        if (state === 'waiting' || state === 'error') pushStatus(true);
        if (state === 'running') {
          setState('thinking', '思考中', tool);
        } else if (state !== 'error' && state !== 'waiting') {
          setState('thinking', '思考中');
        }
        break;
      }
      case 'tool/call': {
        step += 1;
        const toolName = firstString(
          evt.tool,
          evt.toolName,
          evt.tool_name,
          evt.name,
          evt.call?.name,
          evt.call?.tool,
          evt.toolCall?.name,
          evt.toolCall?.tool,
        ) || '';
        const m = toolLabel(toolName);
        const desc = extractDescription(evt, toolName);
        pushEvent('tool', desc ? `${toolName || m.tool || 'tool'} · ${desc}` : (toolName || m.tool || 'tool'));
        setState('running', m.label, m.tool, desc || m.label);
        break;
      }
      case 'tool/result': {
        const toolName = firstString(
          evt.tool,
          evt.toolName,
          evt.tool_name,
          evt.name,
          evt.result?.tool,
        ) || tool;
        if (state !== 'error') {
          setState('thinking', '思考中', toolName);
        }
        break;
      }
      case 'turn/end': {
        const status = firstString(evt.status, evt.state);
        if (status && /error|fail/i.test(status)) {
          pushEvent('done', '出错了');
          setState('error', '出错了', tool, detail || '出错了');
        } else if (evt.error || evt.err || evt.errorMessage) {
          pushEvent('done', '出错了');
          setState('error', '出错了', tool, detail || '出错了');
        } else {
          pushEvent('done', '完成');
          setState('done', '完成', tool, detail || '完成');
        }
        break;
      }
      default: {
        // Unknown notification types: keep state, no push.
        break;
      }
    }
  }

  function handleAgentStatus(payload, maybeText) {
    const obj = payload && typeof payload === 'object' ? payload : null;
    logEvent('agent/status', obj || maybeText);
    const status = firstString(
      obj?.status,
      obj?.state,
      typeof payload === 'string' ? payload : undefined,
      typeof maybeText === 'string' ? maybeText : undefined,
    );
    if (!status) return;
    updateContext(obj, obj);
    if (/idle/i.test(status)) {
      if (state !== 'done' && state !== 'error') {
        step = 0;
        startedAt = 0;
        transcript = '';
        setState('idle', '空闲', '', '');
      }
    } else if (/run|busy|active/i.test(status)) {
      if (state === 'idle') {
        step = 0;
        startedAt = Date.now();
        setState('thinking', '思考中');
      }
    }
  }

  function handleApprovalAsked(payload) {
    const obj = payload && typeof payload === 'object' ? payload : null;
    logEvent('approval/asked', obj || payload);
    updateContext(obj, obj);
    const kind = firstString(obj?.kind, obj?.type, obj?.action);
    const desc = extractDescription(obj, firstString(obj?.tool, obj?.toolName) || '');
    // Do not leak parameters; just a generic waiting label.
    const text = kind && /bash|shell|command/i.test(kind)
      ? '等你授权（命令）'
      : '等你授权';
    pushEvent('waiting', desc ? `${text} · ${desc}` : text);
    const prev = state;
    const nextDetail = desc || detail;
    setState('waiting', text, tool, nextDetail);
    if (prev !== 'waiting' && !waitingNotified) {
      waitingNotified = true;
      pushNotify(label || '等你授权');
    }
  }

  function handleApprovalDecided(payload) {
    const obj = payload && typeof payload === 'object' ? payload : null;
    logEvent('approval/decided', obj || payload);
    updateContext(obj, obj);
    // Whether approved or denied, resume thinking; next event will refine.
    setState('thinking', '思考中', tool);
  }

  function handleAskQuestion(payload) {
    const obj = payload && typeof payload === 'object' ? payload : null;
    logEvent('ask/question', obj || payload);
    updateContext(obj, obj);
    const desc = extractDescription(obj, firstString(obj?.tool, obj?.toolName) || '');
    pushEvent('waiting', desc ? `等你授权 · ${desc}` : '等你授权');
    const prev = state;
    setState('waiting', '等你授权', tool, desc || detail);
    if (prev !== 'waiting' && !waitingNotified) {
      waitingNotified = true;
      pushNotify(label || '等你授权');
    }
  }

  function handleAgentError(payload) {
    const obj = payload && typeof payload === 'object' ? payload : null;
    logEvent('agent/error', obj || payload);
    // Do not include error messages (may contain paths or command text).
    pushEvent('done', '出错了');
    setState('error', '出错了', tool, detail || '出错了');
  }

  // ---- subscribe (notification events only) ----
  const handlers = [];
  function on(eventName, fn) {
    try {
      if (ctx && typeof ctx.on === 'function') {
        ctx.on(eventName, fn);
        handlers.push(eventName);
        return true;
      }
    } catch {
      // fall through
    }
    return false;
  }

  on('session/event', handleSessionEvent);
  on('agent/status', handleAgentStatus);
  on('approval/asked', handleApprovalAsked);
  on('approval/decided', handleApprovalDecided);
  on('ask/question', handleAskQuestion);
  on('agent/error', handleAgentError);

  if (handlers.length === 0) {
    try {
      // eslint-disable-next-line no-console
      console.warn('[dsh-pc-status] ctx.on is unavailable; plugin will not observe events.');
    } catch {}
  }

  // ---- heartbeat ----
  const heartbeat = setInterval(() => {
    if (disposed) return;
    if (state === 'done') {
      // done is coupled to its own 60s timer; still push heartbeat below.
    }
    pushStatus(true);
  }, Math.max(1000, Number(cfg.heartbeatMs) || DEFAULTS.heartbeatMs));
  try { if (heartbeat && typeof heartbeat.unref === 'function') heartbeat.unref(); } catch {}

  // Initial push so PhoneBox learns current (idle) state.
  pushStatus(true);

  // ---- dispose ----
  registerDispose(() => {
    if (disposed) return;
    disposed = true;
    clearDoneTimer();
    try { clearInterval(heartbeat); } catch {}
  });

  return {
    // Small test/inspection surface; not required by DSH.
    getState() {
      return {
        v: 1,
        state,
        label,
        tool,
        since,
        at: Date.now(),
        session,
        cwd,
        detail,
        step,
        startedAt: state === 'idle' ? 0 : startedAt,
        events: cloneEvents(),
      };
    },
  };
}

export default { name, inject, apply };

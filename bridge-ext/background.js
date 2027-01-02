// bridge-ext/background.js
// MV3 service worker for the lightweight Evolution Computer Use Browser Bridge.
// Connects strictly to ws://127.0.0.1:<port>/bridge using a one-time pairing token stored in chrome.storage.session.
import {
  DEFAULT_TTL_MS,
  detectSensitiveControl,
  isCommandAllowedInMode,
  isForbiddenUrl,
  isLoopbackPort,
} from './guard.js';

const STORAGE_KEY = 'ecuBridgeSession';
const PRIVACY_CURTAIN_ID = '__ecu_bridge_privacy_curtain__';

const state = {
  port: null,
  token: '',
  connected: false,
  connecting: false,
  halted: false,
  lastError: '',
  /** tabId (number) -> { access, title, url, grantedAt, expiresAt, locked, lockedReason, privacyActive, timerId } */
  tabs: new Map(),
};

let ws = null;

function strId(tabId) {
  return String(tabId);
}

async function saveSession() {
  try {
    await chrome.storage.session.set({
      [STORAGE_KEY]: { port: state.port, token: state.token },
    });
  } catch { /* storage.session may be unavailable in restricted contexts */ }
}

async function loadSession() {
  try {
    const data = await chrome.storage.session.get(STORAGE_KEY);
    const saved = data && data[STORAGE_KEY];
    if (saved && isLoopbackPort(saved.port) && typeof saved.token === 'string' && saved.token) {
      state.port = saved.port;
      state.token = saved.token;
    }
  } catch { /* ignore */ }
}

function sendJson(payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
    return true;
  }
  return false;
}

function clearTabTimer(entry) {
  if (entry && entry.timerId) {
    clearTimeout(entry.timerId);
    entry.timerId = null;
  }
}

async function detachDebugger(tabId) {
  try {
    await chrome.debugger.detach({ tabId });
  } catch { /* already detached or tab closed */ }
}

async function setPrivacyCurtain(tabId, active, prompt) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (id, show, text) => {
        const existing = document.getElementById(id);
        if (!show) {
          if (existing) existing.remove();
          return;
        }
        if (existing) {
          const msg = existing.querySelector('[data-ecu-msg]');
          if (msg && text) msg.textContent = text;
          return;
        }
        const wrap = document.createElement('div');
        wrap.id = id;
        wrap.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(15,23,42,0.92);color:#f8fafc;display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;pointer-events:none;';
        const box = document.createElement('div');
        box.style.cssText = 'max-width:420px;padding:20px 24px;border-radius:12px;background:#1e293b;border:1px solid #475569;box-shadow:0 12px 32px rgba(0,0,0,0.4);text-align:center;';
        const title = document.createElement('div');
        title.style.cssText = 'font-size:15px;font-weight:600;margin-bottom:8px;';
        title.textContent = '隐私幕布已启用 · 已暂停读取与截图';
        const msg = document.createElement('div');
        msg.setAttribute('data-ecu-msg', '1');
        msg.style.cssText = 'font-size:13px;line-height:1.5;color:#cbd5e1;';
        msg.textContent = text || '检测到敏感操作，请亲自完成操作后在扩展弹窗或设置页继续。';
        box.appendChild(title);
        box.appendChild(msg);
        wrap.appendChild(box);
        document.documentElement.appendChild(wrap);
      },
      args: [PRIVACY_CURTAIN_ID, Boolean(active), String(prompt || '')],
    });
  } catch { /* page may not accept script injection */ }
}

async function revokeTab(tabId, reason = '用户已收回授权', notifyBroker = true) {
  const entry = state.tabs.get(tabId);
  if (entry) {
    clearTabTimer(entry);
    entry.access = 'none';
    entry.grantedAt = null;
    entry.expiresAt = null;
    entry.privacyActive = false;
    await setPrivacyCurtain(tabId, false, '');
    if (!entry.locked) state.tabs.delete(tabId);
  }
  await detachDebugger(tabId);
  if (notifyBroker) {
    sendJson({ type: 'tabRevoke', tabId: strId(tabId), reason });
  }
}

async function lockTab(tabId, reason = 'canceled_by_user') {
  const existing = state.tabs.get(tabId) || {};
  clearTabTimer(existing);
  state.tabs.set(tabId, {
    ...existing,
    access: 'none',
    grantedAt: null,
    expiresAt: null,
    locked: true,
    lockedReason: reason,
    privacyActive: false,
    timerId: null,
  });
  await setPrivacyCurtain(tabId, false, '');
  sendJson({ type: 'debuggerDetached', tabId: strId(tabId), reason });
}

async function haltAll(reason = '用户在浏览器扩展触发全局急停') {
  state.halted = true;
  for (const [tabId, entry] of [...state.tabs.entries()]) {
    clearTabTimer(entry);
    entry.access = 'none';
    entry.grantedAt = null;
    entry.expiresAt = null;
    entry.privacyActive = false;
    await setPrivacyCurtain(tabId, true, reason);
    await detachDebugger(tabId);
  }
  sendJson({ type: 'halt', reason });
}

async function authorizeTab(tabId, access, source = 'popup') {
  if (access === 'none') {
    await revokeTab(tabId, '用户已在扩展弹窗收回授权', true);
    return { ok: true, access: 'none' };
  }
  const tab = await chrome.tabs.get(tabId);
  if (!tab || tab.incognito) {
    return { ok: false, code: 'BRIDGE_TAB_NOT_AUTHORIZED', message: '无痕窗口禁止接入日常浏览器桥接' };
  }
  if (isForbiddenUrl(tab.url || '')) {
    return { ok: false, code: 'BRIDGE_FORBIDDEN_URL', message: `禁止授权受保护页面：${tab.url || ''}` };
  }
  if (!state.connected) {
    return { ok: false, code: 'BRIDGE_NOT_READY', message: '尚未连接到本机 DSH Bridge Broker，请先配对' };
  }
  const existing = state.tabs.get(tabId);
  if (existing && existing.locked && source !== 'popup') {
    return { ok: false, code: 'BRIDGE_TAB_LOCKED', message: '用户已取消调试，请手动重新授权' };
  }

  // Attach debugger on demand only for this explicitly authorized tab.
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (err) {
    const msg = err && err.message ? String(err.message) : String(err);
    if (!/already attached/i.test(msg)) {
      return { ok: false, code: 'BRIDGE_NOT_READY', message: `无法挂载调试器：${msg}` };
    }
  }

  const now = Date.now();
  const expiresAt = now + DEFAULT_TTL_MS;
  clearTabTimer(existing);
  const timerId = setTimeout(() => {
    void revokeTab(tabId, '30 分钟授权已到期', true);
  }, DEFAULT_TTL_MS);

  state.halted = false;
  state.tabs.set(tabId, {
    access,
    title: tab.title || '',
    url: tab.url || '',
    grantedAt: now,
    expiresAt,
    locked: false,
    lockedReason: '',
    privacyActive: false,
    timerId,
  });

  sendJson({
    type: 'tabAuth',
    tabId: strId(tabId),
    title: tab.title || '',
    url: tab.url || '',
    access,
    incognito: false,
    ttlMs: DEFAULT_TTL_MS,
    source,
  });
  return { ok: true, access, expiresAt };
}

function connectBroker(port, token) {
  if (!isLoopbackPort(port)) {
    state.lastError = '端口必须是 1 到 65535 的整数';
    return;
  }
  if (!token || !String(token).trim()) {
    state.lastError = '请输入一次性配对码';
    return;
  }
  if (ws) {
    try { ws.close(); } catch { /* ignore */ }
    ws = null;
  }
  state.port = port;
  state.token = String(token).trim();
  state.connecting = true;
  state.connected = false;
  state.lastError = '';
  void saveSession();

  const socket = new WebSocket(`ws://127.0.0.1:${port}/bridge`);
  ws = socket;

  socket.addEventListener('open', () => {
    socket.send(JSON.stringify({
      type: 'hello',
      token: state.token,
      client: { name: 'evolution-computer-use-bridge-ext', version: '0.10.0' },
    }));
  });

  socket.addEventListener('message', event => {
    let msg;
    try { msg = JSON.parse(String(event.data)); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'welcome') {
      state.connecting = false;
      state.connected = true;
      state.halted = Boolean(msg.halted);
      state.lastError = '';
      return;
    }
    if (msg.type === 'authError') {
      state.connecting = false;
      state.connected = false;
      state.lastError = msg.message || '配对码无效';
      return;
    }
    if (msg.type === 'revoked') {
      const id = Number(msg.tabId);
      if (Number.isSafeInteger(id)) void revokeTab(id, msg.reason || '已收回', false);
      return;
    }
    if (msg.type === 'halted') {
      state.halted = true;
      for (const [tabId, entry] of [...state.tabs.entries()]) {
        clearTabTimer(entry);
        entry.access = 'none';
        void detachDebugger(tabId);
      }
      return;
    }
    if (msg.type === 'haltCleared') {
      state.halted = false;
      return;
    }
    if (msg.type === 'clearPrivacy') {
      const id = Number(msg.tabId);
      if (Number.isSafeInteger(id)) {
        const entry = state.tabs.get(id);
        if (entry) {
          entry.privacyActive = false;
          void setPrivacyCurtain(id, false, '');
        }
      }
      return;
    }
    if (msg.type === 'command') {
      void handleCommand(msg);
    }
  });

  socket.addEventListener('close', () => {
    if (ws === socket) {
      ws = null;
      state.connecting = false;
      state.connected = false;
    }
  });

  socket.addEventListener('error', () => {
    if (ws === socket) {
      state.connecting = false;
      state.connected = false;
      state.lastError = `连不上 127.0.0.1:${port}，请确认 DSH 设置页已开启日常浏览器桥接`;
    }
  });
}

function disconnectBroker() {
  if (ws) {
    try { ws.close(); } catch { /* ignore */ }
    ws = null;
  }
  state.connected = false;
  state.connecting = false;
}

async function evalInTab(tabId, expression) {
  const res = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res && res.exceptionDetails) {
    throw new Error((res.exceptionDetails.exception && res.exceptionDetails.exception.description) || res.exceptionDetails.text || '页面脚本出错');
  }
  return res && res.result ? res.result.value : undefined;
}

const INSPECT_AND_SNAPSHOT_FN = `(() => {
  const controls = [];
  let nextRef = 1;
  window.__ecuBridgeRefs = window.__ecuBridgeRefs || new WeakMap();
  window.__ecuBridgeNodes = window.__ecuBridgeNodes || new Map();
  const sel = 'a,button,input,textarea,select,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="radio"],[contenteditable="true"]';
  for (const el of document.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) continue;
    let ref = window.__ecuBridgeRefs.get(el);
    if (!ref) { ref = nextRef++; while (window.__ecuBridgeNodes.has(ref)) ref++; window.__ecuBridgeRefs.set(el, ref); }
    window.__ecuBridgeNodes.set(ref, el);
    const role = (el.getAttribute('role') || el.tagName || '').toLowerCase();
    const name = (el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.innerText || el.value || '').trim().slice(0, 80);
    const type = (el.getAttribute('type') || '').toLowerCase();
    const value = type === 'password' ? '••••' : (typeof el.value === 'string' ? el.value.slice(0, 60) : '');
    const view = r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
    controls.push({ ref, role, name, view, value });
    if (controls.length >= 120) break;
  }
  const text = (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').trim().slice(0, 1200);
  const lines = [(document.title || '（无标题）') + ' · ' + location.href];
  for (const c of controls.slice(0, 40)) {
    lines.push('[' + c.ref + '] ' + c.role + ' ' + c.name + (c.value ? ' = ' + c.value : '') + (c.view ? '' : '（屏外）'));
  }
  if (!controls.length) lines.push('（没有可操作的元素）');
  if (text) lines.push('—— 页面文字 ——', text);
  return lines.join('\\n');
})()`;

function resolveTargetExpr(target) {
  return `(() => {
    const t = ${JSON.stringify(target || {})};
    if (typeof t.ref === 'number' && window.__ecuBridgeNodes) return window.__ecuBridgeNodes.get(t.ref) || null;
    if (t.anchor) {
      if (t.anchor.css) return document.querySelector(t.anchor.css);
      if (t.anchor.testId) return document.querySelector('[data-testid=' + JSON.stringify(t.anchor.testId) + ']');
      const needle = (t.anchor.name || t.anchor.text || '').trim();
      if (needle) {
        const list = [...document.querySelectorAll('a,button,input,textarea,select,[role]')];
        return list.find(el => ((el.getAttribute('aria-label') || el.innerText || el.textContent || '')).includes(needle)) || null;
      }
    }
    return null;
  })()`;
}

async function handleCommand(msg) {
  const id = String(msg.id || '');
  const tabId = Number(msg.tabId);
  const action = String(msg.action || '');
  const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
  const reply = payload => sendJson({ type: 'result', id, ...payload });

  if (!Number.isSafeInteger(tabId)) {
    reply({ ok: false, error: { code: 'BRIDGE_TAB_NOT_AUTHORIZED', message: '无效的标签页 ID' } });
    return;
  }
  const entry = state.tabs.get(tabId);
  if (!entry || entry.locked || state.halted || (entry.expiresAt && Date.now() >= entry.expiresAt)) {
    reply({
      ok: false,
      error: {
        code: state.halted ? 'BRIDGE_HALTED' : (entry && entry.locked ? 'BRIDGE_TAB_LOCKED' : 'BRIDGE_TAB_NOT_AUTHORIZED'),
        message: '该标签页未授权、已锁定或已过期',
      },
    });
    return;
  }
  if (entry.privacyActive) {
    reply({ ok: false, error: { code: 'BRIDGE_SENSITIVE_BLOCKED', kind: 'password', prompt: '隐私幕布已启用，已暂停截图与 DOM 读取' } });
    return;
  }
  const allowed = isCommandAllowedInMode(entry.access, action, params);
  if (!allowed.ok) {
    reply({ ok: false, error: { code: allowed.code, message: allowed.message } });
    return;
  }

  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || tab.incognito || isForbiddenUrl(tab.url || '')) {
      await revokeTab(tabId, '页面已变为受保护或无痕页面', true);
      reply({ ok: false, error: { code: 'BRIDGE_FORBIDDEN_URL', message: '禁止访问受保护或无痕页面' } });
      return;
    }

    switch (action) {
      case 'location': {
        const value = await evalInTab(tabId, `(document.title || '（无标题）') + ' · ' + location.href`);
        reply({ ok: true, value });
        return;
      }
      case 'read':
      case 'brief':
      case 'delta': {
        const value = await evalInTab(tabId, INSPECT_AND_SNAPSHOT_FN);
        reply({ ok: true, value });
        return;
      }
      case 'shot': {
        const res = await chrome.debugger.sendCommand({ tabId }, 'Page.captureScreenshot', { format: 'png' });
        reply({ ok: true, value: res.data || '' });
        return;
      }
      case 'scroll': {
        const deltaY = params.direction === 'up' ? -600 : 600;
        if (params.target) {
          await evalInTab(tabId, `(() => { const el = ${resolveTargetExpr(params.target)}; if (!el) throw new Error('找不到滚动目标元素'); el.scrollBy({ top: ${deltaY}, behavior: 'instant' }); return true; })()`);
        } else {
          await evalInTab(tabId, `window.scrollBy({ top: ${deltaY}, behavior: 'instant' })`);
        }
        reply({ ok: true, value: null });
        return;
      }
      case 'has': {
        const cond = JSON.stringify(params.condition || {});
        const value = await evalInTab(tabId, `(() => { const c = ${cond}; if (c.url && !location.href.includes(c.url)) return false; if (c.text && !(document.body && document.body.innerText.includes(c.text))) return false; return true; })()`);
        reply({ ok: true, value: Boolean(value) });
        return;
      }
      case 'wait': {
        const timeoutMs = Math.min(30_000, Math.max(200, Number(params.timeoutMs) || 5000));
        const deadline = Date.now() + timeoutMs;
        const cond = JSON.stringify(params.condition || {});
        while (Date.now() < deadline) {
          const ok = await evalInTab(tabId, `(() => { const c = ${cond}; if (c.url && !location.href.includes(c.url)) return false; if (c.text && !(document.body && document.body.innerText.includes(c.text))) return false; return true; })()`);
          if (ok) { reply({ ok: true, value: null }); return; }
          await new Promise(r => setTimeout(r, 250));
        }
        reply({ ok: false, error: { code: 'BRIDGE_TIMEOUT', message: '等待条件超时' } });
        return;
      }
      case 'extract': {
        const spec = JSON.stringify(params.spec || {});
        const value = await evalInTab(tabId, `(() => {
          const s = ${spec};
          const css = (s.list && s.list.css) || '';
          if (!css) return [];
          const rows = [];
          for (const item of [...document.querySelectorAll(css)].slice(0, s.limit || 50)) {
            const row = {};
            for (const [k, f] of Object.entries(s.fields || {})) {
              const node = f && f.css ? item.querySelector(f.css) : item;
              if (!node) { row[k] = ''; continue; }
              row[k] = f && f.attr ? String(node.getAttribute(f.attr) || '') : String(node.innerText || node.textContent || '').trim();
            }
            rows.push(row);
          }
          return rows;
        })()`);
        reply({ ok: true, value: Array.isArray(value) ? value : [] });
        return;
      }
      case 'click':
      case 'type': {
        const info = await evalInTab(tabId, `(() => {
          const el = ${resolveTargetExpr(params.target)};
          if (!el) return null;
          return {
            tag: el.tagName,
            type: el.getAttribute('type') || '',
            autocomplete: el.getAttribute('autocomplete') || '',
            name: el.getAttribute('name') || '',
            id: el.id || '',
            ariaLabel: el.getAttribute('aria-label') || '',
            placeholder: el.getAttribute('placeholder') || '',
            role: el.getAttribute('role') || '',
            text: (el.innerText || el.textContent || '').trim().slice(0, 80),
          };
        })()`);
        if (!info) {
          reply({ ok: false, error: { message: '页面上找不到目标元素，请先 page_read 刷新' } });
          return;
        }
        const sensitive = detectSensitiveControl(info);
        if (sensitive) {
          entry.privacyActive = true;
          await setPrivacyCurtain(tabId, true, sensitive.prompt);
          reply({
            ok: false,
            error: {
              code: 'BRIDGE_SENSITIVE_BLOCKED',
              kind: sensitive.kind,
              prompt: sensitive.prompt,
            },
          });
          return;
        }
        if (action === 'click') {
          await evalInTab(tabId, `(() => { const el = ${resolveTargetExpr(params.target)}; if (!el) throw new Error('目标不存在'); el.click(); return true; })()`);
        } else {
          await evalInTab(tabId, `(() => {
            const el = ${resolveTargetExpr(params.target)};
            if (!el) throw new Error('目标不存在');
            el.focus();
            if ('value' in el) {
              el.value = ${JSON.stringify(String(params.text || ''))};
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
            }
            return true;
          })()`);
        }
        reply({ ok: true, value: null });
        return;
      }
      case 'press': {
        const key = String(params.key || '');
        await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', { type: 'keyDown', key });
        await chrome.debugger.sendCommand({ tabId }, 'Input.dispatchKeyEvent', { type: 'keyUp', key });
        reply({ ok: true, value: null });
        return;
      }
      case 'evaluate': {
        const script = String(params.script || '');
        const args = JSON.stringify(params.args || {});
        const value = await evalInTab(tabId, `(async (args) => {\n${script}\n})(${args})`);
        reply({ ok: true, value: value === undefined ? null : value });
        return;
      }
      default:
        reply({ ok: false, error: { message: `不支持的桥接动作：${action}` } });
    }
  } catch (err) {
    reply({ ok: false, error: { message: err && err.message ? String(err.message) : String(err) } });
  }
}

chrome.debugger.onDetach.addListener((source, reason) => {
  if (typeof source.tabId === 'number' && state.tabs.has(source.tabId)) {
    const entry = state.tabs.get(source.tabId);
    if (entry && entry.access !== 'none') {
      void lockTab(source.tabId, reason || 'canceled_by_user');
    }
  }
});

chrome.tabs.onRemoved.addListener(tabId => {
  if (state.tabs.has(tabId)) {
    void revokeTab(tabId, '标签页已关闭', true);
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;
  (async () => {
    switch (msg.type) {
      case 'getState': {
        const entry = typeof msg.tabId === 'number' ? state.tabs.get(msg.tabId) : undefined;
        sendResponse({
          port: state.port,
          hasToken: Boolean(state.token),
          connected: state.connected,
          connecting: state.connecting,
          halted: state.halted,
          lastError: state.lastError,
          tab: entry ? {
            access: entry.access,
            expiresAt: entry.expiresAt,
            locked: Boolean(entry.locked),
            lockedReason: entry.lockedReason || '',
            privacyActive: Boolean(entry.privacyActive),
          } : { access: 'none', expiresAt: null, locked: false, lockedReason: '', privacyActive: false },
        });
        return;
      }
      case 'connect':
        connectBroker(Number(msg.port), String(msg.token || state.token || ''));
        sendResponse({ ok: true });
        return;
      case 'disconnect':
        disconnectBroker();
        sendResponse({ ok: true });
        return;
      case 'setTabAccess':
        sendResponse(await authorizeTab(Number(msg.tabId), msg.access, 'popup'));
        return;
      case 'clearPrivacy': {
        const tabId = Number(msg.tabId);
        const entry = state.tabs.get(tabId);
        if (entry) {
          entry.privacyActive = false;
          await setPrivacyCurtain(tabId, false, '');
        }
        sendResponse({ ok: true });
        return;
      }
      case 'halt':
        await haltAll('用户在扩展弹窗触发全局急停');
        sendResponse({ ok: true });
        return;
      default:
        sendResponse({ ok: false, message: 'unknown message' });
    }
  })();
  return true;
});

void loadSession();

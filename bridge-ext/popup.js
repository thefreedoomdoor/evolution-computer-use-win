// bridge-ext/popup.js
import { formatRemaining, isForbiddenUrl } from './guard.js';

const $ = id => document.getElementById(id);

let activeTab = null;

function send(msg) {
  return new Promise(resolve => chrome.runtime.sendMessage(msg, resolve));
}

async function getActiveTab() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs && tabs[0] ? tabs[0] : null;
}

function render(state) {
  const badge = $('connBadge');
  if (state.halted) {
    badge.className = 'badge err';
    badge.textContent = '已急停';
  } else if (state.connected) {
    badge.className = 'badge ok';
    badge.textContent = `已连接 :${state.port}`;
  } else if (state.connecting) {
    badge.className = 'badge warn';
    badge.textContent = '连接中…';
  } else {
    badge.className = 'badge';
    badge.textContent = '未连接';
  }

  if (state.port && !$('portInput').value) $('portInput').value = String(state.port);
  $('connectBtn').textContent = state.connected ? '断开' : '连接';
  $('connectBtn').dataset.connected = state.connected ? '1' : '0';

  const errEl = $('errorText');
  if (state.lastError) {
    errEl.hidden = false;
    errEl.textContent = state.lastError;
  } else if (!state.connected && state.hasToken && !state.halted) {
    errEl.hidden = false;
    errEl.textContent = '连接已断开，点「连接」可使用当前会话配对码重新连回（已锁定标签页须手动重新授权）。';
  } else {
    errEl.hidden = true;
    errEl.textContent = '';
  }

  const forbidden = !activeTab || activeTab.incognito || isForbiddenUrl(activeTab.url || '');
  $('tabTitle').textContent = !activeTab
    ? '未找到活动标签页'
    : activeTab.incognito
      ? '无痕窗口（已禁止接入）'
      : `${activeTab.title || '（无标题）'} · ${activeTab.url || ''}`;

  const access = (state.tab && state.tab.access) || 'none';
  for (const [id, mode] of [['btnNone', 'none'], ['btnRo', 'readonly'], ['btnRw', 'readwrite']]) {
    const el = $(id);
    el.className = access === mode ? 'active' : '';
    el.disabled = mode !== 'none' && (!state.connected || forbidden);
  }

  const statusLines = [];
  if (forbidden && activeTab) statusLines.push(activeTab.incognito ? '无痕窗口永不暴露给桥接。' : '此页面为受保护协议，不可授权。');
  else if (state.tab && state.tab.locked) statusLines.push(`已锁定（${state.tab.lockedReason || '用户取消了调试'}），点「仅只读」或「允许读写」可重新授权。`);
  else if (access !== 'none' && state.tab.expiresAt) statusLines.push(`当前：${access === 'readonly' ? '仅只读' : '允许读写'} · 剩余 ${formatRemaining(state.tab.expiresAt)}`);
  else statusLines.push('当前标签页未授权，Agent 不可见。');
  if (state.tab && state.tab.privacyActive) statusLines.push('隐私幕布已启用：截图与 DOM 读取已暂停。');
  $('tabStatus').textContent = statusLines.join(' ');

  $('revokeBtn').hidden = access === 'none';
  $('resumeBtn').hidden = !(state.tab && state.tab.privacyActive);
}

async function refresh() {
  activeTab = await getActiveTab();
  const state = await send({ type: 'getState', tabId: activeTab ? activeTab.id : undefined });
  if (state) render(state);
}

$('connectBtn').addEventListener('click', async () => {
  if ($('connectBtn').dataset.connected === '1') {
    await send({ type: 'disconnect' });
  } else {
    const port = Number($('portInput').value);
    const token = $('tokenInput').value.trim();
    await send({ type: 'connect', port, token });
  }
  setTimeout(refresh, 250);
});

for (const [id, mode] of [['btnNone', 'none'], ['btnRo', 'readonly'], ['btnRw', 'readwrite']]) {
  $(id).addEventListener('click', async () => {
    if (!activeTab) return;
    if (mode === 'readwrite' && !confirm('确定允许 Agent 点击并输入当前标签页？（密码/OTP/支付控件仍会被拦截并开启隐私幕布）')) {
      return;
    }
    const res = await send({ type: 'setTabAccess', tabId: activeTab.id, access: mode });
    if (res && res.ok === false && res.message) {
      $('errorText').hidden = false;
      $('errorText').textContent = res.message;
    }
    await refresh();
  });
}

$('revokeBtn').addEventListener('click', async () => {
  if (!activeTab) return;
  await send({ type: 'setTabAccess', tabId: activeTab.id, access: 'none' });
  await refresh();
});

$('resumeBtn').addEventListener('click', async () => {
  if (!activeTab) return;
  await send({ type: 'clearPrivacy', tabId: activeTab.id });
  await refresh();
});

$('haltBtn').addEventListener('click', async () => {
  await send({ type: 'halt' });
  await refresh();
});

void refresh();
setInterval(refresh, 1000);

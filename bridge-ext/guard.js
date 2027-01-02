// bridge-ext/guard.js
// Pure deterministic safety guards shared by the MV3 service worker and Node unit tests.

export const DEFAULT_TTL_MS = 30 * 60 * 1000;

const FORBIDDEN_PROTOCOLS = new Set([
  'chrome:',
  'edge:',
  'file:',
  'chrome-extension:',
  'extension:',
  'edge-extension:',
  'moz-extension:',
  'devtools:',
  'view-source:',
  'javascript:',
  'data:',
  'about:',
]);

export function isForbiddenUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (FORBIDDEN_PROTOCOLS.has(proto)) return true;
    return proto !== 'http:' && proto !== 'https:';
  } catch {
    return true;
  }
}

export function isLoopbackPort(port) {
  return Number.isSafeInteger(port) && port >= 1 && port <= 65535;
}

export function isCommandAllowedInMode(access, action, params) {
  if (access !== 'readonly' && access !== 'readwrite') {
    return { ok: false, code: 'BRIDGE_TAB_NOT_AUTHORIZED', message: '该标签页尚未授权或授权已失效' };
  }
  if (action === 'open') {
    return { ok: false, code: 'BRIDGE_READ_ONLY', message: '桥接标签页禁止导航到新网址' };
  }
  if (action === 'bringToFront') {
    return { ok: false, code: 'BRIDGE_READ_ONLY', message: '桥接模式不抢占或切换浏览器焦点' };
  }
  if (access === 'readonly') {
    if (action === 'click' || action === 'type' || action === 'press' || action === 'evaluate') {
      return { ok: false, code: 'BRIDGE_READ_ONLY', message: `当前标签页为只读授权，拒绝执行 ${action}` };
    }
    if (action === 'scroll' && params && params.target !== undefined) {
      return { ok: false, code: 'BRIDGE_READ_ONLY', message: '只读授权仅支持视图滚动，不支持指定元素滚动' };
    }
  }
  return { ok: true };
}

const OTP_PATTERN = /(one[-_\s]?time[-_\s]?(code|pass)|otp|2fa|mfa|totp|verification[-_\s]?code|captcha|验证码|动态口令|校验码|短信码)/i;
const PAYMENT_PATTERN = /(pay\s*now|confirm\s*(payment|transfer|order)|place\s*order|checkout|submit\s*payment|立即支付|确认支付|确认转账|提交订单|付款|转账|支付密码|银行卡|cvv|cvc)/i;

/**
 * Inspects a target DOM element descriptor before dispatching click/type.
 * Returns `{ kind, prompt }` when the control must be blocked and handed off to the user.
 */
export function detectSensitiveControl(info) {
  if (!info || typeof info !== 'object') return null;
  const tag = String(info.tag || '').toLowerCase();
  const type = String(info.type || '').toLowerCase();
  const autocomplete = String(info.autocomplete || '').toLowerCase();
  const combined = [info.name, info.id, info.ariaLabel, info.placeholder, info.text, info.role]
    .filter(v => typeof v === 'string' && v.trim())
    .join(' ');

  if (tag === 'input' && type === 'password') {
    return { kind: 'password', prompt: '检测到密码输入框，已启用隐私幕布，请手动输入密码后点击继续' };
  }
  if (autocomplete.includes('one-time-code') || (tag === 'input' && OTP_PATTERN.test(combined))) {
    return { kind: 'otp', prompt: '检测到验证码/动态口令输入框，已启用隐私幕布，请手动填写后点击继续' };
  }
  if (
    autocomplete.includes('cc-number')
    || autocomplete.includes('cc-csc')
    || autocomplete.includes('cc-exp')
    || PAYMENT_PATTERN.test(combined)
  ) {
    return { kind: 'payment', prompt: '检测到支付或确认转账控件，已启用隐私幕布，请由你亲自核对并操作' };
  }
  return null;
}

export function formatRemaining(expiresAtMs, nowMs = Date.now()) {
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) return '已过期';
  const totalSec = Math.ceil((expiresAtMs - nowMs) / 1000);
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}:${String(sec).padStart(2, '0')}`;
}

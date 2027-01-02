// src/browser/bridgeBroker.ts
// Loopback-only WebSocket broker for the lightweight MV3 Browser Bridge extension.
// Zero runtime dependencies (uses node:http + node:crypto RFC 6455 framing).
// Security invariants:
//   - Binds strictly to 127.0.0.1 on an ephemeral port (only when explicitly started).
//   - Constant-time pairing token authentication before any command/state message is accepted.
//   - Incognito tabs are never admitted or exposed.
//   - Non-http(s) privileged URLs (chrome://, edge://, file://, extension pages) are denied.
//   - Deterministic permission matrix enforced here in 0ms, independent of model prompts.
//   - Debugger detach by user puts the tab into a persistent locked state until explicit re-authorization.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { join } from 'node:path';
import { durableWrite } from '../shared/files.ts';
import type { Condition, ExtractSpec, Target } from '../procedures/format.ts';
import type { DialogNote, Page, Row, ShotOverlayOptions, ShotOverlayResult } from './page.ts';

export const BRIDGE_PORT_FILE = 'bridge-port.json';
export const BRIDGE_STATE_FILE = 'bridge-state.json';
export const BRIDGE_CONTROL_FILE = 'bridge-control.json';
export const BRIDGE_OWNER_LOCK_FILE = 'bridge-owner.lock';
export const BRIDGE_WS_PATH = '/bridge';
export const DEFAULT_BRIDGE_TTL_MS = 30 * 60 * 1000;
export const DEFAULT_BRIDGE_AUTH_TIMEOUT_MS = 5_000;
export const DEFAULT_BRIDGE_COMMAND_TIMEOUT_MS = 15_000;
export const DEFAULT_BRIDGE_MAX_MESSAGE_BYTES = 16 * 1024 * 1024;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export type BridgeAccess = 'none' | 'readonly' | 'readwrite';

export type BridgeBrokerErrorCode =
  | 'BRIDGE_NOT_READY'
  | 'BRIDGE_TAB_MISSING'
  | 'BRIDGE_TAB_NOT_AUTHORIZED'
  | 'BRIDGE_TAB_LOCKED'
  | 'BRIDGE_READ_ONLY'
  | 'BRIDGE_EVAL_DISABLED'
  | 'BRIDGE_FORBIDDEN_URL'
  | 'BRIDGE_AUTH_FAILED'
  | 'BRIDGE_HALTED'
  | 'BRIDGE_SENSITIVE_BLOCKED'
  | 'BRIDGE_TIMEOUT';

export type BridgeSensitiveKind = 'password' | 'otp' | 'payment';

export interface BridgeSensitiveEvent {
  tabId: string;
  origin: string;
  kind: BridgeSensitiveKind;
  action: 'click' | 'type';
  prompt: string;
}

export class BridgeBrokerError extends Error {
  readonly code: BridgeBrokerErrorCode;
  readonly detail: string;
  readonly sensitive?: BridgeSensitiveEvent;

  constructor(code: BridgeBrokerErrorCode, detail: string, sensitive?: BridgeSensitiveEvent) {
    super(`${code}：${detail}`);
    this.name = 'BridgeBrokerError';
    this.code = code;
    this.detail = detail;
    if (sensitive) this.sensitive = sensitive;
  }
}

export interface BridgeAuthorizedTab {
  id: string;
  title: string;
  url: string;
  origin: string;
  access: 'readonly' | 'readwrite';
  grantedAt: string;
  expiresAt: string;
  locked: false;
}

export interface BridgeTabSnapshot {
  id: string;
  title: string;
  url: string;
  origin: string;
  access: BridgeAccess;
  grantedAt: number | null;
  expiresAt: number | null;
  locked: boolean;
  lockedReason?: string;
}

export interface BridgePortFile {
  version: 1;
  host: '127.0.0.1';
  port: number;
  path: string;
  pairingToken: string;
  pid: number;
  startedAt: string;
}

export interface BridgeStateFile {
  version: 1;
  updatedAt: string;
  port: number | null;
  connected: boolean;
  halted: boolean;
  tabs: BridgeTabSnapshot[];
}

export function readBridgePortFile(dataDir: string): BridgePortFile | null {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, BRIDGE_PORT_FILE), 'utf8').replace(/^\uFEFF/, '')) as unknown;
    if (!isRecord(raw) || raw['host'] !== '127.0.0.1') return null;
    if (typeof raw['port'] !== 'number' || !Number.isSafeInteger(raw['port']) || raw['port'] < 1 || raw['port'] > 65535) return null;
    if (typeof raw['pairingToken'] !== 'string' || !raw['pairingToken']) return null;
    return raw as unknown as BridgePortFile;
  } catch {
    return null;
  }
}

export type BridgeCommandAction =
  | 'read'
  | 'delta'
  | 'brief'
  | 'location'
  | 'click'
  | 'type'
  | 'press'
  | 'scroll'
  | 'wait'
  | 'has'
  | 'extract'
  | 'evaluate'
  | 'shot'
  | 'shotOverlay';

export interface BridgeBrokerOptions {
  dataDir?: string;
  /** Defaults to 0 (ephemeral loopback port). */
  port?: number;
  /** Override initial pairing token (defaults to 24 random bytes base64url). */
  pairingToken?: string;
  /** Default tab authorization TTL in ms (defaults to 30 minutes). */
  defaultTtlMs?: number;
  /** Advanced opt-in: allow `page_eval` on `readwrite` tabs (defaults to false). */
  allowEval?: boolean;
  /** Timeout for initial `hello` auth frame after WS upgrade. */
  authTimeoutMs?: number;
  /** Timeout for each command sent to the extension. */
  commandTimeoutMs?: number;
  /** Max inbound WS message payload size in bytes. */
  maxMessageBytes?: number;
  /** Inject clock for deterministic TTL tests. */
  now?: () => number;
  /** Called after any read-class call on an authorized bridge tab. */
  onRead?: (info: { tabId: string; origin: string; url: string; action: BridgeCommandAction }) => void;
  /** Called when the extension reports a password/OTP/payment control interception. */
  onSensitiveBlocked?: (event: BridgeSensitiveEvent) => void;
  /** Called when halt is triggered (from extension popup or host). */
  onHalt?: (reason: string) => void;
  /** Called when a user cancels the debugger banner or a tab becomes locked. */
  onTabLocked?: (info: { tabId: string; reason: string }) => void;
  /** Optional custom ACL hardening hook invoked after writing bridge-port.json. */
  protectPortFile?: (filePath: string) => void;
  /** Optional origin allowlist override for tests. */
  isOriginAllowed?: (origin: string | undefined) => boolean;
}

interface TabEntry {
  id: string;
  title: string;
  url: string;
  origin: string;
  access: BridgeAccess;
  grantedAt: number | null;
  expiresAt: number | null;
  locked: boolean;
  lockedReason?: string;
}

interface PendingCommand {
  tabId: string;
  action: BridgeCommandAction;
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface WsClient {
  socket: Duplex;
  authenticated: boolean;
  authTimer: ReturnType<typeof setTimeout>;
  closed: boolean;
  name?: string;
  version?: string;
  buffer: Buffer;
  fragments: Buffer[];
  fragmentOpcode: number | null;
  sendJson(payload: Record<string, unknown>): void;
  close(code?: number, reason?: string): void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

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

export function isForbiddenBridgeUrl(rawUrl: string): boolean {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return /^([a-z][a-z0-9+.-]*):/i.test(trimmed) && !/^https?:/i.test(trimmed);
  }
  const proto = parsed.protocol.toLowerCase();
  if (FORBIDDEN_PROTOCOLS.has(proto)) return true;
  return proto !== 'http:' && proto !== 'https:';
}

export function bridgeOriginOf(rawUrl: string): string {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

export function isAllowedBridgeOrigin(origin: string | undefined): boolean {
  if (origin === undefined || origin === '') return true;
  const lower = origin.trim().toLowerCase();
  if (lower === 'null') return false;
  return lower.startsWith('chrome-extension://')
    || lower.startsWith('edge-extension://')
    || lower.startsWith('extension://');
}

function generateToken(): string {
  return randomBytes(24).toString('base64url');
}

function tokensEqual(expected: string, provided: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

function encodeCloseFrame(code: number, reason: string): Buffer {
  const reasonBuf = Buffer.from(reason, 'utf8').subarray(0, 120);
  const payload = Buffer.alloc(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  reasonBuf.copy(payload, 2);
  return encodeWsFrame(0x8, payload);
}

function rejectUpgrade(socket: Duplex, status: number, text: string): void {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(text)}\r\n\r\n${text}`);
  } catch { /* socket closed */ }
  socket.destroy();
}

function isSensitiveKind(value: unknown): BridgeSensitiveKind | null {
  return value === 'password' || value === 'otp' || value === 'payment' ? value : null;
}

const KNOWN_ERROR_CODES = new Set<BridgeBrokerErrorCode>([
  'BRIDGE_NOT_READY',
  'BRIDGE_TAB_MISSING',
  'BRIDGE_TAB_NOT_AUTHORIZED',
  'BRIDGE_TAB_LOCKED',
  'BRIDGE_READ_ONLY',
  'BRIDGE_EVAL_DISABLED',
  'BRIDGE_FORBIDDEN_URL',
  'BRIDGE_AUTH_FAILED',
  'BRIDGE_HALTED',
  'BRIDGE_SENSITIVE_BLOCKED',
  'BRIDGE_TIMEOUT',
]);

function normalizeCommandError(raw: unknown, tabId: string, origin: string, action: BridgeCommandAction): Error {
  const obj = isRecord(raw) ? raw : {};
  const code = typeof obj['code'] === 'string' && KNOWN_ERROR_CODES.has(obj['code'] as BridgeBrokerErrorCode)
    ? (obj['code'] as BridgeBrokerErrorCode)
    : null;
  const message = typeof obj['message'] === 'string' && obj['message'].trim()
    ? obj['message'].trim()
    : '桥接扩展执行失败';
  if (code === 'BRIDGE_SENSITIVE_BLOCKED' && (action === 'click' || action === 'type')) {
    const kind = isSensitiveKind(obj['kind']) ?? 'password';
    const prompt = typeof obj['prompt'] === 'string' && obj['prompt'].trim()
      ? obj['prompt'].trim()
      : '检测到敏感输入框或支付确认控件，请先在浏览器中手动完成操作';
    return new BridgeBrokerError('BRIDGE_SENSITIVE_BLOCKED', prompt, { tabId, origin, kind, action, prompt });
  }
  if (code) return new BridgeBrokerError(code, message);
  return new Error(message);
}

export class BridgeBroker {
  private readonly dataDir: string | undefined;
  private readonly requestedPort: number;
  private readonly defaultTtlMs: number;
  private readonly authTimeoutMs: number;
  private readonly commandTimeoutMs: number;
  private readonly maxMessageBytes: number;
  private readonly now: () => number;
  private readonly onRead: BridgeBrokerOptions['onRead'];
  private readonly onSensitiveBlocked: BridgeBrokerOptions['onSensitiveBlocked'];
  private readonly onHalt: BridgeBrokerOptions['onHalt'];
  private readonly onTabLocked: BridgeBrokerOptions['onTabLocked'];
  private readonly protectPortFile: BridgeBrokerOptions['protectPortFile'];
  private readonly isOriginAllowed: (origin: string | undefined) => boolean;

  private pairingToken: string;
  private allowEval: boolean;
  private server: Server | null = null;
  private boundPort: number | null = null;
  private activeClient: WsClient | null = null;
  private readonly clients = new Set<WsClient>();
  private readonly tabs = new Map<string, TabEntry>();
  private readonly pending = new Map<string, PendingCommand>();
  private seq = 0;
  private halted = false;
  private startedAt: string | null = null;

  constructor(options: BridgeBrokerOptions = {}) {
    this.dataDir = options.dataDir;
    this.requestedPort = options.port ?? 0;
    this.pairingToken = options.pairingToken ?? generateToken();
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_BRIDGE_TTL_MS;
    this.allowEval = options.allowEval === true;
    this.authTimeoutMs = options.authTimeoutMs ?? DEFAULT_BRIDGE_AUTH_TIMEOUT_MS;
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_BRIDGE_COMMAND_TIMEOUT_MS;
    this.maxMessageBytes = options.maxMessageBytes ?? DEFAULT_BRIDGE_MAX_MESSAGE_BYTES;
    this.now = options.now ?? (() => Date.now());
    this.onRead = options.onRead;
    this.onSensitiveBlocked = options.onSensitiveBlocked;
    this.onHalt = options.onHalt;
    this.onTabLocked = options.onTabLocked;
    this.protectPortFile = options.protectPortFile;
    this.isOriginAllowed = options.isOriginAllowed ?? isAllowedBridgeOrigin;
  }

  get port(): number | null { return this.boundPort; }
  get running(): boolean { return this.server !== null && this.boundPort !== null; }
  get connected(): boolean { return this.activeClient !== null && !this.activeClient.closed && this.activeClient.authenticated; }
  get isHalted(): boolean { return this.halted; }
  get token(): string { return this.pairingToken; }

  setAllowEval(allowed: boolean): void {
    this.allowEval = allowed === true;
  }

  getAllowEval(): boolean {
    return this.allowEval;
  }

  clearHalt(): void {
    if (!this.halted) return;
    this.halted = false;
    for (const client of this.clients) {
      if (client.authenticated && !client.closed) {
        client.sendJson({ type: 'haltCleared' });
      }
    }
    this.writeStateFile();
  }

  /** Ask the connected extension to lift the privacy curtain on a specific tab after handoff completes. */
  clearPrivacy(tabId: string): boolean {
    if (!this.activeClient || this.activeClient.closed || !this.activeClient.authenticated) return false;
    this.activeClient.sendJson({ type: 'clearPrivacy', tabId });
    return true;
  }

  /**
   * Rotate the one-time pairing token, persist bridge-port.json/bridge-state.json if running,
   * revoke all existing tab authorizations (zero trust after rotation), and drop old connections.
   * When `nextToken` is supplied by trusted local control, adopt it verbatim so pref/port/UI stay identical.
   */
  rotatePairingToken(nextToken?: string): string {
    const clean = typeof nextToken === 'string' && nextToken.trim() ? nextToken.trim().slice(0, 128) : '';
    this.pairingToken = clean || generateToken();
    for (const entry of this.tabs.values()) {
      entry.access = 'none';
      entry.grantedAt = null;
      entry.expiresAt = null;
    }
    this.rejectAllPending(new BridgeBrokerError('BRIDGE_AUTH_FAILED', '配对码已重置，请重新配对并授权标签页'));
    this.writePortFile();
    for (const client of [...this.clients]) {
      if (client.authenticated && !client.closed) {
        client.sendJson({ type: 'halted', reason: '配对码已重置，请重新配对' });
      }
      client.close(4001, 'pairing token rotated');
    }
    this.writeStateFile();
    return this.pairingToken;
  }

  private portFilePath(): string | null {
    return this.dataDir ? join(this.dataDir, BRIDGE_PORT_FILE) : null;
  }

  private writePortFile(): void {
    const filePath = this.portFilePath();
    if (!filePath || this.boundPort === null || !this.startedAt) return;
    mkdirSync(this.dataDir!, { recursive: true });
    const payload: BridgePortFile = {
      version: 1,
      host: '127.0.0.1',
      port: this.boundPort,
      path: BRIDGE_WS_PATH,
      pairingToken: this.pairingToken,
      pid: process.pid,
      startedAt: this.startedAt,
    };
    durableWrite(filePath, JSON.stringify(payload, null, 2) + '\n');
    if (this.protectPortFile) {
      this.protectPortFile(filePath);
    } else {
      try { chmodSync(filePath, 0o600); } catch { /* best effort on Windows */ }
    }
  }

  private removePortFile(): void {
    const filePath = this.portFilePath();
    if (!filePath) return;
    try { rmSync(filePath, { force: true }); } catch { /* best effort */ }
    if (this.dataDir) {
      try { rmSync(join(this.dataDir, BRIDGE_STATE_FILE), { force: true }); } catch { /* best effort */ }
    }
  }

  private writeStateFile(): void {
    if (!this.dataDir) return;
    mkdirSync(this.dataDir, { recursive: true });
    const payload: BridgeStateFile = {
      version: 1,
      updatedAt: new Date(this.now()).toISOString(),
      port: this.boundPort,
      connected: this.connected,
      halted: this.halted,
      tabs: this.listAllTabSnapshots(),
    };
    try {
      durableWrite(join(this.dataDir, BRIDGE_STATE_FILE), JSON.stringify(payload, null, 2) + '\n');
    } catch { /* best effort UI telemetry */ }
  }

  async start(): Promise<{ host: '127.0.0.1'; port: number; path: string; pairingToken: string }> {
    if (this.server && this.boundPort !== null) {
      return { host: '127.0.0.1', port: this.boundPort, path: BRIDGE_WS_PATH, pairingToken: this.pairingToken };
    }
    const server = createServer((_req, res) => {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
    });
    server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.requestedPort, '127.0.0.1');
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      server.close();
      throw new BridgeBrokerError('BRIDGE_NOT_READY', '本地桥接服务启动失败：无法获取监听端口');
    }
    this.server = server;
    this.boundPort = addr.port;
    this.startedAt = new Date(this.now()).toISOString();
    this.halted = false;
    this.writePortFile();
    this.writeStateFile();
    return { host: '127.0.0.1', port: addr.port, path: BRIDGE_WS_PATH, pairingToken: this.pairingToken };
  }

  async stop(): Promise<void> {
    this.rejectAllPending(new BridgeBrokerError('BRIDGE_NOT_READY', '日常浏览器桥接已停止'));
    for (const client of [...this.clients]) {
      client.close(1001, 'broker stopping');
    }
    this.clients.clear();
    this.activeClient = null;
    this.tabs.clear();
    const server = this.server;
    this.server = null;
    this.boundPort = null;
    this.startedAt = null;
    this.removePortFile();
    if (server) {
      await new Promise<void>(resolve => {
        server.close(() => resolve());
      });
    }
  }

  /** Emergency stop: revoke all tab authorizations, cancel pending commands, notify client. */
  halt(reason = '用户触发全局急停'): void {
    const hadActiveTabs = [...this.tabs.values()].some(entry => entry.access !== 'none');
    const wasHalted = this.halted;
    this.halted = true;
    for (const entry of this.tabs.values()) {
      entry.access = 'none';
      entry.grantedAt = null;
      entry.expiresAt = null;
    }
    const hadPending = this.pending.size > 0;
    this.rejectAllPending(new BridgeBrokerError('BRIDGE_HALTED', reason));
    for (const client of this.clients) {
      if (client.authenticated && !client.closed) {
        client.sendJson({ type: 'halted', reason });
      }
    }
    if (!wasHalted || hadActiveTabs || hadPending) {
      this.writeStateFile();
      this.onHalt?.(reason);
    }
  }

  /** Explicitly revoke one tab's authorization. */
  revokeTab(tabId: string, reason = '用户已收回该标签页授权'): boolean {
    const entry = this.tabs.get(tabId);
    if (!entry) return false;
    entry.access = 'none';
    entry.grantedAt = null;
    entry.expiresAt = null;
    this.rejectPendingForTab(tabId, new BridgeBrokerError('BRIDGE_TAB_NOT_AUTHORIZED', reason));
    if (this.activeClient && this.activeClient.authenticated && !this.activeClient.closed) {
      this.activeClient.sendJson({ type: 'revoked', tabId, reason });
    }
    this.writeStateFile();
    return true;
  }

  /** Explicitly authorize or re-authorize a tab (used by tests or trusted local control). */
  authorizeTab(input: {
    id: string;
    title?: string;
    url: string;
    access: BridgeAccess;
    incognito?: boolean;
    ttlMs?: number;
    unlock?: boolean;
  }): BridgeTabSnapshot {
    if (input.incognito) {
      throw new BridgeBrokerError('BRIDGE_TAB_NOT_AUTHORIZED', '无痕窗口禁止接入日常浏览器桥接');
    }
    if (input.access !== 'none' && isForbiddenBridgeUrl(input.url)) {
      throw new BridgeBrokerError('BRIDGE_FORBIDDEN_URL', `禁止授权受保护页面：${input.url}`);
    }
    const existing = this.tabs.get(input.id);
    if (existing?.locked && input.unlock !== true && input.access !== 'none') {
      throw new BridgeBrokerError('BRIDGE_TAB_LOCKED', `标签页 ${input.id} 已锁定（${existing.lockedReason ?? '用户取消了调试'}），请在扩展弹窗手动重新授权`);
    }
    if (this.halted && input.access !== 'none') {
      throw new BridgeBrokerError('BRIDGE_HALTED', '日常浏览器桥接处于急停状态，请先解除急停后再授权');
    }
    const nowMs = this.now();
    const ttl = typeof input.ttlMs === 'number' && Number.isFinite(input.ttlMs) && input.ttlMs > 0
      ? Math.min(input.ttlMs, 24 * 60 * 60 * 1000)
      : this.defaultTtlMs;
    const entry: TabEntry = {
      id: input.id,
      title: input.title ?? existing?.title ?? '',
      url: input.url,
      origin: bridgeOriginOf(input.url),
      access: input.access,
      grantedAt: input.access === 'none' ? null : nowMs,
      expiresAt: input.access === 'none' ? null : nowMs + ttl,
      locked: input.unlock ? false : (existing?.locked ?? false),
      ...((input.unlock ? undefined : existing?.lockedReason) ? { lockedReason: existing!.lockedReason! } : {}),
    };
    this.tabs.set(input.id, entry);
    if (input.access === 'none') {
      this.rejectPendingForTab(input.id, new BridgeBrokerError('BRIDGE_TAB_NOT_AUTHORIZED', `标签页 ${input.id} 未授权`));
    }
    this.writeStateFile();
    return this.toSnapshot(entry);
  }

  private expireIfNeeded(entry: TabEntry): void {
    if (entry.access !== 'none' && entry.expiresAt !== null && this.now() >= entry.expiresAt) {
      entry.access = 'none';
      entry.grantedAt = null;
      entry.expiresAt = null;
      this.rejectPendingForTab(entry.id, new BridgeBrokerError('BRIDGE_TAB_NOT_AUTHORIZED', `标签页 ${entry.id} 授权已过期，请在扩展弹窗重新授权`));
    }
  }

  private toSnapshot(entry: TabEntry): BridgeTabSnapshot {
    this.expireIfNeeded(entry);
    return {
      id: entry.id,
      title: entry.title,
      url: entry.url,
      origin: entry.origin,
      access: entry.access,
      grantedAt: entry.grantedAt,
      expiresAt: entry.expiresAt,
      locked: entry.locked,
      ...(entry.lockedReason ? { lockedReason: entry.lockedReason } : {}),
    };
  }

  /** Authorized, non-expired, non-locked tabs only; `none` and locked tabs are invisible here. */
  listAuthorizedTabs(): BridgeAuthorizedTab[] {
    if (this.halted) return [];
    const out: BridgeAuthorizedTab[] = [];
    for (const entry of this.tabs.values()) {
      this.expireIfNeeded(entry);
      if (entry.locked || entry.access === 'none' || entry.expiresAt === null || entry.grantedAt === null) continue;
      if (isForbiddenBridgeUrl(entry.url)) continue;
      out.push({
        id: entry.id,
        title: entry.title,
        url: entry.url,
        origin: entry.origin,
        access: entry.access,
        grantedAt: new Date(entry.grantedAt).toISOString(),
        expiresAt: new Date(entry.expiresAt).toISOString(),
        locked: false,
      });
    }
    return out;
  }

  /** Full snapshot including locked tabs for the DSH settings page status view. */
  listAllTabSnapshots(): BridgeTabSnapshot[] {
    const out: BridgeTabSnapshot[] = [];
    for (const entry of this.tabs.values()) {
      const snap = this.toSnapshot(entry);
      if (snap.access !== 'none' || snap.locked) out.push(snap);
    }
    return out;
  }

  /** Check whether a tab is currently authorized and eligible for the requested action. */
  assertActionAllowed(tabId: string, action: BridgeCommandAction | 'open' | 'bringToFront', options: { hasTarget?: boolean } = {}): TabEntry {
    if (this.halted) {
      throw new BridgeBrokerError('BRIDGE_HALTED', '日常浏览器桥接已急停，所有操作已暂停');
    }
    const entry = this.tabs.get(tabId);
    if (!entry) {
      throw new BridgeBrokerError('BRIDGE_TAB_NOT_AUTHORIZED', `标签页 ${tabId} 未授权，请先在浏览器桥接扩展弹窗中授权`);
    }
    if (entry.locked) {
      throw new BridgeBrokerError('BRIDGE_TAB_LOCKED', `标签页 ${tabId} 已锁定（${entry.lockedReason ?? '用户取消了调试'}），请在扩展弹窗手动重新授权`);
    }
    this.expireIfNeeded(entry);
    if (entry.access === 'none') {
      throw new BridgeBrokerError('BRIDGE_TAB_NOT_AUTHORIZED', `标签页 ${tabId} 未授权或授权已过期，请在扩展弹窗重新授权`);
    }
    if (isForbiddenBridgeUrl(entry.url)) {
      throw new BridgeBrokerError('BRIDGE_FORBIDDEN_URL', `禁止访问受保护页面：${entry.url}`);
    }
    // Navigation and focus-stealing are never allowed on a bridged tab.
    if (action === 'open') {
      throw new BridgeBrokerError('BRIDGE_READ_ONLY', '日常浏览器桥接禁止在已授权标签页中导航到新网址；page_open 会使用内置隔离浏览器');
    }
    if (action === 'bringToFront') {
      throw new BridgeBrokerError('BRIDGE_READ_ONLY', '日常浏览器桥接不主动抢占或切换浏览器窗口焦点');
    }
    if (action === 'evaluate') {
      if (entry.access === 'readonly') {
        throw new BridgeBrokerError('BRIDGE_READ_ONLY', '当前标签页为只读授权，禁止执行 page_eval');
      }
      if (!this.allowEval) {
        throw new BridgeBrokerError('BRIDGE_EVAL_DISABLED', '默认禁止在日常浏览器执行任意脚本（page_eval），需在高级设置中显式解锁');
      }
      return entry;
    }
    if (entry.access === 'readonly') {
      if (action === 'click' || action === 'type' || action === 'press') {
        throw new BridgeBrokerError('BRIDGE_READ_ONLY', `当前标签页为只读授权，拒绝执行 ${action}`);
      }
      if (action === 'scroll' && options.hasTarget) {
        throw new BridgeBrokerError('BRIDGE_READ_ONLY', '只读授权仅支持视图滚动，不支持指定元素滚动');
      }
    }
    return entry;
  }

  private async sendCommand<T>(tabId: string, action: BridgeCommandAction, params: Record<string, unknown>, options: { hasTarget?: boolean; isRead?: boolean } = {}): Promise<T> {
    const entry = this.assertActionAllowed(tabId, action, options);
    const client = this.activeClient;
    if (!client || client.closed || !client.authenticated) {
      throw new BridgeBrokerError('BRIDGE_NOT_READY', '日常浏览器桥接扩展未连接，请先在 Edge/Chrome 中打开扩展弹窗并完成配对');
    }
    const id = `cmd-${++this.seq}`;
    const origin = entry.origin;
    const url = entry.url;
    const value = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeBrokerError('BRIDGE_TIMEOUT', `桥接命令 ${action} 超时（${Math.round(this.commandTimeoutMs / 1000)} 秒）`));
      }, this.commandTimeoutMs);
      timer.unref?.();
      this.pending.set(id, { tabId, action, resolve, reject, timer });
      try {
        client.sendJson({ type: 'command', id, tabId, action, params });
      } catch {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new BridgeBrokerError('BRIDGE_NOT_READY', '日常浏览器桥接连接已断开'));
      }
    });
    if (options.isRead) {
      this.onRead?.({ tabId, origin, url, action });
    }
    return value as T;
  }

  /** Build a `Page` adapter backed by this broker with full permission enforcement. */
  createPage(tabId: string): Page {
    const broker = this;
    return {
      async open() {
        broker.assertActionAllowed(tabId, 'open');
      },
      async read(options) {
        return await broker.sendCommand<string>(tabId, 'read', options ? { ...options } : {}, { isRead: true });
      },
      async delta() {
        return await broker.sendCommand<string>(tabId, 'delta', {}, { isRead: true });
      },
      async brief() {
        return await broker.sendCommand<string>(tabId, 'brief', {}, { isRead: true });
      },
      async location() {
        return await broker.sendCommand<string>(tabId, 'location', {}, { isRead: true });
      },
      async click(target: Target) {
        await broker.sendCommand<void>(tabId, 'click', { target });
      },
      async type(target: Target, text: string) {
        await broker.sendCommand<void>(tabId, 'type', { target, text });
      },
      async press(key: string) {
        await broker.sendCommand<void>(tabId, 'press', { key });
      },
      async scroll(direction: 'up' | 'down', target?: Target) {
        const hasTarget = target !== undefined;
        await broker.sendCommand<void>(tabId, 'scroll', target ? { direction, target } : { direction }, { hasTarget });
      },
      async wait(condition: Condition, timeoutMs: number, signal?: AbortSignal) {
        signal?.throwIfAborted();
        await broker.sendCommand<void>(tabId, 'wait', { condition, timeoutMs });
      },
      async has(condition: Condition) {
        return await broker.sendCommand<boolean>(tabId, 'has', { condition }, { isRead: true });
      },
      async extract(spec: ExtractSpec) {
        return await broker.sendCommand<Row[]>(tabId, 'extract', { spec }, { isRead: true });
      },
      async evaluate(script: string, args: Record<string, unknown>) {
        return await broker.sendCommand<unknown>(tabId, 'evaluate', { script, args });
      },
      async shot() {
        const raw = await broker.sendCommand<string>(tabId, 'shot', {}, { isRead: true });
        return Buffer.from(raw, 'base64');
      },
      async shotOverlay(options: ShotOverlayOptions): Promise<ShotOverlayResult> {
        const raw = await broker.sendCommand<{ png: string; text: string; marks?: ShotOverlayResult['marks'] }>(
          tabId,
          'shotOverlay',
          { ...options },
          { isRead: true },
        );
        return {
          png: Buffer.from(raw.png, 'base64'),
          text: raw.text,
          ...(raw.marks ? { marks: raw.marks } : {}),
        };
      },
      async bringToFront() {
        broker.assertActionAllowed(tabId, 'bringToFront');
      },
      takeDialogs(): DialogNote[] {
        return [];
      },
    };
  }

  private rejectPendingForTab(tabId: string, error: Error): void {
    for (const [id, entry] of this.pending) {
      if (entry.tabId !== tabId) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    let pathname = '';
    try {
      pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }
    if (pathname !== BRIDGE_WS_PATH) {
      rejectUpgrade(socket, 404, 'Not Found');
      return;
    }
    const upgradeHeader = String(req.headers['upgrade'] ?? '').toLowerCase();
    const keyHeader = req.headers['sec-websocket-key'];
    const versionHeader = String(req.headers['sec-websocket-version'] ?? '');
    if (upgradeHeader !== 'websocket' || typeof keyHeader !== 'string' || !keyHeader || versionHeader !== '13') {
      rejectUpgrade(socket, 400, 'Bad WebSocket Upgrade');
      return;
    }
    const originHeader = typeof req.headers['origin'] === 'string' ? req.headers['origin'] : undefined;
    if (!this.isOriginAllowed(originHeader)) {
      rejectUpgrade(socket, 403, 'Forbidden Origin');
      return;
    }
    const accept = createHash('sha1').update(keyHeader + WS_GUID).digest('base64');
    // Explicitly omit Sec-WebSocket-Extensions so compression extensions are never negotiated.
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const client: WsClient = {
      socket,
      authenticated: false,
      closed: false,
      buffer: head.length ? Buffer.from(head) : Buffer.alloc(0),
      fragments: [],
      fragmentOpcode: null,
      authTimer: setTimeout(() => {
        if (!client.authenticated && !client.closed) {
          client.sendJson({ type: 'authError', code: 'BRIDGE_AUTH_FAILED', message: '配对超时，请重新发送配对码' });
          client.close(4003, 'auth timeout');
        }
      }, this.authTimeoutMs),
      sendJson: payload => {
        if (client.closed || socket.destroyed) return;
        const data = Buffer.from(JSON.stringify(payload), 'utf8');
        socket.write(encodeWsFrame(0x1, data));
      },
      close: (code = 1000, reason = '') => {
        if (client.closed) return;
        client.closed = true;
        clearTimeout(client.authTimer);
        if (!socket.destroyed) {
          try { socket.write(encodeCloseFrame(code, reason)); } catch { /* ignore */ }
          socket.end();
        }
        this.onClientClosed(client);
      },
    };
    client.authTimer.unref?.();
    this.clients.add(client);

    socket.on('data', chunk => {
      if (client.closed) return;
      client.buffer = client.buffer.length ? Buffer.concat([client.buffer, chunk]) : chunk;
      if (client.buffer.length > this.maxMessageBytes * 2) {
        client.close(1009, 'frame buffer overflow');
        return;
      }
      this.drainFrames(client);
    });
    socket.on('close', () => {
      if (client.closed) return;
      client.closed = true;
      clearTimeout(client.authTimer);
      this.onClientClosed(client);
    });
    socket.on('error', () => {
      client.close(1006, 'socket error');
    });

    if (client.buffer.length) this.drainFrames(client);
  }

  private onClientClosed(client: WsClient): void {
    this.clients.delete(client);
    if (this.activeClient === client) {
      this.activeClient = null;
      this.rejectAllPending(new BridgeBrokerError('BRIDGE_NOT_READY', '日常浏览器桥接扩展连接已断开'));
      this.writeStateFile();
    }
  }

  private drainFrames(client: WsClient): void {
    while (!client.closed) {
      const buf = client.buffer;
      if (buf.length < 2) return;
      const b0 = buf[0]!;
      const b1 = buf[1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      if (rsv !== 0) {
        client.close(1002, 'unexpected rsv bits');
        return;
      }
      // RFC 6455 section 5.1: every client-to-server frame must be masked.
      if (!masked) {
        client.close(1002, 'client frame must be masked');
        return;
      }
      let payloadLen = b1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (buf.length < 4) return;
        payloadLen = buf.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(this.maxMessageBytes)) {
          client.close(1009, 'message too large');
          return;
        }
        payloadLen = Number(big);
        offset = 10;
      }
      if (payloadLen > this.maxMessageBytes) {
        client.close(1009, 'message too large');
        return;
      }
      if (buf.length < offset + 4 + payloadLen) return;
      const mask = buf.subarray(offset, offset + 4);
      const maskedData = buf.subarray(offset + 4, offset + 4 + payloadLen);
      client.buffer = buf.subarray(offset + 4 + payloadLen);
      const payload = Buffer.allocUnsafe(payloadLen);
      for (let i = 0; i < payloadLen; i++) {
        payload[i] = maskedData[i]! ^ mask[i & 3]!;
      }

      if (opcode === 0x8) {
        client.close(1000, 'bye');
        return;
      }
      if (opcode === 0x9) {
        if (!client.socket.destroyed) client.socket.write(encodeWsFrame(0xA, payload));
        continue;
      }
      if (opcode === 0xA) continue;
      if (opcode === 0x0 || opcode === 0x1 || opcode === 0x2) {
        if (opcode === 0x2) {
          client.close(1003, 'binary frames unsupported');
          return;
        }
        if (opcode === 0x0) {
          if (client.fragmentOpcode === null) {
            client.close(1002, 'unexpected continuation frame');
            return;
          }
          client.fragments.push(payload);
        } else {
          if (client.fragmentOpcode !== null) {
            client.close(1002, 'interleaved data frame');
            return;
          }
          if (fin) {
            this.handleMessage(client, payload.toString('utf8'));
            continue;
          }
          client.fragmentOpcode = opcode;
          client.fragments = [payload];
          continue;
        }
        const total = client.fragments.reduce((sum, part) => sum + part.length, 0);
        if (total > this.maxMessageBytes) {
          client.close(1009, 'message too large');
          return;
        }
        if (fin) {
          const full = Buffer.concat(client.fragments);
          client.fragments = [];
          client.fragmentOpcode = null;
          this.handleMessage(client, full.toString('utf8'));
        }
        continue;
      }
      client.close(1002, 'unsupported opcode');
      return;
    }
  }

  private handleMessage(client: WsClient, text: string): void {
    let msg: unknown;
    try { msg = JSON.parse(text); }
    catch {
      client.close(1007, 'invalid json');
      return;
    }
    if (!isRecord(msg) || typeof msg['type'] !== 'string') {
      client.close(1007, 'invalid message');
      return;
    }
    const type = msg['type'];
    if (!client.authenticated) {
      if (type !== 'hello' || typeof msg['token'] !== 'string' || !tokensEqual(this.pairingToken, msg['token'])) {
        client.sendJson({ type: 'authError', code: 'BRIDGE_AUTH_FAILED', message: '配对码无效或未完成配对' });
        client.close(4003, 'auth failed');
        return;
      }
      clearTimeout(client.authTimer);
      client.authenticated = true;
      if (isRecord(msg['client'])) {
        if (typeof msg['client']['name'] === 'string') client.name = msg['client']['name'];
        if (typeof msg['client']['version'] === 'string') client.version = msg['client']['version'];
      }
      if (this.activeClient && this.activeClient !== client) {
        this.activeClient.close(4002, 'replaced by new session');
      }
      this.activeClient = client;
      this.writeStateFile();
      client.sendJson({
        type: 'welcome',
        sessionId: randomBytes(12).toString('base64url'),
        halted: this.halted,
        defaultTtlMs: this.defaultTtlMs,
      });
      return;
    }

    if (type === 'tabAuth') {
      this.handleTabAuth(client, msg);
      return;
    }
    if (type === 'tabRevoke') {
      const tabId = typeof msg['tabId'] === 'string' ? msg['tabId'].trim() : '';
      if (tabId) this.revokeTab(tabId, '用户已在扩展弹窗收回授权');
      return;
    }
    if (type === 'debuggerDetached') {
      this.handleDebuggerDetached(msg);
      return;
    }
    if (type === 'halt') {
      const reason = typeof msg['reason'] === 'string' && msg['reason'].trim() ? msg['reason'].trim() : '用户在浏览器扩展中触发全局急停';
      this.halt(reason);
      return;
    }
    if (type === 'result') {
      this.handleCommandResult(msg);
    }
  }

  private handleTabAuth(client: WsClient, msg: Record<string, unknown>): void {
    const tabId = typeof msg['tabId'] === 'string' ? msg['tabId'].trim() : '';
    const url = typeof msg['url'] === 'string' ? msg['url'] : '';
    const title = typeof msg['title'] === 'string' ? msg['title'] : '';
    const accessRaw = msg['access'];
    const access: BridgeAccess = accessRaw === 'readonly' || accessRaw === 'readwrite' ? accessRaw : 'none';
    const incognito = msg['incognito'] === true;
    const source = msg['source'] === 'popup' ? 'popup' : 'restore';
    const ttlMs = typeof msg['ttlMs'] === 'number' ? msg['ttlMs'] : undefined;
    if (!tabId) return;

    try {
      const snap = this.authorizeTab({
        id: tabId,
        title,
        url,
        access,
        incognito,
        ...(ttlMs !== undefined ? { ttlMs } : {}),
        // Only an explicit user action in the popup can clear a debugger-detached lock; silent restores cannot.
        unlock: source === 'popup' && access !== 'none',
      });
      client.sendJson({
        type: 'authAck',
        tabId,
        access: snap.access,
        ...(snap.expiresAt !== null ? { expiresAt: new Date(snap.expiresAt).toISOString() } : {}),
        locked: snap.locked,
      });
    } catch (error) {
      const code = error instanceof BridgeBrokerError ? error.code : 'BRIDGE_TAB_NOT_AUTHORIZED';
      const detail = error instanceof BridgeBrokerError ? error.detail : String(error);
      client.sendJson({ type: 'authAck', tabId, access: 'none', locked: code === 'BRIDGE_TAB_LOCKED', code, reason: detail });
    }
  }

  private handleDebuggerDetached(msg: Record<string, unknown>): void {
    const tabId = typeof msg['tabId'] === 'string' ? msg['tabId'].trim() : '';
    if (!tabId) return;
    const reason = typeof msg['reason'] === 'string' && msg['reason'].trim() ? msg['reason'].trim() : '用户取消了浏览器调试横幅';
    const existing = this.tabs.get(tabId);
    const entry: TabEntry = existing ?? {
      id: tabId,
      title: '',
      url: '',
      origin: '',
      access: 'none',
      grantedAt: null,
      expiresAt: null,
      locked: true,
      lockedReason: reason,
    };
    entry.access = 'none';
    entry.grantedAt = null;
    entry.expiresAt = null;
    entry.locked = true;
    entry.lockedReason = reason;
    this.tabs.set(tabId, entry);
    this.rejectPendingForTab(tabId, new BridgeBrokerError('BRIDGE_TAB_LOCKED', `标签页 ${tabId} 已锁定（${reason}），请在扩展弹窗手动重新授权`));
    this.writeStateFile();
    this.onTabLocked?.({ tabId, reason });
  }

  private handleCommandResult(msg: Record<string, unknown>): void {
    const id = typeof msg['id'] === 'string' ? msg['id'] : '';
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (msg['ok'] === true) {
      entry.resolve(msg['value']);
      return;
    }
    const tab = this.tabs.get(entry.tabId);
    const err = normalizeCommandError(msg['error'], entry.tabId, tab?.origin ?? '', entry.action);
    if (err instanceof BridgeBrokerError && err.code === 'BRIDGE_SENSITIVE_BLOCKED' && err.sensitive) {
      this.onSensitiveBlocked?.(err.sensitive);
    }
    entry.reject(err);
  }
}

import { errorText } from './shared/faults.ts';
import type { Image } from './shared/image.ts';
import { defineTool, type ToolResult, type ToolSpec } from './tool.ts';
import { PAGE_KEYS, type Page, type Row } from './browser/page.ts';
import type { Browser } from './browser/browser.ts';
import type { ProcedureLibrary } from './procedures/library.ts';
import { catalogText } from './procedures/catalog.ts';
import { messageRecords, type MessageSink } from './procedures/messages.ts';
import { buildRepairPack, checkArgs, cut, failureWithHint, fallbackText, noteRun, repairPackText, resultText, runVersions, type Args, type MixedRuntime } from './procedures/run.ts';
import { applyProcedurePatch, desktopAdvice, isWebAddress, WEB_ONLY, type Computer, type DesktopAnchor, type MessageMap, type Param, type Procedure } from './procedures/format.ts';
import { lintProcedure, lintText } from './procedures/lint.ts';
import { isRiskyProcedure, originOf, type TaintTracker } from './procedures/taint.ts';
import type { HandoffHook } from './procedures/handoff.ts';
import type { WindowState } from './procedures/run.ts';
import { distillTrace, type DistillOptions } from './trace/distill.ts';
import { DESKTOP_KEYS, type Desktop, type DesktopInput, type DesktopResult } from './desktop/desktop.ts';
import { parseBatch, runBatch } from './desktop/batch.ts';
import { parsePageBatch, runPageBatch } from './browser/pageBatch.ts';
import { DESKTOP_MODES, isDesktopMode, type DesktopMode } from './desktop/mode.ts';

/** 每一步都可以说为什么做：这句话原样写进审计，用户看得见 agent 的打算。 */
const REASON = { type: 'string' as const, description: '为什么做这一步，写进审计记录' };
const OCR_NOTE = ' OCR：读不到控件树时用 action=locate_text（text 查文字，省略时只列出文字布局）/ action=click_text（text 按文字点击，match 选第几个匹配）/ action=shot 加 ocr:true（返回文字布局而不是截图）；inspect_window 会提示 OCR 是否可用。';

const POLICY_NOTE = '按应用设置的模式策略优先于当前模式：策略要前台的程序会进入 L3 授权（提示音+非抢焦点通知，超时默认拒绝；通过后再申请管理员权限），用户拒绝时这一步失败；策略要 session 的程序会在独立子会话容器里做；策略要后台的程序只把输入投给它的窗口。';
const SESSION_NOTE = `操作用户的电脑（session 模式：独立子会话容器里用真实输入，不占主桌面键鼠，看不到主桌面已开的窗口）。读无障碍文字用 uia；看视觉用 shot；输入用 click/type 等真实输入。管理员权限的程序在这里也能用。action 取后台模式的同一套（open/shot/click/type/press/scroll/uia/...）。用户要求从子会话打开浏览器或网页时，用 open 传 url（在子会话自己的默认浏览器里打开，不占主桌面）；不要改用主桌面上的 page_* 专用浏览器。`;

const DESKTOP_NOTE = `操作用户的电脑（后台模式）：能读无障碍文字就先读文字——对可访问程序用 uia op=list 拿控件和 ref，再按 ref 用 invoke/setValue 等（纯文字、不附图）；没有可读控件、或要看视觉时，才 desktop shot 看截图、按像素 click/type。输入直接投给那个窗口，不动用户的鼠标、不抢焦点，用户用着电脑也能用。学会的操作先用 computer_use 找。管理员权限的程序（很多游戏）后台够不着：先请用户同意切到 session 模式（desktop_mode(mode="session", confirm=true)）；只有任务依赖主桌面已开的窗口、或子会话不可用时，才请用户同意切前台 L3；L3 会先提示音+非抢焦点通知请求授权，超时默认拒绝。后台模式不保证任意软件都能成功，按能力矩阵降级并说明原因。action 取一种：open（app 写程序名，托盘里的会点开；path 写 exe；file 写文档；url 用 agent 自己的后台浏览器打开并截图，不碰用户的浏览器、不抢焦点；不写就列出窗口；绑窗口推荐加 observe:"delta" 直接返回 UIA 控件树并建立增量基线（0 图），observe:"none" 仅绑定不截图）｜shot｜click（x、y 是截图像素，取值 0..宽-1、0..高-1；截图是缩放过的，窗口大小或位置变了要重新 shot，别用旧坐标；double 双击、right 右键、hold 长按几秒）｜drag（x、y 拖到 x2、y2；hold 先按住、right 右键）｜type（text；给 x、y 就先点那里；submit 回车）｜press（key：${DESKTOP_KEYS}；hold 按住几秒）｜scroll（direction 为 up/down/left/right，可加 x、y）｜zoom（渐进放大：x、y 到 x2、y2 是**当前这张图**上的像素；第一次在整图上框，之后可在上一张放大图上继续框，逐级更清晰，最多 6 级。每次结果会说这是第几级、这块在整图的位置和大小、局部图尺寸，以及「局部像素 → 整图坐标」的换算公式；点击一律用整图坐标，不要用局部图的坐标去点）｜record（录 seconds 秒，最多 600；every 每帧秒数，默认 1；pause=false 录完不暂停）｜stop（停录）｜review（不带参数看全片，from、to 一段，at 某一秒）｜displays（列出显示器几何，多屏时用）｜registry（读注册表，只读：hive 给 HKCU/HKLM/HKCR/HKU、path 子键、name 值名；不给 name 就列值和子键）｜prockill（结束进程：给 pid 或 name）｜notify（给用户弹个通知：text，可给 title）｜waitfor（等标题含 text 的窗口出现，seconds 最多 60）｜uia（UI Automation，给不认后台消息的程序（Java/Tk/Electron/WebView2/Qt）：op=list 先列出窗口里的控件和编号 ref，可给 max（最多 500）；再按 ref 用 op=invoke/setValue/select/toggle/expand/collapse/scrollIntoView，setValue 要带 value（可为空）；op=getText 读文字/值；op=wait 等出现或消失（value="gone"），max 等待秒数（默认 5、最多 10）。uia 动作默认只回文字、不附图（要看再给 shot:true）；setValue/invoke 等会自动读回文字。不会自动切换、不抢前台）｜clipboard（op=get 读剪贴板里的文字；op=set 带 text 替换剪贴板内容，会改用户共享的剪贴板，理由里说明）｜paste（把剪贴板内容粘贴进当前窗口的输入框；可先给 x、y，submit 回车）｜offscreen（把本任务里用 open 打开、当前绑定的窗口移到屏幕外，不遮挡用户，仍可读可点）｜onscreen（把它放回原位置）｜finish（结束本次任务：把这次任务中用 open 新打开的窗口关掉，任务开始前就已存在的窗口保持不动；任务做完时调用一次）。省时间：绑窗口/操作可传 observe:"delta"（0 图 + 增量/控件树）或 observe:"none"（0 图）；读状态优先 uia op=list（纯文字、无图）；画面没变时不再附同一张图，要看就 desktop shot；连点/连输这类确定动作可加 quiet:true 跳过逐步截图，最后 desktop shot 确认一次。每步之后看结果确认，没反应就换办法、别重复同一下。后台消息动不了的程序（Java/AWT/Qt 等）先试 uia；uia 也不行，先请用户同意切到 session 模式（desktop_mode(mode="session", confirm=true)），只有任务依赖主桌面已开的窗口、或子会话不可用时，才请用户同意切前台。浏览器（Edge/Chrome/Electron）里的网页内容用 agent 自己的 page_* 打开这个网址操作，别对浏览器窗口 uia list（只看得到外壳）；只有要操作用户已开的那个页面才谈前台。都别自行切前台、别改用命令行。每步可给 reason 写进审计。确定的一连串动作（填几格、连点、点完再输再回车）用 batch 一次发过来：前面不附图、最后一张截图校验，比一步一次调用省往返。换一个新程序，先用 inspect_window 看它该用 uia 文字还是截图。`;
/** Foreground mode: the same actions over the whole screen with the real mouse and keyboard. */
const SCREEN_NOTE = `操作用户的电脑（前台模式）：用户把电脑交给了你。看整个屏幕的截图，用真的鼠标键盘按图上的像素操作，游戏和管理员程序也能用；用户的鼠标会跟着动。用户连按两下 Esc 或点屏幕顶上的「停下」就停。action 和后台模式一样：open（把程序放到最前面，没开的会启动；path 写 exe 启动它；file 写文档用默认程序打开（无关联时用插件内置查看器回退并给 warning）；url 写网址交给浏览器打开；不写 app 就列出窗口）｜close（关闭当前窗口）｜move（x、y 只移动鼠标不点击）｜shot｜click（x、y，double、right，hold 长按几秒）｜drag（x、y 拖到 x2、y2；hold 先按住几秒，right）｜type（text，可先给 x、y，submit）｜press（key：${DESKTOP_KEYS}；hold 按住几秒，比如游戏里按住 w 走路）｜scroll（direction，可加 x、y）｜zoom（x、y 到 x2、y2）｜record（seconds、every、pause）｜stop｜review（from、to 或 at）。走通的步骤可以 procedure_save 存成 where:"screen" 的操作，以后在前台模式下用 procedure_run 回放。每一步都可以给 reason（为什么做这一步），它会写进用户能看的审计。`;

export const FORMAT_NOTE = '格式不对时保存会被拒绝并说明哪里不对。文件是 JSON：name（操作名，中文也行，不含 / 和 .）、category（分类，比如 wechat、bilibili）、description、params（{名字:{type,required?}}）、steps。步骤各取一种：open｜click｜type {into,text}｜press｜wait {text|anchor|url,seconds?}｜check｜extract {list,fields,limit?}｜script（可 return，as 存成值）。锚点 {role?,name?,text?,css?,nth?（从 0 数）}，role、name 用 page_read 里看到的；extract 的字段可以只写 attr，读列表项自己。文字里的 {{参数}} 会代入。会向外发出的步骤标 outward:true。extract 一条都没有、某个字段每条都空、带 as 的 script 结果为空，都算没跑通；本来就可能为空的（比如没有未读）在那一步加 allowEmpty:true。check 最多等 3 秒。没跑通而且还没有向外的动作时，会依次试最近 2 个旧版本。onAlarm:true 表示例行操作，procedure_routines 时自动跑（不能有必填参数和 outward 步骤）；summary 可用 {{as 名}} 和 {{count}}。messages 把 extract 的字段记成消息：channel、conversationType 写死，accountId、conversationId、messageId、speakerId、content 必填，其余可选，都是 {{字段}} 模板，outgoing 算出 true 表示是你自己发的。\n用户电脑上用 desktop 走通的：后台模式写 where:"desktop"，前台模式写 where:"screen"（只能在前台模式下跑），子会话容器（session 模式）里走通的写 where:"session"（在独立子会话里用真实输入回放，不占主桌面键鼠）。步骤各取一种：open（程序名或窗口标题，比如「微信」「朋友圈」）｜click {x,y,double?,right?,hold?}｜drag {x,y,x2,y2,right?,hold?}｜type {text,x?,y?}｜press（同 desktop 的按键，可加 hold）｜scroll {direction,x?,y?}｜wait {seconds}；每一步都能加 reason（为什么做，写进审计）。x、y 是 desktop 截图上的像素（desktop 是窗口的截图，screen 是整个屏幕的截图），大小变了会按比例跟着变。回放时步与步之间不停，手动做时等过的地方（点完才弹出的窗口）要写 wait。不能用 onAlarm、summary、messages。跑完会给最后一张截图，自己看做成了没有。';

/** 桌面工具需要的最小接口；locate/winState 可选（语义锚点与过期状态拒绝）。 */
export type DesktopHands = Pick<Desktop, 'act'> & {
  about?(): { app?: string; exe?: string; title?: string } | undefined;
  windows?(): Promise<{ hwnd: number; title?: string; exe?: string }[]>;
  locate?(anchor: DesktopAnchor): Promise<{ x: number; y: number } | undefined>;
  winState?(): Promise<WindowState | undefined>;
};

export interface ToolsDeps {
  browser: Pick<Browser, 'run'> & Partial<Pick<Browser, 'tabs' | 'switchTab' | 'closePage'>> & {
    open?(url: string, signal?: AbortSignal): Promise<void>;
    activeBridgeTab?(): string | null;
  }; library: ProcedureLibrary;
  /** Where what procedures read as messages is filed; without one the rows are only returned. */
  messages?: MessageSink;
  /** 会话污点跟踪：读过不受信任内容后保存 risky 操作要落草稿。 */
  taint?: TaintTracker;
  /** 人工盲接管（handoff）通道：procedure_run 里的 handoff 步通过它等用户点继续/取消。 */
  handoff?: HandoffHook;
  /** Background mode: one window, posted input. */
  desktop?: DesktopHands;
  /** Foreground mode is on: the desktop tool works the whole screen through these instead; saved operations still replay through `desktop`. */
  screen?: DesktopHands;
  /** Session mode: the child-session container's desktop (real input); saved `where: 'session'` operations replay through these. */
  session?: DesktopHands;
  /** Per-app policies: which mode this one step should run in; absent when the host has no policies. */
  pick?(input: Record<string, unknown>): Promise<{ live: Pick<Desktop, 'act'>; screen: boolean } | undefined>;
  /** The mode the user's computer is in now; absent when the host does not offer desktop control at all. */
  mode?(): DesktopMode;
  /** Switches that mode; returns why it could not, or nothing. Asked for `foreground` it goes through UAC. */
  setMode?(mode: DesktopMode): Promise<string | undefined>;
  /** The routine: every `onAlarm` procedure once, a line each. */
  routines(): Promise<string | undefined>;
  /** What the inbox gathered since it was last read; absent when the inbox is off. */
  inbox?(): string | undefined;
  /** 第一次使用或用户要求时：扫描软件位置并自测，返回一份报告的文字。 */
  init?(input: { full?: boolean; selftest?: boolean }): Promise<string>;
  /** What is broken right now, said when the agent asks what it can use. */
  health(): string[];
  /** Mid-loop emergency stop predicate (e.g. desktop-stopped / double-Esc / banner stop). */
  isHalted?(): boolean;
  /** Runs a desktop action/batch/procedure under the cross-process desktop mutex (never held during L3 prompts). */
  withDesktopLock?<T>(fn: () => Promise<T>): Promise<T>;
  /** Optional hook to distill recent trace segments when `procedure_save(fromTrace)` omits inline trace text. */
  distillRecentTrace?(options: DistillOptions): Promise<Procedure>;
  /** Called after a non-draft procedure version is saved via `procedure_save` (used to auto-resolve routine repair tickets). */
  onProcedureSaved?(path: string, version: number): void;
}

/**
 * The page tools and the catalog: what the agent learns is found with `computer_use` and run with `procedure_run`, so
 * the tool list stays the same however much it learns. Only the user's switches (desktop, inbox) change the list.
 */
export function computerTools(deps: ToolsDeps): ToolSpec[] {
  const run = <T>(work: (page: Page, signal: AbortSignal) => Promise<T>, retry = false) => deps.browser.run(work, retry);
  /** A tab as `tabs()` returns it, plus its OS window when the browser gave one. */
  type TabInfo = { id: string; title: string; url: string; current: boolean; windowId?: number };
  /** Display order: tabs sharing a window grouped together (window order = first appearance), ungrouped last. The same
   *  order is used by page_tabs and page_switch, so the 1-based index always names the same tab. When no tab carries a
   *  windowId, one flat group is returned. */
  function arrangeTabs(tabs: TabInfo[]): { win: number | undefined; tabs: TabInfo[] }[] {
    if (!tabs.some(tab => typeof tab.windowId === 'number')) return [{ win: undefined, tabs }];
    const order: (number | undefined)[] = [];
    const groups = new Map<number | undefined, TabInfo[]>();
    for (const tab of tabs) {
      const win = typeof tab.windowId === 'number' ? tab.windowId : undefined;
      if (!groups.has(win)) { groups.set(win, []); order.push(win); }
      groups.get(win)!.push(tab);
    }
    order.sort((a, b) => (a === undefined ? 1 : 0) - (b === undefined ? 1 : 0));
    return order.map(win => ({ win, tabs: groups.get(win)! }));
  }
  // Checked before anything is queued, so a bad argument never launches or waits on the browser.
  const whole = (value: unknown, message: string) => { if (!Number.isSafeInteger(value) || (value as number) < 1) throw new Error(message); return value as number; };
  const REF = 'ref 是 page_read 里方括号中的编号';
  const ref = (value: unknown) => ({ ref: whole(value, REF) });
  const where = (page: Page) => page.location();
  const taintTracker = deps.taint;
  /** 读取页面内容就把来源 origin 记进污点（可信名单里的不标）。 */
  const markPageRead = async (page: Page, detail: string): Promise<void> => {
    if (!taintTracker) return;
    try {
      const loc = await page.location();
      const url = loc.includes(' · ') ? loc.slice(loc.lastIndexOf(' · ') + 3) : loc;
      const origin = originOf(url);
      if (origin) taintTracker.mark('page', origin, detail);
    } catch { /* best effort */ }
  };
  const markDesktopRead = (target: unknown, detail: string, wholeScreen: boolean): void => {
    if (!taintTracker) return;
    if (wholeScreen) { taintTracker.mark('desktop', '整个屏幕', detail); return; }
    const about = (target as { about?(): { app?: string; exe?: string; title?: string } | undefined } | undefined)?.about?.();
    const label = about ? `app ${about.exe ?? about.app ?? '?'}「${about.title ?? ''}」` : '桌面窗口';
    taintTracker.mark('desktop', label, detail);
  };
  const markDesktopStep = (step: DesktopInput, target: DesktopHands | undefined, wholeScreen: boolean): void => {
    const action = String(step.action ?? '');
    if (action === 'clipboard' && step.op === 'get') { taintTracker?.mark('clipboard', '剪贴板', 'clipboard get'); return; }
    const reads = action === 'shot' || action === 'zoom' || action === 'inspect' || action === 'locate_text' || action === 'click_text'
      || (action === 'uia' && (step.op === 'list' || step.op === 'getText'));
    if (reads) markDesktopRead(target, action, wholeScreen);
  };
  // A JS dialog blocks the page; it was already dismissed (confirm/prompt as Cancel, alert as OK) so the agent is told
  // what it said rather than left to wonder why a step did nothing.
  const dialogNote = (page: Page) => {
    const notes = page.takeDialogs();
    if (!notes.length) return '';
    const said = (note: { type: string; message: string; accepted: boolean }) => {
      const verb = note.type === 'beforeunload' ? '离开页面确认框' : note.type === 'confirm' ? '确认框' : note.type === 'prompt' ? '输入框' : '提示框';
      return `${verb}「${note.message || '（没有文字）'}」${note.accepted ? '已点确定' : '已点取消'}`;
    };
    return `\n页面弹出了${notes.map(said).join('；')}。`;
  };
  const page: ToolSpec[] = [
    defineTool({ name: 'page_open', description: '在内置 Chromium 无头浏览器里打开一个地址（浏览器没开会先启动它，独立 profile，不打开、不触碰用户日常浏览器，不用用户的鼠标键盘），返回页面上的元素和文字，同 page_read。要扫码登录时用 page_shot 把二维码截给用户；登录态会留在专用 profile 里。只在需要 agent 专用浏览器时用；用户明确要求从子会话打开浏览器或网页时，改用 desktop 的 open(url=...)。', parameters: { url: { type: 'string', required: true }, reason: REASON },
      execute: async ({ url }) => {
        if (!isWebAddress(url)) throw new Error(WEB_ONLY);
        if (deps.browser.open) await deps.browser.open(url);
        return run(async p => {
          if (!deps.browser.open) await p.open(url);
          const text = (await p.read()) + dialogNote(p);
          await markPageRead(p, 'page_open');
          return text;
        });
      } }),
    ...(deps.browser?.tabs && deps.browser?.switchTab ? [
      defineTool({ name: 'page_tabs', description: '列出浏览器里开着的标签页（包括网页自己弹出的新窗口），按它们所在的窗口分组，标出当前在操作的那个；再用 page_switch 切过去。', parameters: { reason: REASON },
        execute: async () => {
          const tabs = await deps.browser.tabs!();
          if (!tabs.length) return '浏览器里没有标签页。';
          const arranged = arrangeTabs(tabs as TabInfo[]);
          const line = (tab: TabInfo & { bridge?: boolean; access?: string }, n: number) => {
            const bridgeTag = tab.bridge ? (tab.access === 'readwrite' ? '[桥接·读写] ' : '[桥接·只读] ') : '';
            return `${n}. ${tab.current ? '【当前】' : ''}${bridgeTag}${tab.title} · ${tab.url}`;
          };
          // 浏览器没给任何窗口信息：扁平列表 + 一句降级说明，序号仍与 page_switch 一致。
          if (arranged.length === 1 && arranged[0]!.win === undefined) {
            return arranged[0]!.tabs.map((tab, i) => line(tab, i + 1)).join('\n') + '\n（浏览器没给窗口分组，按标签顺序列出；page_switch 用上面的序号）';
          }
          const out: string[] = [];
          let n = 0, windowNo = 0;
          for (const group of arranged) {
            if (group.win === undefined) out.push('未分组窗口：');
            else out.push(`窗口 ${++windowNo}（windowId=${group.win}）：`);
            for (const tab of group.tabs) out.push('  ' + line(tab, ++n));
          }
          return out.join('\n');
        } }),
      defineTool({ name: 'page_switch', description: '切换当前操作的标签页。index 是 page_tabs 列出的序号（从 1 开始）；新弹出/打开的窗口也能这样接管。', parameters: { index: { type: 'integer', required: true }, reason: REASON },
        execute: async ({ index }) => {
          const flat = arrangeTabs(await deps.browser.tabs!() as TabInfo[]).flatMap(group => group.tabs);
          const wanted = whole(index, 'index 是 page_tabs 里的序号，从 1 开始');
          if (wanted > flat.length) throw new Error(`只有 ${flat.length} 个标签页，没有第 ${wanted} 个`);
          await deps.browser.switchTab!(flat[wanted - 1]!.id);
          return `已切到「${flat[wanted - 1]!.title}」· ${flat[wanted - 1]!.url}`;
        } }),
    ] : []),
    ...(deps.browser?.closePage ? [
      defineTool({ name: 'page_close', description: '关闭当前标签页，或用 id 指定一个标签页（id 来自 page_tabs）。幂等：标签页已经关闭或浏览器没在运行也返回“已关闭”，不会报错。', parameters: { id: { type: 'string' }, reason: REASON },
        execute: async ({ id }) => {
          const wanted = typeof id === 'string' ? id.trim() : undefined;
          if (id !== undefined && !wanted) throw new Error('[PAGE_INVALID_ARG] id 不能是空字符串');
          const result = await deps.browser.closePage!(wanted);
          return result.closed ? `已关闭标签页 ${result.id}。` : `标签页${result.id ? ' ' + result.id : ''} 已经关闭（幂等，没有报错）。`;
        } }),
    ] : []),
    defineTool({ name: 'page_read', description: '读当前页面：每个可操作元素一行，[编号] 角色 名称；编号在页面不跳转时一直有效。page 翻看更多元素，ref 只看某个元素里面。之后附可见文字（截断）。', parameters: { page: { type: 'integer' }, ref: { type: 'integer' }, reason: REASON },
      execute: async ({ page: index, ref: scope }) => {
        const options = { ...(index === undefined ? {} : { page: whole(index, 'page 应该是 1 以上的整数') }), ...(scope === undefined ? {} : ref(scope)) };
        return run(async p => { const text = await p.read(options); await markPageRead(p, 'page_read'); return text; }, true);
      } }),
    defineTool({ name: 'page_click', description: '点 page_read 给出的编号。', parameters: { ref: { type: 'integer', required: true }, reason: REASON },
      execute: async args => { const target = ref(args.ref); return run(async p => {
        await p.click(target);
        const text = `已点击 [${args.ref}]，现在：${await where(p)}${dialogNote(p)}`;
        const anchor = p.takeAnchor?.();
        return anchor ? { text, trace: { anchor } } : text;
      }); } }),
    defineTool({ name: 'page_type', description: '在编号对应的输入框里输入文字（整段输入，中文也行），框里原有的内容会被替换；submit 为 true 时再按回车。', parameters: { ref: { type: 'integer', required: true }, text: { type: 'string', required: true }, submit: { type: 'boolean' }, reason: REASON },
      execute: async args => { const target = ref(args.ref); return run(async p => {
        await p.type(target, args.text);
        if (args.submit) await p.press('Enter');
        const text = `已输入，现在：${await where(p)}${dialogNote(p)}`;
        const anchor = p.takeAnchor?.();
        return anchor ? { text, trace: { anchor } } : text;
      }); } }),
    defineTool({ name: 'page_press', description: `按一个键：${PAGE_KEYS.join('、')}。`, parameters: { key: { type: 'string', required: true }, reason: REASON },
      execute: async ({ key }) => run(async p => { await p.press(key); return `已按 ${key}，现在：${await where(p)}${dialogNote(p)}`; }) }),
    defineTool({ name: 'page_scroll', description: '滚动一屏左右：direction 为 up 或 down；给 ref 就在那个元素上滚。', parameters: { direction: { type: 'string', required: true }, ref: { type: 'integer' }, reason: REASON },
      execute: async args => {
        if (args.direction !== 'up' && args.direction !== 'down') throw new Error('direction 只能是 up 或 down');
        const direction = args.direction, target = args.ref === undefined ? undefined : ref(args.ref);
        return run(async p => { await p.scroll(direction, target); return '已滚动。'; });
      } }),
    defineTool({ name: 'page_wait', description: '等某段文字出现（text，最多等 seconds 秒，默认 10）；或检查某个编号的元素还在（ref，立即返回）。seconds 最多 60。', parameters: { text: { type: 'string' }, ref: { type: 'integer' }, seconds: { type: 'number' }, reason: REASON },
      execute: async ({ text, ref: id, seconds = 10 }) => {
        if (text === undefined && id === undefined) throw new Error('要给 text 或 ref');
        if (text !== undefined && !text.trim()) throw new Error('text 不能是空的');
        const target = id === undefined ? undefined : whole(id, REF);
        if (seconds <= 0 || seconds > 60) throw new Error('seconds 应该在 0 到 60 之间');
        return run(async (p, signal) => {
          if (target !== undefined) { await p.read({ ref: target }); return `[${target}] 还在。`; }
          await p.wait({ text: text! }, seconds * 1000, signal); return `等到了「${text}」。`;
        }, true);
      } }),
    defineTool({ name: 'page_shot', description: '截当前页面一张图；只在读文字看不明白时用，图片很占地方。可选 overlay：none（默认）｜som（给可交互元素加 [ref] 编号标注，配合 page_click(ref)）｜grid（叠加 12×8 网格 A–L × 1–8，方便描述位置）。', parameters: { overlay: { type: 'string', description: '可选叠加层：none（默认）｜som（[ref] 编号，配合 page_click(ref)）｜grid（12×8 网格）' }, reason: REASON },
      execute: async ({ overlay }) => {
        const mode = typeof overlay === 'string' ? overlay.trim().toLowerCase() : 'none';
        if (mode !== 'none' && mode !== 'som' && mode !== 'grid') throw new Error(`overlay 只能是 none、som 或 grid，收到：${overlay}`);
        const out = await run(async p => {
          if (mode !== 'none' && typeof p.shotOverlay === 'function') { const over = await p.shotOverlay({ overlay: mode }); await markPageRead(p, 'page_shot'); return { ...over, applied: true }; }
          const shot = await p.shot(); await markPageRead(p, 'page_shot'); return { png: shot, text: '', applied: false };
        }, true);
        const isBridge = Boolean(deps.browser.activeBridgeTab?.());
        const subject = isBridge ? '日常浏览器授权标签页' : '专用浏览器';
        const base = out.applied && mode === 'som' ? `这是${subject}当前页面的截图（[] 内是编号，直接用 page_read 的 ref 或 page_click(ref)）。`
          : out.applied && mode === 'grid' ? `这是${subject}当前页面的截图（叠加 12×8 网格：列 A–L，行 1–8）。`
          : mode !== 'none' ? `这是${subject}当前页面的截图（当前页面来源不支持 ${mode} 叠加，已按原图返回；编号/网格未叠加）。`
          : `这是${subject}当前页面的截图。`;
        return { text: out.text ? `${base}\n${out.text}` : base, images: [{ data: out.png, mediaType: 'image/png' }] };
      } }),
    defineTool({ name: 'page_eval', description: '在当前页面里执行一段 JS 函数体（必须写 return 返回能转成 JSON 的值，不要传未调用的 () => ...），只在专用浏览器的页面里。它读不到本机文件，但能读到这个页面的 DOM、cookie、localStorage，并能以这个专用浏览器里已登录的身份发请求——只在自己信任的站点用，别把敏感账号登录在这个 profile 里。十秒超时，结果截到 2000 字。', parameters: { script: { type: 'string', required: true }, reason: REASON },
      execute: async ({ script }) => {
        try { return await run(async p => { const text = cut(JSON.stringify(await p.evaluate(script, {})) ?? 'null', 2000); await markPageRead(p, 'page_eval'); return text; }); }
        catch (error) {
          const text = errorText(error);
          // Arbitrary JS is not idempotent: never replay it after a dropped socket or a timeout, and say so.
          if (/浏览器连接已断开|浏览器已经关掉了|浏览器操作超时/.test(text)) {
            throw new Error(`${text}；page_eval 不会自动重试：断线或超时前脚本可能已经在这个页面执行过，先 page_read 看当前状态再决定。`);
          }
          throw error;
        }
      } }),
    defineTool({ name: 'page_delta', description: '只读当前页面相对上次读取/增量观察的变化（+ 新增 / ~ 变更 / - 消失 的控件 ref，以及新增文字），大幅减少 token 消耗；跳转或无基线时返回精简快照。', parameters: { reason: REASON },
      execute: async () => run(async p => { const text = p.delta ? await p.delta() : await p.read({ page: 1 }); await markPageRead(p, 'page_delta'); return text; }, true) }),
    defineTool({ name: 'page_batch', description: '一次 MCP 往返连跑多步网页操作（click/type/press/scroll/wait/expect/eval/open），支持 optional 与本地 expect 断言，遇到 outward:true（未传 confirm:true）或断言失败立刻停下。等待请优先用 expect 或带 condition 的 wait（满足即返回，别盲写 seconds:10）。末尾默认已返回最终页面增量，无需再紧跟一次 page_read。', parameters: {
      steps: { type: 'string', required: true, description: 'JSON 数组字符串，例如 [{"action":"type","ref":1,"text":"hi"},{"action":"click","ref":2},{"action":"expect","condition":{"text":"结果"},"seconds":3}]' },
      stopOnError: { type: 'boolean', description: '某步失败就停（默认 true）' },
      confirm: { type: 'boolean', description: '允许执行标了 outward:true 的不可逆步骤（默认 false，遇边界强停）' },
      returnDelta: { type: 'boolean', description: '结束时附带紧凑 DOM 增量（默认 true）' },
      reason: REASON,
    }, execute: async (input, context) => run(async p => {
      const steps = parsePageBatch(input.steps);
      const outcome = await runPageBatch(p, steps, {
        signal: context.signal,
        isHalted: deps.isHalted,
        stopOnError: input.stopOnError !== false,
        confirm: input.confirm === true,
        returnDelta: input.returnDelta !== false,
      });
      const trace = { batchAnchors: outcome.stepAnchors ?? [], batchStepOk: outcome.stepOk ?? [] };
      if (!outcome.ok) {
        const failure = new Error(outcome.text) as Error & { trace?: Record<string, unknown> };
        failure.trace = trace;
        throw failure;
      }
      await markPageRead(p, 'page_batch');
      return { text: outcome.text, trace };
    }) }),
  ];
  /** Best-effort fingerprint: when a desktop/screen operation's first step opens the program bound right now, record its exe/title. */
  function withWindow(json: string): string {
    try {
      const value = JSON.parse(json) as Record<string, unknown>;
      if (!value || typeof value !== 'object' || Array.isArray(value)) return json;
      if (value.where !== 'desktop' && value.where !== 'screen' && value.where !== 'session') return json;
      if (value.window !== undefined) return json;
      const live = value.where === 'screen' ? deps.screen : value.where === 'session' ? deps.session : deps.desktop;
      const about = live?.about?.();
      if (!about) return json;
      const steps = Array.isArray(value.steps) ? value.steps : [];
      const first = steps[0];
      const target = first && typeof first === 'object' && 'open' in (first as Record<string, unknown>) ? String((first as Record<string, unknown>).open) : '';
      if (!target) return json;
      const low = target.toLowerCase();
      if (low !== (about.app ?? '').toLowerCase() && low !== (about.title ?? '').toLowerCase()) return json;
      const window = { ...(about.exe ? { exe: about.exe } : {}), ...(about.title ? { title: about.title } : {}) };
      if (!window.exe && !window.title) return json;
      value.window = window;
      return JSON.stringify(value);
    } catch { return json; }
  }

  const procedures: ToolSpec[] = [
    ...(deps.init ? [defineTool({ name: 'init', description: '第一次使用，或用户要求重新检查时：扫描这台电脑里的软件位置（加密保存，之后打开程序不用用户再报路径）并自测电脑操作能不能完成，返回一份报告。平时不用调；每次启动会自动做增量检查。', parameters: { full: { type: 'boolean', description: '完整重新扫描（默认整合已有结果做增量）' }, selftest: { type: 'boolean', description: '顺便跑自测（默认跑）' }, reason: REASON },
      execute: async ({ full, selftest }) => deps.init!({ ...(full === undefined ? {} : { full }), ...(selftest === undefined ? {} : { selftest }) }) })] : []),
    defineTool({ name: 'computer_use', description: '用电脑之前先说这次要用的程序或网站（target 只写对象，比如「微信」「B站」，不写要做的事），返回这一类的说明、学会的操作名和文件所在的文件夹；要看某个操作的参数和步骤就读它的文件。不说就列出现在能用的模块、学会的操作有哪些分类，以及哪里坏了。', parameters: { target: { type: 'string' }, reason: REASON },
      // Asked without naming anything, the agent is first told which modules it has right now, and what is broken.
      execute: async ({ target }) => target?.trim() ? catalogText(deps.library, target) : [modules(), catalogText(deps.library), health()].filter(Boolean).join('\n') }),
    defineTool({ name: 'procedure_run', description: '跑一个学会的操作：path 写「分类/操作」，args 是它声明的参数。不调模型，直接回放；没跑通会说第几步、为什么。后台、前台或子会话模式的操作（where 为 desktop/screen/session）如果含 outward 步骤（会真的点下去/发出去），要先确认界面没变，再带 confirm:true 重跑一次。', parameters: { path: { type: 'string', required: true }, args: { type: 'object' }, confirm: { type: 'boolean', description: '确认现在就是那个界面：含 outward 步骤的 desktop/screen/session 回放需要它为 true' }, reason: REASON },
      execute: async ({ path, args, confirm }, context) => runStored(path, args ?? {}, context.signal, confirm === true) }),
    // The format is long and only needed when the agent writes one, so it is handed over on asking rather than sent with every step.
    defineTool({ name: 'procedure_save', description: `把走通的步骤存成操作（同名覆盖并保留旧版）。支持整份 json、局部 patch（配 path）或 fromTrace 蒸馏。文件在 ${deps.library.dir}；不带参数调一次看完整格式。`, parameters: { json: { type: 'string' }, path: { type: 'string', description: 'patch 目标或 fromTrace 默认「分类/操作」' }, patch: { type: 'string', description: '局部修补 JSON：{steps:[{step:1,op:"replace"|"insert"|"delete",value?:{...}}]}' }, fromTrace: { type: 'string', description: '紧凑轨迹文本，或 JSON 选项 {trace?,name?,category?,where?,session?,tool?}' }, reason: REASON },
      execute: async ({ json, path: targetPath, patch, fromTrace }) => {
        const hasJson = Boolean(json?.trim());
        const hasPatch = Boolean(patch?.trim());
        const hasTrace = Boolean(fromTrace?.trim());
        const modes = Number(hasJson) + Number(hasPatch) + Number(hasTrace);
        if (modes === 0) {
          return `操作文件的格式：\n${FORMAT_NOTE}\n局部修补：procedure_save(path="分类/操作", patch='{"steps":[{"step":2,"op":"replace","value":{...}}]}')。\n轨迹蒸馏：procedure_save(fromTrace="紧凑轨迹文本", path="分类/操作") 或传 JSON 选项 {trace?,name?,category?,description?,where?,session?,tool?}。\n新增：锚点可加 testId（匹配 data-testid）；步骤可加 {\"handoff\":{\"prompt\":\"...\",\"timeoutSeconds?\":600,\"verify?\":{...}}} 等你手动操作（继续后只读校验）；桌面 click/type 可加 anchor {automationId?,controlType?,name?,text?} 优先按锚点找、找不到才用 x,y（strictAnchor 可要求必须命中）。保存时会体检选择器：哈希 class、深层 nth-child 会给警告，改用 role+name / text / testId。读过不受信任网页或桌面内容的会话里保存含 desktop/outward/script 的操作会先落成草稿，要用户在设置页「操作审阅」批准后才能回放。`;
        }
        if (modes > 1) throw new Error('没有保存：json、patch 和 fromTrace 只能三选一');

        const saveChecked = (rawJson: string) => {
          const withWin = withWindow(rawJson);
          // 污点门禁：脏会话保存 risky 操作（桌面/outward/script）先落成草稿，由用户在设置页审阅后批准。
          let parsed: Procedure | undefined;
          try { parsed = JSON.parse(withWin) as Procedure; } catch { parsed = undefined; }
          let finalJson = withWin;
          if (parsed) {
            const risky = isRiskyProcedure(parsed);
            if (risky.risky && deps.taint?.dirty() === true && parsed.draft !== true) {
              const draftNote = `会话读过不受信任内容：${deps.taint.summary(120)}；${risky.reasons.slice(0, 3).join('；')}`;
              finalJson = JSON.stringify({ ...parsed, draft: true, draftNote });
            }
          }
          const { path, version } = deps.library.save(finalJson);
          const saved = deps.library.get(path)!;
          const advice = [...desktopAdvice(saved), ...lintText(lintProcedure(saved))];
          const tail = advice.length ? `\n先看看这几处：\n${advice.map(line => `- ${line}`).join('\n')}` : '';
          if (saved.draft) {
            return `已保存 ${path}（第 ${version} 版，草稿）。${saved.draftNote ? `\n原因：${saved.draftNote}` : ''}\n草稿不能回放；请用户在 DSH 设置页「操作审阅」批准后再跑。${tail}`;
          }
          deps.onProcedureSaved?.(path, version);
          return `已保存 ${path}（第 ${version} 版），可以用 procedure_run 跑了。${tail}`;
        };

        try {
          if (hasPatch) {
            if (!targetPath?.trim()) throw new Error('patch 模式必须传 path（例如 "wechat/发送消息"）');
            const base = deps.library.get(targetPath.trim());
            if (!base) throw new Error(`没有 ${targetPath.trim()} 这个操作，先用 computer_use 看看有哪些`);
            const patchObj = JSON.parse(patch!);
            const patched = applyProcedurePatch(base, patchObj);
            return saveChecked(JSON.stringify(patched));
          }
          if (hasTrace) {
            const raw = fromTrace!.trim();
            const splitPath = targetPath?.trim() ? targetPath.trim().split('/') : [];
            const defaultMeta: DistillOptions = splitPath.length === 2
              ? { category: splitPath[0]!, name: splitPath[1]! }
              : splitPath.length === 1 && splitPath[0] ? { name: splitPath[0]! } : {};
            let draft: Procedure;
            if (raw.startsWith('{')) {
              const cfg = JSON.parse(raw) as Record<string, unknown>;
              const opts: DistillOptions = {
                ...defaultMeta,
                ...(typeof cfg.name === 'string' ? { name: cfg.name } : {}),
                ...(typeof cfg.category === 'string' ? { category: cfg.category } : {}),
                ...(typeof cfg.description === 'string' ? { description: cfg.description } : {}),
                ...(cfg.params && typeof cfg.params === 'object' ? { params: cfg.params as Record<string, Param> } : {}),
                ...(typeof cfg.where === 'string' ? { where: cfg.where as Computer } : {}),
                ...(cfg.window && typeof cfg.window === 'object' ? { window: cfg.window as { exe?: string; title?: string } } : {}),
                ...(typeof cfg.session === 'string' ? { session: cfg.session } : {}),
                ...(typeof cfg.tool === 'string' ? { tool: cfg.tool } : {}),
              };
              if (typeof cfg.trace === 'string') draft = distillTrace(cfg.trace, opts);
              else if (deps.distillRecentTrace) draft = await deps.distillRecentTrace(opts);
              else throw new Error('fromTrace 未传 trace 文本，且当前环境未配置本地轨迹读取器');
            } else {
              draft = distillTrace(raw, defaultMeta);
            }
            return saveChecked(JSON.stringify(draft));
          }
          return saveChecked(json!);
        }
        catch (error) { throw new Error(`没有保存：${errorText(error)}（完整格式：不带 json 调一次 procedure_save）`); }
      } }),
    defineTool({ name: 'procedure_note', description: '写某一类操作的说明：这一类对应哪个程序或网站（写上程序名、网址和别称，computer_use 靠它找到这一类）、要注意什么。整份替换，旧的留作版本，最多 1000 字。', parameters: { category: { type: 'string', required: true }, text: { type: 'string', required: true }, reason: REASON },
      execute: async ({ category, text }) => {
        try { return `已写好 ${category} 的说明（第 ${deps.library.saveGuide(category, text)} 版）。`; }
        catch (error) { throw new Error(`没有保存：${errorText(error)}`); }
      } }),
    defineTool({ name: 'procedure_routines', description: '把所有标了 onAlarm 的网页操作（例行操作，比如看各处的未读）各跑一次，在单独的标签页里，不动当前页面；每个操作一行结果，没跑通的照实说。', parameters: { reason: REASON },
      execute: async () => (await deps.routines()) ?? '没有例行操作：网页操作里写 "onAlarm": true 就会在这里跑。' }),
  ];
  const live = deps.screen ?? deps.desktop;
  const desktop: ToolSpec[] = !live ? [] : [
    defineTool({ name: 'desktop', description: (deps.screen ? SCREEN_NOTE : deps.mode?.() === 'session' ? SESSION_NOTE : DESKTOP_NOTE) + (deps.pick ? POLICY_NOTE : '') + OCR_NOTE, parameters: {
      action: { type: 'string', required: true }, app: { type: 'string' }, url: { type: 'string' }, path: { type: 'string' }, file: { type: 'string' }, x: { type: 'number' }, y: { type: 'number' }, x2: { type: 'number' }, y2: { type: 'number' },
      double: { type: 'boolean' }, right: { type: 'boolean' }, hold: { type: 'number' }, text: { type: 'string' }, stream: { type: 'boolean' }, submit: { type: 'boolean' }, key: { type: 'string' }, direction: { type: 'string' }, op: { type: 'string' }, ref: { type: 'string' }, value: { type: 'string' }, max: { type: 'number' }, quiet: { type: 'boolean' }, observe: { type: 'string', description: '观察模式：none（0 图仅返回结果）、delta（0 图返回控件/文字增量，open 时返回 UIA 列表并建基线）、crop、full' }, shot: { type: 'boolean' },
      hive: { type: 'string' }, name: { type: 'string' }, pid: { type: 'number' }, title: { type: 'string' },
      ocr: { type: 'boolean', description: '仅 shot：返回纯文本文字布局（OCR）而不是截图' }, match: { type: 'number', description: 'click_text：用第几个匹配（从 1 起，默认 1）' },
      overlay: { type: 'string', description: '仅 shot：叠加层 none（默认）｜som（把可交互控件与 OCR 文字编号标注在截图上，配合 click 的 mark）｜grid（12×8 网格 A–L × 1–8，配合 zoom 的 cell）' },
      grid: { type: 'string', description: '仅 shot + overlay grid：网格规格 12x8（默认，A–L × 1–8）或 8x6（A–H × 1–6）' },
      mark: { type: 'number', description: '仅 click：点击上次 overlay:"som" 截图里编号为 N 的标记中心（替代 x、y）' },
      cell: { type: 'string', description: '仅 zoom：放大上次 overlay:"grid" 截图里的格子（如 "D4"）到 4×，并叠加细分网格' },
      monitor: { type: 'string', description: '仅整屏 shot（前台/子会话）：primary｜all（默认）｜显示器 id，选择要截的显示器' },
      seconds: { type: 'number' }, every: { type: 'number' }, from: { type: 'number' }, to: { type: 'number' }, at: { type: 'number' }, pause: { type: 'boolean' }, reason: REASON,
    }, execute: async (input, context) => {
      context.signal.throwIfAborted();
      const rawObserve = input.observe;
      if (rawObserve !== undefined && rawObserve !== 'none' && rawObserve !== 'delta' && rawObserve !== 'crop' && rawObserve !== 'full') {
        throw new Error(`observe 只能是 none、delta、crop 或 full，收到：${rawObserve}`);
      }
      const step: DesktopInput = { ...input, ...(rawObserve !== undefined ? { observe: rawObserve } : { observe: undefined }) };
      const routed = deps.pick ? await deps.pick(step as unknown as Record<string, unknown>) : undefined;
      const wholeScreen = routed ? routed.screen : deps.screen !== undefined;
      const targetLive = routed?.live ?? live;
      const exec = () => targetLive.act(step);
      const needsLock = step.action !== 'review' && step.action !== 'inspect';
      const outcome = needsLock && deps.withDesktopLock ? await deps.withDesktopLock(exec) : await exec();
      markDesktopStep(step, targetLive, wholeScreen);
      return pictured(outcome, wholeScreen ? '这是用户电脑整个屏幕的截图。' : '这是用户电脑上当前窗口的截图。');
    } }),
    defineTool({ name: 'batch', description: '一次调用按顺序做多步桌面动作（确定的一串 click/type/press/scroll/uia/paste，中间可 wait 秒或 expect 本地断言）：前面各步不附图、只有最后一步附一张截图校验（verify:false 可全程 0 图）。连续 UIA 填表/点击也强烈建议合并进一次 batch，避免多轮往返。steps 是 JSON 字符串数组，支持 optional:true 跳过可容忍步骤、outward:true 不可逆边界强停（需 confirm:true）。失败照实说，不重试、不伪造。', parameters: {
      steps: { type: 'string', required: true, description: 'JSON 数组字符串，例如 [{"action":"uia","op":"setValue","ref":"0/1","value":"hi"},{"action":"uia","op":"invoke","ref":"0/2"},{"action":"expect","text":"saved"}]' },
      verify: { type: 'boolean', description: '最后一步是否附图，默认 true' },
      stopOnError: { type: 'boolean', description: '某步失败是否停下，默认 true' },
      confirm: { type: 'boolean', description: '允许执行标了 outward:true 的不可逆步骤，默认 false' },
      abortOnPopup: { type: 'boolean', description: '步间检测到新窗口弹窗时立刻中止，默认 false' },
      reason: REASON,
    }, execute: async (input, context) => {
      context.signal.throwIfAborted();
      const steps = parseBatch(input.steps);
      let target = live;
      const runnable = steps.filter(step => step.action !== 'wait' && step.action !== 'expect');
      if (deps.pick && runnable.length > 0) {
        const first = await deps.pick(runnable[0] as unknown as Record<string, unknown>);
        const screenMode = first ? first.screen : deps.screen !== undefined;
        if (first?.live) target = first.live;
        for (let i = 1; i < runnable.length; i += 1) {
          const routed = await deps.pick(runnable[i] as unknown as Record<string, unknown>);
          const mode = routed ? routed.screen : deps.screen !== undefined;
          const sameTarget = !first?.live || !routed?.live || routed.live === first.live;
          if (mode !== screenMode || !sameTarget) throw new Error('一批动作必须在同一个模式里（都后台、都子会话或都前台）：有一步被应用策略分到了另一个模式，请拆成两批');
        }
      }
      let baselineHwnds: Set<number> | undefined;
      if (input.abortOnPopup === true && typeof target.windows === 'function') {
        try {
          baselineHwnds = new Set((await target.windows()).map(w => w.hwnd));
        } catch { /* popup detection is best-effort if listing fails */ }
      }
      const runBatchWork = () => runBatch(steps, {
        act: step => target.act(step),
        signal: context.signal,
        isHalted: deps.isHalted,
        stopOnError: input.stopOnError !== false,
        verify: input.verify !== false,
        confirm: input.confirm === true,
        abortOnPopup: input.abortOnPopup === true,
        checkPopup: baselineHwnds && typeof target.windows === 'function'
          ? async () => {
              const current = await target.windows!();
              const fresh = current.find(w => !baselineHwnds!.has(w.hwnd));
              return fresh ? `${fresh.title || fresh.exe || '未知新窗口'} (hwnd=${fresh.hwnd})` : undefined;
            }
          : undefined,
        checkExpect: async step => {
          const wantTitle = typeof step.title === 'string' && step.title.trim() ? step.title.trim() : '';
          const wantText = typeof step.text === 'string' && step.text.trim() ? step.text.trim() : '';
          if (wantTitle) {
            const actual = target.about?.()?.title ?? '';
            return actual.toLowerCase().includes(wantTitle.toLowerCase())
              ? { ok: true, detail: `窗口标题含「${wantTitle}」` }
              : { ok: false, detail: `当前窗口标题「${actual}」不含「${wantTitle}」` };
          }
          if (wantText) {
            const listed = await target.act({ action: 'uia', op: 'list', shot: false, max: 200 });
            return listed.text.includes(wantText)
              ? { ok: true, detail: `控件树含「${wantText}」` }
              : { ok: false, detail: `控件树未找到「${wantText}」` };
          }
          return { ok: false, detail: 'expect 需要 title 或 text' };
        },
        reason: typeof input.reason === 'string' ? input.reason : undefined,
      });
      const outcome = deps.withDesktopLock ? await deps.withDesktopLock(runBatchWork) : await runBatchWork();
      if (steps.some(s => (s.action === 'uia' && (s.op === 'list' || s.op === 'getText')) || (s.action === 'clipboard' && s.op === 'get'))) markDesktopRead(target, 'batch', deps.screen !== undefined);
      return outcome.image ? { text: outcome.text, images: [{ ...outcome.image, caption: '这是这一批最后一步之后用户电脑上的截图。' }] } : { text: outcome.text };
    } }),
    defineTool({ name: 'inspect_window', description: '先看一个窗口是什么程序、该怎么读它（无障碍文字 uia / 截图 / 网页 CDP），免得对没有可读控件的程序盲目截图、或对网页白列控件。只读，不点不动、不抢焦点。不传 app 就查当前绑定的窗口（后台）或最大的窗口（前台）。', parameters: { app: { type: 'string' }, reason: REASON },
      execute: async input => {
        const step: DesktopInput = { action: 'inspect', ...(typeof input.app === 'string' && input.app.trim() ? { app: input.app.trim() } : {}), ...(typeof input.reason === 'string' ? { reason: input.reason } : {}) };
        const routed = deps.pick ? await deps.pick(step as unknown as Record<string, unknown>) : undefined;
        const result = await (routed?.live ?? live).act(step);
        markDesktopRead(routed?.live ?? live, 'inspect', deps.screen !== undefined);
        return result.text;
      } }),
  ];
  const inbox = deps.inbox;
  /** The switch itself stays offered whatever the mode, or turning it back on could only be done outside the agent. */
  const switching: ToolSpec[] = !deps.setMode ? [] : [
    defineTool({ name: 'desktop_mode', description: `设置怎么操作用户的电脑，现在：${deps.mode?.() ?? 'off'}。mode 取 off（关掉，不再用用户的电脑）｜background（后台：只往当前窗口投递输入，不动用户的鼠标、不抢焦点，用户用着电脑也能用）｜session（子会话：独立子会话容器里用真实输入，不占主桌面键鼠；适合游戏、Chromium/Electron、Qt、Java、WebView2 和管理员窗口）｜foreground（前台 L3：整个屏幕，真的鼠标键盘，用户的鼠标会跟着动，需要管理员权限）。切到前台等于接管用户的鼠标键盘，必须先问用户同不同意，同意了再带 confirm: true 调用；随后 L3 还会播放提示音并用非抢焦点通知请求可审计授权，超时默认拒绝，执行后恢复现场；不带 confirm 不会去请求管理员权限。首次切到 session 也要先问用户同不同意（会走管理员授权），同意了再带 confirm: true 调用；需要系统修复、凭据或提权投递时同样带 confirm: true。从后台切到前台失败时后台模式会留着。`, parameters: {
      mode: { type: 'string', required: true }, confirm: { type: 'boolean', description: '切到前台或首次切到 session 要用户明确同意，传 true' }, reason: REASON,
    }, execute: async ({ mode, confirm }) => {
      if (!isDesktopMode(mode)) throw new Error(`mode 只能是 ${DESKTOP_MODES.join('、')}`);
      if (mode === 'foreground' && confirm !== true) return '还没有切换：前台模式（L3）会接管用户的鼠标键盘，并请用户确认管理员权限与 L3 授权。先问用户同不同意，同意了再带 confirm: true 调用。';
      if (mode === 'session' && confirm !== true && deps.mode?.() !== 'session') return '还没有切换：session 模式在独立的子会话容器里用真实输入，不占主桌面键鼠，首次开启要先问用户同不同意（会走管理员授权），同意了再带 confirm: true 调用。';
      const why = await deps.setMode!(mode);
      if (why) return mode === 'foreground' && deps.mode?.() === 'background' ? `前台模式没有打开，仍保持后台模式：${why}` : `没能切换：${why}`;
      return mode === 'off' ? '已关闭桌面控制。' : mode === 'background' ? '已切换到后台模式：只向目标窗口投递输入，不动用户的鼠标、不抢焦点。' : mode === 'session' ? '已切换到 session 模式：在独立的子会话容器里用真实输入，不占主桌面键鼠。' : '已切换到前台模式：整个屏幕，使用真实的鼠标和键盘。';
    } }),
  ];
  const mail: ToolSpec[] = !inbox ? [] : [
    defineTool({ name: 'inbox_read', description: '看信箱：任务栏上有程序在闪、或者来了系统通知时，这里汇总一句（每个程序一行）。只告诉你有动静，不替你打开；看不看、回不回你自己定。', parameters: { reason: REASON },
      execute: async () => inbox() ?? '信箱里没有新的动静。' }),
  ];
  return [...page, ...procedures, ...switching, ...desktop, ...mail];

  /** The modules the agent can use now; the desktop line follows its switch and mode. */
  function modules(): string {
    // 按应用策略可能同时借来前台助手，所以先看用户自己选的是哪个模式，只有没给 mode 时才按有没有整屏工具来猜。
    const chosen = deps.mode?.();
    const whole = chosen === 'foreground' || (chosen === undefined && deps.screen !== undefined);
    const what = chosen === 'session' ? 'session 模式：独立子会话，不占主桌面键鼠' : whole ? '前台模式：整个屏幕，真的鼠标键盘' : '后台模式：一个窗口，不动用户的鼠标';
    const desktop = deps.desktop || deps.screen || deps.session ? `desktop（用户的电脑，${what}）` : '';
    const switching = deps.setMode ? `desktop_mode（关闭、后台、session、前台之间切换，现在：${deps.mode?.() ?? 'off'}）` : '';
    return `现在能用：page_*（专用浏览器）、${desktop ? `${desktop}、` : ''}${switching ? `${switching}、` : ''}procedure_*（学会的操作）${inbox ? '、inbox_read（信箱）' : ''}。`;
  }
  function health(): string {
    const faults = deps.health();
    return faults.length ? `现在有问题的：\n${faults.map(line => `- ${line}`).join('\n')}` : '';
  }
  function pictured(result: DesktopResult, caption: string): ToolResult {
    if (!result.image) return { text: result.text };
    const image: Image = { ...result.image, caption: result.image.caption ?? caption };
    return { text: result.text, images: [image] };
  }

  /** Filing what was read must never cost the read itself, so a failure is a line after the result. */
  async function filed(path: string, map: MessageMap, rows: Row[], args: Args): Promise<string> {
    if (!deps.messages) return '';
    try {
      const { records, skipped } = messageRecords(path, map, rows, args);
      const { written } = records.length ? await deps.messages.record(records) : { written: 0 };
      return `\n新记进消息记录 ${written} 条${skipped ? `，跳过 ${skipped} 条缺字段的` : ''}。`;
    } catch (error) { return `\n（没能记进消息记录：${errorText(error)}）`; }
  }

  /** The steps that really land: clicks/typing/keys marked outward, i.e. things that commit or send. */
  function outwardOutline(procedure: Procedure): string[] {
    if (procedure.where === undefined) return [];
    const outline: string[] = [];
    procedure.steps.forEach((step, index) => {
      if (procedure.where === 'mixed' && 'surface' in step && step.surface === 'page') return;
      if (!('outward' in step) || step.outward !== true) return;
      const at = `第 ${index + 1} 步`;
      if ('click' in step) outline.push(`${at} 点击`);
      else if ('type' in step) outline.push(`${at} 输入`);
      else if ('press' in step) outline.push(`${at} 按键 ${step.press}`);
      else if ('drag' in step) outline.push(`${at} 拖动`);
      else if ('uia' in step) outline.push(`${at} UIA ${step.uia.op}`);
      else outline.push(at);
    });
    return outline;
  }

  /** A saved operation, newest version first, falling back to the ones it replaced. */
  async function runStored(path: string, input: Record<string, unknown>, signal: AbortSignal, confirm = false): Promise<ToolResult> {
    const procedure = deps.library.get(path);
    if (!procedure) throw new Error(`没有 ${path} 这个操作，先用 computer_use 看看有哪些`);
    if (procedure.draft) throw new Error(`PROCEDURE_DRAFT：${path} 是草稿，等待用户在设置页「操作审阅」批准后才能回放`);
    const hooks = deps.handoff ? { handoff: deps.handoff } : undefined;
    checkArgs(procedure, input);
    const kept = deps.library.kept(path);
    if (procedure.where === 'mixed') {
      const surfaces = new Set(procedure.steps.map(s => s.surface));
      const needsDesktop = surfaces.has('desktop') || surfaces.has('screen') || surfaces.has('session');
      if (surfaces.has('desktop') && !deps.desktop) throw new Error(`${path} 的混合步骤需要后台桌面控制（desktop），要用户先打开桌面控制`);
      if (surfaces.has('screen') && !deps.screen) throw new Error(`${path} 的混合步骤需要前台模式（screen），要请用户把桌面控制切到前台模式`);
      if (surfaces.has('session') && !deps.session) throw new Error(`${path} 的混合步骤需要子会话容器（session），要请用户把桌面控制切到 session 模式并等子会话就绪`);
      if (needsDesktop && !confirm) {
        const outline = [procedure, ...kept.map(version => version.procedure)].flatMap(outwardOutline);
        if (outline.length) throw new Error(`${path} 回放会把东西真的点下去/发出去（${outline.join('；')}）。回放照着存下来的像素坐标盲点，窗口位置或大小变了就可能点到别处；确认现在还是那个界面、就是要这么做，带 confirm:true 再跑一次。`);
      }
      let outcome: Awaited<ReturnType<typeof runVersions>>, last: DesktopResult['image'];
      const wrapHands = (target: ToolsDeps['desktop']) => target && ({
        act: async (step: DesktopInput) => { const result = await target.act(step); last = result.image ?? last; return result; },
        about: () => target.about?.(),
        locate: async (anchor: Parameters<NonNullable<DesktopHands['locate']>>[0]) => target.locate?.(anchor),
        winState: async () => target.winState?.(),
      });
      const executeMixed = async (page?: Parameters<Parameters<typeof run>[0]>[0], queued?: AbortSignal) => {
        const runtime: MixedRuntime = {
          ...(page ? { page } : {}),
          ...(surfaces.has('desktop') ? { desktop: wrapHands(deps.desktop) } : {}),
          ...(surfaces.has('screen') ? { screen: wrapHands(deps.screen) } : {}),
          ...(surfaces.has('session') ? { session: wrapHands(deps.session) } : {}),
        };
        const mergedSignal = queued ? AbortSignal.any([queued, signal]) : signal;
        return runVersions(procedure, kept, input, runtime, mergedSignal, deps.isHalted, hooks);
      };
      try {
        const runBody = () => surfaces.has('page')
          ? run((p, queued) => executeMixed(p, queued))
          : executeMixed();
        outcome = needsDesktop && deps.withDesktopLock ? await deps.withDesktopLock(runBody) : await runBody();
      } catch (error) { noteRun(deps.library, path, { thrown: error }); throw error; }
      noteRun(deps.library, path, outcome);
      const { result, ran, fallback } = outcome;
      const images: Image[] = last ? [{ ...last, caption: '这是操作跑完时用户电脑上的截图。' }] : [];
      const seen = last ? '\n最后一张截图附在结果里，看看做成了没有。' : '';
      if (!result.ok) {
        const repair = !result.outwardDone && !deps.isHalted?.() ? repairPackText(path, buildRepairPack(ran, result)) : '';
        return { text: failureWithHint(path, result, result.wanted) + repair + seen, images };
      }
      const body = (Object.keys(result.values).length || result.rows.length ? resultText(result) : '做完了。') + (result.notes?.length ? `\n（${result.notes.join('；')}）` : '');
      return { text: body + seen + (fallback ? `\n（${fallbackText(fallback)}）` : ''), images };
    }
    // Each mode replays what was found in it: one window in the background, the whole screen in the foreground.
    const live = procedure.where === 'screen' ? deps.screen : procedure.where === 'desktop' ? deps.desktop : procedure.where === 'session' ? deps.session : undefined;
    if (procedure.where === 'desktop' && !live) throw new Error(`${path} 是用户电脑上的操作（后台模式），要用户先打开桌面控制`);
    if (procedure.where === 'screen' && !live) throw new Error(`${path} 是在整个屏幕上做的操作（前台模式），要请用户把桌面控制切到前台模式`);
    if (procedure.where === 'session' && !live) throw new Error(`${path} 是在子会话容器里做的操作（session 模式），要请用户把桌面控制切到 session 模式并等子会话就绪`);
    // A replay is blind: it clicks stored pixel coordinates. If it can send/commit, the caller must confirm the screen
    // is still the one it was saved on — otherwise a moved/resized window would click somewhere it never chose.
    if (procedure.where !== undefined && !confirm) {
      const outline = [procedure, ...kept.map(version => version.procedure)].flatMap(outwardOutline);
      if (outline.length) throw new Error(`${path} 回放会把东西真的点下去/发出去（${outline.join('；')}）。回放照着存下来的像素坐标盲点，窗口位置或大小变了就可能点到别处；确认现在还是那个界面、就是要这么做，带 confirm:true 再跑一次。`);
    }
    let outcome, last: DesktopResult['image'];
    // On the desktop (and in a session container) every step answers with a picture; the last one is what the run is checked by.
    const hands = live && { act: async (step: DesktopInput) => { const result = await live.act(step); last = result.image ?? last; return result; }, about: () => live.about?.(), locate: async (anchor: Parameters<NonNullable<DesktopHands['locate']>>[0]) => live.locate?.(anchor), winState: async () => live.winState?.() };
      try {
        outcome = procedure.where !== undefined
          ? await (deps.withDesktopLock
            ? deps.withDesktopLock(() => runVersions(procedure, kept, input, hands!, signal, deps.isHalted, hooks))
            : runVersions(procedure, kept, input, hands!, signal, deps.isHalted, hooks))
          : await run((p, queued) => runVersions(procedure, kept, input, p, AbortSignal.any([queued, signal]), deps.isHalted, hooks));
      } catch (error) { noteRun(deps.library, path, { thrown: error }); throw error; }
    noteRun(deps.library, path, outcome);
    const { result, ran, fallback } = outcome;
    const images: Image[] = last ? [{ ...last, caption: '这是操作跑完时用户电脑上的截图。' }] : [];
    const seen = last ? '\n最后一张截图附在结果里，看看做成了没有。' : '';
    if (!result.ok) {
      const repair = !result.outwardDone && !deps.isHalted?.() ? repairPackText(path, buildRepairPack(ran, result)) : '';
      return { text: failureWithHint(path, result, result.wanted) + repair + seen, images };
    }
    if (procedure.where !== undefined) return { text: '做完了。' + (result.notes?.length ? `\n（${result.notes.join('；')}）` : '') + (fallback ? `（${fallbackText(fallback)}趁现在用 desktop 把最新版走通再存。）` : '') + (seen || '（没有截图，用 desktop shot 看看结果）'), images };
    // The version that ran declares what it read, and its own arguments are what fill the records.
    const messages = ran.where === undefined && ran.messages && result.rows.length ? await filed(path, ran.messages, result.rows, checkArgs(ran, input)) : '';
    return { text: resultText(result) + messages + (fallback ? `\n（${fallbackText(fallback)}页面可能改了，或新旧页面并存。趁现在修：用 page_* 看看现在的页面，改好再 procedure_save，新旧页面都要能跑。）` : '') };
  }
}

// src/desktop/sessionBanner.ts
// 子会话模式的主桌面提示（G4）：切到子会话后，原机（主桌面）仍要显示
// 「DSH 正在子会话中操作 {app}」。子会话里的输入、截图都落在子会话桌面，
// 这条横幅走主桌面 helper 的 sign 命令：hwnd:0 是全屏顶部胶囊（和 screen 模式同一条路），
// 但 glow:false 只要胶囊、不要全屏边缘光框（用户：“原桌面为什么会有一个框”）。
// 不抢焦点、不改用户的前台窗口。显隐只由子会话存续决定，不因每个动作闪。
import { bannerText, readAppearance } from '../appearance.ts';

export type MainDesktopSign = (show: boolean, app?: string, task?: string, mode?: 'plain' | 'session') => Promise<void>;

export interface MainDesktopSignDeps {
  /** 主桌面 helper 的调用口（win32.ps1 的 sign 命令）。 */
  call(op: string, args?: Record<string, unknown>): Promise<unknown>;
  /** 和 desktop/screen 一样：提示画不出来只报一条 fault，绝不让一次操作失败。 */
  signFault?(text: string | undefined): void;
}

/** 常驻顶部胶囊横幅（默认子会话模式；传 mode='plain' 用于专用浏览器等普通提示）。文本与样式读当前外观设置；show=false 只收提示。 */
export function createMainDesktopSign(deps: MainDesktopSignDeps): MainDesktopSign {
  return async (show, app, task, mode = 'session') => {
    try {
      const banner = readAppearance().banner;
      const args: Record<string, unknown> = show
        ? { show: true, hwnd: 0, text: bannerText(app, { mode, task }), hint: banner.hint, stop: banner.stop, stopped: banner.stopped, style: banner, glow: false }
        : { show: false };
      await deps.call('sign', args);
      deps.signFault?.(undefined);
    } catch (error) {
      deps.signFault?.(`操作提示没能显示：${error instanceof Error ? error.message : String(error)}`);
    }
  };
}

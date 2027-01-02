# src/ecosystem/computer/desktop/win32.ps1
# The agent's hands on the user's computer, from Windows itself: no driver to install. One request per stdin line,
# {"id":1,"op":"windows","args":{}}, one reply per stdout line, {"id":1,"data":...} or {"id":1,"error":"..."}.
# Input is posted to the window, never sent through the user's mouse and keyboard, so the pointer and the
# foreground stay theirs. Stdin closing is the only way this process ends.
# With -Pipe it is foreground mode's helper instead: started as administrator, it talks over that pipe (see below).
param([string]$Pipe = '', [string]$Key = '')
# Session helpers started through the elevated launcher receive the hello key in their environment, not on a command line.
if ([string]::IsNullOrEmpty($Key)) { $Key = $env:EVOCU_SESSION_HELLO_KEY }
if (-not [string]::IsNullOrEmpty($env:EVOCU_SESSION_HELLO_KEY)) {
    Remove-Item Env:EVOCU_SESSION_HELLO_KEY -ErrorAction SilentlyContinue
}
$ErrorActionPreference = 'Stop'

$win32Source = @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using Accessibility;

public class DeskWindow { public long hwnd { get; set; } public long owner { get; set; } public uint pid { get; set; } public string exe { get; set; } public string title { get; set; } public bool minimized { get; set; } public int width { get; set; } public int height { get; set; } }
public class DeskShot { public int width { get; set; } public int height { get; set; } public int clientWidth { get; set; } public int clientHeight { get; set; } public string print { get; set; } public int left { get; set; } public int top { get; set; } public bool covered { get; set; } public bool foreground { get; set; } }
public class DeskMark { public int id { get; set; } public double x { get; set; } public double y { get; set; } public double w { get; set; } public double h { get; set; } public string label { get; set; } }
public class DeskMonitorInfo { public int id { get; set; } public string deviceName { get; set; } public bool primary { get; set; } public int x { get; set; } public int y { get; set; } public int w { get; set; } public int h { get; set; } public int dpiX { get; set; } public int dpiY { get; set; } public double scale { get; set; } }
public class DeskVirtualRect { public int x { get; set; } public int y { get; set; } public int w { get; set; } public int h { get; set; } }
public class DeskMonitors { public DeskMonitorInfo[] monitors { get; set; } public int primary { get; set; } public DeskVirtualRect @virtual { get; set; } }

public static class Desk {
  /** Set by the PowerShell side for one input: where the drawn DSH cursor goes, and which window it follows. */
  public static long CursorHwnd;
  public static Action<int,int> CursorSink;
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct GUITHREADINFO { public int cbSize, flags; public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret; public RECT rcCaret; }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct MONITORINFOEX { public int cbSize; public RECT rcMonitor; public RECT rcWork; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string szDevice; }
  delegate bool MonitorEnumProc(IntPtr monitor, IntPtr dc, ref RECT rect, IntPtr data);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("shcore.dll")] static extern int SetProcessDpiAwareness(int value);
  [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr monitor, int dpiType, out uint dpiX, out uint dpiY);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc cb, IntPtr data);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool GetMonitorInfoW(IntPtr monitor, ref MONITORINFOEX info);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attribute, out int value, int size);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  // The wide version: through PostMessageA a Chinese WM_CHAR is read as ANSI bytes and arrives garbled.
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool PostMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
  static bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l) { return PostMessageW(h, msg, w, l); }
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr h, POINT p, uint flags);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] static extern bool GetKeyboardState(byte[] state);
  [DllImport("user32.dll")] static extern bool SetKeyboardState(byte[] state);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll", EntryPoint = "SendMessageW")] static extern IntPtr SendClickToControl(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr h);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", CharSet = CharSet.Unicode)] static extern IntPtr SendTextMessageTimeout(IntPtr h, uint msg, IntPtr w, string l, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW", CharSet = CharSet.Unicode)] static extern IntPtr SendBufferMessageTimeout(IntPtr h, uint msg, IntPtr w, System.Text.StringBuilder l, uint flags, uint timeout, out IntPtr result);
  static bool TrySetTextBackground(IntPtr hwnd, string text) {
    var cls = new System.Text.StringBuilder(256);
    GetClassNameW(hwnd, cls, cls.Capacity);
    if (cls.ToString().IndexOf("edit", StringComparison.OrdinalIgnoreCase) < 0) return false;
    IntPtr result;
    // WM_SETTEXT (0x000C) with SMTO_ABORTIFHUNG (0x0002): updates Edit/WinForms TextBox text without SetFocus or raising the window.
    IntPtr ok = SendTextMessageTimeout(hwnd, 0x000C, IntPtr.Zero, text, 0x0002, 3000, out result);
    return ok != IntPtr.Zero && result != IntPtr.Zero;
  }
  static bool TrySelectItemBackground(AutomationElement item, string itemName) {
    if (string.IsNullOrEmpty(itemName)) return false;
    AutomationElement cur = item;
    for (int depth = 0; depth < 3 && cur != null; depth++) {
      try { cur = TreeWalker.RawViewWalker.GetParent(cur); } catch (Exception) { break; }
      if (cur == null) break;
      int h = 0;
      try { h = cur.Current.NativeWindowHandle; } catch (Exception) { continue; }
      if (h == 0) continue;
      IntPtr ch = new IntPtr(h);
      var clsBuf = new System.Text.StringBuilder(256);
      GetClassNameW(ch, clsBuf, clsBuf.Capacity);
      string cls = clsBuf.ToString();
      bool isCombo = cls.IndexOf("combobox", StringComparison.OrdinalIgnoreCase) >= 0;
      bool isList = cls.IndexOf("listbox", StringComparison.OrdinalIgnoreCase) >= 0 && cls.IndexOf("combolbox", StringComparison.OrdinalIgnoreCase) < 0;
      if (!isCombo && !isList) continue;
      uint msgCount = isCombo ? 0x0146u : 0x018Bu;
      uint msgLen = isCombo ? 0x0149u : 0x018Au;
      uint msgText = isCombo ? 0x0148u : 0x0189u;
      uint msgSetSel = isCombo ? 0x014Eu : 0x0186u;
      int count = SendClickToControl(ch, msgCount, IntPtr.Zero, IntPtr.Zero).ToInt32();
      if (count <= 0 || count > 2000) return false;
      int matchIdx = -1;
      for (int i = 0; i < count; i++) {
        int len = SendClickToControl(ch, msgLen, new IntPtr(i), IntPtr.Zero).ToInt32();
        if (len < 0 || len > 4096) continue;
        var sb = new System.Text.StringBuilder(len + 2);
        IntPtr ignored;
        if (SendBufferMessageTimeout(ch, msgText, new IntPtr(i), sb, 0x0002, 2000, out ignored) != IntPtr.Zero && sb.ToString() == itemName) {
          matchIdx = i;
          break;
        }
      }
      if (matchIdx < 0) return false;
      // CB_SETCURSEL / LB_SETCURSEL updates selection silently without opening dropdowns or calling SetFocus.
      int setRes = SendClickToControl(ch, msgSetSel, new IntPtr(matchIdx), IntPtr.Zero).ToInt32();
      if (setRes < 0) return false;
      IntPtr parent = GetParent(ch);
      if (parent != IntPtr.Zero) {
        int ctrlId = GetDlgCtrlID(ch);
        IntPtr wParam = new IntPtr(((1 & 0xFFFF) << 16) | (ctrlId & 0xFFFF)); // CBN_SELCHANGE == LBN_SELCHANGE == 1
        SendClickToControl(parent, 0x0111u, wParam, ch); // WM_COMMAND
      }
      return true;
    }
    return false;
  }
  [DllImport("oleacc.dll")] static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint id, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out object acc);
  /** A control with its own window but no classic press: MSAA's default action usually does not raise the window. */
  static bool TryAccessibleInvoke(IntPtr hwnd) {
    try {
      Guid iid = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71");
      object acc;
      int hr = AccessibleObjectFromWindow(hwnd, 0xFFFFFFFC, ref iid, out acc);
      if (hr != 0 || acc == null) return false;
      var accessible = acc as Accessibility.IAccessible;
      if (accessible == null) return false;
      accessible.accDoDefaultAction(0);
      return true;
    } catch (Exception) { return false; }
  }
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int command);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern bool GetWindowDisplayAffinity(IntPtr h, out uint affinity);
  [DllImport("shlwapi.dll", CharSet = CharSet.Unicode)] static extern int AssocQueryStringW(uint flags, uint str, string assoc, string extra, System.Text.StringBuilder output, ref uint length);
  [DllImport("imm32.dll")] static extern IntPtr ImmGetDefaultIMEWnd(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  // Park a window off every monitor without activating it (SWP_NOACTIVATE), so the agent works without covering the user.
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int ht, uint flags);
  // Clipboard: the user's shared text buffer. Reading is passive; writing changes state they share, so the tool says so.
  [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr h);
  [DllImport("user32.dll")] static extern bool CloseClipboard();
  [DllImport("user32.dll")] static extern bool EmptyClipboard();
  [DllImport("user32.dll")] static extern int CountClipboardFormats();
  [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
  [DllImport("user32.dll")] static extern IntPtr SetClipboardData(uint format, IntPtr data);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalAlloc(uint flags, UIntPtr bytes);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr h);
  [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr h);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalFree(IntPtr h);
  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mouse; [FieldOffset(0)] public KEYBDINPUT key; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }

  // Per-monitor aware, so window sizes, screenshots and posted coordinates are all real pixels on a scaled screen.
  // Per-Monitor V2 where Windows has it (10 1703+); SetProcessDpiAwareness(2) (8.1+) is the documented fallback.
  static readonly IntPtr PER_MONITOR = new IntPtr(-4);
  static bool dpiReady;
  public static void Aware() {
    if (!dpiReady) {
      dpiReady = true;
      bool set = false;
      try { set = SetProcessDpiAwarenessContext(PER_MONITOR); } catch (Exception) { set = false; }
      if (!set) { try { SetProcessDpiAwareness(2); } catch (Exception) { } }
    }
    try { SetThreadDpiAwarenessContext(PER_MONITOR); } catch (Exception) { }
  }

  public static long Foreground() { return GetForegroundWindow().ToInt64(); }
  /** Keyboard focus of the foreground thread, without touching it. */
  public static long Focus() {
    var front = GetForegroundWindow();
    if (front == IntPtr.Zero) return 0;
    uint pid, thread = GetWindowThreadProcessId(front, out pid);
    var info = new GUITHREADINFO(); info.cbSize = Marshal.SizeOf(info);
    return GetGUIThreadInfo(thread, ref info) && info.hwndFocus != IntPtr.Zero ? info.hwndFocus.ToInt64() : 0;
  }
  public static bool CursorTo(int x, int y) { return SetCursorPos(x, y); }
  /** AssocQueryString(ASSOCF_NONE, ASSOCSTR_EXECUTABLE, extension, null): empty when Windows has no default program. */
  public static string AssocExecutable(string file) {
    string ext = System.IO.Path.GetExtension(file);
    if (string.IsNullOrEmpty(ext)) return "";
    uint len = 1024;
    var buffer = new System.Text.StringBuilder((int)len);
    int hr = AssocQueryStringW(0, 2, ext, null, buffer, ref len);
    return hr == 0 ? buffer.ToString() : "";
  }
  /** IME conversion/open state of the foreground window's default IME, best effort; null when unavailable. */
  public static int[] ImeState(long hwnd) {
    if (hwnd == 0) return null;
    try {
      IntPtr ime = ImmGetDefaultIMEWnd(new IntPtr(hwnd));
      if (ime == IntPtr.Zero) return null;
      int conversion = SendClickToControl(ime, 0x283, (IntPtr)1, IntPtr.Zero).ToInt32();
      int open = SendClickToControl(ime, 0x283, (IntPtr)5, IntPtr.Zero).ToInt32();
      return new int[] { conversion, open };
    } catch (Exception) { return null; }
  }
  public static bool SetImeState(long hwnd, int conversion, int open) {
    if (hwnd == 0) return false;
    try {
      IntPtr ime = ImmGetDefaultIMEWnd(new IntPtr(hwnd));
      if (ime == IntPtr.Zero) return false;
      SendClickToControl(ime, 0x283, (IntPtr)2, new IntPtr(conversion));
      SendClickToControl(ime, 0x283, (IntPtr)6, new IntPtr(open));
      return true;
    } catch (Exception) { return false; }
  }
  public static int[] DisplaySize() { return new int[] { GetSystemMetrics(0), GetSystemMetrics(1) }; }
  /**
   * Every monitor in physical pixels on the virtual desktop (a monitor left of or above the primary has negative x/y),
   * with its effective DPI from shcore (96 when unavailable). The primary is always id 1; the rest are ordered by
   * position and named 2..N. `virtual` is the whole virtual desktop rectangle in the same coordinates.
   */
  public static DeskMonitors Monitors() {
    Aware();
    var found = new List<DeskMonitorInfo>();
    bool enumerated = EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, delegate(IntPtr monitor, IntPtr dc, ref RECT rect, IntPtr data) {
      var info = new MONITORINFOEX();
      info.cbSize = Marshal.SizeOf(typeof(MONITORINFOEX));
      int x = rect.L, y = rect.T, w = rect.R - rect.L, h = rect.B - rect.T;
      bool primary = false; string name = "";
      if (GetMonitorInfoW(monitor, ref info)) {
        x = info.rcMonitor.L; y = info.rcMonitor.T; w = info.rcMonitor.R - info.rcMonitor.L; h = info.rcMonitor.B - info.rcMonitor.T;
        primary = (info.dwFlags & 1) != 0;
        name = info.szDevice ?? "";
      }
      int dx = 96, dy = 96;
      try { uint gx, gy; if (GetDpiForMonitor(monitor, 0, out gx, out gy) == 0) { dx = (int)gx; dy = (int)gy; } } catch (Exception) { dx = 96; dy = 96; }
      if (dx <= 0) dx = 96; if (dy <= 0) dy = 96;
      found.Add(new DeskMonitorInfo { deviceName = name, primary = primary, x = x, y = y, w = w, h = h, dpiX = dx, dpiY = dy, scale = Math.Round(dx / 96.0, 4) });
      return true;
    }, IntPtr.Zero);
    if (!enumerated || found.Count == 0) throw new Exception("EnumDisplayMonitors returned no monitors");
    found.Sort(delegate(DeskMonitorInfo a, DeskMonitorInfo b) {
      if (a.primary != b.primary) return a.primary ? -1 : 1;
      int c = a.x.CompareTo(b.x); if (c != 0) return c;
      c = a.y.CompareTo(b.y); if (c != 0) return c;
      return string.CompareOrdinal(a.deviceName ?? "", b.deviceName ?? "");
    });
    int primaryId = 1;
    for (int i = 0; i < found.Count; i++) { found[i].id = i + 1; if (found[i].primary) primaryId = found[i].id; }
    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
    if (vw <= 0 || vh <= 0) {
      int l = int.MaxValue, t = int.MaxValue, r = int.MinValue, b = int.MinValue;
      foreach (var m in found) { l = Math.Min(l, m.x); t = Math.Min(t, m.y); r = Math.Max(r, m.x + m.w); b = Math.Max(b, m.y + m.h); }
      vx = l; vy = t; vw = r - l; vh = b - t;
    }
    return new DeskMonitors { monitors = found.ToArray(), primary = primaryId, @virtual = new DeskVirtualRect { x = vx, y = vy, w = vw, h = vh } };
  }
  public static uint DisplayAffinity(long hwnd) {
    uint affinity;
    return GetWindowDisplayAffinity(new IntPtr(hwnd), out affinity) ? affinity : 0;
  }

  /**
   * Top-level windows a person could look at: visible, not a tool window, not cloaked, titled. Owned ones count: a
   * program's dialogs and panels (WeChat's Moments composer) are owned by its main window.
   */
  public static List<DeskWindow> Windows() {
    Aware();
    var list = new List<DeskWindow>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h) || (GetWindowLong(h, -20) & 0x80) != 0) return true;
      int cloaked;
      if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      var title = new StringBuilder(256);
      GetWindowText(h, title, 256);
      if (title.Length == 0) return true;
      uint pid;
      GetWindowThreadProcessId(h, out pid);
      string exe = "";
      try { exe = Process.GetProcessById((int)pid).ProcessName; } catch (Exception) { }
      RECT r;
      GetWindowRect(h, out r);
      list.Add(new DeskWindow { hwnd = h.ToInt64(), owner = GetWindow(h, 4).ToInt64(), pid = pid, exe = exe, title = title.ToString(), minimized = IsIconic(h), width = r.R - r.L, height = r.B - r.T });
      return true;
    }, IntPtr.Zero);
    return list;
  }

  /**
   * Fresh identity and geometry of one window for stale-state refusal: a window that is gone, or whose title, exe,
   * position or size changed since the caller looked, is told apart from the one it meant. Null when it is gone.
   */
  public static System.Collections.Hashtable WindowState(long hwnd) {
    Aware();
    var h = new IntPtr(hwnd);
    if (hwnd == 0 || !IsWindow(h)) return null;
    RECT r;
    if (!GetWindowRect(h, out r)) return null;
    var title = new StringBuilder(1024);
    GetWindowText(h, title, title.Capacity);
    uint pid;
    GetWindowThreadProcessId(h, out pid);
    string exe = "";
    try { exe = Process.GetProcessById((int)pid).ProcessName; } catch (Exception) { }
    var state = new System.Collections.Hashtable();
    state["hwnd"] = h.ToInt64();
    state["title"] = title.ToString();
    state["exe"] = exe;
    state["pid"] = (int)pid;
    state["left"] = r.L;
    state["top"] = r.T;
    state["width"] = r.R - r.L;
    state["height"] = r.B - r.T;
    state["visible"] = IsWindowVisible(h);
    return state;
  }

  static IntPtr Live(long hwnd) {
    var h = new IntPtr(hwnd);
    if (!IsWindow(h)) throw new Exception("window " + hwnd + " is gone");
    return h;
  }

  /**
   * The client area as the window itself draws it, covered or not; a part of it when w > 0. The picture is shrunk to
   * fit `edge` and enlarged at most `grow` times, so a small part can be looked at closely.
   */
  public static DeskShot Shot(long hwnd, string file, int edge, double grow, int x, int y, int w, int h, int markX, int markY, string overlay, DeskMark[] marks, string grid) {
    Aware();
    var window = Live(hwnd);
    bool covered = Covered(window);
    RECT c;
    GetClientRect(window, out c);
    if (c.R <= 0 || c.B <= 0) throw new Exception("the window has no client area");
    // The client area's top-left in virtual-desktop physical pixels, so screen-pixel anchors map into this picture.
    var origin = new POINT();
    bool mapped = ClientToScreen(window, ref origin);
    int clientLeft = mapped ? origin.X : 0, clientTop = mapped ? origin.Y : 0;
    using (var full = new Bitmap(c.R, c.B, PixelFormat.Format32bppArgb)) {
      using (var g = Graphics.FromImage(full)) {
        var dc = g.GetHdc();
        // PW_CLIENTONLY | PW_RENDERFULLCONTENT: without the second flag GPU-drawn windows come out black.
        bool drawn;
        try { drawn = PrintWindow(window, dc, 3); } finally { g.ReleaseHdc(dc); }
        if (!drawn) {
          uint pid; GetWindowThreadProcessId(window, out pid);
          throw new Exception(Elevated(pid) ? "ELEVATED: the window belongs to a program running as administrator" : "PrintWindow failed");
        }
      }
      var picture = Render(full, file, edge, grow, x, y, w, h, markX, markY, clientLeft, clientTop, overlay, marks, grid);
      picture.covered = covered;
      picture.foreground = GetForegroundWindow() == window;
      return picture;
    }
  }
  /**
   * True when another window sits on top of this one at its middle. A covered window may stop repainting (browsers do),
   * so the picture can be older than the moment it was asked for; the caller says so instead of passing it off as live.
   */
  static bool Covered(IntPtr window) {
    RECT r;
    if (!GetClientRect(window, out r)) return false;
    if (r.R <= 0 || r.B <= 0) return false;
    var p = new POINT();
    p.X = r.R / 2;
    p.Y = r.B / 2;
    if (!ClientToScreen(window, ref p)) return false;
    var at = WindowFromPoint(p);
    if (at == IntPtr.Zero) return false;
    return GetAncestor(at, 2) != window;
  }
  /** The whole screen (every monitor), as foreground mode sees it; positions on it are screen positions from left, top. */
  public static DeskShot Screen(string file, int edge, double grow, int x, int y, int w, int h, int markX, int markY, string overlay, DeskMark[] marks, string grid, string monitor) {
    Aware();
    int left = GetSystemMetrics(76), top = GetSystemMetrics(77), width = GetSystemMetrics(78), height = GetSystemMetrics(79);
    // monitor: "all" (default, whole virtual desktop), "primary", or a monitor id from Monitors(). A single monitor
    // captures its own rectangle; left/top stay its virtual-desktop origin and x/y/w/h are relative to that bitmap.
    string pick = string.IsNullOrEmpty(monitor) ? "all" : monitor.Trim().ToLowerInvariant();
    if (pick != "all") {
      DeskMonitors all = Monitors();
      DeskMonitorInfo target = null;
      if (pick == "primary") {
        foreach (var m in all.monitors) if (m.id == all.primary) target = m;
      } else {
        int id;
        if (!int.TryParse(pick, out id)) throw new Exception("monitor must be all, primary or a monitor id");
        foreach (var m in all.monitors) if (m.id == id) target = m;
        if (target == null) throw new Exception("unknown monitor " + monitor);
      }
      if (target == null) throw new Exception("no monitor matched " + monitor);
      left = target.x; top = target.y; width = target.w; height = target.h;
    }
    using (var full = new Bitmap(width, height, PixelFormat.Format32bppArgb)) {
      using (var g = Graphics.FromImage(full)) g.CopyFromScreen(left, top, 0, 0, full.Size);
      var picture = Render(full, file, edge, grow, x, y, w, h, markX, markY, left, top, overlay, marks, grid);
      // The whole screen is what is on it at this instant: nothing covers it and it is always live.
      picture.foreground = true;
      return picture;
    }
  }
  /** A process the helper cannot read the token of runs above it: as administrator, or protected. */
  static bool Elevated(uint pid) {
    var process = OpenProcess(0x1000, false, pid);
    if (process == IntPtr.Zero) return true;
    try { IntPtr token; if (!OpenProcessToken(process, 0x8, out token)) return true; CloseHandle(token); return false; }
    finally { CloseHandle(process); }
  }
  /** A part of `full` (all of it when w is 0), fitted to `edge` and enlarged at most `grow` times, with the last click marked. */
  static DeskShot Render(Bitmap full, string file, int edge, double grow, int x, int y, int w, int h, int markX, int markY, int left, int top, string overlay, DeskMark[] marks, string grid) {
    var whole = new Rectangle(0, 0, full.Width, full.Height);
    var part = w > 0 ? Rectangle.Intersect(new Rectangle(x, y, w, h), whole) : whole;
    if (part.Width <= 0 || part.Height <= 0) throw new Exception("the region is outside the picture");
    double k = Math.Min(grow, (double)edge / Math.Max(part.Width, part.Height));
    int ow = Math.Max(1, (int)Math.Round(part.Width * k)), oh = Math.Max(1, (int)Math.Round(part.Height * k));
    using (var picture = new Bitmap(ow, oh)) {
      using (var g = Graphics.FromImage(picture)) {
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.DrawImage(full, new Rectangle(0, 0, ow, oh), part, GraphicsUnit.Pixel);
        Overlay(g, ow, oh, overlay, marks, grid);
        // Where the last click landed, so a miss of a few pixels is seen and corrected rather than repeated.
        if (markX >= 0 && markY >= 0) {
          float cx = (float)((markX - part.X) * k), cy = (float)((markY - part.Y) * k);
          using (var pen = new Pen(Color.Red, 3)) {
            g.SmoothingMode = SmoothingMode.AntiAlias;
            g.DrawEllipse(pen, cx - 14, cy - 14, 28, 28);
            g.DrawLine(pen, cx - 22, cy, cx - 6, cy); g.DrawLine(pen, cx + 6, cy, cx + 22, cy);
            g.DrawLine(pen, cx, cy - 22, cx, cy - 6); g.DrawLine(pen, cx, cy + 6, cx, cy + 22);
          }
        }
      }
      // A recording keeps hundreds of frames, which as PNG would run to hundreds of megabytes.
      picture.Save(file, file.EndsWith(".jpg", StringComparison.OrdinalIgnoreCase) ? ImageFormat.Jpeg : ImageFormat.Png);
      return new DeskShot { width = ow, height = oh, clientWidth = full.Width, clientHeight = full.Height, print = Print(picture), left = left, top = top };
    }
  }

  // Overlay palette: dark tag fill, near-white ink and a bright frame read on both light and dark screenshots.
  static readonly Color OverlayFrame = Color.FromArgb(215, 255, 45, 85);
  static readonly Color OverlayShade = Color.FromArgb(130, 0, 0, 0);
  static readonly Color OverlayGrid = Color.FromArgb(170, 255, 255, 255);
  static readonly Color OverlayTag = Color.FromArgb(232, 16, 16, 16);
  static readonly Color OverlayInk = Color.FromArgb(255, 250, 250, 250);

  /** Draws the requested overlay on the finished (already cropped and scaled) picture; marks are in its own pixels. */
  static void Overlay(Graphics g, int width, int height, string overlay, DeskMark[] marks, string grid) {
    string kind = string.IsNullOrEmpty(overlay) ? "none" : overlay.Trim().ToLowerInvariant();
    if (kind == "none") return;
    if (kind != "som" && kind != "grid") throw new Exception("unknown overlay \"" + overlay + "\": use none, som or grid");
    g.SmoothingMode = SmoothingMode.AntiAlias;
    g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.AntiAliasGridFit;
    using (var font = new Font("Segoe UI", TagFontSize(width, height), FontStyle.Bold, GraphicsUnit.Pixel)) {
      if (kind == "grid") {
        string spec = string.IsNullOrEmpty(grid) ? "12x8" : grid.Trim().ToLowerInvariant();
        string letters;
        int cols, rows;
        if (spec == "12x8") { cols = 12; rows = 8; letters = "ABCDEFGHIJKL"; }
        else if (spec == "8x6") { cols = 8; rows = 6; letters = "ABCDEFGH"; }
        else if (spec == "6x6") { cols = 6; rows = 6; letters = "abcdef"; }
        else throw new Exception("grid must be 12x8, 8x6 or 6x6");
        DrawGrid(g, width, height, cols, rows, letters, font);
        return;
      }
      if (marks == null) return;
      for (int i = 0; i < marks.Length; i++) DrawMark(g, width, height, marks[i], font);
    }
  }

  static float TagFontSize(int width, int height) {
    float size = Math.Min(width, height) / 50f;
    if (size < 11f) size = 11f;
    if (size > 16f) size = 16f;
    return size;
  }

  static SizeF TagSize(Graphics g, Font font, string text) {
    SizeF raw = g.MeasureString(text, font);
    return new SizeF((float)Math.Ceiling(raw.Width) + 8f, (float)Math.Ceiling(raw.Height) + 4f);
  }

  static float ClampF(float value, float lo, float hi) { return value < lo ? lo : (value > hi ? hi : value); }

  /** One high-contrast tag (dark fill, light ink, accent frame) kept fully inside the picture. */
  static void DrawTag(Graphics g, int width, int height, Font font, float x, float y, string text) {
    SizeF size = TagSize(g, font, text);
    x = ClampF(x, 0f, Math.Max(0f, width - size.Width));
    y = ClampF(y, 0f, Math.Max(0f, height - size.Height));
    var tag = new RectangleF(x, y, size.Width, size.Height);
    using (var fill = new SolidBrush(OverlayTag)) g.FillRectangle(fill, tag);
    using (var ink = new SolidBrush(OverlayInk)) g.DrawString(text, font, ink, x + 4f, y + 2f);
    using (var frame = new Pen(OverlayFrame, 1f)) g.DrawRectangle(frame, x, y, Math.Max(1f, size.Width - 1f), Math.Max(1f, size.Height - 1f));
  }

  /** Semi-transparent frame plus a high-contrast tag: `[id]`, or label when the caller supplied one. */
  static void DrawMark(Graphics g, int width, int height, DeskMark m, Font font) {
    if (m == null) return;
    double x = Math.Min(m.x, m.x + m.w), y = Math.Min(m.y, m.y + m.h);
    double w = Math.Abs(m.w), h = Math.Abs(m.h);
    if (w <= 0 || h <= 0) return;
    if (x >= width || y >= height || x + w <= 0 || y + h <= 0) return;
    var box = new RectangleF((float)x, (float)y, (float)w, (float)h);
    using (var shade = new Pen(OverlayShade, 4f)) g.DrawRectangle(shade, box.X, box.Y, box.Width, box.Height);
    using (var frame = new Pen(OverlayFrame, 2f)) g.DrawRectangle(frame, box.X, box.Y, box.Width, box.Height);
    string text = string.IsNullOrEmpty(m.label) ? ("[" + m.id + "]") : m.label;
    SizeF size = TagSize(g, font, text);
    float tx = box.X + 2f, ty = box.Y + 2f;
    // At the picture's right or bottom edge the tag flips to the box's other corner instead of leaving the frame.
    if (tx + size.Width > width) tx = box.Right - size.Width - 2f;
    if (ty + size.Height > height) ty = box.Bottom - size.Height - 2f;
    DrawTag(g, width, height, font, tx, ty, text);
  }

  /** Lettered columns and numbered rows over the picture, with labels inside the top and left edges. */
  static void DrawGrid(Graphics g, int width, int height, int cols, int rows, string letters, Font font) {
    using (var shade = new Pen(OverlayShade, 1f))
    using (var line = new Pen(OverlayGrid, 1f)) {
      for (int i = 1; i < cols; i++) {
        float x = (float)Math.Round(width * (double)i / cols) - 0.5f;
        g.DrawLine(shade, x + 1f, 0f, x + 1f, height);
        g.DrawLine(line, x, 0f, x, height);
      }
      for (int j = 1; j < rows; j++) {
        float y = (float)Math.Round(height * (double)j / rows) - 0.5f;
        g.DrawLine(shade, 0f, y + 1f, width, y + 1f);
        g.DrawLine(line, 0f, y, width, y);
      }
    }
    for (int i = 0; i < cols; i++) {
      string text = letters.Substring(i, 1);
      SizeF size = TagSize(g, font, text);
      float cx = (float)(width * (i + 0.5) / cols);
      DrawTag(g, width, height, font, cx - size.Width / 2f, 2f, text);
    }
    for (int j = 0; j < rows; j++) {
      string text = (j + 1).ToString();
      SizeF size = TagSize(g, font, text);
      float cy = (float)(height * (j + 0.5) / rows);
      DrawTag(g, width, height, font, 2f, cy - size.Height / 2f, text);
    }
  }
  /**
   * The picture shrunk to 16 by 16 greys, as hex: two pictures of the same window compare by it, so "did anything
   * move" is answered without looking at either. File sizes do not answer it: a paused video still differs by a spinner.
   */
  static string Print(Bitmap picture) {
    var text = new StringBuilder(512);
    using (var small = new Bitmap(16, 16)) {
      using (var g = Graphics.FromImage(small)) { g.InterpolationMode = InterpolationMode.HighQualityBilinear; g.DrawImage(picture, new Rectangle(0, 0, 16, 16)); }
      for (int y = 0; y < 16; y++) for (int x = 0; x < 16; x++) { var c = small.GetPixel(x, y); text.Append(((c.R * 30 + c.G * 59 + c.B * 11) / 100).ToString("x2")); }
    }
    return text.ToString();
  }

  /**
   * Frames of a recording side by side, each with its time in the corner, as one picture: a whole stretch of video
   * at the cost of a single image. Every tile takes the first frame's shape.
   */
  public static DeskShot Sheet(string[] files, string[] labels, string file, int columns, int tile) {
    if (files.Length == 0 || labels.Length != files.Length || columns < 1) throw new Exception("no frames to lay out");
    int th, gap = 4;
    using (var first = Image.FromFile(files[0])) th = Math.Max(1, (int)Math.Round((double)tile * first.Height / first.Width));
    int rows = (files.Length + columns - 1) / columns;
    int width = columns * tile + (columns + 1) * gap, height = rows * th + (rows + 1) * gap;
    using (var sheet = new Bitmap(width, height)) {
      using (var g = Graphics.FromImage(sheet))
      using (var font = new Font("Segoe UI", 15, FontStyle.Bold, GraphicsUnit.Pixel)) {
        g.Clear(Color.Black);
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        for (int i = 0; i < files.Length; i++) {
          int x = gap + (i % columns) * (tile + gap), y = gap + (i / columns) * (th + gap);
          using (var frame = Image.FromFile(files[i])) g.DrawImage(frame, new Rectangle(x, y, tile, th));
          var size = g.MeasureString(labels[i], font);
          g.FillRectangle(Brushes.Black, x, y, size.Width + 6, size.Height + 2);
          g.DrawString(labels[i], font, Brushes.Yellow, x + 3, y + 1);
        }
      }
      sheet.Save(file, ImageFormat.Jpeg);
    }
    return new DeskShot { width = width, height = height, clientWidth = width, clientHeight = height };
  }

  /** The innermost child window at a client point of `top`, with the point moved into its client coordinates. */
  static IntPtr Under(IntPtr top, ref POINT point) {
    var at = top;
    for (int depth = 0; depth < 16; depth++) {
      var child = ChildWindowFromPointEx(at, point, 1 | 2 | 4);
      if (child == IntPtr.Zero || child == at) break;
      ClientToScreen(at, ref point);
      ScreenToClient(child, ref point);
      at = child;
    }
    return at;
  }
  static IntPtr Pack(int low, int high) { return new IntPtr(((high & 0xFFFF) << 16) | (low & 0xFFFF)); }

  public static void Click(long hwnd, int x, int y, bool right, int count, int hold) {
    Aware();
    var top = Live(hwnd);
    var screen = new POINT { X = x, Y = y };
    ClientToScreen(top, ref screen);
    if (CursorSink != null) CursorSink(screen.X, screen.Y);
    var point = new POINT { X = x, Y = y };
    var target = Under(top, ref point);
    var at = Pack(point.X, point.Y);
    uint down = right ? 0x204u : 0x201u, up = right ? 0x205u : 0x202u, twice = right ? 0x206u : 0x203u;
    var button = new IntPtr(right ? 2 : 1);
    PostMessage(target, 0x200, IntPtr.Zero, at);
    // A long press is one press, held: the button stays down until the time is up.
    if (hold > 0) { PostMessage(target, down, button, at); Thread.Sleep(hold); PostMessage(target, up, IntPtr.Zero, at); return; }
    for (int i = 0; i < count; i++) { PostMessage(target, i == 1 ? twice : down, button, at); PostMessage(target, up, IntPtr.Zero, at); }
    // The target handles the messages a moment later; give it that moment before the next step reads the window.
    Thread.Sleep(40);
  }

  /** Moves the pointer with no button pressed: a program sees the pointer over it, and nothing is clicked. */
  public static void Move(long hwnd, int x, int y) {
    Aware();
    var top = Live(hwnd);
    var screen = new POINT { X = x, Y = y };
    ClientToScreen(top, ref screen);
    if (CursorSink != null) CursorSink(screen.X, screen.Y);
    var point = new POINT { X = x, Y = y };
    var target = Under(top, ref point);
    PostMessage(target, 0x200, IntPtr.Zero, Pack(point.X, point.Y));
    Thread.Sleep(30);
  }

  /** Asks the window to close the way its own X button does, so the program can still ask about unsaved work. */
  public static void Close(long hwnd) {
    var target = Live(hwnd);
    PostMessage(target, 0x10, IntPtr.Zero, IntPtr.Zero);
    Thread.Sleep(120);
  }

  // --- Park a window off-screen so it does not cover the user, while it stays readable/clickable ---
  static readonly Dictionary<long, RECT> parkedRects = new Dictionary<long, RECT>();
  /** Move to the left of / above every monitor, same size, without activating it (focus never changes). */
  public static bool MoveOffscreen(long hwnd) {
    var w = Live(hwnd);
    RECT r; if (!GetWindowRect(w, out r)) return false;
    int width = r.R - r.L, height = r.B - r.T;
    parkedRects[hwnd] = r;
    UiaTouchWindow(hwnd);
    int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77); // SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN
    // SWP_NOSIZE(1) | SWP_NOZORDER(4) | SWP_NOACTIVATE(16): move only, never steal the foreground.
    return SetWindowPos(w, IntPtr.Zero, vx - width - 100, vy - 100, 0, 0, 0x0001 | 0x0004 | 0x0010);
  }
  /** Put it back where it was; false if it was not parked (or the window is gone). */
  public static bool RestoreOnscreen(long hwnd) {
    var w = Live(hwnd);
    RECT r;
    if (!parkedRects.TryGetValue(hwnd, out r)) return false;
    parkedRects.Remove(hwnd);
    return SetWindowPos(w, IntPtr.Zero, r.L, r.T, 0, 0, 0x0001 | 0x0004 | 0x0010);
  }

  /** Steps a drag takes between its two ends: enough that programs see the pointer travel, not jump. */
  const int DragSteps = 20;
  /**
   * Presses at one point, holds there as long as asked (a long press that starts the drag), moves to the other and lets
   * go; the button stays down throughout, as each move says. Both ends are in the window's own pixels.
   */
  public static void Drag(long hwnd, int x, int y, int x2, int y2, bool right, int hold) {
    Aware();
    var top = Live(hwnd);
    var point = new POINT { X = x, Y = y };
    var target = Under(top, ref point);
    var screen = new POINT { X = x, Y = y };
    ClientToScreen(top, ref screen);
    if (CursorSink != null) CursorSink(screen.X, screen.Y);
    int dx = x2 - x, dy = y2 - y;
    uint down = right ? 0x204u : 0x201u, up = right ? 0x205u : 0x202u;
    var button = new IntPtr(right ? 2 : 1);
    PostMessage(target, 0x200, IntPtr.Zero, Pack(point.X, point.Y));
    PostMessage(target, down, button, Pack(point.X, point.Y));
    Thread.Sleep(hold > 0 ? hold : 80);
    for (int i = 1; i <= DragSteps; i++) {
      PostMessage(target, 0x200, button, Pack(point.X + dx * i / DragSteps, point.Y + dy * i / DragSteps));
      if (CursorSink != null) CursorSink(screen.X + dx * i / DragSteps, screen.Y + dy * i / DragSteps);
      Thread.Sleep(20);
    }
    PostMessage(target, up, IntPtr.Zero, Pack(point.X + dx, point.Y + dy));
  }

  public static void Scroll(long hwnd, int x, int y, int notchesUp, int notchesRight) {
    Aware();
    var top = Live(hwnd);
    var point = new POINT { X = x, Y = y };
    var target = Under(top, ref point);
    var screen = new POINT { X = x, Y = y };
    ClientToScreen(top, ref screen);
    if (CursorSink != null) CursorSink(screen.X, screen.Y);
    var at = Pack(screen.X, screen.Y);
    if (notchesUp != 0) PostMessage(target, 0x20A, Pack(0, notchesUp * 120), at);
    if (notchesRight != 0) PostMessage(target, 0x20E, Pack(0, notchesRight * 120), at);
  }

  /** Where that window's own thread keeps the keyboard focus, which it keeps while in the background. */
  static IntPtr Focused(IntPtr top, out uint thread) {
    uint pid;
    thread = GetWindowThreadProcessId(top, out pid);
    var info = new GUITHREADINFO();
    info.cbSize = Marshal.SizeOf(info);
    return GetGUIThreadInfo(thread, ref info) && info.hwndFocus != IntPtr.Zero ? info.hwndFocus : top;
  }

  public static void Type(long hwnd, string text) { Type(hwnd, text, 45); }
  /** delay > 0 streams the characters one at a time; 0 posts them all at once. */
  public static void Type(long hwnd, string text, int delay) {
    uint thread;
    var to = Focused(Live(hwnd), out thread);
    foreach (char c in text) { PostMessage(to, 0x102, new IntPtr(c), new IntPtr(1)); if (delay > 0) Thread.Sleep(delay); }
    // Characters are posted, not typed; let the control take them before a click reads its text.
    Thread.Sleep(60);
  }

  static int Left(int modifier) { return modifier == 0x11 ? 0xA2 : modifier == 0x10 ? 0xA0 : 0xA4; }
  static bool Extended(int vk) { return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E; }

  // --- Clipboard: the user's shared text buffer. get reads it (passive); set and paste change what the user shares. ---
  const uint CF_UNICODETEXT = 13;
  const uint GMEM_MOVEABLE = 0x0002;
  /** Opens the clipboard, retrying briefly: another program may hold it for a few milliseconds at a time. */
  static bool ClipOpen() {
    for (int attempt = 0; attempt < 10; attempt++) { if (OpenClipboard(IntPtr.Zero)) return true; Thread.Sleep(20); }
    return false;
  }
  /** The clipboard's text, or null when it holds no text (a picture, files) or cannot be read right now. */
  public static string ClipGet() {
    if (!ClipOpen()) return null;
    try {
      IntPtr handle = GetClipboardData(CF_UNICODETEXT);
      if (handle == IntPtr.Zero) return null;
      IntPtr pointer = GlobalLock(handle);
      if (pointer == IntPtr.Zero) return null;
      try { return Marshal.PtrToStringUni(pointer); }
      finally { GlobalUnlock(handle); }
    } finally { CloseClipboard(); }
  }
  /** Replaces the clipboard's text. Returns false when the clipboard is held by another program. */
  public static bool ClipSet(string text) {
    if (text == null) text = "";
    if (!ClipOpen()) return false;
    try {
      if (!EmptyClipboard()) return false;
      int bytes = (text.Length + 1) * 2;
      IntPtr buffer = GlobalAlloc(GMEM_MOVEABLE, (UIntPtr)bytes);
      if (buffer == IntPtr.Zero) return false;
      IntPtr pointer = GlobalLock(buffer);
      if (pointer == IntPtr.Zero) { GlobalFree(buffer); return false; }
      try { Marshal.Copy(text.ToCharArray(), 0, pointer, text.Length); Marshal.WriteInt16(pointer, text.Length * 2, 0); }
      finally { GlobalUnlock(buffer); }
      // Ownership of the block passes to the clipboard on success; only free it if SetClipboardData refused it.
      if (SetClipboardData(CF_UNICODETEXT, buffer) == IntPtr.Zero) { GlobalFree(buffer); return false; }
      return true;
    } finally { CloseClipboard(); }
  }
  /** True when the clipboard holds at least one format (text, picture, files...); false when it is empty. */
  public static bool ClipHasData() {
    // Failing to open the clipboard means "unknown": report data present so a restore never claims success by guessing.
    if (!ClipOpen()) return true;
    try { return CountClipboardFormats() > 0; } finally { CloseClipboard(); }
  }
  /** Empties the clipboard. Returns false when another program holds it. */
  public static bool ClipClear() {
    if (!ClipOpen()) return false;
    try { return EmptyClipboard(); } finally { CloseClipboard(); }
  }
  /** Pastes into the window's focused control: WM_PASTE is posted to the control, so the clipboard's contents land there. */
  public static void Paste(long hwnd) {
    uint thread;
    var to = Focused(Live(hwnd), out thread);
    PostMessage(to, 0x302, IntPtr.Zero, IntPtr.Zero);
    Thread.Sleep(60);
  }
  static IntPtr KeyBits(int vk, bool up) {
    long bits = 1 | ((long)MapVirtualKey((uint)vk, 0) << 16);
    if (Extended(vk)) bits |= 1L << 24;
    if (up) bits |= 0xC0000000L;
    return new IntPtr(bits);
  }

  /**
   * Background-mode key press via pure PostMessage. Never attaches thread input or mutates global keyboard state,
   * so the user's foreground keyboard is never disturbed. Modifier combinations require UIA, a child session, or L3.
   */
  public static void Key(long hwnd, int vk, int[] modifiers, int hold) {
    if (modifiers != null && modifiers.Length > 0) {
      throw new InvalidOperationException("MODIFIER_KEYS_UNSUPPORTED_IN_BACKGROUND: background mode refuses modifier combinations to avoid attaching thread input or affecting the foreground user; use uia, session, or L3 foreground instead.");
    }
    uint thread;
    var to = Focused(Live(hwnd), out thread);
    uint down = 0x100u, up = 0x101u;
    PostMessage(to, down, new IntPtr(vk), KeyBits(vk, false));
    if (hold > 0) Thread.Sleep(hold);
    PostMessage(to, up, new IntPtr(vk), KeyBits(vk, true));
  }

  /** A minimized window back to its place, without activating it: the user keeps the focus. */
  public static bool Restore(long hwnd) {
    var window = Live(hwnd);
    ShowWindow(window, 4);
    Thread.Sleep(300);
    return !IsIconic(window);
  }

  /** Gives the foreground back to `hwnd`; only the thread that has it may hand it over, so its input is joined first.
   *  This is the single documented exception to the background redline (AGENTS.md rule 2): desktop.ts giveBack calls
   *  it only after launch/fromTray where ShellExecute or the program itself took the foreground, and it returns true
   *  without calling SetForegroundWindow when `hwnd` is already in front. */
  public static bool Refocus(long hwnd) {
    var to = new IntPtr(hwnd);
    if (hwnd == 0 || !IsWindow(to)) return false;
    var front = GetForegroundWindow();
    if (front == to) return true;
    uint pid;
    uint thread = GetWindowThreadProcessId(front, out pid), me = GetCurrentThreadId();
    bool joined = thread != 0 && AttachThreadInput(me, thread, true);
    // Windows lets only the process that had the last input take the foreground, and a program that just pulled
    // itself in front holds it; a key event with no key (code 0) makes this one that process without typing anything.
    keybd_event(0, 0, 0, UIntPtr.Zero);
    keybd_event(0, 0, 2, UIntPtr.Zero);
    try { SetForegroundWindow(to); } finally { if (joined) AttachThreadInput(me, thread, false); }
    return GetForegroundWindow() == to;
  }

  static void Send(INPUT input) { SendInput(1, new[] { input }, Marshal.SizeOf(typeof(INPUT))); }
  // MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK maps 0..65535 over SM_XVIRTUALSCREEN/Y and SM_CXVIRTUALSCREEN/Y.
  // Under Per-Monitor V2 the virtual desktop is physical pixels and may start at a negative left/top; subtracting
  // left/top before normalizing keeps a click on a monitor left of or above the primary exact.
  static void MouseAt(int x, int y) {
    int left = GetSystemMetrics(76), top = GetSystemMetrics(77), width = GetSystemMetrics(78), height = GetSystemMetrics(79);
    var move = new INPUT { type = 0 };
    move.u.mouse = new MOUSEINPUT { dx = (int)Math.Round((x - left) * 65535.0 / Math.Max(1, width - 1)), dy = (int)Math.Round((y - top) * 65535.0 / Math.Max(1, height - 1)), flags = 0x0001 | 0x8000 | 0x4000 };
    Send(move);
  }
  static void MouseButton(uint flags) { var input = new INPUT { type = 0 }; input.u.mouse = new MOUSEINPUT { flags = flags }; Send(input); }
  static void KeyEvent(ushort vk, ushort scan, uint flags) { var input = new INPUT { type = 1 }; input.u.key = new KEYBDINPUT { vk = vk, scan = scan, flags = flags }; Send(input); }
  /** Moves the user's pointer there and clicks: x, y are screen pixels. */
  public static void RealClick(int x, int y, bool right, int count, int hold) {
    Aware();
    MouseAt(x, y); Thread.Sleep(60);
    if (hold > 0) { MouseButton(right ? 0x0008u : 0x0002u); Thread.Sleep(hold); MouseButton(right ? 0x0010u : 0x0004u); return; }
    for (int i = 0; i < Math.Max(1, count); i++) { MouseButton(right ? 0x0008u : 0x0002u); Thread.Sleep(40); MouseButton(right ? 0x0010u : 0x0004u); Thread.Sleep(60); }
  }
  /** The same drag with the user's real pointer; both ends are screen pixels. */
  public static void RealDrag(int x, int y, int x2, int y2, bool right, int hold) {
    Aware();
    MouseAt(x, y); Thread.Sleep(60);
    MouseButton(right ? 0x0008u : 0x0002u);
    Thread.Sleep(hold > 0 ? hold : 80);
    for (int i = 1; i <= DragSteps; i++) { MouseAt(x + (x2 - x) * i / DragSteps, y + (y2 - y) * i / DragSteps); Thread.Sleep(20); }
    Thread.Sleep(40);
    MouseButton(right ? 0x0010u : 0x0004u);
  }
  /** Types as characters, not keys, so any language goes in as written; a line break is the Enter key. */
  public static void RealMove(int x, int y) { Aware(); MouseAt(x, y); Thread.Sleep(30); }
  public static void RealClose() { RealKey(0x73, new int[] { 0x12 }, 60); Thread.Sleep(120); }
  public static void RealType(string text) { RealType(text, 8); }
  public static void RealType(string text, int delay) {
    foreach (var ch in text) {
      if (ch == '\r') continue;
      if (ch == '\n') { RealKey(0x0D, new int[0], 0); continue; }
      KeyEvent(0, ch, 0x0004); KeyEvent(0, ch, 0x0004 | 0x0002); if (delay > 0) Thread.Sleep(delay);
    }
  }
  /** A key with its scan code too: games read the keyboard by scan code. */
  public static void RealKey(int vk, int[] modifiers, int hold) {
    foreach (var m in modifiers) KeyEvent((ushort)m, (ushort)MapVirtualKey((uint)m, 0), 0);
    KeyEvent((ushort)vk, (ushort)MapVirtualKey((uint)vk, 0), 0); Thread.Sleep(hold > 0 ? hold : 60);
    KeyEvent((ushort)vk, (ushort)MapVirtualKey((uint)vk, 0), 0x0002);
    for (int i = modifiers.Length - 1; i >= 0; i--) KeyEvent((ushort)modifiers[i], (ushort)MapVirtualKey((uint)modifiers[i], 0), 0x0002);
  }
  public static void RealScroll(int x, int y, int up, int right) {
    Aware();
    MouseAt(x, y); Thread.Sleep(60);
    if (up != 0) { var input = new INPUT { type = 0 }; input.u.mouse = new MOUSEINPUT { data = (uint)(up * 120), flags = 0x0800 }; Send(input); }
    if (right != 0) { var input = new INPUT { type = 0 }; input.u.mouse = new MOUSEINPUT { data = (uint)(right * 120), flags = 0x1000 }; Send(input); }
  }

  public static long[] Cursor() { POINT p; GetCursorPos(out p); return new long[] { p.X, p.Y }; }
  /** The window class name, for telling programs that ignore posted mouse messages (Java AWT) from normal Win32 windows. */
  public static string ClassName(long hwnd) { var s = new System.Text.StringBuilder(256); GetClassNameW(new IntPtr(hwnd), s, 256); return s.ToString(); }

  static AutomationElement Child(AutomationElement under, string className) {
    return under == null ? null : under.FindFirst(TreeScope.Children, new PropertyCondition(AutomationElement.ClassNameProperty, className));
  }
  /** On the taskbar only notification icons count: a taskbar button such as "WeChat - 1 running window" cannot be invoked. */
  static AutomationElement Icon(AutomationElement area, string name, bool notifyOnly) {
    if (area == null) return null;
    foreach (AutomationElement button in area.FindAll(TreeScope.Descendants, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Button))) {
      if (notifyOnly && button.Current.AutomationId != "NotifyItemIcon") continue;
      var label = (button.Current.Name ?? "").Trim();
      if (label.StartsWith(name, StringComparison.OrdinalIgnoreCase)) return button;
    }
    return null;
  }
  static void Invoke(AutomationElement element) { ((InvokePattern)element.GetCurrentPattern(InvokePattern.Pattern)).Invoke(); }

  /**
   * Clicks a program's notification-area icon through UI Automation, which is how a program closed to the tray is
   * brought back as itself; showing its hidden window from outside leaves one that takes no input. Looks in the
   * visible icons, then in the hidden-icons flyout. Returns "missing", or "opened" once the click is made.
   */
  public static string Tray(string name) {
    var root = AutomationElement.RootElement;
    var bar = Child(root, "Shell_TrayWnd");
    var icon = Icon(bar, name, true);
    if (icon == null) {
      var flyout = Child(root, "TopLevelWindowForOverflowXamlIsland");
      if (flyout == null || flyout.Current.IsOffscreen) {
        // The hidden-icons chevron shares its id with the input indicator, but comes first; its name is localized.
        var chevron = bar == null ? null : bar.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.AutomationIdProperty, "SystemTrayIcon"));
        if (chevron == null) return "missing";
        Invoke(chevron);
        Thread.Sleep(600);
        flyout = Child(root, "TopLevelWindowForOverflowXamlIsland");
      }
      icon = Icon(flyout, name, false);
    }
    if (icon == null) return "missing";
    Invoke(icon);
    return "opened";
  }

  // --- UI Automation: reading a window's own controls and driving them, for programs that ignore posted input. ---
  // Everything below runs on one short-lived STA thread with a hard ten-second cap, so a dialog that waits on a person
  // cannot hang the helper: the call comes back as an error, never as a silent success.
  const int UiaTimeoutMs = 10000;
  const int UiaDepthLimit = 12;
  static readonly string[] UiaPatternNames = new string[] { "Invoke", "Value", "Toggle", "SelectionItem", "ExpandCollapse", "ScrollItem" };

  static string UiaText(string value) { return value == null ? "" : value; }

  static string UiaRoleOf(AutomationElement.AutomationElementInformation now) {
    try {
      ControlType type = now.ControlType;
      string name = type == null ? null : type.ProgrammaticName;
      if (name == null) return "";
      return name.StartsWith("ControlType.") ? name.Substring("ControlType.".Length) : name;
    } catch { return ""; }
  }

  /** The supported patterns this build can actually drive, in the order the agent sees them. */
  static List<string> UiaPatternsOf(AutomationElement element) {
    var found = new List<string>();
    if (element == null) return found;
    var probes = new AutomationPattern[] { InvokePattern.Pattern, ValuePattern.Pattern, TogglePattern.Pattern, SelectionItemPattern.Pattern, ExpandCollapsePattern.Pattern, ScrollItemPattern.Pattern };
    for (int i = 0; i < probes.Length; i++) {
      object pattern;
      try { if (element.TryGetCurrentPattern(probes[i], out pattern)) found.Add(UiaPatternNames[i]); } catch { }
    }
    return found;
  }

  /** One listed element, or null for an unnamed container that offers nothing to act on (the walk still descends into it). */
  static Dictionary<string, object> UiaRow(AutomationElement element, string refPath) {
    var now = element.Current;
    string name = UiaText(now.Name);
    List<string> patterns = UiaPatternsOf(element);
    if (name.Length == 0 && patterns.Count == 0) return null;
    var row = new Dictionary<string, object>();
    row["ref"] = refPath;
    row["role"] = UiaRoleOf(now);
    row["name"] = name;
    row["automationId"] = UiaText(now.AutomationId);
    row["className"] = UiaText(now.ClassName);
    row["enabled"] = now.IsEnabled;
    row["offscreen"] = now.IsOffscreen;
    row["patterns"] = patterns;
    if (patterns.Contains("Value")) {
      try {
        object vp;
        if (element.TryGetCurrentPattern(ValuePattern.Pattern, out vp)) {
          string val = UiaText(((ValuePattern)vp).Current.Value);
          if (val.Length > 200) val = val.Substring(0, 200);
          row["value"] = val;
        }
      } catch { }
    }
    System.Windows.Rect box = now.BoundingRectangle;
    int x = 0, y = 0, width = 0, height = 0;
    if (!box.IsEmpty) { x = (int)Math.Round(box.X); y = (int)Math.Round(box.Y); width = (int)Math.Round(box.Width); height = (int)Math.Round(box.Height); }
    row["x"] = x; row["y"] = y; row["width"] = width; row["height"] = height;
    row["hasBounds"] = !box.IsEmpty;
    return row;
  }

  /** Depth-first pre-order through the RawViewWalker: a ref is each level's raw child index, like 3/0/2. */
  static void UiaWalk(AutomationElement parent, string prefix, int depth, int max, List<Dictionary<string, object>> rows, bool[] truncated) {
    if (truncated[0] || depth >= UiaDepthLimit) return;
    AutomationElement child = null;
    for (int index = 0; ; index++) {
      if (truncated[0]) return;
      try { child = index == 0 ? TreeWalker.RawViewWalker.GetFirstChild(parent) : TreeWalker.RawViewWalker.GetNextSibling(child); }
      catch (ElementNotAvailableException) { return; }
      if (child == null) return;
      string path = prefix.Length == 0 ? index.ToString() : prefix + "/" + index.ToString();
      Dictionary<string, object> row = null;
      try { row = UiaRow(child, path); } catch (ElementNotAvailableException) { row = null; }
      if (row != null) {
        if (rows.Count >= max) { truncated[0] = true; return; }
        rows.Add(row);
      }
      UiaWalk(child, path, depth + 1, max, rows, truncated);
    }
  }

  static AutomationElement UiaChildAt(AutomationElement parent, int index) {
    AutomationElement child = null;
    for (int step = 0; step <= index; step++) {
      try { child = step == 0 ? TreeWalker.RawViewWalker.GetFirstChild(parent) : TreeWalker.RawViewWalker.GetNextSibling(child); }
      catch (ElementNotAvailableException) { return null; }
      if (child == null) return null;
    }
    return child;
  }

  /** What a ref pointed at when it was last listed: enough to find the same control again after the tree shifted. */
  public class UiaIdent { public string automationId; public string name; public string role; }
  /** ref -> identity from the last list, per window. A shifted tree keeps the ref valid by identity, not by path. */
  static readonly Dictionary<long, Dictionary<string, UiaIdent>> uiaIdentities = new Dictionary<long, Dictionary<string, UiaIdent>>();
  /** Serializes the ref->identity map across the per-call STA workers: one abandoned on timeout may still be walking it. */
  static readonly object uiaGate = new object();
  /** Circuit breaker: consecutive UIA timeouts per window, and a short cooldown once they pile up. */
  static readonly Dictionary<long, int> uiaTimeouts = new Dictionary<long, int>();
  static readonly Dictionary<long, DateTime> uiaCooldownUntil = new Dictionary<long, DateTime>();
  const int UiaTimeoutLimit = 2;
  const int UiaCooldownMs = 30000;
  /** Global cap of timed-out UIA STA threads still stuck in a COM call; past it no new UIA thread is started. */
  const int MaxHungUiaThreads = 4;
  /** How many windows the per-hwnd UIA caches may hold; the least recently used ones are dropped first. */
  const int UiaWindowLimit = 128;
  static readonly List<long> uiaWindowOrder = new List<long>();
  static int hungUiaThreads = 0;

  sealed class UiaThreadState { public bool done; public bool hung; }

  /** Marks a window as most recently used in the LRU order PruneStaleWindows trims. */
  static void UiaTouchWindow(long hwnd) {
    lock (uiaGate) {
      uiaWindowOrder.Remove(hwnd);
      uiaWindowOrder.Add(hwnd);
    }
  }

  /** Drops every cached trace of one window. Caller holds uiaGate; true when anything was dropped. */
  static bool UiaDropWindow(long hwnd) {
    bool dropped = uiaWindowOrder.Remove(hwnd);
    if (uiaIdentities.Remove(hwnd)) dropped = true;
    if (uiaTimeouts.Remove(hwnd)) dropped = true;
    if (uiaCooldownUntil.Remove(hwnd)) dropped = true;
    if (parkedRects.Remove(hwnd)) dropped = true;
    return dropped;
  }

  /**
   * Drops entries for windows that no longer exist (IsWindow false) from uiaIdentities, uiaTimeouts,
   * uiaCooldownUntil and parkedRects, then evicts least-recently-used windows beyond the 128-window cap.
   * Called at the start of every Uia call so a long-running helper cannot accumulate handles forever.
   */
  public static int PruneStaleWindows() {
    lock (uiaGate) {
      int dropped = 0;
      var seen = new HashSet<long>();
      var candidates = new List<long>();
      foreach (long hwnd in uiaWindowOrder) if (seen.Add(hwnd)) candidates.Add(hwnd);
      foreach (long hwnd in uiaIdentities.Keys) if (seen.Add(hwnd)) candidates.Add(hwnd);
      foreach (long hwnd in uiaTimeouts.Keys) if (seen.Add(hwnd)) candidates.Add(hwnd);
      foreach (long hwnd in uiaCooldownUntil.Keys) if (seen.Add(hwnd)) candidates.Add(hwnd);
      foreach (long hwnd in parkedRects.Keys) if (seen.Add(hwnd)) candidates.Add(hwnd);
      foreach (long hwnd in candidates) {
        if (!IsWindow(new IntPtr(hwnd))) {
          if (UiaDropWindow(hwnd)) dropped += 1;
        } else if (!uiaWindowOrder.Contains(hwnd)) {
          uiaWindowOrder.Add(hwnd);
        }
      }
      while (uiaWindowOrder.Count > UiaWindowLimit) {
        UiaDropWindow(uiaWindowOrder[0]);
        dropped += 1;
      }
      return dropped;
    }
  }

  static void UiaRemember(long hwnd, string refPath, string automationId, string name, string role) {
    lock (uiaGate) {
      Dictionary<string, UiaIdent> map;
      if (!uiaIdentities.TryGetValue(hwnd, out map)) { map = new Dictionary<string, UiaIdent>(); uiaIdentities[hwnd] = map; }
      map[refPath] = new UiaIdent { automationId = automationId, name = name, role = role };
    }
  }

  /** Depth-first search for a control matching the remembered identity (automationId first, else role+name). */
  static AutomationElement UiaFindByIdentity(AutomationElement parent, UiaIdent want, int depth) {
    if (depth >= UiaDepthLimit) return null;
    AutomationElement child = null;
    for (int index = 0; ; index++) {
      try { child = index == 0 ? TreeWalker.RawViewWalker.GetFirstChild(parent) : TreeWalker.RawViewWalker.GetNextSibling(child); }
      catch (ElementNotAvailableException) { return null; }
      if (child == null) return null;
      try {
        var now = child.Current;
        bool idHit = want.automationId != null && want.automationId.Length > 0 && UiaText(now.AutomationId) == want.automationId;
        bool nameHit = (want.automationId == null || want.automationId.Length == 0) && want.name.Length > 0
          && UiaText(now.Name) == want.name && UiaRoleOf(now) == want.role;
        if (idHit || nameHit) return child;
      } catch (ElementNotAvailableException) { }
      var deeper = UiaFindByIdentity(child, want, depth + 1);
      if (deeper != null) return deeper;
    }
  }

  /** Walks a ref like 3/0/2 down from the window element; a missing step is told as a stale ref, never as a guess. */
  static AutomationElement UiaResolve(AutomationElement root, string refPath) {
    if (refPath == null || refPath.Length == 0) throw new Exception("uia \u64CD\u4F5C\u8981\u7ED9 ref\uFF08uia list \u8FD4\u56DE\u7684\u7F16\u53F7\uFF0C\u5982 3/0/2\uFF09\uFF1B\u5148\u7528 desktop action=uia op=list \u770B\u754C\u9762\u5143\u7D20");
    string[] parts = refPath.Split('/');
    AutomationElement at = root;
    for (int i = 0; i < parts.Length; i++) {
      int index;
      if (!int.TryParse(parts[i].Trim(), out index) || index < 0) throw new Exception("uia \u7684 ref \u8981\u50CF 3/0/2 \u8FD9\u6837\u7684\u7F16\u53F7\uFF0C\u6536\u5230\u7684\u662F\u300C" + refPath + "\u300D\uFF1B\u5148\u7528 uia list \u770B\u5F53\u524D\u754C\u9762\u7684\u7F16\u53F7");
      AutomationElement child = UiaChildAt(at, index);
      if (child == null) throw new Exception("\u627E\u4E0D\u5230\u7F16\u53F7\u4E3A " + refPath + " \u7684\u63A7\u4EF6\uFF0C\u754C\u9762\u53EF\u80FD\u53D8\u4E86\uFF0C\u8BF7\u91CD\u65B0 uia list");
      at = child;
    }
    return at;
  }

  /** Does this element still match the identity recorded for the ref? (automationId first, else role+name). */
  static bool UiaMatches(AutomationElement element, UiaIdent want) {
    try {
      var now = element.Current;
      if (want.automationId != null && want.automationId.Length > 0) return UiaText(now.AutomationId) == want.automationId;
      return want.name.Length > 0 && UiaText(now.Name) == want.name && UiaRoleOf(now) == want.role;
    } catch (ElementNotAvailableException) { return false; }
  }

  /**
   * Resolves a ref. When its path no longer walks, or walks to a different control than the one listed under that ref
   * (the tree shifted after an insert/remove), it finds the same control again by the identity recorded at list time.
   * A ref that was never listed, or whose control is truly gone, still fails as a stale ref rather than guessing.
   */
  static AutomationElement UiaResolveOrRelocate(long hwnd, AutomationElement root, string refPath) {
    UiaIdent want = null;
    Dictionary<string, UiaIdent> map;
    lock (uiaGate) { if (uiaIdentities.TryGetValue(hwnd, out map)) map.TryGetValue(refPath, out want); }
    AutomationElement byPath = null;
    try { byPath = UiaResolve(root, refPath); } catch (Exception) { byPath = null; }
    if (byPath != null && (want == null || UiaMatches(byPath, want))) return byPath;
    if (want != null) {
      var found = UiaFindByIdentity(root, want, 0);
      if (found != null) return found;
    }
    if (byPath != null) return byPath;
    // Re-run the original resolve so its precise stale-ref message is what the agent sees.
    return UiaResolve(root, refPath);
  }

  /** Thrown before any input when a UIA op has no background-safe path; surfaced verbatim, never wrapped as an execution failure. */
  class UiaRefusedException : Exception { public UiaRefusedException(string message) : base(message) { } }

  static Dictionary<string, object> UiaAction(AutomationElement root, long hwnd, string op, string refPath, object value) {
    AutomationElement element = UiaResolveOrRelocate(hwnd, root, refPath);
    var now = element.Current;
    string name = UiaText(now.Name);
    string role = UiaRoleOf(now);
    string label = name.Length == 0 ? ("\u7F16\u53F7 " + refPath + " \u7684\u63A7\u4EF6") : ("\u63A7\u4EF6\u300C" + name + "\u300D");
    AutomationPattern wanted = null;
    if (op == "invoke") wanted = InvokePattern.Pattern;
    else if (op == "setValue") wanted = ValuePattern.Pattern;
    else if (op == "select") wanted = SelectionItemPattern.Pattern;
    else if (op == "toggle") wanted = TogglePattern.Pattern;
    else if (op == "expand" || op == "collapse") wanted = ExpandCollapsePattern.Pattern;
    else if (op == "scrollIntoView") wanted = ScrollItemPattern.Pattern;
    if (wanted == null) throw new Exception("\u4E0D\u8BA4\u8BC6\u7684 uia op " + op + "\uFF1B\u53EF\u7528\uFF1Alist\u3001invoke\u3001setValue\u3001select\u3001toggle\u3001expand\u3001collapse\u3001scrollIntoView");
    if (op == "setValue" && !(value is string)) throw new Exception("uia setValue \u8981\u7ED9 value\uFF08\u5B57\u7B26\u4E32\uFF0C\u53EF\u4EE5\u662F\u7A7A\u7684\uFF09");
    if (!now.IsEnabled) throw new Exception(label + "\u73B0\u5728\u662F\u7981\u7528\u7684\uFF08\u7070\u7684\uFF09\uFF0C\u4E0D\u80FD\u6267\u884C " + op + "\uFF1B\u5148 desktop shot \u770B\u4E00\u773C\u754C\u9762");
    object pattern;
    bool supported = false;
    try { supported = element.TryGetCurrentPattern(wanted, out pattern); }
    catch (ElementNotAvailableException) { throw new Exception(label + "\u5728\u64CD\u4F5C\u524D\u5C31\u6D88\u5931\u4E86\uFF0C\u754C\u9762\u53EF\u80FD\u53D8\u4E86\uFF0C\u8BF7\u91CD\u65B0 uia list"); }
    if (!supported) {
      List<string> has = UiaPatternsOf(element);
      throw new Exception(label + "\u4E0D\u652F\u6301 " + op + "\uFF0C\u5B83\u652F\u6301\uFF1A" + (has.Count == 0 ? "\u6CA1\u6709\u53EF\u64CD\u4F5C\u7684 Pattern" : string.Join("\u3001", has.ToArray())));
    }
    long foregroundBefore = 0;
    try { foregroundBefore = GetForegroundWindow().ToInt64(); } catch (Exception) { }
    try {
      if (op == "invoke") {
        int native = 0; bool pressable = false;
        try {
          native = now.NativeWindowHandle;
          var type = now.ControlType;
          pressable = type == ControlType.Button || type == ControlType.CheckBox || type == ControlType.RadioButton;
        } catch (Exception) { }
        // A classic control with its own window: BM_CLICK is the background-safe press (it never raises the window),
        // where InvokePattern can bring the program to the foreground. Anything else is refused, never invoked.
        if (native != 0 && pressable) SendClickToControl(new IntPtr(native), 0x00F5, IntPtr.Zero, IntPtr.Zero);
        else if (native != 0 && TryAccessibleInvoke(new IntPtr(native))) { /* MSAA default action: no window raised */ }
        // No safe substitute: InvokePattern may bring the program to the foreground, so refuse before touching it.
        else throw new UiaRefusedException(label + "\u6CA1\u6709\u540E\u53F0\u5B89\u5168\u7684 invoke \u65B9\u5F0F\uFF08InvokePattern \u53EF\u80FD\u628A\u5B83\u9876\u5230\u524D\u53F0\uFF09\uFF0C\u540E\u53F0\u6A21\u5F0F\u62D2\u7EDD\u6267\u884C\uFF1B\u6539\u7528\u524D\u53F0\u6A21\u5F0F\uFF08\u5148\u5F81\u5F97\u7528\u6237\u540C\u610F\u5E76\u8FC7 L3 \u6388\u6743\uFF09\uFF0C\u6216\u6539\u7528 desktop \u7684 click / type \u7B49\u540E\u53F0\u52A8\u4F5C\u3002");
      }
      else if (op == "setValue") {
        var vp = (ValuePattern)pattern;
        int editNative = 0; bool isEdit = false; bool isReadOnly = false;
        try {
          editNative = now.NativeWindowHandle;
          var editType = now.ControlType;
          isEdit = editType == ControlType.Edit || editType == ControlType.Document;
          isReadOnly = vp.Current.IsReadOnly;
        } catch (Exception) { }
        // WinForms TextBox ValuePattern.SetValue calls SetFocus internally and steals foreground focus.
        // Use WM_SETTEXT on windowed Edit/WinForms TextBox controls so background mode never raises the window.
        if (editNative != 0 && isEdit && !isReadOnly && TrySetTextBackground(new IntPtr(editNative), (string)value)) { /* background-safe WM_SETTEXT */ }
        else throw new UiaRefusedException(label + "\u6CA1\u6709\u540E\u53F0\u5B89\u5168\u7684 setValue \u65B9\u5F0F\uFF08ValuePattern.SetValue \u53EF\u80FD\u628A\u7A97\u53E3\u9876\u5230\u524D\u53F0\uFF09\uFF0C\u540E\u53F0\u6A21\u5F0F\u62D2\u7EDD\u6267\u884C\uFF1B\u6539\u7528\u524D\u53F0\u6A21\u5F0F\uFF08\u5148\u5F81\u5F97\u7528\u6237\u540C\u610F\u5E76\u8FC7 L3 \u6388\u6743\uFF09\uFF0C\u6216\u6539\u7528 desktop \u7684 type / click \u7B49\u540E\u53F0\u52A8\u4F5C\u3002");
      }
      else if (op == "select") {
        // WinForms ComboBox/ListBox SelectionItemPattern.Select opens/focuses the control and steals foreground focus.
        if (TrySelectItemBackground(element, name)) { /* background-safe CB_SETCURSEL / LB_SETCURSEL */ }
        else throw new UiaRefusedException(label + "\u6CA1\u6709\u540E\u53F0\u5B89\u5168\u7684 select \u65B9\u5F0F\uFF08SelectionItemPattern.Select \u53EF\u80FD\u628A\u7A97\u53E3\u9876\u5230\u524D\u53F0\uFF09\uFF0C\u540E\u53F0\u6A21\u5F0F\u62D2\u7EDD\u6267\u884C\uFF1B\u6539\u7528\u524D\u53F0\u6A21\u5F0F\uFF08\u5148\u5F81\u5F97\u7528\u6237\u540C\u610F\u5E76\u8FC7 L3 \u6388\u6743\uFF09\uFF0C\u6216\u6539\u7528 desktop \u7684 click \u7B49\u540E\u53F0\u52A8\u4F5C\u3002");
      }
      else if (op == "toggle") {
        int toggleNative = 0; bool toggleNativeControl = false;
        try {
          toggleNative = now.NativeWindowHandle;
          var toggleType = now.ControlType;
          toggleNativeControl = toggleType == ControlType.CheckBox || toggleType == ControlType.Button;
        } catch (Exception) { }
        // A windowed checkbox/button: WinForms CheckBox has no native UIA peer for TogglePattern; its Toggle() is the
        // UIA MSAA proxy (MS.Internal.AutomationProxies.WindowsButton.Invoke) calling SetFocus + SendInput. On a
        // non-input desktop (WinSta0\exebox-*, foreground 0) SendInput fails and Toggle() throws InvalidOperationException
        // 0x80131509. BM_CLICK is a window message: it toggles on any desktop without raising the window or moving focus.
        // Controls without their own window are refused: TogglePattern may raise the window and move focus.
        if (toggleNative != 0 && toggleNativeControl) SendClickToControl(new IntPtr(toggleNative), 0x00F5, IntPtr.Zero, IntPtr.Zero);
        else throw new UiaRefusedException(label + "\u6CA1\u6709\u540E\u53F0\u5B89\u5168\u7684 toggle \u65B9\u5F0F\uFF08TogglePattern.Toggle \u53EF\u80FD\u628A\u7A97\u53E3\u9876\u5230\u524D\u53F0\uFF09\uFF0C\u540E\u53F0\u6A21\u5F0F\u62D2\u7EDD\u6267\u884C\uFF1B\u6539\u7528\u524D\u53F0\u6A21\u5F0F\uFF08\u5148\u5F81\u5F97\u7528\u6237\u540C\u610F\u5E76\u8FC7 L3 \u6388\u6743\uFF09\uFF0C\u6216\u6539\u7528 desktop \u7684 click \u7B49\u540E\u53F0\u52A8\u4F5C\u3002");
      }
      // Expand/collapse/scrollIntoView have no background-safe substitute: the UIA patterns may raise the window.
      else if (op == "expand") throw new UiaRefusedException(label + "\u7684 expand \u6CA1\u6709\u540E\u53F0\u5B89\u5168\u7684\u66FF\u4EE3\u65B9\u5F0F\uFF08ExpandCollapsePattern.Expand \u53EF\u80FD\u628A\u7A97\u53E3\u9876\u5230\u524D\u53F0\uFF09\uFF0C\u540E\u53F0\u6A21\u5F0F\u62D2\u7EDD\u6267\u884C\uFF1B\u6539\u7528\u524D\u53F0\u6A21\u5F0F\uFF08\u5148\u5F81\u5F97\u7528\u6237\u540C\u610F\u5E76\u8FC7 L3 \u6388\u6743\uFF09\uFF0C\u6216\u6539\u7528 desktop \u7684 click / press \u7B49\u540E\u53F0\u52A8\u4F5C\u3002");
      else if (op == "collapse") throw new UiaRefusedException(label + "\u7684 collapse \u6CA1\u6709\u540E\u53F0\u5B89\u5168\u7684\u66FF\u4EE3\u65B9\u5F0F\uFF08ExpandCollapsePattern.Collapse \u53EF\u80FD\u628A\u7A97\u53E3\u9876\u5230\u524D\u53F0\uFF09\uFF0C\u540E\u53F0\u6A21\u5F0F\u62D2\u7EDD\u6267\u884C\uFF1B\u6539\u7528\u524D\u53F0\u6A21\u5F0F\uFF08\u5148\u5F81\u5F97\u7528\u6237\u540C\u610F\u5E76\u8FC7 L3 \u6388\u6743\uFF09\uFF0C\u6216\u6539\u7528 desktop \u7684 click / press \u7B49\u540E\u53F0\u52A8\u4F5C\u3002");
      else throw new UiaRefusedException(label + "\u7684 scrollIntoView \u6CA1\u6709\u540E\u53F0\u5B89\u5168\u7684\u66FF\u4EE3\u65B9\u5F0F\uFF08ScrollItemPattern.ScrollIntoView \u53EF\u80FD\u628A\u7A97\u53E3\u9876\u5230\u524D\u53F0\uFF09\uFF0C\u540E\u53F0\u6A21\u5F0F\u62D2\u7EDD\u6267\u884C\uFF1B\u6539\u7528\u524D\u53F0\u6A21\u5F0F\uFF08\u5148\u5F81\u5F97\u7528\u6237\u540C\u610F\u5E76\u8FC7 L3 \u6388\u6743\uFF09\uFF0C\u6216\u6539\u7528 desktop \u7684 scroll \u7B49\u540E\u53F0\u52A8\u4F5C\u3002");
    } catch (UiaRefusedException) { throw; }
    catch (Exception failure) {
      throw new Exception(label + "\u6267\u884C " + op + " \u5931\u8D25\uFF1A" + failure.Message + "\uFF1B\u5148 desktop shot \u770B\u4E00\u773C\u5F53\u524D\u754C\u9762\uFF0C\u5FC5\u8981\u65F6\u91CD\u65B0 uia list");
    }
    long foregroundAfter = 0;
    try { foregroundAfter = GetForegroundWindow().ToInt64(); } catch (Exception) { }
    // Any change of the foreground window around a UIA action (not only this hwnd) is a focus steal: report failure.
    bool focusStolen = foregroundAfter != foregroundBefore;
    if (focusStolen) throw new Exception("uia " + op + " \u6539\u53D8\u4E86\u524D\u53F0\u7A97\u53E3\uFF08" + foregroundBefore + " \u2192 " + foregroundAfter + "\uFF09\uFF0C\u62A2\u4E86\u7528\u6237\u7684\u7126\u70B9\u2014\u2014\u540E\u53F0\u6A21\u5F0F\u7EA2\u7EBF\u7981\u6B62\u8FD9\u6837\uFF1B\u8FD9\u4E00\u6B65\u53EF\u80FD\u5DF2\u53D1\u751F\u4F46\u4E0D\u53EF\u9760\uFF0C\u522B\u91CD\u590D\uFF0C\u6539\u7528\u524D\u53F0\u6A21\u5F0F\uFF08\u5148\u5F81\u5F97\u7528\u6237\u540C\u610F\uFF09\uFF0C\u6216\u6539\u7528\u5176\u4ED6\u540E\u53F0\u52A8\u4F5C\u3002");
    bool gone = false;
    string doneName = name, doneRole = role;
    List<string> donePatterns = null;
    try {
      var again = element.Current;
      doneName = UiaText(again.Name);
      doneRole = UiaRoleOf(again);
      donePatterns = UiaPatternsOf(element);
    } catch (Exception) { gone = true; }
    var answer = new Dictionary<string, object>();
    answer["op"] = op;
    answer["ref"] = refPath;
    answer["name"] = doneName;
    answer["role"] = doneRole;
    answer["patterns"] = gone || donePatterns == null ? new List<string>() : donePatterns;
    answer["gone"] = gone;
    answer["focusStolen"] = focusStolen;
    return answer;
  }

  /**
   * The text a control currently shows: ValuePattern's value for inputs, else TextPattern's document text, else the
   * element's Name. Returns null with a reason when none is available, so the tool can tell the agent plainly.
   */
  static string UiaReadText(AutomationElement element, out string how) {
    how = null;
    object pattern;
    try {
      if (element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) { how = "value"; return ((ValuePattern)pattern).Current.Value; }
    } catch (Exception) { }
    try {
      if (element.TryGetCurrentPattern(TextPattern.Pattern, out pattern)) { how = "text"; return ((TextPattern)pattern).DocumentRange.GetText(-1); }
    } catch (Exception) { }
    try { var name = UiaText(element.Current.Name); if (name.Length > 0) { how = "name"; return name; } } catch (Exception) { }
    return null;
  }

  /** Waits up to `timeoutMs` for the control to exist (and, if `want` is "gone", to disappear). Polls the raw tree. */
  static bool UiaWaitFor(AutomationElement root, string refPath, string want, int timeoutMs) {
    var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
    for (;;) {
      bool present;
      try { present = UiaResolve(root, refPath) != null; } catch (Exception) { present = false; }
      if (want == "gone" ? !present : present) return true;
      if (DateTime.UtcNow >= deadline) return false;
      Thread.Sleep(150);
    }
  }

  static Dictionary<string, object> UiaWork(long hwnd, string op, string refPath, object value, int max) {
    IntPtr handle = new IntPtr(hwnd);
    AutomationElement root;
    try { root = AutomationElement.FromHandle(handle); }
    catch (Exception failure) { throw new Exception("\u62FF\u4E0D\u5230\u8FD9\u4E2A\u7A97\u53E3\u7684\u754C\u9762\u5143\u7D20\uFF08\u7A97\u53E3\u53EF\u80FD\u6B63\u5FD9\uFF0C\u6216\u4E0D\u5141\u8BB8 UIA\uFF09\uFF1A" + failure.Message + "\uFF1B\u5148 desktop shot \u770B\u4E00\u773C"); }
    if (root == null) throw new Exception("\u62FF\u4E0D\u5230\u8FD9\u4E2A\u7A97\u53E3\u7684\u754C\u9762\u5143\u7D20\uFF1B\u5148 desktop shot \u770B\u4E00\u773C");
    Dictionary<string, object> inner;
    if (op == "list") {
      int limit = max <= 0 ? 120 : (max > 500 ? 500 : max);
      var rows = new List<Dictionary<string, object>>();
      var truncated = new bool[] { false };
      string title = "";
      try { title = UiaText(root.Current.Name); } catch (ElementNotAvailableException) { }
      UiaWalk(root, "", 0, limit, rows, truncated);
      // Remember what each ref pointed at, so a later action can find the same control after the tree shifted.
      lock (uiaGate) {
        uiaIdentities[hwnd] = new Dictionary<string, UiaIdent>();
        foreach (var row in rows) {
          UiaRemember(hwnd, (string)row["ref"], (string)row["automationId"], (string)row["name"], (string)row["role"]);
        }
      }
      inner = new Dictionary<string, object>();
      inner["hwnd"] = hwnd;
      inner["name"] = title;
      inner["count"] = rows.Count;
      inner["truncated"] = truncated[0];
      inner["elements"] = rows;
    } else if (op == "getText") {
      var element = UiaResolveOrRelocate(hwnd, root, refPath);
      string how;
      string text = UiaReadText(element, out how);
      inner = new Dictionary<string, object>();
      inner["op"] = op;
      inner["ref"] = refPath;
      try { inner["name"] = UiaText(element.Current.Name); } catch (Exception) { inner["name"] = ""; }
      try { inner["role"] = UiaRoleOf(element.Current); } catch (Exception) { inner["role"] = ""; }
      inner["text"] = text;
      inner["how"] = how;
      inner["has"] = text != null;
    } else if (op == "wait") {
      // wait takes value "gone" to wait for disappearance; anything else waits for presence. timeout is passed in max (ms).
      string want = (value as string) == "gone" ? "gone" : "present";
      int timeoutMs = max <= 0 ? 5000 : (max > 10000 ? 10000 : max);
      bool reached = UiaWaitFor(root, refPath, want, timeoutMs);
      inner = new Dictionary<string, object>();
      inner["op"] = op;
      inner["ref"] = refPath;
      inner["want"] = want;
      inner["reached"] = reached;
      inner["waited"] = timeoutMs;
    } else {
      inner = UiaAction(root, hwnd, op, refPath, value);
    }
    var answer = new Dictionary<string, object>();
    answer["uia"] = inner;
    return answer;
  }

  /**
   * The one entry the helper calls. The work runs on an STA thread of its own and is abandoned after ten seconds: a
   * timeout is reported as an error with nothing done, never as success. It never activates the window, moves the real
   * pointer or switches the foreground, and it only ever walks the subtree of the given window.
   */
  public static Dictionary<string, object> Uia(long hwnd, string op, string refPath, object value, int max) {
    Dictionary<string, object> result = null;
    Exception failure = null;
    string kind = op == null ? "" : op;
    PruneStaleWindows();
    UiaTouchWindow(hwnd);
    lock (uiaGate) {
      if (hungUiaThreads >= MaxHungUiaThreads) throw new Exception("UIA \u5168\u5C40\u6EDE\u7559\u7EBF\u7A0B\u5DF2\u8FBE\u4E0A\u9650\uFF08" + MaxHungUiaThreads + " \u4E2A\uFF09\uFF0C\u4E0D\u518D\u65B0\u5EFA UIA \u7EBF\u7A0B\uFF1B\u6539\u7528 desktop shot \u770B\u622A\u56FE\u3001\u6309\u50CF\u7D20\u64CD\u4F5C\u3002");
      DateTime until;
      if (uiaCooldownUntil.TryGetValue(hwnd, out until)) {
        if (DateTime.UtcNow < until) {
          int left = (int)Math.Ceiling((until - DateTime.UtcNow).TotalSeconds);
          throw new Exception("\u8FD9\u4E2A\u7A97\u53E3\u7684 UIA \u8FDE\u7EED\u8D85\u65F6\uFF0C\u5DF2\u6682\u505C\u7EA6 " + left + " \u79D2\uFF08\u53EF\u80FD\u5B83\u6709\u963B\u585E\u7684\u5BF9\u8BDD\u6846\uFF0C\u6216 UIA \u63D0\u4F9B\u65B9\u5361\u4F4F\u4E86\uFF09\u3002\u8FD9\u6BB5\u65F6\u95F4\u6539\u7528 desktop shot \u770B\u622A\u56FE\u3001\u6309\u50CF\u7D20\u64CD\u4F5C\u3002");
        }
        uiaCooldownUntil.Remove(hwnd);
      }
    }
    UiaThreadState threadState = new UiaThreadState();
    Thread worker = new Thread(delegate() {
      try { SetThreadDpiAwarenessContext(new IntPtr(-4)); result = UiaWork(hwnd, kind, refPath, value, max); }
      catch (Exception error) { failure = error; }
      finally {
        lock (uiaGate) {
          threadState.done = true;
          if (threadState.hung) hungUiaThreads -= 1;
        }
      }
    });
    worker.IsBackground = true;
    worker.SetApartmentState(ApartmentState.STA);
    worker.Start();
    // A wait op is allowed to run for its own (bounded) timeout plus a little slack; everything else keeps the hard 10s cap.
    int joinMs = kind == "wait" ? (max <= 0 ? 5000 : (max > 10000 ? 10000 : max)) + 2000 : UiaTimeoutMs;
    if (!worker.Join(joinMs)) {
      lock (uiaGate) {
        if (!threadState.done) { threadState.hung = true; hungUiaThreads += 1; }
        int count; uiaTimeouts.TryGetValue(hwnd, out count); count += 1; uiaTimeouts[hwnd] = count;
        if (count >= UiaTimeoutLimit) uiaCooldownUntil[hwnd] = DateTime.UtcNow.AddMilliseconds(UiaCooldownMs);
      }
      if (kind == "list") throw new Exception("UIA \u8BFB\u53D6\u754C\u9762\u5143\u7D20 10 \u79D2\u6CA1\u6709\u8FD4\u56DE\uFF0C\u53EF\u80FD\u5F39\u51FA\u4E86\u5BF9\u8BDD\u6846\uFF1B\u5148 desktop shot \u770B\u4E00\u773C");
      throw new Exception("UIA \u64CD\u4F5C 10 \u79D2\u6CA1\u6709\u8FD4\u56DE\uFF0C\u53EF\u80FD\u5F39\u51FA\u4E86\u5BF9\u8BDD\u6846\uFF1B\u8FD9\u4E00\u6B65\u7ED3\u679C\u4E0D\u786E\u5B9A\uFF0C\u5148 desktop shot \u770B\u4E00\u773C");
    }
    lock (uiaGate) { uiaTimeouts.Remove(hwnd); }
    if (failure != null) throw new Exception(failure.Message);
    return result;
  }
}
'@
$precompiled = $false
$nativeLoader = Join-Path (Split-Path -Parent (Split-Path -Parent $PSScriptRoot)) 'scripts\native-loader.ps1'
try {
  if ([IO.File]::Exists($nativeLoader)) {
    . $nativeLoader
    if (Get-Command Import-PackagedHelper -ErrorAction SilentlyContinue) {
      $precompiled = [bool](Import-PackagedHelper -Name win32 -Source $win32Source -Root (Split-Path -Parent $nativeLoader))
    }
  }
} catch {
  [Console]::Error.WriteLine('Precompiled win32 unavailable: ' + $_.Exception.Message + ' Falling back to source.')
  $precompiled = $false
}
if (-not $precompiled) {
  Add-Type -ReferencedAssemblies System.Drawing, UIAutomationClient, UIAutomationTypes, WindowsBase, Accessibility -TypeDefinition $win32Source
}

[Desk]::Aware()
$utf8 = New-Object System.Text.UTF8Encoding $false
if ($Pipe) {
  # Foreground mode: started as administrator through UAC, which leaves no stdin or stdout shared with the plugin, so it
  # dials back to the pipe the plugin opened and says the key the plugin gave it before anything else. The pipe closing ends it.
  $stream = New-Object System.IO.Pipes.NamedPipeClientStream('.', $Pipe, [System.IO.Pipes.PipeDirection]::InOut)
  $stream.Connect(15000)
  $reader = New-Object System.IO.StreamReader($stream, $utf8)
  $writer = New-Object System.IO.StreamWriter($stream, $utf8)
  $writer.AutoFlush = $true
  $writer.WriteLine((@{ hello = $Key } | ConvertTo-Json -Compress))
} else {
  $reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
  $writer = New-Object System.IO.StreamWriter([Console]::OpenStandardOutput(), $utf8)
  $writer.AutoFlush = $true
}

# The notification listener is loaded on first use: a machine without it still gets every other operation.
$listener = $null
$asTask = $null
function Await($operation, $type, $timeoutMs = 15000, $what = 'the notification listener') {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
  if (-not $task.Wait([int]$timeoutMs)) { throw "$what did not answer" }
  return $task.Result
}
function Notifications {
  if ($null -eq $script:listener) {
    Add-Type -AssemblyName System.Runtime.WindowsRuntime
    $null = [Windows.UI.Notifications.Management.UserNotificationListener, Windows.UI.Notifications, ContentType = WindowsRuntime]
    $null = [Windows.UI.Notifications.NotificationKinds, Windows.UI.Notifications, ContentType = WindowsRuntime]
    $script:asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
    $script:listener = [Windows.UI.Notifications.Management.UserNotificationListener]::Current
  }
  $status = "$($script:listener.GetAccessStatus())"
  if ($status -eq 'Unspecified') { $status = "$(Await ($script:listener.RequestAccessAsync()) ([Windows.UI.Notifications.Management.UserNotificationListenerAccessStatus]))" }
  if ($status -ne 'Allowed') { throw 'notification access denied' }
  $posted = Await ($script:listener.GetNotificationsAsync([Windows.UI.Notifications.NotificationKinds]::Toast)) ([System.Collections.Generic.IReadOnlyList[Windows.UI.Notifications.UserNotification]])
  $list = foreach ($one in $posted) {
    $app = ''; $appId = ''; $texts = @()
    # A sender that has been uninstalled has no AppInfo; a notification without the generic template has no text.
    try { $appId = [string]$one.AppInfo.AppUserModelId; $app = [string]$one.AppInfo.DisplayInfo.DisplayName } catch { }
    try { $binding = $one.Notification.Visual.GetBinding('ToastGeneric'); if ($binding) { $texts = @($binding.GetTextElements() | ForEach-Object { [string]$_.Text }) } } catch { }
    @{ id = [long]$one.Id; app = $app; appId = $appId; at = $one.CreationTime.UtcDateTime.ToString('o'); texts = @($texts) }
  }
  return @{ notifications = @($list) }
}

# What the user sees while the agent works: a capsule at the top of the screen and a soft glow around the window the agent
# is on, and a way to stop it (Esc twice, or the capsule's button). Loaded on first use, like the notification
# listener, so a machine where it cannot be drawn still has every other operation. Its words come from the caller:
# this file has no byte-order mark, and Windows PowerShell would misread any that were written here.
$signLoaded = $false
# What the banner last drew, for the automatic checks. Loading the type without showing it draws nothing.
function SignStatus {
  if (-not $script:signLoaded) { Sign @{ show = $false } | Out-Null }
  return [Sign]::Status()
}
function Sign($a) {
  if (-not $script:signLoaded) {
    # System.Web.Extensions carries JavaScriptSerializer, which reads the banner style the server sends.
    $signRefs = @('System.Windows.Forms', 'System.Drawing')
    try { Add-Type -AssemblyName System.Web.Extensions -ErrorAction Stop; $signRefs += [System.Web.Script.Serialization.JavaScriptSerializer].Assembly.Location } catch { $signRefs += 'System.Web.Extensions' }
    Add-Type -ReferencedAssemblies $signRefs -TypeDefinition @'
using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.Drawing.Text;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

public static class Sign {
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct SIZE { public int W, H; }
  [StructLayout(LayoutKind.Sequential, Pack = 1)] struct BLEND { public byte Op, Flags, Alpha, Format; }
  delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookEx(int id, HookProc proc, IntPtr module, uint thread);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] static extern IntPtr SetWindowLongPtr(IntPtr h, int index, IntPtr value);
  [DllImport("user32.dll")] static extern uint GetDpiForSystem();
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr h);
  [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr h, IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr dc);
  [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr dc, IntPtr o);
  [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr o);
  [DllImport("user32.dll")] static extern bool SetWindowDisplayAffinity(IntPtr h, uint affinity);
  [DllImport("dwmapi.dll")] static extern int DwmFlush();
  [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int attribute, ref int value, int size);
  [DllImport("dwmapi.dll")] static extern int DwmRegisterThumbnail(IntPtr dest, IntPtr src, out IntPtr thumb);
  [DllImport("dwmapi.dll")] static extern int DwmUnregisterThumbnail(IntPtr thumb);
  [DllImport("dwmapi.dll")] static extern int DwmUpdateThumbnailProperties(IntPtr thumb, ref DWM_THUMBNAIL_PROPERTIES props);
  [DllImport("dwmapi.dll")] static extern int DwmQueryThumbnailSourceSize(IntPtr thumb, out SIZE size);
  [StructLayout(LayoutKind.Sequential)] struct DWM_THUMBNAIL_PROPERTIES {
    public uint dwFlags;
    public RECT rcDestination;
    public RECT rcSource;
    public byte opacity;
    public bool fVisible;
    public bool fSourceClientAreaOnly;
  }
  static void DisableTransitions(IntPtr h) { int on = 1; try { DwmSetWindowAttribute(h, 3, ref on, 4); } catch { } }
  static bool hidCapsule, hidGlow, hidPointer, hidPip;
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int ht, uint flags);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
  [DllImport("user32.dll")] static extern bool UpdateLayeredWindow(IntPtr h, IntPtr dst, ref POINT at, ref SIZE size, IntPtr src, ref POINT from, int key, ref BLEND blend, int flags);

  /**
   * A window drawn from a picture with its own transparency, so edges and shadows are smooth. It never takes the focus
   * and is in neither the taskbar nor Alt+Tab; `Through` lets every click fall to what is under it.
   */
  class Layer : Form {
    public bool Through;
    /** Whole-window alpha (0-255), applied by Put: this is what the banner's opacity becomes. */
    public byte Alpha = 255;
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
      get { var p = base.CreateParams; p.ExStyle |= 0x80000 | 0x08000000 | 0x80 | (Through ? 0x20 : 0); return p; }
    }
    protected override void OnPaint(PaintEventArgs e) { }
    protected override void OnPaintBackground(PaintEventArgs e) { }
    public void Put(Bitmap picture, Point at) {
      IntPtr screen = GetDC(IntPtr.Zero), memory = CreateCompatibleDC(screen), bits = picture.GetHbitmap(Color.FromArgb(0)), old = SelectObject(memory, bits);
      try {
        var size = new SIZE { W = picture.Width, H = picture.Height };
        var source = new POINT(); var where = new POINT { X = at.X, Y = at.Y };
        var blend = new BLEND { Op = 0, Flags = 0, Alpha = this.Alpha, Format = 1 };
        UpdateLayeredWindow(Handle, screen, ref where, ref size, memory, ref source, 0, ref blend, 2);
      } finally { SelectObject(memory, old); DeleteObject(bits); DeleteDC(memory); ReleaseDC(IntPtr.Zero, screen); }
    }
  }

  /** The helper's stdout, shared with the request loop: a line is written whole, under this object's lock. */
  public static StreamWriter Out;
  static readonly Color Blue = Color.FromArgb(64, 140, 255);
  static readonly ManualResetEvent ready = new ManualResetEvent(false);
  static Layer capsule, glow, pointer, pipForm;
  static System.Windows.Forms.Timer follow, fade, breathe, pointerFade, pipFade;
  static HookProc hook;
  static IntPtr target = IntPtr.Zero;
  static bool active;
  static bool pipEnabled, pipCaptureExcluded;
  static int pipWidth = 280, pipHeight = 170, pipOpacity = 92;
  static string pipPosition = "bottom-right", pipMode = "hidden";
  static IntPtr pipThumb = IntPtr.Zero, pipThumbSource = IntPtr.Zero;
  static Bitmap pipLastFrame;
  static bool pipHasClick;
  static float pipClickX, pipClickY;
  static long pipClickTick;
  static Rectangle pipButton = Rectangle.Empty;
  /** Whether the full-screen edge glow is drawn with a windowless sign; the sub-session banner turns it off. */
  static bool showGlow = true;
  static string name = "", hint = "", stopText = "", stoppedText = "";
  /** Where the button is on the capsule, for the click; empty once the agent has been stopped. */
  static Rectangle button = Rectangle.Empty;
  /** Where the capsule last landed, for the status report. */
  static Rectangle placed = Rectangle.Empty;
  /** Where its body (the capsule without the shadow) landed. */
  static Rectangle placedBody = Rectangle.Empty;
  static Rectangle glowAt = Rectangle.Empty;
  // The DSH pointer: background input is posted to a window without moving the real mouse, so the helper draws its own.
  static Point pointerAt = Point.Empty;
  static IntPtr pointerTarget = IntPtr.Zero;
  static Rectangle pointerBounds = Rectangle.Empty;
  static bool pointerVisible;
  static long lastEscape;
  static double scale = 1, phase;
  static int S(double v) { return (int)Math.Round(v * scale); }
  /** Like S, but follows the capsule's height too: 38 is the size this sign has always had. */
  static int H(double v) { return (int)Math.Round(v * scale * (styleHeight / 38.0)); }

  // The banner contract (docs/design/appearance.md) arrives as the style object of the sign command. Every
  // field below is optional; the defaults are exactly the capsule this helper drew before styles existed.
  const int BaseHeight = 38;
  static PrivateFontCollection uploadedFonts;
  static FontFamily[] uploadedFamilies, installedFamilies;
  static int styleHeight = BaseHeight, styleWidth, styleOpacity = 100;
  static string stylePosition = "top-center", styleAlign = "center";
  static int styleOffsetX, styleOffsetY = 6, styleGap = 10, stylePadding = 16;
  static int? styleX, styleY;
  static Color styleBg = Color.FromArgb(236, 24, 26, 32);
  static Color styleText = Color.FromArgb(245, 247, 250);
  static Color styleHint = Color.FromArgb(150, 156, 168);
  static Color styleDot = Color.FromArgb(64, 140, 255);
  static Color styleStopBg = Color.FromArgb(34, 255, 255, 255);
  static Color styleStopText = Color.FromArgb(240, 242, 246);
  static Color styleBorder = Color.FromArgb(40, 255, 255, 255);
  static string mainFam = "Microsoft YaHei UI", hintFam = "Microsoft YaHei UI", stopFam = "Microsoft YaHei UI";
  static float mainPx = 14, hintPx = 12.5f, stopPx = 12.5f;
  static bool mainBold = true, hintBold, stopBold;
  static string mainUsed = "Microsoft YaHei UI", hintUsed = "Microsoft YaHei UI", stopUsed = "Microsoft YaHei UI";
  static Font mainFont, hintFont, stopFont;
  static bool styleApplied, captureExcluded;

  /** Restores the look the capsule had before styles existed. */
  static void DefaultStyle() {
    styleHeight = BaseHeight; styleWidth = 0; styleOpacity = 100;
    stylePosition = "top-center"; styleAlign = "center";
    styleOffsetX = 0; styleOffsetY = 6; styleGap = 10; stylePadding = 16;
    styleX = null; styleY = null;
    styleBg = Color.FromArgb(236, 24, 26, 32); styleText = Color.FromArgb(245, 247, 250);
    styleHint = Color.FromArgb(150, 156, 168); styleDot = Color.FromArgb(64, 140, 255);
    styleStopBg = Color.FromArgb(34, 255, 255, 255); styleStopText = Color.FromArgb(240, 242, 246);
    styleBorder = Color.FromArgb(40, 255, 255, 255);
    mainFam = "Microsoft YaHei UI"; hintFam = "Microsoft YaHei UI"; stopFam = "Microsoft YaHei UI";
    mainPx = 14; hintPx = 12.5f; stopPx = 12.5f;
    mainBold = true; hintBold = false; stopBold = false;
    styleApplied = false;
  }

  /** Reads the banner style JSON; a field that is missing, of the wrong type or out of range keeps the default. */
  static void ApplyStyle(string json) {
    DefaultStyle();
    if (!string.IsNullOrEmpty(json)) {
      Dictionary<string, object> root = null;
      try { root = new JavaScriptSerializer().DeserializeObject(json) as Dictionary<string, object>; } catch { root = null; }
      if (root != null) {
        styleApplied = true;
        styleHeight = Int(Get(root, "height"), 38, 28, 120);
        styleWidth = Int(Get(root, "width"), 0, 0, 6000);
        styleOpacity = Int(Get(root, "opacity"), 100, 20, 100);
        stylePosition = Position(Get(root, "position"));
        styleX = NullInt(Get(root, "x")); styleY = NullInt(Get(root, "y"));
        Dictionary<string, object> colors = Obj(Get(root, "colors"));
        if (colors != null) {
          styleBg = ColorOf(Get(colors, "bg"), styleBg);
          styleText = ColorOf(Get(colors, "text"), styleText);
          styleHint = ColorOf(Get(colors, "hint"), styleHint);
          styleDot = ColorOf(Get(colors, "dot"), styleDot);
          styleStopBg = ColorOf(Get(colors, "stopBg"), styleStopBg);
          styleStopText = ColorOf(Get(colors, "stopText"), styleStopText);
          styleBorder = ColorOf(Get(colors, "border"), styleBorder);
        }
        Dictionary<string, object> fonts = Obj(Get(root, "fonts"));
        if (fonts != null) { StyleFont(Obj(Get(fonts, "main")), 0); StyleFont(Obj(Get(fonts, "hint")), 1); StyleFont(Obj(Get(fonts, "stop")), 2); }
        Dictionary<string, object> layout = Obj(Get(root, "layout"));
        if (layout != null) {
          styleAlign = Align(Get(layout, "align"));
          styleOffsetX = Int(Get(layout, "offsetX"), 0, -6000, 6000);
          styleOffsetY = Int(Get(layout, "offsetY"), 6, -6000, 6000);
          styleGap = Int(Get(layout, "gap"), 10, 0, 60);
          stylePadding = Int(Get(layout, "padding"), 16, 0, 80);
        }
      }
    }
    BuildFonts();
  }

  /** One entry of the style's fonts object; 0 is the main line, 1 the hint, 2 the stop button. */
  static void StyleFont(Dictionary<string, object> spec, int slot) {
    if (spec == null) return;
    string family = Str(Get(spec, "family"));
    bool bold = Bool(Get(spec, "bold"), slot == 0);
    float size = Num(Get(spec, "size"), slot == 0 ? 14 : 12.5f, 1, 200);
    if (slot == 0) { if (family != null) mainFam = family; mainPx = size; mainBold = bold; }
    else if (slot == 1) { if (family != null) hintFam = family; hintPx = size; hintBold = bold; }
    else { if (family != null) stopFam = family; stopPx = size; stopBold = bold; }
  }

  static void BuildFonts() {
    if (mainFont != null) { try { mainFont.Dispose(); } catch { } }
    if (hintFont != null) { try { hintFont.Dispose(); } catch { } }
    if (stopFont != null) { try { stopFont.Dispose(); } catch { } }
    mainFont = MakeFont(mainFam, mainPx, mainBold, out mainUsed);
    hintFont = MakeFont(hintFam, hintPx, hintBold, out hintUsed);
    stopFont = MakeFont(stopFam, stopPx, stopBold, out stopUsed);
  }

  /** A font at the style's 96-DPI size, scaled for this display; an unknown family falls back to YaHei UI, then Segoe UI. */
  static Font MakeFont(string family, float px, bool bold, out string used) {
    FontFamily face = Face(family);
    used = face == null ? "Segoe UI" : face.Name;
    float size = (float)Math.Max(1.0, px * scale);
    FontStyle style = bold ? FontStyle.Bold : FontStyle.Regular;
    try { return new Font(face, size, style, GraphicsUnit.Pixel); }
    catch { used = "Segoe UI"; return new Font("Segoe UI", size, style, GraphicsUnit.Pixel); }
  }

  static FontFamily Face(string family) {
    string wanted = (family == null ? "" : family).Trim();
    FontFamily[] custom = Uploaded();
    FontFamily[] installed = Installed();
    if (wanted.Length > 0) {
      for (int i = 0; i < custom.Length; i++) if (Same(custom[i].Name, wanted)) return custom[i];
      for (int i = 0; i < installed.Length; i++) if (Same(installed[i].Name, wanted)) return installed[i];
    }
    for (int i = 0; i < installed.Length; i++) if (Same(installed[i].Name, "Microsoft YaHei UI")) return installed[i];
    for (int i = 0; i < installed.Length; i++) if (Same(installed[i].Name, "Segoe UI")) return installed[i];
    return FontFamily.GenericSansSerif;
  }

  /** Fonts the plugin copied to ~/.evolution-computer-use/fonts; read once, a broken file is skipped. */
  static FontFamily[] Uploaded() {
    if (uploadedFamilies != null) return uploadedFamilies;
    var families = new List<FontFamily>();
    try {
      string dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".evolution-computer-use", "fonts");
      if (Directory.Exists(dir)) {
        var files = new List<string>();
        files.AddRange(Directory.GetFiles(dir, "*.ttf"));
        files.AddRange(Directory.GetFiles(dir, "*.otf"));
        files.Sort(StringComparer.OrdinalIgnoreCase);
        if (files.Count > 0) {
          uploadedFonts = new PrivateFontCollection();
          for (int i = 0; i < files.Count; i++) { try { uploadedFonts.AddFontFile(files[i]); } catch { } }
          if (uploadedFonts.Families.Length > 0) families.AddRange(uploadedFonts.Families);
        }
      }
    } catch { }
    uploadedFamilies = families.ToArray();
    return uploadedFamilies;
  }

  static FontFamily[] Installed() {
    if (installedFamilies == null) {
      try { installedFamilies = FontFamily.Families; } catch { installedFamilies = new FontFamily[0]; }
    }
    return installedFamilies;
  }

  static bool Same(string a, string b) { return string.Equals(a, b, StringComparison.OrdinalIgnoreCase); }

  static Dictionary<string, object> Obj(object v) { return v as Dictionary<string, object>; }
  static object Get(Dictionary<string, object> d, string key) { object v = null; if (d != null) d.TryGetValue(key, out v); return v; }
  static bool Number(object v, out double d) {
    d = 0;
    if (v is int) { d = (int)v; return true; }
    if (v is long) { d = (long)v; return true; }
    if (v is double) { d = (double)v; return true; }
    if (v is float) { d = (float)v; return true; }
    if (v is decimal) { d = (double)(decimal)v; return true; }
    string s = v as string;
    if (s != null) return double.TryParse(s.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out d);
    return false;
  }
  static int Int(object v, int def, int lo, int hi) {
    double d;
    if (!Number(v, out d) || double.IsNaN(d) || double.IsInfinity(d)) return def;
    int n = (int)Math.Round(d);
    return n < lo ? lo : n > hi ? hi : n;
  }
  static int? NullInt(object v) {
    double d;
    if (!Number(v, out d) || double.IsNaN(d) || double.IsInfinity(d)) return null;
    int n = (int)Math.Round(d);
    return n < -60000 ? -60000 : n > 60000 ? 60000 : n;
  }
  static float Num(object v, float def, float lo, float hi) {
    double d;
    if (!Number(v, out d) || double.IsNaN(d) || double.IsInfinity(d)) return def;
    if (d < lo) d = lo;
    if (d > hi) d = hi;
    return (float)d;
  }
  static bool Bool(object v, bool def) { return v is bool ? (bool)v : def; }
  static string Str(object v) {
    string s = v as string;
    if (s == null) return null;
    s = s.Trim();
    return s.Length == 0 ? null : s;
  }
  static string Position(object v) {
    string s = Str(v);
    if (s == null) return "top-center";
    s = s.ToLowerInvariant();
    return s == "top-left" || s == "top-right" || s == "custom" ? s : "top-center";
  }
  static string Align(object v) {
    string s = Str(v);
    if (s == null) return "center";
    s = s.ToLowerInvariant();
    return s == "left" || s == "right" ? s : "center";
  }
  /** #AARRGGBB and #RRGGBB both work; anything unreadable keeps the default. */
  static Color ColorOf(object v, Color def) {
    string s = Str(v);
    if (s == null) return def;
    if (s[0] == '#') s = s.Substring(1);
    if (s.Length == 3) { string t = ""; foreach (char c in s) t += c.ToString() + c.ToString(); s = t; }
    int rgb;
    if (s.Length == 6 && int.TryParse(s, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out rgb)) return Color.FromArgb(255, (rgb >> 16) & 255, (rgb >> 8) & 255, rgb & 255);
    uint argb;
    if (s.Length == 8 && uint.TryParse(s, NumberStyles.HexNumber, CultureInfo.InvariantCulture, out argb)) return Color.FromArgb((int)(argb >> 24), (int)((argb >> 16) & 255), (int)((argb >> 8) & 255), (int)(argb & 255));
    return def;
  }
  static string Hex(Color c) { return "#" + c.A.ToString("X2") + c.R.ToString("X2") + c.G.ToString("X2") + c.B.ToString("X2"); }

  /** Draws the DSH cursor at a screen point for one background input. */
  public static void Cursor(long hwnd, int x, int y) {
    OnUi(delegate {
      if (pointer == null) return;
      pointerTarget = new IntPtr(hwnd);
      pointerAt = new Point(x, y);
      DrawPointer();
      FollowPointer();
      if (pointerVisible) { follow.Start(); pointerFade.Stop(); pointerFade.Start(); }
    });
  }
  static void HidePointer() {
    if (pointer == null) return;
    if (pointer.Visible) pointer.Hide();
    pointerVisible = false;
    if (pointerFade != null) pointerFade.Stop();
  }
  /** The cursor is part of the target's layer: below anything covering the target window, above the target itself. */
  static void FollowPointer() {
    if (pointer == null || !pointerVisible) return;
    if (pointerTarget != IntPtr.Zero) {
      RECT r;
      if (!IsWindow(pointerTarget) || !IsWindowVisible(pointerTarget) || IsIconic(pointerTarget) || !GetWindowRect(pointerTarget, out r)) { HidePointer(); return; }
      // Insert the pointer just above the target window, so it stays below any app that is covering the target.
      IntPtr after = GetWindow(pointerTarget, 3);
      if ((GetWindowLong(pointerTarget, -20) & 0x8) != 0) { if (after == IntPtr.Zero) after = new IntPtr(-1); }
      else if (after != IntPtr.Zero && (GetWindowLong(after, -20) & 0x8) != 0) after = IntPtr.Zero;
      SetWindowPos(pointer.Handle, after, 0, 0, 0, 0, 0x13);
    } else {
      SetWindowPos(pointer.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x13);
    }
  }
  static void DrawPointer() {
    if (pointer == null) return;
    if (pointerTarget != IntPtr.Zero && (!IsWindow(pointerTarget) || !IsWindowVisible(pointerTarget) || IsIconic(pointerTarget))) { HidePointer(); return; }
    var area = Screen.FromPoint(pointerAt).Bounds;
    float zoom = Math.Max(1f, Math.Min(3f, (float)scale));
    bool left = area.Right - pointerAt.X < (int)((120 - 24) * zoom);
    bool up = area.Bottom - pointerAt.Y < (int)((84 - 18) * zoom);
    using (var picture = PointerPicture(zoom, left, up)) {
      int width = picture.Width, height = picture.Height;
      int hotX = (int)Math.Round((left ? 96 : 24) * zoom), hotY = (int)Math.Round((up ? 60 : 24) * zoom);
      pointerBounds = new Rectangle(pointerAt.X - hotX, pointerAt.Y - hotY, width, height);
      pointer.Put(picture, pointerBounds.Location);
    }
    pointer.TopMost = pointerTarget == IntPtr.Zero;
    if (!pointer.Visible) pointer.Show();
    pointerVisible = true;
  }
  /** A system arrow with a DSH tag beside it and a soft spot where it points; hotspots: 24,24 or 96,60. */
  static Bitmap PointerPicture(float zoom, bool left, bool up) {
    int width = (int)Math.Ceiling(120 * zoom), height = (int)Math.Ceiling(84 * zoom);
    var picture = new Bitmap(width, height, PixelFormat.Format32bppPArgb);
    using (var g = Graphics.FromImage(picture)) {
      g.Clear(Color.Transparent);
      g.SmoothingMode = SmoothingMode.AntiAlias;
      g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
      g.ScaleTransform(zoom, zoom);
      float x = left ? 96 : 24, y = up ? 60 : 24;
      using (var path = new GraphicsPath()) {
        path.AddEllipse(x - 26, y - 26, 52, 52);
        using (var brush = new PathGradientBrush(path)) {
          brush.CenterColor = Color.FromArgb(80, Blue);
          brush.SurroundColors = new Color[] { Color.FromArgb(0, Blue) };
          g.FillPath(brush, path);
        }
      }
      var size = SystemInformation.CursorSize;
      Cursors.Default.Draw(g, new Rectangle((int)Math.Round(x), (int)Math.Round(y), size.Width, size.Height));
      string tag = "DSH";
      using (var font = new Font("Segoe UI", 10, FontStyle.Bold, GraphicsUnit.Pixel)) {
        var measure = g.MeasureString(tag, font);
        float w = Math.Max(26, measure.Width + 10), hgt = 19;
        float bx = left ? x - w - 10 : x + 14;
        float by = up ? y - hgt - 10 : y + 18;
        using (var path = Round(new RectangleF(bx, by, w, hgt), 6)) {
          using (var fill = new SolidBrush(Blue)) g.FillPath(fill, path);
          using (var pen = new Pen(Color.FromArgb(215, 255, 255, 255), 1.2f)) g.DrawPath(pen, path);
        }
        using (var text = new SolidBrush(Color.White))
        using (var format = new StringFormat { Alignment = StringAlignment.Center, LineAlignment = StringAlignment.Center })
          g.DrawString(tag, font, text, new RectangleF(bx, by - 1, w, hgt + 1), format);
      }
    }
    return picture;
  }

  /** What the last sign looks like, for the server's checks (op "status"). */
  public static Hashtable Status() {
    var bounds = new Hashtable();
    bounds["x"] = placed.X; bounds["y"] = placed.Y; bounds["width"] = placed.Width; bounds["height"] = placed.Height;
    var body = new Hashtable();
    body["x"] = placedBody.X; body["y"] = placedBody.Y; body["width"] = placedBody.Width; body["height"] = placedBody.Height;
    var font = new Hashtable();
    font["family"] = mainUsed; font["size"] = mainPx; font["bold"] = mainBold;
    var colors = new Hashtable();
    colors["bg"] = Hex(styleBg); colors["text"] = Hex(styleText);
    var h = new Hashtable();
    h["signText"] = active ? name : stoppedText;
    h["signBounds"] = bounds; h["signBody"] = body;
    h["signOpacity"] = styleOpacity;
    h["signFont"] = font; h["signColors"] = colors;
    h["signCaptureExcluded"] = captureExcluded; h["signStyleApplied"] = styleApplied;
    h["signPosition"] = stylePosition; h["signAlign"] = styleAlign;
    h["signWidth"] = styleWidth; h["signHeight"] = styleHeight;
    h["signVisible"] = active;
    h["signGlow"] = glow != null && glow.Visible;
    h["cursorVisible"] = pointerVisible;
    var cursor = new Hashtable();
    cursor["x"] = pointerBounds.X; cursor["y"] = pointerBounds.Y; cursor["width"] = pointerBounds.Width; cursor["height"] = pointerBounds.Height;
    h["cursorBounds"] = cursor;
    h["pipEnabled"] = pipEnabled;
    h["pipVisible"] = pipForm != null && pipForm.Visible;
    h["pipMode"] = pipMode;
    h["pipCaptureExcluded"] = pipCaptureExcluded;
    return h;
  }

  static void Emit(string line) { var o = Out; if (o == null) return; lock (o) { o.WriteLine(line); o.Flush(); } }

  static GraphicsPath Round(RectangleF r, float radius) {
    var path = new GraphicsPath(); float d = Math.Min(radius * 2, Math.Min(r.Width, r.Height));
    path.AddArc(r.X, r.Y, d, d, 180, 90); path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
    path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90); path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
    path.CloseFigure(); return path;
  }
  static SizeF Measure(Graphics g, string text, Font font) { return text.Length == 0 ? SizeF.Empty : g.MeasureString(text, font, PointF.Empty, StringFormat.GenericTypographic); }

  /** The capsule, drawn whole: its width follows the words unless the style pins one, and every part grows with height. */
  static void DrawCapsule() {
    int shadow = H(10), height = H(BaseHeight), pad = S(stylePadding), dot = H(8), gap = S(styleGap);
    SizeF nameSize, hintSize, stopSize;
    using (var probe = new Bitmap(1, 1)) using (var g = Graphics.FromImage(probe)) {
      g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
      nameSize = Measure(g, active ? name : stoppedText, mainFont); hintSize = active ? Measure(g, hint, hintFont) : SizeF.Empty; stopSize = Measure(g, stopText, stopFont);
    }
    int buttonWidth = active ? (int)stopSize.Width + S(24) : 0;
    int pipBtnW = active ? H(26) : 0;
    int pipGap = active ? S(8) : 0;
    int needed = pad + pipBtnW + pipGap + dot + gap + (int)Math.Ceiling(nameSize.Width) + (active ? S(12) + (int)Math.Ceiling(hintSize.Width) + S(14) + buttonWidth - S(6) : pad - S(6)) + S(6) + (active ? S(5) : 0);
    int inner = styleWidth > 0 ? (int)Math.Round(styleWidth * scale) : needed;
    int width = inner + shadow * 2, total = height + shadow * 2;
    // A pinned width leaves the button on the right and the PiP toggle on the left; alignment only moves dot/words.
    int spare = Math.Max(0, inner - needed);
    int shift = styleWidth > 0 ? (styleAlign == "left" ? 0 : styleAlign == "right" ? spare : spare / 2) : 0;
    using (var picture = new Bitmap(width, total, PixelFormat.Format32bppPArgb))
    using (var g = Graphics.FromImage(picture)) {
      g.SmoothingMode = SmoothingMode.AntiAlias; g.TextRenderingHint = TextRenderingHint.AntiAliasGridFit;
      var body = new RectangleF(shadow, shadow - H(4), inner, height);
      for (int i = shadow; i > 0; i--) using (var path = Round(new RectangleF(body.X - i, body.Y - i + H(3), body.Width + i * 2, body.Height + i * 2), height / 2f + i))
        using (var soft = new SolidBrush(Color.FromArgb((int)(26 * Math.Pow(1 - (double)i / shadow, 2)), 0, 0, 0))) g.FillPath(soft, path);
      using (var path = Round(body, height / 2f)) {
        using (var fill = new SolidBrush(styleBg)) g.FillPath(fill, path);
        if (styleBorder.A > 0) using (var line = new Pen(styleBorder, Math.Max(1, S(1)))) g.DrawPath(line, path);
      }
      pipButton = Rectangle.Empty;
      float leftStart = body.X + pad;
      if (active) {
        // PiP toggle lives on the far left, physically separated from the Stop button on the far right.
        var pipRect = new RectangleF(body.X + H(5), body.Y + H(6), pipBtnW, height - H(12));
        using (var pPath = Round(pipRect, H(6))) using (var pFill = new SolidBrush(pipEnabled ? Color.FromArgb(180, styleDot) : styleStopBg)) g.FillPath(pFill, pPath);
        float rx = pipRect.X + pipRect.Width * 0.24f, ry = pipRect.Y + pipRect.Height * 0.24f;
        float rw = pipRect.Width * 0.52f, rh = pipRect.Height * 0.52f;
        using (var pen = new Pen(styleStopText, Math.Max(1, S(1.2)))) {
          g.DrawRectangle(pen, rx, ry, rw, rh);
          using (var mini = new SolidBrush(styleStopText)) g.FillRectangle(mini, rx + rw * 0.45f, ry + rh * 0.45f, rw * 0.45f, rh * 0.45f);
        }
        pipButton = Rectangle.Round(pipRect);
        leftStart = pipRect.Right + pipGap;
      }
      float cx = leftStart + dot / 2f + shift, cy = body.Y + height / 2f;
      if (active) {
        // A slow breath around the dot: something is happening, without anything flashing.
        double b = (Math.Sin(phase) + 1) / 2; float halo = dot / 2f + H(2) + (float)(b * H(4));
        using (var ring = new SolidBrush(Color.FromArgb((int)(70 * (1 - b) + 20), styleDot))) g.FillEllipse(ring, cx - halo, cy - halo, halo * 2, halo * 2);
      }
      using (var core = new SolidBrush(active ? styleDot : Color.FromArgb(150, 155, 165))) g.FillEllipse(core, cx - dot / 2f, cy - dot / 2f, dot, dot);
      float x = leftStart + dot + gap + shift;
      using (var white = new SolidBrush(styleText)) g.DrawString(active ? name : stoppedText, mainFont, white, x, cy - nameSize.Height / 2f, StringFormat.GenericTypographic);
      button = Rectangle.Empty;
      if (active) {
        x += nameSize.Width + S(12);
        using (var grey = new SolidBrush(styleHint)) g.DrawString(hint, hintFont, grey, x, cy - hintSize.Height / 2f, StringFormat.GenericTypographic);
        var pill = new RectangleF(body.Right - H(5) - buttonWidth, body.Y + H(5), buttonWidth, height - H(10));
        using (var path = Round(pill, pill.Height / 2f)) using (var fill = new SolidBrush(styleStopBg)) g.FillPath(fill, path);
        using (var white = new SolidBrush(styleStopText)) g.DrawString(stopText, stopFont, white, pill.X + (pill.Width - stopSize.Width) / 2f, pill.Y + (pill.Height - stopSize.Height) / 2f, StringFormat.GenericTypographic);
        button = Rectangle.Round(pill);
      }
      Screen screen = Screen.PrimaryScreen;
      if (stylePosition == "custom") screen = Screen.FromPoint(new Point(styleX != null ? styleX.Value : 0, styleY != null ? styleY.Value : 0));
      Rectangle area = screen.WorkingArea;
      int atX, atY;
      if (stylePosition == "top-left") { atX = area.Left + S(styleOffsetX); atY = area.Top + S(styleOffsetY); }
      else if (stylePosition == "top-right") { atX = area.Right - width + S(styleOffsetX); atY = area.Top + S(styleOffsetY); }
      else if (stylePosition == "custom") { atX = styleX != null ? styleX.Value : area.Left + (area.Width - width) / 2; atY = styleY != null ? styleY.Value : area.Top + S(styleOffsetY); }
      else { atX = area.Left + (area.Width - width) / 2 + S(styleOffsetX); atY = area.Top + S(styleOffsetY); }
      // Opacity only dims the layered window; the mouse and the Esc hook still see it whole.
      capsule.Alpha = (byte)Math.Max(0, Math.Min(255, 255 * styleOpacity / 100));
      capsule.Put(picture, new Point(atX, atY));
      placed = new Rectangle(atX, atY, width, total);
      placedBody = new Rectangle(atX + (int)body.X, atY + (int)body.Y, (int)body.Width, (int)body.Height);
    }
  }
  /** A soft blue glow with rounded corners just around the window; kept just above it, so under whatever covers it. */
  static void Follow() {
    FollowPointer();
    if (!showGlow) {
      if (glow.Visible) glow.Hide();
      glowAt = Rectangle.Empty;
      if (active && target == IntPtr.Zero) SetWindowPos(capsule.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x13);
      return;
    }
    RECT r;
    int spread = S(9);
    // No window: foreground mode, where the agent has the whole screen; the glow runs just inside its edge.
    if (active && target == IntPtr.Zero) {
      var all = Screen.PrimaryScreen.Bounds;
      r = new RECT { L = all.Left + spread, T = all.Top + spread, R = all.Right - spread, B = all.Bottom - spread };
    } else if (!active || !IsWindow(target) || !IsWindowVisible(target) || IsIconic(target) || !GetWindowRect(target, out r)) { if (glow.Visible) glow.Hide(); glowAt = Rectangle.Empty; return; }
    // A maximized window reaches past the screen and under the taskbar; the glow is kept where it can be seen.
    var area = target == IntPtr.Zero ? Screen.PrimaryScreen.Bounds : Screen.FromHandle(target).WorkingArea;
    var bounds = Rectangle.Intersect(new Rectangle(r.L - spread, r.T - spread, r.R - r.L + spread * 2, r.B - r.T + spread * 2), area);
    if (bounds.Width <= spread * 2 || bounds.Height <= spread * 2) { if (glow.Visible) glow.Hide(); glowAt = Rectangle.Empty; return; }
    if (bounds != glowAt) {
      var edge = Rectangle.Intersect(new Rectangle(r.L, r.T, r.R - r.L, r.B - r.T), area);
      using (var picture = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppPArgb))
      using (var g = Graphics.FromImage(picture)) {
        g.SmoothingMode = SmoothingMode.AntiAlias;
        var rim = new RectangleF(edge.X - bounds.X, edge.Y - bounds.Y, edge.Width, edge.Height);
        float radius = S(8);
        for (int i = spread; i >= 1; i--) using (var pen = new Pen(Color.FromArgb((int)(60 * Math.Pow(1 - (double)i / (spread + 1), 2)), Blue), 2))
          using (var path = Round(new RectangleF(rim.X - i, rim.Y - i, rim.Width + i * 2, rim.Height + i * 2), radius + i)) g.DrawPath(pen, path);
        using (var pen = new Pen(Color.FromArgb(230, Blue), Math.Max(2, S(2)))) using (var path = Round(rim, radius)) g.DrawPath(pen, path);
        glow.Put(picture, bounds.Location);
      }
      glowAt = bounds;
    }
    if (!glow.Visible) glow.Show();
    // A full-screen game is often always-on-top too and comes back over the sign each time the agent clicks into it:
    // while the agent is on the whole screen, the sign is put back on top, without taking the focus.
    if (target == IntPtr.Zero) { SetWindowPos(glow.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x13); SetWindowPos(capsule.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x13); }
    // Above that window only: another window covering it still covers the glow, as an owned window would be.
    else { SetWindowPos(glow.Handle, target, 0, 0, 0, 0, 0x13); }
  }
  static void Halt() {
    if (!active) return;
    active = false;
    Follow(); DrawCapsule();
    fade.Stop(); fade.Start();
    Emit("{\"event\":\"stop\"}");
  }
  /** Looks at every key press and passes it on untouched: the user's own Esc is theirs; only two in half a second stop the agent. */
  static IntPtr Keys(int code, IntPtr w, IntPtr l) {
    try {
      // LLKHF_INJECTED: a key the agent sent itself in foreground mode is not the user asking it to stop.
      if (code >= 0 && active && w.ToInt64() == 0x100 && Marshal.ReadInt32(l) == 27 && (Marshal.ReadInt32(l, 8) & 0x10) == 0) {
        long now = Environment.TickCount;
        if (lastEscape != 0 && now - lastEscape < 500) { lastEscape = 0; capsule.BeginInvoke((MethodInvoker)Halt); } else lastEscape = now;
      }
    } catch { }
    return CallNextHookEx(IntPtr.Zero, code, w, l);
  }
  static void Run() {
    try {
      SetThreadDpiAwarenessContext(new IntPtr(-4));
      scale = GetDpiForSystem() / 96.0;
      ApplyStyle(null);
      capsule = new Layer { FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual, TopMost = true, ShowInTaskbar = false, Cursor = Cursors.Hand };
      capsule.MouseUp += delegate(object sender, MouseEventArgs e) {
        if (e.Button != MouseButtons.Left) return;
        if (button.Contains(e.Location)) Halt();
        else if (pipButton.Contains(e.Location)) TogglePip();
      };
      glow = new Layer { Through = true, FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual, ShowInTaskbar = false };
      pointer = new Layer { Through = true, FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual, ShowInTaskbar = false };
      pipForm = new Layer { Through = true, FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual, TopMost = true, ShowInTaskbar = false };
      var made = capsule.Handle; made = glow.Handle; made = pointer.Handle; made = pipForm.Handle;
      DisableTransitions(capsule.Handle); DisableTransitions(glow.Handle); DisableTransitions(pointer.Handle); DisableTransitions(pipForm.Handle);
      // WDA_EXCLUDEFROMCAPTURE: the agent's screenshots of the screen do not show the sign or PiP thumbnail.
      captureExcluded = SetWindowDisplayAffinity(capsule.Handle, 0x11); SetWindowDisplayAffinity(glow.Handle, 0x11); SetWindowDisplayAffinity(pointer.Handle, 0x11);
      pipCaptureExcluded = SetWindowDisplayAffinity(pipForm.Handle, 0x11);
      follow = new System.Windows.Forms.Timer { Interval = 150 };
      follow.Tick += delegate { try { Follow(); UpdatePip(); } catch { } };
      breathe = new System.Windows.Forms.Timer { Interval = 50 };
      breathe.Tick += delegate { if (!active) return; phase += 0.12; try { DrawCapsule(); } catch { } };
      fade = new System.Windows.Forms.Timer { Interval = 2500 };
      fade.Tick += delegate { fade.Stop(); if (!active) { capsule.Hide(); follow.Stop(); breathe.Stop(); } };
      pointerFade = new System.Windows.Forms.Timer { Interval = 5000 };
      pointerFade.Tick += delegate { pointerFade.Stop(); HidePointer(); };
      pipFade = new System.Windows.Forms.Timer { Interval = 35 };
      pipFade.Tick += delegate { try { RenderPipFrame(); } catch { } };
      hook = Keys;
      SetWindowsHookEx(13, hook, GetModuleHandle(null), 0);
    } finally { ready.Set(); }
    Application.Run();
  }
  static void OnUi(MethodInvoker work) {
    if (capsule == null) {
      var thread = new Thread(Run) { IsBackground = true };
      thread.SetApartmentState(ApartmentState.STA);
      thread.Start();
      ready.WaitOne(10000);
    }
    if (capsule == null || !capsule.IsHandleCreated) throw new Exception("the sign could not be drawn");
    capsule.BeginInvoke(work);
  }

  public static void Show(long hwnd, string who, string help, string stop, string stopped, string styleJson, bool withGlow) {
    OnUi(delegate {
      fade.Stop();
      var next = new IntPtr(hwnd);
      showGlow = withGlow;
      if (next != target) { glow.Hide(); glowAt = Rectangle.Empty; target = next; }
      if (!showGlow) { glow.Hide(); glowAt = Rectangle.Empty; }
      if (next != pointerTarget) { if (pointerVisible) HidePointer(); pointerTarget = next; }
      if (pointerVisible) { pointerFade.Stop(); pointerFade.Start(); }
      // Set every time: the elevated helper's first sign is on the whole screen, which is no change from where it starts.
      capsule.TopMost = true;
      glow.TopMost = target == IntPtr.Zero && showGlow;
      name = who; hint = help; stopText = stop; stoppedText = stopped;
      ApplyStyle(styleJson);
      if (!active) lastEscape = 0;
      active = true;
      DrawCapsule();
      if (!capsule.Visible) capsule.Show();
      follow.Start(); breathe.Start();
      Follow();
    });
  }
  static void UnregisterPipThumb() {
    if (pipThumb != IntPtr.Zero) {
      try { DwmUnregisterThumbnail(pipThumb); } catch { }
      pipThumb = IntPtr.Zero;
      pipThumbSource = IntPtr.Zero;
    }
  }
  static Rectangle PipBounds() {
    var area = Screen.PrimaryScreen.WorkingArea;
    int w = Math.Max(160, Math.Min(640, S(pipWidth)));
    int h = Math.Max(100, Math.Min(420, S(pipHeight)));
    int margin = S(16);
    if (pipPosition == "top-left") return new Rectangle(area.Left + margin, area.Top + margin + H(50), w, h);
    if (pipPosition == "top-right") return new Rectangle(area.Right - w - margin, area.Top + margin + H(50), w, h);
    if (pipPosition == "bottom-left") return new Rectangle(area.Left + margin, area.Bottom - h - margin, w, h);
    return new Rectangle(area.Right - w - margin, area.Bottom - h - margin, w, h);
  }
  static void TogglePip() {
    pipEnabled = !pipEnabled;
    DrawCapsule();
    UpdatePip();
    Emit("{\"event\":\"pip\",\"enabled\":" + (pipEnabled ? "true" : "false") + "}");
  }
  static void RenderPipFrame() {
    if (pipForm == null || !pipEnabled || !active) { if (pipFade != null) pipFade.Stop(); return; }
    var bounds = PipBounds();
    long age = pipHasClick ? Environment.TickCount - pipClickTick : 99999;
    bool animating = pipHasClick && age >= 0 && age < 500;
    using (var picture = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppPArgb))
    using (var g = Graphics.FromImage(picture)) {
      g.SmoothingMode = SmoothingMode.AntiAlias;
      using (var bg = new SolidBrush(Color.FromArgb(225, 22, 24, 30)))
      using (var path = Round(new RectangleF(0, 0, bounds.Width - 1, bounds.Height - 1), S(8))) {
        g.FillPath(bg, path);
        if (pipLastFrame != null) {
          float sx = (float)(bounds.Width - 4) / Math.Max(1, pipLastFrame.Width);
          float sy = (float)(bounds.Height - 4) / Math.Max(1, pipLastFrame.Height);
          float k = Math.Min(sx, sy);
          float dw = pipLastFrame.Width * k, dh = pipLastFrame.Height * k;
          float dx = (bounds.Width - dw) / 2f, dy = (bounds.Height - dh) / 2f;
          g.DrawImage(pipLastFrame, dx, dy, dw, dh);
          if (animating) {
            float t = age / 500f;
            float rx = dx + pipClickX * dw, ry = dy + pipClickY * dh;
            float radius = S(6) + t * S(18);
            int alpha = (int)Math.Max(0, 220 * (1 - t));
            using (var ring = new Pen(Color.FromArgb(alpha, Blue), Math.Max(2, S(2)))) g.DrawEllipse(ring, rx - radius, ry - radius, radius * 2, radius * 2);
          }
        }
        using (var border = new Pen(Color.FromArgb(140, 117, 161, 218), Math.Max(1, S(1)))) g.DrawPath(border, path);
      }
      pipForm.Alpha = (byte)Math.Max(0, Math.Min(255, 255 * pipOpacity / 100));
      pipForm.Put(picture, bounds.Location);
    }
    if (!pipForm.Visible) pipForm.Show();
    SetWindowPos(pipForm.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x13);
    if (!animating && pipFade != null) pipFade.Stop();
  }
  static void UpdatePip() {
    if (pipForm == null) return;
    if (!pipEnabled || !active) {
      UnregisterPipThumb();
      if (pipFade != null) pipFade.Stop();
      if (pipForm.Visible) pipForm.Hide();
      pipMode = "hidden";
      return;
    }
    var bounds = PipBounds();
    // DwmRegisterThumbnail works only for live non-minimized windows; minimized (IsIconic) or windowless targets
    // actively fall back to the latest captured PNG frame + 500ms fading click marker.
    bool canDwm = target != IntPtr.Zero && IsWindow(target) && IsWindowVisible(target) && !IsIconic(target);
    if (canDwm) {
      if (pipThumb == IntPtr.Zero || pipThumbSource != target) {
        UnregisterPipThumb();
        IntPtr thumb;
        if (DwmRegisterThumbnail(pipForm.Handle, target, out thumb) == 0 && thumb != IntPtr.Zero) {
          pipThumb = thumb;
          pipThumbSource = target;
        }
      }
      if (pipThumb != IntPtr.Zero) {
        if (pipFade != null) pipFade.Stop();
        using (var bg = new Bitmap(bounds.Width, bounds.Height, PixelFormat.Format32bppPArgb))
        using (var g = Graphics.FromImage(bg)) {
          using (var fill = new SolidBrush(Color.FromArgb(200, 22, 24, 30))) g.FillRectangle(fill, 0, 0, bounds.Width, bounds.Height);
          pipForm.Alpha = (byte)Math.Max(0, Math.Min(255, 255 * pipOpacity / 100));
          pipForm.Put(bg, bounds.Location);
        }
        if (!pipForm.Visible) pipForm.Show();
        SetWindowPos(pipForm.Handle, new IntPtr(-1), 0, 0, 0, 0, 0x13);
        var props = new DWM_THUMBNAIL_PROPERTIES {
          dwFlags = 0x1 | 0x4 | 0x8 | 0x10,
          rcDestination = new RECT { L = 2, T = 2, R = bounds.Width - 2, B = bounds.Height - 2 },
          opacity = (byte)Math.Max(0, Math.Min(255, 255 * pipOpacity / 100)),
          fVisible = true,
          fSourceClientAreaOnly = true
        };
        if (DwmUpdateThumbnailProperties(pipThumb, ref props) == 0) { pipMode = "dwm"; return; }
        UnregisterPipThumb();
      }
    } else {
      UnregisterPipThumb();
    }
    pipMode = "frame";
    RenderPipFrame();
  }
  public static void ConfigurePip(bool enabled, int width, int height, int opacity, string position) {
    OnUi(delegate {
      pipEnabled = enabled;
      pipWidth = Math.Max(160, Math.Min(640, width));
      pipHeight = Math.Max(100, Math.Min(420, height));
      pipOpacity = Math.Max(20, Math.Min(100, opacity));
      if (position == "top-left" || position == "top-right" || position == "bottom-left" || position == "bottom-right") pipPosition = position;
      if (capsule != null) DrawCapsule();
      UpdatePip();
    });
  }
  public static void PushPipFrame(string base64Png, bool hasClick, float clickX, float clickY) {
    OnUi(delegate {
      if (!string.IsNullOrEmpty(base64Png)) {
        try {
          byte[] bytes = Convert.FromBase64String(base64Png);
          using (var ms = new MemoryStream(bytes))
          using (var loaded = Image.FromStream(ms)) {
            if (pipLastFrame != null) pipLastFrame.Dispose();
            pipLastFrame = new Bitmap(loaded);
          }
        } catch { }
      }
      if (hasClick) {
        pipHasClick = true;
        pipClickX = Math.Max(0f, Math.Min(1f, clickX));
        pipClickY = Math.Max(0f, Math.Min(1f, clickY));
        pipClickTick = Environment.TickCount;
        if (pipFade != null && pipEnabled && active && pipMode == "frame") pipFade.Start();
      }
      if (pipEnabled && active && (pipMode == "frame" || target == IntPtr.Zero || IsIconic(target))) {
        UpdatePip();
      }
    });
  }
  public static bool IsCaptureExcluded() { return captureExcluded; }
  public static void HideForCapture() {
    if (capsule != null) {
      OnUi(delegate {
        hidCapsule = capsule.Visible;
        hidGlow = glow != null && glow.Visible;
        hidPointer = pointer != null && pointer.Visible;
        hidPip = pipForm != null && pipForm.Visible;
        if (hidCapsule) capsule.Hide();
        if (hidGlow) glow.Hide();
        if (hidPointer) pointer.Hide();
        if (hidPip) pipForm.Hide();
      });
    }
    try {
      using (var ack = EventWaitHandle.OpenExisting("Local\\EVO-CU-HIDE-OVERLAYS-ACK"))
      using (var hide = EventWaitHandle.OpenExisting("Local\\EVO-CU-HIDE-OVERLAYS")) {
        ack.Reset();
        hide.Set();
        ack.WaitOne(120);
      }
    } catch { }
    try { DwmFlush(); } catch { }
  }
  public static void RestoreAfterCapture() {
    try {
      using (var show = EventWaitHandle.OpenExisting("Local\\EVO-CU-SHOW-OVERLAYS")) {
        show.Set();
      }
    } catch { }
    if (capsule != null) {
      OnUi(delegate {
        if (hidCapsule) capsule.Show();
        if (hidGlow && glow != null) glow.Show();
        if (hidPointer && pointer != null) pointer.Show();
        if (hidPip && pipForm != null) pipForm.Show();
        hidCapsule = false; hidGlow = false; hidPointer = false; hidPip = false;
      });
    }
  }
  public static void Hide() {
    if (capsule == null) return;
    OnUi(delegate { if (!active) return; active = false; UnregisterPipThumb(); if (pipFade != null) pipFade.Stop(); if (pipForm != null) pipForm.Hide(); pipMode = "hidden"; FollowPointer(); HidePointer(); Follow(); capsule.Hide(); follow.Stop(); breathe.Stop(); });
  }
}
'@
    [Sign]::Out = $writer
    $script:signLoaded = $true
  }
  if ($a.show) {
    # The banner contract arrives as an object; it is handed to the C# as one compact line.
    $styleJson = $null
    if ($null -ne $a.style) {
      if ($a.style -is [string]) { $styleJson = [string]$a.style }
      else { $styleJson = ConvertTo-Json -InputObject $a.style -Compress -Depth 8 }
    }
    $withGlow = $true
    if ($null -ne $a.glow) { $withGlow = [bool]$a.glow }
    [Sign]::Show([long]$a.hwnd, [string]$a.text, [string]$a.hint, [string]$a.stop, [string]$a.stopped, $styleJson, $withGlow)
  } else { [Sign]::Hide() }
  return @{}
}

# Taskbar buttons that ask for attention, for the agent's inbox: the shell tells a window registered for its hook which window
# flashed, so no picture is looked at. Started on first use, on a thread of its own; `flashes` hands over what came
# since the last call. A program is named by its own description, never by its window title, which can hold a message.
$flashLoaded = $false
function Flashes {
  if (-not $script:flashLoaded) {
    Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

public static class Flash {
  [DllImport("user32.dll")] static extern bool RegisterShellHookWindow(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern uint RegisterWindowMessage(string name);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n);
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  public class Seen { public string app { get; set; } public string exe { get; set; } public string at { get; set; } }
  class Ear : NativeWindow {
    readonly uint shell;
    public Ear() { CreateHandle(new CreateParams()); shell = RegisterWindowMessage("SHELLHOOK"); RegisterShellHookWindow(Handle); }
    protected override void WndProc(ref Message m) {
      // A flashing button comes as HSHELL_FLASH on some systems and as HSHELL_REDRAW on others (Windows 11 here), which
      // is also what a new title sends; so a redraw counts only when the window's title is the one it already had.
      if (m.Msg == shell) {
        long code = m.WParam.ToInt64();
        if (code == 0x8006) Heard(m.LParam);
        else if (code == 6) { string was, now = Title(m.LParam); lock (titles) { if (titles.TryGetValue(m.LParam, out was) && was == now) Heard(m.LParam); titles[m.LParam] = now; } }
      }
      base.WndProc(ref m);
    }
  }
  static readonly List<Seen> heard = new List<Seen>();
  static readonly Dictionary<IntPtr, string> titles = new Dictionary<IntPtr, string>();
  static string Title(IntPtr h) { var t = new System.Text.StringBuilder(512); GetWindowText(h, t, 512); return t.ToString(); }
  static readonly ManualResetEvent ready = new ManualResetEvent(false);
  static Thread thread;
  static void Heard(IntPtr window) {
    uint pid; GetWindowThreadProcessId(window, out pid);
    if (pid == (uint)Process.GetCurrentProcess().Id) return;
    string exe = "", app = "";
    try {
      var process = Process.GetProcessById((int)pid);
      exe = process.ProcessName;
      try { app = process.MainModule.FileVersionInfo.FileDescription; } catch { }
    } catch { }
    if (string.IsNullOrWhiteSpace(app)) app = exe;
    lock (heard) { heard.Add(new Seen { app = app.Trim(), exe = exe, at = DateTime.UtcNow.ToString("o") }); if (heard.Count > 200) heard.RemoveAt(0); }
  }
  public static Seen[] Take() {
    if (thread == null) {
      // The titles windows have now, so the first flash of a window already open is told from a new title.
      EnumWindows((h, l) => { if (IsWindowVisible(h)) titles[h] = Title(h); return true; }, IntPtr.Zero);
      thread = new Thread(() => { new Ear(); ready.Set(); Application.Run(); }) { IsBackground = true };
      thread.SetApartmentState(ApartmentState.STA);
      thread.Start();
      if (!ready.WaitOne(10000)) throw new Exception("the taskbar listener did not start");
    }
    lock (heard) { var all = heard.ToArray(); heard.Clear(); return all; }
  }
}
'@
    $script:flashLoaded = $true
  }
  return @{ flashes = @([Flash]::Take()) }
}

# Windows' own OCR (Windows.Media.Ocr), loaded on first use. A machine without an OCR language pack reports
# OCR_NO_LANGUAGE_PACK instead of guessing coordinates, and any other WinRT failure reports OCR_UNAVAILABLE.
$script:ocrLoaded = $false
function Ocr($a) {
  $file = [string]$a.file
  if (-not $file) { throw 'OCR_FILE_MISSING: file required' }
  try { $path = [System.IO.Path]::GetFullPath($file) } catch { throw "OCR_FILE_MISSING: $file" }
  if (-not [System.IO.File]::Exists($path)) { throw "OCR_FILE_MISSING: $path" }
  try {
    if ($null -eq $script:asTask) {
      Add-Type -AssemblyName System.Runtime.WindowsRuntime
      $script:asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' } | Select-Object -First 1
    }
    if (-not $script:ocrLoaded) {
      $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
      $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
      $null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType = WindowsRuntime]
      $null = [Windows.Globalization.Language, Windows.Foundation, ContentType = WindowsRuntime]
      $script:ocrLoaded = $true
    }
    $engine = $null
    $anyCall = $false
    $langError = ''
    try { $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages(); $anyCall = $true } catch { $langError = [string]$_.Exception.Message }
    if ($null -eq $engine) {
      foreach ($tag in @('zh-Hans-CN', 'en-US')) {
        try {
          $language = [Windows.Globalization.Language]::new($tag)
          $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($language)
          $anyCall = $true
        } catch { $engine = $null; $langError = [string]$_.Exception.Message }
        if ($null -ne $engine) { break }
      }
    }
    if ($null -eq $engine) {
      if (-not $anyCall) { if ($langError) { throw $langError } else { throw 'OCR engine creation failed' } }
      return @{ available = $false; code = 'OCR_NO_LANGUAGE_PACK'; detail = 'no OCR language pack is installed (tried user profile languages, zh-Hans-CN, en-US)' }
    }
    $budget = 18000
    $watch = [System.Diagnostics.Stopwatch]::StartNew()
    $ms = [Math]::Max(1, $budget - [int]$watch.ElapsedMilliseconds)
    $image = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($path)) ([Windows.Storage.StorageFile]) $ms 'OCR'
    $ms = [Math]::Max(1, $budget - [int]$watch.ElapsedMilliseconds)
    $stream = Await ($image.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream]) $ms 'OCR'
    $ms = [Math]::Max(1, $budget - [int]$watch.ElapsedMilliseconds)
    $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder]) $ms 'OCR'
    $ms = [Math]::Max(1, $budget - [int]$watch.ElapsedMilliseconds)
    $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap]) $ms 'OCR'
    $ms = [Math]::Max(1, $budget - [int]$watch.ElapsedMilliseconds)
    $result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult]) $ms 'OCR'
    # Bounding boxes are image pixels, rounded to integers; a line's box is the union of its words' boxes.
    $lines = @()
    foreach ($line in $result.Lines) {
      $words = @()
      $first = $true
      $minX = 0.0; $minY = 0.0; $maxX = 0.0; $maxY = 0.0
      foreach ($word in $line.Words) {
        $rect = $word.BoundingRect
        $x = [double]$rect.X; $y = [double]$rect.Y; $w = [double]$rect.Width; $h = [double]$rect.Height
        $words += @{ text = [string]$word.Text; x = [int][Math]::Round($x); y = [int][Math]::Round($y); w = [int][Math]::Round($w); h = [int][Math]::Round($h) }
        if ($first) { $minX = $x; $minY = $y; $maxX = $x + $w; $maxY = $y + $h; $first = $false }
        else {
          if ($x -lt $minX) { $minX = $x }
          if ($y -lt $minY) { $minY = $y }
          if (($x + $w) -gt $maxX) { $maxX = $x + $w }
          if (($y + $h) -gt $maxY) { $maxY = $y + $h }
        }
      }
      if ($first) { $lx = 0; $ly = 0; $lw = 0; $lh = 0 }
      else { $lx = [int][Math]::Round($minX); $ly = [int][Math]::Round($minY); $lw = [int][Math]::Round($maxX - $minX); $lh = [int][Math]::Round($maxY - $minY) }
      $lines += @{ text = [string]$line.Text; x = $lx; y = $ly; w = $lw; h = $lh; words = @($words) }
    }
    return @{ available = $true; engine = 'winrt-ocr'; language = [string]$engine.RecognizerLanguage.LanguageTag; width = [int]$decoder.PixelWidth; height = [int]$decoder.PixelHeight; lines = @($lines) }
  } catch {
    $detail = [string]$_.Exception.Message
    if (-not $detail) { $detail = [string]$_ }
    return @{ available = $false; code = 'OCR_UNAVAILABLE'; detail = $detail }
  }
}

# Fresh identity, geometry and visibility of one window, for callers refusing a stale window binding.
function WinState($a) {
  $hwnd = 0
  try { if ($null -ne $a -and $null -ne $a.hwnd) { $hwnd = [long]$a.hwnd } } catch { $hwnd = 0 }
  if ($hwnd -eq 0) { return @{ hwnd = 0 } }
  $state = $null
  try { $state = [Desk]::WindowState($hwnd) } catch { $state = $null }
  if ($null -eq $state) { return @{ hwnd = 0 } }
  return $state
}


# --- Common primitives: monitors, registry read, process kill, user notification. PowerShell-level, no C# changes. ---
# Keep this file ASCII-only: Windows PowerShell 5.1 reads a BOM-less .ps1 in the system ANSI code page, so a raw
# UTF-8 Chinese literal is decoded into garbage. Model-facing Chinese lives in TypeScript or C# \uXXXX escapes.
function Displays {
  Add-Type -AssemblyName System.Windows.Forms -ErrorAction SilentlyContinue | Out-Null
  $out = @()
  foreach ($s in [System.Windows.Forms.Screen]::AllScreens) {
    $b = $s.Bounds; $w = $s.WorkingArea
    $out += @{ device = [string]$s.DeviceName; primary = [bool]$s.Primary; x = [int]$b.X; y = [int]$b.Y; width = [int]$b.Width; height = [int]$b.Height; workingX = [int]$w.X; workingY = [int]$w.Y; workingWidth = [int]$w.Width; workingHeight = [int]$w.Height }
  }
  return $out
}

function RegistryRead($a) {
  $hive = if ($a.hive) { ([string]$a.hive).ToUpper() } else { 'HKCU' }
  switch ($hive) {
    'HKCU' { $base = [Microsoft.Win32.Registry]::CurrentUser }
    'HKLM' { $base = [Microsoft.Win32.Registry]::LocalMachine }
    'HKCR' { $base = [Microsoft.Win32.Registry]::ClassesRoot }
    'HKU'  { $base = [Microsoft.Win32.Registry]::Users }
    default { throw 'unsupported hive' }
  }
  $path = [string]$a.path
  if (-not $path) { throw 'path required' }
  $key = $base.OpenSubKey($path, $false)
  if ($null -eq $key) { return @{ found = $false } }
  try {
    $name = [string]$a.name
    if ($name) {
      $value = $key.GetValue($name, $null)
      if ($null -eq $value) { return @{ found = $false } }
      $kind = [string]$key.GetValueKind($name)
      if ($value -is [byte[]]) { $value = [System.Convert]::ToBase64String($value) }
      return @{ found = $true; value = [string]$value; kind = $kind }
    }
    return @{ found = $true; values = @($key.GetValueNames()); subkeys = @($key.GetSubKeyNames()) }
  } finally { $key.Close() }
}

function KillProcess($a) {
  # Refuse the processes whose death takes Windows down with them.
  $critical = @('system','idle','csrss','wininit','winlogon','services','lsass','smss')
  if ($a.pid) {
    $procId = [int]$a.pid
    $proc = Get-Process -Id $procId -ErrorAction Stop
    if ($critical -contains $proc.ProcessName.ToLower()) { return @{ refused = $true; name = $proc.ProcessName } }
    Stop-Process -Id $procId -Force -ErrorAction Stop
    return @{ killed = 1; pid = $procId; name = $proc.ProcessName }
  }
  $name = [string]$a.name
  if (-not $name) { throw 'pid or name required' }
  # Get-Process -Name accepts wildcards (* ? []). A process kill is destructive: insist on an exact name so a
  # pattern can never resolve past the critical-process list to a process the caller did not name.
  $wildcard = [char[]]@('*', '?', '[', ']')
  if ($name.IndexOfAny($wildcard) -ge 0) { throw 'WILDCARD_NAME_REFUSED: prockill name must be an exact process name, without *, ?, [ or ]' }
  $plain = $name -replace '\.exe$', ''
  if ($critical -contains $plain.ToLower()) { return @{ refused = $true; name = $plain } }
  $procs = @(Get-Process -Name $plain -ErrorAction SilentlyContinue)
  if ($procs.Count -eq 0) { return @{ killed = 0; name = $plain } }
  # Check the real resolved ProcessName too: a refusal must never depend on how the caller spelled the request.
  foreach ($proc in $procs) {
    if ($critical -contains ([string]$proc.ProcessName).ToLower()) { return @{ refused = $true; name = [string]$proc.ProcessName } }
  }
  $procs | Stop-Process -Force -ErrorAction Stop
  return @{ killed = $procs.Count; name = $plain }
}

function Notify($a) {
  $title = if ($a.title) { [string]$a.title } else { 'AI' }
  $message = [string]$a.text
  if (-not $message) { throw 'text required' }
  # A short-lived child shows the balloon, so the helper is not blocked for seconds; title/text go through the
  # environment, never into a command line, so nothing here can be injected.
  $ps = Join-Path ([System.IO.Path]::GetTempPath()) ('evocu-toast-' + [guid]::NewGuid().ToString('N') + '.ps1')
  $child = @'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$n = New-Object System.Windows.Forms.NotifyIcon
$n.Icon = [System.Drawing.SystemIcons]::Information
$n.BalloonTipTitle = $env:EVOCU_TOAST_TITLE
$n.BalloonTipText = $env:EVOCU_TOAST_TEXT
$n.Visible = $true
$n.ShowBalloonTip(6000)
Start-Sleep -Milliseconds 6500
$n.Visible = $false
$n.Dispose()
Remove-Item -LiteralPath $MyInvocation.MyCommand.Path -Force -ErrorAction SilentlyContinue
'@
  [System.IO.File]::WriteAllText($ps, $child, (New-Object System.Text.UTF8Encoding($false)))
  $env:EVOCU_TOAST_TITLE = $title
  $env:EVOCU_TOAST_TEXT = $message
  try {
    Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-File', ('"' + $ps + '"')) -WindowStyle Hidden | Out-Null
  } finally { Remove-Item Env:EVOCU_TOAST_TITLE, Env:EVOCU_TOAST_TEXT -ErrorAction SilentlyContinue }
  return @{ shown = $true }
}

function UseCursor([long]$hwnd) {
  if (-not $script:signLoaded) { Sign @{ show = $false } | Out-Null }
  [Desk]::CursorHwnd = $hwnd
  [Desk]::CursorSink = [Action[int,int]]{ param($x, $y) [Sign]::Cursor([Desk]::CursorHwnd, [int]$x, [int]$y) }
}

function ConvertTo-SafeUrlArgument([string]$Url) {
  # Browser executables receive the URL on their command line. Accept only http(s) URLs without whitespace or
  # control characters, then quote and escape the URL as one Windows argument so it cannot split into extra
  # browser switches (for example --disable-web-security).
  if ([string]::IsNullOrEmpty($Url)) { throw 'url required' }
  if ($Url -notmatch '^https?://') { throw 'url must start with http:// or https://' }
  if ($Url -match '[\s\p{Cc}]') { throw 'url cannot contain whitespace or control characters' }
  $escaped = [regex]::Replace($Url, '(\\*)"', '$1$1\"')
  $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
  return '"' + $escaped + '"'
}

function Open-IsolatedSessionUrl([string]$Url) {
  $urlArg = ConvertTo-SafeUrlArgument $Url
  # Use the user's default browser with a child-session-only profile so Chromium cannot hand the URL off to
  # the user's existing main-desktop browser through its cross-session singleton pipe.
  try {
    $progId = ''
    try {
      $progId = [string](Get-ItemProperty -LiteralPath 'HKCU:\Software\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice' -ErrorAction Stop).ProgId
    } catch {}
    $kind = ''
    if ($progId -match '(?i)edge') { $kind = 'edge' }
    elseif ($progId -match '(?i)chrome') { $kind = 'chrome' }
    elseif ($progId -match '(?i)brave') { $kind = 'brave' }
    elseif ($progId -match '(?i)firefox') { $kind = 'firefox' }
    if (-not $kind) { return @{} }
    $pf = [Environment]::GetFolderPath('ProgramFiles')
    $pf86 = [Environment]::GetFolderPath('ProgramFilesX86')
    if ($kind -eq 'edge') {
      $exes = @((Join-Path $pf86 'Microsoft\Edge\Application\msedge.exe'), (Join-Path $pf 'Microsoft\Edge\Application\msedge.exe'))
    } elseif ($kind -eq 'chrome') {
      $exes = @((Join-Path $pf 'Google\Chrome\Application\chrome.exe'), (Join-Path $pf86 'Google\Chrome\Application\chrome.exe'))
    } elseif ($kind -eq 'brave') {
      $exes = @((Join-Path $pf 'BraveSoftware\Brave-Browser\Application\brave.exe'), (Join-Path $pf86 'BraveSoftware\Brave-Browser\Application\brave.exe'))
    } else {
      $exes = @((Join-Path $pf 'Mozilla Firefox\firefox.exe'), (Join-Path $pf86 'Mozilla Firefox\firefox.exe'))
    }
    $exe = $exes | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if (-not $exe) { return @{} }
    $profileDir = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) ('evolution-computer-use\session-browser\' + $kind)
    New-Item -ItemType Directory -Force -Path $profileDir | Out-Null
    $quotedProfile = '"' + $profileDir + '"'
    if ($kind -eq 'firefox') {
      $start = @{ FilePath = [string]$exe; ArgumentList = @('-profile', $quotedProfile, '-no-remote', $urlArg) }
    } else {
      $start = @{ FilePath = [string]$exe; ArgumentList = @(('--user-data-dir=' + $quotedProfile), '--no-first-run', '--no-default-browser-check', '--new-window', $urlArg) }
    }
    Start-Process @start
    return @{ isolated = $true }
  } catch { return @{} }
}

# Marks for a shot overlay: accepts the JSON array the caller sends (or marks already parsed by ConvertFrom-Json) and
# builds the DeskMark objects [Desk]::Shot and [Desk]::Screen draw on the finished picture in output image pixels.
function ShotMarks($raw) {
  $empty = [DeskMark[]]@()
  if ($null -eq $raw) { return ,$empty }
  if ($raw -is [string]) {
    if ([string]::IsNullOrWhiteSpace($raw)) { return ,$empty }
    $raw = $raw | ConvertFrom-Json
  }
  $list = New-Object System.Collections.Generic.List[DeskMark]
  foreach ($m in @($raw)) {
    if ($null -eq $m) { continue }
    $mark = New-Object DeskMark
    $mark.id = [int]$m.id
    $mark.x = [double]$m.x
    $mark.y = [double]$m.y
    $mark.w = [double]$m.w
    $mark.h = [double]$m.h
    $mark.label = if ($null -ne $m.label) { [string]$m.label } else { '' }
    $list.Add($mark)
  }
  return ,$list.ToArray()
}
function Assert-ForegroundInput([string]$op) {
  # Real mouse/keyboard ops use SendInput and belong to the foreground/session helper only. The background helper has
  # neither -Pipe nor -Key; refuse before any input so a background call can never move the user's mouse or keyboard.
  $realOps = @('rdrag','rclick','rtype','rkey','rscroll','rmove','rclose')
  if ($realOps -notcontains $op) { return }
  if ([string]::IsNullOrEmpty($Pipe) -or [string]::IsNullOrEmpty($Key)) {
    throw "REAL_INPUT_FOREGROUND_ONLY: $op sends real mouse/keyboard input and is only allowed in the foreground helper started with -Pipe and -Key; the background helper refuses it. Use desktop_mode foreground with user consent (L3 authorization), or a background action (uia, click, type, paste)."
  }
}

function Run($op, $a) {
  Assert-ForegroundInput $op
  switch ($op) {
    'windows' { return @{ windows = @([Desk]::Windows()); foreground = [Desk]::Foreground() } }
    'apps' { return @{ apps = @(Get-StartApps | ForEach-Object { @{ name = $_.Name; appId = $_.AppID } }) } }
    'launch' {
      if ($a.path) {
        $start = @{ FilePath = [string]$a.path }
        if ($a.args) { $start.ArgumentList = @([string]$a.args) }
        Start-Process @start
        return @{}
      }
      Start-Process "shell:AppsFolder\$($a.appId)"; return @{}
    }
    # ShellExecute: the browser fetches the page itself; no synthetic keys into Chromium.
    'url' {
      $url = [string]$a.url
      $null = ConvertTo-SafeUrlArgument $url
      if ($a.isolated) {
        $launched = Open-IsolatedSessionUrl $url
        if ($launched.isolated) { return $launched }
      }
      Start-Process -FilePath $url; return @{}
    }
    # shot: overlay ('', none, som, grid) and marks (JSON string or array) are drawn on the saved picture.
    'shot' {
      $marks = ShotMarks $a.marks
      return [Desk]::Shot([long]$a.hwnd, [string]$a.file, [int]$a.edge, [double]$a.grow, [int]$a.x, [int]$a.y, [int]$a.w, [int]$a.h, [int]$a.markX, [int]$a.markY, [string]$a.overlay, $marks, [string]$a.grid)
    }
    # Multi-monitor topology in virtual-desktop physical pixels; a monitor left of or above the primary has negative x/y.
    'monitors' { return [Desk]::Monitors() }
    'click' { UseCursor([long]$a.hwnd); [Desk]::Click([long]$a.hwnd, [int]$a.x, [int]$a.y, [bool]$a.right, [int]$a.count, [int]$a.hold); return @{} }
    'scroll' { UseCursor([long]$a.hwnd); [Desk]::Scroll([long]$a.hwnd, [int]$a.x, [int]$a.y, [int]$a.up, [int]$a.right); return @{} }
    'move' { UseCursor([long]$a.hwnd); [Desk]::Move([long]$a.hwnd, [int]$a.x, [int]$a.y); return @{} }
    'close' { [Desk]::Close([long]$a.hwnd); return @{} }
    'offscreen' { return @{ moved = [Desk]::MoveOffscreen([long]$a.hwnd) } }
    'onscreen' { return @{ moved = [Desk]::RestoreOnscreen([long]$a.hwnd) } }
    'class' { return @{ className = [Desk]::ClassName([long]$a.hwnd) } }
    # UI Automation: read the window's own controls (op list) or drive one of them (invoke/setValue/select/toggle/expand/
    # collapse/scrollIntoView) for programs that ignore posted messages. Its own ten-second STA thread lives in the Desk class.
    'uia' {
      $value = if ($null -eq $a.value) { $null } else { [string]$a.value }
      return [Desk]::Uia([long]$a.hwnd, [string]$a.op, [string]$a.ref, $value, [int]$a.max)
    }
    'openfile' { Start-Process -FilePath ([string]$a.file); return @{} }
    # Read-only association lookup: a missing default program is a warning, not a reason to fail document opening.
    'assoc' { return @{ executable = [Desk]::AssocExecutable([string]$a.file) } }
    # Built-in document viewer fallback (plugin-managed WinForms window; no default program required).
    'viewer' {
      $script = [string]$a.script
      $file = [string]$a.file
      if (-not (Test-Path -LiteralPath $script)) { throw 'VIEWER_SCRIPT_MISSING' }
      if (-not (Test-Path -LiteralPath $file)) { throw 'VIEWER_FILE_MISSING' }
      $title = if ($a.title) { [string]$a.title } else { 'Evolution CU Viewer' }
      $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
      $quote = {
        param($v)
        $s = [string]$v
        $escaped = [regex]::Replace($s, '(\\*)"', '$1$1\"')
        $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
        '"' + $escaped + '"'
      }
      $argList = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', (& $quote $script), '-File', (& $quote $file), '-Title', (& $quote $title))
      Start-Process -FilePath $ps -ArgumentList $argList -WindowStyle Hidden
      return @{}
    }
    # Snapshot the user's foreground environment for background-isolation and L3 restore checks.
    'envstate' {
      $front = [Desk]::Foreground()
      $clip = $null
      $clipHasData = $false
      try { $clip = [Desk]::ClipGet(); $clipHasData = [Desk]::ClipHasData() } catch { $clip = $null; $clipHasData = $true }
      $clipFormat = if ($null -ne $clip) { 'text' } elseif ($clipHasData) { 'other' } else { 'empty' }
      $ime = $null
      try { $ime = [Desk]::ImeState($front) } catch { $ime = $null }
      $devices = @()
      try { $devices = @(Get-CimInstance Win32_SoundDevice -ErrorAction SilentlyContinue | ForEach-Object { [string]$_.Status }) } catch { }
      $audiodg = $false
      try { $audiodg = [bool](Get-Process audiodg -ErrorAction SilentlyContinue) } catch { }
      return @{ foreground = $front; focus = [Desk]::Focus(); cursor = @([Desk]::Cursor()); clipboard = @{ present = ($null -ne $clip); text = $clip; format = $clipFormat }; ime = $ime; display = @([Desk]::DisplaySize()); audio = @{ devices = $devices; audiodg = $audiodg } }
    }
    'restorestate' {
      $s = $a.state
      if (-not $s) { throw 'RESTORE_STATE_MISSING' }
      # Only fields that were actually captured are reported; keyboard focus is not restored and not claimed.
      $out = @{}
      $notes = New-Object System.Collections.ArrayList
      if ($s.foreground) { $out.foreground = [Desk]::Refocus([long]$s.foreground) }
      if ($s.cursor -and $s.cursor.Count -ge 2) { $out.cursor = [Desk]::CursorTo([int]$s.cursor[0], [int]$s.cursor[1]) }
      if ($s.clipboard) {
        $clipOk = $true
        $fmt = [string]$s.clipboard.format
        if (-not $fmt) { $fmt = if ($s.clipboard.present) { 'text' } else { 'empty' } }
        if ($fmt -eq 'other') {
          $clipOk = $false
          [void]$notes.Add('clipboard-non-text')
        } elseif ($fmt -eq 'text') {
          $want = [string]$s.clipboard.text
          $current = $null
          try { $current = [Desk]::ClipGet() } catch { $current = $null }
          if (($null -eq $current) -or ($current -ne $want)) {
            $clipOk = [Desk]::ClipSet($want)
            if (-not $clipOk) { [void]$notes.Add('clipboard-write-failed') }
          }
        } else {
          $current = $null
          $hasData = $false
          try { $current = [Desk]::ClipGet(); $hasData = [Desk]::ClipHasData() } catch { $current = $null; $hasData = $true }
          if ($hasData -or ($null -ne $current)) {
            $clipOk = [Desk]::ClipClear()
            if (-not $clipOk) { [void]$notes.Add('clipboard-clear-failed') }
          }
        }
        $out.clipboard = $clipOk
      }
      if ($s.ime -and $s.ime.Count -ge 2) { $out.ime = [Desk]::SetImeState([long]$s.foreground, [int]$s.ime[0], [int]$s.ime[1]) }
      if ($notes.Count -gt 0) { $out.notes = @($notes) }
      return $out
    }
    'type' { [Desk]::Type([long]$a.hwnd, [string]$a.text, [int]$a.delay); return @{} }
    # Clipboard: get reads the user's shared text, set replaces it, paste posts WM_PASTE to the window's focused control.
    'clipget' {
      $text = [Desk]::ClipGet()
      if ($null -eq $text) { return @{ present = $false; text = '' } }
      return @{ present = $true; text = $text }
    }
    'clipset' {
      if (-not [Desk]::ClipSet([string]$a.text)) { throw 'CLIPBOARD_BUSY' }
      return @{}
    }
    'paste' { [Desk]::Paste([long]$a.hwnd); return @{} }
    'key' { [Desk]::Key([long]$a.hwnd, [int]$a.vk, [int[]]@($a.modifiers | Where-Object { $null -ne $_ }), [int]$a.hold); return @{} }
    'restore' { return @{ restored = [Desk]::Restore([long]$a.hwnd) } }
    'refocus' { return @{ refocused = [Desk]::Refocus([long]$a.hwnd) } }
    'tray' { return @{ result = [Desk]::Tray([string]$a.name); cursor = [Desk]::Cursor() } }
    'cursor' { return @{ cursor = [Desk]::Cursor() } }
    'screen' {
      $marks = ShotMarks $a.marks
      $hideFallback = ($env:EVOCU_FORCE_HIDE_OVERLAYS -eq '1') -or ($script:signLoaded -and -not [Sign]::IsCaptureExcluded())
      if ($hideFallback) {
        if ($script:signLoaded) { [Sign]::HideForCapture() }
        try { return [Desk]::Screen([string]$a.file, [int]$a.edge, [double]$a.grow, [int]$a.x, [int]$a.y, [int]$a.w, [int]$a.h, [int]$a.markX, [int]$a.markY, [string]$a.overlay, $marks, [string]$a.grid, [string]$a.monitor) }
        finally { if ($script:signLoaded) { [Sign]::RestoreAfterCapture() } }
      }
      return [Desk]::Screen([string]$a.file, [int]$a.edge, [double]$a.grow, [int]$a.x, [int]$a.y, [int]$a.w, [int]$a.h, [int]$a.markX, [int]$a.markY, [string]$a.overlay, $marks, [string]$a.grid, [string]$a.monitor)
    }
    'drag' { UseCursor([long]$a.hwnd); [Desk]::Drag([long]$a.hwnd, [int]$a.x, [int]$a.y, [int]$a.x2, [int]$a.y2, [bool]$a.right, [int]$a.hold); return @{} }
    'rdrag' { [Desk]::RealDrag([int]$a.x, [int]$a.y, [int]$a.x2, [int]$a.y2, [bool]$a.right, [int]$a.hold); return @{} }
    'rclick' { [Desk]::RealClick([int]$a.x, [int]$a.y, [bool]$a.right, [int]$a.count, [int]$a.hold); return @{} }
    'rtype' { [Desk]::RealType([string]$a.text, [int]$a.delay); return @{} }
    'rkey' { [Desk]::RealKey([int]$a.vk, [int[]]@($a.modifiers | Where-Object { $null -ne $_ }), [int]$a.hold); return @{} }
    'rscroll' { [Desk]::RealScroll([int]$a.x, [int]$a.y, [int]$a.up, [int]$a.right); return @{} }
    'rmove' { [Desk]::RealMove([int]$a.x, [int]$a.y); return @{} }
    'rclose' { [Desk]::RealClose(); return @{} }
    'sign' { return Sign $a }
    'pip' {
      if ($script:signLoaded) {
        if ($null -ne $a.enabled) {
          [Sign]::ConfigurePip([bool]$a.enabled, [int]$(if ($null -ne $a.width) { $a.width } else { 280 }), [int]$(if ($null -ne $a.height) { $a.height } else { 170 }), [int]$(if ($null -ne $a.opacity) { $a.opacity } else { 92 }), [string]$(if ($null -ne $a.position) { $a.position } else { 'bottom-right' }))
        }
        if ($null -ne $a.image -or $null -ne $a.clickX) {
          [Sign]::PushPipFrame([string]$a.image, ($null -ne $a.clickX -and $null -ne $a.clickY), [float]$(if ($null -ne $a.clickX) { $a.clickX } else { 0 }), [float]$(if ($null -ne $a.clickY) { $a.clickY } else { 0 }))
        }
      }
      return @{}
    }
    'status' { return SignStatus }
    'sheet' { return [Desk]::Sheet([string[]]@($a.files), [string[]]@($a.labels), [string]$a.file, [int]$a.columns, [int]$a.tile) }
    'notifications' { return Notifications }
    'flashes' { return Flashes }
    # Windows' own OCR on a PNG's pixels, and the fresh identity/geometry of one window for stale-state checks.
    'ocr' { return Ocr $a }
    'winstate' { return WinState $a }
    'displays' { return @{ displays = @(Displays) } }
    'registry' { return RegistryRead $a }
    'prockill' { return KillProcess $a }
    'notify' { return Notify $a }
    default { throw "unknown op $op" }
  }
}

while ($null -ne ($line = $reader.ReadLine())) {
  $request = $null
  try {
    $request = $line | ConvertFrom-Json
    $reply = @{ id = $request.id; data = (Run $request.op $request.args) }
  }
  catch {
    # A failed C# static call arrives wrapped: PowerShell raises a MethodInvocationException whose message reads
    # "Exception calling "Uia" with "5" argument(s): "<the sentence the C# side threw>"". The model should see that
    # inner sentence, so only those wrappers are peeled off, innermost last; any other exception keeps its own message.
    $failure = $_.Exception
    for ($peel = 0; $peel -lt 8 -and $null -ne $failure -and $failure -is [System.Management.Automation.MethodInvocationException]; $peel++) {
      $inner = $failure.InnerException
      if ($null -eq $inner -or [string]::IsNullOrEmpty($inner.Message)) { break }
      $failure = $inner
    }
    $reply = @{ id = if ($null -ne $request) { $request.id } else { $null }; error = $failure.Message }
  }
  # The sign's own thread writes its events to the same stream, so a line is written whole under one lock.
  $text = $reply | ConvertTo-Json -Compress -Depth 6
  [System.Threading.Monitor]::Enter($writer)
  try { $writer.WriteLine($text) } finally { [System.Threading.Monitor]::Exit($writer) }
}

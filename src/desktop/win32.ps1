# src/ecosystem/computer/desktop/win32.ps1
# The agent's hands on the user's computer, from Windows itself: no driver to install. One request per stdin line,
# {"id":1,"op":"windows","args":{}}, one reply per stdout line, {"id":1,"data":...} or {"id":1,"error":"..."}.
# Input is posted to the window, never sent through the user's mouse and keyboard, so the pointer and the
# foreground stay theirs. Stdin closing is the only way this process ends.
# With -Pipe it is foreground mode's helper instead: started as administrator, it talks over that pipe (see below).
param([string]$Pipe = '', [string]$Key = '')
$ErrorActionPreference = 'Stop'

Add-Type -ReferencedAssemblies System.Drawing, UIAutomationClient, UIAutomationTypes, WindowsBase -TypeDefinition @'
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

public class DeskWindow { public long hwnd { get; set; } public long owner { get; set; } public uint pid { get; set; } public string exe { get; set; } public string title { get; set; } public bool minimized { get; set; } public int width { get; set; } public int height { get; set; } }
public class DeskShot { public int width { get; set; } public int height { get; set; } public int clientWidth { get; set; } public int clientHeight { get; set; } public string print { get; set; } public int left { get; set; } public int top { get; set; } }

public static class Desk {
  /** Set by the PowerShell side for one input: where the drawn DSH cursor goes, and which window it follows. */
  public static long CursorHwnd;
  public static Action<int,int> CursorSink;
  /** Called with each on-screen point a drag passes through, so the renderer draws the path as it happens (never replayed later). */
  public static Action<int,int> ProgressSink;
  /** Set for one input by the host: when the user stops, it writes this file; the helper then releases and backs out. */
  public static string CancelFile;
  public static bool WasCancelled;
  /** Set when the user stops from the overlay, so a long press/drag in flight lets go at once (the host-facing cancel file covers a different path). */
  public static volatile bool Aborting;
  /**
   * Sets the stop flag from the overlay's Halt. Sign is compiled as its own assembly and cannot name this class, so
   * PowerShell binds Sign.Abort to this method once Sign has compiled; Halt calls it on its own thread, synchronously,
   * so a long press or drag in flight sees Aborting on its next 20 ms poll and lets go.
   */
  public static void MarkAborting() { Aborting = true; }
  /**
   * Whether this input reached the point(s) below, and the physical screen pixels it reached. Whether a point exists is
   * its own flag, never a coordinate value: a monitor left of the primary one gives ClientToScreen a negative X, and -1
   * there is a real place, not "no point".
   */
  public static bool HasAct, HasAct2;
  public static int ActX, ActY, ActX2, ActY2;
  static bool Stopped() {
    if (WasCancelled || Aborting) return true;
    try { if (!string.IsNullOrEmpty(CancelFile) && System.IO.File.Exists(CancelFile)) { WasCancelled = true; return true; } } catch { }
    return false;
  }
  /** Sleeps in short slices so a stop is answered quickly; true when it was stopped. */
  static bool Rest(int ms) { for (int left = ms; left > 0; left -= 20) { if (Stopped()) return true; Thread.Sleep(Math.Min(20, left)); } return Stopped(); }
  public static void ResetAct(string cancelFile) { CancelFile = cancelFile; WasCancelled = false; Aborting = false; HasAct = false; HasAct2 = false; ActX = ActY = ActX2 = ActY2 = 0; }
  public static System.Collections.Generic.Dictionary<string,object> ActReply() {
    var d = new System.Collections.Generic.Dictionary<string,object>();
    d["cancelled"] = WasCancelled || Aborting;
    if (HasAct) { d["sx"] = ActX; d["sy"] = ActY; }
    if (HasAct2) { d["sx2"] = ActX2; d["sy2"] = ActY2; }
    return d;
  }
  /** The window's client area on the physical screen: top-left in screen pixels and size in client pixels. */
  public static int[] RectOf(long hwnd) {
    var top = Live(hwnd); var r = new RECT(); GetClientRect(top, out r);
    var p = new POINT { X = 0, Y = 0 }; ClientToScreen(top, ref p);
    return new int[] { p.X, p.Y, r.R - r.L, r.B - r.T };
  }
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)] struct GUITHREADINFO { public int cbSize, flags; public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret; public RECT rcCaret; }
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  // Asked, not assumed: whether this thread really measures in physical pixels is read back, never inferred from the
  // fact that Aware() was called (it ignores its own return value).
  [DllImport("user32.dll")] static extern IntPtr GetThreadDpiAwarenessContext();
  [DllImport("user32.dll")] static extern int GetAwarenessFromDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  // Every descendant, not only direct children: Chromium nests its renderer surfaces.
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int index);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int attribute, out int value, int size);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  // Windows 10 1607 and later; on an older system the entry point is missing, which DpiOf reports as unknown.
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
  // The same DWM attribute with a rectangle payload (DWMWA_EXTENDED_FRAME_BOUNDS = 9): the frame a person sees.
  [DllImport("dwmapi.dll", EntryPoint = "DwmGetWindowAttribute")] static extern int DwmGetWindowAttributeRect(IntPtr h, int attribute, out RECT value, int size);
  // GA_ROOT = 2: the top-level window a child belongs to, so a candidate's owner is walked, not assumed.
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
  // The wide version: through PostMessageA a Chinese WM_CHAR is read as ANSI bytes and arrives garbled.
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool PostMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
  static bool PostMessage(IntPtr h, uint msg, IntPtr w, IntPtr l) { return PostMessageW(h, msg, w, l); }
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr h, ref POINT p);
  [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr h, POINT p, uint flags);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GUITHREADINFO info);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] static extern bool GetKeyboardState(byte[] state);
  [DllImport("user32.dll")] static extern bool SetKeyboardState(byte[] state);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int command);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, System.Text.StringBuilder s, int n);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int index);
  [DllImport("user32.dll")] static extern uint SendInput(uint count, INPUT[] inputs, int size);
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT mouse; [FieldOffset(0)] public KEYBDINPUT key; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public INPUTUNION u; }

  // Per-monitor aware, so window sizes, screenshots and posted coordinates are all real pixels on a scaled screen.
  static readonly IntPtr PER_MONITOR = new IntPtr(-4);
  public static void Aware() { SetProcessDpiAwarenessContext(PER_MONITOR); SetThreadDpiAwarenessContext(PER_MONITOR); }

  public static long Foreground() { return GetForegroundWindow().ToInt64(); }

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

  static IntPtr Live(long hwnd) {
    var h = new IntPtr(hwnd);
    if (!IsWindow(h)) throw new Exception("window " + hwnd + " is gone");
    return h;
  }

  /**
   * Native geometry, read-only: nothing below activates, focuses, moves, or sends anything, and no rectangle is ever
   * converted between units. Every rectangle is a physical-screen pixel rectangle (the space the input ops report back
   * in) only while this thread is per-monitor DPI aware, which Content() reads back and states; otherwise Windows may
   * virtualize them and the reply says so. A caller that holds device-independent pixels must convert itself, and must
   * not divide by dpi here.
   */
  static Dictionary<string,object> Box(RECT r) {
    var d = new Dictionary<string,object>();
    d["x"] = r.L; d["y"] = r.T; d["width"] = r.R - r.L; d["height"] = r.B - r.T;
    return d;
  }
  /** The outer frame GetWindowRect reports, including the invisible resize border. Null when Windows will not measure. */
  static Dictionary<string,object> FrameBox(IntPtr h) {
    var r = new RECT();
    if (!GetWindowRect(h, out r)) return null;
    return Box(r);
  }
  /** The frame a person sees (DWM extended frame bounds). Null where DWM has no answer, never the outer frame faked. */
  static Dictionary<string,object> SeenBox(IntPtr h) {
    var r = new RECT();
    if (DwmGetWindowAttributeRect(h, 9, out r, Marshal.SizeOf(typeof(RECT))) != 0) return null;
    return Box(r);
  }
  /** A window's client area on the physical screen, through the same RectOf the input path reports. Null if gone. */
  static Dictionary<string,object> ClientBox(IntPtr h) {
    if (!IsWindow(h)) return null;
    var q = RectOf(h.ToInt64());
    var d = new Dictionary<string,object>();
    d["x"] = q[0]; d["y"] = q[1]; d["width"] = q[2]; d["height"] = q[3];
    return d;
  }
  static string TextOf(IntPtr h) { var t = new StringBuilder(512); GetWindowText(h, t, 512); return t.ToString(); }
  static bool Cloaked(IntPtr h) { int c; return DwmGetWindowAttribute(h, 14, out c, 4) == 0 && c != 0; }
  /**
   * How this thread's coordinates are measured right now, as DPI_AWARENESS: 0 unaware, 1 system aware, 2 per-monitor
   * aware, -1 invalid, null when the entry points are missing. Only 2 means a rectangle is a real pixel on a scaled
   * display; 0 and 1 mean Windows may hand back a virtualized rectangle, so a caller may not label it physical.
   */
  static object AwarenessNow() {
    try { return GetAwarenessFromDpiAwarenessContext(GetThreadDpiAwarenessContext()); }
    catch (EntryPointNotFoundException) { return null; }
    catch (DllNotFoundException) { return null; }
  }
  /** Screen DPI, for the audit trail only. Null where Windows cannot say (before 10 1607), never an assumed 96. */
  static object DpiOf(IntPtr h) {
    try { uint d = GetDpiForWindow(h); if (d == 0) return null; return (int)d; }
    catch (EntryPointNotFoundException) { return null; }
    catch (DllNotFoundException) { return null; }
  }

  /** This thread's current awareness context, or Zero where Windows cannot say (before 10 1607). */
  static IntPtr SavedContext() {
    try { return GetThreadDpiAwarenessContext(); }
    catch (EntryPointNotFoundException) { return IntPtr.Zero; }
    catch (DllNotFoundException) { return IntPtr.Zero; }
  }
  /** Put the thread back where it was: a read-only query must not leave a caller's thread measuring differently. */
  static void RestoreContext(IntPtr before) {
    if (before == IntPtr.Zero) return;
    try { SetThreadDpiAwarenessContext(before); }
    catch (EntryPointNotFoundException) { }
    catch (DllNotFoundException) { }
  }

  /**
   * Native geometry for one window (hwnd, reduced to its top-level owner) or for every window of one process (pid).
   * Read-only, and deliberately unfiltered: cloaked, untitled and tool windows are all reported with the flags that tell
   * them apart, because deciding which one a caller means is not this side's call. Both a pid and an hwnd may be given,
   * and then the pid must be the owner's real pid: an ignored argument would silently answer about another window.
   */
  public static Dictionary<string,object> Content(long pid, long hwnd) {
    if (pid < 0) throw new Exception("content: pid must not be negative (" + pid + ")");
    if (hwnd < 0) throw new Exception("content: hwnd must not be negative (" + hwnd + ")");
    // The per-monitor context is what makes a rectangle a real pixel, and it is scoped to this query: the previous
    // thread context is put back before returning or throwing, so a read-only query never leaves the thread measuring
    // differently than the caller left it. (Aware() also sets the process context, which Windows only honours once.)
    var before = SavedContext();
    Aware();
    try { return MeasureContent(pid, hwnd); }
    finally { RestoreContext(before); }
  }

  /** The measurement itself, always made under the context Content() established for this query. */
  static Dictionary<string,object> MeasureContent(long pid, long hwnd) {
    // Aware() ignores what Windows answers, so the unit claim below is read back instead of assumed: 2 is
    // DPI_AWARENESS_PER_MONITOR_AWARE (real pixels on a scaled display). Anything else means Windows may virtualize the
    // rectangles, and then the reply says so instead of labelling them physical.
    var awareness = AwarenessNow();
    var roots = new List<IntPtr>();
    var seen = new HashSet<long>();
    if (hwnd != 0) {
      var h = new IntPtr(hwnd);
      if (!IsWindow(h)) throw new Exception("window " + hwnd + " is gone");
      var root = GetAncestor(h, 2);
      if (root == IntPtr.Zero) root = h;
      uint owner;
      GetWindowThreadProcessId(root, out owner);
      if (pid != 0 && (long)owner != pid) throw new Exception("window " + hwnd + " belongs to pid " + owner + ", not the requested pid " + pid);
      roots.Add(root);
      seen.Add(root.ToInt64());
    } else {
      if (pid <= 0) throw new Exception("content needs a positive pid or hwnd");
      // A pid that names no process is an error; a process with no top-level window is an empty answer, not an error.
      try { Process.GetProcessById((int)pid); }
      catch (ArgumentException) { throw new Exception("no process has pid " + pid); }
      EnumWindows((h, l) => {
        uint owner;
        GetWindowThreadProcessId(h, out owner);
        if ((long)owner == pid && seen.Add(h.ToInt64())) roots.Add(h);
        return true;
      }, IntPtr.Zero);
    }
    var windows = new List<Dictionary<string,object>>();
    var renderer = new List<Dictionary<string,object>>();
    var cut = false;
    foreach (var h in roots) {
      uint owner;
      GetWindowThreadProcessId(h, out owner);
      var w = new Dictionary<string,object>();
      w["hwnd"] = h.ToInt64();
      w["pid"] = owner;
      w["className"] = ClassName(h.ToInt64());
      w["title"] = TextOf(h);
      w["visible"] = IsWindowVisible(h);
      w["minimized"] = IsIconic(h);
      w["cloaked"] = Cloaked(h);
      w["dpi"] = DpiOf(h);
      w["windowRect"] = FrameBox(h);
      w["frameRect"] = SeenBox(h);
      w["clientRect"] = ClientBox(h);
      windows.Add(w);
      // Every descendant, deepest included: a browser's renderer surface is nested, not a direct child of the frame.
      var before = renderer.Count;
      var top = h.ToInt64();
      EnumChildWindows(h, (c, l) => {
        if (renderer.Count - before >= 256) { cut = true; return false; }
        uint child;
        GetWindowThreadProcessId(c, out child);
        var r = new Dictionary<string,object>();
        r["hwnd"] = c.ToInt64();
        r["parent"] = top;
        r["className"] = ClassName(c.ToInt64());
        r["pid"] = child;
        r["visible"] = IsWindowVisible(c);
        r["clientRect"] = ClientBox(c);
        renderer.Add(r);
        return true;
      }, IntPtr.Zero);
    }
    var reply = new Dictionary<string,object>();
    // Null units: the rectangles below are still measured, but they are not proven to be physical pixels, so a caller
    // that converts or compares them must treat the answer as unusable rather than guess a scale.
    reply["units"] = Equals(awareness, 2) ? "physical-screen-pixels" : null;
    reply["dpiAwareness"] = awareness;
    reply["windows"] = windows;
    reply["renderer"] = renderer;
    reply["rendererTruncated"] = cut;
    return reply;
  }

  /**
   * The client area as the window itself draws it, covered or not; a part of it when w > 0. The picture is shrunk to
   * fit `edge` and enlarged at most `grow` times, so a small part can be looked at closely.
   */
  public static DeskShot Shot(long hwnd, string file, int edge, double grow, int x, int y, int w, int h, int markX, int markY) {
    Aware();
    var window = Live(hwnd);
    RECT c;
    GetClientRect(window, out c);
    if (c.R <= 0 || c.B <= 0) throw new Exception("the window has no client area");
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
      return Render(full, file, edge, grow, x, y, w, h, markX, markY, 0, 0);
    }
  }
  /** The whole screen (every monitor), as foreground mode sees it; positions on it are screen positions from left, top. */
  public static DeskShot Screen(string file, int edge, double grow, int x, int y, int w, int h, int markX, int markY) {
    Aware();
    int left = GetSystemMetrics(76), top = GetSystemMetrics(77), width = GetSystemMetrics(78), height = GetSystemMetrics(79);
    using (var full = new Bitmap(width, height, PixelFormat.Format32bppArgb)) {
      using (var g = Graphics.FromImage(full)) g.CopyFromScreen(left, top, 0, 0, full.Size);
      return Render(full, file, edge, grow, x, y, w, h, markX, markY, left, top);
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
  static DeskShot Render(Bitmap full, string file, int edge, double grow, int x, int y, int w, int h, int markX, int markY, int left, int top) {
    var whole = new Rectangle(0, 0, full.Width, full.Height);
    var part = w > 0 ? Rectangle.Intersect(new Rectangle(x, y, w, h), whole) : whole;
    if (part.Width <= 0 || part.Height <= 0) throw new Exception("the region is outside the picture");
    double k = Math.Min(grow, (double)edge / Math.Max(part.Width, part.Height));
    int ow = Math.Max(1, (int)Math.Round(part.Width * k)), oh = Math.Max(1, (int)Math.Round(part.Height * k));
    using (var picture = new Bitmap(ow, oh)) {
      using (var g = Graphics.FromImage(picture)) {
        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
        g.DrawImage(full, new Rectangle(0, 0, ow, oh), part, GraphicsUnit.Pixel);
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
    if (Stopped()) return;
    Aware();
    var top = Live(hwnd);
    var screen = new POINT { X = x, Y = y };
    ClientToScreen(top, ref screen);
    ActX = screen.X; ActY = screen.Y; HasAct = true;
    if (CursorSink != null) CursorSink(screen.X, screen.Y);
    var point = new POINT { X = x, Y = y };
    var target = Under(top, ref point);
    var at = Pack(point.X, point.Y);
    uint down = right ? 0x204u : 0x201u, up = right ? 0x205u : 0x202u, twice = right ? 0x206u : 0x203u;
    var button = new IntPtr(right ? 2 : 1);
    PostMessage(target, 0x200, IntPtr.Zero, at);
    // A long press is one press, held: the button stays down until the time is up (or the user stops).
    if (hold > 0) { PostMessage(target, down, button, at); Rest(hold); PostMessage(target, up, IntPtr.Zero, at); return; }
    for (int i = 0; i < count; i++) { if (Stopped()) break; PostMessage(target, i == 1 ? twice : down, button, at); PostMessage(target, up, IntPtr.Zero, at); }
    // The target handles the messages a moment later; give it that moment before the next step reads the window.
    Rest(40);
  }

  /** Moves the pointer with no button pressed: a program sees the pointer over it, and nothing is clicked. */
  public static void Move(long hwnd, int x, int y) {
    if (Stopped()) return;
    Aware();
    var top = Live(hwnd);
    var screen = new POINT { X = x, Y = y };
    ClientToScreen(top, ref screen);
    ActX = screen.X; ActY = screen.Y; HasAct = true;
    if (CursorSink != null) CursorSink(screen.X, screen.Y);
    var point = new POINT { X = x, Y = y };
    var target = Under(top, ref point);
    PostMessage(target, 0x200, IntPtr.Zero, Pack(point.X, point.Y));
    Rest(30);
  }

  /** Asks the window to close the way its own X button does, so the program can still ask about unsaved work. */
  public static void Close(long hwnd) {
    var target = Live(hwnd);
    PostMessage(target, 0x10, IntPtr.Zero, IntPtr.Zero);
    Thread.Sleep(120);
  }

  /** Steps a drag takes between its two ends: enough that programs see the pointer travel, not jump. */
  const int DragSteps = 20;
  /**
   * Presses at one point, holds there as long as asked (a long press that starts the drag), moves to the other and lets
   * go; the button stays down throughout, as each move says. Both ends are in the window's own pixels.
   *
   * A stop in the middle lets go where the pointer really is: the last move it posted, or the start if it never moved.
   * Letting go at the far end would hand the window a point the drag never reached. Whether the window then treats that
   * as a drop there, and where, is the window's own doing and is not claimed here.
   */
  public static void Drag(long hwnd, int x, int y, int x2, int y2, bool right, int hold) {
    if (Stopped()) return;
    Aware();
    var top = Live(hwnd);
    var point = new POINT { X = x, Y = y };
    var target = Under(top, ref point);
    var screen = new POINT { X = x, Y = y };
    ClientToScreen(top, ref screen);
    if (CursorSink != null) CursorSink(screen.X, screen.Y);
    int dx = x2 - x, dy = y2 - y;
    ActX = screen.X; ActY = screen.Y; HasAct = true;
    ActX2 = screen.X; ActY2 = screen.Y; HasAct2 = true;
    uint down = right ? 0x204u : 0x201u, up = right ? 0x205u : 0x202u;
    var button = new IntPtr(right ? 2 : 1);
    // Where the button is right now, in the window's pixels: the start until a move is posted. The release and the
    // reported far end both name this point, so a drag cut short never claims the end it did not reach.
    int atX = point.X, atY = point.Y;
    PostMessage(target, 0x200, IntPtr.Zero, Pack(point.X, point.Y));
    PostMessage(target, down, button, Pack(point.X, point.Y));
    bool cut = Rest(hold > 0 ? hold : 80);
    for (int i = 1; i <= DragSteps && !cut; i++) {
      atX = point.X + dx * i / DragSteps; atY = point.Y + dy * i / DragSteps;
      PostMessage(target, 0x200, button, Pack(atX, atY));
      ActX2 = screen.X + dx * i / DragSteps; ActY2 = screen.Y + dy * i / DragSteps;
      if (CursorSink != null) CursorSink(ActX2, ActY2);
      if (ProgressSink != null) ProgressSink(ActX2, ActY2);
      cut = Rest(20);
    }
    PostMessage(target, up, IntPtr.Zero, Pack(atX, atY));
  }

  public static void Scroll(long hwnd, int x, int y, int notchesUp, int notchesRight) {
    if (Stopped()) return;
    Aware();
    var top = Live(hwnd);
    var point = new POINT { X = x, Y = y };
    var target = Under(top, ref point);
    var screen = new POINT { X = x, Y = y };
    ClientToScreen(top, ref screen);
    ActX = screen.X; ActY = screen.Y; HasAct = true;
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

  /**
   * Whether this window is one that takes characters: an Edit, or any RichEdit (RichEditD2DPT, RICHEDIT50W).
   * Matched on the class name alone, never on what the window says about itself.
   */
  static bool IsTextControl(IntPtr h) {
    var name = ClassName(h.ToInt64());
    if (name.Equals("Edit", StringComparison.OrdinalIgnoreCase)) return true;
    return name.IndexOf("RichEdit", StringComparison.OrdinalIgnoreCase) >= 0;
  }

  /**
   * Where a character posted to this window should land. The thread's own focus wins, because it is what the window
   * itself would send the character to; with no focus (a window that was never activated) the window or its first
   * visible text control takes it, and when there is none the caller is told nothing can receive it. Nothing here
   * activates the window, moves the focus or touches the user's foreground: the character is only posted.
   */
  static IntPtr TypingTarget(IntPtr top) {
    uint pid;
    var thread = GetWindowThreadProcessId(top, out pid);
    var info = new GUITHREADINFO();
    info.cbSize = Marshal.SizeOf(info);
    if (GetGUIThreadInfo(thread, ref info) && info.hwndFocus != IntPtr.Zero) return info.hwndFocus;
    if (IsTextControl(top)) return top;
    IntPtr found = IntPtr.Zero;
    EnumChildWindows(top, (c, l) => {
      if (!IsWindowVisible(c)) return true;
      if (!IsTextControl(c)) return true;
      found = c;
      return false;
    }, IntPtr.Zero);
    if (found == IntPtr.Zero) throw new InvalidOperationException("\u7A97\u53E3\u5728\u540E\u53F0\u6CA1\u6709\u53EF\u63A5\u6536\u5B57\u7B26\u7684\u63A7\u4EF6\uFF0C\u8FD9\u4E00\u6B65\u6CA1\u6709\u8F93\u5165\u3002");
    return found;
  }

  public static void Type(long hwnd, string text) { Type(hwnd, text, 45); }
  /** delay > 0 streams the characters one at a time; 0 posts them all at once. */
  public static void Type(long hwnd, string text, int delay) {
    if (Stopped()) return;
    // The target is chosen once, before the first character: the window's focus, else its own text control, else its
    // first visible one. A window with none of them is refused here rather than quietly sending keys nowhere.
    var to = TypingTarget(Live(hwnd));
    foreach (char c in text) { if (Stopped()) break; PostMessage(to, 0x102, new IntPtr(c), new IntPtr(1)); if (delay > 0) Rest(delay); }
    // Characters are posted, not typed; let the control take them before a click reads its text.
    Rest(60);
  }

  static int Left(int modifier) { return modifier == 0x11 ? 0xA2 : modifier == 0x10 ? 0xA0 : 0xA4; }
  static bool Extended(int vk) { return (vk >= 0x21 && vk <= 0x28) || vk == 0x2D || vk == 0x2E; }
  static IntPtr KeyBits(int vk, bool up) {
    long bits = 1 | ((long)MapVirtualKey((uint)vk, 0) << 16);
    if (Extended(vk)) bits |= 1L << 24;
    if (up) bits |= 0xC0000000L;
    return new IntPtr(bits);
  }

  /**
   * Posted key messages do not change the keyboard state a program reads for Ctrl, Shift and Alt, so for a
   * combination that window's input state is shared for a moment and the modifiers set in it, then put back.
   */
  public static void Key(long hwnd, int vk, int[] modifiers, int hold) {
    if (Stopped()) return;
    uint thread;
    var to = Focused(Live(hwnd), out thread);
    uint me = GetCurrentThreadId();
    bool shared = modifiers.Length > 0 && AttachThreadInput(me, thread, true);
    var saved = new byte[256];
    bool alt = Array.IndexOf(modifiers, 0x12) >= 0;
    uint down = alt ? 0x104u : 0x100u, up = alt ? 0x105u : 0x101u;
    try {
      if (shared) {
        GetKeyboardState(saved);
        var state = (byte[])saved.Clone();
        // Qt and others ask for the left key (VK_LCONTROL), not only the generic one.
        foreach (var m in modifiers) { state[m] |= 0x80; state[Left(m)] |= 0x80; }
        SetKeyboardState(state);
      }
      foreach (var m in modifiers) PostMessage(to, m == 0x12 ? 0x104u : 0x100u, new IntPtr(m), KeyBits(m, false));
      PostMessage(to, down, new IntPtr(vk), KeyBits(vk, false));
      if (hold > 0) Rest(hold);
      PostMessage(to, up, new IntPtr(vk), KeyBits(vk, true));
      for (int i = modifiers.Length - 1; i >= 0; i--) PostMessage(to, modifiers[i] == 0x12 ? 0x105u : 0x101u, new IntPtr(modifiers[i]), KeyBits(modifiers[i], true));
      // The program reads the state when it takes the messages, which is a moment later.
      if (shared) Thread.Sleep(200);
    } finally {
      if (shared) { SetKeyboardState(saved); AttachThreadInput(me, thread, false); }
    }
  }

  /** A minimized window back to its place, without activating it: the user keeps the focus. */
  public static bool Restore(long hwnd) {
    var window = Live(hwnd);
    ShowWindow(window, 4);
    Thread.Sleep(300);
    return !IsIconic(window);
  }

  /** Gives the foreground back to `hwnd`; only the thread that has it may hand it over, so its input is joined first. */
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
    if (Stopped()) return;
    Aware();
    ActX = x; ActY = y; HasAct = true;
    MouseAt(x, y); Thread.Sleep(60);
    if (hold > 0) { MouseButton(right ? 0x0008u : 0x0002u); Rest(hold); MouseButton(right ? 0x0010u : 0x0004u); return; }
    for (int i = 0; i < Math.Max(1, count); i++) { if (Stopped()) break; MouseButton(right ? 0x0008u : 0x0002u); Rest(40); MouseButton(right ? 0x0010u : 0x0004u); Rest(60); }
  }
  /** The same drag with the user's real pointer; both ends are screen pixels. */
  public static void RealDrag(int x, int y, int x2, int y2, bool right, int hold) {
    if (Stopped()) return;
    Aware();
    ActX = x; ActY = y; HasAct = true; ActX2 = x2; ActY2 = y2; HasAct2 = true;
    MouseAt(x, y); Thread.Sleep(60);
    MouseButton(right ? 0x0008u : 0x0002u);
    bool cut = Rest(hold > 0 ? hold : 80);
    for (int i = 1; i <= DragSteps && !cut; i++) { MouseAt(x + (x2 - x) * i / DragSteps, y + (y2 - y) * i / DragSteps); if (ProgressSink != null) ProgressSink(x + (x2 - x) * i / DragSteps, y + (y2 - y) * i / DragSteps); cut = Rest(20); }
    Rest(40);
    MouseButton(right ? 0x0010u : 0x0004u);
  }
  /** Types as characters, not keys, so any language goes in as written; a line break is the Enter key. */
  public static void RealMove(int x, int y) { if (Stopped()) return; Aware(); ActX = x; ActY = y; HasAct = true; MouseAt(x, y); Rest(30); }
  public static void RealClose() { RealKey(0x73, new int[] { 0x12 }, 60); Thread.Sleep(120); }
  public static void RealType(string text) { RealType(text, 8); }
  public static void RealType(string text, int delay) {
    if (Stopped()) return;
    foreach (var ch in text) {
      if (Stopped()) break;
      if (ch == '\r') continue;
      if (ch == '\n') { RealKey(0x0D, new int[0], 0); continue; }
      KeyEvent(0, ch, 0x0004); KeyEvent(0, ch, 0x0004 | 0x0002); if (delay > 0) Rest(delay);
    }
  }
  /** A key with its scan code too: games read the keyboard by scan code. */
  public static void RealKey(int vk, int[] modifiers, int hold) {
    if (Stopped()) return;
    foreach (var m in modifiers) KeyEvent((ushort)m, (ushort)MapVirtualKey((uint)m, 0), 0);
    KeyEvent((ushort)vk, (ushort)MapVirtualKey((uint)vk, 0), 0); Rest(hold > 0 ? hold : 60);
    KeyEvent((ushort)vk, (ushort)MapVirtualKey((uint)vk, 0), 0x0002);
    for (int i = modifiers.Length - 1; i >= 0; i--) KeyEvent((ushort)modifiers[i], (ushort)MapVirtualKey((uint)modifiers[i], 0), 0x0002);
  }
  public static void RealScroll(int x, int y, int up, int right) {
    if (Stopped()) return;
    Aware();
    ActX = x; ActY = y; HasAct = true;
    MouseAt(x, y); Rest(60);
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
}

/**
 * Which browser process really runs on a given profile directory, decided from the process's own command line.
 * Read-only and side-effect free: nothing here starts, stops, activates or types into a browser. The profile path is the
 * one this side launched the browser with (--user-data-dir), so a switch value is compared to it exactly after path
 * normalization, never by substring: C:\a\b2 must not match C:\a\b.
 */
public static class Profile {
  const string DataDir = "--user-data-dir";
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr CommandLineToArgvW(string line, out int count);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr mem);

  /** The arguments Windows itself splits a command line into, or null when it cannot split it. */
  public static string[] Args(string line) {
    if (string.IsNullOrEmpty(line)) return null;
    int n = 0;
    IntPtr p = CommandLineToArgvW(line, out n);
    if (p == IntPtr.Zero || n <= 0) return null;
    try {
      var argv = new string[n];
      for (int i = 0; i < n; i++) {
        IntPtr at = Marshal.ReadIntPtr(p, i * IntPtr.Size);
        argv[i] = at == IntPtr.Zero ? null : Marshal.PtrToStringUni(at);
      }
      return argv;
    } finally { LocalFree(p); }
  }

  /**
   * True only for a drive-absolute (C:\...) or UNC (\\server\share\...) path. C:foo, \foo, relative\x, %ENV%\x
   * and the \\?\ and \\.\ device namespaces are not ones: completing any of them from the current directory would
   * invent a match.
   */
  public static bool Qualified(string raw) {
    if (string.IsNullOrEmpty(raw)) return false;
    if (raw.IndexOf('\0') >= 0 || raw.IndexOf('%') >= 0) return false;
    if (raw.Length >= 3 && char.IsLetter(raw[0]) && raw[1] == ':' && (raw[2] == '\\' || raw[2] == '/')) return true;
    if (raw.Length >= 2 && (raw[0] == '\\' || raw[0] == '/') && (raw[1] == '\\' || raw[1] == '/')) {
      var rest = raw.Substring(2).Split(new char[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
      if (rest.Length < 2) return false;
      if (rest[0] == "?" || rest[0] == ".") return false;
      return true;
    }
    return false;
  }

  /**
   * The path a switch value names, normalized for comparison: separators unified, '.' and '..' resolved, trailing
   * separator dropped (a root keeps it). Null when the value is not a fully-qualified path at all.
   */
  public static string Path(string raw) {
    if (!Qualified(raw)) return null;
    string full;
    try { full = System.IO.Path.GetFullPath(raw); }
    catch (ArgumentException) { return null; }
    catch (NotSupportedException) { return null; }
    catch (System.IO.PathTooLongException) { return null; }
    while (full.Length > 3 && full.EndsWith("\\")) full = full.Substring(0, full.Length - 1);
    return full;
  }

  static bool Browser(string name) {
    return string.Equals(name, "msedge.exe", StringComparison.OrdinalIgnoreCase) || string.Equals(name, "chrome.exe", StringComparison.OrdinalIgnoreCase);
  }

  /**
   * One candidate's verdict: verdict is match, mismatch or unknown, and reason is a stable code. Nothing in the reply
   * repeats a command line or another profile's path. A form this side cannot read with certainty (a bare switch, a
   * single-dash one, two different values) is unknown, never a guessed match or a guessed non-match.
   */
  public static Dictionary<string,object> Verdict(long pid, string name, string exe, string commandLine, string expected) {
    var d = new Dictionary<string,object>();
    d["pid"] = pid;
    string verdict = "unknown", reason;
    string want = Path(expected);
    if (pid <= 0) { reason = "pid-invalid"; }
    else if (!Browser(name)) { reason = "not-a-browser-process"; }
    else if (!string.IsNullOrEmpty(exe) && !Browser(System.IO.Path.GetFileName(exe))) { reason = "exe-mismatch"; }
    else if (want == null) { reason = "expected-not-absolute"; }
    else {
      string[] argv = Args(commandLine);
      if (argv == null) { reason = "command-line-unreadable"; }
      else {
        var values = new List<string>();
        bool bare = false, single = false;
        for (int i = 0; i < argv.Length; i++) {
          string t = argv[i];
          if (t == null) continue;
          if (t.StartsWith(DataDir + "=", StringComparison.OrdinalIgnoreCase)) values.Add(t.Substring(DataDir.Length + 1));
          else if (string.Equals(t, DataDir, StringComparison.OrdinalIgnoreCase)) bare = true;
          // Exactly one leading dash: --user-data-dirX is neither form this side claims to know.
          else if (t.Length > 1 && t[0] == '-' && t[1] != '-' && t.StartsWith(DataDir.Substring(1), StringComparison.OrdinalIgnoreCase)) single = true;
        }
        string key = null;
        bool conflict = false, empty = false, notAbsolute = false;
        for (int i = 0; i < values.Count; i++) {
          if (string.IsNullOrWhiteSpace(values[i])) { empty = true; continue; }
          string p = Path(values[i]);
          if (p == null) { notAbsolute = true; continue; }
          if (key == null) key = p;
          else if (!string.Equals(key, p, StringComparison.OrdinalIgnoreCase)) conflict = true;
        }
        if (conflict) { reason = "switch-conflict"; }
        else if (bare) { reason = "switch-without-value"; }
        else if (single) { reason = "switch-single-dash"; }
        else if (values.Count == 0) { verdict = "mismatch"; reason = "switch-absent"; }
        else if (empty) { reason = "value-empty"; }
        else if (notAbsolute) { reason = "value-not-absolute"; }
        else if (string.Equals(key, want, StringComparison.OrdinalIgnoreCase)) { verdict = "match"; reason = "value-equal"; }
        else { verdict = "mismatch"; reason = "value-differs"; }
      }
    }
    d["verdict"] = verdict;
    d["reason"] = reason;
    return d;
  }
}
'@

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
function Await($operation, $type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($operation))
  if (-not $task.Wait(15000)) { throw 'the notification listener did not answer' }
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
  /** Bound by PowerShell, after this type compiles, to Desk.MarkAborting: Halt calls it to stop the input in flight. */
  public static Action Abort;
  static readonly Color Blue = Color.FromArgb(64, 140, 255);
  static readonly ManualResetEvent ready = new ManualResetEvent(false);
  static Layer capsule, glow, pointer;
  static System.Windows.Forms.Timer follow, fade, breathe, pointerFade;
  static HookProc hook;
  static IntPtr target = IntPtr.Zero;
  static bool active;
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
    h["cursorVisible"] = pointerVisible;
    var cursor = new Hashtable();
    cursor["x"] = pointerBounds.X; cursor["y"] = pointerBounds.Y; cursor["width"] = pointerBounds.Width; cursor["height"] = pointerBounds.Height;
    h["cursorBounds"] = cursor;
    return h;
  }

  public static void Emit(string line) { var o = Out; if (o == null) return; lock (o) { o.WriteLine(line); o.Flush(); } }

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
    int needed = pad + dot + gap + (int)Math.Ceiling(nameSize.Width) + (active ? S(12) + (int)Math.Ceiling(hintSize.Width) + S(14) + buttonWidth - S(6) : pad - S(6)) + S(6) + (active ? S(5) : 0);
    int inner = styleWidth > 0 ? (int)Math.Round(styleWidth * scale) : needed;
    int width = inner + shadow * 2, total = height + shadow * 2;
    // A pinned width leaves the button on the right; the alignment only moves the dot and the words.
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
      float cx = body.X + pad + dot / 2f + shift, cy = body.Y + height / 2f;
      if (active) {
        // A slow breath around the dot: something is happening, without anything flashing.
        double b = (Math.Sin(phase) + 1) / 2; float halo = dot / 2f + H(2) + (float)(b * H(4));
        using (var ring = new SolidBrush(Color.FromArgb((int)(70 * (1 - b) + 20), styleDot))) g.FillEllipse(ring, cx - halo, cy - halo, halo * 2, halo * 2);
      }
      using (var core = new SolidBrush(active ? styleDot : Color.FromArgb(150, 155, 165))) g.FillEllipse(core, cx - dot / 2f, cy - dot / 2f, dot, dot);
      float x = body.X + pad + dot + gap + shift;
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
    Action stop = Abort;
    if (stop != null) stop();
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
      capsule.MouseUp += delegate(object sender, MouseEventArgs e) { if (e.Button == MouseButtons.Left && button.Contains(e.Location)) Halt(); };
      glow = new Layer { Through = true, FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual, ShowInTaskbar = false };
      pointer = new Layer { Through = true, FormBorderStyle = FormBorderStyle.None, StartPosition = FormStartPosition.Manual, ShowInTaskbar = false };
      var made = capsule.Handle; made = glow.Handle; made = pointer.Handle;
      // WDA_EXCLUDEFROMCAPTURE: the agent's screenshots of the screen do not show the sign over what the agent is looking at.
      captureExcluded = SetWindowDisplayAffinity(capsule.Handle, 0x11); SetWindowDisplayAffinity(glow.Handle, 0x11); SetWindowDisplayAffinity(pointer.Handle, 0x11);
      follow = new System.Windows.Forms.Timer { Interval = 150 };
      follow.Tick += delegate { try { Follow(); } catch { } };
      breathe = new System.Windows.Forms.Timer { Interval = 50 };
      breathe.Tick += delegate { if (!active) return; phase += 0.12; try { DrawCapsule(); } catch { } };
      fade = new System.Windows.Forms.Timer { Interval = 2500 };
      fade.Tick += delegate { fade.Stop(); if (!active) { capsule.Hide(); follow.Stop(); breathe.Stop(); } };
      pointerFade = new System.Windows.Forms.Timer { Interval = 5000 };
      pointerFade.Tick += delegate { pointerFade.Stop(); HidePointer(); };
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

  public static void Show(long hwnd, string who, string help, string stop, string stopped, string styleJson) {
    OnUi(delegate {
      fade.Stop();
      var next = new IntPtr(hwnd);
      if (next != target) { glow.Hide(); glowAt = Rectangle.Empty; target = next; }
      if (next != pointerTarget) { if (pointerVisible) HidePointer(); pointerTarget = next; }
      if (pointerVisible) { pointerFade.Stop(); pointerFade.Start(); }
      // Set every time: the elevated helper's first sign is on the whole screen, which is no change from where it starts.
      glow.TopMost = target == IntPtr.Zero;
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
  public static void Hide() {
    if (capsule == null) return;
    OnUi(delegate { if (!active) return; active = false; FollowPointer(); HidePointer(); Follow(); capsule.Hide(); follow.Stop(); breathe.Stop(); });
  }
}
'@
    [Sign]::Out = $writer
    # A drag streams the points it passes through, for both the background and the real-pointer helper.
    [Desk]::ProgressSink = [Action[int,int]]{ param($x, $y) [Sign]::Emit('{"event":"progress","sx":' + [int]$x + ',"sy":' + [int]$y + '}') }
    # Sign compiles as its own assembly and cannot name Desk.Aborting, so bind its Halt to Desk's flag through a pure CLR
    # delegate over a compiled static method (never a PowerShell script block, which would cross into this runspace on
    # the UI thread). A missing method throws here, while the sign loads, rather than a stop later failing to cancel.
    $markAborting = ([Desk]).GetMethod('MarkAborting')
    if ($null -eq $markAborting) { throw 'the sign cannot bind its stop to Desk.MarkAborting' }
    [Sign]::Abort = [Action][System.Delegate]::CreateDelegate([Action], $markAborting)
    $script:signLoaded = $true
  }
  if ($a.show) {
    # The banner contract arrives as an object; it is handed to the C# as one compact line.
    $styleJson = $null
    if ($null -ne $a.style) {
      if ($a.style -is [string]) { $styleJson = [string]$a.style }
      else { $styleJson = ConvertTo-Json -InputObject $a.style -Compress -Depth 8 }
    }
    [Sign]::Show([long]$a.hwnd, [string]$a.text, [string]$a.hint, [string]$a.stop, [string]$a.stopped, $styleJson)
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

function UseCursor([long]$hwnd) {
  if (-not $script:signLoaded) { Sign @{ show = $false } | Out-Null }
  [Desk]::CursorHwnd = $hwnd
  [Desk]::CursorSink = [Action[int,int]]{ param($x, $y) [Sign]::Cursor([Desk]::CursorHwnd, [int]$x, [int]$y) }
  [Desk]::ProgressSink = [Action[int,int]]{ param($x, $y) [Sign]::Emit('{"event":"progress","sx":' + [int]$x + ',"sy":' + [int]$y + '}') }
}

# Read-only: which of these browser process ids really run on the profile directory this side launched with. Nothing is
# started, stopped, activated or typed into, and no command line is ever echoed back: each candidate gets a verdict, and a
# candidate this side cannot read with certainty is unknown rather than a guessed match or a guessed non-match.
function BrowserProfile($expected, $pids) {
  $want = [string]$expected
  if ([string]::IsNullOrWhiteSpace($want)) { throw 'browserProfile: give the profile directory the browser was launched with' }
  if (-not [Profile]::Qualified($want)) { throw 'browserProfile: expected must be a fully-qualified path (C:\... or \\server\share\...); a drive-relative, rooted-without-drive, relative, %ENV% or device-namespace path is refused rather than completed from the current directory' }
  $list = [System.Collections.Generic.List[long]]::new()
  foreach ($p in @($pids)) {
    [long]$n = 0
    if (-not [long]::TryParse([string]$p, [ref]$n)) { throw 'browserProfile: every pid must be an integer' }
    if ($n -le 0) { throw 'browserProfile: every pid must be positive' }
    if (-not $list.Contains($n)) { $list.Add($n) }
  }
  if ($list.Count -eq 0) { throw 'browserProfile: give at least one browser pid from the same SystemInfo.getProcessInfo' }
  if ($list.Count -gt 8) { throw 'browserProfile: at most 8 browser pids per query, got ' + $list.Count }

  # Only the pids asked about are read: this must not walk every browser's command line on the machine.
  $rows = @()
  $queryFailed = $false
  try {
    $filter = (($list | ForEach-Object { 'ProcessId = ' + $_ }) -join ' or ')
    $rows = @(Get-CimInstance Win32_Process -Filter $filter -ErrorAction Stop)
  } catch { $queryFailed = $true; $rows = @() }

  $matched = [System.Collections.Generic.List[long]]::new()
  $unmatched = [System.Collections.Generic.List[long]]::new()
  $unknown = [System.Collections.Generic.List[object]]::new()
  $evidence = [System.Collections.Generic.List[string]]::new()
  $seen = @{}
  $unexpected = $false
  foreach ($row in $rows) {
    [long]$id = [long]$row.ProcessId
    if (-not $list.Contains($id)) { $unexpected = $true; continue }
    $seen[$id] = $true
    $v = [Profile]::Verdict($id, [string]$row.Name, [string]$row.ExecutablePath, [string]$row.CommandLine, $want)
    $verdict = [string]$v['verdict']
    $why = [string]$v['reason']
    if ($verdict -eq 'match') {
      $matched.Add($id)
      $evidence.Add('pid ' + $id + ': its own command line names this profile (' + $why + ')')
    } elseif ($verdict -eq 'mismatch') {
      $unmatched.Add($id)
      $evidence.Add('pid ' + $id + ': its own command line does not name this profile (' + $why + ')')
    } else {
      $unknown.Add(@{ pid = $id; reason = $why })
      $evidence.Add('pid ' + $id + ': cannot be decided (' + $why + ')')
    }
  }
  # A pid the list did not return is unknown, never "it is not mine": a list that could not be read and a pid that no
  # longer exists look the same from here, and only one of them is a fact about the browser.
  if ($queryFailed) { $evidence.Add('the process list could not be read, so no pid could be decided') }
  foreach ($id in $list) {
    if (-not $seen.ContainsKey($id)) {
      $unknownWhy = 'no-such-process'
      if ($queryFailed) { $unknownWhy = 'process-list-unreadable' }
      $unknown.Add(@{ pid = $id; reason = $unknownWhy })
      if (-not $queryFailed) { $evidence.Add('pid ' + $id + ': no such process') }
    }
  }

  $complete = (-not $queryFailed) -and (-not $unexpected) -and $unknown.Count -eq 0 -and $seen.Count -gt 0
  $status = 'unknown'
  if ($matched.Count -gt 0) { $status = 'matched' } elseif ($complete) { $status = 'mismatch' }
  $why = $null
  if ($queryFailed) { $why = 'process-list-unreadable' }
  elseif ($unexpected) { $why = 'process-list-unexpected' }
  elseif ($seen.Count -eq 0) { $why = 'no-candidates' }
  elseif ($unknown.Count -gt 0) { $why = 'candidate-unreadable' }

  return @{
    status = $status
    complete = $complete
    incompleteReason = $why
    expected = [Profile]::Path($want)
    candidates = $seen.Count
    matched = $matched
    unmatched = $unmatched
    unknown = $unknown
    evidence = $evidence
  }
}

# Read-only: the process itself and every descendant, so a launch that hands its window to a child process is still
# recognised as that launch. One snapshot; at most 8 levels and 128 pids; the root is always included. A tree that
# cannot be read says only the root rather than guessing a wider set.
function ProcessTree($rootPid) {
  [long]$root = 0
  if (-not [long]::TryParse([string]$rootPid, [ref]$root)) { throw 'tree: pid must be an integer' }
  if ($root -le 0) { throw 'tree: pid must be positive' }
  $ids = [System.Collections.Generic.List[long]]::new()
  $ids.Add($root)
  $rows = @()
  try { $rows = @(Get-CimInstance Win32_Process -Property ProcessId, ParentProcessId -ErrorAction Stop) }
  catch { return @{ pids = @($root) } }
  $byParent = @{}
  foreach ($row in $rows) {
    [long]$child = 0
    [long]$parent = 0
    if (-not [long]::TryParse([string]$row.ProcessId, [ref]$child)) { continue }
    if (-not [long]::TryParse([string]$row.ParentProcessId, [ref]$parent)) { continue }
    if ($child -le 0 -or $parent -le 0) { continue }
    $key = [string]$parent
    if (-not $byParent.ContainsKey($key)) { $byParent[$key] = [System.Collections.Generic.List[long]]::new() }
    if (-not $byParent[$key].Contains($child)) { $byParent[$key].Add($child) }
  }
  $seen = @{}
  $seen[[string]$root] = $true
  $frontier = [System.Collections.Generic.List[long]]::new()
  $frontier.Add($root)
  for ($depth = 1; $depth -le 8; $depth++) {
    $next = [System.Collections.Generic.List[long]]::new()
    foreach ($parentPid in $frontier) {
      $key = [string]$parentPid
      if (-not $byParent.ContainsKey($key)) { continue }
      foreach ($child in $byParent[$key]) {
        $seenKey = [string]$child
        if ($seen.ContainsKey($seenKey)) { continue }
        if ($ids.Count -ge 128) { break }
        $seen[$seenKey] = $true
        $ids.Add($child)
        $next.Add($child)
      }
      if ($ids.Count -ge 128) { break }
    }
    if ($ids.Count -ge 128 -or $next.Count -eq 0) { break }
    $frontier = $next
  }
  return @{ pids = @($ids) }
}

function Run($op, $a) {
  # One input at a time: remember where a stop would be signalled and forget the last action's coordinates.
  [Desk]::ResetAct([string]$(if ($a) { $a.cancelFile } else { '' }))
  switch ($op) {
    'windows' { return @{ windows = @([Desk]::Windows()); foreground = [Desk]::Foreground() } }
    'apps' { return @{ apps = @(Get-StartApps | ForEach-Object { @{ name = $_.Name; appId = $_.AppID } }) } }
    'tree' { return (ProcessTree $a.pid) }
    'launch' {
      if ($a.path) {
        $start = @{ FilePath = [string]$a.path }
        if ($a.args) { $start.ArgumentList = @([string]$a.args) }
        $p = Start-Process @start -PassThru
        return @{ pid = [int]$(if ($p) { $p.Id } else { 0 }) }
      }
      $p = Start-Process "shell:AppsFolder\$($a.appId)" -PassThru
      return @{ pid = [int]$(if ($p) { $p.Id } else { 0 }) }
    }
    # ShellExecute: the browser fetches the page itself; no synthetic keys into Chromium.
    'url' { Start-Process -FilePath ([string]$a.url); return @{} }
    'shot' { return [Desk]::Shot([long]$a.hwnd, [string]$a.file, [int]$a.edge, [double]$a.grow, [int]$a.x, [int]$a.y, [int]$a.w, [int]$a.h, [int]$a.markX, [int]$a.markY) }
    'click' { UseCursor([long]$a.hwnd); [Desk]::Click([long]$a.hwnd, [int]$a.x, [int]$a.y, [bool]$a.right, [int]$a.count, [int]$a.hold); return [Desk]::ActReply() }
    'scroll' { UseCursor([long]$a.hwnd); [Desk]::Scroll([long]$a.hwnd, [int]$a.x, [int]$a.y, [int]$a.up, [int]$a.right); return [Desk]::ActReply() }
    'move' { UseCursor([long]$a.hwnd); [Desk]::Move([long]$a.hwnd, [int]$a.x, [int]$a.y); return [Desk]::ActReply() }
    'close' { [Desk]::Close([long]$a.hwnd); return [Desk]::ActReply() }
    'class' { return @{ className = [Desk]::ClassName([long]$a.hwnd) } }
    'rect' { $q = [Desk]::RectOf([long]$a.hwnd); return @{ x = $q[0]; y = $q[1]; width = $q[2]; height = $q[3] } }
    # Read-only geometry for a window (hwnd) or a process's windows (pid). Both may be given and must then agree.
    'content' {
      [long]$wantPid = 0
      [long]$wantHwnd = 0
      if ($null -ne $a.pid) {
        if (-not [long]::TryParse([string]$a.pid, [ref]$wantPid) -or $wantPid -lt 0) { throw 'content: pid must be a non-negative integer' }
      }
      if ($null -ne $a.hwnd) {
        if (-not [long]::TryParse([string]$a.hwnd, [ref]$wantHwnd) -or $wantHwnd -lt 0) { throw 'content: hwnd must be a non-negative integer' }
      }
      if ($wantPid -le 0 -and $wantHwnd -le 0) { throw 'content: give a positive pid, a positive hwnd, or both' }
      return [Desk]::Content($wantPid, $wantHwnd)
    }
    # Read-only: which of the browser pids the caller got from this browser's own SystemInfo really run on the profile
    # directory it launched with. Not an input: no cancel file, no pointer, no activation.
    'browserProfile' { return BrowserProfile $a.expected $a.pids }
    'openfile' {
      $p = Start-Process -FilePath ([string]$a.file) -PassThru
      return @{ pid = [int]$(if ($p) { $p.Id } else { 0 }) }
    }
    'type' { [Desk]::Type([long]$a.hwnd, [string]$a.text, [int]$a.delay); return [Desk]::ActReply() }
    'key' { [Desk]::Key([long]$a.hwnd, [int]$a.vk, [int[]]@($a.modifiers | Where-Object { $null -ne $_ }), [int]$a.hold); return [Desk]::ActReply() }
    'restore' { return @{ restored = [Desk]::Restore([long]$a.hwnd) } }
    'refocus' { return @{ refocused = [Desk]::Refocus([long]$a.hwnd) } }
    'tray' { return @{ result = [Desk]::Tray([string]$a.name); cursor = [Desk]::Cursor() } }
    'cursor' { return @{ cursor = [Desk]::Cursor() } }
    'screen' { return [Desk]::Screen([string]$a.file, [int]$a.edge, [double]$a.grow, [int]$a.x, [int]$a.y, [int]$a.w, [int]$a.h, [int]$a.markX, [int]$a.markY) }
    'drag' { UseCursor([long]$a.hwnd); [Desk]::Drag([long]$a.hwnd, [int]$a.x, [int]$a.y, [int]$a.x2, [int]$a.y2, [bool]$a.right, [int]$a.hold); return [Desk]::ActReply() }
    'rdrag' { [Desk]::RealDrag([int]$a.x, [int]$a.y, [int]$a.x2, [int]$a.y2, [bool]$a.right, [int]$a.hold); return [Desk]::ActReply() }
    'rclick' { [Desk]::RealClick([int]$a.x, [int]$a.y, [bool]$a.right, [int]$a.count, [int]$a.hold); return [Desk]::ActReply() }
    'rtype' { [Desk]::RealType([string]$a.text, [int]$a.delay); return [Desk]::ActReply() }
    'rkey' { [Desk]::RealKey([int]$a.vk, [int[]]@($a.modifiers | Where-Object { $null -ne $_ }), [int]$a.hold); return [Desk]::ActReply() }
    'rscroll' { [Desk]::RealScroll([int]$a.x, [int]$a.y, [int]$a.up, [int]$a.right); return [Desk]::ActReply() }
    'rmove' { [Desk]::RealMove([int]$a.x, [int]$a.y); return [Desk]::ActReply() }
    'rclose' { [Desk]::RealClose(); return [Desk]::ActReply() }
    'sign' { return Sign $a }
    'status' { return SignStatus }
    'sheet' { return [Desk]::Sheet([string[]]@($a.files), [string[]]@($a.labels), [string]$a.file, [int]$a.columns, [int]$a.tile) }
    'notifications' { return Notifications }
    'flashes' { return Flashes }
    default { throw "unknown op $op" }
  }
}

while ($null -ne ($line = $reader.ReadLine())) {
  $request = $line | ConvertFrom-Json
  try { $reply = @{ id = $request.id; data = (Run $request.op $request.args) } }
  catch { $reply = @{ id = $request.id; error = $_.Exception.Message } }
  # The sign's own thread writes its events to the same stream, so a line is written whole under one lock.
  # Depth 8: a content reply nests the window list and each window's rectangles below id and data.
  $text = $reply | ConvertTo-Json -Compress -Depth 8
  [System.Threading.Monitor]::Enter($writer)
  try { $writer.WriteLine($text) } finally { [System.Threading.Monitor]::Exit($writer) }
}

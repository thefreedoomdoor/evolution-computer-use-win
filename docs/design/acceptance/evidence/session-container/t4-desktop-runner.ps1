# t4-desktop-runner.ps1
# T4 evidence helper: run a command line on a freshly created (non-active) desktop of WinSta0,
# capturing stdout/stderr to files. Does not switch the user's desktop, does not inject input.
# Usage: powershell -NoProfile -File t4-desktop-runner.ps1 -Desktop exebox-t4 -Command "node ..." -Cwd D:\evolution-computer-use -Stdout out.txt -Stderr err.txt
param(
  [string]$Desktop = 'exebox-t4',
  [Parameter(Mandatory = $true)][string]$Command,
  [string]$Cwd = (Get-Location).Path,
  [Parameter(Mandatory = $true)][string]$Stdout,
  [Parameter(Mandatory = $true)][string]$Stderr,
  [int]$TimeoutMs = 240000,
  [switch]$Keep,
  [switch]$CurrentDesktop
)
$ErrorActionPreference = 'Stop'
$src = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class T4DesktopRunner {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb; public IntPtr lpReserved; public IntPtr lpDesktop; public IntPtr lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateDesktop(string name, IntPtr dev, IntPtr devMode, uint flags, uint access, IntPtr sa);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr OpenDesktop(string name, uint flags, bool inherit, uint access);
  [DllImport("user32.dll", SetLastError = true)] static extern bool CloseDesktop(IntPtr h);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr sa, uint disp, uint attrs, IntPtr tmpl);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetHandleInformation(IntPtr h, uint mask, uint flags);
  const uint DESKTOP_ALL_ACCESS = 0x000F01FF;
  const uint GENERIC_WRITE = 0x40000000;
  const uint FILE_SHARE_READ_WRITE = 0x3;
  const uint CREATE_ALWAYS = 2;
  const uint CREATE_NO_WINDOW = 0x08000000;
  static IntPtr OpenOut(string path) {
    IntPtr h = CreateFile(path, GENERIC_WRITE, FILE_SHARE_READ_WRITE, IntPtr.Zero, CREATE_ALWAYS, 0x80, IntPtr.Zero);
    if (h == new IntPtr(-1)) throw new Exception("CreateFile failed for " + path + ": " + Marshal.GetLastWin32Error());
    if (!SetHandleInformation(h, 1, 1)) throw new Exception("SetHandleInformation failed: " + Marshal.GetLastWin32Error());
    return h;
  }
  public static int Run(string desktop, string cmdline, string cwd, string outPath, string errPath, int timeoutMs, bool currentDesktop, out int pid, out int waited) {
    IntPtr hd = IntPtr.Zero;
    if (!currentDesktop) {
      hd = CreateDesktop(desktop, IntPtr.Zero, IntPtr.Zero, 0, DESKTOP_ALL_ACCESS, IntPtr.Zero);
      if (hd == IntPtr.Zero && Marshal.GetLastWin32Error() == 183) hd = OpenDesktop(desktop, 0, false, DESKTOP_ALL_ACCESS);
      if (hd == IntPtr.Zero) throw new Exception("CreateDesktop/OpenDesktop failed: " + Marshal.GetLastWin32Error());
    }
    IntPtr hOut = IntPtr.Zero, hErr = IntPtr.Zero, lpDesktop = IntPtr.Zero;
    try {
      hOut = OpenOut(outPath); hErr = OpenOut(errPath);
      if (!currentDesktop) lpDesktop = Marshal.StringToHGlobalUni("WinSta0\\" + desktop);
      STARTUPINFO si = new STARTUPINFO();
      si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
      si.lpDesktop = lpDesktop; si.dwFlags = 0x00000100; si.hStdOutput = hOut; si.hStdError = hErr;
      PROCESS_INFORMATION pi;
      StringBuilder sb = new StringBuilder(cmdline);
      if (!CreateProcess(null, sb, IntPtr.Zero, IntPtr.Zero, true, CREATE_NO_WINDOW, IntPtr.Zero, cwd, ref si, out pi))
        throw new Exception("CreateProcess failed: " + Marshal.GetLastWin32Error());
      pid = pi.dwProcessId;
      uint w = WaitForSingleObject(pi.hProcess, (uint)timeoutMs);
      waited = (int)w;
      if (w != 0) { TerminateProcess(pi.hProcess, 124); WaitForSingleObject(pi.hProcess, 5000); }
      uint code; GetExitCodeProcess(pi.hProcess, out code);
      CloseHandle(pi.hThread); CloseHandle(pi.hProcess);
      return unchecked((int)code);
    } finally {
      if (lpDesktop != IntPtr.Zero) Marshal.FreeHGlobal(lpDesktop);
      if (hOut != IntPtr.Zero) CloseHandle(hOut);
      if (hErr != IntPtr.Zero) CloseHandle(hErr);
      if (hd != IntPtr.Zero) CloseDesktop(hd);
    }
  }
}
'@
if (-not ('T4DesktopRunner' -as [type])) { Add-Type -TypeDefinition $src }
$pidOut = 0; $waitedOut = 0
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$code = [T4DesktopRunner]::Run($Desktop, $Command, $Cwd, $Stdout, $Stderr, $TimeoutMs, [bool]$CurrentDesktop, [ref]$pidOut, [ref]$waitedOut)
$sw.Stop()
Write-Output ('T4_DESKTOP_RUN desktop=' + $Desktop + ' pid=' + $pidOut + ' exit=' + $code + ' waited=' + $waitedOut + ' elapsedMs=' + $sw.ElapsedMilliseconds)
exit $code

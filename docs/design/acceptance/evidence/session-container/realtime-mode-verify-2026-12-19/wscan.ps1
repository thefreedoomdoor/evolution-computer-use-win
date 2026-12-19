Add-Type @^
using System; using System.Runtime.InteropServices; using System.Text;
public class WScan { public delegate bool E(IntPtr h, IntPtr l);
 [DllImport("user32.dll")] public static extern bool EnumWindows(E e, IntPtr l);
 [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
 [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassName(IntPtr h, StringBuilder s, int n);
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
 public struct RECT { public int L,T,R,B; }
 public static System.Collections.Generic.List<string> Go() { var xs=new System.Collections.Generic.List<string>(); EnumWindows((h,l)=>{ uint p; GetWindowThreadProcessId(h,out p); if(!IsWindowVisible(h)) return true; var t=new StringBuilder(256); GetWindowText(h,t,256); var c=new StringBuilder(256); GetClassName(h,c,256); RECT r; GetWindowRect(h,out r); int ex=GetWindowLong(h,-20); xs.Add(p+"|"+h+"|"+ex.ToString("X")+"|"+r.L+","+r.T+","+r.R+","+r.B+"|"+c+"|"+t); return true; }, IntPtr.Zero); return xs; } }
^
[WScan]::Go() | ForEach-Object { $_ }
# t4-uia-probe2.ps1 - UIA client probe compiled like the helper C# (Add-Type, fresh STA thread)
param([long]$Hwnd = 0, [string]$Name = "UIA Check", [string]$Action = "toggle")
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch { }
Add-Type -ReferencedAssemblies System.Drawing, UIAutomationClient, UIAutomationTypes, WindowsBase, Accessibility -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Automation;

public static class T4Probe2 {
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr c);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("oleacc.dll")] static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint id, ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out object acc);
  static void Show(string tag, Exception e) {
    Console.WriteLine(tag + "_TYPE=" + e.GetType().FullName);
    Console.WriteLine(tag + "_HRESULT=0x" + e.HResult.ToString("X8"));
    Console.WriteLine(tag + "_MSG=" + e.Message);
    if (e.InnerException != null) {
      Console.WriteLine(tag + "_INNER_TYPE=" + e.InnerException.GetType().FullName);
      Console.WriteLine(tag + "_INNER_HRESULT=0x" + e.InnerException.HResult.ToString("X8"));
      Console.WriteLine(tag + "_INNER_MSG=" + e.InnerException.Message);
    }
    Console.WriteLine(tag + "_STACK=" + (e.StackTrace == null ? "" : e.StackTrace.Replace("\r\n", " | ").Replace("\n", " | ")));
  }
  static string PatternsOf(AutomationElement e) {
    var names = new List<string>();
    object p;
    if (e.TryGetCurrentPattern(InvokePattern.Pattern, out p)) names.Add("Invoke");
    if (e.TryGetCurrentPattern(ValuePattern.Pattern, out p)) names.Add("Value");
    if (e.TryGetCurrentPattern(TogglePattern.Pattern, out p)) names.Add("Toggle");
    if (e.TryGetCurrentPattern(SelectionItemPattern.Pattern, out p)) names.Add("SelectionItem");
    if (e.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out p)) names.Add("ExpandCollapse");
    if (e.TryGetCurrentPattern(ScrollItemPattern.Pattern, out p)) names.Add("ScrollItem");
    return string.Join(",", names.ToArray());
  }
  static void Dump(AutomationElement e, string path) {
    var c = e.Current;
    Console.WriteLine("P2_EL path=" + path + " name=[" + c.Name + "] type=" + c.ControlType.ProgrammaticName + " class=" + c.ClassName + " framework=" + c.FrameworkId + " hwnd=" + c.NativeWindowHandle + " enabled=" + c.IsEnabled + " focusable=" + c.IsKeyboardFocusable + " offscreen=" + c.IsOffscreen);
  }
  static void Walk(AutomationElement parent, string prefix, int depth) {
    if (depth > 4) return;
    int i = 0;
    AutomationElement child = TreeWalker.RawViewWalker.GetFirstChild(parent);
    while (child != null) {
      string p = prefix + "/" + i;
      try { Dump(child, p); } catch (Exception ex) { Console.WriteLine("P2_EL path=" + p + " ERR=" + ex.Message); }
      Walk(child, p, depth + 1);
      i++;
      child = TreeWalker.RawViewWalker.GetNextSibling(child);
    }
  }
  static AutomationElement Find(AutomationElement root, string name) {
    AutomationElementCollection all = root.FindAll(TreeScope.Descendants, Condition.TrueCondition);
    foreach (AutomationElement e in all) {
      try { if (e.Current.Name == name) return e; } catch { }
    }
    return null;
  }
  public static void Run(long hwnd, string name, string action) {
    Thread t = new Thread(delegate() {
      try {
        bool pd = SetProcessDpiAwarenessContext(new IntPtr(-4));
        IntPtr old = SetThreadDpiAwarenessContext(new IntPtr(-4));
        Console.WriteLine("P2_DPI procOk=" + pd + " oldThread=" + old);
        AutomationElement root = AutomationElement.FromHandle(new IntPtr(hwnd));
        Dump(root, "root");
        Console.WriteLine("P2_ROOT_PATTERNS=" + PatternsOf(root));
        Walk(root, "", 0);
        AutomationElement target = Find(root, name);
        if (target == null) { Console.WriteLine("P2_TARGET=missing"); return; }
        Dump(target, "target");
        Console.WriteLine("P2_TARGET_PATTERNS=" + PatternsOf(target));
        object p;
        if (!target.TryGetCurrentPattern(TogglePattern.Pattern, out p)) { Console.WriteLine("P2_NO_TOGGLE"); return; }
        TogglePattern tp = (TogglePattern)p;
        Console.WriteLine("P2_TOGGLE_STATE_BEFORE=" + tp.Current.ToggleState);
        if (action == "toggle") {
          try { tp.Toggle(); Console.WriteLine("P2_TOGGLE_OK"); }
          catch (Exception ex) { Show("P2_TOGGLE_EX", ex); }
          try { Console.WriteLine("P2_TOGGLE_STATE_AFTER=" + ((TogglePattern)target.GetCurrentPattern(TogglePattern.Pattern)).Current.ToggleState); }
          catch (Exception ex) { Show("P2_AFTER_EX", ex); }
        }
        if (action == "bmclick") {
          int nh = target.Current.NativeWindowHandle;
          Console.WriteLine("P2_BMCLICK_HWND=" + nh);
          try { IntPtr rr = SendMessageW(new IntPtr(nh), 0x00F5, IntPtr.Zero, IntPtr.Zero); Console.WriteLine("P2_BMCLICK_RET=" + rr); }
          catch (Exception ex) { Show("P2_BMCLICK_EX", ex); }
          try { Console.WriteLine("P2_TOGGLE_STATE_AFTER=" + ((TogglePattern)target.GetCurrentPattern(TogglePattern.Pattern)).Current.ToggleState); }
          catch (Exception ex) { Show("P2_AFTER_EX", ex); }
        }
        if (action == "msaa") {
          int nh2 = target.Current.NativeWindowHandle;
          Guid iid = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71");
          object acc;
          int hr = AccessibleObjectFromWindow(new IntPtr(nh2), 0xFFFFFFFC, ref iid, out acc);
          Console.WriteLine("P2_MSAA_HR=0x" + hr.ToString("X8") + " TYPE=" + (acc == null ? "null" : acc.GetType().FullName));
          try {
            Accessibility.IAccessible ia = acc as Accessibility.IAccessible;
            if (ia == null) Console.WriteLine("P2_MSAA_NO_IA");
            else { Console.WriteLine("P2_MSAA_ACC_NAME=" + ia.get_accName(0) + " CHILDCOUNT=" + ia.accChildCount); ia.accDoDefaultAction(0); Console.WriteLine("P2_MSAA_OK"); }
          } catch (Exception ex) { Show("P2_MSAA_EX", ex); }
          try { Console.WriteLine("P2_TOGGLE_STATE_AFTER=" + ((TogglePattern)target.GetCurrentPattern(TogglePattern.Pattern)).Current.ToggleState); }
          catch (Exception ex) { Show("P2_AFTER_EX", ex); }
        }
      } catch (Exception ex) { Show("P2_TOP_EX", ex); }
    });
    t.SetApartmentState(ApartmentState.STA);
    t.IsBackground = true;
    t.Start();
    if (!t.Join(15000)) Console.WriteLine("P2_TIMEOUT");
  }
}
'@
Write-Output ('P2_START hwnd=' + $Hwnd + ' name=' + $Name + ' action=' + $Action)
[T4Probe2]::Run($Hwnd, $Name, $Action)
Write-Output 'P2_DONE'

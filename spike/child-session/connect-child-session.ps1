# spike/child-session/connect-child-session.ps1
# Spike helper: connect a local loopback RDP client to the Windows child session and keep it
# alive (a real, shown but off-screen, 0-opacity window; a minimized/hidden one makes Windows
# throttle child-session rendering).
#
# It asks for the Windows ACCOUNT PASSWORD via the Windows credential dialog (not a PIN / Hello).
# The password stays in memory for the RDP control; it is never written to logs or files.
# It writes a small status file (ReadyFile) and stays connected until StopFile exists.
#
# Usage (normal user is fine; no admin needed for the RDP client itself):
#   powershell -STA -ExecutionPolicy Bypass -File spike\child-session\connect-child-session.ps1 `
#       -ReadyFile C:\Temp\ecu-rdp-ready.txt -StopFile C:\Temp\ecu-rdp-stop.txt
param(
  [string]$Server = 'localhost',
  [string]$ReadyFile = (Join-Path $env:TEMP 'ecu-rdp-ready.txt'),
  [string]$StopFile = (Join-Path $env:TEMP 'ecu-rdp-stop.txt'),
  [System.Management.Automation.PSCredential]$Credential = $null,
  [string]$LogFile = (Join-Path $env:TEMP 'ecu-rdp-log.txt'),
  [int]$ConnectTimeoutSeconds = 45,
  [string]$RdpUser = '',
  [string]$RdpDomain = '',
  [string]$RdpPassword = '',
  [switch]$UseCurrentToken
)
$ErrorActionPreference = 'Stop'

function Log([string]$text) {
  try { Add-Content -LiteralPath $LogFile -Value ("{0} {1}" -f (Get-Date -Format o), $text) -Encoding ascii } catch { }
}
function WriteStatus([string]$text) {
  try { [System.IO.File]::WriteAllText($ReadyFile, $text, [System.Text.Encoding]::UTF8) } catch { }
  Log $text
}

try {
  Add-Type -AssemblyName System.Windows.Forms
  Add-Type -AssemblyName System.Drawing

  Add-Type -ReferencedAssemblies 'System.Windows.Forms', 'System.Drawing' -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public sealed class RdpOcxHost : AxHost {
  public RdpOcxHost() : base("8B918B82-7985-4C24-89DF-C33AD2BBFBCD") { }
  public object Ocx { get { return GetOcx(); } }
}

[ComImport, Guid("302D8188-0052-4807-806A-362B628F9AC5"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMsRdpExtendedSettingsX {
  void set_Property([In, MarshalAs(UnmanagedType.BStr)] string name, [In] ref object v);
  object get_Property([In, MarshalAs(UnmanagedType.BStr)] string name);
}

public static class RdpChildSetup {
  [DllImport("wtsapi32.dll", SetLastError=true)]
  static extern bool WTSGetChildSessionId(out uint id);

  public static bool EnableChild(object ocx) {
    var e = ocx as IMsRdpExtendedSettingsX;
    if (e == null) return false;
    object v = true;
    e.set_Property("ConnectToChildSession", ref v);
    return Convert.ToBoolean(e.get_Property("ConnectToChildSession"));
  }

  public static int ChildSessionId() {
    uint id;
    if (WTSGetChildSessionId(out id) && id != 0 && id != 0xFFFFFFFF) return (int)id;
    return -1;
  }
}

public static class CredPrompt {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct CREDUI_INFO { public int cbSize; public IntPtr hwndParent; public string pszMessageText; public string pszCaptionText; public IntPtr hbmBanner; }
  [DllImport("credui.dll", CharSet=CharSet.Unicode)]
  static extern uint CredUIPromptForWindowsCredentials(ref CREDUI_INFO info, int authError, ref uint authPackage, IntPtr InAuthBuffer, uint InAuthBufferSize, out IntPtr refOutAuthBuffer, out uint refOutAuthBufferSize, ref bool fSave, uint flags);
  [DllImport("credui.dll", CharSet=CharSet.Unicode)]
  static extern bool CredUnPackAuthenticationBuffer(uint dwFlags, IntPtr pAuthBuffer, uint cbAuthBuffer, StringBuilder pszUserName, ref uint pcchUserName, StringBuilder pszDomainName, ref uint pcchDomainName, StringBuilder pszPassword, ref uint pcchPassword);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr buffer);

  public static string[] Prompt(string caption, string message) {
    CREDUI_INFO info = new CREDUI_INFO();
    info.cbSize = Marshal.SizeOf(typeof(CREDUI_INFO));
    info.pszCaptionText = caption;
    info.pszMessageText = message;
    uint authPackage = 0;
    IntPtr outBuffer; uint outSize;
    bool save = false;
    uint flags = 0x1u | 0x1000u; // CREDUIWIN_GENERIC | CREDUIWIN_SECURE_PROMPT
    uint code = CredUIPromptForWindowsCredentials(ref info, 0, ref authPackage, IntPtr.Zero, 0, out outBuffer, out outSize, ref save, flags);
    if (code != 0) return null;
    try {
      uint userLen = 256, domainLen = 256, passLen = 256;
      StringBuilder user = new StringBuilder(256), domain = new StringBuilder(256), pass = new StringBuilder(256);
      if (!CredUnPackAuthenticationBuffer(0, outBuffer, outSize, user, ref userLen, domain, ref domainLen, pass, ref passLen)) return null;
      return new string[] { user.ToString(), domain.ToString(), pass.ToString() };
    } finally { CredFree(outBuffer); }
  }
}
'@

  Log ("start server=" + $Server + " pid=" + $PID)
  WriteStatus 'state=starting'

  # Trust this machine's own Remote Desktop certificate for loopback "localhost" (per-user registry).
  try {
    $store = New-Object System.Security.Cryptography.X509Certificates.X509Store('Remote Desktop', 'LocalMachine')
    $store.Open('ReadOnly')
    $cert = $store.Certificates | Sort-Object NotAfter -Descending | Select-Object -First 1
    $store.Close()
    if ($cert) {
      $hash = $cert.GetCertHash([System.Security.Cryptography.HashAlgorithmName]::SHA256)
      $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Software\Microsoft\Terminal Server Client\Servers\localhost')
      if ($key) { $key.SetValue('CertHash', $hash, [Microsoft.Win32.RegistryValueKind]::Binary); $key.Close(); Log 'cert trust written for localhost' }
    }
  } catch { Log ('cert trust skipped: ' + $_.Exception.Message) }

  $userName = ''; $domainName = ''; $plainPassword = ''
  if ($UseCurrentToken) {
    Log 'using the current logon token (no explicit credentials)'
  } elseif ($RdpUser) {
    if ($RdpUser -match '^([^\\]+)\\(.+)$') { $domainName = $Matches[1]; $userName = $Matches[2] } else { $userName = $RdpUser }
    if ($RdpDomain) { $domainName = $RdpDomain }
    $plainPassword = $RdpPassword
  } elseif ($Credential) {
    $raw = [string]$Credential.UserName
    if ($raw -match '^([^\\]+)\\(.+)$') { $domainName = $Matches[1]; $userName = $Matches[2] } else { $userName = $raw }
    $plainPassword = $Credential.GetNetworkCredential().Password
  } else {
    $c = [CredPrompt]::Prompt('ECU Child Session', ('Windows ACCOUNT PASSWORD for the local child session on ' + $env:COMPUTERNAME + ' (not a PIN / Hello).'))
    if (-not $c) { WriteStatus 'state=failed reason=credential-cancelled'; exit 2 }
    $userName = $c[0]; $domainName = $c[1]; $plainPassword = $c[2]
  }

  # Off-screen but shown, 0 opacity: a minimized/hidden window makes Windows throttle child-session rendering.
  $form = New-Object System.Windows.Forms.Form
  $form.Text = 'ECU Child Session RDP'
  $form.FormBorderStyle = 'None'
  $form.ShowInTaskbar = $false
  $form.StartPosition = 'Manual'
  $form.Location = New-Object System.Drawing.Point(-32000, -32000)
  $form.Size = New-Object System.Drawing.Size(1280, 800)
  $form.Opacity = 0

  $hostControl = New-Object RdpOcxHost
  $hostControl.Dock = 'Fill'
  $form.Controls.Add($hostControl)
  $form.Show()
  $hostControl.CreateControl()
  $rdp = $hostControl.Ocx

  if (-not [RdpChildSetup]::EnableChild($rdp)) { WriteStatus 'state=failed reason=no-extended-settings'; exit 3 }
  Log 'ConnectToChildSession = true'

  $rdp.Server = $Server
  if ($userName) { $rdp.UserName = $userName }
  if ($domainName) { $rdp.Domain = $domainName }
  if ($plainPassword) {
    try { $rdp.AdvancedSettings2.ClearTextPassword = $plainPassword } catch { Log ('cleartext password failed: ' + $_.Exception.Message); WriteStatus 'state=failed reason=password'; exit 4 }
  }
  $plainPassword = $null
  foreach ($pair in @(@('EnableCredSspSupport', $true), @('AuthenticationLevel', 0), @('SmartSizing', $true), @('DisplayConnectionBar', $false), @('RedirectDrives', $false), @('RedirectPrinters', $false))) {
    try { $rdp.AdvancedSettings9.($pair[0]) = $pair[1] } catch { }
  }
  try { $rdp.SecuredSettings2.KeyboardHookMode = 0 } catch { }
  try { $rdp.DesktopWidth = 1280; $rdp.DesktopHeight = 800; $rdp.ColorDepth = 32 } catch { }

  WriteStatus 'state=connecting'
  Log 'before Connect'
  $rdp.Connect()
  Log 'after Connect returned; pumping messages only (no RDP COM property reads)'

  $deadline = (Get-Date).AddSeconds($ConnectTimeoutSeconds)
  $childId = -1
  $sawChild = $false
  while ((Get-Date) -lt $deadline) {
    [System.Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 200
    $childId = [RdpChildSetup]::ChildSessionId()
    if ($childId -ge 0) { $sawChild = $true; break }
  }
  if ($sawChild) {
    WriteStatus ('state=connected childSessionId=' + $childId + ' server=' + $Server)
    Log ('connected; childSessionId=' + $childId)
  } else {
    WriteStatus 'state=pumping childSessionId=-1 (check the RDP window for prompts or errors)'
    Log 'no child session id within the wait; still pumping messages'
  }

  # Keep the session alive by pumping messages only (never read RDP COM properties here: they block the pump).
  while (-not (Test-Path -LiteralPath $StopFile)) {
    [System.Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 200
  }

  try { $rdp.Disconnect() } catch { }
  try { $form.Close() } catch { }
  WriteStatus 'state=stopped'
  exit 0
} catch {
  WriteStatus ('state=failed reason=exception ' + $_.Exception.Message)
  exit 1
}

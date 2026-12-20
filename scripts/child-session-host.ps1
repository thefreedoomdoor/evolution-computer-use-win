# child-session-host.ps1
# W2-A: local loopback RDP child-session host. ASCII only - keep this file pure ASCII.
#
# One long-lived STA WinForms process. Node (src/desktop/sessionHost.ts) talks to it
# over stdin/stdout, one JSON object per line.
#
# Commands read from stdin:
#   {"v":1,"id":1,"command":"connect","options":{"width":1280,"height":800,"preview":false}}
#   {"v":1,"id":2,"command":"preview","visible":true}
#   {"v":1,"id":3,"command":"status"}
#   {"v":1,"id":4,"command":"disconnect"}
#
# Replies written to stdout:
#   {"v":1,"id":1,"ok":true,"command":"connect","state":"ready","childSessionId":4,...}
#   {"v":1,"id":1,"ok":false,"command":"connect","errorCode":"CREDENTIAL_CANCELLED","message":"..."}
#   {"v":1,"event":"disconnect","reasonCode":516,"message":"..."}
#   {"v":1,"event":"preview-hidden"}
#
# Auxiliary read-only entry point:
#   powershell -File child-session-host.ps1 -Action describe
# prints one JSON line: {"text":"...","termServiceProcessId":1234}
#
# Credential ladder (never accepts a password on stdin or logs one):
#   L1 UseCurrentToken: connect with the current logon token and no explicit password.
#   L2 Windows Credential Manager (TERMSRV/localhost) or LocalMachine DPAPI fallback.
#   L3 CredUI prompt (CredUIPromptForWindowsCredentials) with the locked user name
#      from GetUserNameExW / NetUserGetInfo(level 24); password never enters Node.
#
# Anti-throttle rule: the RDP window stays Show()n for its whole life. When preview
# is off it is Opacity = 0, ShowInTaskbar = false, Location = (-32000, -32000).
# Do not set a WindowState or otherwise un-show it; the message pump stays alive.

[CmdletBinding()]
param(
    [ValidateSet('host', 'describe')]
    [string]$Action = 'host',
    [int]$ConnectTimeoutSeconds = 45
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

# ----- read-only diagnostics used by both -Action describe and the 516 path -----

function DescribeRdpServiceState {
    $parts = New-Object 'System.Collections.Generic.List[string]'
    try {
        $svc = Get-Service -Name TermService -ErrorAction Stop
        $parts.Add('TermService=' + [string]$svc.Status + '/' + [string]$svc.StartType)
    } catch {
        $parts.Add('TermService=ERROR:' + $_.Exception.Message)
    }
    try {
        $key = 'HKLM:\SYSTEM\CurrentControlSet\Services\TermService\Parameters'
        $item = Get-ItemProperty -LiteralPath $key -ErrorAction Stop
        $parts.Add('ServiceDll=' + [string]$item.ServiceDll)
        if ($null -ne $item.ServiceDll) { $parts.Add('ServiceDllExists=' + (Test-Path -LiteralPath ([string]$item.ServiceDll))) }
    } catch {
        $parts.Add('ServiceDll=ERROR:' + $_.Exception.Message)
    }
    try {
        $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
        $found = $false
        foreach ($endpoint in $listeners) { if ($endpoint.Port -eq 3389) { $found = $true } }
        $parts.Add('Port3389Listening=' + $found)
    } catch {
        $parts.Add('Port3389Listening=ERROR:' + $_.Exception.Message)
    }
    try {
        $pol = Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services' -ErrorAction Stop
        $names = @('fDenyTSConnections','fSingleSessionPerUser','UserAuthentication','MinEncryptionLevel')
        foreach ($n in $names) {
            $p = $pol.PSObject.Properties[$n]
            if ($null -ne $p) { $parts.Add('Policy.' + $n + '=' + [string]$p.Value) }
        }
    } catch {
        $parts.Add('Policy=ERROR:' + $_.Exception.Message)
    }
    try {
        $svcInfo = Get-CimInstance -ClassName Win32_Service -Filter "Name='TermService'" -ErrorAction Stop
        if ($null -ne $svcInfo) { $parts.Add('Win32_Service.ProcessId=' + [string]$svcInfo.ProcessId) }
    } catch {
    }
    return ($parts -join ' | ')
}

function GetTermServiceProcessId {
    # 0 = stopped/absent, positive = PID, -1 = could not read.
    try {
        $svcInfo = Get-CimInstance -ClassName Win32_Service -Filter "Name='TermService'" -ErrorAction Stop
        if ($null -eq $svcInfo) { return 0 }
        $processId = [int]$svcInfo.ProcessId
        if ($processId -lt 0) { return 0 }
        return $processId
    } catch {
        return -1
    }
}

if ($Action -eq 'describe') {
    $text = DescribeRdpServiceState
    $processId = GetTermServiceProcessId
    $payload = [ordered]@{ text = $text; termServiceProcessId = $processId }
    [Console]::Out.WriteLine(($payload | ConvertTo-Json -Compress -Depth 6))
    [Console]::Out.Flush()
    exit 0
}

# ----- WinForms / AxHost / credential native helpers -----

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Security

$childSessionHostSource = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

public sealed class ChildSessionAxHost : AxHost {
    public ChildSessionAxHost() : base("8B918B82-7985-4C24-89DF-C33AD2BBFBCD") { }
    public ChildSessionAxHost(string progId) : base(progId) { }
    public object Ocx { get { return GetOcx(); } }
}

[ComImport, Guid("302D8188-0052-4807-806A-362B628F9AC5"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IMsRdpExtendedSettingsX {
    void set_Property([In, MarshalAs(UnmanagedType.BStr)] string name, [In] ref object v);
    object get_Property([In, MarshalAs(UnmanagedType.BStr)] string name);
}

public static class ChildSessionNative {
    [DllImport("wtsapi32.dll", SetLastError = true)]
    static extern bool WTSGetChildSessionId(out uint id);

    public static int ChildSessionId() {
        uint id;
        if (WTSGetChildSessionId(out id) && id != 0 && id != 0xFFFFFFFF) return (int)id;
        return -1;
    }

    public static bool EnableChildSession(object ocx) {
        var settings = ocx as IMsRdpExtendedSettingsX;
        if (settings == null) return false;
        object value = true;
        settings.set_Property("ConnectToChildSession", ref value);
        object back = settings.get_Property("ConnectToChildSession");
        return back != null && Convert.ToBoolean(back);
    }

    [DllImport("wtsapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool WTSQuerySessionInformationW(IntPtr server, int sessionId, int infoClass, out IntPtr buffer, out uint bytes);

    [DllImport("wtsapi32.dll")]
    static extern void WTSFreeMemory(IntPtr buffer);

    public static bool IsSessionConnected(int sessionId) {
        IntPtr buffer;
        uint bytes;
        if (!WTSQuerySessionInformationW(IntPtr.Zero, sessionId, 8, out buffer, out bytes)) return false;
        try {
            if (buffer == IntPtr.Zero || bytes < 4) return false;
            int state = Marshal.ReadInt32(buffer);
            return state == 0 || state == 1;
        } finally {
            WTSFreeMemory(buffer);
        }
    }
}

public static class ChildSessionCredentialNative {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct CREDUI_INFO {
        public int cbSize;
        public IntPtr hwndParent;
        public string pszMessageText;
        public string pszCaptionText;
        public IntPtr hbmBanner;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct CREDENTIALW {
        public uint Flags;
        public uint Type;
        public string TargetName;
        public string Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public string TargetAlias;
        public string UserName;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct USER_INFO_24 {
        public bool usri24_internet_identity;
        public uint usri24_flags;
        public string usri24_internet_provider_name;
        public string usri24_internet_principal_name;
        public IntPtr usri24_user_sid;
    }

    [DllImport("credui.dll", CharSet = CharSet.Unicode)]
    public static extern uint CredUIPromptForWindowsCredentialsW(
        ref CREDUI_INFO info, int authError, ref uint authPackage, IntPtr inAuth, uint inAuthSize,
        out IntPtr outAuth, out uint outAuthSize, ref uint save, uint flags);

    [DllImport("credui.dll", CharSet = CharSet.Unicode)]
    public static extern bool CredUnPackAuthenticationBufferW(
        uint flags, IntPtr authBuffer, uint authBufferSize, StringBuilder userName, ref uint userNameSize,
        StringBuilder domain, ref uint domainSize, StringBuilder password, ref uint passwordSize);

    [DllImport("credui.dll", CharSet = CharSet.Unicode)]
    public static extern bool CredPackAuthenticationBufferW(
        uint dwFlags, string pszUserName, string pszPassword, IntPtr pPB, ref uint pcbP);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    public static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credentialPtr);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    public static extern bool CredWriteW(ref CREDENTIALW credential, uint flags);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    public static extern bool CredDeleteW(string target, uint type, uint flags);

    [DllImport("advapi32.dll")]
    public static extern void CredFree(IntPtr buffer);

    [DllImport("netapi32.dll", CharSet = CharSet.Unicode)]
    public static extern uint NetUserGetInfo(string server, string user, uint level, out IntPtr buf);

    [DllImport("netapi32.dll")]
    public static extern void NetApiBufferFree(IntPtr buf);

    [DllImport("secur32.dll", CharSet = CharSet.Unicode)]
    public static extern byte GetUserNameExW(int nameFormat, StringBuilder nameBuffer, ref uint size);

    public static bool TryReadCredential(string target, out string userName, out string password) {
        userName = "";
        password = "";
        IntPtr ptr;
        if (!CredReadW(target, 1, 0, out ptr)) return false;
        try {
            CREDENTIALW cred = (CREDENTIALW)Marshal.PtrToStructure(ptr, typeof(CREDENTIALW));
            if (cred.CredentialBlobSize == 0 || cred.CredentialBlob == IntPtr.Zero) return false;
            byte[] bytes = new byte[cred.CredentialBlobSize];
            Marshal.Copy(cred.CredentialBlob, bytes, 0, bytes.Length);
            password = Encoding.Unicode.GetString(bytes).TrimEnd('\0');
            userName = cred.UserName ?? "";
            return password.Length > 0;
        } finally {
            CredFree(ptr);
        }
    }

    public static bool SaveCredential(string target, string userName, string password) {
        if (string.IsNullOrEmpty(password)) return false;
        byte[] bytes = Encoding.Unicode.GetBytes(password);
        IntPtr blob = Marshal.AllocHGlobal(bytes.Length);
        try {
            Marshal.Copy(bytes, 0, blob, bytes.Length);
            CREDENTIALW cred = new CREDENTIALW();
            cred.Type = 1;
            cred.TargetName = target;
            cred.UserName = userName;
            cred.CredentialBlobSize = (uint)bytes.Length;
            cred.CredentialBlob = blob;
            cred.Persist = 2;
            return CredWriteW(ref cred, 0);
        } finally {
            Marshal.FreeHGlobal(blob);
        }
    }

    public static void DeleteCredential(string target) {
        CredDeleteW(target, 1, 0);
    }

    public static string ResolveMicrosoftAccountName(string samName) {
        IntPtr buf;
        uint rc = NetUserGetInfo(null, samName, 24, out buf);
        if (rc != 0 || buf == IntPtr.Zero) return null;
        try {
            USER_INFO_24 info = (USER_INFO_24)Marshal.PtrToStructure(buf, typeof(USER_INFO_24));
            if (info.usri24_internet_identity && !string.IsNullOrEmpty(info.usri24_internet_principal_name)) {
                return "MicrosoftAccount\\" + info.usri24_internet_principal_name;
            }
            return null;
        } finally {
            NetApiBufferFree(buf);
        }
    }
}
'@

$precompiledSession = $false
$nativeLoaderPath = Join-Path $PSScriptRoot 'native-loader.ps1'
$launchScriptPath = Join-Path $PSScriptRoot 'child-session-launch.ps1'
try {
    if ([IO.File]::Exists($nativeLoaderPath) -and [IO.File]::Exists($launchScriptPath)) {
        . $nativeLoaderPath
        if (Get-Command Import-PackagedHelper -ErrorAction SilentlyContinue) {
            $launchText = [IO.File]::ReadAllText($launchScriptPath, [Text.Encoding]::UTF8)
            $blockPattern = [regex]::new("@'\r?\n(?<body>[\s\S]*?)\r?\n'@")
            $launchBlock = $null
            foreach ($match in $blockPattern.Matches($launchText)) {
                $body = $match.Groups['body'].Value
                if ($body.Contains('public static class SessionLaunchNative')) { $launchBlock = $body; break }
            }
            if ($null -ne $launchBlock) {
                $sessionSource = $childSessionHostSource + [string][char]10 + $launchBlock
                $precompiledSession = [bool](Import-PackagedHelper -Name session -Source $sessionSource -Root $PSScriptRoot)
            }
        }
    }
} catch {
    [Console]::Error.WriteLine('Precompiled session helper unavailable: ' + $_.Exception.Message + ' Falling back to source.')
    $precompiledSession = $false
}
if (-not $precompiledSession) {
    Add-Type -ReferencedAssemblies 'System.Windows.Forms', 'System.Drawing' -TypeDefinition $childSessionHostSource
}

# ----- host state -----

$script:Rdp = $null
$script:RdpOcx = $null
$script:Form = $null
$script:ChildSessionId = -1
$script:Connected = $false
$script:PreviewVisible = $false
$script:CredentialLevel = 'none'
$script:TermServiceProcessId = 0
$script:Stopping = $false
$script:LastConnectError = ''
$script:Reused = $false
$script:PreviewLastLocation = $null
$script:AllowFormClose = $false
$script:ChromeDrag = $null
$script:ChromeResize = $null

function Write-JsonLine {
    param($Value)
    $json = $Value | ConvertTo-Json -Depth 8 -Compress
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
}

function New-Reply {
    param([int]$RequestId, [string]$Command, [bool]$Ok)
    $reply = [ordered]@{}
    $reply['v'] = 1
    $reply['id'] = $RequestId
    $reply['ok'] = $Ok
    $reply['command'] = $Command
    return $reply
}

function Get-RowState {
    return [ordered]@{
        state = $(if ($script:Connected) { 'ready' } else { 'idle' })
        childSessionId = $script:ChildSessionId
        credentialLevel = $script:CredentialLevel
        previewVisible = $script:PreviewVisible
        termServiceProcessId = $script:TermServiceProcessId
    }
}

function New-ChildSessionAxHost {
    $progIds = @('MsTscAx.MsTscAx.10', 'MsTscAx.MsTscAx.11', 'MsTscAx.MsTscAx.12', 'MsTscAx.MsTscAx.9')
    foreach ($progId in $progIds) {
        try { return (New-Object ChildSessionAxHost -ArgumentList $progId) } catch { }
    }
    return (New-Object ChildSessionAxHost)
}

function Set-LoopbackCertificateTrust {
    try {
        $store = New-Object System.Security.Cryptography.X509Certificates.X509Store('Remote Desktop', 'LocalMachine')
        $store.Open('ReadOnly')
        $cert = $store.Certificates | Sort-Object NotAfter -Descending | Select-Object -First 1
        $store.Close()
        if (-not $cert) { return $false }
        $hash = $cert.GetCertHash([System.Security.Cryptography.HashAlgorithmName]::SHA256)
        $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Software\Microsoft\Terminal Server Client\Servers\localhost')
        if ($null -eq $key) { return $false }
        try { $key.SetValue('CertHash', $hash, [Microsoft.Win32.RegistryValueKind]::Binary) } finally { $key.Close() }
        return $true
    } catch { return $false }
}

function Initialize-RdpControl {
    # Primary factory is the documented CLSID; the MsTscAx.MsTscAx.10..12 and 9
    # progIDs are the fallback ladder (MsTscAx.MsTscAx.10 -> 11 -> 12 -> 9).
    $script:Rdp = New-ChildSessionAxHost
    $script:Form = New-Object System.Windows.Forms.Form
    $script:Form.Text = 'DSH sub-session preview'
    # The DoEvents message loop gives this borderless window no usable
    # non-client hit-test, so the title bar and resize grip below are our own
    # controls: drag them with ordinary client mouse events.
    $script:Form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::None
    $script:Form.MinimizeBox = $false
    $script:Form.MinimumSize = New-Object System.Drawing.Size(640, 480)
    $script:Form.ShowInTaskbar = $false
    $script:Form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
    $script:Form.Location = New-Object System.Drawing.Point(-32000, -32000)
    $script:Form.Size = New-Object System.Drawing.Size(1280, 800)
    # Anti-throttle: keep the form shown, never hidden; only opacity changes.
    $script:Form.Opacity = 0
    $script:Form.Controls.Add($script:Rdp)
    $script:Rdp.Dock = [System.Windows.Forms.DockStyle]::Fill

    $script:Chrome = New-Object System.Windows.Forms.Panel
    $script:Chrome.Dock = [System.Windows.Forms.DockStyle]::Top
    $script:Chrome.Height = 32
    $script:Chrome.BackColor = [System.Drawing.Color]::FromArgb(244, 244, 244)
    $script:ChromeTitle = New-Object System.Windows.Forms.Label
    $script:ChromeTitle.Text = 'DSH sub-session preview'
    $script:ChromeTitle.Dock = [System.Windows.Forms.DockStyle]::Fill
    $script:ChromeTitle.TextAlign = [System.Drawing.ContentAlignment]::MiddleLeft
    $script:ChromeTitle.Padding = New-Object System.Windows.Forms.Padding(10, 0, 0, 0)
    $script:ChromeClose = New-Object System.Windows.Forms.Button
    $script:ChromeClose.Text = 'X'
    $script:ChromeClose.Width = 40
    $script:ChromeClose.Dock = [System.Windows.Forms.DockStyle]::Right
    $script:ChromeClose.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
    $script:ChromeClose.TabStop = $false
    $script:ChromeClose.Add_Click({ $script:Form.Close() })
    $script:Chrome.Controls.Add($script:ChromeTitle)
    $script:Chrome.Controls.Add($script:ChromeClose)

    $script:ChromeDragStart = {
        param($sender, $e)
        if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
            $script:ChromeDrag = @{ Cursor = [System.Windows.Forms.Cursor]::Position; Location = $script:Form.Location }
            $sender.Capture = $true
        }
    }
    $script:ChromeDragMove = {
        param($sender, $e)
        if ($null -ne $script:ChromeDrag) {
            $p = [System.Windows.Forms.Cursor]::Position
            $x = $script:ChromeDrag.Location.X + $p.X - $script:ChromeDrag.Cursor.X
            $y = $script:ChromeDrag.Location.Y + $p.Y - $script:ChromeDrag.Cursor.Y
            $script:Form.Location = New-Object System.Drawing.Point($x, $y)
        }
    }
    $script:ChromeDragEnd = {
        param($sender, $e)
        $script:ChromeDrag = $null
        $sender.Capture = $false
    }
    $script:Chrome.Add_MouseDown($script:ChromeDragStart)
    $script:Chrome.Add_MouseMove($script:ChromeDragMove)
    $script:Chrome.Add_MouseUp($script:ChromeDragEnd)
    $script:ChromeTitle.Add_MouseDown($script:ChromeDragStart)
    $script:ChromeTitle.Add_MouseMove($script:ChromeDragMove)
    $script:ChromeTitle.Add_MouseUp($script:ChromeDragEnd)

    # The connected RDP ActiveX swallows WM_LBUTTONDOWN/WM_LBUTTONUP for this window:
    # WinForms never raises MouseDown here (only WM_MOUSEMOVE reaches the loop), so
    # the Add_MouseDown handlers above never fire for real mouse input. Use a
    # low-level mouse hook for the real left-button down/up edges, with the
    # GetAsyncKeyState poll as a fallback if the hook cannot be installed.
    Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class ChildSessionInput { [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey); }'

    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ChildSessionMouseState
{
    public delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", SetLastError = true)] private static extern IntPtr SetWindowsHookEx(int idHook, HookProc lpfn, IntPtr hMod, uint dwThreadId);
    [DllImport("user32.dll")] private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] private static extern bool UnhookWindowsHookEx(IntPtr hhk);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern IntPtr GetModuleHandle(string lpModuleName);
    private static HookProc s_proc;
    private static IntPtr s_hook = IntPtr.Zero;
    public static volatile int Down;
    public static bool Installed { get { return s_hook != IntPtr.Zero; } }
    public static void Install()
    {
        s_proc = Callback;
        s_hook = SetWindowsHookEx(14, s_proc, GetModuleHandle(null), 0);
    }
    public static void Uninstall()
    {
        if (s_hook != IntPtr.Zero) { UnhookWindowsHookEx(s_hook); s_hook = IntPtr.Zero; }
    }
    private static IntPtr Callback(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0) { int m = wParam.ToInt32(); if (m == 0x0201) Down = 1; else if (m == 0x0202) Down = 0; }
        return CallNextHookEx(s_hook, nCode, wParam, lParam);
    }
}
'@
    [ChildSessionMouseState]::Install()
    $script:ChromeAction = $null
    $script:ChromeUpTicks = 0
    $script:ChromeWatch = New-Object System.Windows.Forms.Timer
    $script:ChromeWatch.Interval = 20
    $script:ChromeWatch.Add_Tick({
        if (-not $script:PreviewVisible) {
            $script:ChromeAction = $null
            $script:ChromeUpTicks = 0
            return
        }
        if ([ChildSessionMouseState]::Installed) { $down = [ChildSessionMouseState]::Down -ne 0 } else { $down = ([ChildSessionInput]::GetAsyncKeyState(1) -band 0x8000) -ne 0 }
        $pt = [System.Windows.Forms.Cursor]::Position
        if ($null -eq $script:ChromeAction) {
            if (-not $down) { $script:ChromeUpTicks = 0; return }
            if ($script:ChromeClose.ClientRectangle.Contains($script:ChromeClose.PointToClient($pt))) {
                $script:ChromeAction = @{ Kind = 'close' }
            } elseif ($script:ChromeGrip.ClientRectangle.Contains($script:ChromeGrip.PointToClient($pt))) {
                $script:ChromeAction = @{ Kind = 'resize'; Cursor = $pt; Size = $script:Form.Size }
            } elseif ($script:Chrome.ClientRectangle.Contains($script:Chrome.PointToClient($pt))) {
                $script:ChromeAction = @{ Kind = 'drag'; Cursor = $pt; Location = $script:Form.Location }
            }
            return
        }
        if ($down) {
            $script:ChromeUpTicks = 0
            if ($script:ChromeAction.Kind -eq 'drag') {
                $x = $script:ChromeAction.Location.X + $pt.X - $script:ChromeAction.Cursor.X
                $y = $script:ChromeAction.Location.Y + $pt.Y - $script:ChromeAction.Cursor.Y
                $script:Form.Location = New-Object System.Drawing.Point($x, $y)
            } elseif ($script:ChromeAction.Kind -eq 'resize') {
                $w = [Math]::Max($script:Form.MinimumSize.Width, $script:ChromeAction.Size.Width + $pt.X - $script:ChromeAction.Cursor.X)
                $h = [Math]::Max($script:Form.MinimumSize.Height, $script:ChromeAction.Size.Height + $pt.Y - $script:ChromeAction.Cursor.Y)
                $script:Form.Size = New-Object System.Drawing.Size($w, $h)
            }
            return
        }
        # GetAsyncKeyState can briefly read 0 while the button is still down; wait
        # three ticks before treating it as a real release.
        $script:ChromeUpTicks++
        if ($script:ChromeUpTicks -lt 3) { return }
        if ($script:ChromeAction.Kind -eq 'close' -and $script:ChromeClose.ClientRectangle.Contains($script:ChromeClose.PointToClient($pt))) {
            $script:Form.Close()
        }
        $script:ChromeAction = $null
        $script:ChromeUpTicks = 0
    })
    $script:ChromeWatch.Start()

    $script:ChromeGrip = New-Object System.Windows.Forms.Panel
    $script:ChromeGrip.Size = New-Object System.Drawing.Size(18, 18)
    $script:ChromeGrip.Anchor = [System.Windows.Forms.AnchorStyles]::Bottom -bor [System.Windows.Forms.AnchorStyles]::Right
    $script:ChromeGrip.BackColor = [System.Drawing.Color]::FromArgb(150, 150, 150)
    $script:ChromeGrip.Cursor = [System.Windows.Forms.Cursors]::SizeNWSE
    $script:ChromeGrip.Location = New-Object System.Drawing.Point(($script:Form.ClientSize.Width - 18), ($script:Form.ClientSize.Height - 18))
    $script:ChromeGrip.Add_MouseDown({
        param($sender, $e)
        if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
            $script:ChromeResize = @{ Cursor = [System.Windows.Forms.Cursor]::Position; Size = $script:Form.Size }
            $sender.Capture = $true
        }
    })
    $script:ChromeGrip.Add_MouseMove({
        param($sender, $e)
        if ($null -ne $script:ChromeResize) {
            $p = [System.Windows.Forms.Cursor]::Position
            $w = [Math]::Max($script:Form.MinimumSize.Width, $script:ChromeResize.Size.Width + $p.X - $script:ChromeResize.Cursor.X)
            $h = [Math]::Max($script:Form.MinimumSize.Height, $script:ChromeResize.Size.Height + $p.Y - $script:ChromeResize.Cursor.Y)
            $script:Form.Size = New-Object System.Drawing.Size($w, $h)
        }
    })
    $script:ChromeGrip.Add_MouseUp({
        param($sender, $e)
        $script:ChromeResize = $null
        $sender.Capture = $false
    })
    $script:Form.Controls.Add($script:Chrome)
    $script:Form.Controls.Add($script:ChromeGrip)
    $script:Chrome.BringToFront()
    $script:ChromeGrip.BringToFront()
    $script:Form.Add_FormClosing({
        param($sender, $eventArgs)
        if (-not $script:AllowFormClose) {
            $eventArgs.Cancel = $true
            if ($script:PreviewVisible) { Set-PreviewVisible -Visible $false }
            $hiddenEvent = [ordered]@{}
            $hiddenEvent['v'] = 1
            $hiddenEvent['event'] = 'preview-hidden'
            Write-JsonLine $hiddenEvent
        }
    })
    $script:Form.Show()
    [System.Windows.Forms.Application]::DoEvents()
    $script:RdpOcx = $script:Rdp.Ocx
}

function Set-PreviewVisible {
    param([bool]$Visible)
    $script:PreviewVisible = $Visible
    if ($null -ne $script:Form) {
        if ($Visible) {
            if ($null -ne $script:PreviewLastLocation) {
                $script:Form.Location = $script:PreviewLastLocation
            } else {
                $script:Form.Location = New-Object System.Drawing.Point(20, 20)
            }
            $script:Form.ShowInTaskbar = $true
            $script:Form.Opacity = 1
        } else {
            if ($script:Form.Location.X -ne -32000) {
                $script:PreviewLastLocation = $script:Form.Location
            }
            $script:Form.ShowInTaskbar = $false
            $script:Form.Location = New-Object System.Drawing.Point(-32000, -32000)
            $script:Form.Opacity = 0
        }
    }
}

function Get-LimitBlankPasswordUse {
    try {
        return [int][Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Lsa', 'LimitBlankPasswordUse', 1)
    } catch { return 1 }
}

function Get-DpapiCredential {
    try {
        $path = Join-Path $env:LOCALAPPDATA 'evolution-computer-use\child-session\credential.dat'
        if (-not (Test-Path -LiteralPath $path)) { return $null }
        $protected = [System.IO.File]::ReadAllBytes($path)
        $plain = [System.Security.Cryptography.ProtectedData]::Unprotect($protected, $null, [System.Security.Cryptography.DataProtectionScope]::LocalMachine)
        $text = [System.Text.Encoding]::UTF8.GetString($plain)
        $parts = $text.Split([char]0)
        if ($parts.Length -ge 2 -and $parts[1].Length -gt 0) {
            return @{ user = $parts[0]; password = $parts[1]; source = 'dpapi' }
        }
    } catch { }
    return $null
}

function Save-DpapiCredential {
    param([string]$UserName, [string]$Password)
    try {
        $dir = Join-Path $env:LOCALAPPDATA 'evolution-computer-use\child-session'
        [System.IO.Directory]::CreateDirectory($dir) | Out-Null
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($UserName + [char]0 + $Password)
        $protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::LocalMachine)
        [System.IO.File]::WriteAllBytes((Join-Path $dir 'credential.dat'), $protected)
        return $true
    } catch { return $false }
}

function Get-SavedCredential {
    $targets = @('evolution-cu/child-session/localhost', 'TERMSRV/localhost')
    foreach ($target in $targets) {
        $credUser = ''; $credPassword = ''
        try {
            if ([ChildSessionCredentialNative]::TryReadCredential($target, [ref]$credUser, [ref]$credPassword)) {
                if ($credPassword.Length -gt 0) { return @{ user = $credUser; password = $credPassword; source = $target } }
            }
        } catch { }
    }
    return (Get-DpapiCredential)
}

function Clear-SavedCredential {
    foreach ($target in @('evolution-cu/child-session/localhost', 'TERMSRV/localhost')) {
        try { [ChildSessionCredentialNative]::DeleteCredential($target) } catch { }
    }
    try {
        $path = Join-Path $env:LOCALAPPDATA 'evolution-computer-use\child-session\credential.dat'
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue }
    } catch { }
}

function Get-LockedUserName {
    # GetUserNameExW(NameSamCompatible = 2) plus NetUserGetInfo(level 24) are the
    # text sources for the CredUI prompt; the account password is never seen here.
    try {
        $buffer = New-Object System.Text.StringBuilder 512
        $size = [uint32]512
        $ok = [ChildSessionCredentialNative]::GetUserNameExW(2, $buffer, [ref]$size)
        if ($ok -ne 0 -and $buffer.Length -gt 0) {
            $sam = $buffer.ToString()
            $leaf = $sam
            $slash = $sam.LastIndexOf('\')
            if ($slash -ge 0) { $leaf = $sam.Substring($slash + 1) }
            try {
                $ms = [ChildSessionCredentialNative]::ResolveMicrosoftAccountName($leaf)
                if ($null -ne $ms -and $ms.Length -gt 0) { return $ms }
            } catch { }
            try {
                $upn = New-Object System.Text.StringBuilder 512
                $upnSize = [uint32]512
                $okUpn = [ChildSessionCredentialNative]::GetUserNameExW(8, $upn, [ref]$upnSize)
                if ($okUpn -ne 0 -and $upn.Length -gt 0) { return $upn.ToString() }
            } catch { }
            return $sam
        }
    } catch { }
    try { return [System.Environment]::UserDomainName + '\' + [System.Environment]::UserName } catch { return [System.Environment]::UserName }
}

function Request-CredUiCredential {
    param([string]$UserName)
    $inAuth = [IntPtr]::Zero
    $inAuthSize = [uint32]0
    if (-not [string]::IsNullOrEmpty($UserName)) {
        try {
            [void][ChildSessionCredentialNative]::CredPackAuthenticationBufferW(0, $UserName, '', [IntPtr]::Zero, [ref]$inAuthSize)
            if ($inAuthSize -gt 0) {
                $inAuth = [System.Runtime.InteropServices.Marshal]::AllocHGlobal([int]$inAuthSize)
                if (-not [ChildSessionCredentialNative]::CredPackAuthenticationBufferW(0, $UserName, '', $inAuth, [ref]$inAuthSize)) {
                    [System.Runtime.InteropServices.Marshal]::FreeHGlobal($inAuth)
                    $inAuth = [IntPtr]::Zero
                    $inAuthSize = [uint32]0
                }
            }
        } catch { $inAuth = [IntPtr]::Zero; $inAuthSize = [uint32]0 }
    }
    $info = New-Object ChildSessionCredentialNative+CREDUI_INFO
    $info.cbSize = [System.Runtime.InteropServices.Marshal]::SizeOf($info)
    $info.pszCaptionText = 'Local child session sign-in'
    $info.pszMessageText = 'Enter this Windows account password (not the Hello PIN) for the local child session.'
    $authPackage = [uint32]0
    $outAuth = [IntPtr]::Zero
    $outAuthSize = [uint32]0
    $save = [uint32]0
    $result = [ChildSessionCredentialNative]::CredUIPromptForWindowsCredentialsW(
        [ref]$info, 0, [ref]$authPackage, $inAuth, $inAuthSize, [ref]$outAuth, [ref]$outAuthSize, [ref]$save, 3)
    if ($inAuth -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeHGlobal($inAuth) }
    if ($result -ne 0) { return $null }
    $userBuf = New-Object System.Text.StringBuilder 256
    $domainBuf = New-Object System.Text.StringBuilder 256
    $passwordBuf = New-Object System.Text.StringBuilder 256
    $uSize = [uint32]256; $dSize = [uint32]256; $pSize = [uint32]256
    $ok = [ChildSessionCredentialNative]::CredUnPackAuthenticationBufferW(0, $outAuth, $outAuthSize, $userBuf, [ref]$uSize, $domainBuf, [ref]$dSize, $passwordBuf, [ref]$pSize)
    try { [ChildSessionCredentialNative]::CredFree($outAuth) } catch { }
    if (-not $ok) { return $null }
    return @{ user = $userBuf.ToString(); domain = $domainBuf.ToString(); password = $passwordBuf.ToString(); save = ($save -ne 0) }
}

function Test-ChildSessionDesktopReady {
    param([int]$SessionId)
    if ($SessionId -le 0) { return $false }
    try {
        $shell = @(Get-Process -Name explorer -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $SessionId })
        return ($shell.Count -gt 0)
    } catch { return $false }
}

function Wait-ChildSessionConnected {
    param([int]$TimeoutSeconds, [int]$PreviousSessionId = -1)
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    while ([DateTime]::UtcNow -lt $deadline) {
        [System.Windows.Forms.Application]::DoEvents()
        $sid = [ChildSessionNative]::ChildSessionId()
        # WTSGetChildSessionId keeps returning a stale session left by an earlier attempt
        # until the new child session exists, so only a changed id proves a new session.
        if ($sid -gt 0 -and (Test-ChildSessionDesktopReady -SessionId $sid)) { return $sid }
        Start-Sleep -Milliseconds 200
    }
    [System.Windows.Forms.Application]::DoEvents()
    $last = [ChildSessionNative]::ChildSessionId()
    if ($last -gt 0 -and (Test-ChildSessionDesktopReady -SessionId $last)) { return $last }
    return -1
}

function Set-RdpCredentials {
    param([string]$UserName, [string]$Password)
    try { $script:RdpOcx.UserName = $UserName } catch { }
    try { $script:RdpOcx.Domain = '' } catch { }
    try { $script:RdpOcx.AdvancedSettings2.ClearTextPassword = $Password } catch { }
    try { $script:RdpOcx.AdvancedSettings7.ClearTextPassword = $Password } catch { }
}

function Complete-ChildSessionConnect {
    param([int]$SessionId, [bool]$Preview)
    $script:ChildSessionId = $SessionId
    $script:Connected = $true
    $script:TermServiceProcessId = GetTermServiceProcessId
    Set-PreviewVisible -Visible $Preview
    return $true
}

function Connect-ChildSession {
    param([int]$Width, [int]$Height, [bool]$Preview)
    $script:Reused = $false
    if ($null -eq $script:Rdp) { Initialize-RdpControl }

    # Warm reuse: a child session left alive by an earlier host is reused fast.
    $existing = [ChildSessionNative]::ChildSessionId()
    if ($existing -gt 0 -and [ChildSessionNative]::IsSessionConnected($existing)) {
        $script:ChildSessionId = $existing
        $script:Connected = $true
        $script:Reused = $true
        $script:TermServiceProcessId = GetTermServiceProcessId
        Set-PreviewVisible -Visible $Preview
        return $true
    }

    $ocx = $script:Rdp.Ocx
    $enabled = [ChildSessionNative]::EnableChildSession($ocx)
    if (-not $enabled) { throw 'ConnectToChildSession could not be enabled.' }
    try {
        $script:RdpOcx.Server = 'localhost'
        $script:RdpOcx.DesktopWidth = $Width
        $script:RdpOcx.DesktopHeight = $Height
        $script:RdpOcx.ColorDepth = 32
        $script:RdpOcx.AdvancedSettings2.SmartSizing = $true
        $script:RdpOcx.AdvancedSettings2.DisplayConnectionBar = $false
        $script:RdpOcx.AdvancedSettings2.RedirectDrives = $false
        $script:RdpOcx.AdvancedSettings2.RedirectPrinters = $false
    } catch { }
    try { $script:RdpOcx.AdvancedSettings9.EnableCredSspSupport = $true } catch { }
    [void](Set-LoopbackCertificateTrust)

    # L1: UseCurrentToken - attempt with the current logon token first, no password.
    $script:CredentialLevel = 'current-token'
    try { Set-RdpCredentials -UserName '' -Password '' } catch { }
    $script:LastConnectError = ''
    try { $script:RdpOcx.Connect() } catch { $script:LastConnectError = $_.Exception.Message }
    $sid = Wait-ChildSessionConnected -TimeoutSeconds $ConnectTimeoutSeconds -PreviousSessionId $existing
    if ($sid -gt 0) { return (Complete-ChildSessionConnect -SessionId $sid -Preview $Preview) }

    # L2: saved credential from Windows Credential Manager, then LocalMachine DPAPI.
    $saved = Get-SavedCredential
    if ($null -ne $saved) {
        if ($saved['source'] -eq 'dpapi') { $script:CredentialLevel = 'dpapi' } else { $script:CredentialLevel = 'credential-manager' }
        try { Set-RdpCredentials -UserName $saved['user'] -Password $saved['password'] } catch { }
        $previous = [ChildSessionNative]::ChildSessionId()
        try { $script:RdpOcx.Connect() } catch { $script:LastConnectError = $_.Exception.Message }
        $sid = Wait-ChildSessionConnected -TimeoutSeconds $ConnectTimeoutSeconds -PreviousSessionId $previous
        if ($sid -gt 0) { return (Complete-ChildSessionConnect -SessionId $sid -Preview $Preview) }
        Clear-SavedCredential
    }

    # L3: CredUI prompt with the locked user name prefilled.
    $lockedName = Get-LockedUserName
    $attempt = 0
    while ($attempt -lt 3) {
        $attempt = $attempt + 1
        $cred = Request-CredUiCredential -UserName $lockedName
        if ($null -eq $cred) {
            $script:LastConnectError = 'Windows credential prompt was cancelled.'
            return $false
        }
        if ([string]::IsNullOrEmpty($cred.password)) {
            if ((Get-LimitBlankPasswordUse) -ne 0) {
                $script:LastConnectError = 'Blank password is not allowed while LimitBlankPasswordUse=1.'
                continue
            }
        }
        $script:CredentialLevel = 'credential-ui'
        try { Set-RdpCredentials -UserName $cred.user -Password $cred.password } catch { }
        $previous = [ChildSessionNative]::ChildSessionId()
        try { $script:RdpOcx.Connect() } catch { $script:LastConnectError = $_.Exception.Message }
        $sid = Wait-ChildSessionConnected -TimeoutSeconds $ConnectTimeoutSeconds -PreviousSessionId $previous
        if ($sid -gt 0) {
            if ($cred.save) {
                try { [void][ChildSessionCredentialNative]::SaveCredential('evolution-cu/child-session/localhost', $cred.user, $cred.password) } catch { }
                Save-DpapiCredential -UserName $cred.user -Password $cred.password | Out-Null
            }
            return (Complete-ChildSessionConnect -SessionId $sid -Preview $Preview)
        }
        Clear-SavedCredential
    }
    return $false
}

$stdinReader = New-Object System.IO.StreamReader([Console]::OpenStandardInput())
$reader = $stdinReader.ReadLineAsync()

# A disconnect event can also arise on our own if the child session vanishes.
$wasConnected = $false
$lastSeenSid = -1

try {
    while (-not $script:Stopping) {
        if ($reader.IsCompleted) {
            $line = $reader.Result
            if ($null -eq $line) { break }
            $reader = $stdinReader.ReadLineAsync()
            $trim = $line.Trim()
            if ($trim.Length -gt 0) {
                try { $req = $trim | ConvertFrom-Json } catch { $req = $null }
                if ($null -ne $req -and $null -ne $req.command) {
                    $command = [string]$req.command
                    $requestId = 0
                    if ($null -ne $req.id) { $requestId = [int]$req.id }
                    if ($command -eq 'connect') {
                        try {
                            $width = 1280; $height = 800; $preview = $false
                            if ($null -ne $req.options) {
                                if ($null -ne $req.options.width) { $width = [int]$req.options.width }
                                if ($null -ne $req.options.height) { $height = [int]$req.options.height }
                                if ($null -ne $req.options.preview) { $preview = [bool]$req.options.preview }
                            }
                            $okConnect = Connect-ChildSession -Width $width -Height $height -Preview $preview
                            if ($okConnect) {
                                $reply = New-Reply -RequestId $requestId -Command 'connect' -Ok $true
                                $reply['state'] = 'ready'
                                $reply['childSessionId'] = $script:ChildSessionId
                                $reply['credentialLevel'] = $script:CredentialLevel
                                $reply['termServiceProcessId'] = $script:TermServiceProcessId
                                $reply['reused'] = $script:Reused
                                Write-JsonLine $reply
                                $wasConnected = $true
                            } else {
                                $reply = New-Reply -RequestId $requestId -Command 'connect' -Ok $false
                                $reply['errorCode'] = 'CREDENTIAL_CANCELLED'
                                $reply['message'] = 'Windows credential prompt was cancelled. The child session is not connected.'
                                Write-JsonLine $reply
                            }
                        } catch {
                            $reply = New-Reply -RequestId $requestId -Command 'connect' -Ok $false
                            $reply['errorCode'] = 'CONNECT_FAILED'
                            $reply['message'] = [string]$_.Exception.Message
                            Write-JsonLine $reply
                        }
                    } elseif ($command -eq 'preview') {
                        $visible = $false
                        if ($null -ne $req.visible) { $visible = [bool]$req.visible }
                        Set-PreviewVisible -Visible $visible
                        $reply = New-Reply -RequestId $requestId -Command 'preview' -Ok $true
                        $reply['visible'] = $visible
                        Write-JsonLine $reply
                    } elseif ($command -eq 'status') {
                        $reply = New-Reply -RequestId $requestId -Command 'status' -Ok $true
                        $row = Get-RowState
                        foreach ($k in $row.Keys) { $reply[$k] = $row[$k] }
                        Write-JsonLine $reply
                    } elseif ($command -eq 'disconnect') {
                        try { if ($null -ne $script:Rdp) { $script:RdpOcx.Disconnect() } } catch { }
                        $script:Connected = $false
                        $script:ChildSessionId = -1
                        $script:PreviewVisible = $false
                        $script:CredentialLevel = 'none'
                        $script:TermServiceProcessId = 0
                        $script:Reused = $false
                        Set-PreviewVisible -Visible $false
                        $reply = New-Reply -RequestId $requestId -Command 'disconnect' -Ok $true
                        $reply['disconnected'] = $true
                        Write-JsonLine $reply
                    }
                }
            }
        }
        [System.Windows.Forms.Application]::DoEvents()
        if ($wasConnected) {
            $sidNow = [ChildSessionNative]::ChildSessionId()
            if ($sidNow -le 0) {
                $wasConnected = $false
                $script:Connected = $false
                $event = [ordered]@{}
                $event['v'] = 1
                $event['event'] = 'disconnect'
                $event['reasonCode'] = 516
                $event['message'] = 'RDP child session link was lost unexpectedly (reasonCode 516).'
                Write-JsonLine $event
            }
        }
        Start-Sleep -Milliseconds 30
    }
} finally {
    $script:AllowFormClose = $true
    try { if ($null -ne $script:Rdp) { $script:RdpOcx.Disconnect() } } catch { }
    try { if ($null -ne $script:Form) { $script:Form.Close() } } catch { }
}

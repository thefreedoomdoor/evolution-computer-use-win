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
#   L2 tool-owned Windows Credential Manager target or CurrentUser DPAPI fallback.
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

function Get-ConfiguredRdpPort {
    try {
        $v = [Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp', 'PortNumber', 3389)
        $p = [int]$v
        if ($p -ge 1 -and $p -le 65535) { return $p }
    } catch { }
    return 3389
}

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
        $diagPort = Get-ConfiguredRdpPort
        $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
        $found = $false
        foreach ($endpoint in $listeners) { if ($endpoint.Port -eq $diagPort) { $found = $true } }
        $parts.Add('RdpPort=' + $diagPort)
        $parts.Add('PortListening=' + $found)
        if ($diagPort -eq 3389) { $parts.Add('Port3389Listening=' + $found) }
    } catch {
        $parts.Add('PortListening=ERROR:' + $_.Exception.Message)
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

public sealed class ChildSessionForm : Form {
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
        get {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= 0x08000000;
            return cp;
        }
    }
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

    [DllImport("user32.dll", SetLastError = true)]
    static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    // SW_SHOWNOACTIVATE = 4: show the preview without taking the foreground.
    public static bool ShowNoActivate(IntPtr hWnd) {
        if (hWnd == IntPtr.Zero) return false;
        return ShowWindow(hWnd, 4);
    }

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
$script:LastDisconnectCode = 0
$script:ConnectSawConnecting = $false
$script:Reused = $false
$script:PreviewLastLocation = $null
$script:AllowFormClose = $false
$script:ChromeDrag = $null
$script:ChromeResize = $null
$script:ChromeWatch = $null
$script:ChromeAction = $null
$script:ChromeUpTicks = 0
$script:CertTrustSnapshot = $null
$script:CertTrustChanged = $false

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
        $cert = $null
        try {
            $store.Open('ReadOnly')
            $now = Get-Date
            $valid = @($store.Certificates | Where-Object { $_.NotBefore -le $now -and $_.NotAfter -ge $now } | Sort-Object NotAfter -Descending)
            if ($valid.Count -gt 0) { $cert = $valid[0] }
            else { $cert = $store.Certificates | Sort-Object NotAfter -Descending | Select-Object -First 1 }
        } finally {
            try { $store.Close() } catch { }
        }
        if (-not $cert) { return $false }
        $hash = $cert.GetCertHash([System.Security.Cryptography.HashAlgorithmName]::SHA256)
        if ($null -eq $hash -or $hash.Length -eq 0) { return $false }
        if ($null -eq $script:CertTrustSnapshot) {
            $state = Read-CertTrustState
            if (-not $state.Ok) { return $false }
            $script:CertTrustSnapshot = $state
        }
        $snap = $script:CertTrustSnapshot
        if ($snap.KeyExisted -and $snap.HadValue) {
            # Never overwrite an existing user CertHash for Servers\localhost.
            $same = $false
            if ($snap.Value.Length -eq $hash.Length) {
                $same = $true
                for ($i = 0; $i -lt $hash.Length; $i++) { if ($snap.Value[$i] -ne $hash[$i]) { $same = $false; break } }
            }
            return $same
        }
        $path = 'Software\Microsoft\Terminal Server Client\Servers\localhost'
        if ($snap.KeyExisted) { $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($path, $true) } else { $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($path) }
        if ($null -eq $key) { return $false }
        try { $key.SetValue('CertHash', $hash, [Microsoft.Win32.RegistryValueKind]::Binary) } finally { $key.Close() }
        $script:CertTrustChanged = $true
        return $true
    } catch { return $false }
}

function Read-CertTrustState {
    $subKey = $null
    try {
        $subKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Terminal Server Client\Servers\localhost', $false)
        if ($null -eq $subKey) { return @{ Ok = $true; KeyExisted = $false; HadValue = $false; Value = $null } }
        $names = $subKey.GetValueNames()
        $had = $false
        foreach ($name in $names) { if ($name -eq 'CertHash') { $had = $true } }
        if (-not $had) { return @{ Ok = $true; KeyExisted = $true; HadValue = $false; Value = $null } }
        $raw = $subKey.GetValue('CertHash', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if ($raw -isnot [byte[]]) { return @{ Ok = $false; KeyExisted = $true; HadValue = $true; Value = $null } }
        return @{ Ok = $true; KeyExisted = $true; HadValue = $true; Value = [byte[]]$raw }
    } catch {
        return @{ Ok = $false; KeyExisted = $false; HadValue = $false; Value = $null }
    } finally {
        if ($null -ne $subKey) { $subKey.Close() }
    }
}

function Restore-LoopbackCertificateTrust {
    $snap = $script:CertTrustSnapshot
    if ($null -eq $snap) { return }
    try {
        if (-not $script:CertTrustChanged) { return }
        $path = 'Software\Microsoft\Terminal Server Client\Servers\localhost'
        $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($path, $true)
        if ($null -ne $key) {
            try {
                if ($snap.HadValue) { $key.SetValue('CertHash', $snap.Value, [Microsoft.Win32.RegistryValueKind]::Binary) }
                else { $key.DeleteValue('CertHash', $false) }
            } finally { $key.Close() }
        }
        if (-not $snap.KeyExisted) {
            $parent = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Microsoft\Terminal Server Client\Servers', $true)
            if ($null -ne $parent) {
                try {
                    $child = $parent.OpenSubKey('localhost', $false)
                    if ($null -ne $child) {
                        $empty = ($child.SubKeyCount -eq 0 -and $child.ValueCount -eq 0)
                        $child.Close()
                        if ($empty) { $parent.DeleteSubKey('localhost', $false) }
                    }
                } finally { $parent.Close() }
            }
        }
    } catch {
    } finally {
        $script:CertTrustChanged = $false
        $script:CertTrustSnapshot = $null
    }
}

function Initialize-RdpControl {
    # Primary factory is the documented CLSID; the MsTscAx.MsTscAx.10..12 and 9
    # progIDs are the fallback ladder (MsTscAx.MsTscAx.10 -> 11 -> 12 -> 9).
    $script:Rdp = New-ChildSessionAxHost
    $script:Form = New-Object ChildSessionForm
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

    # The connected RDP ActiveX can swallow WM_LBUTTONDOWN/WM_LBUTTONUP for this window.
    # Avoid installing any global WH_MOUSE_LL hook into the user's main desktop input chain;
    # instead poll local left-button state via GetAsyncKeyState only while the preview is visible.
    Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class ChildSessionInput { [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey); }'

    # Poll timer is not started at startup: Start-ChromeWatch starts it only while
    # the preview is visible, and Stop-ChromeWatch stops it when hidden or closing.
    $script:ChromeAction = $null
    $script:ChromeUpTicks = 0
    $script:ChromeWasDown = $false
    $script:ChromeWatch = New-Object System.Windows.Forms.Timer
    $script:ChromeWatch.Interval = 20
    $script:ChromeWatch.Add_Tick({
        if (-not $script:PreviewVisible) {
            $script:ChromeAction = $null
            $script:ChromeUpTicks = 0
            $script:ChromeWasDown = $false
            return
        }
        $down = ([ChildSessionInput]::GetAsyncKeyState(1) -band 0x8000) -ne 0
        $pt = [System.Windows.Forms.Cursor]::Position
        if ($null -eq $script:ChromeAction) {
            if (-not $down) {
                $script:ChromeUpTicks = 0
                $script:ChromeWasDown = $false
                return
            }
            # Only a fresh rising edge whose start hit the chrome (title bar, close
            # button or resize grip) may start a chrome action. Presses that started
            # inside the RDP area are never hijacked even if the cursor later crosses.
            if ($script:ChromeWasDown) { return }
            $script:ChromeWasDown = $true
            $start = $pt
            if ($script:ChromeClose.ClientRectangle.Contains($script:ChromeClose.PointToClient($start))) {
                $script:ChromeAction = @{ Kind = 'close' }
            } elseif ($script:ChromeGrip.ClientRectangle.Contains($script:ChromeGrip.PointToClient($start))) {
                $script:ChromeAction = @{ Kind = 'resize'; Cursor = $start; Size = $script:Form.Size }
            } elseif ($script:Chrome.ClientRectangle.Contains($script:Chrome.PointToClient($start))) {
                $script:ChromeAction = @{ Kind = 'drag'; Cursor = $start; Location = $script:Form.Location }
            }
            return
        }
        if ($down) {
            $script:ChromeUpTicks = 0
            $script:ChromeWasDown = $true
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
        $script:ChromeWasDown = $false
    })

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
    [void][ChildSessionNative]::ShowNoActivate($script:Form.Handle)
    [System.Windows.Forms.Application]::DoEvents()
    $script:RdpOcx = $script:Rdp.Ocx
    try {
        Unregister-Event -SourceIdentifier 'EvocuRdpDisconnected' -ErrorAction SilentlyContinue
        Register-ObjectEvent -InputObject $script:RdpOcx -EventName 'OnDisconnected' -SourceIdentifier 'EvocuRdpDisconnected' | Out-Null
    } catch { }
}

function Start-ChromeWatch {
    if ($null -eq $script:ChromeWatch) { return }
    $script:ChromeAction = $null
    $script:ChromeUpTicks = 0
    $script:ChromeWasDown = $false
    $script:ChromeWatch.Start()
}

function Stop-ChromeWatch {
    $script:ChromeAction = $null
    $script:ChromeUpTicks = 0
    $script:ChromeWasDown = $false
    $script:ChromeResize = $null
    if ($null -ne $script:ChromeWatch) { try { $script:ChromeWatch.Stop() } catch { } }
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
            [void][ChildSessionNative]::ShowNoActivate($script:Form.Handle)
            Start-ChromeWatch
        } else {
            Stop-ChromeWatch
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
    $path = Join-Path $env:LOCALAPPDATA 'evolution-computer-use\child-session\credential.dat'
    try {
        if (-not (Test-Path -LiteralPath $path)) { return $null }
        $protected = [System.IO.File]::ReadAllBytes($path)
        $scopes = @(
            [System.Security.Cryptography.DataProtectionScope]::CurrentUser,
            [System.Security.Cryptography.DataProtectionScope]::LocalMachine
        )
        foreach ($scope in $scopes) {
            try {
                $plain = [System.Security.Cryptography.ProtectedData]::Unprotect($protected, $null, $scope)
            } catch { continue }
            $text = [System.Text.Encoding]::UTF8.GetString($plain)
            $parts = $text.Split([char]0)
            if ($parts.Length -lt 2 -or $parts[1].Length -eq 0) { continue }
            if ($scope -eq [System.Security.Cryptography.DataProtectionScope]::LocalMachine) {
                # Legacy machine-scoped credential: migrate to CurrentUser and tighten the ACL.
                # If migration fails, keep the legacy file for a later retry and require credentials.
                if (-not (Save-DpapiCredential -UserName $parts[0] -Password $parts[1])) { return $null }
            }
            return @{ user = $parts[0]; password = $parts[1]; source = 'dpapi' }
        }
    } catch { }
    return $null
}

function Set-PrivateFileAcl {
    param([string]$Path)
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    $acl = New-Object System.Security.AccessControl.FileSecurity
    $acl.SetAccessRuleProtection($true, $false)
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($identity, [System.Security.AccessControl.FileSystemRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)
    $acl.AddAccessRule($rule)
    [System.IO.File]::SetAccessControl($Path, $acl)
    $applied = [System.IO.File]::GetAccessControl($Path)
    if (-not $applied.AreAccessRulesProtected) { throw ('Private ACL was not applied to ' + $Path + '.') }
}

function Save-DpapiCredential {
    param([string]$UserName, [string]$Password)
    $tempPath = $null
    try {
        $dir = Join-Path $env:LOCALAPPDATA 'evolution-computer-use\child-session'
        [System.IO.Directory]::CreateDirectory($dir) | Out-Null
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($UserName + [char]0 + $Password)
        $protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
        $filePath = Join-Path $dir 'credential.dat'
        # Tighten the ACL before the protected bytes land; ACL failures are not swallowed.
        $tempPath = Join-Path $dir ('credential.' + [System.Guid]::NewGuid().ToString('N') + '.tmp')
        [System.IO.File]::WriteAllBytes($tempPath, [byte[]]@())
        Set-PrivateFileAcl -Path $tempPath
        [System.IO.File]::WriteAllBytes($tempPath, $protected)
        if (Test-Path -LiteralPath $filePath) {
            [System.IO.File]::Replace($tempPath, $filePath, $null)
        } else {
            [System.IO.File]::Move($tempPath, $filePath)
        }
        $tempPath = $null
        Set-PrivateFileAcl -Path $filePath
        return $true
    } catch {
        if ($null -ne $tempPath) {
            try { if (Test-Path -LiteralPath $tempPath) { Remove-Item -LiteralPath $tempPath -Force -ErrorAction SilentlyContinue } } catch { }
        }
        return $false
    }
}

# Tool-owned credential target only. The user's own TERMSRV/localhost
# Windows Credential Manager entry is never read, overwritten or deleted.
function Get-SavedCredential {
    $credUser = ''; $credPassword = ''
    try {
        if ([ChildSessionCredentialNative]::TryReadCredential('evolution-cu/child-session/localhost', [ref]$credUser, [ref]$credPassword)) {
            if ($credPassword.Length -gt 0) { return @{ user = $credUser; password = $credPassword; source = 'credential-manager' } }
        }
    } catch { }
    return (Get-DpapiCredential)
}

# Tool-owned credential target only: never delete the user's own RDP entry.
function Clear-SavedCredential {
    try { [ChildSessionCredentialNative]::DeleteCredential('evolution-cu/child-session/localhost') } catch { }
    try {
        $path = Join-Path $env:LOCALAPPDATA 'evolution-computer-use\child-session\credential.dat'
        if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue }
    } catch { }
    Remove-EmptyCredentialSubkey
}

function Remove-EmptyCredentialSubkey {
    # Only the tool-owned target path; the user's own RDP entry is never touched.
    $subkey = 'Software\Microsoft\Windows\CurrentVersion\Credentials\evolution-cu\child-session\localhost'
    $stopAt = 'Software\Microsoft\Windows\CurrentVersion\Credentials'
    while ($subkey -ne $stopAt -and $subkey.Contains('\')) {
        $index = $subkey.LastIndexOf('\')
        $parentPath = $subkey.Substring(0, $index)
        $leaf = $subkey.Substring($index + 1)
        $parent = $null
        try {
            $parent = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($parentPath, $true)
            if ($null -eq $parent) { return }
            $child = $parent.OpenSubKey($leaf, $false)
            if ($null -eq $child) { return }
            $empty = ($child.SubKeyCount -eq 0 -and $child.ValueCount -eq 0)
            $child.Close()
            if (-not $empty) { return }
            $parent.DeleteSubKey($leaf, $false)
        } catch {
            return
        } finally {
            if ($null -ne $parent) { $parent.Close() }
        }
        $subkey = $parentPath
    }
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
    param([string]$UserName, [string]$Detail = '')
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
    $msg = 'Enter this Windows account password (not the Hello PIN) for the local child session.'
    if (-not [string]::IsNullOrWhiteSpace($Detail)) {
        $msg = $msg + "`nLast error: " + $Detail
    }
    $info.pszMessageText = $msg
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
    try { if ($outAuth -ne [IntPtr]::Zero) { [System.Runtime.InteropServices.Marshal]::FreeCoTaskMem($outAuth) } } catch { }
    if (-not $ok) { return $null }
    return @{ user = $userBuf.ToString(); domain = $domainBuf.ToString(); password = $passwordBuf.ToString(); save = ($save -ne 0) }
}

function Get-ChildSessionShellProgram {
    # The child session must not run the user's logon startup entries: explorer is
    # what launches HKCU Run entries (Steam, QQ, WeChat), and a single-instance
    # program started here takes over from the main session. Start a hidden idle
    # PowerShell as this session's shell instead of explorer: the desktop still
    # exists for screenshots and input, but explorer never reads the Run list here.
    $shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    if (-not (Test-Path -LiteralPath $shell)) { $shell = 'powershell.exe' }
    return ('"' + $shell + '" -NoProfile -NonInteractive -WindowStyle Hidden -Command "Start-Sleep -Seconds 31536000"')
}

function Set-ChildSessionShellProgram {
    param([string]$Program)
    if ([string]::IsNullOrWhiteSpace($Program)) { return $false }
    try { $script:RdpOcx.SecuredSettings.StartProgram = $Program; return $true } catch { }
    try { $script:RdpOcx.SecuredSettings2.StartProgram = $Program; return $true } catch { }
    try { $script:RdpOcx.SecuredSettings3.StartProgram = $Program; return $true } catch { }
    return $false
}

function Test-ChildSessionDesktopReady {
    param([int]$SessionId)
    if ($SessionId -le 0) { return $false }
    try {
        # Ready = the session has an interactive shell. New child sessions run our
        # hidden idle PowerShell instead of explorer (so HKCU Run entries never
        # launch in the child session); a warm-reused older session still has
        # explorer.
        $shell = @(Get-Process -Name explorer,powershell -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -eq $SessionId })
        return ($shell.Count -gt 0)
    } catch { return $false }
}

function Test-RdpClientConnected {
    try {
        if ($null -eq $script:RdpOcx) { return $false }
        return [bool]$script:RdpOcx.Connected
    } catch { return $false }
}

function Test-ChildSessionConnectionReady {
    param([int]$SessionId, [int]$PreviousSessionId = -1, [bool]$RequireRdpConnected = $false)
    if ($SessionId -le 0) { return $false }
    # WTSGetChildSessionId keeps returning a stale session left by an earlier attempt
    # until the new child session exists, so the previous id never proves a new session.
    if ($SessionId -eq $PreviousSessionId) { return $false }
    if (-not (Test-ChildSessionDesktopReady -SessionId $SessionId)) { return $false }
    if ($RequireRdpConnected -and -not (Test-RdpClientConnected)) { return $false }
    return $true
}

function Get-RdpDisconnectHint {
    param([int]$ReasonCode)
    switch ($ReasonCode) {
        516 { return 'connection refused or port unreachable' }
        2055 { return 'logon failed (wrong password or policy)' }
        2308 { return 'socket closed' }
        260 { return 'DNS lookup failed' }
        518 { return 'out of memory' }
        2822 { return 'encryption error' }
        8199 { return 'SSL/TLS handshake failed (cert trust or CredSSP)' }
        4 { return 'internal disconnect or cancelled' }
        default { return 'connection failed' }
    }
}

function Get-RdpConnectedState {
    try {
        if ($null -eq $script:RdpOcx) { return -1 }
        return [int]$script:RdpOcx.Connected
    } catch { return -1 }
}

function Get-RecentRdpDisconnectReason {
    param([DateTime]$Since)
    try {
        $ev = Get-WinEvent -FilterHashtable @{
            LogName = 'Microsoft-Windows-TerminalServices-RDPClient/Operational'
            Id = 1026
            StartTime = $Since
        } -MaxEvents 1 -ErrorAction SilentlyContinue
        if ($null -eq $ev) { return 0 }
        $msg = [string]$ev.Message
        if ($msg -match '=\s*(\d+)\)') {
            return [int]$Matches[1]
        }
    } catch { }
    return 0
}

function Wait-ChildSessionConnected {
    param([int]$TimeoutSeconds, [int]$PreviousSessionId = -1, [switch]$RequireRdpConnected)
    $startLocal = (Get-Date).AddMilliseconds(-500)
    $deadline = [DateTime]::UtcNow.AddSeconds($TimeoutSeconds)
    $nextLogPoll = [DateTime]::UtcNow.AddSeconds(2)
    $requireClient = [bool]$RequireRdpConnected
    while ([DateTime]::UtcNow -lt $deadline) {
        [System.Windows.Forms.Application]::DoEvents()
        $sid = [ChildSessionNative]::ChildSessionId()
        if (Test-ChildSessionConnectionReady -SessionId $sid -PreviousSessionId $PreviousSessionId -RequireRdpConnected $requireClient) { return $sid }
        $ev = Get-Event -SourceIdentifier 'EvocuRdpDisconnected' -ErrorAction SilentlyContinue | Select-Object -Last 1
        if ($null -ne $ev) {
            try { $script:LastDisconnectCode = [int]$ev.SourceEventArgs.discReason } catch { $script:LastDisconnectCode = -1 }
            Remove-Event -SourceIdentifier 'EvocuRdpDisconnected' -ErrorAction SilentlyContinue
        }
        if ($script:LastDisconnectCode -ne 0) {
            $hint = Get-RdpDisconnectHint -ReasonCode $script:LastDisconnectCode
            $script:LastConnectError = 'RDP disconnected (reasonCode=' + $script:LastDisconnectCode + ', ' + $hint + ').'
            return -1
        }
        $state = Get-RdpConnectedState
        if ($state -eq 2 -or $state -eq 1) {
            $script:ConnectSawConnecting = $true
        } elseif ($script:ConnectSawConnecting -and $state -eq 0) {
            $ext = 0
            try { $ext = [int]$script:RdpOcx.ExtendedDisconnectReason } catch { }
            $script:LastConnectError = 'RDP disconnected before session became ready (extendedReason=' + $ext + ').'
            return -1
        }
        if ([DateTime]::UtcNow -ge $nextLogPoll) {
            $nextLogPoll = [DateTime]::UtcNow.AddSeconds(2)
            $logCode = Get-RecentRdpDisconnectReason -Since $startLocal
            if ($logCode -ne 0) {
                $hint = Get-RdpDisconnectHint -ReasonCode $logCode
                $script:LastConnectError = 'RDP disconnected (reasonCode=' + $logCode + ', ' + $hint + ').'
                return -1
            }
        }
        Start-Sleep -Milliseconds 200
    }
    [System.Windows.Forms.Application]::DoEvents()
    $last = [ChildSessionNative]::ChildSessionId()
    if (Test-ChildSessionConnectionReady -SessionId $last -PreviousSessionId $PreviousSessionId -RequireRdpConnected $requireClient) { return $last }
    if ([string]::IsNullOrWhiteSpace($script:LastConnectError)) {
        $lastState = Get-RdpConnectedState
        $lastExt = 0
        try { $lastExt = [int]$script:RdpOcx.ExtendedDisconnectReason } catch { }
        $script:LastConnectError = 'Timed out waiting for child session connection (' + $TimeoutSeconds + 's) [sid=' + $last + ', prev=' + $PreviousSessionId + ', rdpState=' + $lastState + ', extReason=' + $lastExt + '].'
    }
    return -1
}

function Reset-RdpClientState {
    try {
        if ($null -ne $script:RdpOcx -and [int]$script:RdpOcx.Connected -ne 0) {
            $script:RdpOcx.Disconnect()
            $end = [DateTime]::UtcNow.AddSeconds(3)
            while ([DateTime]::UtcNow -lt $end -and [int]$script:RdpOcx.Connected -ne 0) {
                [System.Windows.Forms.Application]::DoEvents()
                Start-Sleep -Milliseconds 100
            }
        }
    } catch { }
}

function Set-RdpCredentials {
    param([string]$UserName, [string]$Password, [string]$Domain = '')
    try { $script:RdpOcx.UserName = $UserName } catch { }
    try { $script:RdpOcx.Domain = $Domain } catch { }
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

    # Warm reuse: a child session left alive by an earlier host may be reused, but only
    # after this host's RDP client really connects to it. Never report ready on the WTS id alone.
    $existing = [ChildSessionNative]::ChildSessionId()
    $reuseExisting = ($existing -gt 0 -and [ChildSessionNative]::IsSessionConnected($existing))

    $ocx = $script:Rdp.Ocx
    $enabled = [ChildSessionNative]::EnableChildSession($ocx)
    if (-not $enabled) { throw 'ConnectToChildSession could not be enabled.' }
    $rdpPort = Get-ConfiguredRdpPort
    try {
        $script:RdpOcx.Server = 'localhost'
        $script:RdpOcx.DesktopWidth = $Width
        $script:RdpOcx.DesktopHeight = $Height
        $script:RdpOcx.ColorDepth = 32
        $script:RdpOcx.AdvancedSettings2.RDPPort = $rdpPort
        $script:RdpOcx.AdvancedSettings2.SmartSizing = $true
        $script:RdpOcx.AdvancedSettings2.DisplayConnectionBar = $false
        $script:RdpOcx.AdvancedSettings2.RedirectDrives = $false
        $script:RdpOcx.AdvancedSettings2.RedirectPrinters = $false
        $script:RdpOcx.AdvancedSettings2.EnableAutoReconnect = $false
    } catch { }
    try { $script:RdpOcx.AdvancedSettings7.RDPPort = $rdpPort } catch { }
    try { $script:RdpOcx.AdvancedSettings5.AuthenticationLevel = 0 } catch { }
    try { $script:RdpOcx.AdvancedSettings9.AuthenticationLevel = 0 } catch { }
    try { $script:RdpOcx.AdvancedSettings7.EnableCredSspSupport = $true } catch { }
    try { $script:RdpOcx.AdvancedSettings9.EnableCredSspSupport = $true } catch { }
    # Start the child session without explorer so the user's Run startup entries
    # (Steam, QQ, WeChat, ...) never launch in it and cannot displace the main
    # session's running copies.
    $script:ChildSessionShellApplied = $false
    try { $script:ChildSessionShellApplied = Set-ChildSessionShellProgram -Program (Get-ChildSessionShellProgram) } catch { }
    [void](Set-LoopbackCertificateTrust)

    # L1: UseCurrentToken - attempt with the current logon token first, no password.
    $script:CredentialLevel = 'current-token'
    try { Set-RdpCredentials -UserName '' -Password '' } catch { }
    $script:LastConnectError = ''
    $script:LastDisconnectCode = 0
    $script:ConnectSawConnecting = $false
    Remove-Event -SourceIdentifier 'EvocuRdpDisconnected' -ErrorAction SilentlyContinue
    try { $script:RdpOcx.Connect() } catch { $script:LastConnectError = $_.Exception.Message }
    $waitPrevious = $existing
    if ($reuseExisting) { $waitPrevious = -1 }
    $l1Timeout = [Math]::Min(8, $ConnectTimeoutSeconds)
    $sid = Wait-ChildSessionConnected -TimeoutSeconds $l1Timeout -PreviousSessionId $waitPrevious -RequireRdpConnected:$reuseExisting
    if ($sid -gt 0) {
        if ($reuseExisting -and $sid -eq $existing) { $script:Reused = $true }
        return (Complete-ChildSessionConnect -SessionId $sid -Preview $Preview)
    }
    Reset-RdpClientState

    # L2: saved credential from the tool-owned Credential Manager target, then CurrentUser DPAPI.
    $saved = Get-SavedCredential
    if ($null -ne $saved) {
        if ($saved['source'] -eq 'dpapi') { $script:CredentialLevel = 'dpapi' } else { $script:CredentialLevel = 'credential-manager' }
        Reset-RdpClientState
        try { Set-RdpCredentials -UserName $saved['user'] -Password $saved['password'] } catch { }
        $previous = [ChildSessionNative]::ChildSessionId()
        $script:LastConnectError = ''
        $script:LastDisconnectCode = 0
        $script:ConnectSawConnecting = $false
        Remove-Event -SourceIdentifier 'EvocuRdpDisconnected' -ErrorAction SilentlyContinue
        try { $script:RdpOcx.Connect() } catch { $script:LastConnectError = $_.Exception.Message }
        $waitPrevious = $previous
        if ($reuseExisting) { $waitPrevious = -1 }
        $sid = Wait-ChildSessionConnected -TimeoutSeconds $ConnectTimeoutSeconds -PreviousSessionId $waitPrevious -RequireRdpConnected:$reuseExisting
        if ($sid -gt 0) {
            if ($reuseExisting -and $sid -eq $existing) { $script:Reused = $true }
            return (Complete-ChildSessionConnect -SessionId $sid -Preview $Preview)
        }
        Clear-SavedCredential
    }

    # L3: CredUI prompt with the locked user name prefilled.
    $lockedName = Get-LockedUserName
    $attempt = 0
    while ($attempt -lt 3) {
        $attempt = $attempt + 1
        $cred = Request-CredUiCredential -UserName $lockedName -Detail $script:LastConnectError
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
        Reset-RdpClientState
        try { Set-RdpCredentials -UserName $cred.user -Password $cred.password -Domain $cred.domain } catch { }
        $previous = [ChildSessionNative]::ChildSessionId()
        $script:LastConnectError = ''
        $script:LastDisconnectCode = 0
        $script:ConnectSawConnecting = $false
        Remove-Event -SourceIdentifier 'EvocuRdpDisconnected' -ErrorAction SilentlyContinue
        try { $script:RdpOcx.Connect() } catch { $script:LastConnectError = $_.Exception.Message }
        $waitPrevious = $previous
        if ($reuseExisting) { $waitPrevious = -1 }
        $sid = Wait-ChildSessionConnected -TimeoutSeconds $ConnectTimeoutSeconds -PreviousSessionId $waitPrevious -RequireRdpConnected:$reuseExisting
        if ($sid -gt 0) {
            if ($reuseExisting -and $sid -eq $existing) { $script:Reused = $true }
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
                            if (-not $okConnect) { Restore-LoopbackCertificateTrust }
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
                            Restore-LoopbackCertificateTrust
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
                        if ($null -ne $script:Rdp) { Reset-RdpClientState }
                        $script:Connected = $false
                        $script:ChildSessionId = -1
                        $script:PreviewVisible = $false
                        $script:CredentialLevel = 'none'
                        $script:TermServiceProcessId = 0
                        $script:Reused = $false
                        Set-PreviewVisible -Visible $false
                        Restore-LoopbackCertificateTrust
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
                Stop-ChromeWatch
                Set-PreviewVisible -Visible $false
                Restore-LoopbackCertificateTrust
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
    Stop-ChromeWatch
    Restore-LoopbackCertificateTrust
    $script:AllowFormClose = $true
    if ($null -ne $script:Rdp) { Reset-RdpClientState }
    try { if ($null -ne $script:Form) { $script:Form.Close() } } catch { }
}

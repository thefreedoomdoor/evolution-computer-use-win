# child-session-env.ps1 - Child Session environment probe and repair for Windows.
# -Action probe  : read-only diagnostics, one JSON object on stdout, exit 0.
# -Action repair : writes system settings; requires an elevated administrator session.
#                  If the process is not elevated it exits 1 with a message on stderr.
param(
    [string]$Action = 'probe',
    [int]$FrameRate = 60,
    [switch]$ConfirmChanges
)

$ErrorActionPreference = 'Stop'

$script:CurrentVersionKey = 'SOFTWARE\Microsoft\Windows NT\CurrentVersion'
$script:TerminalServerKey = 'SYSTEM\CurrentControlSet\Control\Terminal Server'
$script:RdpTcpKey = 'SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp'
$script:WinStationsKey = 'SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations'
$script:PolicyKey = 'SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services'
$script:TermServiceParamsKey = 'SYSTEM\CurrentControlSet\Services\TermService\Parameters'
$script:LsaKey = 'SYSTEM\CurrentControlSet\Control\Lsa'
$script:PasswordLessKey = 'SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device'
$script:LogonUiKey = 'SOFTWARE\Microsoft\Windows\CurrentVersion\Authentication\LogonUI'
$script:ManagedCredentialTarget = 'evolution-cu/child-session/localhost'
$script:ManagedCredentialSubKey = 'Software\Microsoft\Windows\CurrentVersion\Credentials\evolution-cu\child-session\localhost'
$script:HardwareGpuValue = 'bEnumerateHWBeforeSW'
$script:AvcHardwareEncodeValue = 'AVCHardwareEncodePreferred'
$script:ImageQualityValue = 'ImageQuality'
$script:DwmFrameIntervalValue = 'DWMFRAMEINTERVAL'
$script:FirewallRuleName = 'ECU Child Session RDP 3389'

function Get-RegistryValue {
    param([string]$SubKey, [string]$Name)
    $key = $null
    try {
        $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($SubKey, $false)
        if ($null -eq $key) { return $null }
        return $key.GetValue($Name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
    } catch {
        return $null
    } finally {
        if ($null -ne $key) { $key.Close() }
    }
}

function Get-RegistryString {
    param([string]$SubKey, [string]$Name)
    $value = Get-RegistryValue $SubKey $Name
    if ($null -eq $value) { return $null }
    return [string]$value
}

function Get-RegistryDword {
    param([string]$SubKey, [string]$Name)
    $value = Get-RegistryValue $SubKey $Name
    if ($null -eq $value) { return $null }
    $parsed = 0
    if ([int]::TryParse([string]$value, [ref]$parsed)) { return $parsed }
    return $null
}

function Test-RegistryKeyExists {
    param([string]$SubKey)
    $key = $null
    try {
        $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($SubKey, $false)
        if ($null -eq $key) { return $false }
        return $true
    } catch {
        return $false
    } finally {
        if ($null -ne $key) { $key.Close() }
    }
}

function Initialize-Native {
    $source = @'
using System;
using System.Runtime.InteropServices;

public static class ChildEnvNative
{
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern IntPtr LoadLibrary(string lpFileName);
    [DllImport("kernel32.dll", CharSet = CharSet.Ansi, SetLastError = true)]
    public static extern IntPtr GetProcAddress(IntPtr hModule, string lpProcName);
    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentProcessId();
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool ProcessIdToSessionId(uint dwProcessId, out uint pSessionId);
    [DllImport("kernel32.dll")]
    public static extern uint WTSGetActiveConsoleSessionId();
    [DllImport("wtsapi32.dll", SetLastError = true)]
    public static extern bool WTSEnableChildSessions(bool bEnable);
    [DllImport("wtsapi32.dll", SetLastError = true)]
    public static extern bool WTSIsChildSessionsEnabled(out bool pbEnabled);
    [DllImport("wtsapi32.dll", SetLastError = true)]
    public static extern bool WTSGetChildSessionId(out uint pSessionId);
    [DllImport("wtsapi32.dll", SetLastError = true)]
    public static extern bool WTSQueryUserToken(uint SessionId, out IntPtr phToken);
    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetProductInfo(int dwOSMajorVersion, int dwOSMinorVersion, int dwSpMajorVersion, int dwSpMinorVersion, out uint pdwReturnedProductType);
    [DllImport("slc.dll", CharSet = CharSet.Unicode)]
    public static extern int SLGetWindowsInformationDWORD(string pwszValueName, out uint pdwValue);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredReadW(string target, uint type, uint flags, out IntPtr credentialPtr);
    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredDeleteW(string target, uint type, uint flags);
    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern void CredFree(IntPtr buffer);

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

    public static bool HasExport(IntPtr module, string name)
    {
        return module != IntPtr.Zero && GetProcAddress(module, name) != IntPtr.Zero;
    }

    public static int QueryChildSessionsEnabled()
    {
        try { bool enabled; if (WTSIsChildSessionsEnabled(out enabled)) return enabled ? 1 : 0; } catch { }
        return -1;
    }

    public static int QueryChildSessionId()
    {
        try { uint id; if (WTSGetChildSessionId(out id)) return unchecked((int)id); } catch { }
        return -1;
    }

    public static int QueryCurrentSessionId()
    {
        try { uint id; if (ProcessIdToSessionId(GetCurrentProcessId(), out id)) return unchecked((int)id); } catch { }
        return -1;
    }

    public static int QueryProductType(int major, int minor)
    {
        try { uint value; if (GetProductInfo(major, minor, 0, 0, out value)) return unchecked((int)value); } catch { }
        return -1;
    }

    public static int QueryAllowRemoteConnections()
    {
        try { uint value; int hr = SLGetWindowsInformationDWORD("TerminalServices-RemoteConnectionManager-AllowRemoteConnections", out value); if (hr == 0) return unchecked((int)value); } catch { }
        return -1;
    }

    public static bool HasCredential(string target)
    {
        IntPtr ptr;
        if (!CredReadW(target, 1, 0, out ptr)) return false;
        CredFree(ptr);
        return true;
    }

    public static string ReadCredentialUserName(string target)
    {
        IntPtr ptr;
        if (!CredReadW(target, 1, 0, out ptr)) return null;
        try {
            CREDENTIALW cred = (CREDENTIALW)Marshal.PtrToStructure(ptr, typeof(CREDENTIALW));
            return cred.UserName ?? "";
        } finally {
            CredFree(ptr);
        }
    }

    public static bool DeleteCredential(string target)
    {
        return CredDeleteW(target, 1, 0);
    }
}
'@
    Add-Type -TypeDefinition $source -Language CSharp -ErrorAction Stop
}

function Test-IsAdministrator {
    try {
        $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object System.Security.Principal.WindowsPrincipal($identity)
        return $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch {
        return $false
    }
}

function ConvertTo-LogonProviderKind {
    param([string]$Provider)
    if ([string]::IsNullOrWhiteSpace($Provider)) { return 'missing' }
    $normalized = $Provider.Trim().ToLowerInvariant()
    switch ($normalized) {
        '{60b78e88-ead8-445c-9cfd-0b87f74ea6cd}' { return 'password' }
        '{d6886603-9d2f-4eb2-b667-1971041fa96b}' { return 'hello-ngc' }
        '{cb82ea12-9f71-446d-89e1-8d0924e1256e}' { return 'hello-pin' }
        '{2135f72a-90b5-4ed3-a7f1-8bb705ac276a}' { return 'picture' }
        '{8af662bf-65a0-4d0a-a540-a338a999d36f}' { return 'face' }
        '{bec09223-b018-416d-a0ac-523971b639f5}' { return 'biometric' }
        default { return 'other' }
    }
}

function Get-AccountInfo {
    $provider = Get-RegistryString $script:LogonUiKey 'LastLoggedOnProvider'
    $lastUser = Get-RegistryString $script:LogonUiKey 'LastLoggedOnUser'
    $kind = ConvertTo-LogonProviderKind $provider
    $domain = $env:USERDOMAIN
    $computer = $env:COMPUTERNAME
    $identityName = ''
    try { $identityName = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name } catch { $identityName = '' }
    $accountType = 'local'
    if ($null -ne $domain -and $domain -eq 'AzureAD') { $accountType = 'entra' }
    elseif ($null -ne $lastUser -and $lastUser -match '^(?i)AzureAD\\') { $accountType = 'entra' }
    elseif ($null -ne $domain -and $domain -eq 'MicrosoftAccount') { $accountType = 'microsoft' }
    elseif ($null -ne $lastUser -and $lastUser -match '^(?i)MicrosoftAccount\\') { $accountType = 'microsoft' }
    elseif ($null -ne $identityName -and $identityName -match '^(?i)MicrosoftAccount\\') { $accountType = 'microsoft' }
    elseif ($null -ne $domain -and $null -ne $computer -and $domain -ne $computer) { $accountType = 'domain' }
    $accountName = $lastUser
    if ([string]::IsNullOrWhiteSpace($accountName)) {
        if ($null -ne $domain -and $null -ne $env:USERNAME) { $accountName = $domain + '\' + $env:USERNAME }
    }
    $helloPinConfigured = $null
    if ($kind -eq 'hello-ngc' -or $kind -eq 'hello-pin') { $helloPinConfigured = $true }
    elseif ($kind -eq 'password' -or $kind -eq 'picture' -or $kind -eq 'face' -or $kind -eq 'biometric') { $helloPinConfigured = $false }
    return [ordered]@{
        accountType = $accountType
        accountName = $accountName
        lastLoggedOnProvider = $provider
        lastLogonProviderKind = $kind
        helloPinConfigured = $helloPinConfigured
    }
}

function Get-CurrentUserKeyState {
    param([string]$SubKey)
    $key = $null
    try {
        $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($SubKey, $false)
        if ($null -eq $key) { return 'missing' }
        if ($key.SubKeyCount -eq 0 -and $key.ValueCount -eq 0) { return 'empty' }
        return 'present'
    } catch {
        return 'unknown'
    } finally {
        if ($null -ne $key) { $key.Close() }
    }
}

function Get-ManagedCredentialInfo {
    $cmPresent = $false
    $cmUser = $null
    try {
        if ([ChildEnvNative]::HasCredential($script:ManagedCredentialTarget)) {
            $cmPresent = $true
            $cmUser = [ChildEnvNative]::ReadCredentialUserName($script:ManagedCredentialTarget)
        }
    } catch { }
    $dpapiPath = $null
    if ($null -ne $env:LOCALAPPDATA) { $dpapiPath = Join-Path $env:LOCALAPPDATA 'evolution-computer-use\child-session\credential.dat' }
    $dpapiPresent = $false
    if ($null -ne $dpapiPath) { try { $dpapiPresent = Test-Path -LiteralPath $dpapiPath } catch { $dpapiPresent = $false } }
    $currentLeaf = $env:USERNAME
    $lastUser = Get-RegistryString $script:LogonUiKey 'LastLoggedOnUser'
    if ($null -ne $lastUser -and $lastUser.Contains('\')) { $lastUser = $lastUser.Substring($lastUser.LastIndexOf('\') + 1) }
    $stale = $false
    if ($cmPresent) {
        $storedLeaf = $cmUser
        if ($null -ne $storedLeaf -and $storedLeaf.Contains('\')) { $storedLeaf = $storedLeaf.Substring($storedLeaf.LastIndexOf('\') + 1) }
        if ([string]::IsNullOrWhiteSpace($storedLeaf)) { $stale = $true }
        elseif (-not [string]::Equals($storedLeaf, $currentLeaf, [System.StringComparison]::OrdinalIgnoreCase) -and -not [string]::Equals($storedLeaf, $lastUser, [System.StringComparison]::OrdinalIgnoreCase)) { $stale = $true }
    }
    $state = 'none'
    if ($cmPresent -or $dpapiPresent) { $state = 'present' }
    if ($stale) { $state = 'stale' }
    return [ordered]@{
        savedCredentialState = $state
        credentialSubkeyState = (Get-CurrentUserKeyState $script:ManagedCredentialSubKey)
        credentialManagerPresent = $cmPresent
        dpapiFilePresent = $dpapiPresent
        storedUserName = $cmUser
    }
}

function Format-OsDisplayName {
    param([string]$ProductName, [int]$Build, [bool]$Is64Bit, [string]$EditionId, [int]$Major, [int]$Minor)
    $name = ''
    if ($null -ne $ProductName) { $name = $ProductName.Trim() }
    if ($name.Length -gt 0) {
        if ($Build -ge 22000 -and $name.StartsWith('Windows 10', [System.StringComparison]::OrdinalIgnoreCase)) {
            $name = 'Windows 11' + $name.Substring(10)
        }
        if (-not $Is64Bit) { $name = $name + ' (32-bit)' }
        return $name
    }
    if ($null -ne $EditionId -and $EditionId.Length -gt 0) {
        return ('Windows ' + $Major + '.' + $Minor + ' (' + $EditionId + ')')
    }
    return ('Windows ' + $Major + '.' + $Minor)
}

function ConvertTo-SessionFrameRate {
    param($Value)
    if ($null -eq $Value) { return 30 }
    try {
        $n = [int]$Value
        if ($n -gt 0 -and $n -le 8) { return 120 }
        if ($n -gt 8 -and $n -le 16) { return 60 }
    } catch { }
    return 30
}

function ConvertTo-NormalizedTermsrvPath {
    param([string]$Path)
    if ($null -eq $Path) { return $null }
    $text = $Path.Trim()
    if ($text.Length -ge 2) {
        $startsDouble = $text.StartsWith('"')
        $endsDouble = $text.EndsWith('"')
        $startsSingle = $text.StartsWith("'")
        $endsSingle = $text.EndsWith("'")
        if (($startsDouble -and $endsDouble) -or ($startsSingle -and $endsSingle)) {
            $text = $text.Substring(1, $text.Length - 2).Trim()
        }
    }
    if ($text.Length -eq 0) { return $null }
    $text = $text.Replace('/', '\')
    while ($text.Contains('\\')) { $text = $text.Replace('\\', '\') }
    return $text.ToLowerInvariant()
}

function Test-IsNativeTermsrvPath {
    param([string]$Path, [string]$Expected)
    $actual = ConvertTo-NormalizedTermsrvPath $Path
    if ($null -eq $actual) { return $false }
    $target = ConvertTo-NormalizedTermsrvPath $Expected
    if ($null -eq $target) { return $false }
    return $actual.Equals($target, [System.StringComparison]::OrdinalIgnoreCase)
}

# --- PROBE REGION: read-only. No registry writes and no WTSEnableChildSessions call below. ---
function Invoke-Probe {
    $osVersion = [Environment]::OSVersion.Version
    $major = [int]$osVersion.Major
    $minor = [int]$osVersion.Minor
    $build = [int]$osVersion.Build
    $ubrRaw = Get-RegistryDword $script:CurrentVersionKey 'UBR'
    $ubr = 0
    if ($null -ne $ubrRaw) { $ubr = [int]$ubrRaw }
    $productName = Get-RegistryString $script:CurrentVersionKey 'ProductName'
    $editionId = Get-RegistryString $script:CurrentVersionKey 'EditionID'
    $is64Bit = [Environment]::Is64BitOperatingSystem
    $isSystemVersionSupported = ($major -gt 6) -or (($major -eq 6) -and ($minor -ge 2))
    $productTypeRaw = [ChildEnvNative]::QueryProductType($major, $minor)
    $productType = $null
    if ($productTypeRaw -ge 0) { $productType = [int]$productTypeRaw }
    $displayName = Format-OsDisplayName -ProductName $productName -Build $build -Is64Bit $is64Bit -EditionId $editionId -Major $major -Minor $minor

    $wtsModule = [IntPtr]::Zero
    try { $wtsModule = [ChildEnvNative]::LoadLibrary('wtsapi32.dll') } catch { $wtsModule = [IntPtr]::Zero }
    $wtsLoaded = ($wtsModule -ne [IntPtr]::Zero)
    $wtsExports = [ordered]@{}
    $wtsMissing = @()
    foreach ($exportName in @('WTSEnableChildSessions', 'WTSGetChildSessionId', 'WTSIsChildSessionsEnabled', 'WTSQueryUserToken')) {
        $present = $false
        if ($wtsLoaded) { $present = [ChildEnvNative]::HasExport($wtsModule, $exportName) }
        $wtsExports[$exportName] = $present
        if (-not $present) { $wtsMissing += $exportName }
    }
    $wtsAllPresent = ($wtsMissing.Count -eq 0)

    $enabledRaw = [ChildEnvNative]::QueryChildSessionsEnabled()
    $childSessionsEnabled = $null
    if ($enabledRaw -ge 0) { $childSessionsEnabled = ($enabledRaw -eq 1) }
    $enabledQueryOk = ($enabledRaw -ge 0)
    $childIdRaw = [ChildEnvNative]::QueryChildSessionId()
    $childSessionId = $null
    if ($childIdRaw -ge 0) { $childSessionId = [int]$childIdRaw }
    $currentSessionRaw = [ChildEnvNative]::QueryCurrentSessionId()
    $currentSessionId = $null
    if ($currentSessionRaw -ge 0) { $currentSessionId = [int]$currentSessionRaw }
    $activeChildSession = ($null -ne $childSessionId -and $childSessionId -gt 0)

    $termInfo = Get-ServiceRecord 'TermService'
    $scheduleInfo = Get-ServiceRecord 'Schedule'
    $sessionEnvInfo = Get-ServiceRecord 'SessionEnv'
    $umRdpInfo = Get-ServiceRecord 'UmRdpService'
    $lanmanServerInfo = Get-ServiceRecord 'LanmanServer'
    $vaultSvcInfo = Get-ServiceRecord 'VaultSvc'

    $serviceDllRaw = Get-RegistryString $script:TermServiceParamsKey 'ServiceDll'
    $serviceDllExpanded = $null
    if ($null -ne $serviceDllRaw) { $serviceDllExpanded = [Environment]::ExpandEnvironmentVariables($serviceDllRaw) }
    $expectedDll = $null
    if ($null -ne $env:SystemRoot) { $expectedDll = Join-Path $env:SystemRoot 'System32\termsrv.dll' }
    $dllExists = $false
    if ($null -ne $serviceDllExpanded) { try { $dllExists = Test-Path -LiteralPath $serviceDllExpanded } catch { $dllExists = $false } }
    $serviceDllIsNative = Test-IsNativeTermsrvPath $serviceDllExpanded $expectedDll
    $rdpWrapperDetected = ($null -ne $serviceDllExpanded) -and (-not $serviceDllIsNative)

    $fDenyTSConnections = Get-RegistryDword $script:TerminalServerKey 'fDenyTSConnections'
    $fDenyTSConnectionsPolicy = Get-RegistryDword $script:PolicyKey 'fDenyTSConnections'
    $fDenyTSConnectionsEffective = $fDenyTSConnections
    if ($null -ne $fDenyTSConnectionsPolicy) { $fDenyTSConnectionsEffective = $fDenyTSConnectionsPolicy }
    $rdpPort = Get-RegistryDword $script:RdpTcpKey 'PortNumber'
    if ($null -eq $rdpPort) { $rdpPort = 3389 }
    $fEnableWinStation = Get-RegistryDword $script:RdpTcpKey 'fEnableWinStation'
    $securityLayer = Get-RegistryDword $script:RdpTcpKey 'SecurityLayer'
    $rdpCertCount = $null
    $rdpCertValid = $null
    try {
        $certStore = New-Object System.Security.Cryptography.X509Certificates.X509Store('Remote Desktop', 'LocalMachine')
        try {
            $certStore.Open('ReadOnly')
            $now = Get-Date
            $rdpCertCount = [int]$certStore.Certificates.Count
            $hasValidCert = $false
            foreach ($c in $certStore.Certificates) {
                if ($c.HasPrivateKey -and $c.NotBefore -le $now -and $c.NotAfter -ge $now) { $hasValidCert = $true; break }
            }
            $rdpCertValid = $hasValidCert
        } finally {
            try { $certStore.Close() } catch { }
        }
    } catch { }

    $portListening = $false
    $listeningAddresses = @()
    try {
        $listeners = [System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
        foreach ($endpoint in $listeners) {
            if ($endpoint.Port -eq $rdpPort) {
                $portListening = $true
                $listeningAddresses += $endpoint.ToString()
            }
        }
    } catch { }
    $localhostLoopback = $false
    $localhostAddresses = @()
    try {
        $hostAddresses = [System.Net.Dns]::GetHostAddresses('localhost')
        foreach ($address in $hostAddresses) {
            $localhostAddresses += $address.ToString()
            if ([System.Net.IPAddress]::IsLoopback($address)) { $localhostLoopback = $true }
        }
    } catch { }

    $rdpHardwareGpu = Get-RegistryDword $script:PolicyKey $script:HardwareGpuValue
    $avcHardwareEncodePreferred = Get-RegistryDword $script:PolicyKey $script:AvcHardwareEncodeValue
    $imageQuality = Get-RegistryDword $script:PolicyKey $script:ImageQualityValue
    $dwmFrameInterval = Get-RegistryDword $script:WinStationsKey $script:DwmFrameIntervalValue
    $sessionFrameRate = ConvertTo-SessionFrameRate $dwmFrameInterval

    $devicePasswordLessBuildVersion = Get-RegistryDword $script:PasswordLessKey 'DevicePasswordLessBuildVersion'
    $limitBlankPasswordUse = Get-RegistryDword $script:LsaKey 'LimitBlankPasswordUse'
    $limitBlankPasswordUseEffective = $false
    if ($null -ne $limitBlankPasswordUse -and $limitBlankPasswordUse -eq 1) { $limitBlankPasswordUseEffective = $true }
    $blankPasswordBlocked = $false
    $accountInfo = Get-AccountInfo
    $managedCredential = Get-ManagedCredentialInfo
    $devicePasswordLessState = 'missing'
    if ($null -ne $devicePasswordLessBuildVersion) {
        if ($devicePasswordLessBuildVersion -eq 0) { $devicePasswordLessState = 'disabled' }
        elseif ($devicePasswordLessBuildVersion -eq 1) { $devicePasswordLessState = 'enabled' }
        elseif ($devicePasswordLessBuildVersion -eq 2) { $devicePasswordLessState = 'passwordless' }
        else { $devicePasswordLessState = 'other' }
    }

    $mstscaxDllPath = $null
    if ($null -ne $env:SystemRoot) { $mstscaxDllPath = Join-Path $env:SystemRoot 'System32\mstscax.dll' }
    $mstscaxDllExists = $false
    if ($null -ne $mstscaxDllPath) { try { $mstscaxDllExists = Test-Path -LiteralPath $mstscaxDllPath } catch { $mstscaxDllExists = $false } }
    $mstscaxProgId = $null
    $mstscaxClsid = $null
    foreach ($candidate in @('MsTscAx.MsTscAx.13', 'MsTscAx.MsTscAx.12', 'MsTscAx.MsTscAx.11', 'MsTscAx.MsTscAx.10', 'MsTscAx.MsTscAx.9')) {
        $classKey = $null
        try {
            $classKey = [Microsoft.Win32.Registry]::ClassesRoot.OpenSubKey($candidate + '\CLSID')
            if ($null -ne $classKey) {
                $value = $classKey.GetValue('')
                if ($null -ne $value -and [string]$value -ne '') {
                    $mstscaxProgId = $candidate
                    $mstscaxClsid = [string]$value
                    break
                }
            }
        } catch { } finally { if ($null -ne $classKey) { $classKey.Close() } }
    }
    $mstscaxAvailable = $mstscaxDllExists -and ($null -ne $mstscaxClsid)

    $pendingFileRename = Test-HasPendingFileRename
    $cbsRebootPending = Test-RegistryKeyExists ($script:CurrentVersionKey -replace '\\Windows NT\\CurrentVersion$', '\Windows\CurrentVersion\Component Based Servicing\RebootPending')
    $windowsUpdateRebootRequired = Test-RegistryKeyExists ($script:CurrentVersionKey -replace '\\Windows NT\\CurrentVersion$', '\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired')
    $rebootPending = $pendingFileRename -or $cbsRebootPending -or $windowsUpdateRebootRequired

    $isHomeEdition = $false
    $allowRemoteConnections = $null
    $allowRaw = [ChildEnvNative]::QueryAllowRemoteConnections()
    if ($allowRaw -ge 0) { $allowRemoteConnections = [int]$allowRaw }
    if ($null -ne $allowRemoteConnections) {
        $isHomeEdition = ($allowRemoteConnections -eq 0)
    } elseif ($null -ne $productType -and (Test-HomeProductType $productType)) {
        $isHomeEdition = $true
    } elseif ($null -ne $editionId -and ($editionId -match '(?i)^(Core|Cloud|Home|Starter)')) {
        $isHomeEdition = $true
    }
    $homeEditionNote = $null
    if ($isHomeEdition) { $homeEditionNote = 'Windows Home edition: the child session may be unavailable (diagnostic only, not a blocker).' }

    $isSupported = $is64Bit -and $isSystemVersionSupported -and $wtsAllPresent
    $isAdmin = Test-IsAdministrator

    $diagnostics = @()
    if (-not $is64Bit) { $diagnostics += 'Not a 64-bit Windows operating system.' }
    if (-not $isSystemVersionSupported) { $diagnostics += 'Windows version is below 6.2.' }
    if (-not $wtsLoaded) { $diagnostics += 'wtsapi32.dll is not loaded.' }
    if (-not $wtsAllPresent) { $diagnostics += ('Missing wtsapi32 exports: ' + ($wtsMissing -join ', ')) }
    if ($enabledRaw -ge 0 -and $enabledRaw -ne 1) { $diagnostics += 'Child sessions are disabled.' }
    if ($enabledRaw -lt 0) { $diagnostics += 'WTSIsChildSessionsEnabled query failed.' }
    if ($null -eq $fDenyTSConnections -or $fDenyTSConnections -ne 0) { $diagnostics += 'fDenyTSConnections is not 0.' }
    if (-not $portListening) { $diagnostics += 'RDP port is not listening.' }
    if (-not $localhostLoopback) { $diagnostics += 'localhost does not resolve to a loopback address.' }
    if ($null -ne $rdpCertCount -and $rdpCertCount -eq 0) { $diagnostics += 'Remote Desktop TLS certificate store is empty.' }
    elseif ($null -ne $rdpCertValid -and -not $rdpCertValid) { $diagnostics += 'Remote Desktop TLS certificate store has no valid certificate with private key.' }
    if ($sessionEnvInfo.exists -and $sessionEnvInfo.status -ne 'Running') { $diagnostics += ('SessionEnv service is not running (' + $sessionEnvInfo.status + ').') }
    if ($umRdpInfo.exists -and $umRdpInfo.status -ne 'Running') { $diagnostics += ('UmRdpService service is not running (' + $umRdpInfo.status + ').') }
    if ($lanmanServerInfo.exists -and $lanmanServerInfo.status -ne 'Running') { $diagnostics += ('LanmanServer service is not running (' + $lanmanServerInfo.status + ').') }
    if ($vaultSvcInfo.exists -and $vaultSvcInfo.status -ne 'Running') { $diagnostics += ('VaultSvc service is not running (' + $vaultSvcInfo.status + ').') }
    if ($null -eq $rdpHardwareGpu -or $rdpHardwareGpu -ne 1) { $diagnostics += 'RDP hardware GPU policy is not enabled.' }
    if ($null -eq $avcHardwareEncodePreferred -or $avcHardwareEncodePreferred -ne 1) { $diagnostics += 'AVCHardwareEncodePreferred is not 1.' }
    if ($null -eq $imageQuality -or $imageQuality -ne 2) { $diagnostics += 'ImageQuality is not 2.' }
    if ($null -ne $devicePasswordLessBuildVersion -and $devicePasswordLessBuildVersion -eq 2) { $diagnostics += 'DevicePasswordLessBuildVersion is 2.' }
    if ($blankPasswordBlocked) { $diagnostics += 'Blank password account policy blocks network logon.' }
    if ($accountInfo['accountType'] -eq 'microsoft') { $diagnostics += 'Account type is Microsoft account (Windows Hello may require a password for child sessions).' }
    if ($accountInfo['helloPinConfigured'] -eq $true) { $diagnostics += 'Last interactive logon used Windows Hello (NGC/PIN).' }
    if ($managedCredential['savedCredentialState'] -eq 'stale') { $diagnostics += 'Stale tool-owned credential detected.' }
    if ($managedCredential['credentialSubkeyState'] -eq 'empty') { $diagnostics += 'Empty tool-owned credential registry subkey detected.' }
    if ($rebootPending) { $diagnostics += 'A reboot is pending.' }
    $issues = @($diagnostics)

    $summary = [ordered]@{
        isWindows64Bit = $is64Bit
        isSystemVersionSupported = $isSystemVersionSupported
        systemVersionDisplay = $displayName
        isAdministrator = $isAdmin
        isChildSessionsEnabled = [bool]$childSessionsEnabled
        isRdpHardwareGpuEnabled = ($rdpHardwareGpu -eq 1)
        sessionFrameRate = $sessionFrameRate
        termServiceStatus = $termInfo.status
        isTermServiceRunning = ($termInfo.status -eq 'Running')
        scheduleServiceStatus = $scheduleInfo.status
        isScheduleServiceRunning = ($scheduleInfo.status -eq 'Running')
        activeChildSessionId = $childSessionId
        isAgentConnected = $false
        diagnosticMessages = @($diagnostics)
    }

    $result = [ordered]@{
        schemaVersion = 1
        ok = $true
        action = 'probe'
        collectedAt = [DateTime]::UtcNow.ToString('o')
        isAdministrator = $isAdmin
        os = [ordered]@{
            is64Bit = $is64Bit
            major = $major
            minor = $minor
            build = $build
            revision = $ubr
            version = ('' + $major + '.' + $minor + '.' + $build + '.' + $ubr)
            isSystemVersionSupported = $isSystemVersionSupported
            isSupported = $isSupported
            productName = $productName
            editionId = $editionId
            productType = $productType
            displayName = $displayName
            isWindows11 = ($build -ge 22000)
            isHomeEdition = $isHomeEdition
            allowRemoteConnections = $allowRemoteConnections
            homeEditionNote = $homeEditionNote
        }
        wtsapi32 = [ordered]@{
            loaded = $wtsLoaded
            exports = $wtsExports
            allPresent = $wtsAllPresent
            missingExports = $wtsMissing
        }
        childSessions = [ordered]@{
            enabled = $childSessionsEnabled
            enabledQueryOk = $enabledQueryOk
            childSessionId = $childSessionId
            currentSessionId = $currentSessionId
        }
        activeChildSession = $activeChildSession
        services = [ordered]@{
            termService = $termInfo
            schedule = $scheduleInfo
            sessionEnv = $sessionEnvInfo
            umRdpService = $umRdpInfo
            lanmanServer = $lanmanServerInfo
            vaultSvc = $vaultSvcInfo
        }
        termServiceDll = [ordered]@{
            raw = $serviceDllRaw
            expanded = $serviceDllExpanded
            expected = $expectedDll
            exists = $dllExists
            isNative = $serviceDllIsNative
            rdpWrapperDetected = $rdpWrapperDetected
        }
        rdp = [ordered]@{
            fDenyTSConnections = $fDenyTSConnections
            fDenyTSConnectionsPolicy = $fDenyTSConnectionsPolicy
            fDenyTSConnectionsEffective = $fDenyTSConnectionsEffective
            portNumber = $rdpPort
            fEnableWinStation = $fEnableWinStation
            portListening = $portListening
            listeningAddresses = $listeningAddresses
            localhostResolvesLoopback = $localhostLoopback
            localhostAddresses = $localhostAddresses
            securityLayer = $securityLayer
            certCount = $rdpCertCount
            certValid = $rdpCertValid
        }
        graphics = [ordered]@{
            enumerateHwBeforeSw = $rdpHardwareGpu
            avcHardwareEncodePreferred = $avcHardwareEncodePreferred
            imageQuality = $imageQuality
            dwmFrameInterval = $dwmFrameInterval
            sessionFrameRate = $sessionFrameRate
        }
        login = [ordered]@{
            devicePasswordLessBuildVersion = $devicePasswordLessBuildVersion
            devicePasswordLessState = $devicePasswordLessState
            limitBlankPasswordUse = $limitBlankPasswordUse
            limitBlankPasswordUseEffective = $limitBlankPasswordUseEffective
            blankPasswordBlocked = $blankPasswordBlocked
            accountType = $accountInfo['accountType']
            accountName = $accountInfo['accountName']
            lastLoggedOnProvider = $accountInfo['lastLoggedOnProvider']
            lastLogonProviderKind = $accountInfo['lastLogonProviderKind']
            helloPinConfigured = $accountInfo['helloPinConfigured']
            savedCredentialState = $managedCredential['savedCredentialState']
            credentialSubkeyState = $managedCredential['credentialSubkeyState']
        }
        mstscax = [ordered]@{
            dllPath = $mstscaxDllPath
            dllExists = $mstscaxDllExists
            progId = $mstscaxProgId
            clsid = $mstscaxClsid
            available = $mstscaxAvailable
        }
        reboot = [ordered]@{
            pending = $rebootPending
            pendingFileRename = $pendingFileRename
            cbsRebootPending = $cbsRebootPending
            windowsUpdateRebootRequired = $windowsUpdateRebootRequired
        }
        issues = $issues
        diagnostics = $diagnostics
        summary = $summary
    }
    return $result
}

function Get-ServiceRecord {
    param([string]$Name)
    try {
        $service = Get-Service -Name $Name -ErrorAction Stop
        $status = [string]$service.Status
        $startType = $null
        try { $startType = [string]$service.StartType } catch { }
        if ([string]::IsNullOrEmpty($startType)) {
            try { $startType = [string]$service.StartMode } catch { }
        }
        if ([string]::IsNullOrEmpty($startType)) { $startType = $null }
        return [ordered]@{ exists = $true; status = $status; startType = $startType }
    } catch {
        return [ordered]@{ exists = $false; status = $null; startType = $null }
    }
}

function Test-PendingRenameNeedsReboot {
    param([string]$Entry)
    if ([string]::IsNullOrEmpty($Entry)) { return $false }
    # Only pending renames touching Remote Desktop / child-session binaries require a reboot
    # for the child-session environment. Unrelated app/driver renames (e.g. WindowsApps,
    # gamingservices, antivirus drivers such as 360qpesv64.sys.886) must not trap status in
    # "needs-restart" after every reboot.
    if ($Entry -match '\\WindowsApps\\') { return $false }
    if ($Entry -match 'gamingservices') { return $false }
    if ($Entry -match '(?i)(termsrv|mstscax|wtsapi32|rdpcorets|rdpbase|rdpserverbase|rdpinput|rdpwsx|umrdp)') { return $true }
    return $false
}

function Test-HasPendingFileRename {
    $value = Get-RegistryValue 'SYSTEM\CurrentControlSet\Control\Session Manager' 'PendingFileRenameOperations'
    if ($null -eq $value) { return $false }
    $entries = @()
    if ($value -is [array]) { $entries = $value } else { $entries = @($value) }
    foreach ($entry in $entries) {
        if (Test-PendingRenameNeedsReboot -Entry ([string]$entry)) { return $true }
    }
    return $false
}

function Test-HomeProductType {
    param([int]$ProductType)
    $types = @(2, 3, 5, 11, 26, 47, 66, 67, 68, 98, 99, 100, 101, 178, 179, 183, 184)
    return ($types -contains $ProductType)
}

# --- REPAIR REGION: every system write lives below this line. ---
function Set-LocalMachineDword {
    param([string]$SubKey, [string]$Name, [int]$Value)
    $key = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey($SubKey)
    if ($null -eq $key) { throw ('Cannot open HKLM\' + $SubKey) }
    try {
        $key.SetValue($Name, [int]$Value, [Microsoft.Win32.RegistryValueKind]::DWord)
    } finally {
        $key.Close()
    }
}

function Set-LocalMachineString {
    param([string]$SubKey, [string]$Name, [string]$Value, [bool]$Expand = $false)
    $key = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey($SubKey)
    if ($null -eq $key) { throw ('Cannot open HKLM\' + $SubKey) }
    try {
        if ($Expand) {
            $key.SetValue($Name, $Value, [Microsoft.Win32.RegistryValueKind]::ExpandString)
        } else {
            $key.SetValue($Name, $Value, [Microsoft.Win32.RegistryValueKind]::String)
        }
    } finally {
        $key.Close()
    }
}

function Remove-LocalMachineValue {
    param([string]$SubKey, [string]$Name)
    $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($SubKey, $true)
    if ($null -eq $key) { return }
    try { $key.DeleteValue($Name, $false) } finally { $key.Close() }
}

function Add-Change {
    param([string]$Id, [bool]$Ok, [string]$Message)
    $script:RepairChanges.Add([ordered]@{ id = $Id; ok = $Ok; message = $Message }) | Out-Null
    if (-not $Ok) { $script:RepairAllOk = $false }
}

function Set-ServiceForRepair {
    param([string]$Name, [string]$StartupType, [string]$ChangeId)
    try {
        $service = Get-Service -Name $Name -ErrorAction Stop
        Set-Service -Name $Name -StartupType $StartupType -ErrorAction Stop
        if ([string]$service.Status -ne 'Running') { Start-Service -Name $Name -ErrorAction Stop }
        Add-Change $ChangeId $true ($Name + ' start type set to ' + $StartupType + ' and service started.')
    } catch {
        Add-Change $ChangeId $false ($Name + ' repair failed: ' + $_.Exception.Message)
    }
}

function Remove-EmptyRegistrySubKey {
    param([string]$SubKey)
    $parentPath = $SubKey
    $leaf = $SubKey
    $index = $SubKey.LastIndexOf('\')
    if ($index -gt 0) {
        $parentPath = $SubKey.Substring(0, $index)
        $leaf = $SubKey.Substring($index + 1)
    }
    $parent = $null
    try {
        $parent = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($parentPath, $true)
        if ($null -eq $parent) { return $false }
        $child = $parent.OpenSubKey($leaf, $false)
        if ($null -eq $child) { return $false }
        $empty = ($child.SubKeyCount -eq 0 -and $child.ValueCount -eq 0)
        $child.Close()
        if (-not $empty) { return $false }
        $parent.DeleteSubKey($leaf, $false)
        return $true
    } finally {
        if ($null -ne $parent) { $parent.Close() }
    }
}

function Remove-ManagedCredential {
    $removed = $false
    try {
        if ([ChildEnvNative]::HasCredential($script:ManagedCredentialTarget)) {
            if ([ChildEnvNative]::DeleteCredential($script:ManagedCredentialTarget)) { $removed = $true }
        }
    } catch { }
    try {
        if ($null -ne $env:LOCALAPPDATA) {
            $path = Join-Path $env:LOCALAPPDATA 'evolution-computer-use\child-session\credential.dat'
            if (Test-Path -LiteralPath $path) {
                Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
                $removed = $true
            }
        }
    } catch { }
    $subkey = $script:ManagedCredentialSubKey
    $stopAt = 'Software\Microsoft\Windows\CurrentVersion\Credentials'
    while ($subkey -ne $stopAt -and $subkey.Contains('\')) {
        $removedSubKey = $false
        try { $removedSubKey = Remove-EmptyRegistrySubKey $subkey } catch { $removedSubKey = $false }
        if (-not $removedSubKey) { break }
        $removed = $true
        $subkey = $subkey.Substring(0, $subkey.LastIndexOf('\'))
    }
    return $removed
}

function Invoke-Repair {
    $script:RepairChanges = New-Object System.Collections.ArrayList
    $script:RepairAllOk = $true
    $needsRestart = $false
    $notes = New-Object System.Collections.ArrayList

    $enabledRaw = [ChildEnvNative]::QueryChildSessionsEnabled()
    if ($enabledRaw -eq 1) {
        Add-Change 'childSessions.enabled' $true 'Child sessions were already enabled (WTSEnableChildSessions).'
    } else {
        try {
            $enabled = [ChildEnvNative]::WTSEnableChildSessions($true)
            if ($enabled) {
                Add-Change 'childSessions.enabled' $true 'Enabled child sessions (WTSEnableChildSessions(true)). A restart is required.'
                $needsRestart = $true
            } else {
                $code = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
                Add-Change 'childSessions.enabled' $false ('WTSEnableChildSessions(true) failed, Win32 error ' + $code + '.')
            }
        } catch {
            Add-Change 'childSessions.enabled' $false ('WTSEnableChildSessions(true) failed: ' + $_.Exception.Message)
        }
    }

    # Restore the native ServiceDll BEFORE TermService is started again. A running
    # TermService keeps the DLL it loaded at start, so stop it first when the value
    # is hijacked, restore the value, then let Set-ServiceForRepair start it below.
    $termServiceStartable = $true
    try {
        $currentDllRaw = Get-RegistryString $script:TermServiceParamsKey 'ServiceDll'
        $currentDllExpanded = $null
        if ($null -ne $currentDllRaw) { $currentDllExpanded = [Environment]::ExpandEnvironmentVariables($currentDllRaw) }
        $expectedDll = $null
        if ($null -ne $env:SystemRoot) { $expectedDll = Join-Path $env:SystemRoot 'System32\termsrv.dll' }
        if (Test-IsNativeTermsrvPath $currentDllExpanded $expectedDll) {
            Add-Change 'termService.serviceDll' $true 'TermService ServiceDll already points to the native termsrv.dll.'
        } else {
            if ($null -eq $expectedDll) { throw 'SystemRoot is not set; cannot resolve the native termsrv.dll path.' }
            try {
                $termService = Get-Service -Name 'TermService' -ErrorAction Stop
                if ([string]$termService.Status -eq 'Running') {
                    Stop-Service -Name 'TermService' -Force -ErrorAction Stop
                }
            } catch {
                throw ('TermService could not be stopped before restoring ServiceDll: ' + $_.Exception.Message)
            }
            Set-LocalMachineString $script:TermServiceParamsKey 'ServiceDll' '%SystemRoot%\System32\termsrv.dll' $true
            $verifyRaw = Get-RegistryString $script:TermServiceParamsKey 'ServiceDll'
            $verifyExpanded = $null
            if ($null -ne $verifyRaw) { $verifyExpanded = [Environment]::ExpandEnvironmentVariables($verifyRaw) }
            if (-not (Test-IsNativeTermsrvPath $verifyExpanded $expectedDll)) {
                throw ('ServiceDll verification failed; current value is ' + [string]$verifyRaw + '.')
            }
            Add-Change 'termService.serviceDll' $true 'Restored TermService ServiceDll to %SystemRoot%\System32\termsrv.dll.'
            $needsRestart = $true
        }
    } catch {
        $termServiceStartable = $false
        Add-Change 'termService.serviceDll' $false ('Restore ServiceDll failed: ' + $_.Exception.Message)
    }

    $sessionEnvBefore = Get-ServiceRecord 'SessionEnv'
    $umRdpBefore = Get-ServiceRecord 'UmRdpService'
    Set-ServiceForRepair 'SessionEnv' 'Manual' 'service.sessionEnv'
    Set-ServiceForRepair 'UmRdpService' 'Manual' 'service.umRdpService'
    Set-ServiceForRepair 'LanmanServer' 'Automatic' 'service.lanmanServer'
    Set-ServiceForRepair 'VaultSvc' 'Manual' 'service.vaultSvc'
    if ($termServiceStartable) {
        if (($sessionEnvBefore.exists -and $sessionEnvBefore.status -ne 'Running') -or ($umRdpBefore.exists -and $umRdpBefore.status -ne 'Running')) {
            try {
                Restart-Service -Name 'TermService' -Force -ErrorAction Stop
                Add-Change 'service.termService.restart' $true 'Restarted TermService to apply SessionEnv / UmRdpService.'
            } catch {
                Add-Change 'service.termService.restart' $false ('TermService restart failed: ' + $_.Exception.Message)
            }
        }
        Set-ServiceForRepair 'TermService' 'Manual' 'service.termService'
    }
    Set-ServiceForRepair 'Schedule' 'Automatic' 'service.schedule'

    try {
        Set-LocalMachineDword $script:TerminalServerKey 'fDenyTSConnections' 0
        Add-Change 'rdp.fDenyTSConnections' $true 'Set fDenyTSConnections to 0.'
    } catch {
        Add-Change 'rdp.fDenyTSConnections' $false ('Set fDenyTSConnections failed: ' + $_.Exception.Message)
    }
    try {
        Set-LocalMachineDword $script:PolicyKey 'fDenyTSConnections' 0
        Add-Change 'rdp.fDenyTSConnectionsPolicy' $true 'Set policy fDenyTSConnections to 0.'
    } catch {
        Add-Change 'rdp.fDenyTSConnectionsPolicy' $false ('Set policy fDenyTSConnections failed: ' + $_.Exception.Message)
    }
    try {
        Set-LocalMachineDword $script:RdpTcpKey 'fEnableWinStation' 1
        Add-Change 'rdp.fEnableWinStation' $true 'Set fEnableWinStation to 1.'
    } catch {
        Add-Change 'rdp.fEnableWinStation' $false ('Set fEnableWinStation failed: ' + $_.Exception.Message)
    }

    try {
        $rule = Get-NetFirewallRule -DisplayName $script:FirewallRuleName -ErrorAction SilentlyContinue
        if ($null -ne $rule) { $rule | Remove-NetFirewallRule -ErrorAction SilentlyContinue }
        $firewallPort = 3389
        $portValue = Get-RegistryDword $script:RdpTcpKey 'PortNumber'
        if ($null -ne $portValue) { $firewallPort = [int]$portValue }
        New-NetFirewallRule -DisplayName $script:FirewallRuleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort $firewallPort -RemoteAddress @('127.0.0.1', '::1') -Enabled True -ErrorAction Stop | Out-Null
        Add-Change 'firewall.rdp3389' $true 'Added inbound RDP firewall rule for loopback only.'
    } catch {
        Add-Change 'firewall.rdp3389' $false ('Firewall rule repair failed: ' + $_.Exception.Message)
    }

    try {
        Set-LocalMachineDword $script:PolicyKey $script:HardwareGpuValue 1
        Add-Change 'graphics.rdpHardwareGpu' $true 'Enabled RDP hardware GPU policy. A restart is recommended.'
        $needsRestart = $true
    } catch {
        Add-Change 'graphics.rdpHardwareGpu' $false ('Enable RDP hardware GPU policy failed: ' + $_.Exception.Message)
    }
    try {
        Set-LocalMachineDword $script:PolicyKey $script:AvcHardwareEncodeValue 1
        Add-Change 'graphics.avcHardwareEncodePreferred' $true 'Set AVCHardwareEncodePreferred to 1.'
    } catch {
        Add-Change 'graphics.avcHardwareEncodePreferred' $false ('Set AVCHardwareEncodePreferred failed: ' + $_.Exception.Message)
    }
    try {
        Set-LocalMachineDword $script:PolicyKey $script:ImageQualityValue 2
        Add-Change 'graphics.imageQuality' $true 'Set ImageQuality to 2.'
    } catch {
        Add-Change 'graphics.imageQuality' $false ('Set ImageQuality failed: ' + $_.Exception.Message)
    }
    try {
        if ($FrameRate -eq 30) {
            Remove-LocalMachineValue $script:WinStationsKey $script:DwmFrameIntervalValue
            Add-Change 'graphics.dwmFrameInterval' $true 'Removed DWMFRAMEINTERVAL (Windows default 30 fps).'
        } elseif ($FrameRate -eq 120) {
            Set-LocalMachineDword $script:WinStationsKey $script:DwmFrameIntervalValue 8
            Add-Change 'graphics.dwmFrameInterval' $true 'Set DWMFRAMEINTERVAL to 8 (120 fps).'
        } else {
            Set-LocalMachineDword $script:WinStationsKey $script:DwmFrameIntervalValue 15
            Add-Change 'graphics.dwmFrameInterval' $true 'Set DWMFRAMEINTERVAL to 15 (60 fps).'
        }
    } catch {
        Add-Change 'graphics.dwmFrameInterval' $false ('Set DWMFRAMEINTERVAL failed: ' + $_.Exception.Message)
    }

    $rollback = @()
    try {
        $passwordLessValue = Get-RegistryDword $script:PasswordLessKey 'DevicePasswordLessBuildVersion'
        if ($passwordLessValue -eq 2) {
            Set-LocalMachineDword $script:PasswordLessKey 'DevicePasswordLessBuildVersion' 0
            $passwordLessReadback = Get-RegistryDword $script:PasswordLessKey 'DevicePasswordLessBuildVersion'
            if ($null -eq $passwordLessReadback -or $passwordLessReadback -ne 0) {
                throw 'DevicePasswordLessBuildVersion readback did not match 0.'
            }
            Add-Change 'login.devicePasswordLessBuildVersion' $true 'Set DevicePasswordLessBuildVersion from 2 to 0; password sign-in is allowed after a restart.'
            $rollback += [ordered]@{
                id = 'login.devicePasswordLessBuildVersion'
                key = 'HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device'
                name = 'DevicePasswordLessBuildVersion'
                existed = $true
                previousValue = 2
                newValue = 0
                restoreCommand = 'reg add "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\PasswordLess\Device" /v DevicePasswordLessBuildVersion /t REG_DWORD /d 2 /f'
            }
            $needsRestart = $true
        } else {
            Add-Change 'login.devicePasswordLessBuildVersion' $true 'DevicePasswordLessBuildVersion already allows password sign-in; no change.'
        }
    } catch {
        Add-Change 'login.devicePasswordLessBuildVersion' $false ('Update DevicePasswordLessBuildVersion failed: ' + $_.Exception.Message)
    }

    try {
        $credentialInfo = Get-ManagedCredentialInfo
        if ($credentialInfo['savedCredentialState'] -eq 'stale' -or $credentialInfo['credentialSubkeyState'] -eq 'empty') {
            $null = Remove-ManagedCredential
            Add-Change 'credential.managed' $true 'Removed stale tool-owned credential and empty registry subkey; the next connection will ask again (L3).'
            $notes.Add('Stale tool-owned credential cleared; the next connection will ask for credentials again.') | Out-Null
        } else {
            Add-Change 'credential.managed' $true 'No stale tool-owned credential to clean.'
        }
    } catch {
        Add-Change 'credential.managed' $false ('Clean stale tool-owned credential failed: ' + $_.Exception.Message)
    }

    $ok = $script:RepairAllOk
    $reaskRequired = $false
    $message = 'Repair complete.'
    if ($needsRestart) { $message = 'Repair complete. A system restart is required for the changes to take effect.' }
    if (-not $ok) {
        $first = $null
        foreach ($change in $script:RepairChanges) { if (-not $change.ok) { $first = $change; break } }
        if ($null -ne $first) { $message = [string]$first.message } else { $message = 'Repair failed.' }
        try { $null = Remove-ManagedCredential } catch { }
        Add-Change 'credential.cleanup' $true 'Removed the tool-owned credential after the failed repair; the next attempt will ask again.'
        $reaskRequired = $true
    }
    return [ordered]@{
        schemaVersion = 1
        ok = $ok
        action = 'repair'
        collectedAt = [DateTime]::UtcNow.ToString('o')
        needsRestart = $needsRestart
        message = $message
        changes = $script:RepairChanges
        notes = @($notes)
        rollback = @($rollback)
        reaskRequired = $reaskRequired
    }
}

if ($Action -ne 'probe' -and $Action -ne 'repair') {
    [Console]::Error.WriteLine('child-session-env: unknown -Action; use -Action probe or -Action repair.')
    exit 2
}
if ($FrameRate -ne 30 -and $FrameRate -ne 60 -and $FrameRate -ne 120) {
    [Console]::Error.WriteLine('child-session-env: -FrameRate must be 30, 60 or 120.')
    exit 2
}

if ($Action -eq 'repair') {
    if (-not (Test-IsAdministrator)) {
        [Console]::Error.WriteLine('child-session-env: -Action repair requires an elevated administrator session.')
        exit 1
    }
    if (-not $ConfirmChanges) {
        [Console]::Error.WriteLine('child-session-env: -Action repair requires -ConfirmChanges.')
        exit 2
    }
}

try {
    Initialize-Native
} catch {
    [Console]::Error.WriteLine('child-session-env: failed to initialize native helpers: ' + $_.Exception.Message)
    exit 1
}

if ($Action -eq 'probe') {
    try {
        $report = Invoke-Probe
        [Console]::Out.WriteLine(($report | ConvertTo-Json -Depth 12 -Compress))
        exit 0
    } catch {
        $failure = [ordered]@{ schemaVersion = 1; ok = $false; action = 'probe'; message = $_.Exception.Message }
        [Console]::Out.WriteLine(($failure | ConvertTo-Json -Depth 5 -Compress))
        exit 1
    }
}

try {
    $repair = Invoke-Repair
    [Console]::Out.WriteLine(($repair | ConvertTo-Json -Depth 10 -Compress))
    if ($repair.ok) { exit 0 } else { exit 1 }
} catch {
    $failure = [ordered]@{ schemaVersion = 1; ok = $false; action = 'repair'; message = $_.Exception.Message }
    [Console]::Out.WriteLine(($failure | ConvertTo-Json -Depth 5 -Compress))
    exit 1
}

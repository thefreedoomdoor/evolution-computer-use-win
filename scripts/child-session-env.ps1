# child-session-env.ps1 - Child Session environment probe and repair for Windows.
# -Action probe  : read-only diagnostics, one JSON object on stdout, exit 0.
# -Action repair : writes system settings; requires an elevated administrator session.
#                  If the process is not elevated it exits 1 with a message on stderr.
param(
    [string]$Action = 'probe',
    [int]$FrameRate = 60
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

    $serviceDllRaw = Get-RegistryString $script:TermServiceParamsKey 'ServiceDll'
    $serviceDllExpanded = $null
    if ($null -ne $serviceDllRaw) { $serviceDllExpanded = [Environment]::ExpandEnvironmentVariables($serviceDllRaw) }
    $expectedDll = $null
    if ($null -ne $env:SystemRoot) { $expectedDll = Join-Path $env:SystemRoot 'System32\termsrv.dll' }
    $dllExists = $false
    if ($null -ne $serviceDllExpanded) { try { $dllExists = Test-Path -LiteralPath $serviceDllExpanded } catch { $dllExists = $false } }
    $serviceDllLeaf = ''
    if ($null -ne $serviceDllExpanded) { $serviceDllLeaf = [System.IO.Path]::GetFileName($serviceDllExpanded) }
    $serviceDllIsNative = $serviceDllLeaf.Equals('termsrv.dll', [System.StringComparison]::OrdinalIgnoreCase)
    $rdpWrapperDetected = ($null -ne $serviceDllExpanded) -and (-not $serviceDllIsNative)

    $fDenyTSConnections = Get-RegistryDword $script:TerminalServerKey 'fDenyTSConnections'
    $fDenyTSConnectionsPolicy = Get-RegistryDword $script:PolicyKey 'fDenyTSConnections'
    $fDenyTSConnectionsEffective = $fDenyTSConnections
    if ($null -ne $fDenyTSConnectionsPolicy) { $fDenyTSConnectionsEffective = $fDenyTSConnectionsPolicy }
    $rdpPort = Get-RegistryDword $script:RdpTcpKey 'PortNumber'
    if ($null -eq $rdpPort) { $rdpPort = 3389 }
    $fEnableWinStation = Get-RegistryDword $script:RdpTcpKey 'fEnableWinStation'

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
    if ($null -eq $rdpHardwareGpu -or $rdpHardwareGpu -ne 1) { $diagnostics += 'RDP hardware GPU policy is not enabled.' }
    if ($null -eq $avcHardwareEncodePreferred -or $avcHardwareEncodePreferred -ne 1) { $diagnostics += 'AVCHardwareEncodePreferred is not 1.' }
    if ($null -eq $imageQuality -or $imageQuality -ne 2) { $diagnostics += 'ImageQuality is not 2.' }
    if ($null -ne $devicePasswordLessBuildVersion -and $devicePasswordLessBuildVersion -eq 2) { $diagnostics += 'DevicePasswordLessBuildVersion is 2.' }
    if ($blankPasswordBlocked) { $diagnostics += 'Blank password account policy blocks network logon.' }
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
            limitBlankPasswordUse = $limitBlankPasswordUse
            limitBlankPasswordUseEffective = $limitBlankPasswordUseEffective
            blankPasswordBlocked = $blankPasswordBlocked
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
    # App-store services (Gaming Services and packaged apps under WindowsApps) register a
    # delayed rename of their own files at boot. They say nothing about the child-session
    # configuration and must not keep reporting that a reboot is pending.
    if ($Entry -match '\\WindowsApps\\') { return $false }
    if ($Entry -match 'gamingservices') { return $false }
    return $true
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

    Set-ServiceForRepair 'TermService' 'Manual' 'service.termService'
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
        New-NetFirewallRule -DisplayName $script:FirewallRuleName -Direction Inbound -Action Allow -Protocol TCP -LocalPort $firewallPort -RemoteAddress @('127.0.0.1', '::1', 'LocalSubnet') -Enabled True -ErrorAction Stop | Out-Null
        Add-Change 'firewall.rdp3389' $true 'Added inbound RDP firewall rule for loopback and local subnet only.'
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

    $ok = $script:RepairAllOk
    $message = 'Repair complete.'
    if ($needsRestart) { $message = 'Repair complete. A system restart is required for the changes to take effect.' }
    if (-not $ok) {
        $first = $null
        foreach ($change in $script:RepairChanges) { if (-not $change.ok) { $first = $change; break } }
        if ($null -ne $first) { $message = [string]$first.message } else { $message = 'Repair failed.' }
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

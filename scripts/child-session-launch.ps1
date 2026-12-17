# child-session-launch.ps1
# W2-B: deliver the evolution-computer-use session helper into a child Windows session.
# Contract: docs/design/session-container-architecture.md 3.3.
#
# Tiers: A) CreateProcessAsUserW with the child-session user token (TokenLinkedToken
#   preferred); B) one-shot SYSTEM scheduled task via a no-space StagedJob JSON file;
#   C) one-shot LocalSystem Windows service (OpenSCManagerW / CreateServiceW /
#   StartServiceW / DeleteService).
# Guard: never use the Secondary Logon token-based CreateProcess API; it ignores the
# token SessionId and starts the process in the wrong session.
# This file must stay pure ASCII.

param(
    [int]$SessionId = 0,
    [string]$Pipe = '',
    [string]$Key = '',
    [string]$HelperPath = '',
    [string]$HelperArgs = '',
    [string]$WorkDir = '',
    [string]$StageDir = '',
    [string]$ResultFile = '',
    [string]$StagedJob = '',
    [string]$ServiceName = '',
    [string]$ScriptsRoot = '',
    [int]$WaitSeconds = 30,
    [switch]$AsSystem,
    [switch]$ServiceMode
)

$ErrorActionPreference = 'Stop'
$script:ScriptPath = $PSCommandPath
$script:PowerShellExe = Join-Path $PSHOME 'powershell.exe'
if (-not (Test-Path -LiteralPath $script:PowerShellExe)) { $script:PowerShellExe = 'powershell.exe' }
$script:StagedScriptName = 'child-session-launch.ps1'
$script:JobFileName = 'child-session-job.json'
$script:ResultFileName = 'child-session-result.json'

$nativeSource = @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Security.Principal;

namespace EvolutionCuChildSession
{
    public sealed class SessionLaunchOutcome
    {
        public bool Ok;
        public int Pid;
        public bool Elevated;
        public int ErrorCode;
        public string Message = "";
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO
    {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION
    {
        public IntPtr hProcess;
        public IntPtr hThread;
        public int dwProcessId;
        public int dwThreadId;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct LUID
    {
        public uint LowPart;
        public int HighPart;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct TOKEN_PRIVILEGES
    {
        public int PrivilegeCount;
        public LUID Luid;
        public int Attributes;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct SERVICE_STATUS
    {
        public int dwServiceType;
        public int dwCurrentState;
        public int dwControlsAccepted;
        public int dwWin32ExitCode;
        public int dwServiceSpecificExitCode;
        public int dwCheckPoint;
        public int dwWaitHint;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct SERVICE_TABLE_ENTRY
    {
        public IntPtr lpServiceName;
        public IntPtr lpServiceProc;
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    public delegate void ServiceMainProc(int argc, IntPtr argv);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    public delegate void ServiceControlHandler(int control);

    internal static class NativeMethods
    {
        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr GetCurrentProcess();

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern bool CloseHandle(IntPtr handle);

        [DllImport("kernel32.dll", SetLastError = true)]
        public static extern IntPtr OpenProcess(uint access, bool inheritHandle, int processId);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool LookupPrivilegeValue(string systemName, string name, out LUID luid);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool AdjustTokenPrivileges(IntPtr token, bool disableAll, ref TOKEN_PRIVILEGES newState, int bufferLength, IntPtr previousState, IntPtr returnLength);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool DuplicateTokenEx(IntPtr existingToken, uint desiredAccess, IntPtr tokenAttributes, int impersonationLevel, int tokenType, out IntPtr newToken);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool GetTokenInformation(IntPtr token, int tokenInformationClass, IntPtr tokenInformation, int tokenInformationLength, out int returnLength);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool CreateProcessAsUserW(IntPtr token, string applicationName, string commandLine, IntPtr processAttributes, IntPtr threadAttributes, bool inheritHandles, uint creationFlags, IntPtr environment, string currentDirectory, ref STARTUPINFO startupInfo, out PROCESS_INFORMATION processInformation);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr OpenSCManagerW(string machineName, string databaseName, uint access);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr CreateServiceW(IntPtr scm, string serviceName, string displayName, uint desiredAccess, uint serviceType, uint startType, uint errorControl, string binaryPathName, string loadOrderGroup, IntPtr tagId, string dependencies, string serviceStartName, string password);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool StartServiceW(IntPtr service, uint numberOfArguments, IntPtr arguments);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool DeleteService(IntPtr service);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr OpenServiceW(IntPtr scm, string serviceName, uint access);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool CloseServiceHandle(IntPtr handle);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern IntPtr RegisterServiceCtrlHandlerW(string serviceName, ServiceControlHandler handler);

        [DllImport("advapi32.dll", SetLastError = true)]
        public static extern bool SetServiceStatus(IntPtr statusHandle, ref SERVICE_STATUS status);

        [DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
        public static extern bool StartServiceCtrlDispatcherW(SERVICE_TABLE_ENTRY[] serviceTable);

        [DllImport("wtsapi32.dll", SetLastError = true)]
        public static extern bool WTSQueryUserToken(uint sessionId, out IntPtr token);

        [DllImport("userenv.dll", SetLastError = true)]
        public static extern bool CreateEnvironmentBlock(out IntPtr environment, IntPtr token, bool inherit);

        [DllImport("userenv.dll", SetLastError = true)]
        public static extern bool DestroyEnvironmentBlock(IntPtr environment);
    }

    public static class SessionLaunchNative
    {
        public static uint ServiceSessionId;
        public static string ServiceCommandLine = "";
        public static string ServiceWorkDir = "";
        public static string ServiceName = "";
        public static SessionLaunchOutcome ServiceOutcome = null;

        private static IntPtr ServiceStatusHandle = IntPtr.Zero;
        private static ServiceMainProc serviceMainDelegate = null;
        private static ServiceControlHandler serviceCtrlDelegate = null;

        public static string GetTokenUserSid(IntPtr token)
        {
            try
            {
                using (WindowsIdentity identity = new WindowsIdentity(token))
                {
                    if (identity.User == null) return "";
                    return identity.User.Value;
                }
            }
            catch (Exception)
            {
                return "";
            }
        }

        public static bool IsUserAccountSid(string sid)
        {
            if (string.IsNullOrEmpty(sid)) return false;
            if (sid.StartsWith("S-1-5-21-", StringComparison.OrdinalIgnoreCase)) return true;
            if (sid.StartsWith("S-1-12-1-", StringComparison.OrdinalIgnoreCase)) return true;
            return false;
        }

        public static int GetElevationType(IntPtr token)
        {
            int size = 0;
            NativeMethods.GetTokenInformation(token, 18, IntPtr.Zero, 0, out size);
            if (size < 4) return 0;
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try
            {
                int got = 0;
                if (!NativeMethods.GetTokenInformation(token, 18, buffer, size, out got)) return 0;
                return Marshal.ReadInt32(buffer);
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }

        public static IntPtr GetLinkedToken(IntPtr token)
        {
            int size = 0;
            NativeMethods.GetTokenInformation(token, 19, IntPtr.Zero, 0, out size);
            if (size < IntPtr.Size) return IntPtr.Zero;
            IntPtr buffer = Marshal.AllocHGlobal(size);
            try
            {
                int got = 0;
                if (!NativeMethods.GetTokenInformation(token, 19, buffer, size, out got)) return IntPtr.Zero;
                return Marshal.ReadIntPtr(buffer);
            }
            finally
            {
                Marshal.FreeHGlobal(buffer);
            }
        }

        public static bool DuplicatePrimaryToken(IntPtr token, out IntPtr duplicate)
        {
            duplicate = IntPtr.Zero;
            return NativeMethods.DuplicateTokenEx(token, 0xF01FF, IntPtr.Zero, 2, 1, out duplicate);
        }

        private static void TryEnablePrivilege(string name)
        {
            IntPtr token = IntPtr.Zero;
            if (!NativeMethods.OpenProcessToken(NativeMethods.GetCurrentProcess(), 0x0020 | 0x0008, out token)) return;
            try
            {
                LUID luid;
                if (!NativeMethods.LookupPrivilegeValue(null, name, out luid)) return;
                TOKEN_PRIVILEGES tp = new TOKEN_PRIVILEGES();
                tp.PrivilegeCount = 1;
                tp.Luid = luid;
                tp.Attributes = 2;
                NativeMethods.AdjustTokenPrivileges(token, false, ref tp, Marshal.SizeOf(typeof(TOKEN_PRIVILEGES)), IntPtr.Zero, IntPtr.Zero);
            }
            finally
            {
                NativeMethods.CloseHandle(token);
            }
        }

        private static void EnableRequiredPrivileges()
        {
            TryEnablePrivilege("SeDebugPrivilege");
            TryEnablePrivilege("SeAssignPrimaryTokenPrivilege");
            TryEnablePrivilege("SeIncreaseQuotaPrivilege");
            TryEnablePrivilege("SeTcbPrivilege");
            TryEnablePrivilege("SeBackupPrivilege");
            TryEnablePrivilege("SeRestorePrivilege");
        }

        private static SessionLaunchOutcome TryCreateProcessAsUser(IntPtr token, string commandLine, string workDir, bool elevated)
        {
            SessionLaunchOutcome outcome = new SessionLaunchOutcome();
            IntPtr environment = IntPtr.Zero;
            bool haveEnvironment = NativeMethods.CreateEnvironmentBlock(out environment, token, false);

            STARTUPINFO si = new STARTUPINFO();
            si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
            si.lpDesktop = "winsta0\\default";
            // A helper is a background servant: never let its console window show up on the child
            // session desktop. Without STARTF_USESHOWWINDOW the console is created visible and the
            // child session fills up with PowerShell windows on every delivery.
            si.dwFlags = 0x00000001;
            si.wShowWindow = 0;

            PROCESS_INFORMATION pi = new PROCESS_INFORMATION();
            uint flags = 0x00000400 | 0x08000000;
            if (!haveEnvironment) flags = 0x08000000;
            string cwd = string.IsNullOrEmpty(workDir) ? null : workDir;

            bool created = NativeMethods.CreateProcessAsUserW(token, null, commandLine, IntPtr.Zero, IntPtr.Zero,
                false, flags, haveEnvironment ? environment : IntPtr.Zero, cwd, ref si, out pi);
            int err = Marshal.GetLastWin32Error();
            if (haveEnvironment) NativeMethods.DestroyEnvironmentBlock(environment);

            if (created)
            {
                outcome.Ok = true;
                outcome.Pid = pi.dwProcessId;
                outcome.Elevated = elevated;
                outcome.ErrorCode = 0;
                outcome.Message = elevated ? "Launched the child session helper elevated." : "Launched the child session helper.";
                NativeMethods.CloseHandle(pi.hThread);
                NativeMethods.CloseHandle(pi.hProcess);
            }
            else
            {
                outcome.Ok = false;
                outcome.Pid = 0;
                outcome.Elevated = false;
                outcome.ErrorCode = err;
                outcome.Message = "CreateProcessAsUserW failed with error " + err.ToString() + ".";
            }
            return outcome;
        }

        public static SessionLaunchOutcome TryLaunchWithToken(IntPtr token, uint sessionId, string commandLine, string workDir, bool allowUnelevatedFallback)
        {
            string sid = GetTokenUserSid(token);
            if (!IsUserAccountSid(sid))
            {
                SessionLaunchOutcome bad = new SessionLaunchOutcome();
                bad.Ok = false;
                bad.ErrorCode = 5;
                bad.Message = "Session " + sessionId.ToString() + " token SID is not a user account: " + sid;
                return bad;
            }

            int elevationType = GetElevationType(token);

            if (elevationType == 3)
            {
                IntPtr linked = GetLinkedToken(token);
                if (linked != IntPtr.Zero)
                {
                    try
                    {
                        IntPtr linkedPrimary = IntPtr.Zero;
                        if (DuplicatePrimaryToken(linked, out linkedPrimary))
                        {
                            try
                            {
                                SessionLaunchOutcome linkedOutcome = TryCreateProcessAsUser(linkedPrimary, commandLine, workDir, true);
                                if (linkedOutcome.Ok) return linkedOutcome;
                            }
                            finally
                            {
                                NativeMethods.CloseHandle(linkedPrimary);
                            }
                        }
                    }
                    finally
                    {
                        NativeMethods.CloseHandle(linked);
                    }
                }
            }

            IntPtr primary = IntPtr.Zero;
            if (DuplicatePrimaryToken(token, out primary))
            {
                try
                {
                    SessionLaunchOutcome primaryOutcome = TryCreateProcessAsUser(primary, commandLine, workDir, elevationType == 2);
                    if (primaryOutcome.Ok) return primaryOutcome;
                }
                finally
                {
                    NativeMethods.CloseHandle(primary);
                }
            }

            if (allowUnelevatedFallback)
            {
                IntPtr plain = IntPtr.Zero;
                if (DuplicatePrimaryToken(token, out plain))
                {
                    try
                    {
                        SessionLaunchOutcome plainOutcome = TryCreateProcessAsUser(plain, commandLine, workDir, false);
                        if (plainOutcome.Ok) return plainOutcome;
                    }
                    finally
                    {
                        NativeMethods.CloseHandle(plain);
                    }
                }
            }

            SessionLaunchOutcome failed = new SessionLaunchOutcome();
            failed.Ok = false;
            failed.ErrorCode = 5;
            failed.Message = "Cannot create a helper process in session " + sessionId.ToString() + ".";
            return failed;
        }

        private static List<int> GetSessionProcessIds(uint sessionId)
        {
            string[] preferred = new string[] { "explorer", "sihost", "ctfmon", "taskhostw" };
            List<int> result = new List<int>();
            try
            {
                System.Diagnostics.Process[] all = System.Diagnostics.Process.GetProcesses();
                foreach (string name in preferred)
                {
                    foreach (System.Diagnostics.Process p in all)
                    {
                        try
                        {
                            if (p.SessionId == (int)sessionId && string.Equals(p.ProcessName, name, StringComparison.OrdinalIgnoreCase))
                            {
                                if (!result.Contains(p.Id)) result.Add(p.Id);
                            }
                        }
                        catch (Exception) { }
                    }
                }
                foreach (System.Diagnostics.Process p in all)
                {
                    try
                    {
                        if (p.SessionId == (int)sessionId && !result.Contains(p.Id)) result.Add(p.Id);
                    }
                    catch (Exception) { }
                }
            }
            catch (Exception) { }
            return result;
        }

        public static SessionLaunchOutcome LaunchDirect(uint sessionId, string commandLine, string workDir, bool allowUnelevatedFallback)
        {
            EnableRequiredPrivileges();

            IntPtr userToken = IntPtr.Zero;
            string detail = "";
            if (NativeMethods.WTSQueryUserToken(sessionId, out userToken) && userToken != IntPtr.Zero)
            {
                try
                {
                    SessionLaunchOutcome fromWts = TryLaunchWithToken(userToken, sessionId, commandLine, workDir, allowUnelevatedFallback);
                    if (fromWts.Ok) return fromWts;
                    detail = fromWts.Message;
                }
                finally
                {
                    NativeMethods.CloseHandle(userToken);
                }
            }
            else
            {
                detail = "WTSQueryUserToken error " + Marshal.GetLastWin32Error().ToString() + ".";
            }

            List<int> candidates = GetSessionProcessIds(sessionId);
            foreach (int pid in candidates)
            {
                IntPtr processHandle = NativeMethods.OpenProcess(0x1000, false, pid);
                if (processHandle == IntPtr.Zero) continue;
                try
                {
                    IntPtr procToken = IntPtr.Zero;
                    if (!NativeMethods.OpenProcessToken(processHandle, 0x0008 | 0x0002, out procToken)) continue;
                    try
                    {
                        string sid = GetTokenUserSid(procToken);
                        if (!IsUserAccountSid(sid)) continue;
                        SessionLaunchOutcome fromProcess = TryLaunchWithToken(procToken, sessionId, commandLine, workDir, allowUnelevatedFallback);
                        if (fromProcess.Ok) return fromProcess;
                        detail = fromProcess.Message;
                    }
                    finally
                    {
                        NativeMethods.CloseHandle(procToken);
                    }
                }
                finally
                {
                    NativeMethods.CloseHandle(processHandle);
                }
            }

            SessionLaunchOutcome failed = new SessionLaunchOutcome();
            failed.Ok = false;
            failed.ErrorCode = 5;
            failed.Message = "Cannot launch a helper in child session " + sessionId.ToString() + " (WTSQueryUserToken and interactive process enumeration failed).";
            if (!string.IsNullOrEmpty(detail)) failed.Message = failed.Message + " Last attempt: " + detail;
            return failed;
        }

        public static int CreateAndStartService(string name, string binaryPath)
        {
            IntPtr scm = NativeMethods.OpenSCManagerW(null, null, 0x0002);
            if (scm == IntPtr.Zero) return Marshal.GetLastWin32Error();
            try
            {
                IntPtr service = NativeMethods.CreateServiceW(scm, name, name, 0xF01FF, 0x10, 3, 1, binaryPath, null, IntPtr.Zero, null, null, null);
                if (service == IntPtr.Zero) return Marshal.GetLastWin32Error();
                try
                {
                    bool started = NativeMethods.StartServiceW(service, 0, IntPtr.Zero);
                    if (!started)
                    {
                        int startError = Marshal.GetLastWin32Error();
                        if (startError != 1056) return startError;
                    }
                    return 0;
                }
                finally
                {
                    NativeMethods.CloseServiceHandle(service);
                }
            }
            finally
            {
                NativeMethods.CloseServiceHandle(scm);
            }
        }

        public static void DeleteTempService(string name)
        {
            IntPtr scm = NativeMethods.OpenSCManagerW(null, null, 0x0002);
            if (scm == IntPtr.Zero) return;
            try
            {
                IntPtr service = NativeMethods.OpenServiceW(scm, name, 0x10000);
                if (service != IntPtr.Zero)
                {
                    NativeMethods.DeleteService(service);
                    NativeMethods.CloseServiceHandle(service);
                }
            }
            finally
            {
                NativeMethods.CloseServiceHandle(scm);
            }
        }

        public static int RunOneShotServiceEntry(string serviceName)
        {
            ServiceName = serviceName;
            serviceMainDelegate = new ServiceMainProc(ServiceMain);
            serviceCtrlDelegate = new ServiceControlHandler(ServiceControl);
            SERVICE_TABLE_ENTRY[] table = new SERVICE_TABLE_ENTRY[2];
            table[0].lpServiceName = Marshal.StringToHGlobalUni(serviceName);
            table[0].lpServiceProc = Marshal.GetFunctionPointerForDelegate(serviceMainDelegate);
            table[1].lpServiceName = IntPtr.Zero;
            table[1].lpServiceProc = IntPtr.Zero;
            bool ok = NativeMethods.StartServiceCtrlDispatcherW(table);
            return ok ? 0 : Marshal.GetLastWin32Error();
        }

        private static void ServiceMain(int argc, IntPtr argv)
        {
            ServiceStatusHandle = NativeMethods.RegisterServiceCtrlHandlerW(ServiceName, serviceCtrlDelegate);
            SERVICE_STATUS status = new SERVICE_STATUS();
            status.dwServiceType = 0x10;
            status.dwCurrentState = 4;
            status.dwControlsAccepted = 0;
            NativeMethods.SetServiceStatus(ServiceStatusHandle, ref status);
            try
            {
                ServiceOutcome = LaunchDirect(ServiceSessionId, ServiceCommandLine, ServiceWorkDir, true);
            }
            catch (Exception ex)
            {
                ServiceOutcome = new SessionLaunchOutcome();
                ServiceOutcome.Ok = false;
                ServiceOutcome.ErrorCode = 1;
                ServiceOutcome.Message = ex.Message;
            }
            status.dwCurrentState = 1;
            NativeMethods.SetServiceStatus(ServiceStatusHandle, ref status);
        }

        private static void ServiceControl(int control)
        {
        }
    }
}
'@

$resolvedScriptsRoot = $ScriptsRoot
if ([string]::IsNullOrEmpty($resolvedScriptsRoot) -and -not [string]::IsNullOrEmpty($StagedJob) -and [IO.File]::Exists($StagedJob)) {
    try {
        $preJob = Get-Content -LiteralPath $StagedJob -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($null -ne $preJob -and $null -ne $preJob.PSObject.Properties['scriptsRoot']) {
            $resolvedScriptsRoot = [string]$preJob.scriptsRoot
        }
    } catch { }
}
if ([string]::IsNullOrEmpty($resolvedScriptsRoot)) { $resolvedScriptsRoot = $PSScriptRoot }

$precompiledSession = $false
$nativeLoaderPath = Join-Path $resolvedScriptsRoot 'native-loader.ps1'
$hostScriptPath = Join-Path $resolvedScriptsRoot 'child-session-host.ps1'
try {
    if ([IO.File]::Exists($nativeLoaderPath) -and [IO.File]::Exists($hostScriptPath)) {
        . $nativeLoaderPath
        if (Get-Command Import-PackagedHelper -ErrorAction SilentlyContinue) {
            $hostText = [IO.File]::ReadAllText($hostScriptPath, [Text.Encoding]::UTF8)
            $blockPattern = [regex]::new("@'\r?\n(?<body>[\s\S]*?)\r?\n'@")
            $hostBlock = $null
            foreach ($match in $blockPattern.Matches($hostText)) {
                $body = $match.Groups['body'].Value
                if ($body.Contains('public static class ChildSessionNative')) { $hostBlock = $body; break }
            }
            if ($null -ne $hostBlock) {
                $sessionSource = $hostBlock + [string][char]10 + $nativeSource
                $precompiledSession = [bool](Import-PackagedHelper -Name session -Source $sessionSource -Root $resolvedScriptsRoot)
            }
        }
    }
} catch {
    [Console]::Error.WriteLine('Precompiled session helper unavailable: ' + $_.Exception.Message + ' Falling back to source.')
    $precompiledSession = $false
}
if (-not $precompiledSession) {
    Add-Type -TypeDefinition $nativeSource -Language CSharp -ErrorAction Stop | Out-Null
}

# --- small helpers -----------------------------------------------------------

function Write-Utf8NoBom {
    param([string]$Path, [string]$Text)
    $encoding = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($Path, $Text, $encoding)
}

function New-Attempt {
    param([string]$Tier, [bool]$Ok, [bool]$Elevated, [int]$ProcessId, [int]$ErrorCode, [string]$Message)
    return [ordered]@{
        tier = $Tier
        ok = $Ok
        elevated = $Elevated
        pid = $ProcessId
        errorCode = $ErrorCode
        message = $Message
    }
}

function New-SessionResult {
    param([bool]$Ok, [string]$Tier, [bool]$Elevated, [int]$ProcessId, [int]$ErrorCode, [string]$Message, $Attempts, [bool]$UacCancelled)
    return [ordered]@{
        ok = $Ok
        tier = $Tier
        elevated = $Elevated
        pid = $ProcessId
        errorCode = $ErrorCode
        message = $Message
        attempts = @($Attempts)
        uacCancelled = $UacCancelled
    }
}

function Write-ResultFile {
    param([string]$Path, $Result)
    Write-Utf8NoBom -Path $Path -Text (ConvertTo-Json -InputObject $Result -Depth 8 -Compress)
}

function Write-SessionResultToStdout {
    param($Result)
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject $Result -Depth 8 -Compress))
}

function Read-JobFile {
    param([string]$Path)
    return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json)
}

function Test-IsAdministrator {
    $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object -TypeName System.Security.Principal.WindowsPrincipal -ArgumentList $identity
    return $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-QuotedArg {
    param([string]$Value)
    return '"' + $Value + '"'
}

function Get-HelperCommandLine {
    param([string]$HelperPath, [string]$PipeName, [string]$HelloKey, [string]$HelperArgs)
    $parts = New-Object System.Collections.ArrayList
    [void]$parts.Add((Get-QuotedArg $script:PowerShellExe))
    [void]$parts.Add('-NoProfile')
    [void]$parts.Add('-NonInteractive')
    [void]$parts.Add('-WindowStyle')
    [void]$parts.Add('Hidden')
    [void]$parts.Add('-ExecutionPolicy')
    [void]$parts.Add('Bypass')
    [void]$parts.Add('-File')
    [void]$parts.Add((Get-QuotedArg $HelperPath))
    [void]$parts.Add('-Pipe')
    [void]$parts.Add((Get-QuotedArg $PipeName))
    [void]$parts.Add('-Key')
    [void]$parts.Add((Get-QuotedArg $HelloKey))
    if (-not [string]::IsNullOrEmpty($HelperArgs)) { [void]$parts.Add($HelperArgs) }
    return ($parts -join ' ')
}

function Get-StagedScriptPath {
    param([string]$StageDir)
    return (Join-Path $StageDir $script:StagedScriptName)
}

function Copy-StagedScript {
    param([string]$StageDir)
    $destination = Get-StagedScriptPath $StageDir
    if ([System.IO.Path]::GetFullPath($destination) -ne [System.IO.Path]::GetFullPath($script:ScriptPath)) {
        Copy-Item -LiteralPath $script:ScriptPath -Destination $destination -Force
    }
    return $destination
}

# --- tier A: direct CreateProcessAsUserW -------------------------------------

function Invoke-DirectTier {
    param([uint32]$SessionId, [string]$CommandLine, [string]$WorkDir, [bool]$AllowUnelevated)
    $outcome = [EvolutionCuChildSession.SessionLaunchNative]::LaunchDirect($SessionId, $CommandLine, $WorkDir, $AllowUnelevated)
    return New-Attempt -Tier 'direct' -Ok ([bool]$outcome.Ok) -Elevated ([bool]$outcome.Elevated) -ProcessId ([int]$outcome.Pid) -ErrorCode ([int]$outcome.ErrorCode) -Message ([string]$outcome.Message)
}

# --- tier B: one-shot SYSTEM scheduled task ---------------------------------

function Invoke-TaskTier {
    param($Job, [string]$JobPath, [string]$ResultFile, [int]$WaitSeconds = 30)
    # schtasks prints ordinary failures on stderr; under PowerShell 5.1 a global
    # ErrorActionPreference=Stop would turn that into a terminating NativeCommandError.
    $ErrorActionPreference = 'Continue'
    $taskName = 'EvolutionCuChildSession-' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
    $stagedScript = Copy-StagedScript -StageDir ([string]$Job.stageDir)
    # schtasks /TR is capped at 261 characters, and Task Scheduler rejects a long
    # inline PowerShell command line (0x80070001). Put the command in a tiny .cmd
    # launcher and pass only its path to /TR.
    $taskCmdPath = Join-Path ([string]$Job.stageDir) 'child-session-task.cmd'
    $taskCommand = '"' + $script:PowerShellExe + '" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $stagedScript + '" -AsSystem -StagedJob "' + $JobPath + '"'
    Set-Content -LiteralPath $taskCmdPath -Value @('@echo off', $taskCommand) -Encoding ASCII
    $tr = $taskCmdPath

    $createOutput = & schtasks.exe /Create /TN $taskName /TR $tr /SC ONCE /ST 00:00 /RU SYSTEM /RL HIGHEST /F 2>&1
    if ($LASTEXITCODE -ne 0) {
        $code = [int]$LASTEXITCODE
        $msg = 'schtasks /Create failed: ' + ($createOutput -join ' ')
        return New-Attempt -Tier 'task' -Ok $false -Elevated $false -ProcessId 0 -ErrorCode $code -Message $msg
    }

    $runOutput = & schtasks.exe /Run /TN $taskName 2>&1
    $runExit = $LASTEXITCODE

    $deadline = (Get-Date).AddSeconds([Math]::Max($WaitSeconds, 1))
    while ((Get-Date) -lt $deadline) {
        if (Test-Path -LiteralPath $ResultFile) { break }
        Start-Sleep -Milliseconds 250
    }

    $taskResult = $null
    if (Test-Path -LiteralPath $ResultFile) {
        try { $taskResult = Get-Content -LiteralPath $ResultFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $taskResult = $null }
    }

    & schtasks.exe /Delete /TN $taskName /F 2>&1 | Out-Null

    if ($null -eq $taskResult) {
        $code = 1
        if ($runExit -ne 0) { $code = [int]$runExit }
        $msg = 'The SYSTEM scheduled task did not produce a result: ' + ($runOutput -join ' ')
        return New-Attempt -Tier 'task' -Ok $false -Elevated $false -ProcessId 0 -ErrorCode $code -Message $msg
    }

    return New-Attempt -Tier 'task' -Ok ([bool]$taskResult.ok) -Elevated ([bool]$taskResult.elevated) -ProcessId ([int]$taskResult.pid) -ErrorCode ([int]$taskResult.errorCode) -Message ([string]$taskResult.message)
}

# --- tier C: temporary one-shot LocalSystem Windows service -----------------

function Invoke-ServiceTier {
    param($Job, [string]$JobPath, [string]$ResultFile, [int]$WaitSeconds = 30)
    $serviceName = 'EvolutionCuChildSessionSvc' + [Guid]::NewGuid().ToString('N').Substring(0, 8)
    $stagedScript = Copy-StagedScript -StageDir ([string]$Job.stageDir)
    $binaryPath = (Get-QuotedArg $script:PowerShellExe) + ' -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File ' + (Get-QuotedArg $stagedScript) + ' -ServiceMode -StagedJob ' + (Get-QuotedArg $JobPath) + ' -ServiceName ' + $serviceName

    $rc = [EvolutionCuChildSession.SessionLaunchNative]::CreateAndStartService($serviceName, $binaryPath)
    if ($rc -ne 0) {
        $msg = 'CreateServiceW/StartServiceW failed with error ' + $rc.ToString()
        return New-Attempt -Tier 'service' -Ok $false -Elevated $false -ProcessId 0 -ErrorCode $rc -Message $msg
    }

    $deadline = (Get-Date).AddSeconds([Math]::Max($WaitSeconds, 1))
    while ((Get-Date) -lt $deadline) {
        if (Test-Path -LiteralPath $ResultFile) { break }
        Start-Sleep -Milliseconds 250
    }

    $serviceResult = $null
    if (Test-Path -LiteralPath $ResultFile) {
        try { $serviceResult = Get-Content -LiteralPath $ResultFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $serviceResult = $null }
    }

    [EvolutionCuChildSession.SessionLaunchNative]::DeleteTempService($serviceName)

    if ($null -eq $serviceResult) {
        return New-Attempt -Tier 'service' -Ok $false -Elevated $false -ProcessId 0 -ErrorCode 1 -Message 'The temporary LocalSystem service did not produce a result.'
    }

    return New-Attempt -Tier 'service' -Ok ([bool]$serviceResult.ok) -Elevated ([bool]$serviceResult.elevated) -ProcessId ([int]$serviceResult.pid) -ErrorCode ([int]$serviceResult.errorCode) -Message ([string]$serviceResult.message)
}

# --- worker modes ------------------------------------------------------------

if ($AsSystem) {
    if ([string]::IsNullOrEmpty($StagedJob)) { exit 1 }
    $job = Read-JobFile -Path $StagedJob
    $outcome = [EvolutionCuChildSession.SessionLaunchNative]::LaunchDirect([uint32]$job.sessionId, [string]$job.commandLine, [string]$job.workDir, $true)
    $result = New-SessionResult -Ok ([bool]$outcome.Ok) -Tier 'task' -Elevated ([bool]$outcome.Elevated) -ProcessId ([int]$outcome.Pid) -ErrorCode ([int]$outcome.ErrorCode) -Message ([string]$outcome.Message) -Attempts @() -UacCancelled $false
    Write-ResultFile -Path ([string]$job.resultFile) -Result $result
    if ($outcome.Ok) { exit 0 } else { exit 1 }
}

if ($ServiceMode) {
    if ([string]::IsNullOrEmpty($StagedJob)) { exit 1 }
    $job = Read-JobFile -Path $StagedJob
    [EvolutionCuChildSession.SessionLaunchNative]::ServiceSessionId = [uint32]$job.sessionId
    [EvolutionCuChildSession.SessionLaunchNative]::ServiceCommandLine = [string]$job.commandLine
    [EvolutionCuChildSession.SessionLaunchNative]::ServiceWorkDir = [string]$job.workDir
    $dispatchRc = [EvolutionCuChildSession.SessionLaunchNative]::RunOneShotServiceEntry($ServiceName)
    $outcome = [EvolutionCuChildSession.SessionLaunchNative]::ServiceOutcome
    if ($null -eq $outcome) {
        $outcome = New-Object EvolutionCuChildSession.SessionLaunchOutcome
        $outcome.Ok = $false
        $outcome.ErrorCode = 1
        $outcome.Message = 'The service dispatcher returned before the service main ran (error ' + $dispatchRc.ToString() + ').'
    }
    $result = New-SessionResult -Ok ([bool]$outcome.Ok) -Tier 'service' -Elevated ([bool]$outcome.Elevated) -ProcessId ([int]$outcome.Pid) -ErrorCode ([int]$outcome.ErrorCode) -Message ([string]$outcome.Message) -Attempts @() -UacCancelled $false
    Write-ResultFile -Path ([string]$job.resultFile) -Result $result
    if ($outcome.Ok) { exit 0 } else { exit 1 }
}

if (-not [string]::IsNullOrEmpty($StagedJob)) {
    # Elevated worker started by UAC: try the SYSTEM scheduled task, then the temp service.
    $job = Read-JobFile -Path $StagedJob
    $resultPath = $ResultFile
    if ([string]::IsNullOrEmpty($resultPath)) { $resultPath = [string]$job.resultFile }

    $attempts = New-Object System.Collections.ArrayList
    $taskAttempt = Invoke-TaskTier -Job $job -JobPath $StagedJob -ResultFile $resultPath -WaitSeconds $WaitSeconds
    [void]$attempts.Add($taskAttempt)
    if ($taskAttempt.ok) {
        $result = New-SessionResult -Ok $true -Tier 'task' -Elevated ([bool]$taskAttempt.elevated) -ProcessId ([int]$taskAttempt.pid) -ErrorCode 0 -Message ([string]$taskAttempt.message) -Attempts $attempts -UacCancelled $false
        Write-ResultFile -Path $resultPath -Result $result
        exit 0
    }

    $serviceAttempt = Invoke-ServiceTier -Job $job -JobPath $StagedJob -ResultFile $resultPath -WaitSeconds $WaitSeconds
    [void]$attempts.Add($serviceAttempt)
    $ok = [bool]$serviceAttempt.ok
    $result = New-SessionResult -Ok $ok -Tier 'service' -Elevated ([bool]$serviceAttempt.elevated) -ProcessId ([int]$serviceAttempt.pid) -ErrorCode ([int]$serviceAttempt.errorCode) -Message ([string]$serviceAttempt.message) -Attempts $attempts -UacCancelled $false
    Write-ResultFile -Path $resultPath -Result $result
    if ($ok) { exit 0 } else { exit 1 }
}

# --- normal delivery called by the Node session launcher ---------------------

$isAdministrator = Test-IsAdministrator
$commandLine = Get-HelperCommandLine -HelperPath $HelperPath -PipeName $Pipe -HelloKey $Key -HelperArgs $HelperArgs

if ([string]::IsNullOrWhiteSpace($StageDir)) {
    $StageDir = Join-Path ([System.IO.Path]::GetTempPath()) ('ecusl-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
    New-Item -ItemType Directory -Path $StageDir -Force | Out-Null
}
if ($StageDir -match '\s') {
    $bad = New-SessionResult -Ok $false -Tier 'direct' -Elevated $false -ProcessId 0 -ErrorCode 1 -Message 'StageDir must not contain whitespace.' -Attempts @() -UacCancelled $false
    Write-SessionResultToStdout -Result $bad
    exit 1
}

$jobPath = Join-Path $StageDir $script:JobFileName
$resultFile = Join-Path $StageDir $script:ResultFileName

$attempts = New-Object System.Collections.ArrayList

# shouldKeepDirectLaunch guard: an administrator caller must not accept an unelevated
# direct launch (it would consume the single-connection named pipe). Only non-admins
# may accept the unelevated direct result.
$allowUnelevatedDirect = -not $isAdministrator
$directAttempt = Invoke-DirectTier -SessionId ([uint32]$SessionId) -CommandLine $commandLine -WorkDir $WorkDir -AllowUnelevated $allowUnelevatedDirect
[void]$attempts.Add($directAttempt)
if ($directAttempt.ok) {
    $okResult = New-SessionResult -Ok $true -Tier 'direct' -Elevated ([bool]$directAttempt.elevated) -ProcessId ([int]$directAttempt.pid) -ErrorCode 0 -Message ([string]$directAttempt.message) -Attempts $attempts -UacCancelled $false
    Write-SessionResultToStdout -Result $okResult
    exit 0
}

# The staged job JSON has a no-space path (StageDir was checked above): the scheduled
# task command line (/TR) must not contain quotes or spaces.
$jobObject = [ordered]@{
    sessionId = $SessionId
    pipe = $Pipe
    helloKey = $Key
    helperPath = $HelperPath
    helperArgs = $HelperArgs
    workDir = $WorkDir
    stageDir = $StageDir
    scriptsRoot = $resolvedScriptsRoot
    waitSeconds = $WaitSeconds
    commandLine = $commandLine
    resultFile = $resultFile
}
Write-Utf8NoBom -Path $jobPath -Text (ConvertTo-Json -InputObject $jobObject -Depth 6 -Compress)

if ($isAdministrator) {
    $taskAttempt = Invoke-TaskTier -Job $jobObject -JobPath $jobPath -ResultFile $resultFile -WaitSeconds $WaitSeconds
    [void]$attempts.Add($taskAttempt)
    if ($taskAttempt.ok) {
        $okResult = New-SessionResult -Ok $true -Tier 'task' -Elevated ([bool]$taskAttempt.elevated) -ProcessId ([int]$taskAttempt.pid) -ErrorCode 0 -Message ([string]$taskAttempt.message) -Attempts $attempts -UacCancelled $false
        Write-SessionResultToStdout -Result $okResult
        exit 0
    }

    $serviceAttempt = Invoke-ServiceTier -Job $jobObject -JobPath $jobPath -ResultFile $resultFile -WaitSeconds $WaitSeconds
    [void]$attempts.Add($serviceAttempt)
    $ok = [bool]$serviceAttempt.ok
    $final = New-SessionResult -Ok $ok -Tier 'service' -Elevated ([bool]$serviceAttempt.elevated) -ProcessId ([int]$serviceAttempt.pid) -ErrorCode ([int]$serviceAttempt.errorCode) -Message ([string]$serviceAttempt.message) -Attempts $attempts -UacCancelled $false
    Write-SessionResultToStdout -Result $final
    if ($ok) { exit 0 } else { exit 1 }
}

# Non-admin: ask UAC once for an elevated worker, which then runs tier B then tier C.
$workerArgs = @('-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', $script:ScriptPath, '-StagedJob', $jobPath, '-ResultFile', $resultFile, '-ScriptsRoot', $resolvedScriptsRoot, '-WaitSeconds', [string]$WaitSeconds)
$uacCancelled = $false
$uacErrorCode = 0
try {
    $worker = Start-Process -FilePath $script:PowerShellExe -ArgumentList $workerArgs -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ErrorAction Stop
} catch {
    $ex = $_.Exception
    $code = 0
    if ($null -ne $ex.NativeErrorCode) { $code = [int]$ex.NativeErrorCode }
    if ($code -eq 1223 -or ([string]$ex.Message).ToLower().Contains('cancel')) {
        $uacCancelled = $true
        $uacErrorCode = 1223
    } else {
        $uacErrorCode = $code
    }
}

if ($uacCancelled) {
    $cancelledResult = New-SessionResult -Ok $false -Tier 'task' -Elevated $false -ProcessId 0 -ErrorCode 1223 -Message 'The user cancelled the UAC elevation prompt.' -Attempts $attempts -UacCancelled $true
    Write-SessionResultToStdout -Result $cancelledResult
    exit 1
}

$workerResult = $null
if (Test-Path -LiteralPath $resultFile) {
    try { $workerResult = Get-Content -LiteralPath $resultFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $workerResult = $null }
}

if ($null -ne $workerResult) {
    if ($null -ne $workerResult.attempts) { foreach ($a in @($workerResult.attempts)) { [void]$attempts.Add($a) } }
    $final = New-SessionResult -Ok ([bool]$workerResult.ok) -Tier ([string]$workerResult.tier) -Elevated ([bool]$workerResult.elevated) -ProcessId ([int]$workerResult.pid) -ErrorCode ([int]$workerResult.errorCode) -Message ([string]$workerResult.message) -Attempts $attempts -UacCancelled ([bool]$workerResult.uacCancelled)
    Write-SessionResultToStdout -Result $final
    if ($workerResult.ok) { exit 0 } else { exit 1 }
}

$failCode = 1
if ($uacErrorCode -ne 0) { $failCode = $uacErrorCode }
$failedResult = New-SessionResult -Ok $false -Tier 'task' -Elevated $false -ProcessId 0 -ErrorCode $failCode -Message 'The elevated worker did not produce a result.' -Attempts $attempts -UacCancelled $false
Write-SessionResultToStdout -Result $failedResult
exit 1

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
    [string]$HelperPath = '',
    [string]$HelperArgs = '',
    [string]$WorkDir = '',
    [string]$StageDir = '',
    [string]$ResultFile = '',
    [string]$StagedJob = '',
    [string]$HandoffPipe = '',
    [string]$ServiceName = '',
    [int]$WaitSeconds = 30,
    [switch]$KeyStdin,
    [switch]$AsSystem,
    [switch]$ServiceMode,
    [switch]$ElevatedWorker
)

$ErrorActionPreference = 'Stop'
$script:ScriptPath = $PSCommandPath
$script:PowerShellExe = Join-Path $PSHOME 'powershell.exe'
if (-not (Test-Path -LiteralPath $script:PowerShellExe)) { $script:PowerShellExe = 'powershell.exe' }
$script:StagedScriptName = 'child-session-launch.ps1'
$script:JobFileName = 'child-session-job.json'
$script:ResultFileName = 'child-session-result.json'
$script:HandoffPipePrefix = 'EvolutionCuSessionHandoff-'

# The hello key is a shared secret for the single-connection helper pipe. Command lines are
# visible to every process of the same user, so the key never travels on one: the Node session
# launcher writes it to this process's stdin instead (and the elevated launcher passes it to
# the SYSTEM helper through the process environment block only).
$HelloKey = ''
if ($KeyStdin) {
    $HelloKey = [Console]::In.ReadLine()
    if ($null -eq $HelloKey) { $HelloKey = '' }
    $HelloKey = $HelloKey.Trim()
}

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
        public static string ServiceHelloKey = "";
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

        private static IntPtr AppendEnvironmentVariable(IntPtr block, string name, string value)
        {
            if (block == IntPtr.Zero) return IntPtr.Zero;
            List<string> entries = new List<string>();
            long offset = block.ToInt64();
            while (true)
            {
                string entry = Marshal.PtrToStringUni(new IntPtr(offset));
                if (string.IsNullOrEmpty(entry)) break;
                entries.Add(entry);
                offset += (entry.Length + 1) * 2;
            }
            entries.Add(name + "=" + value);
            string joined = string.Join("\0", entries.ToArray()) + "\0";
            return Marshal.StringToHGlobalUni(joined);
        }

        private static SessionLaunchOutcome TryCreateProcessAsUser(IntPtr token, string commandLine, string workDir, bool elevated, string helloKey)
        {
            SessionLaunchOutcome outcome = new SessionLaunchOutcome();
            IntPtr environment = IntPtr.Zero;
            bool haveEnvironment = NativeMethods.CreateEnvironmentBlock(out environment, token, false);
            bool ownEnvironment = false;
            if (haveEnvironment && !string.IsNullOrEmpty(helloKey))
            {
                // The helper reads the pipe key from its environment block so the key
                // never shows up on any process command line.
                IntPtr withKey = AppendEnvironmentVariable(environment, "EVOCU_SESSION_HELLO_KEY", helloKey);
                if (withKey != IntPtr.Zero)
                {
                    NativeMethods.DestroyEnvironmentBlock(environment);
                    environment = withKey;
                    ownEnvironment = true;
                }
            }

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
            if (haveEnvironment)
            {
                if (ownEnvironment) Marshal.FreeHGlobal(environment);
                else NativeMethods.DestroyEnvironmentBlock(environment);
            }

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

        public static SessionLaunchOutcome TryLaunchWithToken(IntPtr token, uint sessionId, string commandLine, string workDir, bool allowUnelevatedFallback, string helloKey)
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
                                SessionLaunchOutcome linkedOutcome = TryCreateProcessAsUser(linkedPrimary, commandLine, workDir, true, helloKey);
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
                    SessionLaunchOutcome primaryOutcome = TryCreateProcessAsUser(primary, commandLine, workDir, elevationType == 2, helloKey);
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
                        SessionLaunchOutcome plainOutcome = TryCreateProcessAsUser(plain, commandLine, workDir, false, helloKey);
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

        public static SessionLaunchOutcome LaunchDirect(uint sessionId, string commandLine, string workDir, bool allowUnelevatedFallback, string helloKey)
        {
            EnableRequiredPrivileges();

            IntPtr userToken = IntPtr.Zero;
            string detail = "";
            if (NativeMethods.WTSQueryUserToken(sessionId, out userToken) && userToken != IntPtr.Zero)
            {
                try
                {
                    SessionLaunchOutcome fromWts = TryLaunchWithToken(userToken, sessionId, commandLine, workDir, allowUnelevatedFallback, helloKey);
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
                        SessionLaunchOutcome fromProcess = TryLaunchWithToken(procToken, sessionId, commandLine, workDir, allowUnelevatedFallback, helloKey);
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
                ServiceOutcome = LaunchDirect(ServiceSessionId, ServiceCommandLine, ServiceWorkDir, true, ServiceHelloKey);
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

# The scripts root is never taken from the caller or from a staged job file: a job JSON
# that named an arbitrary scriptsRoot used to let a low-privilege user get native-loader.ps1
# from their own directory loaded as SYSTEM. Only this script's own directory is trusted.
$resolvedScriptsRoot = $PSScriptRoot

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
    # The hello key is not an argument: the helper reads EVOCU_SESSION_HELLO_KEY from the
    # environment block this launcher builds for it.
    param([string]$HelperPath, [string]$PipeName, [string]$HelperArgs)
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
    if (-not [string]::IsNullOrEmpty($HelperArgs)) { [void]$parts.Add($HelperArgs) }
    return ($parts -join ' ')
}

function New-HandoffPipe {
    param([string]$PipeName)
    # One-shot pipe whose DACL admits only SYSTEM and Administrators: a same-user process
    # can neither connect nor read the hello key carried in the handoff.
    $security = New-Object System.IO.Pipes.PipeSecurity
    $security.SetAccessRuleProtection($true, $false)
    foreach ($sidValue in @('S-1-5-18', 'S-1-5-32-544')) {
        $sid = New-Object System.Security.Principal.SecurityIdentifier($sidValue)
        $rule = New-Object System.IO.Pipes.PipeAccessRule($sid, [System.IO.Pipes.PipeAccessRights]::FullControl, [System.Security.AccessControl.AccessControlType]::Allow)
        $security.AddAccessRule($rule)
    }
    return (New-Object System.IO.Pipes.NamedPipeServerStream($PipeName, [System.IO.Pipes.PipeDirection]::Out, 1, [System.IO.Pipes.PipeTransmissionMode]::Byte, [System.IO.Pipes.PipeOptions]::None, 65536, 65536, $security))
}

function Test-HandoffPipeClient {
    param($Pipe, [int]$ExpectedProcessId)
    # The server writes the hello key only to the elevated worker it started: the client
    # process id must be that worker and its token must be elevated.
    if ($null -eq $Pipe -or $ExpectedProcessId -le 0) { return $false }
    if (-not ('EvolutionCuHandoff.PipeClientGuard' -as [type])) {
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace EvolutionCuHandoff
{
    public static class PipeClientGuard
    {
        public static string LastReason = "";
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetNamedPipeClientProcessId(IntPtr pipe, out uint clientProcessId);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, int processId);
        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool OpenProcessToken(IntPtr processHandle, uint desiredAccess, out IntPtr tokenHandle);
        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetTokenInformation(IntPtr tokenHandle, int tokenInformationClass, IntPtr tokenInformation, int tokenInformationLength, out int returnLength);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr handle);

        public static bool IsExpectedElevatedClient(IntPtr pipeHandle, int expectedProcessId)
        {
            LastReason = "";
            if (pipeHandle == IntPtr.Zero || pipeHandle == new IntPtr(-1)) { LastReason = "invalid_handle"; return false; }
            try
            {
                uint clientPid = 0;
                if (!GetNamedPipeClientProcessId(pipeHandle, out clientPid)) { LastReason = "get_client_pid_err=" + Marshal.GetLastWin32Error(); return false; }
                if (clientPid == 0 || clientPid != (uint)expectedProcessId) { LastReason = "client_pid_mismatch=" + clientPid + "_vs_" + expectedProcessId; return false; }
                IntPtr process = OpenProcess(0x1000, false, (int)clientPid);
                if (process == IntPtr.Zero) { LastReason = "open_process_err=" + Marshal.GetLastWin32Error(); return false; }
                try
                {
                    IntPtr token = IntPtr.Zero;
                    if (!OpenProcessToken(process, 0x0008, out token)) { LastReason = "open_token_err=" + Marshal.GetLastWin32Error(); return false; }
                    try
                    {
                        int size = 0;
                        GetTokenInformation(token, 20, IntPtr.Zero, 0, out size);
                        if (size < 4) { LastReason = "token_info_size_err=" + Marshal.GetLastWin32Error(); return false; }
                        IntPtr buffer = Marshal.AllocHGlobal(size);
                        try
                        {
                            int written = 0;
                            if (!GetTokenInformation(token, 20, buffer, size, out written)) { LastReason = "token_info_err=" + Marshal.GetLastWin32Error(); return false; }
                            bool elevated = Marshal.ReadInt32(buffer) != 0;
                            if (!elevated) { LastReason = "client_not_elevated"; }
                            return elevated;
                        }
                        finally { Marshal.FreeHGlobal(buffer); }
                    }
                    finally { CloseHandle(token); }
                }
                finally { CloseHandle(process); }
            }
            catch (Exception ex) { LastReason = "exception=" + ex.GetType().Name; return false; }
        }

        // WaitForPipeDrain() blocks forever if the client never reads; bound it so a
        // stuck worker cannot hold the launcher until the caller's 120s timeout.
        public static bool WaitDrain(System.IO.Pipes.NamedPipeServerStream pipe, int timeoutMs)
        {
            if (pipe == null) { return false; }
            try
            {
                int done = 0;
                System.Threading.ManualResetEventSlim gate = new System.Threading.ManualResetEventSlim(false);
                System.Threading.Thread thread = new System.Threading.Thread(delegate()
                {
                    try { pipe.WaitForPipeDrain(); } catch { }
                    done = 1;
                    gate.Set();
                });
                thread.IsBackground = true;
                thread.Start();
                bool settled = gate.Wait(timeoutMs > 0 ? timeoutMs : 5000);
                return settled && done == 1;
            }
            catch { return false; }
        }
    }
}
'@ -Language CSharp -ErrorAction Stop | Out-Null
    }
    try {
        $handle = $Pipe.SafePipeHandle.DangerousGetHandle()
        return [bool][EvolutionCuHandoff.PipeClientGuard]::IsExpectedElevatedClient($handle, $ExpectedProcessId)
    } catch {
        return $false
    }
}

function Get-StagedScriptPath {
    param([string]$StageDir)
    return (Join-Path $StageDir $script:StagedScriptName)
}

function Test-ReparsePointInPath {
    param([string]$Path)
    # True only when neither the path nor any existing ancestor is a reparse point
    # (junction, symlink or mount point): a redirected parent would silently move a
    # privileged directory somewhere a same-user process can write.
    if ([string]::IsNullOrEmpty($Path)) { return $false }
    try {
        $current = [System.IO.Path]::GetFullPath($Path)
        while ($true) {
            $root = [System.IO.Path]::GetPathRoot($current)
            $probe = $current
            if ($probe.Length -gt $root.Length) { $probe = $probe.TrimEnd('\') }
            if ([System.IO.File]::Exists($probe) -or [System.IO.Directory]::Exists($probe)) {
                $attrs = [System.IO.File]::GetAttributes($probe)
                if (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
            }
            if ($probe.Length -le $root.Length) { break }
            $parent = [System.IO.Path]::GetDirectoryName($probe)
            if ([string]::IsNullOrEmpty($parent) -or $parent -eq $current) { break }
            $current = $parent
        }
        return $true
    } catch {
        return $false
    }
}

function Protect-PrivilegedDirectory {
    param([string]$Path)
    # SYSTEM and Administrators only, inheritance removed, owner Administrators. Throws
    # on failure: a directory that could not be locked down is never used for staging.
    if ([string]::IsNullOrEmpty($Path)) { throw 'The privileged directory path is empty.' }
    $acl = New-Object System.Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
    $propagation = [System.Security.AccessControl.PropagationFlags]::None
    $allow = [System.Security.AccessControl.AccessControlType]::Allow
    foreach ($sidValue in @('S-1-5-18', 'S-1-5-32-544')) {
        $sid = New-Object System.Security.Principal.SecurityIdentifier($sidValue)
        $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', $inheritance, $propagation, $allow)
        $acl.AddAccessRule($rule)
    }
    [System.IO.Directory]::SetAccessControl($Path, $acl)
    $di = New-Object System.IO.DirectoryInfo($Path)
    $sec = $di.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access -bor [System.Security.AccessControl.AccessControlSections]::Owner)
    $sec.SetOwner((New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')))
    $di.SetAccessControl($sec)
}

function Get-PrivilegedStageRoot {
    # Only administrators can write under ProgramData\EvolutionCu. The ProgramData chain
    # is checked for reparse points, and a directory that already exists must already be
    # SYSTEM/Administrators-owned with a protected ACL: a same-user non-administrator
    # process that pre-created it (it may still hold an open handle) can never be trusted.
    $programData = [string]$env:ProgramData
    if ([string]::IsNullOrWhiteSpace($programData)) { throw 'ProgramData is not set.' }
    if (-not (Test-ReparsePointInPath -Path $programData)) { throw 'The ProgramData path contains a reparse point.' }
    if (-not [System.IO.Directory]::Exists($programData)) { throw 'The ProgramData directory does not exist.' }
    $base = Join-Path $programData 'EvolutionCu'
    $root = Join-Path $base 'session-stage'
    foreach ($dir in @($base, $root)) {
        if (-not [System.IO.Directory]::Exists($dir)) {
            [void][System.IO.Directory]::CreateDirectory($dir)
            Protect-PrivilegedDirectory -Path $dir
        }
        if (-not (Test-PrivilegedDirectory -Path $dir)) { throw ('The privileged staging directory failed validation: ' + $dir) }
    }
    return $root
}

function Get-ScriptSha256 {
    param([string]$Path)
    try {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        try {
            $stream = [System.IO.File]::OpenRead($Path)
            try { $bytes = $sha.ComputeHash($stream) } finally { $stream.Dispose() }
        } finally { $sha.Dispose() }
        return ([System.BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
    } catch {
        return ''
    }
}

function New-PrivilegedStage {
    param([string]$ScriptPath, [string]$ExpectedSha256)
    # The job pins the hash of the script the elevated caller itself started from
    # (ExpectedSha256). The source is hashed before the copy and the staged copy is hashed
    # again after it: a same-user process swapping the user-writable source in between
    # cannot make the staged script differ from the protected baseline.
    if ([string]::IsNullOrEmpty($ExpectedSha256) -or ($ExpectedSha256 -notmatch '^[0-9a-f]{64}$')) { return $null }
    try {
        if (-not (Test-ReparsePointInPath -Path $ScriptPath)) { return $null }
        $sourceHash = Get-ScriptSha256 -Path $ScriptPath
        if ([string]::IsNullOrEmpty($sourceHash)) { return $null }
        if ($sourceHash -ne $ExpectedSha256) { return $null }
        $root = Get-PrivilegedStageRoot
        $stageDir = Join-Path $root ('run-' + [Guid]::NewGuid().ToString('N').Substring(0, 12))
        [void][System.IO.Directory]::CreateDirectory($stageDir)
        Protect-PrivilegedDirectory -Path $stageDir
        if (-not (Test-PrivilegedDirectory -Path $stageDir)) { return $null }
        $destination = Get-StagedScriptPath $stageDir
        if ([System.IO.Path]::GetFullPath($destination) -ne [System.IO.Path]::GetFullPath($ScriptPath)) {
            [System.IO.File]::Copy($ScriptPath, $destination, $true)
        }
        if (-not (Test-ReparsePointInPath -Path $destination)) { return $null }
        $hash = Get-ScriptSha256 -Path $destination
        if ([string]::IsNullOrEmpty($hash)) { return $null }
        if ($hash -ne $ExpectedSha256) { return $null }
        return [ordered]@{ stageDir = $stageDir; scriptPath = $destination; scriptHash = $hash }
    } catch {
        return $null
    }
}

function Test-PrivilegedDirectory {
    param([string]$Path)
    # Owner, DACL, deny ACEs and reparse points are all part of the check: a directory is
    # privileged only when it is owned by SYSTEM or Administrators, its DACL is protected,
    # every ACE allows only SYSTEM/Administrators, no Deny ACE exists, and no ancestor is
    # a reparse point.
    if ([string]::IsNullOrEmpty($Path)) { return $false }
    try {
        $full = [System.IO.Path]::GetFullPath($Path)
        if (-not [System.IO.Directory]::Exists($full)) { return $false }
        if (-not (Test-ReparsePointInPath -Path $full)) { return $false }
        $allowed = @('S-1-5-18', 'S-1-5-32-544')
        $di = New-Object System.IO.DirectoryInfo($full)
        $acl = $di.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access -bor [System.Security.AccessControl.AccessControlSections]::Owner)
        if (-not $acl.AreAccessRulesProtected) { return $false }
        $ownerSid = $acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
        if ($allowed -notcontains $ownerSid) { return $false }
        $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
        $hasSystem = $false
        $hasAdmins = $false
        foreach ($rule in $rules) {
            $sid = $rule.IdentityReference.Value
            $type = [string]$rule.AccessControlType
            $rights = [string]$rule.FileSystemRights
            if ($type -eq 'Deny') { return $false }
            if ($allowed -notcontains $sid) { return $false }
            if (($rights -match 'FullControl') -or ($rights -match 'Modify') -or ($rights -match 'Write')) {
                if ($sid -eq 'S-1-5-18') { $hasSystem = $true }
                if ($sid -eq 'S-1-5-32-544') { $hasAdmins = $true }
            }
        }
        return ($hasSystem -and $hasAdmins)
    } catch {
        return $false
    }
}

function Test-StageFilePath {
    param([string]$Path, [string]$StageDir)
    if ([string]::IsNullOrEmpty($Path) -or [string]::IsNullOrEmpty($StageDir)) { return $false }
    try {
        $fullPath = [System.IO.Path]::GetFullPath($Path)
        $fullDir = [System.IO.Path]::GetFullPath($StageDir).TrimEnd('\') + '\'
        if (-not $fullPath.StartsWith($fullDir, [System.StringComparison]::OrdinalIgnoreCase)) { return $false }
        $rest = $fullPath.Substring($fullDir.Length)
        if ($rest.Length -eq 0 -or $rest.Contains('\') -or $rest.Contains('/')) { return $false }
        if (-not (Test-ReparsePointInPath -Path $fullPath)) { return $false }
        return $true
    } catch {
        return $false
    }
}

function Test-UserResultPath {
    param([string]$Path, [string]$StageDir)
    if (-not (Test-StageFilePath -Path $Path -StageDir $StageDir)) { return $false }
    try {
        $fullDir = [System.IO.Path]::GetFullPath($StageDir)
        if (-not [System.IO.Directory]::Exists($fullDir)) { return $false }
        if (([System.IO.File]::GetAttributes($fullDir) -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
        if ([System.IO.File]::Exists($Path)) { return $false }
        return $true
    } catch {
        return $false
    }
}

function Get-TrustedJob {
    param([string]$JobPath)
    # A job is trusted only when it sits in an administrator-only staging directory,
    # next to a staged copy of this script whose SHA-256 the job pins, and this process
    # is that staged copy. scriptsRoot is never read from the job.
    if ([string]::IsNullOrEmpty($JobPath)) { return $null }
    $jobDir = Split-Path -Parent $JobPath
    # The job must sit directly under the administrator-only staging root; any other
    # directory is not trusted even if its ACL looks right.
    try {
        $stageRoot = [System.IO.Path]::GetFullPath((Join-Path ([string]$env:ProgramData) 'EvolutionCu\session-stage')).TrimEnd('\')
        $jobDirFull = [System.IO.Path]::GetFullPath($jobDir).TrimEnd('\')
        if (-not $jobDirFull.StartsWith($stageRoot + '\', [System.StringComparison]::OrdinalIgnoreCase)) { return $null }
    } catch { return $null }
    if (-not (Test-PrivilegedDirectory -Path $jobDir)) { return $null }
    if (-not (Test-StageFilePath -Path $JobPath -StageDir $jobDir)) { return $null }
    try { $job = Read-JobFile -Path $JobPath } catch { return $null }
    if ($null -eq $job) { return $null }
    foreach ($name in @('stageDir', 'scriptHash', 'commandLine', 'resultFile', 'helloKey')) {
        if ($null -eq $job.PSObject.Properties[$name]) { return $null }
    }
    $stageDir = [string]$job.stageDir
    if (-not (Test-PrivilegedDirectory -Path $stageDir)) { return $null }
    if (-not (Test-StageFilePath -Path $JobPath -StageDir $stageDir)) { return $null }
    $stagedScript = Get-StagedScriptPath -StageDir $stageDir
    if (-not [System.IO.File]::Exists($stagedScript)) { return $null }
    $actual = Get-ScriptSha256 -Path $stagedScript
    if ([string]::IsNullOrEmpty($actual)) { return $null }
    if ($actual -ne ([string]$job.scriptHash).ToLowerInvariant()) { return $null }
    if ([System.IO.Path]::GetFullPath($script:ScriptPath) -ne [System.IO.Path]::GetFullPath($stagedScript)) { return $null }
    return $job
}

function New-StageJob {
    param([string]$StageDir, [string]$ScriptHash, [uint32]$SessionId, [string]$Pipe, [string]$HelloKey, [string]$HelperPath, [string]$HelperArgs, [string]$WorkDir, [int]$WaitSeconds, [string]$CommandLine, [string]$ResultFile)
    return [ordered]@{
        sessionId = $SessionId
        pipe = $Pipe
        helloKey = $HelloKey
        helperPath = $HelperPath
        helperArgs = $HelperArgs
        workDir = $WorkDir
        stageDir = $StageDir
        scriptHash = $ScriptHash
        waitSeconds = $WaitSeconds
        commandLine = $CommandLine
        resultFile = $ResultFile
    }
}

function Write-StageJob {
    param([string]$Path, $Job)
    Write-Utf8NoBom -Path $Path -Text (ConvertTo-Json -InputObject $Job -Depth 6 -Compress)
}

function Write-NewResultFile {
    param([string]$Path, $Result)
    # CreateNew: an existing file is refused, so a pre-created or redirected path can
    # never make the elevated worker overwrite something else.
    $encoding = New-Object System.Text.UTF8Encoding($false)
    $bytes = $encoding.GetBytes((ConvertTo-Json -InputObject $Result -Depth 8 -Compress))
    $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
    try { $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
}

function Write-ValidationFailure {
    param([string]$ResultFile, [string]$Tier, [string]$Message)
    if ([string]::IsNullOrEmpty($ResultFile)) { return }
    try {
        Write-ResultFile -Path $ResultFile -Result (New-SessionResult -Ok $false -Tier $Tier -Elevated $false -ProcessId 0 -ErrorCode 1 -Message $Message -Attempts @() -UacCancelled $false)
    } catch { }
}

# --- tier A: direct CreateProcessAsUserW -------------------------------------

function Invoke-DirectTier {
    param([uint32]$SessionId, [string]$CommandLine, [string]$WorkDir, [string]$HelloKey, [bool]$AllowUnelevated)
    $outcome = [EvolutionCuChildSession.SessionLaunchNative]::LaunchDirect($SessionId, $CommandLine, $WorkDir, $AllowUnelevated, $HelloKey)
    return New-Attempt -Tier 'direct' -Ok ([bool]$outcome.Ok) -Elevated ([bool]$outcome.Elevated) -ProcessId ([int]$outcome.Pid) -ErrorCode ([int]$outcome.ErrorCode) -Message ([string]$outcome.Message)
}

# --- tier B: one-shot SYSTEM scheduled task ---------------------------------

function Invoke-TaskTier {
    param($Job, [string]$JobPath, [string]$ResultFile, [int]$WaitSeconds = 30)
    # schtasks prints ordinary failures on stderr; under PowerShell 5.1 a global
    # ErrorActionPreference=Stop would turn that into a terminating NativeCommandError.
    $ErrorActionPreference = 'Continue'
    $stageDir = [string]$Job.stageDir
    if (-not (Test-PrivilegedDirectory -Path $stageDir)) {
        return New-Attempt -Tier 'task' -Ok $false -Elevated $false -ProcessId 0 -ErrorCode 1 -Message 'The session launch staging directory is not restricted to administrators.'
    }
    if (-not (Test-StageFilePath -Path $JobPath -StageDir $stageDir)) {
        return New-Attempt -Tier 'task' -Ok $false -Elevated $false -ProcessId 0 -ErrorCode 1 -Message 'The session launch job is outside the staging directory.'
    }
    if (-not (Test-StageFilePath -Path $ResultFile -StageDir $stageDir)) {
        return New-Attempt -Tier 'task' -Ok $false -Elevated $false -ProcessId 0 -ErrorCode 1 -Message 'The session launch result path is outside the staging directory.'
    }
    $stagedScript = Get-StagedScriptPath -StageDir $stageDir
    if (-not [System.IO.File]::Exists($stagedScript)) {
        return New-Attempt -Tier 'task' -Ok $false -Elevated $false -ProcessId 0 -ErrorCode 1 -Message 'The staged session launcher script is missing.'
    }
    $taskName = 'EvolutionCuChildSession-' + [Guid]::NewGuid().ToString('N').Substring(0, 12)
    # schtasks /TR is capped at 261 characters, and Task Scheduler rejects a long
    # inline PowerShell command line (0x80070001). Put the command in a tiny .cmd
    # launcher and pass only its path to /TR.
    $taskCmdPath = Join-Path $stageDir 'child-session-task.cmd'
    $taskCommand = '"' + $script:PowerShellExe + '" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $stagedScript + '" -AsSystem -StagedJob "' + $JobPath + '" -ResultFile "' + $ResultFile + '"'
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
    $stageDir = [string]$Job.stageDir
    if (-not (Test-PrivilegedDirectory -Path $stageDir)) {
        return New-Attempt -Tier 'service' -Ok $false -Elevated $false -ProcessId 0 -ErrorCode 1 -Message 'The session launch staging directory is not restricted to administrators.'
    }
    if (-not (Test-StageFilePath -Path $JobPath -StageDir $stageDir)) {
        return New-Attempt -Tier 'service' -Ok $false -Elevated $false -ProcessId 0 -ErrorCode 1 -Message 'The session launch job is outside the staging directory.'
    }
    if (-not (Test-StageFilePath -Path $ResultFile -StageDir $stageDir)) {
        return New-Attempt -Tier 'service' -Ok $false -Elevated $false -ProcessId 0 -ErrorCode 1 -Message 'The session launch result path is outside the staging directory.'
    }
    $stagedScript = Get-StagedScriptPath -StageDir $stageDir
    if (-not [System.IO.File]::Exists($stagedScript)) {
        return New-Attempt -Tier 'service' -Ok $false -Elevated $false -ProcessId 0 -ErrorCode 1 -Message 'The staged session launcher script is missing.'
    }
    $binaryPath = (Get-QuotedArg $script:PowerShellExe) + ' -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File ' + (Get-QuotedArg $stagedScript) + ' -ServiceMode -StagedJob ' + (Get-QuotedArg $JobPath) + ' -ResultFile ' + (Get-QuotedArg $ResultFile) + ' -ServiceName ' + $serviceName

    $rc = [EvolutionCuChildSession.SessionLaunchNative]::CreateAndStartService($serviceName, $binaryPath)
    try {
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
    } finally {
        try { [EvolutionCuChildSession.SessionLaunchNative]::DeleteTempService($serviceName) } catch { }
    }

    if ($null -eq $serviceResult) {
        return New-Attempt -Tier 'service' -Ok $false -Elevated $false -ProcessId 0 -ErrorCode 1 -Message 'The temporary LocalSystem service did not produce a result.'
    }

    return New-Attempt -Tier 'service' -Ok ([bool]$serviceResult.ok) -Elevated ([bool]$serviceResult.elevated) -ProcessId ([int]$serviceResult.pid) -ErrorCode ([int]$serviceResult.errorCode) -Message ([string]$serviceResult.message)
}

# --- worker modes ------------------------------------------------------------

if ($AsSystem) {
    # Runs as SYSTEM. Only a job inside an administrator-only staging directory whose
    # staged script hash matches the script being executed is trusted.
    $job = Get-TrustedJob -JobPath $StagedJob
    if ($null -eq $job) {
        Write-ValidationFailure -ResultFile $ResultFile -Tier 'task' -Message 'The staged session launch job failed validation.'
        exit 1
    }
    $resultPath = $ResultFile
    if ([string]::IsNullOrEmpty($resultPath)) { $resultPath = [string]$job.resultFile }
    if (-not (Test-StageFilePath -Path $resultPath -StageDir ([string]$job.stageDir))) {
        Write-ValidationFailure -ResultFile $ResultFile -Tier 'task' -Message 'The session launch result path is outside the staging directory.'
        exit 1
    }
    $outcome = [EvolutionCuChildSession.SessionLaunchNative]::LaunchDirect([uint32]$job.sessionId, [string]$job.commandLine, [string]$job.workDir, $true, [string]$job.helloKey)
    $result = New-SessionResult -Ok ([bool]$outcome.Ok) -Tier 'task' -Elevated ([bool]$outcome.Elevated) -ProcessId ([int]$outcome.Pid) -ErrorCode ([int]$outcome.ErrorCode) -Message ([string]$outcome.Message) -Attempts @() -UacCancelled $false
    Write-ResultFile -Path $resultPath -Result $result
    if ($outcome.Ok) { exit 0 } else { exit 1 }
}

if ($ServiceMode) {
    $job = Get-TrustedJob -JobPath $StagedJob
    if ($null -eq $job) {
        Write-ValidationFailure -ResultFile $ResultFile -Tier 'service' -Message 'The staged session launch job failed validation.'
        exit 1
    }
    $resultPath = $ResultFile
    if ([string]::IsNullOrEmpty($resultPath)) { $resultPath = [string]$job.resultFile }
    if (-not (Test-StageFilePath -Path $resultPath -StageDir ([string]$job.stageDir))) {
        Write-ValidationFailure -ResultFile $ResultFile -Tier 'service' -Message 'The session launch result path is outside the staging directory.'
        exit 1
    }
    [EvolutionCuChildSession.SessionLaunchNative]::ServiceSessionId = [uint32]$job.sessionId
    [EvolutionCuChildSession.SessionLaunchNative]::ServiceCommandLine = [string]$job.commandLine
    [EvolutionCuChildSession.SessionLaunchNative]::ServiceWorkDir = [string]$job.workDir
    [EvolutionCuChildSession.SessionLaunchNative]::ServiceHelloKey = [string]$job.helloKey
    $dispatchRc = [EvolutionCuChildSession.SessionLaunchNative]::RunOneShotServiceEntry($ServiceName)
    $outcome = [EvolutionCuChildSession.SessionLaunchNative]::ServiceOutcome
    if ($null -eq $outcome) {
        $outcome = New-Object EvolutionCuChildSession.SessionLaunchOutcome
        $outcome.Ok = $false
        $outcome.ErrorCode = 1
        $outcome.Message = 'The service dispatcher returned before the service main ran (error ' + $dispatchRc.ToString() + ').'
    }
    $result = New-SessionResult -Ok ([bool]$outcome.Ok) -Tier 'service' -Elevated ([bool]$outcome.Elevated) -ProcessId ([int]$outcome.Pid) -ErrorCode ([int]$outcome.ErrorCode) -Message ([string]$outcome.Message) -Attempts @() -UacCancelled $false
    Write-ResultFile -Path $resultPath -Result $result
    if ($outcome.Ok) { exit 0 } else { exit 1 }
}

if ($ElevatedWorker) {
    # Started by UAC as an administrator. Read the handoff from the caller's one-shot
    # named pipe (its DACL admits only SYSTEM and Administrators), stage this script into
    # an administrator-only directory against the baseline hash the caller pinned, run the
    # SYSTEM task and then the temp service against that staging directory, and write the
    # summary back to the caller's result file with CreateNew.
    $resultPath = $ResultFile
    $result = $null
    $handoff = $null
    if (-not [string]::IsNullOrWhiteSpace($HandoffPipe)) {
        try {
            $handoffClient = New-Object System.IO.Pipes.NamedPipeClientStream('.', $HandoffPipe, [System.IO.Pipes.PipeDirection]::In, [System.IO.Pipes.PipeOptions]::None)
            try {
                $handoffClient.Connect(30000)
                $reader = New-Object System.IO.StreamReader($handoffClient, [System.Text.Encoding]::UTF8)
                try {
                    $handoffText = $reader.ReadToEnd()
                    if (-not [string]::IsNullOrEmpty($handoffText)) { $handoff = $handoffText | ConvertFrom-Json }
                } finally { $reader.Dispose() }
            } finally { $handoffClient.Dispose() }
        } catch { $handoff = $null }
    }
    if ($null -eq $handoff) {
        $result = New-SessionResult -Ok $false -Tier 'task' -Elevated $true -ProcessId 0 -ErrorCode 1 -Message 'The elevated session launch handoff could not be read.' -Attempts @() -UacCancelled $false
        if (-not [string]::IsNullOrEmpty($resultPath)) { try { Write-ResultFile -Path $resultPath -Result $result } catch { } }
        exit 1
    }
    $parentStage = [string]$handoff.parentStageDir
    if ([string]::IsNullOrEmpty($resultPath)) { $resultPath = [string]$handoff.resultFile }
    if (-not (Test-UserResultPath -Path $resultPath -StageDir $parentStage)) { exit 1 }
    $commandLine = Get-HelperCommandLine -HelperPath ([string]$handoff.helperPath) -PipeName ([string]$handoff.pipe) -HelperArgs ([string]$handoff.helperArgs)
    # The worker must have been started from the same script the caller pinned: the
    # baseline hash travels with the handoff and is compared with this script on disk.
    $handoffHash = ''
    if ($null -ne $handoff.scriptHash) { $handoffHash = ([string]$handoff.scriptHash).ToLowerInvariant() }
    $baselineHash = Get-ScriptSha256 -Path $script:ScriptPath
    $stage = $null
    if ([string]::IsNullOrEmpty($baselineHash) -or $baselineHash -ne $handoffHash) {
        $result = New-SessionResult -Ok $false -Tier 'task' -Elevated $true -ProcessId 0 -ErrorCode 1 -Message 'The session launcher script changed before it could be staged.' -Attempts @() -UacCancelled $false
    } elseif ($null -eq ($stage = New-PrivilegedStage -ScriptPath $script:ScriptPath -ExpectedSha256 $baselineHash)) {
        $result = New-SessionResult -Ok $false -Tier 'task' -Elevated $true -ProcessId 0 -ErrorCode 1 -Message 'The session launcher could not prepare an administrator-only staging directory.' -Attempts @() -UacCancelled $false
    } else {
        $stageDir = [string]$stage.stageDir
        $stageResultFile = Join-Path $stageDir $script:ResultFileName
        $job = New-StageJob -StageDir $stageDir -ScriptHash ([string]$stage.scriptHash) -SessionId ([uint32]$handoff.sessionId) -Pipe ([string]$handoff.pipe) -HelloKey ([string]$handoff.helloKey) -HelperPath ([string]$handoff.helperPath) -HelperArgs ([string]$handoff.helperArgs) -WorkDir ([string]$handoff.workDir) -WaitSeconds ([int]$handoff.waitSeconds) -CommandLine $commandLine -ResultFile $stageResultFile
        $jobPath = Join-Path $stageDir $script:JobFileName
        Write-StageJob -Path $jobPath -Job $job
        $wait = [Math]::Max([int]$handoff.waitSeconds, 1)
        $attempts = New-Object System.Collections.ArrayList
        $taskAttempt = Invoke-TaskTier -Job $job -JobPath $jobPath -ResultFile $stageResultFile -WaitSeconds $wait
        [void]$attempts.Add($taskAttempt)
        if ($taskAttempt.ok) {
            $result = New-SessionResult -Ok $true -Tier 'task' -Elevated ([bool]$taskAttempt.elevated) -ProcessId ([int]$taskAttempt.pid) -ErrorCode 0 -Message ([string]$taskAttempt.message) -Attempts $attempts -UacCancelled $false
        } else {
            $serviceAttempt = Invoke-ServiceTier -Job $job -JobPath $jobPath -ResultFile $stageResultFile -WaitSeconds $wait
            [void]$attempts.Add($serviceAttempt)
            $ok = [bool]$serviceAttempt.ok
            $result = New-SessionResult -Ok $ok -Tier 'service' -Elevated ([bool]$serviceAttempt.elevated) -ProcessId ([int]$serviceAttempt.pid) -ErrorCode ([int]$serviceAttempt.errorCode) -Message ([string]$serviceAttempt.message) -Attempts $attempts -UacCancelled $false
        }
        Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    if ($null -ne $result) {
        try { Write-NewResultFile -Path $resultPath -Result $result } catch { exit 1 }
    }
    if ($null -ne $result -and [bool]$result.ok) { exit 0 } else { exit 1 }
}

# --- normal delivery called by the Node session launcher ---------------------

$isAdministrator = Test-IsAdministrator
$commandLine = Get-HelperCommandLine -HelperPath $HelperPath -PipeName $Pipe -HelperArgs $HelperArgs

if ([string]::IsNullOrWhiteSpace($StageDir)) {
    $StageDir = Join-Path ([System.IO.Path]::GetTempPath()) ('ecusl-' + [Guid]::NewGuid().ToString('N').Substring(0, 8))
    New-Item -ItemType Directory -Path $StageDir -Force | Out-Null
}
if ($StageDir -match '\s') {
    $bad = New-SessionResult -Ok $false -Tier 'direct' -Elevated $false -ProcessId 0 -ErrorCode 1 -Message 'StageDir must not contain whitespace.' -Attempts @() -UacCancelled $false
    Write-SessionResultToStdout -Result $bad
    exit 1
}

$resultFile = Join-Path $StageDir $script:ResultFileName

$attempts = New-Object System.Collections.ArrayList

# shouldKeepDirectLaunch guard: an administrator caller must not accept an unelevated
# direct launch (it would consume the single-connection named pipe). Only non-admins
# may accept the unelevated direct result.
$allowUnelevatedDirect = -not $isAdministrator
$directAttempt = Invoke-DirectTier -SessionId ([uint32]$SessionId) -CommandLine $commandLine -WorkDir $WorkDir -HelloKey $HelloKey -AllowUnelevated $allowUnelevatedDirect
[void]$attempts.Add($directAttempt)
if ($directAttempt.ok) {
    $okResult = New-SessionResult -Ok $true -Tier 'direct' -Elevated ([bool]$directAttempt.elevated) -ProcessId ([int]$directAttempt.pid) -ErrorCode 0 -Message ([string]$directAttempt.message) -Attempts $attempts -UacCancelled $false
    Write-SessionResultToStdout -Result $okResult
    exit 0
}

if ($isAdministrator) {
    # Administrator caller: stage into an administrator-only directory (never the
    # caller-writable StageDir) and run the SYSTEM task, then the temp service.
    $baselineHash = Get-ScriptSha256 -Path $script:ScriptPath
    $stage = $null
    if (-not [string]::IsNullOrEmpty($baselineHash)) { $stage = New-PrivilegedStage -ScriptPath $script:ScriptPath -ExpectedSha256 $baselineHash }
    if ($null -eq $stage) {
        $failed = New-SessionResult -Ok $false -Tier 'task' -Elevated $false -ProcessId 0 -ErrorCode 1 -Message 'The session launcher could not prepare an administrator-only staging directory.' -Attempts $attempts -UacCancelled $false
        Write-SessionResultToStdout -Result $failed
        exit 1
    }
    $stageDir = [string]$stage.stageDir
    $stageResultFile = Join-Path $stageDir $script:ResultFileName
    $job = New-StageJob -StageDir $stageDir -ScriptHash ([string]$stage.scriptHash) -SessionId ([uint32]$SessionId) -Pipe $Pipe -HelloKey $HelloKey -HelperPath $HelperPath -HelperArgs $HelperArgs -WorkDir $WorkDir -WaitSeconds $WaitSeconds -CommandLine $commandLine -ResultFile $stageResultFile
    $jobPath = Join-Path $stageDir $script:JobFileName
    Write-StageJob -Path $jobPath -Job $job

    $taskAttempt = Invoke-TaskTier -Job $job -JobPath $jobPath -ResultFile $stageResultFile -WaitSeconds $WaitSeconds
    [void]$attempts.Add($taskAttempt)
    if ($taskAttempt.ok) {
        $okResult = New-SessionResult -Ok $true -Tier 'task' -Elevated ([bool]$taskAttempt.elevated) -ProcessId ([int]$taskAttempt.pid) -ErrorCode 0 -Message ([string]$taskAttempt.message) -Attempts $attempts -UacCancelled $false
        Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
        Write-SessionResultToStdout -Result $okResult
        exit 0
    }

    $serviceAttempt = Invoke-ServiceTier -Job $job -JobPath $jobPath -ResultFile $stageResultFile -WaitSeconds $WaitSeconds
    [void]$attempts.Add($serviceAttempt)
    $ok = [bool]$serviceAttempt.ok
    $final = New-SessionResult -Ok $ok -Tier 'service' -Elevated ([bool]$serviceAttempt.elevated) -ProcessId ([int]$serviceAttempt.pid) -ErrorCode ([int]$serviceAttempt.errorCode) -Message ([string]$serviceAttempt.message) -Attempts $attempts -UacCancelled $false
    Remove-Item -LiteralPath $stageDir -Recurse -Force -ErrorAction SilentlyContinue
    Write-SessionResultToStdout -Result $final
    if ($ok) { exit 0 } else { exit 1 }
}

# Non-admin: hand the job (it carries the hello key, which must not appear on a command
# line) to the elevated worker over a one-shot named pipe whose DACL admits only SYSTEM
# and Administrators. A same-user process can neither open the pipe nor read the key, and
# the server only writes to the elevated worker process it just started (client process
# id and token elevation are checked). The worker writes its summary to the result file
# with CreateNew; the parent reads it after the worker exits.
$baselineHash = Get-ScriptSha256 -Path $script:ScriptPath
if ([string]::IsNullOrEmpty($baselineHash)) {
    $failed = New-SessionResult -Ok $false -Tier 'task' -Elevated $false -ProcessId 0 -ErrorCode 1 -Message 'The session launcher script could not be hashed.' -Attempts $attempts -UacCancelled $false
    Write-SessionResultToStdout -Result $failed
    exit 1
}
$handoffPipeName = $script:HandoffPipePrefix + [Guid]::NewGuid().ToString('N').Substring(0, 16)
# Do not reuse $handoffPipe: PowerShell variable names are case-insensitive, so
# assigning to it would hit the [string]$HandoffPipe parameter constraint and stringify
# the NamedPipeServerStream object.
$handoffServer = $null
try { $handoffServer = New-HandoffPipe -PipeName $handoffPipeName } catch { $handoffServer = $null }
if ($null -eq $handoffServer) {
    $failed = New-SessionResult -Ok $false -Tier 'task' -Elevated $false -ProcessId 0 -ErrorCode 1 -Message 'The session launcher could not create the handoff pipe.' -Attempts $attempts -UacCancelled $false
    Write-SessionResultToStdout -Result $failed
    exit 1
}
$uacCancelled = $false
$uacErrorCode = 0
$handoffSendError = ''
$worker = $null
try {
    $workerArgs = @('-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', (Get-QuotedArg $script:ScriptPath), '-ElevatedWorker', '-HandoffPipe', (Get-QuotedArg $handoffPipeName), '-ResultFile', (Get-QuotedArg $resultFile), '-WaitSeconds', [string]$WaitSeconds)
    try {
        $worker = Start-Process -FilePath $script:PowerShellExe -ArgumentList $workerArgs -Verb RunAs -WindowStyle Hidden -PassThru -ErrorAction Stop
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
    if ($null -ne $worker -and -not $uacCancelled) {
        $connectWaitMs = ([Math]::Max($WaitSeconds, 1) * 1000) + 60000
        $connected = $false
        try { $connected = $handoffServer.WaitForConnectionAsync().Wait($connectWaitMs) } catch { $connected = $false; $handoffSendError = 'pipe_connect_error=' + [string]$_.Exception.Message }
        if ($connected) {
            if (Test-HandoffPipeClient -Pipe $handoffServer -ExpectedProcessId ([int]$worker.Id)) {
                $handoff = [ordered]@{
                    sessionId = [int]$SessionId
                    pipe = $Pipe
                    helloKey = $HelloKey
                    helperPath = $HelperPath
                    helperArgs = $HelperArgs
                    workDir = $WorkDir
                    waitSeconds = $WaitSeconds
                    parentStageDir = $StageDir
                    resultFile = $resultFile
                    scriptHash = $baselineHash
                }
                $handoffBytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes((ConvertTo-Json -InputObject $handoff -Depth 6 -Compress))
                try {
                    $handoffServer.Write($handoffBytes, 0, $handoffBytes.Length)
                    $handoffServer.Flush()
                    # Flush() is a no-op on NamedPipeServerStream; wait for the client to
                    # drain the buffer before Disconnect() tears the pipe down.
                    if (-not [EvolutionCuHandoff.PipeClientGuard]::WaitDrain($handoffServer, 5000)) { throw 'handoff pipe drain timed out' }
                } catch {
                    $handoffSendError = 'pipe_write_error=' + [string]$_.Exception.Message
                }
            } else {
                $guardReason = 'rejected'
                if ('EvolutionCuHandoff.PipeClientGuard' -as [type]) {
                    $rawReason = [string][EvolutionCuHandoff.PipeClientGuard]::LastReason
                    if (-not [string]::IsNullOrEmpty($rawReason)) { $guardReason = $rawReason }
                }
                $handoffSendError = 'client_guard=' + $guardReason
            }
            try { $handoffServer.Disconnect() } catch { }
        } elseif ([string]::IsNullOrEmpty($handoffSendError)) {
            $handoffSendError = 'pipe_connect_timeout'
        }
        $exitDeadline = (Get-Date).AddSeconds(([Math]::Max($WaitSeconds, 1) * 2) + 60)
        while ((Get-Date) -lt $exitDeadline) {
            $exited = $true
            try { $exited = [bool]$worker.HasExited } catch { $exited = $true }
            if ($exited) { break }
            Start-Sleep -Milliseconds 100
        }
    }
} finally {
    if ($null -ne $handoffServer) { try { $handoffServer.Dispose() } catch { } }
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
    $workerMessage = [string]$workerResult.message
    if ($workerMessage -eq 'The elevated session launch handoff could not be read.' -and -not [string]::IsNullOrEmpty($handoffSendError)) {
        $workerMessage = $workerMessage + ' (' + $handoffSendError + ')'
    }
    $final = New-SessionResult -Ok ([bool]$workerResult.ok) -Tier ([string]$workerResult.tier) -Elevated ([bool]$workerResult.elevated) -ProcessId ([int]$workerResult.pid) -ErrorCode ([int]$workerResult.errorCode) -Message $workerMessage -Attempts $attempts -UacCancelled ([bool]$workerResult.uacCancelled)
    Write-SessionResultToStdout -Result $final
    if ($workerResult.ok) { exit 0 } else { exit 1 }
}

$failCode = 1
if ($uacErrorCode -ne 0) { $failCode = $uacErrorCode }
$failedResult = New-SessionResult -Ok $false -Tier 'task' -Elevated $false -ProcessId 0 -ErrorCode $failCode -Message 'The elevated worker did not produce a result.' -Attempts $attempts -UacCancelled $false
Write-SessionResultToStdout -Result $failedResult
exit 1

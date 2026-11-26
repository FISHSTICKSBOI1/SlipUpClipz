param([switch]$Check)

$ErrorActionPreference = 'Stop'
$tunnelId = [guid]'88722346-9e72-4f12-8a48-775735073aff'
$hash = '555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113'
$stage = 'local preflight'
$secure = $token = $start = $child = $job = $probe = $config = $null
$windowCode = 1
$interactive = $Host.Name -eq 'ConsoleHost' -and -not [Console]::IsInputRedirected

$jobDefinition = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public sealed class SlipUpTunnelJob : IDisposable {
    [StructLayout(LayoutKind.Sequential)]
    private struct Basic {
        public long perProcess, perJob;
        public uint flags;
        public UIntPtr min, max;
        public uint active;
        public UIntPtr affinity;
        public uint priority, scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct Limits {
        public Basic basic;
        public ulong read, write, other, reads, writes, others;
        public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
    }
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern IntPtr CreateJobObject(IntPtr attr, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetInformationJobObject(IntPtr job, int info, ref Limits data, uint size);
    [DllImport("kernel32.dll", SetLastError=true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)]
    private static extern bool CloseHandle(IntPtr handle);
    private IntPtr handle;
    public SlipUpTunnelJob() {
        handle = CreateJobObject(IntPtr.Zero, null);
        if (handle == IntPtr.Zero) throw new Win32Exception();
        var limits = new Limits();
        limits.basic.flags = 0x2000; // KILL_ON_JOB_CLOSE
        if (!SetInformationJobObject(handle, 9, ref limits, (uint)Marshal.SizeOf(typeof(Limits)))) {
            Dispose();
            throw new Win32Exception();
        }
    }
    public void Add(IntPtr process) {
        if (!AssignProcessToJobObject(handle, process)) throw new Win32Exception();
    }
    public void Dispose() {
        if (handle != IntPtr.Zero) CloseHandle(handle);
        handle = IntPtr.Zero;
    }
}
'@

function Assert-TunnelToken([string]$value) {
    if ($value -cnotmatch '^[A-Za-z0-9+/]{40,2048}={0,2}$') { throw 'invalid token format' }
    $decoded = [Convert]::FromBase64String($value)
    try {
        $fields = [Text.Encoding]::UTF8.GetString($decoded) | ConvertFrom-Json
        if ([guid]$fields.t -ne $tunnelId -or $fields.a -notmatch '^[a-f0-9]{32}$' -or
            $fields.s -notmatch '^[A-Za-z0-9+/]{30,512}={0,2}$' -or $fields.e) {
            throw 'wrong tunnel token'
        }
    } finally { [Array]::Clear($decoded, 0, $decoded.Length) }
}

try {
    $root = [IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'SlipUpClipzDev', 'cloud-ai-pilot-control')
    $exe = [IO.Path]::Combine($root, 'cloudflared-2026.11.2.exe')
    $item = [IO.DirectoryInfo]::new($root)
    $binary = [IO.FileInfo]::new($exe)
    if (!$item.Exists -or !$binary.Exists -or
        ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        ($binary.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'local executable or directory did not verify'
    }
    $who = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = if ($PSVersionTable.PSEdition -eq 'Core') {
        [IO.FileSystemAclExtensions]::GetAccessControl($item)
    } else { $item.GetAccessControl() }
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $stream = $binary.OpenRead()
        try { $digest = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
        finally { $stream.Dispose() }
    } finally { $sha.Dispose() }
    if (-not $acl.AreAccessRulesProtected -or $digest -ine $hash) {
        throw 'local executable or directory did not verify'
    }
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        if ($rule.IdentityReference.Value -ne $who.Value) { throw 'invalid pilot directory ACL' }
    }
    if (!$Check) {
        $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
        if (-not $interactive -or $listeners.Port -contains 45486) {
            throw 'private console or status port unavailable'
        }
        $stage = 'private token input'
        $Host.UI.WriteLine('Paste only the connector token for slipupclipz-cloud-ai-pilot. Press Enter to submit.')
        $Host.UI.Write('Tunnel token (masked): ')
        $secure = $Host.UI.ReadLineAsSecureString()
        $token = [Net.NetworkCredential]::new('', $secure).Password.Trim()
        $secure.Dispose()
        $secure = $null
        Assert-TunnelToken $token
        $stage = 'starting temporary tunnel connector'
    }
    Add-Type -TypeDefinition $jobDefinition
    $job = [SlipUpTunnelJob]::new()
    if ($Check) {
        $fakeSecret = [Convert]::ToBase64String([byte[]]::new(32))
        $encode = { param($id) [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(
            (@{ a = 'a' * 32; s = $fakeSecret; t = $id } | ConvertTo-Json -Compress))) }
        Assert-TunnelToken (& $encode ($tunnelId.ToString()))
        $rejected = $false
        try { Assert-TunnelToken (& $encode ([guid]::NewGuid().ToString())) } catch { $rejected = $true }
        if (!$rejected) { throw 'wrong-tunnel self-test failed' }
        $test = [Diagnostics.ProcessStartInfo]::new()
        $test.FileName = [IO.Path]::Combine([Environment]::SystemDirectory, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        $test.Arguments = '-NoProfile -Command "Start-Sleep -Seconds 20"'
        $test.UseShellExecute = $false
        $test.CreateNoWindow = $true
        $child = [Diagnostics.Process]::Start($test)
        $job.Add($child.Handle)
        $job.Dispose()
        if (!$child.WaitForExit(3000)) { throw 'Windows process cleanup did not complete' }
        $child.Dispose()
        $child = $null
        Write-Host 'PASS pinned cloudflared, private directory, Windows process cleanup and exact tunnel token checks. No connection attempted.'
        $windowCode = 0
    } else {
        $config = [IO.Path]::Combine($root, 'connector-'+[guid]::NewGuid().ToString('N')+'.yml')
        [IO.File]::WriteAllText($config, '{}', [Text.Encoding]::ASCII)
        $start = [Diagnostics.ProcessStartInfo]::new()
        $start.FileName = $exe
        $start.Arguments = '--no-autoupdate tunnel --config "'+$config+'" --metrics 127.0.0.1:45486 run'
        $start.WorkingDirectory = $root
        $start.UseShellExecute = $false
        $start.CreateNoWindow = $true
        $start.RedirectStandardOutput = $true
        $start.RedirectStandardError = $true
        $start.EnvironmentVariables.Clear()
        foreach ($name in @('SystemRoot','WINDIR','PATH','TEMP','TMP')) {
            $start.EnvironmentVariables[$name] = [Environment]::GetEnvironmentVariable($name)
        }
        $start.EnvironmentVariables['TUNNEL_TOKEN'] = $token
        try { $child = [Diagnostics.Process]::Start($start) }
        finally { $start.EnvironmentVariables.Remove('TUNNEL_TOKEN'); $token = $null }
        $job.Add($child.Handle)
        $null = $child.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
        $null = $child.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)

        Add-Type -AssemblyName System.Net.Http
        $handler = [Net.Http.HttpClientHandler]::new()
        $handler.UseProxy = $false
        $handler.AllowAutoRedirect = $false
        $probe = [Net.Http.HttpClient]::new($handler)
        $probe.Timeout = [TimeSpan]::FromSeconds(2)
        $deadline = [Diagnostics.Stopwatch]::StartNew()
        $connected = $false
        while (!$child.HasExited -and $deadline.Elapsed.TotalSeconds -lt 45) {
            try {
                $response = $probe.GetAsync('http://127.0.0.1:45486/ready').GetAwaiter().GetResult()
                try { if ([int]$response.StatusCode -eq 200) { $connected = $true; break } }
                finally { $response.Dispose() }
            } catch {}
            Start-Sleep -Milliseconds 500
        }
        if (!$connected) { throw 'connector did not become ready' }
        Write-Host 'PASS Cloudflare edge connected. This checks the connector only.'
        Write-Host 'Leave this window open for the tunnel checks. Press Enter to stop. Automatic stop after 45 minutes.'
        while (!$child.HasExited -and $deadline.Elapsed.TotalMinutes -lt 45) {
            if ([Console]::KeyAvailable -and [Console]::ReadKey($true).Key -eq 'Enter') { break }
            Start-Sleep -Milliseconds 250
        }
        if ($child.HasExited) { throw 'connector exited early' }
        $windowCode = 0
    }
} catch {
    $Host.UI.WriteLine("FAIL at $stage. No credentials or raw connector logs were recorded.")
} finally {
    if ($null -ne $secure) { $secure.Dispose() }
    if ($null -ne $start) { $start.EnvironmentVariables.Remove('TUNNEL_TOKEN') }
    $token = $null
    if ($null -ne $probe) { $probe.Dispose() }
    if ($null -ne $job) { $job.Dispose() }
    if ($null -ne $child) {
        try {
            if (!$child.WaitForExit(3000)) { $child.Kill() }
            if (!$child.WaitForExit(3000)) { throw 'child process cleanup did not complete' }
            $Host.UI.WriteLine('PASS temporary connector stopped.')
        } catch {
            $windowCode = 1
            $Host.UI.WriteLine('FAIL child process shutdown could not be confirmed.')
        }
        $child.Dispose()
    }
    if ($config) { Remove-Item -LiteralPath $config -ErrorAction SilentlyContinue }
    $Error.Clear()
}
$Host.UI.WriteLine("Connector finished with exit code $windowCode.")
if (!$Check -and $interactive) {
    $Host.UI.WriteLine('Press Enter to close this window.')
    try { $null = [Console]::ReadLine() } catch { }
}
exit $windowCode

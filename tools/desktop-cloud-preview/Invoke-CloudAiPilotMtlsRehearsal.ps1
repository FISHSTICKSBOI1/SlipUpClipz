param([string]$Hostname, [switch]$Check)

$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/pilot-config.ps1"
$secureId = $secureSecret = $null
$exitCode = 1
$interactive = $Host.Name -eq 'ConsoleHost' -and -not [Console]::IsInputRedirected
try {
    $root = [IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'SlipUpClipzDev', 'cloud-ai-pilot-control')
    $runner = [IO.Path]::Combine($PSScriptRoot, 'tunnel-mtls-rehearsal.cjs')
    $bin = [IO.Path]::Combine($root, 'cloudflared-2026.11.2.exe')
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $directory = [IO.DirectoryInfo]::new($root)
    $binary = [IO.FileInfo]::new($bin)
    if (!$directory.Exists -or !$binary.Exists -or
        ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        ($binary.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'invalid pilot executable or directory'
    }
    $acl = if ($PSVersionTable.PSEdition -eq 'Core') {
        [IO.FileSystemAclExtensions]::GetAccessControl($directory)
    } else { $directory.GetAccessControl() }
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $stream = $binary.OpenRead()
        try { $digest = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
        finally { $stream.Dispose() }
    } finally { $sha.Dispose() }
    if (-not $acl.AreAccessRulesProtected -or
        $digest -ine '555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113') {
        throw 'invalid pilot executable or directory'
    }
    foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
        if ($rule.IdentityReference.Value -ne $sid) { throw 'invalid pilot directory ACL' }
    }
    if ($Check) {
        & node $runner --check
        $exitCode = $LASTEXITCODE
    } else {
        $expectedHost = Get-CloudAiPilotSetting 'workerHost'
        if (!$Hostname) { $Hostname = $expectedHost }
        $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
        if ($Hostname -cne $expectedHost -or -not $interactive -or
            $listeners.Port -contains 45485 -or $listeners.Port -contains 45487) {
            throw 'exact pilot hostname or local probe ports unavailable'
        }
        $netstat = [IO.Path]::Combine([Environment]::SystemDirectory, 'netstat.exe')
        $approved = $false
        foreach ($line in (& $netstat -ano -p tcp)) {
            # A TCP listener has an unspecified remote endpoint. The numeric output avoids DNS lookups.
            if ($line -notmatch '^\s*TCP\s+127\.0\.0\.1:45486\s+0\.0\.0\.0:0\s+\S+\s+([0-9]+)\s*$') { continue }
            $process = [Diagnostics.Process]::GetProcessById([int]$Matches[1])
            try { $approved = $process.MainModule.FileName -eq $bin }
            finally { $process.Dispose() }
            break
        }
        if (!$approved -or $listeners.Port -notcontains 45486) { throw 'approved connector must be running first' }
        $Host.UI.WriteLine('Verifying Cloudflare Access for ' + $Hostname)
        $Host.UI.Write('Pilot Access service token Client ID (masked): ')
        $secureId = $Host.UI.ReadLineAsSecureString()
        $Host.UI.Write('Pilot Access service token Client Secret (masked): ')
        $secureSecret = $Host.UI.ReadLineAsSecureString()
        [ordered]@{ hostname = $Hostname
            clientId = [Net.NetworkCredential]::new('', $secureId).Password.Trim()
            clientSecret = [Net.NetworkCredential]::new('', $secureSecret).Password.Trim()
        } | ConvertTo-Json -Compress | & node $runner
        $exitCode = $LASTEXITCODE
    }
} catch {
    $Host.UI.WriteLine('FAIL local tunnel rehearsal setup. Check the verified connector, exact hostname and private console.')
} finally {
    if ($secureId) { $secureId.Dispose() }
    if ($secureSecret) { $secureSecret.Dispose() }
    $Error.Clear()
}
$Host.UI.WriteLine("Rehearsal finished with exit code $exitCode.")
if (!$Check -and $interactive) {
    $Host.UI.WriteLine('Press Enter to close this window.')
    try { $null = [Console]::ReadLine() } catch { }
}
exit $exitCode

param([string]$Hostname, [switch]$Check)

$ErrorActionPreference = 'Stop'
$root = Join-Path $env:LOCALAPPDATA 'SlipUpClipzDev\cloud-ai-pilot-control'
$runner = Join-Path $PSScriptRoot 'tunnel-mtls-rehearsal.cjs'
$bin = Join-Path $root 'cloudflared-2026.11.2.exe'
$secureId = $secureSecret = $null
$exitCode = 1
try {
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $directory = Get-Item -LiteralPath $root
    $acl = Get-Acl -LiteralPath $root
    if (($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        -not $acl.AreAccessRulesProtected -or
        @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) |
          Where-Object { $_.IdentityReference.Value -ne $sid }).Count -or
        (Get-FileHash -LiteralPath $bin -Algorithm SHA256).Hash -ine
        '555b46c85582461d189cac30d14ad05480d612613801be9f110b8ce08c5b2113') {
        throw 'invalid pilot executable or directory'
    }
    if ($Check) {
        & node $runner --check
        $exitCode = $LASTEXITCODE
    } else {
        if ($Hostname -cnotmatch '^cloud-ai-pilot\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$' -or
            $Host.Name -ne 'ConsoleHost' -or [Console]::IsInputRedirected -or
            (Get-NetTCPConnection -LocalPort 45485,45487 -State Listen -ErrorAction SilentlyContinue)) {
            throw 'exact pilot hostname or local probe ports unavailable'
        }
        $status = Get-NetTCPConnection -LocalPort 45486 -State Listen -ErrorAction SilentlyContinue
        if (!$status -or !(Get-Process -Id $status.OwningProcess -ErrorAction SilentlyContinue |
           Where-Object {$_.Path -eq $bin})) { throw 'approved connector must be running first' }
        Write-Host ('Verifying Cloudflare Access for '+$Hostname)
        $secureId = Read-Host 'Pilot Access service token Client ID (masked)' -AsSecureString
        $secureSecret = Read-Host 'Pilot Access service token Client Secret (masked)' -AsSecureString
        [ordered]@{ hostname = $Hostname
            clientId = [Net.NetworkCredential]::new('', $secureId).Password.Trim()
            clientSecret = [Net.NetworkCredential]::new('', $secureSecret).Password.Trim()
        } | ConvertTo-Json -Compress | & node $runner
        $exitCode = $LASTEXITCODE
    }
} catch {
    Write-Host 'FAIL local tunnel rehearsal setup. Check the verified connector, exact hostname and private console.'
} finally {
    if ($secureId) { $secureId.Dispose() }
    if ($secureSecret) { $secureSecret.Dispose() }
    $Error.Clear()
}
exit $exitCode

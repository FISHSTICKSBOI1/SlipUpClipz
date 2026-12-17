param([ValidateSet('initialize','initialize-schema','verify')][string]$Mode = 'verify')

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$bin = Join-Path $env:ProgramFiles 'PostgreSQL\17\bin'
$pgctl = Join-Path $bin 'pg_ctl.exe'
$root = Join-Path $env:LOCALAPPDATA 'SlipUpClipzDev\cloud-ai-pilot-control'
$database = Join-Path $root 'pgdata'
$secrets = Join-Path $root 'local-keys.dpapi'
$pwfile = Join-Path $root 'init-password.tmp'
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
$stage = 'preflight'
$bytes = $null
$result = 1

function New-Key {
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $buffer = New-Object byte[] 32
    try {
        $rng.GetBytes($buffer)
        return ([BitConverter]::ToString($buffer) -replace '-','').ToLowerInvariant()
    } finally {
        [Array]::Clear($buffer,0,$buffer.Length)
        $rng.Dispose()
    }
}

try {
    if (-not (Test-Path -LiteralPath $pgctl -PathType Leaf) -or
        (Get-NetTCPConnection -LocalPort 45483 -State Listen -ErrorAction SilentlyContinue)) {
        throw 'loopback target unavailable'
    }
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    if ($Mode -eq 'initialize') {
        if (Test-Path -LiteralPath $root) { throw 'existing pilot state' }
        [void][IO.Directory]::CreateDirectory($root)
        & icacls.exe $root '/inheritance:r' '/grant:r' ('*'+$sid+':(OI)(CI)F') *> $null
        if ($LASTEXITCODE -ne 0) { throw 'private ACL unavailable' }
    }
    $directory = Get-Item -LiteralPath $root
    $acl = Get-Acl -LiteralPath $root
    if (($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $acl.AreAccessRulesProtected -or
        @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) |
          Where-Object {$_.IdentityReference.Value -ne $sid}).Length) { throw 'unexpected access' }

    $stage = 'protected configuration'
    if ($Mode -eq 'initialize') {
        $keys = [ordered]@{ passwords = [ordered]@{}; brokerKey = New-Key }
        foreach ($role in @('cloud_ai_pilot_bootstrap','cloud_ai_app','cloud_ai_gpu_controller','cloud_ai_enroller','cloud_ai_broker')) {
            $keys.passwords[$role] = New-Key
        }
        $bytes = [Text.Encoding]::UTF8.GetBytes(($keys | ConvertTo-Json -Compress))
        [IO.File]::WriteAllBytes($secrets,[Security.Cryptography.ProtectedData]::Protect($bytes,$null,$scope))
        $stage = 'initialize PostgreSQL'
        try {
            [IO.File]::WriteAllText($pwfile,$keys.passwords.cloud_ai_pilot_bootstrap+"`n",[Text.Encoding]::ASCII)
            & (Join-Path $bin 'initdb.exe') -D $database -U cloud_ai_pilot_bootstrap -A scram-sha-256 --pwfile=$pwfile --encoding=UTF8 *> $null
            if ($LASTEXITCODE -ne 0) { throw 'initialize failed' }
        } finally {
            if (Test-Path -LiteralPath $pwfile) { Remove-Item -LiteralPath $pwfile -Force }
        }
    } else {
        $bytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($secrets),$null,$scope)
        $keys = [Text.Encoding]::UTF8.GetString($bytes) | ConvertFrom-Json
    }
    $stage = 'verify isolated schema, roles and media'
    $phase = if ($Mode -eq 'verify') { 'verify' } else { 'initialize' }
    [ordered]@{ mode=$phase; data=$database; passwords=$keys.passwords; brokerKey=$keys.brokerKey } |
        ConvertTo-Json -Compress | & node (Join-Path $PSScriptRoot 'pilot-postgres.cjs')
    if ($LASTEXITCODE -ne 0) { throw 'verification failed' }
    $result = 0
} catch {
    Write-Output "FAIL pilot local setup at $stage"
} finally {
    if ($bytes) { [Array]::Clear($bytes,0,$bytes.Length) }
    $keys = $null
}
exit $result

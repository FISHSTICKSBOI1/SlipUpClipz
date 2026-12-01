# Run with powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File <this> -Phase <phase>.
# Prepare expects the pilot ca.pem, ca.key, server.pem and server.key in -TlsDirectory.
# ControlHost is a local readiness session. Close it before Run, which owns its own listeners.
param(
    [Parameter(Mandatory)][ValidateSet('Prepare','Push','Create','ControlHost','Run','Emergency','Guard')][string]$Phase,
    [ValidateRange(5,22)][int]$MaxMinutes = 20,
    [ValidateRange(3,18)][int]$StartupMinutes = 16,
    [string]$TlsDirectory,
    [string]$EnrollHost,
    [string]$WorkerHost,
    [string]$OpenSsl = 'openssl.exe',
    [long]$GuardAtMs = 0
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/pilot-config.ps1"
if (!$EnrollHost) { $EnrollHost = Get-CloudAiPilotSetting 'enrollHost' }
if (!$WorkerHost) { $WorkerHost = Get-CloudAiPilotSetting 'workerHost' }
$repo = [IO.Path]::GetFullPath([IO.Path]::Combine($PSScriptRoot, '..', '..'))
$dev = [IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'SlipUpClipzDev')
$pilot = [IO.Path]::Combine($dev, 'cloud-ai-pilot-control')
$run = [IO.Path]::Combine($pilot, 'step4')
$paramsFile = [IO.Path]::Combine($run, 'params.json')
$guardBeat = [IO.Path]::Combine($run, 'guard-heartbeat')
$watchdog = [IO.Path]::Combine($dev, 'salad-pilot-watchdog-member.dpapi')
$supervisor = [IO.Path]::Combine($PSScriptRoot, 'salad-step3-supervisor.cjs')
$controlHost = [IO.Path]::Combine($PSScriptRoot, 'pilot-step4-control-host.cjs')
$groupTool = [IO.Path]::Combine($PSScriptRoot, 'salad-pilot-group.cjs')
$code = 1

function Assert-PrivateDirectory([string]$Path) {
    # .NET instead of Get-Acl: the Security module failed to autoload in the operator console (HANDOFF).
    $directory = Get-Item -LiteralPath $Path
    $acl = ([IO.DirectoryInfo]::new($directory.FullName)).GetAccessControl([Security.AccessControl.AccessControlSections]::Access)
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    if (!$directory.PSIsContainer -or ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) |
            Where-Object { $_.IdentityReference.Value -ne $sid }).Length) { throw 'pilot ACL' }
}
function Read-Params {
    $p = [IO.File]::ReadAllText($paramsFile) | ConvertFrom-Json
    if ($p.group -cnotmatch '^slipupclipz-cloud-desktop-synthetic-step4-[0-9a-f]{6}$' -or
        $p.leaseId -cnotmatch '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { throw 'params' }
    return $p
}
function Get-GroupId {
    $groupId = [IO.File]::ReadAllText([IO.Path]::Combine($run, 'group-id.txt')).Trim()
    if ($groupId -cnotmatch '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { throw 'group id' }
    return $groupId
}
function Invoke-Supervisor([string]$Action, [string]$OutDir) {
    $p = Read-Params
    $groupId = Get-GroupId
    if ($Action -eq 'run') { [void][IO.Directory]::CreateDirectory($OutDir) }
    $arguments = @($Action,$p.group,$groupId,$p.leaseId,[string]$MaxMinutes,
        ([IO.Path]::Combine($run, 'retirement-private.pem')),([IO.Path]::Combine($run, 'retirement-public.pem')),
        $OutDir,'--watchdog-dpapi',$watchdog,'--profile','step4')
    if ($Action -eq 'run') {
        Assert-PrivateDirectory $p.tlsDir
        $exe = (Get-Command $OpenSsl -CommandType Application | Select-Object -First 1).Source
        & node $controlHost run $run $exe @arguments '--log-attested-synthetic' | Out-Host
    } else {
        & node $supervisor @arguments | Out-Host
    }
    return [int]$LASTEXITCODE
}
function Invoke-Emergency([string]$OutDir) {
    try { [IO.File]::WriteAllText([IO.Path]::Combine($run, 'emergency-requested'), 'emergency') }
    catch { Write-Host 'ALERT SALAD_STEP4_EMERGENCY_SIGNAL_UNAVAILABLE' }
    return (Invoke-Supervisor 'emergency-stop' $OutDir)
}

try {
    if ($Phase -ne 'Push') {
        Assert-PrivateDirectory $pilot
        if ($Phase -ne 'Prepare') { Assert-PrivateDirectory $run }
    }
    switch ($Phase) {
        'Prepare' {
            if (!$TlsDirectory) { throw 'pilot TLS directory' }
            Assert-PrivateDirectory $TlsDirectory
            & node $controlHost prepare $run $TlsDirectory $EnrollHost $WorkerHost ([string]$StartupMinutes) | Out-Host
            $code = [int]$LASTEXITCODE
        }
        'Push' {
            $python = & node ([IO.Path]::Combine($PSScriptRoot, '..', 'python-preflight.cjs'))
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
            & $python -I -B ([IO.Path]::Combine($repo, 'tools', 'gpu-smoke', 'push_oci_layout.py')) `
                'D:\SlipUpClipz-GPU-Validation\salad-enrollment-slim-v3-oci' '--publisher-dpapi' `
                ([IO.Path]::Combine($dev, 'ghcr-salad-pilot-publisher.dpapi')) | Out-Host
            $code = [int]$LASTEXITCODE
        }
        'Create' {
            $p = Read-Params
            $groupFile = [IO.Path]::Combine($run, 'group-id.txt')
            if ([IO.File]::Exists($groupFile) -or [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $p.startupDeadline) {
                throw 'create window'
            }
            # Saved DPAPI records for the Salad management key and GHCR reader; only the two fresh
            # Access service-token values are typed at masked prompts.
            $out = & node $groupTool create $p.group $paramsFile '--profile' 'step4' '--reader-dpapi' `
                ([IO.Path]::Combine($dev, 'ghcr-salad-pilot-reader.dpapi')) '--management-dpapi' `
                ([IO.Path]::Combine($dev, 'salad-pilot-api-key.dpapi'))
            $code = [int]$LASTEXITCODE
            $out | Out-Host
            $id = @($out | Where-Object { $_ -cmatch '^GROUP_ID [0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' }) |
                Select-Object -First 1
            if ($id) { [IO.File]::WriteAllText($groupFile, $id.Substring(9)) }
        }
        'ControlHost' {
            Assert-PrivateDirectory (Read-Params).tlsDir
            $exe = (Get-Command $OpenSsl -CommandType Application | Select-Object -First 1).Source
            & node $controlHost control-host $run $exe | Out-Host
            $code = [int]$LASTEXITCODE
        }
        'Run' {
            $p = Read-Params
            $null = Get-GroupId
            $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
            if ($p.startupDeadline -le $now -or $p.deadline -gt ($now + $MaxMinutes * 60000)) { throw 'run window' }
            $claim = [IO.File]::Open([IO.Path]::Combine($run, 'run-claimed'), [IO.FileMode]::CreateNew)
            $claim.Dispose()
            $guardAt = $p.deadline + 15 * 60000
            $guard = Start-Process powershell.exe -WindowStyle Hidden -PassThru -ArgumentList @(
                '-NoProfile','-ExecutionPolicy','RemoteSigned','-File',('"' + $PSCommandPath + '"'),
                '-Phase','Guard','-MaxMinutes',[string]$MaxMinutes,'-GuardAtMs',[string]$guardAt)
            for ($check = 0; $check -lt 50 -and ![IO.File]::Exists($guardBeat); $check++) {
                if ($guard.HasExited) { throw 'guard startup' }
                Start-Sleep -Milliseconds 200
            }
            if (!$guard.HasExited -and [IO.File]::Exists($guardBeat)) {
                Write-Host 'GUARD armed'
                $code = Invoke-Supervisor 'run' ([IO.Path]::Combine($run, 'run'))
                if ($code -eq 0) {
                    Stop-Process -Id $guard.Id -ErrorAction SilentlyContinue
                    Write-Host 'GUARD disarmed'
                } else { Write-Host 'GUARD left armed' }
            } else { throw 'guard startup' }
        }
        'Emergency' { $code = Invoke-Emergency ([IO.Path]::Combine($run, 'emergency')) }
        'Guard' {
            $armedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
            if ($GuardAtMs -le $armedAt) { throw 'guard deadline' }
            $beatFile = [IO.Path]::Combine($run, 'run', 'heartbeat')
            $why = 'deadline'
            while ($true) {
                $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
                if ($nowMs -ge $GuardAtMs) { break }
                if ([IO.File]::Exists($beatFile)) {
                    $beat = 0L
                    if ([long]::TryParse([IO.File]::ReadAllText($beatFile).Trim(), [ref]$beat) -and ($nowMs - $beat) -gt 90000) {
                        $why = 'stale-heartbeat'
                        break
                    }
                } elseif (($nowMs - $armedAt) -gt 180000) {
                    $why = 'no-heartbeat'
                    break
                }
                [IO.File]::WriteAllText($guardBeat, 'armed')
                Start-Sleep -Seconds 10
            }
            $code = Invoke-Emergency ([IO.Path]::Combine($run, 'guard'))
            [IO.File]::WriteAllText([IO.Path]::Combine($run, 'guard-result.txt'), ('guard reason {0} exit {1}' -f $why,$code))
        }
    }
} catch {
    $code = 1
    Write-Host 'FAIL SALAD_STEP4_LAUNCHER'
}
Write-Host ('SALAD_STEP4_PHASE {0} exit={1}' -f $Phase,$code)
exit $code

# Run with powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File <this> -Phase <phase>.
# Prepare expects the pilot ca.pem, ca.key, server.pem and server.key in -TlsDirectory.
# Local no-GPU rehearsal from the repo root (disposable PG 17, OpenSSL 3.5+, Python):
#   $env:SLIPUP_CLOUD_TEST_PG_BIN = 'C:/Program Files/PostgreSQL/17/bin'
#   $env:CLOUD_AI_TEST_OPENSSL = (Get-Command openssl).Source
#   $env:SLIPUP_TEST_PYTHON = (python -c 'import sys; print(sys.executable)')
#   node --test tests/cloud-ai/step5-job-loopback.test.cjs
# The test installs the loopback-only fake Salad preload, starts the real control
# host, and runs the container's post-enrollment job loop with its explicit stub
# flag. The Windows test context uses a public fixture key with a disposable CA.
# No launcher phases, saved credentials, external calls, or GPU are required.
# T3 image inputs include the updated orchestrator and worker, salad_step5_job.py
# and reference.manifest.json next to them in /opt/qwen. The live command sets no stub flag.
param(
    [Parameter(Mandatory)][ValidateSet('Prepare','Create','Run','Emergency','Guard')][string]$Phase,
    [string]$TlsDirectory,
    [string]$EnrollHost,
    [string]$WorkerHost,
    [string]$OpenSsl = 'openssl.exe',
    [switch]$Step6
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/pilot-config.ps1"
if (!$EnrollHost) { $EnrollHost = Get-CloudAiPilotSetting 'enrollHost' }
if (!$WorkerHost) { $WorkerHost = Get-CloudAiPilotSetting 'workerHost' }
$dev = [IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'SlipUpClipzDev')
$pilot = [IO.Path]::Combine($dev, 'cloud-ai-pilot-control')
$runProfile = if ($Step6) { 'step6' } else { 'step5' }
$run = [IO.Path]::Combine($pilot, $runProfile)
$paramsFile = [IO.Path]::Combine($run, 'params.json')
$guardBeat = [IO.Path]::Combine($run, 'guard-heartbeat')
$watchdog = [IO.Path]::Combine($dev, 'salad-pilot-watchdog-member.dpapi')
$supervisor = [IO.Path]::Combine($PSScriptRoot, 'salad-step3-supervisor.cjs')
$controlHost = [IO.Path]::Combine($PSScriptRoot, ('pilot-' + $runProfile + '-control-host.cjs'))
$windowModule = [IO.Path]::GetFullPath([IO.Path]::Combine($PSScriptRoot, '..', '..', 'netlify', 'lib', 'cloud-ai', 'provider', 'log-attestation.cjs'))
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
function Test-GuardDeadline([long]$NowMs, [long]$GuardAtMs, [long]$ElapsedMs, [long]$BudgetMs) {
    return $NowMs -ge $GuardAtMs -or $ElapsedMs -ge $BudgetMs
}
function Read-Params {
    $p = [IO.File]::ReadAllText($paramsFile) | ConvertFrom-Json
    if ($p.group -cnotmatch '^slipupclipz-cloud-desktop-synthetic-step5-[0-9a-f]{6}$' -or
        $p.leaseId -cnotmatch '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { throw 'params' }
    return $p
}
function Get-GroupId {
    $groupId = [IO.File]::ReadAllText([IO.Path]::Combine($run, 'group-id.txt')).Trim()
    if ($groupId -cnotmatch '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { throw 'group id' }
    return $groupId
}
function Invoke-Supervisor([string]$Action, [string]$OutDir, [string]$GroupId) {
    $p = Read-Params
    if (!$GroupId) { $GroupId = Get-GroupId }
    if ($Action -eq 'run') { [void][IO.Directory]::CreateDirectory($OutDir) }
    $arguments = @($Action,$p.group,$groupId,$p.leaseId,[string]$MaxMinutes,
        ([IO.Path]::Combine($run, 'retirement-private.pem')),([IO.Path]::Combine($run, 'retirement-public.pem')),
        $OutDir,'--watchdog-dpapi',$watchdog,'--profile','step5')
    if ($Action -eq 'run') {
        Assert-PrivateDirectory $p.tlsDir
        $exe = (Get-Command $OpenSsl -CommandType Application | Select-Object -First 1).Source
        & node $controlHost run $run $exe @arguments '--log-attested-synthetic' | Out-Host
    } else {
        & node $supervisor @arguments | Out-Host
    }
    return [int]$LASTEXITCODE
}
function Invoke-Emergency([string]$OutDir, [string]$GroupId) {
    try { [IO.File]::WriteAllText([IO.Path]::Combine($run, 'emergency-requested'), 'emergency') }
    catch { Write-Host 'ALERT SALAD_STEP5_EMERGENCY_SIGNAL_UNAVAILABLE' }
    return (Invoke-Supervisor 'emergency-stop' $OutDir $GroupId)
}

try {
    Assert-PrivateDirectory $pilot
    if ($Phase -ne 'Prepare') { Assert-PrivateDirectory $run }
    $MaxMinutes = & node -e 'process.stdout.write(String(require(process.argv[1]).step5Windows.hardCeilingMs / 60000))' $windowModule
    if ($LASTEXITCODE -ne 0 -or !$MaxMinutes) { throw 'window configuration' }
    switch ($Phase) {
        'Prepare' {
            if (!$TlsDirectory) { throw 'pilot TLS directory' }
            Assert-PrivateDirectory $TlsDirectory
            & node $controlHost prepare $run $TlsDirectory $EnrollHost $WorkerHost | Out-Host
            $code = [int]$LASTEXITCODE
        }
        'Create' {
            if ($Step6) { throw 'Step 6 creates the group during Run after desktop confirmation' }
            $p = Read-Params
            $groupFile = [IO.Path]::Combine($run, 'group-id.txt')
            if ([IO.File]::Exists($groupFile) -or [IO.File]::Exists([IO.Path]::Combine($run, 'emergency-requested')) -or
                [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $p.admissionExpiresAt) {
                throw 'create window'
            }
            # Saved DPAPI records for the Salad management key and GHCR reader; only the two fresh
            # Access service-token values are typed at masked prompts.
            $out = & node $groupTool create $p.group $paramsFile '--profile' 'step5' '--reader-dpapi' `
                ([IO.Path]::Combine($dev, 'ghcr-salad-pilot-reader.dpapi')) '--management-dpapi' `
                ([IO.Path]::Combine($dev, 'salad-pilot-api-key.dpapi'))
            $code = [int]$LASTEXITCODE
            $out | Out-Host
            $id = @($out | Where-Object { $_ -cmatch '^GROUP_ID [0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' }) |
                Select-Object -First 1
            if ($code -eq 0 -and $id) {
                [IO.File]::WriteAllText($groupFile, $id.Substring(9))
            } else {
                $code = 1
                if (!$id) {
                    $out = & node $groupTool lookup $p.group '--management-dpapi' `
                        ([IO.Path]::Combine($dev, 'salad-pilot-api-key.dpapi'))
                    # Surface the manual-check alert even when lookup returns no ID.
                    $out | Out-Host
                    $id = @($out | Where-Object { $_ -cmatch '^GROUP_ID [0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' }) |
                        Select-Object -First 1
                }
                if ($id) {
                    $null = Invoke-Emergency ([IO.Path]::Combine($run, 'emergency')) $id.Substring(9)
                }
            }
        }
        'Run' {
            if ($Step6) {
                $p = Read-Params
                Assert-PrivateDirectory $p.tlsDir
                $exe = (Get-Command $OpenSsl -CommandType Application | Select-Object -First 1).Source
                & node $controlHost run-all $run $exe $PSCommandPath $dev | Out-Host
                $code = [int]$LASTEXITCODE
                break
            }
            $p = Read-Params
            $null = Get-GroupId
            # The CreateNew admission record fixes H before the guard or supervisor can start.
            & node $controlHost admit $run | Out-Host
            if ($LASTEXITCODE -ne 0) { throw 'run admission' }
            $guardArgs = @(
                '-NoProfile','-ExecutionPolicy','RemoteSigned','-File',('"' + $PSCommandPath + '"'), '-Phase','Guard')
            if ($Step6) { $guardArgs += '-Step6' }
            $guard = Start-Process powershell.exe -WindowStyle Hidden -PassThru -ArgumentList $guardArgs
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
            $admission = [IO.File]::ReadAllText([IO.Path]::Combine($run, 'run-admission.json')) | ConvertFrom-Json
            $guardAtMs = [long]$admission.deadline
            $budgetMs = $guardAtMs - $armedAt
            $clock = [Diagnostics.Stopwatch]::StartNew()
            $beatFile = [IO.Path]::Combine($run, 'run', 'heartbeat')
            $why = 'deadline'
            [IO.File]::WriteAllText([IO.Path]::Combine($run, 'guard-armed-deadline'), [string]$guardAtMs)
            while ($true) {
                $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
                # The absolute backstop wins even with a fresh heartbeat or a backwards wall-clock adjustment.
                if (Test-GuardDeadline $nowMs $guardAtMs $clock.ElapsedMilliseconds $budgetMs) { break }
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
                Start-Sleep -Milliseconds ([int][Math]::Max(1, [Math]::Min(10000, $budgetMs - $clock.ElapsedMilliseconds)))
            }
            $code = Invoke-Emergency ([IO.Path]::Combine($run, 'guard'))
            [IO.File]::WriteAllText([IO.Path]::Combine($run, 'guard-result.txt'), ('guard reason {0} exit {1}' -f $why,$code))
        }
    }
} catch {
    $code = 1
    Write-Host 'FAIL SALAD_STEP5_LAUNCHER'
}
Write-Host ('SALAD_STEP5_PHASE {0} exit={1}' -f $Phase,$code)
exit $code

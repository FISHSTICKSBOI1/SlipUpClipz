# Step 3 operator launcher (identity-only probe). Run with:
#   powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File <this> -Phase Prepare|Push|Create|Run|Emergency
# Prepare is local only. Push/Create/Run/Emergency touch GHCR or Salad and need operator approval.
param(
    [Parameter(Mandatory)][ValidateSet('Prepare','Push','Create','Run','Emergency','Guard')][string]$Phase,
    [int]$MaxMinutes = 10,
    [long]$GuardAtMs = 0
)
$ErrorActionPreference = 'Stop'
$repo = [IO.Path]::GetFullPath([IO.Path]::Combine($PSScriptRoot, '..', '..'))
$dev = [IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'SlipUpClipzDev')
$run = [IO.Path]::Combine($dev, 'cloud-ai-pilot-control', 'step3')
$watchdogRecord = [IO.Path]::Combine($dev, 'salad-pilot-watchdog-member.dpapi')
$supervisor = [IO.Path]::Combine($repo, 'tools', 'desktop-cloud-preview', 'salad-step3-supervisor.cjs')
$groupTool = [IO.Path]::Combine($repo, 'tools', 'desktop-cloud-preview', 'salad-pilot-group.cjs')
$code = 1
$pause = $Phase -ne 'Guard'

function Read-Params {
    $p = [IO.File]::ReadAllText([IO.Path]::Combine($run, 'params.json')) | ConvertFrom-Json
    if ($p.group -notmatch '^slipupclipz-cloud-desktop-step3-[0-9a-f]{6}$') { throw 'params' }
    return $p
}
function Get-GroupId {
    $file = [IO.Path]::Combine($run, 'group-id.txt')
    $id = [IO.File]::ReadAllText($file).Trim()
    if ($id -notmatch '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { throw 'group id' }
    return $id
}
function Invoke-Supervisor([string]$Action, [string]$OutDir) {
    $p = Read-Params
    [void][IO.Directory]::CreateDirectory($OutDir)
    & node $supervisor $Action $p.group (Get-GroupId) $p.leaseId ([string]$MaxMinutes) `
        ([IO.Path]::Combine($run, 'retirement-private.pem')) ([IO.Path]::Combine($run, 'retirement-public.pem')) `
        $OutDir '--watchdog-dpapi' $watchdogRecord | Out-Host
    # Out-Host keeps node's lines visible and out of the function's return value
    # (bug in the first run: the return became Object[], so the guard was never disarmed).
    return [int]$LASTEXITCODE
}

try {
    switch ($Phase) {
        'Prepare' {
            if ([IO.Directory]::Exists($run)) { throw 'step3 directory already exists; never overwrite' }
            & node -e @'
const fs=require('fs'),path=require('path'),c=require('crypto'),dir=process.argv[1]
fs.mkdirSync(dir)
const {privateKey,publicKey}=c.generateKeyPairSync('ed25519')
fs.writeFileSync(path.join(dir,'retirement-private.pem'),privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600,flag:'wx'})
fs.writeFileSync(path.join(dir,'retirement-public.pem'),publicKey.export({type:'spki',format:'pem'}),{flag:'wx'})
fs.writeFileSync(path.join(dir,'params.json'),JSON.stringify({group:'slipupclipz-cloud-desktop-step3-'+c.randomBytes(3).toString('hex'),leaseId:c.randomUUID()},null,2),{flag:'wx'})
console.log('PREPARED '+dir)
'@ $run
            $code = $LASTEXITCODE
        }
        'Push' {
            $python = & node ([IO.Path]::Combine($PSScriptRoot, '..', 'python-preflight.cjs'))
            if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
            & $python -I -B ([IO.Path]::Combine($repo, 'tools', 'gpu-smoke', 'push_oci_layout.py')) `
                'D:\SlipUpClipz-GPU-Validation\salad-identity-probe-v2-oci' '--publisher-dpapi' `
                ([IO.Path]::Combine($dev, 'ghcr-salad-pilot-publisher.dpapi'))
            $code = $LASTEXITCODE
        }
        'Create' {
            $p = Read-Params
            Write-Host 'Enter the Salad MANAGEMENT key at the masked prompt. The GHCR reader comes from its saved record.'
            $out = & node $groupTool create $p.group '--profile' 'step3' '--reader-dpapi' ([IO.Path]::Combine($dev, 'ghcr-salad-pilot-reader.dpapi'))
            $code = $LASTEXITCODE
            $out | ForEach-Object { Write-Host $_ }
            $id = @($out | Where-Object { $_ -match '^GROUP_ID [0-9a-f-]{36}$' }) | Select-Object -First 1
            if ($id) { [IO.File]::WriteAllText([IO.Path]::Combine($run, 'group-id.txt'), $id.Substring(9)) }
        }
        'Run' {
            if ($MaxMinutes -lt 5 -or $MaxMinutes -gt 12) { throw 'MaxMinutes must be 5..12' }
            # Independent guard: separate process, armed BEFORE Start; fires emergency-stop after deadline + drain margin.
            $guardAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() + ($MaxMinutes + 15) * 60000
            $guard = Start-Process powershell.exe -WindowStyle Minimized -PassThru -ArgumentList @(
                '-NoProfile','-ExecutionPolicy','RemoteSigned','-File',$PSCommandPath,'-Phase','Guard',
                '-MaxMinutes',[string]$MaxMinutes,'-GuardAtMs',[string]$guardAt)
            Write-Host ('GUARD armed pid={0} fires at {1:u}' -f $guard.Id, [DateTimeOffset]::FromUnixTimeMilliseconds($guardAt))
            $code = Invoke-Supervisor 'run' ([IO.Path]::Combine($run, 'run'))
            if ($code -eq 0) {
                Stop-Process -Id $guard.Id -Force -ErrorAction SilentlyContinue
                Write-Host 'GUARD disarmed (supervisor passed).'
            } else {
                Write-Host 'GUARD left armed. Verify the group in the Salad portal; run -Phase Emergency if it still exists.'
            }
        }
        'Emergency' { $code = Invoke-Supervisor 'emergency-stop' ([IO.Path]::Combine($run, 'emergency')) }
        'Guard' {
            # Fires at the absolute backstop OR as soon as the supervisor's heartbeat goes stale
            # (killed/crashed supervisor), instead of waiting until deadline+15 min (review finding).
            $beatFile = [IO.Path]::Combine($run, 'run', 'heartbeat')
            $armedAt = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
            $why = 'deadline'
            while ($true) {
                $nowMs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
                if ($nowMs -ge $GuardAtMs) { break }
                if ([IO.File]::Exists($beatFile)) {
                    $beat = 0L
                    if ([long]::TryParse([IO.File]::ReadAllText($beatFile).Trim(), [ref]$beat) -and ($nowMs - $beat) -gt 90000) { $why = 'stale-heartbeat'; break }
                } elseif (($nowMs - $armedAt) -gt 180000) { $why = 'no-heartbeat'; break }
                Start-Sleep -Seconds 10
            }
            $code = Invoke-Supervisor 'emergency-stop' ([IO.Path]::Combine($run, 'guard'))
            [IO.File]::WriteAllText([IO.Path]::Combine($run, 'guard-result.txt'), "guard reason $why exit $code")
        }
    }
} catch {
    Write-Host ('FAIL step 3 launcher phase {0} ({1}). No credentials were recorded.' -f $Phase, $_.Exception.GetType().Name)
}
if ($pause) {
    Write-Host ('Phase {0} finished with exit code {1}. Press Enter to close this window.' -f $Phase, $code)
    try { $null = [Console]::ReadLine() } catch { }
}
exit $code

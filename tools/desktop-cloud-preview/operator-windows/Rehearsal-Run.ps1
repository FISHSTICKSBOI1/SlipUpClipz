param([Parameter(Mandatory)][ValidateSet('kill','stall','approve')][string]$Mode)
$Host.UI.RawUI.WindowTitle = "NO-GPU REHEARSAL ($Mode) - type the DUMMY tokens"
$scratch = $PSScriptRoot
$repo = 'C:\Users\FISHS\Projects\SlipUpClipz-cloud-lifecycle'
Set-Location $repo
# Fake Salad + loopback-only network for every Node process started from this window (incl. the guard).
$env:NODE_OPTIONS = '--require ' + (Join-Path $repo 'tests\cloud-ai\live-rehearsal\salad-fake-preload.cjs')
$env:REHEARSAL_DIR = Join-Path $env:LOCALAPPDATA 'SlipUpClipzDev\cloud-ai-pilot-control\step4'
$env:REHEARSAL_LOG = Join-Path $scratch "rehearsal-$Mode.jsonl"
$env:REHEARSAL_MODE = $Mode
Start-Transcript -LiteralPath (Join-Path $scratch "rehearsal-$Mode-transcript.txt") -Force | Out-Null
Write-Host "NO-GPU REHEARSAL ($Mode). Salad is FAKE; no real request can leave this machine."
Write-Host 'At the two masked prompts type these DUMMY values (they are not credentials):'
Write-Host '   ID:     rehearsal-id-0000.access'
Write-Host '   Secret: rehearsal-secret-not-real-0000'
if ($Mode -eq 'approve') { Write-Host 'At ENROLLMENT_APPROVAL: WAIT until at least 40 s have passed, then type 0123456789abcdef and press Enter.'; Write-Host 'No worker exists, so after approval the run retires at enrollment-deadline (expected).' } else { Write-Host 'Then wait. The supervisor will be terminated or frozen on purpose; FAIL lines are expected.' }
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File tools\desktop-cloud-preview\Invoke-SaladStep4.ps1 -Phase Run -OpenSsl 'C:\Program Files\Git\usr\bin\openssl.exe'
Stop-Transcript | Out-Null
Read-Host 'Rehearsal window finished. Press Enter to close'

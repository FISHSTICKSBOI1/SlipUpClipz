$Host.UI.RawUI.WindowTitle = 'STEP 4 - RUN STEP 5 (APPROVAL + VOICE JOB)'
Set-Location C:\Users\FISHS\Projects\SlipUpClipz-cloud-lifecycle
# Real run: make sure the no-GPU rehearsal preload can never be active here.
Remove-Item Env:NODE_OPTIONS, Env:REHEARSAL_DIR, Env:REHEARSAL_LOG, Env:REHEARSAL_MODE -ErrorAction SilentlyContinue
Start-Transcript -LiteralPath (Join-Path $PSScriptRoot 'step5-run-transcript.txt') -Force | Out-Null
Write-Host 'STEP 4: Run. Masked prompts may ask for the Access Client ID and Secret again.'
Write-Host 'At ENROLLMENT_APPROVAL: check instance and machine IDs in the Salad portal, then type the first 16 fingerprint characters within 30 seconds.'
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File tools\desktop-cloud-preview\Invoke-SaladStep5.ps1 -Phase Run -OpenSsl 'C:\Program Files\Git\usr\bin\openssl.exe'
Stop-Transcript | Out-Null
Read-Host 'Run finished. Press Enter to close this window'

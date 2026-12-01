$Host.UI.RawUI.WindowTitle = 'STEP 3 - CREATE GROUP (STEP 5)'
Set-Location C:\Users\FISHS\Projects\SlipUpClipz-cloud-lifecycle
# Real run: make sure the no-GPU rehearsal preload can never be active here.
Remove-Item Env:NODE_OPTIONS, Env:REHEARSAL_DIR, Env:REHEARSAL_LOG, Env:REHEARSAL_MODE -ErrorAction SilentlyContinue
Write-Host 'STEP 3: Create the STEP 5 group (stopped). Enter the Access Client ID, then Secret, at the masked prompts.'
powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File tools\desktop-cloud-preview\Invoke-SaladStep5.ps1 -Phase Create
Read-Host 'Create finished. Press Enter to close this window'

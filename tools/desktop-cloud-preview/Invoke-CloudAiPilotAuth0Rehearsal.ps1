$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/pilot-config.ps1"
if ($Host.Name -ne 'ConsoleHost' -or [Console]::IsInputRedirected) { exit 1 }
$subject = $null
$inputRecord = $null
$result = 1
try {
    $connection = Get-CloudAiPilotSetting 'auth0Connection'
    $client = (Read-Host 'Pilot Native client ID (public)').Trim()
    $subject = Read-Host 'Verified pilot database subject from Auth0 (masked)' -AsSecureString
    # .NET path APIs avoid module autoloading, which failed in an operator console before (see HANDOFF).
    $inputRecord = @{ clientId = $client; connection = $connection
        subjects = @([Net.NetworkCredential]::new('', $subject).Password.Trim())
        dependencyRoot = [IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'SlipUpClipzDev', 'cloud-ai-pilot-control', 'dependencies')
    }
    $inputRecord | ConvertTo-Json -Compress | & node ([IO.Path]::Combine($PSScriptRoot, 'pilot-auth0-rehearsal.cjs'))
    $result = $LASTEXITCODE
} catch {
    Write-Host 'FAIL local Auth0 verification setup. No input details were recorded.'
} finally {
    if ($subject) { $subject.Dispose() }
    if ($inputRecord) { $inputRecord.Clear() }
    $Error.Clear()
    # Keep the private window open so the redacted result can be read.
    Write-Host ("Rehearsal finished with exit code {0}. Press Enter to close this window." -f $result)
    try { $null = [Console]::ReadLine() } catch { }
}
exit $result

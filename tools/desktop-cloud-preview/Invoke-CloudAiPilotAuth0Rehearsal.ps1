$ErrorActionPreference = 'Stop'
if ($Host.Name -ne 'ConsoleHost' -or [Console]::IsInputRedirected) { exit 1 }
$subject = $null
$result = 1
try {
    $client = Read-Host 'Pilot Native client ID (public)'
    $subject = Read-Host 'Verified pilot database subject from Auth0 (masked)' -AsSecureString
    $inputRecord = @{ clientId = $client; connection = 'SlipUpClipz-Cloud-AI-Pilot'
        subjects = @([Net.NetworkCredential]::new('', $subject).Password)
        dependencyRoot = Join-Path $env:LOCALAPPDATA 'SlipUpClipzDev\cloud-ai-pilot-control\dependencies'
    }
    $inputRecord | ConvertTo-Json -Compress | & node (Join-Path $PSScriptRoot 'pilot-auth0-rehearsal.cjs')
    $result = $LASTEXITCODE
} catch {
    Write-Host 'FAIL local Auth0 verification setup. No input details were recorded.'
} finally {
    if ($subject) { $subject.Dispose() }
    if ($inputRecord) { $inputRecord.Clear() }
    $Error.Clear()
}
exit $result

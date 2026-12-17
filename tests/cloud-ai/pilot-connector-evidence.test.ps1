$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/../../tools/desktop-cloud-preview/pilot-connector-evidence.ps1"

$root = Join-Path ([IO.Path]::GetTempPath()) ('connector-test-' + [guid]::NewGuid().ToString('N'))
$null = [IO.Directory]::CreateDirectory($root)
$file = Join-Path $root 'heartbeat.json'
$child = $null
try {
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = Join-Path $PSHOME 'powershell.exe'
    $start.Arguments = '-NoProfile -Command "Start-Sleep -Seconds 15"'
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $child = [Diagnostics.Process]::Start($start)
    $startedUtc = $child.StartTime.ToUniversalTime().ToString('o')
    $record = @{ childPid = $child.Id; childStartedUtc = $startedUtc; readiness = 'not_ready' }
    Write-PilotConnectorHeartbeat $file $record
    if ((Read-PilotConnectorHeartbeat $file).readiness -ne 'not_ready') { throw 'initial heartbeat missing' }
    $reader = [IO.File]::Open($file, 'Open', 'Read', ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    try {
        $record.readiness = 'ready'
        Write-PilotConnectorHeartbeat $file $record
        if ((Read-PilotConnectorHeartbeat $file).readiness -ne 'ready') { throw 'replacement heartbeat missing' }
        $original = [IO.StreamReader]::new($reader)
        try { if (($original.ReadToEnd() | ConvertFrom-Json).readiness -ne 'not_ready') { throw 'heartbeat overwritten in place' } }
        finally { $original.Dispose() }
    } finally { $reader.Dispose() }
    if (!(Test-PilotConnectorProcess $child.Id $startedUtc)) { throw 'live child not detected' }
    if (Test-PilotConnectorProcess $child.Id ([DateTime]::UtcNow.AddDays(-1).ToString('o'))) { throw 'PID reuse accepted' }
    $child.Kill()
    if (!$child.WaitForExit(3000)) { throw 'fixture process failed to exit' }
    if (Test-PilotConnectorProcess $child.Id $startedUtc) { throw 'child disappearance missed' }
    Write-Host 'PASS atomic heartbeat replacement and observer process identity and disappearance.'
} finally {
    if ($child) {
        if (!$child.HasExited) { $child.Kill(); $null = $child.WaitForExit(3000) }
        $child.Dispose()
    }
    [IO.File]::Delete($file)
    [IO.Directory]::Delete($root)
}

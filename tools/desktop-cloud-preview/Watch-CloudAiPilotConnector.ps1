$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/pilot-connector-evidence.ps1"
$root = Get-PilotConnectorDirectory
$heartbeat = Join-Path $root 'connector-heartbeat.json'
$log = Join-Path $root ('connector-observer-' + [guid]::NewGuid().ToString('N') + '.jsonl')
$observed = @{}
$connector = $null
Write-Host 'Watching the connector from this window. Press Ctrl+C to stop the observer.'
while ($true) {
    try { $connector = Read-PilotConnectorHeartbeat $heartbeat } catch { }
    if ($connector) {
        foreach ($role in @('launcher', 'child')) {
            $processId = $connector.PSObject.Properties[$role + 'Pid'].Value
            $startedUtc = $connector.PSObject.Properties[$role + 'StartedUtc'].Value
            if ($startedUtc -is [DateTime]) { $startedUtc = $startedUtc.ToUniversalTime().ToString('o') }
            if (!$processId -or !$startedUtc) { continue }
            $key = "$role/$processId/$startedUtc"
            if ($observed.ContainsKey($key)) { continue }
            if (!(Test-PilotConnectorProcess $processId $startedUtc)) {
                $record = @{ event = $role + '_disappeared'; observedUtc = [DateTime]::UtcNow.ToString('o');
                    pid = [int]$processId; startedUtc = $startedUtc }
                [IO.File]::AppendAllText($log, (($record | ConvertTo-Json -Compress) + [Environment]::NewLine))
                $observed[$key] = $true
                Write-Host ($record.event + ' at ' + $record.observedUtc)
            }
        }
    }
    Start-Sleep -Milliseconds 500
}

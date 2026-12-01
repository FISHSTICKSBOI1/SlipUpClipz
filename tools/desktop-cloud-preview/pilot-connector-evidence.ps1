function Get-PilotConnectorDirectory {
    $root = [IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'SlipUpClipzDev', 'cloud-ai-pilot-control')
    $item = [IO.DirectoryInfo]::new($root)
    if (!$item.Exists -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'invalid pilot directory'
    }
    $who = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = if ($PSVersionTable.PSEdition -eq 'Core') {
        [IO.FileSystemAclExtensions]::GetAccessControl($item)
    } else { $item.GetAccessControl() }
    if (!$acl.AreAccessRulesProtected) { throw 'invalid pilot directory ACL' }
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if ($rule.IdentityReference.Value -ne $who.Value) { throw 'invalid pilot directory ACL' }
    }
    return $root
}

function Write-PilotConnectorHeartbeat($file, $record) {
    $temp = $file + '.' + [guid]::NewGuid().ToString('N') + '.tmp'
    try {
        [IO.File]::WriteAllText($temp, ($record | ConvertTo-Json -Compress))
        if ([IO.File]::Exists($file)) { [IO.File]::Replace($temp, $file, [NullString]::Value) }
        else { [IO.File]::Move($temp, $file) }
    } finally { [IO.File]::Delete($temp) }
}

function Read-PilotConnectorHeartbeat($file) {
    $stream = [IO.File]::Open($file, 'Open', 'Read', ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
    try {
        $reader = [IO.StreamReader]::new($stream)
        try { $reader.ReadToEnd() | ConvertFrom-Json }
        finally { $reader.Dispose() }
    } finally { $stream.Dispose() }
}

function Test-PilotConnectorProcess([int]$processId, [string]$startedUtc) {
    $process = Get-Process -Id $processId -ErrorAction SilentlyContinue
    if ($null -eq $process) { return $false }
    try {
        return !$process.HasExited -and $process.StartTime.ToUniversalTime().ToString('o') -ceq $startedUtc
    } catch {
        if ($process.HasExited) { return $false }
        throw
    } finally { $process.Dispose() }
}

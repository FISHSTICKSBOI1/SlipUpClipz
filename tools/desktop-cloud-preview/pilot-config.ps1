function Get-CloudAiPilotSetting([string]$Name) {
    $reader = [IO.Path]::Combine($PSScriptRoot, '..', '..', 'netlify', 'lib', 'cloud-ai', 'pilot-config.cjs')
    $value = & node $reader $Name
    if ($LASTEXITCODE -ne 0 -or !$value) {
        throw "Pilot configuration unavailable for $Name. See pilot-config.example.json."
    }
    return $value
}

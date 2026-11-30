# Step 2 operator launcher. Run with: powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File <this> -Phase Create|Read|Retire
param([Parameter(Mandatory)][ValidateSet('Create','Read','Retire')][string]$Phase)
$ErrorActionPreference = 'Stop'
$repo = [IO.Path]::GetFullPath([IO.Path]::Combine($PSScriptRoot, '..', '..'))
$dev = [IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'SlipUpClipzDev')
$run = [IO.Path]::Combine($dev, 'cloud-ai-pilot-control', 'step2-2026-11-26')
$params = [IO.File]::ReadAllText([IO.Path]::Combine($run, 'params.json')) | ConvertFrom-Json
$probes = [IO.Path]::Combine($run, 'probes.json')
$groupTool = [IO.Path]::Combine($repo, 'tools', 'desktop-cloud-preview', 'salad-pilot-group.cjs')
$watchdog = [IO.Path]::Combine($repo, 'tools', 'desktop-cloud-preview', 'salad-watchdog-rehearsal.cjs')
$code = 1
try {
    Write-Host ('Group: ' + $params.group)
    if ($Phase -eq 'Create') {
        Write-Host 'Enter the Salad MANAGEMENT key at the masked prompt. The GHCR reader comes from its saved record.'
        & node $groupTool create $params.group $probes --reader-dpapi ([IO.Path]::Combine($dev, 'ghcr-salad-pilot-reader.dpapi'))
        $code = $LASTEXITCODE
    } elseif ($Phase -eq 'Read') {
        Write-Host 'Enter the Salad MANAGEMENT key at the masked prompt.'
        & node $groupTool read $params.group $probes
        $code = $LASTEXITCODE
    } else {
        $groupId = (Read-Host 'GROUP_ID printed by the Create phase').Trim()
        if ($groupId -notmatch '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') { throw 'invalid group id' }
        Write-Host 'Enter the separate Salad WATCHDOG key at the masked prompt. Takes about 25 seconds.'
        & node $watchdog $params.group $groupId $params.leaseId ([string]$params.deadlineMs) `
            ([IO.Path]::Combine($run, 'rehearsal-retirement-private.pem')) `
            ([IO.Path]::Combine($run, 'rehearsal-retirement-public.pem')) `
            ([IO.Path]::Combine($run, 'receipt.json')) '--never-started'
        $code = $LASTEXITCODE
    }
} catch {
    Write-Host 'FAIL step 2 launcher setup. No credentials were recorded.'
}
Write-Host ('Phase {0} finished with exit code {1}. Press Enter to close this window.' -f $Phase, $code)
try { $null = [Console]::ReadLine() } catch { }
exit $code

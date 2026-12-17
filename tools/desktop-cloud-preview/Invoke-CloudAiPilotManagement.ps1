param(
    [ValidateSet('Cloudflare','Auth0')][string]$Provider = 'Cloudflare',
    [switch]$CheckOnly,
    [switch]$SelfTest,
    [ValidateRange(0,2)][int]$SyntheticSubjectCount = 0
)

$ErrorActionPreference = 'Stop'
$secret = $null
$child = $null
$inputs = @{}
$result = 1
$report = $null
$pilotRoot = $null
$stage = 'interactive console'
if ($Host.Name -eq 'ConsoleHost' -and -not [Console]::IsInputRedirected) {
    try { $Host.UI.RawUI.WindowTitle = 'SlipUpClipz pilot private credential entry' } catch { }
}
try {
    if ($Host.Name -ne 'ConsoleHost' -or [Console]::IsInputRedirected) { throw [InvalidOperationException]::new() }
    $stage = 'private directory location'
    # .NET Framework APIs only: Get-Acl/Join-Path/Get-Item depend on module autoloading, which failed
    # (CommandNotFoundException) in an operator console. Same checks, no module dependency.
    $pilotRoot = [IO.Path]::Combine([Environment]::GetFolderPath('LocalApplicationData'), 'SlipUpClipzDev', 'cloud-ai-pilot-control')
    $directory = [IO.DirectoryInfo]::new($pilotRoot)
    if (-not $directory.Exists) { throw [IO.DirectoryNotFoundException]::new() }
    $stage = 'private directory access control'
    $acl = $directory.GetAccessControl([Security.AccessControl.AccessControlSections]::Access)
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    if (($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $acl.AreAccessRulesProtected -or
        @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) |
            Where-Object {$_.IdentityReference.Value -ne $sid}).Count) { throw 'private status directory unavailable' }
    if ($SelfTest -or $Provider -eq 'Cloudflare') {
        $stage = 'Account ID prompt'
        Write-Host 'PASS private console and launcher directory checks.'
        $inputs.accountId = Read-Host 'Cloudflare account ID for the existing pilot tunnel (public)'
        $script = 'pilot-cloudflare-management.cjs'
    } else {
        $script = 'pilot-auth0-management.cjs'
        $inputs.dependencyRoot = [IO.Path]::Combine($pilotRoot, 'dependencies')
        $inputs.subjects = @()
        for ($i = 1; $i -le $SyntheticSubjectCount; $i++) {
            $stage = 'masked synthetic subject prompt'
            $secret = Read-Host "Verified dedicated pilot subject $i (masked)" -AsSecureString
            $inputs.subjects += [Net.NetworkCredential]::new('', $secret).Password.Trim()
            $secret.Dispose()
            $secret = $null
        }
    }
    $inputs.apply = -not $CheckOnly.IsPresent
    $stage = 'masked API token prompt'
    $secret = Read-Host "$Provider short-lived Management API token (masked)" -AsSecureString
    if ($SelfTest) {
        if ($inputs.accountId -cne '0123456789abcdef0123456789abcdef' -or
            $secret.Length -ne 19 -or [Net.NetworkCredential]::new('', $secret).Password -cne 'local-test-token-01') {
            throw [InvalidOperationException]::new()
        }
        Write-Host 'PASS interactive Account ID and masked token prompts. No network requests made.'
        return
    }
    $inputs.token = [Net.NetworkCredential]::new('', $secret).Password.Trim()
    $secret.Dispose()
    $secret = $null
    $stage = 'Node runtime discovery'
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    $start.Arguments = '"'+[IO.Path]::Combine($PSScriptRoot, $script)+'"'
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    foreach ($name in @('NODE_OPTIONS','NODE_DEBUG','NODE_DEBUG_NATIVE','NODE_EXTRA_CA_CERTS','SSLKEYLOGFILE',
        'NODE_TLS_REJECT_UNAUTHORIZED','NODE_USE_ENV_PROXY','HTTP_PROXY','HTTPS_PROXY','ALL_PROXY')) {
        $start.EnvironmentVariables.Remove($name)
    }
    $stage = 'private Node process startup'
    $child = [Diagnostics.Process]::Start($start)
    $stdout = $child.StandardOutput.ReadToEndAsync()
    $stderr = $child.StandardError.ReadToEndAsync()
    $stage = 'private input delivery'
    $child.StandardInput.WriteLine(($inputs | ConvertTo-Json -Depth 6 -Compress))
    $child.StandardInput.Close()
    $inputs.Clear()
    $stage = 'management API verification'
    if (!$child.WaitForExit(300000)) { $child.Kill(); throw 'private request deadline reached' }
    $result = $child.ExitCode
    $output = $stdout.GetAwaiter().GetResult()
    $err = $stderr.GetAwaiter().GetResult().Trim()
    # Only fixed PASS lines and the Node script's own constructed FAIL sentence (strict charset) are kept.
    $failure = $null
    if ($result) {
        if ($err -match '^FAIL (Cloudflare pilot setup|development Auth0 setup)\. [A-Za-z0-9., :()_-]{1,200}$') { $failure = $err }
        else { $failure = 'FAIL management request. Raw error output omitted.' }
    }
    # Exact allowlist of the fixed lines the management scripts construct; anything else is dropped.
    $known = '^(PASS exact hosted Access application and attached Service Auth token|' +
        'PASS exact tunnel, ingress baseline and DNS collision checks|PASS read-only preflight\. No Cloudflare changes made|' +
        'PASS exact TCP route saved and all other ingress settings preserved|PASS exact protected pilot TCP route and proxied CNAME verified|' +
        'PASS development Auth0 read-only preflight\. Pilot API, Native app, connection, grant present: (yes|no)(, (yes|no)){3}|' +
        'PASS isolated Auth0 API, Native app, database connection and delegated grant\. Public Native client ID: [A-Za-z0-9]{20,128}|' +
        'PASS approved synthetic subject permissions verified|PENDING provision the synthetic roster in the pilot connection)$'
    $passes = @($output.Trim() -split '\r?\n' | Where-Object { $_ -cmatch $known })
    # Persist only fixed flags and sanitized lines. Provider responses and credentials never enter this report.
    $evidence = [ordered]@{ provider=$Provider; checkOnly=$CheckOnly.IsPresent; exitCode=$result
        recordedUtc=[DateTime]::UtcNow.ToString('o'); launcherStage=$stage; failure=$failure
        lastPass=$(if ($passes.Count) { $passes[-1] } else { $null })
        policyVerified=($output -match '(?m)^PASS exact hosted Access application and attached Service Auth token\r?$')
        routeVerified=($output -match '(?m)^PASS exact protected pilot TCP route and proxied CNAME verified\r?$')
        auth0Verified=($output -match '(?m)^PASS isolated Auth0 API, Native app, database connection and delegated grant\. Public Native client ID: [A-Za-z0-9]{20,128}\r?$')
        rosterVerified=($output -match '(?m)^PASS approved synthetic subject permissions verified\r?$') }
    $stage = 'redacted verification report'
    $report = [IO.Path]::Combine($pilotRoot, 'management-'+$Provider.ToLowerInvariant()+'-'+[guid]::NewGuid().ToString('N')+'.json')
    [IO.File]::WriteAllText($report,($evidence | ConvertTo-Json -Compress),[Text.Encoding]::ASCII)
    $passes | ForEach-Object { Write-Host $_ }
    if ($failure) { Write-Host $failure }
} catch {
    $result = 1
    $missing = ''
    if ($_.Exception -is [Management.Automation.CommandNotFoundException] -and
        $_.Exception.CommandName -match '^[A-Za-z0-9.-]{1,64}$') { $missing = ' missing command: ' + $_.Exception.CommandName }
    $line = "FAIL launcher stage [{0}] ({1}{2}). Input details omitted." -f $stage, $_.Exception.GetType().Name, $missing
    Write-Host $line
    if ($pilotRoot -and -not $report) {
        try {
            $report = [IO.Path]::Combine($pilotRoot, 'management-'+$Provider.ToLowerInvariant()+'-'+[guid]::NewGuid().ToString('N')+'.json')
            [IO.File]::WriteAllText($report, ([ordered]@{ provider=$Provider; checkOnly=$CheckOnly.IsPresent; exitCode=1
                recordedUtc=[DateTime]::UtcNow.ToString('o'); launcherStage=$stage; failure=$line } | ConvertTo-Json -Compress),
                [Text.Encoding]::ASCII)
        } catch { }
    }
} finally {
    if ($secret) { $secret.Dispose() }
    $inputs.Clear()
    if ($child) {
        if (!$child.HasExited) { $child.Kill() }
        $child.Dispose()
    }
    $Error.Clear()
    # Keep the private window open so the sanitized result can be read before closing.
    if (-not $SelfTest -and $Host.Name -eq 'ConsoleHost' -and -not [Console]::IsInputRedirected) {
        Write-Host ("Launcher finished with exit code {0}. Press Enter to close this window." -f $result)
        try { $null = [Console]::ReadLine() } catch { }
    }
}
exit $result

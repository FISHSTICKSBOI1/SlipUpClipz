$Host.UI.RawUI.WindowTitle = 'STEP 2 - ACCESS TOKEN CHECK'
# Checks that a Cloudflare Access service token authenticates against both pilot hostnames.
# Prints lengths, HTTP status, and whether Access issued a session cookie; never token values.
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot/../pilot-config.ps1"
$pilotHosts = @(( Get-CloudAiPilotSetting 'workerHost' ), ( Get-CloudAiPilotSetting 'enrollHost' ))
$log = Join-Path $PSScriptRoot 'access-token-result.txt'
Set-Content -LiteralPath $log -Value '' -Encoding ascii
function Write-Result([string]$Text) { Write-Host $Text; Add-Content -LiteralPath $log -Value $Text -Encoding ascii }
function Read-Masked([string]$Label) {
    $s = Read-Host -AsSecureString $Label
    $b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b).Trim() }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }
}
Add-Type -AssemblyName System.Net.Http
$id = Read-Masked 'Access service token Client ID (masked)'
$secret = Read-Masked 'Access service token Client Secret (masked)'
Write-Result ('lengths: id={0} secret={1}' -f $id.Length, $secret.Length)
$handler = [Net.Http.HttpClientHandler]::new()
$handler.AllowAutoRedirect = $false
$handler.UseCookies = $false
$client = [Net.Http.HttpClient]::new($handler)
$client.Timeout = [TimeSpan]::FromSeconds(20)
$ok = $true
foreach ($h in $pilotHosts) {
    foreach ($withToken in $true, $false) {
        $req = [Net.Http.HttpRequestMessage]::new('GET', "https://$h/")
        if ($withToken) {
            [void]$req.Headers.TryAddWithoutValidation('CF-Access-Client-Id', $id)
            [void]$req.Headers.TryAddWithoutValidation('CF-Access-Client-Secret', $secret)
        }
        $res = $client.SendAsync($req).GetAwaiter().GetResult()
        $cookie = $false
        $values = $null
        if ($res.Headers.TryGetValues('Set-Cookie', [ref]$values)) { $cookie = [bool]($values | Where-Object { $_ -like 'CF_Authorization=*' }) }
        $code = [int]$res.StatusCode
        # Service tokens get no CF_Authorization cookie. Passing Access = not 401/403 (502 while no TCP listener).
        $passed = if ($withToken) { $code -notin 401, 403 -and $code -lt 520 } else { $code -in 401, 403 }
        if (!$passed) { $ok = $false }
        Write-Result ('{0} {1,-38} token={2,-5} http={3} access_cookie={4}' -f ($(if ($passed) { 'PASS' } else { 'FAIL' })), $h, $withToken, $code, $cookie)
        $res.Dispose()
    }
}
$id = $secret = $null
Write-Result ($(if ($ok) { 'PASS ACCESS_TOKEN_BOTH_HOSTNAMES' } else { 'FAIL ACCESS_TOKEN_BOTH_HOSTNAMES' }))
Read-Host 'Done. Press Enter to close this window'

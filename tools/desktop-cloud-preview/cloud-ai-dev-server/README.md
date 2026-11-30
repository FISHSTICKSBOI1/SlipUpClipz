# Cloud AI local development server

Section 03 runs this server as a separate process from the cloud-lifecycle checkout. Section 05 can use the same process to exercise the v1.6 HTTPS contract. The desktop checkout needs no branch merge or server code.

## Start the server

Use Node.js 22 or newer, the Cloud AI `pg` dependency already installed in this checkout, PostgreSQL 17 binaries, and a local OpenSSL executable. In PowerShell, from the cloud-lifecycle checkout root:

```powershell
$env:SLIPUP_CLOUD_TEST_PG_BIN = 'C:\Program Files\PostgreSQL\17\bin'
$env:CLOUD_AI_TEST_OPENSSL = (Get-Command openssl).Source
node tools/desktop-cloud-preview/cloud-ai-dev-server/server.cjs --credits 10 --delay-ms 350
```

The server prints one JSON line when ready. Use `baseUrl` as the HTTPS origin and append contract paths such as `/cloud-ai/balance`. Pin the PEM at `caPath` for this origin in the test client. A new run generates a new CA and signing key. Keep production trust settings and the system CA store out of the dev setup. Use `--port 8443` if the desktop configuration needs a fixed port. To use IPv6 loopback, pass `--bind ::1 --db-host ::1`. Use the default IPv4 origin if your HTTPS client cannot validate IPv6 IP subject alternative names.

The readiness record also includes `tokenKeyPath`, `subject`, `audience`, `referencePath`, `referenceSha256`, `seededCredits`, and `creditSource`. The default seeded account is `dev|desktop`, with 10 credits. The dev adapter calls `grantCredits` with source `dev` and a `dev:seed_…` purchase ID. It registers the matching test catalog entry in the disposable database. The printed `creditSource` comes from the persisted purchase row. Production accepts the Stripe and Microsoft Store sources.

The tool refuses production mode, enabled production Cloud AI, nonnumeric or non-loopback hosts, and externally configured database URLs. It owns its own password-protected PostgreSQL 17 cluster and applies the production schema through the pinned migrator. Press Ctrl+C in the server terminal to close the listener and remove the disposable cluster, keys, and fixture.

## Mint a bearer token

In a second PowerShell terminal from the same checkout, paste the three printed values:

```powershell
$tokenKeyPath = '<printed tokenKeyPath>'
$token = node tools/desktop-cloud-preview/cloud-ai-dev-server/mint-token.cjs --key $tokenKeyPath
$env:SLIPUP_DEV_BASE_URL = '<printed baseUrl>'
$env:SLIPUP_DEV_CA_PATH = '<printed caPath>'
$env:SLIPUP_DEV_TOKEN = $token
@'
const { get } = require('node:https')
const { readFileSync } = require('node:fs')
get(process.env.SLIPUP_DEV_BASE_URL + '/cloud-ai/balance', {
  ca: readFileSync(process.env.SLIPUP_DEV_CA_PATH),
  headers: { Authorization: 'Bearer ' + process.env.SLIPUP_DEV_TOKEN },
}, res => res.pipe(process.stdout)).on('error', error => {
  console.error(error.code ?? 'request_failed')
  process.exitCode = 1
})
'@ | node
Remove-Item Env:SLIPUP_DEV_TOKEN
```

The example returns `{"available":10,"reserved":0}` for a freshly started server. The token uses ES256, audience `urn:slipupclipz:cloud-ai:dev`, and scope `cloud-ai:generate`. Mint again after expiry. `--ttl-seconds` accepts 1–900 and defaults to 900. The mint key and bearer are local test credentials. Keep both out of source control and shared logs.

## Exercise generation

Use the generated WAV at `referencePath` as the input reference. The dev listener accepts only that synthetic fixture for reference uploads. Compute the reference grant's `requestDigest` as the SHA-256 hex digest of the UTF-8 JSON array `[text, refText]`. Upload the fixture as raw WAV bytes. The listener converts them to the base64 event representation expected by the real handler. The mock reads the stored reference through the real consent checks, then generates a 440 Hz PCM WAV in memory.

Increase `--delay-ms` to make cancellation easier to reproduce. Start a separate run with `--fail-generation` for failed-job handling. Cancellation and mock failure both release the held credit. A successful job captures it.

## Optional Auth0 DEV mode

For a DEV tenant whose Auth0 label begins with `dev-` or ends with `-dev`, supply its exact issuer, the fixed dev audience, and a local copy of its public JWKS. DEV access tokens must use RS256 with a lifetime of up to 15 minutes. The verifier performs no discovery or JWKS downloads. Set `--auth0-subject` to the test user's Auth0 subject if that user should receive the one seeded balance.

```powershell
node tools/desktop-cloud-preview/cloud-ai-dev-server/server.cjs --auth0-issuer 'https://slipup-dev.us.auth0.com/' --auth0-audience 'urn:slipupclipz:cloud-ai:dev' --auth0-jwks 'C:\local\auth0-dev-jwks.json' --auth0-subject 'auth0|dev-user'
```

Run the dev server tests with `node --test tests/cloud-ai/dev-server.test.cjs` from the checkout root. The disposable PostgreSQL integration cases skip when `SLIPUP_CLOUD_TEST_PG_BIN` is unset.

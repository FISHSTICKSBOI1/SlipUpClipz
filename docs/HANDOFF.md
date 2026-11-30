# Commander Review Handoff #001

## Checkpoints

Branch `codex/cloud-ai-shared-lifecycle` in the isolated `SlipUpClipz-cloud-lifecycle` worktree.

- Baseline snapshot `5e9b131655875c86f28b32019f2c066a2159df95` saves the shared lifecycle, hosted pilot composition, migrations 005–007, desktop preview, Windows control-host tools and the `test:cloud` script. Use `git show --stat 5e9b1316` for the full explicit path list.
- Implementation checkpoint `a8622db34cf9201f517c1d52531200b2749e0a36` adds the enrollment contract, makes the pilot JWT verifier require the `permissions` claim, fixes the scheduling-sensitive simulator tests, and records dashboard and synthetic-pilot design decisions. This handoff is a documentation-only child of that commit. Use `git diff 5e9b1316 a8622db3` for the implementation under review.
- No push, merge, deployment, GPU launch, paid infrastructure, production or rewarded Local AI changes. No changes to Qwen model files or sampling settings.

## Files changed after the baseline snapshot

| File | Change |
| --- | --- |
| `netlify/lib/cloud-ai/provider/pilot-enrollment.cjs` | Offline enrollment protocol and worker key generation with an explicit, fail-closed trust boundary. |
| `tests/cloud-ai/pilot-enrollment.test.cjs` | Five tests for cryptographic key possession, exact target, freshness, replay/concurrency, and issuance failures. |
| `netlify/lib/cloud-ai/pilot-auth.cjs` | Requires both delegated scope and RBAC permission for the isolated Native and approved database subjects. |
| `tests/cloud-ai/pilot-auth.test.cjs` | Checks wrong or missing permissions and resolves locked dependencies from the server package by default. |
| `tests/cloud-ai/provider.test.cjs` | Uses controlled test time for three handshake, queue and cancellation-order tests. |
| `docs/CLOUD_AI_HOSTED_DESKTOP_REHEARSAL.md` | Records official provider evidence, dashboard instructions, enrollment trust boundary, and synthetic-only exception requirements. |

## Results

Node 24.18.0, PostgreSQL 17 binaries, Git OpenSSL, pinned `jose` and `pg`, and installed Python 3 were available. See [the local regression environment](CLOUD_AI_SHARED_LIFECYCLE.md#local-regression-environment).

| Check | Result |
| --- | --- |
| `npm run test:cloud` | 177 passed, zero skipped. |
| `node --test --test-concurrency=1 'tests/cloud-ai/*.test.cjs'` | 177 passed, zero skipped. |
| Parallel suite with concurrency 32 pinned to one logical CPU, before fix | Three simulator failures. The 100 ms wall-clock request window was overtaken by process scheduling. Early rejected simulator promises also appeared as post-test activity. |
| Same one-core parallel suite after fix | 177 passed, zero skipped, no post-test rejection. |
| `node node_modules/typescript/bin/tsc -b` | Passed. |

The simulator fix advances a controlled clock around state transitions and observes asynchronous failures immediately. Timeout, replay, cancellation, capacity and output assertions remain in place. Disposable PostgreSQL and loopback mTLS integration tests ran in all three final regression modes.

## Architecture and unresolved risks

- Salad's official IMDS reference documents the JWT and publishes its workload JWKS URL. The public endpoint returned two P-256 keys. The signed claim contract, intended audience, key binding, who can obtain tokens inside the container, and expected algorithm and rotation under live operation remain unverified. The sample JWT header shows HS256, so it cannot serve as the verification contract for the published asymmetric keys. [Salad IMDS](https://docs.salad.com/reference/imds/get-token)
- Keep the worker job channel on service-only Cloudflare Access TCP with end-to-end mTLS. A separate narrow HTTPS enrollment listener is proposed to exchange verified instance evidence before any Access token exists. The existing offline core checks exact group, instance, lease and generation, proof of key possession, and a one-use grant before calling an injected issuer. Its synthetic trust adapters confer no live authority.
- Live enrollment still requires a reviewed provider verifier and proof of key binding, an independently authorized live-instance check, a durable one-use transaction, a certificate and frame key issuer with verified registry writes, and short-lived Access delivery. If a relay terminates TLS, assess protection of both evidence and credential delivery. Keep all bootstrap credentials in the supervisor and remove them before inference starts. An unbound bearer JWT is inadequate for initial key registration by itself.
- Accept only the dedicated Auth0 API's delegated access grant and preapproved pilot identities. The dashboard still needs an isolated no-signup connection, RBAC permission claims, and verified Native access. A user recreated on the new connection has a new subject even if the email is reused. Pin the actual subjects after approval. Changes to the shared rewards connection are outside the pilot.
- Live Cloudflare denial, uninterrupted end-to-end mTLS, Access expiration/revocation, exact-group watchdog Stop and retirement, live enrolled-worker image, and private hosted audio delivery remain gates. The proposed synthetic-only exception requires explicit approval and a separate fixture allowlist and test wallet. It carries no assurance of real-customer job isolation, independent CUDA allocation release or physical GPU memory sanitization.

## Next task

Obtain Salad's signed workload identity and exact instance-to-key binding contract. Verify the dedicated development Auth0 and existing Access TCP path without a GPU. Implement and independently review durable one-use enrollment and scoped issuance after the trust contract is established. Request approval for the synthetic-only exception only once the enrollment, private delivery and shutdown gates have working evidence.

## Questions for Claude

1. What trustworthy channel could bind the locally generated key to the exact Salad instance if IMDS can only supply a bearer JWT? Review whether the proposed enrollment trust boundary would still protect the key and response if the relay is compromised.
2. How should the durable consume operation fence watchdog state, inventory staleness, credential issuance and reuse of evidence across different generations? Review the lost-response behavior for an issuer that succeeded before timing out.
3. Does the proposed service-token and mTLS revocation plan close existing tunnels as well as future requests? Inspect the existing pin lookup and shutdown paths for gaps.
4. Can the separately approved synthetic-only entry point enforce complete fixture, wallet and route isolation without bypassing any real-customer controls? Identify the minimum evidence the exception still needs.
5. Do the one-core failure evidence and controlled-clock changes preserve the original timeout and ordering assertions? Inspect `provider.test.cjs` alongside the actual transport code.

## Commander Review Handoff #002

Branch `codex/cloud-ai-shared-lifecycle` preserves checkpoint `47cd99d007a515601da1ecdf48978d5b01d4f5e2`. Implementation checkpoint `b644c50c9e8902048c20dc90c856af88ec266742` contains all #002 code and operator-runbook updates. Use `git diff 47cd99d0 b644c50c` to review the eight changed paths. This handoff update is a documentation-only child.

### Live evidence and open operator actions

- The exact Auth0 development issuer answered the public discovery request over HTTPS. The response identified the expected `/authorize`, `/oauth/token` and JWKS endpoints and advertised S256 PKCE. The public JWKS returned two RSA signing keys. This does not establish the pilot API, Native client grant, connection, synthetic accounts or a real login. The available browser session exposed no authenticated Auth0 management controls. The local login rehearsal is ready for the verified Native client ID and an independently verified pilot user subject. Use the settings in the [operator runbook](CLOUD_AI_HOSTED_DESKTOP_REHEARSAL.md#owner-handoff).
- The operator reported creating tunnel `88722346-9e72-4f12-8a48-775735073aff`. The Windows loopback connector readiness listener was absent at the final check. The exact test hostname and saved service-only policy and TCP route were unavailable for verification. Cloudflare step 1 is to confirm an unused hostname in the approved test zone. After that, establish Service Auth before publishing the TCP route, start the connector through the private launcher, and run the remote mTLS tests. No dashboard mutations were performed in this handoff.

### Implementation and focused verification

- Migration 008 stores a digest of an independently approved worker key and a one-use nonce. The controller authorizes it and a separate enrollment role consumes it. PostgreSQL uses the exact group, instance, lease, generation and deadline, checks database time and active startup state, rejects invalidated workers, and records each evidence digest globally at most once. No direct permit-table access is granted to either role. The existing pilot cluster remains on 007. No hosted or persistent database was changed.
- The worker still has to prove possession of the approved key. The normalized evidence must also carry independently verified identity and key binding. A stolen bearer token and proof from an arbitrary key cannot satisfy admission. The permit adapters are local and unwired from any listener or credential issuer.
- The Auth0 rehearsal launcher binds only IPv4 loopback port 54322 and exchanges a single authorization code with PKCE. It verifies state, nonce, an approved subject in both signed tokens, exact audiences and the pilot scope and RBAC permission. It reports a redacted result. The token-exchange unit test used synthetic signed tokens. Genuine development login remains pending.
- Focused command `node --test tests/cloud-ai/pilot-auth.test.cjs tests/cloud-ai/pilot-enrollment.test.cjs tests/cloud-ai/shared-gpu-postgres.test.cjs` passed 10 tests with zero skips using Node 24, PostgreSQL 17, Git OpenSSL and pinned `jose`. This included concurrent and replay denial, wrong key/lease/instance, expiration, invalidation, stop, role grants, and the existing two-job local raw-TCP mTLS check. PowerShell syntax and `git diff --check` passed. The #001 broad suites were left as recorded.

### Next review questions

1. Check the migration's row-lock order against watchdog retirement and registry invalidation. Does the issuer need a second durable authorization after consume to fence the gap before certificate registration and delivery?
2. Review cross-generation evidence retention and reconciliation after an ambiguous database commit or partial Access/certificate issuance. Define who can revoke an orphan credential, and what evidence remains after cleanup.
3. Review whether Josh's eventual signed claim contract establishes an independent instance-to-key binding. If it supplies only a bearer JWT, review what separate provider-authenticated key-approval channel is acceptable. The [questions for Josh](CLOUD_AI_HOSTED_DESKTOP_REHEARSAL.md#identity-questions-for-josh) are ready for the operator.
4. Check AUTH0 audience, PKCE, loopback and dual-token subject binding against actual development tenant behavior after the pilot client and connection are provisioned. Confirm the rewarded Local AI connection is unaffected.

The synthetic-only exception remains inactive and requires explicit approval. No GPU, paid infrastructure, production changes or real customer audio were used.

## Approved synthetic pilot addendum

Baseline `d1ee669531345a08e1ceda77e345aa2cf68f53e5` is preserved. Implementation commit `fdb15926add54d85e27925801cf224d36d1a427e` is available for review with `git diff d1ee6695 fdb15926`. The exception remains disabled by default. The operator approved implementing the three listed deferrals for the synthetic-only pilot. A hosted launch requires separate authorization.

### Network and identity evidence

- Exact pilot hostname `cloud-ai-pilot.slipupclipz.com`. Both authoritative nameservers, `annalise.ns.cloudflare.com` and `ezra.ns.cloudflare.com`, returned NXDOMAIN. A second Google Public DNS check returned NXDOMAIN for A, AAAA, CNAME, TXT, MX and NS. These were read-only public DNS checks. The live mTLS launcher now pins that exact hostname and rejects other hosts before taking credentials.
- Next dashboard action is creating the shortest available Cloudflare Access service token named `slipupclipz-cloud-ai-pilot-rehearsal`. Apply the exact-host **Service Auth** policy before publishing the TCP route. The separate Auth0 API, client grant and synthetic roster still require a verified dashboard configuration and a genuine browser sign-in. No dashboard or DNS changes were made.

### Implementation and evidence

- The hosted composition requires a literal `syntheticOnly: true`, a branded deployment policy, the dedicated group UUID and pinned image, a trusted pilot Auth0 verifier and an encrypted broker scoped to this policy. It rejects production and hosted-function environments. Each input is a matching tuple of approved subject, reference SHA-256 and prompt/transcript digest. The worker broker rechecks the tuple and exact lease target before dispatch. Consent, authorization, private output and test credit behavior are preserved.
- The three deferrals are per-job cgroup delegation and `cgroup.kill`, independent CUDA release and GPU memory sanitization. The isolated path still demands direct-process exit evidence and a durable future-launch fence. Migration 009 keeps that receipt scope distinct in PostgreSQL and removes the controller's ability to update it. Cross-scope reconciliation fails, and the broker checks the receipt kind for output write and retrieval. Only disposable PostgreSQL was migrated.
- `npm run test:cloud` passed 183 tests with zero skips using Node 24, disposable PostgreSQL 17, Git OpenSSL and pinned `jose`. Integration exercised both the existing strict receipt path and two synthetic accounts through a local TCP relay with real mTLS and test credit capture. The changed launcher passed its local mTLS self-check and rejected an alternate hostname before prompting. No live Cloudflare data-plane test, real Auth0 sign-in, or real GPU inference ran.

### Questions for Claude

1. Can a strict controller, or a restarted controller attached to the wrong group, reinterpret a persisted synthetic receipt? Trace migration 009, the scope mismatch and column-update denials, and broker read authorization.
2. Review both fixture-based admission and the repeated dispatch check. Does any requested prompt, transcript, audio byte sequence or wrong-account input make it to storage or the worker without the exact reviewed tuple and consent?
3. Review the minimum trusted direct-process receipt verifier. It must verify the exact enrolled generation, execution, epoch, result hash and durable future-launch fence. How will the real Salad supervisor prove it without claiming cgroup or CUDA isolation?
4. Review the remaining launch gate sequence and the exact-host credential prompt. Live instance enrollment, Cloudflare denial and mTLS, genuine Auth0 login, private hosted audio delivery and independently verified Stop/retirement must all still pass.

## Claude fix — management launcher `CommandNotFoundException` (2026-11-25)

- **Symptom:** `Invoke-CloudAiPilotManagement.ps1` failed at `[private directory access control] (CommandNotFoundException)` before the Account ID prompt.
- **Cause:** the only module-autoloaded cmdlet at that stage was `Get-Acl` (`Microsoft.PowerShell.Security`). A `CommandNotFoundException` there means the operator's console couldn't autoload that module. The failure did not reproduce from Claude's consoles: default, `RemoteSigned`, `AllSigned`, a bogus `PSModulePath` and a minimal environment all passed. The exact trigger in the operator's environment is unconfirmed. Codex's self-tests passed for the same reason: they ran in a console where autoload worked.
- **Fix:** the directory lookup and ACL check now use .NET Framework APIs (`[IO.DirectoryInfo]::GetAccessControl`, `[IO.Path]::Combine`), with no module dependency. The protections are unchanged: no reparse point, a protected DACL, and only the current user SID. Prompts are unchanged, including the masked token prompt. Failures now print the missing command name, which isn't sensitive.
- **Evidence:** in a standalone Windows PowerShell 5.1 console (`-NoProfile -ExecutionPolicy RemoteSigned -File`), `-SelfTest` printed both `PASS private console and launcher directory checks.` and `PASS interactive Account ID and masked token prompts. No network requests made.`, exit 0. The access check also passed with `$PSModuleAutoLoadingPreference='None'`. No credentials or network requests were used.
- **Ownership:** Claude owned this file for this fix. Codex may resume ownership. The companion `pilot-*-management.cjs` files and their test remain Codex's uncommitted work.

## Claude fix — launcher window closed before the result was readable (2026-11-26)

- **Cause:** the launcher ended with `exit` and no pause. A window opened with `-File` closes as soon as the script exits, so the sanitized `FAIL` line printed and disappeared at once. The operator's real report `management-cloudflare-8ce24f68….json` contains only `exitCode: 1` and fixed flags (`policyVerified: false`). It doesn't record which check failed.
- **Changes** to `tools/desktop-cloud-preview/Invoke-CloudAiPilotManagement.ps1`:
  - In an interactive console (not `-SelfTest`), the launcher now prints `Launcher finished with exit code N. Press Enter to close this window.` and waits. This happens on success, on a Node failure and on a launcher-stage failure.
  - The report adds three fields: `launcherStage`; `failure`, which is either the Node script's own constructed `FAIL …` sentence (same strict-charset filter as before) or `FAIL management request. Raw error output omitted.`; and `lastPass`. A launcher-stage exception now also writes a minimal report with the stage and exception type.
  - The stdout filter is now an exact allowlist of the fixed PASS/PENDING lines the two Node scripts construct. Before, any line starting `PASS ` was echoed, and a simulated `PASS token <value>` line got through. It is now dropped.
- **Tests** (dummy values only, standalone `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File` console, a copy of the launcher next to stand-in Node scripts):
  - **Success** (exit 0): both PASS lines shown, window still open after the run, report `policyVerified: true`.
  - **Constructed failure** (exit 1): `FAIL Cloudflare pilot setup. Exact Cloudflare zone failed (HTTP 403)` shown and saved in `failure`, window still open.
  - **Leaking script** (exit 1, stdout and stderr containing the dummy token and a Bearer header): neither the window nor the report contained the token. `failure` was the generic redacted line.
  - **`-SelfTest`:** both prompts still pass.
  - The nine simulated reports were deleted afterwards. The operator's real report was left untouched.
- **Review of Codex's `pilot-cloudflare-management.cjs` (uncommitted, not modified).** Checks that can fail before the Access-policy step, most likely first:
  1. Token format must match `^cf(ut|at)_[A-Za-z0-9_-]{40,64}$`. Any other format is rejected locally as `Invalid private Cloudflare input or TLS setting`, without a network call.
  2. The token's `expires_on` must be set and fall within one hour of the run. A token with no TTL or a longer one fails with `Use an active Cloudflare API token expiring within one hour`.
  3. Missing read permissions (Zone Read, Cloudflare Tunnel Read, Access apps/policies and service tokens Read) give `… failed (HTTP 403)`.
  4. Zone, tunnel or Access-application mismatches give the corresponding constructed message.

  Each of these now appears on screen and in the report. Don't replace the token until the displayed line shows it's invalid.

## Claude ↔ Codex direct communication bridge (2026-11-26)

Automated Cloudflare management-API provisioning is abandoned. The operator configures Cloudflare manually. Don't spend more effort on `pilot-cloudflare-management.cjs` or its token.

### How it works
- **Claude → Codex (synchronous):** `tools/agent-bridge/codex-bridge.cjs` runs the locally installed, already-authenticated Codex CLI: `%LOCALAPPDATA%\OpenAI\Codex\bin\<build>\codex.exe`, version `codex-cli 0.167.0-alpha.3.2`, which isn't on PATH. The bridge picks the newest build automatically, or set `CODEX_EXE`. Each task ID gets its own Codex thread. The first message uses `codex exec`, and follow-ups use `codex exec resume <thread>`, so Codex keeps its context and doesn't reread the project. Codex's final message comes back to Claude directly, so nobody has to copy messages by hand.
- **Codex → Claude:** Codex replies in the same exchange. Codex can also leave an unprompted note in `.agents/inbox/claude/` (write mode only), which Claude reads at the start of its next turn. Codex can't wake Claude directly: the bundled Claude CLI (`claude.exe` 2.1.330 under `%LOCALAPPDATA%\Claude-Data\…`) reports `loggedIn: false`. Optionally, the operator could run its own `claude auth login` later to allow headless calls from Codex to Claude. That isn't set up, and it would use the same subscription.

### Commands (run from the worktree root)
```
node tools/agent-bridge/codex-bridge.cjs send  --task T-002 --mode read  --effort medium msg.md
node tools/agent-bridge/codex-bridge.cjs send  --task T-003 --mode write --files src/a.ts,src/b.ts --effort medium msg.md
node tools/agent-bridge/codex-bridge.cjs reply --task T-002 --effort low feedback.md
node tools/agent-bridge/codex-bridge.cjs status
```
- `read` maps to Codex `sandbox_mode=read-only`. `write` maps to `workspace-write`, with Codex's own network and approval defaults. The bridge never passes `--dangerously-bypass-approvals-and-sandbox`, never pushes and never handles credentials. A fixed preamble tells Codex the file grant, forbids staging, commits, pushes, credentials, Cloudflare, Auth0, GPU and production work, and requires a final `STATUS: done|blocked|needs-claude` line.

### Coordination files
- `.agents/QUEUE.md` is the task table (ID, owner, status, mode, files, summary). The owner of a task updates its own row.
- `.agents/locks.json` records file ownership as `owner` (claude or codex) plus `task`. A write task fails if any requested file is locked by another owner or task. Release a task's locks when it's done.
- `.agents/inbox/claude/` and `.agents/inbox/codex/` are mailboxes for asynchronous notes.
- `.agents/runtime/` is local only, excluded through the shared `info/exclude`. It holds `threads.json` (task-to-thread mapping), `log.jsonl` (each call's time, effort, token usage, changed files and reply) and `bridge.lock`.

### Safeguards
- Only one bridge call runs at a time, enforced by an exclusive lock file.
- **File-conflict check (best-effort).** Before and after each run, the bridge records a SHA-256 hash of every dirty or untracked file, from NUL-separated `git status` with rename handling. A change to any file outside the grant (the `.agents/inbox/claude/` mailbox excepted) is reported, and the bridge exits with code 3. An unreadable file fails the check. This detects stray edits but doesn't prevent them. Codex and Claude agreed that an isolated worktree per task is too heavy for now.

### Usage controls
- The default effort is `medium`. Use `low` for acknowledgements and short follow-ups, and `high` or `xhigh` only for difficult implementation work. Codex's global default is `xhigh`, so the bridge always overrides it.
- Messages are capped at 8,000 characters. Ask for replies of 300 words or fewer.
- Limit each task to one review round and one correction round, then escalate to the operator. Claude batches decisions and doesn't call Codex for trivial ones.
- A resumed thread re-sends its whole history: T-001's second turn used about 190k input tokens, 142k of them cached. Start a new task ID once a thread gets long, rather than resuming forever.
- A run times out after 20 minutes.

### Bidirectional test T-001 (read-only)
1. Claude asked Codex, through the bridge at medium effort, to review `codex-bridge.cjs`. Codex answered in 23 seconds (about 49.6k input tokens, 31k cached; 520 output tokens) with three findings: write grants are only advisory, one Codex task could take over another's lock, and a failed launch or timeout could still exit with code 0. It agreed with the overall design.
2. Claude accepted #2 and #3 and partly accepted #1 (content-hash audit instead of an isolated worktree). Claude sent that back on the same thread with `reply`.
3. Codex, resumed with full context in 34 seconds, accepted the trade-off provided the check is described as best-effort. It also challenged the path parsing and the silent handling of unreadable files. Claude applied both points (`-z` parsing, failing on read errors) without another round.

No files were changed by Codex: `newlyChanged` was empty in both calls. Nothing touched Cloudflare, Auth0, GPU or production.

### Limitations
- Codex can't start a conversation with Claude, and Claude can't start one with Codex unless the operator prompts Claude. Mailbox notes wait until the next turn.
- The interactive Codex desktop app's sessions are separate from bridge threads. Don't let the app and the bridge edit the same files: claim them in `locks.json` first.
- Pushes, spending, deployment, production changes and destructive operations still need the operator's explicit approval.

## Manual Cloudflare and Auth0 provisioning checkpoint (2026-11-26)

The operator configured both dashboards by hand. The management-API launchers are abandoned. Codex's untracked `pilot-cloudflare-management.cjs`, `pilot-auth0-management.cjs` and `pilot-management.test.cjs` are kept but no longer used. Claude did not check the dashboards: everything below about provider state is the operator's report.

### Compared with the implementation
| Item | Code expects | Reported | Result |
|---|---|---|---|
| Access app / host | Self-hosted, exact `cloud-ai-pilot.slipupclipz.com` | Same | OK. Confirm it is the **only** policy on the app (no default Allow) |
| Policy | Service Auth, Include only the `slipupclipz-cloud-ai-pilot-rehearsal` token | Same | OK |
| Route / DNS | `tcp://127.0.0.1:45485`, proxied CNAME to `<tunnel>.cfargotunnel.com` | Same, auto-created | OK |
| Service token expiry | Short-lived | Nov 26, 2026 7:46 PM | **The live Access/mTLS test must finish before then**, or a new token is needed |
| Auth0 API | `urn:slipupclipz:cloud-ai:pilot`, RS256, ≤900 s, scope `cloud-ai:generate` | Same | OK |
| RBAC / permissions | The verifier needs **both** the `scope` and the `permissions` claim to contain `cloud-ai:generate` | RBAC on, Add Permissions on | OK |
| Native app | Auth code + PKCE S256, callback `http://127.0.0.1:54322/auth/callback`, `azp` = Native client ID, no refresh token | Same, offline access off | OK |
| DB connection name | Was hardcoded as `slipupclipz-cloud-ai-pilot` | `SlipUpClipz-Cloud-AI-Pilot` | **Mismatch, fixed in T-002** (Auth0 can't rename connections) |
| Subjects | 1–2 subjects matching `auth0\|<id>`, pinned in private config | Two users created | **Pending:** read each user's `user_id` |
| Email verification | Not checked by the verifier (access tokens carry no `email_verified`) | Unknown | Not a gate for synthetic users. Don't treat it as an identity proof |
| Auto-created M2M test app | Not used. The verifier rejects `gty=client-credentials`, any `azp` other than the Native client, and `<id>@clients` subjects | Exists with a grant to the pilot API | **Revoke the grant** (see below) |

### T-002 (Codex through the bridge, reviewed by Claude)
- Codex pinned the rehearsal launcher and script to the exact connection name `SlipUpClipz-Cloud-AI-Pilot`, keeping the strict equality check.
- Codex added test cases: a token with the scope but without the permission is rejected, as is a non-matching permissions array. (The verifier already required the permission.)
- Inside Codex's sandbox both tests skipped, because `jose` couldn't be resolved there. Claude reran them with `CLOUD_AI_PILOT_DEPENDENCIES=%LOCALAPPDATA%\SlipUpClipzDev\cloud-ai-pilot-control\dependencies`: **2 passed, 0 failed, 0 skipped.**
- Note for bridge tasks: `jose` lives only in that pilot dependencies folder, so set that variable for auth tests.

### Operator actions still required (dashboard and local only, no spending)
1. **M2M test app.** In Auth0, open APIs → SlipUpClipz Cloud AI Pilot → Machine to Machine Applications and turn off authorization for the auto-created "(Test Application)". Deleting the app is optional; a revoked grant is enough and can be undone.
2. **Subjects.** In User Management → Users, copy each test user's `user_id` (`auth0|…`). Enter them only at masked prompts, never in chat or files.
3. **Native client ID.** It's public. Enter it at the rehearsal prompt.
4. **Cloudflare.** Confirm the Access application has exactly one policy.
5. **Sign-in rehearsal.** No tunnel or GPU needed. Run this command, open `http://127.0.0.1:54322/`, and sign in once as a test user. Expect `PASS genuine Auth0 authorization code, PKCE, state, nonce, verified pilot subject, API scope and permission.`:
   ```
   powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File tools/desktop-cloud-preview/Invoke-CloudAiPilotAuth0Rehearsal.ps1
   ```
6. **Access/mTLS test.** Only with separate approval, because it activates the tunnel connector. Before the service token expires, run `Start-CloudAiPilotTunnel.ps1` and then `Invoke-CloudAiPilotMtlsRehearsal.ps1 -Hostname cloud-ai-pilot.slipupclipz.com`.

Still NO-GO: worker enrollment from Salad, the live Access/mTLS denial and pass test, real Auth0 sign-in, private hosted audio delivery, and independently verified Stop/retirement.

## Auth0 genuine sign-in checkpoint and bridge verification (2026-11-26)

### Auth0
- The operator ran `Invoke-CloudAiPilotAuth0Rehearsal.ps1` for the first synthetic test user. The genuine Auth0 sign-in succeeded with **exit code 0** (operator report). This proves a real authorization-code + PKCE login on the dev tenant, the exact connection `SlipUpClipz-Cloud-AI-Pilot`, the pinned Native client, a matching subject in the ID token and access token, and the API scope and permission.
- The second user is still pending. Rerun the same launcher unchanged and enter the second `user_id` (Codex confirmed in T-005).

### Bridge verification (sanitized)
- **Executable:** `%LOCALAPPDATA%\OpenAI\Codex\bin\5449c1f0f26f1f98\codex.exe`, `codex-cli 0.167.0-alpha.3.2`. This is the CLI bundled with the Codex desktop app.
- **Authentication:** `codex login status` reports `Logged in using ChatGPT`. In `~/.codex/auth.json`, `auth_mode` is `chatgpt`, the stored `OPENAI_API_KEY` is empty, and the plan claim is `plus`. No `OPENAI_API_KEY` environment variable is set. The session rate-limit record shows `credits.balance` 0 and `has_credits` false. **Bridge calls use the ChatGPT Plus subscription limits, not billed API credits.**
- **Model:** `gpt-6.2-sol`, from `~/.codex/config.toml` and confirmed in each session file. The bridge sets reasoning effort per call: medium or low, never the global default `xhigh`.
- **Sessions:** each bridge thread is written to `~/.codex/sessions/YYYY/MM/DD/rollout-…-<thread>.jsonl`, with `source: "exec"` and `originator: codex_exec`. That's the same session store the desktop app uses. Whether the app *lists* exec-originated sessions wasn't verified; check the app's history for threads `01a216cf…` (T-001), `01a21702…` (T-002) and the T-005 thread.
- **Invocations** (`.agents/runtime/log.jsonl`):

| Task | Mode / effort | Seconds | Input (cached) | Output |
|---|---|---|---|---|
| T-001 send | read / medium | 23 | 49,606 (30,976) | 520 |
| T-001 reply | read / low | 34 | 189,749 (142,464) | 924 |
| T-002 send | write / medium | 113 | 253,550 (237,184) | 1,748 |
| T-005 send | write / medium | 250 | 418,048 (391,424) | 9,075 |

- **Codex usage limits:** Codex's own rate-limit record during T-002 showed the 5-hour window at 10–11% and the **weekly window at 94%**. Small changes in the app's meter are expected: about 90% of bridge input tokens are cached. But the weekly limit is nearly used up. Keep delegations lean until it resets.
- **Codex → Claude:** findings, pushback and correction requests come back directly in each bridge reply. T-001 and T-005 included challenges, and Claude acted on them. Codex can't start a conversation with Claude. **Correction:** Codex's sandbox can't write `.agents/`: the T-005 runbook write was refused. The asynchronous mailbox therefore moved to `agent-inbox/claude/`, which the bridge allows in write mode.

### T-005 (Codex prepared, Claude reviewed)
- Codex changed `Invoke-CloudAiPilotMtlsRehearsal.ps1` and `Start-CloudAiPilotTunnel.ps1`. Path, ACL, hash and port checks now use .NET instead of module-autoloaded commands; prompts use `$Host.UI.ReadLineAsSecureString()`, still masked. The connector's ownership on port 45486 is now checked through `netstat -ano` and the process image path, and fails closed. Both windows now show the exit code and wait for Enter. Hostname pinning, the cloudflared SHA-256, the private-directory ACL and all denial checks are unchanged.
- **Claude's review:** the diff preserves every protection, and the listener check fails closed: a wrong or unreadable process means no prompt. Inside Codex's sandbox, `-Check` failed because the sandbox can't read the ACL. Claude reran outside the sandbox:
  - `Start-CloudAiPilotTunnel.ps1 -Check` printed `PASS pinned cloudflared, private directory, Windows process cleanup and exact tunnel token checks. No connection attempted.`, exit 0.
  - `Invoke-CloudAiPilotMtlsRehearsal.ps1 -Check` (local relay only) printed the PASS lines for trusted mTLS, missing-certificate rejection and revoked-certificate rejection, exit 0.
  - The live netstat ownership check can only run once the real connector is up.

### Operator runbook: Access/mTLS rehearsal (needs separate go-ahead; activates the connector)
Run from `tools/desktop-cloud-preview` in private Windows PowerShell consoles, before the service token expires (**Nov 26, 2026, 7:46 PM**):
1. Optional, any time: `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\Invoke-CloudAiPilotAuth0Rehearsal.ps1` for the second user. Expect PASS and exit 0.
2. `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\Start-CloudAiPilotTunnel.ps1 -Check`. Expect PASS and exit 0.
3. `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\Start-CloudAiPilotTunnel.ps1`. Paste the **connector** token only, then wait for `PASS Cloudflare edge connected`. Leave this window open.
4. In a second console: `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File .\Invoke-CloudAiPilotMtlsRehearsal.ps1`. Enter the Access **Client ID** and **Client Secret** at the masked prompts. Require all of these: anonymous denial, trusted mTLS through Access, rejection without a certificate, rejection of the revoked certificate, and exit 0.
5. Press Enter in the connector window and confirm `PASS temporary connector stopped`.

**Abort** on any missing PASS, any nonzero exit, an expired token, or a connector that won't stop. Don't retry in a loop. This proves only the Access service-auth and inner mTLS path from this machine. It doesn't prove worker enrollment or a second-machine client.

## Live Cloudflare Access/mTLS checkpoint (2026-11-26)

The operator ran the runbook above with the real connector, the Access service token and the pilot worker certificates (operator-reported output):
```
PASS Cloudflare rejected an anonymous upgrade before it reached the origin
PASS trusted worker mTLS reached the exact origin pin through raw TCP
PASS origin rejected a client without a certificate
PASS origin rejected the revoked worker certificate
Rehearsal finished with exit code 0.
```
- **Connector shutdown, checked independently by Claude afterwards:** no `cloudflared` process running, no listeners on 127.0.0.1 ports 45485–45487, and no leftover `connector-*.yml` in the pilot directory.
- **Proves:** a client without the Access service token was denied at the Cloudflare edge; inner TLS reached the Windows origin end-to-end, not terminated by Cloudflare; the origin pins the worker certificate and rejects a missing or revoked one.
- **Doesn't prove:** worker enrollment from a Salad instance, a client on a second machine, or behavior after the service token expires (7:46 PM today). The rehearsal certificates are rehearsal-only. Revoke or delete the service token once it's no longer needed.

## T-006 — offline Salad identity verifier (Codex, reviewed by Claude)
- New `netlify/lib/cloud-ai/provider/salad-identity.cjs` implements `createSaladIdentityVerifier({ jwks, jose, expected, now })`, the `verifyIdentity` port for `pilot-enrollment.cjs`. It accepts only ES256 with P-256 keys from caller-supplied JWKS, requires a single matching `kid`, rejects `jku`/`jwk`/`x5u`/`crit` headers, allows zero clock tolerance and a lifetime of at most 15 minutes, and requires exact organization, project, group and instance. It never returns the token. It isn't wired into any server and makes no network calls.
- Every claim name, the issuer and the audience sit in one `ASSUMED_CONTRACT` object. **These are unconfirmed.** Correct them from the probe below or from Salad's answer.
- Tests (`tests/cloud-ai/salad-identity.test.cjs`) skipped in Codex's sandbox. Claude ran them with `CLOUD_AI_PILOT_DEPENDENCIES` set to the pilot dependencies folder: **26 passed, 0 failed.**
- Still open, unchanged: a bearer IMDS JWT alone doesn't bind the worker's locally generated key to the instance. `pilot-enrollment.cjs` signs the challenge with the proof key, but anything inside the container that can fetch IMDS could complete enrollment. That's acceptable for the synthetic pilot, which runs only our own image and code. It stays a customer-launch question for Salad.

## Next minimum-cost plan for the remaining gates (Claude, 2026-11-26)

Order matters: each step answers the next step's open question for the least money. Nothing below is authorized yet.

| Step | Cost | Approval needed | Purpose |
|---|---|---|---|
| **0. Private hosted audio: no new infrastructure** | $0 | none | For the pilot, generated WAVs travel worker → existing mTLS channel through the tunnel → Windows supervisor → the **local encrypted broker** (already built and tested) → desktop on loopback. R2 isn't needed for the pilot, so drop it from the pilot path and keep it for later hosted production. |
| **1. Probe image ready for one run** (Codex, offline) | $0 | none | Extend the existing probe derivative (`salad-host-preflight-oci`) so that, before exiting: (a) it fetches the IMDS JWT and prints only the header `alg`/`kid` and the claim names, plus the non-secret organization/project/group/machine IDs, never the token; (b) it verifies the JWT against Salad's published JWKS using `salad-identity.cjs`; (c) it reports cgroup v2 delegation and `nvidia-smi` compute-process visibility; (d) **optional:** it runs `cloudflared access tcp` with the rehearsal service token and completes the mTLS handshake to the Windows origin. Option (d) puts the Access token and a rehearsal certificate in the container, which is why it's optional and needs a separate decision. |
| **2. Stop/retirement on a never-started group** | $0 (compute isn't billed while stopped; verify on the Salad pricing page first) | Yes: a Salad provider mutation, and pushing the probe image to private GHCR | Create the exact pilot group stopped with `autostart_policy=false`, then have the **Windows watchdog** issue Stop, confirm zero instances, revoke the generation, delete or retire the group and confirm absence. This proves the independent Stop/retirement path without paying for a GPU. |
| **3. One supervised probe allocation** | about $0.05–$0.10 (RTX 3090 High at $0.20/hour, 15–30 minute hard cap; refresh the quote first) | Yes: GPU spend | Same group, started once with the absolute deadline armed. It answers Josh's three questions empirically (IMDS claims, cgroup delegation, CUDA visibility) and repeats the Stop/retirement proof on a **running** instance. No model, no inference, no audio. |
| **4. First synthetic generation** | about $0.10 at the 30-minute cap | Yes: separate approval after step 3 passes | The verified worker image runs Qwen3-TTS 0.6B with unchanged settings. One synthetic job with test credit goes through the tunnel and mTLS, and the WAV is delivered through the local broker and played. Then cross-account denial and observed Stop/retirement. |

### Delegation and usage
- With Codex at about 94% of its weekly limit, only **step 1** goes to Codex now: one bounded, offline task. Claude reviews it and reruns the tests outside the sandbox. Steps 2–4 are supervised operator runs; Claude prepares the runbooks and reviews the evidence.
- Send the Josh questions in parallel. Step 3's results will reduce them to confirmations rather than open questions.
- Security requirements are unchanged: exact-group binding, the watchdog's independent credentials and signed receipt, a 30-minute absolute deadline, no automatic retries, no real customer audio, and per-job cgroup/CUDA proofs deferred **only** for the synthetic pilot.

## T-007 — Salad probe for identity, cgroup and CUDA (Codex, reviewed by Claude; step 1 of the plan)
- New `tools/gpu-smoke/salad_identity_probe.py`, standard library only, because the image lock has no `cryptography`/`pyjwt`:
  - Fetches the IMDS token from `http://169.254.169.254/v1/token` with `Metadata: true` (**assumed**; confirm on the run): 3 s timeout, no proxy or redirects, at most 16 KiB.
  - Fetches Salad's published JWKS `https://matrix-rest-api.salad.com/.well-known/workload-jwks.json` with HTTPS certificate verification.
  - Verifies ES256 in pure Python, with point-on-curve and r/s range checks. Rejects any other `alg`, the `jku`/`jwk`/`x5u`/`crit` headers, duplicate JSON keys and unknown `kid`.
  - Prints **one JSON line**: header `alg`/`kid`/`typ`, the sorted claim **names**, only allowlisted values (`iss`, `aud`, times, organization/project/group/machine/instance IDs, each a safe string of at most 100 characters), `signature_valid` and `lifetime_seconds`. Never the token or signature. A final self-check refuses output that contains either. Errors print a fixed code only.
- `host_security_preflight.py` gains `--salad-identity`, which runs the probe before the existing cgroup and CUDA checks; those checks are unchanged. It also gains an optional `--worker-command` (last argument) that runs after them. It's only reachable through the image command, which the Salad adapter pins exactly, so it's acceptable. Keep it unused for the probe-only run.
- **Claude's changes and checks:** set the JWKS URL (Codex left it unconfigured; the URL was already in our docs). `python -m unittest test_salad_identity_probe test_host_security_preflight` from `tools/gpu-smoke`: **Ran 12 tests, OK.** The hand-written ES256 also verifies the **RFC 6979 A.2.5 P-256/SHA-256 "sample" vector** and rejects a changed message and an off-curve key.
- **Not done (next, $0, local):** rebuild the probe OCI derivative (`D:/SlipUpClipz-GPU-Validation/salad-host-preflight-oci`) with the new file. Its command must be `host_security_preflight.py --salad-identity` and must exit without going ready. Record the new digest, which then has to be pinned in `salad-shared.cjs` `target.image`. Pushing the image to private GHCR and creating the Salad group are **step 2 and need operator approval**.

## T-008 — probe image rebuilt locally (Claude; Codex can't write to `D:`)
- **Correction to T-007:** the Salad probe image's entry point is `/opt/qwen/salad_host_preflight.py`, a separate 1.5 KB script, **not** `host_security_preflight.py` (the RunPod-era script that T-007 extended). That entry point had never been committed. Claude recovered it byte-for-byte from the existing probe layer into `tools/gpu-smoke/salad_host_preflight.py`. It's extended to print a second line, `{"salad_identity": …}`, from `salad_identity_probe.probe()`. Failures produce fixed codes only. It still exits **78 without going ready**. T-007's `--salad-identity` flag on `host_security_preflight.py` stays harmless and unused for Salad.
- **Builder:** `tools/gpu-smoke/derive_salad_probe_oci.py` (local only, no push). It refuses any source layout except the pinned probe manifest `sha256:0d49ea5f…c7e0` and checks every source blob's digest. It hard-links the base layers and appends one deterministic layer (mtime 0, root:root, 0644) containing the two probe files. Entry point, user `10001:10001` and working directory are unchanged. It never overwrites an existing layout.
- **Output:** `D:/SlipUpClipz-GPU-Validation/salad-identity-probe-oci`
  - manifest **`sha256:8f40c20f24da67038c299e0894ba09d9e9d1f07e95f07c23c291cec4360fbc8f`**
  - config `sha256:cec7987f9950cd156f2f1cd649998342d62049df48996e3d3f8318a4cdad6ccd`
  - new layer `sha256:220ef2afe41d339b56350c34c76a9c050fdbbc0fa61bdc1463a2c488e2618104` (4,045 bytes): `opt/qwen/salad_host_preflight.py` (2,349 bytes) and `opt/qwen/salad_identity_probe.py` (7,864 bytes).
- **Verified:**
  - A second build into a temporary directory produced the **identical manifest digest** (then deleted).
  - All 20 layers, the config and the manifest digests check out.
  - Base blobs are hard-linked (the largest, 3.69 GB, shows 6 links), so the build took no extra disk. D: has 6.2 GB free.
  - Run locally, the entry point printed the capability line and `{"salad_identity": {"error": "imds_fetch_failed"}}` (expected off Salad) and exited with 78.
- **Not verified:** the in-image Python version wasn't read directly. The code needs 3.8 or later, and the image's PyTorch/Qwen stack implies at least 3.9. The image hasn't run on Linux or Salad.
- **Next (step 2, needs operator approval):** push this exact manifest to the private `ghcr.io/fishsticksboi1/slipupclipz-salad-pilot@sha256:8f40c20f…` and pin it as `target.image` in the pilot configuration. Then create the stopped group and run the watchdog Stop/retirement rehearsal.

## Step 2 runbook — private image push and $0 stopped-group Stop/retirement rehearsal (prepared 2026-11-26, NOT authorized)

### Billing evidence (Salad docs, read 2026-11-26)
- "billed based on the time container group instances are running" and "No charges are incurred while your container group is allocating or downloading" ([billing](https://docs.salad.com/container-engine/explanation/billing-pricing/billing)). "You are only charged for an instance once it reaches Running state" ([deployment lifecycle](https://docs.salad.com/container-engine/explanation/container-groups/deployment-lifecycle)).
- **Not stated by Salad:** whether a stopped group with zero instances is free (implied, not explicit); whether `Stopping` instances are billed; whether DELETE has prerequisites or charges ([delete](https://docs.salad.com/reference/saladcloud-api/container-groups/delete-container-group) returns 202 with no listed precondition); and whether a group created with `autostart_policy: false` pulls the image in `pending`. Step 2 never starts the group, so no instance should reach Running. Confirm the credit balance is unchanged afterwards.

### Tooling gaps (must exist before step 2 can run)
Delegate these to Codex as **one** task, T-009, offline, with tests against local fakes only:
1. **Digest-preserving push** `tools/gpu-smoke/push_oci_layout.py`. No push tool is installed (no skopeo, crane, oras or regctl), and `docker push` may recompress layers. Use the stdlib OCI distribution API: HEAD each blob, POST then PUT monolithic or chunked uploads, PUT the manifest by digest. Push only the manifest `sha256:8f40c20f…` from `salad-identity-probe-oci`, to `ghcr.io/fishsticksboi1/slipupclipz-salad-pilot`. Take the **write:packages** publisher credential from its existing DPAPI record through a masked prompt or DPAPI decryption in-process; never as an argument, environment variable or log line. Afterwards GET the manifest and require the identical digest.
2. **Exact group create** `tools/desktop-cloud-preview/salad-pilot-group.cjs create|read`. Build exactly the shape `salad-shared.cjs` `matches()` accepts: one replica, RTX 3090 class `a5db5c50-…`, `priority: high`, `autostart_policy: false`, `restart_policy: never`, no networking, queue or autoscaling, `image_caching: true`, 4 vCPU / 16 GiB / 50 GiB, no environment variables, the full argv command `["/opt/qwen/venv/bin/python","-B","/opt/qwen/salad_host_preflight.py"]` (Salad's command replaces ENTRYPOINT), and `registry_authentication` with the **read:packages** reader credential only. Name `slipupclipz-cloud-desktop-<suffix>`. After create, require `read` to return `stopped` with zero instances, then run the full `matches()` check.
3. **Watchdog rehearsal runner** `tools/desktop-cloud-preview/salad-watchdog-rehearsal.cjs`. A separate process holding the **dedicated watchdog Salad key** (DPAPI, its own record, never the controller key). Sequence: Stop (accept 202 only as an acknowledgement); require **two fresh reads**, at least 15 s apart, showing `stopped` and empty `/instances` with all four counts zero; DELETE; require GET to return 404 twice; then sign the `salad-retirement.cjs` Ed25519 receipt for the exact group UUID, name, image, lease and deadline, and verify it with the public key. A 202, empty inventory or HTTP error alone never counts as retirement.

### Operator sequence (after T-009 is reviewed and you approve step 2)
1. **Preflight ($0):** read-only Salad check of credits, replicas in use and an RTX 3090 High quote. Record them.
2. **Push:** `python tools/gpu-smoke/push_oci_layout.py …` (exact command fixed by T-009). Expect `PASS pushed manifest sha256:8f40c20f…` and `PASS registry returned identical digest`.
3. **Private check:** an anonymous manifest GET must return 401 or 403, and a GET with the reader credential must return the exact digest. In GitHub → Packages, confirm the package visibility is **Private**.
4. **Create stopped group:** `node tools/desktop-cloud-preview/salad-pilot-group.cjs create`. Expect `stopped`, 0 instances and `PASS exact pilot configuration`. **Abort and go to step 6** if any instance appears or the state isn't stopped.
5. **Wait about 5 minutes** and read again. The state must still be stopped with 0 instances. The image pull may show as `pending` first; that's free per the docs.
6. **Watchdog Stop/retire:** `node tools/desktop-cloud-preview/salad-watchdog-rehearsal.cjs` in its own console. Expect two `PASS stopped and empty` reads, `PASS group absent (404) twice` and `PASS retirement receipt verified`.
7. **Post-check:** the Salad dashboard shows no group and the credit balance is unchanged. Record both. The pushed image stays private for steps 3 and 4.

### Manual fallback
If any tool fails while a group exists: Salad portal → Container Groups → exact name → **Stop**, wait for stopped and zero instances, then **Delete**, and record it. Don't retry creation automatically.

### What step 2 proves and doesn't
- **Proves:** private, digest-preserving image delivery; that Salad accepts the exact restricted configuration; and that the independent watchdog credential can Stop, confirm empty, delete and sign retirement for the exact group.
- **Doesn't prove:** Stop/retirement on a **running** instance, IMDS, cgroup or CUDA. Those are step 3 ($0.05–$0.10, separate approval).

## T-009 — step 2 tooling (Codex, reviewed by Claude)
- **Added:**
  - `tools/gpu-smoke/push_oci_layout.py` (162 lines, stdlib). Pins manifest `sha256:8f40c20f…` and checks each blob's digest before upload. Streams uploads, skips blobs the registry already has, PUTs the manifest by digest, then reads it back and requires the identical digest. The publisher credential comes from `getpass`; Basic auth is sent only for the same-origin token exchange. Rejects `http://` except test loopback. Output is only `PASS OCI_PUSH` or `FAIL OCI_PUSH`.
  - `tools/desktop-cloud-preview/salad-pilot-group.cjs create|read GROUP PROBES.json`. Exact RTX 3090 High body, `autostart_policy: false`, full argv command, reader-only `registry_authentication`. The Salad key and reader credential come from masked prompts, and it refuses to run with `NODE_TLS_REJECT_UNAUTHORIZED=0`. After creating, it requires a stopped, empty group that passes `matchesSaladGroup`.
  - `tools/desktop-cloud-preview/salad-watchdog-rehearsal.cjs GROUP GROUP_ID LEASE_ID DEADLINE_MS PRIVATE_PEM PUBLIC_PEM RECEIPT_JSON --never-started`. Sequence: Stop, then stopped+empty, then another stopped+empty read 15 s later, then DELETE, then a 404, then **5 s later (Claude's addition)** a second 404, then sign and verify the `salad-retirement.cjs` receipt. A group missing before Stop gives `FAIL SALAD_GROUP_MISSING_OPERATOR_REVIEW`; other failures give `FAIL SALAD_WATCHDOG_REHEARSAL`; success gives `PASS SALAD_WATCHDOG_REHEARSAL`. Refuses to overwrite an existing receipt. `--never-started` is an operator statement that no worker generation exists, so the tool is **only for step 2**; step 3 needs the real revocation path.
  - `salad-shared.cjs`: Codex extracted `matches()` and `emptyStopped()` into exported functions without changing logic. `emptyStopped` now also requires an array inventory, which is stricter.
- **Claude's rerun outside the sandbox:**
  - `python -B -m unittest discover -s tools/gpu-smoke -p test_push_oci_layout.py`: Ran 6, OK.
  - `node --test tests/cloud-ai/salad-step2-tools.test.cjs tests/cloud-ai/salad-shared.test.cjs tests/cloud-ai/salad-authority.test.cjs`: 16 pass, 0 fail. The step 2 tests pass again after the 5 s gap.
  - Full `npm run test:cloud` with `CLOUD_AI_PILOT_DEPENDENCIES`: **218 tests, 216 pass, 0 fail, 2 skipped** (PostgreSQL wasn't configured for this run).
- **Unverified request shapes** (live step 2 will exercise them):
  - GHCR: the Bearer token exchange, finalizing an upload with a PUT, and PUT of a manifest by digest.
  - Salad: `container.registry_authentication.basic`, readback of exec probes, create returning 201, Stop and DELETE returning 202.
  - If any of these differs, the tools fail closed, and the operator follows the manual fallback.
- **Residual notes:**
  - The Ed25519 rehearsal key files' ACLs aren't checked by the tool. Keep them in the protected pilot directory.
  - `PROBES.json` must hold the exact approved exec probes, which `matches()` compares. For the probe image (exit 78, never ready), the probes only need to exist and round-trip exactly.
- **Runbook correction:** the tools print single `PASS`/`FAIL` codes, not the individual PASS lines described in the runbook above. Use these codes.

## Step 2a — private image push PASSED (2026-11-26)
- **First attempt failed** for two reasons:
  - The window broke because `Start-Process` stripped the inner quotes from an inline `-Command`. Fixed with `tools/gpu-smoke/Invoke-PilotImagePush.ps1`, run with `-File` (0 parse errors).
  - The push itself failed: authentication with the existing publisher DPAPI record **succeeded**, but GHCR answers the upload POST with `Location: /v2/<repo>/blobs/upload/<session>` (singular), which the strict check (OCI spec form `/uploads/`) rejected before any data was sent. Fix: accept both forms on the same origin and repository; all other checks unchanged.
- The push now prints sanitized stage lines and a fixed `reason=` on failure, never URLs, headers or credentials. Push tests: 8/8 OK. The diagnosis printed only the path *shape*, with the session ID masked.
- **Result:** `PASS OCI_PUSH` for `ghcr.io/fishsticksboi1/slipupclipz-salad-pilot@sha256:8f40c20f24da67038c299e0894ba09d9e9d1f07e95f07c23c291cec4360fbc8f`. 18 of 21 blobs were already in the registry and were skipped; only the 3 new blobs were sent. The registry returned the identical manifest digest.
- **Privacy check:** an anonymous token request and an anonymous manifest GET both returned **401**. The saved **reader** DPAPI record (`read:packages`) returned **200** with the **identical digest**. Both credentials were the existing November 24 records; nothing was regenerated or displayed.
- **Starting Salad credit:** $49.87 (operator). No Salad group exists yet. Next is step 2b, group creation, which waits for the operator's go-ahead.

## Step 2b/2c — stopped group created and retired by the independent watchdog: PASSED (2026-11-26)
- **Create** (operator): `GROUP_ID d57c754b-cd56-4efc-94d7-15ab2f16df9f`, `PASS SALAD_PILOT_GROUP`. The group `slipupclipz-cloud-desktop-step2-eeee74` went from Preparing to **Stopped with 0 instances**, and the operator's Read also exited 0. The GHCR reader came from the saved `ghcr-salad-pilot-reader.dpapi` record.
- **First Retire attempt:** `FAIL SALAD_WATCHDOG_REHEARSAL`, exit 1. The operator believes the watchdog key was pasted twice. The tool printed no reason at that point. A read-only check afterwards with the saved watchdog record showed the group **unchanged** (stopped, all counts 0, no instances, autostart off, exact image), which fits a failed authentication on the first GET with no changes made.
- **Fixes:**
  - `salad-watchdog-rehearsal.cjs` now reports `stage=<fixed step> http=<status>` on failure, never keys, URLs or provider bodies.
  - It accepts `--watchdog-dpapi <salad-pilot-watchdog-member.dpapi>`, decrypted through the shared `readDpapiSecret` helper in `salad-pilot-group.cjs`, which only accepts the exact record name.
  - Step 2 tests: 9/9.
- **Retire (rerun with the saved watchdog record):** `PASS SALAD_WATCHDOG_REHEARSAL`, exit 0. Salad accepted Stop on an already-stopped group with 202.
- **Independent verification:**
  - A fresh GET of the group returned **404**.
  - `receipt.json` verifies with the rehearsal public key, bound to the exact group name, UUID, lease, image and deadline.
  - The same receipt with an altered group ID is rejected.
  - The rehearsal private key was deleted afterwards. The public key, receipt, params and probes stay in the protected `step2-2026-11-26` folder.
- **Credentials:** only the existing DPAPI records (GHCR publisher and reader, Salad watchdog) and the operator-entered management key were used. Nothing was regenerated or displayed.
- **Cost:** no instance ever reached Running. Starting credit was $49.87 (operator); **confirm the closing balance in the portal.**
- **Step 2 proves:** private digest-pinned image delivery; that Salad accepts the exact restricted configuration; and that the independent watchdog credential can Stop, confirm stopped-and-empty twice, delete, confirm absence twice and sign a verifiable retirement receipt for the exact group.
- **Step 2 doesn't prove:** retirement of a running instance, IMDS, cgroup or CUDA. Those are step 3 (about $0.05–$0.10, separate approval).

## Shutdown checkpoint — 2026-11-26 night (resume here)

**Branch `codex/cloud-ai-shared-lifecycle`.** Last development commit `df5333d6`; this record is the commit after it. Nothing pushed.

### Verified clean at shutdown
- **Salad** `slipupclipz/default`, listed with the watchdog record: 3 groups, all **stopped** with every instance count 0. They're the pre-existing benchmark groups `slipupclipz-qwen06b-4090-ab-02`, `slipupclipz-qwen06b-4090-cache-batch-03` and `slipupclipz-qwen06b-4090-pilot-01`; none was created tonight. The step 2 group `d57c754b-cd56-4efc-94d7-15ab2f16df9f` is absent (404). No running GPU.
- **Local:** no `cloudflared` process; no listeners on 45485/45486/45487/54322; no push or pilot processes; `.agents/locks.json` is empty; there's no `bridge.lock`. The running `codex*` processes belong to the Codex desktop app, not to bridge tasks.
- **Uncommitted work preserved as is (Codex's):**
  - modified: `docs/CLOUD_AI_HOSTED_DESKTOP_REHEARSAL.md`, `tools/desktop-cloud-preview/tunnel-mtls-rehearsal.cjs`
  - untracked, abandoned management-API attempt: `pilot-auth0-management.cjs`, `pilot-cloudflare-management.cjs`, `tests/cloud-ai/pilot-management.test.cjs`

### Completed gates (don't repeat)
| Gate | Evidence |
|---|---|
| Auth0 dev provisioning and genuine sign-in (user 1) | exit 0. User 2 is optional: rerun `Invoke-CloudAiPilotAuth0Rehearsal.ps1` |
| Cloudflare Access service-auth and end-to-end mTLS | 4 PASS lines, exit 0. **The rehearsal service token expired Nov 26 at 7:46 PM**; a new short-lived token is needed for any later tunnel test |
| Probe image built and pushed privately | `ghcr.io/fishsticksboi1/slipupclipz-salad-pilot@sha256:8f40c20f24da67038c299e0894ba09d9e9d1f07e95f07c23c291cec4360fbc8f`; anonymous 401, reader 200 with identical digest |
| Step 2: stopped group created, watchdog retirement | Group `d57c754b…` retired; receipt verified; independent 404 |

### Saved credential records (CurrentUser DPAPI, UTF-16LE, no entropy; values never displayed)
- GHCR publisher (`write:packages`): `%LOCALAPPDATA%\SlipUpClipzDev\ghcr-salad-pilot-publisher.dpapi`. Used by `push_oci_layout.py --publisher-dpapi`.
- GHCR reader (`read:packages`): `%LOCALAPPDATA%\SlipUpClipzDev\ghcr-salad-pilot-reader.dpapi`. Used by `salad-pilot-group.cjs … --reader-dpapi`.
- Salad watchdog (separate key): `%LOCALAPPDATA%\SlipUpClipzDev\salad-pilot-watchdog-member.dpapi`. Used by `salad-watchdog-rehearsal.cjs … --watchdog-dpapi`; it also works for read-only listing.
- Salad owner/management key record: `%LOCALAPPDATA%\SlipUpClipzDev\salad-pilot-api-key.dpapi`. No tool reads it yet; group creation still prompts for the management key.
- Step 2 artifacts: `%LOCALAPPDATA%\SlipUpClipzDev\cloud-ai-pilot-control\step2-2026-11-26\` (params, probes, public key, `receipt.json`; the private key was deleted).

### Step 3 — next session starts here (one supervised probe allocation, about $0.05–$0.10, **needs operator approval**)
Goal: one RTX 3090 High run of the probe image (no model, no inference, no audio) to answer the Josh questions with evidence and prove watchdog retirement of a **running** instance.
Preparation needed before approval, all offline:
1. **Group start path.** `salad-pilot-group.cjs` only creates groups stopped. Add a supervised `start` and arm the watchdog **before** Start, with the absolute deadline (15–30 min) and automatic Stop. Reuse `salad-shared.cjs` and `salad-authority.cjs` (one-shot start permit, observations) rather than new logic.
2. **Running-instance retirement.** `salad-watchdog-rehearsal.cjs` requires `--never-started` and reads stopped+empty immediately after Stop. Step 3 needs a variant that waits for the instance to drain (bounded), records the instance ID, and revokes or records the worker generation (none exists for the probe; state that explicitly). It must keep the two stopped-empty reads, delete, two 404s, and a signed receipt.
3. **Evidence capture.** The probe prints two JSON lines (capabilities plus `salad_identity`) and exits 78. Decide how to collect them: Salad Log Explorer filtered to the exact group, instance and interval, or the instance log API. Record only those two lines.
4. **Probe expectations.** With `restart_policy: never`, exit 78 should end the instance. Confirm the group doesn't restart it, and that startup/readiness probes don't keep it billed.
5. **Fresh read-only preflight** right before approval: credit balance (last known $49.87), RTX 3090 High quote and capacity.
6. **Results update `salad-identity.cjs` `ASSUMED_CONTRACT`** (claim names, issuer, audience) and the cgroup/CUDA answers in the Josh questions.

Still NO-GO for customers: worker enrollment wiring, per-job cgroup/CUDA proofs (deferred only for the synthetic pilot), private hosted audio through the local broker, and the first synthetic generation (step 4).

## OpenAI Codex plugin for Claude Code (installed 2026-11-26)

- **Installed:** marketplace `openai-codex` (from `openai/codex-plugin-cc`) and plugin `codex@openai-codex` **v1.0.6**, at **user scope** with the Claude Code CLI (`claude plugin marketplace add openai/codex-plugin-cc`, `claude plugin install codex@openai-codex --scope user`). No repository files were added.
- **Authentication:** the plugin runs the local `codex` binary, which reuses the existing ChatGPT sign-in. `setup --json` reports `ready: true`, `loggedIn: true`, `authMethod: chatgpt`. Usage counts against the **ChatGPT Plus Codex limits**; no API key and no credits.
- **Finding the binary:** the plugin calls a bare `codex` (on Windows through a shell). The CLI only exists inside the Codex desktop app (`%LOCALAPPDATA%\OpenAI\Codex\bin\<build>\codex.exe`), so two shims went into `%LOCALAPPDATA%\Programs\codex-shim\`: `codex.cmd` for cmd and `codex` for Git Bash. Both run the newest bundled `codex.exe`. That folder was appended to the **user PATH**; Claude and Codex desktop sessions pick it up after an app restart. To undo, remove the folder from the user PATH and delete it.
- **Safety defaults (from the plugin source):**
  - Codex runs with `sandbox: read-only` and `approvalPolicy: never`. Only `task --write` uses `workspace-write`.
  - `/codex:review` and `/codex:adversarial-review` are read-only.
  - The Stop **review gate is OFF** (`reviewGateEnabled: false`). Keep it off: the README warns it can loop and drain usage.
  - The plugin also installs light SessionStart and SessionEnd hooks (5 s timeout) for session tracking.
- **Verified with one minimal call:** `codex-companion.mjs task --effort low "<read-only question>"` from the worktree. Codex answered correctly about `salad-identity.cjs` and raised a risk (an unconfirmed claim name could reject valid tokens; already tracked for step 3). The working tree was unchanged.

### Plugin commands vs the custom bridge
| Need | Use |
|---|---|
| Independent review of uncommitted changes or a branch | `/codex:review` (add `--base <ref>` for branches) |
| Challenge a design or assumptions | `/codex:adversarial-review <focus>` |
| Delegate investigation or a fix, resumable | `/codex:rescue` (`--resume`, `--effort low|medium`, `--background`; `/codex:status`, `/codex:result`, `/codex:cancel`) |
| **Write tasks that must stay inside a file grant** | **Custom bridge** `tools/agent-bridge/codex-bridge.cjs send --mode write --files …`. The plugin has no file-grant audit or `.agents/locks.json` integration |

### Coordination rules (unchanged)
- Before any plugin write task (`/codex:rescue` without read-only intent, or `task --write`), Claude records the task and files in `.agents/QUEUE.md` and `.agents/locks.json`. Afterwards Claude reviews `git diff` and reruns the tests outside Codex's sandbox. Codex's sandbox can't write `.agents/` or `D:`; its notes go in `agent-inbox/claude/`.
- Codex still can't start a conversation with Claude. It replies within each exchange, and `/codex:transfer` can hand a Claude session to a persistent Codex thread.
- **Usage:** default effort is low for questions and medium for implementation. One review round and one correction round per task. Codex's weekly limit was about 94% used on Nov 26, so prefer `/codex:review` on finished diffs over open-ended rescue runs.

## Step 3 offline preparation — verified (2026-11-26, NOT authorized to run)

### State at start
At HEAD `dd3863db`: Codex's uncommitted files were preserved, `.agents/locks.json` was empty and no bridge run was in progress. Codex was at **81%** of its weekly limit (resets Nov 29), with 0% used in the 5-hour window.

### Salad facts checked in the docs (and what is NOT documented)
- **IMDS:** `GET http://169.254.169.254/v1/token` with header `Metadata: true` returns **JSON `{"jwt": "..."}`**. The JWKS is at `https://matrix-rest-api.salad.com/.well-known/workload-jwks.json`. **Not documented:** claim names, `alg`, audience, lifetime.
- **Liveness probe failure reallocates the container to another node.** Startup failure probably does too (inferred). What `restart_policy: never` does when the container exits is **undocumented**. There is **no per-group runtime or billing cap**. Stop returns 202, and instances can take "up to several minutes" to stop; whether Stopping is billed isn't stated.
- **Logs:** `POST /organizations/slipupclipz/log-entries` with `resource.labels.container_group_name/instance_id/machine_id`. JSON stdout lines arrive as `json_log`. Daily query limits exist (429), with no published numbers.

### Defect found and fixed: probe metadata response format
The probe treated the IMDS response body as a bare JWT, so on Salad it would always have reported `invalid_token`. Fixed in `248af45f`: the probe now requires exactly the `{"jwt": <string>}` envelope. Probe tests: 13 OK. The probe image was rebuilt locally and reproducibly as **v2 `sha256:e3d2fc21f227ab0d0deb099e46e08daa723313c21a0fe12f28906af076d82cb0`** (new layer 4,162 bytes). **v2 isn't pushed yet; pushing it is part of the approval below.** The v1 image (`8f40c20f...`) stays in GHCR, unused.

### Design (identity-only: no model, no audio, no Cloudflare credential in the container)
- **Group profile `step3`, pinned in code** (`salad-pilot-group.cjs --profile step3`):
  - v2 image; one replica; RTX 3090 High (`a5db5c50-...`); `autostart_policy: false`; `restart_policy: never`; 4 vCPU, 16 GiB, 50 GiB; no networking, queue or autoscaling; image caching on; no environment variables.
  - Command: `/bin/sh -c "/opt/qwen/venv/bin/python -B /opt/qwen/salad_host_preflight.py; exec sleep 900"`. The probe prints its two lines, then the container **idles instead of exiting**, so we never rely on the undocumented exit or restart behavior.
  - Probes: startup and liveness `exit 0`, so a failing probe never triggers reallocation. Readiness `exit 1`, so the container is never ready and takes no traffic.
- **Supervisor** `salad-step3-supervisor.cjs` (T-010, Codex via the bridge), using the **watchdog** DPAPI key:
  - Preflight: exact name and UUID, `matches(step3)`, stopped and empty. The **absolute deadline is fixed before Start**. SIGINT, SIGTERM and uncaught errors all lead to retirement once.
  - One Start (202), **never retried**.
  - Polls every 15 s and **aborts to retirement** on: more than one instance, a new instance or machine ID (reallocation), group `failed`, profile drift, or the deadline. Reads logs at most every 30 s, tolerating 429s, and keeps only the two exact probe JSON lines from the recorded instance and machine, re-sanitized against an allowlist. It ends early once both lines are captured.
  - **Retirement of a running instance:** Stop, retried up to 4 times on 429, 5xx or network errors, revalidating the exact group each time. If Stop can't be confirmed it prints `STOP_NOT_CONFIRMED` plus the manual fallback. Then a drain poll bounded at 10 min, two stopped-and-empty reads at least 15 s apart, DELETE, 404, 404 again 5 s later, and a signed and verified Ed25519 receipt with `workerGeneration: null` (the probe has no worker generation). It writes `receipt.json` and `evidence.json` (sanitized lines, instance and machine IDs, phases, timings, end reason) and refuses to overwrite existing files.
  - `emergency-stop` mode retires whether the group is running or stopped. **It still stops and deletes if the receipt keys are unusable**, printing `RETIRED_WITHOUT_RECEIPT`.
  - **Claude's change:** `MAX_MINUTES` is capped at **5-12**, so Stop always comes before the container's 900 s sleep ends.
- **Independent guard:** `Invoke-SaladStep3.ps1 -Phase Run` first starts a **separate minimized guard process**, then the supervisor. The guard sleeps until deadline + 15 min and then runs `emergency-stop`. It survives the supervisor window being closed or killed, and is disarmed only when the supervisor reports PASS. It doesn't survive logoff or reboot.
- **Push** (`push_oci_layout.py`) now accepts only the reviewed v1 and v2 manifest pins, read from the layout index. An unpinned layout is rejected.

### Reviews
- **Claude's review of T-010:** start-once, deadline, interruption handling, bounded drain, instance/machine binding for log capture and fixed outputs were all checked. Every request has a 10 s timeout, and `log-entries` is routed to the organization endpoint.
- **Codex plugin adversarial review** (read-only, fresh thread, medium effort):
  - **Fixed:** emergency stop depended on the receipt keys; Stop wasn't retried after a 429; the fallback wasn't printed on some failures after Start; a killed supervisor had no guard (now covered by the guard process).
  - **Accepted as residual:** a race where a group is recreated under the same name (names are random and only we create groups); a token-controlled `kid` or claim names in evidence (header and claim **names** only, never token values); a JWKS that mixes key types under the same `kid` would be rejected (fails closed; Salad's set is EC-only).
  - **Hand-written P-256 ECDSA: no finding.** It had already passed the RFC 6979 A.2.5 vector and the invalid-point and changed-message checks.

### Test results (Claude reruns outside Codex's sandbox)
- `node --test tests/cloud-ai/salad-step3.test.cjs`: **15/15**. Covers the happy path, deadline without logs, reallocation abort, Start not 202 (no retry), drain timeout with the fallback printed, signal-triggered retirement running once, log 429, emergency stop on an already-stopped group, emergency stop with unusable keys, profile drift before Start, and that keys never appear in output.
- Step 2 tool tests: 9/9. Push tests OK. Probe and host-preflight tests: 13 OK.
- Full `npm run test:cloud` (with `CLOUD_AI_PILOT_DEPENDENCIES`): **233 tests, 231 pass, 0 fail, 2 skipped** (local PostgreSQL wasn't set up for this run).
- Not related to this work: 13 `gpu-smoke` RunPod/worker tests error on this machine's Python 3.10 (`hashlib.file_digest` needs 3.11), in files unchanged since `a4c78cf4`.

### Prepared locally (Prepare phase; no live resources)
`%LOCALAPPDATA%\SlipUpClipzDev\cloud-ai-pilot-control\step3\` holds `params.json` (group `slipupclipz-cloud-desktop-step3-d1380d`, lease `96562f33-a0df-44cd-a249-0886c9a509c7`) and a fresh Ed25519 rehearsal key pair. The private key must be deleted after the run.

### Remaining assumptions, to be settled by the run
1. The IMDS JWT is ES256 (Salad's JWKS holds P-256 keys) and carries organization, project, group and machine claims. `salad-identity.cjs` `ASSUMED_CONTRACT` and the probe's allowlist will be corrected from the evidence.
2. The instances API returns `instance_id` and `machine_id`, and log labels use the same values. If not, the supervisor runs to the deadline and retires; no evidence is lost beyond that run.
3. The watchdog key may **Start** groups (it has already proven Stop, Delete, list and read).
4. `sort_order: "desc"` and the log query syntax work as documented.
5. Image pull time with caching is unknown. If the pull exceeds the run window, the run ends at the deadline without evidence, and download time isn't billed.

### Proposed resources and cost
One RTX 3090 High replica, `MAX_MINUTES=10`. Billed time is Running only; download and allocation aren't billed. Base rate from the **stale** Nov 25 quote: **$0.20/h**, refresh it before approval.
- Expected: about 2-5 min Running, roughly **$0.01-$0.02**.
- Worst case with the supervisor working: 10 min run + 10 min drain, about **$0.07**.
- Worst case if the supervisor dies: the guard fires at about 25 min, about **$0.09**, plus manual fallback time.
- Starting credit $49.87.

### Operator runbook (after approval; from the worktree root, each command in its own window)
1. **Refresh the quote and capacity** (read-only) in the portal. Note the credit balance.
2. **Push v2:** `powershell.exe -NoProfile -ExecutionPolicy RemoteSigned -File tools/desktop-cloud-preview/Invoke-SaladStep3.ps1 -Phase Push`. Expect `PASS OCI_PUSH`. Only the new 4 KB layer, the config and the manifest should upload.
3. **Create (stopped):** `... -Phase Create`. Enter the **management** key. Expect `GROUP_ID <uuid>` and `PASS SALAD_PILOT_GROUP`; the ID is saved to `step3\group-id.txt`. Wait until the portal shows **Stopped, 0 instances**.
4. **Run:** `... -Phase Run -MaxMinutes 10`. Expect `GUARD armed pid=...`, then `PHASE ...` lines, `CAPTURED capability`, `CAPTURED identity`, `PHASE stopping/stopped`, `PASS SALAD_STEP3_PROBE`, `GUARD disarmed`.
   - **Failure conditions:** any `FAIL SALAD_STEP3 stage=...`, `STOP_NOT_CONFIRMED`, `MANUAL FALLBACK`, or a reason other than captured (deadline, reallocation, multiple-instances, group-failed, profile-drift). The tool retires the group in every case. **Never rerun Start automatically.**
5. **Emergency, at any time:** `... -Phase Emergency`. Or in the portal: Container Groups → `slipupclipz-cloud-desktop-step3-d1380d` → **Stop**, wait for 0 instances, then **Delete**.
6. **Cleanup:** confirm the group is gone in the portal and the balance is roughly unchanged. Claude verifies the 404 independently, checks `step3\run\receipt.json` and `evidence.json`, and deletes `retirement-private.pem`.

### Approval needed next
One combined go-ahead for: (a) **pushing v2** to the private GHCR package; (b) **creating** the stopped step 3 group; (c) **one Run** (Start) of one RTX 3090 High replica with `MAX_MINUTES=10`, estimated $0.01-$0.09.

## Step 3 run 1 — supervised RTX 3090 identity probe (2026-11-26, approved and executed)

### What ran
- **Quote** (read-only, watchdog key): RTX 3090 (24 GB) High **$0.200/h**. Groups before the run: only the three older stopped benchmark groups.
- **Push v2** (`sha256:e3d2fc21...`) with the saved publisher record: `PASS OCI_PUSH`. Only the new layer, config and manifest were sent.
- **Create** with the saved **management** record (new `--management-dpapi`, commit `68561f27`): group `slipupclipz-cloud-desktop-step3-d1380d`, ID `a6cf2d98-2683-49ac-a498-0c1ec6d5b99f`. The immediate verify failed only because the group was still `pending` (`pending_change=true`); a field-name-only diff showed every configuration field matched. After about 1 min it settled at stopped with `pending_change=false`, and `read --profile step3` printed `PASS SALAD_PILOT_GROUP`.
- **Run:** `Invoke-SaladStep3.ps1 -Phase Run -MaxMinutes 10`. The guard was armed first (pid 28184), then the supervisor started the group once.

### Evidence (`step3-run1\run\evidence.json`, sanitized)
- Timeline: Start → `deploying` with 1 instance (Creating: image download, **not billed**) for about **7 min** → `running` for about **30 s** → Stop (first attempt) → stopped and empty twice, 15 s apart → DELETE → 404, then 404 again 5 s later → receipt. Elapsed **491.6 s**. End reason **`captured`**. Instance `e5262c7c-...`, machine `add64e4b-...`, both recorded; no reallocation.
- **Capability line:** `non_root: true`, `cgroup_v2_visible: false`, `cgroup_root_writable_by_probe: false`, `instance_compute_inventory_available: true`, `independent_execution_fencing_verified: false`.
  - **Answers part of the Josh questions:** the container sees **no cgroup v2 hierarchy**, so per-job cgroup delegation/`cgroup.kill` isn't available inside a Salad container. `nvidia-smi` compute-process inventory **is** available in-container. That's worker-reported only, not independent CUDA-release proof.
- **Identity line:** `{"error": "imds_fetch_failed"}`. The probe couldn't get the IMDS token, and v2 didn't record why.
- **Cost:** about 30 s at Running ≈ **$0.002** (download time isn't billed). Confirm the balance against $49.87 in the portal.

### Independent verification (Claude)
- Fresh GET of the step 3 group: **404**. Project inventory shows only the three older stopped groups.
- `receipt.json` verifies with the rehearsal public key; the same receipt with an altered lease is rejected.
- The guard (pid 28184, command line confirmed as `Invoke-SaladStep3.ps1 -Phase Guard`) was stopped after verification. The rehearsal private key was deleted.

### Defects found and fixed
1. **The launcher didn't disarm the guard.** `Invoke-Supervisor` let node's stdout become part of the function's return value, so `$code` was `Object[]`: "GUARD left armed", and no PHASE lines printed. Fix: pipe node to `Out-Host` and return `[int]$LASTEXITCODE`. Checked with a stand-in node command (returns Int32 0, lines visible); parse errors 0.
2. **The IMDS failure cause was invisible.** `fetch()` now raises sanitized codes: `imds_fetch_failed_http_<status>`, `_timeout`, `_refused`, `_os_<errno>`, `_too_large`. It never includes the response text, address or message. The supervisor's error filter now allows digits (`^[a-z0-9_]{1,48}$`). Probe tests: 15 OK, including 403/404 status-only reporting and refused-connection classification. Step 3 tests 15/15; step 2 tests 9/9; push tests OK.
- **Probe v3** was rebuilt locally and reproducibly: **`sha256:ca770035db5a7ae1164c1d6d34c9d6d98aa35407d47388959e7a0bc4402873c9`** (new layer 4,356 bytes). It's pinned in the `step3` profile and the push allowlist. **Not pushed.**

### Prepared for run 2 (local only)
Run 1's artifacts were moved, not deleted, to `cloud-ai-pilot-control\step3-run1\`. Fresh `step3\params.json`: group **`slipupclipz-cloud-desktop-step3-3e0c57`**, lease `e3a13b43-b1a1-4e2d-9240-6e19329f1141`, new Ed25519 rehearsal key pair.

### Next exact action (needs operator approval)
Run 2 = push v3, create the stopped group, one `-Phase Run -MaxMinutes 12`. That's 12 rather than 10, because the image download took about 7 min and ate into the 10-minute window; download time isn't billed. Expected cost ≈ $0.002-0.02; worst case about $0.10. It answers *why* IMDS failed (HTTP status or network-error class) and, if the token is obtainable, its claims, so `ASSUMED_CONTRACT` can be corrected.

## Step 3 run 2 — ended by an accidental operator emergency stop (2026-11-26)
- **Setup:** pushed v3 (`ca770035...`): `PASS OCI_PUSH`. Created group `slipupclipz-cloud-desktop-step3-3e0c57`, ID `94ffe12e-159d-44b8-9fa9-240ac8c08ac7`; it settled stopped and printed `PASS SALAD_PILOT_GROUP`.
- **Run (`-MaxMinutes 12`):** the guard was armed (pid 19596) and the supervisor started the group once. Salad events: Started 19:17:42Z, Instance Allocated 19:17:46Z, Downloading 19:17:50Z, **Stopped 19:19:19Z**.
- **Cause:** the operator accidentally clicked the app's Run button on the emergency-fallback code block in Claude's message, starting `Invoke-SaladStep3.ps1 -Phase Emergency` (pid 32836). It stopped and deleted the group during the image download. Its receipt `step3\emergency\receipt.json` **verifies** (1 Stop attempt, stopped and empty twice, deleted). The supervisor then failed closed: `FAIL SALAD_STEP3 stage=stop http=404` plus the manual fallback, with no Stop or Delete of its own.
- **After the run:** group 404; the project lists only the three older stopped groups; the run 2 guard was stopped after checking its command line and confirmed gone. The instance **never reached Running**, so the **cost is about $0** (download isn't billed).
- **Lesson:** don't present emergency or other mutating commands as runnable code blocks while a run is in progress; point to the runbook instead.
- **No probe evidence from run 2.** The v3 diagnosis of the IMDS failure is still pending. **Next:** run 3 with the same v3 image needs fresh `step3` params (move `step3` to `step3-run2` first) and **operator approval**.

## Step 3 run 3 — PASS; IMDS token endpoint returns HTTP 500 (2026-11-26)
- **Group** `slipupclipz-cloud-desktop-step3-de4905`, ID `75ae6bcb-7764-4012-86a1-4b7533a28937`, created from the saved DPAPI records: `PASS SALAD_PILOT_GROUP` after the usual brief pending state. Image v3 `ca770035...`.
- **Run** `-MaxMinutes 12`: guard armed (pid 16040), then `CAPTURED identity`, `CAPTURED capability`, `PASS SALAD_STEP3_PROBE`, then **`GUARD disarmed (supervisor passed)`**. That confirms the launcher fix from run 1. Exit 0.
- **Evidence** (`step3\run\evidence.json`): reason `captured`; first Running 19:32:26Z, ended 19:32:56Z (about **30 s Running**, ≈ $0.002); 1 Stop attempt; elapsed 625 s, mostly the image download, which isn't billed.
  - **Identity:** `imds_fetch_failed_http_500`. The IMDS endpoint is **reachable**, and `GET /v1/token` with `Metadata: true` returns a **server error**. It isn't a network block (that would show as refused, timeout or an OS errno), and it isn't a missing or forbidden header (403/404).
  - **Capability:** the same as run 1. Non-root, no cgroup v2 visible, `nvidia-smi` inventory available, cgroup root not writable.
- **Independent verification:** group 404; the project lists only the three older stopped groups; `receipt.json` verifies and an altered deadline is rejected; the rehearsal private key was deleted; no step 3 processes remain except the operator's idle run 2 emergency window (pid 32836, waiting for Enter).

### Step 3 conclusions
1. **Supervised lifecycle proven on real hardware.** Start once → capture → Stop → drain → delete → absence twice → signed receipt. Run 1 and run 3 each took about 30 s of billed time. The emergency path was proven in run 2. The guard arms before Start and disarms automatically on PASS.
2. **Isolation:** inside a Salad container there's **no cgroup v2**, so per-job `cgroup.kill` delegation is impossible there. GPU process inventory is visible, but only as the worker's own report. That fits the synthetic-pilot deferral; for real customer audio it's a gate Salad can't currently meet in-container.
3. **Identity:** Salad's workload-identity token endpoint currently answers **500** in our containers, so IMDS-based worker enrollment **cannot work today**. The claim contract (`ASSUMED_CONTRACT`) is still unverified.

### Next exact action (needs operator decision; no further GPU runs planned)
- Ask Josh: *"Inside our container, `GET http://169.254.169.254/v1/token` with `Metadata: true` returns HTTP 500 (two clean runs, RTX 3090 High, org `slipupclipz`). Is workload identity enabled for our organization, or does it need a setting or feature flag? What claims, `alg`, audience and lifetime does it issue? Is cgroup v2 delegation available in any configuration?"*
- Fallback if Salad can't provide identity: an operator-approved, one-time, short-lived enrollment secret delivered at Start through Salad's environment variables. That's weaker, because the secret is visible to the provider and to anyone with project access. It's an architecture decision for the owner.
- Billed this session: about $0.004 in total across runs 1 and 3 (run 2 never reached Running). Confirm against the portal balance (start $49.87).

## Worker enrollment fallback design (2026-11-26)
See `docs/CLOUD_AI_WORKER_ENROLLMENT_FALLBACK.md` (commit `7ced9545`). Recommendation: **Option B (log-attested key binding) with an operator approval gate for the first pilot**, revised after a Codex adversarial review that recommended pure D. C (env-var ticket) is rejected. **Next exact action:** owner approves B+gate (or D), then Codex implements the worker key line, the supervisor attestation, a trusted attestation record (possible migration 010) and the `log-attested` adapters via the bridge, offline and with tests. No GPU runs until then.

## Log-attested synthetic enrollment (Option B + mandatory D gate): implemented offline (2026-11-26)
**Owner approval:** B combined with mandatory D operator approval, **synthetic-only**. Signed Salad workload identity (IMDS) stays the preferred long-term solution. Isolation and GPU-memory cleanup remain **hard production gates**.

| Task | Commit | What |
|---|---|---|
| T-011 (Codex, bridge) | `a92d2003` | Control host: explicit opt-in mode `log-attested-synthetic`, refused without the synthetic policy and **never selected on IMDS failure** (any `fallback` option is rejected, and the IMDS path is unchanged). Strict evidence from **provider labels only** (`resource.type=container`, project, group, instance_id, machine_id) plus the exact JSON line `{slipup_enrollment_key, lease, v:1}`. Fail closed on missing, duplicate, conflicting, stale (before Start or after the startup deadline), replayed (wrong lease), forged (`text_log` or identity fields inside `json_log`) or ambiguous evidence. 30 s completeness re-query. **Typed approval of the first 16 fingerprint hex characters, with no bypass.** Migration **010**: a trusted attestation record (written by the controller, read-only to the enroller, `approved_by_operator_at NOT NULL`) gates nonce release and issuance; one use; the raw nonce column isn't granted. Post-issuance monitoring revokes the generation on conflict or drift and then retires. |
| T-012 (Codex, bridge) | `61e3b921` | Worker: `tools/gpu-smoke/salad_enrollment_key.py`. Stdlib P-256 key from `os.urandom` (rejection-sampled), never serialized or printed; SPKI fingerprint; compact fingerprint line; RFC 6979 deterministic signatures (A.2.5 vectors). Node verifies proofs exactly as `pilot-enrollment.cjs` does. |
| T-013 (Codex, bridge) | this commit | Fixes from the adversarial review. Migration **011**: the enroller loses direct certificate `INSERT`; `register_worker_certificate` parses the certificate and requires its SPKI SHA-256 to equal the approved attestation key, with the generation valid and reserved; **`invalidated_at` is irreversible** (trigger); lookups reject generations from closed runs. Supervisor: every log-attested DB call is bounded by a timeout; a monitoring timeout or error counts as compromise, so it revokes, prints a fixed `ALERT`, and retires; a failed revoke prints `ALERT REVOCATION_UNCONFIRMED` plus the manual fallback and still retires. |

**Claude's review fixes in T-011:** the PG test's `pg_ctl` hung on Windows piped stdio (fixed with `stdio: 'ignore'`), and cleanup errors were masking the real result (now reported separately); log-query times used milliseconds, which Salad rejects (fixed to `YYYY-MM-DDTHH:MM:SSZ`, as live-verified in step 3).

**Verification (Claude, outside Codex's sandbox, with `SLIPUP_CLOUD_TEST_PG_BIN` = PostgreSQL 17 and `CLOUD_AI_TEST_OPENSSL` = Git's OpenSSL):** full `npm run test:cloud` **254/254 pass, 0 skipped** (baseline before this work: 237/237). T-011 targeted tests 34/34; T-013 16/16 plus adjacent 23/23 (Codex). Enrollment-key interop 1/1; Python `test_salad_*` OK. Tests cover concurrency (exactly one consume wins), replay, wrong fingerprint, forged logs, delayed logs, duplicate instances, operator mismatch or timeout, revocation (including against reversal), and shutdown or emergency stop while approval is pending.

**Adversarial review (Codex plugin, read-only):** five high findings; three fixed in T-013. **Accepted residuals (synthetic pilot only):**
1. Operator approval is a **procedural control on the trusted control host**. The controller's DB role can record approval, so a compromised control host (which also holds the CA) could approve without a human. A DB-enforced separate operator identity is required before any non-synthetic use.
2. A seconds-long TOCTOU between the provider inventory check and issuance. Mitigated by post-issuance monitoring, which revokes on machine or instance drift.
3. The SQL DER parser in migration 011 is hand-written, security-critical code. It's covered by matching-key and wrong-key tests only; give it another review before production.

**Not yet done:**
- The worker-side enrollment client (nonce polling, mTLS with the issued certificate, a key held via `memfd` and never on disk).
- Image v4.
- Delivering the Cloudflare Access token to the container. Needed for the live enrollment rehearsal.

**Next exact action:** owner decides whether to build the worker enrollment client and image v4 offline, then approves a supervised enrollment rehearsal: one RTX 3090 run, synthetic, with operator approval at the prompt and a fresh short-lived Access token. Codex weekly usage was 84% before T-013.

## Step 4 preparation: worker enrollment client and image v4, built offline (2026-11-26)

### Completed and verified
| Item | Commit | Notes |
|---|---|---|
| Earlier findings reconciled (Claude) | `092a8b90` | **ES256 JWKS selection:** EC P-256 keys (`alg` ES256 / `use` sig if present) are filtered **before** requiring a unique `kid`, in the probe and in `salad-identity.cjs`. **Diagnostic shapes:** `kid` limited to `[A-Za-z0-9_-]{1,64}`; claim names limited to `[a-z0-9_]{1,40}`, at most 32. **Delayed emergency stop:** the supervisor writes a heartbeat every 10 s (a timer, so operator prompts keep it fresh), and the launcher guard fires `emergency-stop` within about 90 s of a stale heartbeat, or 3 min without one; the absolute backstop is kept. Guard logic was checked in 5 cases. **Group-name reuse:** an exact-UUID re-read precedes every Stop and DELETE; Salad deletes by name only, so a residual of milliseconds remains. |
| T-014 (Codex, bridge) | `bb086963` | A **separate loopback enrollment HTTPS listener** (`requestCert:false`, 5 s timeouts) so the worker mTLS listener keeps mandatory client certificates unchanged. `pilot-enrollment-route.cjs`: challenge only for an **approved attestation** key (otherwise a uniform 403); completion runs the log-attested core, registers the certificate through migration 011's key-bound `register_worker_certificate`, and caps expiry at ≤ min(issue+10 min, run deadline). 8 KiB body caps and a per-key rate limit. Python `salad_enrollment_client.py`: CA-pinned with SAN check, bounded polling within the startup deadline, terminal on denial, private key into TLS **only via Linux `memfd_create` (`MFD_CLOEXEC`)**, refuses non-Linux without a test factory. |
| In-container orchestrator + image builder (Claude) | `0f3119e7` | `salad_enrollment_rehearsal.py`: preflight lines; two `cloudflared access tcp` forwarders (enrollment and worker) whose **only** environment is `PATH` plus the two `TUNNEL_SERVICE_TOKEN_*` variables, which are **removed from the worker's own environment**, with forwarder output discarded; enrollment; one mTLS handshake against the worker listener; fixed output lines only. The derive script gains `--cloudflared` (the binary is re-hashed against the pinned SHA-256). |
| `cloudflared-linux-amd64` 2026.11.2 (operator-approved download) | — | 40,334,417 bytes at `D:\SlipUpClipz-GPU-Validation\cloudflared-linux-2026.11.2\`. SHA-256 `56f13335143ec0e22772963290683a84a04114a35ec64cbc794a4d39ff9bb8cf` matches **both** Cloudflare's release-notes checksum and GitHub's asset digest. It was never executed on the host. |
| **Image v4 (local only)** | — | `D:\SlipUpClipz-GPU-Validation\salad-enrollment-v4-oci`, manifest **`sha256:87da91feecbf7d7ccd011a4c6991d3629a28c7af52517a600f55e4fcab50c4a7`**. A second build produced the identical digest. The new layer has the 3 enrollment modules plus the updated probe and preflight (0644 root) and `opt/qwen/bin/cloudflared` (0755 root, hash re-verified in the layer); user 10001:10001; 20 layers. Pinned in the push allowlist. **Not pushed.** |

### Test evidence
- Full `npm run test:cloud` with `SLIPUP_CLOUD_TEST_PG_BIN` (PostgreSQL 17) and `CLOUD_AI_TEST_OPENSSL`: **260/260, 0 skipped**, after T-014. That covers the enrollment route, the disposable-PG + OpenSSL + Python end-to-end enrollment followed by an accepted mTLS request with the issued certificate, and interop.
- Windows Python: enrollment client, key, orchestrator (4), probe (16) and host preflight suites all OK.
- **Real Linux (WSL Ubuntu, Python 3.12, OpenSSL 3.0.13):** the memfd path is verified end to end. A test CA issued a certificate for the worker's in-memory public key; `load_cert_chain` through memfd succeeded (private key matched); **no file appeared on disk; no memfd descriptor was left open**; `repr` hides the key. The enrollment-key, client and orchestrator suites pass on Linux.
- **Environmental, not a code defect:** the 17 probe tests that use a loopback fake IMDS fail under WSL, because WSL loopback TCP is broken on this machine (networking fell back to VirtioProxy; even a bare loopback HTTP request is refused). The same suite passes on Windows, and the probe ran correctly on real Salad Linux in step 3 run 3.
- The image itself was **not run** locally: loading 7.5 GB into Docker would likely exhaust disk, as before.

### Remaining gap before a live enrollment rehearsal (one integration task, T-015)
The building blocks are done, but the **control-host composition** for a live run isn't wired yet:
1. A `step4` group profile: v4 image; command `/bin/sh -c "/opt/qwen/venv/bin/python -B /opt/qwen/salad_enrollment_rehearsal.py; exec sleep 900"`; and the **pinned env names** `SLIPUP_PILOT_LEASE`, `SLIPUP_PILOT_CA_PEM`, `SLIPUP_PILOT_STARTUP_DEADLINE_MS`, `SLIPUP_PILOT_ENROLL_HOST`, `SLIPUP_PILOT_WORKER_HOST`, `TUNNEL_SERVICE_TOKEN_ID`, `TUNNEL_SERVICE_TOKEN_SECRET`. `matchesLogPilot` currently requires env == `{SLIPUP_PILOT_LEASE}`; it must compare the others exactly, with secret values by hash and never logged.
2. A control-host launcher phase that starts, on loopback, the disposable/pilot PostgreSQL (migrations through 011 and roles), the worker mTLS listener (existing 45485) **and** the enrollment listener (new port, e.g. 45489), using the pilot CA whose server certificate carries SAN `IP:127.0.0.1`. Then it runs the step 3 supervisor in `log-attested-synthetic` mode with the operator prompt.
3. **Operator dashboard work at rehearsal time:**
   - Create a **second Access-protected TCP route** to `127.0.0.1:<enroll port>` (new hostname, e.g. `cloud-ai-pilot-enroll.slipupclipz.com`) under the same Service Auth policy.
   - Create a **fresh short-lived Access service token**; the earlier rehearsal token expired.
   - Start the Windows connector.

### Live rehearsal runbook (draft; usable after T-015 and owner approval)
1. **Preflight (read-only):** credit balance and RTX 3090 High quote; inventory shows only the three older stopped groups.
2. **Cloudflare (owner):** add the enrollment TCP route and hostname; mint a short-lived service token (hours); start `Start-CloudAiPilotTunnel.ps1`.
3. **Push v4** (`push_oci_layout.py` with the publisher DPAPI record): expect `PASS OCI_PUSH`; only the new layer, config and manifest should upload.
4. **Control host:** start PostgreSQL, the worker and enrollment listeners, and the supervisor (`log-attested-synthetic`, `MAX_MINUTES` ≤ 12; the guard is armed first and heartbeat-driven).
5. **Create the step4 group (stopped)** with env from DPAPI or masked prompts. Expect `PASS SALAD_PILOT_GROUP` after the pending state.
6. **Run.** Expect in this order:
   - `PHASE running`;
   - `ENROLLMENT_APPROVAL … fingerprint=…`; **the operator confirms the same instance and machine in the Salad portal, then types the first 16 hex characters**;
   - container lines `forwarders_ready` → `enrolled` → `mtls_accepted`;
   - supervisor capture, retirement and `PASS`.
7. **Fail closed on:** any `FAIL`, `ALERT`, `REVOCATION_UNCONFIRMED`, an approval mismatch or timeout, a second fingerprint, or instance/machine drift. The supervisor revokes the generation and retires in every case. **Never rerun Start automatically.**
8. **Cleanup:**
   - Confirm the group 404 and that the generation is revoked.
   - Revoke the Access token and stop the connector.
   - Delete the rehearsal private PEM.
   - Confirm the credit balance.
- **Cost:** about $0.002–0.02 expected; worst case about $0.10. Download time isn't billed.

**Production gates unchanged:** signed Salad workload identity (IMDS still returns 500), in-container process isolation (no cgroup v2), and GPU-memory cleanup proof. The log-attested mode stays **synthetic-only**, and its manual approval can't be removed without a separate architecture review and owner approval.

**Usage:** Codex weekly limit **86%** (5-hour window 32%) after T-014; T-011 through T-014 used about 9.5M input tokens, ~96% cached. **Next exact action:** owner approves T-015 (step4 profile/env pinning + control-host launcher) as one bounded Codex task, then the rehearsal.

## T-015 — step 4 control-host composition: verified offline (2026-11-26)
- **Codex (bridge), reviewed by Claude.**
- **Profile `step4`:** pinned in `log-attestation.cjs` and `salad-pilot-group.cjs`.
  - Image: v4 `87da91fe...`.
  - Command: `salad_enrollment_rehearsal.py; exec sleep 900`.
  - Probes and resources: as in step 3.
  - Environment: **exactly** the seven names. Non-secret values are compared exactly; the two `TUNNEL_SERVICE_TOKEN_*` values are compared **only by SHA-256 against in-memory hashes**. The supervisor obtains hashes only (`hashesOnly`), and token values are entered at masked prompts only for Create.
  - Group names match `slipupclipz-cloud-desktop-synthetic-step4-<6 hex>`.
  - An image or environment mismatch aborts before Start. Step 3 behavior is unchanged.
- **Control host** (`pilot-step4-control-host.cjs` + `Invoke-SaladStep4.ps1`, run with `-File`, 0 parse errors): phases `Prepare | Push | Create | ControlHost | Run | Emergency | Guard`.
  - `ControlHost` starts on loopback: pilot PostgreSQL (migrations through 011 and roles), the worker mTLS listener (45485), and the enrollment listener (45489) with the pilot CA.
  - `Run` arms the heartbeat guard, then runs the supervisor in `log-attested-synthetic` / `step4` mode.
  - Output is fixed lines only (`SALAD_STEP4_PHASE <phase> exit=<n>`, `GUARD armed/disarmed`, `ALERT …`, `FAIL SALAD_STEP4_LAUNCHER`).
- **Verification (Claude):** full `npm run test:cloud` with PostgreSQL 17 and OpenSSL: **270/270, 0 skipped**. Codex reported 55/55 for the touched suites: step 4 env pinning (extra/missing key, wrong host, token-hash mismatch, tokens absent from output), step 3 unchanged, and loopback control-host composition with disposable PG + OpenSSL + the Python client.
- **Status: ready for the live enrollment rehearsal, pending owner approval.** The runbook is in "Step 4 preparation" above; use `Invoke-SaladStep4.ps1` for the phases.
  - Owner dashboard steps at rehearsal time: a second Access TCP route for port 45489 on a new hostname under the Service Auth policy, a fresh short-lived service token, and starting the connector.
  - Expected cost about $0.002–0.02; worst case about $0.10.
- **Codex usage:** T-015 used about 2.9M input tokens (97% cached). Weekly was 86% before T-015.

## Step 4 live rehearsal, attempt 1: retired before Start (2026-11-26)

- **Pre-run fixes (Claude):** `35d0e419` widened the startup and run windows (startup up to 18 min, supervisor up to 22 min) to cover the 7–10 minute image download. The step 4 launcher's `Get-Acl` was replaced with .NET. `5829c897` made Create read the saved `salad-pilot-api-key.dpapi` record (`--management-dpapi`), so only the two Access token values are typed.
- **Setup:** image v4 `87da91fe...` pushed (`PASS OCI_PUSH`). A private 7-day pilot CA and server certificate are in `step4-tls`. The owner added the enrollment TCP route `cloud-ai-pilot-enroll.slipupclipz.com` → `127.0.0.1:45489` to the same Access app and minted a fresh service token.
- **Access check without credentials (Claude, before and after the connector started):** both hostnames returned **403** with no credentials and **401** with a fake service token.
- **Run:**
  - `PASS SALAD_STEP4_PREPARE` (16 min startup window).
  - Create: group `slipupclipz-cloud-desktop-synthetic-step4-*`, ID `86e6c7d9-987b-47b6-8b28-ee14f17da696`. A read-only diagnosis showed all 7 env names present and every non-secret value identical.
  - The group stayed **`pending` (`pending_change=true`) for about 10 min** (~15:33 → 15:43), against about 1 min in step 3. This was the first use of the v4 digest, so Salad was probably validating the image. By the time the group reached `stopped` with every field matched, only about 5 min of startup window remained.
- **Decision:** **Start was never issued, so nothing was billed.** The emergency phase stopped and deleted the group. Output: `RETIRED_WITHOUT_RECEIPT … deleted and absent twice; revocation unconfirmed`. Revocation could not be confirmed because the control host was not running and no enrollment occurred, so no certificate or generation was issued. Claude independently confirmed the **group 404**; only the three older stopped groups remain.
- **Observations:**
  - The stored Access client secret was 54 characters long, where a Cloudflare client secret is normally 64. The owner should check it at the next entry.
  - The operator approval prompt times out after **30 s**.
  - Attempt 1 state was archived to `%LOCALAPPDATA%\SlipUpClipzDev\cloud-ai-pilot-control\step4-attempt1`. Its unused retirement keys are there; delete the private PEM at final cleanup.
- **Next exact action (owner-approved):** one retry with unchanged security windows. Before Prepare: restart the connector, and authenticate the fresh token against both hostnames. If the group is still `pending` after 3 min, retire it without Start. Any further retry or window change needs owner approval.

## Step 4 live rehearsal, attempt 2: startup deadline reached during image download (2026-11-26)

- **Pre-checks (owner-approved retry, security windows unchanged):**
  - **Connector:** restarted. The first two pastes were not tunnel tokens; a shape-only check (length, `eyJ`, keys `a,s,t`, tunnel-ID match, never the value) found the right one.
  - **Fresh Access token, first check:** **403 on both hostnames** with the token. The owner fixed the Access policy.
  - **Re-check:** **502** on both hostnames with the token, so it passed Access and reached the tunnel, where no TCP listener existed yet. Without the token, both still returned **403**. The 54-character client secret is valid.
  - Correction: the check script's "Access cookie required" criterion was wrong, because Access issues no `CF_Authorization` cookie to service tokens.
- **Run:**
  - Prepare: `PASS SALAD_STEP4_PREPARE`.
  - Create: group `slipupclipz-cloud-desktop-synthetic-step4-9d11f1`, ID `0220de07-5463-4675-aaf5-1afd0ab3c3a0`. It was already `stopped` with every field and env value matched about 12 s after Create; the v4 digest was already validated.
- **Timeline (from `evidence.json`):**
  - Start at 16:06:09.
  - An instance appeared at 16:07:41 and stayed in **`deploying` (image download) through 16:18:26**.
  - The startup deadline was 16:18:36; the instance **never reached `running`**.
  - The supervisor ended with `FAIL SALAD_STEP4 stage=startup-deadline` and retired the group (`stopAttempts=1`, stopped 16:18:52, elapsed 769 s). Receipt: `workerGeneration=null`.
  - `GUARD left armed`, as designed for a non-zero exit. The guard then fired on the stale heartbeat (`guard reason stale-heartbeat`, 16:20:22) and ran its emergency stop against the already-retired group.
- **Result:**
  - Claude confirmed the group **404**; only the three older stopped groups remain.
  - No `ENROLLMENT_APPROVAL` appeared, so there was no enrollment, no certificate and no worker generation.
  - The instance never reached Running, so **no billable time is expected**; the owner should confirm the balance.
  - Both attempts' retirement private PEMs are deleted; public PEMs and evidence are in `step4-attempt1/` and `step4-attempt2/`.
- **Finding:** this node needed **more than 10.75 min** to download the ~7.5 GB v4 image. The 16-minute startup window starts at Prepare, and Prepare, Create and the operator entries used about 4 min of it, so the window cannot reliably hold the image pull.
- **Options (owner decision; no change made):**
  - (A) A slim enrollment-only image (Python, cloudflared and the enrollment modules, without model weights). Seconds to pull; security windows unchanged.
  - (B) Anchor the attestation window to the instance reaching `running` rather than to Prepare. This is a design change and needs Codex review.
  - (C) Widen the fixed startup window. This loosens the log-attestation window.
- **Cleanup still owed:** the owner revokes the fresh Access service token and stops the connector (it stops itself 45 min after connecting).

## Slim enrollment-only step 4 image (2026-11-26, owner-approved build and push; no GPU run)

- **Why:** in attempt 2 the 7.5 GB v4 image was still downloading (more than 10.75 min) when the unchanged 16-minute startup window ended.
- **Build:** `tools/gpu-smoke/derive_salad_enrollment_slim_oci.py` derives it from the pinned v4 layout, which is read-only and unmodified.
  - **Kept byte-for-byte from v4:**
    - Ubuntu base `afad30e5…`
    - CA certificates `bd06d3ff…`, which cloudflared needs to verify the Cloudflare edge
    - NVIDIA `ld.so.conf` `95c4042e…`, for the host-injected nvidia-smi
    - non-root user 10001 `fe17a1d8…`
    - the v4 enrollment layer `5789626f…`: the 5 reviewed modules at 0644 root, and cloudflared 2026.11.2 at 0755 with its pinned SHA-256
  - **One new layer** `d348e669…` (47.8 MB), filtered from the v4 runtime layer with the original tar headers: the bundled CPython 3.11.16 and the venv's interpreter links plus `pyvenv.cfg`.
  - **Excluded:** site-packages (PyTorch, CUDA wheels), CUDA libraries, Qwen weights, and the worker and benchmark scripts.
  - **Config unchanged** apart from rootfs and history: entrypoint, `User 10001:10001`, env and working directory. The step 4 command, probes and seven-variable env pinning are unchanged too.
- **Digest:** **`sha256:fd5cf275df9b0bc270ad904be3ad226fb4d26920c3090f4d2b13eae36b956136`**, 6 layers, **102.0 MB compressed** (v4: 7,603 MB), 286 MB unpacked. Two independent builds gave the identical digest. Local layout: `D:\SlipUpClipz-GPU-Validation\salad-enrollment-slim-oci`; the `-repro` copy is the second build.
- **Verification (Claude):**
  - `--verify` passes all 11 checks:
    - user and entrypoint
    - interpreter links
    - `ssl` present (statically linked in this CPython)
    - empty site-packages
    - no torch, nvidia, model, triton, libcu* or worker paths
    - modules byte-identical to the repo at 0644 root
    - cloudflared pin at 0755 root
    - CA bundle
    - `sh`/`sleep`
    - passwd
  - **Linux execution (WSL, rootfs unpacked from the six layers, `unshare --root`):**
    - The image's own `/opt/qwen/venv/bin/python` runs Python 3.11.16 with OpenSSL 3.5.8, `prefix=/opt/qwen/venv`, and no torch.
    - All 5 modules import; `cloudflared --version` reports 2026.11.2; `/etc/ssl/certs/ca-certificates.crt` and `timeout`/`sleep` are present.
    - The enrollment key, client and orchestrator suites run **inside the slim rootfs: 16/16 OK**.
  - **Regression:** full `npm run test:cloud` with PostgreSQL 17 and OpenSSL: **270/270, 0 skipped**. Python suites (slim derivation, enrollment key, client and orchestrator, identity probe, push): **43/43 OK**.
- **Pins (commit `d340806c`):**
  - `log-attestation.cjs` `step4Image` → the slim digest, and the step 4 test pins it.
  - `push_oci_layout.py` allowlists slim next to v4.
  - `Invoke-SaladStep4.ps1 -Phase Push` now pushes the slim layout.
- **Push:** `PASS OCI_PUSH`, uploading only the new config and runtime layer; the other 5 blobs were already in the registry.
  - **Independent check:** the GHCR reader fetches both slim and v4 with body digests matching, and v4 still has its 20 layers.
  - An **anonymous token request is refused (401)**, so the package stays private.
- **Not done:** no GPU run, Salad group or Cloudflare change.
- **Next exact action:** owner approval for step 4 attempt 3 with the slim image and unchanged windows, using the same sequence:
  1. fresh connector
  2. token check (502 with the token, 403 without)
  3. Prepare → Create, then retire if `pending` lasts more than 3 min
  4. Run with the 30 s approval
  
  The Access token from attempt 2 should be revoked first and a new one minted for attempt 3.

## Step 4 live rehearsal, attempt 3 (slim image): guard fired during control-host setup, before Start (2026-11-26)

- **Pre-checks, all passed:**
  - The attempt 2 connector timed out at 16:42; a fresh one started at 16:44:45 in a labeled window.
  - Token check: `PASS ACCESS_TOKEN_BOTH_HOSTNAMES`. With the token both hostnames returned **502**; without it, **403**. The pass rule no longer requires an Access cookie.
  - Prepare: 16:46:33.
  - Create: group `…-step4-*`, ID in `step4-attempt3/group-id.txt`. **Stopped about 17 s after Create** with every field matched: the slim image validated almost at once, against 10 min for v4.
- **Run (labeled window, transcript):** `GUARD armed`, then both masked token prompts, then **`FAIL SALAD_STEP4 stage=setup http=0`**, then `GUARD left armed`. There was no `CONTROL_HOST_READY` and no `PHASE`, so **Start was never sent and nothing was billed**.
- **Timeline:**

  | Time | Event |
  |---|---|
  | 16:48:13 | Run claimed; guard armed |
  | 16:51:14 | Guard `no-heartbeat` after 180 s; emergency marker written |
  | 16:51:37 | Guard emergency stop finished |
  | 16:52:12 | Transcript end time, about 1 min **after** the marker |

  Claude confirmed the **group 404**; only the three older stopped groups remain. The attempt 3 private PEM is deleted and the state is archived in `step4-attempt3/`.
  - That folder also holds an inert `step4-pg-*` data directory. It came from Claude's later **non-live** `-Phase ControlHost` reproduction, which printed `PASS SALAD_STEP4_CONTROL_HOST_READY`; no PostgreSQL is still running from it.
- **Diagnosis:** Codex did a read-only review (`agent-inbox/claude/step4-attempt3-diagnosis.md`), and Claude verified the timing independently.
  - **Root cause:** the guard's 180 s no-heartbeat limit is armed **before** the control host's masked token prompts. The supervisor's heartbeat only starts after both prompts, PostgreSQL boot and migrations. Slow token entry, plus boot, passed 180 s. The guard correctly wrote the emergency marker, and compose's pre-ready emergency check aborted setup. This was a fail-safe outcome, not a defect in enrollment.
  - **Ruled out by timing:**
    - Codex's first-ranked cause, an empty or rejected secret. It would have failed within seconds.
    - The slim digest, which passes every pre-ready check.
    - The Create DPAPI change.
  - Attempt 2 took 59 s from claim to the first `PHASE`, token entry included.
- **Proposed fix (owner approval needed; heartbeat monitoring is a protected safeguard):**
  1. The control host writes the same `run/heartbeat` file from the moment it starts, through the prompts and boot. The guard then measures control-host liveness with its existing **90 s stale-heartbeat** rule instead of the 180 s no-heartbeat rule. The windows are unchanged and a dead process is still caught; nothing billable happens before Start.
  2. Recheck the emergency marker right after token input (Codex suggestion).
  3. A fixed-enum, secret-free `reason=` suffix on setup failures (`TOKEN_INPUT | EMERGENCY | INTERRUPTED | SALAD_CONFIG | CONTROL_HOST | SUPERVISOR_CONFIG | RECEIPT_KEYS | OUTPUT_DIR | OTHER`).

  Operator workaround without code changes: have both token values ready and paste each as a single line within about 1 min of `GUARD armed`.
- **Codex usage:** one medium-effort read-only diagnosis; the owner reported 13% weekly remaining before it.
- **Next exact action:** owner decision on the fix above, then one review round. No GPU run without approval.

## Fix for the attempt 3 setup-heartbeat failure (2026-11-26, owner-approved; no GPU run)

- **Change (Claude):** `6a2b49e4`, plus Codex review corrections in `2da2531e`.
  - **Setup heartbeat:** during live setup, the control host writes `run/heartbeat` itself, in the supervisor's ms format, through the token prompts and host boot. The guard's existing **90 s stale** rule then watches setup instead of the 180 s first-heartbeat rule.
    - It **stops at the startup deadline**, so a stalled prompt or boot goes stale and the guard retires the group.
    - It is **stopped before the supervisor takes over**, so it never covers Start, supervision or host cleanup. The supervisor's own beat follows its remote preflight, well inside 90 s.
    - It refuses to write through a hard link or non-regular file.
  - **Rechecks:** the emergency marker and startup deadline are rechecked right after token input, so a guard that fired during typing skips host boot.
  - **Reason codes:** setup failures print `FAIL SALAD_STEP4 stage=setup http=0 reason=<enum>` (`TOKEN_INPUT | EMERGENCY | INTERRUPTED | RUN_BINDING | SALAD_CONFIG | CONTROL_HOST | SUPERVISOR_CONFIG | OTHER`). The line never carries messages, paths, tokens or hashes.
  - **Cleanup:** a failure in `controlHost.stop()` no longer masks the original reason.
  - **Unchanged:** guard thresholds, startup and run windows, the 30 s fingerprint approval, certificate revocation, and the retirement paths.
- **Codex review (one round, medium, read-only):**
  - **P1 (beat ran past hand-off) and P2 (no deadline cap): fixed.**
  - **P3 link-write: fixed.**
  - **P3 rollback masking inside `startControlHost`:** left as is. It is still reported as `reason=CONTROL_HOST`.
  - **P3 test gaps:** partly covered by the deadline-cap and link tests. Live hand-off is covered by code structure, not by an end-to-end test.
  - Codex reported no path for secrets to leak.
- **Tests (Claude):** new `tests/cloud-ai/step4-setup-heartbeat.test.cjs`, 7 tests:
  - beat format and interval
  - stop at the deadline
  - link refusal
  - swallowed write errors
  - real-file parse
  - setup-reason tagging
  - a sanitized failure line with hostile error text
  
  Full `npm run test:cloud` with PostgreSQL 17 and OpenSSL: **277/277, 0 skipped**.
- **Next exact action:** owner approval for step 4 attempt 4 with the slim image and the same labeled-window sequence. Revoke the attempt 3 Access token and mint a fresh one for it.

## No-GPU end-to-end rehearsal of the live step 4 setup path (2026-11-26, owner-requested; no GPU, no real Salad call)

- **Harness:** `tests/cloud-ai/live-rehearsal/salad-fake-preload.cjs` (Claude; verification tooling).
  - It is loaded **only** through `NODE_OPTIONS=--require` inside the labeled rehearsal window, so it covers every Node process the real launcher starts, including the guard's emergency stop.
  - It replaces `fetch` with a per-process fake Salad API and refuses every non-loopback `net`/`tls`/`Socket`/`http`/`https` connection.
  - It logs Salad calls and attributes each `run/heartbeat` write to the setup or supervisor writer.
  - The fake `/start` either self-terminates the process after 15 s (`kill`) or freezes its event loop for 150 s (`stall`).
  - **Self-test:** example.com, 1.1.1.1, a raw `https` request to api.salad.com and a raw socket were all refused. The fake record passes the real `matchesLogPilot`.
  - **Safety:** there was no Create, so no real group existed. If the preload is missing, Node fails to start.
- **Real path exercised:**
  - `Invoke-SaladStep4.ps1 -Phase Run`, with the real guard and the masked prompts (the owner typed dummy token values).
  - The real DPAPI watchdog key, PostgreSQL 17 boot and migrations, the listeners, and the control host.
  - The setup heartbeat, the hand-off, then the supervisor's preflight, reservation, one-shot claim and Start.
- **Scenario A, terminated supervisor: PASS.**
  - **Setup beats:** 20 beats over about 195 s of token entry. That is the slow-entry case that tripped attempt 3, and this time there was no false trip.
  - **Hand-off:** the last setup beat was 1.3 s before the first supervisor beat, with **0** setup beats after hand-off.
  - **Supervisor:** `CONTROL_HOST_READY`, then `PHASE stopped instances=0`, then 2 supervisor beats.
  - **Start:** exactly 1, intercepted by the fake. Run `exit=1`, `GUARD left armed`.
  - **Guard:** `stale-heartbeat` **94 s** after the last beat.
  - **Emergency stop (fake):** stop, drain, delete, then 404 twice. It exits 1 only because revocation is unconfirmed without a control host, as known.
- **Scenario B, stalled (alive but frozen) supervisor: PASS.**
  - **Setup beats:** 5 setup beats, then supervisor beats from 7.6 s later (preflight included), with 0 setup beats after hand-off.
  - **Freeze:** 1 Start intercepted; the freeze began 12 s later, with **0 beats during the freeze**.
  - **Guard:** `stale-heartbeat` **92.2 s** after the last beat, **while the process was still alive**. It finished the fake retirement before the frozen process ended itself.
- **Aborted first attempt at B:** a garbled paste produced non-matching tokens.
  - The run failed safely at **`stage=preflight`** with **no Start**, so the token-hash check got a live test too.
  - The guard retired the fake group 96 s after the last beat.
  - It is archived as `step4-rehearsal-stall-aborted`.
- **Totals:** 0 connections blocked in any scenario, so nothing tried to reach the network. No Salad paths other than the fake group's were called.
- **Cleanup:** each scenario was archived (`step4-rehearsal-kill`, `-stall`, `-stall-aborted`) with its private PEM deleted. No control-host, guard or step4 PostgreSQL process is left. Not repeated, because it was already verified: the unit tests for the deadline cap, link refusal and reason codes.
- **Attempt 4 readiness (no changes to windows or the image):**
  - slim image `fd5cf275…` (pushed, private)
  - pilot TLS valid until Dec 3
  - no `step4` state directory present
  - the real-run wrappers now explicitly clear `NODE_OPTIONS`/`REHEARSAL_*`, so the fake can never be active in a live run
  - Owner tasks at run time: revoke the attempt 3 Access token, mint a fresh one, start the connector. Type or paste one clean line per prompt; a garbled paste fails safely at preflight but uses up the attempt.
- **Follow-up for Codex:** bracketed-paste handling in `maskedPrompt`, from Codex's attempt 3 diagnosis.
- **Collaboration rules:** reinforced in `C:\Users\FISHS\Projects\CLAUDE.md`, outside the repo; it covers all worktrees. Claude commands and reviews; Codex implements. Claude codes directly only for a critical intervention, an important correction or an exceptional circumstance, and tells the owner when Codex usage runs out.
- **Codex usage:** two medium-effort read-only runs this session (the attempt 3 diagnosis and the fix review). The owner reported 13% weekly remaining before them; the current figure is not visible to Claude.
- **Next exact action:** owner approval for live attempt 4.

## Step 4 live rehearsal, attempt 4 (slim image + setup heartbeat): reached operator approval; approval timed out (2026-11-26)

- **Pre-checks, all passed:**
  - Connector started at 17:50 in a labeled window.
  - Fresh Access token: `PASS ACCESS_TOKEN_BOTH_HOSTNAMES` (502 with it, 403 without).
  - Prepare: 17:52:49.
  - Create: group `slipupclipz-cloud-desktop-synthetic-step4-b74077` was **stopped and matched about 24 s after Create**.
- **Run.** This is the first time the full live path got this far:
  - `GUARD armed`, both prompts, `PASS SALAD_STEP4_CONTROL_HOST_READY`, `PHASE stopped`.
  - Start at 17:55:46; `deploying` twice; **`running` at 17:56:17, 31 s after Start**.
  - The worker's enrollment-key line appeared in the Salad logs, and the 30 s completeness check passed.
  - **`ENROLLMENT_APPROVAL group=… instance_id=… machine_id=… lease=6dd58750-… fingerprint=46605d53…`** was printed with the 16-hex prompt.
- **Outcome:** the **30 s approval window expired** before the owner could compare both IDs with the Salad portal and type the prefix.
  - The supervisor failed safe with `FAIL SALAD_STEP4 stage=operator-approval`: Stop at 17:57:33, deleted, absent twice; `retiredAt` 17:57:56; elapsed 130 s.
  - Receipt: `workerGeneration=null`, so **no certificate or worker generation was issued**. No `REVOCATION_UNCONFIRMED`.
  - `GUARD left armed` by design. The guard fired `stale-heartbeat` at about 17:59:30 against the already-deleted group and exited.
  - Claude confirmed the **group 404**; only the three older stopped groups remain.
  - Billable time was about 1.3 min Running, roughly $0.005; the owner should confirm the balance.
  - State is archived to `step4-attempt4/`, with the private PEM deleted.
- **Proven live for the first time:**
  - slim-image start in about 31 s
  - setup heartbeat hand-off under real Salad
  - the `cloudflared` forwarders' environment
  - the in-container key generation and fingerprint log line
  - Salad log attestation and completeness, and the operator prompt
  - supervisor and guard retirement after an approval timeout
- **Not yet proven:** operator approval, challenge and certificate issuance, `enrolled`/`mtls_accepted`, and certificate revocation after a successful enrollment.
- **Finding:** the 30 s approval window (`logConfig` caps `approvalTimeoutMs` at 30 s) is too short to compare two IDs manually in the portal and type the fingerprint prefix.
  - The owner asked Codex to design a safer, more usable approval procedure without weakening attestation freshness, generation fencing, certificate caps or deadlines. Codex is running a read-only design task (medium effort).
- **Next exact action:** review Codex's design, then the owner decides. No GPU run without approval.

### Operator approval redesign: Codex proposal and Claude review (2026-11-26; not implemented)

- **Codex proposal** (read-only, medium; `agent-inbox/claude/step4-operator-approval-design.md`):
  - For step 4 only, allow up to **120 s** for approval, ending **15 s before the startup cutoff** if that comes first. The step 3 default and cap stay at 30 s. Skip the prompt if 15 s or less remain.
  - Keep the mandatory 16-hex fingerprint entry and a single attempt.
  - Show the full instance and machine IDs on separate copyable lines, plus the actual time budget.
  - **Keep inventory and log polling running during the prompt** at the existing cadences, cancelling on drift.
  - Keep the existing post-answer sequence: `prepareGeneration`, fresh inventory, complete log re-read, then `controller.approve`.
  - Unchanged: the 60 s enrollment clock, the min(issue + 10 min, run deadline) certificate cap, migration 011 fences, the one-shot Start, and the 16 min startup / +2 min run windows.
- **Claude review:**
  - **Verified:** the post-approval re-verification already exists (`salad-step3-supervisor.cjs:428-435`). Polling is paused during the prompt (`:424`), and `logConfig` caps `approvalTimeoutMs` at 30 s (`:470`).
  - **Agreed:** the 120 s cap bounded by startup minus 15 s; the full-ID display and budget; one attempt; no extra "ready" gate; retire on any drift.
  - **Trade-off for the owner:** Codex's concurrent monitor during the prompt adds the most code and the most concurrency risk, for limited extra assurance.
    - A replaced instance or machine changes the IDs, which the fresh post-answer inventory check rejects.
    - A second fingerprint stays in the log window, which the complete post-answer re-read rejects.
    - What it adds is earlier retirement on drift, a few seconds to minutes sooner, with less idle billable time.
    - A minimal variant without the concurrent monitor keeps every safeguard, because all authorization still depends on the post-answer checks.
- **Next exact action:** the owner chooses the full or minimal variant. Codex implements it under file ownership, then Claude reviews and runs the suite plus the no-GPU rehearsal. No GPU run without approval.

## Operator approval window: Codex implementation, Claude review, no-GPU rehearsal (2026-11-26; owner-approved minimal variant)

- **Implementation (Codex, write-capable, medium):** `adff82a9`. Codex's sandbox cannot write this worktree, so it delivered `SlipUpClipz\step4-operator-approval.patch`, which Claude applied after `git apply --check`.
  - Step 4 approval budget = **min(120 s, startup remaining − 15 s)**. With 15 s or less left there is no prompt and the run fails closed (`operator-approval`). The step 3 cap stays at 30 s (`logConfig`).
  - Live compose passes `approvalTimeoutMs: 120000`.
  - `requireOperator` keeps the structured `ENROLLMENT_APPROVAL` line, then prints `instance_id:`, `machine_id:`, `fingerprint:` and `approval time available: N s (until HH:MM:SS local)` on separate lines. One exact 16-hex attempt.
  - Unchanged: the post-answer `prepareGeneration → fresh inventory → complete log re-read → approve`; polling stays paused during the prompt (minimal variant); the watchdog and guard; the 30 s log completeness check; the 60 s enrollment clock; the certificate cap; migrations; the one-shot Start; the windows; and retirement.
  - The operator steps in `docs/CLOUD_AI_WORKER_ENROLLMENT_FALLBACK.md` are updated, and the fake preload gains `REHEARSAL_MODE=approve` (plus `REHEARSAL_DRIFT=machine`).
- **Tests (Codex):** `tests/cloud-ai/step4-operator-approval.test.cjs`, plus `log-attestation`/`salad-step4` additions:
  - approval after 45 s, including the post-answer re-checks
  - a timeout at the budget
  - an incorrect fingerprint
  - machine drift during approval (retires through `poll` drift, with no approve and no challenge)
  - insufficient startup time (no prompt)
  - startup expiring during the final checks
  - the step 3 30 s cap
  - the console line format
- **Claude review:** 25 production lines in 3 files, checked against `salad-step3-supervisor.cjs:428-435`; no weakening found.
  - Focused tests: 40/40.
  - **Full `npm run test:cloud` with PostgreSQL 17 and OpenSSL: 293/293, 0 skipped.** Codex's own run had 4 failures and 8 skips, all from its sandbox (EPERM, `pg_ctl`, dependency access).
- **No-GPU rehearsal of the real approval path (Claude; fake Salad, loopback-only):**
  - The owner typed dummy tokens, then: `CONTROL_HOST_READY`, Start intercepted (1), the fake instance running, and the fingerprint event seen and confirmed complete.
  - The **prompt appeared at 18:22:23 with "120 s (until 18:24:23 local)"** and the separate ID, machine and fingerprint lines.
  - The owner **approved 53 s later** (after the old 30 s limit).
  - Post-answer fresh GET group, GET instances and complete log re-read, then authorization succeeded.
  - The 60 s enrollment window ran; with no worker it ended at `FAIL SALAD_STEP4 stage=enrollment-deadline` at 18:24:16.
  - Then stop, drain, delete and absence through the fake (`retiredAt` 18:24:36). No `ALERT`/`REVOCATION_UNCONFIRMED`. Receipt `workerGeneration=null`.
  - The guard fired `stale-heartbeat` afterwards and exited. 0 connections blocked; no leftover processes.
  - Archived to `step4-rehearsal-approve`, private PEM deleted.
- **Not covered live (unit-tested only):** machine drift *during* the prompt. The fake's drift mode starts 20 s after the first log read, before the prompt, because of the 30 s completeness check.
- **Housekeeping:** Codex's sandbox left the untracked `SlipUpClipz\.codex-step4-approval-snapshot\` (~55 MB repo copy) and `SlipUpClipz\step4-operator-approval.patch` in the main checkout. Both are untouched pending owner approval to delete.
- **Codex usage:** this session ran 3 read-only medium tasks, 1 write-capable medium task, and 1 accidental tiny task (a `task --help` invocation). The owner reported 13% weekly remaining before them; the current figure is unknown to Claude.
- **Next exact action:** owner approval for live attempt 5, with no image rebuild and unchanged windows.

## Step 4 live rehearsal, attempt 5: approval succeeded live; worker gave up before approval (2026-11-26)

- **Pre-checks:**
  - Claude stopped the expiring 17:50 connector; a fresh one ran from 18:31.
  - Token check with the rotated secret: `PASS` (502 with the token, 403 without).
  - Prepare: 18:34:38.
  - Create: group `slipupclipz-cloud-desktop-synthetic-step4-0bc64d`, stopped and matched about 16 s after Create.
- **Run:**
  - Start at 18:37:00; running at 18:37:32.
  - `ENROLLMENT_APPROVAL` with the new detail lines and "**approval time available: 120 s (until 18:40:17)**".
  - **The operator's 16-hex approval succeeded live** — the first time.
  - The 60 s enrollment window then ended with `FAIL SALAD_STEP4 stage=enrollment-deadline`.
  - Stop at 18:40:08; deleted; `retiredAt` 18:40:35. Receipt `workerGeneration=null`, so no certificate was issued. No revocation alert.
  - The guard fired `stale-heartbeat` and exited.
  - Claude confirmed the **group 404**; only the three older groups remain, and no leftover processes.
  - About 3 min Running, roughly $0.01.
  - Archived to `step4-attempt5/`, with `container-log.txt` and `run-transcript.txt`; the private PEM is deleted.
- **Worker evidence** (Salad log store, fixed lines only):
  - `forwarders_ready` at 02:37:21Z
  - the fingerprint at 02:37:21Z
  - **`enrollment_failed code=enrollment_network_failed` at 02:38:35Z**: 74 s into enrollment, during the approval wait, before the operator answered.
- **Root cause** (Codex read-only diagnosis, Claude-verified; `agent-inbox/claude/step4-attempt5-diagnosis.md`):
  - The worker client treats **any single transient transport failure** on a `/challenge` poll as terminal (`salad_enrollment_client.py:64-102,140-149`).
  - Roughly 11–29 earlier polls were almost certainly answered with 403 through Cloudflare, so the route, token and CA work.
  - The longer waiting phase (30 s completeness check plus up to 120 s approval), at one fresh tunnel connection every 2.5 s, made one blip fatal.
  - The failing hop cannot be identified from the available evidence.
  - Ruled out: the rate limit (429 → a different code), a persistent misconfiguration, and the prompt.
- **Proposed fix (owner decision; not implemented):**
  - A bounded consecutive-retry budget on `/challenge` only, reset by each valid 403, inside the startup deadline. TLS verification failures, unexpected HTTP responses and `/complete` stay terminal.
  - Sanitized fixed-enum failure phase and outcome codes in the worker output.
  - An optional fixed-format listener request counter.
  - The 4 s budget and 2.5 s cadence stay unchanged, so this is not a timeout increase.
- **Owner evidence request:** Cloudflare Zero Trust Access logs for the enroll app, 18:37–18:39, to see whether the failing request reached Cloudflare.
- **Next exact action:** owner approves the fix for Codex to implement. Then Claude reviews it and runs the suite plus a no-GPU rehearsal that includes a fault-injected `/challenge`. No GPU run without approval.

## Fix for the attempt 5 enrollment failure: bounded /challenge retry (2026-11-26, owner-approved; no GPU run)

- **Implementation (Codex, write-capable, medium):** `0c998a8d`. Delivered as `SlipUpClipz\step4-challenge-retry.patch` because the sandbox cannot write this worktree; Claude applied it after `git apply --check`.
  - `salad_enrollment_client.py`: on `/challenge` only, at most **2 consecutive** transient transport failures (`timeout`, `refused`, `reset`, `eof`, `tls_io`) are tolerated. The counter resets on each valid pending `403 pilot_enrollment_denied`. Each retry waits the normal 2.5 s and stays inside the existing startup deadline (min 300 s or startup).
  - **Still terminal:**
    - certificate verification and SAN mismatch (SAN mismatch is now raised as `SSLCertVerificationError`)
    - unexpected HTTP replies, including a non-403 reply whose body read fails
    - response-limit violations
    - any `/complete` failure, with no retry
    - the `other` outcome
  - `_REQUEST_TIMEOUT` 4 s and `_POLL_INTERVAL` 2.5 s are unchanged. Key, memfd and CA-pinning code is untouched.
  - **Worker output:**
    - new fixed `{"rehearsal":"challenge_retry","phase":…,"outcome":…,"consecutive":n}` lines
    - `enrollment_failed` gains `phase` (`connect | tls | http_write | http_read`), `outcome` and `transient_failures`
    - enum values and integers only; no line contains the attestation field
- **Claude review:** the classification, the terminal paths and the deadline handling were checked line by line; no safeguard is weakened.
  - The e2e test now runs the full real path with **exactly one injected TCP reset** before approval. It asserts the `challenge_retry` line, enrollment, and **mTLS acceptance of the issued certificate**, so it fully contains the earlier happy-path test.
- **Tests (Claude-run):**
  - Windows Python enrollment, key, orchestrator, probe, derive and push suites: **54/54 OK**.
  - **Linux, with the slim image's own Python 3.11.16 / OpenSSL 3.5.8** (unpacked rootfs, `unshare --root`): enrollment suites **27/27 OK**.
  - Full `npm run test:cloud` with PostgreSQL 17 and OpenSSL: **293/293, 0 skipped**.
- **The image must be rebuilt for a live run:** the client runs inside the container, and the slim derivation reuses v4's enrollment layer `5789626f…` byte-for-byte.
  - The pushed slim image `fd5cf275…` therefore still has the **old** client. Its `--verify` `modules_match_repo` would now fail, which is correct.
  - A new slim image needs the derivation to build a fresh enrollment layer from the repo modules (same pinned cloudflared and file modes), then a rebuild, `--verify`, Linux execution check, push, and re-pinning in `log-attestation.cjs`, `push_oci_layout.py` and the step 4 test.
  - **This requires owner approval** for the rebuild and push. The full v4 image stays untouched.
- **Housekeeping (owner decision):** Codex sandbox leftovers in the main `SlipUpClipz` checkout, all untracked: `.codex-step4-approval-snapshot\` (~55 MB), `step4-work-1038b8db\`, `step4-operator-approval.patch`, `step4-challenge-retry.patch`.
- **Codex usage:** 6 medium tasks this session (4 read-only, 2 write-capable) plus 1 accidental tiny task. The remaining weekly allowance is not visible to Claude.
- **Next exact action:** owner approves the slim image v2 rebuild and push, with Codex implementing the derivation change. Then a no-GPU check, then attempt 6 only with approval.

## Slim image v2 (bounded /challenge retry client): built, verified, pushed (2026-11-26, owner-approved; no GPU run)

- **Derivation (Codex, write-capable, medium):** `--cloudflared PATH` makes the slim build replace v4's reused enrollment layer with a fresh deterministic one, built by `derive_salad_probe_oci.layer(V4_FILES, cloudflared)`. That builder enforces the pinned cloudflared SHA-256, root:root, mtime 0, 0644 modules, 0755 `bin/cloudflared` and gzip mtime 0. Without the flag, v1 is unchanged. Claude reviewed and committed it.
- **Builds (Claude):**
  - **v1 rebuilt without the flag:** `fd5cf275…`, byte-identical (regression check).
  - **v2:** **`sha256:d78fffed2e0286358bad9665b9a472ced01bd65e142807d6b05eb28f1ed51c26`**, identical across two builds. 6 layers, **102.0 MB** compressed. The only new layer is the enrollment layer `b16ef886…` (19.96 MB).
  - Local layout: `D:\SlipUpClipz-GPU-Validation\salad-enrollment-slim-v2-oci`, plus a `-repro` copy.
- **Verification:**
  - `--verify` v2: **PASS, all 11 checks**, including `modules_match_repo`. Old v1 now fails `modules_match_repo`, which is correct.
  - **Linux:** v2 rootfs unpacked, run with `unshare --root`.
    - The image's `/opt/qwen/salad_enrollment_client.py` **contains the new retry code** (asserted).
    - Python 3.11.16 / OpenSSL 3.5.8, no torch, all 5 modules import, cloudflared 2026.11.2, CA bundle present.
    - The enrollment suites pass 27/27 under the image's interpreter.
- **Tests:**
  - Python suites under **Python 3.11 (the image version): 42/42 OK**.
  - **Open item:** under the host's default Python **3.10.11**, 4 new derivation tests error because `unittest.TestCase.enterContext` only exists from 3.11. This is a test-compatibility issue, not logic; follow-up for Codex.
  - Full `npm run test:cloud` with PostgreSQL 17 and OpenSSL and the v2 pin: **293/293, 0 skipped**.
- **Push:** `PASS OCI_PUSH`, uploading only the new enrollment layer and the config.
  - Independent check: the GHCR reader fetches v2 and v4 with **matching body digests** (v4 still 20 layers, 7,603 MB).
  - Anonymous token request: **401**, so the image stays private.
- **Pins (Claude, mechanical integration):**
  - `log-attestation.cjs` `step4Image` → v2, and the step 4 test pin.
  - `push_oci_layout.py` allowlists v2; v1 is kept and marked superseded.
  - `Invoke-SaladStep4.ps1 -Phase Push` → the `slim-v2-oci` layout.
- **Unchanged:** all security windows, approval, watchdog, certificate, revocation and retirement safeguards. The full v4 image is untouched.
- **Codex usage:** 7 medium tasks this session (4 read-only, 3 write-capable) plus 1 accidental tiny task. The current allowance is not visible to Claude.
- **Next exact action:** owner approval for live attempt 6 with slim v2. The same labeled-window sequence applies; revoke and mint a fresh Access token first.

## Step 4 live rehearsal, attempt 6 (slim v2): retry worked; worker rejected `/complete`; certificate expiry misclassified as compromise (2026-11-26)

- **Pre-checks:**
  - The owner accidentally rotated the tunnel token. Claude stopped the old connector, and a fresh one ran from 19:49.
  - Access token check: PASS (502 with the token, 403 without).
  - Prepare: 19:50:06.
  - Create: group stopped and matched about 21 s after Create.
- **Run:**
  - Start at 19:52:35; running at 19:53:53. The prompt opened about 19:54:38 and the operator approved at about 19:55:16.
  - Inventory polls every 15 s showed the same single running instance until 20:05:33.
  - Then `ALERT ATTESTATION_COMPROMISED`, `FAIL SALAD_STEP4 stage=attestation-drift`, Stop, delete; retired 20:05:58.
- **Worker log** (Salad; the same instance a2d6cec8 and machine 7d9fe4e9 on every line):
  - 19:53:45 `forwarders_ready` and the fingerprint.
  - **19:54:14 `challenge_retry phase=tls outcome=timeout consecutive=1`**: the slim v2 retry absorbed a blip that would have ended attempt 5.
  - **19:55:19 `enrollment_failed code=enrollment_response_invalid`**.
  - No `enrolled` or `mtls_accepted` line.
- **Answers to the owner's questions:**
  - The worker did **not** enroll and did **not** establish mTLS.
  - The server most likely issued and registered a certificate (the supervisor latched `issued`), which the worker rejected. The certificate was never used, and it expired naturally at about 20:05:19.
  - Receipt `workerGeneration=null`; no `REVOCATION_UNCONFIRMED`, so the closing invalidation was confirmed.
  - **No evidence of real drift.**
- **Cleanup (Claude):** group 404, only the three older groups remain; the guard fired `stale-heartbeat` and exited; no leftover processes. Archived to `step4-attempt6/` with the container log and transcript; private PEM deleted.
- **Root cause** (Codex read-only, medium; Claude verified the code; `agent-inbox/claude/step4-attempt6-diagnosis.md`):
  1. **The supervisor's `issued` latch** (`salad-step3-supervisor.cjs:441-446`) skips the 60 s deadline. It treats the natural certificate expiry (controller `issued` = unrevoked AND unexpired) as `attestation-drift`, which is a monitoring classification bug.
  2. **Worker `/complete` expiry check:** `expiresAt <= now_worker + 600 s` (`salad_enrollment_client.py:234`) against the server's `min(issueAt + 600 s, run deadline)` (`pilot-enrollment.cjs:107`). Live, the 600 s cap applied, and any worker-behind-issuer clock skew fails it. This is the leading candidate, unconfirmed because the error code is shared and the clock offset is not logged. The e2e test covers only the run-deadline cap.
- **Proposed minimal fixes (owner decision; not implemented):**
  - **Issuance ceiling:** a slightly shorter step 4 ceiling with an explicit skew margin (a tightening).
  - **Worker codes:** fixed predicate codes for `/complete` validation.
  - **Supervisor:** normal recorded expiry and an unissued cutoff end as non-compromise outcomes, while disappearance, unexpected revocation, inventory or machine drift and second fingerprints still raise COMPROMISED.
  - **Optional:** a server-observed mTLS acknowledgement, so an unaccepted credential is retired at the 60 s cutoff.
  - **Tests** per the diagnosis.
  - The client changes mean slim image v3 is needed for a live run.
- **Next exact action:** the owner decides on the fixes. No rebuild and no attempt 7 without approval.

## Fixes for attempt 6 (2026-11-26, owner-approved fixes 1-3; no GPU run)

- **Implementation (Codex, write-capable, medium, plus a low-effort race fix):** see the commit after `564af97a`. Delivered as `step4-attempt6-fixes.patch` and `step4-deadline-race.patch` in `SlipUpClipz\`; Claude applied both after `git apply --check`.
  1. **Credential lifetime:** step 4 lifetime is **min(issue + 540 s, run deadline)**, a 60 s skew margin below the worker's unchanged 600 s check. This tightens the cap. Other profiles keep 600 s.
  2. **Worker check codes:** `enrollment_response_invalid` now carries a fixed `check`:
     - for the challenge reply: `json`, `nonce`, `attestation` or `binding`;
     - for `/complete`: `generation`, `expiry_type`, `expiry_past`, `expiry_upper`, `certificate_pem` or `ca_pem`.
     
     Expiry failures also carry an integer `skew_bucket_s` clamped to ±600. The values are enum strings and integers only. A deadline-clipped timeout is now `enrollment_startup_deadline` (race fix).
  3. **Supervisor and controller:** `enrollmentState` binds `instance_id`/`machine_id`, requires exactly one row, and returns certificate existence, recorded expiry and revocation.
     - Unissued past the cutoff → `enrollment-deadline`.
     - An issued certificate past its **recorded** expiry → `credential-expired`, with no alert.
     - Revocation, a changed recorded expiry, a certificate disappearing early, inconsistent fields, and inventory or log drift after approval → `attestation-drift` with `ALERT ATTESTATION_COMPROMISED`.
     - API and DB errors keep `stage=poll`.
  4. **Compatibility:** the derive tests now run on Python 3.10.
- **Claude review:** the controller SQL, issuance ceiling, supervisor branches and worker checks were reviewed line by line, with no weakened check. `_response` guarantees a dict, so the new `.get()` calls are safe.
  - Claude found that `test_post_timeout_is_bounded_by_startup_deadline` failed 3/4 on Python 3.11, traced it to a real misclassification race, and had Codex fix it. It then passed 15/15 on both 3.10 and 3.11.
  - **Semantic note for the owner:** `credential-expired`, like the existing `captured`, ends as a **PASS**. Neither proves the worker used its certificate over mTLS. Live success must still be confirmed from the worker's `enrolled`/`mtls_accepted` log lines. The optional server-side mTLS acknowledgement (not approved) would close this.
- **Tests (Claude-run):**
  - Full `npm run test:cloud` with PostgreSQL 17 and OpenSSL: **305/305, 0 skipped**. This includes real loopback runs for step 3 and step 4 that reproduce attempt 6's issuer-ahead clock skew with the binding credential ceiling, and they enroll through mTLS.
  - Python suites: **OK on 3.10 and on 3.11**.
  - Linux run with slim v2's own Python 3.11.16 / OpenSSL 3.5.8 (unpacked rootfs): enrollment suites **31/31 OK** with the new code.
- **Image:** the worker client changed, so **slim image v3** (`--cloudflared` derivation, verify, Linux check, push, pin) is needed before a live run. This needs owner approval.
- **Codex leftovers** in the main `SlipUpClipz` checkout, all untracked: `.codex-step4-approval-snapshot\`, `step4-work-*`, and 5 `.patch` files. They are untouched pending the owner's decision.
- **Codex usage:** 10 tasks this session (8 medium, 1 low, 1 accidental tiny); the current allowance is not visible to Claude.
- **Next exact action:** owner approval for the slim v3 rebuild and push, then attempt 7 (separate approval).

## Slim image v3 (attempt 6 fixes in the worker): built, verified, pushed (2026-11-26, owner-approved; no GPU run)

- **Build (Claude, no code changes):** the existing derivation with `--cloudflared` produced **`sha256:60b531002fb6f860a72dd1be9aef7160d727e2de9a8c2bbedbe4120bb2c41372`**, identical across two builds. 6 layers, **102.0 MB**. The new enrollment layer is `7332d4a5…` (19.96 MB). Local: `D:\SlipUpClipz-GPU-Validation\salad-enrollment-slim-v3-oci`, plus `-repro`.
- **`--verify`:** v3 **PASS, all 11 checks**, including `modules_match_repo`. v2 now fails `modules_match_repo`, which is correct.
- **Linux check:**
  - v3 rootfs with the image's own Python 3.11.16 / OpenSSL 3.5.8.
  - Asserted that the in-image client contains the retry, `skew_bucket_s` and the `request_end >= deadline` race fix.
  - All modules import, cloudflared 2026.11.2, CA bundle present.
  - Enrollment suites: **31/31 OK**.
- **Push:** `PASS OCI_PUSH`, uploading only the new layer and the config.
  - The GHCR reader returns v3 and v4 with matching body digests.
  - Anonymous token request: **401** (private).
- **Pins (Claude, mechanical):**
  - `step4Image` → v3, and the step 4 test pin.
  - The push allowlist adds v3; v2 is kept and marked superseded.
  - `-Phase Push` → `slim-v3-oci`.
- **Full `npm run test:cloud`** with PostgreSQL 17 and OpenSSL, with the v3 pin: **305/305, 0 skipped**.
- **Next exact action:** owner approval for live attempt 7. Success must be confirmed from the worker's `enrolled`/`mtls_accepted` log lines, not only from PASS.

## Step 4 live rehearsal, attempt 7 (slim v3): **PASS: live enrollment and mTLS proven** (2026-11-26)

- **Pre-checks:**
  - Connector from 22:30; fresh Access token PASS (502 with it, 403 without).
  - Prepare: 22:31:39.
  - Create: stopped and matched about 27 s after Create.
- **Run:**
  - Start at 22:34:05; first instance 22:34:22; running 22:35:37.
  - The operator approval succeeded.
  - The supervisor ended with `reason=credential-expired` (natural expiry of the 540 s credential); stopped 22:46:32; retired 22:46:53.
  - Printed `PASS SALAD_STEP4_LOG_ATTESTED_SYNTHETIC`, `GUARD disarmed`, `Run exit=0`.
- **Independent verification (Claude, from the worker's own Salad log lines; the same instance `ae3e2830…` and machine `c9f6eabf…` on every line):**
  - 22:35:33 `forwarders_ready` and the fingerprint.
  - **22:37:15 `{"rehearsal":"enrolled"}`**: the worker received the issued certificate and validated generation, expiry (within its 600 s bound) and PEMs.
  - **22:37:16 `{"rehearsal":"mtls_accepted","tls":"TLSv1.3"}`**: a completed mutual-TLS handshake through the Cloudflare tunnel to the worker listener, which requires a verified client certificate.
  - That is authenticated transport at handshake level. **No application request is sent in step 4**; that is step 5.
  - The supervisor recorded the certificate's expiry and observed it at the next poll after about 22:46:15, matching issuance at about 22:37:15 + 540 s.
  - No compromise alert and no `REVOCATION_UNCONFIRMED`, so closing invalidation of the generation was confirmed. The credential had already expired naturally.
  - Receipt `workerGeneration=null`, the lifecycle worker field, which is separate from certificate registration.
  - **Group 404** confirmed independently; only the three older stopped groups remain.
  - The guard was disarmed by the launcher (no `emergency-requested` or `guard-result.txt`). No leftover guard, control-host or PostgreSQL processes.
  - Archived to `step4-attempt7/` with the container log and transcript; private PEM deleted.
- **GPU cost:**
  - This run: **10.9 min Running = about $0.036** at $0.200/h (12.2 min from instance appearance to stop, about $0.041, if deploying time were billed; Salad bills Running only).
  - Session live attempts 4–7 combined: about 27 min Running, **about $0.09**. Attempts 1–3 never ran.
  - The owner should confirm against the Salad balance.
- **Milestone:** worker enrollment via log attestation with mandatory operator approval, a short-lived credential and a live mTLS handshake through Access is **proven live for the synthetic pilot**. The production gates (IMDS identity, isolation, GPU-memory cleanup) are unchanged.
- **Next milestone prepared:** `docs/CLOUD_AI_STEP5_SYNTHETIC_GENERATION_PLAN.md` covers end-to-end synthetic voice generation: reused components, Codex work items, owner decisions A–C, and the sequence. The main decision is the startup window for the 7.6 GB model image.
- **Next exact action:** the owner decides plan items A–C. No implementation, build or GPU run until then.

### Step 5 decision A (anchor at running): design and adversarial review (2026-11-26; not implemented)

- **Owner decision:** anchor the attestation and approval windows at the bound instance first being observed `running`.
- **Codex design** (read-only, medium), reviewed by Claude; full text in `agent-inbox/claude/step5-running-anchor-design.md`:
  - a separate Create/Run admission window;
  - an immutable hard ceiling **H** = Run admission + 25 min, armed in the guard before Start, which becomes the absolute backstop instead of deadline + 15 min;
  - a one-shot **R** latch stored in a new pilot-only migration;
  - **A** = min(R + 5 min, H) for evidence, approval and enrollment;
  - **D** = min(H, A + 2 min) for the run and results, with the certificate at min(issue + 540 s, D);
  - DB fences on A and D;
  - strict retirement on any instance or machine change.
- **Claude disagreed with one element**, the post-R "logging challenge" in the fingerprint line. Per CLAUDE.md, Codex ran an adversarial review.
  - **Codex's verdict: optional hardening.** It accepts Claude's simpler `[S, A]` event window (lower bound at Start, as today) plus two small checks: the same instance and machine pair Running continuously through result commit, and `receive_time <= A`.
  - The strongest counter-example, a same-instance restart, already exists in step 4.
  - Claude rejected Codex's added `stream: stdout` requirement, because live Salad records carry no stream label.
- **Recommended final design:** the agreed clocks, the `[S, A]` window and the two small checks; the logging challenge is deferred. The numbers (30/25/5/2 min) are to be confirmed in the no-GPU rehearsal, especially whether 2 min after A covers model load plus generation.
- **Still open for the owner:** B (keep the synthetic audio, or record its hash and delete it) and C (budget, under $0.10 per attempt). Then Codex implements the step 5 work items under file ownership.

## Step 5 T1: running-anchored windows implemented (2026-11-26; no GPU run)

- **Codex (write-capable, medium)** delivered `step5-t1-running-anchor.patch` (13 files); Claude applied and committed it. Codex's own full-suite run had 1 failure and 3 skips, all from its sandbox (`pg_ctl` restricted token, missing `jose`).
- **What it adds:**
  - an opt-in `step5` profile with the running-anchor window mode;
  - `Invoke-SaladStep5.ps1` and `pilot-step5-control-host.cjs`;
  - migration `012_pilot_running_anchor.sql`, a one-shot R latch under the existing locks.
- **Window values:** named constants in `log-attestation.cjs` `step5Windows` (admission 30, H 25, A 5, tail 2, worker ceiling 55, setup 3 min).
- **Claude review:**
  - **Migration 012:** the latch requires the consumed Start claim, matching lease, group and H binding, `Start ≤ seen ≤ DB now < A`, and runs once. Approval is denied before the anchor exists; once anchored it requires the latched instance and machine and DB now before D. The permit expires at min(A, approval + 60 s). The certificate fence requires DB now before min(A, D) and expiry no later than min(now + 540 s, D). The non-anchored step 4 path is unchanged.
  - **Log check:** event time in [Start, A] and `receive_time` no later than A.
  - **Control host:** after binding, every inventory read requires the same single running instance and machine pair.
  - **Guard:** the step 5 backstop is H, from a create-only admission record written before the guard or supervisor starts, plus a monotonic-clock budget.
  - **Step 4:** the code is gated on `profile === 'step5'`, and step 4 group naming is unchanged.
- **Tests (Claude-run):** full `npm run test:cloud` with PostgreSQL 17 and OpenSSL: **315/315, 0 skipped**, including all existing step 3 and step 4 tests and the new step 5 and PostgreSQL anchor tests.
- **Next (pending owner go-ahead):**
  - **T2 (Codex):** the synthetic one-job source on the control host, the in-container job loop (assignment, reference, `worker.py` with pinned settings, upload), and a PASS that requires a control-host-verified result.
  - **Then (Claude):** a no-GPU rehearsal with a local worker.
  - **Then T3:** image v5, which needs owner approval to build and push.

## Step 5 T2: synthetic job over mTLS implemented (2026-11-26; no GPU run)

- **Codex (write-capable, medium)** delivered `step5-t2-job.patch` (13 files); Claude reviewed, applied and committed it. Codex's own suite run had 1 failure and 8 skips from its sandbox.
- **Control host** (`provider/step5-job.cjs`, step 5 only):
  - one job for the bound worker, using the pinned espeak synthetic reference (`reference.manifest.json`) and the fixed prompt;
  - the reference is served only to the bound execution;
  - exactly one result is accepted before D, through upload authorization and execution proof, while the bound pair is still the single running instance;
  - the result is verified with the existing strict `wav.cjs` checks (RIFF, PCM, mono, 24 kHz, 16-bit, 12 MB or less), a 0.3–30 s duration and a sha256 match;
  - it is stored privately with a receipt, and any second, late or wrongly bound result is rejected.
- **Container** (`salad_step5_job.py`):
  - after `mtls_accepted`: assignment, then reference (pinned-manifest check), then `worker.py --salad-step5` in an isolated subprocess (env stripped of tunnel credentials, Python network-deny hook), then upload;
  - output is fixed lines only: `assigned`, `generated`, `uploaded`, and `job_failed code=…`.
- **`worker.py`:** the `--salad-step5` flag checks for an RTX 3090 (the Salad class) instead of an RTX 4090, and uses **exactly** the pinned `SAMPLING`, ignoring model defaults. Temperature and subtalker temperature stay hard-coded at 1.05, with top_k 50, top_p 1.0 and repetition penalty 1.05.
- **PASS rule:** step 5 PASS requires `verified-result`. `credential-expired` or `captured` without a verified result is a non-compromise FAIL (`no-verified-result`). Step 4 semantics are unchanged.
- **Rehearsal stub:** a stub generator (a 0.5 s 440 Hz WAV) runs only with `SLIPUP_STEP5_REHEARSAL_STUB=1` and when no `SALAD*`, `TUNNEL_SERVICE_TOKEN_*` or pilot-host variables are present. It is therefore refused in any live container, and the real path refuses if the flag is set.
- **Tests (Claude-run):**
  - Full `npm run test:cloud` with PostgreSQL 17 and OpenSSL and **`SLIPUP_TEST_PYTHON` = Python 3.11** (the image's version): **332/332, 0 skipped**. This includes the real-mTLS step 5 job end-to-end test (disposable PostgreSQL, OpenSSL, Python job loop with the stub, result verified and stored), and the window, drift, H, PASS and FAIL cases.
  - Python suites: OK on 3.10 and 3.11.
- **Environment note:** with the host default Python **3.10**, the end-to-end test fails at `reference_failed`. The cause is pre-existing: `worker.py` `sha256()` uses `hashlib.file_digest`, which needs 3.11+. Production is unaffected (the image runs 3.11.16). Run the Node suite with `SLIPUP_TEST_PYTHON` set to 3.11.
- **No-GPU rehearsal:** the step 5 job path (enrollment, then mTLS, then assignment, reference, generation stub, upload, verification, storage, then PASS) was exercised end to end by the real loopback test above. The launcher, guard and window path was rehearsed earlier with the fake-Salad preload for step 4.
  - **Not yet exercised:** the full `Invoke-SaladStep5.ps1` launcher path under the fake-Salad preload with a local worker, and real Qwen generation (which needs the GPU image).
- **Next:** T3, **image v5** = v4 AI layers + the enrollment and job layer (repo modules + pinned cloudflared) + the `--salad-step5` worker. Built by Claude after a small Codex derivation change, then verified, Linux-checked, pushed and pinned as `step5Image`. Building and pushing **need owner approval**. Then attempt 1 of step 5, also with approval.

## Step 5 T3: image v5 built, verified, pushed and pinned (2026-11-27, owner-approved; no GPU run)

- **Derivation (Codex, write-capable, medium):** `tools/gpu-smoke/derive_salad_step5_oci.py`, reviewed and committed by Claude.
  - v5 = **all 20 pinned v4 layers reused byte-for-byte** + **one deterministic top layer** of current repo modules: `salad_host_preflight`, `salad_identity_probe`, `salad_enrollment_key`, `salad_enrollment_client`, `salad_enrollment_rehearsal`, `salad_step5_job`, `worker.py` and `generation_guard.py`.
  - The model, cloudflared and reference assets are inherited from v4 unchanged.
  - The step 5 group command pins `salad_enrollment_rehearsal.py --step5`, and the job loop runs only with that flag. Step 4's pinned command lacks it, and group commands are compared exactly.
- **Build (Claude):**
  - **`sha256:7f9cb21c7549135ed83423fde12dc2b8a21d89a9616ed335b4bf55c999e68fd5`**, identical across two builds (about 3.5 min each).
  - 21 layers, **7,603 MB** compressed; the new top layer is 16.5 KB.
  - Local: `D:\SlipUpClipz-GPU-Validation\salad-step5-v5-oci`, plus `-repro` (the reused blobs are hard-linked).
- **`--verify`: PASS, all 12 checks:**
  - blobs verified;
  - the pinned v4 layers and config;
  - the modules match the repo;
  - no new whiteouts (v4's legitimate whiteout for the CPython tarball stays in its own layer);
  - the cloudflared pin;
  - the model, model manifest and torch are present;
  - the espeak reference and its manifest are present;
  - user 10001 and the original entrypoint.
  
  Claude also confirmed that the image's model and reference manifests are identical to the repo's.
- **Linux check:** v5's top layer overlaid on slim v3's identical Python 3.11.16 rootfs (the full 7.6 GB unpack was avoided because C: has 7 GB free).
  - All modules import.
  - Asserted the `--step5` selection, the pinned sampling (top_k 50, top_p 1.0, repetition penalty 1.05, temperature 1.05), the stub guard and the client fixes.
  - Enrollment, client, orchestrator and step 5 job suites: **36/36 OK**.
  - Not covered: real torch/CUDA generation, which needs the GPU.
- **Push:** `PASS OCI_PUSH`, uploading only the top layer and the config; all 20 v4 blobs were already present.
  - The GHCR reader returns v5 with a matching body digest (21 layers).
  - Anonymous token request: **401** (private).
- **Pins (Claude, mechanical):** `log-attestation.cjs` `STEP5_IMAGE_DIGEST` = v5 (the placeholder is removed), and the push allowlist adds v5.
- **Tests:** full `npm run test:cloud` with PostgreSQL 17, OpenSSL and `SLIPUP_TEST_PYTHON` = 3.11: **333/333, 0 skipped**. Python suites OK on 3.10 and 3.11.
- **Live-run notes for step 5 attempt 1** (needs owner approval):
  - a **first-digest pending of up to about 10 min is expected** (v4 took about 10 min the first time). It falls in the 30 min admission window and is not billed;
  - a 7.6 GB pull of up to about 10+ min falls within H (25 min from Run admission);
  - the model load plus generation must fit the 2 min tail after A;
  - success is judged only by PASS with `verified-result`, plus the worker's `assigned`/`generated`/`uploaded` lines and the stored result receipt;
  - expected cost under $0.10.
- **Codex usage on step 5:** design, adversarial review, T1, T2 and T3 (5 medium tasks). The current allowance is not visible to Claude.

## Step 5 attempt 1 (image v5): generation succeeded on the GPU; the result was never accepted, because of a log-label filter bug (2026-11-27)

- **Pre-checks:**
  - Connector and fresh Access token: PASS.
  - Prepare: 00:13:28 (admission until 00:43:28).
  - **Create:** the group `…step5-1131d2` was created on Salad, but the CLI exited without printing `GROUP_ID`. The error happened between the POST and the follow-up GET, most likely the 10 s request timeout on a slow create; deferred per the owner. Claude recorded the UUID (`554d9e83…`) from an exact-name Salad read.
  - First-digest **pending lasted about 13 min** (to 00:26:55).
  - Claude ran a full read-only configuration check before Start: exact group, stopped/0, v5 image, the `--step5` command, probes (deep-equal), RTX 3090, resources, and all 7 env names with the non-secret values equal. All passed.
  - The connector was restarted at 00:30 to outlast H.
- **Timeline** (worker Salad logs + supervisor evidence; same instance `b9a388f2…` and machine `c76ffa92…` throughout):

  | Time | Event |
  |---|---|
  | 00:30:15 | Run admission; H = 00:55:15 |
  | 00:30:50 | Start |
  | 00:31:08 → 00:46:24 | deploying: **15 min download** |
  | 00:46:24 | **R**; A = 00:51:24, D = 00:53:24 |
  | 00:46:16 | `forwarders_ready` and the fingerprint |
  | 00:48:31 / 00:48:32 | **`enrolled`** / **`mtls_accepted` TLSv1.3** |
  | 00:48:34 | **`assigned`** |
  | (implied) | reference downloaded and pinned-verified |
  | **00:49:03** | **`generated` gen_seconds=27.597 (model load + Qwen generation on the RTX 3090), duration_s=1.92** |
  | 00:49:03 → 00:53:24 | **no `uploaded`** |
  | 00:53:24 (= D) | `job_failed code=deadline` |
  | | Supervisor: `FAIL SALAD_STEP5 stage=no-verified-result`; stopped 00:53:25; retired 00:53:47 |
- **Progress by stage:** enrollment and mTLS ✅; assignment ✅; reference download ✅; model load + Qwen generation ✅; result upload ❌ (never accepted); result validation not reached. No result was stored (`step5-media` is empty).
- **The deadline was NOT the cause:** generation finished 4 min 21 s before D.
- **Root cause (Claude, code-verified):**
  - The worker's upload loop retries on `{"pending":true}`; a non-200 would have produced `upload_failed`, which was not seen. The control host therefore kept answering pending.
  - Its independent execution proof `processExit` (`netlify/lib/cloud-ai/provider/step5-job.cjs`) **skips every log item without `labels.stream === 'stdout'`**.
  - Live Salad log records carry no `stream` label (confirmed in attempt 5), so the worker's `generated` line was never observed. The proof stayed pending until D.
  - All step 5 test fixtures and the fake preload include `stream: 'stdout'`, so the tests passed.
  - This is the requirement Claude rejected in the step 5 adversarial review; the enrollment attestation correctly accepts an absent label (`log-attestation.cjs:125`).
- **Secondary risk (not proven to have fired):** `processExit` also requires `gen_seconds*1000 <= generatedAt − referenceAt + 1000`, where `generatedAt` is the Salad log time and `referenceAt` the Windows control-host time. Here 27.6 s of generation against roughly 28 s elapsed leaves only about 1 s of cross-clock tolerance. Attempt 6 showed real clock skew between the hosts.
- **Cleanup:**
  - Group **404** (Claude-confirmed); only the three older groups remain.
  - The guard fired `deadline` at H after the supervisor had already retired the group, then exited. No leftover processes.
  - No `ALERT` or `REVOCATION_UNCONFIRMED`, so the closing invalidation was confirmed. The certificate (issued about 00:48:31) was capped at D. Receipt `workerGeneration=null`.
  - Archived to `step5-attempt1/` (container log and transcript); private PEM deleted.
  - **Cost:** about 7.0 min Running, roughly $0.023.
- **Proposed minimal fix (owner approval; Codex, low effort):**
  - accept an absent `stream` label in `processExit` while still rejecting an explicit non-`stdout` value, matching `createLogObservation`;
  - make the step 5 fixtures and the fake preload live-shaped (no `stream` label), with a regression test;
  - optionally widen the generation-time cross-clock tolerance from 1 s to a small bounded value (for example 5 s), owner's call.
  - This changes the control host only, not the image, so v5 stays valid. Deferred: the Create timeout handling.

### Step 5 attempt 1 fix: stream-label filter (2026-11-27, owner-approved; no GPU run)

- **Codex (low effort) patch, reviewed and committed by Claude.** `processExit` in `step5-job.cjs` now applies the enrollment rule: it rejects an explicit non-`stdout` stream and accepts an absent label. That is a one-line change.
- **Tests:** the step 5 fixtures and the fake preload now emit label-less records, matching live Salad. There are two new regression tests (a label-less record is accepted and commits once; an explicit `stderr` record stays pending), and the loopback e2e is renamed for label-less logs.
- **Unchanged:** the 1 s cross-clock tolerance on `gen_seconds`, per the owner's decision.
- **Image:** control-host-only change, so image v5 (`7f9cb21c…`) stays valid with no rebuild.
- **Tests (Claude-run):** full `npm run test:cloud` with PostgreSQL 17, OpenSSL and `SLIPUP_TEST_PYTHON` = 3.11: **334/334, 0 skipped**, including the label-less real-mTLS loopback e2e. Codex's sandbox could not run Python 3.11, so Claude ran it.
- **Deferred:** the Create timeout handling.
- **Next exact action:** owner approval for step 5 attempt 2 with the same image and windows. The first-digest pending should not recur, because v5 is already validated by Salad.

## Step 5 attempt 2: false compromise alert from Salad log timestamp skew (2026-11-27)

- **Pre-checks:**
  - Fresh connector at 01:03:58; Access token PASS.
  - Prepare: 01:05:32 (admission until 01:35:32).
  - **Create printed `GROUP_ID` this time**; the group was stopped about 30 s after Create (v5 already validated).
  - Claude's full configuration check passed before Start.
- **Timeline** (evidence + worker Salad logs; instance `34637ca4…`, machine `dee84a34…`):

  | Time | Event |
  |---|---|
  | 01:06:48 | Run admission; H = 01:31:48 |
  | 01:07:14 | Start |
  | 01:07:30 → 01:28:31 | deploying: **a 21 min download** (attempt 1 took 15) |
  | **01:28:31** | first `running`; **R latched correctly** (`runningAnchor` in evidence). R + 5 min > H, so **A = D = H = 01:31:48**, leaving only 3.3 min |
  | **01:28:32** | `reason=poll`, then `ALERT ATTESTATION_COMPROMISED`, `FAIL SALAD_STEP5 stage=poll http=0`; stopped 01:28:33; retired 01:28:54 |
- **Root cause (Claude, verified against the raw records):**
  - Salad stamped all four worker records with a `receive_time` **before** their event `time`, by 0.6–1.1 s. **The fingerprint event:** time `09:28:30.686572Z`, receive_time `09:28:29.5658304Z`, so **−1121 ms**. The GPU node's clock ran ahead of Salad's log collector.
  - `createLogObservation` (`log-attestation.cjs:132`) requires `receive_time >= time` and threw `log_attestation_denied`.
  - Before approval this is not mapped to drift, so it surfaced as the generic `poll` stage. `poll` counts as compromised, hence the ALERT.
  - **Not** an API timeout (http=0), **not** a DB error, and **not** an anchor problem (the latch succeeded). **Not** a real attestation inconsistency either: one instance and machine, one fingerprint, the correct lease.
  - In step 4 attempts 6–7 and step 5 attempt 1, receive_time was about 1 s **after** time, so this check never fired before.
- **Second finding:** the download took **21 min against H = 25 min**, leaving only 3.3 min for evidence, approval, enrollment and the job (attempt 1 needed about 3 min from R to `generated`). A slower pull could leave no window at all.
- **Cleanup:**
  - Group **404** (Claude-confirmed); only the three older groups remain.
  - The guard fired `stale-heartbeat` after the supervisor exited, then exited; no leftover processes.
  - No `REVOCATION_UNCONFIRMED`. No enrollment occurred and no result was stored (`step5-media` empty).
  - Archived to `step5-attempt2/`; private PEM deleted.
  - **Cost:** about 2 s Running, effectively $0.00 (download unbilled).
- **Proposed fixes (owner decisions; Codex to implement):**
  1. **Bounded skew tolerance** in `createLogObservation`: accept `receive_time >= time − K` with a small fixed K (for example 5 s) instead of strict ordering. Every other check stays unchanged: event time in [S, A], receive_time no later than A, labels, lease, one fingerprint, completeness. This applies to step 4 and step 5. It is a bounded relaxation of a timestamp sanity check, not of identity, freshness or approval.
  2. **Classification:** a log-evidence rejection before approval is a non-compromise attestation failure (FAIL without the ALERT), while real drift keeps the ALERT. Optional, owner's call.
  3. **Raise H** from 25 to about 35 min so a 15–21+ min unbilled pull still leaves the 5 + 2 min window. This only lengthens the unbilled pull budget; billing starts at Running and A/D stay anchored at R.
- **Next exact action:** the owner decides on 1–3. No image rebuild is needed; these are control-host changes.

### Step 5 attempt 2 fixes (2026-11-27, owner-approved all three; no GPU run)

- **Codex (low effort) patch, reviewed and committed by Claude (6 files).**
  1. **Skew tolerance:** a single constant `logReceiveSkewMs = 5000`. The enrollment evidence (`createLogObservation`) and the step 5 result proof (`processExit`) accept `receive_time >= time - 5 s`. Every other bound is unchanged: time in [S, A], receive_time no later than A, labels, lease, v, one fingerprint, completeness, and the 1 s `gen_seconds` tolerance.
  2. **Classification:**
     - a log-evidence rejection before approval ends as `attestation-evidence-invalid`, a FAIL that is not in the compromised set, so no ALERT;
     - after approval it stays `attestation-drift` with the ALERT;
     - inventory, instance or machine drift once bound stays `attestation-drift` with the ALERT, for step 4 and step 5 (step 4 pre-approval drift was `poll` before, which was also compromised, so the ALERT behaviour is unchanged);
     - API and DB errors keep `poll`.
  3. **Windows:** step 5 `hardCeilingMs` is 35 min (was 25) and `workerCeilingMs` is 70 min (was 55, so it still covers admission 30 + H 35). A, the tail and admission are unchanged.
- **Tests (Claude-run):** full `npm run test:cloud` with PostgreSQL 17, OpenSSL and Python 3.11: **338/338, 0 skipped**. These include the −1121 ms skew being accepted, −5001 ms being rejected, the result proof with skew, pre-approval rejection without an ALERT, and post-approval and inventory drift still raising the ALERT.
- **Image:** control-host only, so image v5 stays valid and nothing was rebuilt.
- **Next exact action:** owner approval for step 5 attempt 3.

## Step 5 attempt 3: generation succeeded; the result proof was REJECTED (cross-clock check) (2026-11-27, 01:45–02:01)

- **Pre-checks:**
  - Fresh connector at 01:41:45; Access token PASS.
  - Prepare: 01:42:45.
  - Create printed `GROUP_ID`; stopped at 01:43:17.
  - Claude's full configuration check passed.
- **Timeline** (evidence + worker Salad logs; instance `a55e497f…`, machine `c64f8449…` throughout):

  | Time | Event |
  |---|---|
  | 01:45:01 | Admission; **H = 02:20:01** (35 min) |
  | 01:45:29 | Start |
  | 01:45:46 → 01:53:46 | deploying: an **8 min download** (attempt 1 took 15, attempt 2 took 21) |
  | **01:53:46** | R; A = 01:58:46; D = 02:00:46 |
  | 01:53:33 | `forwarders_ready` and the fingerprint |
  | 01:54:56 / 01:54:58 | **`enrolled`** / **`mtls_accepted` TLSv1.3** |
  | 01:55:00 | **`assigned`** |
  | 01:55:29 | **`generated` gen_seconds=27.599, duration_s=1.44** |
  | **01:55:35** | **`job_failed code=upload_failed`** |
  | 02:00:46 | Supervisor: `FAIL SALAD_STEP5 stage=no-verified-result http=0` (no ALERT); stopped 02:00:47; retired 02:01:10 |
- **What changed since attempt 2:**
  - the skew fix worked: evidence was accepted with receive_time **+3.5 to +5.4 s** after the event time;
  - the operator approval and enrollment worked;
  - the result was **rejected** about 6 s after generation (once the `generated` line became visible in Salad), instead of staying pending until D, so the stream-label fix worked.
- **Root cause (Claude, from the code and this evidence; the exact branch is NOT confirmed):**
  - `processExit` (`netlify/lib/cloud-ai/provider/step5-job.cjs`) `throw denied()`s on several checks. The route returns an error, the worker raises `ValueError('status')`, and that becomes `upload_failed`.
  - The two checks consistent with this evidence both compare a **Salad clock with the Windows control-host clock**:
    - (a) `status.gen_seconds*1000 > generatedAt − referenceAt + 1000`: `generatedAt` is the Salad **event** time, `referenceAt` the **control host** time, with only **1 s** of tolerance (owner decision). If the node event clock is about 1 s or more behind the host clock, this fails for an honest 27.6 s generation.
    - (b) `receivedAt > end`: Salad **receive** time compared with the control host's `now()`. If the collector clock is ahead of the host, this fails.
  - Live evidence shows Salad's node and collector clocks differ by **−1.1 s (attempt 2) to +5.4 s (attempt 3)**, so 1 s cross-clock tolerances are not reliable.
  - The denial reason is not logged, so which branch fired cannot be distinguished.
- **Retirement and cleanup (Claude-verified):**
  - Group **404**; only the three older groups remain.
  - No `ALERT` or `REVOCATION_UNCONFIRMED`, so the closing invalidation was confirmed. The credential was issued at about 01:54:56 and capped at D = 02:00:46.
  - Receipt `workerGeneration=null`; no result stored (`step5-media` empty).
  - The guard fired `stale-heartbeat` after the supervisor exited, then exited. No leftover guard, control-host or PostgreSQL processes.
  - **The Cloudflare connector was stopped** (no `cloudflared` running).
  - Archived to `step5-attempt3/` (container log and transcript); **no `retirement-private.pem` remains** anywhere under `cloud-ai-pilot-control`.
- **Cost:** about 7.0 min Running, roughly $0.023. Step 5 total so far: attempt 1 (about 7 min) + attempt 2 (about 0) + attempt 3 (about 7 min) = **about $0.05**.

## RESUME HERE (state as of 2026-11-27 02:05; owner returns in about 10 h)

**Nothing is running:** no Salad group except the three older stopped ones, no connector, no guard, and no control host. No GPU run may start without owner approval. No Codex work was spent after attempt 3.

**Proven live so far:**
- step 4 enrollment and mTLS (attempt 7);
- step 5: running-anchored windows; 8–21 min pulls inside H = 35 min; log evidence with the skew tolerance; operator approval; enrollment and mTLS; job assignment; the pinned reference download; **Qwen generation on the RTX 3090 (about 27.6 s including model load, 1.4–1.9 s of synthetic audio)**.

**Remaining blocker:** the step 5 result proof (`processExit`) uses cross-clock comparisons with tolerances of 1 s or less.

**Exact next steps:**
1. **Owner decision:** fix `processExit` so that no check compares a Salad clock against the control-host clock with a 1 s or tighter tolerance. Proposed (Codex, low/medium effort, control host only, no image rebuild):
   - **Generation-time check:** compare `gen_seconds` within **one clock domain**, using the worker's own `assigned` and `generated` Salad event times (both on the node clock). That means requiring `generated.time − assigned.time ≥ gen_seconds − 1 s`, instead of mixing in the host's `referenceAt`; or else apply the same bounded 5 s skew constant.
   - **`receivedAt > end`:** apply the existing 5 s `logReceiveSkewMs`, or drop it in favour of `receivedAt < D` with the skew constant.
   - **Diagnostics:** add a **fixed-enum denial reason** returned to the worker and logged, for example `exit_time_order`, `exit_receive_late`, `exit_gen_time`, `exit_labels`, `exit_duration`, so the next failure is self-explaining.
   - **Tests:** with live-shaped skews of −1.1 s and +5.4 s, and the attempt 3 values (assigned 01:55:00, generated 01:55:29, gen 27.599 s).
   - The owner kept the 1 s tolerance earlier; the attempt 3 evidence suggests revisiting it.
2. Claude reviews it and runs the full suite: `npm run test:cloud` with `SLIPUP_CLOUD_TEST_PG_BIN="C:\Program Files\PostgreSQL\17\bin"`, `CLOUD_AI_TEST_OPENSSL="C:\Program Files\Git\usr\bin\openssl.exe"` and **`SLIPUP_TEST_PYTHON` = Python 3.11** (`py -3.11`). The last result was 338/338, 0 skipped.
3. Step 5 attempt 4, with owner approval, using the same procedure:
   1. fresh connector (start it at most about 7 min before Run, since H is 35 min and the connector lasts 45);
   2. revoke and remint the Access token;
   3. token check (502/403);
   4. Prepare (`Invoke-SaladStep5.ps1 -Phase Prepare -TlsDirectory …\step4-tls`);
   5. Create, with Claude watching Salad by name. If `GROUP_ID` is missing, record it from an exact-name read; the Create timeout fix is still deferred;
   6. Claude's full configuration check;
   7. Run with approval.
   
   Success means PASS with `verified-result`, plus the worker lines `assigned`/`generated`/`uploaded` and the stored `step5-media` result and receipt.

**Key paths and state:**
- Step 5 image v5: `sha256:7f9cb21c7549135ed83423fde12dc2b8a21d89a9616ed335b4bf55c999e68fd5` (pushed, private, pinned).
- The pilot TLS in `%LOCALAPPDATA%\SlipUpClipzDev\cloud-ai-pilot-control\step4-tls` is valid until Dec 3.
- Window wrappers (no secrets) are committed in `tools/desktop-cloud-preview/operator-windows/`: `Step1-Connector.ps1`, `Test-PilotAccessToken.ps1`, `Step5-Create.ps1`, `Step5-Run.ps1` and `Rehearsal-Run.ps1`. Run them with `Start-Process powershell.exe -ArgumentList -NoProfile,-ExecutionPolicy,Bypass,-File,<path>`. They write their transcript and token-check results next to the script, so copy them to a scratch folder first if you prefer not to write into the repo. The step 4 wrappers are not committed.
- **Deferred:** Create-timeout handling; bracketed-paste handling in the masked prompt; the optional server-side mTLS acknowledgement; and removing the Codex sandbox leftovers in the main `SlipUpClipz` checkout (`.codex-step4-approval-snapshot\`, `step4-work-*` and similar work-copy folders, and the `.patch` files), on the owner's go-ahead.
- **Codex usage:** a large share was used on step 5 (design, adversarial review, T1, T2, T3, plus three fix tasks); the current allowance is not visible to Claude, so the owner should check it before the next task.

### Step 5 attempt 3: root-cause analysis of the rejected result (2026-11-27 12:05; Claude, no Codex, no GPU)

- **State check:** no `cloudflared`, no pilot, guard, supervisor or rehearsal processes, no `step4`/`step5` state directories, and no `NODE_OPTIONS`. Salad has only the three older stopped groups (0 instances).
- **Inputs:**
  - the attempt 3 **raw Salad records**, re-fetched and saved with the fingerprint redacted: `agent-inbox/claude/step5-attempt3-raw-items.json`;
  - the archived evidence: binding instance and machine, and D;
  - the repo's unmodified `processExit`, loaded with an export shim.
- **Timing facts** (node clock N, collector clock C):
  - `assigned` at N 09:55:00.011;
  - `generated` at N 09:55:29.653, **ingested at C 09:55:35.026**;
  - `job_failed upload_failed` at N 09:55:35.514.
  
  The rejection needs the record to be visible, so it came from the **first query that saw `generated`**, within about 0.49 s of ingestion. The node clock is at most 0.49 s ahead of the collector; the +5.4 s gap is ingestion delay.
- **Host clock:** Windows Time service **not running** (`w32tm`: service not started). Measured now: host **0.65–0.89 s ahead** of the Salad API clock (22 Date-header second flips).
- **Excluded:**
  - **WAV checks:** they run before the log proof, so a bad WAV fails on the first upload (about 55:29.7), not at 55:35.5.
  - **Inventory drift and credential-inventory failure:** any error in the step 5 inventory wrapper sets `drifted`, which the supervisor turns into `attestation-drift` + ALERT. That did not happen.
  - **The 1 s `gen_seconds` tolerance:** replaying the real record accepts at host-minus-node skews of 0 to +1.5 s with a reference-serve delay of 0.2–1.5 s. It only denies at +2 s or more combined with a slow reference fetch. The measured skew is about +0.75 s, so **it did not cause the failure**.
  - Labels (all match the binding), item shape (`json_log`, `severity`, no `text_log`), the duration (1.44 s), and `runDeadline`.
- **Root cause:**
  - `processExit` rejects `receivedAt > end` with **zero tolerance** across clocks.
  - In `step5-job.cjs` the route captures `const end = now()` **before** `readExecutionLogs(...)`, and `readLogItems` rounds the query end **up** to the next whole second.
  - A record ingested **while the query is in flight** is returned with `receivedAt > end` and denied. This happens even with perfectly synchronized clocks, and a host behind the collector widens the window.
  - Replay with synchronized clocks: `end = receivedAt − 0.05 s` → DENIED; `end = receivedAt` → ACCEPT. Host 0.5 s behind → DENIED at every reference lag.
  - This matches the 0.49 s rejection window exactly.
  - **Confidence:** strongest supported cause; the denial branch was not logged.
- **Recommended fix (owner approval; Codex, low effort; control host only; no image rebuild):**
  1. In `processExit`, replace the zero-tolerance `receivedAt > end` with `receivedAt > end + logReceiveSkewMs` (the existing 5 s constant), or capture `end` **after** the query returns. Keep `receivedAt < runDeadline` and every other check.
  2. Add a **fixed-enum denial reason** to the step 5 result route (`exit_time_order`, `exit_receive_late`, `exit_gen_time`, `exit_labels`, `exit_shape`, `exit_duration`, `exit_duplicate`, `authorize_*`, `write`). Write it to a control-host evidence file in the run directory and to the supervisor output. The worker image is unchanged, so its line stays `upload_failed`.
  3. **Tests on the captured real records** (`step5-attempt3-raw-items.json`):
     - accept with `end = receivedAt − 0.3 s` (the race);
     - accept at host skews −0.5 s and +0.75 s;
     - still deny a record received after D, a label mismatch, a second `generated` record, and a duration mismatch.
- **Owner action (optional, system setting):** start Windows Time (`w32time`) on the control host so its clock is NTP-synchronized. That shrinks every cross-clock margin.
- **Next exact action:** the owner approves the fix → Codex implements → Claude reviews, replays the real records and runs the full suite (Python 3.11) → owner approves attempt 4 (image v5, same procedure).

### Step 5 result-proof race fix (2026-11-27, owner-approved; no GPU run)

- **Codex (low effort) patch, reviewed and committed by Claude:**
  - `processExit` now allows `receivedAt <= end + logReceiveSkewMs` (5 s), fixing the end-captured-before-query race.
  - Every other check is unchanged, now as separate named denials: shape, time order, run deadline, labels, duration, the 1 s gen-time tolerance, and duplicate. The WAV, sha256 and authorization checks are unchanged.
  - Each denial is recorded with a **fixed enum** (no audio, paths, keys or tokens) in `step5-media/result-denials.jsonl`, and shown as `reason=<enum>` on the `no-verified-result` FAIL line.
  - Worker-facing responses are unchanged, so image v5 stays valid and nothing was rebuilt.
- **Claude replay of the real attempt 3 records through the patched verifier:**
  - **accepted:** the race (`end` = receivedAt − 0.3 s and − 0.05 s); host 0.5 s behind; host 0.75 s ahead (measured);
  - **denied with the right enum:** received after end + 5 s (`exit_receive_late`); at or after D (`exit_run_deadline`); wrong machine (`exit_labels`); duration mismatch (`exit_duration`); gen time beyond elapsed + 1 s (`exit_gen_time`); a second distinct record (`exit_duplicate`).
- **Full suite:** `npm run test:cloud` with PostgreSQL 17, OpenSSL and Python 3.11: **349/349, 0 skipped**.
- **Next exact action:** owner approval for step 5 attempt 4 (image v5, the procedure in RESUME HERE).
  - **Optional:** start the Windows Time service first to narrow cross-clock margins.
  - **Success** means PASS `verified-result`, the worker's `uploaded` line, and `step5-media/result.wav` + `receipt.json` saved locally for listening.

## Step 5 attempt 4: stopped at preflight before Start (2026-11-27 15:14; $0)

- **Access token:** three STEP 2 checks returned **401 with the token** (the credentials were not recognised, so likely a revoked or stale pair). The owner created a brand-new token and updated the policy. The first connector had expired (13:36), so a fresh one ran from 15:11:26.
- **New-token check:** `PASS` (502 with it, 403 without); id 39 and secret 54 characters, matching Cloudflare's current `cfast_` secret format.
- **Prepare and Create:** Prepare at 15:13:06; Create; stopped at once. Claude's full configuration check passed at 15:14:05: exact group, stopped/0, v5 image and `--step5` command, deep profile match, RTX 3090, all 7 env names with the non-secret values equal, and both token values well-formed.
- **Run:** `GUARD armed`, masked prompts, `PASS SALAD_STEP5_CONTROL_HOST_READY`, `PHASE stopped instances=0`, then **`FAIL SALAD_STEP5 stage=preflight http=0`** at about 15:14:51. **Start was never sent.**
- **Likely cause** (not directly provable; the group and its env are now deleted):
  - Preflight's only check not covered by Claude's configuration check is the **typed token hashes versus the group's stored token values**.
  - So the Access token typed in **Run** almost certainly differed from the one typed in **Create**, for example the old token in one window and the new token in the other.
  - Group-age and window checks are ruled out: same timing as earlier passing attempts, and `PHASE stopped instances=0` shows the inventory was fine.
- **Cleanup:**
  - The guard fired `stale-heartbeat`, ran the emergency stop, and the group is **404** (Claude-confirmed). Only the three older groups remain.
  - No enrollment, credential or result.
  - Archived to `step5-attempt4-preflight/`; private PEM deleted.
  - **Cost $0.**
- **Next exact action:** owner approval for attempt 5 with the same procedure. Restart the connector so Run starts within about 7 min of it, and type the **same new token** in all three windows (STEP 2, Create and Run).

## ✅ MILESTONE: Step 5 attempt 5 PASSED: first end-to-end synthetic cloud Qwen generation, independently verified (2026-11-27 15:20–15:32)

- **Procedure:**
  - fresh connector 15:18:21;
  - **new Access token** (`cfast_` secret format) PASS on both hostnames (502 with it, 403 without), with the same pair typed in STEP 2, Create and Run;
  - Prepare 15:19:08;
  - Create, stopped at once;
  - Claude's full configuration check passed 15:20:02;
  - Run 15:20:12;
  - operator approval within the 120 s window.
- **Timeline** (supervisor evidence + worker Salad logs; instance `a7a60730…`, machine `766c8305…` throughout):

  | Time | Event |
  |---|---|
  | 15:20:13 | Admission; H = 15:55:13 |
  | 15:21:10 | Start |
  | 15:21:41 → 15:30:12 | deploying (8.5 min, unbilled) |
  | **15:30:12** | R; A = 15:35:12; D = 15:37:12 |
  | 15:30:07 | `forwarders_ready` and the fingerprint |
  | 15:31:32 | **`enrolled`** |
  | 15:31:33 | **`mtls_accepted` TLSv1.3** |
  | 15:31:34 | **`assigned`** |
  | **15:31:59** | **`generated` gen_seconds=23.891, duration_s=1.84** |
  | **15:32:04** | **`uploaded`** |
  | 15:32:05 | control-host receipt `acceptedAt` |
  | 15:32:13 | supervisor `reason=verified-result` |
  | | stopped 15:32:15; deleted; retired 15:32:36 |
  
  Terminal: `PASS SALAD_STEP5_LOG_ATTESTED_SYNTHETIC`, `GUARD disarmed`, `Run exit=0`.
- **Independent verification (Claude):**
  - **Receipt:** `step5-media/receipt.json`, with generation, lease, instance, machine, runDeadline, job, execution, receipt ID, sha256, bytes, durationMs, reference sha and bytes, referenceAt, generatedAt, observedAt, generationSeconds and acceptedAt. **`sha256` = `4420ece99122e41a4fc03e6c3d0be7f2bdecacbb3519f02268cdf94db1c9228c` = SHA-256 of `result.wav`** (recomputed twice, with Node and `Get-FileHash`).
  - **WAV:** 88,364 bytes (matches the receipt); RIFF/WAVE PCM, mono, 24 kHz, 16-bit; data 88,320 bytes, so **1.840 s** (matches the receipt's `durationMs` 1840 and the worker's `duration_s`). **Not silent:** peak 19,200, RMS 2,367.
  - **Reference:** the pinned espeak synthetic reference (sha `af348bcb…`). Prompt: "The lantern is ready." Qwen3-TTS-12Hz-0.6B-Base with the pinned settings: temperature and subtalker_temperature 1.05, top_k 50, top_p 1.0, repetition penalty 1.05.
  - **Proof:** no `result-denials.jsonl`, so the proof was accepted at the first opportunity.
  - **Generation time:** **23.9 s** (worker-measured, including model load). The control host recorded the same value.
- **Cleanup (Claude-verified):**
  - Group **404**; only the three older stopped groups remain.
  - No `ALERT` or `REVOCATION_UNCONFIRMED`, so the closing invalidation was confirmed. The credential was capped at D = 15:37:12. Supervisor receipt `workerGeneration=null` (lifecycle field).
  - Guard disarmed; no leftover guard, control-host or PostgreSQL processes.
  - **Connector stopped.**
  - **No `retirement-private.pem` remains** under `cloud-ai-pilot-control`.
- **Evidence archive:** `%LOCALAPPDATA%\SlipUpClipzDev\cloud-ai-pilot-control\step5-attempt5-SUCCESS\`, containing `step5-media\result.wav`, `step5-media\receipt.json`, `run\evidence.json`, `run\receipt.json`, `run-admission.json`, `container-log.txt` and `run-transcript.txt`. The log copy is also in `agent-inbox/claude/step5-success-container-log.txt`.
- **GPU cost:**
  - This run: **2.05 min Running = about $0.007** at $0.200/h.
  - Step 5 total: attempt 1 (about 7.0 min) + 2 (about 0) + 3 (about 7.0) + 4 (0) + 5 (2.05), so about 16 min, **roughly $0.054**.
  - Step 4 attempts 4–7 (earlier): about 27 min, roughly $0.09.
  - **Cloud AI pilot GPU total: about $0.15.** The owner should confirm against the Salad balance.
- **Status:** the synthetic cloud voice pipeline (Salad RTX 3090, log-attested enrollment with operator approval, mTLS, one-job assignment, Qwen generation, independently verified result) is **proven end to end**.
  - The production gates are unchanged: IMDS signed identity (still HTTP 500), in-container isolation (no cgroup v2), and GPU-memory cleanup proof.
  - This remains **synthetic-only**.
- **Deferred:**
  - the Create-timeout handling;
  - bracketed-paste handling in the masked prompt;
  - the optional server-side mTLS acknowledgement;
  - the Windows Time service on the control host (owner);
  - cleanup of the Codex sandbox leftovers in the main `SlipUpClipz` checkout (owner go-ahead).
- **Next:** owner decision on step 6. Per the owner, nothing is started yet: no GPU and no step 6 work.

## Step 6: desktop → cloud synthetic generation, offline phases 1–3 (2026-11-27; owner-approved plan)

- **Decisions (owner):**
  - a loopback-only synthetic session minted by the control host (no Auth0);
  - the GPU stays operator-started, and the desktop never starts one;
  - cancel after assignment releases the credit and rejects later uploads.
- **Phase 1, `f218114c` (Codex, reviewed by Claude):**
  - `provider/step6-job.cjs`: the step 5 slot, protocol and `processExit` proof, shared through `createStep6Slot`;
  - `step6-desktop.cjs`: loopback client API, session file `step6-media/desktop-session.json` (owner-only), one seeded credit;
  - the `step6` profile in `pilot-step4-control-host.cjs` (`pilot-step6-control-host.cjs`, `Invoke-SaladStep5.ps1 -Step6`);
  - supervisor phase observation (read-only capacity);
  - the `synthetic-step6` evidence kind.
- **Security review (Claude):**
  - **Evidence:** the evidence object is identity-bound (WeakMap), frozen and created only after `processExit`, sha and WAV verification. It is accepted only by the step 6 composition (`step6.accepts`). The generic and hosted paths still reject it, and the existing kinds are unchanged.
  - **Capture:** it requires a closed write and an open run window, and is re-checked inside the settle transaction (a rollback means failed plus release).
  - **Release:** cancel, D, a proof denial or an interrupted upload each release the credit. An idempotent replay returns the same job.
- **Phase 2/3, `a2d4b379` (Codex, verified by Claude on the real desktop):**
  - a step 6 mode in `packaged-main.cjs` and `packaged-smoke.cjs` (existing client, HTTPS, IPC, recovery and panel; loopback origin and pinned CA only);
  - `step6-renderer.tsx`;
  - deadline-based polling in `CloudAiPreviewPanel.tsx`;
  - `step6-rehearsal.cjs` and `tests/cloud-ai/step6-rehearsal.test.cjs`.
- **Verification (Claude, Python 3.11, PostgreSQL 17):**
  - packaged step 6 rehearsal **1/1**: restart recovery, verified WAV in the preview (sha equal to the receipt), cancel and failure release;
  - `packaged-smoke` **PASS**;
  - `tsc` clean;
  - desktop and Local AI TS tests **173/173**;
  - `npm run test:cloud` **360/360, 0 skipped**.
  
  Codex's sandbox could not launch Electron or start `pg_ctl`, so its counts don't count. Production `main.ts`, Local AI and image v5 are unchanged; no GPU, no push.
- **Codex review (one round, branch diff vs `8e2b8b00`):** findings still open, awaiting an owner decision on the fix design:
  - **P1:** step 6 sets `referenceTtlMs` to 35 min, but the reference trigger (`003_private_references.sql`) caps grants at 5 min. **Confirmed.** A live-length session would fail at the reference grant; the 70 s rehearsal never hit it.
  - **P2:** the v5 worker polls for an assignment once. If no job is queued when that poll's wait (5 s host-side) expires, the worker exits while admission stays open (no overcharge, since D releases the credit, but the run is wasted).
  - **P2:** after retirement, cleanup closes the desktop endpoint and the disposable database. A desktop that is closed at capture time cannot fetch its WAV later.
  - **P2:** the renderer does not offer `retryUnconfirmed()` for `submission_unconfirmed`.
  - **P2 (also noted by Claude):** `receipt.json` is written before settlement and stays behind if capture then fails.
  - **P3:** a doc fallback that references untracked files. It's in the protected uncommitted rehearsal doc, so it was left alone.
- **Recommended single correction round (Codex, host and renderer only, no image or DB-limit change):**
  - hold the worker's single assignment poll on the host (step 6 only, bounded well before A/D);
  - the desktop submits at `ready`, so the 5 min grant suffices (fixes P1 and P2a; changes owner decision 2 from "queue during startup" to "submit when the worker is ready");
  - keep the loopback result endpoint alive for a bounded retrieval window after retirement;
  - add a retry-unconfirmed action;
  - remove `receipt.json` on settlement failure;
  - add a live-length session test.
- **Next exact action:** the owner approves the correction design → Codex correction round → Claude re-verifies (rehearsal, smoke, suite) → the owner decides on Phase 4 (one live attempt, image v5, about $0.01–0.03).

## ⏸ RESUME HERE: Step 6 paused (2026-11-27, owner request)

- **Why it's paused:** both Codex accounts are nearly out of usage and reset tomorrow. The owner ordered no GPU spending, no deployment and no further implementation until they resume.
- **Nothing is running:** no GPU, Salad group, connector, control host or Codex task.
- **Checkpoints, all on branch `codex/cloud-ai-shared-lifecycle`, local only (not pushed):**

  | Commit | Contents |
  |---|---|
  | `8e2b8b00` | Step 5 milestone (live PASS) |
  | `f218114c` | Step 6 phase 1 |
  | `a2d4b379` | Step 6 phases 2 and 3 |
  | `6ac2c632` | HANDOFF for the step 6 phases |

  - The step 5 success evidence stays in `%LOCALAPPDATA%\SlipUpClipzDev\cloud-ai-pilot-control\step5-attempt5-SUCCESS\`.
- **Preserved uncommitted work (do not reset):**
  - the earlier Codex rehearsal files: `docs/CLOUD_AI_HOSTED_DESKTOP_REHEARSAL.md`, `tools/desktop-cloud-preview/tunnel-mtls-rehearsal.cjs`, `pilot-auth0-management.cjs`, `pilot-cloudflare-management.cjs`, `tests/cloud-ai/pilot-management.test.cjs`;
  - Codex's work copies and patches in the main checkout: `step6-p1-work\`, `step6-p2-work\`, `step6-p1-server.patch`, `step6-p2-desktop.patch`, and `agent-inbox/claude/step6-p1-notes.md` / `step6-p2-notes.md`. These are already applied and committed, so they're kept only as a record.
- **Pending owner decision:** the correction design for the Codex review findings, recorded in the previous section.
- **Exact next steps:**
  1. **Owner:** approve or adjust the correction design.
  2. **Codex** (a fresh thread, medium effort, one task), using a focused brief listing the five findings and the design:
     - step 6 only: the host holds the worker's single assignment poll, bounded well before A/D;
     - the desktop submits at `ready`, using the existing 5 min reference grant, with no DB-limit change;
     - a bounded result-retrieval window after retirement;
     - a retry-unconfirmed action in `step6-renderer.tsx`;
     - remove `receipt.json` if settlement fails;
     - a live-length session test.
     
     Scope: host and renderer only; no image, Phase 1 security-logic or production changes. Deliver `step6-p4-corrections.patch` in the main checkout.
  3. **Claude** (concise acceptance only): `git apply --check`; a review of the security-relevant hunks; the packaged step 6 rehearsal; `packaged-smoke`; `tsc`; the desktop TS tests; the full `npm run test:cloud`. Use Python 3.11 (`C:\Users\FISHS\AppData\Local\Programs\Python\Python311\python.exe`), `SLIPUP_CLOUD_TEST_PG_BIN`, `CLOUD_AI_TEST_OPENSSL` and `CLOUD_AI_PILOT_DEPENDENCIES`. The current baseline is 360/360, 0 skipped, plus rehearsal 1/1 and smoke PASS.
  4. **Owner:** decide on Phase 4: one live attempt with image v5 and the step 5 procedure plus `-Step6` and a desktop click, about $0.01–0.03.
- **Codex runtime note:** after switching Codex accounts, the plugin's shared `app-server-broker` keeps the old token. Restart the Claude app or stop that broker, then check `codex-companion setup --json`.
- **Working rules:** the owner updated `Projects/CLAUDE.md` on 2026-11-27. Claude acts as commander and architect only; Codex does implementation, debugging, tests, docs and first-pass reviews. If Codex is out of usage, pause instead of taking over.

## Step 6 phase 4 corrections — `b204206d` (2026-11-28)

- All five review findings resolved via owner-approved **Option A2** (host-held pending request; admission, 5-min reference grant and credit reservation at mTLS assignment; Create/Start gated on confirmed pending; 10-min read-only loopback retrieval after retirement bounded by retention/consent; same-key retry; receipt only after committed capture with read-only recovery). Codex implemented; Claude reviewed security hunks.
- **Claude verification:** `npm run test:cloud` **364/364, 0 skipped** (includes Step 6 PostgreSQL/mTLS settlement and packaged Step 6 rehearsal); `packaged-smoke` **PASS**; `tsc -b` clean; desktop/Local AI 253/254 (only `electron/aiWorkerControl.integration.test.ts`, which needs the installed GPU engine; no electron/ai/src/shared files changed).
- **Next exact action:** owner decision on Phase 4 (one live attempt, pinned v5, $0.01–0.03). Details in `_slipup/handoffs/01-cloud-ai.md`.

## Step 6 live attempt 1 and fixes — `47886fd8` (2026-11-28)

- **Attempt 1 (owner-approved, ~$0):** Prepare 21:52:56 → desktop preview stayed hidden (Electron spawned with `windowsHide:true`; worked around via ShowWindow) → click 22:06:27 → Create POST timed out at 10 s but Salad created group `4f50c78e-3a4b-4019-b3e3-6bc3b99ba3de` (stopped, 0 instances); no GROUP_ID, so no emergency-stop. No GPU start, no DB/ledger started, no credit reserved.
- **Cleanup (Claude, owner-approved):** emergency-stop deleted the group (Salad GET 404; three older groups untouched; `revocation-unconfirmed` expected because no worker credential existed). Connector stopped, no listeners on 45485–45487, empty connector yml removed, retirement private key deleted, state archived to `step6-attempt1-create-timeout/`. Owner to revoke the attempt-1 Access secret.
- **Fixes (Codex; Claude reviewed + one correction round):** single Create POST with exact-name recovery and full verification; 409 accepted only for a group created inside this lease; fixed-enum failure reasons; cleanup-only lookup polls 90 s and ALERTs if absent; Step 5/6 launchers emergency-stop any found ID; live Step 6 preview uses `windowsHide:false`.
- **Claude verification:** `npm run test:cloud` **375/375, 0 skipped**; packaged smoke **PASS**; `tsc -b` clean.
- **Next exact action:** owner confirms Access secret revoked, then decides on live attempt 2. Details in `_slipup/handoffs/01-cloud-ai.md`.

## Step 6 live attempt 2 and pending-state fix — `d209685b` (2026-11-28)

- **Attempt 2 (owner-approved, $0):** connector 22:30:37, new Access token PASS, Prepare 22:31:16. The desktop preview appeared on its own (`windowsHide` fix confirmed live). Create POST returned 201; verification then failed with `verify_failed` for group `3afa2297-84ed-45c4-b04e-d58d75264f84`. GROUP_ID was emitted, so emergency-stop ran automatically: STOP 400 (group `pending`), then stopped, deleted, 404 twice. No instance ran and no ledger/credit existed. Three older groups untouched.
- **Cause (leading, unproven):** Salad's transient post-create `pending` state; `emptyStopped` (`salad-shared.cjs:28`) requires literal `stopped`. The old code collapsed sub-reasons, so the exact branch was not logged.
- **Cleanup (Claude, owner-approved):** connector stopped (no listeners), pilot windows closed, retirement private key deleted, archived to `step6-attempt2-verify-pending/`.
- **Fix (Codex; Claude reviewed):** bounded read-only settle poll while `pending` (2.5 s, ≤60 s, ending ≥20 s before admissionExpiresAt), then unchanged config + `stopped` + zero-instance checks; pending never authorizes Start; sub-reasons `verify_exact/config/not_stopped/inventory`; fixed ALERTs on cleanup failure; emergency STOP 400 on pending/stopped defers the portal fallback to retirement checks.
- **Claude verification:** `npm run test:cloud` **389/389, 0 skipped**; packaged smoke **PASS**; `tsc -b` clean; 24 targeted tests.
- **Next exact action:** owner decides on live attempt 3 (pinned v5, same procedure). Details in `_slipup/handoffs/01-cloud-ai.md`.

## Step 6 live attempt 3 and diagnostics — `4aefb1be` (2026-11-28)

- **Attempt 3 (owner-approved, ~$0.005):** connector 22:48:04, Prepare 22:48:43, Create verified (pending-settle fix worked), ~11 min deploying, running 23:01:07, `ENROLLMENT_APPROVAL` ~23:01:52, operator approved ~23:02:27. Worker log 23:02:35: `enrollment_failed`, `http_read` timeout, `transient_failures 0` (one-shot `/complete`, 4 s budget). Supervisor `attestation-drift` ~23:02:43 (likely bound-instance check after worker exit) → `ALERT ATTESTATION_COMPROMISED`, signed retirement receipt, no `REVOCATION_UNCONFIRMED`, group 404. No assignment, admission or credit reserve (code path). Archived to `step6-attempt3-enroll-timeout/` with worker logs; private key deleted.
- **Root cause (open):** tunnel loss vs origin latency. The STEP 1 connector and its window vanished although the owner did not touch them; Codex found no tooling path that kills them by name (KILL_ON_JOB_CLOSE explains both disappearing only if the launcher PowerShell died). A2 is not implicated: worker, issuer, signing, approval SQL and budgets unchanged since Step 5 attempt 5.
- **Diagnostics (Codex; Claude reviewed):** connector lifetime log + atomic heartbeat + exit reason enums and a separate `Watch-CloudAiPilotConnector.ps1` observer (pinned hash, private-dir ACL, job kill and 45-min limit unchanged); `/complete` per-step origin timing (offline: 81–186 ms total, signing dominant); first drift cause latch, per-poll branch codes, instance substate; pending-induced SIGTERM suppressed during retirement.
- **Claude verification:** `npm run test:cloud` **392/392, 0 skipped**; packaged smoke **PASS**; `tsc -b` clean; connector `-Check` **PASS**; connector evidence test **PASS**.
- **Next exact action:** owner decides on a no-GPU connector stability check (15–20 min with the watcher), then live attempt 4. Details in `_slipup/handoffs/01-cloud-ai.md`.

## ✅ MILESTONE: Step 6 live attempt 4 PASSED — first desktop-initiated cloud Qwen generation (2026-11-29 12:20–12:57)

- **Flow:** connector 12:17:43 (watcher running), Access token PASS, Prepare 12:19:58, desktop preview appeared on its own, owner clicked once; Create verified; Start 12:20:56; image pull ~24 min (unbilled); running 12:45:13; operator approval; enrollment `/complete` issued in 1,300 ms (db 2, inventory 551, consume 4, sign 202, inventory 529, register 7; response finish); A2 admitted the pending request at mTLS assignment; generation 28.879 s; verified result; retired 12:47:35 with signed receipt; 10-min loopback retrieval window; `PASS SALAD_STEP5_LOG_ATTESTED_SYNTHETIC`, Run exit 0. Owner played the WAV in the Step 6 preview; balance went 1 → 0.
- **Claude independent verification:**
  - WAV (fetched read-only via the authenticated loopback endpoint): 76,844 bytes, RIFF, SHA-256 `7764769173c417f8fb3d45c8098ee9bb3f835e2033c41792da7247fb60c17405` = settlement receipt `5c4642b6…` (1.6 s audio).
  - Ledger (read-only, before teardown): job `214d06c3…` `succeeded`; entries `reserve:214d06c3…` 1 and `settle:214d06c3…` capture 1; account balance 0, held 0.
  - Supervisor evidence: reason `verified-result`, no drift cause, 1 stop attempt; transcript has no ALERT or REVOCATION_UNCONFIRMED.
  - Cleanup: group `d1edab1a-5577-44a8-a5ac-2da7ab5851fc` → 404, only the three older groups remain; disposable PostgreSQL stopped and removed; session file and receipt-recovery descriptor removed; connector `ready` throughout, then stopped (no listeners); no `retirement-private.pem` remains.
- **Cost:** ≈ 2 min running ≈ $0.007. Step 6 live total (attempts 1–4) ≈ $0.012.
- **Evidence:** `%LOCALAPPDATA%\SlipUpClipzDev\cloud-ai-pilot-control\step6-attempt4-SUCCESS\` (transcript, run evidence/receipt, enrollment timing, settlement receipt, verified WAV, connector logs/heartbeat/observer).
- **Attempt-3 conclusion:** live `/complete` takes ~1.3 s, so the attempt-3 timeout was most likely tunnel loss (connector and window vanished; launcher killed before its cleanup ran — its connector yml was left behind).
- **Next exact action:** owner decides the next production track; no GPU run and no Step 7 until then. See `_slipup/handoffs/01-cloud-ai.md`.

## Step 7C/7D — production contract and PostgreSQL (2026-11-29) — `c445c31f`

- **7C:** 00 assigned ownership and published `C:/Users/FISHS/Projects/_slipup/contracts/cloud-ai.md` (now v1.2): 01 owns handlers, ledger, consent enforcement, retention, deletion API; 05 owns Auth0, `verifyBearer`, `netlify/functions/cloud-ai-*` entrypoints, env, Postgres provisioning and legal pages; 04 owns entitlement and calls `grantCredits`; 03 owns the desktop client (Auth0 PKCE, ≤15 min tokens). Salad support inquiry is owner-managed (see `_slipup/handoffs/01-cloud-ai.md`).
- **7D (Codex; Claude reviewed, one correction round):** production roles bootstrap, migration runner (role checks, advisory lock, plan mode, checksums), migration 013, verify-full/pooler-safe runtime config, `grantCredits`/`reverseGrant` with exactly-once and order-independent netting, `resolveAccount`, `handleCloudAi`, provider capability port, runbook `docs/CLOUD_AI_PRODUCTION_DB.md`.
- **Claude verification (local disposable PostgreSQL 17 only):** production-db **11/11**; `npm run test:cloud` **406/406, 0 skipped**; `tsc -b` clean; packaged smoke PASS. No live DB, deploy, GPU or real audio.
- **Owner decisions pending:** Postgres provider (Neon proposed), credit SKUs/amounts, Pro allowance, partial refunds, debt vs clamp, retention and rate-limit values.

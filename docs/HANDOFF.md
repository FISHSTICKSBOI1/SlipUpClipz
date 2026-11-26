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

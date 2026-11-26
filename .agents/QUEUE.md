# Agent task queue

One line per task. Owner edits its own row. Status: open | active | review | done | blocked.
File locks live in `.agents/locks.json` (`owner`: claude | codex). Release locks when a task reaches done.

| ID | Owner | Status | Mode | Files | Summary |
|----|-------|--------|------|-------|---------|
| T-001 | codex | done | read | — | Bridge test: read-only review of tools/agent-bridge/codex-bridge.cjs |
| T-002 | codex | done | write | Auth0 rehearsal (.ps1/.cjs), pilot-auth test | Pin exact connection `SlipUpClipz-Cloud-AI-Pilot`; test scope-without-permission rejection. Claude verified 2/2 pass |
| T-003 | operator | open | — | — | Auth0: revoke auto-created M2M test app grant on pilot API; confirm subjects; run Auth0 sign-in rehearsal |
| T-004 | claude | done | write | Invoke-CloudAiPilotAuth0Rehearsal.ps1 | Keep window open, trim inputs, .NET paths; dummy prompts + callback listener verified |
| T-005 | codex | done | write | mTLS + tunnel launchers | Prep second-user Auth0 + Access/mTLS rehearsal; Claude reviewed diff, reran offline checks (both exit 0) |
| T-006 | codex | done | write | salad-identity.cjs + test | Offline Salad IMDS JWT verifier, contract marked ASSUMED; Claude reviewed, 26/26 pass |
| T-007 | codex | done | write | gpu-smoke salad_identity_probe + preflight flag + test | Redacted IMDS/JWKS probe, stdlib ES256; Claude set JWKS URL, 12/12 OK, RFC 6979 vector verified |
| T-008 | claude | done | write | gpu-smoke salad_host_preflight.py, derive_salad_probe_oci.py | Rebuilt probe OCI locally: manifest sha256:8f40c20f..., reproducible, not pushed |
| T-009 | codex | done | write | push_oci_layout.py, salad-pilot-group.cjs, salad-watchdog-rehearsal.cjs (+tests) | Step 2 tooling; offline fakes only; see HANDOFF step 2 runbook |
| T-010 | codex | done | write | salad-pilot-group.cjs profiles, salad-step3-supervisor.cjs, tests | Step 3 supervisor; Claude review + Codex plugin adversarial review fixes; 15/15 |
| T-011 | codex | done | write | log-attestation, attestations pg, migration 010, enrollment core, step3 supervisor, tests | Control-host log-attested enrollment + operator gate; Claude fixed PG harness (stdio, cleanup masking) and Salad time format; 34/34 with PG |
| T-012 | codex | done | write | salad_enrollment_key.py + tests + interop | Worker in-memory P-256 key, fingerprint line, RFC 6979 proofs; Node interop verified |
| T-013 | codex | done | write | migration 011, worker-generations, attestations pg, supervisor, tests | Adversarial-review fixes: cert key bound to attestation, irreversible revocation, bounded monitoring; full suite 254/254 with PG |
| T-014 | codex | done | write | worker-tls enrollment listener, pilot-enrollment-route.cjs, salad_enrollment_client.py, memfd TLS, tests | Separate loopback enrollment listener (mTLS listener unchanged); Python client; full suite 260/260 with PG+OpenSSL |
| T-015 | codex | done | write | step4 profile/env pinning, supervisor step4, pilot-step4-control-host.cjs, Invoke-SaladStep4.ps1, tests | Control-host composition for the live enrollment rehearsal; full suite 270/270 with PG+OpenSSL |

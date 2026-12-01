# Release checklist

## Runs locally now (no approval)

From the repository root in PowerShell:

```powershell
node --check scripts/check-cloud-ai-config.mjs
node --check scripts/check-cloud-ai-config.test.mjs
node --check scripts/preflight-release.mjs
node --check scripts/package-msix.mjs
node --check scripts/package-unsigned-nsis.mjs
node --check scripts/package-unsigned-nsis.test.mjs
node --check scripts/verify-asar-exclusions.mjs
node --check scripts/verify-asar-exclusions.test.mjs
node --check scripts/verify-release.mjs
node --check scripts/verify-msix.mjs
node --test scripts/*.test.mjs
node scripts/check-cloud-ai-config.mjs
```

If artifacts and local verification dependencies already exist, inspect them offline:

```powershell
node scripts/verify-release.mjs
node scripts/verify-msix.mjs
node scripts/verify-asar-exclusions.mjs "release/win-unpacked/resources/app.asar"
```

The Store verifier uses the locally cached `makeappx.exe`. The ASAR check runs in both artifact verifiers.

## Needs owner authorization

- [ ] Run the unsigned NSIS test build on Windows with dependencies installed. Clear `CSC_LINK`, `WIN_CSC_LINK`, `CSC_KEY_PASSWORD` and `WIN_CSC_KEY_PASSWORD`, then run `node scripts/package-unsigned-nsis.mjs` (it runs `npm run build` first unless `--skip-app-build` is passed). It is never published, and its `UNSIGNED-TEST` artifacts must never be distributed or confused with signed release artifacts. An optional positional path selects a new output directory with an existing parent outside the repo. The default is `%TEMP%/slipupclipz-unsigned-<timestamp>`.
- [ ] Run signed Windows builds or build the Microsoft Store package.
- [ ] Contact GitHub for release preflight, publish release assets, or submit the Store package in Partner Center.
- [ ] Approve version bumps and update-channel changes. The current plan is public/NSIS `0.1.6` and Store package `1.0.7.0`.
- [ ] Push release branches or tags.

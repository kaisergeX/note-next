# Encryption candidate release evidence

Updated 2026-12-08. **Accepting real notes remains NO-GO.** Enrollment and encrypted-note creation default to `false`. A reviewable PR, a production deploy with both flags closed, and enabling the feature each require their own decision.

Earlier milestone logs, profiling write-ups, and pre-authorization assessments are summarized in [build history](../archive/note-encryption/build-history.md).

## Current PR scope

Branch `feature/note-e2ee` implements opt-in client-side encrypted notes (PBKDF2-SHA-256 600k / WebAuthn PRF passkeys + mandatory recovery kit + root-protected ECDSA P-256 signed primary replacement + encrypted IndexedDB recovery checkpoints) with both rollout flags (`NOTE_ENCRYPTION_ENROLLMENT_ENABLED`, `NOTE_ENCRYPTION_CREATION_ENABLED`) defaulting to `false`.

### Settled PR decisions

- **Dev-only preview route:** `/preview/encrypted-notes` and `isPreviewPath` removed from the PR.
- **Trashed encrypted note with unsaved local checkpoints:** keep local browser cards visible so unsynced edits are never silently discarded on Trash.
- **Local-only & retained draft discard:** confirmed "Discard browser copy" action added on unsynced pre-creation drafts (`noteId === null && status !== 'synced'`) and `retained` browser copies while unlocked (`components/note/encryption/encrypted-workspace.tsx`), with distinct confirmation copy for pure local drafts vs in-flight/retained copies.
- **App-wide `reloadOnOnline={false}`:** retained with explanatory comment in `components/layouts/provider-wrapper.tsx` (Serwist's online reload would tear down an unlocked vault before pending autosave/checkpoints flush).
- **Reserved `quarantined` status:** read-side safety guards retained and documented as reserved (`lib/notes/drafts.ts`, `lib/notes/encryption/storage.ts`) per [plan.md](plan.md).
- **History hygiene:** leaked QA test credentials were scrubbed from branch history (`origin/feature/note-e2ee` clean across `origin/main..HEAD`). Rotating the local dev QA vault remains an owner action.

### Local verification summary

- **Static & unit/server suites (after final changes):**
  - `pnpm exec next typegen && pnpm lint` (`tsc --noEmit && eslint .`): **PASS** (0 errors, 0 warnings).
  - `pnpm test:notes:encryption`: **32 + 2 PASS** (crypto, authorization, storage/recovery including non-RFC `generate_ulid` IDs, title ciphertext length cap, non-encrypted conflict refusal, bounded body/origin/error-sanitization/stream-abort handling, runtime lifecycle).
  - `pnpm test:notes:sync`: **70 PASS** (including Node 24 `--no-experimental-webstorage` parity and ordinary `NoteSyncSession` encrypted-response fence).
  - `scripts/note-search-client.test.ts` + `scripts/note-mutation.test.ts`: **PASS** (encrypted search exclusion and service-worker network/precache fences).
  - `pnpm test:notes:encryption:server` (disposable loopback DB): **10 PASS** (cursor tie-breaks, signed replacement receipts, legacy v0, concurrent setup/23505 idempotency + cross-account `vaultId` collision `invalid_input`, passkey upsert/conflict + `transports` preservation + reverse-proxy `AUTH_URL` validation, closed rollout, mode fences, `encryptedPayload === null` across ordinary repository queries/mutations, DB constraints).
  - `scripts/run-note-search-tests.mjs` (disposable loopback DB): **41 PASS** (`note-search`, `note-recovery`, `account-deletion`).
  - `pnpm test:notes` (disposable `_test` DB): **87 PASS**.
  - `scripts/note-autosave-http.test.ts` (against production preview `:3002`, including HTTP 426 `reload_required`): **1 PASS**.
- **Playwright browser coverage (21/21 specs green across paired open `:3002` and closed `:3003` production servers with disposable loopback DBs dropped and verified absent):**
  - On latest build `2ylMUO5ow9uBunig2Lt_d`: **9 specs, 78 passed / 0 failed / 0 skipped** (`note-encryption` 5/5 including local draft discard, sign-out guard, full-page theme surface & Trash preview safety; `note-passkey` 9/9; `note-vault-replacement` 8/8; `note-encryption-navigation` 3/3; `note-encryption-keyboard` 2/2; `note-encryption-stress` 36/36; `note-account-lifecycle` 6/6; `note-close` 7/7; `note-card-colors` 2/2).
  - On Round 3 build `XZMcif-FA0uBqQphfDokm`: **14 specs, 95 passed / 0 failed / 0 skipped** — all 11 ordinary-note specs (`note-account-lifecycle`, `note-browser-work`, `note-edit-copy`, `note-html-safety`, `note-list-transitions`, `note-masonry`, `note-pagination`, `note-read-mode`, `note-recovery`, `note-search`, `note-workspace`) plus `note-passkey`, `note-vault-replacement`, and `note-encryption`.
  - On Round 2 build `xGVt1KG2U_YMM6lMnbrfQ`: **10 specs, 76 passed / 0 failed / 0 skipped** (including `note-encryption-release` 4/4 and `note-sidebar` 1/1).
- **Local operator rehearsals:**
  - `scripts/note-encryption-migration-rehearsal.mjs`: passed all 21 migrations on disposable loopback DBs for both clean (`148.67 ms`) and legacy-refusal/quarantine (`155.62 ms`) paths; DBs dropped.
  - `scripts/note-encryption-backup-rehearsal.mjs`: passed across fresh `chromium 158.0.8127.18`, `firefox 159.0`, and `webkit 27.2` profiles (`pg_dump -Fc`/`pg_restore`, pinned signer + receipts restoration, retry reconciliation, recovery-authorized replacement with flags closed, decryption, edit sync, relock); DBs dropped.
  - `scripts/note-encryption-upgrade.mjs`: not rerun recently (`.playwright-mcp/release-baseline` absent locally).
- **CI workflow (`.github/workflows/ci.yml`):** wires `pnpm exec next typegen`, `pnpm lint`, `pnpm test:notes:encryption`, `pnpm test:notes:sync`, `scripts/note-search-client.test.ts`, `scripts/note-mutation.test.ts`, and PostgreSQL `node scripts/run-note-encryption-server-tests.mjs` + `node scripts/run-note-search-tests.mjs` with `permissions: contents: read` and 10-minute job timeouts. `pnpm build` and Playwright browser suites remain local/manual.
- **Note on `verifySetupMatch`:** verifies server-side receipt consistency (`operationId`, `appliedRevision`, `primaryWrapper`) during lost-acknowledgement setup reconciliation. Receipts do not carry ECDSA signatures, so hostile-server substitution remains fail-visible at unlock rather than cryptographically rejected during setup reconciliation.

## Merge and rollout checklist

1. **Open for review.** Keep both feature defaults `false`. Confirm base and PR head match tested source and CI passes on GitHub.
2. **Approve a flags-off production merge.** Confirm the target Vercel project and PostgreSQL database and whether merging `main` deploys automatically; clear prerequisites before merging ([operator procedure](operator-handoff.md#production-like-rehearsal-to-be-recorded-by-its-owner)):
   - Inventory unsupported legacy rows and existing vaults with read-only aggregate queries. If legacy rows exist, stop for an owner-approved preservation plan. If existing vaults are present, obtain protocol approval before serving the candidate because unlock, recovery and primary replacement paths remain reachable with both flags closed.
   - Verify a restorable backup and migration privileges. Set `NOTE_ENCRYPTION_ENROLLMENT_ENABLED=false` and `NOTE_ENCRYPTION_CREATION_ENABLED=false` and apply the additive migrations before the new server serves requests.
   - Set `AUTH_URL` to the canonical HTTPS origin serving the app (redirects aliases like `www.`). Whenever `AUTH_URL` is set, it governs `Origin` checks on `/api/note/sync` as well as `/api/note-vault*` and `/api/note-encryption*` (leave unset on preview deployments that do not use passkeys).
   - Rehearse ordinary create, edit, search and Trash, plus existing encrypted access and recovery, with synthetic data on the intended stack. Record the deploy owner, roll-forward path and release-owner decision, and repeat smoke checks post-deploy.
3. **Approve real-note enrollment separately.** Close every open gate below before enabling either flag. The two flags apply deployment-wide; use an access-controlled environment or a reviewed cohort gate for a limited beta.

## Desktop performance summary

- Measured on Windows 11 (Intel Core i5-12400, 32 GiB RAM, Chromium `158.0.8127.18`) via `scripts/note-encryption-benchmark.mjs` and `scripts/browser/note-encryption-release.spec.ts`.
- After canonical base64url and serialization reuse, scoped encryption/storage phases recorded zero tasks over 50 ms, including worst-shape 6.1 MiB / 8.2 MiB stored recovery records; header scans read zero payloads and perform zero PBKDF2 calls.
- Whole-body 32 KiB `fill` replacement p95 checkpoint times measured ~550–572 ms encrypted vs ~556–569 ms ordinary, with a shared first-input/layout long task (~64–69 ms) following whichever editor ran first (not encryption-specific). First-key empty-editor tasks measured 7.5 ms encrypted vs 15.1 ms ordinary.
- Dependency note: adds `@simplewebauthn/server@14.1.0` (outside the ranges of GHSA-j3h4-m3m2-7p7j, GHSA-2g3p-m8c9-hhwh, GHSA-6hxq-p678-4hr2 as checked 2026-11-15). Enabling NextAuth's own WebAuthn login provider later would require resolving its separate optional peer range.

## Operational limits and remaining release gates

The independent protocol review should assess whether atomically pinning the signing verifier at enrollment, sealing the signer under the root, and checking the signed intent at replacement establish the intended authorization boundary ([authorization-review.md](authorization-review.md)). Version-0 vaults retain unlock and recovery without replacement. Replacement leaves the root and recovery wrapper unchanged, so copies of the root or an older wrapper and its credential remain usable.

| Status / owner                                    | Smallest next action before accepting real notes                                                                                                                                                                                                                                             |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **OPEN — independent protocol/security reviewer** | Assign a reviewer independent of this implementation. Review [plan.md](plan.md), [authorization-review.md](authorization-review.md), AAD/wrapper/envelope fixtures, auth/owner/CAS/retry/mode fences, root lifecycle, storage recovery and the diff. AI reviews do not satisfy independence. |
| **OPEN — maintainer + physical-device testers**   | On a named low-end Android device (planned Galaxy A14 4 GB or comparable) and a supported iPhone/WebKit combination, test enrollment, encrypted creation, relock/unlock, fresh-device recovery, missing PRF, cancellation, backgrounding, lost credentials and passphrase fallback.          |
| **OPEN — performance owner with those devices**   | Repeat 30-run normal/max-size, sustained-typing, cold-start, header/title/detail and 20-retained-record measurements on those physical devices. Investigate any >50 ms task or missed budget without lowering the KDF floor.                                                                 |
| **OPEN — EN/VI usability/accessibility owner**    | Run the planned 5-participant setup/unlock/recovery study across mobile and EN/VI ([operator-handoff.md](operator-handoff.md#physical-device-and-participant-session)) plus real screen-reader verification (including sign-in pause and explicit resume).                                   |
| **OPEN — production/operator owner**              | Run read-only legacy/V1 inventory, proxy body-size limit tests, real log/analytics sentinel audit, and hosting-stack backup/restore rehearsal.                                                                                                                                               |
| **OPEN — release owner**                          | Review all gate evidence and decide separately on PR merge, flags-off deploy, and limited enrollment/creation.                                                                                                                                                                               |

Cold-offline navigation is not supported for protected routes (`NetworkOnly`); loaded-shell offline work is the tested contract. Same-origin malicious code, a compromised unlocked device or clipboard exposure remain outside browser E2EE guarantees. Losing all credentials and recovery material loses access permanently; server backups cannot recover never-uploaded browser work.

Once ciphertext or strict recovery records exist, roll forward only — do not roll back to a plaintext-only server or an older strict-schema client, and do not automatically decrypt or mutate stored rows. Plaintext/encrypted conversion, attachments/sharing, persistent device unlock, portable encrypted export and client-wide encrypted search remain outside V1 scope.

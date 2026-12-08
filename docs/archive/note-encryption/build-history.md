# Note Encryption — Build & Audit History (Archive)

Historical engineering record for `feature/note-e2ee` (November 11 – December 8, 2026). For the active specification, protocol review, operator procedure, and current release gates, see `docs/note-encryption/{plan,authorization-review,operator-handoff,release-readiness}.md`.

## Key milestones

### 1. Core recovery and autosave remediation (2026-11-14)

- **Baseline preservation:** separated remote `baseline` and editable `draft` objects and added an encrypted `baselineVerified` marker so older checkpoints without it surface conflict review instead of falsely reporting synced.
- **Direct recovery lookup:** switched editor reopen from scanning the first 50 list headers to direct record-ID lookup with owner/vault/route/epoch checks, keeping list views header-only and paginated at 50.
- **Dirty reopen & refusal stops:** scheduled autosave automatically on dirty reopen, set `reloadOnOnline={false}` on the Serwist provider so online reconnect does not wipe unlocked sessions before pending saves flush, and sealed terminal save refusals (`unavailable`, `disabled`, `invalid_input`, `reload_required`) so timers/reconnects stop resending refused flights.
- **Refused-save rescue (2026-11-16):** added destination preview/staging recovery so a permanently refused draft can be copied into an existing note (with conflict review) or a new note when creation is open.

### 2. Primary-wrapper authorization assessment & signed replacement (2026-11-16 – 2026-11-18)

- **Vulnerability characterized:** earlier `PATCH /api/note-vault` permitted an authenticated account session to replace `primaryWrapper` without proving possession of the existing vault root (availability/prospective-substitution risk, while historical ciphertext and the unchanged `recoveryWrapper` remained protected).
- **Implemented remedy:** new vaults atomically enroll `authorizationVersion = 1` with a pinned ECDSA P-256 public verifier and a root-sealed private signer. Replacement requires a signature over the canonical intent (`ownerId`, `vaultId`, `verifierId`, `expectedRevision`, `operationId`, `primaryWrapper`) and persists lifetime operation receipts keyed by `(vaultId, operationId)` and `intentDigest`. Existing vaults default to `authorizationVersion = 0` (retain unlock/recovery, replacement disabled). Cross-runtime Web Crypto and .NET vector verification passed across Node, Chromium, Firefox, and WebKit (`scripts/fixtures/note-encryption-signed-intents.json`).

### 3. Desktop profiling & input evidence (2026-11-16 – 2026-11-17)

- **Codec & serialization reuse:** replaced byte-by-byte base64url fallback with direct ASCII encoding and eliminated duplicate checkpoint serialization, removing all >50 ms long tasks inside scoped encryption/storage phases (worst-shape 6.1 MiB / 8.2 MiB recovery records).
- **Whole-body replacement vs first-key typing:** reversed-order CDP traces (`encrypted-first` vs `ordinary-first`, 120 × 32 KiB `fill` replacements) showed the single ~64–69 ms main-thread task always followed whichever editor ran first (ProseMirror/DOM `textInput` + layout), not encryption. Separate empty-editor first-key measurements recorded 7.5 ms encrypted vs 15.1 ms ordinary. Physical low-end mobile profiling remains an open release gate.
- **Focus & early search input fixes (2026-11-15):** fixed a pre-existing startup autofocus race (respecting user-claimed body/title focus) and a React view-transition search input drop via scoped native `beforeinput`/`compositionstart` commit flushing.

### 4. Production UI rework & Council Rounds 1–4 (2026-11-27 – 2026-12-08)

- **UI & list parity:** aligned `/collection/encrypted` with the main note list, added `/eton` Encrypted filter + gated search-scope notice + pagination, moved credential controls into a modal dialog, and added recovery-authorized primary replacement inside the dialog.
- **Council Rounds 1–4 hardening:**
  - Keyset pagination on `(createdAt desc, id desc)` with calendar-valid cursors and 51-row tie-break tests.
  - Strict `cachedVaultSchema` / `parseConfirmedVault`, validation before caching in `refresh()`, transactional self-healing in `getCachedVault`, and server-side receipt consistency checking in `verifySetupMatch`.
  - `RecoverySealQueue` drain/flush race fix and sync-throw hardening; `EncryptedList` `AbortController` + 6-worker concurrency pool with sibling abort on invalid headers.
  - `AUTH_URL`-authoritative HTTP(S)-only `hasValidOrigin` and reverse-proxy-safe `Origin` forwarding in `passkeyCeremony`; `MalformedBodyError` separation so stream-abort `TypeError` returns retryable HTTP 503 instead of terminal HTTP 400; Drizzle SQL/param stripping in `logEncryptionError`; `React.cache()` on `isEncryptionVisible`.
  - Passkey `.onConflictDoNothing().returning()` + `publicKey` verification, narrowed `try/catch` in `passkeyCeremony`, `23505` setup idempotency parity, and oversized-body `content_limit` handling.
  - Scrubbed leaked local QA test credentials from branch history, removed the dev-only `/preview/encrypted-notes` route, added confirmed discard on purely local-only encrypted draft cards, and added `.github/workflows/ci.yml`.
  - All 5 council reviewers across Rounds 1–4 unanimously confirmed a clean plaintext boundary.

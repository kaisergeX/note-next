# Note Encryption — Build & Audit History (Archive)

Historical engineering record for `feature/note-e2ee` (November 11 – December 20, 2026). For the active specification, protocol review, operator procedure, and current release gates, see `docs/note-encryption/{plan,authorization-review,operator-handoff,release-readiness}.md`.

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

### 5. Council Rounds 5–10 hardening (2026-12-19 – 2026-12-20)

Independent blind reviews against `main` across Rounds 5–10 (Claude Opus 5.5, Gemini 4 Neon, MiniMax M4, and SubQ Savant 1.4) consistently found no plaintext or key leak to the server and no silent data loss. Round 10 found one high-severity client secret-lifecycle issue, fixed before re-review:

- **Round 5 (2026-12-19):** kept passkeys offered only once during enrollment; expired-passkey states surfaced during setup/replacement; Google return message shown once; idle-limit check enforced on hide after sleep; superseded refused-draft destination previews ignored; encrypted titles streamed page-by-page; closing dialog link-hold capped at 3 s; same-origin check on auth POST cookie clears; loading editor reports `aria-readonly="true"`; full-storage test waits for refused Close; lost-reply permanent delete retry removes synced copy; HTTP vault-verification tests send `Origin`.
- **Round 6 (2026-12-19):** server confirms permanent deletion before removing the browser copy; overtaken vault reads applied when newer reads fail/fall back; cross-tab account deletion drops unlocked keys and cancels passkey prompts; plaintext drafts still clear if encrypted clearing fails; expired Google verification keeps locale and reports expiry; passkey expiry during its own prompt reported; focus kept in credentials dialog after replacement; title scan stops past the oldest needed note; `close()` guards re-entrancy; removed mount reset that wiped typed passphrases on cached unlock screen.
- **Round 7 (2026-12-19):** Google reauth intent cookie outlives Auth.js's 15-minute callback window so late returns are rejected rather than treated as ordinary sign-in; clearing browser data while lock saves no longer leaves vault blocked or rewrites deleted drafts; refused draft recovered as a new note uploads on immediate Close; pending passkey registrations pruned past eight (never removing active credentials); added `notes_vault_owner_idx` (`20261219064750_note_vault_owner_index`); encrypted titles retained during/after failed rescans; closing encrypted note preserves focus on other controls; Vietnamese disclosure corrected (`note ids`).
- **Round 8 (2026-12-19):** unlocking installs lock listeners independently of `/api/auth/session` (same for setup keys before unlock); 15-minute idle timer ignores already locked/blocked states; browser keeps wrapped keys when server reports no vault while local encrypted records exist; spellcheck/autocorrect/autocapitalize disabled on secret fields and encrypted editor; replacement passphrase uses 5-minute hide rule and clears on dialog close; setup keys clear on "Continue to verification"; signed-out setup submit offers sign-in; passkey options hidden when `AUTH_URL` is unusable; held link clicks avoid re-clicking detached links and flush late encrypted typing.
- **Round 9 (2026-12-19):** opening/server-origin state tracked separately from typed edits so storage-full refusals block neither draft display nor lock while unstored typed edits still block lock; encrypted sync sends `x-note-encryption-owner` and pauses on `409 account_changed`; cross-tab account events use page owner until `/api/auth/session` answers; unlocking with a pending replacement passphrase reopens confirmation; signed-out passkey/setup/replacement answers lead to sign-in; unlock messages sit in form column; expired delete Google check reports expiry; Trash dialogs label encrypted notes `"Encrypted note"`.
- **Round 10 (2026-12-20):** unconfirmed replacement passphrase on an existing vault now clears immediately on background-lock (keeping only the non-secret sealed draft) and is never rendered or revealable while locked; all vault, passkey, encrypted list, and recovery requests now send `x-note-encryption-owner` and treat `409 account_changed` without clearing cached state; `canClosePending` governs only the second-Close escape rather than blocking `scheduleSave()`; concurrent second-tab replacement saves surface `ReplacementPendingError` and show the pending reconciliation panel; Trash encrypted-note modal restores focus on close; `POST /api/note/sync` logs only a fixed message and optional Postgres code; CI adds `test:notes:cleanup:http` and closed-flags HTTP checks.

### 6. Historical Playwright verification progression (2026-11 – 2026-12-19)

All browser suites ran against local production builds with disposable loopback PostgreSQL databases (dropped afterwards) in Chromium; virtual authenticators and `scripts/fake-google.mjs` stood in for physical passkeys and real Google sign-in.

- **2026-11-27 – 2026-12-08 (Rounds 2–4):** expanded from 10 specs (76/76) and 14 specs (95/95) to 9 focused encryption/lifecycle specs (78/78).
- **2026-12-12:** 21 specs (182/182 -> 190/190 -> 195/195) and 22 specs (196/197 with reopening-focus fix -> 204/204 -> 220/221 with `note-pagination` modal-open trace flake that passed 30/30 repeats).
- **2026-12-13 – 2026-12-14:** 23 specs (229/229), 24 specs (244/244 after updating setup error expectations), and 25 specs (262/262).
- **2026-12-18 – 2026-12-19 (Rounds 5–9):** 25 specs (261/262 before full-storage test fix -> 265/265 -> 271/272 before unlock reset fix -> 273/273 -> 276/276) and 26 specs (295/295 -> 314/314).
- **2026-12-20 (Round 10):** 26 specs (315 passed / 1 failed under 2 workers on `note-account-lifecycle` brief-outage focus test, which passed 70/70 repeats at 1 worker; 7 new/updated Round 10 tests passed 35/35 repeats at 2 workers).

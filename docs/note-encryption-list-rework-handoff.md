# Encrypted list & editor rework — handoff to next agent

Written November 27, 2026. Updated December 8, 2026 after Council Round 4
polish and history scrub. The section immediately below is current; later
sections are historical record.

## December 8, 2026 — council round 4 verdict and polish

Council Round 4 (`gemini-4-neon`, temporary `claude-sonnet-5-5`,
`glm-5.3-flash`, `deepseek-v4.1-flash`, `subq-savant-1.4-free`) reviewed
`feature/note-e2ee` at `c40058a` (8.5–9.5/10 on Round 3 fixes, 9.0–9.2/10
overall), unanimously confirmed a clean plaintext boundary, and confirmed both
local `HEAD` and `origin/feature/note-e2ee` (`c40058a`) are clean of the old QA
credentials.

### Round 4 fixes applied

- **Stream abort vs malformed body (`lib/notes/encryption/read-body.ts`,
  `lib/notes/encryption/mutation-http.ts`, `scripts/note-encryption-body.test.ts`):**
  invalid UTF-8 now throws `MalformedBodyError` (a `TypeError` subclass), and
  `handleEncryptedMutation` maps only `SyntaxError` / `MalformedBodyError` to
  HTTP 400 `invalid_input` so mid-stream `reader.read()` `TypeError` transport
  aborts fall through to retryable HTTP 503 instead of becoming terminal
  refusals.
- **Late platform-authenticator resolution (`components/note/encryption/vault-controls.tsx`):**
  the 1.5 s fallback timer no longer latches out a late `true` resolution from
  `PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()`.
- **List error recovery (`components/note/encryption/encrypted-workspace.tsx`):**
  `EncryptedList` clears `error` (`setError(false)`) when a subsequent
  background reload succeeds.
- **Queue & cache hardening (`lib/notes/encryption/recovery.ts`,
  `lib/notes/encryption/storage.ts`, `scripts/note-encryption-storage.test.ts`):**
  `RecoverySealQueue.start()` guards against a synchronous throw inside `seal()`
  leaving `running` non-null; `getCachedVault` re-checks inside a Dexie `rw`
  transaction before deleting an invalid row so concurrent tab refreshes cannot
  be clobbered.
- **Docs accuracy:** updated stale remote-ref notes below, added the `AUTH_URL`
  `/api/note/sync` rollout precondition to the operator/release docs, and
  explicitly scoped CI to lint/unit/sync/server (browser suites remain manual).
  CI workflow left untouched per owner confirmation.

## December 8, 2026 — council round 3 verdict and fixes applied

Council Round 3 (`gemini-4-neon`, `glm-5.3-flash`, `deepseek-v4.1-flash`,
`subq-savant-1.4-free`) judged the Round 2 remediation work (8.8–9.5/10) and
branch+working tree (8.5–8.6/10 vs 9.5 bar), unanimously confirming a clean
plaintext boundary and returning **REQUEST CHANGES**.

### Round 3 fixes applied and verified on build `XZMcif-FA0uBqQphfDokm`

- **Reverse-proxy passkey origin (`app/api/note-vault/passkey/route.ts`,
  `lib/notes/encryption/server-passkeys.ts`):** pass the validated `Origin`
  header (`request.headers.get('origin') ?? ''`) instead of
  `request.nextUrl.origin` into `passkeyCeremony`, restrict `AUTH_URL` parsing
  to `http:`/`https:` (failing closed with `unavailable` when malformed), and
  accept an optional `database` parameter for disposable-DB tests. Covered by a
  new test in `scripts/note-encryption-server.test.ts` (10/10 passed).
- **HTTP(S)-only `AUTH_URL` origin check & env docs
  (`lib/notes/encryption/mutation-http.ts`, `.env.example`,
  `scripts/note-encryption-body.test.ts`):** reject non-HTTP(S) `AUTH_URL`
  schemes (such as `file:///...` matching `Origin: null`) and document that
  `AUTH_URL` governs origin checks on `/api/note/sync` as well as encrypted
  endpoints when set.
- **SSR dedup, worker abort, setup-probe polish, self-healing cache:**
  - Wrapped `isEncryptionVisible` in `React.cache()` (`server-http.ts`).
  - `EncryptedList` aborts sibling workers immediately on `Invalid header` and
    still surfaces the error while mounted (`encrypted-workspace.tsx`).
  - `VaultControls` adds a 1.5 s fallback timer on the platform-authenticator
    probe, hides `passkeyUnavailable` while `passkeyCapable === null`, preserves
    `focusSetupAction` until probe settlement, and documents `verifySetupMatch`
    as server-receipt consistency checking (`vault-controls.tsx`).
  - `getCachedVault` clears and returns `null` on malformed/legacy IndexedDB
    entries instead of throwing during offline fallback (`storage.ts`).
- **CI workflow added (`.github/workflows/ci.yml`):** runs `pnpm lint`,
  `pnpm test:notes:encryption`, `pnpm test:notes:sync`, and
  `node scripts/run-note-encryption-server-tests.mjs` against a PostgreSQL 16
  service container.
- **Verification on `XZMcif-FA0uBqQphfDokm`:**
  - `pnpm lint`: PASS (0 errors).
  - `pnpm test:notes:encryption`: **29 + 2 PASS**.
  - `pnpm test:notes:sync`: **69 PASS**.
  - `pnpm test:notes:encryption:server`: **10 PASS**.
  - `scripts/note-autosave-http.test.ts`: **1 PASS** (paired `:3002` prod preview).
  - **14-spec Playwright run (95 passed / 0 failed / 0 skipped)** covering all
    11 ordinary-note specs omitted from the earlier 10-spec run plus
    `note-passkey` (9/9), `note-vault-replacement` (8/8), and `note-encryption`
    (4/4) against paired open (`:3002`) and closed (`:3003`) production servers
    on a disposable DB (dropped and verified absent).

## December 8, 2026 — council round 2 fixes applied and verified (uncommitted)

Branch `feature/note-e2ee` at `71fed7b` (matching `origin/feature/note-e2ee`),
all Round 2 fixes below are **uncommitted** in the working tree. Production
build ID: `xGVt1KG2U_YMM6lMnbrfQ` (Serwist worker written to `public/sw.js`,
206 precached URLs, 7.99 MB).

### Fixes applied in this pass

- **Regression fixed — recovery-authorized primary replacement:**
  - `components/note/encryption/vault-controls.tsx`: added dedicated
    `replaceAuth` (`'primary' | 'recovery'`) state and a `useRecovery` /
    `usePassphrase` / `usePasskey` toggle inside the unlocked credentials
    dialog (placed after the replace buttons to preserve keyboard tab order).
    `beginReplacement` passes `authMethod` to `rawUnlock`, and recovery-mode
    replacement buttons stay disabled until `entry` is non-empty.
- **High items fixed:**
  - **Locked `pendingBlock`:** `VaultControls` now renders `pendingBlock` in
    the locked `unlockPanel` (when `details` is true) so Retry / Check status /
    Forget remain reachable after reload while locked. `{messages}` renders
    inside `credentialDialog` while the dialog is open and in the main view
    otherwise.
  - **Strict vault schema & setup validation order:**
    `lib/notes/encryption/storage.ts` exports `cachedVaultSchema` and
    `parseConfirmedVault`, rejecting invalid/missing `authorization` when
    `authorizationVersion === 1` and non-null `authorization` when
    `authorizationVersion === 0`.
    `components/note/encryption/encrypted-workspace.tsx` `refresh()` projects
    the 9 `ConfirmedVault` fields, validates via `parseConfirmedVault`, and runs
    its `validate` callback before `cacheConfirmedVault` / `setVault`.
  - **`matchesSetup` receipt check (`verifySetupMatch`):**
    `vault-controls.tsx` splits `inspectSetup` + `verifySetupMatch`; when
    `lastOperationId !== candidate.setupId`, it fetches
    `/api/note-vault?operationId=...` and verifies the receipt's `operationId`
    and `appliedRevision` match the current vault revision before accepting a
    rotated primary wrapper.
  - **`/eton` Encrypted filter, scope notice, and pagination:**
    `db/repositories/note-encryption.ts` adds `hasVault`;
    `lib/notes/encryption/server-http.ts` exports `isEncryptionVisible` (used by
    `app/[locale]/(note)/layout.tsx`, `app/[locale]/settings/account/page.tsx`,
    and `app/[locale]/(note)/eton/page.tsx`, gating the vault lookup behind
    `NOTE_ENCRYPTION_ENROLLMENT_ENABLED !== 'true'`).
    `components/note/notes-collection.tsx` drops the third clause
    `(record && (record.noteId || record.baseline.id))` from `encryptedIds`,
    gates the search-scope sentence on `encryptionVisible || encryptedFilter`,
    and restores infinite-scroll pagination under the Encrypted filter.
  - **Hydration button-swap race (`VaultControls`):** `passkeyCapable` now
    starts as `null` (SSR-identical, buttons disabled until the
    `PublicKeyCredential` probe settles) with distinct `key="setup-passkey"` /
    `key="setup-passphrase"` keys so setup buttons never swap mid-click.
- **Medium & Low items fixed:**
  - **Seal queue (`lib/notes/encryption/recovery.ts`):** `running` is cleared in
    `run()`'s `finally` block (zero microtask gap), and `flush()` loops on
    `while (this.running || this.pending.size)` without swallowing errors.
  - **Origin check & error logging (`lib/notes/encryption/mutation-http.ts`,
    `server-http.ts`, API routes):** `hasValidOrigin` compares against
    `new URL(process.env.AUTH_URL).origin` when set (failing closed if invalid)
    with a `nextUrl.origin` fallback; `formatEncryptionError`/`logEncryptionError`
    log safe error codes/messages without Drizzle SQL/params; `app/api/note/sync/route.ts`
    moves `hasVault` inside the `try` block and returns 503 on transient errors.
  - **Cursor validation & setup 23505 parity
    (`db/repositories/note-encryption.ts`):** `parseEncryptedHeaderCursor`
    validates calendar rollover (rejecting e.g. `2026-02-30`, `2025-02-29`, year
    `0000`) and `app/api/note-encryption/route.ts` rejects `before !== null`
    when invalid (400). Extracted `isSameSetup` so the SQLSTATE `23505` catch
    path shares the exact idempotency predicate.
  - **Passkey hardening (`lib/notes/encryption/server-passkeys.ts`):** extracted
    `persistPasskeyCredential` using `.onConflictDoNothing().returning()` and
    comparing `publicKey` on conflict; narrowed `try/catch` in `passkeyCeremony`
    so only WebAuthn verification and base64url decode map to `invalid_input`.
  - **Oversized encrypted bodies (`lib/notes/encryption/crypto.ts`,
    `components/note/encryption/encrypted-editor.tsx`):** added
    `exceedsEncryptedNoteLimit` and `content_limit` status so oversized bodies do
    not retry every 30 s.
  - **List abort/concurrency (`encrypted-workspace.tsx`,
    `lib/notes/encryption/sync.ts`):** `EncryptedList` uses `AbortController`
    and a 6-worker concurrency pool for blank-title `fetchEncryptedNote` calls.
  - **Copy & privacy page (`dictionaries/en.json`, `dictionaries/vi.json`,
    `components/note/note-sync-actions.tsx`, `app/[locale]/trust/privacy/page.tsx`):**
    added `note.recovery.reload_required` for ordinary drafts, added
    `note.encryptedEditor.content_limit`, clarified `common.pages.noteStorage`
    to describe enabled encrypted notes accurately, and updated the privacy page
    Last Update Date to `December 8, 2026`.
- **Test coverage gaps closed:**
  - `scripts/note-encryption-storage.test.ts`: seal-queue restart window &
    `flush()` error propagation, `parseConfirmedVault`, `exceedsEncryptedNoteLimit`.
  - `scripts/note-encryption-body.test.ts`: `handleEncryptedMutation`
    isolation, `hasValidOrigin` (`AUTH_URL` override/invalid/fallback),
    `formatEncryptionError` SQL/param stripping.
  - `scripts/note-encryption-server.test.ts`: calendar-invalid cursors, 51-row
    tie-break pagination, `23505` fallback paths, `persistPasskeyCredential`
    conflict/owner/key checks, `hasVault`.
  - `scripts/note-autosave-http.test.ts`: HTTP 426 `reload_required` for a vault
    owner without `x-note-encryption-protocol: 1` (and 200 with header).
  - `scripts/browser/note-vault-replacement.spec.ts`: updated for credentials
    dialog + locked `pendingBlock` + forged `lastOperationId` without receipt
    refusal (**8/8 passed**).
  - `scripts/browser/note-passkey.spec.ts`: added recovery-key-authorized
    passkey replacement after losing original authenticator and fixed closed-origin
    post-`goto` lock check (**9/9 passed**).
  - `scripts/browser/note-encryption.spec.ts`: added `/eton` Encrypted filter,
    ordinary-draft non-misclassification, pagination, closed-origin search-scope
    gate, and `/api/note-encryption` cursor/51-row/tie-break route tests (**4/4 passed**).
  - `scripts/browser/note-encryption-stress.spec.ts`: updated the closed-creation
    test (`setOffline(true)` before online-uploading `e.close`, and scoped
    `e.recoverConfirm` dialog) (**36/36 passed**).
  - `scripts/note-encryption-backup-rehearsal.mjs`: updated UI selectors for
    the credentials dialog and status button (**Chromium, Firefox, WebKit all passed**).

### Verification on production build `xGVt1KG2U_YMM6lMnbrfQ`

- `pnpm lint` (`tsc --noEmit` + `eslint .`): PASS (0 errors).
- `pnpm test:notes:encryption`: **29 + 2 PASS**.
- `pnpm test:notes:sync`: **69 PASS**.
- `pnpm test:notes:encryption:server` (disposable DB): **9 PASS**.
- `pnpm test:notes` (disposable `_test` DB, dropped cleanly): **87 PASS**.
- `scripts/note-autosave-http.test.ts` (against `:3002` prod preview): **1 PASS**.
- `pnpm build` (`next build && serwist build`): PASS (build `xGVt1KG2U_YMM6lMnbrfQ`, 206 URLs, 7.99 MB).
- Playwright browser matrix against paired open (`:3002`, `AUTH_URL=http://localhost:3002`, flags `true`) and closed (`:3003`, `AUTH_URL=http://localhost:3003`, flags `false`) production servers:
  - Combined 10-spec run before the test-only fix in `note-encryption-stress.spec.ts`: 75 passed / 1 failed (`note-encryption-stress.spec.ts:910` closed-creation test).
  - After fixing `note-encryption-stress.spec.ts:910`, `note-encryption-stress.spec.ts`: **36/36 passed**.
  - Combined across all 10 specs on `xGVt1KG2U_YMM6lMnbrfQ` (**76 passed / 0 failed / 0 skipped**):
    - `note-vault-replacement.spec.ts`: 8/8
    - `note-passkey.spec.ts`: 9/9
    - `note-encryption.spec.ts`: 4/4
    - `note-encryption-keyboard.spec.ts`: 2/2
    - `note-encryption-navigation.spec.ts`: 3/3
    - `note-encryption-release.spec.ts`: 4/4
    - `note-encryption-stress.spec.ts`: 36/36
    - `note-close.spec.ts`: 7/7
    - `note-card-colors.spec.ts`: 2/2
    - `note-sidebar.spec.ts`: 1/1
- Local operator rehearsals:
  - `node --env-file=.env.local scripts/note-encryption-migration-rehearsal.mjs`: PASS (21 migrations, `legacyFlag: false` 148.67 ms, `legacyFlag: true` 155.62 ms; generated DBs dropped).
  - `node --env-file=.env.local scripts/note-encryption-backup-rehearsal.mjs` on `xGVt1KG2U_YMM6lMnbrfQ`: PASS on `chromium` (158.0.8127.18), `firefox` (159.0), and `webkit` (27.2); generated DBs dropped.
  - `scripts/note-encryption-upgrade.mjs`: not run (`.playwright-mcp/release-baseline` is absent locally).

### Remaining for owner & Round 3

1. **History purge + QA vault rotation:** _Resolved for git history:_ commits
   rewritten and force-pushed to `origin/feature/note-e2ee` at `c40058a`
   (zero secret hits across `origin/main..HEAD`). Rotating the local dev QA
   vault and expiring/GCing local reflog/checkpoint objects remain owner
   actions.
2. **Open owner product/scope decisions (unchanged):**
   - Trashed encrypted note with unsaved local checkpoints (keep vs prune after deadline).
   - Discard action on local-only draft cards (behind confirmation).
   - App-wide `reloadOnOnline={false}` (comment / update affordance).
   - Dead `quarantined` status (remove vs reserve).
   - Splitting docs, rehearsal scripts, and `/preview/encrypted-notes` out of the PR.
3. Commit Round 2 fixes and run Council Round 3 with the 5-member council
   (`gpt-6-luna`, `glm-5.3-flash`, `deepseek-v4.1-flash`, `subq-savant-1.4-free`,
   `gemini-4-neon`).

## December 8, 2026 — council round 2: findings recorded, fixes pending

Owner asked for round 2 on the same target (branch plus uncommitted round-1
fixes, 9.5/10 bar). Five verdicts came back; the owner then stopped
`deepseek-v4.1-flash` and `subq-savant-1.4-free` mid-round, so they have no
round-2 score. Council for round 3 is `gpt-6-luna`, `glm-5.3-flash`,
`deepseek-v4.1-flash`, `subq-savant-1.4-free` and `gemini-4-neon`; `hy4-flash`
and `claude-sonnet-5-5` were temporary for this round only.

| Member                 | Round 1 | Round 2 | Headline                                           |
| ---------------------- | ------- | ------- | -------------------------------------------------- |
| `hy4-flash`            | 8.5     | 9.0     | red suite ships, seal queue, route cursor test     |
| `gpt-6-luna` (codex)   | 8       | 8.3     | seal queue settles early, cursor date validation   |
| `glm-5.3-flash`        | 8       | 8.7     | encrypted filter misclassifies, silent 503s        |
| `claude-sonnet-5-5`    | —       | 8.6     | secret still in HEAD, filter and scope regressions |
| `gemini-4-neon`        | —       | 7.5     | recovery-authorized replacement unreachable        |
| `deepseek-v4.1-flash`  | 7       | stopped | —                                                  |
| `subq-savant-1.4-free` | 7       | stopped | —                                                  |

No member found a plaintext path in any round. All round-1 fixes were verified
present in code by at least two members.

### Blocker

- **QA credentials are still in `HEAD`.** `git grep eton-recovery-1 d57864a`
  hits this doc at `:784`; the passphrase is at `:782`. They were introduced by
  `c5c957f` and are still in `d57864a`. The removal exists only in the working
  tree, so the earlier sentence in this doc claiming they live "before commit
  `d57864a`" was wrong. No remote holds `HEAD`, so history can be rewritten at
  no cost before the first push. Owner decision: purge history and rotate the
  QA vault.

### Regression introduced by round 1 — fix this first

- **Recovery-key-authorized primary replacement is unreachable**
  (`components/note/encryption/vault-controls.tsx:182-186`, `:703`). At
  `d57864a`, `beginReplacement` called `rawUnlock()`, which read the shared
  `recovery` state, so a user who unlocked with the recovery key could authorize
  a replacement. Round 1 added `setRecovery(false)` to `openCredentials()` and
  hardcoded `rawUnlock('primary')` in `beginReplacement`, and the credentials
  dialog has no recovery-key input. A user who lost the passkey device or the
  passphrase can unlock but can never replace the lost primary, which breaks the
  plan contract that recovery can authorize replacement. The signed-rotation
  specs miss it because they PATCH directly; `note-passkey.spec.ts:134-137`
  carries a workaround comment for the missing field. Fix: an explicit
  primary-versus-recovery-key choice in the credentials dialog, passed to
  `rawUnlock`, instead of shared state.

### High

- **`pendingBlock` is invisible while locked** (`vault-controls.tsx:258-261`,
  `:1403-1452`, `:1519-1522`, `:1645-1651`). After a signed PATCH loses its
  acknowledgement and the page reloads, Retry / Check status / Forget render
  only inside the unlocked credentials dialog, so a locked user cannot see or
  reconcile an uncertain replacement. Fails `note-vault-replacement.spec.ts:310-313`.
- **Malformed vault responses can abandon setup reconciliation**
  (`lib/notes/encryption/storage.ts:360-386`,
  `components/note/encryption/encrypted-workspace.tsx:744-775`,
  `vault-controls.tsx:851`). `cachedVaultSchema` turns an invalid
  `authorization` into `null` instead of rejecting it when
  `authorizationVersion === 1`; `refresh()` sets the vault before
  `matchesSetup()` runs, and `VaultControls` leaves setup mode on `if (!vault)`.
- **The "Encrypted" filter misclassifies ordinary notes**
  (`components/note/notes-collection.tsx:396-407`). The third clause
  `(record && (record.noteId || record.baseline.id))` reads ordinary drafts, so
  any ordinary note with a local draft is counted as encrypted. Drop the clause
  and use `Boolean(saved?.isEncrypted ?? record?.baseline.isEncrypted)`.
- **`note-vault-replacement.spec.ts` is red.** 3 passed / 5 failed with a
  measured baseline of 2 passed / 5 failed at `d57864a`. Fix the 5, or mark them
  `test.fixme` with a reason and an owner, before merge. Neon attributes them to
  the two HIGH items above plus this one.

### Medium

- **Seal queue settles early** (`lib/notes/encryption/recovery.ts:126-159`),
  reported by four members. The finalizer clears `running` outside `run()`, so
  work enqueued in that microtask gap returns the old promise, the restart
  failure is swallowed by `.catch(() => {})`, and `flush()` awaits only one
  `running`. Fix: clear `running` in a `finally` inside `run()`, loop in
  `flush()` until `running` and `pending` are both empty, add a unit test.
- **Search-scope sentence is ungated** (`notes-collection.tsx:760-762`). It
  renders for every user, including flags-off users with no vault. Gate it on
  `encryptionVisible || encryptedFilter`.
- **Encrypted filter hides pagination** (`notes-collection.tsx:498-504`,
  `:831`), so a user with more than 50 notes sees only loaded encrypted notes.
- **CSRF origin check depends on the proxy** (`lib/notes/encryption/server-http.ts:14`,
  `app/api/note/sync/route.ts:16`). Three members recommend comparing against
  `new URL(process.env.AUTH_URL).origin` when set, as
  `server-passkeys.ts:80-83` already does, with a fallback for dev and tests.
- **`matchesSetup` rotation trusts a server field** (`vault-controls.tsx:484`).
  `rotated = current.lastOperationId !== candidate.setupId` is server-supplied,
  so a hostile server can skip the primary-wrapper check. Fix: verify the
  receipt for `lastOperationId`, or the signed intent against the pinned
  authorization.
- **All catch-all 503s are silent** (`server-http.ts:43-44` and every route's
  `catch { retryable_error, 503 }`). Log server-side, error code and message
  only, never a request body.
- **`getVault` runs outside the `try`** in `app/api/note/sync/route.ts:21-32`, so
  a transient database error on the stale-tab check throws an unhandled 500
  instead of 503 `retryable_error`.
- **Scope and merge risk**, raised by four members: about 140 files and 34k
  lines, six migrations for an unreleased feature, about 10k lines of drizzle
  snapshots, a 1,339-line process log as this doc, unwired rehearsal and
  benchmark scripts, and a dev-only preview route that is the only reason
  `isPreviewPath` exists. Also no `.github/` workflows, so the new
  `test:notes:encryption*` scripts only run when someone runs them.

### Low

- Passkey insert: use `.onConflictDoNothing().returning()` instead of a
  re-select, and compare `publicKey` (`server-passkeys.ts:244-271`).
- `passkeyCeremony` maps any transaction error to `invalid_input`
  (`server-passkeys.ts:307`).
- The SQLSTATE 23505 handler skips the idempotency predicate that
  `note-encryption.ts:195-203` uses, and is effectively unreachable because
  `owned()` takes `FOR UPDATE` on the user row (`note-encryption.ts:250-252`).
- Cursor: validate the calendar value, not only the shape, so a malformed date
  returns 400 instead of 503 (`note-encryption.ts:30-42`). Add route-level tests
  for a malformed cursor, the 51-row boundary and a `createdAt` tie-break.
- `EncryptedList` has no `AbortController` and does up to 50 sequential
  `fetchEncryptedNote` calls for blank-title cards
  (`encrypted-workspace.tsx:186-262`, `:224-235`).
- `app/[locale]/(note)/layout.tsx:26-27` adds one vault query per note-page
  render for every signed-in user; gate on the flag first.
- `encryptionVisible` is computed in three places; extract a helper with an
  `exists` query.
- Oversized bodies retry forever: `validateContent` allows more than
  `MAX_NOTE_BYTES`, so `sealNote` throws and `scheduleSave` retries every 30 s
  (`crypto.ts:97,127`).
- Recovery-mode replacement buttons stay disabled until `entry` is non-empty,
  although `rawUnlock` ignores it (`vault-controls.tsx:1567`).
- The `reload_required` label says the refused request will not be resent; an
  ordinary note draft is resent after a reload.
- `trust/privacy/page.tsx` still shows "Last Update Date: July, 11 2023" and
  describes encrypted notes while the flags are off.
- `Boolean(record.noteId || record.baseline.id)` also exists on main in the
  search-override context; only its reuse in the new filter is a defect.

### Refuted in round 2

- glm's cursor-precision finding: it claimed `to_char(..., 'US')` emits only
  millisecond precision, so the keyset predicate could skip rows permanently.
  Measured on the dev database, `to_char(now() AT TIME ZONE 'UTC', ...US...)`
  returns six real microsecond digits, all 54 `notes.created_at` values carry
  non-zero microseconds, and the predicate casts back with `::timestamptz`
  (`note-encryption.ts:384`). No row can fall between an anchor and its own
  cursor value.

### Test coverage gaps named in round 2

`encryptedMutation` error mapping, the 23505 path, the passkey insert conflict,
HTTP 426 `reload_required` for a vault owner without the protocol header, the
seal-queue restart window, the `/eton` Encrypted filter and scope notice, and the
route-level cursor cases.

### Round 1 verification (still the current state of the tree)

`pnpm lint` PASS. `pnpm test:notes:encryption` 24 + 2 PASS. `pnpm test:notes`
87 pass on a disposable `_test` database; `note-sync` + `note-save-queue` 57
pass; `test:notes:encryption:server` 8 pass. Browser suites against a dev
server: 58 passed / 0 failed / 3 skipped. `note-encryption-release.spec` against
a production build: 4 passed. `note-vault-replacement.spec`: 3 passed / 5 failed
against the 2/5 baseline.

### Owner decisions, still open

| Decision                                              | Member lean                                                                            |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------- |
| Purge credential history and rotate the QA vault      | all five: do both before the PR                                                        |
| Trashed encrypted note with unsaved local checkpoints | keep the cards; glm adds prune after the trash deadline                                |
| Discard action on local-only draft cards              | add it, behind a confirmation                                                          |
| App-wide `reloadOnOnline={false}`                     | keep; add a comment, and hy4 wants a "new version, reload" affordance                  |
| Dead `quarantined` status                             | four say remove; neon says keep the read-side guards and mark it reserved              |
| Docs, rehearsal scripts, preview route                | split the preview route and unwired scripts; keep plan, operator handoff and readiness |
| CSRF origin check                                     | compare against the `AUTH_URL` origin                                                  |

### Next steps, in order

1. Fix the recovery-authorized replacement regression.
2. Fix `pendingBlock` while locked, the `cachedVaultSchema`/`refresh`
   authorization coupling, and bring `note-vault-replacement.spec.ts` to green
   or explicitly quarantine the 5 failures.
3. Fix the encrypted filter predicate, gate the scope sentence, restore
   pagination under the filter.
4. Fix the seal queue and add its test; add the cursor and route tests.
5. Apply the `AUTH_URL` origin check, server-side error logging, the
   `getVault` try boundary, and the low items.
6. Get the owner's decisions, purge history, rotate the QA vault, then commit
   and run round 3 with the five-member council.

## December 8, 2026 — council round 1 on the branch diff vs main

Owner asked for a council to judge `git diff origin/main...HEAD` (merge base
`9137a78`, 33 commits, 135 files, about 33,600 insertions) with a target of
9.5/10 from every member before the PR. Five members ran read-only, high
reasoning; `beam-contributor` could not run because its provider trains on
request data and the org privacy setting blocks it.

| Member                 | Score | Headline                                                     |
| ---------------------- | ----- | ------------------------------------------------------------ |
| `hy4-flash`            | 8.5   | credentials in doc, `sendReplacement` ignores PATCH status   |
| `gpt-6-luna` (codex)   | 8     | no code findings; runtime checks owed                        |
| `glm-5.3-flash`        | 8     | stale-tab 426, CSRF origin, app-wide `reloadOnOnline`, scope |
| `deepseek-v4.1-flash`  | 7     | credentials blocker, list ordering, terminal `TypeError`     |
| `subq-savant-1.4-free` | 7     | list ordering, setup/replacement edges, search, migration    |

No member found a plaintext path to the server, SSR HTML, logs, search index or
service-worker precache.

### Findings being fixed now

- **Committed QA credentials (blocker, deepseek + hy4).** The passphrase and a
  checksum-valid recovery key were in this doc, added by `c5c957f`. Removed from
  the working tree. History purge and QA vault rotation are owner decisions.
- **Encrypted list ordering (high, deepseek + savant).** `headers()` ordered by
  `desc(notes.id)` while encrypted IDs are `crypto.randomUUID()`, so order was
  arbitrary. Fix: order `(createdAt desc, id desc)` with a cursor carrying both.
- **Stale-tab 426 (medium, glm + deepseek).** `/api/note/sync` returns
  `reload_required` with 426, `SyncResult` lacks the status and
  `session-sync.ts:71` casts the body. Only pre-deploy tabs hit it.
- **Terminal `TypeError` (medium, deepseek).** `encryptedMutation` mapped any
  repository `TypeError` to `invalid_input`, which the editor treats as a
  terminal refusal. Only body-reader errors may map to 400/413.
- **Search contract (medium, deepseek + savant).**
  `docs/note-encryption-plan.md` section 1 requires a persistent explanation near
  search and a separate encrypted-note filter; neither exists.
- **Vault setup and replacement edges (medium, savant + deepseek + hy4).**
  `matchesSetup` never compares `primaryWrapper`; `rawUnlock` reuses stale
  `recovery` state; setup ignores `passkey_assertion_required`;
  `sendReplacement` ignores the PATCH status for passphrase wrappers; a reload
  during the backup stage strands setup.
- **Low:** `assertOrdinaryDraft` checks the wrong shape; `RecoverySealQueue` can
  strand pending work; the encrypted collection link renders while both flags
  are off; a theme-only new draft is discarded; a create-conflict does not adopt
  the server note id; the title-decryption scan has no abort; a concurrent
  `setup` surfaces as 503; the passkey credential insert result is ignored;
  `quarantined` is never written; `AUTH_URL` was documented empty.

### Done in this round by the orchestrator

- Removed the QA passphrase and recovery key from this doc.
- `.env.example`: `AUTH_URL` now documents that it is required for passkeys and
  must equal the request origin.
- `docs/note-encryption-release-readiness.md`: the "Historical replacement
  hold" section now carries a superseded banner, because it still claimed that
  no repository operation replaces a primary wrapper.
- `docs/note-encryption-operator-handoff.md` already carries the legacy
  `is_encrypted` preflight and refusal runbook, so the migration finding needs
  no new doc.

### Fix round 1 applied (uncommitted)

Three implementation delegates on disjoint file sets, plus the orchestrator's
docs lane. Nothing committed.

- **Ordering (high):** `db/repositories/note-encryption.ts` `headers()` now
  orders `createdAt desc, id desc` and pages with an opaque `createdAt|id`
  tuple cursor; `app/api/note-encryption/route.ts` validates and builds it.
  Both client call sites are unchanged because the cursor stays one string.
  `scripts/note-encryption-server.test.ts` covers tuple ordering, cursor parse,
  anchor-row deletion and a malformed cursor.
- **Error mapping:** `lib/notes/encryption/server-http.ts` isolates the body
  read; only read/parse errors map to 400/413, every operation error stays
  `retryable_error` 503.
- **Concurrent setup:** unique-violation (SQLSTATE 23505) now returns
  `{status: 'conflict', vault}` instead of 503.
- **Passkey insert:** `server-passkeys.ts` verifies the credential row exists
  after `onConflictDoNothing()` and returns `unavailable` otherwise.
- **Stale-tab 426:** `reload_required` added to `SyncResult`
  (`lib/notes/sync.ts`), made terminal in `lib/notes/session-sync.ts`
  (clears the refused flight, persists browser work, never reschedules), added
  to `types/note.ts`, and surfaced with a reload action in
  `components/note/note-sync-actions.tsx` plus
  `components/note/note-save-status.tsx`. New copy: "Reload app" / "Tải lại ứng
  dụng".
- **Vault setup and replacement:** `matchesSetup` compares the primary wrapper,
  but only while the vault still sits on the setup's own operation; an accepted
  signed replacement moves `lastOperationId`, so a rotated primary still
  reconciles. `rawUnlock` takes the method explicitly and `recovery` resets in
  `openCredentials` and `clearSecrets`. Setup retries on
  `passkey_assertion_required`. `sendReplacement` parses the PATCH status for
  every wrapper type. A reload before verification discards the candidate.
- **Product:** `assertOrdinaryDraft` checks the route shape; `RecoverySealQueue`
  restarts when work is pending after a drain; the encrypted collection link is
  gated on enrollment-or-vault via a server prop in
  `app/[locale]/(note)/layout.tsx`; a theme-only new draft is kept; a
  create-conflict adopts the server note id; the search explanation and the
  separate "Encrypted" filter from the plan contract were added; the
  title-decryption scan has an `AbortController`.
- **New regression test:** `note-vault-replacement.spec.ts` "setup retry refuses
  a substituted primary wrapper with no accepted operation". It passes with the
  rotation-aware check and fails without it.

### Baseline discovered this round

`scripts/browser/note-vault-replacement.spec.ts` fails 5 tests at `d57864a`
too (2 passed / 5 failed at HEAD, 3 passed / 5 failed with this round). Those 5
are pre-existing and unrelated to the round; they were never recorded before.
Still open.

### Verification so far

`pnpm lint` PASS. `pnpm test:notes:encryption` 24 + 2 PASS. The server delegate
also ran `pnpm test:notes` against a disposable `_test` database: 87 pass, plus
`note-sync` + `note-save-queue` 57 pass and `test:notes:encryption:server` 8
pass.

Browser matrix after the fix round, against `pnpm dev`: **58 passed / 0 failed
/ 3 skipped** (env-gated) — `note-encryption.spec`, keyboard, navigation,
passkey, `note-encryption-stress.spec`, `note-close.spec`,
`note-card-colors.spec`, `note-sidebar.spec`. `note-encryption-release.spec`
against a fresh production build: **4 passed**.

`note-vault-replacement.spec`: 3 passed / 5 failed, against a measured baseline
of 2 passed / 5 failed at `d57864a`. The extra pass is the new substitution
test; the 5 failures are pre-existing and still open.

### Owner decisions still open

Beam substitute or privacy setting; history purge and QA vault rotation;
trashed-note local-checkpoint policy; discard action on local-only cards;
app-wide `reloadOnOnline={false}`; removal of the dead `quarantined` status;
splitting docs, rehearsal scripts and the preview route out of the PR.

## December 8, 2026 — council round on offline card dedupe, Option A applied

Owner asked for a council on the optional dedupe item, then a re-run of the
four unverified suites. Four read-only members, high reasoning. Only two
providers on this machine can run child tasks (Codex, OpenCode); Claude, Grok
Build, Antigravity, Muse, Kiro, Pi and fx are disabled, so this was three
models from one provider plus one from a second.

| Member                 | Score | Verdict                                                        |
| ---------------------- | ----- | -------------------------------------------------------------- |
| `gpt-6-luna` (codex)   | 8/10  | A — dedupe while `listUnavailable`, newest record primary      |
| `glm-5.3-flash`        | 8/10  | A — newest **non-retained** primary, gate on `listUnavailable` |
| `subq-savant-1.4-free` | 8/10  | A — same primary correction, filter primary out of buttons     |
| `deepseek-v4.1-flash`  | 8/10  | A — same primary correction, wanted dedupe **unconditional**   |

Unanimous on A; three of four corrected the primary rule. Applied:

- `components/note/encryption/encrypted-workspace.tsx`
  - New `primaryFor(noteId)` beside `versionsFor`: newest non-retained record,
    newest retained only as fallback. Reason, verified in code: opening a
    `retained` header mints a new working copy
    (`encrypted-editor.tsx:719-726`), and `findEncryptedWorkingRecovery`
    already defines working as newest non-retained (`storage.ts:230-248`).
  - `ids` now branches on `listUnavailable`. Unavailable: one `local:` card per
    `stableNoteId`, built from first-appearance order so each note keeps its
    current slot (`local` arrives `updatedAt` desc, `storage.ts:205-217`).
    Available: the previous filter, unchanged, so online rendering and
    ghost-card pruning stay byte-identical.
  - The local card branch renders browser-version buttons for the note's other
    records when `listUnavailable`, markup copied from the synced branch. The
    primary record is filtered out, because the card click already targets it.
- Rejected: deepseek's unconditional dedupe. It also collapses online
  local-only duplicates, which is outside the owner's item and touches the
  "online pruning unchanged" constraint.
- Not done, per the constraints: no prune guard, no payload reads (the offline
  card stays date-only), no copy changes.

Known and accepted: dedupe is per loaded 50-record page, so a note whose
records span two pages can still show two cards; offline local cards keep no
trash menu; mobile local cards open the dialog, not the full page. The card
trigger and the version buttons share the `localVersion` aria-label template,
so a future offline count of `/Browser version/` would also match the trigger.

Verification, all after the dedupe change:

- `pnpm lint` PASS. `pnpm build` PASS (service worker written, 206 precached
  URLs).
- Item 1 suites against `pnpm dev` on :3000: **13 passed / 0 failed / 2 skipped**
  (env-gated) — keyboard 2/2, navigation 2 passed + 1 skipped,
  `note-encryption.spec` 2/2, passkey 7 passed + 1 skipped.
- `note-encryption-stress.spec`: **34 passed / 0 failed / 1 skipped**, same as
  the pre-change baseline.
- `note-encryption-release.spec` against the production build on :3002:
  **4 passed**.
- The first suite attempt failed all 15 at
  [fixtures.ts:95](/Users/khaivd/Documents/projects/web/note-next/scripts/browser/fixtures.ts:95)
  with `DrizzleQueryError: Failed query: insert into "users"` because Postgres
  was down (`ECONNREFUSED` on :5432, Docker daemon stopped). Docker Desktop plus
  `docker compose up -d` restored `eton-dev-postgres` with its volume intact
  (6 users, `qa@test.dev` present, 14 tables).
- No spec covered the offline merged card, so a wrong primary would have passed
  everything. Closed: `note-encryption-stress.spec.ts` now has
  `an unavailable list merges one card per note and keeps retained work behind
a browser version`. It aborts only the list `GET /api/note-encryption`,
  installs a retained header newer than the working record, and asserts one
  card, one browser-version button, the card opening the working copy and the
  button opening the retained draft. It fails with the product change stashed
  (two cards) and passes with it.

## December 8, 2026 — stale-comment item closed, remaining items

Branch `feature/note-e2ee`, HEAD `5e015d0`. `origin/feature/note-e2ee` is
also at `5e015d0` (pushed 2026-12-07 17:14 +0700), so nothing is unpushed. PR
state unverified — no `gh` CLI on this machine. Superseded by the section
above for the dedupe item and for suite verification; the items below are the
record of what was open before that round.

- Stale-comment item of the December 7 red-suite round is **done**: the three
  "offline grid cannot list cards" comments in
  `scripts/browser/note-encryption-stress.spec.ts` (now at lines 48-49, 756-757
  and 1249-1250) were rewritten to match the `listUnavailable` behavior. Only
  comments changed; no locator, flow or assertion moved. ESLint on the file is
  clean. The stress suite was re-run later anyway, after the dedupe change.
- Was open, now **verified**: `note-encryption.spec`, keyboard, navigation and
  passkey re-ran after the offline change — 13 passed / 0 failed / 2 skipped.
- Was open, now **applied**: dedupe of offline cards by `stableNoteId`. See the
  council section above.
- Ghost cards while the list is unavailable stay accepted; no prune guard.
- Owner check, then commit, then PR. Working tree at this point:
  `components/note/encryption/encrypted-workspace.tsx`,
  `scripts/browser/note-encryption-stress.spec.ts` (comments only) and this doc.

### Council round 2 — diff review

Same four members, read-only, reviewing the applied diff.

| Member                 | Score | Verdict | Findings                                                                                                                   |
| ---------------------- | ----- | ------- | -------------------------------------------------------------------------------------------------------------------------- |
| `hy4-flash`            | 9/10  | SHIP    | none                                                                                                                       |
| `glm-5.3-flash`        | 9/10  | SHIP    | low, no fix needed (post-retry skeleton)                                                                                   |
| `deepseek-v4.1-flash`  | 9/10  | SHIP    | low: `ready` can stay true on an effect re-run; `saveDisabled` omits `recovery_error`                                      |
| `subq-savant-1.4-free` | 8/10  | SHIP    | medium: retry never cleared `ready`, so a reload after a failed open could accept typing onto a record that does not exist |

All four confirmed both round-1 decisions RESOLVED and voted SHIP. Two members
independently flagged the same `ready === true` hazard, so the orchestrator
applied the fix instead of shipping around it:

- `components/note/encryption/encrypted-editor.tsx` — the error alert's retry
  branch now calls `setReady(false)` with the `attempt` bump, so the surfaces
  stay pending until the reload settles and typing cannot land on a missing
  record.
- Same file — `saveDisabled` now includes `'recovery_error'`, because no record
  exists in that state and a save would silently do nothing.

### Verified after round 2

- `pnpm lint`: PASS. `pnpm build`: PASS. `pnpm test:notes:encryption`: PASS,
  24 + 2.
- `note-encryption-stress.spec`: **34 passed / 0 failed / 1 skipped**, unchanged
  from before the round-2 fixes.
- `note-encryption.spec`: 2 passed.
- Keyboard spec (0/2, documented focus assertion) and navigation mobile timeout
  were not re-run after the round-2 edits; neither path touches
  `recovery_error`.

### Still open

- The 4 low visual findings from the footer pass (unchanged, owner decision).
- Owner check, then commit.

### Cosmetic findings judged by the orchestrator (December 7, 2026)

- `Sync now` vs status trigger looked identical: FIXED — the encrypted editor's
  "Sync now" button now carries `text-accent`, the token already used for
  active/action states in `rte-commands`, the button link variant and badges.
  Lint clean, and verified visually at 1440x900 and 390x844: computed colors
  `lab(40.7476 4.16584 -54.8757)` (blue accent) against the status trigger's
  `lab(34.9581 0.184 -5.25497)` (gray), both still 40x40 and aligned with an 8px
  gap, `scrollWidth 390` at mobile, 0 console errors. Screenshots:
  `.playwright-mcp/enc-footer-accent-desktop.png`,
  `enc-footer-accent-mobile.png`.
- Status popover overlapping the footer hairline: REJECTED — expected geometry
  for a popover anchored upward from a trigger inside the footer.
- Theme picker 32px beside the 40px right pair: REJECTED — `NoteThemePicker` is
  shared with the normal editor, and resizing it would make the encrypted
  editor diverge from the normal one.
- Deprecated `position-visibility: anchors-visible` warning in
  `app/globals.css`: REJECTED for this feature — global CSS affecting every
  anchored popover; belongs in its own change.

### Pre-merge sweep (December 7, 2026)

Suites not re-run after the latest product edits, all matching documented
baselines with no new signature:

- `note-encryption-release.spec`: 0 passed / 4 failed — all time out inside
  `activateVault` (`note-encryption-release.spec.ts:281` and `:503`) at
  service-worker activation, before any assertion. Same 4 failures as the
  stashed baseline.
- `note-encryption-keyboard.spec`: 0 passed / 2 failed — the documented
  recovery-key focus assertion at `note-encryption-keyboard.spec.ts:71`, both
  locales.
- `note-encryption-navigation.spec`: 1 passed / 1 failed (documented mobile 90s
  timeout) / 1 skipped (env-gated).
- `note-passkey.spec`: 2 passed / 5 failed / 1 skipped — virtual-authenticator
  environment failures (`cdpSession.send: Target page … has been closed`).

Static checks:

- Encryption flags default closed in code (`db/repositories/note-encryption.ts:199`
  and `:373`, `lib/notes/encryption/server-passkeys.ts:107`, `.env.example:47-48`
  both `false`). Local `.env.local:41-42` sets both to `true`; that file is
  gitignored and dev-only.
- No plaintext leakage found: decryption is client-only after unlock
  (`notes-collection.tsx:140-197`, `note-tiny.tsx:124-137`), server previews
  null encrypted bodies (`db/repositories/notes.ts:95-97`,
  `lib/notes/pages.ts:27-29`), the schema forbids plaintext on encrypted rows
  (`db/schema/notes.ts:80`), and the list/detail APIs return ciphertext only
  with `no-store` (`lib/notes/encryption/server-http.ts:11`).

### Merge readiness

Blocking or needing an owner decision:

1. The rework is uncommitted: 20 modified files. HEAD `b1c42c6` is one commit
   ahead of `origin/feature/note-e2ee` (at `379f652`).
2. Two untracked docs need an explicit decision:
   `docs/note-encryption-list-rework-handoff.md` (this record) and
   `docs/note-encryption-unlock-ui-plan.md`, which is marked "proposal only" and
   would misstate implemented scope if committed as-is.
3. The encryption browser suites stay red on pre-existing failures (release 0/4,
   keyboard 0/2, navigation mobile, passkey 5). If CI runs them, this branch
   cannot go green without either fixing them or excluding them — owner call.
4. Owner check, then commit, then push and PR. No council round is outstanding.

## December 7, 2026 — red-suite round: release, keyboard, navigation, passkey

Branch `feature/note-e2ee`. All work committed; see `git log`. Nothing pushed, no
PR. This section supersedes the "Merge readiness" list below.

### Two real production defects fixed

1. **The production service worker could never install.** `public/sw.js`
   precached the dev-only preview routes `/en/preview/encrypted-notes` and
   `/vi/preview/encrypted-notes`, which call `notFound()` outside development
   (`app/[locale]/preview/encrypted-notes/page.tsx:8`). Serwist rejected the
   install with `bad-precaching-response`, so `navigator.serviceWorker.ready`
   never resolved and the PWA never activated in production.
   Fix: `isPreviewPath` in `lib/notes/network-policy.ts`, used by
   `isPrecacheablePath`, plus coverage in `scripts/note-mutation.test.ts`.
2. **Offline users were locked out of their own saved notes.** With the list
   unavailable the collection showed a permanent "Opening vault…" spinner under
   an alert promising "Saved browser versions are available below when present",
   while the copies sat in IndexedDB. A council round (3 members, verdict C,
   scores 3/10, 3/10, 2/10) drove the shape of the fix in
   `components/note/encryption/encrypted-workspace.tsx`:
   - `listUnavailable = error && !page`; the `ids` filter keeps `status:
'synced'` local checkpoints in that state and hides them again once the
     list loads, so online ghost-card pruning for trashed notes is unchanged.
   - Render gate is `page || listUnavailable || ids.length`, which also removes
     the infinite spinner.
   - Both card branches use `page?.rows.find`, with a null guard.

### Other fixes

- **Keyboard (product a11y)**: the focus handoff after primary verification
  fired while the recovery card was still `visibility:hidden`, so `focus()` was
  a silent no-op and focus dropped to `<body>`. `visibility` is no longer
  transitioned at `vault-controls.tsx:1090` and `:1166`; the existing comment
  explains why.
- **Keyboard (spec)**: the two stale `role="status"` + "Locked" assertions were
  replaced with unlock-affordance assertions, and a `page.unroute` race was
  fixed (the handler's late `route.continue()` threw `Route is already handled!`
  and killed the page).
- **Navigation mobile**: `scripts/browser/fixtures.ts` now hides the dev overlay
  with an init script on every document — the old one-shot removal ran on the
  blank page before any navigation, so it never applied. The spec was rewritten
  to close-then-lock, because the full-page editor intentionally renders no
  collection row and no lock control.
- **Passkey**: a council round (3 verdicts B, scores 6/10, 4/10, 7/10, plus
  `hy4-flash` no score) decided **spec-only**. Credential management stays
  behind unlock plus the "Vault credentials" dialog; the spec now unlocks and
  opens that dialog before every replacement/reconcile interaction, and one new
  assertion encodes the policy (replacement and reconcile controls have count 0
  while locked). Correction: these failures were never virtual-authenticator
  flakiness — the handoff previously mislabeled them.

### Verified

- `pnpm lint`: PASS. `pnpm build`: PASS.
- Node tests: `pnpm test:notes:encryption` 24 + 2; `note-mutation` +
  `account-policy` 9/9.
- `note-encryption-stress.spec`: 34 passed / 0 failed / 1 skipped (env-gated),
  re-run AFTER the offline change.
- `note-encryption-release.spec`: **4 passed**, against a production server.
  This suite cannot run against `next dev`: `provider-wrapper.tsx:11-15`
  disables service-worker registration in development. Run it with `pnpm build`,
  then `AUTH_URL=http://localhost:3002 NEXTAUTH_URL=http://localhost:3002 pnpm start -p 3002`,
  then `NOTES_TEST_ORIGIN=http://localhost:3002 pnpm test:notes:browser note-encryption-release.spec`.
- `note-encryption-keyboard.spec`: 2 passed (both locales).
- `note-encryption-navigation.spec`: 2 passed / 1 skipped (env-gated).
- `note-passkey.spec`: 7 passed / 1 skipped (env-gated).

Not re-run after the offline change: `note-encryption.spec`, keyboard,
navigation and passkey. All four passed immediately before it, and the change
only affects the list-unavailable state.

### Open for the next thread

1. Stale comments in `scripts/browser/note-encryption-stress.spec.ts` (around
   lines 46-47, 756-757, 1249-1250) still say the offline grid cannot list
   cards. Update the text; behavior was verified unchanged.
2. Optional: dedupe offline cards by `stableNoteId` — a note can now yield two
   cards while the list is unavailable (working plus retained header).
3. Ghost cards while the list is unavailable are accepted and bounded: they
   disappear once the list loads, and editing one offline then reconnecting
   hits the refusal branch, so nothing is lost. Do not add a prune guard — the
   server list is cursor-paginated, so a partial page cannot prove a header is
   serverless.
4. Owner check, then push and open the PR. Two or more commits are unpushed.

## December 7, 2026 — council round 1 on the deferred items, fixes applied

Branch `feature/note-e2ee`, HEAD `b1c42c6`, all work **uncommitted**, no PR.
Supersedes the "Still open" list of the section below except where repeated.

### Council round 1

Owner called a council to judge the two remaining failures. Four members, all
`opencode-go`, high reasoning, read-only:

| Member                 | Decision 1 (recovery-error body) | Decision 2 (double payload read) | Scores D1 / D2 |
| ---------------------- | -------------------------------- | -------------------------------- | -------------- |
| `subq-savant-1.4-free` | A                                | A                                | 8/10, 9/10     |
| `deepseek-v4.1-flash`  | A                                | A, with a Strict Mode caveat     | 8/10, 5/10     |
| `glm-5.3-flash`        | A + retry fix                    | A                                | 8/10, 8/10     |
| `hy4-flash`            | A (null editors)                 | D (stale-effect guard + memoize) | 4/10, 5/10     |

Unanimous on both: hide the editor surface on `recovery_error`, and stabilize
`selectNote`. Two variants were rejected by the orchestrator:

- Unmounting `NoteWriting` entirely would remove the only close arrow.
- Memoizing `selectNote` alone cannot fix the dev read count: an empirical run
  against a production build (`pnpm start -p 3002`) passed the failing test,
  which proves React Strict Mode's cancelled mount run is what reads the
  payload twice in dev. The stale-effect guard is what makes the count 1.

### Changes applied

`components/note/encryption/encrypted-editor.tsx`:

- On `status === 'recovery_error'` the editor passes
  `editors={{title: null, body: null, field, readOnly: editorReadOnly}}`, so
  the title and body textboxes disappear while the toolbar, close arrow and
  footer stay. `NoteWritingEditors` already types both as `Editor | null` and
  `NoteEditor` accepts null, so no new component and no new copy.
- The error alert's retry button bumps `attempt` when
  `!ready || status === 'recovery_error'`, so a failed open always re-runs the
  load instead of retrying in place.
- `if (!valid()) return` before `openEncryptedRecovery`, so a cancelled effect
  run no longer reads and decrypts the payload.

`components/note/encryption/encrypted-workspace.tsx`:

- `selectNote` is a `useCallback` with `[]` deps (moved below the
  `setEditorTheme` declaration to satisfy `react-hooks/immutability`). This
  removes the load-effect re-run on every workspace render, which also closed a
  window where an effect re-run could clobber edits not yet checkpointed.

### Verified after the changes

- `pnpm lint`: PASS. `pnpm build`: PASS. `pnpm test:notes:encryption`: PASS,
  24 + 2.
- `note-encryption-stress.spec`: **34 passed / 0 failed / 1 skipped** (was
  27/7/1). The 6 `selected recovery fails safely` variants and
  `recovery selection and working reopen reach beyond fifty headers` now pass.
- `note-encryption.spec`: 2 passed.
- `note-encryption-keyboard.spec`: 0 passed / 2 failed — the documented
  pre-existing focus-after-primary-verify assertion
  (`note-encryption-keyboard.spec.ts:71`), both locales, unchanged.
- `note-encryption-navigation.spec`: 1 passed / 1 failed (documented mobile 90s
  timeout) / 1 skipped.
- No new regressions.

### Still open

- The 4 low visual findings from the footer pass (unchanged, owner decision).
- Council round 2 on the applied diff has not been run; ask the owner first.
- Owner check, then commit.

## December 7, 2026 — verification round complete, ready for owner check

Branch `feature/note-e2ee`, HEAD `b1c42c6`, all work **uncommitted**, no PR.
This section supersedes the open items in the December 4 section below.

### Fixes applied since the December 4 pause

Product, `components/note/encryption/encrypted-workspace.tsx`:

- New `unsavedFor(noteId)` predicate (~lines 275-281) and the card menu's
  Move-to-Trash now confirms only when `unsavedFor(noteId).length > 0`.
  Reason: the December 4 `versionsFor` change (synced checkpoints visible again
  as footer version buttons) also made already-synced versions trigger the
  trash-confirm strip, which broke
  `encrypted collection card menu moves a saved note to Trash`. Synced
  checkpoints live on the server, so trashing loses nothing and must not ask.
  `versionsFor` itself is unchanged: every browser version still renders as a
  footer action.

Spec, `scripts/browser/note-encryption-stress.spec.ts` (all verified green):

- `expired authentication pauses the exact sealed flight…` (~112-119): assert the
  `messages.note.encryption.listFailed` alert before `noteApp.signIn('primary')`.
  Runtime cause: the list GET lands after the fast synthetic re-sign-in, so it
  returns 200 and no `Retry` ever renders.
- `fresh remote edit stays local through lock…` (~381-449): wait for the synced
  status and `toBeEditable()` before filling (the editor is transiently
  non-editable while `status === 'loading'`, and Playwright `fill` throws
  instantly on `contenteditable="false"`), leave the full-page editor with
  `page.goBack()` because close now uploads, close the reopened dialog offline
  so the dirty copy stays local, and scope the remote-version assertion to the
  dialog.
- `dirty checkpoint without flight resumes autosave (offline reopen:
false|true)` (~683-750): an offline close returns `valid()` and closes
  directly (`performSave` bails on `!navigator.onLine`,
  `encrypted-editor.tsx:351`), so `close_pending` is never reached. The test now
  closes once offline, reopens the synced note card, and asserts every captured
  upload body is identical (same `mutationId`).
- `enabled creation stages refused work…` (~1112-1118): select the nested
  confirmation dialog by name `e.recoverNew` instead of an unscoped
  `getByRole('dialog')`.
- `a superseded editor can close|lock…` (~1216-1224): unlock and count browser
  versions while online, then go offline; the offline grid cannot list cards.
- `quota failure refuses close…` (~1673-1681, ~1739): `abortPuts` flag so the
  PUT abort stops after the quota is restored; final assertion uses the unlock
  button.
- `thirty seconds of delayed crypto…` (~1822-1831): accept `e.local` or
  `e.synced`. Runtime cause: a ~150 ms race between editor-ready time and the
  product's 30s `saveMaximum` (`encrypted-editor.tsx:490`); when the timer fires
  after the last fill, `flush()` commits the final checkpoint and flips straight
  to `syncing`/`synced`, so the transient `local` label never paints. The
  `encryptionMax <= 3` assertion is unchanged.

Owner decision recorded: the 6 `selected recovery fails safely for …` tests
stay untouched — product and spec. The encrypted editor keeps the note body
visible on `recovery_error`; that behavior is accepted for now.

### Final measured state

- `pnpm lint` (tsc + eslint): PASS.
- `pnpm build`: PASS (service worker written, 206 precached URLs).
- `pnpm test:notes:encryption`: PASS, 24 + 2.
- `note-encryption.spec`: 2 passed.
- `note-encryption-navigation.spec`: 1 passed, 1 failed (documented mobile
  90s timeout), 1 skipped.
- `note-encryption-stress.spec`: **27 passed / 7 failed / 1 skipped**. The 7
  failures are the 6 deferred `selected recovery fails safely` variants
  (body-visibility assertion at spec:686) and
  `recovery selection and working reopen reach beyond fifty headers`
  (`Expected: 1 / Received: 2` at spec:615), which fails identically at HEAD.
- Editor-footer visual pass, desktop 1440x900 and mobile 390x844: all 7
  acceptance checks PASS. No footer lock; theme picker left; icon-only status
  trigger and ghost icon-only "Sync now" both 40x40 and aligned, "Sync now"
  absent while synced; popover is a single icon+text row; no horizontal
  overflow at 390 (`scrollWidth 390`); one top-left close arrow; 0 console
  errors through open, type, popover, resize, close. Screenshots:
  `.playwright-mcp/enc-footer-desktop-synced.png`,
  `enc-footer-desktop-unsynced.png`, `enc-footer-desktop-popover.png`,
  `enc-footer-mobile-390.png`.
- Not run this round: `note-encryption-keyboard.spec`,
  `note-encryption-release.spec`, `note-passkey.spec` (documented baseline and
  environment failures).

### Low visual findings from the footer pass — NOT fixed, owner decision

1. Footer right cluster: status trigger and "Sync now" are both muted cloud
   glyphs in identical 40px circles 8px apart; "Sync now" differs only by a
   small arrow. Suggested: `text-accent` on the "Sync now" button.
2. Status popover pill straddles the footer top hairline (popover bottom 629 vs
   footer top 616 at desktop). Suggested: raise the popover offset.
3. Theme picker is 32x32 beside the 40px right pair; centers align, bottoms
   differ by 4px.
4. Console warning: `position-visibility: anchors-visible` is deprecated in
   `app/globals.css`. Unrelated to this rework.

### Still open

- `recovery selection and working reopen reach beyond fifty headers`
  (`Expected: 1 / Received: 2`, fails at HEAD too). Known cause: `onRecover` is
  an unstable dep — `selectNote` is recreated every render
  (`encrypted-workspace.tsx:636`) and the editor's load effect depends on it
  (`encrypted-editor.tsx:869`), so `display()` → `onThemeChange` re-runs the
  effect and reads the payload twice. Candidate product fix: memoize
  `selectNote` or drop `onRecover` from the effect deps. Not applied.
- The 6 deferred `selected recovery fails safely` tests.
- The 4 low visual findings above.
- Council round: only after the owner passes their own check. New member named
  by the owner: `opencode-go/subq-savant-1.4-free`.

### Next step

Owner runs their own check. After it passes: commit, then ask before any
council round.

## PAUSED — December 4, 2026 (orchestrator thread, resume here)

State at pause: branch `feature/note-e2ee`, HEAD `b1c42c6`, everything below
**uncommitted**, no PR. The owner paused before running their own check. No
council round was run. Do not commit until the owner passes their check.

### What this thread did

1. Static checks and the two short browser suites.
2. Full stress suite on the working tree, then an **empirical baseline** of the
   same suite at HEAD in a separate worktree, to replace the handoff's vague
   "stress data-path specs fail on baseline" claim with a measured list.
3. Root-cause analysis of all 20 stress failures with `file:line` evidence.
4. Two product fixes and six spec fixes, partially verified.

### Verified results

- `pnpm lint` (tsc + eslint): PASS, after both product fixes.
- `pnpm test:notes:encryption`: PASS, 24 + 2.
- `note-encryption.spec`: 2 passed.
- `note-encryption-navigation.spec`: 1 passed, 1 failed (documented mobile
  timeout), 1 skipped.
- Targeted stress runs after the fixes: `repeated unlock cannot invalidate an
active editor or lose subsequent work` 1 passed; `close keeps sign-in
recovery visible when the first upload needs authentication` 1 passed; `a
failed online close identifies the browser copy and reopens the exact pending
flight` 1 passed; `selected recovery fails safely` 0/6 (open item 1);
  `dirty checkpoint without flight resumes autosave` 0/2 (open item 2).
- NOT run after the fixes: full stress suite, `pnpm build`, keyboard / release /
  passkey suites, editor-footer visual pass.

### Stress suite: measured baseline vs working tree

Baseline at `b1c42c6` (separate worktree, `next dev -p 3001`, same local DB):
**17 passed / 17 failed / 1 skipped**, 7.4 min. Skipped: `closed creation can
stage refused encrypted work into a reviewed existing note`.

Baseline failures at HEAD:

- `repeated unlock cannot invalidate an active editor or lose subsequent work`
  (timeout, `locator.isEnabled: Target page, context or browser has been closed`)
- `recovery selection and working reopen reach beyond fifty headers`
- `selected recovery fails safely for missing|owner|vault|note|record|authenticated route` (6)
- `definitive unavailable|disabled|invalid_input|reload_required stops retries across timers reconnect edits and reload` (4)
- `a superseded editor can close|lock without uploading or losing either version` (2)
- `reopen preserves conflict revision and resolves double remote`
- `lost acknowledgement preserves exact flight while later edits sync after retry`
- `quota failure blocks lock and keeps preceding ciphertext checkpoint`

Working tree before this thread's fixes: **14 passed / 20 failed / 1 skipped**,
10.2 min.

- 12 of those 20 already failed at HEAD: repeated unlock, recovery selection,
  the 6 `selected recovery fails safely` variants, both superseded variants,
  lost acknowledgement, quota.
- 8 are new in the working tree: `expired authentication pauses the exact
sealed flight…`, `fresh remote edit stays local through lock and reconciles a
newer server version`, `dirty checkpoint without flight resumes autosave
(offline reopen: false|true)` (2), `enabled creation stages refused work as a
distinct encrypted note`, `a failed online close identifies the browser
copy…`, `close keeps sign-in recovery visible…`, `thirty seconds of delayed
crypto keeps finite monotonic checkpoints`.
- The rework fixed at least 5 tests that fail at HEAD: the 4 `definitive …`
  variants and `reopen preserves conflict revision and resolves double remote`.

### Root causes (evidence)

- `versionsFor` (`encrypted-workspace.tsx:272-275` before the fix) excluded
  every `status === 'synced'` local record. Intent (feedback item 5) is only to
  drop synced locals whose parent note is gone, which the `ids` array already
  does (`encrypted-workspace.tsx:276-283`). `'synced'` means baseline verified
  with no pending edits (`lib/notes/encryption/recovery.ts:83-91`), i.e. a real
  saved browser version. Root of the 6 `selected recovery fails safely`
  variants and `lost acknowledgement`.
- `EncryptedList` loads local records once and refreshes only on
  `encrypted-notes-changed`, which the editor dispatched solely after a
  successful save (`encrypted-editor.tsx:421`). A refused / `close_pending` /
  unauthenticated close therefore never surfaced the pending browser copy. Root
  of `a failed online close…` and `close keeps sign-in recovery…`.
- `close()` now saves (`encrypted-editor.tsx:496-515`), so a dirty checkpoint no
  longer survives close as a local copy — the premise of the two
  `dirty checkpoint without flight…` tests is obsolete.
- The footer lock is gone, so a close refused by a permanent PUT abort has no
  exit path (Escape and backdrop route to the same `requestEditorClose`,
  `encrypted-workspace.tsx:778-794`; the header lock is hidden while the editor
  dialog is open, `encrypted-workspace.tsx:962`). Root of `thirty seconds of
delayed crypto…` and part of `quota failure refuses close…`.
- `role="status"` with `Locked` no longer exists: that node renders only while
  unlocked (`encrypted-workspace.tsx:941`, text at 1005-1011). Root of the two
  superseded variants' assertion.
- Credentials are a Dialog opened from a 40px header icon, not a `<summary>`
  collapsible (`encrypted-workspace.tsx:975-985`). Root of `repeated unlock…`
  timing out at the dead selector.
- `page.getByRole('dialog')` resolves 2 dialogs in `enabled creation…`: the
  editor `VaultDialog` plus the nested `ConfirmationDialog` inside
  `RefusedRecovery`.

### Fixes applied this thread (uncommitted)

Product:

- `components/note/encryption/encrypted-workspace.tsx:272-273` — `versionsFor`
  now filters only by `stableNoteId`; synced records are included again. The
  `ids` ghost-card filter is unchanged.
- `components/note/encryption/encrypted-editor.tsx` — new `announced` state
  (~192) and `announceLocal` helper (~210-218); `encrypted-notes-changed` is
  dispatched in the `close()` finally (~527-534) and in the unmount cleanup
  (~858-863) when local recovery work exists.

Spec, all in `scripts/browser/note-encryption-stress.spec.ts`; only the first
item is verified green:

- ~44-46 and 57-60: dead credentials `<summary>` step removed; offline toggled
  before unlock because the offline grid cannot list local copies.
- ~684-702 and 726-729: dirty-checkpoint test goes offline before close,
  asserts `close_pending`, opens the `local:` card. **Still failing**, see open
  item 2.
- ~1113-1122: confirmation dialog scoped by `e.recoverNewExplanation`;
  hardcoded English replaced with `e.recoverNew` / `e.recoverCreateAndSync`.
- ~1202-1204: `role="status"` + `v.locked` replaced by unlock-button
  visibility.
- ~1673-1681 and ~1739: `abortPuts` flag; the PUT abort stops after the quota
  is restored; final assertion uses the unlock button.
- ~1745-1748: PUT-abort route deleted from the delayed-crypto test.

### Open items for the next agent, in order

1. `selected recovery fails safely for …` (6 variants) now fail at
   `scripts/browser/note-encryption-stress.spec.ts:664`: `body` stays visible
   on `recovery_error` because the reworked editor renders `NoteWriting`
   unconditionally. Needs an owner decision — should the editor conceal the
   body when the selected recovery version fails to open? These 6 also failed
   at HEAD with a different error, so this is not a regression.
2. `dirty checkpoint without flight resumes autosave (offline reopen:
false|true)` — the first offline close never reaches `close_pending`; fails
   at spec:690 waiting for `Sync did not finish…`. Rework the flow or the
   expected status.
3. Unverified spec fixes: the enabled-creation, superseded close/lock, quota and
   delayed-crypto items above. Run their greps.
4. Runtime traces still owed:
   - `expired authentication pauses the exact sealed flight until the same
owner explicitly resumes` fails at the inserted `signIn('primary')` + list
     Retry block (spec ~119-125); static analysis found no cause.
   - `fresh remote edit stays local through lock and reconciles a newer server
version` — editor stuck `contenteditable="false"`, reproduces 2/2.
     Product suspects: the load effect's `if (!root) return` with no retry
     (`encrypted-editor.tsx:183-184`) and the load-error path that leaves
     `ready=false` forever with no retry surface
     (`encrypted-editor.tsx:828-830`).
5. Then: full stress rerun, `pnpm lint`, `pnpm build`,
   `pnpm test:notes:encryption`, `note-encryption.spec`, navigation open-flag,
   editor-footer visual pass (the footer lock is gone; QA vault credentials are
   recorded below), update this doc, owner check, commit.

### Environment notes

- The dev server was started this thread with `pnpm dev` on :3000; assume it is
  dead after a restart. Warm `/en`, `/en/eton`, `/en/collection/encrypted`
  before browser specs.
- Baseline method that worked: `git worktree add <temp>/note-baseline b1c42c6`,
  copy `.env.local`, `pnpm install --frozen-lockfile --offline` (a symlinked
  `node_modules` fails with `ERR_PNPM_UNSAFE_MODULES_DIR`), `next dev -p 3001`,
  then `NOTES_TEST_ORIGIN=http://localhost:3001 pnpm test:notes:browser
note-encryption-stress.spec`. Baseline logs live at
  `/private/var/folders/4q/d0j_ph6j6c5_2t77wls5g_zm0000gn/T/opencode/note-baseline-suite.log`
  and `note-baseline-dev.log`.
- Playwright stays `workers: 1` (owner confirmed this thread): parallel workers
  against one `next dev` server produce timeout flakes that poison
  NEW-vs-baseline triage.
- Owner instruction this thread: do not use `opencode-go/minimax-m4` for
  subagents. `deepseek-v4.1-flash` and `glm-5.3-flash` were used instead.
- New council member named by the owner on December 7, 2026:
  `opencode-go/subq-savant-1.4-free` (SubQ Savant 1.4 Free, variants
  low/high/max, cost 0, status `beta`). Welcome it into the next council round.
  No council round may start until the owner passes their own check.

## Feedback round (December 1, 2026, this thread)

Owner gave 4 feedback items with a screenshot of the unlocked collection and
asked for a council to judge/pushback before implementing. Council: all three
opencode-go models — `hy4-flash` (7/10 draft), `deepseek-v4.1-flash` (7/10),
`beam-free` (7/10; first attempt region-blocked, retry worked). A 4th member
`opencode/gpt-6-luna` failed: opencode provider needs separate credits
(opencode-go covers only opencode-go). Implemented after consensus:

1. **Loading states centered.** Both were uncentered (locked unlock panel
   already was, measured at 1440×900, `.playwright-mcp/locked-state-check.png`):
   vault gate `Opening vault…` wrapped in `flex-center flex-1`
   (`encrypted-workspace.tsx` ~1072); post-unlock list decrypt wrapped in
   `flex-center min-h-48` (~548, stable min-height limits the shift).
2. **Native `title` tooltips** (no Tooltip component; app pattern is
   title+aria-label). `triggerTitle` prop added through
   `popover.tsx` → `menu.tsx`; applied to the card 3-dot (both lists),
   header lock, pagination (simple `first/previous/next` — composed
   aria-labels untouched), local-version buttons. Aria-labels unchanged so
   specs keep working.
3. **Card footer lock removed** on `/collection/encrypted` (synced + local
   footers): every card there is encrypted so the marker carried no
   information. Kept: inline locks on concealed card bodies, `/eton`'s
   marker (mixed list — that is what the design doc means).
4. **Card menu: move-to-trash instead of full-page.** Council 2:1: REMOVE the
   `Full page view` item from encrypted cards rather than add it to normal
   cards — both dialogs already expose a desktop maximize link to
   `/full/eton/<id>` (`note-dialog.tsx:159`, `encrypted-editor.tsx`), mobile
   taps route to `/full` directly. Synced encrypted cards now offer
   destructive `Move to Trash` (`moveNoteToTrashAction` works for encrypted
   notes — the `isEncrypted` guard only applies when a draft is passed).
   Confirm strip (new key `note.encryption.trashWithLocal`) when the note has
   browser versions; direct otherwise. Success dispatches BOTH
   `note-saved` and `encrypted-notes-changed`, then `pendingFocus='synced'`;
   failure renders `role="alert"` with `note.trash.moveFailed`. Local-only
   cards keep no menu.
5. **Ghost-card fix:** trashed notes left `status:'synced'` IndexedDB
   headers that resurfaced as date-only `local:` cards; the `ids` filter now
   also drops `row.status === 'synced'` locals whose parent is gone
   (unsynced statuses still show as recovery entries).
6. **New spec:** `note-encryption.spec.ts` second test "encrypted collection
   card menu moves a saved note to Trash" (enroll helper extracted; new test
   also asserts no ghost card + concealed card in Trash). Fixture users are
   disposable; declare `noteApp` to be signed in.

## FRESH-THREAD HANDOFF — current state (December 1, 2026)

### Repo / branch / files

- Branch `feature/note-e2ee`, one unpushed commit `b1c42c6`, all work below
  **uncommitted**. No PR was opened. Do not stash/revert/clean without asking.
- Uncommitted files:
  `components/note/encryption/{encrypted-detail,encrypted-editor,encrypted-workspace,vault-controls}.tsx`,
  `components/note/{note-card,note-theme-picker,note-tiny,notes-collection}.tsx`,
  `components/note/trash/trash-list.tsx`,
  `dictionaries/{en,vi}.json`, `lib/notes/navigation.ts`,
  `scripts/browser/{fixtures,note-encryption*.spec}.ts`,
  `docs/note-encryption-list-rework-handoff.md`,
  `docs/note-encryption-unlock-ui-plan.md`.
- Dev server is not guaranteed alive after T3 restarts. Start `pnpm dev` and
  warm `/en`, `/en/eton`, `/en/collection/encrypted` before browser specs —
  a cold server produced a transient "Loading…"/Suspense stall.

### What is done

- Encrypted collection follows the normal note list: same masonry/cards,
  `NoteCardEmpty` (serif italic) for empty notes, footer ellipsis + lock
  marker, dot-grid empty state, normal create button (mobile floating).
- Vault unlocked: one card per note, browser versions as footer actions.
  Vault locked: cards hidden; compact unlock UI with approved `SetupScene`
  artwork (`stage="verify"`) split beside the form, vertically centered with
  **no page scroll** (flex justification on the full-height section; the
  empty sticky row is hidden while locked). Locked modal: small artwork above
  the form, title beside back arrow.
- Vault credentials: no collapsible in the list. 40 px header icon opens a
  named compact Dialog; credential state stays in `VaultControls`, opened via
  imperative `openCredentials()`. Dialog has unmount `close()`, `aria-busy`,
  busy-guarded Escape/backdrop, focus restore with `isConnected` fallback.
- `/eton` shows decrypted encrypted titles (client-only) when the vault is
  unlocked, with a small lock marker; concealed while locked; no plaintext in
  SSR.
- Editor: normal placeholders ("Title"/"Note content"), icon-only status with
  popover, no status text in sync section, single left close arrow, theme
  follows note, icon-only lock action in footer (see open question).
- Cached-route `showModal()` crash fixed via `VaultDialog` ref + unmount
  `close()` + `beforetoggle` skip. Empty new drafts never create a note or a
  phantom IndexedDB record.

### Council / approvals

- `docs/note-encryption-unlock-ui-plan.md` holds three judged options; all
  four judges approved **Option A** (8/10, 7/10, 7/10, 8/10). A fresh
  `hy4-flash-free` implementation gate check gave 8/10, no blockers.
- `muse-spark-1.3-contributor` is unavailable in this region; owner approved
  `hungerg-free` as replacement reviewer (final 9/10).

### Checks

- Green: `pnpm lint`, `pnpm build`, `pnpm test:notes:encryption` (24 pass),
  `note-encryption.spec`, navigation open-flag spec, `note-card-colors.spec`,
  `note-close.spec`.
- Pre-existing failures confirmed on **stashed baseline**: keyboard spec
  (focus after primary verify, both locales — its credentials section was
  rewritten but this old assertion still fails), release suite (4 tests),
  stress data-path specs, navigation mobile spec. Do not treat as regressions.
- Screenshots (gitignored): `.playwright-mcp/centered-noscroll.png`,
  `option-a-locked.png`, `option-a-credentials.png`, `option-a-modal.png`,
  `new-note-list-unlocked.png`, `new-note-list-locked.png`,
  `locked-state-check.png` (locked panel, centered, this thread),
  `post-change-locked.png` (after the feedback round).

### Checks after the feedback round

- Green: `pnpm lint`, `pnpm build`, `pnpm test:notes:encryption` (24 + 2 pass),
  `note-encryption.spec` (now 2 tests incl. the trash flow),
  `note-close.spec`, `note-card-colors.spec`.
- `note-encryption-navigation.spec`: 1 skipped, 1 failed — the failure is the
  pre-existing navigation **mobile** spec timeout (stuck pre-unlock), listed
  above as baseline. Not a regression.
- End-to-end visual pass in the real UI (fresh enrollment + 2 notes):
  unlocked collection shows cards without the footer lock and one
  destructive menu item each (`.playwright-mcp/unlocked-after-rework.png`,
  `card-menu-open.png`), header/dots titles render as `title` attributes
  (OS-rendered tooltips don't appear in screenshots — verified via DOM),
  trash flow removes the card with no ghost and focuses the next card
  (`after-trash.png`), Trash holds the concealed encrypted card
  (`trash-contains-encrypted.png`), normal `/eton` list unchanged
  (`eton-normal-list.png`).

### Vault credentials for the QA (agent) vault — December 1, 2026

The owner confirmed the QA vault is agent-owned; it was reset this thread and
re-enrolled with a known kit so agents can unlock it. Local dev database
only — treat as throwaway test credentials.

- The passphrase and recovery key were recorded here until December 8, 2026.
  A council review flagged them as committed secrets, so they were removed.
  Provision QA vault credentials out of band; never write them into this repo,
  a doc, a commit message or a test fixture.
- The QA vault enrolled from those credentials must be rotated: delete its
  `note_vaults` rows and encrypted notes server-side, then re-enroll. Old trash
  items age out via retention.
- The removed values are still in commits `c5c957f` and `d57864a`; only the
  working tree is clean. See the round 2 section above for the owner's decision
  on purging them.

### Open question / next steps

- Owner asked what the lock icon in the editor footer is for. Answer: it
  flushes pending encrypted edits and relocks without closing the note; the
  collection lock control is inert behind the modal. It was **left untouched**
  (owner only wanted an answer). If they want it removed, update the stress/
  release specs that click `v.lock` with an editor open.
- Owner runs their own check first. Only after they pass it: commit the work,
  then ask before any further council round.
- Keep enrollment/creation flags closed by default.

## Editor footer round (December 1, 2026, same thread — PAUSED MID-VERIFICATION)

Owner questioned the editor footer's right cluster (lock + status + Sync now)
and then the lock's semantics: "the lock is locking the whole vault, what's
the point of lock in note dialog? it might confuse user, that just lock a
single note." Council (same 3 members) judged; owner's semantic call won.

Decisions (implemented, uncommitted):

1. **Footer lock REMOVED** (owner; council 3/3 had preferred keep — dissent
   noted). `onLock` prop deleted from EncryptedEditor + workspace dialog
   usage; header lock stays the single vault-level control. Close-then-lock
   is the flow now.
2. **Status popover slimmed**: disclosure paragraph dropped; single icon+text
   row (normal popover grammar); status fallback icon `IconCloudUp` →
   `IconCloud` (dedup vs Sync now). "Remote images and embeds stay blocked."
   clause appended to `note.vault.disclosure` (en/vi);
   `note.encryptedEditor.disclosure` deleted (en/vi).
3. **Sync now**: `secondary` → `ghost` + `title`; then owner follow-ups
   applied by main agent: `size` sm → default md (uniform 40px pair with the
   status trigger) and **rendered only when `status !== 'synced'`**
   (verified: no spec clicks it while synced; keyboard spec has no save
   refs; the three disabled/enabled assertions are non-synced states).
4. **Unauthenticated row**: `flex-wrap justify-end` added (mobile overflow).
5. **Dots menu + trash inside the editor: DEFERRED** (deepseek pro,
   hy4+beam con; not owner-asked).
6. Builder also fixed stale spec selectors across
   `note-encryption-stress.spec.ts` (`getByRole('status').filter(…)` →
   `getByRole('button', {name: …})` — the status trigger is icon-only since
   the earlier rework) and inserted close-before-`v.lock` + re-open-after-
   unlock at dialog sites (stress 17 sites, release 5; passkey untouched —
   its v.lock sites are header-only).

Spec state when paused:

- Green: `note-encryption.spec` (2 tests), navigation open-flag, `tsc`,
  eslint on touched files, dictionaries parse. Navigation mobile timeout =
  documented pre-existing.
- Main agent then fixed 3 stress tests flagged by the builder (lock removal
  fallout): `expired authentication` (list fetch 401s on the expired
  session → added `signIn('primary')` + list Retry before the re-open),
  `dirty checkpoint (offline reopen: …)` (moved `setOffline(true)` to after
  the editor re-open; the offline grid cannot list local copies),
  `quota failure blocks lock…` → renamed `quota failure refuses close and
keeps preceding ciphertext checkpoint` and rewritten to the new flow
  (close refused under quota error → restoreQuota → Sync now → synced →
  close → header lock → locked text; no blocked-notice path anymore).
- A stress rerun (tsc + full stress suite) was STARTED and is still running
  in the background; its result has not been checked yet. Release + passkey
  suites have documented/environmental failures (release 4 baseline,
  passkey virtual-authenticator env) — compare against those baselines, do
  not treat as new.
- `a superseded editor can lock` failure = same documented open issue as
  its `close` sibling, not lock-removal fallout.

Resume checklist: read the stress rerun output
(`/Users/khaivd/.local/share/opencode/shell/…/sh_2310b6ddb0019kdXnDeFK0zRrf.out`),
diff failures against the pre-fix run (builder report lists them), fix any
new fallout, then `pnpm lint` + `pnpm build` + node tests +
`note-encryption.spec` + navigation, visual pass of the editor footer
(unlocked QA vault credentials are recorded above), update this handoff,
then owner check → commit.

## The owner's standing requirements (repeated several times — do not renegotiate)

- The encrypted collection screen must look and behave like the normal note
  list screen (`/eton`, `components/note/notes-collection.tsx`). Same chrome,
  same grid, same card primitives, same empty state, same dialog presentation.
- Simplicity wins. Less text. Icons instead of labels where reasonable.
- Reuse existing components instead of inventing parallel ones. The approved
  design source is the preview: `app/[locale]/preview/encrypted-notes/`
  (especially `preview-collection.tsx`) and
  `docs/note-encryption-ui-handoff.md`. Quote: "Both use the familiar note grid
  and editor dialog. A small lock indicator identifies encrypted notes. Locked
  cards conceal their titles and offer unlock in context."
- The owner runs their own check before any review/council round. Do NOT spawn
  a review council until the owner explicitly passes the check.

## Current state

- Branch `feature/note-e2ee`, one unpushed commit (`b1c42c6`) plus **uncommitted
  working-tree changes** in:
  - `components/note/encryption/encrypted-detail.tsx`
  - `components/note/encryption/encrypted-editor.tsx`
  - `components/note/encryption/encrypted-workspace.tsx`
  - `components/note/note-card.tsx` (exports `noteCardTriggerClass`,
    `noteTitleClass`, `NoteEmptyState`; `NoteCardFooter.actions` optional;
    `NoteCardSummary` renders no body article when there is no body)
  - `components/note/note-theme-picker.tsx` (accepts controlled
    `theme`/`onPick` props)
  - `components/note/trash/trash-list.tsx` (uses the new shared primitives)
  - `dictionaries/en.json`, `dictionaries/vi.json` (`encryption.noneTitle`,
    rewritten `encryption.none`)
  - `scripts/browser/note-encryption.spec.ts` (closes the editor dialog before
    locking)
  - `scripts/browser/note-encryption-navigation.spec.ts` (fills the encrypted
    body via a `[contenteditable="true"]` locator — see "test gotchas")
  - `scripts/browser/fixtures.ts` (removes `nextjs-portal` in tests)
  - `lib/notes/navigation.ts` (`noteReturnPath` now also maps
    `source === 'encrypted'` → `/collection/encrypted`)
- Old exploration screenshots were deleted from the repo root. Do not commit
  new ones.
- `tsc --noEmit` and ESLint (touched files) are clean.
- The full browser suite (all specs except `note-search`, which requires the
  separate `_test` database) was still running when this was written; results
  unknown. Re-run it.

## What the rework changed so far

- `encrypted-workspace.tsx` (collection screen): sticky controls row
  (`bg-paper sticky top-16 z-10` like `notes-collection.tsx`) with lock status
  text + lock button on the left, create button on the right; sr-only `h1`;
  one `NoteMasonry` for synced + local records (local ids prefixed `local:`);
  plain serif empty paragraph; ghost icon-only pagination buttons.
- Opening a note on desktop opens the editor inside a `Dialog` styled like
  `NoteDialog`; the list stays mounted behind it.
- `EncryptedList` listens for the `encrypted-notes-changed` window event so the
  grid behind an open editor dialog refreshes after a save.
- Mobile (`isMobileNoteView()`): opening a saved note pushes
  `/full/eton/<id>?focus=1&from=encrypted`; the full page returns to
  `/collection/encrypted` on close via `noteReturnPath`.
- `encrypted-editor.tsx`: renders `NoteWriting` (shared toolbar) with a back
  arrow in `leadingActions` whenever `onClose` exists, maximize link only in
  dialog mode, footer with theme picker + save status + save button. Refused
  writes render `RefusedRecovery`. Theme changes bubble to the workspace via
  `onThemeChange` so the dialog tint matches the note theme.
- Modal (intercepted `eton/@modal` route): one dialog containing status line,
  lock button, close arrow, `VaultControls`, and — once unlocked — the editor
  rendered inline.

## List-behavior changes (owner call, latest)

Owner asked: remove the dead unlock icon on the right of the encrypted
collection, move manual lock to the left, and stop showing pointless locked
placeholder cards; also show unlocked encrypted notes with their real titles
in the normal note list. Implemented by two different-model builders:

- `encrypted-workspace.tsx`: no dead `!unlocked` lock/unlock toggle; manual
  lock icon is on the LEFT of the sticky row (create stays right);
  `EncryptedList` renders only when unlocked. Unlocking affects the whole
  vault, so locked cards were pure placeholders.
- `notes-collection.tsx` + `note-tiny.tsx`: when the vault is unlocked,
  encrypted note titles are decrypted client-side into local state and shown
  in `/eton` with a small lock marker; while locked the concealed
  "Encrypted note" card remains. No decrypted text in server props/SSR HTML,
  search overrides stay plaintext-safe, lock clears decrypted state.
  Verified with `.playwright-mcp/new-locked-list.png`,
  `new-unlocked-list.png`, `new-note-list-unlocked.png`,
  `new-note-list-locked.png`. Checks green: lint, build, 24 node tests,
  note-encryption.spec, navigation open-flag, note-card-colors, note-close.

## Option A implementation (approved by council + owner)

See `docs/note-encryption-unlock-ui-plan.md` for the three judged options and
the unanimous APPROVE A verdict (8/10, 7/10, 7/10, 8/10). Implemented by
Codex `gpt-6-luna`; fresh `hy4-flash-free` gate check: 8/10, no blockers,
gates 1–5 PASS.

- `vault-controls.tsx`: credential state stays local; credentials Dialog with
  unmount `close()`, name, `aria-busy`, busy-guarded Escape/backdrop, focus
  restore with `isConnected` fallback. `SetupScene` `stage="verify"` (method
  from vault purpose, check badges unset) in collection split layout and
  compact locked modal.
- `encrypted-workspace.tsx`: 40 px header credentials trigger calls
  `openCredentials()` via imperative handle; 40 px lock trigger; persistent
  focus fallback heading id. The locked collection composition is vertically
  centered by flex-justification on the full-height section (no added
  `min-h`, so no page scroll), confirmed in `.playwright-mcp/centered-noscroll.png`.
- `note-encryption-keyboard.spec.ts`: credentials flow rewritten for
  trigger → dialog → busy-Escape → focus-return.
  Screenshots: `.playwright-mcp/option-a-{locked,credentials,modal}.png`.
  Checks green: lint, build, 24 node tests, `note-encryption.spec`, navigation
  open-flag. Keyboard spec still fails only at the pre-existing recovery-key
  focus assertion (verified on baseline).

## Latest owner fixes (November 28, 2026)

Owner: "the unlock UI kind of odd, need improvement" and "don't change the
placeholder of encrypted note dialog editor, just leave it like the normal one".

- Locked modal is compact, with the title in the dialog header beside the
  back arrow. The redundant description was removed (`vault.unlockHint`
  deleted from en/vi), the Unlock button carries the method icon
  (fingerprint/key/password) like the setup flow, and the recovery-method
  button uses the same height. Unlock's method icon is hidden while busy, so
  the Button's spinner replaces it instead of appearing beside it — same
  pattern as the setup/activate buttons. Verified with `.playwright-mcp/unlock-refined.png`.
- Encrypted editor placeholders now use the normal note strings
  (`note.editor.title` → "Title", `note.editor.body` → "Note content").
  Accessible labels stay `encryptedEditor.title` / `.body` so existing
  keyboard/browser specs keep working.
  Verified visually with `.playwright-mcp/unlocked-modal.png` and
  `.playwright-mcp/normal-placeholders.png`. Checks green: lint, build,
  24 node tests, `note-encryption.spec`, navigation open-flag spec.

## Replacement UI/UX reviewer: `hungerg-free` (owner request)

Used after `muse-spark-1.3-contributor` was blocked by region. First pass
8.5/10, no blocker, fidelity bar met. Findings: duplicate/dead manual save
control, card hover tint, mouse-open focus, corner-lock overlap. Fixed the two
cheap fidelity items (plain card hover via `hover:bg-transparent
active:bg-transparent`; lock marker moved from absolute corner into
`NoteCardFooter`). Kept the explicit save control — it is the only retry
affordance and browser specs rely on it — and kept keyboard-only focus, which
existing focus tests cover. Re-check: 9/10, no blockers, fidelity bar met.
A cold dev server caused a transient "Loading…" Suspense stall during this
review; a fresh `pnpm dev` restart restored normal setup/spec behavior.

## Named 2-member UI/UX council (November 28, 2026)

Owner named `muse-spark-1.3-contributor` and `hy4-flash-free`.

- `muse-spark-1.3-contributor`: **unavailable** — "This model is not available
  in your country". No substitute was used.
- `hy4-flash-free`: first pass 8/10, one medium finding — the locked
  collection's unlock panel spanned the full desktop width. Fixed by capping
  the non-bare `unlockPanel` at `max-w-md` (`vault-controls.tsx:1218-1222`);
  modal call site passes `bare`, so it is unchanged. Re-check: 9/10, no
  blockers, fidelity bar met. Visual confirmation: `.playwright-mcp/final-locked.png`
  (centered panel, width < 500 px at 1440 px viewport).
  The reviewer's low finding (no move-to-trash menu in the encrypted footer) is
  intentional: encrypted notes have no plaintext trash action.

## Final council verdict

`gpt-6-luna` 9/10, `glm-5.3-flash` 9/10,
`deepseek-v4.1-flash` 8/10 after its last finding was withdrawn on code
inspection (`!dialog || !canMaximize` yields `undefined` for the full-page
inline editor, so no dead-end maximize link renders there). All three approve
the owner's fidelity bar. No open council blockers. No PR was opened.

## Council round 3 + dissenting re-check

Round 3 scores: `gpt-6-luna` 9/10 (no blockers),
`glm-5.3-flash` 9/10 (no blockers), `deepseek-v4.1-flash` 8/10
(maximize return path, local-only card menu, version labels, double lock icon).
The dissenting findings were fixed:

- editor maximize link carries `?from=encrypted` and is hidden until the
  record has a saved note (`canMaximize`), so unsaved/local-only drafts cannot
  navigate to a nonexistent full page;
- full-page menu item only on cards with a synced note; local-only cards get
  no broken route and no empty menu trigger;
- browser-version buttons show their timestamp, footer laptop label dropped
  when those buttons render;
- corner lock marker hidden while the vault is locked (inline lock remains);
- collection section uses the shared `note-collection` class for mobile padding.

## Council round 2 (after round-1 fixes)

Scores: `gpt-6-luna` 8/10, `deepseek-v4.1-flash` 7/10,
`glm-5.3-flash` 9/10. Common remaining asks were addressed:

- Cards now have the standard `NoteCardFooter` with the ellipsis menu
  (full-page action), a small lock marker, and small browser-version actions;
  local-only cards no longer repeat the laptop label in two places.
- Create action now has the normal `note-create.tsx` mobile floating classes.
- Dialog theme now follows the opened note (`onThemeChange` in `display()`),
  and `selectNote` clears the tint when switching/closing notes.
- Full-page editor skips the collection row and `VaultControls` when unlocked.
- Vault metadata-visibility sentence restored in en/vi; save icon uses
  `IconCloudUp` instead of reload.
  Fresh screenshots `.playwright-mcp/final-collection.png` and
  `.playwright-mcp/final-dialog.png` were regenerated after these changes.
  Council round 3 re-reviews.

## Council round 1 (November 27, 2026, second agent)

Three models (`gpt-6-luna` 6/10, `deepseek-v4.1-flash` 6/10,
`glm-5.3-flash` 7/10). All three agreed the empty-create guard left an empty
recovery record in IndexedDB and that the create button did not match
`note-create.tsx`. Two flagged duplicate browser-version cards and the
`font-sans` empty-card label. Fixes applied after that review:

- `encrypted-editor.tsx`: skip checkpoints for empty new drafts, clear any
  existing recovery record on close/unmount (`clearEncryptedRecovery`), keep
  the no-PUT guard. Verified with a temporary browser spec: zero PUT requests
  and zero IndexedDB drafts after creating and closing an empty draft.
- `encrypted-workspace.tsx`: one card per synced note; local browser versions
  become small footer actions on that card instead of duplicate cards; create
  action now uses the normal note-create button classes/icons.
- `note-card.tsx`: `NoteCardEmpty` now uses `font-serif text-base italic`
  (matches the owner's first screenshot; also affects normal note cards).
  Outstanding council view: `gpt-6-luna` still wants encrypted cards to reuse
  `NoteTiny` itself rather than shared primitives; `glm-5.3-flash` considers the
  shared-primitive build acceptable. Council round 2 re-reviews these fixes.

## Update November 27, 2026 (second agent): all three bugs fixed

Uncommitted, on top of `b1c42c6`. Nothing committed yet — owner check first.

1. **`showModal()` crash — fixed.** Root cause (reproduced with instrumented
   Playwright runs): when an encrypted note modal is closed, Next's route
   cache keeps the dialog element connected; the browser drops it from the
   top layer but keeps its `open` attribute, so the dialog is "open as a
   non-modal dialog" and the next `showModal()` on the restored element
   throws. The two Dialogs in `encrypted-workspace.tsx` (modal vault dialog +
   editor dialog) never closed themselves on unmount. Fix: new `VaultDialog`
   wrapper in `encrypted-workspace.tsx` that mirrors `note-dialog.tsx` — ref
   plus a `useLayoutEffect` cleanup that calls `dialog.close()` ("close
   before the browser drops the top layer so the dialog can become modal
   again") and skips view transitions on `beforetoggle`. Verified: three
   open/close/reopen rounds over `/eton` cards with zero showModal errors
   and no lingering open dialogs after close.
2. **Dialog close UX — fixed.** The modal dialog now has ONE close affordance:
   the editor toolbar's back arrow (top-left, `NoteWriting` `leadingActions`)
   when the editor is open, and a single left-side back arrow in the header
   only when `VaultControls` is shown. The duplicated right-side header
   arrow is gone. Escape and backdrop-click in the modal route now go
   through the editor's save-then-close flow (`requestEditorClose`) when the
   editor is open — they previously called `close()` directly and could skip
   saving; the modal editor instance also got `onCloseReady` for that. The
   status line + lock button stay visible in all modal states (hiding the
   header when the editor was open broke the unlock flow in the navigation
   spec — do not hide it).
3. **Collection layout — empty state fixed.** The plain serif paragraph is
   replaced by the shared `NoteEmptyState` dot-grid box (same treatment as
   the trash list) using `encryption.noneTitle` / `encryption.none`. Card
   grid already uses the shared `NoteCard`/`noteCardTriggerClass`/
   `NoteCardSummary` primitives; screenshot-checked against the trash list.

### Test status after these fixes

- `note-encryption.spec`, `note-encryption-navigation.spec` (open-creation
  variant), `pnpm lint` (`tsc` + ESLint), `pnpm build`,
  `pnpm test:notes:encryption`: **pass**.
- `note-encryption-keyboard.spec` (2 failures: focus after primary verify,
  both locales) and all 4 `note-encryption-release.spec` tests: **fail on the
  stashed baseline too** (verified by re-running without the rework changes)
  — pre-existing, not caused by this rework.
- `tmp-crash-repro.spec` / `tmp-empty-state.spec` were temporary and deleted;
  screenshots were not committed.
- Dev server on :3000 left running for the owner's own check.1. **`showModal()` crash** — "Failed to execute 'showModal' on

'HTMLDialogElement': The dialog is already open as a non-modal dialog, and
therefore cannot be opened as a modal dialog." when opening an encrypted
note from the normal note list after unlocking. Likely cause: more than one
`<dialog>` mounts in the modal path, or the same dialog element is opened
twice (the `@modal` route wraps the workspace in a `Dialog` while the
workspace can render its own `Dialog`s; check
`app/[locale]/(note)/eton/@modal/(.)[id]/page.tsx` →
`encrypted-detail.tsx` → `encrypted-workspace.tsx` modal branch, and how
`@kaiverse/k/ui` Dialog calls `showModal()`). Reproduce: unlock the vault,
go to `/eton`, click an encrypted card. Guard against double-open or render
exactly one dialog for the modal route. 2. **Dialog close UX is wrong** — the modal dialog's back arrow sits on the
right (should be left, matching `NoteDialog`), and it duplicates the
editor toolbar's back arrow (both close). Pick ONE close affordance, on the
left, like `NoteDialog`/`NoteFullView`. 3. **Collection layout still off** — cards/spacing/empty state do not match
the note list closely enough. The owner specifically called out the empty
state: the current plain serif paragraph is not what they want. Reuse the
exact empty-state treatment from the note list screen (or `NoteEmptyState`
/ the trash list's dot-grid box) — compare with
`notes-collection.tsx` empty rendering and the preview, and match it.

## Suggested approach for the next agent

- Before coding, open the preview (`/en/preview/encrypted-notes`, dev-only,
  no auth) and the real note list side by side; screenshot both and diff.
- Reuse `NoteTiny` itself for collection cards if possible instead of
  hand-rolling card markup — it already renders the lock-icon variant for
  encrypted notes (`data.isEncrypted`), the footer, the actions menu, and the
  mobile full-route behavior. Wire the encrypted select/unlock into its
  `onOpen`/`href` props. Keep the preview's laptop "Saved on this browser"
  footer indicator for local copies.
- Treat `VaultControls` as a black box (setup / unlock / credentials). Do not
  restyle its internals in the same pass.
- Editor presentation: match `NoteDialog` exactly — one back arrow, top-left,
  in the toolbar; maximize link; footer strip. Check `note-dialog.tsx` for the
  canonical structure and class strings.

## Test & verification commands

```
pnpm dev   # must be running first
NOTES_TEST_ORIGIN=http://localhost:3000 pnpm test:notes:browser \
  note-encryption.spec note-encryption-navigation.spec \
  note-encryption-keyboard.spec note-encryption-release.spec
pnpm lint
pnpm build
```

- `note-search.spec` requires a database whose name contains `_test` — the
  guard is intentional, do not bypass it.
- `note-encryption-keyboard.spec` was failing BEFORE this rework (recovery-key
  focus after primary verify, both locales) — pre-existing, still open.
- Test gotchas learned the hard way:
  - Playwright `fill` throws instantly ("Element is not an <input>...") on a
    Tiptap div that exists but is still loading. Target the editable surface:
    `div[role="textbox"][aria-label="${editor.body}"][contenteditable="true"]`.
  - The Next dev overlay (`nextjs-portal`) intercepts clicks near viewport
    edges; `fixtures.ts` removes it.
  - The keyboard spec and navigation spec use `en` and `vi` — never hardcode
    English labels in locators.

## Pending items the owner asked for earlier

- After the owner passes the check: run a council review (council skill).
  Only two providers could run child tasks then (Codex `gpt-6-luna`, OpenCode
  models); Claude and others were disabled. Ask the owner before starting.
- Keep enrollment/creation flags closed by default
  (`NOTE_ENCRYPTION_*_ENABLED`).
- Re-run `pnpm test:notes:encryption` (node tests) after touching the
  encryption data path.

# Note Encryption UI/UX Redesign — Handoff

Branch: `feature/note-e2ee` (pre-PR; no production encrypted notes exist yet)

## Goal

Remove redundant encryption navigation/UI, move encryption management under Settings, unify note creation to a single `New note` button with an always-available `Encrypt` flow, and fix UI/UX bugs discovered during review.

## Status

Design discussion only. No code has changed, and **the owner has not approved implementation**. Do not start building until they say so.

## Proposed Scope

The owner asked for a single note list, credential management moved out of the list area, and encrypting existing notes. The details below come from the council discussion and have not been signed off as a whole.

### 1. Remove Redundant 2nd Menu List (`/collection/encrypted`)

- Consolidate encrypted notes into the main note list (`/eton`) and `/collection/browser-work`.
- Upgrade the `Encrypted` filter to be server-paginated on `notes.isEncrypted` (currently filters only loaded 24-note pages client-side).
- Bring full parity to `/eton` and `/collection/browser-work`:
  - In-place Unlock / Lock control.
  - Local encrypted drafts & recovery (`etoN-encrypted-note-recovery`) visibility so offline/unsynced encrypted notes never vanish.
  - Untitled encrypted card previews and blocked-lock banner.
- Update test files referencing `/collection/encrypted`.

### 2. Move Encryption Setup & Unlock Management to `/settings/encryption`

- Add dedicated `/settings/encryption` tab alongside `/settings/account`, with a compact summary/link card inside `/settings/account`.
- Register `/settings/encryption` in `config/auth.ts` and `lib/notes/network-policy.ts` (`NetworkOnly`), and repoint Google re-auth in `lib/account/reauth.ts`.
- Keep unlock/passkey errors isolated from "Delete account".
- Remove the redundant unlock-before-replace step when changing unlock method.
- Replace internal "vault / credentials" jargon with plain user-facing wording.

### 3. Single `New note` Button + Always-Clickable `Encrypt` in Editor

- Keep one `New note` button everywhere (no separate "New encrypted note" button).
- Starting a new note while the `Encrypted` filter is active pre-selects `Encrypt`.
- Never freeze or disable `Encrypt` after the user starts typing:
  - **Before first server autosave (< 3 s) or while offline:** Pause ordinary timers, seed `EncryptedEditor` with in-memory `{ title, content, theme }`, seal the first encrypted checkpoint, then clear the ordinary local Dexie draft. Zero warning dialog needed (plaintext never left the browser).
  - **After first server save or on any existing ordinary note:** Require online + unlocked, show a 1-time confirmation notice explaining that older plaintext copies may still exist in server backups or other devices, then encrypt.
- No Settings toggle for "New notes start as encrypted" (dropped).
- Masonry layout note: card height shrinks when encrypted, so masonry reflows regardless; letting the newly encrypted note appear at the top is acceptable/helpful UX (no `createdAt` hack needed).

### 4. Bundled UI/UX Bug Fixes

- Distinct `unsaved` vs `local` save-status icons.
- 1-tap `Lock encrypted notes` control next to Maximize in both modal and full-page editors.
- `Move to Trash` action in encrypted editor menu.
- Trash card styling consistency for encrypted notes.
- `<label htmlFor>` accessibility fixes in encryption forms.

## Open Decision: Offline-Edit Edge Case

**Scenario:** Device 2 (e.g., phone) edited an ordinary note offline while Device 1 (laptop) encrypted that note. When Device 2 reconnects, what happens to Device 2's offline edits?

**Owner's ideas the council argued against (the owner has not dropped either):**

- **"Keep both", with the offline edit staying unencrypted next to the encrypted note:** Both members said it is a privacy footgun (people tap "Keep both" under stress and upload sensitive edits unencrypted), a blind choice before unlocking, and leaves two copies that are easy to confuse.
- **Only a popup or message, so the user backs the edits up by hand:** Both said a plain popup loses work when dismissed. Opus 5.5 added that copying leaks through clipboard history/sync and breaks formatting. Gemini Neon called it "almost right" and kept a **Copy text** action in its option.

**Unanswered owner question:** would "show a message, user backs up manually, no merge buttons" work, and what would that UX flow look like? The owner was asking for confirmation, not proposing it as final. They expect the answer as a short visual flow, not text.

**The two council options:**

| Option                                   | UX on Device 2 Reconnect                                                                                                                                                                                                      | Backend Mechanism                                                                                                                                                             | Tradeoff                                                                                                                            |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| **Opus 5.5 — In-Place Review**           | No popup; edits stay locally on Device 2. Encrypted note card gets badge _"Unsaved edits from this phone"_. Tap & unlock → edits appear inline below the note → **Add to note** (primary) or **Keep separately (encrypted)**. | Convert note **in place** (`'encrypt'` CAS in `db/repositories/note-encryption.ts`, keep note ID, sibling-tab pause, quarantine stale ordinary drafts).                       | Best merge UX, keeps note URL, zero clipboard; larger build touching ordinary draft recovery.                                       |
| **Gemini Neon — Persistent Local Draft** | No popup; edits saved as a persistent on-device draft (never lost on close). Calm banner: _"1 offline draft (note was encrypted elsewhere)"_ → **Review** anytime → **Save as encrypted note** / **Copy text** / **Delete**.  | **Replace** note (single-tx insert new encrypted note + hard-delete old row + tombstone flag on `note_creation_keys` so Device 2 knows it was encrypted, not merely deleted). | Simpler, isolated build (does not touch ordinary draft/export code); saves as a separate encrypted note instead of in-editor merge. |

Notes on the split:

- The owner earlier said Replace "seems fine", including the jump to the top, and saw no advantage in converting in place. That was before the offline-edit discussion.
- Gemini Neon first recommended converting in place, then moved to Replace with a local draft when asked about the manual-backup idea.
- Opus 5.5 argues Replace is not simpler here: the other device only learns the note was "deleted", so it needs the extra "was encrypted" marker.

## Next Steps for the Incoming Thread

1. Answer the unanswered question above with a short visual flow, then let the owner pick an option. Report what the council said; keep it short, plain, and from the user's point of view.
2. After the owner approves implementation, build the proposed scope and the chosen option in phases:
   - Phase 1: `/settings/encryption` tab, Account summary link, re-auth & direct unlock-method change.
   - Phase 2: Unified `/eton` + `/collection/browser-work` parity, server-backed `Encrypted` filter, remove `/collection/encrypted` menu item, and bundled bug fixes.
   - Phase 3: Single `New note` button + always-clickable `Encrypt` flow + chosen offline-edit handling.
3. Run `pnpm lint` and encryption test suites, then review.

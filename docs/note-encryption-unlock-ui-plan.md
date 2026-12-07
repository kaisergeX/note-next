# Unlock + credentials UI — three design options for council judgment

Status: **historical proposal**. Option A was approved by council and owner and
is implemented; this document records the options that were judged, not the
current scope. Later changes are tracked in
`docs/note-encryption-list-rework-handoff.md`. November 28, 2026. Supersedes the
single-option draft.

## Brief and fixed constraints

Owner said:

- "vault credential section in the list need rework, i don't like a
  collapsible that consume list space"
- "the unlock UI in encryption list need rework, that too boring, we are
  wasting the illustration in the setup flow, that only happen once"

Non-negotiable design source: `DESIGN.md`, `docs/note-encryption-ui-handoff.md`,
and the approved artwork `components/note/encryption/setup-scene.tsx`
(pastel note-grid tiles with a lock/key/fingerprint clipped into them).
No new palette, typeface, radius, shadow, artwork, or motion. Keep copy short,
reuse shared primitives, and keep all encryption behavior intact.

Behavior already settled and **not** up for redesign: locked placeholder cards
hidden; manual lock control on the left of the collection row; create on the
right; unlocked encrypted titles shown in `/eton`; compact locked modal with
title beside the back arrow; cached-route `showModal()` crash fix preserved.

Shared conditions for every option:

- Use `stage="verify"` of `SetupScene` for unlock (fingerprint/key), not
  `stage="setup"` — setup keeps its own lock-glyph identity. Record this as a
  deliberate deviation from the old handoff ("collection uses usual UI").
- Illustration stays `aria-hidden`, `pointer-events-none`, static.
- Any new Dialog uses the existing `VaultDialog`/`ConfirmationDialog` pattern:
  ref + unmount `close()` cleanup, Escape/backdrop dismissal blocked while
  `busy`, accessible name, focus return with fallback when the cached trigger
  is disconnected, 40 px hit areas with no overlap.
- Client-only decryption; no decrypted text in server props or SSR HTML.
- Keyboard spec must be rewritten for the changed tab order/focus/dismissal.

---

## Option A — Header icon + dialog, split unlock

**Credentials:** remove `<details>` entirely from the list. Put one ghost
icon-only button in the collection sticky row (left cluster, beside lock)
named with `vault.credentialSettings`; it opens a compact Dialog holding the
existing credential state machine.

**Unlock:** two-column centered composition — `SetupScene` artwork on the
left (no enclosing card), unchanged unlock form on the right. Mobile stacks
artwork above form. Locked modal gets small artwork above the unchanged form.

```
Collection, locked:
┌────────────────────────────────────────────────────────────┐
│ [lock] [credentials]                          [create +]   │
├────────────────────────────────────────────────────────────┤
│   ┌────────────────┐    Unlock encrypted notes             │
│   │ pastel tiles   │    Vault passphrase                   │
│   │ clipped key    │    [ input              👁 ]          │
│   └────────────────┘    [🔑 Unlock] [Use recovery]         │
└────────────────────────────────────────────────────────────┘
```

Pros: smallest change; credentials stay near the vault they configure;
unlock gets a clear visual anchor. Cons: icon discoverability; a second
Dialog surface near the collection; state bridge between workspace header and
`VaultControls` must be designed (lift state or let `VaultControls` own the
trigger/dialog and reuse the same wrapper).

## Option B — Settings-first, staged unlock

**Credentials:** remove from the collection completely. Move the whole
credential block to the existing `/settings/account` surface as a dedicated
"Encrypted notes" section. The collection keeps only lock/create.

**Unlock:** treat locked state like a setup stage — large `SetupScene` above
a centered form, generous vertical space, no two columns. Locked modal stays
compact with small artwork, as in A.

```
Collection, locked:
┌────────────────────────────────────────────────────────────┐
│                  ┌──────────────────────┐                  │
│                  │  pastel note grid    │                  │
│                  │  clipped key glyph   │                  │
│                  └──────────────────────┘                  │
│                    Unlock encrypted notes                  │
│                    Vault passphrase                        │
│                    [ input           👁 ]                  │
│                    [🔑 Unlock] [Use recovery]              │
└────────────────────────────────────────────────────────────┘
```

Pros: list is cleanest; setup/unlock feel like one visual story; credentials
live with other account settings. Cons: new surface and navigation path;
loses proximity to the vault; more work and new copy; settings route may not
be the user's mental home for vault credentials.

## Option C — Sidebar action, compact unlock

**Credentials:** a ghost icon action attached to the "Encrypted" item in the
existing collections sidebar, opening the same compact Dialog as A. Zero
change to the collection header row.

**Unlock:** keep one narrow column, but place a modest `SetupScene` directly
above the unlock panel (no two-column split). Most restrained use of artwork.

```
Sidebar:  [▤ All notes]
          [🔒 Encrypted] [⚙]   ← credentials action
          [🗑 Recently deleted]

Collection, locked:
┌────────────────────────────────────────────────────────────┐
│  [lock]                                        [create +]  │
├────────────────────────────────────────────────────────────┤
│              ┌───────────────┐                            │
│              │ small artwork │                            │
│              └───────────────┘                            │
│              Unlock encrypted notes                       │
│              Vault passphrase                             │
│              [ input        👁 ]                           │
│              [🔑 Unlock] [Use recovery]                    │
└────────────────────────────────────────────────────────────┘
```

Pros: least visual change to the collection list; artwork is present but
quiet; sidebar already is the collection switcher. Cons: discoverability of
a sub-action on a nav item; nested interactive controls on one row need care
for keyboard/40 px targets; artwork may read as decoration rather than stage.

---

## Trade-off summary

| Option | List space | Credential discoverability | Unlock character         | Cost       |
| ------ | ---------- | -------------------------- | ------------------------ | ---------- |
| A      | none       | medium (header icon)       | strong split composition | low/medium |
| B      | none       | low (settings route)       | strongest, stage-like    | high       |
| C      | none       | medium/low (sidebar)       | quiet, single column     | medium     |

## Council verdict — all four judges APPROVE Option A

| Judge                          | A    | B    | C    | Verdict   |
| ------------------------------ | ---- | ---- | ---- | --------- |
| Codex `gpt-6-luna`             | 8/10 | 6/10 | 5/10 | APPROVE A |
| OpenCode `hy4-flash-free`      | 7/10 | 6/10 | 5/10 | APPROVE A |
| OpenCode `deepseek-v4.1-flash` | 7/10 | 5/10 | 4/10 | APPROVE A |
| OpenCode `glm-5.3-flash`       | 8/10 | 6/10 | 6/10 | APPROVE A |

Consensus: A removes the list-space collapsible, gives the approved artwork a
genuine second use, and stays inside DESIGN.md without a new route or copy.
B over-builds (new settings surface, dilutes setup); C under-delivers and
loses credentials access on mobile (sidebar only).

Implementation gates agreed by council (must land in the same change):

1. **State bridge:** credential/unlock state (`entry`, `reveal`, `busy`,
   `replacementDraft`, `signedReplacement`, `replacementFocus`) stays inside
   `VaultControls` — it is 1400+ lines of focus/auth state and `rawUnlock()`
   reads the credential panel's own input. The workspace header ghost button
   opens it via an imperative handle (`openCredentials()`), not lifted state
   or duplicated fields. Dialog renders from `VaultControls`.
2. **Dialog plumbing:** copy `ConfirmationDialog` behavior exactly — ref +
   unmount `close()` (cached-route `showModal()` crash), accessible name,
   `aria-busy`, Escape/backdrop blocked while `busy`, focus restore with an
   `isConnected` fallback to a persistent heading/element when the cached
   trigger is disconnected. `VaultDialog` is the second precedent.
3. **Target size:** header icon ≥40 px, ≥8 px clear of the lock button and
   create action; no overlap at narrow widths.
4. **Artwork:** `stage="verify"` with `method={purpose}`; leave
   `primaryChecked`/`recoveryChecked` unset on unlock so success badges never
   lie. Keep `aria-hidden`/`pointer-events-none` and no new motion. Record the
   deviation from the old handoff ("collection uses usual UI").
5. **Keyboard spec:** rewrite the entire credentials section — tab to header
   icon → Enter → dialog focus/name → tab order → Escape-while-busy blocked →
   focus returns to a connected trigger/fallback. In-page replacement
   assertions must survive the dialog context.
6. No decrypted text in server props/SSR; no new dictionary keys; mobile
   stacks artwork above the form.

**Owner approval still required before implementation.**

## Questions for council

1. Which option best fits the owner's intent and the app's restraint? Pick
   **one** of A/B/C (or explicitly reject all and describe the alternative).
2. Is `stage="verify"` the right illustration for unlock, or would a new
   neutral variant be justified despite the "no new artwork" rule?
3. Which credential placement is most discoverable without reintroducing
   list clutter?
4. Any WCAG/DESIGN.md/data-path blocker in the winning option, especially
   around the Dialog state bridge, busy dismissal, and keyboard spec changes?

Score **each option out of 10** and give an overall verdict: **APPROVE [option]**
or **REJECT all**. Under 600 words. No praise. Implementation waits for the
owner's decision after this review.

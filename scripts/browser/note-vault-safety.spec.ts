import type {BrowserContext, Page} from '@playwright/test'
import {test, expect} from './fixtures'
import {
  encodeRecoveryKey,
  generateRoot,
} from '../../lib/notes/encryption/crypto'
import messages from '../../dictionaries/en.json' with {type: 'json'}

const v = messages.note.vault,
  e = messages.note.encryptedEditor,
  l = messages.note.encryption,
  trash = messages.note.trash
const collection = '/en/collection/encrypted'
const minute = 60_000

test.beforeEach(async ({noteApp}) => {
  expect(noteApp.ownerId).toBeTruthy()
})

const button = (page: Page, name: string) =>
  page.getByRole('button', {name, exact: true})
const alert = (page: Page, text: string) =>
  page.getByRole('alert').filter({hasText: text})
const body = (page: Page) =>
  page.getByRole('textbox', {name: e.body, exact: true})
const secrets = (page: Page) => page.locator('p.font-mono')

const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((hidden) => {
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => hidden,
    })
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (hidden ? 'hidden' : 'visible'),
    })
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)

/** Everything this origin has stored, as text. */
const stored = (page: Page) =>
  page.evaluate(async () => {
    const found: unknown[] = [{...localStorage}, {...sessionStorage}]
    for (const {name} of await indexedDB.databases()) {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const opening = indexedDB.open(name!)
        opening.onsuccess = () => resolve(opening.result)
        opening.onerror = () => reject(opening.error)
      })
      for (const store of db.objectStoreNames)
        found.push(
          await new Promise((resolve, reject) => {
            const read = db.transaction(store).objectStore(store).getAll()
            read.onsuccess = () => resolve(read.result)
            read.onerror = () => reject(read.error)
          }),
        )
      db.close()
    }
    return JSON.stringify(found) + document.cookie
  })

/** Opens the save step of a passphrase setup and reads both keys. */
async function saveStep(page: Page) {
  await page.goto(collection)
  await button(page, v.setup).click()
  const phrase = await secrets(page).first().innerText()
  await button(page, v.reveal).click()
  const kit = await secrets(page).last().innerText()
  return {phrase, kit}
}

async function expectConcealed(
  page: Page,
  keys: {phrase: string; kit: string},
) {
  await expect(button(page, v.showPhrase)).toBeVisible()
  await expect(button(page, v.reveal)).toBeVisible()
  const html = await page.content()
  expect(html).not.toContain(keys.phrase)
  expect(html).not.toContain(keys.kit)
}

async function expectForgotten(
  page: Page,
  keys: {phrase: string; kit: string},
) {
  await expect(button(page, v.showPhrase)).toHaveCount(0)
  await expect(button(page, v.hidePhrase)).toHaveCount(0)
  await expect(secrets(page)).toHaveCount(0)
  const typed = await page
    .locator('input, textarea')
    .evaluateAll((fields) =>
      fields.map((field) => (field as HTMLInputElement).value).join(),
    )
  const html = (await page.content()) + typed
  expect(html).not.toContain(keys.phrase)
  expect(html).not.toContain(keys.kit)
}

test('a hidden save step conceals both keys and keeps them for five minutes', async ({
  page,
  context,
}) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.clock.install()
  const keys = await saveStep(page)
  await expect(page.getByText(v.backupWarning, {exact: true})).toBeVisible()
  await button(page, v.copyPhrase).click()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    keys.phrase,
  )
  await expect(
    page.getByRole('status').filter({hasText: v.copyPhraseSuccess}),
  ).toHaveCount(1)

  // Time spent reading before leaving does not shorten the five minutes.
  await page.clock.fastForward(12 * minute)
  await setHidden(page, true)
  await expectConcealed(page, keys)
  await page.clock.fastForward(4 * minute)
  await setHidden(page, false)
  await expectConcealed(page, keys)
  await button(page, v.showPhrase).click()
  await button(page, v.reveal).click()
  await expect(secrets(page).first()).toHaveText(keys.phrase)
  await expect(secrets(page).last()).toHaveText(keys.kit)

  // Each trip gets its own five minutes.
  await setHidden(page, true)
  await page.clock.fastForward(4 * minute)
  await setHidden(page, false)
  await button(page, v.showPhrase).click()
  await expect(secrets(page).first()).toHaveText(keys.phrase)
  const everything = await stored(page)
  expect(everything).not.toContain(keys.phrase)
  expect(everything).not.toContain(keys.kit.split('.')[1])
})

for (const clock of ['timer', 'clock only'] as const)
  test(`keys hidden for over five minutes are cleared and the page says so (${clock})`, async ({
    page,
  }) => {
    await page.clock.install()
    const keys = await saveStep(page)
    await setHidden(page, true)
    if (clock === 'timer') await page.clock.fastForward(5 * minute + 1000)
    // The time passes without any timer running, as on a sleeping device.
    else
      await page.clock.setSystemTime(
        (await page.evaluate(() => Date.now())) + 6 * minute,
      )
    await setHidden(page, false)
    await expect(alert(page, v.setupKeysCleared)).toBeVisible()
    await expectForgotten(page, keys)
    await button(page, v.restart).click()
    await expect(alert(page, v.setupKeysCleared)).toHaveCount(0)
    await expect(button(page, v.setup)).toBeVisible()
  })

test('a visible idle lock on the backup step shows keys were cleared by locking', async ({
  page,
}) => {
  await page.clock.install()
  const keys = await saveStep(page)
  await page.clock.fastForward(15 * minute + 1000)
  await expect(alert(page, v.setupKeysLocked)).toBeVisible()
  await expect(alert(page, v.setupKeysCleared)).toHaveCount(0)
  await expectForgotten(page, keys)
})

const revocations: Record<
  string,
  (page: Page, context: BrowserContext, ownerId: string) => Promise<unknown>
> = {
  'a lock in another tab': async (_, context, ownerId) => {
    const other = await context.newPage()
    await other.goto('/en')
    await other.evaluate(
      (ownerId) =>
        localStorage.setItem(
          'eton-vault-lock',
          JSON.stringify([ownerId, crypto.randomUUID()]),
        ),
      ownerId,
    )
    await other.close()
  },
  'leaving the document': (page) =>
    page.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent('pagehide')),
    ),
  'a return from the back/forward cache': (page) =>
    page.evaluate(() =>
      window.dispatchEvent(
        new PageTransitionEvent('pageshow', {persisted: true}),
      ),
    ),
}

for (const [name, revoke] of Object.entries(revocations))
  test(`keys kept for a hidden page are cleared at once by ${name}`, async ({
    page,
    context,
    noteApp,
  }) => {
    const keys = await saveStep(page)
    await setHidden(page, true)
    await expectConcealed(page, keys)
    await revoke(page, context, noteApp.ownerId)
    await setHidden(page, false)
    await expectForgotten(page, keys)
    await expect(alert(page, v.setupKeysCleared)).toHaveCount(0)
  })

async function returnToKeptKeys(page: Page) {
  const keys = await saveStep(page)
  await setHidden(page, true)
  await setHidden(page, false)
  await expectConcealed(page, keys)
  return keys
}

test('kept keys are cleared by discarding the setup', async ({page}) => {
  const keys = await returnToKeptKeys(page)
  await button(page, v.changeMethod).click()
  await expectForgotten(page, keys)
  await expect(button(page, v.setup)).toBeVisible()
})

test('kept keys are cleared by signing out, even if sign-out fails', async ({
  page,
}) => {
  const keys = await returnToKeptKeys(page)
  await page.route('**/api/auth/signout', (route) => route.abort('failed'))
  await button(page, 'Open user menu').click()
  await button(page, 'Sign Out').click()
  await expectForgotten(page, keys)
})

test('kept keys are cleared by an account switch', async ({page, noteApp}) => {
  const keys = await returnToKeptKeys(page)
  await noteApp.signIn('secondary')
  await setHidden(page, false)
  await expectForgotten(page, keys)
})

test('kept keys are cleared by leaving the view', async ({page}) => {
  const keys = await returnToKeptKeys(page)
  await page
    .getByRole('link', {name: messages.note.encryption.collection, exact: true})
    .filter({visible: true})
    .first()
    .click()
  await expect(page).toHaveURL(/\/en\/eton$/)
  expect(await page.content()).not.toContain(keys.phrase)
  await page.goBack()
  await expect(button(page, v.setup)).toBeVisible()
  await expectForgotten(page, keys)
})

/** Sets up a passphrase vault through the page and ends on its lock screen. */
async function createVault(page: Page) {
  const keys = await saveStep(page)
  await button(page, v.continueToVerify).click()
  const primary = page.getByRole('textbox', {
    name: v.passphraseLabel,
    exact: true,
  })
  const recovery = page.getByRole('textbox', {
    name: v.recoveryKey,
    exact: true,
  })

  // A wrong secret is named as such in the setup checks too.
  await primary.fill(`${keys.phrase} amber`)
  await button(page, v.verifyPrimary).click()
  await expect(alert(page, v.secretRejected)).toBeVisible()
  await primary.fill(keys.phrase)
  await button(page, v.verifyPrimary).click()
  await recovery.fill(await encodeRecoveryKey(generateRoot()))
  await button(page, v.verifyRecovery).click()
  await expect(alert(page, v.secretRejected)).toBeVisible()
  await recovery.fill(`  ${keys.kit} `)
  await button(page, v.verifyRecovery).click()
  await expect(button(page, v.verifyRecovery)).toBeHidden()
  await button(page, v.activate).click()
  await expect(button(page, v.unlock)).toBeVisible()
  return keys
}

test('a secret that does not open the vault is named, and padded recovery keys work', async ({
  page,
}) => {
  test.setTimeout(120_000)
  const {phrase, kit} = await createVault(page)
  const passphrase = page.getByLabel(v.passphrase, {exact: true})
  const rejected = alert(page, v.secretRejected)
  const unlock = button(page, v.unlock)

  await passphrase.fill(`${phrase} `)
  await unlock.click()
  await expect(rejected).toBeVisible()

  await button(page, v.useRecovery).click()
  const recovery = page.getByLabel(v.recoveryKey, {exact: true})
  for (const wrong of [
    'not a recovery key',
    await encodeRecoveryKey(generateRoot()),
  ]) {
    await recovery.fill(wrong)
    await unlock.click()
    await expect(rejected).toBeVisible()
    await expect(recovery).toHaveValue('')
  }
  await recovery.fill(`\t  ${kit}  `)
  await unlock.click()
  await expect(button(page, v.lock)).toBeVisible()

  // Replacement authorization and confirmation say the same.
  await button(page, v.credentialSettings).click()
  const dialog = page.getByRole('dialog', {
    name: v.credentialSettings,
    exact: true,
  })
  const inDialog = dialog.getByRole('alert').filter({hasText: v.secretRejected})
  await dialog.getByLabel(v.passphrase, {exact: true}).fill('not the phrase')
  await button(page, v.replacePassphrase).click()
  await expect(inDialog).toBeVisible()
  await dialog.getByLabel(v.passphrase, {exact: true}).fill(phrase)
  await button(page, v.replacePassphrase).click()
  await dialog
    .getByLabel(v.replacementConfirmation, {exact: true})
    .fill('not the new phrase')
  await button(page, v.confirmReplacement).click()
  await expect(inDialog).toBeVisible()
})

/** A vault, unlocked, ready to create notes. */
async function unlockedVault(page: Page) {
  await page.goto(collection)
  await button(page, v.setup).click()
  const phrase = await secrets(page).first().innerText()
  await button(page, v.reveal).click()
  const kit = await secrets(page).last().innerText()
  await button(page, v.continueToVerify).click()
  await page
    .getByRole('textbox', {name: v.passphraseLabel, exact: true})
    .fill(phrase)
  await button(page, v.verifyPrimary).click()
  await page.getByRole('textbox', {name: v.recoveryKey, exact: true}).fill(kit)
  await button(page, v.verifyRecovery).click()
  await expect(button(page, v.verifyRecovery)).toBeHidden()
  await button(page, v.activate).click()
  const unlock = async () => {
    await page.getByLabel(v.passphrase, {exact: true}).fill(phrase)
    await button(page, v.unlock).click()
  }
  await unlock()
  await expect(button(page, v.lock)).toBeVisible()
  return {unlock, phrase}
}

/** Creates a note and leaves it open, saved to the account. */
async function createNote(page: Page, text: string) {
  const sent = page.waitForRequest(
    (request) =>
      request.method() === 'PUT' &&
      request.url().includes('/api/note-encryption/'),
  )
  await button(page, l.create).click()
  await expect(body(page)).toBeEditable()
  await body(page).fill(text)
  await button(page, e.save).click()
  const noteId = new URL((await sent).url()).pathname.split('/').pop()!
  await expect(button(page, e.synced)).toBeVisible()
  return noteId
}

async function closeNote(page: Page) {
  await button(page, e.close).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
}

const copies = (page: Page, noteId: string) =>
  page.evaluate(async (noteId) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const opening = indexedDB.open('etoN-encrypted-note-recovery')
      opening.onsuccess = () => resolve(opening.result)
      opening.onerror = () => reject(opening.error)
    })
    const read = (store: string) =>
      new Promise<{id: string; stableNoteId?: string; status?: string}[]>(
        (resolve, reject) => {
          const request = db.transaction(store).objectStore(store).getAll()
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => reject(request.error)
        },
      )
    const headers = (await read('headers')).filter(
      (row) => row.stableNoteId === noteId,
    )
    const payloads = await read('payloads')
    db.close()
    return headers.map((row) => ({
      status: row.status,
      sealed: payloads.some((payload) => payload.id === row.id),
    }))
  }, noteId)

/** Removes a note's browser copies, as clearing site data would. */
const loseCopies = (page: Page, noteId: string) =>
  page.evaluate(async (noteId) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const opening = indexedDB.open('etoN-encrypted-note-recovery')
      opening.onsuccess = () => resolve(opening.result)
      opening.onerror = () => reject(opening.error)
    })
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(['headers', 'payloads'], 'readwrite')
      const read = tx.objectStore('headers').getAll()
      read.onsuccess = () => {
        for (const row of read.result)
          if (row.stableNoteId === noteId) {
            tx.objectStore('headers').delete(row.id)
            tx.objectStore('payloads').delete(row.id)
          }
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
    db.close()
  }, noteId)

test('a note made here reopens with its text after its browser copy is lost', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(120_000)
  const vault = await unlockedVault(page)
  const noteId = await createNote(page, 'Already on the server')
  const other = await context.newPage()
  await other.goto('/en')
  await other.evaluate(
    (ownerId) =>
      localStorage.setItem(
        'eton-vault-lock',
        JSON.stringify([ownerId, crypto.randomUUID()]),
      ),
    noteApp.ownerId,
  )
  await other.close()
  await expect(body(page)).toHaveCount(0)
  await loseCopies(page, noteId)
  await vault.unlock()
  await expect(body(page)).toHaveText('Already on the server')
})

test('after an idle lock that could not save, one press reaches Discard', async ({
  page,
  context,
}) => {
  test.setTimeout(120_000)
  await context.addInitScript(() => {
    const put = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (
      this: IDBObjectStore,
      ...args: Parameters<typeof put>
    ) {
      if (
        sessionStorage.getItem('storage-full') &&
        this.transaction.db.name === 'etoN-encrypted-note-recovery'
      )
        throw new DOMException('Synthetic full storage', 'QuotaExceededError')
      return put.apply(this, args)
    }
  })
  await page.clock.install()
  await unlockedVault(page)
  await createNote(page, 'Saved once')
  await page.route('**/api/note-encryption/*', (route) =>
    route.request().method() === 'PUT' ? route.abort() : route.continue(),
  )
  await page.evaluate(() => sessionStorage.setItem('storage-full', '1'))
  await body(page).fill('Only in this tab')
  await page.clock.fastForward(15 * minute + 1000)
  const blocked = alert(page, l.blocked)
  await expect(blocked).toBeVisible()
  // Another idle period passes with the device asleep, so no timer runs.
  const sleep = async () =>
    page.clock.setSystemTime(
      (await page.evaluate(() => Date.now())) + 16 * minute,
    )
  await sleep()
  await button(page, l.discard).click()
  const confirm = button(page, l.confirmDiscard)
  await expect(confirm).toBeVisible()

  // A retry that fails starts another episode, which needs its own confirmation.
  await button(page, l.retry).click()
  await expect(button(page, l.discard)).toBeVisible()
  await expect(confirm).toHaveCount(0)

  // So does a later lock, after a retry that worked.
  await button(page, l.discard).click()
  await page.evaluate(() => sessionStorage.removeItem('storage-full'))
  await button(page, l.retry).click()
  await expect(blocked).toHaveCount(0)
  await page.reload()
  await expect(button(page, v.unlock)).toBeVisible()
})

/** Trashes the note from its card in the encrypted collection. */
async function trashNote(page: Page, noteId: string, unsaved = false) {
  const trigger = page.locator(`[data-note-id="${noteId}"]`)
  const card = page.getByRole('listitem').filter({has: trigger})
  const move = card.getByRole('button', {name: trash.move, exact: true})
  await card
    .getByRole('button', {
      name: messages.note.accessibility.moreActions,
      exact: true,
    })
    .click()
  await move.click()
  if (unsaved)
    // The menu stays open, so take the button beside the warning.
    await card
      .getByText(l.trashWithLocal)
      .locator('..')
      .getByRole('button', {name: trash.move, exact: true})
      .click()
  await expect(trigger).toHaveCount(0)
}
const failDeletes = (page: Page) =>
  page.addInitScript(() => {
    const remove = IDBObjectStore.prototype.delete
    IDBObjectStore.prototype.delete = function (
      this: IDBObjectStore,
      ...args: Parameters<typeof remove>
    ) {
      if (this.transaction.db.name === 'etoN-encrypted-note-recovery')
        throw new DOMException('Synthetic failure', 'UnknownError')
      return remove.apply(this, args)
    }
  })

async function deleteFirstFromTrash(page: Page, listed: number) {
  const cards = page.locator('.note-trash-grid > li')
  await expect(cards).toHaveCount(listed)
  await cards
    .first()
    .getByRole('button', {
      name: trash.deleteNamed.replace(
        '{title}',
        messages.note.encryption.lockedNote,
      ),
      exact: true,
    })
    .click()
  await page
    .getByRole('dialog')
    .getByRole('button', {name: trash.delete, exact: true})
    .click()
  await expect(cards).toHaveCount(listed - 1)
}

for (const how of ['one by one', 'empty trash'] as const)
  test(`a permanent delete removes saved browser copies and keeps unsaved work (${how})`, async ({
    page,
  }) => {
    test.setTimeout(150_000)
    const vault = await unlockedVault(page)
    const saved = await createNote(page, 'Saved everywhere')
    await closeNote(page)
    const unsaved = await createNote(page, 'First version')
    await page.route('**/api/note-encryption/*', (route) =>
      route.request().method() === 'PUT' ? route.abort() : route.continue(),
    )
    await body(page).fill('Never reached the server')
    // A failed upload keeps the dialog open until it is closed again.
    await button(page, e.close).click()
    await expect(button(page, e.close)).toBeEnabled()
    await closeNote(page)
    await page.unroute('**/api/note-encryption/*')
    await page.route('**/api/note-encryption/*', (route) =>
      route.request().method() === 'PUT' ? route.abort() : route.continue(),
    )
    expect(await copies(page, saved)).toEqual([
      {status: 'synced', sealed: true},
    ])
    const kept = await copies(page, unsaved)
    expect(kept).toHaveLength(1)
    expect(kept[0].status).not.toBe('synced')

    await trashNote(page, saved)
    await trashNote(page, unsaved, true)
    await page.goto('/en/collection/trash')
    if (how === 'one by one') {
      await deleteFirstFromTrash(page, 2)
      await deleteFirstFromTrash(page, 1)
    } else {
      await button(page, trash.bulk.empty).click()
      const dialog = page.getByRole('dialog')
      await dialog
        .getByRole('textbox', {name: trash.bulk.phraseLabel, exact: true})
        .fill('EMPTY TRASH')
      await dialog
        .getByRole('button', {name: trash.bulk.emptyConfirm, exact: true})
        .click()
      await expect(page.locator('.note-trash-grid > li')).toHaveCount(0)
    }
    await expect.poll(() => copies(page, saved)).toEqual([])
    expect(await copies(page, unsaved)).toEqual(kept)

    // The kept copy can still be discarded, once the server has refused it.
    await page.unroute('**/api/note-encryption/*')
    await page.goto(collection)
    await vault.unlock()
    await page.locator('[data-note-id^="local:"]').click()
    await button(page, e.recoverDiscard).click()
    await button(page, e.recoverDiscardConfirm).click()
    await expect.poll(() => copies(page, unsaved)).toEqual([])
  })

test('a failed local cleanup leaves the permanent delete looking done', async ({
  page,
}) => {
  test.setTimeout(120_000)
  await unlockedVault(page)
  const noteId = await createNote(page, 'Saved everywhere')
  await closeNote(page)
  await trashNote(page, noteId)
  await failDeletes(page)
  await page.goto('/en/collection/trash')
  await deleteFirstFromTrash(page, 1)
  await expect(page.getByRole('alert').filter({hasText: /./})).toHaveCount(0)
  expect(await copies(page, noteId)).toEqual([{status: 'synced', sealed: true}])
})

test('a retry after a lost permanent delete reply removes the synced copy', async ({
  page,
}) => {
  test.setTimeout(120_000)
  await unlockedVault(page)
  const noteId = await createNote(page, 'Saved everywhere')
  await closeNote(page)
  await trashNote(page, noteId)
  expect(await copies(page, noteId)).toEqual([{status: 'synced', sealed: true}])
  await page.goto('/en/collection/trash')

  const cards = page.locator('.note-trash-grid > li')
  await expect(cards).toHaveCount(1)
  const trashBefore = await (
    await page.request.get('/en/collection/trash')
  ).text()
  expect(trashBefore).toContain(noteId)
  let deletes = 0
  await page.route('**/en/collection/trash*', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    deletes++
    if (deletes > 1) return route.continue()
    // The server commits the delete before its reply is dropped.
    const response = await route.fetch()
    expect(response.ok()).toBe(true)
    await response.text()
    await route.abort('failed')
  })
  const remove = () =>
    page
      .getByRole('dialog')
      .getByRole('button', {name: trash.delete, exact: true})
  await cards
    .first()
    .getByRole('button', {
      name: trash.deleteNamed.replace(
        '{title}',
        messages.note.encryption.lockedNote,
      ),
      exact: true,
    })
    .click()
  await remove().click()
  await expect(
    page.getByRole('dialog').getByRole('alert').filter({
      hasText: trash.actionFailed,
    }),
  ).toBeVisible()
  expect(deletes).toBe(1)
  // The note is already gone from the server even though the copy remains.
  const trashAfter = await (
    await page.request.get('/en/collection/trash')
  ).text()
  expect(trashAfter).not.toContain(noteId)
  expect(await copies(page, noteId)).toEqual([{status: 'synced', sealed: true}])

  // Retrying answers unavailable, so the synced browser copy is removed too.
  await remove().click()
  await expect.poll(() => copies(page, noteId)).toEqual([])
  expect(deletes).toBe(2)
})

test('a stale Trash delete after restore keeps the synced copy and the next edit uploads', async ({
  page,
  context,
}) => {
  test.setTimeout(150_000)
  const {phrase} = await unlockedVault(page)
  const noteId = await createNote(page, 'Saved everywhere')
  await closeNote(page)
  await trashNote(page, noteId)
  await page.goto('/en/collection/trash')
  await expect(page.locator('.note-trash-grid > li')).toHaveCount(1)

  const other = await context.newPage()
  try {
    await other.goto('/en/collection/trash')
    await other
      .locator('.note-trash-grid > li')
      .first()
      .getByRole('button', {
        name: trash.restoreNamed.replace(
          '{title}',
          messages.note.encryption.lockedNote,
        ),
        exact: true,
      })
      .click()
    await expect(other.locator('.note-trash-grid > li')).toHaveCount(0)
    await other.goto(collection)
    await other.getByLabel(v.passphrase, {exact: true}).fill(phrase)
    await button(other, v.unlock).click()
    await expect(button(other, v.lock)).toBeVisible()
    await other.locator(`[data-note-id="${noteId}"]`).click()
    await expect(body(other)).toHaveText('Saved everywhere')

    await page
      .locator('.note-trash-grid > li')
      .first()
      .getByRole('button', {
        name: trash.deleteNamed.replace(
          '{title}',
          messages.note.encryption.lockedNote,
        ),
        exact: true,
      })
      .evaluate((element) => (element as HTMLElement).click())
    await expect(page.getByRole('dialog')).toBeVisible()
    await page
      .getByRole('dialog')
      .getByRole('button', {name: trash.delete, exact: true})
      .evaluate((element) => (element as HTMLElement).click())
    await expect(alert(page, trash.changed)).toBeVisible()
    await page.waitForTimeout(500)
    expect(await copies(page, noteId)).toEqual([
      {status: 'synced', sealed: true},
    ])

    const uploaded = other.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' &&
        response.url().includes('/api/note-encryption/') &&
        response.ok(),
    )
    await body(other).fill('Edited after stale delete')
    await button(other, e.save).click()
    expect((await uploaded).status()).toBe(200)
    await expect(button(other, e.synced)).toBeVisible()
  } finally {
    await other.close()
  }
})

/** Reads React hook state values held by the nearest component owning `el`. */
async function reactHookStrings(
  page: Page,
  selector: string,
  needles: string[],
  textMatch?: string,
) {
  return page.evaluate(
    ({selector, needles, textMatch}) => {
      const candidates = [...document.querySelectorAll(selector)]
      const el = textMatch
        ? candidates.find((node) => {
            const labelId = node.getAttribute('aria-labelledby')
            const labelEl = labelId ? document.getElementById(labelId) : null
            return labelEl?.textContent?.trim() === textMatch
          })
        : candidates[0]
      if (!el) return []
      const fiberKey = Object.keys(el).find(
        (key) =>
          key.startsWith('__reactFiber$') ||
          key.startsWith('__reactInternalInstance$'),
      )
      if (!fiberKey) return []
      const found = new Set<string>()
      type Fiber = {
        tag?: number
        stateNode?: {current?: unknown}
        memoizedState?: unknown
        return?: Fiber | null
        alternate?: Fiber | null
      }
      let fiber = (el as unknown as Record<string, unknown>)[fiberKey] as
        Fiber | undefined
      // el.__reactFiber$ points at the mount-time instance, so on odd render
      // counts it is fiber.alternate instead of the committed tree.
      let root = fiber
      while (root?.return) root = root.return
      const useAlternate =
        root?.tag === 3 &&
        Boolean(root.stateNode?.current) &&
        root.stateNode?.current !== root
      let hops = 0
      while (fiber && hops++ < 60) {
        const committed =
          useAlternate && fiber.alternate ? fiber.alternate : fiber
        let hook = committed.memoizedState as
          {memoizedState?: unknown; next?: unknown} | null | undefined
        let count = 0
        while (hook && count++ < 250) {
          const val = hook.memoizedState
          if (typeof val === 'string') {
            for (const needle of needles)
              if (needle && val.includes(needle)) found.add(needle)
          }
          hook = hook.next as typeof hook
        }
        fiber = fiber.return ?? undefined
      }
      return [...found]
    },
    {selector, needles, textMatch},
  )
}

function expectNoSpellOrCorrect(locator: ReturnType<Page['locator']>) {
  return Promise.all([
    expect(locator).toHaveAttribute('spellcheck', 'false'),
    expect(locator).toHaveAttribute('autocorrect', 'off'),
    expect(locator).toHaveAttribute('autocapitalize', 'none'),
  ])
}

test('secret inputs disable spellcheck, autocorrect, and autocapitalize, and encrypted note editors disable spellcheck while ordinary notes keep defaults', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(120_000)
  const keys = await saveStep(page)
  await button(page, v.continueToVerify).click()

  const setupPrimary = page.getByRole('textbox', {
    name: v.passphraseLabel,
    exact: true,
  })
  await expectNoSpellOrCorrect(setupPrimary)
  // Reveal turns password fields into plain text fields; attributes must stay.
  await button(page, v.reveal).click()
  await expect(setupPrimary).toHaveAttribute('type', 'text')
  await expectNoSpellOrCorrect(setupPrimary)
  await setupPrimary.fill(keys.phrase)
  await button(page, v.verifyPrimary).click()

  const setupRecovery = page.getByRole('textbox', {
    name: v.recoveryKey,
    exact: true,
  })
  await expectNoSpellOrCorrect(setupRecovery)
  await setupRecovery.fill(keys.kit)
  await button(page, v.verifyRecovery).click()
  await expect(button(page, v.verifyRecovery)).toBeHidden()
  await button(page, v.activate).click()

  const unlockInput = page.getByLabel(v.passphrase, {exact: true})
  await expectNoSpellOrCorrect(unlockInput)
  await unlockInput.fill(keys.phrase)
  await button(page, v.unlock).click()
  await expect(button(page, v.lock)).toBeVisible()

  await button(page, v.credentialSettings).click()
  const dialog = page.getByRole('dialog', {
    name: v.credentialSettings,
    exact: true,
  })
  const reauthInput = dialog.getByLabel(v.passphrase, {exact: true})
  await expectNoSpellOrCorrect(reauthInput)
  await reauthInput.fill(keys.phrase)
  await button(page, v.replacePassphrase).click()
  const confirmInput = dialog.getByLabel(v.replacementConfirmation, {
    exact: true,
  })
  await expectNoSpellOrCorrect(confirmInput)
  await dialog.getByRole('button', {name: v.cancelReplacement}).click()
  await dialog.getByRole('button', {name: e.close, exact: true}).click()
  await expect(dialog).toBeHidden()

  await button(page, l.create).click()
  const encTitle = page.getByRole('textbox', {name: e.title, exact: true})
  const encBody = body(page)
  await expect(encBody).toBeEditable()
  await expect(encTitle).toHaveAttribute('spellcheck', 'false')
  await expect(encBody).toHaveAttribute('spellcheck', 'false')
  await page
    .getByRole('dialog', {name: l.heading, exact: true})
    .getByRole('button', {name: e.close, exact: true})
    .first()
    .click()
  await expect(page.getByRole('dialog')).not.toBeVisible()

  // Ordinary notes must keep the browser's default spellcheck/autocorrect/autocapitalize.
  const ordinary = await noteApp.create()
  await page.goto(`/en/full/eton/${ordinary.id}`)
  const ordTitle = page.getByRole('textbox', {name: 'Title', exact: true})
  const ordBody = page.getByRole('textbox', {
    name: 'Note content',
    exact: true,
  })
  await expect(ordBody).toBeVisible()
  for (const field of [ordTitle, ordBody]) {
    await expect(field).not.toHaveAttribute('spellcheck', 'false')
    await expect(field).not.toHaveAttribute('autocorrect', 'off')
    await expect(field).not.toHaveAttribute('autocapitalize', 'none')
  }
})

async function beginPassphraseReplacement(page: Page, phrase: string) {
  await button(page, v.credentialSettings).click()
  const dialog = page.getByRole('dialog', {
    name: v.credentialSettings,
    exact: true,
  })
  await dialog.getByLabel(v.passphrase, {exact: true}).fill(phrase)
  await button(page, v.replacePassphrase).click()
  await expect(
    dialog.getByLabel(v.replacementConfirmation, {exact: true}),
  ).toBeVisible()
  const nextPhrase = await dialog.locator('p.font-mono').first().innerText()
  return {dialog, nextPhrase}
}

test('backgrounding during passphrase replacement clears the generated phrase immediately and never exposes it on the locked screen', async ({
  page,
}) => {
  test.setTimeout(120_000)
  await page.clock.install()
  const vault = await unlockedVault(page)
  const {nextPhrase} = await beginPassphraseReplacement(page, vault.phrase)
  await page
    .getByLabel(v.replacementConfirmation, {exact: true})
    .fill(nextPhrase)

  await setHidden(page, true)
  // Cleared immediately on hide: never retained in memory or DOM across background lock.
  expect(await page.content()).not.toContain(nextPhrase)
  await expect(
    page.getByLabel(v.replacementConfirmation, {exact: true}),
  ).toHaveValue('')
  await expect(button(page, v.showPhrase)).toHaveCount(0)
  await expect(button(page, v.hidePhrase)).toHaveCount(0)

  await page.clock.fastForward(1 * minute)
  await setHidden(page, false)
  await expect(button(page, v.showPhrase)).toHaveCount(0)
  await expect(button(page, v.hidePhrase)).toHaveCount(0)
  expect(await page.content()).not.toContain(nextPhrase)
  expect(
    await reactHookStrings(page, `section[aria-label="${v.unlockHeading}"]`, [
      nextPhrase,
    ]),
  ).toEqual([])
  await expect(alert(page, v.replacementPhraseCleared)).toBeVisible()

  // Unlocking after hiding still shows the cleared explanation inside credentials,
  // never the old generated phrase.
  await vault.unlock()
  await button(page, v.credentialSettings).click()
  const dialog = page.getByRole('dialog', {
    name: v.credentialSettings,
    exact: true,
  })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', {name: v.showPhrase})).toHaveCount(0)
  await expect(
    dialog.getByText(v.replacementPhraseCleared, {exact: true}),
  ).toBeVisible()
  await expect(
    dialog.getByText(v.replacementConfirmHelp, {exact: true}),
  ).toHaveCount(0)
  expect(await dialog.innerHTML()).not.toContain(nextPhrase)
  await dialog.getByRole('button', {name: v.cancelReplacement}).click()
  await expect(dialog.getByLabel(v.passphrase, {exact: true})).toBeVisible()
})

test('confirming a replacement passphrase from the locked screen works with an externally saved copy', async ({
  page,
}) => {
  test.setTimeout(120_000)
  await page.clock.install()
  const vault = await unlockedVault(page)
  const {nextPhrase} = await beginPassphraseReplacement(page, vault.phrase)

  // User saves nextPhrase externally, then switches away and returns.
  await setHidden(page, true)
  await page.clock.fastForward(1 * minute)
  await setHidden(page, false)
  await expect(button(page, v.showPhrase)).toHaveCount(0)
  expect(await page.content()).not.toContain(nextPhrase)

  await page
    .getByLabel(v.replacementConfirmation, {exact: true})
    .fill(nextPhrase)
  await button(page, v.confirmReplacement).click()
  await expect(
    page.getByRole('status').filter({hasText: v.replacementChanged}),
  ).toBeVisible()
  await page.getByLabel(v.passphrase, {exact: true}).fill(nextPhrase)
  await button(page, v.unlock).click()
  await expect(button(page, v.lock)).toBeVisible()
})

test('unlock messages appear once inside the unlock form column on desktop', async ({
  page,
}) => {
  test.setTimeout(120_000)
  await page.setViewportSize({width: 1440, height: 1000})
  await page.goto(collection)
  await button(page, v.setup).click()
  const phrase = await secrets(page).first().innerText()
  await button(page, v.reveal).click()
  const kit = await secrets(page).last().innerText()
  await button(page, v.continueToVerify).click()
  await page
    .getByRole('textbox', {name: v.passphraseLabel, exact: true})
    .fill(phrase)
  await button(page, v.verifyPrimary).click()
  await page.getByRole('textbox', {name: v.recoveryKey, exact: true}).fill(kit)
  await button(page, v.verifyRecovery).click()
  await expect(button(page, v.verifyRecovery)).toBeHidden()
  await button(page, v.activate).click()

  const form = page.locator(`section[aria-label="${v.unlockHeading}"]`)
  const formColumn = form.locator('..')
  const created = page.getByRole('status').filter({hasText: v.created})
  await expect(created).toHaveCount(1)
  await expect(
    formColumn.getByRole('status').filter({hasText: v.created}),
  ).toHaveCount(1)
  const formBox = await form.boundingBox()
  const createdBox = await created.boundingBox()
  expect(formBox && createdBox).toBeTruthy()
  expect(createdBox!.x).toBeGreaterThanOrEqual(formBox!.x - 1)
  expect(createdBox!.x).toBeLessThanOrEqual(formBox!.x + formBox!.width)

  await page.getByLabel(v.passphrase, {exact: true}).fill('wrong-passphrase')
  await button(page, v.unlock).click()
  const rejected = alert(page, v.secretRejected)
  await expect(rejected).toHaveCount(1)
  await expect(
    formColumn.getByRole('alert').filter({hasText: v.secretRejected}),
  ).toHaveCount(1)
  const rejectedBox = await rejected.boundingBox()
  expect(rejectedBox).toBeTruthy()
  expect(rejectedBox!.x).toBeGreaterThanOrEqual(formBox!.x - 1)
  expect(rejectedBox!.x).toBeLessThanOrEqual(formBox!.x + formBox!.width)

  // Bare unlock variant (modal opened from /en/eton while locked).
  await page.getByLabel(v.passphrase, {exact: true}).fill(phrase)
  await button(page, v.unlock).click()
  await expect(button(page, v.lock)).toBeVisible()
  const noteId = await createNote(page, 'Bare modal unlock test')
  await closeNote(page)
  await page.goto('/en/eton')
  await page.locator(`a[href*="/eton/${noteId}"]`).click()
  const bareDialog = page.getByRole('dialog')
  await expect(bareDialog).toBeVisible()
  const bareForm = bareDialog.locator(
    `section[aria-label="${v.unlockHeading}"]`,
  )
  const bareColumn = bareForm.locator('..')
  await bareDialog.getByLabel(v.passphrase, {exact: true}).fill('wrong-bare')
  await bareDialog.getByRole('button', {name: v.unlock, exact: true}).click()
  await expect(
    bareDialog.getByRole('alert').filter({hasText: v.secretRejected}),
  ).toHaveCount(1)
  await expect(
    bareColumn.getByRole('alert').filter({hasText: v.secretRejected}),
  ).toHaveCount(1)
})

test('closing the credentials dialog prevents a later idle lock from reporting a replacement error', async ({
  page,
}) => {
  test.setTimeout(120_000)
  await page.clock.install()
  const vault = await unlockedVault(page)
  const {dialog, nextPhrase} = await beginPassphraseReplacement(
    page,
    vault.phrase,
  )

  await dialog.getByRole('button', {name: e.close, exact: true}).click()
  await expect(dialog).toBeHidden()
  expect(
    await reactHookStrings(
      page,
      'dialog[aria-labelledby]',
      [nextPhrase],
      v.credentialSettings,
    ),
  ).toEqual([])
  expect(await page.content()).not.toContain(nextPhrase)

  await page.clock.fastForward(15 * minute + 1000)
  await expect(alert(page, v.replacementPhraseLocked)).toHaveCount(0)
})

test('an idle lock clears an unconfirmed replacement passphrase with an explanation', async ({
  page,
}) => {
  test.setTimeout(120_000)
  await page.clock.install()
  const vault = await unlockedVault(page)
  const {nextPhrase} = await beginPassphraseReplacement(page, vault.phrase)

  await page.clock.fastForward(15 * minute + 1000)
  expect(await page.content()).not.toContain(nextPhrase)
  const expected = (v as Record<string, string>).replacementPhraseLocked ?? ''
  expect(expected).toBeTruthy()
  await expect(alert(page, expected)).toBeVisible()

  await vault.unlock()
  await button(page, v.credentialSettings).click()
  const dialog = page.getByRole('dialog', {
    name: v.credentialSettings,
    exact: true,
  })
  await expect(dialog.getByText(expected, {exact: true})).toBeVisible()
  await expect(
    dialog.getByText(v.replacementConfirmHelp, {exact: true}),
  ).toHaveCount(0)
})

test('continuing to verification clears setup keys from React state and keeps restart available', async ({
  page,
}) => {
  const keys = await saveStep(page)
  const setupSelector = `section[aria-label="${v.heading}"]`
  // Prove the probe actually locates both secrets on the backup step first.
  expect(
    (
      await reactHookStrings(page, setupSelector, [keys.phrase, keys.kit])
    ).sort(),
  ).toEqual([keys.kit, keys.phrase].sort())
  await button(page, v.continueToVerify).click()
  await expect(
    page.getByRole('heading', {name: v.verifyTitle, exact: true}),
  ).toBeVisible()
  expect(
    await reactHookStrings(page, setupSelector, [keys.phrase, keys.kit]),
  ).toEqual([])
  await expect(button(page, v.restart)).toBeVisible()
  await button(page, v.restart).click()
  await expect(button(page, v.setup)).toBeVisible()
})

for (const how of ['button', 'escape', 'backdrop'] as const)
  test(`closing the credentials dialog (${how}) clears typed secrets, reveal state, and unconfirmed replacement passphrase`, async ({
    page,
  }) => {
    test.setTimeout(120_000)
    const vault = await unlockedVault(page)
    const dialog = page.getByRole('dialog', {
      name: v.credentialSettings,
      exact: true,
    })
    const closeDialog = async () => {
      if (how === 'button')
        await dialog.getByRole('button', {name: e.close, exact: true}).click()
      else if (how === 'escape') await page.keyboard.press('Escape')
      else {
        const box = await dialog.boundingBox()
        expect(box).toBeTruthy()
        await page.mouse.click(
          Math.max(4, box!.x - 20),
          Math.max(4, box!.y + 20),
        )
      }
      await expect(dialog).toBeHidden()
    }

    await button(page, v.credentialSettings).click()
    const reauth = dialog.getByLabel(v.passphrase, {exact: true})
    await reauth.fill('typed-secret')
    await dialog.getByRole('button', {name: v.reveal, exact: true}).click()
    await expect(reauth).toHaveAttribute('type', 'text')
    await closeDialog()

    await button(page, v.credentialSettings).click()
    await expect(reauth).toHaveValue('')
    await expect(reauth).toHaveAttribute('type', 'password')

    await reauth.fill(vault.phrase)
    await button(page, v.replacePassphrase).click()
    const nextPhrase = await dialog.locator('p.font-mono').first().innerText()
    const confirmInput = dialog.getByLabel(v.replacementConfirmation, {
      exact: true,
    })
    await confirmInput.fill('partial-entry')
    await dialog.getByRole('button', {name: v.reveal, exact: true}).click()
    await expect(confirmInput).toHaveAttribute('type', 'text')
    const dialogSelector = 'dialog[aria-labelledby]'
    expect(
      await reactHookStrings(
        page,
        dialogSelector,
        [nextPhrase],
        v.credentialSettings,
      ),
    ).toEqual([nextPhrase])
    await closeDialog()

    expect(
      await reactHookStrings(
        page,
        dialogSelector,
        [nextPhrase],
        v.credentialSettings,
      ),
    ).toEqual([])
    expect(await page.content()).not.toContain(nextPhrase)

    await button(page, v.credentialSettings).click()
    const closedMsg =
      (v as Record<string, string>).replacementPhraseClosed ?? ''
    expect(closedMsg).toBeTruthy()
    await expect(dialog.getByText(closedMsg, {exact: true})).toBeVisible()
    await expect(
      dialog.getByText(v.replacementConfirmHelp, {exact: true}),
    ).toHaveCount(0)
    await expect(confirmInput).toHaveValue('')
    await expect(confirmInput).toHaveAttribute('type', 'password')
  })

test('a second tab shows the pending replacement panel when another tab already saved a signed change', async ({
  page,
  context,
}) => {
  test.setTimeout(120_000)
  const vault = await unlockedVault(page)
  const second = await context.newPage()
  try {
    await second.goto(collection)
    await second.getByLabel(v.passphrase, {exact: true}).fill(vault.phrase)
    await button(second, v.unlock).click()
    await expect(button(second, v.lock)).toBeVisible()

    const firstDraft = await beginPassphraseReplacement(page, vault.phrase)
    const secondDraft = await beginPassphraseReplacement(second, vault.phrase)

    // Block PATCH in tab 1 so its signed replacement stays pending in IndexedDB.
    await page.route('**/api/note-vault', async (route) => {
      if (route.request().method() === 'PATCH') return route.abort('failed')
      await route.continue()
    })
    await firstDraft.dialog
      .getByLabel(v.replacementConfirmation, {exact: true})
      .fill(firstDraft.nextPhrase)
    await firstDraft.dialog
      .getByRole('button', {name: v.confirmReplacement})
      .click()
    await expect(
      firstDraft.dialog.getByRole('button', {name: v.retryReplacement}),
    ).toBeVisible()
    await page.unroute('**/api/note-vault')

    // Confirming in tab 2 must load tab 1's pending replacement instead of showing a generic error.
    await secondDraft.dialog
      .getByLabel(v.replacementConfirmation, {exact: true})
      .fill(secondDraft.nextPhrase)
    await secondDraft.dialog
      .getByRole('button', {name: v.confirmReplacement})
      .click()
    await expect(
      secondDraft.dialog.getByRole('button', {name: v.retryReplacement}),
    ).toBeVisible()
    await expect(
      secondDraft.dialog.getByRole('button', {name: v.forgetReplacement}),
    ).toBeVisible()
    await expect(alert(second, v.failed)).toHaveCount(0)
  } finally {
    await second.close()
  }
})

test('a failed close does not disable automatic sync retry', async ({page}) => {
  test.setTimeout(120_000)
  await unlockedVault(page)
  await button(page, l.create).click()
  const editor = body(page)
  await expect(editor).toBeEditable()

  let failPuts = true
  let putAttempts = 0
  await page.route('**/api/note-encryption/*', async (route) => {
    if (route.request().method() === 'PUT') {
      putAttempts++
      if (failPuts) {
        return route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({status: 'retryable_error'}),
        })
      }
    }
    await route.continue()
  })

  await editor.fill('Retry after failed close')
  await expect(button(page, e.local)).toBeVisible()

  await page
    .getByRole('dialog', {name: l.heading, exact: true})
    .getByRole('button', {name: e.close, exact: true})
    .first()
    .click()
  await expect(page.getByText(e.close_pending, {exact: true})).toBeVisible()
  const attemptsAfterClose = putAttempts
  expect(attemptsAfterClose).toBeGreaterThan(0)

  // Server recovers; automatic backoff retry must sync without user interaction.
  failPuts = false
  await expect(button(page, e.synced)).toBeVisible({
    timeout: 20_000,
  })
  expect(putAttempts).toBeGreaterThan(attemptsAfterClose)
  await page.unroute('**/api/note-encryption/*')
})

test('closing an encrypted note preview modal in Trash restores focus to its card button', async ({
  page,
}) => {
  test.setTimeout(120_000)
  await unlockedVault(page)
  await button(page, l.create).click()
  const editor = body(page)
  await expect(editor).toBeEditable()
  await editor.fill('Encrypted trash focus check')
  await expect(button(page, e.synced)).toBeVisible({
    timeout: 20_000,
  })
  await page
    .getByRole('dialog', {name: l.heading, exact: true})
    .getByRole('button', {name: e.close, exact: true})
    .first()
    .click()
  await expect(page.getByRole('dialog')).not.toBeVisible()

  // Move the encrypted note to Trash from its card menu.
  await page
    .getByRole('button', {name: messages.note.accessibility.moreActions})
    .first()
    .click()
  await page.getByRole('button', {name: trash.move, exact: true}).click()
  await expect(page.getByText(l.noneTitle, {exact: true})).toBeVisible()

  await page.goto('/en/collection/trash')
  const previewButton = page
    .getByRole('button', {
      name: trash.previewNamed.replace('{title}', l.lockedNote),
    })
    .first()
  await expect(previewButton).toBeVisible()
  await previewButton.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).not.toBeVisible()
  await expect(previewButton).toBeFocused()
})

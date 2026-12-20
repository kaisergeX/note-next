import {randomUUID} from 'node:crypto'
import type {Page} from '@playwright/test'
import {test, expect} from './fixtures'
import messages from '../../dictionaries/en.json' with {type: 'json'}

const vault = messages.note.vault
const editor = messages.note.encryptedEditor
const encrypted = messages.note.encryption
const collection = '/en/collection/encrypted'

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

async function enroll(page: Page, {activate = true} = {}) {
  await page.goto(collection)
  await page.getByRole('button', {name: vault.setup, exact: true}).click()
  const phrase = await page.locator('p.font-mono').first().innerText()
  await page.getByRole('button', {name: vault.reveal, exact: true}).click()
  const recovery = await page.locator('p.font-mono').nth(1).innerText()
  await page
    .getByRole('button', {name: vault.continueToVerify, exact: true})
    .click()
  await page
    .getByRole('textbox', {name: vault.passphraseLabel, exact: true})
    .fill(phrase)
  await page
    .getByRole('button', {name: vault.verifyPrimary, exact: true})
    .click()
  await expect(
    page
      .getByRole('group', {name: vault.passphraseLabel, exact: true})
      .getByRole('button', {name: vault.verifyPrimary, exact: true}),
  ).toBeHidden()
  await page
    .getByRole('textbox', {name: vault.recoveryKey, exact: true})
    .fill(recovery)
  await page
    .getByRole('button', {name: vault.verifyRecovery, exact: true})
    .click()
  await expect(
    page.getByRole('button', {name: vault.verifyRecovery, exact: true}),
  ).toBeHidden()
  if (!activate) return {phrase, recovery}
  await page.getByRole('button', {name: vault.activate, exact: true}).click()
  await page.getByLabel(vault.passphrase, {exact: true}).fill(phrase)
  await page.getByRole('button', {name: vault.unlock, exact: true}).click()
  await expect(
    page.getByRole('button', {name: encrypted.create, exact: true}),
  ).toBeVisible()
  return {phrase, recovery}
}

async function cachedVaultEntry(page: Page, ownerId: string) {
  return page.evaluate(async (ownerId) => {
    const dbs = await indexedDB.databases()
    if (!dbs.some((row) => row.name === 'etoN-encrypted-note-recovery'))
      return null
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const opening = indexedDB.open('etoN-encrypted-note-recovery')
      opening.onsuccess = () => resolve(opening.result)
      opening.onerror = () => reject(opening.error)
    })
    try {
      return await new Promise<Record<string, unknown> | null>(
        (resolve, reject) => {
          const read = db
            .transaction('vaults')
            .objectStore('vaults')
            .get(ownerId)
          read.onsuccess = () =>
            resolve(
              (read.result as Record<string, unknown> | undefined) ?? null,
            )
          read.onerror = () => reject(read.error)
        },
      )
    } finally {
      db.close()
    }
  }, ownerId)
}

async function headerCount(page: Page, ownerId: string) {
  return page.evaluate(async (ownerId) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const opening = indexedDB.open('etoN-encrypted-note-recovery')
      opening.onsuccess = () => resolve(opening.result)
      opening.onerror = () => reject(opening.error)
    })
    try {
      return await new Promise<number>((resolve, reject) => {
        const read = db.transaction('headers').objectStore('headers').getAll()
        read.onsuccess = () =>
          resolve(
            (read.result as {ownerId: string}[]).filter(
              (row) => row.ownerId === ownerId,
            ).length,
          )
        read.onerror = () => reject(read.error)
      })
    } finally {
      db.close()
    }
  }, ownerId)
}

test('with /api/auth/session returning 503 from load, hiding or another tab still locks', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(120_000)
  expect(noteApp.ownerId).toBeTruthy()
  const {phrase} = await enroll(page)
  await page.getByRole('button', {name: encrypted.create, exact: true}).click()
  const sentinel = `E2EE-503-${randomUUID()}`
  const title = page.getByRole('textbox', {name: editor.title, exact: true})
  const body = page.getByRole('textbox', {name: editor.body, exact: true})
  await expect(title).toHaveAttribute('contenteditable', 'true')
  await title.fill(sentinel)
  await body.fill(`Secret body ${sentinel}`)
  await page.getByRole('button', {name: editor.save, exact: true}).click()
  await expect(
    page.getByRole('button', {name: editor.synced, exact: true}),
  ).toBeVisible()
  await page.getByRole('button', {name: editor.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()

  // Fresh load where /api/auth/session answers 503 from the very first request.
  await page.route('**/api/auth/session', (route) =>
    route.fulfill({status: 503, body: 'Service Unavailable'}),
  )
  await page.goto(collection)
  await page.getByLabel(vault.passphrase, {exact: true}).fill(phrase)
  await page.getByRole('button', {name: vault.unlock, exact: true}).click()
  await page.getByRole('button', {name: sentinel, exact: true}).click()
  await expect(body).toContainText(sentinel)

  // (a) Hiding the page locks and the note text is gone on return.
  await setHidden(page, true)
  await setHidden(page, false)
  await expect(page.getByLabel(vault.passphrase, {exact: true})).toBeVisible()
  await expect(body).toHaveCount(0)
  await expect(page.getByText(sentinel)).toHaveCount(0)

  // (b) Re-unlock and lock from another tab. The previously open note dialog
  // stays selected and reopens on unlock with the decrypted body.
  await page.getByLabel(vault.passphrase, {exact: true}).fill(phrase)
  await page.getByRole('button', {name: vault.unlock, exact: true}).click()
  await expect(body).toContainText(sentinel)

  const other = await context.newPage()
  try {
    await other.goto('/en')
    await other.evaluate(
      (ownerId) =>
        localStorage.setItem(
          'eton-vault-lock',
          JSON.stringify([ownerId, crypto.randomUUID()]),
        ),
      noteApp.ownerId,
    )
    await expect(page.getByLabel(vault.passphrase, {exact: true})).toBeVisible()
    await expect(body).toHaveCount(0)
    await expect(page.getByText(sentinel)).toHaveCount(0)
  } finally {
    await other.close()
  }
})

test('with /api/auth/session returning 503 from load, setup keys shown before unlock clear on another tab lock', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(90_000)
  await page.route('**/api/auth/session', (route) =>
    route.fulfill({status: 503, body: 'Service Unavailable'}),
  )
  await page.goto(collection)
  await page.getByRole('button', {name: vault.setup, exact: true}).click()
  const phrase = await page.locator('p.font-mono').first().innerText()
  expect(phrase.length).toBeGreaterThan(20)

  const other = await context.newPage()
  try {
    await other.goto('/en')
    await other.evaluate(
      (ownerId) =>
        localStorage.setItem(
          'eton-vault-lock',
          JSON.stringify([ownerId, crypto.randomUUID()]),
        ),
      noteApp.ownerId,
    )
    await expect(page.locator('p.font-mono')).toHaveCount(0)
    expect(await page.content()).not.toContain(phrase)
  } finally {
    await other.close()
  }
})

test('missing server vault keeps the cached copy when records exist or storage check fails, clears it otherwise', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(120_000)
  await enroll(page)
  await page.getByRole('button', {name: encrypted.create, exact: true}).click()
  const body = page.getByRole('textbox', {name: editor.body, exact: true})
  await expect(body).toHaveAttribute('contenteditable', 'true')
  await body.fill('Saved encrypted draft for server loss test')
  await page.getByRole('button', {name: editor.save, exact: true}).click()
  await expect(
    page.getByRole('button', {name: editor.synced, exact: true}),
  ).toBeVisible()
  await page.getByRole('button', {name: editor.close, exact: true}).click()
  await expect.poll(() => headerCount(page, noteApp.ownerId)).toBeGreaterThan(0)
  const originalCache = await cachedVaultEntry(page, noteApp.ownerId)
  expect(originalCache).not.toBeNull()

  // Simulate server data loss: /api/note-vault says no vault exists.
  await page.route('**/api/note-vault', (route) =>
    route.request().method() === 'GET'
      ? route.fulfill({json: {status: 'success', vault: null}})
      : route.continue(),
  )
  const missingVault = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/note-vault',
  )
  await page.goto(collection)
  await missingVault
  await expect(page.getByText(vault.setupHint, {exact: true})).toBeVisible()
  await page.waitForTimeout(300)
  // Cached vault must be kept while records for this vault remain.
  expect(await cachedVaultEntry(page, noteApp.ownerId)).toEqual(originalCache)

  // If checking headers fails, UI still shows "no vault" and cache stays kept.
  await page.addInitScript(() => {
    const win = window as unknown as {__headersCheckFailed?: boolean}
    win.__headersCheckFailed = false
    const failOnHeaders = (target: {
      name?: string
      objectStore?: {name?: string}
    }) => {
      if (target.name === 'headers' || target.objectStore?.name === 'headers') {
        win.__headersCheckFailed = true
        throw new Error('Simulated storage failure')
      }
    }
    const origStoreCount = IDBObjectStore.prototype.count
    IDBObjectStore.prototype.count = function (...args) {
      failOnHeaders(this)
      return origStoreCount.apply(this, args)
    }
    const origIndexCount = IDBIndex.prototype.count
    IDBIndex.prototype.count = function (...args) {
      failOnHeaders(this)
      return origIndexCount.apply(this, args)
    }
    const origStoreCursor = IDBObjectStore.prototype.openCursor
    IDBObjectStore.prototype.openCursor = function (...args) {
      failOnHeaders(this)
      return origStoreCursor.apply(this, args)
    }
    const origIndexCursor = IDBIndex.prototype.openCursor
    IDBIndex.prototype.openCursor = function (...args) {
      failOnHeaders(this)
      return origIndexCursor.apply(this, args)
    }
  })
  await page.goto(collection)
  await expect(page.getByText(vault.setupHint, {exact: true})).toBeVisible()
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as {__headersCheckFailed?: boolean})
            .__headersCheckFailed === true,
      ),
    )
    .toBe(true)
  expect(await cachedVaultEntry(page, noteApp.ownerId)).toEqual(originalCache)

  // Create a fresh page without the failing count patch, replace headers with
  // another vaultId and another ownerId -> matching record count is 0, so clear.
  const cleanPage = await page.context().newPage()
  try {
    await cleanPage.route('**/api/note-vault', (route) =>
      route.request().method() === 'GET'
        ? route.fulfill({json: {status: 'success', vault: null}})
        : route.continue(),
    )
    await cleanPage.goto('/en')
    await cleanPage.evaluate(async (ownerId) => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const opening = indexedDB.open('etoN-encrypted-note-recovery')
        opening.onsuccess = () => resolve(opening.result)
        opening.onerror = () => reject(opening.error)
      })
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('headers', 'readwrite')
        const store = tx.objectStore('headers')
        const all = store.getAll()
        all.onsuccess = () => {
          for (const row of all.result as Record<string, unknown>[]) {
            if (row.ownerId === ownerId)
              store.put({...row, vaultId: crypto.randomUUID()})
          }
          const sample = (all.result as Record<string, unknown>[])[0]
          if (sample)
            store.put({
              ...sample,
              id: crypto.randomUUID(),
              recordId: crypto.randomUUID(),
              ownerId: crypto.randomUUID(),
            })
        }
        tx.oncomplete = () => {
          db.close()
          resolve()
        }
        tx.onerror = () => {
          db.close()
          reject(tx.error)
        }
      })
    }, noteApp.ownerId)
    await cleanPage.goto(collection)
    await expect(
      cleanPage.getByText(vault.setupHint, {exact: true}),
    ).toBeVisible()
    await expect
      .poll(() => cachedVaultEntry(cleanPage, noteApp.ownerId))
      .toBeNull()
  } finally {
    await cleanPage.close()
  }
})

async function encryptedAccountRowCounts(page: Page, ownerId: string) {
  return page.evaluate(async (ownerId) => {
    const stores = [
      'headers',
      'payloads',
      'modes',
      'vaults',
      'intents',
    ] as const
    if (
      !(await indexedDB.databases()).some(
        (row) => row.name === 'etoN-encrypted-note-recovery',
      )
    )
      return Object.fromEntries(stores.map((store) => [store, 0]))
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const opening = indexedDB.open('etoN-encrypted-note-recovery')
      opening.onsuccess = () => resolve(opening.result)
      opening.onerror = () => reject(opening.error)
    })
    try {
      return Object.fromEntries(
        await Promise.all(
          stores.map(async (store) => {
            if (!db.objectStoreNames.contains(store)) return [store, 0]
            const rows = await new Promise<{ownerId?: string}[]>(
              (resolve, reject) => {
                const read = db.transaction(store).objectStore(store).getAll()
                read.onsuccess = () => resolve(read.result)
                read.onerror = () => reject(read.error)
              },
            )
            return [store, rows.filter((row) => row.ownerId === ownerId).length]
          }),
        ),
      )
    } finally {
      db.close()
    }
  }, ownerId)
}

test('with /api/auth/session returning 503 from load, deleting the account in another tab clears the unlocked vault and open encrypted note', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(120_000)
  expect(noteApp.ownerId).toBeTruthy()
  const {phrase} = await enroll(page)
  await page.getByRole('button', {name: encrypted.create, exact: true}).click()
  const sentinel = `E2EE-DELETE-503-${randomUUID()}`
  const title = page.getByRole('textbox', {name: editor.title, exact: true})
  const body = page.getByRole('textbox', {name: editor.body, exact: true})
  await expect(title).toHaveAttribute('contenteditable', 'true')
  await title.fill(sentinel)
  await body.fill(`Secret body ${sentinel}`)
  await page.getByRole('button', {name: editor.save, exact: true}).click()
  await expect(
    page.getByRole('button', {name: editor.synced, exact: true}),
  ).toBeVisible()
  await page.getByRole('button', {name: editor.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()

  await page.route('**/api/auth/session', (route) =>
    route.fulfill({status: 503, body: 'Service Unavailable'}),
  )
  await page.goto(collection)
  await page.getByLabel(vault.passphrase, {exact: true}).fill(phrase)
  await page.getByRole('button', {name: vault.unlock, exact: true}).click()
  await page.getByRole('button', {name: sentinel, exact: true}).click()
  await expect(body).toContainText(sentinel)

  // Track whether this tab receives the cached email key in sessionStorage.
  await page.evaluate(() => {
    sessionStorage.setItem(
      'etoN-appearance-session-account',
      'deleted-503@test.invalid',
    )
    localStorage.setItem(
      'etoN-appearance-account:deleted-503@test.invalid',
      JSON.stringify({appearance: 'paper-ink', mode: 'light'}),
    )
  })

  const other = await context.newPage()
  try {
    await other.goto('/en')
    await other.evaluate(
      (ownerId) =>
        localStorage.setItem(
          'etoN-account-data-event',
          JSON.stringify({
            ownerId,
            type: 'account-deleted',
            nonce: crypto.randomUUID(),
          }),
        ),
      noteApp.ownerId,
    )
    await page.waitForURL('**/account-deleted*')
  } finally {
    await other.close()
  }

  expect(await page.content()).not.toContain(sentinel)
  const empty = {headers: 0, payloads: 0, modes: 0, vaults: 0, intents: 0}
  await expect
    .poll(() => encryptedAccountRowCounts(page, noteApp.ownerId))
    .toEqual(empty)
  expect(
    await page.evaluate(() => ({
      sessionAccount: sessionStorage.getItem('etoN-appearance-session-account'),
      appearanceCache: localStorage.getItem(
        'etoN-appearance-account:deleted-503@test.invalid',
      ),
    })),
  ).toEqual({sessionAccount: null, appearanceCache: null})
})

test('with /api/auth/session returning 503 from load, account events for another owner change nothing', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(120_000)
  expect(noteApp.ownerId).toBeTruthy()
  const {phrase} = await enroll(page)
  await page.getByRole('button', {name: encrypted.create, exact: true}).click()
  const sentinel = `E2EE-OTHER-503-${randomUUID()}`
  const title = page.getByRole('textbox', {name: editor.title, exact: true})
  const body = page.getByRole('textbox', {name: editor.body, exact: true})
  await expect(title).toHaveAttribute('contenteditable', 'true')
  await title.fill(sentinel)
  await body.fill(`Secret body ${sentinel}`)
  await page.getByRole('button', {name: editor.save, exact: true}).click()
  await expect(
    page.getByRole('button', {name: editor.synced, exact: true}),
  ).toBeVisible()
  await page.getByRole('button', {name: editor.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()

  await page.route('**/api/auth/session', (route) =>
    route.fulfill({status: 503, body: 'Service Unavailable'}),
  )
  await page.goto(collection)
  await page.getByLabel(vault.passphrase, {exact: true}).fill(phrase)
  await page.getByRole('button', {name: vault.unlock, exact: true}).click()
  await page.getByRole('button', {name: sentinel, exact: true}).click()
  await expect(body).toContainText(sentinel)

  const before = await encryptedAccountRowCounts(page, noteApp.ownerId)
  expect(before.headers).toBeGreaterThan(0)
  const otherOwner = randomUUID()
  const other = await context.newPage()
  try {
    await other.goto('/en')
    for (const type of ['trash-updated', 'notes-trashed', 'account-deleted']) {
      await other.evaluate(
        ({ownerId, type}) =>
          localStorage.setItem(
            'etoN-account-data-event',
            JSON.stringify({ownerId, type, nonce: crypto.randomUUID()}),
          ),
        {ownerId: otherOwner, type},
      )
    }
    await page.waitForTimeout(400)
  } finally {
    await other.close()
  }

  await expect(page).toHaveURL(/\/en\/collection\/encrypted$/)
  await expect(body).toContainText(sentinel)
  expect(await encryptedAccountRowCounts(page, noteApp.ownerId)).toEqual(before)
})

test('with /api/auth/session returning 503 from load on account settings, account exit still warns about local drafts', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(120_000)
  expect(noteApp.ownerId).toBeTruthy()
  await page.route('https://accounts.google.com/**', (route) => route.abort())
  await enroll(page)
  await page.route('**/api/note-encryption/*', (route) =>
    route.fulfill({status: 503, json: {status: 'retryable_error'}}),
  )
  await page.getByRole('button', {name: encrypted.create, exact: true}).click()
  const body = page.getByRole('textbox', {name: editor.body, exact: true})
  await expect(body).toHaveAttribute('contenteditable', 'true')
  await body.fill('Unsynced draft before 503 settings load')
  const close = page.getByRole('button', {name: editor.close, exact: true})
  await close.click()
  await expect(
    page.getByText(editor.close_pending, {exact: true}),
  ).toBeVisible()
  await close.click()
  await expect(page.getByRole('dialog')).not.toBeVisible()

  await page.route('**/api/auth/session', (route) =>
    route.fulfill({status: 503, body: 'Service Unavailable'}),
  )
  await page.goto('/en/settings/account')
  await page.getByRole('button', {name: 'Delete account', exact: true}).click()
  await page
    .getByRole('button', {name: 'Verify with Google', exact: true})
    .click()
  await expect(
    page.getByRole('dialog', {
      name: messages.note.recovery.exitTitle,
      exact: true,
    }),
  ).toBeVisible()
})

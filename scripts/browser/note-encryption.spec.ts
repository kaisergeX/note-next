import {randomUUID} from 'node:crypto'
import {test, expect, loseSession} from './fixtures'
import type {Page} from '@playwright/test'
import postgres from 'postgres'
import messages from '../../dictionaries/en.json' with {type: 'json'}
import {createVaultCandidate} from '../../lib/notes/encryption/candidate'
import {
  generateRoot,
  importRoot,
  sealNote,
} from '../../lib/notes/encryption/crypto'
import {prepareEncryptedWrite} from '../../lib/notes/encryption/sync'

const vault = messages.note.vault
const editor = messages.note.encryptedEditor
const encrypted = messages.note.encryption
const noteTexts = messages.note

async function enroll(page: Page, {navigate = true, activate = true} = {}) {
  if (navigate) await page.goto('/en/collection/encrypted')
  await page.getByRole('button', {name: vault.setup, exact: true}).click()
  const phrase = await page.locator('p.font-mono').first().innerText()
  await page.getByRole('button', {name: vault.reveal, exact: true}).click()
  const recovery = await page.locator('p.font-mono').nth(1).innerText()
  expect(phrase.length).toBeGreaterThan(20)
  expect(recovery).toMatch(/^eton/)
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
  return {phrase, recovery}
}

test('encrypted setup, ciphertext persistence, tab locking and fresh-tab recovery', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(120_000)
  const {phrase, recovery} = await enroll(page)
  await page.getByRole('button', {name: encrypted.create, exact: true}).click()
  const sentinel = `E2EE-SENTINEL-${randomUUID()}`
  const title = page.getByRole('textbox', {name: editor.title, exact: true})
  const body = page.getByRole('textbox', {name: editor.body, exact: true})
  await expect(body).toBeEditable()
  await title.fill(sentinel)
  await body.fill(`Private body ${sentinel}`)
  const sent = page.waitForRequest(
    (request) =>
      request.method() === 'PUT' &&
      request.url().includes('/api/note-encryption/'),
  )
  await page.getByRole('button', {name: editor.save, exact: true}).click()
  const request = await sent
  expect(request.postData()).not.toContain(sentinel)
  expect(request.postData()).not.toContain(phrase)
  expect(request.postData()).not.toContain(recovery)
  await expect(
    page.getByRole('button', {name: editor.synced, exact: true}),
  ).toBeVisible()
  const noteId = new URL(request.url()).pathname.split('/').at(-1)!
  const stored = await page.evaluate(async () => {
    const output: unknown[] = []
    for (const {name} of await indexedDB.databases()) {
      if (!name?.startsWith('etoN-')) continue
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open(name)
        open.onsuccess = () => resolve(open.result)
        open.onerror = () => reject(open.error)
      })
      for (const store of database.objectStoreNames) {
        output.push(
          await new Promise((resolve, reject) => {
            const read = database.transaction(store).objectStore(store).getAll()
            read.onsuccess = () => resolve(read.result)
            read.onerror = () => reject(read.error)
          }),
        )
      }
      database.close()
    }
    return JSON.stringify([output, {...localStorage}, {...sessionStorage}])
  })
  expect(stored).not.toContain(sentinel)
  expect(stored).not.toContain(phrase)
  expect(stored).not.toContain(recovery)
  expect((await noteApp.read(noteId)).title).toBeNull()
  expect((await noteApp.read(noteId)).content).toBeNull()
  await page.getByRole('button', {name: editor.close, exact: true}).click()
  await page.getByRole('button', {name: vault.lock, exact: true}).click()
  await expect(body).not.toBeVisible()
  await expect(page.getByText(sentinel, {exact: true})).not.toBeVisible()
  const fresh = await context.newPage()
  try {
    await fresh.goto('/en/collection/encrypted')
    await expect(
      fresh.getByRole('button', {name: encrypted.create, exact: true}),
    ).not.toBeVisible()
    await fresh
      .getByRole('button', {name: vault.useRecovery, exact: true})
      .click()
    await fresh.getByLabel(vault.recoveryKey, {exact: true}).fill(recovery)
    await fresh.getByRole('button', {name: vault.unlock, exact: true}).click()
    await fresh.getByRole('button', {name: sentinel, exact: true}).click()
    await expect(
      fresh.getByRole('textbox', {name: editor.body, exact: true}),
    ).toContainText(sentinel)
  } finally {
    await fresh.close()
  }
})

test('the account exit still locks the vault and warns while the session is unreachable', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(120_000)
  expect(noteApp.ownerId).toBeTruthy()
  // The verification redirect leaves the app; never reach Google from a test.
  await page.route('https://accounts.google.com/**', (route) => route.abort())
  const {phrase} = await enroll(page)
  await page.route('**/api/note-encryption/*', (route) =>
    route.fulfill({status: 503, json: {status: 'retryable_error'}}),
  )
  await page.getByRole('button', {name: encrypted.create, exact: true}).click()
  const body = page.getByRole('textbox', {name: editor.body, exact: true})
  await expect(body).toHaveAttribute('contenteditable', 'true')
  await body.fill('Unsynced encrypted work')
  const close = page.getByRole('button', {name: editor.close, exact: true})
  await close.click()
  await expect(
    page.getByText(editor.close_pending, {exact: true}),
  ).toBeVisible()
  await close.click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await expect(
    page.getByRole('button', {name: vault.lock, exact: true}),
  ).toBeVisible()
  // Client navigation, so the vault stays unlocked on the way to the account page.
  await page.getByRole('button', {name: 'Open user menu', exact: true}).click()
  await page.getByRole('link', {name: 'Settings', exact: true}).click()
  await expect(page).toHaveURL(/\/en\/settings\/account$/)
  await loseSession(page)
  await page.getByRole('button', {name: 'Delete account', exact: true}).click()
  await page
    .getByRole('button', {name: 'Verify with Google', exact: true})
    .click()
  const exit = page.getByRole('dialog', {
    name: 'You have local drafts',
    exact: true,
  })
  await expect(exit).toBeVisible()
  await exit.getByRole('link', {name: 'Review', exact: true}).click()
  await expect(page).toHaveURL(/\/en\/collection\/encrypted$/)
  await expect(page.getByLabel(vault.passphrase, {exact: true})).toBeVisible()
  await page.getByLabel(vault.passphrase, {exact: true}).fill(phrase)
  await page.getByRole('button', {name: vault.unlock, exact: true}).click()
  await expect(
    page.getByRole('button', {name: /^Browser version · /}),
  ).toBeVisible()
})

test('text entered as a cached unlock screen returns is kept for Unlock', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(120_000)
  expect(noteApp.ownerId).toBeTruthy()
  const {phrase} = await enroll(page)
  await page.getByRole('button', {name: vault.lock, exact: true}).click()
  const passphrase = page.getByLabel(vault.passphrase, {exact: true})
  const unlock = page.getByRole('button', {name: vault.unlock, exact: true})
  await expect(passphrase).toBeVisible()
  await expect(unlock).toBeDisabled()
  // A secret typed before leaving must be cleared while the route is hidden.
  await passphrase.fill(phrase)
  await expect(unlock).toBeEnabled()
  await page
    .getByRole('link', {name: noteTexts.collections.all, exact: true})
    .click()
  await expect(page).toHaveURL(/\/en\/eton$/)
  await page.evaluate(
    ({label, value}) => {
      const target = window as unknown as {
        unlockEntryProbe?: {injected: boolean; before?: string}
      }
      const probe: {injected: boolean; before?: string} = {injected: false}
      target.unlockEntryProbe = probe
      const field = () =>
        [...document.querySelectorAll('input')].find(
          (input) => input.getAttribute('aria-label') === label,
        ) as HTMLInputElement | undefined
      const observer = new MutationObserver(() => {
        const input = field()
        if (!input || probe.injected || input.getClientRects().length === 0)
          return
        probe.before = input.value
        probe.injected = true
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!
        setter.call(input, value)
        input.dispatchEvent(new Event('input', {bubbles: true}))
      })
      observer.observe(document.body, {
        subtree: true,
        attributes: true,
        attributeFilter: ['style', 'class', 'hidden'],
      })
    },
    {label: vault.passphrase, value: phrase},
  )
  await page
    .getByRole('link', {name: noteTexts.collections.encrypted, exact: true})
    .click()
  await expect(page).toHaveURL(/\/en\/collection\/encrypted$/)
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as {unlockEntryProbe?: {injected: boolean}})
            .unlockEntryProbe?.injected === true,
      ),
    )
    .toBe(true)
  expect(
    await page.evaluate(
      () =>
        (window as unknown as {unlockEntryProbe?: {before?: string}})
          .unlockEntryProbe?.before,
    ),
  ).toBe('')
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  )
  await expect(passphrase).toHaveValue(phrase)
  await expect(unlock).toBeEnabled()
  await page.evaluate(
    (ownerId) =>
      window.dispatchEvent(
        new CustomEvent('eton-vault-revoked', {detail: ownerId}),
      ),
    noteApp.ownerId,
  )
  await expect(passphrase).toHaveValue('')
  await expect(unlock).toBeDisabled()
})

test('a refused first setup can restart; an unresolved attempt stays submitted', async ({
  page,
  noteApp,
}) => {
  expect(noteApp.ownerId).toBeTruthy()
  await enroll(page, {activate: false})
  let answer = ''
  await page.route('**/api/note-vault', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    if (answer === 'network') return route.abort()
    await route.fulfill({json: {status: answer}})
  })
  const restart = page.getByRole('button', {name: vault.restart, exact: true})
  const attempt = async (status: string, label: string) => {
    answer = status
    const sent = page.waitForRequest(
      (request) =>
        request.method() === 'POST' && request.url().endsWith('/note-vault'),
    )
    await page.getByRole('button', {name: label, exact: true}).click()
    await sent
    await expect(
      page.getByRole('alert').filter({hasText: vault.setupFailed}),
    ).toBeVisible()
  }
  for (const status of ['disabled', 'invalid_input', 'reload_required']) {
    await attempt(status, vault.activate)
    await expect(restart).toBeVisible()
  }
  await attempt('network', vault.activate)
  await expect(restart).toHaveCount(0)
  for (const status of ['retryable_error', 'disabled']) {
    await attempt(status, vault.retrySetup)
    await expect(restart).toHaveCount(0)
  }
})

test('the credentials dialog survives a cached route after first-time setup', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(90_000)
  expect(noteApp.ownerId).toBeTruthy()
  const errors: string[] = []
  page.on('pageerror', (error) => {
    // This config blocks service workers, which Serwist's registration trips on.
    if (!error.message.includes("reading 'waiting'")) errors.push(error.message)
  })
  // Client navigation, so that Back and Forward keep this mount alive.
  await page.goto('/en/eton')
  await page
    .getByRole('link', {name: noteTexts.collections.encrypted, exact: true})
    .click()
  await expect(page).toHaveURL(/\/en\/collection\/encrypted$/)
  await enroll(page, {navigate: false})
  const trigger = page.getByRole('button', {
    name: vault.credentialSettings,
    exact: true,
  })
  const dialog = page.getByRole('dialog', {
    name: vault.credentialSettings,
    exact: true,
  })
  const close = dialog.getByRole('button', {name: editor.close, exact: true})
  await trigger.click()
  await expect(dialog).toBeVisible()
  await page.goBack()
  await expect(page).toHaveURL(/\/en\/eton$/)
  await expect(dialog).toBeHidden()
  await page.goForward()
  await expect(page).toHaveURL(/\/en\/collection\/encrypted$/)
  await expect(dialog).toBeVisible()
  await close.click()
  await expect(dialog).toBeHidden()
  await trigger.click()
  await expect(dialog).toBeVisible()
  await close.click()
  await expect(dialog).toBeHidden()
  expect(errors).toEqual([])
})

test('encrypted collection card menu moves a saved note to Trash', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(120_000)
  // Request the fixture before entering this synthetic account's collection.
  expect(noteApp.ownerId).toBeTruthy()
  await enroll(page)
  await page.getByRole('button', {name: encrypted.create, exact: true}).click()
  const sentinel = `E2EE-TRASH-${randomUUID()}`
  const title = page.getByRole('textbox', {name: editor.title, exact: true})
  const body = page.getByRole('textbox', {name: editor.body, exact: true})
  await expect(body).toBeEditable()
  await title.fill(sentinel)
  await body.fill(`Private body ${sentinel}`)
  const sent = page.waitForRequest(
    (request) =>
      request.method() === 'PUT' &&
      request.url().includes('/api/note-encryption/'),
  )
  await page.getByRole('button', {name: editor.save, exact: true}).click()
  await sent
  await expect(
    page.getByRole('button', {name: editor.synced, exact: true}),
  ).toBeVisible()
  await page.getByRole('button', {name: editor.close, exact: true}).click()
  const card = page.getByRole('button', {name: sentinel, exact: true})
  await expect(card).toBeVisible()
  // The card menu offers Move to Trash directly — no full-page item, no
  // separate delete flow.
  await page
    .getByRole('button', {
      name: noteTexts.accessibility.moreActions,
      exact: true,
    })
    .click()
  await page
    .getByRole('button', {name: noteTexts.trash.move, exact: true})
    .click()
  // The card leaves the grid and no ghost browser copy remains behind.
  await expect(card).toBeHidden()
  await expect(page.getByText(encrypted.noneTitle, {exact: true})).toBeVisible()
  // The note stays recoverable from Trash as a concealed card.
  await page.goto('/en/collection/trash')
  await expect(
    page.getByText(encrypted.lockedNote, {exact: true}).first(),
  ).toBeVisible()
})

test('Trash labels and permanent-delete dialog name encrypted notes without calling them untitled', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(120_000)
  expect(noteApp.ownerId).toBeTruthy()
  await enroll(page)
  await page.getByRole('button', {name: encrypted.create, exact: true}).click()
  const sentinel = `E2EE-TRASH-LABEL-${randomUUID()}`
  const title = page.getByRole('textbox', {name: editor.title, exact: true})
  const body = page.getByRole('textbox', {name: editor.body, exact: true})
  await expect(body).toBeEditable()
  await title.fill(sentinel)
  await body.fill(`Private body ${sentinel}`)
  const sent = page.waitForRequest(
    (request) =>
      request.method() === 'PUT' &&
      request.url().includes('/api/note-encryption/'),
  )
  await page.getByRole('button', {name: editor.save, exact: true}).click()
  await sent
  await expect(
    page.getByRole('button', {name: editor.synced, exact: true}),
  ).toBeVisible()
  await page.getByRole('button', {name: editor.close, exact: true}).click()
  const noteCard = page.getByRole('button', {name: sentinel, exact: true})
  await expect(noteCard).toBeVisible()
  await page
    .getByRole('button', {
      name: noteTexts.accessibility.moreActions,
      exact: true,
    })
    .click()
  await page
    .getByRole('button', {name: noteTexts.trash.move, exact: true})
    .click()
  await expect(noteCard).toBeHidden()
  await expect(page.getByText(encrypted.noneTitle, {exact: true})).toBeVisible()
  await page.goto('/en/collection/trash')

  const card = page.locator('.note-trash-grid > li').first()
  await expect(
    card.getByRole('button', {
      name: noteTexts.trash.restoreNamed.replace(
        '{title}',
        encrypted.lockedNote,
      ),
      exact: true,
    }),
  ).toBeVisible()
  const removeButton = card.getByRole('button', {
    name: noteTexts.trash.deleteNamed.replace('{title}', encrypted.lockedNote),
    exact: true,
  })
  await expect(removeButton).toBeVisible()
  await removeButton.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText(
    noteTexts.trash.confirmBody.replace('{title}', encrypted.lockedNote),
  )
  await expect(dialog).not.toContainText(noteTexts.trash.untitled)
  await dialog
    .getByRole('button', {name: noteTexts.trash.cancel, exact: true})
    .click()
  await expect(dialog).toBeHidden()
})

test('ordinary collection Encrypted filter excludes ordinary drafts, paginates, and gates search scope', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(120_000)
  if (process.env.NOTES_CLOSED_ENROLLMENT_ORIGIN) {
    const closedOrigin = new URL(process.env.NOTES_CLOSED_ENROLLMENT_ORIGIN)
      .origin
    await page.goto(`${closedOrigin}/en/eton`)
    await expect(
      page.getByRole('button', {name: noteTexts.search.label, exact: true}),
    ).toBeVisible()
    await expect(
      page.getByRole('paragraph').filter({hasText: noteTexts.search.scope}),
    ).toHaveCount(0)
    await expect(
      page.getByRole('link', {
        name: noteTexts.collections.encrypted,
        exact: true,
      }),
    ).toHaveCount(0)
  }

  const ordinary = await noteApp.create()
  await page.goto(`/en/full/eton/${ordinary.id}`)
  const body = page.getByRole('textbox', {
    name: noteTexts.editor.body,
    exact: true,
  })
  await expect(body).toBeVisible()
  if (!(await body.isEditable()))
    await page
      .getByRole('button', {name: noteTexts.editor.edit, exact: true})
      .click()
  await page.route('**/api/note/sync', (route) => route.abort('failed'))
  await body.fill('Ordinary unsynced draft')
  await expect(
    page.getByRole('button', {name: noteTexts.recovery.retry, exact: true}),
  ).toBeVisible()
  await page.goto('/en/eton')
  await expect(
    page.getByRole('paragraph').filter({hasText: noteTexts.search.scope}),
  ).toBeVisible()
  await expect(
    page
      .getByRole('group', {name: noteTexts.recovery.filterNotes, exact: true})
      .getByRole('button', {name: new RegExp(noteTexts.collections.encrypted)}),
  ).toHaveCount(0)
  await page.unroute('**/api/note/sync')

  const older = `E2EE-PAGE2-${randomUUID()}`
  const newer = `E2EE-PAGE1-${randomUUID()}`
  await enroll(page)
  const createEncrypted = async (label: string) => {
    await page
      .getByRole('button', {name: encrypted.create, exact: true})
      .click()
    await expect(
      page.getByRole('textbox', {name: editor.title, exact: true}),
    ).toBeEditable()
    await page
      .getByRole('textbox', {name: editor.title, exact: true})
      .fill(label)
    await page
      .getByRole('textbox', {name: editor.body, exact: true})
      .fill(`Body ${label}`)
    const sent = page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' &&
        response.url().includes('/api/note-encryption/'),
    )
    await page.getByRole('button', {name: editor.save, exact: true}).click()
    const response = await sent
    await expect(
      page.getByRole('button', {name: editor.synced, exact: true}),
    ).toBeVisible()
    await page.getByRole('button', {name: editor.close, exact: true}).click()
    return new URL(response.url()).pathname.split('/').at(-1)!
  }
  await createEncrypted(older)
  await noteApp.createMany(26)
  const newerId = await createEncrypted(newer)
  const sql = postgres(process.env.DATABASE_URL!, {max: 1})
  try {
    await sql`
      update notes set created_at = '2031-01-01T00:00:00Z'::timestamptz
      where id = ${newerId} and author_id = ${noteApp.ownerId}
    `
  } finally {
    await sql.end()
  }

  await page.goto('/en/eton')
  const filterGroup = page.getByRole('group', {
    name: noteTexts.recovery.filterNotes,
    exact: true,
  })
  const encryptedButton = filterGroup.getByRole('button', {
    name: new RegExp(`^${noteTexts.collections.encrypted}\\s+1$`),
  })
  await expect(encryptedButton).toBeVisible()
  await expect(page.getByText(/Paginated note /).first()).toBeVisible()
  await encryptedButton.click()
  await expect(page.getByText(/Paginated note /)).toHaveCount(0)
  await expect(page.getByText('Browser regression note')).toHaveCount(0)
  // Pagination under the Encrypted filter loads page 2 with the second encrypted note.
  await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
  await expect(
    filterGroup.getByRole('button', {
      name: new RegExp(`^${noteTexts.collections.encrypted}\\s+2$`),
    }),
  ).toBeVisible()
  await expect(page.getByText(encrypted.lockedNote, {exact: true})).toHaveCount(
    2,
  )
})

test('encrypted header route validates calendar cursors and paginates 51 tied rows cleanly', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(120_000)
  const origin = new URL(process.env.NOTES_TEST_ORIGIN!).origin
  const headers = {
    origin,
    'Content-Type': 'application/json',
    'x-note-encryption-protocol': '1',
  }
  const setupCandidate = await createVaultCandidate(
    noteApp.ownerId,
    'passphrase',
  )
  const setupRes = await page.request.post('/api/note-vault', {
    headers,
    data: {
      setupId: setupCandidate.candidate.setupId,
      vaultId: setupCandidate.candidate.vaultId,
      primaryWrapper: setupCandidate.candidate.primaryWrapper,
      recoveryWrapper: setupCandidate.candidate.recoveryWrapper,
      authorizationVersion: 1,
      authorization: setupCandidate.candidate.authorization,
    },
  })
  expect(setupRes.ok()).toBe(true)
  expect((await setupRes.json()).status).toBe('success')

  const root = await importRoot(generateRoot())
  const noteIds = Array.from({length: 51}, () => randomUUID())
  await Promise.all(
    noteIds.map(async (noteId, index) => {
      const payload = await sealNote(
        root,
        noteApp.ownerId,
        {
          vaultId: setupCandidate.candidate.vaultId,
          noteId,
          contentId: randomUUID(),
        },
        {title: `<p>Note ${index}</p>`, content: '<p>Body</p>'},
      )
      const res = await page.request.put(`/api/note-encryption/${noteId}`, {
        headers,
        data: JSON.parse(prepareEncryptedWrite(payload, null, null)),
      })
      expect(res.ok()).toBe(true)
    }),
  )

  const sql = postgres(process.env.DATABASE_URL!, {max: 1})
  try {
    const sorted = [...noteIds].sort()
    const tied = sorted.slice(0, 3)
    const newer = sorted.slice(3)
    for (const [index, id] of newer.entries())
      await sql`
        update notes set created_at = ${new Date(Date.UTC(2026, 6, 2, 0, 0, index)).toISOString()}::timestamptz
        where id = ${id} and author_id = ${noteApp.ownerId}
      `
    for (const id of tied)
      await sql`
        update notes set created_at = '2026-07-01T12:00:00.654321Z'::timestamptz
        where id = ${id} and author_id = ${noteApp.ownerId}
      `
  } finally {
    await sql.end()
  }

  for (const invalidCursor of [
    '',
    'not-a-cursor',
    `2026-02-30T00:00:00.000000Z|${noteIds[0]}`,
    `2025-02-29T00:00:00.000000Z|${noteIds[0]}`,
  ]) {
    const res = await page.request.get(
      `/api/note-encryption?before=${encodeURIComponent(invalidCursor)}`,
    )
    expect(res.status()).toBe(400)
    expect(await res.json()).toEqual({status: 'invalid_input'})
  }

  const page1 = await page.request.get('/api/note-encryption')
  expect(page1.status()).toBe(200)
  const body1 = (await page1.json()) as {
    status: string
    notes: {id: string}[]
    nextCursor: string | null
  }
  expect(body1.status).toBe('success')
  expect(body1.notes).toHaveLength(50)
  expect(body1.nextCursor).toBeTruthy()

  const page2 = await page.request.get(
    `/api/note-encryption?before=${encodeURIComponent(body1.nextCursor!)}`,
  )
  expect(page2.status()).toBe(200)
  const body2 = (await page2.json()) as {
    status: string
    notes: {id: string}[]
    nextCursor: string | null
  }
  expect(body2.status).toBe('success')
  expect(body2.notes).toHaveLength(1)
  expect(body2.nextCursor).toBeNull()
  const collected = [...body1.notes, ...body2.notes].map((row) => row.id)
  expect(new Set(collected).size).toBe(51)
  expect(body2.notes[0].id).toBe([...noteIds].sort()[0])
})

test('local encrypted draft discard, sign-out guard, full-page theme surface, and Trash preview safety', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(120_000)
  expect(noteApp.ownerId).toBeTruthy()
  const {phrase} = await enroll(page)

  // 1. Create a synced encrypted note and verify full-page maximize from /eton
  //    preserves /eton return (no ?from=encrypted) and applies dialog-${theme}.
  await page.getByRole('button', {name: encrypted.create, exact: true}).click()
  const syncedTitle = `E2EE-SYNCED-${randomUUID()}`
  await expect(
    page.getByRole('textbox', {name: editor.title, exact: true}),
  ).toBeEditable()
  await page
    .getByRole('textbox', {name: editor.title, exact: true})
    .fill(syncedTitle)
  await page
    .getByRole('textbox', {name: editor.body, exact: true})
    .fill(`Body ${syncedTitle}`)
  const firstSave = page.waitForRequest(
    (request) =>
      request.method() === 'PUT' &&
      request.url().includes('/api/note-encryption/'),
  )
  await page.getByRole('button', {name: editor.save, exact: true}).click()
  await firstSave
  await expect(
    page.getByRole('button', {name: editor.synced, exact: true}),
  ).toBeVisible()
  await page.getByRole('button', {name: editor.close, exact: true}).click()

  await page
    .getByRole('link', {name: noteTexts.collections.all, exact: true})
    .click()
  await expect(page).toHaveURL(/\/en\/eton$/)
  await page.getByRole('link').filter({hasText: syncedTitle}).click()
  await expect(
    page.getByRole('textbox', {name: editor.body, exact: true}),
  ).toContainText(syncedTitle)
  await page
    .getByRole('link', {name: noteTexts.editor.fullPage, exact: true})
    .click()
  await expect(page).toHaveURL(/\/en\/full\/eton\/[^/?]+$/)
  expect(page.url()).not.toContain('from=encrypted')

  // Apply a theme in the full-page encrypted editor and verify the surface class updates.
  await page
    .getByRole('button', {
      name: noteTexts.accessibility.chooseTheme,
      exact: true,
    })
    .click()
  await page
    .getByRole('button', {
      name: noteTexts.accessibility.selectTheme.replace('{theme}', 'rose'),
      exact: true,
    })
    .click()
  await expect(page.locator('section.dialog-rose')).toBeVisible()
  await expect(
    page.getByRole('button', {name: editor.synced, exact: true}),
  ).toBeVisible()
  await page.getByRole('button', {name: editor.close, exact: true}).click()
  await expect(page).toHaveURL(/\/en\/eton$/)

  // 2. Move the note to Trash and verify Trash preview hides full-page Maximize (no 404).
  await page
    .getByRole('link', {name: noteTexts.collections.encrypted, exact: true})
    .click()
  await expect(page).toHaveURL(/\/en\/collection\/encrypted$/)
  await page
    .getByRole('button', {
      name: noteTexts.accessibility.moreActions,
      exact: true,
    })
    .click()
  await page
    .getByRole('button', {name: noteTexts.trash.move, exact: true})
    .click()
  await expect(
    page.getByRole('button', {name: syncedTitle, exact: true}),
  ).toBeHidden()
  await page
    .getByRole('link', {name: noteTexts.collections.deleted, exact: true})
    .click()
  await expect(page).toHaveURL(/\/en\/collection\/trash$/)
  await page
    .getByRole('button', {
      name: noteTexts.trash.previewNamed.replace(
        '{title}',
        encrypted.lockedNote,
      ),
      exact: true,
    })
    .click()
  await expect(
    page.getByRole('textbox', {name: editor.body, exact: true}),
  ).toContainText(syncedTitle)
  await expect(
    page.getByRole('link', {name: noteTexts.editor.fullPage, exact: true}),
  ).toHaveCount(0)
  await page.getByRole('button', {name: editor.close, exact: true}).click()

  // 3. Create an unsaved local-only encrypted draft while offline, verify
  //    sign-out warns even after a full reload (locked vault) and routes
  //    Review to /collection/encrypted, then discard behind confirmation.
  await page
    .getByRole('link', {name: noteTexts.collections.encrypted, exact: true})
    .click()
  await expect(page).toHaveURL(/\/en\/collection\/encrypted$/)
  await page.route('**/api/note-encryption/*', (route) =>
    route.fulfill({status: 503, json: {status: 'retryable_error'}}),
  )
  await page.getByRole('button', {name: encrypted.create, exact: true}).click()
  const draftTitle = `E2EE-LOCAL-${randomUUID()}`
  await expect(
    page.getByRole('textbox', {name: editor.title, exact: true}),
  ).toBeEditable()
  await page
    .getByRole('textbox', {name: editor.title, exact: true})
    .fill(draftTitle)
  await page
    .getByRole('textbox', {name: editor.body, exact: true})
    .fill(`Local only ${draftTitle}`)
  await expect(
    page.getByRole('button', {name: editor.save, exact: true}),
  ).toBeVisible()
  // First close attempts sync and reports close_pending; second close dismisses cleanly.
  await page.getByRole('button', {name: editor.close, exact: true}).click()
  await expect(
    page.getByText(editor.close_pending, {exact: true}),
  ).toBeVisible()
  await page.getByRole('button', {name: editor.close, exact: true}).click()
  await page.unroute('**/api/note-encryption/*')

  const draftCard = page.getByRole('button', {name: /^Browser version · /})
  await expect(draftCard).toBeVisible()

  await page.goto('/en/settings/account')
  await page.getByRole('button', {name: 'Open user menu', exact: true}).click()
  await page.getByRole('button', {name: 'Sign Out', exact: true}).click()
  const exitDialog = page.getByRole('dialog', {
    name: 'You have local drafts',
    exact: true,
  })
  await expect(exitDialog).toBeVisible()
  await exitDialog.getByRole('link', {name: 'Review', exact: true}).click()
  await expect(page).toHaveURL(/\/en\/collection\/encrypted$/)

  // Unlock after reload and confirm Cancel keeps the draft while Confirm removes it.
  await page.getByLabel(vault.passphrase, {exact: true}).fill(phrase)
  await page.getByRole('button', {name: vault.unlock, exact: true}).click()
  await expect(draftCard).toBeVisible()

  await page
    .getByRole('button', {
      name: noteTexts.accessibility.moreActions,
      exact: true,
    })
    .click()
  await page
    .getByRole('button', {name: encrypted.discardLocal, exact: true})
    .click()
  const confirmRegion = page.getByRole('region', {
    name: encrypted.discardLocal,
    exact: true,
  })
  await expect(confirmRegion).toBeVisible()
  await confirmRegion
    .getByRole('button', {name: noteTexts.recovery.cancel, exact: true})
    .click()
  await expect(draftCard).toBeVisible()

  await page
    .getByRole('button', {
      name: noteTexts.accessibility.moreActions,
      exact: true,
    })
    .click()
  await page
    .getByRole('button', {name: encrypted.discardLocal, exact: true})
    .click()
  await confirmRegion
    .getByRole('button', {name: encrypted.discardLocal, exact: true})
    .click()
  await expect(draftCard).toBeHidden()

  // 4. Create a clean synced encrypted note (leaving a status='synced' header in IDB)
  //    and verify Sign Out proceeds without a false-positive unsaved-draft warning.
  await page.getByRole('button', {name: encrypted.create, exact: true}).click()
  const cleanTitle = `E2EE-CLEAN-${randomUUID()}`
  await expect(
    page.getByRole('textbox', {name: editor.title, exact: true}),
  ).toBeEditable()
  await page
    .getByRole('textbox', {name: editor.title, exact: true})
    .fill(cleanTitle)
  await page
    .getByRole('textbox', {name: editor.body, exact: true})
    .fill(`Clean body ${cleanTitle}`)
  const cleanSave = page.waitForRequest(
    (request) =>
      request.method() === 'PUT' &&
      request.url().includes('/api/note-encryption/'),
  )
  await page.getByRole('button', {name: editor.save, exact: true}).click()
  await cleanSave
  await expect(
    page.getByRole('button', {name: editor.synced, exact: true}),
  ).toBeVisible()
  await page.getByRole('button', {name: editor.close, exact: true}).click()

  await page.goto('/en/settings/account')
  await page.getByRole('button', {name: 'Open user menu', exact: true}).click()
  await page.getByRole('button', {name: 'Sign Out', exact: true}).click()
  await expect(exitDialog).toHaveCount(0)
  await expect(page).toHaveURL(/\/en$/)
  expect(
    (
      await page.request
        .get('/api/auth/session')
        .then((response) => response.json())
    )?.user ?? null,
  ).toBeNull()
})

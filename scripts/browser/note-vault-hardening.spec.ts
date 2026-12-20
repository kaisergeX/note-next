import {randomUUID} from 'node:crypto'
import type {BrowserContext, Page, Request} from '@playwright/test'
import {clampAbortTimeouts} from './encryption-fixtures'
import {test, expect} from './fixtures'
import {createAuthorization} from '../../lib/notes/encryption/authorization'
import {
  generatePassphraseSalt,
  generateRoot,
  importRoot,
  sealNote,
  wrapRoot,
} from '../../lib/notes/encryption/crypto'
import {prepareEncryptedWrite} from '../../lib/notes/encryption/sync'
import {PASSPHRASE_PROFILE} from '../../lib/notes/encryption/protocol'
import messages from '../../dictionaries/en.json' with {type: 'json'}

const v = messages.note.vault,
  e = messages.note.encryptedEditor,
  l = messages.note.encryption
const collection = '/en/collection/encrypted'

const button = (page: Page, name: string) =>
  page.getByRole('button', {name, exact: true})
const body = (page: Page) =>
  page.getByRole('textbox', {name: e.body, exact: true})
const writeHeaders = (page: Page) => ({
  Origin: new URL(page.url()).origin,
  'x-note-encryption-protocol': '1',
})

/** A passphrase vault installed directly; the page ends up on its lock screen. */
async function installVault(page: Page, ownerId: string) {
  const raw = generateRoot(),
    setupId = randomUUID(),
    vaultId = randomUUID(),
    phrase = `Synthetic hardening ${randomUUID()}`
  const common = {ownerId, vaultId, passkeyBinding: null}
  const primaryWrapper = await wrapRoot(
    raw,
    {
      ...common,
      wrapperId: randomUUID(),
      purpose: 'passphrase',
      profileId: PASSPHRASE_PROFILE,
      salt: generatePassphraseSalt(),
    },
    phrase,
  )
  const recoveryWrapper = await wrapRoot(
    raw,
    {
      ...common,
      wrapperId: randomUUID(),
      purpose: 'recovery',
      profileId: null,
      salt: null,
    },
    generateRoot(),
  )
  const root = await importRoot(raw)
  const authorization = await createAuthorization(
    raw,
    ownerId,
    vaultId,
    setupId,
  )
  raw.fill(0)
  await page.goto(collection)
  await expect(button(page, v.setup)).toBeVisible()
  const response = await page.request.post('/api/note-vault', {
    headers: writeHeaders(page),
    data: {
      setupId,
      vaultId,
      primaryWrapper,
      recoveryWrapper,
      authorizationVersion: 1,
      authorization,
    },
  })
  expect((await response.json()).status).toBe('success')
  await page.reload()

  const unlock = async () => {
    await page.getByLabel(v.passphrase, {exact: true}).fill(phrase)
    await button(page, v.unlock).click()
    await expect(button(page, v.lock)).toBeVisible()
  }
  /** Writes a note as another device would; `revision: null` creates it. */
  const remoteSave = async (
    text: string,
    noteId: string = randomUUID(),
    revision: string | null = null,
  ) => {
    const envelope = await sealNote(
      root,
      ownerId,
      {vaultId, noteId, contentId: randomUUID()},
      {title: `<p>${text} title</p>`, content: `<p>${text}</p>`},
    )
    const written = await page.request.put(`/api/note-encryption/${noteId}`, {
      headers: writeHeaders(page),
      data: prepareEncryptedWrite(envelope, revision, null),
    })
    const result = await written.json()
    expect(result.status).toBe('success')
    return {noteId, revision: result.note.revision as string}
  }
  return {vaultId, unlock, remoteSave}
}

const card = (page: Page, noteId: string) =>
  page.locator(`[data-note-id="${noteId}"]:visible`).first()

async function openNote(page: Page, noteId: string) {
  await card(page, noteId).click()
  await expect(body(page)).toBeVisible()
}

async function closeNote(page: Page) {
  await button(page, e.close).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
}

type StorageProbe = {
  refusedWrites?: number
  storageGate?: Promise<void>
  openStorageGate?: () => void
}

/**
 * Refuses every write to the encrypted browser database, as full storage does,
 * and counts the refusals. Browser-storage lock requests can also be held back
 * (see `holdStorageLocks`).
 */
async function fillStorageOnDemand(context: BrowserContext) {
  await context.addInitScript(() => {
    const probe = window as unknown as StorageProbe
    for (const name of ['add', 'put'] as const) {
      const original = IDBObjectStore.prototype[name]
      IDBObjectStore.prototype[name] = function (
        this: IDBObjectStore,
        ...args: unknown[]
      ) {
        if (
          sessionStorage.getItem('storage-full') &&
          this.transaction.db.name === 'etoN-encrypted-note-recovery'
        ) {
          probe.refusedWrites = (probe.refusedWrites ?? 0) + 1
          throw new DOMException('Synthetic full storage', 'QuotaExceededError')
        }
        return (
          original as (...args: unknown[]) => IDBRequest<IDBValidKey>
        ).apply(this, args)
      } as never
    }
    const request = navigator.locks.request.bind(navigator.locks) as (
      ...args: unknown[]
    ) => Promise<unknown>
    navigator.locks.request = ((name: string, ...rest: unknown[]) =>
      probe.storageGate && name.startsWith('eton-note-writes:')
        ? probe.storageGate.then(() => request(name, ...rest))
        : request(name, ...rest)) as never
  })
}
const setStorageFull = (page: Page, full: boolean) =>
  page.evaluate(
    (value) =>
      value
        ? sessionStorage.setItem('storage-full', '1')
        : sessionStorage.removeItem('storage-full'),
    full,
  )
/** How many writes the full-storage stand-in has refused in this page so far. */
const refusedWrites = (page: Page) =>
  page.evaluate(() => (window as unknown as StorageProbe).refusedWrites ?? 0)
/**
 * Holds every later write to browser storage at its lock until the returned
 * function runs, so a note's Close is still waiting to write when the test
 * frees storage.
 */
async function holdStorageLocks(page: Page) {
  await page.evaluate(() => {
    const probe = window as unknown as StorageProbe
    probe.storageGate = new Promise<void>((resolve) => {
      probe.openStorageGate = resolve
    })
  })
  return () =>
    page.evaluate(() => (window as unknown as StorageProbe).openStorageGate?.())
}

test('full storage still unlocks and reads synced notes, and never shows an edit as saved', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(90_000)
  await fillStorageOnDemand(context)
  const vault = await installVault(page, noteApp.ownerId)
  const {noteId} = await vault.remoteSave('Readable with full storage')
  await setStorageFull(page, true)
  await page.reload()

  await vault.unlock()
  await expect(card(page, noteId)).toContainText('Readable with full storage')
  await openNote(page, noteId)
  await expect(body(page)).toHaveText('Readable with full storage')

  let writes = 0
  page.on('request', (request) => {
    if (request.method() === 'PUT') writes++
  })
  await body(page).fill('Cannot be stored yet')
  await expect(
    page.getByRole('alert').filter({hasText: e.failure}),
  ).toBeVisible()
  await expect(button(page, e.synced)).toHaveCount(0)
  const refusedBefore = await refusedWrites(page)
  await button(page, e.close).click()
  // Free storage only after Close has run into it and given up. Storage freed
  // while Close is still working lets it finish (see the next test), and the
  // first write of a Close comes only a few milliseconds after the click.
  await expect.poll(() => refusedWrites(page)).toBeGreaterThan(refusedBefore)
  await expect(button(page, e.close)).toBeEnabled()
  await expect(page.getByRole('dialog')).toBeVisible()
  expect(writes).toBe(0)

  await setStorageFull(page, false)
  await button(page, e.save).click()
  await expect(button(page, e.synced)).toBeVisible({timeout: 20_000})
  await closeNote(page)
})

test('storage freed while Close is still running lets it finish, upload once and keep one synced browser copy', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(90_000)
  await fillStorageOnDemand(context)
  const vault = await installVault(page, noteApp.ownerId)
  const {noteId} = await vault.remoteSave('Readable with full storage')
  await setStorageFull(page, true)
  await page.reload()

  await vault.unlock()
  await openNote(page, noteId)
  await expect(body(page)).toHaveText('Readable with full storage')

  const writes: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'PUT') writes.push(request.url())
  })
  await body(page).fill('Stored once storage frees')
  await expect(
    page.getByRole('alert').filter({hasText: e.failure}),
  ).toBeVisible()

  // Close's first write waits at its lock, and storage frees before it runs.
  const release = await holdStorageLocks(page)
  await button(page, e.close).click()
  await setStorageFull(page, false)
  await release()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  expect(writes).toHaveLength(1)

  const copies = await page.evaluate(
    () =>
      new Promise<{status: string; refused?: boolean}[]>((resolve, reject) => {
        const open = indexedDB.open('etoN-encrypted-note-recovery')
        open.onerror = () => reject(open.error)
        open.onsuccess = () => {
          const db = open.result
          const all = db
            .transaction('headers', 'readonly')
            .objectStore('headers')
            .getAll()
          all.onerror = () => reject(all.error)
          all.onsuccess = () => {
            db.close()
            resolve(all.result)
          }
        }
      }),
  )
  expect(copies.map(({status}) => status)).toEqual(['synced'])
  await expect(page.locator(`[data-note-id="${noteId}"]:visible`)).toHaveCount(
    1,
  )
  await expect(card(page, noteId)).toContainText('Readable with full storage')
})

test('a stored conflict is checked again, and never settled against an unseen version', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(120_000)
  const vault = await installVault(page, noteApp.ownerId)
  const first = await vault.remoteSave('Version one')
  await vault.unlock()
  await openNote(page, first.noteId)
  await expect(body(page)).toHaveText('Version one')
  const second = await vault.remoteSave(
    'Version two',
    first.noteId,
    first.revision,
  )
  await body(page).fill('My own edit')
  await button(page, e.save).click()
  const review = page.getByRole('dialog')
  const useRemote = button(page, e.useRemote)
  await expect(review.getByText('Version two', {exact: true})).toBeVisible()
  await closeNote(page)

  const third = await vault.remoteSave(
    'Version three',
    first.noteId,
    second.revision,
  )
  await openNote(page, first.noteId)
  await expect(review.getByText('Version three', {exact: true})).toBeVisible()
  await expect(body(page)).toHaveText('My own edit')

  await vault.remoteSave('Version four', first.noteId, third.revision)
  await useRemote.click()
  await expect(
    page.getByRole('status').filter({hasText: e.remoteChanged}),
  ).toBeVisible()
  await expect(review.getByText('Version four', {exact: true})).toBeVisible()
  await expect(body(page)).toHaveText('My own edit')
  await useRemote.click()
  await expect(body(page)).toHaveText('Version four')
  await expect(button(page, e.synced)).toBeVisible()
  await closeNote(page)

  // A server copy that cannot be read must not hide the local work.
  const damaged = await vault.remoteSave('Damaged later')
  await page.reload()
  await vault.unlock()
  await openNote(page, damaged.noteId)
  await vault.remoteSave('Other side', damaged.noteId, damaged.revision)
  await body(page).fill('Work to keep')
  await button(page, e.save).click()
  await expect(review.getByText('Other side', {exact: true})).toBeVisible()
  await closeNote(page)
  const read = `**/api/note-encryption/${damaged.noteId}`
  await page.route(read, async (route) => {
    const response = await route.fetch()
    const result = await response.json()
    result.note.revision = randomUUID()
    result.note.encryptedPayload.contentId = randomUUID()
    await route.fulfill({response, json: result})
  })
  await openNote(page, damaged.noteId)
  await expect(body(page)).toHaveText('Work to keep')
  await expect(review.getByText('Other side', {exact: true})).toBeVisible()
  await closeNote(page)
  await page.unroute(read)

  // Offline, the stored version is all there is and resolving still works.
  const other = await vault.remoteSave('Offline one')
  await page.reload()
  await vault.unlock()
  await openNote(page, other.noteId)
  await vault.remoteSave('Offline two', other.noteId, other.revision)
  await body(page).fill('Offline mine')
  await button(page, e.save).click()
  await expect(review.getByText('Offline two', {exact: true})).toBeVisible()
  await context.setOffline(true)
  try {
    await useRemote.click()
    await expect(body(page)).toHaveText('Offline two')
  } finally {
    await context.setOffline(false)
  }
})

/** An open note whose next upload the server answers with `status`. */
async function refusedUpload(
  page: Page,
  ownerId: string,
  status: 'unauthenticated' | 'unavailable',
) {
  const vault = await installVault(page, ownerId)
  const note = await vault.remoteSave('Refused later')
  await vault.unlock()
  await openNote(page, note.noteId)
  await page.route(`**/api/note-encryption/${note.noteId}`, (route) =>
    route.request().method() === 'PUT'
      ? route.fulfill({
          status: status === 'unauthenticated' ? 401 : 200,
          json: {status},
        })
      : route.continue(),
  )
  await expect(body(page)).toBeEditable()
  await body(page).fill('Waiting on the server')
  await button(page, e.save).click()
}

test('the resume check is bounded and does not overlap', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(90_000)
  await clampAbortTimeouts(page)
  await refusedUpload(page, noteApp.ownerId, 'unauthenticated')
  const resume = button(page, e.resumeAfterSignIn)
  await expect(resume).toBeVisible()

  let sessions = 0
  await page.route('**/api/auth/session', () => {
    sessions++
  })
  const aborted = page.waitForEvent('requestfailed', {
    predicate: (request) => request.url().endsWith('/api/auth/session'),
    timeout: 25_000,
  })
  await resume.click()
  await resume.click()
  await aborted
  expect(sessions).toBe(1)
})

test('a destination list is abandoned when superseded, unanswered or closed', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(90_000)
  await clampAbortTimeouts(page)
  await refusedUpload(page, noteApp.ownerId, 'unavailable')
  const list = button(page, e.recoverDestinations)
  await expect(list).toBeVisible()

  const pattern = /\/api\/note-encryption(\?|$)/
  await page.route(pattern, () => {})
  const request = async () => {
    const sent = page.waitForRequest((value) => pattern.test(value.url()))
    await list.click()
    return sent
  }
  const abandoned = (value: Request, timeout: number) =>
    page.waitForEvent('requestfailed', {
      predicate: (failed) => failed === value,
      timeout,
    })
  const first = await request()
  const superseded = abandoned(first, 5000)
  const second = await request()
  await superseded
  await abandoned(second, 25_000)
  await expect(
    page.getByRole('alert').filter({hasText: e.recoverFailed}),
  ).toBeVisible()

  const third = await request()
  const closed = abandoned(third, 5000)
  await button(page, e.close).click()
  await closed
})
test('the collection gives up on a title scan that never answers', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(90_000)
  await clampAbortTimeouts(page)
  const vault = await installVault(page, noteApp.ownerId)
  const note = await vault.remoteSave('Scanned')
  await vault.unlock()
  const pattern = /\/api\/note-encryption(\?|$)/
  await page.route(pattern, () => {})
  const scan = page.waitForRequest((request) => pattern.test(request.url()))
  await page
    .getByRole('link', {name: messages.note.collections.all, exact: true})
    .first()
    .click()
  await expect(card(page, note.noteId)).toBeVisible()
  const request = await scan
  await page.waitForEvent('requestfailed', {
    predicate: (failed) => failed === request,
    timeout: 25_000,
  })
})

for (const stuck of [false, true])
  test(`the title scan ${stuck ? 'stops at a cursor that does not advance' : 'continues past ten pages'}`, async ({
    page,
    noteApp,
  }) => {
    const vault = await installVault(page, noteApp.ownerId)
    const note = await vault.remoteSave('Deep in the list')
    await vault.unlock()
    let requests = 0
    await page.route(/\/api\/note-encryption(\?|$)/, async (route) => {
      const before = new URL(route.request().url()).searchParams.get('before')
      requests++
      const index = before ? Number(before.slice(1)) : 0
      if (stuck || index < 11)
        return route.fulfill({
          json: {
            notes: [],
            // A two-step cycle, which comparing with the last cursor misses.
            nextCursor: stuck ? `p${before === 'p1' ? 2 : 1}` : `p${index + 1}`,
          },
        })
      const url = new URL(route.request().url())
      url.search = ''
      return route.fulfill({
        response: await route.fetch({url: url.href}),
      })
    })
    await page
      .getByRole('link', {name: messages.note.collections.all, exact: true})
      .first()
      .click()
    await expect(card(page, note.noteId)).toBeVisible()
    if (!stuck) {
      await expect(card(page, note.noteId)).toContainText(
        'Deep in the list title',
      )
      return
    }
    await expect.poll(() => requests).toBeGreaterThanOrEqual(3)
    await page.waitForTimeout(1000)
    expect(requests).toBeLessThan(8)
    await expect(card(page, note.noteId)).not.toContainText('Deep in the list')
  })

test('a title scan stops after passing a missing recent note but still loads older titles', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(90_000)
  const vault = await installVault(page, noteApp.ownerId)
  const older = await vault.remoteSave('Older titled')
  await page.waitForTimeout(20)
  const recent = await vault.remoteSave('Missing recent')
  await vault.unlock()
  let reads = 0
  await page.route(/\/api\/note-encryption(\?|$)/, async (route) => {
    const before = new URL(route.request().url()).searchParams.get('before')
    reads++
    if (!before) {
      const response = await route.fetch()
      const result = await response.json()
      return route.fulfill({
        json: {
          ...result,
          notes: result.notes.filter(
            (row: {id: string}) => row.id === older.noteId,
          ),
          nextCursor: 'p1',
        },
      })
    }
    if (before === 'p1')
      return route.fulfill({json: {notes: [], nextCursor: 'p2'}})
    if (before === 'p2')
      return route.fulfill({json: {notes: [], nextCursor: 'p3'}})
    return route.fulfill({json: {notes: [], nextCursor: 'p1'}})
  })
  await page
    .getByRole('link', {name: messages.note.collections.all, exact: true})
    .first()
    .click()
  await expect(card(page, older.noteId)).toContainText('Older titled title')
  await page.waitForTimeout(500)
  expect(reads).toBe(1)
  await expect(card(page, recent.noteId)).toBeVisible()
})

test('a rescan keeps readable titles while its second page is slow or fails', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(120_000)
  const vault = await installVault(page, noteApp.ownerId)
  const older = await vault.remoteSave('Older preserved')
  await page.waitForTimeout(20)
  const newer = await vault.remoteSave('Newer preserved')
  await vault.unlock()
  await page
    .getByRole('link', {name: messages.note.collections.all, exact: true})
    .first()
    .click()
  await expect(page).toHaveURL(/\/en\/eton$/)
  await expect(card(page, older.noteId)).toContainText('Older preserved title')
  await expect(card(page, newer.noteId)).toContainText('Newer preserved title')

  const pattern = /\/api\/note-encryption(\?|$)/
  let firstNotes: {id: string}[] = []
  for (const mode of ['slow', 'failed'] as const) {
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let reachedSecond!: () => void
    const secondPage = new Promise<void>((resolve) => {
      reachedSecond = resolve
    })
    let finished!: () => void
    const secondFinished = new Promise<void>((resolve) => {
      finished = resolve
    })
    await page.route(pattern, async (route) => {
      const before = new URL(route.request().url()).searchParams.get('before')
      if (!before) {
        const result = await (await route.fetch()).json()
        firstNotes = result.notes
        await route.fulfill({
          json: {
            ...result,
            notes: result.notes.filter(
              (row: {id: string}) => row.id === newer.noteId,
            ),
            nextCursor: 'p2',
          },
        })
        return
      }
      if (before === 'p2') {
        reachedSecond()
        if (mode === 'slow') await held
        else await route.fulfill({status: 500, json: {status: 'error'}})
        if (mode === 'slow')
          await route.fulfill({
            json: {
              notes: firstNotes.filter((row) => row.id === older.noteId),
              nextCursor: null,
            },
          })
        finished()
        return
      }
      await route.continue()
    })
    await page.evaluate(() =>
      window.dispatchEvent(new Event('encrypted-notes-changed')),
    )
    await secondPage
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        ),
    )
    await expect(card(page, older.noteId)).toContainText(
      'Older preserved title',
    )
    release()
    await secondFinished
    await page.unroute(pattern)
    if (mode === 'slow') release()
  }
  await expect(card(page, older.noteId)).toContainText('Older preserved title')
  await expect(card(page, newer.noteId)).toContainText('Newer preserved title')
})

test('responses cannot be framed or sniffed, and the service worker still starts', async ({
  browser,
  baseURL,
  noteApp,
}) => {
  expect(noteApp.ownerId).toBeTruthy()
  const context = await browser.newContext({baseURL, serviceWorkers: 'allow'})
  try {
    const page = await context.newPage()
    const violations: string[] = []
    page.on('console', (message) => {
      if (/Content Security Policy/i.test(message.text()))
        violations.push(message.text())
    })
    for (const path of [
      '/en/login',
      '/sw.js',
      '/manifest.webmanifest',
      '/api/auth/session',
    ]) {
      const response = await context.request.get(path)
      expect(response.status(), path).toBe(200)
      expect(response.headers()['content-security-policy'], path).toBe(
        "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
      )
      expect(response.headers()['x-content-type-options'], path).toBe('nosniff')
    }
    await page.goto('/en/login')
    expect(
      await page.evaluate(async () => {
        const registration = await navigator.serviceWorker.ready
        return registration.active?.scriptURL
      }),
    ).toContain('/sw.js')
    expect(violations).toEqual([])

    await page.setContent(`<iframe src="${baseURL}/en/login"></iframe>`)
    await expect
      .poll(() => violations.join('\n'))
      .toContain("frame-ancestors 'none'")
  } finally {
    await context.close()
  }
})

test('discarding a refused copy of a synced note says why, and Cancel returns focus', async ({
  page,
  noteApp,
}) => {
  const vault = await installVault(page, noteApp.ownerId)
  const note = await vault.remoteSave('Synced note')
  await vault.unlock()
  await openNote(page, note.noteId)
  await page.route(`**/api/note-encryption/${note.noteId}`, (route) =>
    route.request().method() === 'PUT'
      ? route.fulfill({json: {status: 'invalid_input'}})
      : route.continue(),
  )
  await expect(body(page)).toBeEditable()
  await body(page).fill('Refused by the server')
  await button(page, e.save).click()
  await expect(button(page, e.recoverDestinations)).toBeVisible()
  await closeNote(page)

  const region = page.getByRole('region', {name: l.discardLocal, exact: true})
  const discard = card(page, note.noteId)
    .locator('..')
    .getByRole('button', {name: l.discardLocal, exact: true})
  await discard.click()
  await expect(region).toContainText(l.confirmDiscardLocalRefused)
  await region
    .getByRole('button', {name: messages.note.recovery.cancel, exact: true})
    .click()
  await expect(discard).toBeFocused()
})

test('a cancelled deletion sign-in says that nothing was deleted', async ({
  page,
  noteApp,
}) => {
  expect(noteApp.ownerId).toBeTruthy()
  await page.goto('/en/settings/account?deleteVerification=cancelled')
  const dialog = page.getByRole('dialog')
  await expect(
    dialog.getByRole('alert').filter({
      hasText: messages.user.settings.dataActions.verificationCancelled,
    }),
  ).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).not.toBeVisible()
  await expect(page).toHaveURL(/\/en\/settings\/account$/)
})

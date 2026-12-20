import {randomUUID} from 'node:crypto'
import postgres from 'postgres'
import type {BrowserContext, Locator, Page} from '@playwright/test'
import {test, expect} from './fixtures'
import {createAuthorization} from '../../lib/notes/encryption/authorization'
import {
  generateRoot,
  generatePassphraseSalt,
  wrapRoot,
  importRoot,
  openRecovery,
  openNote,
  sealRecovery,
  sealNote,
} from '../../lib/notes/encryption/crypto'
import {prepareEncryptedWrite} from '../../lib/notes/encryption/sync'
import {
  recoveryEnvelopeBytes,
  recoveryRouteFromHeader,
  type RecoveryHeader,
} from '../../lib/notes/encryption/storage'
import {
  validateRecoveryPayload,
  type RecoveryPayload,
} from '../../lib/notes/encryption/recovery'
import type {SealedEnvelope} from '../../lib/notes/encryption/protocol'
import {PASSPHRASE_PROFILE} from '../../lib/notes/encryption/protocol'
import messages from '../../dictionaries/en.json' with {type: 'json'}
import vi from '../../dictionaries/vi.json' with {type: 'json'}

const v = messages.note.vault,
  e = messages.note.encryptedEditor

test('repeated unlock cannot invalidate an active editor or lose subsequent work', async ({
  page,
  context,
  noteApp,
}) => {
  const {phrase} = await enroll(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await context.setOffline(true)
  try {
    await body.fill('Before repeated unlock')
    await expect(
      page.getByRole('button', {name: e.local, exact: true}),
    ).toBeVisible()
    await body.fill('After repeated unlock must remain durable')
    await page.getByRole('button', {name: e.close, exact: true}).click()
    await expect(page.getByRole('dialog')).not.toBeVisible()
    await page.getByRole('button', {name: v.lock, exact: true}).click()
    // Reconnect before unlocking so the saved note card is listed again; the
    // checkpoint itself stays local until an editor reopens.
    await context.setOffline(false)
    await unlock(page, phrase)
    await page.locator('[data-note-id]').first().click()
    await expect(body).toContainText(
      'After repeated unlock must remain durable',
    )
  } finally {
    await context.setOffline(false)
  }
})

test('expired authentication pauses the exact sealed flight until the same owner explicitly resumes', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(90_000)
  const {phrase, root} = await enroll(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await body.fill('Work sealed before expired-session upload')
  await noteApp.signIn('primary', -60)
  const requests: string[] = []
  context.on('request', (request) => {
    if (
      request.method() === 'PUT' &&
      request.url().includes('/api/note-encryption/')
    )
      requests.push(request.postData()!)
  })
  await page.clock.install()
  const expired = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' &&
      response.url().includes('/api/note-encryption/'),
  )
  await page.getByRole('button', {name: e.save, exact: true}).click()
  expect((await expired).status()).toBe(401)
  await page.waitForTimeout(100)
  for (let attempt = 0; attempt < 6; attempt++) {
    await page.clock.runFor(11_000)
    await page.waitForTimeout(100)
  }
  expect(requests).toHaveLength(1)
  await expect(page.getByText(e.unauthenticated, {exact: true})).toBeVisible()
  const pair = await checkpointPair(page)
  const record = validateRecoveryPayload(
    await openRecovery(
      root,
      recoveryRouteFromHeader(pair.header),
      pair.envelope,
    ),
    recoveryRouteFromHeader(pair.header),
  )
  expect(record.authenticationRequired).toBe(true)
  expect(record.flight?.request).toBe(requests[0])
  await body.fill('Later edit while sign-in is required')
  await page.clock.runFor(3000)
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  await unlock(page, phrase)
  // The list request shares the expired session, so the grid shows its
  // failure state until the owner signs in again and retries the list.
  await expect(
    page
      .getByRole('alert')
      .filter({hasText: messages.note.encryption.listFailed}),
  ).toBeVisible()
  await noteApp.signIn('primary')
  await page
    .getByRole('button', {name: messages.note.encryption.retry, exact: true})
    .click()
  await page.locator('[data-note-id]').first().click()
  await expect(body).toContainText('Later edit while sign-in is required')
  await expect(page.getByText(e.unauthenticated, {exact: true})).toBeVisible()
  await noteApp.signIn('secondary')
  await page
    .getByRole('button', {name: e.resumeAfterSignIn, exact: true})
    .click()
  await page.clock.runFor(65_000)
  expect(requests).toHaveLength(1)
  await noteApp.signIn('primary')
  await page
    .getByRole('button', {name: e.resumeAfterSignIn, exact: true})
    .click()
  await expect.poll(() => requests.length).toBeGreaterThanOrEqual(2)
  expect(requests[1]).toBe(requests[0])
  await page.clock.runFor(11_000)
  await expect(
    page.getByRole('button', {name: e.synced, exact: true}),
  ).toBeVisible()
  await expect(body).toContainText('Later edit while sign-in is required')
})
async function enroll(page: Page, ownerId: string, origin?: string) {
  const raw = generateRoot(),
    setupId = randomUUID(),
    vaultId = randomUUID(),
    phrase = `Synthetic browser stress ${randomUUID()}`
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
  await page.goto(`${origin ?? ''}/en/collection/encrypted`)
  await expect(
    page.getByRole('button', {name: v.setup, exact: true}),
  ).toBeVisible()
  const result = await page.evaluate(
    async (body) => {
      const response = await fetch('/api/note-vault', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-note-encryption-protocol': '1',
        },
        body: JSON.stringify(body),
      })
      return response.json()
    },
    {
      setupId,
      vaultId,
      primaryWrapper,
      recoveryWrapper,
      authorizationVersion: 1,
      authorization,
    },
  )
  expect(result.status).toBe('success')
  await page.reload()
  await page.getByLabel(v.passphrase, {exact: true}).fill(phrase)
  await page.getByRole('button', {name: v.unlock, exact: true}).click()
  await page
    .getByRole('button', {name: messages.note.encryption.create, exact: true})
    .click()
  await expect(
    page.getByRole('textbox', {name: e.body, exact: true}),
  ).toBeEditable()
  return {phrase, root, vaultId}
}

type TestModeMarker = Pick<
  RecoveryHeader,
  'ownerId' | 'stableNoteId' | 'id'
> & {
  mode: 'encrypted'
  epoch: number
}

const encryptedAccountRows = (page: Page, ownerId: string) =>
  page.evaluate(async (ownerId) => {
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
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('etoN-encrypted-note-recovery')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      return Object.fromEntries(
        await Promise.all(
          stores.map(async (store) => {
            if (!database.objectStoreNames.contains(store)) return [store, 0]
            const rows = await new Promise<{ownerId?: string}[]>(
              (resolve, reject) => {
                const request = database
                  .transaction(store)
                  .objectStore(store)
                  .getAll()
                request.onsuccess = () => resolve(request.result)
                request.onerror = () => reject(request.error)
              },
            )
            return [store, rows.filter((row) => row.ownerId === ownerId).length]
          }),
        ),
      )
    } finally {
      database.close()
    }
  }, ownerId)

async function checkpointPair(
  page: Page,
  select?: {id: string} | {retainedFor: string},
) {
  return page.evaluate(async (select) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('etoN-encrypted-note-recovery')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      const tx = database.transaction(['headers', 'payloads', 'modes'])
      const read = <T>(store: string) =>
        new Promise<T[]>((resolve, reject) => {
          const request = tx.objectStore(store).getAll()
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => reject(request.error)
        })
      const [headers, payloads, modes] = await Promise.all([
        read<RecoveryHeader>('headers'),
        read<{id: string; envelope: SealedEnvelope}>('payloads'),
        read<TestModeMarker>('modes'),
      ])
      const header = headers
        .filter((h) => {
          if (!select) return h.status !== 'retained'
          if ('id' in select) return h.id === select.id
          return (
            h.status === 'retained' && h.stableNoteId === select.retainedFor
          )
        })
        .sort((a, b) => b.updatedAt - a.updatedAt)[0]
      return {
        header,
        envelope: payloads.find((p) => p.id === header.id)!.envelope,
        mode: modes.find(
          (m) =>
            m.ownerId === header.ownerId &&
            m.stableNoteId === header.stableNoteId,
        ),
      }
    } finally {
      database.close()
    }
  }, select)
}

async function installCheckpoints(
  page: Page,
  pairs: {header: RecoveryHeader; envelope: SealedEnvelope}[],
  clear = false,
  mode?: TestModeMarker,
) {
  await page.evaluate(
    async ({pairs, clear, mode}) => {
      const database = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open('etoN-encrypted-note-recovery')
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = database.transaction(
            ['headers', 'payloads', 'modes'],
            'readwrite',
          )
          if (mode) tx.objectStore('modes').put(mode)
          if (clear) {
            tx.objectStore('headers').clear()
            tx.objectStore('payloads').clear()
          }
          for (const {header, envelope} of pairs) {
            tx.objectStore('headers').put(header)
            tx.objectStore('payloads').put({
              id: header.id,
              ownerId: header.ownerId,
              envelope,
            })
          }
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error)
          tx.onabort = () => reject(tx.error)
        })
      } finally {
        database.close()
      }
    },
    {pairs, clear, mode},
  )
}

async function savedFixture(page: Page, ownerId: string) {
  const vault = await enroll(page, ownerId)
  await page
    .getByRole('textbox', {name: e.body, exact: true})
    .fill('Server baseline')
  await page.getByRole('button', {name: e.save, exact: true}).click()
  await expect(
    page.getByRole('button', {name: e.synced, exact: true}),
  ).toBeVisible()
  const pair = await checkpointPair(page)
  const record = validateRecoveryPayload(
    await openRecovery(
      vault.root,
      recoveryRouteFromHeader(pair.header),
      pair.envelope,
    ),
    recoveryRouteFromHeader(pair.header),
  )
  return {
    ...vault,
    pair,
    record,
    noteId: record.route.stableNoteId,
    vaultId: record.route.vaultId,
  }
}

async function unlock(page: Page, phrase: string) {
  await page.getByLabel(v.passphrase, {exact: true}).fill(phrase)
  await page.getByRole('button', {name: v.unlock, exact: true}).click()
}

async function remoteSave(
  page: Page,
  root: CryptoKey,
  record: RecoveryPayload,
  content: string,
) {
  const noteId = record.route.stableNoteId
  const payload = await sealNote(
    root,
    record.route.ownerId,
    {
      vaultId: record.route.vaultId,
      noteId,
      contentId: randomUUID(),
    },
    {title: null, content: `<p>${content}</p>`},
  )
  const response = await page.request.put(`/api/note-encryption/${noteId}`, {
    headers: {
      Origin: new URL(page.url()).origin,
      'x-note-encryption-protocol': '1',
    },
    data: prepareEncryptedWrite(payload, record.route.expectedRevision, null),
  })
  const result = await response.json()
  expect(result.status).toBe('success')
  return result.note
}

test('fresh remote edit stays local through lock and reconciles a newer server version', async ({
  page,
  context,
  noteApp,
}) => {
  const {root, phrase, noteId, record} = await savedFixture(
    page,
    noteApp.ownerId,
  )
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  // An existing server note on a profile with no checkpoint exercises the alias bug.
  await installCheckpoints(page, [], true)
  await page.goto(`/en/eton/${noteId}`)
  await unlock(page, phrase)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  // ProseMirror briefly renders editable before the note fetch resolves and
  // then locks again while loading, so wait for the loaded status first.
  await expect(
    page.getByRole('button', {name: e.synced, exact: true}),
  ).toBeVisible()
  await expect(body).toBeEditable()
  await body.fill('Unsent edit from fresh profile')
  await expect(
    page.getByRole('button', {name: e.local, exact: true}),
  ).toBeVisible()
  // The only vault lock is in the list header now, and it is hidden while the
  // full-page editor is open. Leave through history instead of the close
  // button: close now saves, while navigating away only flushes the local copy.
  await page.goBack()
  await expect(body).toHaveCount(0)
  // The history entry is a fresh document load, so the vault starts locked.
  await expect(page.getByLabel(v.passphrase, {exact: true})).toBeVisible()
  await unlock(page, phrase)
  await page.locator('[data-note-id]:visible').first().click()
  await expect(body).toHaveText('Unsent edit from fresh profile')
  await expect(
    page.getByRole('button', {name: e.local, exact: true}),
  ).toBeVisible()
  // Close once more while offline: the dirty copy must not upload, so the
  // newer server version below can still conflict with it.
  await context.setOffline(true)
  try {
    await page.getByRole('button', {name: e.close, exact: true}).click()
    await expect(page.getByRole('dialog')).not.toBeVisible()
  } finally {
    await context.setOffline(false)
  }
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  await remoteSave(page, root, record, 'New remote version')
  let writes = 0
  page.on('request', (request) => {
    if (
      request.method() === 'PUT' &&
      request.url().includes('/api/note-encryption/')
    )
      writes++
  })
  await unlock(page, phrase)
  await page.locator('[data-note-id]:visible').first().click()
  await expect(body).toHaveText('Unsent edit from fresh profile')
  await expect(
    page.getByRole('button', {name: e.keepMine, exact: true}),
  ).toBeVisible()
  await expect(
    page.getByRole('dialog').getByText('New remote version', {exact: true}),
  ).toBeVisible()
  await page.clock.install()
  await page.clock.runFor(65_000)
  expect(writes).toBe(0)
})

for (const changedRevision of [false, true]) {
  test(`legacy equal baseline preserves unsent work (remote changed: ${changedRevision})`, async ({
    page,
    noteApp,
  }) => {
    const {root, phrase, pair, record, noteId} = await savedFixture(
      page,
      noteApp.ownerId,
    )
    await page.getByRole('button', {name: e.close, exact: true}).click()
    await expect(page.getByRole('dialog')).not.toBeVisible()
    await page.getByRole('button', {name: v.lock, exact: true}).click()
    // The affected release serializes an unsent draft as its own baseline.
    delete (record as RecoveryPayload & {baselineVerified?: true})
      .baselineVerified
    record.draft.content = '<p>Legacy unsent content</p>'
    record.baseline = structuredClone(record.draft)
    record.route.generation++
    await installCheckpoints(page, [
      {
        header: {...pair.header, ...record.route, status: 'synced'},
        envelope: await sealRecovery(root, record.route, record),
      },
    ])
    if (changedRevision)
      await remoteSave(page, root, record, 'New authoritative content')
    await page.goto(`/en/eton/${noteId}`)
    await unlock(page, phrase)
    await expect(
      page.getByRole('textbox', {name: e.body, exact: true}),
    ).toHaveText('Legacy unsent content')
    await expect(
      page.getByRole('button', {name: e.keepMine, exact: true}),
    ).toBeVisible()
    await expect(
      page.getByText(
        changedRevision ? 'New authoritative content' : 'Server baseline',
        {exact: true},
      ),
    ).toBeVisible()
  })
}

test('legacy checkpoint stays local offline and reconciles before reconnect can save', async ({
  page,
  noteApp,
  context,
}) => {
  const {root, phrase, pair, record, noteId} = await savedFixture(
    page,
    noteApp.ownerId,
  )
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  delete record.baselineVerified
  record.draft.content = '<p>Uncertain legacy edit offline</p>'
  record.baseline = structuredClone(record.draft)
  record.route.generation++
  await installCheckpoints(page, [
    {
      header: {...pair.header, ...record.route},
      envelope: await sealRecovery(root, record.route, record),
    },
  ])
  await page.goto(`/en/eton/${noteId}`)
  await expect(page.getByLabel(v.passphrase, {exact: true})).toBeVisible()
  let writes = 0
  page.on('request', (request) => {
    if (
      request.method() === 'PUT' &&
      request.url().includes('/api/note-encryption/')
    )
      writes++
  })
  await page.clock.install()
  await context.setOffline(true)
  await unlock(page, phrase)
  await expect(
    page.getByRole('textbox', {name: e.body, exact: true}),
  ).toHaveText('Uncertain legacy edit offline')
  await expect(page.getByText(e.review_required, {exact: true})).toBeVisible()
  await page.clock.runFor(65_000)
  expect(writes).toBe(0)
  await context.setOffline(false)
  await expect(
    page.getByRole('button', {name: e.keepMine, exact: true}),
  ).toBeVisible()
  await expect(
    page.getByRole('textbox', {name: e.body, exact: true}),
  ).toHaveText('Uncertain legacy edit offline')
  await page.clock.runFor(65_000)
  expect(writes).toBe(0)
})

test('a failed comparison read can be retried in place', async ({
  page,
  noteApp,
}) => {
  const {root, phrase, pair, record, noteId} = await savedFixture(
    page,
    noteApp.ownerId,
  )
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  delete record.baselineVerified
  record.draft.content = '<p>Uncertain legacy edit</p>'
  record.baseline = structuredClone(record.draft)
  record.route.generation++
  await installCheckpoints(page, [
    {
      header: {...pair.header, ...record.route},
      envelope: await sealRecovery(root, record.route, record),
    },
  ])
  let readFails = true
  await page.route(`**/api/note-encryption/${noteId}`, (route) =>
    readFails && route.request().method() === 'GET'
      ? route.abort('failed')
      : route.continue(),
  )
  await unlock(page, phrase)
  await page.locator(`[data-note-id="${noteId}"]:visible`).first().click()
  const retry = page.getByRole('button', {
    name: messages.note.encryption.retry,
    exact: true,
  })
  await expect(page.getByText(e.review_required, {exact: true})).toBeVisible()
  readFails = false
  await retry.click()
  await expect(
    page.getByRole('button', {name: e.keepMine, exact: true}),
  ).toBeVisible()
  await expect(retry).toHaveCount(0)
})

test('recovery selection and working reopen reach beyond fifty headers', async ({
  page,
  noteApp,
}) => {
  const {root, phrase, pair, record, noteId} = await savedFixture(
    page,
    noteApp.ownerId,
  )
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  const ids = Array.from({length: 53}, () => randomUUID()).sort()
  const pairs = []
  for (let i = 0; i < ids.length; i++) {
    const copy = structuredClone(record)
    copy.route.recordId = ids[i]
    copy.draft.content = `<p>${i === 51 ? 'Selected retained version' : i === 52 ? 'Current working checkpoint' : `Retained ${i}`}</p>`
    pairs.push({
      header: {
        ...pair.header,
        ...copy.route,
        id: ids[i],
        versionId: ids[i],
        status: i === 52 ? ('local' as const) : ('retained' as const),
        updatedAt: Date.now() + i,
      },
      envelope: await sealRecovery(root, copy.route, copy),
    })
  }
  await installCheckpoints(page, pairs, true)
  await page.addInitScript(() => {
    let reads = 0
    const get = IDBObjectStore.prototype.get
    IDBObjectStore.prototype.get = function (
      ...args: Parameters<IDBObjectStore['get']>
    ) {
      if (this.name === 'payloads') reads++
      return get.apply(this, args)
    }
    ;(window as unknown as {payloadReads: () => number}).payloadReads = () =>
      reads
  })
  await page.goto('/en/collection/encrypted')
  await unlock(page, phrase)
  await expect(page.getByRole('button', {name: /Browser version/})).toHaveCount(
    50,
  )
  expect(
    await page.evaluate(() =>
      (window as unknown as {payloadReads: () => number}).payloadReads(),
    ),
  ).toBe(0)
  // Retained record 51 is on the list's first page, outside the old note lookup.
  await page
    .getByRole('button', {name: new RegExp('Browser version')})
    .nth(1)
    .click()
  await expect(
    page.getByRole('textbox', {name: e.body, exact: true}),
  ).toHaveText('Selected retained version')
  expect(
    await page.evaluate(() =>
      (window as unknown as {payloadReads: () => number}).payloadReads(),
    ),
  ).toBe(1)
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  const retained = await page.evaluate(async (id) => {
    const db = await new Promise<IDBDatabase>((resolve) => {
      const r = indexedDB.open('etoN-encrypted-note-recovery')
      r.onsuccess = () => resolve(r.result)
    })
    const row = await new Promise<unknown>((resolve) => {
      const r = db.transaction('payloads').objectStore('payloads').get(id)
      r.onsuccess = () => resolve(r.result)
    })
    db.close()
    return row
  }, ids[51])
  expect(retained).toMatchObject({envelope: pairs[51].envelope})
  // Merely inspecting history must leave the original working checkpoint current.
  await page.goto(`/en/eton/${noteId}`)
  await unlock(page, phrase)
  await expect(
    page.getByRole('textbox', {name: e.body, exact: true}),
  ).toHaveText('Current working checkpoint')
})

for (const corruption of [
  'missing',
  'owner',
  'vault',
  'note',
  'record',
  'authenticated route',
] as const) {
  test(`selected recovery fails safely for ${corruption}`, async ({
    page,
    noteApp,
  }) => {
    const {pair, phrase} = await savedFixture(page, noteApp.ownerId)
    await page.getByRole('button', {name: e.close, exact: true}).click()
    await expect(page.getByRole('dialog')).not.toBeVisible()
    await page.getByRole('button', {name: v.lock, exact: true}).click()
    await page.goto('/en/collection/encrypted')
    await unlock(page, phrase)
    const choice = page.getByRole('button', {name: /Browser version/}).first()
    await expect(choice).toBeVisible()
    // Change storage after the list render, then exercise its actual selection.
    const header = {...pair.header}
    if (corruption === 'owner') header.ownerId = randomUUID()
    if (corruption === 'vault') header.vaultId = randomUUID()
    if (corruption === 'note') header.stableNoteId = randomUUID()
    if (corruption === 'record') header.recordId = randomUUID()
    if (corruption === 'authenticated route') header.generation++
    await installCheckpoints(
      page,
      corruption === 'missing' ? [] : [{...pair, header}],
      true,
    )
    let writes = 0
    page.on('request', (request) => {
      if (
        request.method() === 'PUT' &&
        request.url().includes('/api/note-encryption/')
      )
        writes++
    })
    await choice.click()
    await expect(
      page.getByRole('alert').filter({hasText: e.recoveryFailure}),
    ).toBeVisible()
    await expect(
      page.getByRole('textbox', {name: e.body, exact: true}),
    ).not.toBeVisible()
    await expect(
      page.getByRole('button', {name: e.save, exact: true}),
    ).toBeDisabled()
    expect(writes).toBe(0)
    // Restoring the selected identity and retrying must open that record.
    await installCheckpoints(page, [pair], true)
    await page.getByRole('button', {name: e.retryOpen, exact: true}).click()
    await expect(
      page.getByRole('textbox', {name: e.body, exact: true}),
    ).toHaveText('Server baseline')
  })
}

for (const offline of [false, true]) {
  test(`dirty checkpoint without flight resumes autosave (offline reopen: ${offline})`, async ({
    page,
    noteApp,
    context,
  }) => {
    const {phrase, root, noteId} = await savedFixture(page, noteApp.ownerId)
    const body = page.getByRole('textbox', {name: e.body, exact: true})
    await body.fill('Checkpoint before first upload')
    await expect(
      page.getByRole('button', {name: e.local, exact: true}),
    ).toBeVisible()
    // Close now saves, but the offline save path short-circuits before any
    // upload, so the close completes at once and the dirty checkpoint stays a
    // browser copy. It must survive the close for the reopen below.
    await context.setOffline(true)
    try {
      await page.getByRole('button', {name: e.close, exact: true}).click()
      await expect(page.getByRole('dialog')).not.toBeVisible()
    } finally {
      await context.setOffline(false)
    }
    await page.getByRole('button', {name: v.lock, exact: true}).click()
    const before = await checkpointPair(page)
    const opened = validateRecoveryPayload(
      await openRecovery(
        root,
        recoveryRouteFromHeader(before.header),
        before.envelope,
      ),
      recoveryRouteFromHeader(before.header),
    )
    expect(opened.flight).toBeNull()
    let writes = 0
    const uploads: string[] = []
    let acknowledge!: () => void
    const gate = new Promise<void>((resolve) => {
      acknowledge = resolve
    })
    await page.route('**/api/note-encryption/*', async (route) => {
      if (route.request().method() !== 'PUT') return route.continue()
      writes++
      uploads.push(route.request().postData() ?? '')
      const response = await route.fetch()
      await gate
      await route.fulfill({response})
    })
    await page.clock.install()
    await unlock(page, phrase)
    // The synced card and its pending browser copy are both listed now; the
    // card opens the working copy so its dirty checkpoint can resume autosave.
    await page.locator(`[data-note-id="${noteId}"]`).click()
    await expect(body).toHaveText('Checkpoint before first upload')
    await expect(
      page.getByRole('button', {name: e.local, exact: true}),
    ).toBeVisible()
    // Go offline only once the editor is open again, so the 35 s of clock time
    // cannot turn the dirty checkpoint into an upload.
    if (offline) await context.setOffline(true)
    if (offline) {
      await page.clock.runFor(35_000)
      expect(writes).toBe(0)
      await context.setOffline(false)
    } else await page.clock.runFor(4000)
    // A reconnect can resume the same sealed flight from a freshly mounted
    // editor, so the exact request may be re-issued; it must never become a
    // new mutation.
    await expect.poll(() => writes).toBeGreaterThanOrEqual(1)
    await expect(
      page.getByRole('button', {name: e.syncing, exact: true}),
    ).toBeVisible()
    await expect(
      page.getByRole('button', {name: e.synced, exact: true}),
    ).not.toBeVisible()
    acknowledge()
    await expect(
      page.getByRole('button', {name: e.synced, exact: true}),
    ).toBeVisible()
    expect(new Set(uploads).size).toBe(1)
    expect(uploads.length).toBeGreaterThanOrEqual(1)
    const response = await page.request.get(`/api/note-encryption/${noteId}`)
    const remote = await response.json()
    expect(
      (
        await openNote(root, noteApp.ownerId, remote.note.encryptedPayload, {
          vaultId: opened.route.vaultId,
          noteId,
        })
      ).content,
    ).toBe('<p>Checkpoint before first upload</p>')
  })
}

test('clean reopen and read-only preview perform zero automatic writes', async ({
  page,
  noteApp,
}) => {
  const {phrase} = await savedFixture(page, noteApp.ownerId)
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  let writes = 0
  page.on('request', (request) => {
    if (
      request.method() === 'PUT' &&
      request.url().includes('/api/note-encryption/')
    )
      writes++
  })
  await page.clock.install()
  await unlock(page, phrase)
  await page.locator('[data-note-id]').first().click()
  await expect(
    page.getByRole('button', {name: e.synced, exact: true}),
  ).toBeVisible()
  await page.clock.runFor(65_000)
  expect(writes).toBe(0)
  await page.goto('/en/eton')
  await page
    .getByRole('button', {
      name: messages.note.accessibility.moreActions,
      exact: true,
    })
    .click()
  await page
    .getByRole('button', {name: messages.note.trash.move, exact: true})
    .click()
  await expect(page.locator('[data-note-id]')).toHaveCount(0)
  await page.goto('/en/collection/trash')
  await page
    .getByRole('button', {
      name: messages.note.trash.previewNamed.replace(
        '{title}',
        messages.note.encryption.lockedNote,
      ),
      exact: true,
    })
    .click()
  await unlock(page, phrase)
  await expect(
    page.getByRole('textbox', {name: e.body, exact: true}),
  ).toHaveAttribute('contenteditable', 'false')
  await page.clock.runFor(65_000)
  expect(writes).toBe(0)
})

for (const refusal of [
  'unavailable',
  'disabled',
  'invalid_input',
  'reload_required',
] as const) {
  test(`definitive ${refusal} stops retries across timers reconnect edits and reload`, async ({
    page,
    noteApp,
  }) => {
    const {root, phrase} = await enroll(page, noteApp.ownerId)
    const body = page.getByRole('textbox', {name: e.body, exact: true})
    await body.fill('Recoverable refused creation')
    let writes = 0
    await page.route('**/api/note-encryption/*', (route) => {
      if (route.request().method() !== 'PUT') return route.continue()
      writes++
      return route.fulfill({json: {status: refusal}})
    })
    await page.clock.install()
    await page.getByRole('button', {name: e.save, exact: true}).click()
    await expect(page.getByText(e[refusal], {exact: true})).toBeVisible()
    const pair = await checkpointPair(page)
    const opened = validateRecoveryPayload(
      await openRecovery(
        root,
        recoveryRouteFromHeader(pair.header),
        pair.envelope,
      ),
      recoveryRouteFromHeader(pair.header),
    )
    expect(opened.draft.content).toBe('<p>Recoverable refused creation</p>')
    expect(opened.refusal).toBe(refusal)
    expect(opened.flight).not.toBeNull()
    await page.clock.runFor(65_000)
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await body.fill('More local work after refusal')
    await page.clock.runFor(65_000)
    expect(writes).toBe(1)
    await expect(page.getByText(e[refusal], {exact: true})).toBeVisible()
    await page.getByRole('button', {name: e.close, exact: true}).click()
    await expect(page.getByRole('dialog')).not.toBeVisible()
    await page.getByRole('button', {name: v.lock, exact: true}).click()
    await page.reload()
    await unlock(page, phrase)
    await page
      .getByRole('button', {name: /Browser version/})
      .first()
      .click()
    await expect(body).toHaveText('More local work after refusal')
    // A reloaded client resends the flight once per open; others stay stopped.
    const sent = refusal === 'reload_required' ? 2 : 1
    await expect.poll(() => writes).toBe(sent)
    await expect(page.getByText(e[refusal], {exact: true})).toBeVisible()
    await page.clock.runFor(65_000)
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    expect(writes).toBe(sent)
  })
}

test('a reload_required refusal resends the exact flight after reload and syncs', async ({
  page,
  noteApp,
}) => {
  const {phrase} = await enroll(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await body.fill('Written by an outdated client')
  const writes: string[] = []
  await page.route('**/api/note-encryption/*', (route) => {
    if (route.request().method() !== 'PUT') return route.continue()
    writes.push(route.request().postData()!)
    return writes.length === 1
      ? route.fulfill({status: 426, json: {status: 'reload_required'}})
      : route.continue()
  })
  await page.getByRole('button', {name: e.save, exact: true}).click()
  await expect(page.getByText(e.reload_required, {exact: true})).toBeVisible()
  await page.getByRole('button', {name: e.reload, exact: true}).click()
  await unlock(page, phrase)
  await page
    .getByRole('button', {name: /Browser version/})
    .first()
    .click()
  await expect(
    page.getByRole('button', {name: e.synced, exact: true}),
  ).toBeVisible()
  await expect(body).toHaveText('Written by an outdated client')
  expect(writes).toHaveLength(2)
  expect(writes[1]).toBe(writes[0])
})

test('a note trashed elsewhere reopens normally once it is restored', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(90_000)
  const {root, noteId} = await savedFixture(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  const close = page.getByRole('button', {name: e.close, exact: true})
  const card = page.locator(`[data-note-id="${noteId}"]:visible`).first()
  const unavailable = page.getByText(e.unavailable, {exact: true})
  const synced = page.getByRole('button', {name: e.synced, exact: true})
  const stored = async () => {
    const pair = await checkpointPair(page)
    const route = recoveryRouteFromHeader(pair.header)
    return validateRecoveryPayload(
      await openRecovery(root, route, pair.envelope),
      route,
    )
  }
  let trashed = false
  await page.route('**/api/note-encryption/*', (route) =>
    trashed && route.request().method() === 'GET'
      ? route.fulfill({json: {status: 'unavailable'}})
      : route.continue(),
  )
  await close.click()
  await expect(body).toHaveCount(0)

  // A clean copy shows the refusal without storing it.
  trashed = true
  await card.click()
  await expect(unavailable).toBeVisible()
  await close.click()
  await expect(body).toHaveCount(0)
  expect((await stored()).refusal).toBeUndefined()

  // Recovery and discard still act on the refusal that was never stored.
  await card.click()
  await expect(unavailable).toBeVisible()
  await page.getByRole('button', {name: e.recoverNew, exact: true}).click()
  await page
    .getByRole('button', {name: e.recoverCreateAndSync, exact: true})
    .click()
  await expect(synced).toBeVisible()
  await expect(body).toHaveText('Server baseline')
  await close.click()
  await expect(body).toHaveCount(0)
  await card.click()
  await expect(unavailable).toBeVisible()
  await page.getByRole('button', {name: e.recoverDiscard, exact: true}).click()
  await page
    .getByRole('button', {name: e.recoverDiscardConfirm, exact: true})
    .click()
  await expect(body).toHaveCount(0)
  trashed = false
  await card.click()
  await expect(synced).toBeVisible()
  await expect(body).toHaveText('Server baseline')
  await close.click()
  await expect(body).toHaveCount(0)

  // Unsent work stores the refusal, which the restored note then clears.
  await card.click()
  await expect(synced).toBeVisible()
  await context.setOffline(true)
  try {
    await body.fill('Unsent before the note was trashed')
    await close.click()
    await expect(body).toHaveCount(0)
  } finally {
    await context.setOffline(false)
  }
  trashed = true
  await card.click()
  await expect(unavailable).toBeVisible()
  await close.click()
  await expect(body).toHaveCount(0)
  expect((await stored()).refusal).toBe('unavailable')
  trashed = false
  await card.click()
  await expect(body).toHaveText('Unsent before the note was trashed')
  await expect(synced).toBeVisible()
  expect((await stored()).refusal).toBeUndefined()
})

test('an oversized draft survives lock and unlock and syncs once shortened', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(120_000)
  const {phrase} = await enroll(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  let writes = 0
  page.on('request', (request) => {
    if (
      request.method() === 'PUT' &&
      request.url().includes('/api/note-encryption/')
    )
      writes++
  })
  // The editor caps text, so only markup-heavy input passes the HTML limit.
  await body.evaluate((element) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData(
      'text/html',
      '<p><strong><em><u><s>x</s></u></em></strong></p>'.repeat(6000),
    )
    element.dispatchEvent(
      new ClipboardEvent('paste', {
        clipboardData,
        bubbles: true,
        cancelable: true,
      }),
    )
  })
  await expect(page.getByText(e.content_limit, {exact: true})).toBeVisible()
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  await expect(
    page.getByText(messages.note.encryption.blocked, {exact: true}),
  ).not.toBeVisible()
  await unlock(page, phrase)
  await page.locator('[data-note-id]:visible').first().click()
  await expect(body.locator('p')).toHaveCount(6000)
  expect(writes).toBe(0)
  // Native editing over thousands of blocks is very slow; use editor commands.
  await body.press('ControlOrMeta+a')
  await body.press('Backspace')
  await expect(body).toBeEditable()
  await body.fill('Shortened to fit')
  await page.getByRole('button', {name: e.save, exact: true}).click()
  await expect(
    page.getByRole('button', {name: e.synced, exact: true}),
  ).toBeVisible()
})

test('encrypted edits inside the checkpoint debounce guard unload and links', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(90_000)
  const {noteId} = await savedFixture(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await page
    .getByRole('link', {name: messages.note.editor.fullPage, exact: true})
    .click()
  await expect(page).toHaveURL(new RegExp(`/full/eton/${noteId}`))
  await expect(
    page.getByRole('button', {name: e.synced, exact: true}),
  ).toBeVisible()
  await expect(body).toBeEditable()
  const unloadBlocked = () =>
    page.evaluate(() => {
      const event = new Event('beforeunload', {cancelable: true})
      window.dispatchEvent(event)
      return event.defaultPrevented
    })
  // Opening without editing is not unsaved work.
  expect(await unloadBlocked()).toBe(false)

  // Freeze the debounce so only the guards can make the edit durable.
  await page.clock.install()
  await page.clock.pauseAt(
    new Date(await page.evaluate(() => Date.now() + 500)),
  )
  await body.fill('Typed just before leaving')
  expect(await unloadBlocked()).toBe(true)
  // The guard itself persisted the edit.
  await expect.poll(unloadBlocked).toBe(false)

  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (
      ...args: Parameters<IDBObjectStore['put']>
    ) {
      if (this.name === 'payloads')
        throw new DOMException('Synthetic quota', 'QuotaExceededError')
      return original.apply(this, args)
    }
    ;(window as unknown as {restoreQuota: () => void}).restoreQuota = () => {
      IDBObjectStore.prototype.put = original
    }
  })
  const home = page.locator('header a[href="/en/eton"]:visible').first()
  await body.fill('Kept when storage fails')
  await home.click({force: true})
  await expect(
    page.getByRole('button', {name: e.error, exact: true}),
  ).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`/full/eton/${noteId}`))
  await page.evaluate(() => {
    ;(window as unknown as {restoreQuota: () => void}).restoreQuota()
  })
  await home.click({force: true})
  await page.clock.resume()
  await expect(page).toHaveURL(/\/en\/eton$/)

  await page.goBack()
  await expect(body).toContainText('Kept when storage fails')
  // The full page has no list header, so the editor carries the lock button.
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  await expect(body).toHaveCount(0)
  expect(await unloadBlocked()).toBe(false)
})

test('closed creation can stage refused encrypted work into a reviewed existing note', async ({
  page,
  noteApp,
}) => {
  test.skip(
    !process.env.NOTES_CLOSED_CREATION_ORIGIN,
    'Set NOTES_CLOSED_CREATION_ORIGIN to the local preview with creation disabled.',
  )
  test.setTimeout(90_000)
  const closedOrigin = process.env.NOTES_CLOSED_CREATION_ORIGIN!
  const enabledOrigin = process.env.NOTES_TEST_ORIGIN!
  await page.setViewportSize({width: 390, height: 844})
  const {root, phrase, vaultId} = await enroll(page, noteApp.ownerId)
  const targetId = randomUUID()
  const targetTitle = 'Destination' + 'X'.repeat(110)
  const targetPayload = await sealNote(
    root,
    noteApp.ownerId,
    {vaultId, noteId: targetId, contentId: randomUUID()},
    {
      title: `<p>${targetTitle}</p>`,
      content: '<p>Existing destination content</p>',
    },
  )
  const targetResponse = await page.request.put(
    `${enabledOrigin}/api/note-encryption/${targetId}`,
    {
      headers: {
        Origin: enabledOrigin,
        'x-note-encryption-protocol': '1',
      },
      data: prepareEncryptedWrite(targetPayload, null, null),
    },
  )
  const targetResult = await targetResponse.json()
  expect(targetResult.status).toBe('success')
  const targetRevision = targetResult.note.revision as string

  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await body.fill('Rich text refused creation')
  await body.press('ControlOrMeta+a')
  await body.press('ControlOrMeta+b')
  // Keep the new note uncreated on enabledOrigin so closedOrigin hits creation refusal.
  let preparedSource
  await page.context().setOffline(true)
  try {
    await page.getByRole('button', {name: e.close, exact: true}).click()
    await expect(page.getByRole('dialog')).not.toBeVisible()
    await page.getByRole('button', {name: v.lock, exact: true}).click()
    await expect(page.getByLabel(v.passphrase, {exact: true})).toBeVisible()
    preparedSource = await checkpointPair(page)
  } finally {
    await page.context().setOffline(false)
  }
  expect(preparedSource.header.noteId).toBeNull()
  expect(preparedSource.mode?.epoch).toBe(preparedSource.header.capturedEpoch)
  await page.goto(`${closedOrigin}/en/collection/encrypted`)
  await expect(
    page.getByRole('button', {name: v.unlock, exact: true}),
  ).toBeVisible()
  // The second preview represents a server flag change on the same device.
  // Restore the original sealed checkpoint together with its actual mode fence.
  await installCheckpoints(page, [preparedSource], false, preparedSource.mode)
  await page.reload()
  await unlock(page, phrase)
  await expect(
    page.getByRole('button', {
      name: messages.note.encryption.create,
      exact: true,
    }),
  ).toHaveCount(0)
  const writes: {url: string; body: string}[] = []
  page.on('request', (request) => {
    if (
      request.method() === 'PUT' &&
      request.url().includes('/api/note-encryption/')
    )
      writes.push({url: request.url(), body: request.postData() ?? ''})
  })
  await page
    .getByRole('button', {name: /Browser version/})
    .first()
    .click()
  await expect(page.getByText(e.disabled, {exact: true})).toBeVisible()
  expect(writes).toHaveLength(1)
  expect(new URL(writes[0].url).origin).toBe(closedOrigin)

  const source = await checkpointPair(page)
  const sourceRecord = validateRecoveryPayload(
    await openRecovery(
      root,
      recoveryRouteFromHeader(source.header),
      source.envelope,
    ),
    recoveryRouteFromHeader(source.header),
  )
  expect(sourceRecord.draft.content).toContain(
    '<strong>Rich text refused creation</strong>',
  )
  expect(sourceRecord.refusal).toBe('disabled')
  const sourceFlight = sourceRecord.flight!.request

  await page
    .getByRole('button', {name: 'Review recovery destinations', exact: true})
    .click()
  const destination = page.getByRole('button', {
    name: `Review: ${targetTitle}`,
    exact: true,
  })
  await expect(destination).toBeVisible()
  expect(
    await destination.evaluate(
      (button) => button.getBoundingClientRect().right,
    ),
  ).toBeLessThanOrEqual(390)
  await destination.click()
  const confirmation = page.getByRole('dialog', {
    name: e.recoverConfirm,
    exact: true,
  })
  await expect(confirmation).toContainText('Existing destination content')
  await confirmation.getByRole('button', {name: 'Cancel', exact: true}).click()
  await expect(confirmation).not.toBeVisible()
  expect(writes).toHaveLength(1)
  await destination.click()
  const secondConfirmation = page.getByRole('dialog', {
    name: e.recoverConfirm,
    exact: true,
  })
  await expect(secondConfirmation).toContainText('Existing destination content')
  // Another device saves after the user sees the preview. Staging must
  // reject that stale choice and show the new content before proceeding.
  const changedContent = '<p>Destination updated on another device</p>'
  const changedPayload = await sealNote(
    root,
    noteApp.ownerId,
    {vaultId, noteId: targetId, contentId: randomUUID()},
    {title: `<p>${targetTitle}</p>`, content: changedContent},
  )
  const changedResponse = await page.request.put(
    `${enabledOrigin}/api/note-encryption/${targetId}`,
    {
      headers: {Origin: enabledOrigin, 'x-note-encryption-protocol': '1'},
      data: prepareEncryptedWrite(changedPayload, targetRevision, null),
    },
  )
  const changed = await changedResponse.json()
  expect(changed.status).toBe('success')
  await secondConfirmation
    .getByRole('button', {name: e.recoverStage, exact: true})
    .click()
  await expect(page.getByText(e.recoverFailed, {exact: true})).toBeVisible()
  expect(writes).toHaveLength(1)
  await destination.click()
  await expect(secondConfirmation).toContainText(
    'Destination updated on another device',
  )
  await secondConfirmation
    .getByRole('button', {name: 'Stage copy for review', exact: true})
    .click()
  await expect(
    page.getByRole('heading', {name: e.review, exact: true}),
  ).toBeVisible()
  await expect(
    page.getByText('Destination updated on another device', {exact: true}),
  ).toBeVisible()
  await page.getByRole('button', {name: e.keepMine, exact: true}).waitFor()
  expect(writes).toHaveLength(1)

  const saveRequest = page.waitForRequest(
    (request) =>
      request.method() === 'PUT' &&
      request.url() === `${closedOrigin}/api/note-encryption/${targetId}`,
  )
  await page.getByRole('button', {name: e.keepMine, exact: true}).click()
  const saved = await saveRequest
  const savedWrite = JSON.parse(saved.postData()!)
  expect(savedWrite.operation).toBe('save')
  expect(savedWrite.expectedRevision).toBe(changed.note.revision)
  expect(savedWrite.mutationId).not.toBe(JSON.parse(sourceFlight).mutationId)
  await expect(
    page.getByRole('button', {name: e.synced, exact: true}),
  ).toBeVisible({timeout: 25_000})
  await expect.poll(() => writes.length).toBe(2)
  expect(new URL(writes[1].url).pathname).toBe(
    `/api/note-encryption/${targetId}`,
  )

  const preserved = await checkpointPair(page, {retainedFor: targetId})
  const preservedRoute = recoveryRouteFromHeader(preserved.header)
  const beforeReplace = validateRecoveryPayload(
    await openRecovery(root, preservedRoute, preserved.envelope),
    preservedRoute,
  )
  expect(beforeReplace.conflict?.content).toBe(changedContent)
  expect(beforeReplace.draft.content).toBe(sourceRecord.draft.content)
  const staged = await checkpointPair(page, {id: source.header.id})
  expect(staged.header).toEqual(source.header)
  expect(staged.envelope).toEqual(source.envelope)
  const savedResponse = await saved.response()
  expect(savedResponse).not.toBeNull()
  const savedResult = await savedResponse!.json()
  const decrypted = await openNote(
    root,
    noteApp.ownerId,
    savedResult.note.encryptedPayload,
    {vaultId, noteId: targetId},
  )
  expect(decrypted.content).toContain(
    '<strong>Rich text refused creation</strong>',
  )
})

test('enabled creation stages refused work as a distinct encrypted note', async ({
  page,
  noteApp,
}) => {
  const {root} = await enroll(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await body.fill('Separate encrypted recovery copy')
  await body.press('ControlOrMeta+a')
  await body.press('ControlOrMeta+b')
  const writes: {url: string; body: string}[] = []
  await page.route('**/api/note-encryption/*', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue()
    writes.push({
      url: route.request().url(),
      body: route.request().postData() ?? '',
    })
    if (writes.length === 1) return route.fulfill({json: {status: 'disabled'}})
    return route.continue()
  })
  await page.getByRole('button', {name: e.save, exact: true}).click()
  await expect(page.getByText(e.disabled, {exact: true})).toBeVisible()
  const source = await checkpointPair(page)
  const sourceRecord = validateRecoveryPayload(
    await openRecovery(
      root,
      recoveryRouteFromHeader(source.header),
      source.envelope,
    ),
    recoveryRouteFromHeader(source.header),
  )
  await page.getByRole('button', {name: e.recoverNew, exact: true}).click()
  // The editor dialog stays open under the nested confirmation dialog; both
  // contain the explanation, so select the confirmation by its own name.
  const confirmation = page.getByRole('dialog', {
    name: e.recoverNew,
    exact: true,
  })
  await expect(confirmation).toContainText(e.recoverNewExplanation)
  await confirmation
    .getByRole('button', {name: e.recoverCreateAndSync, exact: true})
    .click()
  await expect.poll(() => writes.length).toBeGreaterThanOrEqual(2)
  await expect(
    page.getByRole('button', {name: e.synced, exact: true}),
  ).toBeVisible({timeout: 25_000})
  expect(new URL(writes[1].url).pathname).not.toBe(
    new URL(writes[0].url).pathname,
  )
  const originalFlight = JSON.parse(sourceRecord.flight!.request)
  const recoveredWrite = JSON.parse(writes[1].body)
  expect(recoveredWrite.operation).toBe('create')
  expect(recoveredWrite.mutationId).not.toBe(originalFlight.mutationId)
  expect(recoveredWrite.payload.noteId).not.toBe(originalFlight.payload.noteId)
  const response = await page.request.get(
    `/api/note-encryption/${recoveredWrite.payload.noteId}`,
  )
  const result = await response.json()
  expect(result.status).toBe('success')
  const recovered = await openNote(
    root,
    noteApp.ownerId,
    result.note.encryptedPayload,
    {
      vaultId: sourceRecord.route.vaultId,
      noteId: recoveredWrite.payload.noteId,
    },
  )
  expect(recovered.content).toContain(
    '<strong>Separate encrypted recovery copy</strong>',
  )
  const retained = await checkpointPair(page, {id: source.header.id})
  expect(retained.header).toEqual(source.header)
  expect(retained.envelope).toEqual(source.envelope)
  expect(writes).toHaveLength(2)
})

test('closing a recovered new note at once uploads it once and keeps a synced copy', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(120_000)
  const {root, vaultId} = await enroll(page, noteApp.ownerId)
  const title = page.getByRole('textbox', {name: e.title, exact: true})
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await title.fill('Recovered immediate close')
  await body.fill('Recovered body closed at once')
  const writes: {url: string; body: string}[] = []
  await page.route('**/api/note-encryption/*', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue()
    writes.push({
      url: route.request().url(),
      body: route.request().postData() ?? '',
    })
    if (writes.length === 1) return route.fulfill({json: {status: 'disabled'}})
    return route.continue()
  })
  await page.getByRole('button', {name: e.save, exact: true}).click()
  await expect(page.getByText(e.disabled, {exact: true})).toBeVisible()
  await page.getByRole('button', {name: e.recoverNew, exact: true}).click()
  await page
    .getByRole('dialog', {name: e.recoverNew, exact: true})
    .getByRole('button', {name: e.recoverCreateAndSync, exact: true})
    .click()
  await expect(
    page.getByRole('heading', {name: e.recoverHeading, exact: true}),
  ).toHaveCount(0)
  await expect(title).toHaveAttribute('contenteditable', 'true')
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect.poll(() => writes.length).toBe(2)
  await expect(page.getByRole('dialog')).toHaveCount(0)
  expect(new URL(writes[1]!.url).pathname).not.toBe(
    new URL(writes[0]!.url).pathname,
  )
  const write = JSON.parse(writes[1]!.body)
  expect(write.operation).toBe('create')
  const response = await page.request.get(
    `/api/note-encryption/${write.payload.noteId}`,
  )
  const result = await response.json()
  expect(result.status).toBe('success')
  const saved = await openNote(
    root,
    noteApp.ownerId,
    result.note.encryptedPayload,
    {vaultId, noteId: write.payload.noteId},
  )
  expect(saved.title).toContain('Recovered immediate close')
  expect(saved.content).toContain('Recovered body closed at once')
  const pair = await checkpointPair(page)
  expect(pair.header.stableNoteId).toBe(write.payload.noteId)
  expect(pair.header.status).toBe('synced')
})

test('a failed immediate close of a recovered new note reports close_pending', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(120_000)
  await enroll(page, noteApp.ownerId)
  const title = page.getByRole('textbox', {name: e.title, exact: true})
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await title.fill('Recovered failed close')
  await body.fill('Recovered body whose close upload fails')
  const writes: string[] = []
  await page.route('**/api/note-encryption/*', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue()
    writes.push(route.request().url())
    if (writes.length === 1) return route.fulfill({json: {status: 'disabled'}})
    return route.fulfill({status: 503, json: {status: 'retryable_error'}})
  })
  await page.getByRole('button', {name: e.save, exact: true}).click()
  await expect(page.getByText(e.disabled, {exact: true})).toBeVisible()
  await page.getByRole('button', {name: e.recoverNew, exact: true}).click()
  await page
    .getByRole('dialog', {name: e.recoverNew, exact: true})
    .getByRole('button', {name: e.recoverCreateAndSync, exact: true})
    .click()
  await expect(
    page.getByRole('heading', {name: e.recoverHeading, exact: true}),
  ).toHaveCount(0)
  await expect(title).toHaveAttribute('contenteditable', 'true')
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByText(e.close_pending, {exact: true})).toBeVisible()
  expect(writes).toHaveLength(2)
  await expect(page.getByRole('dialog')).toBeVisible()
})

for (const exit of ['close', 'lock'] as const) {
  test(`a superseded editor can ${exit} without uploading or losing either version`, async ({
    page,
    context,
    noteApp,
  }) => {
    const {root, phrase, pair, record, noteId} = await savedFixture(
      page,
      noteApp.ownerId,
    )
    const body = page.getByRole('textbox', {name: e.body, exact: true})
    record.route.generation++
    record.draft.content = '<p>Other tab retained work</p>'
    await installCheckpoints(page, [
      {
        header: {
          ...pair.header,
          ...record.route,
          status: 'local',
          updatedAt: pair.header.updatedAt - 60_000,
        },
        envelope: await sealRecovery(root, record.route, record),
      },
    ])
    let uploads = 0
    page.on('request', (request) => {
      if (request.method() === 'PUT' && request.url().endsWith(`/${noteId}`))
        uploads++
    })
    await page.clock.install()
    for (let index = 0; index < 5; index++)
      await body.fill(`Current tab work ${index}`)
    await page.getByRole('button', {name: e.save, exact: true}).click()
    await expect(page.getByText(e.superseded, {exact: true})).toBeVisible()

    await body.fill('Latest superseded work')
    if (exit === 'lock') {
      await page.getByRole('button', {name: e.close, exact: true}).click()
      await expect(page.getByRole('dialog')).not.toBeVisible()
      await page.getByRole('button', {name: v.lock, exact: true}).click()
    } else {
      await page.getByRole('button', {name: e.close, exact: true}).click()
      await expect(body).toHaveCount(0)
      await page.getByRole('button', {name: v.lock, exact: true}).click()
    }
    await expect(
      page.getByRole('button', {name: v.unlock, exact: true}),
    ).toBeVisible()
    await page.clock.runFor(40_000)
    expect(uploads).toBe(0)

    const working = await checkpointPair(page, {id: pair.header.id})
    expect(working.header.generation).toBe(record.route.generation)
    const retained = await checkpointPair(page, {retainedFor: noteId})
    expect(retained.header.id).not.toBe(working.header.id)
    const browserVersions = page.getByRole('button', {
      name: /^Browser version/,
    })
    await unlock(page, phrase)
    // The list is already loaded, so the cards and their browser versions stay
    // mounted after going offline; count them first, then select one.
    await expect(browserVersions).toHaveCount(2)
    await context.setOffline(true)
    try {
      await browserVersions.nth(1).click()
      await expect(body).toHaveText('Other tab retained work')
      await page.getByRole('button', {name: e.close, exact: true}).click()
      await browserVersions.nth(0).click()
      await expect(body).toHaveText('Latest superseded work')
      await context.setOffline(false)
      await page.getByRole('button', {name: e.close, exact: true}).click()
      await expect(body).toHaveCount(0)
      await page.clock.runFor(40_000)
      expect(uploads).toBe(0)
      await expect(browserVersions).toHaveCount(2)
    } finally {
      await context.setOffline(false)
    }
  })
}

for (const refusal of ['conflict', 'unauthenticated', 'disabled'] as const) {
  test(`an editor superseded during an upload stays superseded after a ${refusal} answer`, async ({
    page,
    noteApp,
  }) => {
    const {root, record} = await savedFixture(page, noteApp.ownerId)
    const body = page.getByRole('textbox', {name: e.body, exact: true})
    if (refusal === 'conflict')
      await remoteSave(page, root, record, 'Saved from another device')
    let answered = false
    await page.route('**/api/note-encryption/*', async (route) => {
      if (route.request().method() !== 'PUT') return route.continue()
      const response = refusal === 'conflict' ? await route.fetch() : undefined
      // Another tab advances the working copy while this upload is out.
      const current = await checkpointPair(page)
      await installCheckpoints(page, [
        {
          header: {
            ...current.header,
            generation: current.header.generation + 5,
          },
          envelope: current.envelope,
        },
      ])
      answered = true
      await route.fulfill(
        response
          ? {response}
          : {
              status: refusal === 'unauthenticated' ? 401 : 200,
              json: {status: refusal},
            },
      )
    })
    await body.fill('Upload that loses the working copy')
    // Closing uploads, and must stay open when the answer needs attention.
    await page.getByRole('button', {name: e.close, exact: true}).click()
    await expect(page.getByText(e.superseded, {exact: true})).toBeVisible()
    expect(answered).toBe(true)
    await expect(
      page.getByRole('button', {name: e.close, exact: true}),
    ).toBeEnabled()
    await expect(page.getByRole('dialog')).toBeVisible()
    await expect(page.getByText(e.superseded, {exact: true})).toBeVisible()
    if (refusal === 'conflict')
      await expect(
        page.getByRole('button', {name: e.keepMine, exact: true}),
      ).toBeDisabled()
    await page.getByRole('button', {name: e.close, exact: true}).click()
    await expect(page.getByRole('dialog')).not.toBeVisible()
  })
}

for (const variant of ['synced', 'unsent', 'reload', 'viewed'] as const) {
  test(`reopening a retained version keeps its working copy (${variant})`, async ({
    page,
    context,
    noteApp,
  }) => {
    test.setTimeout(90_000)
    const {root, phrase, pair, record} = await savedFixture(
      page,
      noteApp.ownerId,
    )
    const body = page.getByRole('textbox', {name: e.body, exact: true})
    const keepMine = page.getByRole('button', {name: e.keepMine, exact: true})
    const synced = page.getByRole('button', {name: e.synced, exact: true})
    await page.getByRole('button', {name: e.close, exact: true}).click()
    await expect(page.getByRole('dialog')).not.toBeVisible()

    const retained = structuredClone(record)
    retained.route.recordId = randomUUID()
    retained.draft.content = '<p>Retained older text</p>'
    // An unverified baseline is what asks for an in-place reload.
    if (variant === 'reload') delete retained.baselineVerified
    const envelope = await sealRecovery(root, retained.route, retained)
    const header: RecoveryHeader = {
      ...pair.header,
      ...retained.route,
      id: retained.route.recordId,
      status: 'retained',
      versionId: retained.route.recordId,
      encodedBytes: recoveryEnvelopeBytes(envelope),
    }
    await installCheckpoints(page, [{header, envelope}], true)
    await page.reload()
    await unlock(page, phrase)
    const version = page.getByRole('button', {name: /^Browser version/})
    const remoteReads = '**/api/note-encryption/*'
    if (variant === 'reload')
      await page.route(remoteReads, (route) =>
        route.fulfill({status: 503, json: {status: 'retryable_error'}}),
      )
    await version.click()
    await expect(body).toHaveText('Retained older text')
    const lockAndUnlock = async () => {
      await fromAnotherTab(context, noteApp.ownerId, 'lock')
      await expect(body).toHaveCount(0)
      await unlock(page, phrase)
    }

    if (variant === 'viewed') {
      await expect(keepMine).toBeVisible()
      await lockAndUnlock()
      await expect(body).toHaveText('Retained older text')
      await expect(keepMine).toBeVisible()
      expect((await storedHeaders(page)).map((row) => row.id)).toEqual([
        header.id,
      ])
    } else if (variant === 'reload') {
      const review = page.getByText(e.review_required, {exact: true})
      await expect(review).toBeVisible()
      await expect(body).toBeEditable()
      await body.fill('Typed before reloading in place')
      await expect.poll(async () => (await storedHeaders(page)).length).toBe(2)
      await page.unroute(remoteReads)
      await page
        .getByRole('button', {
          name: messages.note.encryption.retry,
          exact: true,
        })
        .click()
      await expect(keepMine).toBeVisible()
      await expect(body).toHaveText('Typed before reloading in place')
    } else {
      await keepMine.click()
      await expect(synced).toBeVisible()
      // Refused uploads leave the newest text in the browser only.
      if (variant === 'unsent')
        await page.route(remoteReads, (route) =>
          route.request().method() === 'PUT'
            ? route.fulfill({status: 503, json: {status: 'retryable_error'}})
            : route.continue(),
        )
      await expect(body).toBeEditable()
      await body.fill('Newer work in the working copy')
      if (variant === 'synced') {
        await page.getByRole('button', {name: e.save, exact: true}).click()
        await expect(synced).toBeVisible()
      }
      await lockAndUnlock()
      await expect(body).toHaveText('Newer work in the working copy')
      await expect(keepMine).toHaveCount(0)
      if (variant === 'unsent') await page.unroute(remoteReads)
      await expect(synced).toBeVisible({timeout: 25_000})
      await expect(keepMine).toHaveCount(0)
    }

    const original = await checkpointPair(page, {id: header.id})
    expect(original.header).toEqual(header)
    expect(original.envelope).toEqual(envelope)

    if (variant === 'synced') {
      // Closing forgets the working copy: the version shows its own text.
      await page.getByRole('button', {name: e.close, exact: true}).click()
      await expect(page.getByRole('dialog')).not.toBeVisible()
      // Versions list newest first; the installed original is the oldest.
      await version.last().click()
      await expect(body).toHaveText('Retained older text')
    }
  })
}

for (const damage of ['discarded', 'unreadable'] as const) {
  test(`unlocking with a ${damage} working copy of a retained version`, async ({
    page,
    context,
    noteApp,
  }) => {
    test.setTimeout(90_000)
    const {root, phrase, pair, record} = await savedFixture(
      page,
      noteApp.ownerId,
    )
    const body = page.getByRole('textbox', {name: e.body, exact: true})
    const keepMine = page.getByRole('button', {name: e.keepMine, exact: true})
    const synced = page.getByRole('button', {name: e.synced, exact: true})
    await page.getByRole('button', {name: e.close, exact: true}).click()
    await expect(page.getByRole('dialog')).not.toBeVisible()
    const retained = structuredClone(record)
    retained.route.recordId = randomUUID()
    retained.draft.content = '<p>Retained older text</p>'
    const header: RecoveryHeader = {
      ...pair.header,
      ...retained.route,
      id: retained.route.recordId,
      status: 'retained',
      versionId: retained.route.recordId,
    }
    const envelope = await sealRecovery(root, retained.route, retained)
    header.encodedBytes = recoveryEnvelopeBytes(envelope)
    await installCheckpoints(page, [{header, envelope}], true)
    await page.reload()
    await unlock(page, phrase)
    await page.getByRole('button', {name: /^Browser version/}).click()
    await keepMine.click()
    await expect(synced).toBeVisible()
    await expect(body).toBeEditable()
    await body.fill('Newer work in the working copy')
    await page.getByRole('button', {name: e.save, exact: true}).click()
    await expect(synced).toBeVisible()
    const working = (await checkpointPair(page)).header.id
    expect(working).not.toBe(header.id)
    await fromAnotherTab(context, noteApp.ownerId, 'lock')
    await expect(body).toHaveCount(0)
    // Another tab removes the whole record, or leaves a header with no payload.
    await page.evaluate(
      async ({id, stores}) => {
        const database = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open('etoN-encrypted-note-recovery')
          request.onsuccess = () => resolve(request.result)
          request.onerror = () => reject(request.error)
        })
        await new Promise<void>((resolve, reject) => {
          const tx = database.transaction(stores, 'readwrite')
          for (const store of stores) tx.objectStore(store).delete(id)
          tx.oncomplete = () => resolve()
          tx.onerror = () => reject(tx.error)
        })
        database.close()
      },
      {
        id: working,
        stores: damage === 'discarded' ? ['headers', 'payloads'] : ['payloads'],
      },
    )
    await unlock(page, phrase)
    const failure = page.getByRole('alert').filter({hasText: e.recoveryFailure})
    if (damage === 'unreadable') {
      await expect(failure).toBeVisible()
      await expect(body).toHaveCount(0)
      return
    }
    await expect(body).toHaveText('Retained older text')
    await expect(failure).toHaveCount(0)
    // The stale id is gone: the next working copy is the one that survives.
    await keepMine.click()
    await expect(synced).toBeVisible()
    await expect(body).toBeEditable()
    await body.fill('Work after falling back')
    await page.getByRole('button', {name: e.save, exact: true}).click()
    await expect(synced).toBeVisible()
    await fromAnotherTab(context, noteApp.ownerId, 'lock')
    await expect(body).toHaveCount(0)
    await unlock(page, phrase)
    await expect(body).toHaveText('Work after falling back')
    expect((await checkpointPair(page, {id: header.id})).header).toEqual(header)
  })
}

test('an unavailable list merges one card per note and keeps retained work behind a browser version', async ({
  page,
  noteApp,
}) => {
  const {root, phrase, pair, record} = await savedFixture(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  // A retained header carries a fresh timestamp, so it outranks the working
  // record. The card must still open the working copy, and the retained header
  // must stay reachable as a browser version.
  const retainedId = randomUUID()
  const retainedRoute = {
    ...record.route,
    recordId: retainedId,
    generation: record.route.generation + 1,
    mutationId: null,
    flightDestination: null,
  }
  const retained = structuredClone(record)
  retained.route = retainedRoute
  retained.draft.content = '<p>Retained history behind a version button</p>'
  const envelope = await sealRecovery(root, retainedRoute, retained)
  await installCheckpoints(page, [
    {
      header: {
        ...pair.header,
        ...retainedRoute,
        id: retainedId,
        status: 'retained',
        versionId: retainedId,
        updatedAt: pair.header.updatedAt + 60_000,
        encodedBytes: recoveryEnvelopeBytes(envelope),
      },
      envelope,
    },
  ])
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  // Fail only the list read, so the collection renders from IndexedDB alone.
  await page.route('**/api/note-encryption*', (route) => {
    const url = new URL(route.request().url())
    return url.pathname === '/api/note-encryption' &&
      route.request().method() === 'GET'
      ? route.abort()
      : route.continue()
  })
  await page.reload()
  await unlock(page, phrase)
  await expect(
    page.getByText(messages.note.encryption.listFailed),
  ).toBeVisible()
  const cards = page.locator('[data-note-id]')
  await expect(cards).toHaveCount(1)
  // The card trigger shares the localVersion label, so exclude it here.
  const versions = page.locator(
    'button[aria-label^="Browser version"]:not([data-note-id])',
  )
  await expect(versions).toHaveCount(1)
  await cards.first().click()
  await expect(body).toHaveText('Server baseline')
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(body).toHaveCount(0)
  await versions.first().click()
  await expect(body).toHaveText('Retained history behind a version button')
})

test('an oversized title stays durable across lock and syncs after correction', async ({
  page,
  noteApp,
}) => {
  const {phrase, root, vaultId} = await enroll(page, noteApp.ownerId)
  const title = page.getByRole('textbox', {name: e.title, exact: true})
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await title.fill('&'.repeat(160))
  await body.fill('Body preserved through title correction')
  await expect(page.getByText(e.title_limit, {exact: true})).toBeVisible()
  await expect(
    page.getByRole('button', {name: e.save, exact: true}),
  ).toBeDisabled()
  const pair = await checkpointPair(page)
  const route = recoveryRouteFromHeader(pair.header)
  const draft = validateRecoveryPayload(
    await openRecovery(root, route, pair.envelope),
    route,
  ).draft
  expect(draft.title).toContain('&amp;'.repeat(160))
  await expect(
    sealNote(
      root,
      noteApp.ownerId,
      {
        vaultId,
        noteId: route.stableNoteId,
        contentId: randomUUID(),
      },
      draft,
    ),
  ).rejects.toThrow()

  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  await unlock(page, phrase)
  await page.locator('[data-note-id]').first().click()
  await expect(title).toHaveText('&'.repeat(160))
  await expect(body).toHaveText('Body preserved through title correction')
  await title.fill('Corrected title')
  await page.getByRole('button', {name: e.save, exact: true}).click()
  await expect(
    page.getByRole('button', {name: e.synced, exact: true}),
  ).toBeVisible()
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(
    page.getByRole('button', {name: 'Corrected title', exact: true}),
  ).toBeVisible()
})

test('immediate online close syncs a newly edited encrypted note', async ({
  page,
  noteApp,
}) => {
  const {root, vaultId} = await enroll(page, noteApp.ownerId)
  const title = page.getByRole('textbox', {name: e.title, exact: true})
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  // Freeze autosave so only the Close action can initiate the server write.
  await page.clock.install()
  const now = new Date(await page.evaluate(() => Date.now() + 500))
  await page.clock.pauseAt(now)
  await title.fill('Close while online')
  await body.fill('Latest edit immediately before close')
  const put = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' &&
      response.url().includes('/api/note-encryption/'),
  )
  await page
    .getByRole('button', {name: e.close, exact: true})
    .click({force: true})
  const response = await put
  const result = await response.json()
  expect(result.status).toBe('success')
  const saved = await openNote(
    root,
    noteApp.ownerId,
    result.note.encryptedPayload,
    {
      vaultId,
      noteId: result.note.id,
    },
  )
  expect(saved.content).toContain('Latest edit immediately before close')
  await page.clock.resume()
  await expect(title).toHaveCount(0)
  await expect(
    page.getByRole('button', {name: 'Close while online', exact: true}),
  ).toBeVisible()
})

test('a failed online close identifies the browser copy and reopens the exact pending flight', async ({
  page,
  noteApp,
}) => {
  await enroll(page, noteApp.ownerId)
  const writes: string[] = []
  await page.route('**/api/note-encryption/*', async (route) => {
    const request = route.request()
    if (request.method() !== 'PUT') return route.continue()
    writes.push(request.postData()!)
    if (writes.length === 1) return route.abort()
    await route.continue()
  })
  const close = page.getByRole('button', {name: e.close, exact: true})
  const title = page.getByRole('textbox', {name: e.title, exact: true})
  await title.fill('Retry a pending close')
  await close.click()
  await expect(page.getByText(e.close_pending, {exact: true})).toBeVisible()
  await expect(
    page.getByRole('button', {name: e.save, exact: true}),
  ).toBeEnabled()
  await close.click()
  await page.getByRole('button', {name: /^Browser version/}).click()
  await expect(title).toHaveText('Retry a pending close')
  await expect(
    page.getByRole('button', {name: e.synced, exact: true}),
  ).toBeVisible()
  expect(writes).toHaveLength(2)
  expect(writes[1]).toBe(writes[0])
})

test('close keeps sign-in recovery visible when the first upload needs authentication', async ({
  page,
  noteApp,
}) => {
  await enroll(page, noteApp.ownerId)
  await page.route('**/api/note-encryption/*', (route) =>
    route.request().method() === 'PUT'
      ? route.fulfill({status: 401, json: {status: 'unauthenticated'}})
      : route.continue(),
  )
  const title = page.getByRole('textbox', {name: e.title, exact: true})
  const close = page.getByRole('button', {name: e.close, exact: true})
  await title.fill('Paused on close')
  await close.click()
  await expect(title).toHaveText('Paused on close')
  await expect(
    page.getByRole('link', {name: e.signIn, exact: true}),
  ).toBeVisible()
  await close.click()
  await expect(
    page.getByRole('button', {name: /^Browser version/}),
  ).toBeVisible()
})

test('online close follows an outstanding flight with the latest edit', async ({
  page,
  noteApp,
}) => {
  const {root, vaultId} = await enroll(page, noteApp.ownerId)
  let releaseFirst!: () => void
  const firstFlight = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  let writes = 0
  await page.route('**/api/note-encryption/*', async (route) => {
    if (route.request().method() === 'PUT' && ++writes === 1) await firstFlight
    await route.continue()
  })
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  const close = page.getByRole('button', {name: e.close, exact: true})
  const firstUpload = page.waitForRequest(
    (request) =>
      request.method() === 'PUT' &&
      request.url().includes('/api/note-encryption/'),
  )
  try {
    await body.fill('First draft already in flight')
    await page.getByRole('button', {name: e.save, exact: true}).click()
    await firstUpload
    await body.fill('Later edit covered by close')
    await close.click()
    await expect(close).toBeDisabled()
  } finally {
    releaseFirst()
  }
  await expect(body).toHaveCount(0)
  expect(writes).toBe(2)
  const pair = await checkpointPair(page)
  expect(pair.header.status).toBe('synced')
  const noteId = pair.header.noteId!
  const response = await page.request.get(`/api/note-encryption/${noteId}`)
  const result = await response.json()
  const saved = await openNote(
    root,
    noteApp.ownerId,
    result.note.encryptedPayload,
    {
      vaultId,
      noteId,
    },
  )
  expect(saved.content).toContain('Later edit covered by close')
})

for (const resolution of ['mine', 'double remote', 'retry mine'] as const) {
  test(`reopen preserves conflict revision and resolves ${resolution}`, async ({
    page,
    noteApp,
  }) => {
    test.setTimeout(90_000)
    const {root, phrase} = await enroll(page, noteApp.ownerId)
    const body = page.getByRole('textbox', {name: e.body, exact: true})
    await body.fill('Initial baseline')
    const firstSaved = page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' &&
        response.url().includes('/api/note-encryption/'),
    )
    await page.getByRole('button', {name: e.save, exact: true}).click()
    const first = await (await firstSaved).json()
    await expect(
      page.getByRole('button', {name: e.synced, exact: true}),
    ).toBeVisible()
    const {
      id: noteId,
      encryptedPayload: {vaultId},
    } = first.note
    const remoteWrite = async (revision: string, content: string) => {
      const payload = await sealNote(
        root,
        noteApp.ownerId,
        {vaultId, noteId, contentId: randomUUID()},
        {title: null, content: `<p>${content}</p>`},
      )
      const response = await page.request.put(
        `/api/note-encryption/${noteId}`,
        {
          headers: {
            Origin: new URL(page.url()).origin,
            'Content-Type': 'application/json',
            'x-note-encryption-protocol': '1',
          },
          data: prepareEncryptedWrite(payload, revision, null),
        },
      )
      const result = await response.json()
      expect(result.status).toBe('success')
      return result.note.revision as string
    }
    const secondRevision = await remoteWrite(
      first.note.revision,
      'New version from another device',
    )
    await page.goto(`/en/eton/${noteId}`)
    const unlock = async () => {
      await page.getByLabel(v.passphrase, {exact: true}).fill(phrase)
      await page.getByRole('button', {name: v.unlock, exact: true}).click()
      await expect(body).toBeVisible()
    }
    await unlock()
    await expect(body).toContainText('New version from another device')
    await expect(body).toBeEditable()
    await body.fill('Local work must survive conflict review reload')
    await expect(
      page.getByRole('button', {name: e.local, exact: true}),
    ).toBeVisible()
    const thirdRevision = await remoteWrite(
      secondRevision,
      'Concurrent remote edit',
    )
    await page.reload()
    await unlock()
    await expect(
      page.getByRole('button', {name: e.keepMine, exact: true}),
    ).toBeVisible()
    await page.reload()
    await unlock()
    await expect(
      page.getByRole('button', {name: e.keepMine, exact: true}),
    ).toBeVisible()
    if (resolution === 'retry mine') {
      await page.evaluate(() => {
        const original = IDBObjectStore.prototype.put
        IDBObjectStore.prototype.put = function (
          ...args: Parameters<IDBObjectStore['put']>
        ) {
          if (this.name === 'headers' && args[0].status !== 'retained') {
            IDBObjectStore.prototype.put = original
            throw new DOMException('Synthetic quota', 'QuotaExceededError')
          }
          return original.apply(this, args)
        }
      })
    }
    if (resolution === 'double remote') {
      const before = await page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve) => {
          const request = indexedDB.open('etoN-encrypted-note-recovery')
          request.onsuccess = () => resolve(request.result)
        })
        const count = await new Promise<number>((resolve) => {
          const request = db
            .transaction('headers')
            .objectStore('headers')
            .count()
          request.onsuccess = () => resolve(request.result)
        })
        db.close()
        return count
      })
      await page
        .getByRole('button', {name: e.useRemote, exact: true})
        .evaluate((button) => {
          ;(button as HTMLButtonElement).click()
          ;(button as HTMLButtonElement).click()
        })
      await expect(
        page.getByRole('button', {name: e.useRemote, exact: true}),
      ).not.toBeVisible()
      await expect(body).toContainText('Concurrent remote edit')
      await expect(
        page.getByRole('button', {name: e.synced, exact: true}),
      ).toBeVisible()
      const pair = await checkpointPair(page)
      const opened = await openRecovery(
        root,
        recoveryRouteFromHeader(pair.header),
        pair.envelope,
      )
      const record = validateRecoveryPayload(
        opened,
        recoveryRouteFromHeader(pair.header),
      )
      expect(record.draft.content).toContain('Concurrent remote edit')
      expect(record.baseline?.content).toContain('Concurrent remote edit')
      // One retained original is added even when both events precede a React render.
      const after = await page.evaluate(async () => {
        const db = await new Promise<IDBDatabase>((resolve) => {
          const request = indexedDB.open('etoN-encrypted-note-recovery')
          request.onsuccess = () => resolve(request.result)
        })
        const count = await new Promise<number>((resolve) => {
          const request = db
            .transaction('headers')
            .objectStore('headers')
            .count()
          request.onsuccess = () => resolve(request.result)
        })
        db.close()
        return count
      })
      expect(after).toBe(before + 1)
      await page.getByRole('button', {name: e.close, exact: true}).click()
      await expect(page.getByRole('dialog')).not.toBeVisible()
      await page.goto('/en/collection/encrypted')
      await page.getByLabel(v.passphrase, {exact: true}).fill(phrase)
      await page.getByRole('button', {name: v.unlock, exact: true}).click()
      await page.getByRole('button', {name: v.lock, exact: true}).click()
      await expect(
        page.getByRole('button', {name: v.unlock, exact: true}),
      ).toBeVisible()
      return
    }
    const resolved = page.waitForRequest(
      (request) =>
        request.method() === 'PUT' &&
        request.url().includes('/api/note-encryption/'),
    )
    await page.getByRole('button', {name: e.keepMine, exact: true}).click()
    if (resolution === 'retry mine') {
      await expect(
        page.getByRole('alert').filter({hasText: e.failure}),
      ).toBeVisible()
      await expect(
        page.getByRole('button', {name: e.keepMine, exact: true}),
      ).not.toBeVisible()
      await expect(body).toContainText('Local work must survive')
      await page.getByRole('button', {name: e.retry, exact: true}).click()
    }
    expect((await resolved).postDataJSON().expectedRevision).toBe(thirdRevision)
    await expect(
      page.getByRole('button', {name: e.synced, exact: true}),
    ).toBeVisible({timeout: 25_000})
    await expect(body).toContainText('Local work must survive')
  })
}

test('lost acknowledgement preserves exact flight while later edits sync after retry', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(90_000)
  const {phrase, root} = await enroll(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await body.fill('First acknowledged only on server')
  let lost = false,
    dropped = false
  const requests: string[] = []
  await page.route('**/api/note-encryption/*', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue()
    requests.push(route.request().postData()!)
    if (!lost) {
      lost = true
      await route.fetch()
      await route.abort('failed')
      dropped = true
    } else await route.continue()
  })
  await page.getByRole('button', {name: e.save, exact: true}).click()
  await expect.poll(() => dropped).toBe(true)
  await expect(
    page.getByRole('button', {name: e.local, exact: true}),
  ).toBeVisible()
  await body.fill('Later edits must survive the old exact retry')
  await expect
    .poll(async () => {
      const pair = await checkpointPair(page)
      return validateRecoveryPayload(
        await openRecovery(
          root,
          recoveryRouteFromHeader(pair.header),
          pair.envelope,
        ),
        recoveryRouteFromHeader(pair.header),
      ).draft.content
    })
    .toBe('<p>Later edits must survive the old exact retry</p>')
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  await page.reload()
  await unlock(page, phrase)
  await page
    .getByRole('button', {name: /Browser version/})
    .first()
    .click()
  await expect.poll(() => requests.length).toBeGreaterThanOrEqual(2)
  expect(requests[1]).toBe(requests[0])
  await expect(
    page.getByRole('button', {name: e.synced, exact: true}),
  ).toBeVisible({timeout: 25_000})
  expect(requests.length).toBeGreaterThanOrEqual(3)
  await expect(body).toContainText('Later edits must survive')
})

test('quota failure refuses close and keeps preceding ciphertext checkpoint', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(90_000)
  await enroll(page, noteApp.ownerId)
  let abortPuts = true
  await page.route('**/api/note-encryption/*', (route) =>
    route.request().method() === 'PUT' && abortPuts
      ? route.abort('failed')
      : route.continue(),
  )
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await body.fill('Preceding durable checkpoint')
  await expect(
    page.getByRole('button', {name: e.local, exact: true}),
  ).toBeVisible()
  const before = await page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve) => {
      const r = indexedDB.open('etoN-encrypted-note-recovery')
      r.onsuccess = () => resolve(r.result)
    })
    const result = await new Promise<string>((resolve) => {
      const r = database
        .transaction('payloads')
        .objectStore('payloads')
        .getAll()
      r.onsuccess = () => resolve(JSON.stringify(r.result))
    })
    database.close()
    return result
  })
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (
      ...args: Parameters<IDBObjectStore['put']>
    ) {
      if (this.name === 'payloads')
        throw new DOMException('Synthetic quota', 'QuotaExceededError')
      return original.apply(this, args)
    }
    ;(window as unknown as {restoreQuota: () => void}).restoreQuota = () => {
      IDBObjectStore.prototype.put = original
    }
  })
  await body.fill('New edits exist only in this tab')
  await page.getByRole('button', {name: e.close, exact: true}).click()
  // The quota-failed edits cannot be sealed, so close is refused and the
  // editor stays open on its error status. Without the old footer lock there
  // is no way to lock past a broken checkpoint: the owner must restore
  // storage, sync, and only then close and lock.
  await expect(
    page.getByRole('button', {name: e.error, exact: true}),
  ).toBeVisible()
  await expect(page.getByRole('dialog')).toBeVisible()
  expect(before).not.toContain('Preceding durable checkpoint')
  await page.evaluate(() => {
    ;(window as unknown as {restoreQuota: () => void}).restoreQuota()
  })
  // Storage recovered: let the retry reach the server instead of aborting.
  abortPuts = false
  await page.getByRole('button', {name: e.save, exact: true}).click()
  await expect(
    page.getByRole('button', {name: e.synced, exact: true}),
  ).toBeVisible()
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  await expect(
    page.getByText(messages.note.encryption.blocked, {exact: true}),
  ).not.toBeVisible()
  await expect(
    page.getByRole('button', {name: v.unlock, exact: true}),
  ).toBeVisible()
})

test(
  'thirty seconds of delayed crypto keeps finite monotonic checkpoints',
  {tag: '@release'},
  async ({page, noteApp}) => {
    test.setTimeout(90_000)
    await enroll(page, noteApp.ownerId)
    // This test exercises crypto concurrency, not upload failure: uploads must
    // succeed so close can seal the final checkpoint.
    await page.evaluate(() => {
      const original = SubtleCrypto.prototype.encrypt
      let active = 0,
        max = 0
      SubtleCrypto.prototype.encrypt = async function (
        ...args: Parameters<SubtleCrypto['encrypt']>
      ) {
        active++
        max = Math.max(max, active)
        await new Promise((resolve) => setTimeout(resolve, 350))
        try {
          return await original.apply(this, args)
        } finally {
          active--
        }
      }
      ;(window as unknown as {encryptionMax: () => number}).encryptionMax =
        () => max
    })
    const body = page.getByRole('textbox', {name: e.body, exact: true})
    const start = Date.now()
    let generation = 0
    while (Date.now() - start < 30_000) {
      await body.fill(`Synthetic sustained generation ${++generation}`)
      await page.waitForTimeout(150)
    }
    // The last checkpoint either still waits for its upload (`local`) or the
    // 30s saveMaximum already flushed it and the upload finished (`synced`).
    // Which one paints depends on whether the editor was ready before the first
    // fill, so both prove the same thing: a durable checkpoint exists.
    await expect(
      page.getByRole('button', {
        name: new RegExp(`^(?:${e.local}|${e.synced})$`),
      }),
    ).toBeVisible({timeout: 10_000})
    expect(
      await page.evaluate(() =>
        (window as unknown as {encryptionMax: () => number}).encryptionMax(),
      ),
    ).toBeLessThanOrEqual(3)
    await page.getByRole('button', {name: e.close, exact: true}).click()
    await expect(page.getByRole('dialog')).not.toBeVisible()
    await page.getByRole('button', {name: v.lock, exact: true}).click()
    await expect(body).not.toBeVisible()
  },
)

async function storedHeaders(page: Page) {
  return page.evaluate(async () => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('etoN-encrypted-note-recovery')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    try {
      return await new Promise<RecoveryHeader[]>((resolve, reject) => {
        const request = database
          .transaction('headers')
          .objectStore('headers')
          .getAll()
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
      })
    } finally {
      database.close()
    }
  })
}

async function storedDraft(page: Page, root: CryptoKey, id: string) {
  const pair = await checkpointPair(page, {id})
  const route = recoveryRouteFromHeader(pair.header)
  return validateRecoveryPayload(
    await openRecovery(root, route, pair.envelope),
    route,
  )
}

/** Stalls every recovery write and delete until the returned call. */
async function holdRecoveryWrites(page: Page, ownerId: string) {
  await page.evaluate(
    (name) =>
      new Promise<void>((held) => {
        void navigator.locks.request(
          name,
          () =>
            new Promise<void>((release) => {
              ;(window as unknown as {release: () => void}).release = release
              held()
            }),
        )
      }),
    `eton-note-writes:${ownerId}`,
  )
  return () =>
    page.evaluate(() => (window as unknown as {release: () => void}).release())
}

/** fill('') can press Delete before the editor has seen the selection. */
async function erase(surface: Locator) {
  await surface.press('ControlOrMeta+a')
  await surface.press('Backspace')
}

/** Fails one IndexedDB operation on a store until the returned call. */
async function breakStore(
  page: Page,
  method: 'put' | 'delete',
  store: 'headers' | 'payloads',
) {
  await page.evaluate(
    ({method, store}) => {
      const proto = IDBObjectStore.prototype
      const original = proto[method] as (...args: unknown[]) => IDBRequest
      proto[method] = function (this: IDBObjectStore, ...args: unknown[]) {
        if (this.name === store)
          throw new DOMException('Synthetic quota', 'QuotaExceededError')
        return original.apply(this, args)
      } as never
      ;(window as unknown as {restore: () => void}).restore = () => {
        proto[method] = original as never
      }
    },
    {method, store},
  )
  return () =>
    page.evaluate(() => (window as unknown as {restore: () => void}).restore())
}

/** Sends the cross-tab message another tab of this account would send. */
async function fromAnotherTab(
  context: BrowserContext,
  ownerId: string,
  event: 'lock' | 'notes-trashed',
) {
  const other = await context.newPage()
  try {
    await other.goto('/en')
    await other.evaluate(
      ({ownerId, event}) => {
        const nonce = crypto.randomUUID()
        if (event === 'lock')
          localStorage.setItem(
            'eton-vault-lock',
            JSON.stringify([ownerId, nonce]),
          )
        else
          localStorage.setItem(
            'etoN-account-data-event',
            JSON.stringify({ownerId, type: event, nonce}),
          )
      },
      {ownerId, event},
    )
  } finally {
    await other.close()
  }
}

test('moving notes to Trash in another tab saves encrypted edits before reloading', async ({
  page,
  context,
  noteApp,
}) => {
  const {phrase} = await enroll(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  const dialogs: string[] = []
  // A reload over unsaved work raises the unload prompt. Leaving drops it.
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.type())
    void dialog.accept()
  })
  await page.evaluate(() => {
    ;(window as unknown as {stale: boolean}).stale = true
  })
  // Freeze the debounce so only the handler can make the edit durable.
  await page.clock.install()
  await page.clock.pauseAt(
    new Date(await page.evaluate(() => Date.now() + 500)),
  )
  await body.fill('Typed before the other tab moved notes to Trash')
  await fromAnotherTab(context, noteApp.ownerId, 'notes-trashed')
  await page.waitForFunction(
    () => !(window as unknown as {stale?: boolean}).stale,
    undefined,
    {polling: 100},
  )
  await page.clock.resume()
  expect(dialogs).toEqual([])
  await unlock(page, phrase)
  await page.locator('[data-note-id]:visible').first().click()
  await expect(body).toHaveText(
    'Typed before the other tab moved notes to Trash',
  )
})

test('moving notes to Trash in another tab does not reload over a blocked lock', async ({
  page,
  context,
  noteApp,
}) => {
  const {phrase} = await enroll(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  const dialogs: string[] = []
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.type())
    void dialog.accept()
  })
  await page.evaluate(() => {
    ;(window as unknown as {stale: boolean}).stale = true
  })
  const restore = await breakStore(page, 'put', 'payloads')
  await body.fill('Kept in memory while storage fails')
  await fromAnotherTab(context, noteApp.ownerId, 'notes-trashed')
  await expect(
    page.getByText(messages.note.encryption.blocked, {exact: true}),
  ).toBeVisible()
  await page.waitForTimeout(500)
  expect(dialogs).toEqual([])
  expect(
    await page.evaluate(() => (window as unknown as {stale?: boolean}).stale),
  ).toBe(true)
  await restore()
  await page
    .getByRole('button', {name: messages.note.encryption.retry, exact: true})
    .click()
  // No reload happened, so the workspace reopens the note it still selects.
  await unlock(page, phrase)
  await expect(body).toHaveText('Kept in memory while storage fails')
})

test('emptying a new draft removes its stored copy and typing stores it again', async ({
  page,
  context,
  noteApp,
}) => {
  const {root, phrase} = await enroll(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  const local = page.getByRole('button', {name: e.local, exact: true})
  const ids = async () => (await storedHeaders(page)).map((row) => row.id)
  await context.setOffline(true)
  try {
    await body.fill('Deleted before it ever synced')
    await expect(local).toBeVisible()
    const [recordId] = await ids()
    await erase(body)
    await expect.poll(ids).toEqual([])
    await expect(local).toBeVisible()

    await body.fill('Typed again in the same editor')
    await expect.poll(ids).toEqual([recordId])
    await expect(local).toBeVisible()

    // Text typed while the delete waits must still end up stored.
    const release = await holdRecoveryWrites(page, noteApp.ownerId)
    await erase(body)
    await page.waitForFunction(async () =>
      Boolean((await navigator.locks.query()).pending?.length),
    )
    await body.fill('Typed while the delete was running')
    await release()
    await expect(local).toBeVisible()
    await expect.poll(ids).toEqual([recordId])
    await expect
      .poll(async () => (await storedDraft(page, root, recordId)).draft.content)
      .toBe('<p>Typed while the delete was running</p>')

    // A delete that fails leaves the draft unsaved and the editor open.
    const restore = await breakStore(page, 'delete', 'headers')
    await erase(body)
    await expect(
      page.getByRole('button', {name: e.error, exact: true}),
    ).toBeVisible()
    await page.getByRole('button', {name: e.close, exact: true}).click()
    await expect(page.getByRole('dialog')).toBeVisible()
    expect(await ids()).toEqual([recordId])
    await restore()
    await page.getByRole('button', {name: e.close, exact: true}).click()
    await expect(page.getByRole('dialog')).not.toBeVisible()
    expect(await ids()).toEqual([])
  } finally {
    await context.setOffline(false)
  }
  await page.reload()
  await unlock(page, phrase)
  await expect(
    page.getByRole('heading', {
      name: messages.note.encryption.noneTitle,
      exact: true,
    }),
  ).toBeVisible()
})

test('emptying a new draft never deletes a copy another tab advanced', async ({
  page,
  context,
  noteApp,
}) => {
  await enroll(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await context.setOffline(true)
  try {
    await body.fill('Shared new draft')
    await expect(
      page.getByRole('button', {name: e.local, exact: true}),
    ).toBeVisible()
    const pair = await checkpointPair(page)
    const advanced = pair.header.generation + 5
    await installCheckpoints(page, [
      {
        header: {...pair.header, generation: advanced},
        envelope: pair.envelope,
      },
    ])
    await erase(body)
    await expect(page.getByText(e.superseded, {exact: true})).toBeVisible()
    await body.fill('Kept apart from the other tab')
    await expect.poll(async () => (await storedHeaders(page)).length).toBe(2)
    // Emptying again removes only this editor's own copy.
    await erase(body)
    await expect.poll(async () => (await storedHeaders(page)).length).toBe(1)
    await page.getByRole('button', {name: e.close, exact: true}).click()
    await expect(page.getByRole('dialog')).not.toBeVisible()
    expect(await storedHeaders(page)).toEqual([
      {...pair.header, generation: advanced},
    ])
  } finally {
    await context.setOffline(false)
  }
})

test('a superseded editor keeps saving after another tab discards its retained copy', async ({
  page,
  noteApp,
}) => {
  const {root, pair, record, noteId} = await savedFixture(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  record.route.generation++
  await installCheckpoints(page, [
    {
      header: {...pair.header, ...record.route},
      envelope: await sealRecovery(root, record.route, record),
    },
  ])
  const retained = async () =>
    (await storedHeaders(page)).filter(
      (row) => row.status === 'retained' && row.stableNoteId === noteId,
    )
  await body.fill('Superseded work')
  await expect(page.getByText(e.superseded, {exact: true})).toBeVisible()
  await expect.poll(async () => (await retained()).length).toBe(1)
  const [first] = await retained()
  await page.evaluate(async (id) => {
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('etoN-encrypted-note-recovery')
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    })
    await new Promise<void>((resolve, reject) => {
      const tx = database.transaction(['headers', 'payloads'], 'readwrite')
      tx.objectStore('headers').delete(id)
      tx.objectStore('payloads').delete(id)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
    })
    database.close()
  }, first.id)

  await body.fill('Typed after the retained copy was discarded')
  await expect.poll(async () => (await retained()).length).toBe(1)
  const [second] = await retained()
  expect(second.id).not.toBe(first.id)
  expect(second.versionId).toBe(second.id)
  expect((await storedDraft(page, root, second.id)).draft.content).toBe(
    '<p>Typed after the retained copy was discarded</p>',
  )
  await expect(page.getByText(e.superseded, {exact: true})).toBeVisible()
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
})

for (const flushFails of [false, true]) {
  test(`an upload conflict locks the surface before recording it (record fails: ${flushFails})`, async ({
    page,
    noteApp,
  }) => {
    const {root, record} = await savedFixture(page, noteApp.ownerId)
    const body = page.getByRole('textbox', {name: e.body, exact: true})
    const keepMine = page.getByRole('button', {name: e.keepMine, exact: true})
    await remoteSave(page, root, record, 'Saved from another device')
    let release: (() => Promise<void>) | undefined
    await page.route('**/api/note-encryption/*', async (route) => {
      if (route.request().method() !== 'PUT') return route.continue()
      const response = await route.fetch()
      // Stall or break the write that records the conflict.
      if (flushFails) await breakStore(page, 'put', 'payloads')
      else release = await holdRecoveryWrites(page, noteApp.ownerId)
      await route.fulfill({response})
    })
    await body.fill('Local work at the moment of the conflict')
    await page.getByRole('button', {name: e.save, exact: true}).click()
    await expect(keepMine).toBeVisible()
    await expect(body).not.toBeEditable()
    await expect(body).toHaveText('Local work at the moment of the conflict')
    if (flushFails) {
      await expect(
        page.getByRole('alert').filter({hasText: e.failure}),
      ).toBeVisible()
      await expect(keepMine).toBeEnabled()
      return
    }
    await expect(keepMine).toBeDisabled()
    await release!()
    await expect(page.getByText(e.conflict, {exact: true})).toBeVisible()
    await expect(keepMine).toBeEnabled()
    const stored = await storedDraft(page, root, record.route.recordId)
    expect(stored.conflict?.content).toBe('<p>Saved from another device</p>')
    expect(stored.draft.content).toBe(
      '<p>Local work at the moment of the conflict</p>',
    )
  })
}

/** Attributes and text of every tree, including cached hidden routes. */
const documentHtml = (page: Page) =>
  page.evaluate(() => {
    const copy = document.documentElement.cloneNode(true) as HTMLElement
    for (const node of copy.querySelectorAll('script')) node.remove()
    return (
      copy.innerHTML +
      [...document.querySelectorAll('input, textarea')]
        .map((input) => (input as HTMLInputElement).value)
        .join('\n')
    )
  })
const headerNotes = (page: Page) =>
  page.locator('header a[href="/en/eton"]:visible').first()
const encryptedLink = (page: Page) =>
  page.locator('a[href="/en/collection/encrypted"]:visible').first()

test('locking clears decrypted text from cached hidden routes', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(120_000)
  const {phrase} = await enroll(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  const title = page.getByRole('textbox', {name: e.title, exact: true})
  const secretTitle = 'Hidden tree secret heading'
  const secretBody = 'Hidden tree secret preview'
  const save = async () => {
    await page.getByRole('button', {name: e.save, exact: true}).click()
    await expect(
      page.getByRole('button', {name: e.synced, exact: true}),
    ).toBeVisible()
    await page.getByRole('button', {name: e.close, exact: true}).click()
    await expect(page.getByRole('dialog')).not.toBeVisible()
  }
  await title.fill(secretTitle)
  await save()
  // A blank title makes the list decrypt and preview the body.
  await page
    .getByRole('button', {name: messages.note.encryption.create, exact: true})
    .click()
  await expect(body).toBeEditable()
  await body.fill(secretBody)
  await save()
  const shown = async () => {
    const html = await documentHtml(page)
    return [secretTitle, secretBody].filter((text) => html.includes(text))
  }
  const card = (name: string) =>
    page.getByRole('button', {name, exact: true}).filter({visible: true})
  await expect(card(secretTitle)).toBeVisible()
  await expect(page.getByText(secretBody).filter({visible: true})).toBeVisible()

  // Encrypted list hidden behind the ordinary collection.
  await headerNotes(page).click()
  await expect(page).toHaveURL(/\/en\/eton$/)
  await expect(
    page.getByText(secretTitle).filter({visible: true}),
  ).toBeVisible()
  await encryptedLink(page).click()
  await expect(card(secretTitle)).toBeVisible()
  await expect(page.getByText(secretBody).filter({visible: true})).toBeVisible()
  await headerNotes(page).click()
  await expect(page).toHaveURL(/\/en\/eton$/)
  await expect(page.locator('#encrypted-collection-heading')).toBeAttached()
  await fromAnotherTab(context, noteApp.ownerId, 'lock')
  await expect.poll(shown).toEqual([])

  // Both collections repopulate once unlocked again.
  await encryptedLink(page).click()
  await unlock(page, phrase)
  await expect(card(secretTitle)).toBeVisible()
  await headerNotes(page).click()
  await expect(
    page.getByText(secretTitle).filter({visible: true}),
  ).toBeVisible()

  // Ordinary collection hidden behind the encrypted one, locked from there.
  await encryptedLink(page).click()
  await expect(card(secretTitle)).toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  await expect(
    page.getByRole('button', {name: v.unlock, exact: true}),
  ).toBeVisible()
  await expect.poll(shown).toEqual([])

  // Full-page editor hidden behind the collection.
  await unlock(page, phrase)
  await card(secretTitle).click()
  await page
    .getByRole('link', {name: messages.note.editor.fullPage, exact: true})
    .click()
  await expect(page).toHaveURL(/\/en\/full\/eton\//)
  await expect(title.filter({visible: true})).toHaveText(secretTitle)
  await headerNotes(page).click()
  await expect(page).toHaveURL(/\/en\/eton$/)
  await fromAnotherTab(context, noteApp.ownerId, 'lock')
  await expect.poll(shown).toEqual([])
  await page.goBack()
  await unlock(page, phrase)
  await expect(title.filter({visible: true})).toHaveText(secretTitle)
})

test('leaving the encrypted screen clears typed and generated secrets from the hidden tree', async ({
  page,
  noteApp,
}) => {
  expect(noteApp.ownerId).toBeTruthy()
  await page.goto('/en/collection/encrypted')
  await page.getByRole('button', {name: v.setup, exact: true}).click()
  const phrase = await page.locator('p.font-mono').first().innerText()
  await page.getByRole('button', {name: v.reveal, exact: true}).click()
  const kit = await page.locator('p.font-mono').nth(1).innerText()
  const shown = async () => {
    const html = await documentHtml(page)
    return [phrase, kit].filter((secret) => html.includes(secret))
  }
  expect(await shown()).toEqual([phrase, kit])
  await headerNotes(page).click()
  await expect(page).toHaveURL(/\/en\/eton$/)
  await expect.poll(shown).toEqual([])
})

test('a hidden full-page editor keeps no conflict text after locking', async ({
  page,
  context,
  noteApp,
}) => {
  const {root, record} = await savedFixture(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await page
    .getByRole('link', {name: messages.note.editor.fullPage, exact: true})
    .click()
  await expect(page).toHaveURL(/\/en\/full\/eton\//)
  await expect(body).toBeEditable()
  await remoteSave(page, root, record, 'Conflicting remote secret')
  await body.fill('Conflicting local secret')
  await page.getByRole('button', {name: e.save, exact: true}).click()
  await expect(
    page.getByRole('button', {name: e.keepMine, exact: true}),
  ).toBeVisible()
  const shown = async () => {
    const html = await documentHtml(page)
    return ['Conflicting remote secret', 'Conflicting local secret'].filter(
      (text) => html.includes(text),
    )
  }
  // Settings keeps the editor route mounted; the collection link does not.
  const leave = async () => {
    await page
      .getByRole('button', {name: 'Open user menu', exact: true})
      .click()
    await page
      .getByRole('link', {name: /settings|account/i})
      .first()
      .click()
    await expect(page).toHaveURL(/\/en\/settings/)
    await expect(
      page.locator('[id^="encrypted-editor-"]').first(),
    ).toBeAttached()
  }
  // Returning while unlocked shows both versions again.
  await leave()
  await page.goBack()
  await expect(body).toHaveText('Conflicting local secret')
  await expect.poll(shown).toHaveLength(2)

  await leave()
  await fromAnotherTab(context, noteApp.ownerId, 'lock')
  await expect.poll(shown).toEqual([])
})

test('a clean note closes and locks while storage refuses its browser copy', async ({
  page,
  context,
  noteApp,
}) => {
  const {phrase} = await savedFixture(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  await installCheckpoints(page, [], true)
  await breakStore(page, 'put', 'payloads')
  await unlock(page, phrase)
  const card = page.locator('[data-note-id]').first()
  await card.click()
  await expect(body).toHaveText('Server baseline')
  await expect(body).toBeEditable()
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await card.click()
  await expect(body).toHaveText('Server baseline')
  await fromAnotherTab(context, noteApp.ownerId, 'lock')
  await expect(
    page.getByRole('button', {name: v.unlock, exact: true}),
  ).toBeVisible()
  await expect(
    page.getByText(messages.note.encryption.blocked, {exact: true}),
  ).not.toBeVisible()
  await expect(body).toHaveCount(0)
})

for (const stalled of ['vault', 'list', 'note'] as const) {
  test(`a ${stalled} read that never answers gives way to the browser copy`, async ({
    page,
    noteApp,
  }) => {
    const {phrase} = await savedFixture(page, noteApp.ownerId)
    // Shorten only the read deadline, so the test need not wait it out.
    await page.addInitScript(() => {
      const timeout = AbortSignal.timeout.bind(AbortSignal)
      AbortSignal.timeout = (ms) => timeout(ms === 15_000 ? 750 : ms)
    })
    const stall = () =>
      page.route(
        (url) =>
          stalled === 'vault'
            ? url.pathname === '/api/note-vault'
            : stalled === 'list'
              ? url.pathname === '/api/note-encryption'
              : url.pathname.startsWith('/api/note-encryption/'),
        () => {},
      )
    if (stalled !== 'note') await stall()
    await page.goto('/en/collection/encrypted')
    await unlock(page, phrase)
    if (stalled === 'list')
      await expect(
        page.getByText(messages.note.encryption.listFailed),
      ).toBeVisible()
    const card = page.locator('[data-note-id]').first()
    await expect(card).toBeVisible()
    // Stalled only now, so that it is the editor's own read that hangs.
    if (stalled === 'note') await stall()
    await card.click()
    await expect(
      page.getByRole('textbox', {name: e.body, exact: true}),
    ).toHaveText('Server baseline')
  })
}

test('an unavailable list opens the unsynced copy ahead of a newer synced one', async ({
  page,
  noteApp,
}) => {
  const {root, phrase, pair, record} = await savedFixture(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  const id = randomUUID()
  const unsynced = structuredClone(record)
  unsynced.route = {
    ...record.route,
    recordId: id,
    mutationId: null,
    flightDestination: null,
  }
  unsynced.draft.content = '<p>Unsent work from another window</p>'
  const envelope = await sealRecovery(root, unsynced.route, unsynced)
  await installCheckpoints(page, [
    {
      header: {
        ...pair.header,
        ...unsynced.route,
        id,
        status: 'local',
        versionId: id,
        updatedAt: pair.header.updatedAt - 60_000,
        encodedBytes: recoveryEnvelopeBytes(envelope),
      },
      envelope,
    },
  ])
  await page.route(
    (url) => url.pathname === '/api/note-encryption',
    (route) => route.abort(),
  )
  await page.reload()
  await unlock(page, phrase)
  await expect(
    page.getByText(messages.note.encryption.listFailed),
  ).toBeVisible()
  await page.locator('[data-note-id]').first().click()
  await expect(body).toHaveText('Unsent work from another window')
})

test('the preview of an untitled encrypted note is bounded', async ({
  page,
  noteApp,
}) => {
  await enroll(page, noteApp.ownerId)
  await page
    .getByRole('textbox', {name: e.body, exact: true})
    .fill(`Start ${'word '.repeat(1200)}END-OF-BODY`)
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  const card = page.locator('[data-note-id]').first()
  await expect(card).toContainText('Start word')
  await expect(card).not.toContainText('END-OF-BODY')
})

test('a stopped save is spelled out and announced on a phone in both languages', async ({
  page,
  noteApp,
}) => {
  await page.setViewportSize({width: 360, height: 740})
  const {phrase} = await enroll(page, noteApp.ownerId)
  await page.route('**/api/note-encryption/*', (route) =>
    route.request().method() === 'PUT'
      ? route.fulfill({json: {status: 'disabled'}})
      : route.continue(),
  )
  for (const locale of ['en', 'vi'] as const) {
    const words = locale === 'en' ? messages : vi
    if (locale === 'vi') {
      await page.goto('/vi/collection/encrypted')
      await page
        .getByLabel(words.note.vault.passphrase, {exact: true})
        .fill(phrase)
      await page
        .getByRole('button', {name: words.note.vault.unlock, exact: true})
        .click()
      await page
        .getByRole('button', {
          name: words.note.encryption.create,
          exact: true,
        })
        .click()
    }
    const text = words.note.encryptedEditor
    const body = page.getByRole('textbox', {name: text.body, exact: true})
    await expect(body).toBeEditable()
    const notice = page.getByRole('status').filter({hasText: text.disabled})
    await body.click()
    await body.pressSequentially('Refused work')
    await expect(notice).toBeVisible({timeout: 15_000})
    await expect(body).toBeFocused()
    await expect(page.getByText(text.disabled, {exact: true})).toHaveCount(1)
    for (const region of [page.locator('html'), page.getByRole('dialog')])
      expect(
        await region.evaluate((node) => node.scrollWidth - node.clientWidth),
      ).toBeLessThanOrEqual(0)
    await page.screenshot({
      path: test.info().outputPath(`stopped-save-${locale}.png`),
    })
  }
})

test('retries back off through an outage and resume promptly', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(90_000)
  await enroll(page, noteApp.ownerId)
  let outage = true,
    attempts = 0
  await page.route('**/api/note-encryption/*', (route) => {
    if (route.request().method() !== 'PUT') return route.continue()
    attempts++
    return outage
      ? route.fulfill({status: 503, json: {status: 'retryable_error'}})
      : route.continue()
  })
  await page.clock.install()
  await page
    .getByRole('textbox', {name: e.body, exact: true})
    .fill('Work during an outage')
  for (let step = 0; step < 150; step++) {
    await page.clock.runFor(2000)
    await page.waitForTimeout(40)
  }
  expect(attempts).toBeGreaterThanOrEqual(5)
  expect(attempts).toBeLessThanOrEqual(12)
  let before = attempts
  await page.getByRole('button', {name: e.save, exact: true}).click()
  await expect.poll(() => attempts).toBe(before + 1)
  await page.waitForTimeout(500)
  before = attempts
  outage = false
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect.poll(() => attempts).toBeGreaterThan(before)
  await expect(
    page.getByRole('button', {name: e.synced, exact: true}),
  ).toBeVisible()
})

test('a copy holding the refused theme still opens and saves', async ({
  page,
  noteApp,
}) => {
  const {root, phrase, pair, record} = await savedFixture(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  const {vaultId, stableNoteId: noteId, expectedRevision} = record.route
  const stuck = structuredClone(record)
  stuck.draft.content = '<p>Kept under the old theme</p>'
  stuck.draft.theme = 'encrypted'
  const payload = await sealNote(
    root,
    noteApp.ownerId,
    {vaultId, noteId, contentId: randomUUID()},
    stuck.draft,
  )
  const write = JSON.parse(
    prepareEncryptedWrite(payload, expectedRevision, null),
  )
  stuck.route = {
    ...record.route,
    generation: record.route.generation + 1,
    mutationId: write.mutationId,
    flightDestination: noteId,
  }
  stuck.flight = {
    destination: noteId,
    mutationId: write.mutationId,
    expectedRevision,
    request: JSON.stringify({...write, theme: 'encrypted'}),
  }
  stuck.refusal = 'invalid_input'
  const envelope = await sealRecovery(root, stuck.route, stuck)
  await installCheckpoints(page, [
    {
      header: {
        ...pair.header,
        ...stuck.route,
        status: 'flight',
        refused: true,
        encodedBytes: recoveryEnvelopeBytes(envelope),
      },
      envelope,
    },
  ])
  await page.locator('[data-note-id]:visible').first().click()
  await expect(body).toHaveText('Kept under the old theme')
  await expect(
    page.getByRole('button', {name: e.synced, exact: true}),
  ).toBeVisible()
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await installCheckpoints(page, [], true)
  await page.reload()
  await unlock(page, phrase)
  await page.locator('[data-note-id]').first().click()
  await expect(body).toHaveText('Kept under the old theme')
})

test('deleting the account in another tab clears an unfinished vault setup', async ({
  page,
  context,
  noteApp,
}) => {
  await page.goto('/en/collection/encrypted')
  await page.getByRole('button', {name: v.setup, exact: true}).click()
  await expect(page.locator('p.font-mono').first()).toBeVisible()
  const unfinished = () =>
    page.evaluate(() =>
      Object.keys(sessionStorage).filter((key) =>
        key.startsWith('eton-provisional-vault:'),
      ),
    )
  await expect.poll(unfinished).toHaveLength(1)
  const other = await context.newPage()
  await other.goto('/en')
  await other.evaluate(
    (ownerId) =>
      localStorage.setItem(
        'etoN-account-data-event',
        JSON.stringify({ownerId, type: 'account-deleted', nonce: ownerId}),
      ),
    noteApp.ownerId,
  )
  await page.waitForURL('**/account-deleted*')
  expect(await unfinished()).toEqual([])
  await other.close()
})

test('deleting the account in another tab clears an open encrypted editor draft without recreating it', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(120_000)
  await enroll(page, noteApp.ownerId)
  await page.route('**/api/note-encryption/*', (route) =>
    route.request().method() === 'PUT'
      ? route.abort('failed')
      : route.continue(),
  )
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await body.fill('Unsaved encrypted draft')
  await expect
    .poll(
      async () => (await encryptedAccountRows(page, noteApp.ownerId)).headers,
    )
    .toBeGreaterThan(0)
  const other = await context.newPage()
  await other.goto('/en')
  await other.evaluate(
    (ownerId) =>
      localStorage.setItem(
        'etoN-account-data-event',
        JSON.stringify({ownerId, type: 'account-deleted', nonce: ownerId}),
      ),
    noteApp.ownerId,
  )
  await page.waitForURL('**/account-deleted*')
  await other.close()
  const empty = {headers: 0, payloads: 0, modes: 0, vaults: 0, intents: 0}
  await expect
    .poll(async () => encryptedAccountRows(page, noteApp.ownerId))
    .toEqual(empty)
  await page.waitForTimeout(1000)
  expect(await encryptedAccountRows(page, noteApp.ownerId)).toEqual(empty)
})

test('a double press on the backdrop of an encrypted dialog goes back once', async ({
  page,
  noteApp,
}) => {
  const {phrase} = await savedFixture(page, noteApp.ownerId)
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  // In-app history before the collection, so a second Back has somewhere to go.
  await page.goto('/en/collection/trash')
  await page.getByRole('link', {name: 'All notes', exact: true}).click()
  await expect(page).toHaveURL(/\/en\/eton$/)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  for (let visit = 0; visit < 2; visit++) {
    await page.locator('[data-note-id]').first().click()
    if (visit === 0) await unlock(page, phrase)
    await expect(body).toHaveText('Server baseline')
    await page.mouse.dblclick(8, 500)
    await expect(page).toHaveURL(/\/en\/eton$/)
    await expect(page.locator('dialog[open]')).toHaveCount(0)
    // A second traversal would land after the first has been applied.
    await page.waitForTimeout(1000)
    await expect(page).toHaveURL(/\/en\/eton$/)
  }
})

test('local copies offer a next page only when one follows', async ({
  page,
  noteApp,
}) => {
  const {root, phrase, pair, record} = await savedFixture(page, noteApp.ownerId)
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  const retained = async () => {
    const id = randomUUID()
    const route = {...record.route, recordId: id}
    const envelope = await sealRecovery(root, route, {...record, route})
    return {
      header: {
        ...pair.header,
        ...route,
        id,
        status: 'retained' as const,
        versionId: id,
        encodedBytes: recoveryEnvelopeBytes(envelope),
      },
      envelope,
    }
  }
  const next = page.getByRole('button', {
    name: `${messages.note.encryption.local} · ${messages.note.encryption.next}`,
    exact: true,
  })
  const copies = []
  for (let index = 0; index < 49; index++) copies.push(await retained())
  await installCheckpoints(page, copies)
  for (const [total, pages] of [
    [50, 0],
    [51, 1],
  ]) {
    if (total === 51) await installCheckpoints(page, [await retained()])
    await page.reload()
    await unlock(page, phrase)
    expect(await storedHeaders(page)).toHaveLength(total)
    await expect(
      page.getByRole('button', {name: /Browser version/}).first(),
    ).toBeVisible()
    await expect(next).toHaveCount(pages)
  }
})

async function refuseStorageWrites(page: Page) {
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (
      ...args: Parameters<IDBObjectStore['put']>
    ) {
      if (this.name === 'headers' || this.name === 'payloads')
        throw new DOMException('Synthetic quota', 'QuotaExceededError')
      return original.apply(this, args)
    }
    ;(window as unknown as {restoreQuota: () => void}).restoreQuota = () => {
      IDBObjectStore.prototype.put = original
    }
  })
}

async function saveUnsentOfflineDraft(
  page: Page,
  context: BrowserContext,
  text: string,
) {
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  const close = page.getByRole('button', {name: e.close, exact: true})
  await context.setOffline(true)
  try {
    await body.fill(text)
    await expect(
      page.getByRole('button', {name: e.local, exact: true}),
    ).toBeVisible()
    await close.click()
    await expect(page.getByRole('dialog')).not.toBeVisible()
  } finally {
    await context.setOffline(false)
  }
}

test('opening an unsent draft with full storage and a remote edit shows the draft and conflict, allows locking, and survives reload', async ({
  page,
  context,
  noteApp,
}) => {
  const {root, phrase, record, noteId} = await savedFixture(
    page,
    noteApp.ownerId,
  )
  await saveUnsentOfflineDraft(
    page,
    context,
    'Unsent local draft with conflict',
  )
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  await remoteSave(page, root, record, 'Server edit while local unsent')
  await unlock(page, phrase)
  await refuseStorageWrites(page)

  const card = page.locator(`[data-note-id="${noteId}"]:visible`).first()
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await card.click()
  await expect(body).toHaveText('Unsent local draft with conflict')
  await expect(
    page.getByRole('button', {name: e.keepMine, exact: true}),
  ).toBeVisible()
  await expect(
    page
      .getByRole('dialog')
      .getByText('Server edit while local unsent', {exact: true}),
  ).toBeVisible()

  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  await expect(page.getByLabel(v.passphrase, {exact: true})).toBeVisible()
  await expect(
    page.getByText(messages.note.encryption.blocked, {exact: true}),
  ).toHaveCount(0)

  await page.evaluate(() => {
    ;(window as unknown as {restoreQuota: () => void}).restoreQuota()
  })
  await page.reload()
  await unlock(page, phrase)
  await card.click()
  await expect(body).toHaveText('Unsent local draft with conflict')
  await expect(
    page.getByRole('button', {name: e.keepMine, exact: true}),
  ).toBeVisible()
  await expect(
    page
      .getByRole('dialog')
      .getByText('Server edit while local unsent', {exact: true}),
  ).toBeVisible()
})

test('opening an unsent draft with full storage when trashed remotely shows the draft and unavailable status, allows locking, and survives reload', async ({
  page,
  context,
  noteApp,
}) => {
  const {phrase, noteId} = await savedFixture(page, noteApp.ownerId)
  await saveUnsentOfflineDraft(page, context, 'Unsent local draft when trashed')
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  const sql = postgres(process.env.DATABASE_URL!, {max: 1})
  try {
    await sql`
      update notes set pending_deleted_at = now() + interval '30 days'
      where id = ${noteId} and author_id = ${noteApp.ownerId}
    `
  } finally {
    await sql.end()
  }
  await unlock(page, phrase)
  await refuseStorageWrites(page)

  const card = page.getByRole('button', {name: /^Browser version · /}).first()
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await card.click()
  await expect(body).toHaveText('Unsent local draft when trashed')
  await expect(page.getByText(e.unavailable, {exact: true})).toBeVisible()

  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  await expect(page.getByLabel(v.passphrase, {exact: true})).toBeVisible()
  await expect(
    page.getByText(messages.note.encryption.blocked, {exact: true}),
  ).toHaveCount(0)

  await page.evaluate(() => {
    ;(window as unknown as {restoreQuota: () => void}).restoreQuota()
  })
  await page.reload()
  await unlock(page, phrase)
  await card.click()
  await expect(body).toHaveText('Unsent local draft when trashed')
  await expect(page.getByText(e.unavailable, {exact: true})).toBeVisible()
})

test('switching accounts during an encrypted edit pauses sync without storing a refusal and resumes with the exact flight', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(90_000)
  const {root, phrase, noteId} = await savedFixture(page, noteApp.ownerId)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  const requests: string[] = []
  context.on('request', (request) => {
    if (
      request.method() === 'PUT' &&
      request.url().includes('/api/note-encryption/')
    )
      requests.push(request.postData()!)
  })

  const secondaryId = await noteApp.signIn('secondary')
  await body.fill('Edited after switching accounts')
  await page.clock.install()
  const mismatchResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' &&
      response.url().includes(`/api/note-encryption/${noteId}`),
  )
  await page.getByRole('button', {name: e.save, exact: true}).click()
  const response = await mismatchResponse
  expect(response.status()).toBe(409)
  expect(await response.json()).toEqual({status: 'account_changed'})

  await expect(page.getByText(e.invalid_input, {exact: true})).toHaveCount(0)
  await expect(
    page.getByRole('heading', {name: e.recoverHeading, exact: true}),
  ).toHaveCount(0)
  await expect(page.getByText(e.account_changed, {exact: true})).toBeVisible()
  expect(requests).toHaveLength(1)

  const pair = await checkpointPair(page)
  const stored = validateRecoveryPayload(
    await openRecovery(
      root,
      recoveryRouteFromHeader(pair.header),
      pair.envelope,
    ),
    recoveryRouteFromHeader(pair.header),
  )
  expect(stored.refusal).toBeUndefined()
  expect(stored.flight?.request).toBe(requests[0])

  // Further typing stays saved locally and does not upload to account B.
  await body.fill('Edited after switching accounts and kept locally')
  await page.clock.runFor(65_000)
  expect(requests).toHaveLength(1)

  // Resume stays paused while account B is still signed in.
  await page
    .getByRole('button', {name: e.resumeAfterSignIn, exact: true})
    .click()
  await page.clock.runFor(15_000)
  expect(requests).toHaveLength(1)

  // Switching back to account A and resuming sends the exact stored flight.
  await noteApp.signIn('primary')
  await page
    .getByRole('button', {name: e.resumeAfterSignIn, exact: true})
    .click()
  await expect.poll(() => requests.length).toBeGreaterThanOrEqual(2)
  expect(requests[1]).toBe(requests[0])
  await page.clock.runFor(11_000)
  await expect(
    page.getByRole('button', {name: e.synced, exact: true}),
  ).toBeVisible()
  await expect(body).toHaveText(
    'Edited after switching accounts and kept locally',
  )

  // Account B must never have received an encrypted note.
  const sql = postgres(process.env.DATABASE_URL!, {max: 1})
  try {
    const rows = await sql`
      select id from notes where author_id = ${secondaryId}
    `
    expect(rows).toHaveLength(0)
  } finally {
    await sql.end()
  }

  // Reopen confirms the synced text survives reload.
  await page.reload()
  await unlock(page, phrase)
  await page.locator(`[data-note-id="${noteId}"]:visible`).first().click()
  await expect(body).toHaveText(
    'Edited after switching accounts and kept locally',
  )
})

async function pauseNextEncrypt(page: Page) {
  await page.evaluate(() => {
    const subtle = crypto.subtle
    const original = subtle.encrypt.bind(subtle)
    const state = {
      paused: false,
      release: null as null | ((rejectWith?: unknown) => void),
    }
    ;(window as unknown as {__encryptGate?: typeof state}).__encryptGate = state
    subtle.encrypt = (...args: Parameters<SubtleCrypto['encrypt']>) => {
      if (state.paused) return original(...args)
      state.paused = true
      subtle.encrypt = original
      return new Promise((resolve, reject) => {
        state.release = (rejectWith?: unknown) => {
          if (rejectWith !== undefined) reject(rejectWith)
          else original(...args).then(resolve, reject)
        }
      })
    }
  })
}

async function waitForPausedEncrypt(page: Page) {
  await expect
    .poll(() =>
      page.evaluate(() =>
        Boolean(
          (window as unknown as {__encryptGate?: {paused: boolean}})
            .__encryptGate?.paused,
        ),
      ),
    )
    .toBe(true)
}

async function releasePausedEncrypt(page: Page, failWithQuota = false) {
  await page.evaluate((fail) => {
    const gate = (
      window as unknown as {
        __encryptGate?: {release: null | ((err?: unknown) => void)}
      }
    ).__encryptGate
    gate?.release?.(
      fail
        ? new DOMException('Synthetic quota', 'QuotaExceededError')
        : undefined,
    )
  }, failWithQuota)
}

test('a queued write accepted after a refused opening write keeps the next single edit durable across reload', async ({
  page,
  context,
  noteApp,
}) => {
  const {phrase, noteId} = await savedFixture(page, noteApp.ownerId)
  const card = page.locator(`[data-note-id="${noteId}"]:visible`).first()
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  const close = page.getByRole('button', {name: e.close, exact: true})

  // Store a durable flight with a reload_required refusal so reopening calls
  // flushDerived() and leaves the editor editable with the flight intact.
  let putStatus: 'reload_required' | 'retryable_error' = 'reload_required'
  await page.route(`**/api/note-encryption/${noteId}`, (route) => {
    if (route.request().method() !== 'PUT') return route.continue()
    return putStatus === 'reload_required'
      ? route.fulfill({status: 426, json: {status: 'reload_required'}})
      : route.fulfill({status: 503, json: {status: 'retryable_error'}})
  })
  await body.fill('Base draft with flight')
  await page.getByRole('button', {name: e.save, exact: true}).click()
  await expect(page.getByText(e.reload_required, {exact: true})).toBeVisible()
  await close.click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  const beforeGen = (await checkpointPair(page)).header.generation

  // On reopen, hold the opening seal; `online` runs performSave() with the
  // existing flight (no generation bump) and queues a second checkpoint behind
  // the first one inside RecoverySealQueue.
  putStatus = 'retryable_error'
  await pauseNextEncrypt(page)
  await card.click()
  await waitForPausedEncrypt(page)
  const retryFailed = page.waitForResponse(
    (response) =>
      response.request().method() === 'PUT' &&
      response.url().includes(`/api/note-encryption/${noteId}`) &&
      response.status() === 503,
  )
  await page.evaluate(() => {
    window.dispatchEvent(new Event('online'))
  })
  // Reject the first seal; RecoverySealQueue immediately starts the queued one,
  // which succeeds and advances durable to beforeGen + 1.
  await releasePausedEncrypt(page, true)
  await retryFailed
  await expect
    .poll(async () => (await checkpointPair(page)).header.generation)
    .toBe(beforeGen + 1)
  await expect(body).toHaveText('Base draft with flight')
  await expect(body).toBeEditable()

  // One single edit must raise generation past durable and survive reload.
  await context.setOffline(true)
  try {
    await body.fill('Single edit after queued write')
    await close.click()
    await expect(page.getByRole('dialog')).not.toBeVisible()
  } finally {
    await context.setOffline(false)
  }
  await page.reload()
  await unlock(page, phrase)
  await card.click()
  await expect(body).toHaveText('Single edit after queued write')
})

test('locking while opening a restored draft with full storage completes instead of blocking', async ({
  page,
  context,
  noteApp,
}) => {
  const {phrase, noteId} = await savedFixture(page, noteApp.ownerId)
  await saveUnsentOfflineDraft(
    page,
    context,
    'Unsent draft for full-storage lock',
  )
  const card = page.locator(`[data-note-id="${noteId}"]:visible`).first()

  let trashed = true
  await page.route(`**/api/note-encryption/${noteId}`, (route) =>
    trashed && route.request().method() === 'GET'
      ? route.fulfill({json: {status: 'unavailable'}})
      : route.continue(),
  )
  await card.click()
  await expect(page.getByText(e.unavailable, {exact: true})).toBeVisible()
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()

  // Open on the full-page editor where Lock is directly clickable while loading.
  trashed = false
  await page.goto(`/en/full/eton/${noteId}`)
  await expect(page.getByLabel(v.passphrase, {exact: true})).toBeVisible()
  await refuseStorageWrites(page)
  await pauseNextEncrypt(page)
  await unlock(page, phrase)
  await waitForPausedEncrypt(page)

  // Queue the lock while the first opening write is paused; both fail on quota.
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  await releasePausedEncrypt(page, true)
  await expect(page.getByLabel(v.passphrase, {exact: true})).toBeVisible()
  await expect(
    page.getByText(messages.note.encryption.blocked, {exact: true}),
  ).toHaveCount(0)
})

test('locking while Keep mine adopts a newer remote version with an unsaved edit blocks instead of dropping it', async ({
  page,
  noteApp,
}) => {
  const {root, phrase, record, noteId} = await savedFixture(
    page,
    noteApp.ownerId,
  )
  await page.getByRole('button', {name: e.close, exact: true}).click()
  await expect(page.getByRole('dialog')).not.toBeVisible()
  await page.getByRole('button', {name: v.lock, exact: true}).click()

  await page.goto(`/en/full/eton/${noteId}`)
  await unlock(page, phrase)
  const body = page.getByRole('textbox', {name: e.body, exact: true})
  await expect(
    page.getByRole('button', {name: e.synced, exact: true}),
  ).toBeVisible()
  await expect(body).toBeEditable()

  // Pause the upload so an extra typed edit lands while the flight is in air.
  let releasePut!: () => void
  let putSeen!: () => void
  const putIntercepted = new Promise<void>((resolve) => {
    putSeen = resolve
  })
  const putGate = new Promise<void>((resolve) => {
    releasePut = resolve
  })
  await page.route(`**/api/note-encryption/${noteId}`, async (route) => {
    if (route.request().method() === 'PUT') {
      putSeen()
      await putGate
    }
    await route.continue()
  })

  await body.fill('My flight edit')
  await page.getByRole('button', {name: e.save, exact: true}).click()
  await putIntercepted

  // Advance the server to R1, block storage writes, and type an edit that can
  // only live in memory before the flight receives its conflict.
  const remote1 = await remoteSave(page, root, record, 'Remote version 1')
  await refuseStorageWrites(page)
  await body.fill('Extra edit only in memory')
  releasePut()

  await expect(
    page.getByRole('button', {name: e.keepMine, exact: true}),
  ).toBeVisible()
  await expect(body).toHaveText('Extra edit only in memory')

  // Advance the server again to R2 so Keep mine calls adoptRemote().
  await remoteSave(
    page,
    root,
    {...record, route: {...record.route, expectedRevision: remote1.revision}},
    'Remote version 2',
  )
  await pauseNextEncrypt(page)
  await page.getByRole('button', {name: e.keepMine, exact: true}).click()
  await waitForPausedEncrypt(page)

  // Request a lock during adoptRemote()'s flushDerived(); storage is still full
  // and the extra typed edit was never stored, so locking must pause.
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  await releasePausedEncrypt(page, false)
  await expect(
    page.getByText(messages.note.encryption.blocked, {exact: true}),
  ).toBeVisible()
})

test('a refused derived unavailable state can still be discarded while storage is full', async ({
  page,
  context,
  noteApp,
}) => {
  const {phrase, noteId} = await savedFixture(page, noteApp.ownerId)
  await saveUnsentOfflineDraft(page, context, 'Unsent draft to discard')
  await page.getByRole('button', {name: v.lock, exact: true}).click()

  const sql = postgres(process.env.DATABASE_URL!, {max: 1})
  try {
    await sql`
      update notes set pending_deleted_at = now() + interval '30 days'
      where id = ${noteId} and author_id = ${noteApp.ownerId}
    `
  } finally {
    await sql.end()
  }

  await unlock(page, phrase)
  await refuseStorageWrites(page)
  const card = page.getByRole('button', {name: /^Browser version · /}).first()
  await card.click()
  await expect(page.getByText(e.unavailable, {exact: true})).toBeVisible()
  await page.getByRole('button', {name: e.recoverDiscard, exact: true}).click()
  await page
    .getByRole('button', {name: e.recoverDiscardConfirm, exact: true})
    .click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(card).toHaveCount(0)
})

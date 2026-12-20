import {test, expect} from './fixtures'
import type {BrowserContext, Page} from '@playwright/test'
import messages from '../../dictionaries/en.json' with {type: 'json'}
import {
  createReplacementCandidate,
  createVaultCandidate,
  confirmReplacement,
} from '../../lib/notes/encryption/candidate'
import {decodeRecoveryKey, unwrapRoot} from '../../lib/notes/encryption/crypto'
import type {ConfirmedVault} from '../../lib/notes/encryption/runtime'
const v = messages.note.vault
const editor = messages.note.encryptedEditor
test.beforeEach(async ({noteApp}) => {
  expect(noteApp.ownerId).toBeTruthy()
})
async function prepareSetup(page: Page) {
  await page.goto('/en/collection/encrypted')
  await page.getByRole('button', {name: v.setup, exact: true}).click()
  const phrase = await page.locator('p.font-mono').first().innerText()
  await page.getByRole('button', {name: v.reveal, exact: true}).click()
  const recovery = await page.locator('p.font-mono').last().innerText()
  await page
    .getByRole('button', {name: v.continueToVerify, exact: true})
    .click()
  await page
    .getByRole('textbox', {name: v.passphraseLabel, exact: true})
    .fill(phrase)
  await page.getByRole('button', {name: v.verifyPrimary, exact: true}).click()
  await expect(
    page
      .getByRole('group', {name: v.passphraseLabel, exact: true})
      .getByRole('button', {name: v.verifyPrimary, exact: true}),
  ).toBeHidden()
  await page
    .getByRole('textbox', {name: v.recoveryKey, exact: true})
    .fill(recovery)
  await page.getByRole('button', {name: v.verifyRecovery, exact: true}).click()
  await expect(
    page.getByRole('button', {name: v.verifyRecovery, exact: true}),
  ).toBeHidden()
  return {phrase, recovery}
}

async function virtualAuthenticator(context: BrowserContext, page: Page) {
  const session = await context.newCDPSession(page)
  await session.send('WebAuthn.enable')
  const {authenticatorId} = await session.send(
    'WebAuthn.addVirtualAuthenticator',
    {
      options: {
        protocol: 'ctap2',
        ctap2Version: 'ctap2_1',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
        hasPrf: true,
      },
    },
  )
  return {session, authenticatorId}
}

async function openCredentials(page: Page) {
  const unlock = page.getByRole('button', {name: v.unlock, exact: true})
  const lock = page.getByRole('button', {name: v.lock, exact: true})
  await expect
    .poll(async () => (await unlock.isVisible()) || (await lock.isVisible()))
    .toBe(true)
  if (await unlock.isVisible()) return null
  const dialog = page.getByRole('dialog', {
    name: v.credentialSettings,
    exact: true,
  })
  if (!(await dialog.isVisible())) {
    await page
      .getByRole('button', {name: v.credentialSettings, exact: true})
      .click()
    await expect(dialog).toBeVisible()
  }
  return dialog
}

async function setup(page: Page) {
  const credentials = await prepareSetup(page)
  await page.getByRole('button', {name: v.activate, exact: true}).click()
  await expect(page.getByLabel(v.passphrase, {exact: true})).toHaveAttribute(
    'type',
    'password',
  )
  await page.getByLabel(v.passphrase, {exact: true}).fill(credentials.phrase)
  await page.getByRole('button', {name: v.unlock, exact: true}).click()
  await expect(
    page.getByRole('button', {name: v.lock, exact: true}),
  ).toBeVisible()
  return credentials
}
async function prepare(page: Page, recovery: string) {
  let dialog = await openCredentials(page)
  if (!dialog) {
    await page.getByRole('button', {name: v.useRecovery, exact: true}).click()
    await page.getByLabel(v.recoveryKey, {exact: true}).fill(recovery)
    await page.getByRole('button', {name: v.unlock, exact: true}).click()
    await expect(
      page.getByRole('button', {name: v.lock, exact: true}),
    ).toBeVisible()
    dialog = await openCredentials(page)
  }
  await dialog!.getByRole('button', {name: v.useRecovery, exact: true}).click()
  await dialog!.getByLabel(v.recoveryKey, {exact: true}).fill(recovery)
  await dialog!
    .getByRole('button', {name: v.replacePassphrase, exact: true})
    .click()
  await expect(
    dialog!.getByLabel(v.replacementConfirmation, {exact: true}),
  ).toBeVisible()
  return dialog!.locator('p.font-mono').first().innerText()
}
async function intentRows(page: Page) {
  return page.evaluate(
    async () =>
      new Promise<unknown[]>((resolve, reject) => {
        const opening = indexedDB.open('etoN-encrypted-note-recovery')
        opening.onerror = () => reject(opening.error)
        opening.onsuccess = () => {
          const db = opening.result
          const transaction = db.transaction('intents')
          const read = transaction.objectStore('intents').getAll()
          read.onsuccess = () => resolve(read.result)
          read.onerror = () => reject(read.error)
          transaction.oncomplete = () => db.close()
        }
      }),
  )
}
async function cachedVault(page: Page, ownerId: string) {
  return page.evaluate(async (ownerId) => {
    if (
      !(await indexedDB.databases()).some(
        (row) => row.name === 'etoN-encrypted-note-recovery',
      )
    )
      return null
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const opening = indexedDB.open('etoN-encrypted-note-recovery')
      opening.onerror = () => reject(opening.error)
      opening.onsuccess = () => resolve(opening.result)
    })
    try {
      return await new Promise<unknown>((resolve, reject) => {
        const transaction = db.transaction('vaults')
        const read = transaction.objectStore('vaults').get(ownerId)
        read.onsuccess = () => resolve(read.result?.publicVault ?? null)
        read.onerror = () => reject(read.error)
      })
    } finally {
      db.close()
    }
  }, ownerId)
}

async function rotateFromRecovery(page: Page, recovery: string) {
  const current = (await (await page.request.get('/api/note-vault')).json())
    .vault as ConfirmedVault
  const recoveryBytes = await decodeRecoveryKey(recovery)
  const raw = await unwrapRoot(current.recoveryWrapper, recoveryBytes)
  recoveryBytes.fill(0)
  try {
    const replacement = await createReplacementCandidate(
      raw,
      {...current, authorization: current.authorization!},
      'passphrase',
    )
    const signed = await confirmReplacement(
      replacement.candidate,
      replacement.passphrase,
    )
    const result = await page.request.patch('/api/note-vault', {
      headers: {
        origin: new URL(page.url()).origin,
        'x-note-encryption-protocol': '1',
      },
      data: signed,
    })
    expect((await result.json()).status).toBe('success')
  } finally {
    raw.fill(0)
  }
}

test('setup retry recognizes its saved recovery kit after a signed primary rotation', async ({
  page,
}) => {
  const {recovery} = await prepareSetup(page)
  await page.route('**/api/note-vault', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    const response = await route.fetch()
    expect((await response.json()).status).toBe('success')
    await route.abort('failed')
  })
  await page.getByRole('button', {name: v.activate, exact: true}).click()
  await expect(
    page.getByRole('alert').filter({hasText: v.setupFailed}),
  ).toBeVisible()
  await page.unroute('**/api/note-vault')

  await rotateFromRecovery(page, recovery)
  const [retry] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        new URL(response.url()).pathname === '/api/note-vault',
    ),
    page.getByRole('button', {name: v.retrySetup, exact: true}).click(),
  ])
  expect((await retry.json()).status).toBe('conflict')
  await expect(page.getByText(v.reconciled, {exact: true})).toBeVisible()
  await page.getByRole('button', {name: v.useRecovery, exact: true}).click()
  await page.getByLabel(v.recoveryKey, {exact: true}).fill(recovery)
  await page.getByRole('button', {name: v.unlock, exact: true}).click()
  await expect(
    page.getByRole('button', {name: v.lock, exact: true}),
  ).toBeVisible()
})

test('setup retry refuses a substituted primary wrapper with no accepted operation', async ({
  page,
}) => {
  await prepareSetup(page)
  await page.route('**/api/note-vault', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    const response = await route.fetch()
    expect((await response.json()).status).toBe('success')
    await route.abort('failed')
  })
  await page.getByRole('button', {name: v.activate, exact: true}).click()
  await expect(
    page.getByRole('alert').filter({hasText: v.setupFailed}),
  ).toBeVisible()
  await page.unroute('**/api/note-vault')
  // The retry sees a conflict whose primary wrapper changed while the vault
  // still sits on this setup's own operation, so no rotation explains it.
  await page.route('**/api/note-vault', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    const current = (await (await page.request.get('/api/note-vault')).json())
      .vault as ConfirmedVault
    const ciphertext = current.primaryWrapper.ciphertext
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'conflict',
        vault: {
          ...current,
          primaryWrapper: {
            ...current.primaryWrapper,
            ciphertext:
              ciphertext.slice(0, -1) + (ciphertext.endsWith('A') ? 'B' : 'A'),
          },
        },
      }),
    })
  })
  await page.getByRole('button', {name: v.retrySetup, exact: true}).click()
  await expect(
    page.getByRole('alert').filter({hasText: v.setupFailed}),
  ).toBeVisible()
  await expect(page.getByText(v.reconciled, {exact: true})).toHaveCount(0)
  await expect(page.getByLabel(v.passphrase, {exact: true})).toHaveCount(0)
  await page.unroute('**/api/note-vault')
  // Also refuse a changed primary wrapper with a forged lastOperationId that has no receipt.
  await page.route('**/api/note-vault**', async (route) => {
    const request = route.request()
    const current = (await (await page.request.get('/api/note-vault')).json())
      .vault as ConfirmedVault
    const ciphertext = current.primaryWrapper.ciphertext
    const forged = {
      ...current,
      lastOperationId: crypto.randomUUID(),
      primaryWrapper: {
        ...current.primaryWrapper,
        ciphertext:
          ciphertext.slice(0, -1) + (ciphertext.endsWith('A') ? 'B' : 'A'),
      },
    }
    if (request.method() === 'POST')
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({status: 'conflict', vault: forged}),
      })
    if (new URL(request.url()).searchParams.has('operationId'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({status: 'success', vault: forged, receipt: null}),
      })
    return route.continue()
  })
  await page.getByRole('button', {name: v.retrySetup, exact: true}).click()
  await expect(
    page.getByRole('alert').filter({hasText: v.setupFailed}),
  ).toBeVisible()
  await expect(page.getByText(v.reconciled, {exact: true})).toHaveCount(0)
  await expect(page.getByLabel(v.passphrase, {exact: true})).toHaveCount(0)
  await page.unroute('**/api/note-vault**')
})

for (const competingSetup of [false, true]) {
  test(`a lost setup acknowledgement distinguishes ${competingSetup ? 'a competing setup' : 'the saved recovery kit'}`, async ({
    page,
    noteApp,
  }) => {
    const {recovery} = await prepareSetup(page)
    const competing = competingSetup
      ? await createVaultCandidate(noteApp.ownerId, 'passphrase')
      : null
    await page.route('**/api/note-vault', async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      const candidate = competing?.candidate
      const response = await route.fetch(
        candidate
          ? {
              postData: {
                setupId: candidate.setupId,
                vaultId: candidate.vaultId,
                primaryWrapper: candidate.primaryWrapper,
                recoveryWrapper: candidate.recoveryWrapper,
                authorizationVersion: 1,
                authorization: candidate.authorization,
              },
            }
          : {},
      )
      expect((await response.json()).status).toBe('success')
      await route.abort('failed')
    })
    await page.getByRole('button', {name: v.activate, exact: true}).click()
    await expect(
      page.getByRole('alert').filter({hasText: v.setupFailed}),
    ).toBeVisible()
    await page.unroute('**/api/note-vault')
    if (!competingSetup) {
      for (const responseShape of ['malformed', 'pre-authorization']) {
        await page.route('**/api/note-vault', async (route) => {
          const response = await route.fetch()
          const result = await response.json()
          if (responseShape === 'malformed') result.vault.authorization = {}
          else {
            delete result.vault.authorization
            delete result.vault.authorizationVersion
          }
          await route.fulfill({response, json: result})
        })
        await page.getByRole('button', {name: v.reconcile, exact: true}).click()
        await expect(page.getByText(v.lostSetup, {exact: true})).toHaveCount(0)
        await expect(
          page.getByRole('alert').filter({hasText: v.setupFailed}),
        ).toBeVisible()
        await page.unroute('**/api/note-vault')
      }
    }
    await page.getByRole('button', {name: v.reconcile, exact: true}).click()
    await expect(
      page.getByText(competingSetup ? v.lostSetup : v.reconciled, {
        exact: true,
      }),
    ).toBeVisible()
    await page.getByRole('button', {name: v.useRecovery, exact: true}).click()
    const field = page.getByLabel(v.recoveryKey, {exact: true})
    await expect(field).toHaveAttribute('type', 'password')
    await field.fill(competing?.recoveryKit ?? recovery)
    await page.getByRole('button', {name: v.unlock, exact: true}).click()
    await expect(
      page.getByRole('button', {name: v.lock, exact: true}),
    ).toBeVisible()
  })
}

test('recovery replacement survives lost acknowledgement and reports historical receipt after another change', async ({
  page,
}) => {
  test.setTimeout(120000)
  const {phrase, recovery} = await setup(page)
  const original = (await (await page.request.get('/api/note-vault')).json())
    .vault as ConfirmedVault
  const nextPhrase = await prepare(page, recovery)
  await page
    .getByLabel(v.replacementConfirmation, {exact: true})
    .fill('wrong new phrase')
  let patches = 0
  page.on('request', (request) => {
    if (
      request.method() === 'PATCH' &&
      request.url().includes('/api/note-vault')
    )
      patches++
  })
  await page
    .getByRole('button', {name: v.confirmReplacement, exact: true})
    .click()
  await expect(
    page.getByRole('alert').filter({hasText: v.secretRejected}),
  ).toContainText(v.secretRejected)
  expect(patches).toBe(0)
  await page.route('**/api/note-vault', async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue()
    expect(await intentRows(page)).toHaveLength(1)
    await route.fetch()
    await route.abort('failed')
  })
  await page
    .getByLabel(v.replacementConfirmation, {exact: true})
    .fill(nextPhrase)
  await page
    .getByRole('button', {name: v.confirmReplacement, exact: true})
    .click()
  await expect(
    page.getByRole('alert').filter({hasText: v.failed}),
  ).toContainText(v.failed)
  const saved = JSON.stringify(await intentRows(page))
  expect(saved).not.toContain(phrase)
  expect(saved).not.toContain(nextPhrase)
  expect(saved).not.toContain(recovery)
  await page.unroute('**/api/note-vault')
  await page.reload()
  await expect(
    page.getByText(v.replacementPending, {exact: true}),
  ).toBeVisible()
  const durable = (await intentRows(page))[0] as {request: unknown}
  await page.route('**/api/note-vault', async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue()
    expect(route.request().postDataJSON()).toEqual(durable.request)
    await route.fetch()
    await route.abort('failed')
  })
  await page
    .getByRole('button', {name: v.retryReplacement, exact: true})
    .click()
  await expect(
    page.getByRole('alert').filter({hasText: v.failed}),
  ).toContainText(v.failed)
  await page.unroute('**/api/note-vault')
  // A different client applies a subsequent independently signed change.
  await rotateFromRecovery(page, recovery)
  await page.getByRole('button', {name: v.reconcile, exact: true}).click()
  await expect(
    page.getByRole('status').filter({hasText: v.replacementHistorical}),
  ).toBeVisible()
  expect(await intentRows(page)).toHaveLength(0)
  const final = (await (await page.request.get('/api/note-vault')).json())
    .vault as ConfirmedVault
  expect(final.recoveryWrapper).toEqual(original.recoveryWrapper)
  expect(final.authorization).toEqual(original.authorization)
  await page.getByRole('button', {name: v.useRecovery, exact: true}).click()
  await page.getByLabel(v.recoveryKey, {exact: true}).fill(recovery)
  await page.getByRole('button', {name: v.unlock, exact: true}).click()
  await expect(
    page.getByRole('button', {name: v.lock, exact: true}),
  ).toBeVisible()
})

test('primary replacement fails closed when durable browser storage fails', async ({
  page,
}) => {
  test.setTimeout(120000)
  const {phrase} = await setup(page)
  const dialog = (await openCredentials(page))!
  await dialog.getByLabel(v.passphrase, {exact: true}).fill(phrase)
  await dialog
    .getByRole('button', {name: v.replacePassphrase, exact: true})
    .click()
  const nextPhrase = await dialog.locator('p.font-mono').first().innerText()
  await page.evaluate(() => {
    const original = IDBObjectStore.prototype.put
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === 'intents')
        throw new DOMException('Simulated quota failure', 'QuotaExceededError')
      return original.apply(this, args)
    }
  })
  let patches = 0
  page.on('request', (request) => {
    if (request.method() === 'PATCH') patches++
  })
  await dialog
    .getByLabel(v.replacementConfirmation, {exact: true})
    .fill(nextPhrase)
  await dialog
    .getByRole('button', {name: v.confirmReplacement, exact: true})
    .click()
  await expect(
    dialog.getByRole('alert').filter({hasText: v.failed}),
  ).toContainText(v.failed)
  await dialog.getByRole('button', {name: editor.close, exact: true}).click()
  expect(patches).toBe(0)
  expect(await intentRows(page)).toHaveLength(0)
  await page.reload()
  await page.getByLabel(v.passphrase, {exact: true}).fill(phrase)
  await page.getByRole('button', {name: v.unlock, exact: true}).click()
  await expect(
    page.getByRole('button', {name: v.lock, exact: true}),
  ).toBeVisible()
})
test('a competing tab cannot overwrite a saved intent or send its different replacement', async ({
  page,
  context,
}) => {
  test.setTimeout(120000)
  const {recovery} = await setup(page)
  const other = await context.newPage()
  try {
    await other.goto('/en/collection/encrypted')
    const firstPhrase = await prepare(page, recovery)
    const otherPhrase = await prepare(other, recovery)
    // Preparing in another page must not erase this page's sealed draft.
    let patches = 0
    await page.route('**/api/note-vault', (route) =>
      route.request().method() === 'PATCH'
        ? route.abort('failed')
        : route.continue(),
    )
    await page
      .getByLabel(v.replacementConfirmation, {exact: true})
      .fill(firstPhrase)
    await page
      .getByRole('button', {name: v.confirmReplacement, exact: true})
      .click()
    await expect(
      page.getByRole('alert').filter({hasText: v.failed}),
    ).toContainText(v.failed)
    const before = await intentRows(page)
    other.on('request', (request) => {
      if (request.method() === 'PATCH') patches++
    })
    await other
      .getByLabel(v.replacementConfirmation, {exact: true})
      .fill(otherPhrase)
    await other
      .getByRole('button', {name: v.confirmReplacement, exact: true})
      .click()
    await expect(
      other.getByRole('button', {name: v.retryReplacement, exact: true}),
    ).toBeVisible()
    await expect(other.getByText(v.replacementPending)).toBeVisible()
    expect(patches).toBe(0)
    expect(await intentRows(other)).toEqual(before)
  } finally {
    await other.close()
  }
})

test('vault invalidation cancels a replacement waiting for the browser write lock', async ({
  page,
}) => {
  test.setTimeout(120000)
  const {recovery} = await setup(page)
  const phrase = await prepare(page, recovery)
  const vault = (await (await page.request.get('/api/note-vault')).json())
    .vault as ConfirmedVault
  const lockName = `eton-note-writes:${vault.ownerId}`
  await page.evaluate(async (name) => {
    await new Promise<void>((acquired) => {
      void navigator.locks.request(
        name,
        () =>
          new Promise<void>((release) => {
            window.addEventListener(
              'release-test-write-lock',
              () => release(),
              {once: true},
            )
            acquired()
          }),
      )
    })
  }, lockName)
  let patches = 0
  page.on('request', (request) => {
    if (request.method() === 'PATCH') patches++
  })
  await page.getByLabel(v.replacementConfirmation, {exact: true}).fill(phrase)
  await page
    .getByRole('button', {name: v.confirmReplacement, exact: true})
    .click()
  await expect
    .poll(() =>
      page.evaluate(
        async (name) =>
          (await navigator.locks.query()).pending?.some(
            (lock) => lock.name === name,
          ),
        lockName,
      ),
    )
    .toBe(true)
  await page.evaluate((ownerId) => {
    window.dispatchEvent(
      new CustomEvent('eton-vault-invalidated', {detail: ownerId}),
    )
    window.dispatchEvent(new Event('release-test-write-lock'))
  }, vault.ownerId)
  await expect(
    page.getByRole('alert').filter({hasText: v.failed}),
  ).toContainText(v.failed)
  expect(patches).toBe(0)
  expect(await intentRows(page)).toHaveLength(0)
  // The sealed draft survives a lock so it can be resumed; its secrets do not.
  await expect(
    page.getByLabel(v.replacementConfirmation, {exact: true}),
  ).toHaveValue('')
  await expect(page.getByText(phrase, {exact: true})).toHaveCount(0)
})

test('a passphrase to passkey replacement keeps focus inside the open dialog', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(120_000)
  const {session, authenticatorId} = await virtualAuthenticator(context, page)
  try {
    const {phrase} = await setup(page)
    const dialog = (await openCredentials(page))!
    await dialog.getByLabel(v.passphrase, {exact: true}).fill(phrase)
    await dialog
      .getByRole('button', {name: v.replacePasskey, exact: true})
      .click()
    const confirm = dialog.getByRole('button', {
      name: v.confirmReplacement,
      exact: true,
    })
    await expect(confirm).toBeFocused()
    await confirm.click()
    await expect(
      dialog.getByRole('status').filter({hasText: v.replacementChanged}),
    ).toBeVisible()
    await expect(
      dialog.getByRole('button', {name: v.replacePasskey, exact: true}),
    ).toBeFocused()
    expect(noteApp.ownerId).toBeTruthy()
  } finally {
    await session.send('WebAuthn.removeVirtualAuthenticator', {authenticatorId})
    await session.detach()
  }
})

test('an online vault read overtaken by a cache fallback is not answered from the cache', async ({
  page,
  noteApp,
}) => {
  const {recovery} = await setup(page)
  const nextPhrase = await prepare(page, recovery)
  await page
    .getByLabel(v.replacementConfirmation, {exact: true})
    .fill(nextPhrase)
  let answer = () => {}
  const held = new Promise<void>((resolve) => (answer = resolve))
  let reads = 0
  await page.route('**/api/note-vault', async (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    if (++reads > 1) return route.abort('failed')
    const response = await route.fetch()
    await held
    await route.fulfill({response})
  })
  await page
    .getByRole('button', {name: v.confirmReplacement, exact: true})
    .click()
  await expect.poll(() => reads).toBe(1)
  // A reconnect starts a second read, which fails and falls back to the cache.
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect.poll(() => reads).toBe(2)
  await page.waitForTimeout(500)
  answer()
  await expect(
    page.getByRole('status').filter({hasText: v.replacementChanged}),
  ).toBeVisible()
  const current = (await (await page.request.get('/api/note-vault')).json())
    .vault as ConfirmedVault
  expect(await cachedVault(page, noteApp.ownerId)).toMatchObject({
    revision: current.revision,
    primaryWrapper: current.primaryWrapper,
  })
  await page
    .getByRole('dialog', {name: v.credentialSettings, exact: true})
    .getByRole('button', {name: editor.close, exact: true})
    .click()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  await page.getByLabel(v.passphrase, {exact: true}).fill(nextPhrase)
  await page.getByRole('button', {name: v.unlock, exact: true}).click()
  await expect(
    page.getByRole('button', {name: v.lock, exact: true}),
  ).toBeVisible()
})

test('an online vault read overtaken by a failed background read still applies', async ({
  page,
  noteApp,
}) => {
  const {recovery} = await setup(page)
  const nextPhrase = await prepare(page, recovery)
  await page
    .getByLabel(v.replacementConfirmation, {exact: true})
    .fill(nextPhrase)
  let answer = () => {}
  const held = new Promise<void>((resolve) => (answer = resolve))
  let reads = 0
  await page.route('**/api/note-vault', async (route) => {
    const request = route.request()
    if (request.method() !== 'GET') return route.continue()
    if (new URL(request.url()).searchParams.has('operationId'))
      return route.continue()
    if (++reads === 1) {
      const response = await route.fetch()
      await held
      await route.fulfill({response})
      return
    }
    await route.fulfill({status: 503, json: {status: 'retryable_error'}})
  })
  await page
    .getByRole('button', {name: v.confirmReplacement, exact: true})
    .click()
  await expect.poll(() => reads).toBe(1)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect.poll(() => reads).toBe(2)
  await page.waitForTimeout(500)
  answer()
  await expect(
    page.getByRole('status').filter({hasText: v.replacementChanged}),
  ).toBeVisible()
  const current = (await (await page.request.get('/api/note-vault')).json())
    .vault as ConfirmedVault
  expect(await cachedVault(page, noteApp.ownerId)).toMatchObject({
    revision: current.revision,
    primaryWrapper: current.primaryWrapper,
  })
  await page
    .getByRole('dialog', {name: v.credentialSettings, exact: true})
    .getByRole('button', {name: editor.close, exact: true})
    .click()
  await page.getByRole('button', {name: v.lock, exact: true}).click()
  await page.getByLabel(v.passphrase, {exact: true}).fill(nextPhrase)
  await page.getByRole('button', {name: v.unlock, exact: true}).click()
  await expect(
    page.getByRole('button', {name: v.lock, exact: true}),
  ).toBeVisible()
})

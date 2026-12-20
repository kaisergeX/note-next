import {clampAbortTimeouts} from './encryption-fixtures'
import {test, expect} from './fixtures'
import type {BrowserContext, Page} from '@playwright/test'
import postgres from 'postgres'
import type {SignedReplacement} from '../../lib/notes/encryption/authorization'
import messages from '../../dictionaries/en.json' with {type: 'json'}
import type {ConfirmedVault} from '../../lib/notes/encryption/runtime'
const v = messages.note.vault
const editor = messages.note.encryptedEditor
function closedEnrollmentOrigin() {
  const origin = new URL(process.env.NOTES_CLOSED_ENROLLMENT_ORIGIN!)
  expect(origin.protocol).toBe('http:')
  expect(origin.hostname).toBe(new URL(process.env.NOTES_TEST_ORIGIN!).hostname)
  return origin.origin
}
const registrationRequests = (vaultId: string) => [
  {operation: 'register-options', vaultId},
  {
    operation: 'register-verify',
    ceremonyId: crypto.randomUUID(),
    response: {
      id: 'AA',
      rawId: 'AA',
      type: 'public-key',
      clientExtensionResults: {},
      response: {clientDataJSON: 'AA', attestationObject: 'AA'},
    },
  },
]
// Use a local preview sharing the fixture DB/auth secret with BOTH enrollment
// and creation flags disabled. The stress suite's creation-only origin is separate.
test('closed enrollment and creation refuse new-account registration and replacement', async ({
  page,
  noteApp,
}) => {
  test.skip(
    !process.env.NOTES_CLOSED_ENROLLMENT_ORIGIN,
    'Set NOTES_CLOSED_ENROLLMENT_ORIGIN to a preview with both NOTE_ENCRYPTION_ENROLLMENT_ENABLED and NOTE_ENCRYPTION_CREATION_ENABLED false.',
  )
  const origin = closedEnrollmentOrigin()
  const headers = {origin, 'x-note-encryption-protocol': '1'}
  const before = await page.request.get(`${origin}/api/note-vault`)
  expect(before.ok()).toBe(true)
  expect((await before.json()).vault).toBeNull()
  for (const data of registrationRequests(crypto.randomUUID())) {
    const response = await page.request.post(
      `${origin}/api/note-vault/passkey`,
      {
        headers,
        data,
      },
    )
    expect(response.ok()).toBe(true)
    expect(await response.json()).toEqual({status: 'disabled'})
  }
  const replacement = await page.request.patch(`${origin}/api/note-vault`, {
    headers,
    data: {},
  })
  expect(replacement.status()).toBe(200)
  expect(await replacement.json()).toEqual({status: 'invalid_input'})
  const after = await page.request.get(`${origin}/api/note-vault`)
  expect(after.ok()).toBe(true)
  expect((await after.json()).vault).toBeNull()
  expect(noteApp.ownerId).toBeTruthy()

  // The closed view shows no setup, so it has no verification state to ask for.
  let reads = 0
  page.on('request', (request) => {
    if (request.url() === `${origin}/api/note-vault`) reads++
  })
  await page.goto(`${origin}/en/collection/encrypted`)
  await expect(page.getByText(v.disabled, {exact: true})).toBeVisible()
  await page.waitForTimeout(1000)
  expect(reads).toBe(1)
})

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

async function prepareEnrollment(page: Page) {
  await page.goto('/en/collection/encrypted')
  await page.getByRole('button', {name: v.setupPasskey, exact: true}).click()
  await expect(
    page.getByRole('button', {name: v.continueToVerify, exact: true}),
  ).toBeVisible()
  await page.getByRole('button', {name: v.reveal, exact: true}).click()
  const kit = await page.locator('p.font-mono').last().innerText()
  await page
    .getByRole('button', {name: v.continueToVerify, exact: true})
    .click()
  await page.getByRole('button', {name: v.verifyPasskey, exact: true}).click()
  await expect(
    page
      .getByRole('group', {name: v.passkeyLabel, exact: true})
      .getByRole('button', {name: v.verifyPasskey, exact: true}),
  ).toBeHidden()
  await page.getByRole('textbox', {name: v.recoveryKey, exact: true}).fill(kit)
  await page.getByRole('button', {name: v.verifyRecovery, exact: true}).click()
  await expect(
    page.getByRole('button', {name: v.verifyRecovery, exact: true}),
  ).toBeHidden()
  return kit
}

async function enroll(page: Page) {
  const kit = await prepareEnrollment(page)
  await page.getByRole('button', {name: v.activate, exact: true}).click()
  return kit
}

// Replacement controls live only in the credentials dialog, which is mounted
// while unlocked. Bring the vault there before touching those controls.
async function openCredentials(page: Page) {
  const unlock = page.getByRole('button', {name: v.unlock, exact: true})
  // A reload rehydrates before the vault controls mount; wait for either state.
  await expect
    .poll(
      async () =>
        (await unlock.isVisible()) ||
        (await page
          .getByRole('button', {name: v.lock, exact: true})
          .isVisible()),
    )
    .toBe(true)
  if (await unlock.isVisible()) {
    const passkey = page.getByRole('button', {name: v.usePasskey, exact: true})
    if (await passkey.isVisible()) await passkey.click()
    await unlock.click()
    await expect(
      page.getByRole('button', {name: v.lock, exact: true}),
    ).toBeVisible()
  }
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
}

async function closeCredentials(page: Page) {
  const dialog = page.getByRole('dialog', {
    name: v.credentialSettings,
    exact: true,
  })
  if (await dialog.isVisible()) {
    await dialog.getByRole('button', {name: editor.close, exact: true}).click()
    await expect(dialog).toBeHidden()
  }
}

test('an expired uncommitted setup can restart in the same tab', async ({
  page,
  context,
  noteApp,
}) => {
  const {session, authenticatorId} = await virtualAuthenticator(context, page)
  const sql = postgres(process.env.DATABASE_URL!, {max: 1})
  try {
    await page.setViewportSize({width: 390, height: 844})
    await prepareEnrollment(page)
    await page.route('**/api/note-vault', async (route) => {
      if (route.request().method() === 'POST') await route.abort('failed')
      else await route.continue()
    })
    await page.getByRole('button', {name: v.activate, exact: true}).click()
    await expect(
      page.getByRole('alert').filter({hasText: v.setupFailed}),
    ).toBeVisible()
    await page.unroute('**/api/note-vault')
    const expired = await sql`
      update note_passkeys set provisional_expires_at = now() - interval '1 minute'
      where owner_id = ${noteApp.ownerId} and provisional_expires_at is not null
    `
    expect(expired.count).toBe(1)
    await page.getByRole('button', {name: v.retrySetup, exact: true}).click()
    const expiredAlert = page
      .getByRole('alert')
      .filter({hasText: v.setupPasskeyExpired})
    const restart = page.getByRole('button', {name: v.restart, exact: true})
    await expect(restart).toBeFocused()
    await expect(expiredAlert).toBeInViewport()
    // The server no longer has that passkey, also after a reload.
    const verifyAgain = page.getByRole('button', {
      name: v.verifyPasskey,
      exact: true,
    })
    await expect(verifyAgain).toHaveCount(0)
    await page.reload()
    await expect(expiredAlert).toBeVisible()
    await expect(verifyAgain).toHaveCount(0)
    await restart.press('Enter')
    await expect(expiredAlert).toHaveCount(0)
    await expect(
      page.getByRole('button', {name: v.setup, exact: true}),
    ).toBeVisible()
    await expect(
      page.getByRole('button', {name: v.setupPasskey, exact: true}),
    ).toBeFocused()
  } finally {
    await sql.end()
    await session.send('WebAuthn.removeVirtualAuthenticator', {authenticatorId})
    await session.detach()
  }
})

for (const earlier of ['none', 'unknown'] as const) {
  test(`a cancelled setup passkey prompt keeps the earlier outcome (${earlier})`, async ({
    page,
    context,
    noteApp,
  }) => {
    const {session, authenticatorId} = await virtualAuthenticator(context, page)
    const sql = postgres(process.env.DATABASE_URL!, {max: 1})
    const activate = page.getByRole('button', {name: v.activate, exact: true})
    const retry = page.getByRole('button', {name: v.retrySetup, exact: true})
    const restart = page.getByRole('button', {name: v.restart, exact: true})
    const failed = page.getByRole('alert').filter({hasText: v.setupFailed})
    const submit = earlier === 'unknown' ? retry : activate
    try {
      await prepareEnrollment(page)
      if (earlier === 'unknown') {
        await page.route('**/api/note-vault', async (route) => {
          if (route.request().method() === 'POST') await route.abort('failed')
          else await route.continue()
        })
        await activate.click()
        await expect(failed).toBeVisible()
        await page.unroute('**/api/note-vault')
      }
      // A stale verification makes the server ask for the passkey again.
      const stale = await sql`
        update note_passkeys set verified_at = now() - interval '11 minutes'
        where owner_id = ${noteApp.ownerId}
      `
      expect(stale.count).toBe(1)
      await page.evaluate(() => {
        const get = navigator.credentials.get
        navigator.credentials.get = () => {
          navigator.credentials.get = get
          return Promise.reject(
            new DOMException('Cancelled', 'NotAllowedError'),
          )
        }
      })
      const answered = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          response.url().endsWith('/api/note-vault'),
      )
      await submit.click()
      expect((await (await answered).json()).status).toBe(
        'passkey_assertion_required',
      )
      await expect(failed).toBeVisible()
      await expect(submit).toBeEnabled()
      await expect(restart).toHaveCount(earlier === 'none' ? 1 : 0)
      await submit.click()
      await expect(
        page.getByText(earlier === 'none' ? v.created : v.reconciled, {
          exact: true,
        }),
      ).toBeVisible()
      const current = await page.request.get('/api/note-vault')
      expect((await current.json()).vault).toMatchObject({
        ownerId: noteApp.ownerId,
      })
    } finally {
      await sql.end()
      await session.send('WebAuthn.removeVirtualAuthenticator', {
        authenticatorId,
      })
      await session.detach()
    }
  })
}

test('overlapping passkey assertions remain usable and abandoned registrations release capacity', async ({
  page,
  context,
  noteApp,
}) => {
  const {session, authenticatorId} = await virtualAuthenticator(context, page)
  const sql = postgres(process.env.DATABASE_URL!, {max: 1})
  const endpoint = '/api/note-vault/passkey'
  const headers = {
    origin: new URL(process.env.NOTES_TEST_ORIGIN!).origin,
    'x-note-encryption-protocol': '1',
  }
  const ceremony = async (data: Record<string, unknown>) => {
    const response = await page.request.post(endpoint, {headers, data})
    expect(response.ok()).toBe(true)
    return response.json()
  }
  try {
    await enroll(page)
    const lock = page.getByRole('button', {name: v.lock, exact: true})
    const unlock = page.getByRole('button', {name: v.unlock, exact: true})
    await expect(unlock).toBeVisible()
    const {vault} = (await (
      await page.request.get('/api/note-vault')
    ).json()) as {
      vault: ConfirmedVault
    }
    const [rpId, credentialId] = vault.primaryWrapper.passkeyBinding!
    const assertion = {
      operation: 'assertion-options',
      vaultId: vault.id,
      credentialId,
    }
    const first = await ceremony(assertion)
    const second = await ceremony(assertion)
    expect(first).toMatchObject({status: 'success', options: {rpId}})
    expect(second).toMatchObject({status: 'success', options: {rpId}})
    expect(second.ceremonyId).not.toBe(first.ceremonyId)

    for (const options of [first, second]) {
      await page.route('**/api/note-vault/passkey', async (route) => {
        if (route.request().postDataJSON().operation === 'assertion-options')
          await route.fulfill({json: options})
        else await route.continue()
      })
      const [verified] = await Promise.all([
        page.waitForRequest(
          (request) =>
            new URL(request.url()).pathname === endpoint &&
            request.method() === 'POST' &&
            request.postDataJSON().operation === 'assertion-verify',
        ),
        unlock.click(),
      ])
      await expect(lock).toBeVisible()
      const proof = verified.postDataJSON()
      expect(proof.ceremonyId).toBe(options.ceremonyId)
      expect(await ceremony(proof)).toEqual({status: 'invalid_input'})
      await page.unroute('**/api/note-vault/passkey')
      await lock.click()
    }

    await openCredentials(page)
    await page
      .getByRole('button', {name: v.replacePasskey, exact: true})
      .click()
    await page
      .getByRole('button', {name: v.cancelReplacement, exact: true})
      .click()
    const [abandoned] = await sql`
      select credential_id from note_passkeys
      where owner_id = ${noteApp.ownerId} and provisional_expires_at > now()
    `
    expect(abandoned?.credential_id).toBeTruthy()
    expect(abandoned.credential_id).not.toBe(credentialId)
    const register = {operation: 'register-options', vaultId: vault.id}
    for (let i = 0; i < 7; i++)
      expect(await ceremony(register)).toMatchObject({status: 'success'})
    // With every slot taken, the oldest cancelled prompt gives way.
    expect(await ceremony(register)).toMatchObject({status: 'success'})
    await closeCredentials(page)
    await lock.click()
    await unlock.click()
    await expect(lock).toBeVisible()
    await lock.click()

    await sql`
      update note_passkeys set provisional_expires_at = now() - interval '1 minute'
      where owner_id = ${noteApp.ownerId} and credential_id = ${abandoned.credential_id}
    `
    expect(
      await ceremony({...assertion, credentialId: abandoned.credential_id}),
    ).toEqual({
      status: 'passkey_unavailable',
    })
    expect(await ceremony(register)).toMatchObject({status: 'success'})
    const remaining = await sql`
      select credential_id, provisional_expires_at from note_passkeys
      where owner_id = ${noteApp.ownerId}
    `
    expect([...remaining]).toEqual([
      {credential_id: credentialId, provisional_expires_at: null},
    ])
    await unlock.click()
    await expect(lock).toBeVisible()
  } finally {
    await sql.end()
    await session.send('WebAuthn.removeVirtualAuthenticator', {authenticatorId})
    await session.detach()
  }
})

test('virtual authenticator PRF enrollment, signed replacement, reconciliation and cancellation', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(180000)
  const {session, authenticatorId} = await virtualAuthenticator(context, page)
  const requests: string[] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' || request.method() === 'PATCH')
      requests.push(request.postData() ?? '')
  })
  try {
    const kit = await enroll(page)
    await expect(
      page.getByRole('button', {name: v.unlock, exact: true}),
    ).toBeVisible()
    // Credential controls stay behind unlock plus the credentials dialog.
    await expect(
      page.getByRole('button', {name: v.replacePasskey, exact: true}),
    ).toHaveCount(0)
    await expect(
      page.getByRole('button', {name: v.reconcile, exact: true}),
    ).toHaveCount(0)
    await expect(page.getByLabel(v.passphrase, {exact: true})).not.toBeVisible()
    await page.getByRole('button', {name: v.unlock, exact: true}).click()
    await expect(
      page.getByRole('button', {name: v.lock, exact: true}),
    ).toBeVisible()
    await page.getByRole('button', {name: v.lock, exact: true}).click()
    await page.getByRole('button', {name: v.unlock, exact: true}).click()
    await expect(
      page.getByRole('button', {name: v.lock, exact: true}),
    ).toBeVisible()
    await page.getByRole('button', {name: v.lock, exact: true}).click()
    await page.getByRole('button', {name: v.useRecovery, exact: true}).click()
    await expect(
      page.getByRole('button', {name: v.usePasskey, exact: true}),
    ).toBeVisible()
    await page.getByLabel(v.recoveryKey, {exact: true}).fill(kit)
    await page.getByRole('button', {name: v.unlock, exact: true}).click()
    await expect(
      page.getByRole('button', {name: v.lock, exact: true}),
    ).toBeVisible()
    await page.getByRole('button', {name: v.lock, exact: true}).click()
    await page.reload()
    const before = await page.request.get('/api/note-vault')
    expect(before.ok()).toBe(true)
    const {vault} = (await before.json()) as {vault: ConfirmedVault}
    // Send the unchanged sealed wrapper through the real guarded route.
    const refused = await page.request.patch('/api/note-vault', {
      headers: {
        origin: new URL(page.url()).origin,
        'x-note-encryption-protocol': '1',
      },
      data: {
        operationId: crypto.randomUUID(),
        expectedRevision: vault.revision,
        primaryWrapper: vault.primaryWrapper,
      },
    })
    expect(refused.status()).toBe(200)
    expect(await refused.json()).toEqual({status: 'invalid_input'})
    const unchanged = await page.request.get('/api/note-vault')
    expect(unchanged.ok()).toBe(true)
    expect((await unchanged.json()).vault).toEqual(vault)
    // Existing authorization-v1 vaults may enroll replacement credentials;
    // a ceremony for a different vault and an invented ceremony remain invalid.
    for (const data of registrationRequests(crypto.randomUUID())) {
      const registration = await page.request.post('/api/note-vault/passkey', {
        headers: {
          origin: new URL(page.url()).origin,
          'x-note-encryption-protocol': '1',
        },
        data,
      })
      expect(registration.ok()).toBe(true)
      expect(await registration.json()).toEqual({status: 'invalid_input'})
    }

    let browserPatches = 0
    page.on('request', (request) => {
      if (
        request.method() === 'PATCH' &&
        new URL(request.url()).pathname === '/api/note-vault'
      )
        browserPatches++
    })
    const historicalCases = [
      {
        operationId: crypto.randomUUID(),
        primaryWrapper: vault.primaryWrapper,
        active: false,
      },
      {
        operationId: vault.lastOperationId,
        primaryWrapper: {
          ...vault.primaryWrapper,
          wrapperId: crypto.randomUUID(),
        },
        active: false,
      },
      {
        operationId: vault.lastOperationId,
        primaryWrapper: vault.primaryWrapper,
        active: true,
      },
    ]
    for (const historical of historicalCases) {
      // Synthetic preupgrade local state uses existing ciphertext only.
      await page.evaluate(
        ({ownerId, vault, historical}) => {
          sessionStorage.setItem(
            `eton-provisional-vault:${ownerId}:replacement`,
            JSON.stringify({
              operationId: historical.operationId,
              expectedRevision: vault.revision,
              primaryWrapper: historical.primaryWrapper,
              submitted: true,
            }),
          )
        },
        {ownerId: noteApp.ownerId, vault, historical},
      )
      await page.reload()
      // Old pending state cannot block the authoritative passkey.
      await page.getByRole('button', {name: v.unlock, exact: true}).click()
      await expect(
        page.getByRole('button', {name: v.lock, exact: true}),
      ).toBeVisible()
      await page.getByRole('button', {name: v.lock, exact: true}).click()
      if (historical.active) {
        await page.route('**/api/note-vault', (route) => route.abort('failed'))
        await openCredentials(page)
        await page.getByRole('button', {name: v.reconcile, exact: true}).click()
        await expect(
          page.getByRole('alert').filter({hasText: v.failed}),
        ).toBeVisible()
        await expect(
          page.getByText(v.replacementCheck, {exact: true}),
        ).toBeVisible()
        await page.unroute('**/api/note-vault')
      }
      await openCredentials(page)
      await page.getByRole('button', {name: v.reconcile, exact: true}).click()
      await expect(
        page.getByRole('status').filter({
          hasText: historical.active
            ? v.replacementActive
            : v.replacementInactive,
        }),
      ).toBeVisible()
      expect(
        await page.evaluate(
          (ownerId) =>
            sessionStorage.getItem(
              `eton-provisional-vault:${ownerId}:replacement`,
            ),
          noteApp.ownerId,
        ),
      ).toBeNull()
      expect(browserPatches).toBe(0)
    }
    if (process.env.NOTES_CLOSED_ENROLLMENT_ORIGIN) {
      // The same authenticator must still open the vault after enrollment closes.
      await page.goto(closedEnrollmentOrigin() + '/en/collection/encrypted')
    }
    const replacementOptions = await page.request.post(
      new URL('/api/note-vault/passkey', page.url()).href,
      {
        headers: {
          origin: new URL(page.url()).origin,
          'x-note-encryption-protocol': '1',
        },
        data: {operation: 'register-options', vaultId: vault.id},
      },
    )
    expect(replacementOptions.ok()).toBe(true)
    expect(await replacementOptions.json()).toMatchObject({status: 'success'})
    await closeCredentials(page)
    const lockButton = page.getByRole('button', {name: v.lock, exact: true})
    if (await lockButton.isVisible()) await lockButton.click()
    await page.getByRole('button', {name: v.unlock, exact: true}).click()
    await expect(
      page.getByRole('button', {name: v.lock, exact: true}),
    ).toBeVisible()
    await openCredentials(page)
    await page
      .getByRole('button', {name: v.replacePasskey, exact: true})
      .click()
    await expect(
      page.getByRole('button', {name: v.confirmReplacement, exact: true}),
    ).toBeFocused()
    await page
      .getByRole('button', {name: v.cancelReplacement, exact: true})
      .click()
    expect(browserPatches).toBe(0)
    await closeCredentials(page)
    await page.getByRole('button', {name: v.lock, exact: true}).click()
    await page.getByRole('button', {name: v.unlock, exact: true}).click()
    await expect(
      page.getByRole('button', {name: v.lock, exact: true}),
    ).toBeVisible()
    await page.getByRole('button', {name: v.lock, exact: true}).click()
    await page.getByRole('button', {name: v.useRecovery, exact: true}).click()
    await page.getByLabel(v.recoveryKey, {exact: true}).fill(kit)
    await openCredentials(page)
    await page
      .getByRole('button', {name: v.replacePasskey, exact: true})
      .click()
    const confirm = page.getByRole('button', {
      name: v.confirmReplacement,
      exact: true,
    })
    await expect(confirm).toBeFocused()
    const [patch] = await Promise.all([
      page.waitForRequest(
        (request) =>
          request.method() === 'PATCH' &&
          new URL(request.url()).pathname === '/api/note-vault',
      ),
      page.keyboard.press('Enter'),
    ])
    await expect(
      page.getByRole('status').filter({hasText: v.replacementChanged}),
    ).toBeVisible()
    // Replacement now happens while unlocked: the vault stays open and focus
    // is not moved to the unlock control. Verify the new terminal state.
    await expect(
      page.getByRole('button', {name: v.lock, exact: true}),
    ).toBeVisible()
    await expect(
      page.getByRole('button', {name: v.unlock, exact: true}),
    ).toHaveCount(0)
    const signed = patch.postDataJSON()
    expect(signed).toMatchObject({
      expectedRevision: vault.revision,
      signature: expect.any(String),
      primaryWrapper: {purpose: 'passkey'},
    })
    const operation = await page.request.get(
      new URL(`/api/note-vault?operationId=${signed.operationId}`, page.url())
        .href,
    )
    const {vault: replaced, receipt} = await operation.json()
    expect(receipt).toMatchObject({
      operationId: signed.operationId,
      appliedRevision: replaced.revision,
    })
    expect(replaced.revision).not.toBe(vault.revision)
    expect(replaced.primaryWrapper).toEqual(signed.primaryWrapper)
    expect(replaced.primaryWrapper.passkeyBinding[1]).not.toBe(
      vault.primaryWrapper.passkeyBinding![1],
    )
    expect(replaced.recoveryWrapper).toEqual(vault.recoveryWrapper)
    expect(replaced.authorization).toEqual(vault.authorization)
    const oldCredential = await page.request.post(
      new URL('/api/note-vault/passkey', page.url()).href,
      {
        headers: {
          origin: new URL(page.url()).origin,
          'x-note-encryption-protocol': '1',
        },
        data: {
          operation: 'assertion-options',
          vaultId: vault.id,
          credentialId: vault.primaryWrapper.passkeyBinding![1],
        },
      },
    )
    expect(await oldCredential.json()).toMatchObject({status: 'success'})
    await page.reload()
    await page.getByRole('button', {name: v.unlock, exact: true}).click()
    await expect(
      page.getByRole('button', {name: v.lock, exact: true}),
    ).toBeVisible()
    expect(browserPatches).toBe(1)
    const all = requests.join('\n')
    expect(all).not.toContain(kit)
    expect(all).not.toContain('"prf"')
    expect(all).not.toContain('"results"')
    expect(all).not.toContain('"first"')
    await page.getByRole('button', {name: v.lock, exact: true}).click()
    await page.evaluate(() => {
      navigator.credentials.get = async () => {
        throw new DOMException('Cancelled', 'NotAllowedError')
      }
    })
    await page.getByRole('button', {name: v.unlock, exact: true}).click()
    await expect(
      page.getByRole('alert').filter({hasText: v.failed}),
    ).toBeVisible()
    await expect(
      page.getByRole('button', {name: v.lock, exact: true}),
    ).not.toBeVisible()
    expect(noteApp.ownerId).toBeTruthy()
  } finally {
    await session.send('WebAuthn.removeVirtualAuthenticator', {authenticatorId})
    await session.detach()
  }
})

for (const scenario of ['uncommitted', 'committed', 'expired'] as const) {
  test(`retry a passkey replacement with expired verification (${scenario})`, async ({
    page,
    context,
    noteApp,
  }) => {
    const {session, authenticatorId} = await virtualAuthenticator(context, page)
    const sql = postgres(process.env.DATABASE_URL!, {max: 1})
    const committed = scenario === 'committed'
    try {
      const kit = await enroll(page)
      await page.getByRole('button', {name: v.useRecovery, exact: true}).click()
      await page.getByLabel(v.recoveryKey, {exact: true}).fill(kit)
      await openCredentials(page)
      await page
        .getByRole('button', {name: v.replacePasskey, exact: true})
        .click()
      let signed: SignedReplacement | undefined
      await page.route('**/api/note-vault', async (route) => {
        if (route.request().method() !== 'PATCH') return route.continue()
        signed = route.request().postDataJSON()
        if (committed) {
          const response = await route.fetch()
          expect((await response.json()).status).toBe('success')
        }
        await route.abort('failed')
      })
      await page
        .getByRole('button', {name: v.confirmReplacement, exact: true})
        .click()
      await expect(
        page.getByRole('alert').filter({hasText: v.failed}),
      ).toBeVisible()
      await page.unroute('**/api/note-vault')
      expect(signed).toBeDefined()
      const credentialId = signed!.primaryWrapper.passkeyBinding![1]
      const expired = await sql`
        update note_passkeys set verified_at = now() - interval '11 minutes'
        where owner_id = ${noteApp.ownerId} and credential_id = ${credentialId}
      `
      expect(expired.count).toBe(1)
      if (scenario === 'expired') {
        await sql`
          update note_passkeys set provisional_expires_at = now() - interval '1 minute'
          where owner_id = ${noteApp.ownerId} and credential_id = ${credentialId}
        `
        await page.reload()
        await openCredentials(page)
        await page
          .getByRole('button', {name: v.retryReplacement, exact: true})
          .click()
        await expect(
          page
            .getByRole('alert')
            .filter({hasText: v.replacementPasskeyExpired}),
        ).toBeVisible()
        await page
          .getByRole('button', {name: v.forgetReplacement, exact: true})
          .click()
        await expect(
          page.getByText(v.replacementForgotten, {exact: true}),
        ).toBeVisible()
        await closeCredentials(page)
        await page.getByRole('button', {name: v.lock, exact: true}).click()
        await page.getByRole('button', {name: v.unlock, exact: true}).click()
        await expect(
          page.getByRole('button', {name: v.lock, exact: true}),
        ).toBeVisible()
        return
      }
      await page.reload()
      // Unlock before the listener starts so its passkey assertion is not
      // counted as part of the retry.
      await openCredentials(page)
      const assertions: string[] = []
      const patches: unknown[] = []
      page.on('request', (request) => {
        const path = new URL(request.url()).pathname
        if (path === '/api/note-vault' && request.method() === 'PATCH')
          patches.push(request.postDataJSON())
        if (path === '/api/note-vault/passkey' && request.method() === 'POST') {
          const data = request.postDataJSON()
          if (data.operation === 'assertion-options')
            assertions.push(data.credentialId)
        }
      })
      await page
        .getByRole('button', {name: v.retryReplacement, exact: true})
        .click()
      await expect(
        page.getByText(v.replacementActive, {exact: true}),
      ).toBeVisible()
      expect(assertions).toEqual(committed ? [] : [credentialId])
      expect(patches).toEqual(committed ? [signed] : [signed, signed])
      await closeCredentials(page)
      await page.getByRole('button', {name: v.lock, exact: true}).click()
      await page.getByRole('button', {name: v.unlock, exact: true}).click()
      await expect(
        page.getByRole('button', {name: v.lock, exact: true}),
      ).toBeVisible()
    } finally {
      await sql.end()
      await session.send('WebAuthn.removeVirtualAuthenticator', {
        authenticatorId,
      })
      await session.detach()
    }
  })
}

test('a replacement draft whose passkey was dropped cannot be confirmed', async ({
  page,
  context,
  noteApp,
}) => {
  const {session, authenticatorId} = await virtualAuthenticator(context, page)
  const sql = postgres(process.env.DATABASE_URL!, {max: 1})
  try {
    const kit = await enroll(page)
    await page.getByRole('button', {name: v.useRecovery, exact: true}).click()
    await page.getByLabel(v.recoveryKey, {exact: true}).fill(kit)
    await openCredentials(page)
    await page
      .getByRole('button', {name: v.replacePasskey, exact: true})
      .click()
    const confirm = page.getByRole('button', {
      name: v.confirmReplacement,
      exact: true,
    })
    await expect(confirm).toBeVisible()
    const expired = await sql`
      update note_passkeys set provisional_expires_at = now() - interval '1 minute'
      where owner_id = ${noteApp.ownerId} and provisional_expires_at is not null
    `
    expect(expired.count).toBe(1)
    await confirm.click()
    const alert = page
      .getByRole('alert')
      .filter({hasText: v.replacementDraftExpired})
    const cancel = page.getByRole('button', {
      name: v.cancelReplacement,
      exact: true,
    })
    await expect(alert).toBeVisible()
    await expect(cancel).toBeFocused()
    await expect(confirm).toHaveCount(0)
    // Also after a reload, which keeps the draft.
    await page.reload()
    await openCredentials(page)
    await expect(alert).toBeVisible()
    await expect(confirm).toHaveCount(0)
    await cancel.click()
    await expect(alert).toHaveCount(0)
    await expect(
      page.getByRole('button', {name: v.replacePasskey, exact: true}),
    ).toBeVisible()
  } finally {
    await sql.end()
    await session.send('WebAuthn.removeVirtualAuthenticator', {authenticatorId})
    await session.detach()
  }
})

test('offline, passkey unlock says so and the recovery key still works', async ({
  page,
  context,
  noteApp,
}) => {
  const {session, authenticatorId} = await virtualAuthenticator(context, page)
  try {
    const kit = await enroll(page)
    const unlock = page.getByRole('button', {name: v.unlock, exact: true})
    const notice = page.getByText(v.passkeyOffline, {exact: true})
    await expect(unlock).toBeVisible()
    await expect(notice).toHaveCount(0)
    await context.setOffline(true)
    await expect(notice).toBeVisible()
    // The browser can be wrong about this, so the attempt stays possible.
    await expect(unlock).toBeEnabled()
    await context.setOffline(false)
    await expect(notice).toHaveCount(0)
    await context.setOffline(true)
    await page.getByRole('button', {name: v.useRecovery, exact: true}).click()
    await expect(notice).toHaveCount(0)
    await page.getByLabel(v.recoveryKey, {exact: true}).fill(kit)
    await unlock.click()
    await expect(
      page.getByRole('button', {name: v.lock, exact: true}),
    ).toBeVisible()
    expect(noteApp.ownerId).toBeTruthy()
  } finally {
    await context.setOffline(false)
    await session.send('WebAuthn.removeVirtualAuthenticator', {authenticatorId})
    await session.detach()
  }
})
test('missing authenticator PRF cannot activate a vault and offers generated passphrase fallback', async ({
  page,
  context,
  noteApp,
}) => {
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
        hasPrf: false,
      },
    },
  )
  try {
    await page.goto('/en/collection/encrypted')
    await page.getByRole('button', {name: v.setupPasskey, exact: true}).click()
    await expect(
      page.getByRole('alert').filter({hasText: v.setupFailed}),
    ).toBeVisible()
    await expect(
      page.getByRole('button', {name: v.activate, exact: true}),
    ).not.toBeVisible()
    const before = await page.request.get('/api/note-vault')
    expect((await before.json()).vault).toBeNull()
    await page.getByRole('button', {name: v.setup, exact: true}).click()
    const phrase = await page.locator('p.font-mono').first().innerText()
    await page.getByRole('button', {name: v.reveal, exact: true}).click()
    const kit = await page.locator('p.font-mono').last().innerText()
    await page
      .getByRole('button', {name: v.continueToVerify, exact: true})
      .click()
    await page
      .getByRole('textbox', {name: v.passphraseLabel, exact: true})
      .fill(phrase)
    // A sibling-tab lock also clears revealed provisional setup material.
    await page.evaluate((ownerId) => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'eton-vault-lock',
          newValue: JSON.stringify([ownerId, crypto.randomUUID()]),
        }),
      )
    }, noteApp.ownerId)
    await expect(
      page.getByRole('textbox', {name: v.passphraseLabel, exact: true}),
    ).toHaveValue('')
    await expect(page.getByText(phrase, {exact: true})).not.toBeVisible()
    await expect(page.getByText(kit, {exact: true})).not.toBeVisible()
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
      .fill(kit)
    await page
      .getByRole('button', {name: v.verifyRecovery, exact: true})
      .click()
    await expect(
      page.getByRole('button', {name: v.verifyRecovery, exact: true}),
    ).toBeHidden()
    await page.getByRole('button', {name: v.activate, exact: true}).click()
    await page.getByLabel(v.passphrase, {exact: true}).fill(phrase)
    await page.getByRole('button', {name: v.unlock, exact: true}).click()
    await expect(
      page.getByRole('button', {name: v.lock, exact: true}),
    ).toBeVisible()
    const after = await page.request.get('/api/note-vault')
    expect((await after.json()).vault.primaryWrapper.purpose).toBe('passphrase')
    expect(noteApp.ownerId).toBeTruthy()
  } finally {
    await session.send('WebAuthn.removeVirtualAuthenticator', {authenticatorId})
    await session.detach()
  }
})

test('an Enter held on Replace with passkey does not confirm the replacement', async ({
  page,
  context,
  noteApp,
}) => {
  const {session, authenticatorId} = await virtualAuthenticator(context, page)
  try {
    await enroll(page)
    await openCredentials(page)
    const writes: string[] = []
    page.on('request', (request) => {
      if (
        new URL(request.url()).pathname === '/api/note-vault' &&
        request.method() !== 'GET'
      )
        writes.push(request.method())
    })
    const confirm = page.getByRole('button', {
      name: v.confirmReplacement,
      exact: true,
    })

    await page
      .getByRole('button', {name: v.replacePasskey, exact: true})
      .focus()
    await page.keyboard.down('Enter')
    await expect(confirm).toBeFocused()
    // Pressing a held key again sends it as an auto-repeat.
    for (let i = 0; i < 3; i++) await page.keyboard.down('Enter')
    await page.keyboard.up('Enter')
    // A submit marks the button busy at once, so one read is enough.
    expect(await confirm.getAttribute('aria-busy')).toBeNull()
    await expect(confirm).toBeFocused()
    expect(writes).toEqual([])

    // A fresh press on the button still confirms.
    await page.keyboard.press('Enter')
    await expect(
      page.getByRole('status').filter({hasText: v.replacementChanged}),
    ).toBeVisible()
    expect(writes).toContain('PATCH')
    expect(noteApp.ownerId).toBeTruthy()
  } finally {
    await session.send('WebAuthn.removeVirtualAuthenticator', {authenticatorId})
    await session.detach()
  }
})

test('recovery key authorizes passkey replacement when the original passkey is lost', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(120000)
  const first = await virtualAuthenticator(context, page)
  let second: Awaited<ReturnType<typeof virtualAuthenticator>> | undefined
  try {
    const kit = await enroll(page)
    await first.session.send('WebAuthn.removeVirtualAuthenticator', {
      authenticatorId: first.authenticatorId,
    })
    await first.session.detach()
    second = await virtualAuthenticator(context, page)
    await page.reload()
    await page.getByRole('button', {name: v.useRecovery, exact: true}).click()
    await page.getByLabel(v.recoveryKey, {exact: true}).fill(kit)
    await page.getByRole('button', {name: v.unlock, exact: true}).click()
    await expect(
      page.getByRole('button', {name: v.lock, exact: true}),
    ).toBeVisible()
    await page
      .getByRole('button', {name: v.credentialSettings, exact: true})
      .click()
    const dialog = page.getByRole('dialog', {
      name: v.credentialSettings,
      exact: true,
    })
    await expect(dialog).toBeVisible()
    await dialog.getByRole('button', {name: v.useRecovery, exact: true}).click()
    const replacePasskey = dialog.getByRole('button', {
      name: v.replacePasskey,
      exact: true,
    })
    await expect(replacePasskey).toBeDisabled()
    await dialog.getByLabel(v.recoveryKey, {exact: true}).fill(kit)
    await expect(replacePasskey).toBeEnabled()
    await replacePasskey.click()
    await dialog
      .getByRole('button', {name: v.confirmReplacement, exact: true})
      .click()
    await expect(
      dialog.getByRole('status').filter({hasText: v.replacementChanged}),
    ).toBeVisible()
    await closeCredentials(page)
    await page.getByRole('button', {name: v.lock, exact: true}).click()
    await page.reload()
    await page.getByRole('button', {name: v.unlock, exact: true}).click()
    await expect(
      page.getByRole('button', {name: v.lock, exact: true}),
    ).toBeVisible()
    expect(noteApp.ownerId).toBeTruthy()
  } finally {
    if (second) {
      await second.session.send('WebAuthn.removeVirtualAuthenticator', {
        authenticatorId: second.authenticatorId,
      })
      await second.session.detach()
    } else {
      await first.session
        .send('WebAuthn.removeVirtualAuthenticator', {
          authenticatorId: first.authenticatorId,
        })
        .catch(() => {})
      await first.session.detach().catch(() => {})
    }
  }
})

for (const method of ['replacePasskey', 'replacePassphrase'] as const) {
  test(`an Enter held on Cancel replacement does not press ${method}`, async ({
    page,
    context,
    noteApp,
  }) => {
    expect(noteApp.ownerId).toBeTruthy()
    const {session, authenticatorId} = await virtualAuthenticator(context, page)
    try {
      await enroll(page)
      await openCredentials(page)
      const replace = page.getByRole('button', {name: v[method], exact: true})
      const confirm = page.getByRole('button', {
        name: v.confirmReplacement,
        exact: true,
      })
      await replace.click()
      await expect(confirm).toBeVisible()
      await page
        .getByRole('button', {name: v.cancelReplacement, exact: true})
        .focus()
      await page.keyboard.down('Enter')
      await expect(replace).toBeFocused()
      // Pressing a held key again sends it as an auto-repeat.
      for (let i = 0; i < 3; i++) await page.keyboard.down('Enter')
      await page.keyboard.up('Enter')
      await expect(replace).toBeFocused()
      expect(await replace.getAttribute('aria-busy')).toBeNull()
      await expect(confirm).toHaveCount(0)
    } finally {
      await session.send('WebAuthn.removeVirtualAuthenticator', {
        authenticatorId,
      })
      await session.detach()
    }
  })
}

// Some phones hide the page while the passkey sheet is up. `auto` shows it again
// shortly after the prompt answers; `manual` leaves that to the test.
async function hidePagesDuringPrompts(page: Page) {
  await page.evaluate(() => {
    const state = {hidden: false, mode: 'auto', get: 0, create: 0, fail: 0}
    const show = (hidden: boolean) => {
      state.hidden = hidden
      document.dispatchEvent(new Event('visibilitychange'))
    }
    Object.assign(window, {prompts: state, setPageHidden: show})
    Object.defineProperty(document, 'hidden', {get: () => state.hidden})
    for (const name of ['get', 'create'] as const) {
      const original = navigator.credentials[name].bind(navigator.credentials)
      navigator.credentials[name] = async (
        options?: CredentialCreationOptions,
      ) => {
        state[name]++
        if (name === 'get' && state.fail) {
          state.fail--
          throw new DOMException('Synthetic', 'NotAllowedError')
        }
        if (state.mode !== 'off') show(true)
        const result = await original(options as never)
        if (state.mode === 'auto') setTimeout(() => show(false), 300)
        return result
      }
    }
  })
}
type Prompts = {mode: string; get: number; create: number; fail: number}
const prompts = (page: Page) =>
  page.evaluate(() => (window as unknown as {prompts: Prompts}).prompts)
const setPrompts = (page: Page, change: Partial<Prompts>) =>
  page.evaluate(
    (next) =>
      Object.assign((window as unknown as {prompts: Prompts}).prompts, next),
    change,
  )
const setPageHidden = (page: Page, hidden: boolean) =>
  page.evaluate(
    (value) =>
      (
        window as unknown as {setPageHidden: (hidden: boolean) => void}
      ).setPageHidden(value),
    hidden,
  )

async function passkeyVault(context: BrowserContext, page: Page) {
  const authenticator = await virtualAuthenticator(context, page)
  await enroll(page)
  const unlock = page.getByRole('button', {name: v.unlock, exact: true})
  await expect(unlock).toBeVisible()
  return {authenticator, unlock}
}

test('passkey setup, unlock and method replacement survive a prompt that hides the page', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(120_000)
  expect(noteApp.ownerId).toBeTruthy()
  await virtualAuthenticator(context, page)
  await page.goto('/en/collection/encrypted')
  await hidePagesDuringPrompts(page)
  const button = (name: string) => page.getByRole('button', {name, exact: true})
  await button(v.setupPasskey).click()
  await button(v.reveal).click()
  const kit = await page.locator('p.font-mono').last().innerText()
  await button(v.continueToVerify).click()
  await button(v.verifyPasskey).click()
  await page.getByRole('textbox', {name: v.recoveryKey, exact: true}).fill(kit)
  await button(v.verifyRecovery).click()
  await button(v.activate).click()
  await button(v.unlock).click()
  await expect(button(v.lock)).toBeVisible()

  // An unlocked vault still locks when the prompt hides the page, and the
  // replacement the user started carries on.
  await button(v.credentialSettings).click()
  await setPrompts(page, {mode: 'manual'})
  const before = (await prompts(page)).get
  await button(v.replacePasskey).click()
  await expect.poll(async () => (await prompts(page)).get).toBe(before + 1)
  await expect(button(v.lock)).toHaveCount(0)
  await setPrompts(page, {mode: 'auto'})
  await setPageHidden(page, false)
  await expect(button(v.confirmReplacement)).toBeVisible()
  await expect(button(v.unlock)).toBeVisible()
  await button(v.confirmReplacement).click()
  await expect(
    page.getByRole('status').filter({hasText: v.replacementChanged}),
  ).toBeVisible()
})

test('a hidden page is never unlocked, and a lock or leaving cancels the prompt', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(120_000)
  const {unlock} = await passkeyVault(context, page)
  await hidePagesDuringPrompts(page)
  await setPrompts(page, {mode: 'manual'})
  const lock = page.getByRole('button', {name: v.lock, exact: true})
  const failed = page.getByRole('alert').filter({hasText: v.failed})
  const answered = () =>
    page.waitForResponse(
      (response) =>
        response.url().endsWith('/api/note-vault/passkey') &&
        response.request().method() === 'POST',
    )

  let options = answered()
  await unlock.click()
  await options
  await page.waitForTimeout(1000)
  await expect(lock).toHaveCount(0)
  await setPageHidden(page, false)
  await expect(lock).toBeVisible()
  await lock.click()

  // Another tab locks while the prompt is open.
  options = answered()
  await unlock.click()
  await options
  await page.evaluate((ownerId) => {
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: 'eton-vault-lock',
        newValue: JSON.stringify([ownerId, 'another tab']),
      }),
    )
  }, noteApp.ownerId)
  await setPageHidden(page, false)
  await expect(failed).toBeVisible()
  await expect(unlock).toBeEnabled()
  await expect(lock).toHaveCount(0)

  // Leaving the view while the prompt is open.
  options = answered()
  await unlock.click()
  await options
  await page
    .getByRole('link', {name: messages.note.collections.all, exact: true})
    .first()
    .click()
  await expect(page).toHaveURL(/\/en\/eton$/)
  await setPageHidden(page, false)
  await page.goBack()
  await expect(page).toHaveURL(/\/en\/collection\/encrypted$/)
  await expect(unlock).toBeEnabled()
  await page.waitForTimeout(500)
  await expect(lock).toHaveCount(0)
})

test('a setup that fails after creating a passkey reuses it on retry', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(90_000)
  expect(noteApp.ownerId).toBeTruthy()
  await virtualAuthenticator(context, page)
  await page.goto('/en/collection/encrypted')
  await hidePagesDuringPrompts(page)
  await setPrompts(page, {mode: 'off', fail: 1})
  const setup = page.getByRole('button', {name: v.setupPasskey, exact: true})
  await setup.click()
  await expect(
    page.getByRole('alert').filter({hasText: v.setupFailed}),
  ).toBeVisible()
  await setup.click()
  await expect(
    page.getByRole('button', {name: v.continueToVerify, exact: true}),
  ).toBeVisible()
  expect((await prompts(page)).create).toBe(1)
})

test('a setup verification that ran out creates no passkey and asks to sign in', async ({
  page,
  context,
  noteApp,
}) => {
  const {session, authenticatorId} = await virtualAuthenticator(context, page)
  await page.goto('/en/collection/encrypted')
  const setup = page.getByRole('button', {name: v.setupPasskey, exact: true})
  await expect(setup).toBeEnabled()
  // The page still believes it is verified; the server decides.
  await noteApp.signIn('primary', undefined, Date.now() - 16 * 60_000)
  await setup.click()
  await expect(
    page.getByRole('button', {name: v.signInGoogle, exact: true}),
  ).toBeFocused()
  await expect(
    page.getByRole('alert').filter({hasText: v.signInExpired}),
  ).toBeVisible()
  const {credentials} = await session.send('WebAuthn.getCredentials', {
    authenticatorId,
  })
  expect(credentials).toHaveLength(0)
})

test('a passkey request that never answers gives up', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(90_000)
  expect(noteApp.ownerId).toBeTruthy()
  await clampAbortTimeouts(page)
  const {unlock} = await passkeyVault(context, page)
  await page.route('**/api/note-vault/passkey', () => {})
  await unlock.click()
  await expect(page.getByRole('alert').filter({hasText: v.failed})).toBeVisible(
    {timeout: 25_000},
  )
  await expect(unlock).toBeEnabled()
})

test('without server passkey configuration, setup and replacement hide passkey options and keep recovery visible', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(120_000)
  expect(noteApp.ownerId).toBeTruthy()

  // The real API reports a boolean only and never leaks AUTH_URL.
  const rawVaultResponse = await (
    await page.request.get('/api/note-vault')
  ).text()
  const parsedVaultResponse = JSON.parse(rawVaultResponse)
  expect(typeof parsedVaultResponse.passkeysConfigured).toBe('boolean')
  expect(rawVaultResponse).not.toContain(
    new URL(
      page.url() === 'about:blank'
        ? process.env.NOTES_TEST_ORIGIN!
        : page.url(),
    ).origin,
  )

  const notConfigured = (v as Record<string, string>).passkeyNotConfigured ?? ''
  expect(notConfigured).toBeTruthy()

  await page.route('**/api/note-vault', async (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    const response = await route.fetch()
    const json = await response.json()
    await route.fulfill({response, json: {...json, passkeysConfigured: false}})
  })

  // Setup screen: passphrase is offered, passkey is hidden, server message is shown.
  await page.goto('/en/collection/encrypted')
  await expect(
    page.getByRole('button', {name: v.setup, exact: true}),
  ).toBeVisible()
  await expect(
    page.getByRole('button', {name: v.setupPasskey, exact: true}),
  ).toHaveCount(0)
  await expect(page.getByText(notConfigured, {exact: true})).toBeVisible()
  await expect(page.getByText(v.passkeyUnavailable, {exact: true})).toHaveCount(
    0,
  )

  // Existing passkey vault: recovery unlock stays visible and replacement hides passkey.
  await page.unroute('**/api/note-vault')
  await virtualAuthenticator(context, page)
  const kit = await enroll(page)
  await expect(
    page.getByRole('button', {name: v.unlock, exact: true}),
  ).toBeVisible()
  await page.route('**/api/note-vault', async (route) => {
    if (route.request().method() !== 'GET') return route.continue()
    const response = await route.fetch()
    const json = await response.json()
    await route.fulfill({response, json: {...json, passkeysConfigured: false}})
  })
  await page.reload()
  await expect(
    page.getByRole('button', {name: v.useRecovery, exact: true}),
  ).toBeVisible()
  await expect(page.getByText(notConfigured, {exact: true})).toBeVisible()
  await page.getByRole('button', {name: v.useRecovery, exact: true}).click()
  await page.getByLabel(v.recoveryKey, {exact: true}).fill(kit)
  await page.getByRole('button', {name: v.unlock, exact: true}).click()
  await expect(
    page.getByRole('button', {name: v.lock, exact: true}),
  ).toBeVisible()
  await page
    .getByRole('button', {name: v.credentialSettings, exact: true})
    .click()
  const dialog = page.getByRole('dialog', {
    name: v.credentialSettings,
    exact: true,
  })
  await expect(
    dialog.getByRole('button', {name: v.replacePassphrase, exact: true}),
  ).toBeVisible()
  await expect(
    dialog.getByRole('button', {name: v.replacePasskey, exact: true}),
  ).toHaveCount(0)
  await expect(dialog.getByText(notConfigured, {exact: true})).toBeVisible()
})

test('a signed-out passkey setup start offers Google sign-in instead of a generic failure', async ({
  page,
  context,
  noteApp,
}) => {
  expect(noteApp.ownerId).toBeTruthy()
  const {session, authenticatorId} = await virtualAuthenticator(context, page)
  try {
    await page.goto('/en/collection/encrypted')
    const setup = page.getByRole('button', {name: v.setupPasskey, exact: true})
    await expect(setup).toBeEnabled()
    await page.route('**/api/note-vault/passkey', (route) =>
      route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({status: 'unauthenticated'}),
      }),
    )
    await setup.click()
    await expect(
      page.getByRole('alert').filter({hasText: v.setupFailed}),
    ).toHaveCount(0)
    await expect(
      page.getByRole('alert').filter({hasText: v.signInRequired}),
    ).toBeVisible()
    const signIn = page.getByRole('button', {name: v.signInGoogle, exact: true})
    await expect(signIn).toBeFocused()
    const {credentials} = await session.send('WebAuthn.getCredentials', {
      authenticatorId,
    })
    expect(credentials).toHaveLength(0)
    await context.clearCookies()
    await signIn.click()
    await expect(page).toHaveURL(/\/(en\/)?login/)
  } finally {
    await session.send('WebAuthn.removeVirtualAuthenticator', {authenticatorId})
    await session.detach()
  }
})

test('a signed-out passkey setup verification offers Google sign-in without promising saved keys survive', async ({
  page,
  context,
  noteApp,
}) => {
  expect(noteApp.ownerId).toBeTruthy()
  const {session, authenticatorId} = await virtualAuthenticator(context, page)
  try {
    await page.goto('/en/collection/encrypted')
    await page.getByRole('button', {name: v.setupPasskey, exact: true}).click()
    await expect(
      page.getByRole('button', {name: v.continueToVerify, exact: true}),
    ).toBeVisible()
    await page
      .getByRole('button', {name: v.continueToVerify, exact: true})
      .click()
    await page.route('**/api/note-vault/passkey', (route) =>
      route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({status: 'unauthenticated'}),
      }),
    )
    await page.getByRole('button', {name: v.verifyPasskey, exact: true}).click()
    await expect(
      page.getByRole('alert').filter({hasText: v.setupFailed}),
    ).toHaveCount(0)
    await expect(
      page.getByRole('alert').filter({hasText: v.signInRequired}),
    ).toBeVisible()
    await expect(page.getByText(v.signInFinishHelp, {exact: true})).toHaveCount(
      0,
    )
    await expect(
      page.getByRole('button', {name: v.signInGoogle, exact: true}),
    ).toBeFocused()
  } finally {
    await session.send('WebAuthn.removeVirtualAuthenticator', {authenticatorId})
    await session.detach()
  }
})

test('a signed-out passkey retry inside setup submit restores submitted state and offers Google sign-in', async ({
  page,
  context,
  noteApp,
}) => {
  expect(noteApp.ownerId).toBeTruthy()
  const {session, authenticatorId} = await virtualAuthenticator(context, page)
  try {
    await prepareEnrollment(page)
    await page.route('**/api/note-vault', async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({status: 'passkey_assertion_required'}),
      })
    })
    await page.route('**/api/note-vault/passkey', (route) =>
      route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({status: 'unauthenticated'}),
      }),
    )
    await page.getByRole('button', {name: v.activate, exact: true}).click()
    await expect(
      page.getByRole('alert').filter({hasText: v.setupFailed}),
    ).toHaveCount(0)
    await expect(
      page.getByRole('alert').filter({hasText: v.signInRequired}),
    ).toBeVisible()
    await expect(
      page.getByRole('button', {name: v.signInGoogle, exact: true}),
    ).toBeFocused()
    await expect(
      page.getByRole('button', {name: v.restart, exact: true}),
    ).toBeVisible()
    const saved = await page.evaluate(() =>
      Object.entries({...sessionStorage})
        .filter(([, value]) => String(value).includes('recoveryWrapper'))
        .map(([, value]) => JSON.parse(String(value))),
    )
    expect(saved[0].submitted).toBe(false)
  } finally {
    await session.send('WebAuthn.removeVirtualAuthenticator', {authenticatorId})
    await session.detach()
  }
})

test('a signed-out passkey unlock says signed out and links to login with return path', async ({
  page,
  context,
  noteApp,
}) => {
  expect(noteApp.ownerId).toBeTruthy()
  const {session, authenticatorId} = await virtualAuthenticator(context, page)
  try {
    await enroll(page)
    const unlock = page.getByRole('button', {name: v.unlock, exact: true})
    await expect(unlock).toBeVisible()
    await page.route('**/api/note-vault/passkey', (route) =>
      route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({status: 'unauthenticated'}),
      }),
    )
    await unlock.click()
    await expect(
      page.getByRole('alert').filter({hasText: v.failed}),
    ).toHaveCount(0)
    await expect(
      page.getByRole('alert').filter({hasText: v.signInRequired}),
    ).toHaveCount(0)
    const signedOutText = (v as Record<string, string>).signedOut ?? ''
    const signInText = (v as Record<string, string>).signIn ?? ''
    expect(signedOutText).toBeTruthy()
    expect(signInText).toBeTruthy()
    await expect(
      page.getByRole('alert').filter({hasText: signedOutText}),
    ).toBeVisible()
    const loginLink = page.getByRole('link', {name: signInText, exact: true})
    await expect(loginLink).toBeVisible()
    await expect(loginLink).toHaveAttribute(
      'href',
      /\/login\?callbackUrl=en%2Fcollection%2Fencrypted$/,
    )
    await context.clearCookies()
    await loginLink.click()
    await expect(page).toHaveURL(
      /\/(en\/)?login\?callbackUrl=en%2Fcollection%2Fencrypted$/,
    )
  } finally {
    await session.send('WebAuthn.removeVirtualAuthenticator', {authenticatorId})
    await session.detach()
  }
})

test('a signed-out passkey replacement and PATCH report signed out and preserve the saved intent', async ({
  page,
  context,
  noteApp,
}) => {
  test.setTimeout(120_000)
  expect(noteApp.ownerId).toBeTruthy()
  const {session, authenticatorId} = await virtualAuthenticator(context, page)
  try {
    await enroll(page)
    await openCredentials(page)
    const dialog = page.getByRole('dialog', {
      name: v.credentialSettings,
      exact: true,
    })
    await page.route('**/api/note-vault/passkey', (route) =>
      route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({status: 'unauthenticated'}),
      }),
    )
    const [passkey401] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.url().endsWith('/api/note-vault/passkey') &&
          response.status() === 401,
      ),
      dialog.getByRole('button', {name: v.replacePasskey, exact: true}).click(),
    ])
    expect(passkey401.status()).toBe(401)
    await expect(
      dialog.getByRole('alert').filter({hasText: v.failed}),
    ).toHaveCount(0)
    const signedOutText = (v as Record<string, string>).signedOut ?? ''
    const signInText = (v as Record<string, string>).signIn ?? ''
    expect(signedOutText).toBeTruthy()
    expect(signInText).toBeTruthy()
    await expect(
      dialog.getByRole('alert').filter({hasText: signedOutText}),
    ).toBeVisible()
    await expect(
      dialog.getByRole('link', {name: signInText, exact: true}),
    ).toHaveAttribute(
      'href',
      /\/login\?callbackUrl=en%2Fcollection%2Fencrypted$/,
    )

    // Now let passkey registration succeed, and return 401 on the replacement PATCH.
    await page.unroute('**/api/note-vault/passkey')
    await dialog
      .getByRole('button', {name: v.replacePasskey, exact: true})
      .click()
    await expect(
      dialog.getByRole('button', {name: v.confirmReplacement, exact: true}),
    ).toBeVisible()
    await page.route('**/api/note-vault', async (route) => {
      if (route.request().method() !== 'PATCH') return route.continue()
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({status: 'unauthenticated'}),
      })
    })
    const [patch401] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === 'PATCH' &&
          response.url().endsWith('/api/note-vault') &&
          response.status() === 401,
      ),
      dialog
        .getByRole('button', {name: v.confirmReplacement, exact: true})
        .click(),
    ])
    expect(patch401.status()).toBe(401)
    await expect(
      dialog.getByRole('alert').filter({hasText: v.failed}),
    ).toHaveCount(0)
    await expect(
      dialog.getByRole('alert').filter({hasText: signedOutText}),
    ).toBeVisible()
    await expect(
      dialog.getByRole('link', {name: signInText, exact: true}),
    ).toBeVisible()
    await expect(
      dialog.getByText(v.replacementPending, {exact: true}),
    ).toBeVisible()
  } finally {
    await session.send('WebAuthn.removeVirtualAuthenticator', {authenticatorId})
    await session.detach()
  }
})

import type {Page} from '@playwright/test'
import {clampAbortTimeouts} from './encryption-fixtures'
import {test, expect} from './fixtures'
import en from '../../dictionaries/en.json' with {type: 'json'}
import vi from '../../dictionaries/vi.json' with {type: 'json'}

// The sign-in itself needs a server started with scripts/fake-google.mjs.
const fakeGoogle = process.env.NOTES_FAKE_GOOGLE === '1'
const fakeGoogleOnly = () =>
  test.skip(!fakeGoogle, 'Needs a server with scripts/fake-google.mjs loaded.')

const v = en.note.vault
const minute = 60_000
const expired = () => Date.now() - 16 * minute

const button = (page: Page, name: string) =>
  page.getByRole('button', {name, exact: true})
const alert = (page: Page, text: string) =>
  page.getByRole('alert').filter({hasText: text})
const status = (page: Page, text: string) =>
  page.getByRole('status').filter({hasText: text})

/** Stands in for Google's account chooser. */
async function google(page: Page, answer: {email: string} | 'cancel') {
  const asked: URL[] = []
  await page.unroute('https://accounts.google.com/**')
  await page.route('https://accounts.google.com/**', async (route) => {
    const url = new URL(route.request().url())
    asked.push(url)
    const back = new URL(url.searchParams.get('redirect_uri')!)
    back.searchParams.set('state', url.searchParams.get('state')!)
    if (answer === 'cancel') back.searchParams.set('error', 'access_denied')
    else
      back.searchParams.set(
        'code',
        Buffer.from(JSON.stringify(answer)).toString('base64url'),
      )
    await route.fulfill({
      contentType: 'text/html',
      body: `<script>location.replace(${JSON.stringify(back.href)})</script>`,
    })
  })
  return asked
}

const session = async (page: Page) =>
  (await page.request.get('/api/auth/session')).json()
const vaultOnServer = async (page: Page) =>
  (await (await page.request.get('/api/note-vault')).json()).vault
const storedSetup = (page: Page) =>
  page.evaluate(() =>
    Object.entries({...sessionStorage})
      .filter(([, value]) => String(value).includes('recoveryWrapper'))
      .map(([, value]) => JSON.parse(String(value))),
  )
function vaultPosts(page: Page) {
  const seen: string[] = []
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      new URL(request.url()).pathname === '/api/note-vault'
    )
      seen.push(request.url())
  })
  return seen
}

/** Creates a passphrase setup and passes both checks, without activating. */
async function checkedSetup(page: Page) {
  await button(page, v.setup).click()
  const phrase = await page.locator('p.font-mono').first().innerText()
  await button(page, v.reveal).click()
  const recovery = await page.locator('p.font-mono').nth(1).innerText()
  await button(page, v.continueToVerify).click()
  await page
    .getByRole('textbox', {name: v.passphraseLabel, exact: true})
    .fill(phrase)
  await button(page, v.verifyPrimary).click()
  await page
    .getByRole('textbox', {name: v.recoveryKey, exact: true})
    .fill(recovery)
  await button(page, v.verifyRecovery).click()
  await expect(button(page, v.verifyRecovery)).toBeHidden()
  return {phrase, recovery}
}

async function unlock(page: Page, phrase: string, text = v) {
  await page.getByLabel(text.passphrase, {exact: true}).fill(phrase)
  await button(page, text.unlock).click()
  await expect(button(page, text.lock)).toBeVisible()
}

test.beforeEach(async ({noteApp}) => {
  expect(noteApp.ownerId).toBeTruthy()
})

for (const [locale, messages] of [
  ['en', en],
  ['vi', vi],
] as const)
  test(`setup asks for Google before any key exists and returns to the same screen (${locale})`, async ({
    page,
    noteApp,
  }) => {
    fakeGoogleOnly()
    const text = messages.note.vault
    await noteApp.signIn('primary', undefined, null)
    const posts = vaultPosts(page)
    const path = `/${locale}/collection/encrypted`
    await page.goto(path)

    const signIn = button(page, text.signInGoogle)
    await expect(signIn).toBeVisible()
    await expect(signIn).toHaveAccessibleDescription(text.signInHelp)
    await expect(button(page, text.setup)).toHaveCount(0)
    await expect(button(page, text.setupPasskey)).toHaveCount(0)
    expect(await storedSetup(page)).toEqual([])

    const {user} = await session(page)
    const asked = await google(page, {email: user.email})
    await signIn.click()
    await expect(status(page, text.signInDone)).toBeVisible()
    await expect(page).toHaveURL(new RegExp(`${path}$`))
    // Focus lands on the main method, which depends on the browser.
    const passkey = await page.evaluate(
      async () =>
        (await window.PublicKeyCredential?.isUserVerifyingPlatformAuthenticatorAvailable?.()) ??
        false,
    )
    await expect(
      button(page, passkey ? text.setupPasskey : text.setup),
    ).toBeFocused()
    expect(Object.fromEntries(asked[0].searchParams)).toMatchObject({
      prompt: 'select_account',
      max_age: '0',
      login_hint: user.email,
    })
    const verified = await session(page)
    expect(verified.user.id).toBe(noteApp.ownerId)
    expect(verified.vaultSetupVerifiedAt).toBeGreaterThan(Date.now() - minute)

    await button(page, text.setup).click()
    await expect(
      page.getByRole('heading', {name: text.backupTitle, exact: true}),
    ).toBeFocused()
    expect(posts).toEqual([])
  })

test('a return that did not verify offers the sign-in again', async ({
  page,
  noteApp,
}) => {
  await noteApp.signIn('primary', undefined, null)
  // The address alone proves nothing.
  await page.goto('/en/collection/encrypted?vaultVerification=done')
  await expect(button(page, v.signInGoogle)).toBeFocused()
  await expect(status(page, v.signInDone)).toHaveCount(0)

  fakeGoogleOnly()
  await noteApp.signIn('secondary', undefined, null)
  const other = (await session(page)).user.email
  await noteApp.signIn('primary', undefined, null)
  await page.goto('/en/collection/encrypted')
  for (const [answer, message] of [
    [{email: other}, v.signInMismatch],
    ['cancel', v.signInCancelled],
  ] as const) {
    await google(page, answer)
    await button(page, v.signInGoogle).click()
    await expect(alert(page, message)).toBeVisible()
    await expect(page).toHaveURL(/\/en\/collection\/encrypted$/)
    await expect(button(page, v.signInGoogle)).toBeFocused()
    const current = await session(page)
    expect(current.user.id).toBe(noteApp.ownerId)
    expect(current.vaultSetupVerifiedAt).toBeUndefined()
  }
  expect(await vaultOnServer(page)).toBeNull()
})

test('an expired vault verification return says the sign-in expired', async ({
  page,
  noteApp,
}) => {
  await noteApp.signIn('primary', undefined, null)
  await page.goto('/en/collection/encrypted?vaultVerification=expired')
  await expect(alert(page, v.signInExpired)).toBeVisible()
  await expect(page).toHaveURL(/\/en\/collection\/encrypted$/)
})

test('a window that ran out before setup started creates no key', async ({
  page,
  noteApp,
}) => {
  const verifiedAt = Date.now() - 15 * minute + 8_000
  await noteApp.signIn('primary', undefined, verifiedAt)
  await page.goto('/en/collection/encrypted')
  await expect(button(page, v.setup)).toBeEnabled()
  await page.waitForTimeout(Math.max(0, verifiedAt + 15 * minute - Date.now()))
  // The page counts from the server's answer, so allow for that round trip.
  await page.waitForTimeout(1_000)
  await button(page, v.setup).click()
  await expect(button(page, v.signInGoogle)).toBeFocused()
  await expect(page.locator('p.font-mono')).toHaveCount(0)
  expect(await storedSetup(page)).toEqual([])
})

test('a window that runs out during setup keeps the setup and its keys', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(120_000)
  await page.goto('/en/collection/encrypted')
  const {phrase, recovery} = await checkedSetup(page)
  const [before] = await storedSetup(page)

  await noteApp.signIn('primary', undefined, expired())
  await button(page, v.activate).click()
  await expect(alert(page, v.signInExpired)).toBeVisible()
  const signIn = button(page, v.signInGoogle)
  await expect(signIn).toBeFocused()
  await expect(signIn).toHaveAccessibleDescription(v.signInFinishHelp)
  await expect(button(page, v.activate)).toHaveCount(0)
  await expect(button(page, v.restart)).toBeVisible()
  expect(await vaultOnServer(page)).toBeNull()
  expect(await storedSetup(page)).toEqual([before])
  expect(before.submitted).toBe(false)

  // Each of these is a full page load away from the app and back.
  fakeGoogleOnly()
  const {user} = await session(page)
  for (const [answer, message] of [
    ['cancel', v.signInCancelled],
    [{email: 'somebody-else@test.invalid'}, v.signInMismatch],
  ] as const) {
    await google(page, answer)
    await signIn.click()
    await expect(alert(page, message)).toBeVisible()
    await expect(signIn).toBeFocused()
    expect(await storedSetup(page)).toEqual([before])
  }

  await google(page, {email: user.email})
  await signIn.click()
  await expect(status(page, v.signInDone)).toBeVisible()
  await expect(button(page, v.activate)).toBeFocused()
  await expect(page.locator('p.font-mono')).toHaveCount(0)
  expect(await storedSetup(page)).toEqual([before])

  await button(page, v.activate).click()
  await unlock(page, phrase)
  await page.reload()
  await button(page, v.useRecovery).click()
  await page.getByLabel(v.recoveryKey, {exact: true}).fill(recovery)
  await button(page, v.unlock).click()
  await expect(button(page, v.lock)).toBeVisible()
})

test('a setup reply that never arrives is reconciled, not discarded', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(120_000)
  await clampAbortTimeouts(page)
  await page.goto('/en/collection/encrypted')
  const {phrase} = await checkedSetup(page)
  let accepted = false
  await page.route('**/api/note-vault', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    // The server commits; the page never hears.
    await route.fetch()
    accepted = true
  })
  await button(page, v.activate).click()
  await expect(alert(page, v.setupFailed)).toBeVisible({timeout: 30_000})
  expect(accepted).toBe(true)
  await expect(button(page, v.reconcile)).toBeVisible()
  await expect(button(page, v.restart)).toHaveCount(0)
  expect((await storedSetup(page))[0].submitted).toBe(true)

  // The exact retry needs no new verification.
  await page.unrouteAll({behavior: 'ignoreErrors'})
  await noteApp.signIn('primary', undefined, expired())
  await button(page, v.retrySetup).click()
  await expect(status(page, v.reconciled)).toBeVisible()
  await unlock(page, phrase)
})

test('the replacement screen warns about old copies, and a lost replacement reply is reconciled', async ({
  page,
}) => {
  test.setTimeout(120_000)
  await clampAbortTimeouts(page)
  await page.goto('/en/collection/encrypted')
  const {phrase} = await checkedSetup(page)
  await button(page, v.activate).click()
  await unlock(page, phrase)
  await button(page, v.credentialSettings).click()
  const dialog = page.getByRole('dialog', {
    name: v.credentialSettings,
    exact: true,
  })
  await expect(
    dialog.getByText(v.replacementOldCopy, {exact: true}),
  ).toBeVisible()

  await dialog.getByLabel(v.passphrase, {exact: true}).fill(phrase)
  await button(page, v.replacePassphrase).click()
  const next = await dialog.locator('p.font-mono').first().innerText()
  await dialog.getByLabel(v.replacementConfirmation, {exact: true}).fill(next)
  await page.route('**/api/note-vault', async (route) => {
    if (route.request().method() !== 'PATCH') return route.continue()
    await route.fetch()
  })
  await button(page, v.confirmReplacement).click()
  await expect(alert(page, v.failed).first()).toBeVisible({timeout: 30_000})
  await expect(
    page.getByText(v.replacementPending, {exact: true}).first(),
  ).toBeVisible()

  await page.unrouteAll({behavior: 'ignoreErrors'})
  await button(page, v.reconcile).first().click()
  await expect(status(page, v.replacementActive).first()).toBeVisible()

  await page.goto('/vi/collection/encrypted')
  await unlock(page, next, vi.note.vault)
  await button(page, vi.note.vault.credentialSettings).click()
  await expect(
    page.getByText(vi.note.vault.replacementOldCopy, {exact: true}),
  ).toBeVisible()
})

test('an encrypted note with no local copy says it could not be opened', async ({
  page,
  context,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000)
  const editor = en.note.encryptedEditor
  await page.goto('/en/collection/encrypted')
  const {phrase} = await checkedSetup(page)
  await button(page, v.activate).click()
  await unlock(page, phrase)
  await button(page, en.note.encryption.create).click()
  await expect(
    page.getByRole('textbox', {name: editor.title, exact: true}),
  ).toBeEditable()
  await page
    .getByRole('textbox', {name: editor.title, exact: true})
    .fill('Only on the server')
  await button(page, editor.save).click()
  await expect(button(page, editor.synced)).toBeVisible()

  // Another device: same account, no browser copy of the note.
  const device = await browser.newContext({baseURL, serviceWorkers: 'block'})
  try {
    await device.addCookies(await context.cookies())
    const other = await device.newPage()
    await other.route('**/api/note-encryption/*', (route) => route.abort())
    await other.goto('/en/collection/encrypted')
    await unlock(other, phrase)
    await button(other, 'Only on the server').click()
    await expect(alert(other, editor.open_error)).toBeVisible()
    await other.unroute('**/api/note-encryption/*')
    await button(other, editor.retryOpen).click()
    await expect(
      other.getByRole('textbox', {name: editor.title, exact: true}),
    ).toContainText('Only on the server')
  } finally {
    await device.close()
  }
})

for (const earlier of ['none', 'unknown'] as const)
  test(`a signed-out setup submit keeps the earlier outcome and offers sign-in (${earlier})`, async ({
    page,
    context,
  }) => {
    test.setTimeout(120_000)
    await page.goto('/en/collection/encrypted')
    await checkedSetup(page)
    if (earlier === 'unknown') {
      await page.route('**/api/note-vault', async (route) => {
        if (route.request().method() === 'POST') await route.abort('failed')
        else await route.continue()
      })
      await button(page, v.activate).click()
      await expect(alert(page, v.setupFailed)).toBeVisible()
      await page.unroute('**/api/note-vault')
    }
    await page.route('**/api/note-vault', async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({status: 'unauthenticated'}),
      })
    })
    await button(
      page,
      earlier === 'unknown' ? v.retrySetup : v.activate,
    ).click()
    const signIn = button(page, v.signInGoogle)
    await expect(signIn).toBeVisible()
    await expect(signIn).toBeFocused()
    const signInRequired = (v as Record<string, string>).signInRequired ?? ''
    expect(signInRequired).toBeTruthy()
    await expect(alert(page, signInRequired)).toBeVisible()
    await expect(button(page, v.restart)).toHaveCount(
      earlier === 'none' ? 1 : 0,
    )
    await expect(button(page, v.reconcile)).toHaveCount(
      earlier === 'unknown' ? 1 : 0,
    )
    expect((await storedSetup(page))[0].submitted).toBe(earlier === 'unknown')
    if (earlier === 'none') {
      await context.clearCookies()
      await signIn.click()
      await expect(page).toHaveURL(/\/(en\/)?login/)
    }
  })

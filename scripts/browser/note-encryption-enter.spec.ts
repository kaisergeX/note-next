import type {Locator, Page} from '@playwright/test'
import {test, expect} from './fixtures'
import messages from '../../dictionaries/en.json' with {type: 'json'}

const v = messages.note.vault

const button = (page: Page, name: string) =>
  page.getByRole('button', {name, exact: true})
const recoveryField = (page: Page) =>
  page.getByRole('textbox', {name: v.recoveryKey, exact: true})

/** Records main-frame URL changes and vault writes from here on. */
function watch(page: Page) {
  const seen = {navigations: [] as string[], writes: [] as string[]}
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) seen.navigations.push(frame.url())
  })
  page.on('request', (request) => {
    if (
      new URL(request.url()).pathname === '/api/note-vault' &&
      request.method() !== 'GET'
    )
      seen.writes.push(request.method())
  })
  return seen
}

/** Holds Enter down long enough to auto-repeat, without releasing it. */
async function repeatEnter(page: Page) {
  for (let i = 0; i < 3; i++) await page.keyboard.down('Enter')
}

/**
 * A submit marks its button busy at once. Read it once: key derivation is slow
 * enough that a retrying "nothing happened yet" check would pass regardless.
 */
async function expectIdle(target: Locator) {
  expect(await target.getAttribute('aria-busy')).toBeNull()
}

// An input method composes only in a revealed (text) field.
async function enterWhileComposing(
  page: Page,
  field: Locator,
  action: Locator,
) {
  const session = await page.context().newCDPSession(page)
  await field.fill('')
  await field.focus()
  await session.send('Input.imeSetComposition', {
    text: 'compose',
    selectionStart: 7,
    selectionEnd: 7,
  })
  await page.keyboard.press('Enter')
  await expectIdle(action)
  // Safari's shape: composition already over, only the key code says so.
  await session.send('Input.insertText', {text: 'compose'})
  await session.send('Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: 'Enter',
    code: 'Enter',
    windowsVirtualKeyCode: 229,
  })
  await session.send('Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: 'Enter',
    code: 'Enter',
  })
  await expectIdle(action)
  await expect(field).toHaveValue('compose')
  await session.detach()
}

/** Creates a passphrase vault and stops at the first verification check. */
async function startSetup(page: Page) {
  await page.goto('/en/collection/encrypted')
  await button(page, v.setup).click()
  const phrase = await page.locator('p.font-mono').first().innerText()
  await button(page, v.reveal).click()
  const recovery = await page.locator('p.font-mono').last().innerText()
  await button(page, v.continueToVerify).click()
  return {phrase, recovery}
}

test.beforeEach(async ({noteApp}) => {
  expect(noteApp.ownerId).toBeTruthy()
})

test('Enter runs each setup check once and never activates the vault', async ({
  page,
}) => {
  const {phrase, recovery} = await startSetup(page)
  const seen = watch(page)
  const url = page.url()
  const primary = page.getByRole('textbox', {
    name: v.passphraseLabel,
    exact: true,
  })
  const alert = page.getByRole('alert').filter({hasText: v.secretRejected})

  const verify = button(page, v.verifyPrimary)
  // A disabled button: nothing to run.
  await primary.press('Enter')
  await expectIdle(verify)

  await button(page, v.reveal).first().click()
  await enterWhileComposing(page, primary, verify)

  // Revealing is still its own action, not the field's.
  await button(page, v.hide).first().press('Enter')
  await expect(primary).toHaveAttribute('type', 'password')
  await expect(primary).toHaveValue('compose')

  await primary.press('Enter')
  await expect(alert).toBeVisible()

  await primary.fill(phrase)
  await primary.press('Enter')
  const second = recoveryField(page)
  await expect(second).toBeFocused()

  await second.fill(recovery)
  await page.keyboard.down('Enter')
  const activate = button(page, v.activate)
  await expect(activate).toBeFocused()
  await repeatEnter(page)
  await page.keyboard.up('Enter')
  await expect(activate).toBeFocused()
  await expect(activate).toBeEnabled()
  expect(seen).toEqual({navigations: [], writes: []})
  expect(page.url()).toBe(url)

  // A fresh press on the button still activates.
  await page.keyboard.press('Enter')
  await expect(page.getByLabel(v.passphrase, {exact: true})).toBeVisible()
  expect(seen.writes).toEqual(['POST'])
})

test('Enter unlocks and confirms replacement, but picks neither replacement method', async ({
  page,
}) => {
  const {phrase, recovery} = await startSetup(page)
  await page
    .getByRole('textbox', {name: v.passphraseLabel, exact: true})
    .fill(phrase)
  await button(page, v.verifyPrimary).click()
  await recoveryField(page).fill(recovery)
  await button(page, v.verifyRecovery).click()
  await button(page, v.activate).click()

  const passphrase = page.getByLabel(v.passphrase, {exact: true})
  await expect(passphrase).toBeVisible()
  const seen = watch(page)
  const url = page.url()
  const lock = button(page, v.lock)
  const unlock = button(page, v.unlock)

  await passphrase.press('Enter')
  await expectIdle(unlock)
  await button(page, v.reveal).click()
  await enterWhileComposing(page, passphrase, unlock)

  // Held from outside the field: only its repeats arrive here.
  await passphrase.fill(phrase)
  await passphrase.blur()
  await page.keyboard.down('Enter')
  await passphrase.focus()
  await repeatEnter(page)
  await page.keyboard.up('Enter')
  await expectIdle(unlock)
  await expect(passphrase).toHaveValue(phrase)

  await passphrase.press('Enter')
  await expect(lock).toBeVisible()

  await button(page, v.credentialSettings).click()
  const dialog = page.getByRole('dialog', {
    name: v.credentialSettings,
    exact: true,
  })
  const confirmation = dialog.getByLabel(v.replacementConfirmation, {
    exact: true,
  })
  // Two equal actions share this field, so Enter must pick neither.
  const replace = button(page, v.replacePassphrase)
  const current = dialog.getByLabel(v.passphrase, {exact: true})
  await current.fill(phrase)
  await current.press('Enter')
  await expectIdle(replace)
  await expectIdle(button(page, v.replacePasskey))
  await expect(current).toHaveValue(phrase)

  await button(page, v.useRecovery).click()
  await recoveryField(page).fill(recovery)
  await recoveryField(page).press('Enter')
  await expectIdle(replace)
  await expectIdle(button(page, v.replacePasskey))
  await expect(recoveryField(page)).toHaveValue(recovery)

  await replace.click()
  await expect(confirmation).toBeFocused()
  const next = await dialog.locator('p.font-mono').first().innerText()
  await confirmation.press('Enter')
  await expectIdle(button(page, v.confirmReplacement))
  expect(seen.writes).toEqual([])

  await confirmation.fill(next)
  await page.keyboard.down('Enter')
  await repeatEnter(page)
  await page.keyboard.up('Enter')
  await expect(
    page.getByRole('status').filter({hasText: v.replacementChanged}),
  ).toBeVisible()
  expect(seen).toEqual({navigations: [], writes: ['PATCH']})
  expect(page.url()).toBe(url)

  await page.reload()
  await button(page, v.useRecovery).click()
  await recoveryField(page).fill(recovery)
  await recoveryField(page).press('Enter')
  await expect(lock).toBeVisible()
  expect(page.url()).toBe(url)
})

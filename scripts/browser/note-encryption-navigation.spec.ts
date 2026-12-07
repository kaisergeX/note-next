import type {Page} from '@playwright/test'
import {test, expect} from './fixtures'
import en from '../../dictionaries/en.json' with {type: 'json'}
import vi from '../../dictionaries/vi.json' with {type: 'json'}

async function unlock(page: Page, phrase: string, messages = en.note) {
  const {vault} = messages
  await page.getByLabel(vault.passphrase, {exact: true}).fill(phrase)
  await page.getByRole('button', {name: vault.unlock, exact: true}).click()
  // The collection keeps the lock control; an opened note shows the editor.
  await expect(
    page
      .getByRole('button', {name: vault.lock, exact: true})
      .or(
        page.getByRole('textbox', {
          name: messages.encryptedEditor.body,
          exact: true,
        }),
      )
      .first(),
  ).toBeVisible()
}

async function enroll(page: Page, locale: 'en' | 'vi' = 'en') {
  const messages = locale === 'en' ? en.note : vi.note
  const {vault} = messages
  const button = (name: string) => page.getByRole('button', {name, exact: true})
  await page.goto(`/${locale}/collection/encrypted`)
  await button(vault.setup).click()
  const phrase = await page.locator('p.font-mono').first().innerText()
  await button(vault.reveal).click()
  const recovery = await page.locator('p.font-mono').nth(1).innerText()
  await button(vault.continueToVerify).click()
  const primaryEntry = page.getByRole('textbox', {
    name: vault.passphraseLabel,
    exact: true,
  })
  const recoveryEntry = page.getByRole('textbox', {
    name: vault.recoveryKey,
    exact: true,
  })
  await primaryEntry.fill(phrase)
  await button(vault.verifyPrimary).click()
  await expect(
    page
      .getByRole('group', {name: vault.passphraseLabel, exact: true})
      .getByRole('button', {name: vault.verifyPrimary, exact: true}),
  ).toBeHidden()
  await recoveryEntry.fill(recovery)
  await button(vault.verifyRecovery).click()
  await expect(button(vault.verifyRecovery)).toBeHidden()
  await button(vault.activate).click()
  await unlock(page, phrase, messages)
  return phrase
}

async function saveNote(page: Page, text: string, messages = en.note) {
  const {encryptedEditor: editor, encryption} = messages
  await page.getByRole('button', {name: encryption.create, exact: true}).click()
  const title = page.getByRole('textbox', {name: editor.title, exact: true})
  await title.fill(text)
  await page
    .getByRole('textbox', {name: editor.body, exact: true})
    .fill('Original synthetic note')
  const sent = page.waitForRequest(
    (request) =>
      request.method() === 'PUT' &&
      new URL(request.url()).pathname.startsWith('/api/note-encryption/'),
  )
  await page.getByRole('button', {name: editor.save, exact: true}).click()
  const noteId = new URL((await sent).url()).pathname.split('/').at(-1)!
  await expect(
    page.getByRole('button', {name: editor.synced, exact: true}),
  ).toBeVisible()
  await page.getByRole('button', {name: editor.close, exact: true}).click()
  return noteId
}

for (const creationEnabled of [true, false]) {
  test(`refused recovery uses the ${creationEnabled ? 'open' : 'closed'} creation flag across encrypted entry points`, async ({
    page,
    noteApp,
  }) => {
    const closedOrigin = process.env.NOTES_CLOSED_CREATION_ORIGIN
    test.skip(
      !creationEnabled && !closedOrigin,
      'Set NOTES_CLOSED_CREATION_ORIGIN to the local preview with creation disabled.',
    )
    test.setTimeout(120_000)
    expect(noteApp.ownerId).toBeTruthy()
    const phrase = await enroll(page)
    const {encryptedEditor: editor, encryption} = en.note
    const routes = [
      ['collection', '/en/collection/encrypted'],
      ['direct', '/en/eton/'],
      ['full', '/en/full/eton/'],
      ['modal', '/en/eton'],
    ] as const
    const notes = []
    for (const [surface, path] of routes) {
      const title = `Synthetic recovery from ${surface}`
      const id = await saveNote(page, title)
      notes.push({surface, path, title, id})
    }
    const origin = creationEnabled ? '' : closedOrigin!
    for (const {surface, path, title, id} of notes) {
      await page.goto(
        origin +
          (surface === 'direct' || surface === 'full' ? path + id : path),
      )
      if (surface === 'modal') {
        await page.locator(`a[data-note-id="${id}"]`).click()
        await expect(
          page.getByRole('dialog', {name: encryption.heading, exact: true}),
        ).toBeVisible()
      }
      await unlock(page, phrase)
      if (surface === 'collection') {
        await page.getByRole('button', {name: title, exact: true}).click()
      }
      const writes = `**/api/note-encryption/${id}`
      await page.route(writes, async (route) => {
        if (route.request().method() !== 'PUT') return route.continue()
        await route.fulfill({status: 400, json: {status: 'invalid_input'}})
      })
      // fill throws instantly on a present-but-still-loading Tiptap surface,
      // so match the editable surface only and let the locator wait for it.
      const bodyBox = page.locator(
        `div[role="textbox"][aria-label="${editor.body}"][contenteditable="true"]`,
      )
      await bodyBox.fill('Refused synthetic edit')
      await page.getByRole('button', {name: editor.save, exact: true}).click()
      await expect(
        page.getByRole('heading', {name: editor.recoverHeading, exact: true}),
      ).toBeVisible()
      const copy = page.getByRole('button', {
        name: editor.recoverNew,
        exact: true,
      })
      const closed = page.getByText(editor.recoverCreationClosed, {exact: true})
      if (creationEnabled) {
        await expect(copy).toBeVisible()
        await expect(closed).toHaveCount(0)
      } else {
        await expect(copy).toHaveCount(0)
        await expect(closed).toBeVisible()
      }
      await page.unroute(writes)
    }
  })
}

test('mobile synced title wraps, keyboard open focuses the editor, and browser copies use the app locale', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(90_000)
  expect(noteApp.ownerId).toBeTruthy()
  await page.setViewportSize({width: 390, height: 844})
  const {encryptedEditor: editor, encryption, vault} = vi.note
  const phrase = await enroll(page, 'vi')
  const longTitle = 'W'.repeat(120)
  await saveNote(page, longTitle, vi.note)
  const note = page.getByRole('button', {name: longTitle, exact: true})
  await expect(note).toBeVisible()
  const horizontalOverflow = () =>
    page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    )
  expect(await horizontalOverflow()).toBeLessThanOrEqual(0)
  expect((await note.boundingBox())!.height).toBeGreaterThan(40)
  await note.press('Enter')
  // fill throws instantly on a present-but-still-loading Tiptap surface, so
  // match the editable surface only and let the locator wait for it.
  const body = page.locator(
    `div[role="textbox"][aria-label="${editor.body}"][contenteditable="true"]`,
  )
  const title = page.getByRole('textbox', {name: editor.title, exact: true})
  await expect(title).toBeFocused()
  // While unlocked, the full-page encrypted editor renders no collection row
  // and no lock control; only the passphrase gate must be absent.
  await expect(
    page.getByLabel(vault.passphrase, {exact: true}),
  ).not.toBeVisible()
  await page.evaluate(() => window.scrollTo({top: 0, behavior: 'instant'}))
  await expect(title).toBeInViewport()
  await expect(body).toBeInViewport()
  // The full-page editor settles one frame after mount; allow it to settle.
  await expect(async () => {
    expect(await horizontalOverflow()).toBeLessThanOrEqual(0)
  }).toPass({timeout: 10_000})

  const timestamp = '2026-11-19T03:45:00.000Z'
  await page.clock.setFixedTime(new Date(timestamp))
  await page.route('**/api/note-encryption/*', async (route) => {
    if (route.request().method() !== 'PUT') return route.continue()
    await route.fulfill({status: 400, json: {status: 'invalid_input'}})
  })
  await expect(body).toBeEditable()
  await body.fill('Synthetic browser copy')
  await page.getByRole('button', {name: editor.save, exact: true}).click()
  await expect(
    page.getByRole('heading', {name: editor.recoverHeading, exact: true}),
  ).toBeVisible()
  // The full-page editor deliberately has no lock control. Close it to return
  // to the collection, then lock from the collection header (close-then-lock).
  await page.getByRole('button', {name: editor.close, exact: true}).click()
  const headerLock = page.getByRole('button', {
    name: vault.lock,
    exact: true,
  })
  await expect(headerLock).toBeVisible()
  await headerLock.click()
  await expect(page.getByLabel(vault.passphrase, {exact: true})).toBeVisible()
  await unlock(page, phrase, vi.note)
  const date = await page.evaluate(
    (value) =>
      new Intl.DateTimeFormat('vi', {
        dateStyle: 'short',
        timeStyle: 'short',
      }).format(new Date(value)),
    timestamp,
  )
  await expect(
    page.getByRole('button', {
      name: encryption.localVersion.replace('{date}', date),
      exact: true,
    }),
  ).toBeVisible()
})

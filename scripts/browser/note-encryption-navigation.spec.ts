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
  // The surface is present but not editable while the note loads, and fill
  // fails at once on it instead of waiting.
  await expect(title).toHaveAttribute('contenteditable', 'true')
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

test('encrypted dialogs focus the title for creation and keyboard opening only', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(90_000)
  expect(noteApp.ownerId).toBeTruthy()
  await enroll(page)
  const {encryptedEditor: editor, encryption} = en.note
  const title = page.getByRole('textbox', {name: editor.title, exact: true})
  const dialog = page.locator('dialog[open]')
  const close = page.getByRole('button', {name: editor.close, exact: true})

  await page.getByRole('button', {name: encryption.create, exact: true}).click()
  await expect(title).toBeFocused()
  await page.keyboard.type('My note')
  await expect(title).toHaveText('My note')
  await expect(dialog).toHaveCount(1)
  await page.getByRole('button', {name: editor.save, exact: true}).click()
  await expect(
    page.getByRole('button', {name: editor.synced, exact: true}),
  ).toBeVisible()
  await close.click()

  const note = page.getByRole('button', {name: 'My note', exact: true})
  await note.press('Enter')
  await expect(title).toBeFocused()
  await close.click()
  await expect(dialog).toHaveCount(0)

  await note.click()
  await expect(title).toHaveAttribute('contenteditable', 'true')
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  )
  await expect(title).not.toBeFocused()
  await close.click()
  await expect(dialog).toHaveCount(0)

  // Tab while the note is still loading chooses a control that must keep focus.
  let release = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  await page.route('**/api/note-encryption/*', async (route) => {
    await held
    await route.continue()
  })
  await note.press('Enter')
  await expect(dialog).toHaveCount(1)
  await expect(title).toHaveAttribute('contenteditable', 'false')
  await page.keyboard.press('Tab')
  const chosen = await page.evaluateHandle(() => document.activeElement)
  release()
  await expect(title).toHaveAttribute('contenteditable', 'true')
  await page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  )
  expect(
    await chosen.evaluate(
      (element) =>
        element !== document.body && element === document.activeElement,
    ),
  ).toBe(true)
  await expect(title).not.toBeFocused()
})

// Holds reads so the loading state lasts until the test releases it.
async function holdReads(page: Page, url: string) {
  let release = () => {}
  const held = new Promise<void>((resolve) => (release = resolve))
  await page.route(url, async (route) => {
    if (route.request().method() === 'GET') await held
    await route.continue()
  })
  return () => release()
}

// A closed note can be reopened by the next key press, so check that the dialog
// under test is still the one that was opened.
async function openDialog(page: Page) {
  const dialog = await page.locator('dialog[open]').elementHandle()
  return async () =>
    expect(
      await dialog!.evaluate(
        (element) => element.isConnected && element.hasAttribute('open'),
      ),
    ).toBe(true)
}

const twoFrames = (page: Page) =>
  page.evaluate(
    () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      ),
  )

test('a repeated Enter or Space while an encrypted note loads keeps it open', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(90_000)
  expect(noteApp.ownerId).toBeTruthy()
  await enroll(page)
  await saveNote(page, 'Loading note')
  const {encryptedEditor: editor} = en.note
  const note = page.getByRole('button', {name: 'Loading note', exact: true})
  const title = page.getByRole('textbox', {name: editor.title, exact: true})
  const dialog = page.locator('dialog[open]')
  const close = page.getByRole('button', {name: editor.close, exact: true})

  for (const key of ['Enter', 'Space']) {
    const release = await holdReads(page, '**/api/note-encryption/*')
    await note.press(key)
    await expect(title).toHaveAttribute('contenteditable', 'false')
    const stillOpen = await openDialog(page)
    await page.keyboard.press(key)
    await page.keyboard.press(key === 'Enter' ? 'Space' : 'Enter')
    release()
    await expect(title).toBeFocused()
    await stillOpen()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await expect(note).toBeFocused()
  }

  // Close stays the first Tab stop and works while the note is loading.
  let release = await holdReads(page, '**/api/note-encryption/*')
  await note.press('Enter')
  await expect(title).toHaveAttribute('contenteditable', 'false')
  await page.keyboard.press('Tab')
  await expect(close).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(dialog).toHaveCount(0)
  await expect(note).toBeFocused()
  release()

  release = await holdReads(page, '**/api/note-encryption/*')
  await note.press('Enter')
  await expect(title).toHaveAttribute('contenteditable', 'false')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(note).toBeFocused()
  release()
})

test('keyboard opening an encrypted note from the notes list reaches its editor', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(120_000)
  expect(noteApp.ownerId).toBeTruthy()
  const phrase = await enroll(page)
  const id = await saveNote(page, 'Listed note')
  const {encryptedEditor: editor, vault} = en.note
  const title = page.getByRole('textbox', {name: editor.title, exact: true})
  const dialog = page.locator('dialog[open]')
  const card = page.locator(`a[data-note-id="${id}"]`)
  const toList = () =>
    page.locator('a[href="/en/eton"]').filter({visible: true}).first().click()
  const expectList = async () => {
    await expect(page).toHaveURL(/\/en\/eton$/)
    await expect(dialog).toHaveCount(0)
    await expect(card).toBeFocused()
  }
  // A client-side navigation keeps the vault unlocked.
  await toList()

  let release = await holdReads(page, '**/api/note-vault')
  await card.press('Enter')
  await expect(dialog).toHaveCount(1)
  let stillOpen = await openDialog(page)
  await page.keyboard.press('Enter')
  await page.keyboard.press('Space')
  release()
  await expect(title).toBeFocused()
  await stillOpen()
  await page.keyboard.press('Escape')
  await expectList()

  // Pointer opening leaves focus on the dialog, where Escape still works.
  await card.click()
  await expect(title).toHaveAttribute('contenteditable', 'true')
  await twoFrames(page)
  await expect(title).not.toBeFocused()
  await page.keyboard.press('Escape')
  await expectList()

  // Each open follows its own input, not that of an earlier visit.
  await card.press('Enter')
  await expect(title).toBeFocused()
  await page.keyboard.press('Escape')
  await expectList()

  // Tab during the vault read is a choice the editor must not override.
  release = await holdReads(page, '**/api/note-vault')
  await card.press('Enter')
  await expect(dialog).toHaveCount(1)
  await page.keyboard.press('Tab')
  release()
  await expect(title).toHaveAttribute('contenteditable', 'true')
  await twoFrames(page)
  await expect(title).not.toBeFocused()
  await page.keyboard.press('Escape')
  await expectList()

  // That choice belonged to the earlier visit only.
  await card.press('Enter')
  await expect(title).toBeFocused()
  await page.keyboard.press('Escape')
  await expectList()

  // A reload locks the vault; unlocking is still part of opening the note.
  await page.reload()
  await card.press('Enter')
  const passphrase = page.getByLabel(vault.passphrase, {exact: true})
  await expect(passphrase).toBeVisible()
  stillOpen = await openDialog(page)
  await page.keyboard.press('Enter')
  await page.keyboard.press('Space')
  await stillOpen()
  for (let tabs = 0; tabs < 5; tabs++) {
    if (await passphrase.evaluate((el) => el === document.activeElement)) break
    await page.keyboard.press('Tab')
  }
  await expect(passphrase).toBeFocused()
  await page.keyboard.insertText(phrase)
  const submit = page.getByRole('button', {name: vault.unlock, exact: true})
  for (let tabs = 0; tabs < 5; tabs++) {
    if (await submit.evaluate((el) => el === document.activeElement)) break
    await page.keyboard.press('Tab')
  }
  await expect(submit).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(title).toBeFocused()
  await page.keyboard.press('Escape')
  await expectList()
})

// Holds the 200 ms sleep between closing a note dialog and leaving its route.
async function holdCloseTimer(page: Page) {
  await page.addInitScript(() => {
    const held: (() => void)[] = []
    const real = window.setTimeout.bind(window)
    let holding = false
    window.setTimeout = ((handler: TimerHandler, ms?: number) => {
      if (holding && ms === 200 && String(handler).includes('[native code]')) {
        held.push(handler as () => void)
        return 0
      }
      return real(handler, ms)
    }) as typeof window.setTimeout
    Object.assign(window, {
      holdClose: () => (holding = true),
      heldCloses: () => held.length,
      releaseClose: () => {
        holding = false
        held.splice(0).forEach((resolve) => resolve())
      },
    })
  })
}

type CloseTimer = {
  holdClose: () => void
  heldCloses: () => number
  releaseClose: () => void
}

// Holds crypto.subtle.encrypt while armed so checkpoint saves stay in flight
// until the test releases them.
async function installSealGate(page: Page) {
  await page.addInitScript(() => {
    const realEncrypt = crypto.subtle.encrypt.bind(crypto.subtle)
    let armed = false
    let completed = 0
    const held: (() => void)[] = []
    crypto.subtle.encrypt = (async (
      ...args: Parameters<typeof realEncrypt>
    ) => {
      if (armed) {
        await new Promise<void>((resolve) => held.push(resolve))
      }
      const result = await realEncrypt(...args)
      if (armed) completed++
      return result
    }) as typeof crypto.subtle.encrypt
    Object.assign(window, {
      sealGate: {
        arm: () => {
          armed = true
          completed = 0
        },
        disarm: () => {
          armed = false
          held.splice(0).forEach((resolve) => resolve())
        },
        heldCount: () => held.length,
        completedCount: () => completed,
        releaseNext: () => held.shift()?.(),
        releaseAll: () => held.splice(0).forEach((resolve) => resolve()),
      },
    })
  })
}

type SealGateHandle = {
  arm: () => void
  disarm: () => void
  heldCount: () => number
  completedCount: () => number
  releaseNext: () => void
  releaseAll: () => void
}

function trackDocumentNavigations(page: Page) {
  const urls: string[] = []
  page.on('request', (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame())
      urls.push(request.url())
  })
  return urls
}

async function navigateClientSide(page: Page, path: string) {
  const link = page.locator(`a[href="${path}"]`).filter({visible: true}).first()
  await expect(link).toBeVisible()
  await link.click()
  await expect(page).toHaveURL(
    new RegExp(`${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`),
  )
}

async function expectVaultStillUnlocked(page: Page) {
  await navigateClientSide(page, '/en/collection/encrypted')
  await expect(
    page.getByRole('button', {name: en.note.vault.lock, exact: true}),
  ).toBeVisible()
}

test('holdLinkClicks drops a detached link without a full page load or locking the vault', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(90_000)
  await holdCloseTimer(page)
  const first = await noteApp.create()
  const other = await noteApp.save(await noteApp.create(), {
    title: '<p>Detached target note</p>',
  })
  await enroll(page)
  await navigateClientSide(page, '/en/eton')
  const docNavs = trackDocumentNavigations(page)

  await page.locator(`a[data-note-id="${first.id}"]`).click()
  await expect(
    page.getByRole('textbox', {name: 'Title', exact: true}),
  ).toBeFocused()
  await page.evaluate(() => (window as unknown as CloseTimer).holdClose())
  await page
    .getByRole('button', {name: 'Save and go back', exact: true})
    .click()
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as CloseTimer).heldCloses()),
    )
    .toBe(1)

  const target = page.locator(`a[data-note-id="${other.id}"]`)
  await target.click()
  await target.evaluate((el) => el.remove())
  await page.evaluate(() => (window as unknown as CloseTimer).releaseClose())

  await expect(page).toHaveURL(/\/en\/eton$/)
  await expect(page.locator('dialog[open]')).toHaveCount(0)
  await twoFrames(page)
  await page.waitForTimeout(300)
  expect(docNavs).toEqual([])
  await expect(page).toHaveURL(/\/en\/eton$/)
  await expectVaultStillUnlocked(page)
})

test('holdLinkClicks replays a detached link through a connected same-href link without locking the vault', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(90_000)
  await holdCloseTimer(page)
  const first = await noteApp.create()
  await enroll(page)
  await navigateClientSide(page, '/en/eton')
  const docNavs = trackDocumentNavigations(page)

  await page.locator(`a[data-note-id="${first.id}"]`).click()
  await expect(
    page.getByRole('textbox', {name: 'Title', exact: true}),
  ).toBeFocused()
  await page.evaluate(() => (window as unknown as CloseTimer).holdClose())
  await page
    .getByRole('button', {name: 'Save and go back', exact: true})
    .click()
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as CloseTimer).heldCloses()),
    )
    .toBe(1)

  // Click a temporary link that shares its href with the real sidebar Trash
  // link, then detach it before release.
  await page.evaluate(() => {
    const temp = document.createElement('a')
    temp.id = 'temp-detached-trash'
    temp.href = '/en/collection/trash'
    temp.textContent = 'Temp trash'
    document.body.append(temp)
    temp.click()
    temp.remove()
  })
  await page.evaluate(() => (window as unknown as CloseTimer).releaseClose())

  await expect(page).toHaveURL(/\/en\/collection\/trash$/)
  expect(docNavs).toEqual([])
  await expectVaultStillUnlocked(page)
})

test('navigation guard drops a link detached during an encrypted save without a full page load', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(90_000)
  expect(noteApp.ownerId).toBeTruthy()
  await installSealGate(page)
  await enroll(page)
  const id = await saveNote(page, 'Detached guard note')
  const {encryptedEditor: editor} = en.note

  await navigateClientSide(page, '/en/eton')
  await page.locator(`a[data-note-id="${id}"]`).click()
  const body = page.locator(
    `div[role="textbox"][aria-label="${editor.body}"][contenteditable="true"]`,
  )
  await expect(body).toBeVisible()
  const docNavs = trackDocumentNavigations(page)

  await page.evaluate(() =>
    (window as unknown as {sealGate: SealGateHandle}).sealGate.arm(),
  )
  await body.fill('Detached save edit')
  // Create a unique in-app link (no matching connected copy elsewhere) and click it.
  await page.evaluate(() => {
    const temp = document.createElement('a')
    temp.id = 'temp-detached-after-save'
    temp.href = '/en/collection/trash?detached=1'
    temp.textContent = 'Temp detached'
    document.body.append(temp)
    temp.click()
  })
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as {sealGate: SealGateHandle}).sealGate.heldCount(),
      ),
    )
    .toBeGreaterThanOrEqual(1)
  await page.evaluate(() =>
    document.getElementById('temp-detached-after-save')?.remove(),
  )
  await page.evaluate(() =>
    (window as unknown as {sealGate: SealGateHandle}).sealGate.releaseAll(),
  )
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as {sealGate: SealGateHandle}
        ).sealGate.completedCount(),
      ),
    )
    .toBeGreaterThanOrEqual(1)
  await twoFrames(page)
  await page.waitForTimeout(300)
  await page.evaluate(() =>
    (window as unknown as {sealGate: SealGateHandle}).sealGate.disarm(),
  )

  expect(docNavs).toEqual([])
  await expect(page).toHaveURL(new RegExp(`/en/eton/${id}$`))
  await expect(body).toHaveText('Detached save edit')
})

test('navigation guard re-checks encrypted edits typed while a save is running before navigating', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(90_000)
  expect(noteApp.ownerId).toBeTruthy()
  await installSealGate(page)
  await enroll(page)
  const id = await saveNote(page, 'Typing during save note')
  const {encryptedEditor: editor} = en.note

  await navigateClientSide(page, '/en/eton')
  await page.locator(`a[data-note-id="${id}"]`).click()
  const body = page.locator(
    `div[role="textbox"][aria-label="${editor.body}"][contenteditable="true"]`,
  )
  await expect(body).toBeVisible()
  const docNavs = trackDocumentNavigations(page)

  await page.evaluate(() =>
    (window as unknown as {sealGate: SealGateHandle}).sealGate.arm(),
  )
  await body.fill('First burst')
  // Click the sidebar link via DOM click so it fires even while the modal is open.
  await page.evaluate(() => {
    const link = document.querySelector<HTMLAnchorElement>(
      'a[href="/en/collection/trash"]',
    )
    if (!link) throw new Error('Missing trash link')
    link.click()
  })
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as {sealGate: SealGateHandle}).sealGate.heldCount(),
      ),
    )
    .toBe(1)

  // Type again while the first checkpoint seal is still in flight.
  await body.press('End')
  await page.keyboard.type(' plus second')
  await expect(body).toHaveText('First burst plus second')

  // Let only the first save finish; a second save must start before leaving.
  await page.evaluate(() =>
    (window as unknown as {sealGate: SealGateHandle}).sealGate.releaseNext(),
  )
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as {sealGate: SealGateHandle}
        ).sealGate.completedCount(),
      ),
    )
    .toBe(1)
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as {sealGate: SealGateHandle}).sealGate.heldCount(),
      ),
    )
    .toBeGreaterThanOrEqual(1)
  await expect(page).toHaveURL(new RegExp(`/en/eton/${id}$`))

  await page.evaluate(() =>
    (window as unknown as {sealGate: SealGateHandle}).sealGate.releaseAll(),
  )
  await expect(page).toHaveURL(/\/en\/collection\/trash$/)
  await page.evaluate(() =>
    (window as unknown as {sealGate: SealGateHandle}).sealGate.disarm(),
  )
  expect(docNavs).toEqual([])
  await expectVaultStillUnlocked(page)

  // Reopen the encrypted note and verify the text typed during the first save survived.
  await page
    .getByRole('button', {name: 'Typing during save note', exact: true})
    .click()
  await expect(body).toHaveText('First burst plus second')
})

test('navigation guard lets the latest clicked link win with one navigation while a save runs', async ({
  page,
  noteApp,
}) => {
  test.setTimeout(90_000)
  expect(noteApp.ownerId).toBeTruthy()
  await installSealGate(page)
  await page.addInitScript(() => {
    const visited: string[] = []
    for (const method of ['pushState', 'replaceState'] as const) {
      const original = history[method].bind(history)
      history[method] = (
        state: unknown,
        unused: string,
        url?: string | URL | null,
      ) => {
        if (url) visited.push(new URL(String(url), location.href).pathname)
        return original(state, unused, url)
      }
    }
    const clicks: string[] = []
    const originalClick = HTMLAnchorElement.prototype.click
    HTMLAnchorElement.prototype.click = function (
      this: HTMLAnchorElement,
      ...args: []
    ) {
      clicks.push(this.getAttribute('href') ?? this.href)
      return originalClick.apply(this, args)
    }
    Object.assign(window, {
      historyVisited: () => [...visited],
      clearHistoryVisited: () => {
        visited.length = 0
        clicks.length = 0
      },
      anchorClicks: () => [...clicks],
    })
  })
  await enroll(page)
  const id = await saveNote(page, 'Two clicks note')
  const {encryptedEditor: editor} = en.note

  await navigateClientSide(page, '/en/eton')
  await page.locator(`a[data-note-id="${id}"]`).click()
  const body = page.locator(
    `div[role="textbox"][aria-label="${editor.body}"][contenteditable="true"]`,
  )
  await expect(body).toBeVisible()
  const docNavs = trackDocumentNavigations(page)

  await page.evaluate(() => {
    ;(
      window as unknown as {clearHistoryVisited: () => void}
    ).clearHistoryVisited()
    ;(window as unknown as {sealGate: SealGateHandle}).sealGate.arm()
  })
  await body.fill('Two clicks edit')
  await page.evaluate(() => {
    document
      .querySelector<HTMLAnchorElement>('a[href="/en/collection/trash"]')!
      .click()
  })
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as {sealGate: SealGateHandle}).sealGate.heldCount(),
      ),
    )
    .toBe(1)

  await page.evaluate(() => {
    document
      .querySelector<HTMLAnchorElement>('a[href="/en/collection/encrypted"]')!
      .click()
  })
  // Reset right before releasing so only replayed clicks are counted.
  await page.evaluate(() =>
    (
      window as unknown as {clearHistoryVisited: () => void}
    ).clearHistoryVisited(),
  )
  await page.evaluate(() =>
    (window as unknown as {sealGate: SealGateHandle}).sealGate.releaseAll(),
  )

  await expect(page).toHaveURL(/\/en\/collection\/encrypted$/)
  await expect(
    page.getByRole('button', {name: en.note.vault.lock, exact: true}),
  ).toBeVisible()
  await page.evaluate(() =>
    (window as unknown as {sealGate: SealGateHandle}).sealGate.disarm(),
  )
  const [visited, clicks] = await page.evaluate(() => [
    (window as unknown as {historyVisited: () => string[]}).historyVisited(),
    (window as unknown as {anchorClicks: () => string[]}).anchorClicks(),
  ])
  expect(docNavs).toEqual([])
  expect(clicks).toEqual(['/en/collection/encrypted'])
  expect(visited).not.toContain('/en/collection/trash')
  expect(
    visited.filter((path) => path === '/en/collection/encrypted'),
  ).toHaveLength(1)
})

import type {Page} from '@playwright/test'
import {test, expect, body, title, drafts, fullPath} from './fixtures'
import type {Note} from '../../db/schema/notes'
import type {SyncRequest} from '../../lib/notes/sync'

for (const browserWork of [false, true]) {
  test(`direct note entry and reload return to ${browserWork ? 'Browser work' : 'Notes'} instead of unrelated history`, async ({
    page,
    noteApp,
  }) => {
    const note = await noteApp.create()
    await page.goto('/en/settings/appearance')
    await page.goto(
      `${fullPath(note)}${browserWork ? '?from=browser-work' : ''}`,
    )
    await expect(body(page)).toBeVisible()
    await page.reload()
    await expect(body(page)).toBeVisible()
    await page
      .getByRole('button', {name: 'Save and go back', exact: true})
      .click()
    await expect(page).toHaveURL(
      browserWork ? /\/en\/collection\/browser-work$/ : /\/en\/eton$/,
    )
  })
}

test('a note opened in a fresh tab has an in-app return destination', async ({
  page,
  noteApp,
}) => {
  const note = await noteApp.create()
  await page.goto(fullPath(note))
  await expect(body(page)).toBeVisible()
  await page
    .getByRole('button', {name: 'Save and go back', exact: true})
    .click()
  await expect(page).toHaveURL(/\/en\/eton$/)
})

test('intercepted note dismissal restores the collection', async ({
  page,
  noteApp,
}) => {
  const note = await noteApp.create()
  await page.goto('/en/eton')
  await page.locator(`a[href="/en/eton/${note.id}"]`).first().click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page
    .getByRole('button', {name: 'Save and go back', exact: true})
    .click()
  await expect(page).toHaveURL(/\/en\/eton$/)
  await expect(page.getByRole('dialog')).not.toBeVisible()
})

/** Holds the wait between closing a note dialog and leaving its route. */
async function holdCloseTimer(page: Page) {
  await page.addInitScript(() => {
    const held: (() => void)[] = []
    const real = window.setTimeout.bind(window)
    const back = window.history.back.bind(window.history)
    let holding = false
    let backs = 0
    window.history.back = () => {
      backs++
      back()
    }
    window.setTimeout = ((handler: TimerHandler, ms?: number) => {
      // The app's sleep() passes a promise resolver, which is native code.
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
      backCalls: () => backs,
    })
  })
}

type CloseTimer = {
  holdClose: () => void
  heldCloses: () => number
  releaseClose: () => void
  backCalls: () => number
}

async function closeWithHeldTimer(page: Page) {
  await page.evaluate(() => (window as unknown as CloseTimer).holdClose())
  await page
    .getByRole('button', {name: 'Save and go back', exact: true})
    .click()
  await expect
    .poll(() =>
      page.evaluate(() => (window as unknown as CloseTimer).heldCloses()),
    )
    .toBe(1)
}

const releaseClose = (page: Page) =>
  page.evaluate(() => (window as unknown as CloseTimer).releaseClose())

async function twoNotes(noteApp: {
  create: () => Promise<Note>
  save: (note: Note, content: {title: string}) => Promise<Note>
}) {
  const first = await noteApp.create()
  const second = await noteApp.save(await noteApp.create(), {
    title: '<p>Second note</p>',
  })
  return {first, second}
}

const cardFor = (page: Page, note: Note) =>
  page.locator(`a[data-note-id="${note.id}"]`)

async function expectOpenNote(page: Page, note: Note, heading: string) {
  await expect(page).toHaveURL(new RegExp(`/en/eton/${note.id}$`))
  await expect(title(page)).toHaveText(heading)
  await expect(title(page)).toBeFocused()
  await page.keyboard.type(' again')
  await expect(title(page)).toHaveText(`${heading} again`)
}

async function expectBackToCollection(page: Page) {
  await page.goBack()
  await expect(page).toHaveURL(/\/en\/eton$/)
  await expect(page.locator('dialog[open]')).toHaveCount(0)
}

for (const target of ['the same', 'another'] as const) {
  test(`clicking ${target} note before a closed dialog leaves its route opens it`, async ({
    page,
    noteApp,
  }) => {
    const {first, second} = await twoNotes(noteApp)
    const clicked = target === 'the same' ? first : second
    await holdCloseTimer(page)
    await page.goto('/en/eton')
    await cardFor(page, first).click()
    await expect(title(page)).toBeFocused()

    await closeWithHeldTimer(page)
    await cardFor(page, clicked).click()
    await releaseClose(page)

    await expectOpenNote(
      page,
      clicked,
      target === 'the same' ? 'Browser regression note' : 'Second note',
    )
    await expectBackToCollection(page)
    // Closing the reopened dialog still returns to its card.
    await cardFor(page, clicked).click()
    await expect(title(page)).toBeFocused()
    await page
      .getByRole('button', {name: 'Save and go back', exact: true})
      .click()
    await expect(page).toHaveURL(/\/en\/eton$/)
    await expect(cardFor(page, clicked)).toBeFocused()
  })

  test(`clicking ${target} note while Back is still being applied opens it`, async ({
    page,
    noteApp,
  }) => {
    const {first, second} = await twoNotes(noteApp)
    const clicked = target === 'the same' ? first : second
    await page.goto('/en/eton')
    await cardFor(page, first).click()
    await expect(title(page)).toBeFocused()
    // Registered after the router's own listener, so the click lands after it
    // has received Back and before React can commit the collection.
    await page.evaluate(
      (id) =>
        window.addEventListener(
          'popstate',
          () =>
            document
              .querySelector<HTMLElement>(`a[data-note-id="${id}"]`)!
              .click(),
          {once: true},
        ),
      clicked.id,
    )
    await page
      .getByRole('button', {name: 'Save and go back', exact: true})
      .click()

    await expectOpenNote(
      page,
      clicked,
      target === 'the same' ? 'Browser regression note' : 'Second note',
    )
    await expectBackToCollection(page)
  })
}

test('Back while a note dialog is closing is not repeated by the close', async ({
  page,
  noteApp,
}) => {
  const note = await noteApp.create()
  await holdCloseTimer(page)
  await page.goto('/en/eton')
  // In-app history before the collection, so that a stray traversal stays in
  // this document, where it is counted.
  await page.getByRole('link', {name: 'Recently deleted', exact: true}).click()
  await expect(page).toHaveURL(/\/en\/collection\/trash$/)
  await page.getByRole('link', {name: 'All notes', exact: true}).click()
  await expect(page).toHaveURL(/\/en\/eton$/)
  await cardFor(page, note).click()
  await expect(title(page)).toBeFocused()

  await closeWithHeldTimer(page)
  await page.goBack()
  await expect(page).toHaveURL(/\/en\/eton$/)
  await expect(page.locator('dialog[open]')).toHaveCount(0)
  await expect(cardFor(page, note)).toBeVisible()
  await releaseClose(page)

  expect(
    await page.evaluate(() => (window as unknown as CloseTimer).backCalls()),
  ).toBe(0)
  await expect(page).toHaveURL(/\/en\/eton$/)
})

test('a note whose save finishes after Back opens again', async ({
  page,
  noteApp,
}) => {
  const note = await noteApp.create()
  let held = false
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/note/sync', async (route) => {
    held = true
    await gate
    await route.continue()
  })
  await page.goto('/en/eton')
  await cardFor(page, note).click()
  await expect(title(page)).toBeFocused()
  await page.keyboard.type(' saved')
  // Announced once the close that was waiting for the save has finished.
  await page.evaluate(() =>
    window.addEventListener(
      'note-list-stale',
      () => Object.assign(window, {closeFinished: true}),
      {once: true},
    ),
  )
  await page
    .getByRole('button', {name: 'Save and go back', exact: true})
    .click()
  await expect.poll(() => held).toBe(true)
  await expectBackToCollection(page)
  release()
  await page.waitForFunction(() => 'closeFinished' in window)

  await cardFor(page, note).click()
  await expectOpenNote(page, note, 'Browser regression note saved')
  await expectBackToCollection(page)
})

test('a directly opened missing page provides a localized in-app back link', async ({
  page,
}) => {
  await page.goto('/vi/missing-navigation-test')
  const back = page.getByRole('link', {name: 'Quay lại', exact: true})
  await expect(back).toHaveAttribute('href', /^\/vi\/?$/)
  await back.click()
  await expect(page).toHaveURL(/\/vi\/?$/)
})

for (const inFlight of [false, true]) {
  test(`closing recovered creation ${inFlight ? 'waits for an in-flight retry' : 'starts the retry'} and returns to Notes`, async ({
    page,
    noteApp,
  }) => {
    let save = false
    let release!: () => void
    const responseGate = new Promise<void>((resolve) => {
      release = resolve
    })
    let committed!: () => void
    const creationCommitted = new Promise<void>((resolve) => {
      committed = resolve
    })
    const requests: SyncRequest[] = []
    await page.route('**/api/note/sync', async (route) => {
      if (!save) {
        await route.fulfill({status: 503, json: {status: 'retryable_error'}})
        return
      }
      requests.push(route.request().postDataJSON() as SyncRequest)
      const response = await route.fetch()
      expect((await response.json()).status).toBe('success')
      committed()
      await responseGate
      await route.fulfill({response})
    })
    await page.goto('/en/eton')
    await page.goto('/en/full/eton/new')
    await title(page).fill('Close during creation')
    await body(page).fill('Retain this browser work')
    await expect
      .poll(async () =>
        (await drafts(page)).some(
          (row) =>
            !row.noteId &&
            row.draft.content === '<p>Retain this browser work</p>',
        ),
      )
      .toBe(true)
    const close = page.getByRole('button', {
      name: 'Save and go back',
      exact: true,
    })
    await close.click()
    await expect(page).toHaveURL(/\/en\/eton$/)
    await page
      .getByRole('link')
      .filter({hasText: 'Close during creation'})
      .click()
    await expect(body(page)).toHaveText('Retain this browser work')
    await expect(page).toHaveURL(/\/recover\/[^?]+\?draft=/)
    // Hydration installs a durable continuation before retry/close can run.
    await expect(
      page.getByRole('button', {name: 'Retry', exact: true}),
    ).toBeVisible()
    save = true
    if (inFlight) {
      await page.getByRole('button', {name: 'Retry', exact: true}).click()
      await creationCommitted
    }
    await close.click()
    await expect(close).toBeDisabled()
    await creationCommitted
    release()
    await expect(page).toHaveURL(/\/en\/eton$/)
    await expect(body(page)).toHaveCount(0)
    const card = page
      .getByRole('link')
      .filter({hasText: 'Close during creation'})
    await expect(card).toHaveCount(1)
    expect(requests).toHaveLength(1)
    const notes = await noteApp.all()
    expect(notes).toHaveLength(1)
    expect(notes[0].content).toBe('<p>Retain this browser work</p>')
    await page.reload()
    await expect(page).toHaveURL(/\/en\/eton$/)
    await expect(card).toHaveCount(1)
    await card.click()
    await expect(body(page)).toHaveText('Retain this browser work')
  })
}

test('a repeated Enter or Space while the note dialog mounts keeps it open', async ({
  page,
  noteApp,
}) => {
  const note = await noteApp.create()
  // Holding animation frames stretches the moment before the editor takes
  // focus, which a held key can otherwise reach.
  await page.addInitScript(() => {
    const request = window.requestAnimationFrame.bind(window)
    const cancel = window.cancelAnimationFrame.bind(window)
    const queued = new Map<number, FrameRequestCallback>()
    let held = false
    let id = 0
    window.requestAnimationFrame = (callback) => {
      if (!held) return request(callback)
      queued.set(--id, callback)
      return id
    }
    window.cancelAnimationFrame = (handle) => {
      if (!queued.delete(handle)) cancel(handle)
    }
    Object.assign(window, {
      holdFrames(value: boolean) {
        held = value
        if (held) return
        for (const callback of queued.values()) request(callback)
        queued.clear()
      },
    })
  })
  const holdFrames = (value: boolean) =>
    page.evaluate(
      (held) =>
        (window as unknown as {holdFrames: (v: boolean) => void}).holdFrames(
          held,
        ),
      value,
    )
  const dialog = page.locator('dialog[open]')
  const card = page.locator(`a[data-note-id="${note.id}"]`)
  const close = page.getByRole('button', {
    name: 'Save and go back',
    exact: true,
  })
  await page.goto('/en/eton')

  await card.focus()
  await holdFrames(true)
  await page.keyboard.press('Enter')
  await expect(dialog).toHaveCount(1)
  const opened = await dialog.elementHandle()
  await page.keyboard.press('Enter')
  await page.keyboard.press('Space')
  await holdFrames(false)
  await expect(title(page)).toBeFocused()
  // The same dialog, not one reopened by the key that followed a close.
  expect(await opened!.evaluate((element) => element.isConnected)).toBe(true)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(card).toBeFocused()

  // Close is still the first Tab stop, and choosing it keeps focus there.
  // Restoring a cached route needs frames, so start from a fresh document.
  await page.goto('/en/eton')
  await card.focus()
  await holdFrames(true)
  await page.keyboard.press('Enter')
  await expect(dialog).toHaveCount(1)
  await page.keyboard.press('Tab')
  await expect(close).toBeFocused()
  await holdFrames(false)
  await expect(close).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(dialog).toHaveCount(0)
  await expect(card).toBeFocused()
})

/** Types into the open note and closes it, holding the save until `release`. */
async function closeDuringHeldSave(page: Page) {
  let held = false
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route('**/api/note/sync', async (route) => {
    held = true
    await gate
    await route.continue()
  })
  await title(page).press('End')
  await page.keyboard.type(' saved')
  // Announced once the close that was waiting for the save has finished.
  await page.evaluate(() =>
    window.addEventListener(
      'note-list-stale',
      () => Object.assign(window, {closeFinished: true}),
      {once: true},
    ),
  )
  await page
    .getByRole('button', {name: 'Save and go back', exact: true})
    .click()
  await expect.poll(() => held).toBe(true)
  return async () => {
    release()
    await page.waitForFunction(() => 'closeFinished' in window)
    // Outlasts the dialog's closing animation and any navigation it starts.
    await page.waitForTimeout(1000)
  }
}

test('a note reopened while its save is still running stays open', async ({
  page,
  noteApp,
}) => {
  const note = await noteApp.create()
  await page.goto('/en/eton')
  await cardFor(page, note).click()
  await expect(title(page)).toBeFocused()
  const finishSave = await closeDuringHeldSave(page)
  await expectBackToCollection(page)
  await cardFor(page, note).click()
  await expect(title(page)).toHaveText('Browser regression note saved')
  await finishSave()
  await expect(page).toHaveURL(new RegExp(`/en/eton/${note.id}$`))
  await expect(page.locator('dialog[open]')).toHaveCount(1)
  await expect(title(page)).toHaveText('Browser regression note saved')
  await title(page).press('End')
  await page.keyboard.type(' again')
  await expect
    .poll(async () => (await noteApp.read(note.id)).title)
    .toBe('<p>Browser regression note saved again</p>')
  await expectBackToCollection(page)
})

test('a full-page save that finishes after Back does not redirect', async ({
  page,
  noteApp,
}) => {
  const note = await noteApp.create()
  // A phone opens the note on its full page, with in-app history behind it.
  await page.setViewportSize({width: 390, height: 800})
  await page.goto('/en/eton')
  await cardFor(page, note).click()
  await expect(page).toHaveURL(new RegExp(`${fullPath(note)}$`))
  await expect(title(page)).toBeVisible()
  if (!(await title(page).isEditable()))
    await page.getByRole('button', {name: 'Edit', exact: true}).click()
  const finishSave = await closeDuringHeldSave(page)
  await page.goBack()
  await expect(page).toHaveURL(/\/en\/eton$/)
  await page.setViewportSize({width: 1440, height: 1000})
  await page.getByRole('link', {name: 'Recently deleted', exact: true}).click()
  await expect(page).toHaveURL(/\/en\/collection\/trash$/)
  await finishSave()
  await expect(page).toHaveURL(/\/en\/collection\/trash$/)
  expect((await noteApp.read(note.id)).title).toBe(
    '<p>Browser regression note saved</p>',
  )
})

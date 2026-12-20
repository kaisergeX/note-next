import {
  test,
  expect,
  body,
  title,
  drafts,
  fullPath,
  refresh,
  review,
} from './fixtures'
import type {SyncRequest} from '../../lib/notes/sync'
import type {Page} from '@playwright/test'

async function delayInitialFocus(page: Page) {
  await page.addInitScript(() => {
    const queued: FrameRequestCallback[] = []
    const raf = window.requestAnimationFrame.bind(window)
    window.requestAnimationFrame = (callback) => {
      const source = callback.toString()
      if (source.includes('isDestroyed') && /\bfocus\(/.test(source)) {
        queued.push(callback)
        return raf(() => {})
      }
      return raf(callback)
    }
    Object.assign(window, {
      pendingEditorFocus: () => queued.length,
      releaseEditorFocus: () =>
        queued.splice(0).forEach((callback) => callback(performance.now())),
    })
  })
}

test('initial desktop autofocus still places the caret at the title end when no field was chosen', async ({
  page,
  noteApp,
}) => {
  const note = await noteApp.create()
  await page.goto(fullPath(note))
  await expect(title(page)).toBeFocused()
  await page.keyboard.type(' Continued title')
  await expect(title(page)).toHaveText(
    'Browser regression note Continued title',
  )
  await expect(body(page)).toHaveText('Original body')
})

test('initial title autofocus never takes focus back after the user chooses the body', async ({
  page,
  noteApp,
}) => {
  const note = await noteApp.create()
  await delayInitialFocus(page)
  await page.goto(fullPath(note))
  await expect(body(page)).toBeEditable()
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as {pendingEditorFocus: () => number}
        ).pendingEditorFocus(),
      ),
    )
    .toBeGreaterThan(0)
  await body(page).click()
  await page.keyboard.press('End')
  await expect(body(page)).toBeFocused()
  // An already scheduled startup callback can run after a real user click.
  await page.evaluate(() =>
    (
      window as unknown as {releaseEditorFocus: () => void}
    ).releaseEditorFocus(),
  )
  await page.keyboard.type(' Early body input')
  await expect(body(page)).toHaveText('Original body Early body input')
  await expect(title(page)).toHaveText('Browser regression note')
  await expect
    .poll(async () => (await noteApp.read(note.id)).content)
    .toBe('<p>Original body Early body input</p>')
})

test('initial title autofocus preserves the title caret the user already chose', async ({
  page,
  noteApp,
}) => {
  const note = await noteApp.create()
  await delayInitialFocus(page)
  await page.goto(fullPath(note))
  await expect(title(page)).toBeEditable()
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as {pendingEditorFocus: () => number}
        ).pendingEditorFocus(),
      ),
    )
    .toBeGreaterThan(0)
  await title(page).click()
  await page.keyboard.press('Home')
  await page.keyboard.press('ArrowRight')
  await page.evaluate(() =>
    (
      window as unknown as {releaseEditorFocus: () => void}
    ).releaseEditorFocus(),
  )
  await page.keyboard.type('X')
  await expect(title(page)).toHaveText('BXrowser regression note')
  await expect(body(page)).toHaveText('Original body')
})

test('failed sync survives close, Notes reopening, modal/full handoff and reload', async ({
  page,
  noteApp,
}) => {
  const note = await noteApp.create()
  await page.route('**/api/note/sync', (route) =>
    route.fulfill({status: 503, json: {status: 'retryable_error'}}),
  )
  await page.goto('/en/eton')
  await page.goto(fullPath(note))
  await body(page).fill('Browser continuation')
  await expect
    .poll(async () =>
      (await drafts(page)).some(
        (row) =>
          row.noteId === note.id &&
          row.draft.content === '<p>Browser continuation</p>',
      ),
    )
    .toBe(true)
  await page
    .getByRole('button', {name: 'Save and go back', exact: true})
    .click()
  await expect(page).toHaveURL(/\/en\/eton$/)
  const card = page.getByRole('link').filter({hasText: 'Browser continuation'})
  await expect(card).toHaveCount(1)
  await card.click()
  await expect(body(page)).toHaveText('Browser continuation')
  await page.getByRole('link', {name: 'Full page view', exact: true}).click()
  await expect(page).toHaveURL(new RegExp(`/full/eton/${note.id}$`))
  await expect(body(page)).toHaveText('Browser continuation')
  await page.reload()
  await expect(body(page)).toHaveText('Browser continuation')
  expect((await noteApp.read(note.id)).content).toBe(note.content)
})

test('browser-only note gets a durable recovery URL and one server identity after retry', async ({
  page,
  noteApp,
}) => {
  await page.route('**/api/note/sync', (route) =>
    route.fulfill({status: 503, json: {status: 'retryable_error'}}),
  )
  await page.goto('/en/eton')
  await page.goto('/en/full/eton/new')
  await title(page).fill('Browser-only note')
  await body(page).fill('Not on the server yet')
  await expect
    .poll(async () =>
      (await drafts(page)).some(
        (row) =>
          !row.noteId && row.draft.content === '<p>Not on the server yet</p>',
      ),
    )
    .toBe(true)
  await page
    .getByRole('button', {name: 'Save and go back', exact: true})
    .click()
  await page.getByRole('link').filter({hasText: 'Browser-only note'}).click()
  await expect(page).toHaveURL(/\/recover\/[^?]+\?draft=/)
  await expect(body(page)).toHaveText('Not on the server yet')
  const durableURL = page.url()
  await page.reload()
  await expect(body(page)).toHaveText('Not on the server yet')
  expect(page.url()).not.toBe(durableURL) // source ID is retired only after durable resumption
  await expect(page).toHaveURL(/\?draft=/)
  await page.unroute('**/api/note/sync')
  await page
    .getByRole('button', {name: 'Save and go back', exact: true})
    .click()
  await expect.poll(async () => (await noteApp.all()).length).toBe(1)
  await expect(
    page.getByRole('link').filter({hasText: 'Browser-only note'}),
  ).toHaveCount(1)
  const [saved] = await noteApp.all()
  expect(saved.content).toBe('<p>Not on the server yet</p>')
})

test('conflict reload and RSC refresh retain local work, independent fields and editor identity', async ({
  page,
  noteApp,
}) => {
  const {original, remote, local} = await noteApp.conflict()
  await page.reload()
  await expect(body(page)).toHaveText(local)
  await expect(title(page)).toHaveText('Independent saved title')
  const editor = await body(page).elementHandle()
  await refresh(page)
  await expect
    .poll(() => editor!.evaluate((element) => element.isConnected))
    .toBe(true)
  await page.getByRole('button', {name: 'Review changes', exact: true}).click()
  await expect(
    review(page).getByRole('region', {name: 'Saved version', exact: true}),
  ).toContainText('Saved elsewhere')
  await review(page)
    .getByRole('button', {name: 'Close comparison', exact: true})
    .click()
  await page.reload()
  await expect(body(page)).toHaveText(local)
  expect((await noteApp.read(original.id)).revision).toBe(remote.revision)
})

test('Use mine rejects a newer server edit and only saves against the newly displayed revision', async ({
  page,
  noteApp,
}) => {
  const {original, remote, local} = await noteApp.conflict()
  await page.getByRole('button', {name: 'Review changes', exact: true}).click()
  const dialog = review(page)
  await expect(
    dialog.getByRole('button', {name: 'Use mine', exact: true}),
  ).toBeEnabled()
  const newer = await noteApp.save(remote, {
    content: '<p>Changed during review</p>',
  })
  const rejection = page.waitForResponse(
    async (response) =>
      response.url().endsWith('/api/note/sync') &&
      (await response.json()).status === 'conflict',
  )
  await dialog.getByRole('button', {name: 'Use mine', exact: true}).click()
  await rejection
  await expect(
    dialog.getByRole('region', {name: 'Saved version', exact: true}),
  ).toContainText('Changed during review')
  expect((await noteApp.read(original.id)).revision).toBe(newer.revision)
  await expect(body(page)).toHaveText(local)
  const accepted = page.waitForRequest(
    (request) =>
      request.url().endsWith('/api/note/sync') && request.method() === 'POST',
  )
  const acknowledged = page.waitForResponse((response) =>
    response.url().endsWith('/api/note/sync'),
  )
  await dialog.getByRole('button', {name: 'Use mine', exact: true}).click()
  expect((await accepted).postDataJSON().expectedRevision).toBe(newer.revision)
  expect((await (await acknowledged).json()).status).toBe('success')
  await expect(dialog).not.toBeVisible()
  expect((await noteApp.read(original.id)).content).toBe(`<p>${local}</p>`)
})

test('Use saved requires discard confirmation and rechecks freshness before replacing local work', async ({
  page,
  noteApp,
}) => {
  const {original, remote, local} = await noteApp.conflict()
  await page.getByRole('button', {name: 'Review changes', exact: true}).click()
  const dialog = review(page)
  await expect(
    dialog.getByRole('button', {name: 'Use saved', exact: true}),
  ).toBeEnabled()
  const newer = await noteApp.save(remote, {
    content: '<p>Saved again during review</p>',
  })
  await dialog.getByRole('button', {name: 'Use saved', exact: true}).click()
  await expect(body(page)).toHaveText(local)
  await dialog
    .getByRole('button', {
      name: 'Discard my changes and use saved',
      exact: true,
    })
    .click()
  await expect(
    dialog.getByRole('region', {name: 'Saved version', exact: true}),
  ).toContainText('Saved again during review')
  await expect(body(page)).toHaveText(local)
  expect((await noteApp.read(original.id)).revision).toBe(newer.revision)
  await dialog
    .getByRole('button', {
      name: 'Discard my changes and use saved',
      exact: true,
    })
    .click()
  await expect(dialog).not.toBeVisible()
  await expect(body(page)).toHaveText('Saved again during review')
  await expect
    .poll(
      async () =>
        (await drafts(page)).filter((row) => row.noteId === original.id).length,
    )
    .toBe(0)
  expect((await noteApp.read(original.id)).revision).toBe(newer.revision)
})

for (const reloadBeforeRetry of [false, true]) {
  test(`Keep both retries a lost creation response ${reloadBeforeRetry ? 'after reload' : 'in place'} without duplicates or changing the original`, async ({
    page,
    noteApp,
  }) => {
    const {original, remote, local} = await noteApp.conflict()
    await page
      .getByRole('button', {name: 'Review changes', exact: true})
      .click()
    const dialog = review(page)
    await expect(
      dialog.getByRole('button', {name: 'Keep both', exact: true}),
    ).toBeEnabled()
    const creations: SyncRequest[] = []
    await page.route('**/api/note/sync', async (route) => {
      const request = route.request().postDataJSON() as SyncRequest
      if (!request.noteId) {
        creations.push(request)
        if (creations.length === 1) {
          const response = await route.fetch()
          expect((await response.json()).status).toBe('success')
          await route.abort('failed')
          return
        }
      }
      await route.continue()
    })
    await dialog.getByRole('button', {name: 'Keep both', exact: true}).click()
    await expect(
      page.getByRole('button', {name: 'Retry', exact: true}),
    ).toBeVisible()
    await expect(page).toHaveURL(/\/full\/eton\/recover\//)
    if (reloadBeforeRetry) {
      await page.reload()
      await expect(body(page)).toHaveText(local)
    } else await page.getByRole('button', {name: 'Retry', exact: true}).click()
    await expect.poll(async () => (await noteApp.all()).length).toBe(2)
    await expect(page).toHaveURL(
      new RegExp(`/full/eton/${creations[0].creationId}$`),
    )
    expect(creations).toHaveLength(2)
    expect(creations[1]).toEqual(creations[0])
    expect((await noteApp.read(original.id)).revision).toBe(remote.revision)
    expect((await noteApp.read(creations[0].creationId)).content).toBe(
      `<p>${local}</p>`,
    )
    await expect(body(page)).toHaveText(local)
  })
}

test('failed freshness read blocks decisions, preserves local work, and can retry', async ({
  page,
  noteApp,
}) => {
  const {original, local} = await noteApp.conflict()
  const path = `**/api/note/${original.id}`
  await page.route(path, (route) =>
    route.fulfill({status: 503, json: {message: 'Temporary test failure'}}),
  )
  await page.getByRole('button', {name: 'Review changes', exact: true}).click()
  const dialog = review(page)
  await expect(dialog.getByRole('alert')).toBeVisible()
  for (const name of ['Use mine', 'Use saved', 'Keep both'])
    await expect(dialog.getByRole('button', {name, exact: true})).toBeDisabled()
  await expect(body(page)).toHaveText(local)
  expect(
    (await drafts(page)).some(
      (row) => row.noteId === original.id && !row.unavailable,
    ),
  ).toBe(true)
  await page.unroute(path)
  await dialog.getByRole('button', {name: 'Retry', exact: true}).click()
  await expect(
    dialog.getByRole('button', {name: 'Use mine', exact: true}),
  ).toBeEnabled()
  await expect(dialog.getByRole('alert')).toHaveCount(0)
})

test('direct Open saved keeps competing browser versions through navigation and RSC refresh', async ({
  page,
  context,
  noteApp,
}) => {
  const note = await noteApp.create()
  await context.route('**/api/note/sync', (route) =>
    route.fulfill({status: 503, json: {status: 'retryable_error'}}),
  )
  await page.goto(fullPath(note))
  await expect(body(page)).toHaveText('Original body')
  const second = await context.newPage()
  await second.goto(fullPath(note))
  await expect(body(second)).toHaveText('Original body')
  await body(page).fill('First local version')
  await body(second).fill('Second local version')
  await expect
    .poll(
      async () =>
        new Set((await drafts(page)).map((row) => row.draft.content)).size,
    )
    .toBe(2)
  const [record] = await drafts(page)
  await second.close()
  await page.goto(`/en/full/eton/recover/${record.id}?review=1`)
  await page
    .getByRole('button', {name: 'Open saved version', exact: true})
    .click()
  await expect(page).toHaveURL(
    (url) =>
      url.pathname === fullPath(note) &&
      url.searchParams.get('version') === 'saved',
  )
  await expect(body(page)).toHaveText('Original body')
  await refresh(page)
  await expect(
    page.getByRole('button', {name: 'Review other versions', exact: true}),
  ).toBeVisible()
  expect(new Set((await drafts(page)).map((row) => row.draft.content))).toEqual(
    new Set(['<p>First local version</p>', '<p>Second local version</p>']),
  )
  await page
    .getByRole('button', {name: 'Review other versions', exact: true})
    .click()
  await expect(
    page
      .locator('dialog[open]')
      .getByRole('button', {name: 'Continue this version', exact: true}),
  ).toBeVisible()
  expect((await noteApp.read(note.id)).revision).toBe(note.revision)
})

const newNote = (page: Page) =>
  page.getByRole('button', {name: 'New note', exact: true})
const noteDialog = (page: Page) => page.locator('dialog[open]')

test('a new note dialog takes typed text, including spaces, and stays open', async ({
  page,
  noteApp,
}) => {
  expect(noteApp.ownerId).toBeTruthy()
  await page.goto('/en/eton')
  await newNote(page).click()
  await expect(title(page)).toBeFocused()
  await page.keyboard.type('My note')
  await expect(title(page)).toHaveText('My note')
  await expect(noteDialog(page)).toHaveCount(1)
})

test('an existing note dialog opens with the caret at the title end, again after reopening', async ({
  page,
  noteApp,
}) => {
  const note = await noteApp.create()
  await page.goto('/en/eton')
  const card = page.locator(`a[data-note-id="${note.id}"]`)
  for (const typed of [' first', ' second']) {
    await card.click()
    await expect(title(page)).toBeFocused()
    await page.keyboard.type(typed)
    await expect(title(page)).toContainText(typed.trim())
    await page
      .getByRole('button', {name: 'Save and go back', exact: true})
      .click()
    // The route goes back after the dialog closes; wait for it before reopening.
    await expect(page).toHaveURL(/\/en\/eton$/)
  }
  await expect
    .poll(async () => (await noteApp.read(note.id)).title)
    .toBe('<p>Browser regression note first second</p>')
})

test('opening the saved version in a note dialog returns focus to the title', async ({
  page,
  noteApp,
}) => {
  const note = await noteApp.create()
  await page.goto('/en/eton')
  await page.locator(`a[data-note-id="${note.id}"]`).click()
  await expect(title(page)).toBeFocused()
  await noteApp.save(note, {content: '<p>Saved elsewhere</p>'})
  await body(page).fill('Local work')
  await page.getByRole('button', {name: 'Review changes', exact: true}).click()
  await page.getByRole('button', {name: 'Edit a copy', exact: true}).click()
  await page
    .getByRole('button', {name: 'Close comparison', exact: true})
    .click()
  await page
    .getByRole('button', {name: 'Review other versions', exact: true})
    .press('Enter')
  await page
    .getByRole('button', {name: 'Open saved version', exact: true})
    .press('Enter')
  await expect(body(page)).toHaveText('Saved elsewhere')
  await expect(title(page)).toBeFocused()
})

test('a control chosen with Tab in a new note dialog keeps focus', async ({
  page,
  noteApp,
}) => {
  expect(noteApp.ownerId).toBeTruthy()
  await delayInitialFocus(page)
  await page.goto('/en/eton')
  await newNote(page).click()
  await expect(title(page)).toBeEditable()
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as {pendingEditorFocus: () => number}
        ).pendingEditorFocus(),
      ),
    )
    .toBeGreaterThan(0)
  await page.keyboard.press('Tab')
  const chosen = await page.evaluateHandle(() => document.activeElement)
  await page.evaluate(() =>
    (
      window as unknown as {releaseEditorFocus: () => void}
    ).releaseEditorFocus(),
  )
  expect(
    await chosen.evaluate((element) => element === document.activeElement),
  ).toBe(true)
  await expect(title(page)).not.toBeFocused()
})

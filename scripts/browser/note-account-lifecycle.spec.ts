import {
  test,
  expect,
  body,
  title,
  drafts,
  fullPath,
  loseSession,
} from './fixtures'
import type {Page} from '@playwright/test'

const exitDialog = (page: Page) =>
  page.getByRole('dialog', {name: 'You have local drafts', exact: true})
async function signOut(page: Page) {
  await page.getByRole('button', {name: 'Open user menu', exact: true}).click()
  await page.getByRole('button', {name: 'Sign Out', exact: true}).click()
  await expect(exitDialog(page)).toBeVisible()
}
async function localNote(page: Page, name: string) {
  await page.goto('/en/eton')
  await expect(
    page.getByRole('button', {name: 'New note', exact: true}),
  ).toBeVisible()
  await page.goto('/en/full/eton/new')
  await title(page).fill(name)
  await body(page).fill(`${name} content`)
  await expect
    .poll(async () =>
      (await drafts(page)).some((row) => row.draft.title?.includes(name)),
    )
    .toBe(true)
  await page
    .getByRole('button', {name: 'Save and go back', exact: true})
    .click()
  await expect(page).toHaveURL(/\/en\/eton$/)
}

for (const entry of ['notes', 'settings'] as const) {
  test(`logout Review from ${entry} shows only browser work without signing out`, async ({
    page,
    noteApp,
  }) => {
    const saved = await noteApp.create()
    const clean = await noteApp.create()
    await noteApp.save(clean, {title: '<p>Server-only note</p>'})
    await page.route('**/api/note/sync', (route) =>
      route.fulfill({status: 503, json: {status: 'retryable_error'}}),
    )
    await page.goto('/en/eton')
    await page.goto(
      entry === 'settings' ? fullPath(saved) : '/en/full/eton/new',
    )
    await title(page).fill('Review my browser work')
    await body(page).fill('Unsaved account work')
    await expect
      .poll(async () => (await drafts(page)).length)
      .toBeGreaterThan(0)
    await page
      .getByRole('button', {name: 'Save and go back', exact: true})
      .click()
    await expect(page).toHaveURL(/\/en\/eton$/)
    if (entry === 'settings') await page.goto('/en/settings/account')
    await page
      .getByRole('button', {name: 'Open user menu', exact: true})
      .click()
    await page.getByRole('button', {name: 'Sign Out', exact: true}).click()
    const dialog = page.getByRole('dialog', {
      name: 'You have local drafts',
      exact: true,
    })
    await expect(dialog).toBeVisible()
    if (entry === 'notes') {
      await dialog.getByRole('button', {name: 'Cancel', exact: true}).click()
      await expect(dialog).not.toBeVisible()
      await signOut(page)
    }
    await dialog.getByRole('link', {name: 'Review', exact: true}).click()
    await expect(dialog).not.toBeVisible()
    await expect(
      page.getByRole('heading', {name: 'Browser work', exact: true}),
    ).toBeVisible()
    await expect(page).toHaveURL(/\/en\/collection\/browser-work$/)
    await expect(
      page.getByRole('button', {name: 'New note', exact: true}),
    ).toHaveCount(0)
    await expect(
      page.getByRole('link').filter({hasText: 'Server-only note'}),
    ).toHaveCount(0)
    await expect(
      page.getByRole('link').filter({hasText: 'Review my browser work'}),
    ).toBeVisible()
    expect(
      (
        await page.request
          .get('/api/auth/session')
          .then((response) => response.json())
      ).user?.id,
    ).toBe(noteApp.ownerId)
    await page.getByRole('link', {name: 'Back to notes', exact: true}).click()
    await expect(
      page.getByRole('link').filter({hasText: 'Server-only note'}),
    ).toHaveCount(1)
    if (entry === 'settings') {
      await noteApp.read(saved.id)
      expect(
        (await page.request.get('/api/auth/session').then((r) => r.json())).user
          .id,
      ).toBe(noteApp.ownerId)
      await expect(
        page.getByRole('link').filter({hasText: 'Review my browser work'}),
      ).toHaveAttribute('href', `/en/eton/${saved.id}`)
    }
    await page
      .getByRole('link')
      .filter({hasText: 'Review my browser work'})
      .click()
    await expect(body(page)).toHaveText('Unsaved account work')
  })
}

/**
 * Waits for sign-out to finish before reading the session: each read reissues
 * the session cookie, so one overlapping the sign-out request undoes it.
 */
async function expectSignedOut(page: Page) {
  await expect(page).toHaveURL(/\/en\/?$/)
  await expect(
    page.getByRole('link', {name: 'Log in', exact: true}),
  ).toBeVisible()
  expect(
    (await page.request.get('/api/auth/session').then((r) => r.json()))?.user ??
      null,
  ).toBeNull()
}

test('real logout Keep retains work across accounts; Discard removes only the current account work', async ({
  page,
  noteApp,
  baseURL,
}) => {
  await page.route('**/api/note/sync', (route) =>
    route.fulfill({status: 503, json: {status: 'retryable_error'}}),
  )
  await localNote(page, 'Primary private draft')
  await signOut(page)
  await exitDialog(page)
    .getByRole('button', {name: 'Keep and continue', exact: true})
    .click()
  await expectSignedOut(page)
  expect(new URL(page.url()).origin).toBe(baseURL)
  expect(
    (await drafts(page)).some((row) => row.ownerId === noteApp.ownerId),
  ).toBe(true)
  const secondId = await noteApp.signIn('secondary')
  await page.goto('/en/eton')
  await expect(
    page.getByText('Primary private draft', {exact: true}),
  ).toHaveCount(0)
  await localNote(page, 'Secondary private draft')
  await expect(
    page.getByRole('link').filter({hasText: 'Secondary private draft'}),
  ).toHaveCount(1)
  await expect(
    page.getByText('Primary private draft', {exact: true}),
  ).toHaveCount(0)
  // An unfinished vault setup is a local copy too.
  const unfinishedSetup = `eton-provisional-vault:${secondId}`
  await page.evaluate(
    (key) => sessionStorage.setItem(key, '{}'),
    unfinishedSetup,
  )
  await signOut(page)
  await exitDialog(page)
    .getByRole('button', {name: 'Discard', exact: true})
    .click()
  const confirm = page.getByRole('dialog', {
    name: 'Discard and continue?',
    exact: true,
  })
  await confirm
    .getByRole('contentinfo')
    .getByRole('button', {name: 'Cancel', exact: true})
    .click()
  await expect(exitDialog(page)).toBeVisible()
  expect((await drafts(page)).some((row) => row.ownerId === secondId)).toBe(
    true,
  )
  await exitDialog(page)
    .getByRole('button', {name: 'Discard', exact: true})
    .click()
  await confirm
    .getByRole('button', {name: 'Discard and continue', exact: true})
    .click()
  await expectSignedOut(page)
  expect(new URL(page.url()).origin).toBe(baseURL)
  expect(
    (await drafts(page)).filter((row) => row.ownerId === secondId),
  ).toHaveLength(0)
  expect(
    await page.evaluate((key) => sessionStorage.getItem(key), unfinishedSetup),
  ).toBeNull()
  expect(
    (await drafts(page)).some((row) => row.ownerId === noteApp.ownerId),
  ).toBe(true)
  await noteApp.signIn()
  await page.goto('/en/eton')
  await page
    .getByRole('link')
    .filter({hasText: 'Primary private draft'})
    .click()
  await expect(body(page)).toHaveText('Primary private draft content')
  expect(await noteApp.all()).toHaveLength(0)
})

test('discarding account work still clears ordinary drafts and announces when encrypted cleanup fails', async ({
  page,
  noteApp,
}) => {
  await page.addInitScript(() => {
    const open = IDBFactory.prototype.open
    IDBFactory.prototype.open = function (
      this: IDBFactory,
      name: string,
      version?: number,
    ) {
      if (name === 'etoN-encrypted-note-recovery')
        throw new DOMException('Synthetic failure', 'UnknownError')
      return version === undefined
        ? open.call(this, name)
        : open.call(this, name, version)
    }
  })
  await page.route('**/api/note/sync', (route) =>
    route.fulfill({status: 503, json: {status: 'retryable_error'}}),
  )
  await localNote(page, 'Ordinary work to clear')
  expect((await drafts(page)).length).toBeGreaterThan(0)
  await page.evaluate(() => {
    Object.assign(window, {recoveryChanges: 0})
    window.addEventListener('note-recovery-changed', () => {
      const target = window as unknown as {recoveryChanges: number}
      target.recoveryChanges++
    })
  })
  await signOut(page)
  await exitDialog(page)
    .getByRole('button', {name: 'Discard', exact: true})
    .click()
  await page
    .getByRole('dialog', {name: 'Discard and continue?', exact: true})
    .getByRole('button', {name: 'Discard and continue', exact: true})
    .click()
  await expect(
    page
      .getByRole('alert')
      .filter({hasText: 'Could not access recovery storage'}),
  ).toBeVisible()
  await expect
    .poll(async () =>
      (await drafts(page)).filter((row) => row.ownerId === noteApp.ownerId),
    )
    .toHaveLength(0)
  expect(
    await page.evaluate(
      () => (window as unknown as {recoveryChanges: number}).recoveryChanges,
    ),
  ).toBeGreaterThan(0)
})

test('expired signed session rejects a real save and retains work for the same account after sign-in', async ({
  page,
  noteApp,
}) => {
  const saved = await noteApp.create()
  await page.route('**/api/note/sync', (route) =>
    route.fulfill({status: 503, json: {status: 'retryable_error'}}),
  )
  await page.goto(fullPath(saved))
  await body(page).fill('Work during session expiry')
  const retry = page.getByRole('button', {name: 'Retry', exact: true})
  await expect(retry).toBeVisible()
  await noteApp.signIn('primary', -120)
  await page.unroute('**/api/note/sync')
  const rejection = page.waitForResponse(
    (response) =>
      response.url().endsWith('/api/note/sync') && response.status() === 401,
  )
  await retry.click()
  await rejection
  await expect(body(page)).toHaveText('Work during session expiry')
  await expect(
    page.getByRole('alert').filter({hasText: 'Sign in again to sync.'}),
  ).toBeVisible()
  expect(
    (await drafts(page)).some(
      (row) =>
        row.ownerId === noteApp.ownerId &&
        row.draft.content === '<p>Work during session expiry</p>',
    ),
  ).toBe(true)
  expect(
    (await page.request.get('/api/auth/session').then((r) => r.json()))?.user ??
      null,
  ).toBeNull()
  await page.reload()
  await expect(page).toHaveURL(/\/login(?:\?|$)/)
  await noteApp.signIn()
  await page.goto(fullPath(saved))
  await expect(body(page)).toHaveText('Work during session expiry')
  await expect
    .poll(async () => (await noteApp.read(saved.id)).content)
    .toBe('<p>Work during session expiry</p>')
})

const refocus = (page: Page) =>
  page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))

test('an unreachable session check keeps the open editor saving and syncing', async ({
  page,
  noteApp,
}) => {
  const saved = await noteApp.create()
  await page.route('**/api/note/sync', (route) =>
    route.fulfill({status: 503, json: {status: 'retryable_error'}}),
  )
  await gotoWithSettledSession(page, fullPath(saved))
  await body(page).fill('Before the session check failed')
  await loseSession(page)
  await body(page).fill('Typed while the session was unreachable')
  await expect
    .poll(async () => (await drafts(page)).map((row) => row.draft.content))
    .toContain('<p>Typed while the session was unreachable</p>')
  await page.unroute('**/api/note/sync')
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect
    .poll(async () => (await noteApp.read(saved.id)).content)
    .toBe('<p>Typed while the session was unreachable</p>')
})

test('a confirmed sign-out still detaches the open editor and keeps its draft', async ({
  page,
  context,
  noteApp,
}) => {
  const saved = await noteApp.create()
  await page.route('**/api/note/sync', (route) =>
    route.fulfill({status: 503, json: {status: 'retryable_error'}}),
  )
  await page.goto(fullPath(saved))
  await body(page).fill('Work before signing out elsewhere')
  await context.clearCookies()
  await refocus(page)
  await expect(body(page)).toHaveCount(0)
  expect(
    (await drafts(page))
      .filter((row) => row.ownerId === noteApp.ownerId)
      .map((row) => row.draft.content),
  ).toContain('<p>Work before signing out elsewhere</p>')
})

for (const view of ['collection', 'editor'] as const) {
  test(`a live account change hides the previous account ${view} and retains its recovery`, async ({
    page,
    noteApp,
  }) => {
    await page.route('**/api/note/sync', (route) =>
      route.fulfill({status: 503, json: {status: 'retryable_error'}}),
    )
    await localNote(page, 'Previous account local work')
    const card = page
      .getByRole('link')
      .filter({hasText: 'Previous account local work'})
    await expect(card).toHaveCount(1)
    if (view === 'editor') {
      await card.click()
      await expect(body(page)).toHaveText('Previous account local work content')
    }
    const secondId = await noteApp.signIn('secondary')
    const session = page.waitForResponse(async (response) => {
      if (new URL(response.url()).pathname !== '/api/auth/session') return false
      return (await response.json()).user?.id === secondId
    })
    await page.evaluate(() =>
      document.dispatchEvent(new Event('visibilitychange')),
    )
    expect((await (await session).json()).user.id).toBe(secondId)
    await expect(card).toHaveCount(0)
    if (view === 'editor') {
      await expect(body(page)).toHaveCount(0)
      await page.goto('/en/eton')
    }
    await expect(
      page.getByText('Your next thought starts here.', {exact: true}),
    ).toBeVisible()
    expect(
      (await drafts(page))
        .filter((row) => row.ownerId === noteApp.ownerId)
        .map((row) => row.draft.content),
    ).toContain('<p>Previous account local work content</p>')
    await noteApp.signIn()
    await page.goto('/en/eton')
    expect(
      (await page.request.get('/api/auth/session').then((r) => r.json())).user
        .id,
    ).toBe(noteApp.ownerId)
    expect(
      (await drafts(page))
        .filter((row) => row.ownerId === noteApp.ownerId)
        .map((row) => row.draft.title),
    ).toContain('<p>Previous account local work</p>')
    await expect(card).toHaveCount(1)
  })
}

/** Waits for initial `/api/auth/session` requests fired during load to settle. */
async function gotoWithSettledSession(page: Page, url: string) {
  let inFlight = 0
  let seen = 0
  let lastDoneAt = 0
  const onReq = (req: {url: () => string}) => {
    if (req.url().endsWith('/api/auth/session')) inFlight++
  }
  const onDone = (req: {url: () => string}) => {
    if (!req.url().endsWith('/api/auth/session')) return
    inFlight = Math.max(0, inFlight - 1)
    seen++
    lastDoneAt = Date.now()
  }
  page.on('request', onReq)
  page.on('requestfinished', onDone)
  page.on('requestfailed', onDone)
  try {
    await page.goto(url)
    await expect
      .poll(() => seen >= 1 && inFlight === 0 && Date.now() - lastDoneAt >= 150)
      .toBe(true)
  } finally {
    page.off('request', onReq)
    page.off('requestfinished', onDone)
    page.off('requestfailed', onDone)
  }
}

/** An outage while the browser stays online: every session read fails once. */
async function outage(page: Page) {
  let failed = 0
  let lastFailedAt = 0
  const count = (request: {url: () => string}) => {
    if (request.url().endsWith('/api/auth/session')) {
      failed++
      lastFailedAt = Date.now()
    }
  }
  page.on('requestfailed', count)
  await loseSession(page)
  // NextAuth's own read fails first, then the owner and appearance checks it
  // triggers. Wait until they have failed and settled before unrouting so a
  // refocus event cannot race an in-flight failure's `finally` block.
  await expect
    .poll(() => failed >= 2 && Date.now() - lastFailedAt >= 150)
    .toBe(true)
  await expect(userMenu(page)).toHaveCount(0)
  page.off('requestfailed', count)
  await page.unroute('**/api/auth/session')
  // Let each aborted fetch's catch/finally microtasks clear `running`.
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0)))
}

const userMenu = (page: Page) =>
  page.getByRole('button', {name: 'Open user menu', exact: true})

for (const event of ['focus', 'visibilitychange'] as const) {
  test(`a session lost to a brief outage is restored on ${event}`, async ({
    page,
    noteApp,
  }) => {
    expect(noteApp.ownerId).toBeTruthy()
    await gotoWithSettledSession(page, '/en/eton')
    await expect(userMenu(page)).toBeVisible()
    await outage(page)
    await expect(userMenu(page)).toHaveCount(0)
    await page.evaluate(
      (type) =>
        (type === 'focus' ? window : document).dispatchEvent(new Event(type)),
      event,
    )
    await expect(userMenu(page)).toBeVisible()
  })
}

test('a sign-out missed during an outage clears the account on refocus and stops asking', async ({
  page,
  context,
  noteApp,
}) => {
  const saved = await noteApp.create()
  await page.route('**/api/note/sync', (route) =>
    route.fulfill({status: 503, json: {status: 'retryable_error'}}),
  )
  await gotoWithSettledSession(page, fullPath(saved))
  await body(page).fill('Work before the outage')
  await outage(page)
  await expect(body(page)).toHaveText('Work before the outage')
  await context.clearCookies()
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  await expect(body(page)).toHaveCount(0)
  expect(
    (await drafts(page))
      .filter((row) => row.ownerId === noteApp.ownerId)
      .map((row) => row.draft.content),
  ).toContain('<p>Work before the outage</p>')

  let requests = 0
  page.on('request', (request) => {
    if (request.url().endsWith('/api/auth/session')) requests++
  })
  await page.evaluate(() => {
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.waitForTimeout(1000)
  // The appearance sync still reads once per return; the owner check is done.
  expect(requests).toBeLessThanOrEqual(1)
})

test('a sign-out after a recovered outage is noticed on return', async ({
  page,
  context,
  noteApp,
}) => {
  const saved = await noteApp.create()
  await page.route('**/api/note/sync', (route) =>
    route.fulfill({status: 503, json: {status: 'retryable_error'}}),
  )
  await gotoWithSettledSession(page, fullPath(saved))
  await body(page).fill('Work before the outage')
  await outage(page)

  let requests = 0
  const count = (request: {url: () => string}) => {
    if (request.url().endsWith('/api/auth/session')) requests++
  }
  page.on('request', count)
  await refocus(page)
  await expect(userMenu(page)).toBeVisible()
  await page.waitForTimeout(1000)
  page.off('request', count)
  // Owner check, appearance check, one shared recovery and the provider's read.
  expect(requests).toBeLessThanOrEqual(4)

  await context.clearCookies()
  await refocus(page)
  await expect(body(page)).toHaveCount(0)
  await expect(userMenu(page)).toHaveCount(0)
  expect(
    (await drafts(page))
      .filter((row) => row.ownerId === noteApp.ownerId)
      .map((row) => row.draft.content),
  ).toContain('<p>Work before the outage</p>')
})

test('going offline after a recovered outage is not a sign-out', async ({
  page,
  context,
  noteApp,
}) => {
  const saved = await noteApp.create()
  await page.route('**/api/note/sync', (route) =>
    route.fulfill({status: 503, json: {status: 'retryable_error'}}),
  )
  await gotoWithSettledSession(page, fullPath(saved))
  await outage(page)
  await refocus(page)
  await expect(userMenu(page)).toBeVisible()

  await context.setOffline(true)
  const failed = page.waitForEvent('requestfailed', (request) =>
    request.url().endsWith('/api/auth/session'),
  )
  await refocus(page)
  // NextAuth reads on return again, and loses its session to the failure.
  await failed
  await expect(userMenu(page)).toHaveCount(0)
  await body(page).fill('Typed while offline')
  await expect
    .poll(async () => (await drafts(page)).map((row) => row.draft.content))
    .toContain('<p>Typed while offline</p>')
  await context.setOffline(false)
  await expect(body(page)).toHaveText('Typed while offline')
})

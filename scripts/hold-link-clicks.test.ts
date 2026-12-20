import assert from 'node:assert/strict'
import {test, type TestContext} from 'node:test'
import {
  createGuardedNavigator,
  holdLinkClicks,
  MAX_GUARDED_SAVE_ATTEMPTS,
  resolveLinkTarget,
} from '../lib/notes/hold-link-clicks'

class FakeElement {
  isConnected = true
  attributes = new Map<string, string>()
  closestMatch: FakeAnchor | null = null

  hasAttribute(name: string) {
    return this.attributes.has(name)
  }

  closest(selector: string) {
    return selector === 'a[href]' ? this.closestMatch : null
  }
}

class FakeAnchor extends FakeElement {
  href: string
  origin: string
  target: string
  visible: boolean
  dispatched: MouseEvent[] = []
  clicks = 0
  onClick?: () => void

  constructor(
    href: string,
    options: {
      target?: string
      download?: boolean
      isConnected?: boolean
      visible?: boolean
    } = {},
  ) {
    super()
    const parsed = new URL(href, 'http://localhost:3131')
    this.href = parsed.href
    this.origin = parsed.origin
    this.target = options.target ?? ''
    if (options.download) this.attributes.set('download', '')
    this.isConnected = options.isConnected ?? true
    this.visible = options.visible ?? true
    this.closestMatch = this
  }

  checkVisibility() {
    return this.visible
  }

  getClientRects() {
    return this.visible ? [{}] : []
  }

  dispatchEvent(event: Event) {
    this.dispatched.push(event as MouseEvent)
    return true
  }

  click() {
    this.clicks++
    this.onClick?.()
  }
}

function fakeDom(t: TestContext, anchors: FakeAnchor[] = []) {
  const listeners = new Map<string, ((event: MouseEvent) => void)[]>()
  const view = {
    location: {origin: 'http://localhost:3131'},
    addEventListener(type: string, listener: (event: MouseEvent) => void) {
      const list = listeners.get(type) ?? []
      list.push(listener)
      listeners.set(type, list)
    },
    removeEventListener(type: string, listener: (event: MouseEvent) => void) {
      const list = listeners.get(type)
      if (!list) return
      const index = list.indexOf(listener)
      if (index >= 0) list.splice(index, 1)
    },
    fireClick(target: FakeElement, init: Partial<MouseEvent> = {}) {
      let prevented = init.defaultPrevented ?? false
      let stopped = false
      const event = {
        target,
        button: init.button ?? 0,
        detail: init.detail ?? 1,
        metaKey: init.metaKey ?? false,
        ctrlKey: init.ctrlKey ?? false,
        shiftKey: init.shiftKey ?? false,
        altKey: init.altKey ?? false,
        get defaultPrevented() {
          return prevented
        },
        preventDefault() {
          prevented = true
        },
        stopPropagation() {
          stopped = true
        },
      }
      for (const listener of [...(listeners.get('click') ?? [])])
        listener(event as unknown as MouseEvent)
      return {prevented, stopped}
    },
  }
  const doc = {
    querySelectorAll(selector: string) {
      return selector === 'a[href]' ? anchors : []
    },
  }
  const restore = (
    [
      ['window', view],
      ['document', doc],
      ['Element', FakeElement],
      [
        'MouseEvent',
        class FakeMouseEvent {
          type: string
          detail = 0
          bubbles = false
          cancelable = false
          constructor(type: string, init: MouseEventInit = {}) {
            this.type = type
            Object.assign(this, init)
          }
        },
      ],
    ] as const
  ).map(([key, value]) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, {value, configurable: true})
    return () => {
      if (previous) Object.defineProperty(globalThis, key, previous)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  t.after(() => {
    for (const run of restore) run()
  })
  return {view, doc, anchors}
}

const flushMacrotask = () => new Promise((resolve) => setTimeout(resolve, 0))

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return {promise, resolve}
}

test('holdLinkClicks replays a connected in-app link once with its original detail', async (t) => {
  const link = new FakeAnchor('/en/eton/note-1')
  const {view} = fakeDom(t, [link])
  const release = holdLinkClicks()

  const click = view.fireClick(link, {detail: 0})
  assert.equal(click.prevented, true)
  assert.equal(click.stopped, true)

  release()
  release()
  await flushMacrotask()

  assert.equal(link.dispatched.length, 1)
  assert.equal(link.dispatched[0].detail, 0)
})

test('holdLinkClicks drops a detached link when no connected equivalent exists', async (t) => {
  const link = new FakeAnchor('/en/eton/note-1')
  const {view} = fakeDom(t, [link])
  const release = holdLinkClicks()

  view.fireClick(link, {detail: 1})
  link.isConnected = false
  release()
  await flushMacrotask()

  assert.equal(link.dispatched.length, 0)
})

test('holdLinkClicks replays a detached link on a visible connected in-app link with the same href', async (t) => {
  const original = new FakeAnchor('/en/collection/trash')
  const hidden = new FakeAnchor('/en/collection/trash', {visible: false})
  const replacement = new FakeAnchor('/en/collection/trash')
  const blank = new FakeAnchor('/en/collection/trash', {target: '_blank'})
  const download = new FakeAnchor('/en/collection/trash', {download: true})
  const {view, anchors} = fakeDom(t, [original, hidden, blank, download])
  const release = holdLinkClicks()

  view.fireClick(original, {detail: 0})
  original.isConnected = false
  anchors.push(replacement)
  release()
  await flushMacrotask()

  assert.equal(original.dispatched.length, 0)
  assert.equal(hidden.dispatched.length, 0)
  assert.equal(blank.dispatched.length, 0)
  assert.equal(download.dispatched.length, 0)
  assert.equal(replacement.dispatched.length, 1)
  assert.equal(replacement.dispatched[0].detail, 0)
})

test('resolveLinkTarget drops a detached link when only hidden matches exist', (t) => {
  const original = new FakeAnchor('/en/collection/trash', {isConnected: false})
  const hidden = new FakeAnchor('/en/collection/trash', {visible: false})
  fakeDom(t, [hidden])

  assert.equal(
    resolveLinkTarget({
      link: original as unknown as HTMLAnchorElement,
      href: original.href,
      inApp: true,
    }),
    undefined,
  )
})

test('holdLinkClicks ignores a mutated connected link and replays only the last clicked link', async (t) => {
  const first = new FakeAnchor('/en/eton/first')
  const second = new FakeAnchor('/en/eton/second')
  const {view} = fakeDom(t, [first, second])
  const release = holdLinkClicks()

  view.fireClick(first)
  view.fireClick(second)
  second.href = 'http://localhost:3131/en/eton/other'
  release()
  await flushMacrotask()

  assert.equal(first.dispatched.length, 0)
  assert.equal(second.dispatched.length, 0)
})

test('resolveLinkTarget never retargets cross-origin links', (t) => {
  const external = new FakeAnchor('https://example.com/page', {
    isConnected: false,
  })
  const sameOrigin = new FakeAnchor('https://example.com/page')
  fakeDom(t, [sameOrigin])

  assert.equal(
    resolveLinkTarget({
      link: external as unknown as HTMLAnchorElement,
      href: external.href,
      inApp: false,
    }),
    undefined,
  )
})

test('guarded navigator drops a detached anchor after save and retargets when a connected match exists', async (t) => {
  const detached = new FakeAnchor('/en/collection/trash?detached=1')
  const {view, anchors} = fakeDom(t, [detached])
  let dirty = true
  const guard = createGuardedNavigator({
    hasUnsafeDraft: () => false,
    hasMountedVaultEdits: () => dirty,
    persistDraft: async () => true,
    flushVault: async () => {
      dirty = false
      return true
    },
    onDraftUnsafe: () => {},
  })
  view.addEventListener('click', guard.handleClick)

  const click1 = view.fireClick(detached)
  assert.equal(click1.prevented, true)
  detached.isConnected = false
  await flushMacrotask()
  assert.equal(detached.clicks, 0)

  const original = new FakeAnchor('/en/collection/trash')
  const replacement = new FakeAnchor('/en/collection/trash')
  anchors.push(original, replacement)
  dirty = true
  view.fireClick(original)
  original.isConnected = false
  await flushMacrotask()
  assert.equal(original.clicks, 0)
  assert.equal(replacement.clicks, 1)
})

test('guarded navigator re-checks mounted vault edits typed during a save before navigating once', async (t) => {
  const target = new FakeAnchor('/en/collection/trash')
  const {view} = fakeDom(t, [target])
  let dirty = true
  let flushes = 0
  const first = deferred<boolean>()
  const second = deferred<boolean>()

  const guard = createGuardedNavigator({
    hasUnsafeDraft: () => false,
    hasMountedVaultEdits: () => dirty,
    persistDraft: async () => true,
    flushVault: () => {
      flushes++
      return flushes === 1 ? first.promise : second.promise
    },
    onDraftUnsafe: () => {},
  })
  view.addEventListener('click', guard.handleClick)

  view.fireClick(target)
  assert.equal(flushes, 1)

  // New text was typed while the first flush was running, so dirty stays true.
  first.resolve(true)
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(target.clicks, 0)
  assert.equal(flushes, 2)

  dirty = false
  second.resolve(true)
  await flushMacrotask()
  assert.equal(target.clicks, 1)
  assert.equal(flushes, 2)
})

test('guarded navigator bounds repeated saves when edits keep arriving and stays on the page', async (t) => {
  const target = new FakeAnchor('/en/collection/trash')
  const {view} = fakeDom(t, [target])
  let flushes = 0

  const guard = createGuardedNavigator({
    hasUnsafeDraft: () => false,
    hasMountedVaultEdits: () => true,
    persistDraft: async () => true,
    flushVault: async () => {
      flushes++
      return true
    },
    onDraftUnsafe: () => {},
  })
  view.addEventListener('click', guard.handleClick)

  view.fireClick(target)
  await flushMacrotask()

  assert.equal(flushes, MAX_GUARDED_SAVE_ATTEMPTS)
  assert.equal(target.clicks, 0)
})

test('guarded navigator keeps the user on the page when a draft or vault save fails', async (t) => {
  const target = new FakeAnchor('/en/collection/trash')
  const {view} = fakeDom(t, [target])
  let retries = 0
  let vaultOk = false
  let draftOk = true
  let dirty = true

  const guard = createGuardedNavigator({
    hasUnsafeDraft: () => !draftOk,
    hasMountedVaultEdits: () => dirty,
    persistDraft: async () => draftOk,
    flushVault: async () => {
      if (vaultOk) dirty = false
      return vaultOk
    },
    onDraftUnsafe: () => {
      retries++
    },
  })
  view.addEventListener('click', guard.handleClick)

  view.fireClick(target)
  await flushMacrotask()
  assert.equal(target.clicks, 0)
  assert.equal(retries, 0)

  vaultOk = true
  draftOk = false
  dirty = true
  view.fireClick(target)
  await flushMacrotask()
  assert.equal(target.clicks, 0)
  assert.equal(retries, 1)
})

test('guarded navigator lets the latest clicked link win with one navigation even if edits clear mid-save', async (t) => {
  const first = new FakeAnchor('/en/collection/trash')
  const second = new FakeAnchor('/en/collection/encrypted')
  const {view} = fakeDom(t, [first, second])
  let dirty = true
  let flushes = 0
  const gate = deferred<boolean>()

  const guard = createGuardedNavigator({
    hasUnsafeDraft: () => false,
    hasMountedVaultEdits: () => dirty,
    persistDraft: async () => true,
    flushVault: () => {
      flushes++
      return gate.promise
    },
    onDraftUnsafe: () => {},
  })
  view.addEventListener('click', guard.handleClick)

  view.fireClick(first)
  // Even if dirty clears before the save promise resolves, clicking a second
  // link while saving must still be captured so only the latest link navigates.
  dirty = false
  const secondClick = view.fireClick(second)
  assert.equal(secondClick.prevented, true)
  assert.equal(flushes, 1)

  gate.resolve(true)
  await flushMacrotask()
  assert.equal(first.clicks, 0)
  assert.equal(second.clicks, 1)
})

test('guarded navigator ignores re-entrant clicks while replaying and respects dispose', async (t) => {
  const first = new FakeAnchor('/en/first')
  const reentrant = new FakeAnchor('/en/reentrant')
  const next = new FakeAnchor('/en/next')
  const {view} = fakeDom(t, [first, reentrant, next])
  let dirty = true
  let reentrantResult: {prevented: boolean; stopped: boolean} | undefined
  first.onClick = () => {
    reentrantResult = view.fireClick(reentrant)
  }
  const gate = deferred<boolean>()
  let currentSave = async () => {
    dirty = false
    return true
  }

  const guard = createGuardedNavigator({
    hasUnsafeDraft: () => false,
    hasMountedVaultEdits: () => dirty,
    persistDraft: async () => true,
    flushVault: () => currentSave(),
    onDraftUnsafe: () => {},
  })
  view.addEventListener('click', guard.handleClick)

  view.fireClick(first)
  await flushMacrotask()
  assert.equal(first.clicks, 1)
  assert.equal(reentrantResult?.prevented, false)
  assert.equal(reentrant.clicks, 0)

  dirty = true
  view.fireClick(next)
  await flushMacrotask()
  assert.equal(next.clicks, 1)

  // Disposing while a save is running cancels the replay.
  dirty = true
  currentSave = () => gate.promise
  view.fireClick(next)
  guard.dispose()
  gate.resolve(true)
  await flushMacrotask()
  assert.equal(next.clicks, 1)
})

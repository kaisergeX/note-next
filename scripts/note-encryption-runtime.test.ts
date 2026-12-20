import {test, type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {
  activateVault,
  CEREMONY_HIDDEN_LIMIT_MS,
  currentVaultEpoch,
  discardBlockedEdits,
  discardVaultEdits,
  flushMountedVaultEdits,
  getVaultRoot,
  hasMountedVaultEdits,
  hasUnsavedVaultEdits,
  installVaultLifecycle,
  isVaultEpochDiscarded,
  lockForeignVault,
  lockVault,
  registerVaultCheckpoint,
  retainVaultLifecycle,
  startVaultTask,
} from '../lib/notes/encryption/runtime'
import {generateRoot, importRoot} from '../lib/notes/encryption/crypto'

test('lock releases successful and explicitly discarded checkpoint callbacks', async () => {
  const previousDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    'document',
  )
  Object.defineProperty(globalThis, 'document', {
    value: {hidden: false},
    configurable: true,
  })
  const ownerId = crypto.randomUUID(),
    vaultId = crypto.randomUUID()
  const root = await importRoot(generateRoot())
  try {
    activateVault(ownerId, vaultId, root, currentVaultEpoch())
    const activeEpoch = currentVaultEpoch()
    const duplicateRoot = await importRoot(generateRoot())
    activateVault(ownerId, vaultId, duplicateRoot, activeEpoch)
    assert.equal(currentVaultEpoch(), activeEpoch)
    assert.equal(getVaultRoot(ownerId, vaultId), root)
    assert.throws(() =>
      activateVault(ownerId, vaultId, duplicateRoot, activeEpoch - 1),
    )
    assert.throws(() =>
      activateVault(crypto.randomUUID(), vaultId, duplicateRoot, activeEpoch),
    )
    assert.throws(() =>
      activateVault(ownerId, crypto.randomUUID(), duplicateRoot, activeEpoch),
    )
    let successful = 0
    registerVaultCheckpoint(ownerId, async () => {
      successful++
    })
    assert.equal(await lockVault(ownerId, false), true)
    assert.equal(getVaultRoot(ownerId, vaultId), null)
    activateVault(ownerId, vaultId, root, currentVaultEpoch())
    assert.equal(await lockVault(ownerId, false), true)
    assert.equal(successful, 1)

    activateVault(ownerId, vaultId, root, currentVaultEpoch())
    let failures = 0
    registerVaultCheckpoint(ownerId, async () => {
      failures++
      throw new Error('Quota')
    })
    assert.equal(await lockVault(ownerId, false), false)
    discardBlockedEdits(ownerId)
    activateVault(ownerId, vaultId, root, currentVaultEpoch())
    assert.equal(await lockVault(ownerId, false), true)
    assert.equal(failures, 1)

    activateVault(ownerId, vaultId, root, currentVaultEpoch())
    let retries = 0
    registerVaultCheckpoint(ownerId, async () => {
      if (++retries === 1) throw new Error('Quota')
    })
    assert.equal(await lockVault(ownerId, false), false)
    assert.equal(await lockVault(ownerId, false), true)
    activateVault(ownerId, vaultId, root, currentVaultEpoch())
    assert.equal(await lockVault(ownerId, false), true)
    assert.equal(retries, 2)
  } finally {
    if (previousDocument)
      Object.defineProperty(globalThis, 'document', previousDocument)
    else Reflect.deleteProperty(globalThis, 'document')
  }
})

test('only mounted dirty checkpoints hold navigation; any dirty one blocks unload', async () => {
  const ownerId = crypto.randomUUID()
  assert.equal(hasUnsavedVaultEdits(), false)
  // A checkpoint registered without state is treated as not dirty.
  const unregisterLegacy = registerVaultCheckpoint(ownerId, async () => {})
  assert.equal(hasUnsavedVaultEdits(), false)
  assert.equal(hasMountedVaultEdits(), false)

  let dirty = true,
    mounted = false,
    fails = false,
    flushed = 0
  const unregister = registerVaultCheckpoint(
    ownerId,
    async () => {
      flushed++
      if (fails) throw new Error('Quota')
      dirty = false
    },
    {isDirty: () => dirty, isMounted: () => mounted},
  )
  // Unmounted edits survive in-app navigation, so links are not intercepted.
  assert.equal(hasUnsavedVaultEdits(), true)
  assert.equal(hasMountedVaultEdits(), false)
  assert.equal(await flushMountedVaultEdits(), true)
  assert.equal(flushed, 0)

  mounted = true
  fails = true
  assert.equal(hasMountedVaultEdits(), true)
  assert.equal(await flushMountedVaultEdits(), false)
  assert.equal(hasUnsavedVaultEdits(), true)
  fails = false
  assert.equal(await flushMountedVaultEdits(), true)
  assert.equal(flushed, 2)
  assert.equal(hasUnsavedVaultEdits(), false)
  assert.equal(await flushMountedVaultEdits(), true)
  assert.equal(flushed, 2)

  unregister()
  unregisterLegacy()
})

test('locking and discarding leave no dirty checkpoint behind', async () => {
  const ownerId = crypto.randomUUID(),
    otherOwner = crypto.randomUUID()
  const state = {isDirty: () => true, isMounted: () => false}
  const failing = async () => {
    throw new Error('Quota')
  }

  registerVaultCheckpoint(ownerId, async () => {}, state)
  assert.equal(await lockVault(ownerId, false), true)
  assert.equal(hasUnsavedVaultEdits(), false)

  registerVaultCheckpoint(ownerId, failing.bind(null), state)
  assert.equal(await lockVault(ownerId, false), false)
  assert.equal(hasUnsavedVaultEdits(), true)
  discardBlockedEdits(ownerId)
  assert.equal(hasUnsavedVaultEdits(), false)

  // Account removal also drops edits that no lock ever tried to checkpoint.
  registerVaultCheckpoint(ownerId, failing.bind(null), state)
  const unregisterOther = registerVaultCheckpoint(
    otherOwner,
    async () => {},
    state,
  )
  discardVaultEdits(ownerId)
  assert.equal(hasUnsavedVaultEdits(), true)
  unregisterOther()
  assert.equal(hasUnsavedVaultEdits(), false)
})

test('discarding while a lock is pending ignores the flush and drops its epoch', async (t) => {
  fakePage(t)
  for (const fail of [false, true]) {
    const ownerId = crypto.randomUUID(),
      vaultId = crypto.randomUUID()
    const root = await importRoot(generateRoot())
    activateVault(ownerId, vaultId, root, currentVaultEpoch())
    const epoch = currentVaultEpoch()
    let release!: () => void
    const held = new Promise<void>((resolve, reject) => {
      release = () => (fail ? reject(new Error('Quota')) : resolve())
    })
    let runs = 0
    registerVaultCheckpoint(ownerId, () => {
      runs++
      return held
    })
    const lock = lockVault(ownerId, false)
    assert.equal(getVaultRoot(ownerId, vaultId), null)
    discardVaultEdits(ownerId)
    assert.equal(isVaultEpochDiscarded(epoch), true)
    release()
    assert.equal(await lock, true)
    assert.equal(runs, 1)
    // No blocked checkpoint remains, so unlocking works again.
    activateVault(ownerId, vaultId, root, currentVaultEpoch())
    assert.equal(getVaultRoot(ownerId, vaultId), root)
    assert.equal(await lockVault(ownerId, false), true)
    assert.equal(hasUnsavedVaultEdits(), false)
  }
})

test('a late checkpoint for discarded work writes nothing, also with a marker step', async (t) => {
  fakePage(t)
  for (const needsMarker of [false, true]) {
    const ownerId = crypto.randomUUID(),
      vaultId = crypto.randomUUID()
    const root = await importRoot(generateRoot())
    activateVault(ownerId, vaultId, root, currentVaultEpoch())
    const epoch = currentVaultEpoch()
    let writes = 0
    let cleaned = 0
    let markerStarted = false
    let releaseMarker!: () => void
    const markerGate = new Promise<void>((resolve) => {
      releaseMarker = resolve
    })
    registerVaultCheckpoint(ownerId, async () => {
      if (isVaultEpochDiscarded(epoch)) return
      if (needsMarker) {
        markerStarted = true
        await markerGate
        if (isVaultEpochDiscarded(epoch)) {
          cleaned++
          return
        }
      }
      writes++
    })
    const lock = lockVault(ownerId, false)
    if (needsMarker) {
      await turn()
      assert.equal(markerStarted, true)
    }
    discardVaultEdits(ownerId)
    if (needsMarker) releaseMarker()
    assert.equal(await lock, true)
    assert.equal(writes, 0)
    if (needsMarker) assert.equal(cleaned, 1)
  }
})

test('a pending discard leaves another owner, lock and edits alone', async (t) => {
  fakePage(t)
  const firstOwner = crypto.randomUUID(),
    firstVault = crypto.randomUUID(),
    nextOwner = crypto.randomUUID(),
    nextVault = crypto.randomUUID()
  const firstRoot = await importRoot(generateRoot())
  const nextRoot = await importRoot(generateRoot())
  activateVault(firstOwner, firstVault, firstRoot, currentVaultEpoch())
  const firstEpoch = currentVaultEpoch()
  let releaseFirst!: () => void
  const held = new Promise<void>((_resolve, reject) => {
    releaseFirst = () => reject(new Error('Quota'))
  })
  registerVaultCheckpoint(firstOwner, () => held)
  const firstLock = lockVault(firstOwner, false)

  activateVault(nextOwner, nextVault, nextRoot, currentVaultEpoch())
  const nextEpoch = currentVaultEpoch()
  let nextFlushes = 0
  registerVaultCheckpoint(nextOwner, async () => {
    nextFlushes++
  })
  discardVaultEdits(firstOwner)
  assert.equal(isVaultEpochDiscarded(firstEpoch), true)
  assert.equal(isVaultEpochDiscarded(nextEpoch), false)
  assert.equal(getVaultRoot(nextOwner, nextVault), nextRoot)
  releaseFirst()
  assert.equal(await firstLock, true)
  assert.equal(getVaultRoot(nextOwner, nextVault), nextRoot)
  assert.equal(await lockVault(nextOwner, false), true)
  assert.equal(nextFlushes, 1)
  activateVault(firstOwner, firstVault, firstRoot, currentVaultEpoch())
  assert.equal(await lockVault(firstOwner, false), true)
})

test('a failed checkpoint stays with its owner when another account unlocks', async () => {
  const previousDocument = Object.getOwnPropertyDescriptor(
    globalThis,
    'document',
  )
  Object.defineProperty(globalThis, 'document', {
    value: {hidden: false},
    configurable: true,
  })
  const firstOwner = crypto.randomUUID(),
    firstVault = crypto.randomUUID(),
    nextOwner = crypto.randomUUID(),
    nextVault = crypto.randomUUID()
  const firstRoot = await importRoot(generateRoot())
  const nextRoot = await importRoot(generateRoot())
  try {
    activateVault(firstOwner, firstVault, firstRoot, currentVaultEpoch())
    let attempts = 0
    const unregister = registerVaultCheckpoint(firstOwner, async () => {
      if (++attempts === 1) throw new Error('Quota')
    })
    assert.equal(await lockVault(firstOwner, false), false)
    unregister()
    assert.equal(getVaultRoot(firstOwner, firstVault), null)
    assert.throws(() =>
      activateVault(firstOwner, firstVault, firstRoot, currentVaultEpoch()),
    )

    activateVault(nextOwner, nextVault, nextRoot, currentVaultEpoch())
    const nextEpoch = currentVaultEpoch()
    const retry = lockVault(firstOwner, false)
    assert.equal(lockVault(firstOwner, false), retry)
    assert.equal(await retry, true)
    assert.equal(attempts, 2)
    assert.equal(currentVaultEpoch(), nextEpoch)
    assert.equal(getVaultRoot(nextOwner, nextVault), nextRoot)

    assert.equal(await lockVault(nextOwner, false), true)
    activateVault(firstOwner, firstVault, firstRoot, currentVaultEpoch())
    assert.equal(await lockVault(firstOwner, false), true)
    assert.equal(attempts, 2)
  } finally {
    discardBlockedEdits(firstOwner)
    await lockVault(nextOwner, false)
    await lockVault(firstOwner, false)
    if (previousDocument)
      Object.defineProperty(globalThis, 'document', previousDocument)
    else Reflect.deleteProperty(globalThis, 'document')
  }
})

// Window fake with capture and bubble phases, so a target handler that stops
// propagation can still be tested against capture listeners.
function propagatingWindow() {
  type Entry = {
    type: string
    listener: EventListenerOrEventListenerObject
    capture: boolean
  }
  const listeners: Entry[] = []
  const invoke = (entry: Entry, event: Event) => {
    if (typeof entry.listener === 'function') entry.listener(event)
    else entry.listener.handleEvent(event)
  }
  const run = (capture: boolean, event: Event) => {
    for (const entry of [...listeners])
      if (entry.type === event.type && entry.capture === capture)
        invoke(entry, event)
  }
  const view = {
    addEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | AddEventListenerOptions,
    ) {
      if (!listener) return
      const capture =
        typeof options === 'boolean' ? options : Boolean(options?.capture)
      listeners.push({type, listener, capture})
    },
    removeEventListener(
      type: string,
      listener: EventListenerOrEventListenerObject | null,
      options?: boolean | EventListenerOptions,
    ) {
      if (!listener) return
      const capture =
        typeof options === 'boolean' ? options : Boolean(options?.capture)
      const index = listeners.findIndex(
        (entry) =>
          entry.type === type &&
          entry.listener === listener &&
          entry.capture === capture,
      )
      if (index >= 0) listeners.splice(index, 1)
    },
    listenerCount() {
      return listeners.length
    },
    dispatchEvent(event: Event) {
      run(true, event)
      if (!event.cancelBubble) run(false, event)
      return true
    },
    // A target inside the window runs between window capture and bubble.
    dispatchFromTarget(event: Event, target: (event: Event) => void) {
      run(true, event)
      target(event)
      if (!event.cancelBubble) run(false, event)
    },
  }
  return view
}

function fakePage(t: TestContext) {
  const page = Object.assign(new EventTarget(), {hidden: false})
  const view = propagatingWindow()
  const cleanups: (() => void)[] = []
  const restore = (
    [
      ['document', page],
      ['window', view],
    ] as const
  ).map(([name, value]) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, {value, configurable: true})
    return () => {
      if (previous) Object.defineProperty(globalThis, name, previous)
      else Reflect.deleteProperty(globalThis, name)
    }
  })
  // `after` hooks run in order, so cleanup that needs the page is run here.
  t.after(() => {
    for (const run of [...cleanups, ...restore]) run()
  })
  return {
    view,
    cleanup: (run: () => void) => cleanups.push(run),
    setHidden(hidden: boolean) {
      page.hidden = hidden
      page.dispatchEvent(new Event('visibilitychange'))
    },
  }
}
// A prompt the test answers by hand.
function heldPrompt(task: ReturnType<typeof startVaultTask>) {
  let answer!: (value: string) => void
  const discarded: string[] = []
  const result = task.prompt(
    () => new Promise<string>((resolve) => (answer = resolve)),
    (value) => discarded.push(value),
  )
  let settled = false
  void result.then(
    () => (settled = true),
    () => (settled = true),
  )
  return {answer, discarded, result, isSettled: () => settled}
}

const turn = () => new Promise((resolve) => setImmediate(resolve))

test('a passkey prompt may hide its own page, but nothing else may', async (t) => {
  const page = fakePage(t)
  const task = startVaultTask(crypto.randomUUID())
  page.cleanup(task.end)
  const prompt = heldPrompt(task)
  page.setHidden(true)
  prompt.answer('secret')
  await turn()
  assert.equal(prompt.isSettled(), false, 'waits for the page to be visible')
  assert.throws(task.check, 'nothing may be activated while hidden')
  page.setHidden(false)
  assert.equal(await prompt.result, 'secret')
  task.check()
  assert.deepEqual(prompt.discarded, [])

  page.setHidden(true)
  assert.equal(task.signal.aborted, true)
})

test('a page that stays hidden past the limit cancels and clears the secret', async (t) => {
  const page = fakePage(t)
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_000_000})
  const task = startVaultTask(crypto.randomUUID())
  page.cleanup(task.end)
  const prompt = heldPrompt(task)
  page.setHidden(true)
  prompt.answer('secret')
  await turn()
  t.mock.timers.tick(CEREMONY_HIDDEN_LIMIT_MS - 1)
  assert.equal(task.signal.aborted, false)
  t.mock.timers.tick(1)
  await assert.rejects(prompt.result)
  assert.deepEqual(prompt.discarded, ['secret'])
})

test('a device that slept through the limit cancels on return', async (t) => {
  const page = fakePage(t)
  t.mock.timers.enable({apis: ['Date'], now: 1_000_000})
  const task = startVaultTask(crypto.randomUUID())
  page.cleanup(task.end)
  const prompt = heldPrompt(task)
  page.setHidden(true)
  t.mock.timers.setTime(1_000_000 + CEREMONY_HIDDEN_LIMIT_MS)
  page.setHidden(false)
  prompt.answer('secret')
  await assert.rejects(prompt.result)
  assert.deepEqual(prompt.discarded, ['secret'])
})

test('every lock except the page being hidden cancels the ceremony', async (t) => {
  const page = fakePage(t)
  const ownerId = crypto.randomUUID()
  const locks: Record<string, (stop: () => void) => unknown> = {
    explicit: () => lockVault(ownerId, false),
    'another tab': () =>
      page.view.dispatchEvent(
        Object.assign(new Event('storage'), {
          key: 'eton-vault-lock',
          newValue: JSON.stringify([ownerId, 'sibling']),
        }),
      ),
    'account switch or sign-out': (stop) => stop(),
    'leaving the document': () =>
      page.view.dispatchEvent(new Event('pagehide')),
  }
  for (const [name, lock] of Object.entries(locks)) {
    const stop = installVaultLifecycle(ownerId)
    const task = startVaultTask(ownerId)
    const prompt = heldPrompt(task)
    page.setHidden(true)
    await lockVault(crypto.randomUUID(), false)
    assert.equal(task.signal.aborted, false, `${name}: not yet`)
    lock(stop)
    assert.equal(task.signal.aborted, true, name)
    prompt.answer('secret')
    await assert.rejects(prompt.result)
    assert.deepEqual(prompt.discarded, ['secret'], name)
    task.end()
    stop()
    page.setHidden(false)
    await turn()
  }
})

test('input after the idle limit locks before it counts as activity', async (t) => {
  const page = fakePage(t)
  t.mock.timers.enable({apis: ['Date'], now: 1_000_000})
  const ownerId = crypto.randomUUID(),
    vaultId = crypto.randomUUID()
  const stop = installVaultLifecycle(ownerId)
  page.cleanup(stop)
  const root = await importRoot(generateRoot())
  activateVault(ownerId, vaultId, root, currentVaultEpoch())
  t.mock.timers.setTime(1_000_000 + 14 * 60_000)
  page.view.dispatchEvent(new Event('keydown'))
  assert.equal(getVaultRoot(ownerId, vaultId), root)
  // Asleep: the clock moved on but the timer never ran.
  t.mock.timers.setTime(1_000_000 + 14 * 60_000 + 15 * 60_000)
  page.view.dispatchEvent(new Event('keydown'))
  assert.equal(getVaultRoot(ownerId, vaultId), null)
})

test('hiding after the idle limit passed while visible locks fully and revokes secrets', async (t) => {
  const page = fakePage(t)
  t.mock.timers.enable({apis: ['Date'], now: 1_000_000})
  const ownerId = crypto.randomUUID(),
    vaultId = crypto.randomUUID()
  const seen = vaultEvents(page.view, ownerId)
  const stop = installVaultLifecycle(ownerId)
  page.cleanup(stop)
  const root = await importRoot(generateRoot())
  activateVault(ownerId, vaultId, root, currentVaultEpoch())
  // Hiding within the idle limit stays a background lock that keeps secrets.
  t.mock.timers.setTime(1_000_000 + 14 * 60_000)
  page.setHidden(true)
  await turn()
  assert.equal(getVaultRoot(ownerId, vaultId), null)
  assert.deepEqual(seen, {invalidated: 1, revoked: 0})

  page.setHidden(false)
  activateVault(ownerId, vaultId, root, currentVaultEpoch())
  // Asleep while visible: the idle timer never ran, but its limit passed.
  t.mock.timers.setTime(1_000_000 + 14 * 60_000 + 15 * 60_000)
  page.setHidden(true)
  await turn()
  assert.equal(getVaultRoot(ownerId, vaultId), null)
  assert.deepEqual(seen, {invalidated: 2, revoked: 1})
})

test('events stopped at their target still lock after the idle limit', async (t) => {
  const page = fakePage(t)
  t.mock.timers.enable({apis: ['Date'], now: 1_000_000})
  const ownerId = crypto.randomUUID(),
    vaultId = crypto.randomUUID()
  const stop = installVaultLifecycle(ownerId)
  page.cleanup(stop)
  const root = await importRoot(generateRoot())
  for (const [step, type] of ['pointerdown', 'keydown', 'input'].entries()) {
    activateVault(ownerId, vaultId, root, currentVaultEpoch())
    t.mock.timers.setTime(1_000_000 + (step + 1) * 15 * 60_000)
    page.view.dispatchFromTarget(new Event(type), (event) => {
      event.stopPropagation()
    })
    assert.equal(getVaultRoot(ownerId, vaultId), null, type)
    await turn()
  }
})

// Counts what listeners would hear: a lock redraws the surface, a revocation
// only clears secrets.
function vaultEvents(view: EventTarget, ownerId: string) {
  const seen = {invalidated: 0, revoked: 0}
  for (const kind of ['invalidated', 'revoked'] as const)
    view.addEventListener(`eton-vault-${kind}`, (event) => {
      if ((event as CustomEvent<string>).detail === ownerId) seen[kind]++
    })
  return seen
}

test('every lock except the page being hidden revokes held secrets', async (t) => {
  const page = fakePage(t)
  const ownerId = crypto.randomUUID()
  const seen = vaultEvents(page.view, ownerId)
  const stop = installVaultLifecycle(ownerId)
  page.cleanup(stop)
  page.setHidden(true)
  await turn()
  assert.deepEqual(seen, {invalidated: 1, revoked: 0})
  page.setHidden(false)

  const locks: [string, () => unknown][] = [
    ['explicit', () => lockVault(ownerId, false)],
    [
      'another tab',
      () =>
        page.view.dispatchEvent(
          Object.assign(new Event('storage'), {
            key: 'eton-vault-lock',
            newValue: JSON.stringify([ownerId, 'sibling']),
          }),
        ),
    ],
    [
      'leaving the document',
      () => page.view.dispatchEvent(new Event('pagehide')),
    ],
    [
      'restored from the back/forward cache',
      () =>
        page.view.dispatchEvent(
          Object.assign(new Event('pageshow'), {persisted: true}),
        ),
    ],
    ['account switch or sign-out', stop],
  ]
  for (const [name, lock] of locks) {
    const before = seen.revoked
    lock()
    assert.equal(seen.revoked, before + 1, name)
    await turn()
  }
})

test('input after the idle limit leaves a blocked or locked vault alone', async (t) => {
  const page = fakePage(t)
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_000_000})
  const ownerId = crypto.randomUUID(),
    vaultId = crypto.randomUUID()
  const seen = vaultEvents(page.view, ownerId)
  const stop = installVaultLifecycle(ownerId)
  page.cleanup(stop)
  page.cleanup(() => discardBlockedEdits(ownerId))
  activateVault(
    ownerId,
    vaultId,
    await importRoot(generateRoot()),
    currentVaultEpoch(),
  )
  let attempts = 0
  registerVaultCheckpoint(ownerId, async () => {
    attempts++
    throw new Error('Quota')
  })
  t.mock.timers.tick(15 * 60_000)
  await turn()
  assert.equal(attempts, 1, 'the idle timer locked, and the save was refused')

  const locks = seen.invalidated
  for (const [step, type] of ['pointerdown', 'keydown'].entries()) {
    t.mock.timers.setTime(1_000_000 + (step + 2) * 15 * 60_000)
    page.view.dispatchEvent(new Event(type))
    await turn()
  }
  assert.equal(attempts, 1)
  assert.equal(seen.invalidated, locks)
  // Typed secrets and setup keys still go after a long sleep.
  assert.ok(seen.revoked >= 3)
})

test('discarding account vault edits cancels ceremonies and drops only its session', async (t) => {
  const page = fakePage(t)
  const ownerId = crypto.randomUUID(),
    vaultId = crypto.randomUUID(),
    otherOwner = crypto.randomUUID(),
    otherVault = crypto.randomUUID()
  const root = await importRoot(generateRoot())
  const otherRoot = await importRoot(generateRoot())
  activateVault(ownerId, vaultId, root, currentVaultEpoch())
  const epoch = currentVaultEpoch()
  const task = startVaultTask(ownerId)
  page.cleanup(task.end)
  const otherTask = startVaultTask(otherOwner)
  page.cleanup(otherTask.end)
  const seen = vaultEvents(page.view, ownerId)
  discardVaultEdits(ownerId)
  assert.equal(getVaultRoot(ownerId, vaultId), null)
  assert.notEqual(currentVaultEpoch(), epoch)
  assert.equal(task.signal.aborted, true)
  assert.equal(otherTask.signal.aborted, false)
  assert.deepEqual(seen, {invalidated: 0, revoked: 1})

  activateVault(otherOwner, otherVault, otherRoot, currentVaultEpoch())
  const otherEpoch = currentVaultEpoch()
  discardVaultEdits(ownerId)
  assert.equal(currentVaultEpoch(), otherEpoch)
  assert.equal(getVaultRoot(otherOwner, otherVault), otherRoot)
  assert.equal(otherTask.signal.aborted, false)
  await lockVault(otherOwner, false)
})

test('wheel and touch input keep the vault open, mouse movement and scroll events do not', async (t) => {
  const page = fakePage(t)
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_000_000})
  const root = await importRoot(generateRoot())
  for (const type of [
    'wheel',
    'touchstart',
    'touchmove',
    'mousemove',
    'scroll',
  ]) {
    const ownerId = crypto.randomUUID(),
      vaultId = crypto.randomUUID()
    const stop = installVaultLifecycle(ownerId)
    page.cleanup(stop)
    activateVault(ownerId, vaultId, root, currentVaultEpoch())
    for (let minute = 0; minute < 40; minute += 10) {
      t.mock.timers.tick(10 * 60_000)
      page.view.dispatchEvent(new Event(type))
    }
    const open = !['mousemove', 'scroll'].includes(type)
    assert.equal(getVaultRoot(ownerId, vaultId), open ? root : null, type)
    if (open) {
      t.mock.timers.tick(15 * 60_000 - 1)
      assert.equal(getVaultRoot(ownerId, vaultId), root, `${type}: not yet`)
      t.mock.timers.tick(1)
      assert.equal(getVaultRoot(ownerId, vaultId), null, `${type}: idle again`)
    }
    stop()
    await turn()
  }
})

test('activateVault installs lifecycle listeners even without installVaultLifecycle and cleans up on lock or discard', async (t) => {
  const page = fakePage(t)
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_000_000})
  const ownerId = crypto.randomUUID(),
    vaultId = crypto.randomUUID()
  page.cleanup(() => discardVaultEdits(ownerId))
  const root = await importRoot(generateRoot())
  const baseListeners = page.view.listenerCount()
  const locks: [string, () => unknown][] = [
    ['hiding the page', () => page.setHidden(true)],
    [
      'leaving the document',
      () => page.view.dispatchEvent(new Event('pagehide')),
    ],
    [
      'restored from the back/forward cache',
      () =>
        page.view.dispatchEvent(
          Object.assign(new Event('pageshow'), {persisted: true}),
        ),
    ],
    [
      'another tab',
      () =>
        page.view.dispatchEvent(
          Object.assign(new Event('storage'), {
            key: 'eton-vault-lock',
            newValue: JSON.stringify([ownerId, 'sibling']),
          }),
        ),
    ],
    ['15 minute idle timer', () => t.mock.timers.tick(15 * 60_000)],
  ]
  for (const [name, trigger] of locks) {
    activateVault(ownerId, vaultId, root, currentVaultEpoch())
    assert.ok(page.view.listenerCount() > baseListeners, `${name}: installed`)
    trigger()
    assert.equal(getVaultRoot(ownerId, vaultId), null, name)
    await turn()
    assert.equal(page.view.listenerCount(), baseListeners, `${name}: cleaned`)
    page.setHidden(false)
  }
  activateVault(ownerId, vaultId, root, currentVaultEpoch())
  assert.ok(page.view.listenerCount() > baseListeners)
  discardVaultEdits(ownerId)
  assert.equal(getVaultRoot(ownerId, vaultId), null)
  assert.equal(page.view.listenerCount(), baseListeners)
})

test('lifecycle listeners are installed once per owner and keep the idle clock across a second reference', async (t) => {
  const page = fakePage(t)
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_000_000})
  const ownerId = crypto.randomUUID(),
    vaultId = crypto.randomUUID()
  page.cleanup(() => discardVaultEdits(ownerId))
  const root = await importRoot(generateRoot())
  const baseListeners = page.view.listenerCount()
  const stop = installVaultLifecycle(ownerId)
  page.cleanup(stop)
  const installedListeners = page.view.listenerCount()
  assert.ok(installedListeners > baseListeners)

  t.mock.timers.tick(10 * 60_000)
  activateVault(ownerId, vaultId, root, currentVaultEpoch())
  assert.equal(page.view.listenerCount(), installedListeners)
  assert.equal(getVaultRoot(ownerId, vaultId), root)

  // Only 5 minutes remain from the original idle clock.
  t.mock.timers.tick(5 * 60_000 - 1)
  assert.equal(getVaultRoot(ownerId, vaultId), root)
  t.mock.timers.tick(1)
  assert.equal(getVaultRoot(ownerId, vaultId), null)
  await turn()
  assert.equal(page.view.listenerCount(), installedListeners)

  stop()
  assert.equal(page.view.listenerCount(), baseListeners)
})

test('normal 15 minute idle timer revokes secrets without re-locking a locked vault', async (t) => {
  const page = fakePage(t)
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_000_000})

  const lockedOwner = crypto.randomUUID()
  const lockedSeen = vaultEvents(page.view, lockedOwner)
  const stopLocked = installVaultLifecycle(lockedOwner)
  page.cleanup(stopLocked)
  t.mock.timers.tick(15 * 60_000)
  await turn()
  const lockedResult = {...lockedSeen}
  stopLocked()
  assert.deepEqual(lockedResult, {invalidated: 0, revoked: 1})
})

test('normal 15 minute idle timer revokes secrets without retrying a blocked vault', async (t) => {
  const page = fakePage(t)
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_000_000})

  const blockedOwner = crypto.randomUUID(),
    vaultId = crypto.randomUUID()
  const blockedSeen = vaultEvents(page.view, blockedOwner)
  const stopBlocked = installVaultLifecycle(blockedOwner)
  page.cleanup(stopBlocked)
  page.cleanup(() => discardBlockedEdits(blockedOwner))
  activateVault(
    blockedOwner,
    vaultId,
    await importRoot(generateRoot()),
    currentVaultEpoch(),
  )
  let attempts = 0
  registerVaultCheckpoint(blockedOwner, async () => {
    attempts++
    throw new Error('Quota')
  })
  assert.equal(await lockVault(blockedOwner, false), false)
  assert.equal(attempts, 1)
  assert.deepEqual(blockedSeen, {invalidated: 1, revoked: 1})

  t.mock.timers.tick(15 * 60_000)
  await turn()
  const blockedAttempts = attempts
  const blockedResult = {...blockedSeen}
  stopBlocked()
  assert.equal(blockedAttempts, 1)
  assert.deepEqual(blockedResult, {invalidated: 1, revoked: 2})
})

test('retainVaultLifecycle does not lock on cleanup, keeps listeners for active sessions, and revokes before unlock', async (t) => {
  const page = fakePage(t)
  t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: 1_000_000})
  const ownerId = crypto.randomUUID(),
    vaultId = crypto.randomUUID()
  const root = await importRoot(generateRoot())
  const seen = vaultEvents(page.view, ownerId)
  const baseListeners = page.view.listenerCount()

  const release = retainVaultLifecycle(ownerId)
  page.cleanup(release)
  const installedListeners = page.view.listenerCount()
  assert.ok(installedListeners > baseListeners)

  // Before unlock, sibling lock and idle revoke secrets without invalidating on idle.
  page.view.dispatchEvent(
    Object.assign(new Event('storage'), {
      key: 'eton-vault-lock',
      newValue: JSON.stringify([ownerId, 'sibling']),
    }),
  )
  await turn()
  assert.equal(seen.revoked, 1)
  const invalidatedBeforeIdle = seen.invalidated
  t.mock.timers.tick(15 * 60_000)
  await turn()
  assert.equal(seen.invalidated, invalidatedBeforeIdle)
  assert.equal(seen.revoked, 2)

  // Unlocking shares the same listener set; releasing the non-locking ref does
  // not lock the active vault or drop listeners until the session ends.
  activateVault(ownerId, vaultId, root, currentVaultEpoch())
  assert.equal(page.view.listenerCount(), installedListeners)
  release()
  assert.equal(getVaultRoot(ownerId, vaultId), root)
  assert.equal(page.view.listenerCount(), installedListeners)
  assert.equal(await lockVault(ownerId, false), true)
  assert.equal(page.view.listenerCount(), baseListeners)
})

test('lockForeignVault locks only when the active vault belongs to a different owner', async (t) => {
  const page = fakePage(t)
  const ownerId = crypto.randomUUID(),
    otherOwner = crypto.randomUUID(),
    vaultId = crypto.randomUUID()
  const root = await importRoot(generateRoot())
  page.cleanup(() => discardVaultEdits(ownerId))

  activateVault(ownerId, vaultId, root, currentVaultEpoch())
  lockForeignVault(ownerId)
  await turn()
  assert.equal(getVaultRoot(ownerId, vaultId), root)

  lockForeignVault(otherOwner)
  await turn()
  assert.equal(getVaultRoot(ownerId, vaultId), null)

  activateVault(ownerId, vaultId, root, currentVaultEpoch())
  lockForeignVault(null)
  await turn()
  assert.equal(getVaultRoot(ownerId, vaultId), null)
})

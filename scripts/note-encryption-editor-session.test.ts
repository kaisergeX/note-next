import {test} from 'node:test'
import assert from 'node:assert/strict'
import {
  createEncryptedEditorSession,
  isEmptyNewDraft,
  type EditorDisplayState,
  type EditorReportState,
  type EncryptedEditorSessionDeps,
} from '../lib/notes/encryption/editor-session'
import type {RecoveryPayload} from '../lib/notes/encryption/recovery'
import type {EncryptedNotePayload} from '../lib/notes/encryption/protocol'
import type {EncryptedRemote} from '../lib/notes/encryption/sync'

function fakePayload(
  vaultId: string,
  noteId: string,
  contentId: string,
  title: string | null,
  content: string | null,
): EncryptedNotePayload {
  return {
    version: 1,
    algorithm: 'AES-256-GCM',
    vaultId,
    noteId,
    contentId,
    title: {salt: 's', iv: 'i', ciphertext: title ?? ''},
    body: {salt: 's', iv: content ?? '', ciphertext: ''},
  }
}

type ScheduledTimer = {
  id: number
  at: number
  delay: number
  fn: () => void
  cleared: boolean
}

function createFakeClock(start = 0) {
  let current = start
  let nextId = 1
  const timers = new Map<number, ScheduledTimer>()
  return {
    now: () => current,
    setTimer(fn: () => void, ms: number) {
      const id = nextId++
      timers.set(id, {
        id,
        at: current + Math.max(0, ms),
        delay: ms,
        fn,
        cleared: false,
      })
      return id as unknown as ReturnType<typeof setTimeout>
    },
    clearTimer(handle: ReturnType<typeof setTimeout> | undefined) {
      if (handle === undefined) return
      const id = handle as unknown as number
      const entry = timers.get(id)
      if (entry) entry.cleared = true
      timers.delete(id)
    },
    active() {
      return [...timers.values()].filter((t) => !t.cleared)
    },
    hasDelay(delay: number) {
      return this.active().some((t) => t.delay === delay)
    },
    advance(ms: number) {
      current += ms
    },
  }
}

function makeFakeHarness(
  overrides: Partial<EncryptedEditorSessionDeps> & {
    initialRemote?: EncryptedRemote | null
    creating?: boolean
  } = {},
) {
  const clock = createFakeClock(1000)
  const ownerId = '11111111-1111-4111-8111-111111111111'
  const vaultId = '22222222-2222-4222-8222-222222222222'
  const noteId = '33333333-3333-4333-8333-333333333333'
  const fakeRoot = {} as CryptoKey
  const epoch = 1
  let uuidCounter = 0
  const events: string[] = []
  const displays: EditorDisplayState[] = []
  const reports: EditorReportState[] = []
  const closePendings: boolean[] = []
  const putCalls: Array<{
    snapshot: RecoveryPayload
    status: string
    expectedFlight: string | null | undefined
    expectedGeneration: number | undefined
  }> = []
  const clearedRecoveries: Array<{recordId: string; generation: number}> = []
  const onlineListeners = new Set<() => void>()
  let registered = 0
  let unregistered = 0
  let checkpointMeta: {
    isDirty: () => boolean
    isMounted: () => boolean
  } | null = null
  let queueChain: Promise<void> = Promise.resolve()

  const deps: Partial<EncryptedEditorSessionDeps> = {
    seals: {
      enqueue(_id, task) {
        const next = queueChain.then(task, task)
        queueChain = next.then(
          () => {},
          () => {},
        )
        return next
      },
      flush() {
        return queueChain
      },
    },
    currentVaultEpoch: () => epoch,
    getVaultRoot: (owner, vault) =>
      owner === ownerId && vault === vaultId ? fakeRoot : null,
    isVaultEpochDiscarded: () => false,
    registerVaultCheckpoint(_owner, _fn, meta) {
      registered++
      checkpointMeta = meta ?? null
      return () => {
        unregistered++
      }
    },
    initializeEncryptedNote: async () => 1,
    clearEncryptedNoteMarker: async () => {},
    findEncryptedWorkingRecovery: async () => undefined,
    getEncryptedRecoveryHeader: (async () =>
      undefined) as unknown as EncryptedEditorSessionDeps['getEncryptedRecoveryHeader'],
    hasEncryptedRecovery: async () => false,
    openEncryptedRecovery: async () => {
      throw new Error('unexpected openEncryptedRecovery')
    },
    clearEncryptedRecovery: async (_owner, recordId, generation) => {
      clearedRecoveries.push({recordId, generation})
      return true
    },
    putEncryptedRecovery: async (
      _root,
      snapshot,
      meta,
      expectedFlight,
      expectedGeneration,
    ) => {
      events.push(`put:${meta.status}`)
      putCalls.push({
        snapshot: structuredClone(snapshot),
        status: meta.status,
        expectedFlight,
        expectedGeneration,
      })
      return true
    },
    openNote: async (_root, _owner, payload) => ({
      title: payload.title.ciphertext || null,
      content: payload.body.iv ? `<p>${payload.body.iv}</p>` : null,
    }),
    sealNote: async (_root, _owner, _ids, draft) => {
      events.push('seal')
      return fakePayload(
        vaultId,
        noteId,
        '44444444-4444-4444-8444-444444444444',
        draft.title,
        draft.content?.replace(/^<p>|<\/p>$/g, '') ?? null,
      )
    },
    exceedsEncryptedNoteLimit: () => false,
    fetchEncryptedNote: async () => overrides.initialRemote ?? null,
    prepareEncryptedWrite: (envelope, expectedRevision, theme) =>
      JSON.stringify({
        mode: 'encrypted',
        operation: expectedRevision ? 'save' : 'create',
        mutationId: envelope.contentId,
        expectedRevision,
        payload: envelope,
        theme,
      }),
    validateEncryptedFlight: (request) => JSON.parse(request),
    sendEncryptedFlight: async (_id, request) => {
      events.push(`send:${request}`)
      return {status: 'retryable_error'}
    },
    sanitizeHtml: (html) => html ?? '',
    isOnline: () => true,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    randomUUID: () =>
      `00000000-0000-4000-8000-${String(++uuidCounter).padStart(12, '0')}`,
    dispatchNotesChanged: () => {
      events.push('notes-changed')
    },
    addOnlineListener: (listener) => {
      onlineListeners.add(listener)
    },
    removeOnlineListener: (listener) => {
      onlineListeners.delete(listener)
    },
    ...overrides,
  }

  let reconcileCount = 0
  const session = createEncryptedEditorSession(
    {
      ownerId,
      vaultId,
      noteId,
      root: fakeRoot,
      epoch,
      creating: overrides.creating ?? true,
      onDisplay: (state) => displays.push(state),
      onReport: (state) => reports.push(state),
      onCanManualSave: () => {},
      onClosePending: (pending) => closePendings.push(pending),
      onRecoveryPending: () => {},
      onResolutionPending: () => {},
      onConflictChanged: () => {},
      onReconcileRequested: () => {
        reconcileCount++
      },
      onDiscarded: () => {
        events.push('discarded')
      },
    },
    deps,
  )

  return {
    ownerId,
    vaultId,
    noteId,
    clock,
    events,
    displays,
    reports,
    closePendings,
    putCalls,
    clearedRecoveries,
    onlineListeners,
    session,
    getRegistered: () => registered,
    getUnregistered: () => unregistered,
    getReconcileCount: () => reconcileCount,
    getCheckpointMeta: () => checkpointMeta,
  }
}

async function flushMicrotasks(turns = 10) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve()
  }
}

test('saveMaximumAt preserves the original 30s deadline across changed saves and resets after saved', async () => {
  let releaseSeal!: () => void
  let sealCount = 0
  const h = makeFakeHarness({
    sealNote: async (_root, _owner, _ids, draft) => {
      sealCount++
      if (sealCount === 1) {
        await new Promise<void>((resolve) => {
          releaseSeal = resolve
        })
      }
      return fakePayload(
        '22222222-2222-4222-8222-222222222222',
        '33333333-3333-4333-8333-333333333333',
        `44444444-4444-4444-8444-44444444444${sealCount}`,
        draft.title,
        draft.content,
      )
    },
    sendEncryptedFlight: async (_id, request) => {
      const parsed = JSON.parse(request)
      return {
        status: 'success',
        note: {
          id: parsed.payload.noteId,
          authorId: '11111111-1111-4111-8111-111111111111',
          isEncrypted: true,
          encryptedPayload: parsed.payload,
          revision: 'rev-1',
          theme: parsed.theme,
          pendingDeleteAt: null,
          deletedAt: null,
        },
      }
    },
  })

  h.session.start()
  await flushMicrotasks()
  h.session.edit('title', 'First')
  assert.equal(h.clock.hasDelay(30_000), true)

  const savePromise = h.session.save()
  await flushMicrotasks()
  h.session.edit('title', 'Second')
  h.clock.advance(12_000)
  releaseSeal()
  assert.equal(await savePromise, 'changed')
  // Original deadline was 1000 + 30000 = 31000; now = 13000 -> 18000 remaining.
  assert.equal(h.clock.hasDelay(18_000), true)

  assert.equal(await h.session.save(), 'saved')
  h.session.edit('title', 'Third')
  assert.equal(h.clock.hasDelay(30_000), true)
  h.session.dispose()
})

test('canClosePending only guards a second close and never blocks scheduled retries', async () => {
  let sendCount = 0
  const h = makeFakeHarness({
    sendEncryptedFlight: async () => {
      sendCount++
      return {status: 'retryable_error'}
    },
  })

  h.session.start()
  await flushMicrotasks()
  h.session.edit('title', 'Offline note')

  assert.equal(await h.session.close(), false)
  assert.equal(sendCount, 1)
  assert.equal(h.reports.at(-1)?.status, 'close_pending')
  // Scheduled retry timer must still be armed after close_pending.
  assert.ok(h.clock.active().some((timer) => timer.delay > 0))

  // Second close succeeds immediately without re-attempting the upload.
  assert.equal(await h.session.close(), true)
  assert.equal(sendCount, 1)

  // A new edit clears canClosePending so closing tries uploading again.
  h.session.edit('title', 'Offline note v2')
  assert.equal(await h.session.close(), false)
  assert.equal(sendCount, 2)
  h.session.dispose()
})

test('dispose invalidates late async updates, clears timers, and unregisters checkpoint', async () => {
  let resolveFetch!: (value: EncryptedRemote | null) => void
  const h = makeFakeHarness({
    creating: false,
    fetchEncryptedNote: () =>
      new Promise((resolve) => {
        resolveFetch = resolve
      }),
  })

  h.session.start()
  assert.equal(h.getRegistered(), 1)
  assert.equal(h.onlineListeners.size, 1)
  await flushMicrotasks()

  h.session.dispose()
  await flushMicrotasks()
  assert.equal(h.getUnregistered(), 1)
  assert.equal(h.onlineListeners.size, 0)
  assert.equal(h.clock.active().length, 0)

  resolveFetch({
    id: h.noteId,
    authorId: h.ownerId,
    isEncrypted: true,
    encryptedPayload: fakePayload(
      h.vaultId,
      h.noteId,
      '44444444-4444-4444-8444-444444444444',
      'title',
      'hello',
    ),
    revision: 'rev-1',
    theme: null,
    pendingDeleteAt: null,
    deletedAt: null,
  })
  await flushMicrotasks()
  assert.equal(h.displays.length, 0)
  assert.equal(h.reports.length, 0)
  assert.equal(await h.session.save(), undefined)
})

test('exact immutable flight is persisted before upload and reused verbatim on retry', async () => {
  const sentRequests: string[] = []
  const h = makeFakeHarness({
    sendEncryptedFlight: async (_id, request) => {
      sentRequests.push(request)
      h.events.push(`send:${request}`)
      return {status: 'retryable_error'}
    },
  })

  h.session.start()
  await flushMicrotasks()
  h.session.edit('title', 'Durable flight')

  assert.equal(await h.session.save(), 'retryable')
  const putFlightIndex = h.events.indexOf('put:flight')
  const firstSendIndex = h.events.findIndex((e) => e.startsWith('send:'))
  assert.ok(putFlightIndex >= 0)
  assert.ok(firstSendIndex > putFlightIndex)
  assert.equal(sentRequests.length, 1)

  h.session.edit('title', 'Edited after retryable failure')
  assert.equal(await h.session.save(), 'retryable')
  assert.equal(sentRequests.length, 2)
  assert.equal(sentRequests[1], sentRequests[0])
  h.session.dispose()
})

test('account_changed pauses uploads and resumeAfterSignIn requires matching ownerId', async () => {
  let sessionUserId = '99999999-9999-4999-8999-999999999999'
  let sendCount = 0
  const h = makeFakeHarness({
    fetchImpl: async () =>
      new Response(JSON.stringify({user: {id: sessionUserId}}), {
        status: 200,
        headers: {'content-type': 'application/json'},
      }),
    sendEncryptedFlight: async () => {
      sendCount++
      if (sendCount === 1) return {status: 'account_changed'}
      return {status: 'retryable_error'}
    },
  })

  h.session.start()
  await flushMicrotasks()
  h.session.edit('title', 'Wait for owner')
  assert.equal(await h.session.save(), 'needsAttention')
  assert.equal(h.reports.at(-1)?.status, 'account_changed')

  h.session.edit('title', 'Still same tab')
  assert.equal(h.reports.at(-1)?.status, 'account_changed')

  // Wrong account does not resume uploads.
  await h.session.resumeAfterSignIn()
  assert.equal(sendCount, 1)

  // Matching account resumes and resends the persisted flight.
  sessionUserId = h.ownerId
  await h.session.resumeAfterSignIn()
  assert.equal(sendCount, 2)
  h.session.dispose()
})

test('superseded checkpoint retains under a new id without unpersisted flight', async () => {
  const h = makeFakeHarness({
    putEncryptedRecovery: async (_root, snapshot, meta) => {
      if (meta.status !== 'retained') return false
      h.putCalls.push({
        snapshot: structuredClone(snapshot),
        status: meta.status,
        expectedFlight: null,
        expectedGeneration: -1,
      })
      return true
    },
  })

  h.session.start()
  await flushMicrotasks()
  h.session.edit('title', 'Tab A')
  assert.equal(await h.session.save(), undefined)
  assert.equal(h.putCalls.length, 1)
  assert.equal(h.putCalls[0]?.status, 'retained')
  assert.equal(h.putCalls[0]?.snapshot.flight, null)
  assert.equal(h.reports.at(-1)?.status, 'superseded')
  h.session.dispose()
})

test('empty new drafts are never persisted and clearing text removes the prior copy', async () => {
  const h = makeFakeHarness()
  h.session.start()
  await flushMicrotasks()

  assert.equal(
    isEmptyNewDraft({
      version: 1,
      route: {
        ownerId: h.ownerId,
        vaultId: h.vaultId,
        stableNoteId: h.noteId,
        recordId: 'r1',
        generation: 0,
        capturedEpoch: 1,
        mode: 'encrypted',
        noteId: null,
        creationId: h.noteId,
        sourceNoteId: null,
        sourceEpoch: null,
        flightDestination: null,
        mutationId: null,
        expectedRevision: null,
      },
      baseline: null,
      baselineVerified: true,
      draft: {title: null, content: null, theme: null},
      conflict: null,
      flight: null,
      resolution: null,
    }),
    true,
  )

  h.session.edit('title', 'Temp')
  await h.session.flush()
  assert.equal(h.putCalls.length, 1)
  const recordId = h.putCalls[0]!.snapshot.route.recordId

  h.session.edit('title', '')
  await h.session.flush()
  assert.equal(h.clearedRecoveries.length, 1)
  assert.equal(h.clearedRecoveries[0]?.recordId, recordId)
  assert.ok(h.events.includes('notes-changed'))
  h.session.dispose()
})

test('resumeAfterSignIn restores auth flag on flush failure so retry succeeds', async () => {
  let sendCount = 0
  let failAuthClearFlush = false
  const h = makeFakeHarness({
    fetchImpl: async () =>
      new Response(JSON.stringify({user: {id: h.ownerId}}), {
        status: 200,
        headers: {'content-type': 'application/json'},
      }),
    putEncryptedRecovery: async (
      _root,
      snapshot,
      meta,
      expectedFlight,
      expectedGeneration,
    ) => {
      if (failAuthClearFlush && !snapshot.authenticationRequired) {
        failAuthClearFlush = false
        throw new Error('Quota exceeded')
      }
      h.putCalls.push({
        snapshot: structuredClone(snapshot),
        status: meta.status,
        expectedFlight,
        expectedGeneration,
      })
      return true
    },
    sendEncryptedFlight: async () => {
      sendCount++
      if (sendCount === 1) return {status: 'unauthenticated'}
      return {status: 'retryable_error'}
    },
  })

  h.session.start()
  await flushMicrotasks()
  h.session.edit('title', 'Needs reauth')
  assert.equal(await h.session.save(), 'needsAttention')
  assert.equal(h.reports.at(-1)?.status, 'unauthenticated')

  failAuthClearFlush = true
  await h.session.resumeAfterSignIn()
  assert.equal(h.reports.at(-1)?.status, 'error')
  assert.equal(sendCount, 1)

  // Because authenticationRequired was restored, retry() does not silently
  // upload; it flushes and returns to unauthenticated so Resume works again.
  await h.session.retry()
  assert.equal(h.reports.at(-1)?.status, 'unauthenticated')
  assert.equal(sendCount, 1)

  await h.session.resumeAfterSignIn()
  assert.equal(sendCount, 2)
  h.session.dispose()
})

test('successful encrypted save dispatches targeted note title detail', async () => {
  const dispatched: unknown[] = []
  const h = makeFakeHarness({
    dispatchNotesChanged: (detail) => {
      dispatched.push(detail)
    },
    sendEncryptedFlight: async (_id, request) => {
      const parsed = JSON.parse(request) as {
        payload: ReturnType<typeof fakePayload>
      }
      return {
        status: 'success',
        note: {
          id: h.noteId,
          authorId: h.ownerId,
          revision: '1',
          theme: null,
          isEncrypted: true,
          deletedAt: null,
          pendingDeleteAt: null,
          encryptedPayload: parsed.payload,
        },
      }
    },
  })

  h.session.start()
  await flushMicrotasks()
  h.session.edit('title', 'Saved title')
  assert.equal(await h.session.save(), 'saved')
  assert.deepEqual(dispatched, [
    {noteId: h.noteId, vaultId: h.vaultId, title: 'Saved title'},
  ])
  h.session.dispose()
})

import assert from 'node:assert/strict'
import {test} from 'node:test'
import {randomUUID} from 'node:crypto'
import {
  exceedsEncryptedNoteLimit,
  generateRoot,
  importRoot,
  sealNote,
  sealRecoveryBytes,
  openRecovery,
} from '../lib/notes/encryption/crypto'
import {createAuthorization} from '../lib/notes/encryption/authorization'
import {
  encodeBase64url,
  encryptedNotePayloadSchema,
  MAX_ENCRYPTED_TITLE_CIPHERTEXT_BYTES,
} from '../lib/notes/encryption/protocol'
import {
  RecoverySealQueue,
  hasPendingEncryptedEdits,
  validateRecoveryPayload,
  prepareRecoveryPayload,
  type RecoveryPayload,
} from '../lib/notes/encryption/recovery'
import {
  canCommitCheckpoint,
  parseConfirmedVault,
  recoveryRouteFromHeader,
  recoveryEnvelopeBytes,
  type RecoveryHeader,
} from '../lib/notes/encryption/storage'
import {
  prepareEncryptedWrite,
  sendEncryptedFlight,
  fetchEncryptedNote,
} from '../lib/notes/encryption/sync'

const ownerId = randomUUID(),
  vaultId = randomUUID(),
  noteId = randomUUID()
const fixture = (): RecoveryPayload => ({
  version: 1,
  route: {
    ownerId,
    vaultId,
    stableNoteId: noteId,
    recordId: randomUUID(),
    generation: 1,
    capturedEpoch: 0,
    mode: 'encrypted',
    noteId: null,
    creationId: noteId,
    sourceNoteId: null,
    sourceEpoch: null,
    flightDestination: null,
    mutationId: null,
    expectedRevision: null,
  },
  baseline: null,
  draft: {title: '<p>secret</p>', content: '<p>private</p>', theme: null},
  conflict: null,
  flight: null,
  resolution: null,
})

test('validated recovery serialization is reused and exact ASCII envelope size preserves every byte', async () => {
  const root = await importRoot(generateRoot())
  for (const size of [0, 1, 2, 3, 32768, 262144]) {
    const input = fixture()
    input.draft.content = '\u0000'.repeat(size)
    const {record, serialized} = prepareRecoveryPayload(input, input.route)
    assert.equal(
      serialized.byteLength,
      new TextEncoder().encode(JSON.stringify(record)).byteLength,
    )
    const envelope = await sealRecoveryBytes(root, record.route, serialized)
    assert.equal(
      recoveryEnvelopeBytes(envelope),
      new TextEncoder().encode(JSON.stringify(envelope)).byteLength,
    )
    assert.deepEqual(await openRecovery(root, record.route, envelope), record)
  }
})

test('expired authentication is a distinct pause outcome rather than a transport retry', async () => {
  const root = await importRoot(generateRoot())
  const payload = await sealNote(
    root,
    ownerId,
    {vaultId, noteId, contentId: randomUUID()},
    fixture().draft,
  )
  const request = prepareEncryptedWrite(payload, null, null)
  const result = await sendEncryptedFlight(
    noteId,
    request,
    async () => new Response('Not signed in', {status: 401}),
  )
  assert.deepEqual(result, {status: 'unauthenticated'})
  const record = fixture()
  record.authenticationRequired = true
  assert.equal(
    validateRecoveryPayload(record, record.route).authenticationRequired,
    true,
  )
})
test('pending edits include theme changes; legacy records carry no clean proof', () => {
  const record = fixture()
  record.baseline = structuredClone(record.draft)
  assert.equal(hasPendingEncryptedEdits(record), false)
  assert.equal(
    validateRecoveryPayload(record, record.route).baselineVerified,
    undefined,
  )
  record.draft.content = '<p>unsent</p>'
  assert.equal(hasPendingEncryptedEdits(record), true)
  record.draft = structuredClone(record.baseline)
  record.draft.theme = 'rose'
  assert.equal(hasPendingEncryptedEdits(record), true)
})
test('a failed authoritative read cannot be mistaken for a deleted note', async ({
  mock,
}) => {
  const fetcher = mock.method(globalThis, 'fetch', async () =>
    Response.json({status: 'retryable_error'}),
  )
  await assert.rejects(fetchEncryptedNote(noteId))
  fetcher.mock.mockImplementation(async () =>
    Response.json({status: 'unavailable'}),
  )
  assert.equal(await fetchEncryptedNote(noteId), null)
})
test('full storage headers project every authenticated route field before strict parsing', () => {
  const record = fixture()
  const header: RecoveryHeader = {
    ...record.route,
    id: record.route.recordId,
    updatedAt: 1,
    status: 'local',
    versionId: randomUUID(),
    encodedBytes: 100,
  }
  assert.deepEqual(recoveryRouteFromHeader(header), record.route)
  assert.deepEqual(
    validateRecoveryPayload(record, recoveryRouteFromHeader(header)),
    record,
  )
  assert.throws(() =>
    validateRecoveryPayload(
      record,
      recoveryRouteFromHeader({
        ...header,
        sourceNoteId: randomUUID(),
        sourceEpoch: 0,
      }),
    ),
  )
})
test('authenticated recovery rejects outer route substitution even at equal generation', () => {
  const record = fixture()
  assert.equal(
    validateRecoveryPayload(record, record.route).draft.title,
    record.draft.title,
  )
  for (const key of ['ownerId', 'vaultId', 'recordId', 'creationId'] as const)
    assert.throws(() =>
      validateRecoveryPayload(record, {...record.route, [key]: randomUUID()}),
    )
  assert.throws(() =>
    validateRecoveryPayload(record, {...record.route, capturedEpoch: 1}),
  )
})
test('recovery copies require paired source identity and epoch', () => {
  const record = fixture()
  record.route.sourceNoteId = randomUUID()
  assert.throws(() => validateRecoveryPayload(record, record.route))
})
test('recovery rejects recursive records and mixed plaintext flight request', () => {
  const record = fixture()
  assert.throws(() =>
    validateRecoveryPayload({...record, history: [record]}, record.route),
  )
  const mutationId = randomUUID()
  Object.assign(record.route, {flightDestination: noteId, mutationId})
  record.flight = {
    destination: noteId,
    mutationId,
    expectedRevision: null,
    request: JSON.stringify({title: 'plaintext'}),
  }
  assert.throws(() => validateRecoveryPayload(record, record.route))
})
test('checkpoint comparison rejects stale epochs, equal generations and changed immutable flight', () => {
  const header: RecoveryHeader = {
    ...fixture().route,
    id: randomUUID(),
    updatedAt: 0,
    status: 'local',
    versionId: randomUUID(),
    encodedBytes: 1,
  }
  assert.equal(canCommitCheckpoint(header, {...header, generation: 2}), true)
  assert.equal(canCommitCheckpoint(header, {...header}), false)
  // Both tabs began at generation 1; tab B has more keystrokes than A.
  // Its larger counter must not overwrite A's checkpoint at generation 2.
  assert.equal(
    canCommitCheckpoint(
      {...header, generation: 2},
      {...header, generation: 12},
      null,
      1,
    ),
    false,
  )
  assert.equal(
    canCommitCheckpoint(
      {...header, generation: 2},
      {...header, generation: 12},
      null,
      2,
    ),
    true,
  )
  assert.equal(
    canCommitCheckpoint(header, {...header, generation: 2, capturedEpoch: 1}),
    false,
  )
  const flight = randomUUID()
  assert.equal(
    canCommitCheckpoint(
      {...header, mutationId: flight},
      {...header, generation: 2},
    ),
    false,
  )
  assert.equal(
    canCommitCheckpoint(
      {...header, mutationId: flight},
      {...header, generation: 2},
      flight,
    ),
    true,
  )
})
test('saturated seal queue retains one latest pending snapshot and commits progress', async () => {
  const queue = new RecoverySealQueue(),
    committed: number[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const first = queue.enqueue(noteId, async () => {
    await gate
    committed.push(1)
  })
  for (let generation = 2; generation <= 100; generation++) {
    void queue.enqueue(noteId, async () => {
      committed.push(generation)
    })
    assert.equal(queue.queuedNotes, 1)
  }
  release()
  await first
  assert.deepEqual(committed, [1, 100])
})
test('seal queue gives other notes a turn before the active note latest generation', async () => {
  const queue = new RecoverySealQueue(),
    committed: string[] = []
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const done = queue.enqueue('one', async () => {
    await gate
    committed.push('one:1')
  })
  void queue.enqueue('two', async () => {
    committed.push('two:1')
  })
  void queue.enqueue('one', async () => {
    committed.push('one:2')
  })
  release()
  await done
  assert.deepEqual(committed, ['one:1', 'two:1', 'one:2'])
})
test('uncertain uploads retry the exact immutable serialized envelope', async () => {
  const root = await importRoot(generateRoot())
  const payload = await sealNote(
    root,
    ownerId,
    {vaultId, noteId, contentId: randomUUID()},
    fixture().draft,
  )
  const request = prepareEncryptedWrite(payload, null, null)
  const bodies: unknown[] = []
  const fetcher = (async (_url, init) => {
    bodies.push(init?.body)
    throw new Error('Lost acknowledgement')
  }) as typeof fetch
  assert.equal(
    (await sendEncryptedFlight(noteId, request, fetcher)).status,
    'retryable_error',
  )
  assert.equal(
    (await sendEncryptedFlight(noteId, request, fetcher)).status,
    'retryable_error',
  )
  assert.deepEqual(bodies, [request, request])
  await assert.rejects(sendEncryptedFlight(randomUUID(), request, fetcher))
  assert.equal(bodies.length, 2)
})

test('seal queue flush awaits work queued inside a finishing run and surfaces its error', async () => {
  const queue = new RecoverySealQueue()
  const events: string[] = []
  let releaseFirst!: () => void
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve
  })
  const first = queue.enqueue('a', async () => {
    await firstGate
    events.push('a')
  })
  const restarted = first.then(() =>
    queue.enqueue('b', async () => {
      events.push('b')
    }),
  )
  const flushed = queue.flush()
  releaseFirst()
  await Promise.all([first, restarted, flushed])
  assert.deepEqual(events, ['a', 'b'])

  let releaseSecond!: () => void
  const secondGate = new Promise<void>((resolve) => {
    releaseSecond = resolve
  })
  const initial = queue.enqueue('a', async () => {
    await secondGate
  })
  let chained!: Promise<void>
  const trigger = initial.then(() => {
    chained = queue.enqueue('b', async () => {
      throw new Error('restart failure')
    })
    return chained.catch(() => {})
  })
  const flushSecond = queue.flush()
  releaseSecond()
  await Promise.all([initial, trigger])
  await assert.rejects(flushSecond, /restart failure/)
  await assert.rejects(chained, /restart failure/)
  let recovered = false
  await queue.enqueue('c', async () => {
    recovered = true
  })
  assert.equal(recovered, true)

  // A synchronous throw inside seal() must not leave queue.running wedged.
  await assert.rejects(
    queue.enqueue('sync-throw', (() => {
      throw new Error('sync boom')
    }) as unknown as () => Promise<void>),
    /sync boom/,
  )
  await queue.flush()
  let afterSyncThrow = false
  await queue.enqueue('d', async () => {
    afterSyncThrow = true
  })
  assert.equal(afterSyncThrow, true)
})

test('parseConfirmedVault requires matching authorization version and payload', async () => {
  const raw = generateRoot()
  const vId = randomUUID()
  const sId = randomUUID()
  const baseWrapper = (purpose: 'passphrase' | 'recovery') => ({
    version: 1 as const,
    algorithm: 'AES-256-GCM' as const,
    ownerId,
    vaultId: vId,
    wrapperId: randomUUID(),
    purpose,
    profileId:
      purpose === 'passphrase' ? ('pbkdf2-sha256-600000' as const) : null,
    passkeyBinding: null,
    salt:
      purpose === 'passphrase'
        ? encodeBase64url(crypto.getRandomValues(new Uint8Array(16)))
        : null,
    iv: encodeBase64url(crypto.getRandomValues(new Uint8Array(12))),
    ciphertext: encodeBase64url(crypto.getRandomValues(new Uint8Array(48))),
  })
  const v0 = {
    id: vId,
    ownerId,
    revision: randomUUID(),
    setupId: sId,
    lastOperationId: sId,
    authorizationVersion: 0 as const,
    authorization: null,
    primaryWrapper: baseWrapper('passphrase'),
    recoveryWrapper: baseWrapper('recovery'),
  }
  const authorization = await createAuthorization(raw, ownerId, vId, sId)
  const v1 = {...v0, authorizationVersion: 1 as const, authorization}
  assert.equal(parseConfirmedVault(v0, ownerId).authorizationVersion, 0)
  assert.equal(parseConfirmedVault(v1, ownerId).authorizationVersion, 1)
  assert.throws(() => parseConfirmedVault({...v1, authorization: {}}, ownerId))
  assert.throws(() =>
    parseConfirmedVault({...v1, authorization: null}, ownerId),
  )
  assert.throws(() => parseConfirmedVault({...v0, authorization}, ownerId))
  assert.throws(() => parseConfirmedVault(v1, randomUUID()), /Invalid vault/)

  const nonRfcId = '55555555-5555-5555-5555-555555555555'
  const nonRfcV0 = {
    ...v0,
    revision: nonRfcId,
    setupId: nonRfcId,
    lastOperationId: nonRfcId,
  }
  assert.equal(parseConfirmedVault(nonRfcV0, ownerId).revision, nonRfcId)
})

test('sendEncryptedFlight treats non-encrypted conflict payloads as terminal invalid_input', async () => {
  const root = await importRoot(generateRoot())
  const payload = await sealNote(
    root,
    ownerId,
    {vaultId, noteId, contentId: randomUUID()},
    {title: '<p>t</p>', content: '<p>b</p>'},
  )
  const request = prepareEncryptedWrite(payload, randomUUID(), null)
  const result = await sendEncryptedFlight(
    noteId,
    request,
    async () =>
      new Response(
        JSON.stringify({
          status: 'conflict',
          note: {
            id: noteId,
            revision: randomUUID(),
            isEncrypted: false,
            encryptedPayload: null,
          },
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}},
      ),
  )
  assert.deepEqual(result, {status: 'invalid_input'})
})

test('exceedsEncryptedNoteLimit rejects oversized UTF-8/JSON bodies as well as > 262144 chars', () => {
  assert.equal(
    exceedsEncryptedNoteLimit({title: null, content: 'x'.repeat(262144)}),
    false,
  )
  assert.equal(
    exceedsEncryptedNoteLimit({title: null, content: 'x'.repeat(262145)}),
    true,
  )
  assert.equal(
    exceedsEncryptedNoteLimit({title: null, content: '\u0000'.repeat(262144)}),
    true,
  )
})

test('recovery and encrypted sync accept non-RFC generate_ulid 36-char hex IDs', async () => {
  const ulidNoteId = '0195a1b2-c3d4-05e6-07f8-901234567890'
  const root = await importRoot(generateRoot())
  const input = fixture()
  input.route.stableNoteId = ulidNoteId
  input.route.noteId = ulidNoteId
  input.route.creationId = ulidNoteId
  input.route.sourceNoteId = ulidNoteId
  input.route.sourceEpoch = 0
  const {record, serialized} = prepareRecoveryPayload(input, input.route)
  const envelope = await sealRecoveryBytes(root, record.route, serialized)
  assert.deepEqual(await openRecovery(root, record.route, envelope), record)
  const payload = await sealNote(
    root,
    ownerId,
    {vaultId, noteId: ulidNoteId, contentId: randomUUID()},
    input.draft,
  )
  const request = prepareEncryptedWrite(payload, null, null)
  assert.equal(
    (JSON.parse(request) as {payload: {noteId: string}}).payload.noteId,
    ulidNoteId,
  )
})

test('encryptedNotePayloadSchema caps title ciphertext length independently of body size', async () => {
  const root = await importRoot(generateRoot())
  const payload = await sealNote(
    root,
    ownerId,
    {vaultId, noteId, contentId: randomUUID()},
    {title: '<p>ok</p>', content: '<p>body</p>'},
  )
  assert.equal(encryptedNotePayloadSchema.safeParse(payload).success, true)
  const oversizedTitle = {
    ...payload,
    title: {
      ...payload.title,
      ciphertext: encodeBase64url(
        new Uint8Array(MAX_ENCRYPTED_TITLE_CIPHERTEXT_BYTES + 1),
      ),
    },
  }
  assert.equal(
    encryptedNotePayloadSchema.safeParse(oversizedTitle).success,
    false,
  )
})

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
  RECOVERY_STORED_LIMIT,
  type RecoveryPayload,
} from '../lib/notes/encryption/recovery'
import {
  canCommitCheckpoint,
  isPreferredWorkingRecovery,
  parseConfirmedVault,
  recoveryRouteFromHeader,
  recoveryEnvelopeBytes,
  type RecoveryHeader,
} from '../lib/notes/encryption/storage'
import {
  createReplacementCandidate,
  replacementCandidateSchema,
} from '../lib/notes/encryption/candidate'
import {encryptedWriteSchema} from '../db/repositories/note-encryption'
import {
  prepareEncryptedWrite,
  sendEncryptedFlight,
  fetchEncryptedNote,
  validateEncryptedFlight,
  ENCRYPTED_OWNER_HEADER,
  ENCRYPTED_TIMEOUT_MS,
  EncryptedAccountChangedError,
  EncryptedAuthenticationRequiredError,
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

test('drafts over the sync limit still checkpoint within the recovery record limit', async () => {
  const root = await importRoot(generateRoot())
  const input = fixture()
  input.draft.title = 't'.repeat(262145)
  input.draft.content = 'x'.repeat(262145)
  assert.equal(exceedsEncryptedNoteLimit(input.draft), true)
  const {record, serialized} = prepareRecoveryPayload(input, input.route)
  const envelope = await sealRecoveryBytes(root, record.route, serialized)
  assert.ok(recoveryEnvelopeBytes(envelope) <= RECOVERY_STORED_LIMIT)
  assert.deepEqual(
    validateRecoveryPayload(
      await openRecovery(root, record.route, envelope),
      record.route,
    ),
    input,
  )
  await assert.rejects(
    sealNote(
      root,
      ownerId,
      {vaultId, noteId, contentId: randomUUID()},
      record.draft,
    ),
  )
  // Server-derived copies keep the sync bounds.
  for (const key of ['baseline', 'conflict'] as const)
    assert.throws(() =>
      validateRecoveryPayload({...input, [key]: input.draft}, input.route),
    )
  // Inside the draft field bound, but over 8 MiB once JSON-escaped.
  input.draft.content = '\u0000'.repeat(1_500_000)
  assert.throws(
    () => prepareRecoveryPayload(input, input.route),
    /exceeds storage limit/,
  )
})

test('a 403 rejection is retryable while body and protocol refusals are kept', async () => {
  const root = await importRoot(generateRoot())
  const payload = await sealNote(
    root,
    ownerId,
    {vaultId, noteId, contentId: randomUUID()},
    fixture().draft,
  )
  const request = prepareEncryptedWrite(payload, null, null)
  const send = (response: Response) =>
    sendEncryptedFlight(noteId, request, async () => response)
  for (const response of [
    Response.json({status: 'invalid_input'}, {status: 403}),
    new Response('<html>Forbidden</html>', {status: 403}),
  ])
    assert.deepEqual(await send(response), {status: 'retryable_error'})
  for (const status of [400, 413])
    assert.deepEqual(
      await send(Response.json({status: 'invalid_input'}, {status})),
      {status: 'invalid_input'},
    )
  assert.deepEqual(
    await send(Response.json({status: 'reload_required'}, {status: 426})),
    {status: 'reload_required'},
  )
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
  const coalesced: Promise<void>[] = []
  for (let generation = 2; generation <= 100; generation++) {
    coalesced.push(
      queue.enqueue(noteId, async () => {
        committed.push(generation)
      }),
    )
    assert.equal(queue.queuedNotes, 1)
  }
  release()
  await first
  await Promise.all(coalesced)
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
  await queue.flush()
  assert.deepEqual(committed, ['one:1', 'two:1', 'one:2'])
})
test("a failed seal rejects its own callers, not another note's", async () => {
  const queue = new RecoverySealQueue()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const active = queue.enqueue('gate', () => gate)
  const failed = queue.enqueue('a', async () => {
    throw new Error('seal a failed')
  })
  const saved = queue.enqueue('b', async () => {})
  const flushed = queue.flush()
  release()
  await Promise.all([
    active,
    saved,
    assert.rejects(failed, /seal a failed/),
    assert.rejects(flushed, /seal a failed/),
  ])
})
test('coalesced calls settle with the newest seal for their note', async () => {
  for (const fails of [false, true]) {
    const queue = new RecoverySealQueue(),
      events: string[] = []
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const active = queue.enqueue('gate', () => gate)
    const replaced = queue.enqueue('a', async () => {
      events.push('replaced seal ran')
    })
    const newest = queue.enqueue('a', async () => {
      if (fails) throw new Error('newest failed')
      events.push('newest')
    })
    release()
    await active
    if (fails)
      await Promise.all([
        assert.rejects(replaced, /newest failed/),
        assert.rejects(newest, /newest failed/),
      ])
    else await Promise.all([replaced, newest])
    assert.deepEqual(events, fails ? [] : ['newest'])
  }
})
test('a call made while the same note is sealing waits for its own seal', async () => {
  const queue = new RecoverySealQueue()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const running = queue.enqueue('a', async () => {
    await gate
    throw new Error('running seal failed')
  })
  let settled = false
  const queued = queue.enqueue('a', async () => {})
  void queued.then(() => (settled = true))
  assert.equal(queue.queuedNotes, 1)
  assert.equal(settled, false)
  release()
  await assert.rejects(running, /running seal failed/)
  await queued
  assert.equal(queue.queuedNotes, 0)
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

test('isPreferredWorkingRecovery prefers unsynced checkpoints over newer synced copies and ignores retained', () => {
  const base = fixture()
  const make = (overrides: Partial<RecoveryHeader>): RecoveryHeader => ({
    ...base.route,
    id: randomUUID(),
    recordId: randomUUID(),
    updatedAt: 100,
    status: 'local',
    versionId: randomUUID(),
    encodedBytes: 100,
    ...overrides,
  })
  const olderUnsynced = make({status: 'local', updatedAt: 100})
  const newerSynced = make({status: 'synced', updatedAt: 200})
  const newerRetained = make({status: 'retained', updatedAt: 300})
  const newestUnsynced = make({status: 'flight', updatedAt: 150})

  assert.equal(isPreferredWorkingRecovery(newerRetained, undefined), false)
  assert.equal(isPreferredWorkingRecovery(olderUnsynced, newerSynced), true)
  assert.equal(isPreferredWorkingRecovery(newerSynced, olderUnsynced), false)
  assert.equal(isPreferredWorkingRecovery(newestUnsynced, olderUnsynced), true)
})

test('recoveryRouteFromHeader ignores non-sensitive refused header flag', () => {
  const record = fixture()
  const header: RecoveryHeader = {
    ...record.route,
    id: record.route.recordId,
    updatedAt: 1,
    status: 'local',
    versionId: randomUUID(),
    encodedBytes: 100,
    refused: true,
  }
  assert.deepEqual(recoveryRouteFromHeader(header), record.route)
})

test('replacementCandidateSchema validates non-secret replacement draft and rejects owner mismatch', async () => {
  const raw = generateRoot()
  const setupId = randomUUID()
  const revision = randomUUID()
  const authorization = await createAuthorization(
    raw,
    ownerId,
    vaultId,
    setupId,
  )
  const {candidate} = await createReplacementCandidate(
    raw,
    {ownerId, id: vaultId, setupId, revision, authorization},
    'passphrase',
  )
  assert.equal(replacementCandidateSchema.safeParse(candidate).success, true)
  assert.equal(
    replacementCandidateSchema.safeParse({...candidate, ownerId: randomUUID()})
      .success,
    false,
  )
})

test('encryptedWriteSchema rejects legacy encrypted theme value', async () => {
  const root = await importRoot(generateRoot())
  const payload = await sealNote(
    root,
    ownerId,
    {vaultId, noteId, contentId: randomUUID()},
    {title: '<p>ok</p>', content: '<p>body</p>'},
  )
  const baseWrite = {
    mode: 'encrypted' as const,
    operation: 'create' as const,
    mutationId: randomUUID(),
    expectedRevision: null,
    payload,
  }
  assert.equal(
    encryptedWriteSchema.safeParse({...baseWrite, theme: null}).success,
    true,
  )
  assert.equal(
    encryptedWriteSchema.safeParse({...baseWrite, theme: 'rose'}).success,
    true,
  )
  assert.equal(
    encryptedWriteSchema.safeParse({...baseWrite, theme: 'encrypted'}).success,
    false,
  )
})

test('the client refuses the theme the server refuses, but still opens a stored request holding it', async () => {
  const root = await importRoot(generateRoot())
  const payload = await sealNote(
    root,
    ownerId,
    {vaultId, noteId, contentId: randomUUID()},
    fixture().draft,
  )
  const request = JSON.parse(prepareEncryptedWrite(payload, null, null))
  const refused = {...request, theme: 'encrypted'}
  assert.equal(encryptedWriteSchema.safeParse(refused).success, false)
  assert.throws(() => prepareEncryptedWrite(payload, null, 'encrypted'))
  assert.equal(
    validateEncryptedFlight(JSON.stringify(refused), noteId).theme,
    'encrypted',
  )
})

test('sendEncryptedFlight and fetchEncryptedNote send the expected owner header and surface account_changed', async ({
  mock,
}) => {
  const root = await importRoot(generateRoot())
  const payload = await sealNote(
    root,
    ownerId,
    {vaultId, noteId, contentId: randomUUID()},
    fixture().draft,
  )
  const request = prepareEncryptedWrite(payload, null, null)
  const seenHeaders: Headers[] = []
  const fetcher: typeof fetch = async (_url, init) => {
    seenHeaders.push(new Headers(init?.headers))
    return Response.json({status: 'account_changed'}, {status: 409})
  }
  assert.deepEqual(
    await sendEncryptedFlight(noteId, request, fetcher, undefined, ownerId),
    {status: 'account_changed'},
  )
  assert.equal(seenHeaders[0]?.get(ENCRYPTED_OWNER_HEADER), ownerId)
  assert.deepEqual(await sendEncryptedFlight(noteId, request, fetcher), {
    status: 'account_changed',
  })
  assert.equal(seenHeaders[1]?.get(ENCRYPTED_OWNER_HEADER), null)

  const readHeaders: Headers[] = []
  mock.method(
    globalThis,
    'fetch',
    async (_url: unknown, init?: RequestInit) => {
      readHeaders.push(new Headers(init?.headers))
      return Response.json({status: 'account_changed'}, {status: 409})
    },
  )
  await assert.rejects(
    fetchEncryptedNote(noteId, undefined, ownerId),
    EncryptedAccountChangedError,
  )
  assert.equal(readHeaders[0]?.get(ENCRYPTED_OWNER_HEADER), ownerId)
  await assert.rejects(fetchEncryptedNote(noteId), EncryptedAccountChangedError)
  assert.equal(readHeaders[1]?.get(ENCRYPTED_OWNER_HEADER), null)
})

test('fetchEncryptedNote maps HTTP 401 and unauthenticated JSON to EncryptedAuthenticationRequiredError', async ({
  mock,
}) => {
  const fetcher = mock.method(
    globalThis,
    'fetch',
    async () => new Response('Not signed in', {status: 401}),
  )
  await assert.rejects(
    fetchEncryptedNote(noteId, undefined, ownerId),
    EncryptedAuthenticationRequiredError,
  )
  fetcher.mock.mockImplementation(async () =>
    Response.json({status: 'unauthenticated'}),
  )
  await assert.rejects(
    fetchEncryptedNote(noteId, undefined, ownerId),
    EncryptedAuthenticationRequiredError,
  )
})

test('ENCRYPTED_TIMEOUT_MS matches the 15-second production budget', () => {
  assert.equal(ENCRYPTED_TIMEOUT_MS, 15_000)
})

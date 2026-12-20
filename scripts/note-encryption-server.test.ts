import assert from 'node:assert/strict'
import {createHash, generateKeyPairSync, randomUUID, sign} from 'node:crypto'
import {after, test} from 'node:test'
import {eq, sql} from 'drizzle-orm'
import {openSearchTestDatabase} from './note-search-test-db'
import {usersTable} from '../db/schema/users'
import {notesTable} from '../db/schema/notes'
import {noteVaultsTable} from '../db/schema/note-vaults'
import {
  notePasskeyChallengesTable,
  notePasskeysTable,
} from '../db/schema/note-passkeys'
import {
  createNoteEncryptionRepository,
  encryptedHeaderCursor,
  parseEncryptedHeaderCursor,
} from '../db/repositories/note-encryption'
import {
  configuredPasskeyOrigin,
  passkeyCeremony,
  persistPasskeyCredential,
} from '../lib/notes/encryption/server-passkeys'
import {createAccountRepository} from '../db/repositories/account'
import {createNoteRepository} from '../db/repositories/notes'
import {
  createAuthorization,
  openAuthorizationSigner,
  signReplacement,
} from '../lib/notes/encryption/authorization'
import {noteVaultOperationReceiptsTable} from '../db/schema/note-vault-operation-receipts'
import {
  encodeBase64url,
  encryptedNotePayloadSchema,
  vaultWrapperSchema,
} from '../lib/notes/encryption/protocol'
import {
  generatePassphraseSalt,
  generateRoot,
  importRoot,
  openNote,
  sealNote,
  unwrapRoot,
  wrapRoot,
} from '../lib/notes/encryption/crypto'
const {client, db} = await openSearchTestDatabase()
after(() => client.end())
// Sessions in these tests have just verified for vault setup. The claim itself
// is tested through `createNoteEncryptionRepository` directly.
function verifiedRepository(database: typeof db) {
  const repository = createNoteEncryptionRepository(database)
  return {
    ...repository,
    setup: (ownerId: string, input: unknown) =>
      repository.setup(ownerId, input, Date.now()),
  }
}
const repo = verifiedRepository(db)
const bytes = (n: number) =>
  encodeBase64url(crypto.getRandomValues(new Uint8Array(n)))
async function fixture(vaultId = randomUUID()) {
  const [owner] = await db
    .insert(usersTable)
    .values({name: 'Encryption test', email: `${randomUUID()}@test.invalid`})
    .returning()
  const setupId = randomUUID()
  const base = {
    version: 1,
    algorithm: 'AES-256-GCM',
    ownerId: owner.id,
    vaultId,
    wrapperId: randomUUID(),
    iv: bytes(12),
    ciphertext: bytes(48),
  }
  const primaryWrapper = {
    ...base,
    purpose: 'passphrase',
    profileId: 'pbkdf2-sha256-600000',
    passkeyBinding: null,
    salt: bytes(16),
  }
  const recoveryWrapper = {
    ...base,
    wrapperId: randomUUID(),
    purpose: 'recovery',
    profileId: null,
    passkeyBinding: null,
    salt: null,
  }
  const raw = generateRoot()
  const authorization = await createAuthorization(
    raw,
    owner.id,
    vaultId,
    setupId,
  )
  return {
    owner,
    raw,
    setup: {
      vaultId,
      setupId,
      primaryWrapper,
      recoveryWrapper,
      authorizationVersion: 1 as const,
      authorization,
    },
  }
}
function write(vaultId: string, noteId: string) {
  const envelope = () => ({
    salt: bytes(32),
    iv: bytes(12),
    ciphertext: bytes(32),
  })
  return {
    mode: 'encrypted',
    operation: 'create',
    expectedRevision: null,
    mutationId: randomUUID(),
    theme: null,
    payload: {
      version: 1,
      algorithm: 'AES-256-GCM',
      vaultId,
      noteId,
      contentId: randomUUID(),
      title: envelope(),
      body: envelope(),
    },
  }
}

test('header pages use a creation-time tuple cursor that survives anchor deletion', async () => {
  const f = await fixture()
  const enrollment = process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
  const creation = process.env.NOTE_ENCRYPTION_CREATION_ENABLED
  try {
    process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
    process.env.NOTE_ENCRYPTION_CREATION_ENABLED = 'true'
    assert.equal((await repo.setup(f.owner.id, f.setup)).status, 'success')
    const ids = [randomUUID(), randomUUID(), randomUUID()]
    const createdAt = [
      '2026-01-01T00:00:00.000000Z',
      '2026-01-02T00:00:00.000000Z',
      '2026-01-03T00:00:00.000000Z',
    ]
    for (const [index, noteId] of ids.entries()) {
      assert.equal(
        (await repo.write(f.owner.id, noteId, write(f.setup.vaultId, noteId)))
          .status,
        'success',
      )
      await db
        .update(notesTable)
        .set({createdAt: new Date(createdAt[index])})
        .where(eq(notesTable.id, noteId))
    }
    const first = await repo.headers(f.owner.id, null)
    assert.deepEqual(
      first.map((row) => row.id),
      [ids[2], ids[1], ids[0]],
    )
    const cursor = encryptedHeaderCursor(first[0].createdOrder, first[0].id)
    assert.deepEqual(parseEncryptedHeaderCursor(cursor), {
      createdAt: first[0].createdOrder,
      id: first[0].id,
    })
    assert.equal(parseEncryptedHeaderCursor(ids[0]), null)
    // The cursor carries the boundary values, not a live anchor row.
    await db.delete(notesTable).where(eq(notesTable.id, ids[2]))
    assert.deepEqual(
      (await repo.headers(f.owner.id, cursor)).map((row) => row.id),
      [ids[1], ids[0]],
    )
    assert.deepEqual(await repo.headers(f.owner.id, ids[0]), [])
    // Calendar-invalid dates are rejected at cursor parse time.
    for (const invalidDate of [
      '2026-02-30T00:00:00.000000Z',
      '2026-13-01T00:00:00.000000Z',
      '0000-01-01T00:00:00.000000Z',
      '2025-02-29T00:00:00.000000Z',
    ])
      assert.equal(parseEncryptedHeaderCursor(`${invalidDate}|${ids[0]}`), null)
    assert.deepEqual(
      parseEncryptedHeaderCursor(`2024-02-29T23:59:59.123456Z|${ids[0]}`),
      {createdAt: '2024-02-29T23:59:59.123456Z', id: ids[0]},
    )

    // 51-row boundary with an identical createdAt tie-break (id desc) across page 1/2.
    const pager = await fixture()
    assert.equal(await repo.hasVault(pager.owner.id), false)
    assert.equal(
      (await repo.setup(pager.owner.id, pager.setup)).status,
      'success',
    )
    assert.equal(await repo.hasVault(pager.owner.id), true)
    const tiedIds = [randomUUID(), randomUUID(), randomUUID()].sort()
    const newerIds = Array.from({length: 48}, () => randomUUID())
    for (const [index, noteId] of newerIds.entries()) {
      assert.equal(
        (
          await repo.write(
            pager.owner.id,
            noteId,
            write(pager.setup.vaultId, noteId),
          )
        ).status,
        'success',
      )
      await db
        .update(notesTable)
        .set({createdAt: new Date(Date.UTC(2026, 5, 2, 0, 0, index))})
        .where(eq(notesTable.id, noteId))
    }
    for (const noteId of tiedIds) {
      assert.equal(
        (
          await repo.write(
            pager.owner.id,
            noteId,
            write(pager.setup.vaultId, noteId),
          )
        ).status,
        'success',
      )
      await db
        .update(notesTable)
        .set({createdAt: new Date('2026-06-01T12:00:00.123456Z')})
        .where(eq(notesTable.id, noteId))
    }
    const page1 = await repo.headers(pager.owner.id, null)
    assert.equal(page1.length, 51)
    const boundaryCursor = encryptedHeaderCursor(
      page1[49].createdOrder,
      page1[49].id,
    )
    assert.equal(page1[48].id, tiedIds[2])
    assert.equal(page1[49].id, tiedIds[1])
    const page2 = await repo.headers(pager.owner.id, boundaryCursor)
    assert.deepEqual(
      page2.map((row) => row.id),
      [tiedIds[0]],
    )
  } finally {
    if (enrollment === undefined)
      delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
    else process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = enrollment
    if (creation === undefined)
      delete process.env.NOTE_ENCRYPTION_CREATION_ENABLED
    else process.env.NOTE_ENCRYPTION_CREATION_ENABLED = creation
  }
})

test('signed replacement receipts preserve historical results, immutable state, and closed-rollout recovery', async () => {
  const f = await fixture()
  process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
  assert.equal((await repo.setup(f.owner.id, f.setup)).status, 'success')
  const initial = await repo.getVault(f.owner.id)
  assert.ok(initial)
  const signer = await openAuthorizationSigner(
    f.raw,
    f.owner.id,
    f.setup.vaultId,
    f.setup.setupId,
    f.setup.authorization,
  )
  const sign = (revision: string, operationId: string = randomUUID()) =>
    signReplacement(signer, {
      ownerId: f.owner.id,
      vaultId: f.setup.vaultId,
      verifierId: f.setup.authorization.verifierId,
      expectedRevision: revision,
      operationId,
      primaryWrapper: vaultWrapperSchema.parse({
        ...f.setup.primaryWrapper,
        wrapperId: randomUUID(),
      }),
    })
  delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
  delete process.env.NOTE_ENCRYPTION_CREATION_ENABLED
  const a = await sign(initial.revision)
  assert.equal(
    (await repo.replacePrimary(f.owner.id, {...a, signature: bytes(64)}))
      .status,
    'invalid_input',
  )
  assert.equal(
    (await repo.replacePrimary(randomUUID(), a)).status,
    'invalid_input',
  )
  assert.equal(
    (await repo.replacePrimary(f.owner.id, {...a, extra: true})).status,
    'invalid_input',
  )
  assert.deepEqual(await repo.getVault(f.owner.id), initial)
  const acceptedA = await repo.replacePrimary(f.owner.id, a)
  assert.equal(acceptedA.status, 'success')
  const afterA = await repo.getVault(f.owner.id)
  assert.ok(afterA)
  assert.notEqual(afterA.revision, initial.revision)
  assert.equal(
    (await repo.replacePrimary(f.owner.id, await sign(initial.revision)))
      .status,
    'conflict',
  )
  const b = await sign(afterA.revision)
  assert.equal((await repo.replacePrimary(f.owner.id, b)).status, 'success')
  const afterB = await repo.getVault(f.owner.id)
  assert.ok(afterB)
  const retry = await repo.replacePrimary(f.owner.id, a)
  assert.equal(retry.status, 'success')
  if (!('receipt' in retry) || !retry.receipt || !('vault' in retry))
    throw Error('missing receipt')
  assert.equal(retry.receipt.appliedRevision, afterA.revision)
  assert.equal(retry.vault.revision, afterB.revision)
  assert.equal('alreadyApplied' in retry && retry.alreadyApplied, true)
  assert.equal(
    (
      await repo.replacePrimary(
        f.owner.id,
        await sign(afterB.revision, a.operationId),
      )
    ).status,
    'conflict',
  )
  assert.deepEqual(await repo.getVault(f.owner.id), afterB)
  for (const field of [
    'recoveryWrapper',
    'authorization',
    'authorizationVersion',
    'setupId',
  ] as const)
    assert.deepEqual(afterB[field], initial[field])
  const lookup = await repo.getOperation(f.owner.id, a.operationId)
  assert.ok('receipt' in lookup && lookup.receipt)
  assert.equal(
    (
      await repo.setup(f.owner.id, {
        ...f.setup,
        authorization: {...f.setup.authorization, signerId: randomUUID()},
      })
    ).status,
    'conflict',
  )
  const {
    authorization: _auth,
    authorizationVersion: _version,
    ...oldSetup
  } = f.setup
  assert.equal((await repo.setup(f.owner.id, oldSetup)).status, 'conflict')
  for (const patch of [
    {authorizationVersion: 0, authorization: null},
    {authorization: {...f.setup.authorization, signerId: randomUUID()}},
    {recoveryWrapper: {...f.setup.recoveryWrapper, wrapperId: randomUUID()}},
    {setupId: randomUUID()},
  ])
    await assert.rejects(
      db
        .update(noteVaultsTable)
        .set(patch)
        .where(eq(noteVaultsTable.id, f.setup.vaultId)),
    )
  await createAccountRepository(db).deleteAccount(f.owner.id)
  assert.deepEqual(
    await db
      .select()
      .from(noteVaultOperationReceiptsTable)
      .where(eq(noteVaultOperationReceiptsTable.vaultId, f.setup.vaultId)),
    [],
  )
})

test('legacy setup cannot enroll or bootstrap authorization; exact old retries and notes remain available', async () => {
  const f = await fixture()
  const {
    authorization: _auth,
    authorizationVersion: _version,
    ...oldSetup
  } = f.setup
  process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
  assert.equal(
    (await repo.setup(f.owner.id, oldSetup)).status,
    'reload_required',
  )
  await db.insert(noteVaultsTable).values({
    id: f.setup.vaultId,
    ownerId: f.owner.id,
    setupId: f.setup.setupId,
    lastOperationId: f.setup.setupId,
    primaryWrapper: f.setup.primaryWrapper,
    recoveryWrapper: f.setup.recoveryWrapper,
  })
  const legacy = await repo.getVault(f.owner.id)
  assert.ok(legacy)
  assert.equal((await repo.setup(f.owner.id, oldSetup)).status, 'success')
  assert.equal((await repo.setup(f.owner.id, f.setup)).status, 'conflict')
  const signer = await openAuthorizationSigner(
    f.raw,
    f.owner.id,
    f.setup.vaultId,
    f.setup.setupId,
    f.setup.authorization,
  )
  const request = await signReplacement(signer, {
    ownerId: f.owner.id,
    vaultId: f.setup.vaultId,
    verifierId: f.setup.authorization.verifierId,
    expectedRevision: legacy.revision,
    operationId: randomUUID(),
    primaryWrapper: vaultWrapperSchema.parse(f.setup.primaryWrapper),
  })
  assert.equal(
    (await repo.replacePrimary(f.owner.id, request)).status,
    'disabled',
  )
  const noteId = randomUUID()
  process.env.NOTE_ENCRYPTION_CREATION_ENABLED = 'true'
  assert.equal(
    (await repo.write(f.owner.id, noteId, write(f.setup.vaultId, noteId)))
      .status,
    'success',
  )
  assert.ok(await repo.getNote(f.owner.id, noteId))
  assert.deepEqual(await repo.getVault(f.owner.id), legacy)
})
test('disabled enrollment, concurrent setup, exact lost acknowledgement with replacement unavailable', async () => {
  const f = await fixture()
  delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
  assert.equal((await repo.setup(f.owner.id, f.setup)).status, 'disabled')
  process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
  const losing = {...f.setup, setupId: randomUUID()}
  const results = await Promise.all([
    repo.setup(f.owner.id, f.setup),
    repo.setup(f.owner.id, losing),
  ])
  assert.deepEqual(results.map((r) => r.status).sort(), ['conflict', 'success'])
  const vault = await repo.getVault(f.owner.id)
  assert.ok(vault)
  delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
  const winner = vault.setupId === f.setup.setupId ? f.setup : losing
  const loser = vault.setupId === f.setup.setupId ? losing : f.setup
  assert.equal((await repo.setup(f.owner.id, winner)).status, 'success')
  assert.equal('replacePrimary' in repo, true)
  assert.deepEqual(await repo.getVault(f.owner.id), vault)

  // Exercise the 23505 fallback handler directly with idempotency, conflict and missing-vault cases.
  const raceRepo = verifiedRepository(
    new Proxy(db, {
      get(target, prop) {
        if (prop === 'transaction')
          return async () => {
            throw Object.assign(new Error('unique violation'), {code: '23505'})
          }
        return Reflect.get(target, prop)
      },
    }),
  )
  assert.equal((await raceRepo.setup(f.owner.id, winner)).status, 'success')
  assert.equal((await raceRepo.setup(f.owner.id, loser)).status, 'conflict')
  const emptyOwner = await fixture()
  await assert.rejects(raceRepo.setup(emptyOwner.owner.id, emptyOwner.setup), {
    code: '23505',
  })

  // A cross-account vaultId primary-key collision must return invalid_input instead of 503.
  const collidingOwner = await fixture(f.setup.vaultId)
  process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
  try {
    assert.deepEqual(
      await repo.setup(collidingOwner.owner.id, collidingOwner.setup),
      {status: 'invalid_input'},
    )
  } finally {
    delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
  }
})

test('persistPasskeyCredential verifies owner and publicKey on conflict', async () => {
  const f = await fixture()
  const other = await fixture()
  const credentialId = `cred-${randomUUID()}`
  const base = {
    credentialId,
    ownerId: f.owner.id,
    vaultId: f.setup.vaultId,
    rpId: 'localhost',
    publicKey: 'pub-key-1',
    counter: 0,
    transports: ['internal'],
  }
  assert.deepEqual(await persistPasskeyCredential(db, base), {
    status: 'success',
    credentialId,
  })
  assert.deepEqual(await persistPasskeyCredential(db, base), {
    status: 'success',
    credentialId,
  })
  assert.deepEqual(
    await persistPasskeyCredential(db, {...base, publicKey: 'pub-key-2'}),
    {status: 'unavailable'},
  )
  assert.deepEqual(
    await persistPasskeyCredential(db, {...base, ownerId: other.owner.id}),
    {status: 'unavailable'},
  )
})

test('passkeyCeremony validates trusted AUTH_URL origin and fails closed when malformed', async () => {
  const f = await fixture()
  const prevAuthUrl = process.env.AUTH_URL
  const prevEnrollment = process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
  try {
    process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
    process.env.AUTH_URL = 'https://notes.example/callback'
    const proxyAccepted = await passkeyCeremony(
      f.owner.id,
      'https://notes.example',
      {operation: 'register-options', vaultId: f.setup.vaultId},
      db,
      Date.now(),
    )
    assert.equal(proxyAccepted.status, 'success')
    assert.equal(
      (proxyAccepted as {options?: {rp?: {id?: string}}}).options?.rp?.id,
      'notes.example',
    )
    assert.deepEqual(
      await passkeyCeremony(
        f.owner.id,
        'http://127.0.0.1:3000',
        {operation: 'register-options', vaultId: f.setup.vaultId},
        db,
        Date.now(),
      ),
      {status: 'unavailable'},
    )
    process.env.AUTH_URL = 'not-a-url'
    assert.deepEqual(
      await passkeyCeremony(
        f.owner.id,
        'https://notes.example',
        {operation: 'register-options', vaultId: f.setup.vaultId},
        db,
        Date.now(),
      ),
      {status: 'unavailable'},
    )
    process.env.AUTH_URL = 'file:///etc/passwd'
    assert.deepEqual(
      await passkeyCeremony(
        f.owner.id,
        'null',
        {operation: 'register-options', vaultId: f.setup.vaultId},
        db,
        Date.now(),
      ),
      {status: 'unavailable'},
    )

    // Assertion options must preserve stored valid transports and omit unknown values.
    process.env.AUTH_URL = 'https://notes.example'
    const transportCredId = `cred-transports-${randomUUID()}`
    await persistPasskeyCredential(db, {
      credentialId: transportCredId,
      ownerId: f.owner.id,
      vaultId: f.setup.vaultId,
      rpId: 'notes.example',
      publicKey: 'pub-key-transports',
      counter: 0,
      transports: ['hybrid', 'internal', 'not-a-transport'],
    })
    const assertionOpts = await passkeyCeremony(
      f.owner.id,
      'https://notes.example',
      {
        operation: 'assertion-options',
        vaultId: f.setup.vaultId,
        credentialId: transportCredId,
      },
      db,
    )
    assert.equal(assertionOpts.status, 'success')
    assert.deepEqual(
      (
        assertionOpts as {
          options?: {allowCredentials?: {id: string; transports?: string[]}[]}
        }
      ).options?.allowCredentials,
      [
        {
          id: transportCredId,
          type: 'public-key',
          transports: ['hybrid', 'internal'],
        },
      ],
    )
  } finally {
    if (prevAuthUrl === undefined) delete process.env.AUTH_URL
    else process.env.AUTH_URL = prevAuthUrl
    if (prevEnrollment === undefined)
      delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
    else process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = prevEnrollment
  }
})

/** A minimal ES256 authenticator: enough for a real assertion verification. */
function testAuthenticator(origin: string) {
  const {privateKey, publicKey} = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
  })
  const jwk = publicKey.export({format: 'jwk'})
  const credentialId = bytes(32)
  const sha256 = (data: string | Uint8Array) =>
    createHash('sha256').update(data).digest()
  return {
    credentialId,
    // COSE_Key {kty: EC2, alg: ES256, crv: P-256, x, y}
    publicKey: encodeBase64url(
      Buffer.concat([
        Buffer.from('a5010203262001215820', 'hex'),
        Buffer.from(jwk.x!, 'base64url'),
        Buffer.from('225820', 'hex'),
        Buffer.from(jwk.y!, 'base64url'),
      ]),
    ),
    assert(challenge: string) {
      const clientData = Buffer.from(
        JSON.stringify({type: 'webauthn.get', challenge, origin}),
      )
      const authenticatorData = Buffer.concat([
        sha256(new URL(origin).hostname),
        Buffer.from([0x05, 0, 0, 0, 1]), // user present and verified, counter 1
      ])
      return {
        id: credentialId,
        rawId: credentialId,
        type: 'public-key',
        response: {
          clientDataJSON: clientData.toString('base64url'),
          authenticatorData: authenticatorData.toString('base64url'),
          signature: sign(
            'sha256',
            Buffer.concat([authenticatorData, sha256(clientData)]),
            privateKey,
          ).toString('base64url'),
        },
        clientExtensionResults: {},
      }
    },
  }
}

test('cancelled passkey prompts block nothing: the oldest challenge is evicted', async () => {
  const f = await fixture()
  const other = await fixture()
  const origin = 'https://notes.example'
  const prevAuthUrl = process.env.AUTH_URL
  const prevEnrollment = process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
  try {
    process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
    process.env.AUTH_URL = origin
    const enroll = async (target: typeof f) => {
      const authenticator = testAuthenticator(origin)
      await persistPasskeyCredential(db, {
        credentialId: authenticator.credentialId,
        ownerId: target.owner.id,
        vaultId: target.setup.vaultId,
        rpId: 'notes.example',
        publicKey: authenticator.publicKey,
        counter: 0,
        transports: ['internal'],
      })
      return authenticator
    }
    const mine = await enroll(f)
    const theirs = await enroll(other)
    const request = async (target: typeof f, credentialId: string) => {
      const result = (await passkeyCeremony(
        target.owner.id,
        origin,
        {
          operation: 'assertion-options',
          vaultId: target.setup.vaultId,
          credentialId,
        },
        db,
      )) as {
        status: string
        ceremonyId: string
        options: {challenge: string}
      }
      assert.equal(result.status, 'success')
      return result
    }
    const verify = (ceremony: Awaited<ReturnType<typeof request>>) =>
      passkeyCeremony(
        f.owner.id,
        origin,
        {
          operation: 'assertion-verify',
          ceremonyId: ceremony.ceremonyId,
          response: mine.assert(ceremony.options.challenge),
        },
        db,
      )
    const outstanding = async (ownerId: string) =>
      (
        await db
          .select({id: notePasskeyChallengesTable.id})
          .from(notePasskeyChallengesTable)
          .where(eq(notePasskeyChallengesTable.ownerId, ownerId))
      ).map((row) => row.id)

    const unrelated: string[] = []
    for (let i = 0; i < 8; i++)
      unrelated.push((await request(other, theirs.credentialId)).ceremonyId)
    const ceremonies = []
    for (let i = 0; i < 8; i++)
      ceremonies.push(await request(f, mine.credentialId))
    ceremonies.push(await request(f, mine.credentialId))

    assert.deepEqual(
      (await outstanding(f.owner.id)).sort(),
      ceremonies
        .slice(1)
        .map((c) => c.ceremonyId)
        .sort(),
    )
    assert.deepEqual(
      (await outstanding(other.owner.id)).sort(),
      [...unrelated].sort(),
    )
    assert.deepEqual(await verify(ceremonies[0]), {status: 'invalid_input'})
    assert.deepEqual(await verify(ceremonies[1]), {
      status: 'success',
      credentialId: mine.credentialId,
    })

    const register = () =>
      passkeyCeremony(
        f.owner.id,
        origin,
        {operation: 'register-options', vaultId: f.setup.vaultId},
        db,
        Date.now(),
      )
    // Registration challenges keep their own newest eight, regardless of how
    // many provisional credentials exist.
    const registrations: string[] = []
    for (let i = 0; i < 9; i++) {
      const result = (await register()) as {status: string; ceremonyId: string}
      assert.equal(result.status, 'success')
      registrations.push(result.ceremonyId)
    }
    const after = await outstanding(f.owner.id)
    assert.deepEqual(
      after.filter((id) => registrations.includes(id)).sort(),
      registrations.slice(-8).sort(),
    )
    // Assertion challenges are counted on their own.
    assert.equal(after.length, 15)

    // Provisional credentials never refuse a new registration.
    for (let i = 0; i < 7; i++) await enroll(f)
    assert.equal((await register()).status, 'success')

    // A dropped credential is named, so the client can register another.
    await db
      .update(notePasskeysTable)
      .set({provisionalExpiresAt: sql`now() - interval '1 minute'`})
      .where(eq(notePasskeysTable.credentialId, mine.credentialId))
    assert.deepEqual(
      await passkeyCeremony(
        f.owner.id,
        origin,
        {
          operation: 'assertion-options',
          vaultId: f.setup.vaultId,
          credentialId: mine.credentialId,
        },
        db,
      ),
      {status: 'passkey_unavailable'},
    )
  } finally {
    if (prevAuthUrl === undefined) delete process.env.AUTH_URL
    else process.env.AUTH_URL = prevAuthUrl
    if (prevEnrollment === undefined)
      delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
    else process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = prevEnrollment
  }
})
test('storing provisional passkeys keeps the newest eight per owner and never removes confirmed ones', async () => {
  const f = await fixture()
  const other = await fixture()
  const add = (
    target: typeof f,
    credentialId: string,
    publicKey = `pub-${credentialId}`,
  ) =>
    persistPasskeyCredential(db, {
      credentialId,
      ownerId: target.owner.id,
      vaultId: target.setup.vaultId,
      rpId: 'localhost',
      publicKey,
      counter: 0,
      transports: ['internal'],
    })
  const ids = Array.from({length: 8}, () => `evict-${randomUUID()}`)
  for (const credentialId of ids)
    assert.equal((await add(f, credentialId)).status, 'success')
  const base = Date.now()
  for (const [index, credentialId] of ids.entries())
    await db
      .update(notePasskeysTable)
      .set({provisionalExpiresAt: new Date(base + index * 60_000)})
      .where(eq(notePasskeysTable.credentialId, credentialId))
  // The oldest credential is in use (confirmed), so it must never be evicted.
  const inUse = ids[0]!
  await db
    .update(notePasskeysTable)
    .set({provisionalExpiresAt: null, verifiedAt: new Date()})
    .where(eq(notePasskeysTable.credentialId, inUse))
  // Another owner's oldest provisional credential is outside this scope.
  const otherId = `evict-other-${randomUUID()}`
  assert.equal((await add(other, otherId)).status, 'success')
  await db
    .update(notePasskeysTable)
    .set({provisionalExpiresAt: new Date(base - 60_000)})
    .where(eq(notePasskeysTable.credentialId, otherId))

  const newer = [`evict-new-${randomUUID()}`, `evict-new-${randomUUID()}`]
  for (const credentialId of newer)
    assert.equal((await add(f, credentialId)).status, 'success')
  const remaining = (
    await db
      .select({credentialId: notePasskeysTable.credentialId})
      .from(notePasskeysTable)
      .where(eq(notePasskeysTable.ownerId, f.owner.id))
  ).map((row) => row.credentialId)
  assert.equal(remaining.length, 9)
  assert.equal(remaining.includes(ids[1]!), false)
  assert.equal(remaining.includes(inUse), true)
  for (const credentialId of [...ids.slice(2), ...newer])
    assert.equal(remaining.includes(credentialId), true)
  const otherRows = await db
    .select({credentialId: notePasskeysTable.credentialId})
    .from(notePasskeysTable)
    .where(eq(notePasskeysTable.ownerId, other.owner.id))
  assert.equal(
    otherRows.some((row) => row.credentialId === otherId),
    true,
  )
})

test('provisional credentials never reduce open challenge limits', async () => {
  const f = await fixture()
  const other = await fixture()
  const origin = 'https://notes.example'
  const prevAuthUrl = process.env.AUTH_URL
  const prevEnrollment = process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
  try {
    process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
    process.env.AUTH_URL = origin
    const credentials = Array.from(
      {length: 8},
      (_, index) => `challenge-${index}-${randomUUID()}`,
    )
    for (const credentialId of credentials)
      assert.equal(
        (
          await persistPasskeyCredential(db, {
            credentialId,
            ownerId: f.owner.id,
            vaultId: f.setup.vaultId,
            rpId: 'notes.example',
            publicKey: `pub-${credentialId}`,
            counter: 0,
            transports: ['internal'],
          })
        ).status,
        'success',
      )
    const otherCredential = `challenge-other-${randomUUID()}`
    await persistPasskeyCredential(db, {
      credentialId: otherCredential,
      ownerId: other.owner.id,
      vaultId: other.setup.vaultId,
      rpId: 'notes.example',
      publicKey: `pub-${otherCredential}`,
      counter: 0,
      transports: ['internal'],
    })
    const assertion = (await passkeyCeremony(
      f.owner.id,
      origin,
      {
        operation: 'assertion-options',
        vaultId: f.setup.vaultId,
        credentialId: credentials[0]!,
      },
      db,
    )) as {status: string; ceremonyId: string}
    assert.equal(assertion.status, 'success')
    const otherAssertion = (await passkeyCeremony(
      other.owner.id,
      origin,
      {
        operation: 'assertion-options',
        vaultId: other.setup.vaultId,
        credentialId: otherCredential,
      },
      db,
    )) as {status: string; ceremonyId: string}
    assert.equal(otherAssertion.status, 'success')
    const register = () =>
      passkeyCeremony(
        f.owner.id,
        origin,
        {operation: 'register-options', vaultId: f.setup.vaultId},
        db,
        Date.now(),
      )
    const registrations: string[] = []
    for (let i = 0; i < 8; i++) {
      const result = (await register()) as {status: string; ceremonyId: string}
      assert.equal(result.status, 'success')
      registrations.push(result.ceremonyId)
    }
    const challenges = async (ownerId: string) =>
      db
        .select({
          id: notePasskeyChallengesTable.id,
          kind: notePasskeyChallengesTable.kind,
        })
        .from(notePasskeyChallengesTable)
        .where(eq(notePasskeyChallengesTable.ownerId, ownerId))
    const listed = await challenges(f.owner.id)
    assert.equal(
      listed.filter((row) => row.kind === 'assertion-options').length,
      1,
    )
    assert.equal(
      listed.some((row) => row.id === assertion.ceremonyId),
      true,
    )
    assert.deepEqual(
      listed
        .filter((row) => row.kind === 'register-options')
        .map((row) => row.id)
        .sort(),
      [...registrations].sort(),
    )
    const ninth = (await register()) as {status: string; ceremonyId: string}
    assert.equal(ninth.status, 'success')
    const replaced = await challenges(f.owner.id)
    assert.deepEqual(
      replaced
        .filter((row) => row.kind === 'register-options')
        .map((row) => row.id)
        .sort(),
      [...registrations.slice(1), ninth.ceremonyId].sort(),
    )
    assert.equal(
      replaced.some((row) => row.id === assertion.ceremonyId),
      true,
    )
    const otherList = await challenges(other.owner.id)
    assert.equal(
      otherList.some((row) => row.id === otherAssertion.ceremonyId),
      true,
    )
  } finally {
    if (prevAuthUrl === undefined) delete process.env.AUTH_URL
    else process.env.AUTH_URL = prevAuthUrl
    if (prevEnrollment === undefined)
      delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
    else process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = prevEnrollment
  }
})

test('an evicted provisional credential makes setup and replacement unavailable', async () => {
  const setupFixture = await fixture()
  const replacementFixture = await fixture()
  const origin = 'https://notes.example'
  const prevAuthUrl = process.env.AUTH_URL
  const prevEnrollment = process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
  try {
    process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
    process.env.AUTH_URL = origin
    const persist = (target: typeof setupFixture, credentialId: string) =>
      persistPasskeyCredential(db, {
        credentialId,
        ownerId: target.owner.id,
        vaultId: target.setup.vaultId,
        rpId: 'notes.example',
        publicKey: `pub-${credentialId}`,
        counter: 0,
        transports: ['internal'],
      })
    const evict = async (target: typeof setupFixture, credentialId: string) => {
      await persist(target, credentialId)
      await db
        .update(notePasskeysTable)
        .set({provisionalExpiresAt: new Date(Date.now() - 60_000)})
        .where(eq(notePasskeysTable.credentialId, credentialId))
      for (let i = 0; i < 8; i++)
        await persist(target, `newer-${i}-${randomUUID()}`)
    }
    const setupCredential = bytes(32)
    await evict(setupFixture, setupCredential)
    const passkeySetup = {
      ...setupFixture.setup,
      primaryWrapper: {
        ...setupFixture.setup.primaryWrapper,
        wrapperId: randomUUID(),
        purpose: 'passkey' as const,
        profileId: 'webauthn-prf-hkdf-sha256' as const,
        passkeyBinding: ['notes.example', setupCredential, bytes(32)] as [
          string,
          string,
          string,
        ],
        salt: null,
      },
    }
    assert.deepEqual(await repo.setup(setupFixture.owner.id, passkeySetup), {
      status: 'passkey_unavailable',
    })
    assert.equal(await repo.getVault(setupFixture.owner.id), null)
    assert.deepEqual(
      await passkeyCeremony(
        setupFixture.owner.id,
        origin,
        {
          operation: 'assertion-options',
          vaultId: setupFixture.setup.vaultId,
          credentialId: setupCredential,
        },
        db,
      ),
      {status: 'passkey_unavailable'},
    )

    assert.equal(
      (await repo.setup(replacementFixture.owner.id, replacementFixture.setup))
        .status,
      'success',
    )
    const vault = await repo.getVault(replacementFixture.owner.id)
    assert.ok(vault)
    const signer = await openAuthorizationSigner(
      replacementFixture.raw,
      replacementFixture.owner.id,
      replacementFixture.setup.vaultId,
      replacementFixture.setup.setupId,
      replacementFixture.setup.authorization,
    )
    const replacementCredential = bytes(32)
    await evict(replacementFixture, replacementCredential)
    const request = await signReplacement(signer, {
      ownerId: replacementFixture.owner.id,
      vaultId: replacementFixture.setup.vaultId,
      verifierId: replacementFixture.setup.authorization.verifierId,
      expectedRevision: vault.revision,
      operationId: randomUUID(),
      primaryWrapper: vaultWrapperSchema.parse({
        ...replacementFixture.setup.primaryWrapper,
        wrapperId: randomUUID(),
        purpose: 'passkey',
        profileId: 'webauthn-prf-hkdf-sha256',
        passkeyBinding: ['notes.example', replacementCredential, bytes(32)],
        salt: null,
      }),
    })
    assert.deepEqual(
      await repo.replacePrimary(replacementFixture.owner.id, request),
      {status: 'passkey_unavailable'},
    )
    assert.deepEqual(await repo.getVault(replacementFixture.owner.id), vault)
  } finally {
    if (prevAuthUrl === undefined) delete process.env.AUTH_URL
    else process.env.AUTH_URL = prevAuthUrl
    if (prevEnrollment === undefined)
      delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
    else process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = prevEnrollment
  }
})

test('assertion verification names a credential dropped after its options', async () => {
  const f = await fixture()
  const origin = 'https://notes.example'
  const prevAuthUrl = process.env.AUTH_URL
  const prevEnrollment = process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
  try {
    process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
    process.env.AUTH_URL = origin
    const authenticator = testAuthenticator(origin)
    await persistPasskeyCredential(db, {
      credentialId: authenticator.credentialId,
      ownerId: f.owner.id,
      vaultId: f.setup.vaultId,
      rpId: 'notes.example',
      publicKey: authenticator.publicKey,
      counter: 0,
      transports: ['internal'],
    })
    const options = (await passkeyCeremony(
      f.owner.id,
      origin,
      {
        operation: 'assertion-options',
        vaultId: f.setup.vaultId,
        credentialId: authenticator.credentialId,
      },
      db,
    )) as {status: string; ceremonyId: string; options: {challenge: string}}
    assert.equal(options.status, 'success')
    await db
      .delete(notePasskeysTable)
      .where(eq(notePasskeysTable.credentialId, authenticator.credentialId))
    assert.deepEqual(
      await passkeyCeremony(
        f.owner.id,
        origin,
        {
          operation: 'assertion-verify',
          ceremonyId: options.ceremonyId,
          response: authenticator.assert(options.options.challenge),
        },
        db,
      ),
      {status: 'passkey_unavailable'},
    )
  } finally {
    if (prevAuthUrl === undefined) delete process.env.AUTH_URL
    else process.env.AUTH_URL = prevAuthUrl
    if (prevEnrollment === undefined)
      delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
    else process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = prevEnrollment
  }
})

test('closed enrollment preserves primary and recovery access to saved notes', async () => {
  const f = await fixture(),
    raw = generateRoot(),
    recoverySecret = generateRoot(),
    phrase = 'synthetic test passphrase'
  const enrollment = process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED,
    creation = process.env.NOTE_ENCRYPTION_CREATION_ENABLED
  let primaryOpened: Uint8Array | undefined, recovered: Uint8Array | undefined
  try {
    process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
    process.env.NOTE_ENCRYPTION_CREATION_ENABLED = 'true'
    const primaryWrapper = await wrapRoot(
      raw,
      {
        ...vaultWrapperSchema.parse(f.setup.primaryWrapper),
        salt: generatePassphraseSalt(),
      },
      phrase,
    )
    const recoveryWrapper = await wrapRoot(
      raw,
      vaultWrapperSchema.parse(f.setup.recoveryWrapper),
      recoverySecret,
    )
    const authorization = await createAuthorization(
      raw,
      f.owner.id,
      f.setup.vaultId,
      f.setup.setupId,
    )
    const setup = {...f.setup, primaryWrapper, recoveryWrapper, authorization}
    assert.equal((await repo.setup(f.owner.id, setup)).status, 'success')
    const before = await repo.getVault(f.owner.id)
    assert.ok(before)
    const noteId = randomUUID(),
      identity = {vaultId: f.setup.vaultId, noteId},
      content = {title: 'Saved encrypted title', content: '<p>Saved body</p>'},
      payload = await sealNote(
        await importRoot(raw),
        f.owner.id,
        {...identity, contentId: randomUUID()},
        content,
      )
    assert.equal(
      (
        await repo.write(f.owner.id, noteId, {
          ...write(f.setup.vaultId, noteId),
          payload,
        })
      ).status,
      'success',
    )
    delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
    delete process.env.NOTE_ENCRYPTION_CREATION_ENABLED
    assert.equal('replacePrimary' in repo, true)
    assert.equal((await repo.setup(f.owner.id, setup)).status, 'success')
    assert.equal(
      (
        await repo.setup(f.owner.id, {
          ...setup,
          setupId: randomUUID(),
        })
      ).status,
      'conflict',
    )
    assert.deepEqual(await repo.getVault(f.owner.id), before)
    primaryOpened = await unwrapRoot(primaryWrapper, phrase)
    recovered = await unwrapRoot(recoveryWrapper, recoverySecret)
    const note = await repo.getNote(f.owner.id, noteId)
    assert.ok(note)
    const savedPayload = encryptedNotePayloadSchema.parse(note.encryptedPayload)
    for (const opened of [primaryOpened, recovered]) {
      assert.deepEqual(
        await openNote(
          await importRoot(opened),
          f.owner.id,
          savedPayload,
          identity,
        ),
        content,
      )
    }
    assert.equal(
      (
        await repo.write(f.owner.id, noteId, {
          mode: 'encrypted',
          operation: 'save',
          mutationId: randomUUID(),
          expectedRevision: note.revision,
          payload,
          theme: null,
        })
      ).status,
      'success',
    )
    assert.deepEqual(await repo.getVault(f.owner.id), before)
    const recoveredSigner = await openAuthorizationSigner(
      recovered,
      f.owner.id,
      setup.vaultId,
      setup.setupId,
      authorization,
    )
    const replacementPhrase = 'synthetic replacement phrase'
    const replacement = await wrapRoot(
      recovered,
      {
        ...primaryWrapper,
        wrapperId: randomUUID(),
        salt: generatePassphraseSalt(),
      },
      replacementPhrase,
    )
    const intent = await signReplacement(recoveredSigner, {
      ownerId: f.owner.id,
      vaultId: setup.vaultId,
      verifierId: authorization.verifierId,
      expectedRevision: before.revision,
      operationId: randomUUID(),
      primaryWrapper: replacement,
    })
    assert.equal(
      (await repo.replacePrimary(f.owner.id, intent)).status,
      'success',
    )
    const after = await repo.getVault(f.owner.id)
    assert.ok(after)
    assert.deepEqual(after.recoveryWrapper, before.recoveryWrapper)
    assert.deepEqual(after.authorization, before.authorization)
    const newlyOpened = await unwrapRoot(
      vaultWrapperSchema.parse(after.primaryWrapper),
      replacementPhrase,
    )
    try {
      assert.deepEqual(
        await openNote(
          await importRoot(newlyOpened),
          f.owner.id,
          savedPayload,
          identity,
        ),
        content,
      )
    } finally {
      newlyOpened.fill(0)
    }
  } finally {
    raw.fill(0)
    recoverySecret.fill(0)
    primaryOpened?.fill(0)
    recovered?.fill(0)
    if (enrollment === undefined)
      delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
    else process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = enrollment
    if (creation === undefined)
      delete process.env.NOTE_ENCRYPTION_CREATION_ENABLED
    else process.env.NOTE_ENCRYPTION_CREATION_ENABLED = creation
  }
})

test('ciphertext create/save retries, owner and mode fences, tombstones, header-only list and account cleanup', async () => {
  const f = await fixture(),
    other = await fixture()
  process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
  await repo.setup(f.owner.id, f.setup)
  const noteId = randomUUID(),
    request = write(f.setup.vaultId, noteId)
  delete process.env.NOTE_ENCRYPTION_CREATION_ENABLED
  assert.equal(
    (await repo.write(f.owner.id, noteId, request)).status,
    'disabled',
  )
  process.env.NOTE_ENCRYPTION_CREATION_ENABLED = 'true'
  const created = await repo.write(f.owner.id, noteId, request)
  assert.equal(created.status, 'success')
  const current = await repo.getNote(f.owner.id, noteId)
  assert.ok(current)
  assert.equal(current.title, null)
  assert.equal(current.content, null)
  delete process.env.NOTE_ENCRYPTION_CREATION_ENABLED
  assert.equal(
    (await repo.write(f.owner.id, noteId, request)).status,
    'success',
  )
  assert.equal(await repo.getNote(other.owner.id, noteId), null)
  assert.equal(
    (await repo.write(other.owner.id, noteId, request)).status,
    'invalid_input',
  )
  const plain = createNoteRepository(db)
  assert.equal(
    (await plain.updateNote(f.owner.id, noteId, {content: 'SENTINEL'})).status,
    'unavailable',
  )
  assert.equal(
    (
      await plain.moveNoteToTrash(f.owner.id, noteId, {
        title: 'SENTINEL',
        content: null,
        theme: null,
      })
    ).status,
    'unavailable',
  )
  // Rollback flags stop enrollment/creation, never existing ciphertext saves.
  delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
  const save = {
    ...request,
    operation: 'save',
    mutationId: randomUUID(),
    expectedRevision: current.revision,
    payload: {...request.payload, contentId: randomUUID()},
  }
  assert.equal((await repo.write(f.owner.id, noteId, save)).status, 'success')
  assert.equal((await repo.write(f.owner.id, noteId, save)).status, 'success')
  assert.equal(
    (await repo.write(f.owner.id, noteId, {...save, mutationId: randomUUID()}))
      .status,
    'conflict',
  )
  const headers = await repo.headers(f.owner.id, null)
  assert.equal(headers.length, 1)
  assert.ok(!JSON.stringify(headers).includes('body'))
  const plainNote = await plain.getNote(f.owner.id, noteId)
  assert.equal(plainNote?.encryptedPayload, null)
  assert.ok(
    !JSON.stringify(plainNote).includes(request.payload.body.ciphertext),
  )
  const trashed = await plain.moveNoteToTrash(f.owner.id, noteId)
  assert.equal(trashed.status, 'success')
  if (trashed.status !== 'success') throw Error('trash failed')
  assert.equal(trashed.note.encryptedPayload, null)
  assert.ok(
    !JSON.stringify(trashed.note).includes(request.payload.body.ciphertext),
  )
  const restored = await plain.restoreNote(
    f.owner.id,
    noteId,
    trashed.note.deadlineToken,
  )
  assert.equal(restored.status, 'success')
  if (restored.status !== 'success') throw Error('restore failed')
  assert.equal(restored.note.encryptedPayload, null)
  const trashedAgain = await plain.moveNoteToTrash(f.owner.id, noteId)
  assert.equal(trashedAgain.status, 'success')
  if (trashedAgain.status !== 'success') throw Error('second trash failed')
  assert.equal(
    (await repo.write(f.owner.id, noteId, save)).status,
    'unavailable',
  )
  assert.equal(
    (await repo.write(f.owner.id, noteId, request)).status,
    'unavailable',
  )
  const trash = await plain.getTrashNotes(f.owner.id)
  assert.equal(trash.length, 1)
  assert.equal(trash[0].encryptedPayload, null)
  assert.ok(!JSON.stringify(trash).includes(request.payload.body.ciphertext))
  const trashSingle = await plain.getTrashNote(f.owner.id, noteId)
  assert.equal(trashSingle?.encryptedPayload, null)
  assert.ok(
    !JSON.stringify(trashSingle).includes(request.payload.body.ciphertext),
  )
  assert.equal((await repo.headers(f.owner.id, null)).length, 0)
  const deleted = await plain.permanentlyDeleteTrashedNote(
    f.owner.id,
    noteId,
    trashedAgain.note.deadlineToken,
  )
  assert.equal(deleted.status, 'success')
  if (deleted.status === 'success')
    assert.equal(deleted.note.encryptedPayload, null)
  process.env.NOTE_ENCRYPTION_CREATION_ENABLED = 'true'
  assert.equal(
    (await repo.write(f.owner.id, noteId, request)).status,
    'unavailable',
  )
  await createAccountRepository(db).deleteAccount(f.owner.id)
  assert.deepEqual(
    await db
      .select()
      .from(noteVaultsTable)
      .where(eq(noteVaultsTable.ownerId, f.owner.id)),
    [],
  )
  assert.deepEqual(
    await db
      .select()
      .from(notesTable)
      .where(eq(notesTable.authorId, f.owner.id)),
    [],
  )
})
test('strict schemas reject plaintext mixed fields and malformed wrappers', async () => {
  const f = await fixture()
  assert.equal(
    (await repo.setup(f.owner.id, {...f.setup, passphrase: 'SENTINEL'})).status,
    'invalid_input',
  )
  assert.equal(
    (
      await repo.setup(f.owner.id, {
        ...f.setup,
        primaryWrapper: {...f.setup.primaryWrapper, salt: bytes(1)},
      })
    ).status,
    'invalid_input',
  )
  const noteId = randomUUID()
  assert.equal(
    (
      await repo.write(f.owner.id, noteId, {
        ...write(f.setup.vaultId, noteId),
        title: 'SENTINEL',
      })
    ).status,
    'invalid_input',
  )
})
test('database independently rejects missing envelopes, mixed plaintext, and swapped identities', async () => {
  const f = await fixture()
  process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
  await repo.setup(f.owner.id, f.setup)
  const noteId = randomUUID()
  const request = write(f.setup.vaultId, noteId)
  const base = {
    id: noteId,
    authorId: f.owner.id,
    isEncrypted: true,
    vaultId: f.setup.vaultId,
    encryptedPayload: request.payload,
  }
  for (const patch of [
    {encryptedPayload: {}},
    {encryptedPayload: {version: 1}},
    {title: 'SENTINEL'},
    {encryptedPayload: {...request.payload, noteId: randomUUID()}},
    {encryptedPayload: {...request.payload, title: {}}},
    {encryptedPayload: {...request.payload, contentId: null}},
  ]) {
    await assert.rejects(db.insert(notesTable).values({...base, ...patch}))
  }
  await db.insert(notesTable).values(base)
})

test('a new vault needs a recent vault setup verification; an accepted setup stays retryable without one', async () => {
  const f = await fixture()
  const unverified = createNoteEncryptionRepository(db)
  const enrollment = process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
  const minute = 60_000
  try {
    process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
    for (const claim of [
      undefined,
      null,
      String(Date.now()),
      Date.now() + minute,
      Date.now() - 15 * minute,
    ])
      assert.deepEqual(
        await unverified.setup(f.owner.id, f.setup, claim),
        {status: 'verification_required'},
        String(claim),
      )
    // Nothing a client puts in the body counts.
    assert.deepEqual(
      await unverified.setup(f.owner.id, {
        ...f.setup,
        vaultSetupVerifiedAt: Date.now(),
      }),
      {status: 'invalid_input'},
    )
    assert.equal(await unverified.getVault(f.owner.id), null)

    // Closed enrollment keeps its answer, verified or not.
    delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
    for (const claim of [undefined, Date.now()])
      assert.deepEqual(await unverified.setup(f.owner.id, f.setup, claim), {
        status: 'disabled',
      })
    assert.equal(await unverified.getVault(f.owner.id), null)

    process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
    assert.equal(
      (await unverified.setup(f.owner.id, f.setup, Date.now() - 14 * minute))
        .status,
      'success',
    )
    const vault = await unverified.getVault(f.owner.id)
    assert.equal(
      (await unverified.setup(f.owner.id, f.setup)).status,
      'success',
    )
    assert.equal(
      (
        await unverified.setup(f.owner.id, {
          ...f.setup,
          setupId: randomUUID(),
        })
      ).status,
      'conflict',
    )
    assert.deepEqual(await unverified.getVault(f.owner.id), vault)
  } finally {
    if (enrollment === undefined)
      delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
    else process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = enrollment
  }
})

test('passkey registration before a vault exists needs the setup verification', async () => {
  const f = await fixture()
  const origin = 'https://notes.example'
  const prevAuthUrl = process.env.AUTH_URL
  const prevEnrollment = process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
  try {
    process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
    process.env.AUTH_URL = origin
    const call = (input: unknown, verifiedAt?: number) =>
      passkeyCeremony(f.owner.id, origin, input, db, verifiedAt)
    const register = {
      operation: 'register-options',
      vaultId: f.setup.vaultId,
    }
    for (const claim of [undefined, Date.now() - 15 * 60_000])
      assert.deepEqual(await call(register, claim), {
        status: 'verification_required',
      })
    assert.equal(
      (
        await db
          .select({id: notePasskeyChallengesTable.id})
          .from(notePasskeyChallengesTable)
          .where(eq(notePasskeyChallengesTable.ownerId, f.owner.id))
      ).length,
      0,
    )
    const started = await call(register, Date.now())
    assert.equal(started.status, 'success')
    // The verification can run out while the prompt is open.
    assert.deepEqual(
      await call({
        operation: 'register-verify',
        ceremonyId: (started as {ceremonyId: string}).ceremonyId,
        response: {
          id: 'AA',
          rawId: 'AA',
          type: 'public-key',
          response: {clientDataJSON: 'AA', attestationObject: 'AA'},
        },
      }),
      {status: 'verification_required'},
    )
    // Replacing the unlock method of an existing vault does not need it.
    assert.equal((await repo.setup(f.owner.id, f.setup)).status, 'success')
    assert.equal((await call(register)).status, 'success')
  } finally {
    if (prevAuthUrl === undefined) delete process.env.AUTH_URL
    else process.env.AUTH_URL = prevAuthUrl
    if (prevEnrollment === undefined)
      delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
    else process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = prevEnrollment
  }
})

test('configuredPasskeyOrigin accepts only a usable http or https AUTH_URL', () => {
  for (const invalid of [
    '',
    '   ',
    'not-a-url',
    'file:///etc/passwd',
    'ftp://notes.example',
  ])
    assert.equal(configuredPasskeyOrigin(invalid), null)
  assert.equal(
    configuredPasskeyOrigin(' https://notes.example/callback ')?.origin,
    'https://notes.example',
  )
})
test('closed enrollment answers disabled before asking about a passkey', async () => {
  const f = await fixture()
  const enrollment = process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
  try {
    delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
    assert.deepEqual(
      await repo.setup(f.owner.id, {
        ...f.setup,
        primaryWrapper: {
          ...f.setup.primaryWrapper,
          purpose: 'passkey',
          profileId: 'webauthn-prf-hkdf-sha256',
          salt: null,
          passkeyBinding: ['notes.example', bytes(32), bytes(32)],
        },
      }),
      {status: 'disabled'},
    )
  } finally {
    if (enrollment !== undefined)
      process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = enrollment
  }
})

test('encrypted write targeting a same-owner ordinary note returns invalid_input without leaking plaintext', async () => {
  const f = await fixture()
  const enrollment = process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
  const creation = process.env.NOTE_ENCRYPTION_CREATION_ENABLED
  try {
    process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
    process.env.NOTE_ENCRYPTION_CREATION_ENABLED = 'true'
    assert.equal((await repo.setup(f.owner.id, f.setup)).status, 'success')
    const secretTitle = 'Plaintext secret title'
    const secretContent = '<p>Plaintext secret body</p>'
    const [ordinary] = await db
      .insert(notesTable)
      .values({
        authorId: f.owner.id,
        title: secretTitle,
        content: secretContent,
        isEncrypted: false,
      })
      .returning()
    const createAttempt = await repo.write(
      f.owner.id,
      ordinary.id,
      write(f.setup.vaultId, ordinary.id),
    )
    assert.deepEqual(createAttempt, {status: 'invalid_input'})
    assert.equal(JSON.stringify(createAttempt).includes(secretTitle), false)
    assert.equal(JSON.stringify(createAttempt).includes(secretContent), false)
    const saveAttempt = await repo.write(f.owner.id, ordinary.id, {
      ...write(f.setup.vaultId, ordinary.id),
      operation: 'save',
      expectedRevision: ordinary.revision,
    })
    assert.deepEqual(saveAttempt, {status: 'invalid_input'})
    assert.equal(JSON.stringify(saveAttempt).includes(secretTitle), false)
    assert.equal(JSON.stringify(saveAttempt).includes(secretContent), false)
  } finally {
    if (enrollment === undefined)
      delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
    else process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = enrollment
    if (creation === undefined)
      delete process.env.NOTE_ENCRYPTION_CREATION_ENABLED
    else process.env.NOTE_ENCRYPTION_CREATION_ENABLED = creation
  }
})

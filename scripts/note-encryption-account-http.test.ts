import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {test} from 'node:test'
import postgres from 'postgres'
import {drizzle} from 'drizzle-orm/postgres-js'
import {and, eq, inArray} from 'drizzle-orm'
import {encode} from 'next-auth/jwt'
import {usersTable} from '../db/schema/users'
import {notesTable} from '../db/schema/notes'
import {noteVaultsTable} from '../db/schema/note-vaults'
import {createVaultCandidate} from '../lib/notes/encryption/candidate'
import {
  generateRoot,
  importRoot,
  sealNote,
} from '../lib/notes/encryption/crypto'
import {
  ENCRYPTED_OWNER_HEADER,
  prepareEncryptedWrite,
} from '../lib/notes/encryption/sync'

const origin = process.env.NOTES_TEST_ORIGIN
const databaseUrl = process.env.DATABASE_URL
assert.ok(origin && databaseUrl)
assert.ok(['localhost', '127.0.0.1'].includes(new URL(origin).hostname))
assert.ok(
  ['localhost', '127.0.0.1', '[::1]'].includes(new URL(databaseUrl).hostname),
)
const secret = process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET
assert.ok(secret)

const client = postgres(databaseUrl, {max: 2, onnotice: () => {}})
const db = drizzle({client})

test('encrypted note HTTP routes reject owner mismatch before reading or writing, without trusting the header', async () => {
  const owners: string[] = []
  const makeUser = async () => {
    const email = `enc-account-http-${randomUUID()}@test.invalid`
    const [row] = await db
      .insert(usersTable)
      .values({email, name: 'Encrypted account HTTP fixture'})
      .returning()
    owners.push(row.id)
    const token = await encode({
      secret,
      salt: 'authjs.session-token',
      token: {
        sub: 'enc-account-http-fixture',
        userId: row.id,
        email,
        role: 'note-taker',
        vaultSetupVerifiedAt: Date.now(),
      },
    })
    return {id: row.id, cookie: `authjs.session-token=${token}`}
  }
  const setupVault = async (owner: {id: string; cookie: string}) => {
    const {candidate} = await createVaultCandidate(owner.id, 'passphrase')
    const response = await fetch(`${origin}/api/note-vault`, {
      method: 'POST',
      headers: {
        Origin: origin,
        Cookie: owner.cookie,
        'Content-Type': 'application/json',
        'x-note-encryption-protocol': '1',
      },
      body: JSON.stringify({
        setupId: candidate.setupId,
        vaultId: candidate.vaultId,
        primaryWrapper: candidate.primaryWrapper,
        recoveryWrapper: candidate.recoveryWrapper,
        authorizationVersion: 1,
        authorization: candidate.authorization,
      }),
    })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).status, 'success')
    return candidate.vaultId
  }
  const putNote = (
    noteId: string,
    body: string,
    cookie: string,
    expectedOwner?: string,
  ) =>
    fetch(`${origin}/api/note-encryption/${noteId}`, {
      method: 'PUT',
      headers: {
        Origin: origin,
        Cookie: cookie,
        'Content-Type': 'application/json',
        'x-note-encryption-protocol': '1',
        ...(expectedOwner ? {[ENCRYPTED_OWNER_HEADER]: expectedOwner} : {}),
      },
      body,
    })
  const getNote = (noteId: string, cookie: string, expectedOwner?: string) =>
    fetch(`${origin}/api/note-encryption/${noteId}`, {
      headers: {
        Cookie: cookie,
        ...(expectedOwner ? {[ENCRYPTED_OWNER_HEADER]: expectedOwner} : {}),
      },
    })

  try {
    const alice = await makeUser()
    const bob = await makeUser()
    const aliceVaultId = await setupVault(alice)
    const bobVaultId = await setupVault(bob)
    const root = await importRoot(generateRoot())
    const noteId = randomUUID()
    const alicePayload = await sealNote(
      root,
      alice.id,
      {vaultId: aliceVaultId, noteId, contentId: randomUUID()},
      {title: '<p>Alice title</p>', content: '<p>Alice secret</p>'},
    )
    const aliceCreate = prepareEncryptedWrite(alicePayload, null, null)

    // Matching owner header succeeds.
    const created = await putNote(noteId, aliceCreate, alice.cookie, alice.id)
    assert.equal(created.status, 200)
    const createdBody = await created.json()
    assert.equal(createdBody.status, 'success')
    assert.equal(createdBody.note.id, noteId)

    const fetched = await getNote(noteId, alice.cookie, alice.id)
    assert.equal(fetched.status, 200)
    assert.equal((await fetched.json()).status, 'success')

    // Mismatched header on PUT returns account_changed before touching the DB,
    // even for a brand-new note signed for Bob's own vault.
    const freshNoteId = randomUUID()
    const bobPayload = await sealNote(
      root,
      bob.id,
      {vaultId: bobVaultId, noteId: freshNoteId, contentId: randomUUID()},
      {title: '<p>Bob title</p>', content: '<p>Bob body</p>'},
    )
    const bobCreate = prepareEncryptedWrite(bobPayload, null, null)
    const mismatchPutNew = await putNote(
      freshNoteId,
      bobCreate,
      bob.cookie,
      alice.id,
    )
    assert.equal(mismatchPutNew.status, 409)
    assert.deepEqual(await mismatchPutNew.json(), {status: 'account_changed'})
    assert.equal(
      (
        await db
          .select({id: notesTable.id})
          .from(notesTable)
          .where(eq(notesTable.id, freshNoteId))
      ).length,
      0,
    )

    // Mismatched header on PUT targeting Alice's note with Bob's session does
    // not write and never trusts the header for authorization.
    const aliceUpdatePayload = await sealNote(
      root,
      alice.id,
      {vaultId: aliceVaultId, noteId, contentId: randomUUID()},
      {title: '<p>Alice updated</p>', content: '<p>Alice updated</p>'},
    )
    const aliceUpdate = prepareEncryptedWrite(
      aliceUpdatePayload,
      createdBody.note.revision,
      null,
    )
    const mismatchPutAlice = await putNote(
      noteId,
      aliceUpdate,
      bob.cookie,
      alice.id,
    )
    assert.equal(mismatchPutAlice.status, 409)
    assert.deepEqual(await mismatchPutAlice.json(), {status: 'account_changed'})
    const [stored] = await db
      .select({revision: notesTable.revision, authorId: notesTable.authorId})
      .from(notesTable)
      .where(and(eq(notesTable.id, noteId), eq(notesTable.authorId, alice.id)))
    assert.equal(stored?.revision, createdBody.note.revision)

    // Mismatched header on GET [id] and GET list returns account_changed.
    const mismatchGet = await getNote(noteId, bob.cookie, alice.id)
    assert.equal(mismatchGet.status, 409)
    assert.deepEqual(await mismatchGet.json(), {status: 'account_changed'})

    const mismatchList = await fetch(`${origin}/api/note-encryption`, {
      headers: {
        Cookie: bob.cookie,
        [ENCRYPTED_OWNER_HEADER]: alice.id,
      },
    })
    assert.equal(mismatchList.status, 409)
    assert.deepEqual(await mismatchList.json(), {status: 'account_changed'})

    // Mismatched header on GET/POST/PATCH /api/note-vault and /api/note-vault/passkey
    // returns account_changed before touching vault state.
    const carol = await makeUser()
    const mismatchVaultGet = await fetch(`${origin}/api/note-vault`, {
      headers: {
        Cookie: carol.cookie,
        [ENCRYPTED_OWNER_HEADER]: alice.id,
      },
    })
    assert.equal(mismatchVaultGet.status, 409)
    assert.deepEqual(await mismatchVaultGet.json(), {status: 'account_changed'})

    const {candidate: carolCandidate} = await createVaultCandidate(
      carol.id,
      'passphrase',
    )
    const mismatchVaultPost = await fetch(`${origin}/api/note-vault`, {
      method: 'POST',
      headers: {
        Origin: origin,
        Cookie: carol.cookie,
        'Content-Type': 'application/json',
        'x-note-encryption-protocol': '1',
        [ENCRYPTED_OWNER_HEADER]: alice.id,
      },
      body: JSON.stringify({
        setupId: carolCandidate.setupId,
        vaultId: carolCandidate.vaultId,
        primaryWrapper: carolCandidate.primaryWrapper,
        recoveryWrapper: carolCandidate.recoveryWrapper,
        authorizationVersion: 1,
        authorization: carolCandidate.authorization,
      }),
    })
    assert.equal(mismatchVaultPost.status, 409)
    assert.deepEqual(await mismatchVaultPost.json(), {
      status: 'account_changed',
    })
    assert.equal(
      (
        await db
          .select({id: noteVaultsTable.id})
          .from(noteVaultsTable)
          .where(eq(noteVaultsTable.ownerId, carol.id))
      ).length,
      0,
    )

    const mismatchPasskey = await fetch(`${origin}/api/note-vault/passkey`, {
      method: 'POST',
      headers: {
        Origin: origin,
        Cookie: carol.cookie,
        'Content-Type': 'application/json',
        'x-note-encryption-protocol': '1',
        [ENCRYPTED_OWNER_HEADER]: alice.id,
      },
      body: JSON.stringify({
        operation: 'register-options',
        vaultId: carolCandidate.vaultId,
      }),
    })
    assert.equal(mismatchPasskey.status, 409)
    assert.deepEqual(await mismatchPasskey.json(), {status: 'account_changed'})

    // Older client without the header behaves exactly as before.
    const legacyPut = await putNote(noteId, aliceUpdate, bob.cookie)
    assert.equal(legacyPut.status, 200)
    assert.deepEqual(await legacyPut.json(), {status: 'invalid_input'})

    const legacyGet = await getNote(noteId, bob.cookie)
    assert.equal(legacyGet.status, 200)
    assert.deepEqual(await legacyGet.json(), {status: 'unavailable'})
  } finally {
    try {
      if (owners.length) {
        await db.delete(notesTable).where(inArray(notesTable.authorId, owners))
        await db
          .delete(noteVaultsTable)
          .where(inArray(noteVaultsTable.ownerId, owners))
        await db.delete(usersTable).where(inArray(usersTable.id, owners))
      }
    } finally {
      await client.end()
    }
  }
})

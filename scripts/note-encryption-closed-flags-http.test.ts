import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {test} from 'node:test'
import postgres from 'postgres'
import {drizzle} from 'drizzle-orm/postgres-js'
import {inArray} from 'drizzle-orm'
import {encode} from 'next-auth/jwt'
import {usersTable} from '../db/schema/users'
import {notesTable} from '../db/schema/notes'
import {noteVaultsTable} from '../db/schema/note-vaults'
import {createNoteEncryptionRepository} from '../db/repositories/note-encryption'
import {
  confirmReplacement,
  createReplacementCandidate,
  createVaultCandidate,
} from '../lib/notes/encryption/candidate'
import {importRoot, sealNote, unwrapRoot} from '../lib/notes/encryption/crypto'
import {
  ENCRYPTED_OWNER_HEADER,
  prepareEncryptedWrite,
} from '../lib/notes/encryption/sync'
import {parseConfirmedVault} from '../lib/notes/encryption/storage'
import type {ConfirmedVault} from '../lib/notes/encryption/runtime'

// Exercises the shipping flags-off server configuration over HTTP:
// NOTE_ENCRYPTION_ENROLLMENT_ENABLED=false and NOTE_ENCRYPTION_CREATION_ENABLED=false.
const origin = process.env.NOTES_CLOSED_ORIGIN
const databaseUrl = process.env.DATABASE_URL
assert.ok(origin && databaseUrl, 'Set NOTES_CLOSED_ORIGIN and DATABASE_URL')
assert.ok(['localhost', '127.0.0.1'].includes(new URL(origin).hostname))
assert.ok(
  ['localhost', '127.0.0.1', '[::1]'].includes(new URL(databaseUrl).hostname),
)
const secret = process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET
assert.ok(secret)

const client = postgres(databaseUrl, {max: 2, onnotice: () => {}})
const db = drizzle({client})
const repo = createNoteEncryptionRepository(db)

test('flags-off HTTP server refuses new setup and creation while keeping existing encrypted access and replacement working', async () => {
  const owners: string[] = []
  const makeUser = async () => {
    const email = `enc-closed-http-${randomUUID()}@test.invalid`
    const [row] = await db
      .insert(usersTable)
      .values({email, name: 'Closed flags HTTP fixture'})
      .returning()
    owners.push(row.id)
    const token = await encode({
      secret,
      salt: 'authjs.session-token',
      token: {
        sub: 'enc-closed-http-fixture',
        userId: row.id,
        email,
        role: 'note-taker',
        vaultSetupVerifiedAt: Date.now(),
      },
    })
    return {id: row.id, cookie: `authjs.session-token=${token}`}
  }

  try {
    // 1. New user without a vault: setup and pre-setup passkey registration are refused.
    const newcomer = await makeUser()
    const {candidate: newCandidate} = await createVaultCandidate(
      newcomer.id,
      'passphrase',
    )
    const setupRes = await fetch(`${origin}/api/note-vault`, {
      method: 'POST',
      headers: {
        Origin: origin,
        Cookie: newcomer.cookie,
        'Content-Type': 'application/json',
        'x-note-encryption-protocol': '1',
        [ENCRYPTED_OWNER_HEADER]: newcomer.id,
      },
      body: JSON.stringify({
        setupId: newCandidate.setupId,
        vaultId: newCandidate.vaultId,
        primaryWrapper: newCandidate.primaryWrapper,
        recoveryWrapper: newCandidate.recoveryWrapper,
        authorizationVersion: 1,
        authorization: newCandidate.authorization,
      }),
    })
    assert.equal(setupRes.status, 200)
    assert.deepEqual(await setupRes.json(), {status: 'disabled'})

    const passkeyRes = await fetch(`${origin}/api/note-vault/passkey`, {
      method: 'POST',
      headers: {
        Origin: origin,
        Cookie: newcomer.cookie,
        'Content-Type': 'application/json',
        'x-note-encryption-protocol': '1',
        [ENCRYPTED_OWNER_HEADER]: newcomer.id,
      },
      body: JSON.stringify({
        operation: 'register-options',
        vaultId: newCandidate.vaultId,
      }),
    })
    assert.equal(passkeyRes.status, 200)
    assert.deepEqual(await passkeyRes.json(), {status: 'disabled'})

    // 2. Existing user with a pre-existing vault and note (seeded directly via repo
    // while temporarily enabling flags in-process for fixture creation).
    const existing = await makeUser()
    const createdVault = await createVaultCandidate(existing.id, 'passphrase')
    const prevEnroll = process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
    const prevCreate = process.env.NOTE_ENCRYPTION_CREATION_ENABLED
    let seededVault: ConfirmedVault
    let seededNoteId: string
    let seededRevision: string
    const rawRoot = await unwrapRoot(
      createdVault.candidate.primaryWrapper,
      createdVault.passphrase,
    )
    const root = await importRoot(rawRoot)
    try {
      process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = 'true'
      process.env.NOTE_ENCRYPTION_CREATION_ENABLED = 'true'
      const setup = await repo.setup(
        existing.id,
        {
          setupId: createdVault.candidate.setupId,
          vaultId: createdVault.candidate.vaultId,
          primaryWrapper: createdVault.candidate.primaryWrapper,
          recoveryWrapper: createdVault.candidate.recoveryWrapper,
          authorizationVersion: 1,
          authorization: createdVault.candidate.authorization,
        },
        Date.now(),
      )
      assert.equal(setup.status, 'success')
      assert.ok(setup.vault)
      seededVault = parseConfirmedVault(
        {
          id: setup.vault.id,
          ownerId: setup.vault.ownerId,
          revision: setup.vault.revision,
          setupId: setup.vault.setupId,
          lastOperationId: setup.vault.lastOperationId,
          authorizationVersion: setup.vault.authorizationVersion,
          authorization: setup.vault.authorization,
          primaryWrapper: setup.vault.primaryWrapper,
          recoveryWrapper: setup.vault.recoveryWrapper,
        },
        existing.id,
      )
      seededNoteId = randomUUID()
      const payload = await sealNote(
        root,
        existing.id,
        {
          vaultId: seededVault.id,
          noteId: seededNoteId,
          contentId: randomUUID(),
        },
        {title: '<p>Seeded</p>', content: '<p>Before flags closed</p>'},
      )
      const created = await repo.write(
        existing.id,
        seededNoteId,
        JSON.parse(prepareEncryptedWrite(payload, null, null)),
      )
      assert.equal(created.status, 'success')
      assert.ok(created.note)
      seededRevision = created.note.revision
    } finally {
      if (prevEnroll === undefined)
        delete process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED
      else process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED = prevEnroll
      if (prevCreate === undefined)
        delete process.env.NOTE_ENCRYPTION_CREATION_ENABLED
      else process.env.NOTE_ENCRYPTION_CREATION_ENABLED = prevCreate
    }

    // Creating a new encrypted note is refused over HTTP while creation is closed.
    const blockedId = randomUUID()
    const blockedPayload = await sealNote(
      root,
      existing.id,
      {
        vaultId: seededVault.id,
        noteId: blockedId,
        contentId: randomUUID(),
      },
      {title: '<p>Blocked</p>', content: '<p>Should not create</p>'},
    )
    const createRes = await fetch(
      `${origin}/api/note-encryption/${blockedId}`,
      {
        method: 'PUT',
        headers: {
          Origin: origin,
          Cookie: existing.cookie,
          'Content-Type': 'application/json',
          'x-note-encryption-protocol': '1',
          [ENCRYPTED_OWNER_HEADER]: existing.id,
        },
        body: prepareEncryptedWrite(blockedPayload, null, null),
      },
    )
    assert.equal(createRes.status, 200)
    assert.deepEqual(await createRes.json(), {status: 'disabled'})

    // Reading existing vault + reading & saving existing encrypted note still succeed.
    const vaultGet = await fetch(`${origin}/api/note-vault`, {
      headers: {
        Cookie: existing.cookie,
        [ENCRYPTED_OWNER_HEADER]: existing.id,
      },
    })
    assert.equal(vaultGet.status, 200)
    const vaultGetBody = await vaultGet.json()
    assert.equal(vaultGetBody.status, 'success')
    assert.equal(vaultGetBody.vault?.id, seededVault.id)

    const noteGet = await fetch(
      `${origin}/api/note-encryption/${seededNoteId}`,
      {
        headers: {
          Cookie: existing.cookie,
          [ENCRYPTED_OWNER_HEADER]: existing.id,
        },
      },
    )
    assert.equal(noteGet.status, 200)
    assert.equal((await noteGet.json()).status, 'success')

    const updatedPayload = await sealNote(
      root,
      existing.id,
      {
        vaultId: seededVault.id,
        noteId: seededNoteId,
        contentId: randomUUID(),
      },
      {title: '<p>Seeded</p>', content: '<p>Saved while flags closed</p>'},
    )
    const saveRes = await fetch(
      `${origin}/api/note-encryption/${seededNoteId}`,
      {
        method: 'PUT',
        headers: {
          Origin: origin,
          Cookie: existing.cookie,
          'Content-Type': 'application/json',
          'x-note-encryption-protocol': '1',
          [ENCRYPTED_OWNER_HEADER]: existing.id,
        },
        body: prepareEncryptedWrite(updatedPayload, seededRevision, null),
      },
    )
    assert.equal(saveRes.status, 200)
    assert.equal((await saveRes.json()).status, 'success')

    // Signed primary replacement on an existing vault still succeeds with flags closed.
    const replacement = await createReplacementCandidate(
      rawRoot,
      {...seededVault, authorization: seededVault.authorization!},
      'passphrase',
    )
    rawRoot.fill(0)
    const signed = await confirmReplacement(
      replacement.candidate,
      replacement.passphrase,
    )
    const replaceRes = await fetch(`${origin}/api/note-vault`, {
      method: 'PATCH',
      headers: {
        Origin: origin,
        Cookie: existing.cookie,
        'Content-Type': 'application/json',
        'x-note-encryption-protocol': '1',
        [ENCRYPTED_OWNER_HEADER]: existing.id,
      },
      body: JSON.stringify(signed),
    })
    assert.equal(replaceRes.status, 200)
    assert.equal((await replaceRes.json()).status, 'success')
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

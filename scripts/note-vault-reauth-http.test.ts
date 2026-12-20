import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {after, test} from 'node:test'
import postgres from 'postgres'
import {drizzle} from 'drizzle-orm/postgres-js'
import {eq, inArray} from 'drizzle-orm'
import {encode} from 'next-auth/jwt'
import {usersTable} from '../db/schema/users'
import {noteVaultsTable} from '../db/schema/note-vaults'
import {noteVaultOperationReceiptsTable} from '../db/schema/note-vault-operation-receipts'
import {
  encodeReauthIntent,
  REAUTH,
  type ReauthPurpose,
} from '../lib/account/reauth'
import {
  createAuthorization,
  openAuthorizationSigner,
  signReplacement,
} from '../lib/notes/encryption/authorization'
import {
  encodeBase64url,
  vaultWrapperSchema,
} from '../lib/notes/encryption/protocol'
import {generateRoot} from '../lib/notes/encryption/crypto'
import enMessages from '../dictionaries/en.json' with {type: 'json'}
import viMessages from '../dictionaries/vi.json' with {type: 'json'}

// Explicit integration command against a local production server that was
// started with scripts/fake-google.mjs preloaded and enrollment enabled:
//   VAULT_TEST_ORIGIN=http://localhost:3002 node --env-file=<test env> \
//     --conditions=react-server --import tsx --test scripts/note-vault-reauth-http.test.ts
const origin = process.env.VAULT_TEST_ORIGIN
const databaseUrl = process.env.DATABASE_URL
assert.ok(origin && databaseUrl)
assert.ok(['localhost', '127.0.0.1'].includes(new URL(origin).hostname))
assert.ok(
  ['localhost', '127.0.0.1', '[::1]'].includes(new URL(databaseUrl).hostname),
)
const secret = process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET
assert.ok(secret)
const client = postgres(databaseUrl, {max: 1, onnotice: () => {}})
const db = drizzle({client})
const owners: string[] = []

after(async () => {
  if (owners.length) {
    await db
      .delete(noteVaultOperationReceiptsTable)
      .where(inArray(noteVaultOperationReceiptsTable.ownerId, owners))
    await db
      .delete(noteVaultsTable)
      .where(inArray(noteVaultsTable.ownerId, owners))
    await db.delete(usersTable).where(inArray(usersTable.id, owners))
  }
  await client.end()
})

type User = typeof usersTable.$inferSelect
type Jar = Map<string, string>

async function newUser() {
  const [user] = await db
    .insert(usersTable)
    .values({
      name: 'Vault verification fixture',
      email: `vault-http-${randomUUID()}@test.invalid`,
    })
    .returning()
  owners.push(user.id)
  return user
}

async function signedIn(
  user: User,
  claims: {
    accountDeleteVerifiedAt?: number
    vaultSetupVerifiedAt?: number
  } = {},
): Promise<Jar> {
  const token = await encode({
    secret: secret!,
    salt: 'authjs.session-token',
    token: {
      sub: 'http-fixture',
      userId: user.id,
      email: user.email,
      role: user.role,
      ...claims,
    },
  })
  return new Map([['authjs.session-token', token]])
}

async function call(jar: Jar, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set(
    'Cookie',
    [...jar].map(([name, value]) => `${name}=${value}`).join('; '),
  )
  const response = await fetch(`${origin}${path}`, {
    ...init,
    headers,
    redirect: 'manual',
  })
  for (const line of response.headers.getSetCookie()) {
    const [pair, ...attributes] = line.split(';')
    const at = pair.indexOf('=')
    const name = pair.slice(0, at)
    const value = pair.slice(at + 1)
    const expired = attributes.some((attribute) => {
      const [key, text] = attribute.trim().split('=')
      return (
        (key.toLowerCase() === 'expires' && Date.parse(text) <= Date.now()) ||
        (key.toLowerCase() === 'max-age' && Number(text) <= 0)
      )
    })
    if (!value || expired) jar.delete(name)
    else jar.set(name, value)
  }
  return response
}

const session = async (jar: Jar) =>
  (await call(jar, '/api/auth/session')).json()

async function csrf(jar: Jar) {
  return (await (await call(jar, '/api/auth/csrf')).json()).csrfToken as string
}

/** What a browser sends with a form post from one of this app's own pages. */
const formHeaders = {
  Origin: origin,
  'Content-Type': 'application/x-www-form-urlencoded',
}

/** Starts a Google sign-in and returns its `state`. */
async function startGoogle(jar: Jar, callbackUrl = '/en') {
  const response = await call(jar, '/api/auth/signin/google', {
    method: 'POST',
    headers: formHeaders,
    body: new URLSearchParams({csrfToken: await csrf(jar), callbackUrl}),
  })
  const target = new URL(response.headers.get('location')!)
  assert.equal(target.origin, 'https://accounts.google.com')
  return target.searchParams.get('state')!
}

/** What the server action leaves behind before sending the browser away. */
async function addIntent(jar: Jar, purpose: ReauthPurpose, user: User) {
  jar.set(
    REAUTH[purpose].cookie,
    await encodeReauthIntent(purpose, {
      userId: user.id,
      email: user.email,
      locale: 'en',
    }),
  )
}

/** A validly signed intent whose token, unlike its cookie, has expired. */
async function addExpiredIntent(jar: Jar, purpose: ReauthPurpose, user: User) {
  jar.set(
    REAUTH[purpose].cookie,
    await encode({
      secret: secret!,
      salt: REAUTH[purpose].salt,
      maxAge: -60,
      token: {
        userId: user.id,
        email: user.email,
        locale: 'en',
        purpose: REAUTH[purpose].salt,
      },
    }),
  )
}

async function finishGoogle(jar: Jar, query: Record<string, string>) {
  const response = await call(
    jar,
    `/api/auth/callback/google?${new URLSearchParams(query)}`,
  )
  const location = response.headers.get('location')!
  const url = new URL(location, origin)
  return url.pathname + url.search
}

const codeFor = (email: string) =>
  Buffer.from(JSON.stringify({email})).toString('base64url')

async function googleSignIn(
  jar: Jar,
  email: string,
  pending?: {purpose: ReauthPurpose; user: User},
) {
  const state = await startGoogle(
    jar,
    pending ? REAUTH[pending.purpose].verifiedPath('en') : '/en',
  )
  if (pending) await addIntent(jar, pending.purpose, pending.user)
  return finishGoogle(jar, {state, code: codeFor(email)})
}

const bytes = (length: number) =>
  encodeBase64url(crypto.getRandomValues(new Uint8Array(length)))

async function vaultFor(user: User) {
  const vaultId = randomUUID()
  const setupId = randomUUID()
  const base = {
    version: 1,
    algorithm: 'AES-256-GCM',
    ownerId: user.id,
    vaultId,
    iv: bytes(12),
    ciphertext: bytes(48),
  }
  const raw = generateRoot()
  return {
    raw,
    setup: {
      setupId,
      vaultId,
      primaryWrapper: {
        ...base,
        wrapperId: randomUUID(),
        purpose: 'passphrase',
        profileId: 'pbkdf2-sha256-600000',
        passkeyBinding: null,
        salt: bytes(16),
      },
      recoveryWrapper: {
        ...base,
        wrapperId: randomUUID(),
        purpose: 'recovery',
        profileId: null,
        passkeyBinding: null,
        salt: null,
      },
      authorizationVersion: 1 as const,
      authorization: await createAuthorization(raw, user.id, vaultId, setupId),
    },
  }
}

const vaultRequest = async (jar: Jar, method: string, body: unknown) =>
  (
    await call(jar, '/api/note-vault', {
      method,
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        'x-note-encryption-protocol': '1',
      },
      body: JSON.stringify(body),
    })
  ).json()

const vaultRead = async (jar: Jar) =>
  (await call(jar, '/api/note-vault')).json()

const deleteAccount = async (jar: Jar, user: User) => {
  const response = await call(jar, '/api/user/account', {
    method: 'DELETE',
    headers: {Origin: origin, 'Content-Type': 'application/json'},
    // A wrong address, so a verification that passed still deletes nothing.
    body: JSON.stringify({email: 'wrong@test.invalid', ownerId: user.id}),
  })
  return (await response.json()).error
}

test('a session alone, a stale claim or a deletion claim installs no vault', async () => {
  const user = await newUser()
  const {setup} = await vaultFor(user)
  const minute = 60_000
  for (const claims of [
    {},
    {vaultSetupVerifiedAt: Date.now() - 16 * minute},
    {accountDeleteVerifiedAt: Date.now()},
  ]) {
    const jar = await signedIn(user, claims)
    assert.equal((await vaultRead(jar)).setupVerificationMs, 0)
    assert.deepEqual(await vaultRequest(jar, 'POST', setup), {
      status: 'verification_required',
    })
  }
  assert.equal((await vaultRead(await signedIn(user))).vault, null)
})

test('a session update cannot set or extend the claim', async () => {
  const user = await newUser()
  const {setup} = await vaultFor(user)
  const stale = Date.now() - 16 * 60_000
  for (const original of [undefined, stale]) {
    const jar = await signedIn(user, {vaultSetupVerifiedAt: original})
    const updated = await call(jar, '/api/auth/session', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        csrfToken: await csrf(jar),
        data: {vaultSetupVerifiedAt: Date.now()},
      }),
    })
    assert.equal((await updated.json()).vaultSetupVerifiedAt, original)
    assert.equal((await session(jar)).vaultSetupVerifiedAt, original)
    assert.deepEqual(await vaultRequest(jar, 'POST', setup), {
      status: 'verification_required',
    })
  }
})

test('the Google callback verifies only the account that started, for only its purpose', async () => {
  const user = await newUser()
  const other = await newUser()
  const jar = await signedIn(user)

  const unknown = `vault-http-unknown-${randomUUID()}@test.invalid`
  for (const email of [other.email, unknown]) {
    assert.equal(
      await googleSignIn(jar, email, {purpose: 'vaultSetup', user}),
      '/en/collection/encrypted?vaultVerification=failed',
    )
    const current = await session(jar)
    assert.equal(current.user.id, user.id)
    assert.equal(current.vaultSetupVerifiedAt, undefined)
    assert.equal(jar.has(REAUTH.vaultSetup.cookie), false)
  }
  assert.deepEqual(
    await db.select().from(usersTable).where(eq(usersTable.email, unknown)),
    [],
  )

  const state = await startGoogle(jar)
  await addIntent(jar, 'vaultSetup', user)
  assert.equal(
    await finishGoogle(jar, {state, error: 'access_denied'}),
    '/en/collection/encrypted?vaultVerification=cancelled',
  )
  assert.equal(jar.has(REAUTH.vaultSetup.cookie), false)
  assert.equal((await session(jar)).vaultSetupVerifiedAt, undefined)

  assert.equal(
    await googleSignIn(jar, user.email, {purpose: 'vaultSetup', user}),
    '/en/collection/encrypted?vaultVerification=done',
  )
  const verified = await session(jar)
  assert.equal(verified.user.id, user.id)
  assert.ok(Date.now() - verified.vaultSetupVerifiedAt < 60_000)
  assert.equal(verified.accountDeleteVerifiedAt, undefined)
  assert.equal(jar.has(REAUTH.vaultSetup.cookie), false)
  assert.ok((await vaultRead(jar)).setupVerificationMs > 14 * 60_000)
  assert.equal(await deleteAccount(jar, user), 'verification_required')

  const {raw, setup} = await vaultFor(user)
  assert.equal((await vaultRequest(jar, 'POST', setup)).status, 'success')

  // An accepted setup, unlock data and replacement need no verification.
  const plain = await signedIn(user)
  assert.equal((await vaultRequest(plain, 'POST', setup)).status, 'success')
  const {vault} = await vaultRead(plain)
  assert.equal(vault.id, setup.vaultId)
  const signer = await openAuthorizationSigner(
    raw,
    user.id,
    setup.vaultId,
    setup.setupId,
    setup.authorization,
  )
  const replacement = await signReplacement(signer, {
    ownerId: user.id,
    vaultId: setup.vaultId,
    verifierId: setup.authorization.verifierId,
    expectedRevision: vault.revision,
    operationId: randomUUID(),
    primaryWrapper: vaultWrapperSchema.parse({
      ...setup.primaryWrapper,
      wrapperId: randomUUID(),
    }),
  })
  assert.equal(
    (await vaultRequest(plain, 'PATCH', replacement)).status,
    'success',
  )
})

test('an unreadable vault setup intent returns expiry without changing the session', async () => {
  const user = await newUser()
  const jar = await signedIn(user)
  jar.set('NEXT_LOCALE', 'vi')
  const state = await startGoogle(
    jar,
    '/en/collection/encrypted?vaultVerification=done',
  )
  jar.set(REAUTH.vaultSetup.cookie, 'not-an-intent')
  assert.equal(
    await finishGoogle(jar, {state, code: codeFor(user.email)}),
    '/vi/collection/encrypted?vaultVerification=expired',
  )
  assert.equal(jar.has(REAUTH.vaultSetup.cookie), false)
  const current = await session(jar)
  assert.equal(current.user.id, user.id)
  assert.equal(current.vaultSetupVerifiedAt, undefined)
})

test('a deletion verification does not allow vault setup', async () => {
  const user = await newUser()
  const jar = await signedIn(user)
  assert.equal(
    await googleSignIn(jar, user.email, {purpose: 'accountDeletion', user}),
    '/en/settings/account?confirmDelete=1',
  )
  const verified = await session(jar)
  assert.ok(verified.accountDeleteVerifiedAt)
  assert.equal(verified.vaultSetupVerifiedAt, undefined)
  assert.equal(await deleteAccount(jar, user), 'email_mismatch')
  const {setup} = await vaultFor(user)
  assert.deepEqual(await vaultRequest(jar, 'POST', setup), {
    status: 'verification_required',
  })
})

test('an ordinary sign-in clears the claim and drops an abandoned verification', async () => {
  const user = await newUser()
  const other = await newUser()
  const jar = await signedIn(user, {
    vaultSetupVerifiedAt: Date.now(),
    accountDeleteVerifiedAt: Date.now(),
  })
  assert.equal(await googleSignIn(jar, user.email), '/en')
  const current = await session(jar)
  assert.equal(current.user.id, user.id)
  assert.equal(current.vaultSetupVerifiedAt, undefined)
  assert.equal(current.accountDeleteVerifiedAt, undefined)

  for (const account of [user, other]) {
    await addIntent(jar, 'vaultSetup', user)
    assert.equal(await googleSignIn(jar, account.email), '/en')
    const next = await session(jar)
    assert.equal(next.user.id, account.id)
    assert.equal(next.vaultSetupVerifiedAt, undefined)
  }
})

test('an abandoned deletion sign-in neither blocks nor changes an ordinary one', async () => {
  const user = await newUser()
  const other = await newUser()
  for (const account of [other, user]) {
    const jar = await signedIn(user)
    await addIntent(jar, 'accountDeletion', user)
    assert.equal(await googleSignIn(jar, account.email), '/en')
    const next = await session(jar)
    assert.equal(next.user.id, account.id)
    assert.equal(next.accountDeleteVerifiedAt, undefined)
    assert.equal(jar.has(REAUTH.accountDeletion.cookie), false)
  }
})

test('signing out drops every unfinished verification', async () => {
  const user = await newUser()
  const jar = await signedIn(user)
  await addIntent(jar, 'accountDeletion', user)
  await addIntent(jar, 'vaultSetup', user)
  await call(jar, '/api/auth/signout', {
    method: 'POST',
    headers: formHeaders,
    body: new URLSearchParams({csrfToken: await csrf(jar)}),
  })
  assert.equal(jar.has('authjs.session-token'), false)
  assert.equal(jar.has(REAUTH.accountDeletion.cookie), false)
  assert.equal(jar.has(REAUTH.vaultSetup.cookie), false)
})

test('a post from another site leaves a pending verification and the session alone', async () => {
  const user = await newUser()
  const jar = await signedIn(user)
  await addIntent(jar, 'vaultSetup', user)
  for (const path of ['/api/auth/signin/google', '/api/auth/signout']) {
    await call(jar, path, {
      method: 'POST',
      headers: {...formHeaders, Origin: 'https://other.invalid'},
      // Another site cannot read the CSRF token.
      body: new URLSearchParams({callbackUrl: '/en'}),
    })
    assert.equal(jar.has(REAUTH.vaultSetup.cookie), true)
    assert.equal((await session(jar)).user.id, user.id)
  }
})

test('a cancelled deletion sign-in returns to account settings', async () => {
  const user = await newUser()
  const jar = await signedIn(user)
  const state = await startGoogle(jar)
  await addIntent(jar, 'accountDeletion', user)
  assert.equal(
    await finishGoogle(jar, {state, error: 'access_denied'}),
    '/en/settings/account?deleteVerification=cancelled',
  )
  assert.equal(jar.has(REAUTH.accountDeletion.cookie), false)
  assert.equal((await session(jar)).accountDeleteVerifiedAt, undefined)

  const page = await call(
    jar,
    '/en/settings/account?deleteVerification=cancelled',
  )
  assert.equal(page.status, 200)
})

test('an expired signed intent is refused for both purposes, even with a different unregistered account', async () => {
  for (const purpose of ['accountDeletion', 'vaultSetup'] as const) {
    const user = await newUser()
    const jar = await signedIn(user)
    jar.set('NEXT_LOCALE', 'vi')
    const state = await startGoogle(jar)
    await addExpiredIntent(jar, purpose, user)
    const unknown = `expired-${randomUUID()}@test.invalid`
    assert.equal(
      await finishGoogle(jar, {state, code: codeFor(unknown)}),
      purpose === 'vaultSetup'
        ? '/vi/collection/encrypted?vaultVerification=expired'
        : '/vi/settings/account?deleteVerification=expired',
    )
    assert.equal(jar.has(REAUTH[purpose].cookie), false)
    assert.deepEqual(
      await db.select().from(usersTable).where(eq(usersTable.email, unknown)),
      [],
    )
    const current = await session(jar)
    assert.equal(current.user.id, user.id)
    assert.equal(current.vaultSetupVerifiedAt, undefined)
    assert.equal(current.accountDeleteVerifiedAt, undefined)
    if (purpose === 'accountDeletion') {
      const viPage = await call(
        jar,
        '/vi/settings/account?deleteVerification=expired',
      )
      assert.equal(viPage.status, 200)
      assert.ok(
        (await viPage.text()).includes(
          viMessages.user.settings.dataActions.verificationExpired,
        ),
      )
      const enPage = await call(
        jar,
        '/en/settings/account?deleteVerification=expired',
      )
      assert.equal(enPage.status, 200)
      assert.ok(
        (await enPage.text()).includes(
          enMessages.user.settings.dataActions.verificationExpired,
        ),
      )
    }
  }
})

test('a cancelled callback clears expired and unreadable intents for both purposes', async () => {
  for (const purpose of ['accountDeletion', 'vaultSetup'] as const) {
    for (const kind of ['expired', 'unreadable'] as const) {
      const user = await newUser()
      const jar = await signedIn(user)
      jar.set('NEXT_LOCALE', 'vi')
      const state = await startGoogle(jar)
      if (kind === 'expired') await addExpiredIntent(jar, purpose, user)
      else jar.set(REAUTH[purpose].cookie, 'not-an-intent')
      assert.equal(
        await finishGoogle(jar, {state, error: 'access_denied'}),
        REAUTH[purpose].cancelledPath('vi'),
      )
      assert.equal(jar.has(REAUTH[purpose].cookie), false)
      const current = await session(jar)
      assert.equal(current.user.id, user.id)
      assert.equal(current.vaultSetupVerifiedAt, undefined)
      assert.equal(current.accountDeleteVerifiedAt, undefined)
    }
  }
})

test('an ordinary sign-in clears an expired abandoned verification', async () => {
  const user = await newUser()
  const other = await newUser()
  const jar = await signedIn(user)
  await addExpiredIntent(jar, 'vaultSetup', user)
  const state = await startGoogle(jar)
  assert.equal(jar.has(REAUTH.vaultSetup.cookie), false)
  assert.equal(
    await finishGoogle(jar, {state, code: codeFor(other.email)}),
    '/en',
  )
  const current = await session(jar)
  assert.equal(current.user.id, other.id)
  assert.equal(current.vaultSetupVerifiedAt, undefined)
})

test('the visual-QA credentials provider is absent from a production server', async () => {
  const providers = await (await call(new Map(), '/api/auth/providers')).json()
  assert.deepEqual(Object.keys(providers), ['google'])
})

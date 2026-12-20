import assert from 'node:assert/strict'
import {test} from 'node:test'
import {encode} from 'next-auth/jwt'
import {
  hasFreshDeleteVerification,
  vaultSetupVerificationRemainingMs,
} from '../lib/account/policy'
import {
  applyReauthClaim,
  AUTH_CALLBACK_WINDOW_SECONDS,
  checkReauthSignIn,
  decodeReauthIntent,
  encodeReauthIntent,
  REAUTH,
  REAUTH_PURPOSES,
  reauthCookieMaxAge,
  type ReauthIntent,
  type ReauthPurpose,
} from '../lib/account/reauth'
import {isSameOriginRequest} from '../lib/account/reauth-origin'

process.env.AUTH_SECRET ??= 'synthetic-reauth-test-secret'

const owner = {id: 'owner-id', email: 'owner@test.invalid'}
const intent: ReauthIntent = {
  userId: owner.id,
  email: owner.email,
  locale: 'vi',
}
const findOwner = async (id: string) => (id === owner.id ? owner : null)

async function cookies(
  values: Partial<Record<ReauthPurpose, string | ReauthIntent>>,
) {
  const jar = new Map<string, {value: string}>()
  for (const [purpose, value] of Object.entries(values) as [
    ReauthPurpose,
    string | ReauthIntent,
  ][])
    jar.set(REAUTH[purpose].cookie, {
      value:
        typeof value === 'string'
          ? value
          : await encodeReauthIntent(purpose, value),
    })
  return jar
}

test('the two purposes share no cookie, salt, claim or intent', async () => {
  for (const field of ['cookie', 'salt', 'claim'] as const)
    assert.equal(
      new Set(REAUTH_PURPOSES.map((purpose) => REAUTH[purpose][field])).size,
      REAUTH_PURPOSES.length,
    )
  for (const [made, other] of [
    ['accountDeletion', 'vaultSetup'],
    ['vaultSetup', 'accountDeletion'],
  ] as const) {
    const encoded = await encodeReauthIntent(made, intent)
    assert.deepEqual(await decodeReauthIntent(made, encoded), intent)
    assert.equal(await decodeReauthIntent(other, encoded), null)
    // Moving one purpose's intent into the other's cookie verifies nothing.
    const jar = await cookies({[other]: encoded})
    const token = {}
    assert.equal(
      await checkReauthSignIn(jar, owner.email, findOwner),
      other === 'vaultSetup'
        ? '/en/collection/encrypted?vaultVerification=expired'
        : '/en/settings/account?deleteVerification=expired',
    )
    assert.equal(jar.size, 0)
    assert.equal(
      await applyReauthClaim(await cookies({[other]: encoded}), token, owner),
      false,
    )
    assert.deepEqual(token, {})
  }
})

test('intent cookies outlive the Auth.js callback window while tokens keep their lifetimes', () => {
  for (const purpose of REAUTH_PURPOSES) {
    const tokenSeconds = REAUTH[purpose].seconds
    const cookieSeconds = reauthCookieMaxAge(purpose)
    assert.ok(cookieSeconds >= tokenSeconds + AUTH_CALLBACK_WINDOW_SECONDS)
    assert.ok(cookieSeconds > AUTH_CALLBACK_WINDOW_SECONDS)
  }
})

test('vault setup is verified for 15 minutes and account deletion for 5', () => {
  const now = 10_000_000
  const minute = 60_000
  assert.equal(vaultSetupVerificationRemainingMs(now, now), 15 * minute)
  assert.equal(
    vaultSetupVerificationRemainingMs(now - 14 * minute, now),
    minute,
  )
  assert.equal(vaultSetupVerificationRemainingMs(now - 15 * minute, now), 0)
  assert.equal(vaultSetupVerificationRemainingMs(now + 1, now), 0)
  assert.equal(vaultSetupVerificationRemainingMs(undefined, now), 0)
  assert.equal(hasFreshDeleteVerification(now - 4 * minute, now), true)
  assert.equal(hasFreshDeleteVerification(now - 5 * minute, now), false)
})

test('an ordinary sign-in is left alone and gets no claim', async () => {
  const jar = await cookies({})
  const token = {}
  assert.equal(await checkReauthSignIn(jar, owner.email, findOwner), null)
  assert.equal(await applyReauthClaim(jar, token, owner), true)
  assert.deepEqual(token, {})
})

test('only the account that started the step is accepted, and only its own claim is stamped', async () => {
  for (const purpose of REAUTH_PURPOSES) {
    const jar = await cookies({[purpose]: intent})
    assert.equal(await checkReauthSignIn(jar, owner.email, findOwner), true)
    // The intent stays for the jwt callback, which consumes it.
    const token = {}
    const before = Date.now()
    assert.equal(await applyReauthClaim(jar, token, owner), true)
    assert.deepEqual(Object.keys(token), [REAUTH[purpose].claim])
    assert.ok(Object.values(token as Record<string, number>)[0]! >= before)
    assert.equal(jar.size, 0)

    const refusals = [
      {google: 'other@test.invalid', find: findOwner},
      {google: undefined, find: findOwner},
      // The account was deleted, or its address changed, meanwhile.
      {google: owner.email, find: async () => null},
      {
        google: owner.email,
        find: async () => ({email: 'moved@test.invalid'}),
      },
    ]
    for (const {google, find} of refusals) {
      const refused = await cookies({[purpose]: intent})
      assert.equal(
        await checkReauthSignIn(refused, google, find),
        REAUTH[purpose].failedPath('vi'),
      )
      assert.equal(refused.size, 0)
    }
    const untouched = {}
    assert.equal(
      await applyReauthClaim(await cookies({[purpose]: intent}), untouched, {
        id: 'another-id',
        email: owner.email,
      }),
      false,
    )
    assert.deepEqual(untouched, {})
  }
})

test('tampered and doubled intents are refused', async () => {
  const tampered = await cookies({vaultSetup: 'not-an-intent'})
  assert.equal(
    await checkReauthSignIn(tampered, owner.email, findOwner),
    REAUTH.vaultSetup.expiredPath('en'),
  )
  assert.equal(tampered.size, 0)
  const both = await cookies({accountDeletion: intent, vaultSetup: intent})
  assert.equal(
    await checkReauthSignIn(await cookies({}), owner.email, findOwner),
    null,
  )
  assert.equal(
    await checkReauthSignIn(
      await cookies({accountDeletion: intent, vaultSetup: intent}),
      owner.email,
      findOwner,
    ),
    REAUTH.accountDeletion.failedPath('en'),
  )
  const token = {}
  assert.equal(await applyReauthClaim(both, token, owner), false)
  assert.deepEqual(token, {})
  assert.equal(both.size, 0)
})

test('expired and unreadable intents for both purposes use the locale cookie', async () => {
  const expiredIntent = (purpose: ReauthPurpose) =>
    encode({
      secret: process.env.AUTH_SECRET!,
      salt: REAUTH[purpose].salt,
      maxAge: -60,
      token: {
        ...intent,
        purpose: REAUTH[purpose].salt,
      },
    })
  assert.equal(
    await decodeReauthIntent('vaultSetup', await expiredIntent('vaultSetup')),
    null,
  )
  assert.equal(
    await decodeReauthIntent(
      'accountDeletion',
      await expiredIntent('accountDeletion'),
    ),
    null,
  )
  for (const purpose of REAUTH_PURPOSES) {
    for (const made of ['not-an-intent', await expiredIntent(purpose)]) {
      for (const [locale, path] of [
        [undefined, 'en'],
        ['en', 'en'],
        ['vi', 'vi'],
        ['fr', 'en'],
      ] as const) {
        const jar = new Map<string, {value: string}>()
        jar.set(REAUTH[purpose].cookie, {value: made})
        if (locale) jar.set('NEXT_LOCALE', {value: locale})
        assert.equal(
          await checkReauthSignIn(jar, owner.email, findOwner),
          purpose === 'vaultSetup'
            ? `/${path}/collection/encrypted?vaultVerification=expired`
            : `/${path}/settings/account?deleteVerification=expired`,
        )
        assert.equal(jar.has(REAUTH[purpose].cookie), false)
      }
    }
  }
})

test('only a request this app made may clear a pending verification', () => {
  const requestOrigin = 'https://notes.test'
  const base = {requestOrigin, authUrl: 'https://notes.test/api/auth'}
  // The app's own sign-in and sign-out posts.
  assert.equal(
    isSameOriginRequest({...base, site: 'same-origin', origin: null}),
    true,
  )
  assert.equal(
    isSameOriginRequest({...base, site: null, origin: requestOrigin}),
    true,
  )
  // A proxy can make the request origin differ from the configured one.
  assert.equal(
    isSameOriginRequest({
      requestOrigin: 'http://127.0.0.1:3000',
      authUrl: 'https://notes.test',
      site: null,
      origin: 'https://notes.test',
    }),
    true,
  )
  // A cross-site form POST, and anything that proves nothing, change nothing.
  for (const foreign of [
    {site: 'cross-site', origin: 'https://evil.test'},
    {site: 'same-site', origin: 'https://other.test'},
    {site: 'none', origin: null},
    {site: null, origin: null},
    {site: null, origin: 'https://notes.test.evil.test'},
    {site: null, origin: 'null'},
  ])
    assert.equal(isSameOriginRequest({...base, ...foreign}), false)
  // An unusable or absent AUTH_URL only removes the second origin to trust.
  for (const authUrl of [null, undefined, 'not a url'])
    assert.equal(
      isSameOriginRequest({
        requestOrigin: 'http://127.0.0.1:3000',
        authUrl,
        site: null,
        origin: 'https://notes.test',
      }),
      false,
    )
  assert.equal(
    isSameOriginRequest({
      requestOrigin,
      authUrl: 'not a url',
      site: null,
      origin: requestOrigin,
    }),
    true,
  )
})

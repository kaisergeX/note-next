import {decode, encode} from 'next-auth/jwt'
import {
  DELETE_VERIFICATION_SECONDS,
  VAULT_SETUP_VERIFICATION_SECONDS,
} from './policy'
export {DELETE_VERIFICATION_SECONDS, hasFreshDeleteVerification} from './policy'

export type ReauthLocale = 'en' | 'vi'

export type ReauthIntent = {
  userId: string
  email: string
  locale: ReauthLocale
}

/**
 * Each purpose has its own cookie, signing salt and session claim, so a Google
 * sign-in made for one can never satisfy the other.
 */
export const REAUTH = {
  accountDeletion: {
    cookie: 'account-delete-intent',
    salt: 'account-delete-verification',
    claim: 'accountDeleteVerifiedAt',
    seconds: DELETE_VERIFICATION_SECONDS,
    verifiedPath: (locale: ReauthLocale) =>
      `/${locale}/settings/account?confirmDelete=1`,
    failedPath: (locale: ReauthLocale) =>
      `/${locale}/settings/account?deleteVerification=failed`,
    expiredPath: (locale: ReauthLocale) =>
      `/${locale}/settings/account?deleteVerification=expired`,
    cancelledPath: (locale: ReauthLocale) =>
      `/${locale}/settings/account?deleteVerification=cancelled`,
  },
  vaultSetup: {
    cookie: 'vault-setup-intent',
    salt: 'vault-setup-verification',
    claim: 'vaultSetupVerifiedAt',
    seconds: VAULT_SETUP_VERIFICATION_SECONDS,
    verifiedPath: (locale: ReauthLocale) =>
      `/${locale}/collection/encrypted?vaultVerification=done`,
    failedPath: (locale: ReauthLocale) =>
      `/${locale}/collection/encrypted?vaultVerification=failed`,
    expiredPath: (locale: ReauthLocale) =>
      `/${locale}/collection/encrypted?vaultVerification=expired`,
    cancelledPath: (locale: ReauthLocale) =>
      `/${locale}/collection/encrypted?vaultVerification=cancelled`,
  },
} as const

export type ReauthPurpose = keyof typeof REAUTH
export const REAUTH_PURPOSES = Object.keys(REAUTH) as ReauthPurpose[]

// Auth.js accepts an OAuth callback for 15 minutes from the cookies it sets
// after the intent cookie. Keep the intent cookie past that window so a late
// return is refused as expired instead of becoming an ordinary sign-in.
export const AUTH_CALLBACK_WINDOW_SECONDS = 15 * 60
export const REAUTH_COOKIE_MARGIN_SECONDS = 5 * 60
export function reauthCookieMaxAge(purpose: ReauthPurpose) {
  return (
    REAUTH[purpose].seconds +
    AUTH_CALLBACK_WINDOW_SECONDS +
    REAUTH_COOKIE_MARGIN_SECONDS
  )
}

function secret() {
  const value = process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET
  if (!value) throw new Error('Authentication secret is required')
  return value
}

export async function encodeReauthIntent(
  purpose: ReauthPurpose,
  intent: ReauthIntent,
) {
  const {salt, seconds} = REAUTH[purpose]
  return encode({
    secret: secret(),
    salt,
    maxAge: seconds,
    token: {...intent, purpose: salt},
  })
}

export async function decodeReauthIntent(
  purpose: ReauthPurpose,
  value: string,
): Promise<ReauthIntent | null> {
  const {salt} = REAUTH[purpose]
  try {
    const token = await decode({token: value, secret: secret(), salt})
    if (
      token?.purpose !== salt ||
      typeof token.userId !== 'string' ||
      typeof token.email !== 'string' ||
      (token.locale !== 'en' && token.locale !== 'vi') ||
      !token.exp ||
      token.exp * 1000 <= Date.now()
    )
      return null
    return {userId: token.userId, email: token.email, locale: token.locale}
  } catch {
    return null
  }
}

type CookieStore = {
  get(name: string): {value: string} | undefined
  delete(name: string): unknown
}

const LOCALE_COOKIE = 'NEXT_LOCALE'
export function reauthIntentLocale(
  store: CookieStore,
  intent: ReauthIntent | null,
): ReauthLocale {
  if (intent) return intent.locale
  const value = store.get(LOCALE_COOKIE)?.value
  return value === 'en' || value === 'vi' ? value : 'en'
}

// Starting one verification drops the other's cookie, so more than one pending
// intent is not a state the app produces. It is refused rather than guessed.
async function pendingReauth(store: CookieStore) {
  const found = REAUTH_PURPOSES.filter(
    (purpose) => store.get(REAUTH[purpose].cookie)?.value,
  )
  const purpose = found[0]
  if (!purpose) return null
  const intent = await decodeReauthIntent(
    purpose,
    store.get(REAUTH[purpose].cookie)!.value,
  )
  return {purpose, intent: found.length === 1 ? intent : null, found}
}

/**
 * For the `signIn` callback of a Google sign-in. `null` means an ordinary
 * sign-in, `true` that the chosen account is the one that asked to be verified.
 * A string is where to send a refused attempt, which changes no session.
 */
export async function checkReauthSignIn(
  store: CookieStore,
  googleEmail: string | null | undefined,
  findUser: (id: string) => Promise<{email: string} | null | undefined>,
): Promise<true | string | null> {
  const pending = await pendingReauth(store)
  if (!pending) return null
  const {purpose, intent, found} = pending
  const locale = reauthIntentLocale(store, intent)
  const clear = () => {
    for (const name of found) store.delete(REAUTH[name].cookie)
  }
  if (!intent && found.length === 1) {
    clear()
    return REAUTH[purpose].expiredPath(locale)
  }
  const user = intent ? await findUser(intent.userId) : null
  if (
    !intent ||
    !user ||
    googleEmail !== intent.email ||
    user.email !== intent.email
  ) {
    clear()
    return REAUTH[purpose].failedPath(locale)
  }
  return true
}

/**
 * For the `jwt` callback of a Google sign-in: stamps the claim of the pending
 * purpose and consumes its intent. `false` means the session must be rejected.
 */
export async function applyReauthClaim(
  store: CookieStore,
  token: Partial<Record<(typeof REAUTH)[ReauthPurpose]['claim'], number>>,
  user: {id: string; email: string},
) {
  const pending = await pendingReauth(store)
  if (!pending) return true
  const {purpose, intent} = pending
  for (const found of pending.found) store.delete(REAUTH[found].cookie)
  if (!intent || intent.userId !== user.id || intent.email !== user.email)
    return false
  token[REAUTH[purpose].claim] = Date.now()
  return true
}

import 'server-only'
import {cookies} from 'next/headers'
import {signIn} from '~/auth'
import {
  encodeReauthIntent,
  REAUTH,
  REAUTH_PURPOSES,
  reauthCookieMaxAge,
  type ReauthPurpose,
} from './reauth'

/**
 * Sends the signed-in user to Google to prove the account again. The caller
 * must have authenticated `user` from the session, never from client input.
 */
export async function startReauthentication(
  purpose: ReauthPurpose,
  user: {id: string; email: string},
  locale: string,
) {
  const resolvedLocale = locale === 'vi' ? 'vi' : 'en'
  const {cookie, verifiedPath} = REAUTH[purpose]
  const intent = await encodeReauthIntent(purpose, {
    userId: user.id,
    email: user.email,
    locale: resolvedLocale,
  })
  const cookieStore = await cookies()
  for (const other of REAUTH_PURPOSES)
    if (other !== purpose) cookieStore.delete(REAUTH[other].cookie)
  cookieStore.set(cookie, intent, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: reauthCookieMaxAge(purpose),
  })
  await signIn(
    'google',
    {redirectTo: verifiedPath(resolvedLocale)},
    {
      prompt: 'select_account',
      max_age: '0',
      login_hint: user.email,
    },
  )
}

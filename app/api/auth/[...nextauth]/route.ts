import {cookies} from 'next/headers'
import type {NextRequest} from 'next/server'
import {handlers} from '~/auth'
import {
  decodeReauthIntent,
  REAUTH,
  REAUTH_PURPOSES,
  reauthIntentLocale,
  type ReauthIntent,
  type ReauthPurpose,
} from '~/lib/account/reauth'
import {isSameOriginRequest} from '~/lib/account/reauth-origin'

// Auth.js sends a cancelled Google sign-in to the login page. A verification
// goes back to the screen that started it instead. Nothing is signed in here.
export async function GET(request: NextRequest) {
  const {pathname, searchParams} = request.nextUrl
  if (pathname === '/api/auth/callback/google' && searchParams.has('error')) {
    const cookieStore = await cookies()
    const found: {
      purpose: ReauthPurpose
      intent: ReauthIntent | null
    }[] = []
    for (const purpose of REAUTH_PURPOSES) {
      const raw = cookieStore.get(REAUTH[purpose].cookie)?.value
      if (!raw) continue
      found.push({
        purpose,
        intent: await decodeReauthIntent(purpose, raw),
      })
    }
    if (found.length) {
      const chosen = found.find((entry) => entry.intent) ?? found[0]
      for (const {purpose} of found) cookieStore.delete(REAUTH[purpose].cookie)
      return new Response(null, {
        status: 302,
        headers: {
          Location: REAUTH[chosen.purpose].cancelledPath(
            reauthIntentLocale(cookieStore, chosen.intent),
          ),
        },
      })
    }
  }
  return handlers.GET(request)
}

export async function POST(request: NextRequest) {
  // An ordinary sign-in must not pick up a verification that was left
  // unfinished. Verifications start in a server action, not through this route.
  // A cross-site form POST must not destroy a pending verification either, so
  // only this app's own requests clear the cookies.
  const {pathname} = request.nextUrl
  if (
    (pathname.startsWith('/api/auth/signin/') ||
      pathname === '/api/auth/signout') &&
    isSameOriginRequest({
      site: request.headers.get('sec-fetch-site'),
      origin: request.headers.get('origin'),
      requestOrigin: request.nextUrl.origin,
      authUrl: process.env.AUTH_URL ?? process.env.NEXTAUTH_URL,
    })
  ) {
    const cookieStore = await cookies()
    for (const purpose of REAUTH_PURPOSES)
      cookieStore.delete(REAUTH[purpose].cookie)
  }
  return handlers.POST(request)
}

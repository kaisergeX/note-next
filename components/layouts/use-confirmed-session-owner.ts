'use client'

import {getSession, useSession} from 'next-auth/react'
import {useEffect, useState} from 'react'

// Every mounted caller shares one session read and one NextAuth recovery, so one
// return to the window does not become several overlapping requests.
let pendingRead: Promise<unknown> | undefined
let lastRecovery = 0

/** The session body, or `undefined` when the server gave no usable answer. */
function readSession() {
  pendingRead ??= fetch('/api/auth/session', {
    cache: 'no-store',
    credentials: 'same-origin',
    signal: AbortSignal.timeout(10000),
  })
    .then((response): Promise<unknown> | undefined =>
      response.ok ? response.json() : undefined,
    )
    .finally(() => {
      pendingRead = undefined
    })
  return pendingRead
}

/**
 * Gives NextAuth its session back after a failed read made it cache `null`,
 * which switches off its refetch on focus. `update()` leaves that cache `null`,
 * so a later sign-out goes unnoticed. `getSession()` announces the session, and
 * the provider answers by reading it into the cache.
 */
export function recoverSession() {
  if (Date.now() - lastRecovery <= 10000) return
  lastRecovery = Date.now()
  void getSession()
}

/**
 * Distinguishes a failed offline session fetch from a confirmed sign-out or
 * account switch. NextAuth beta returns `null` when `/api/auth/session` fails
 * to reach the server; callers must not unmount offline views or tear down
 * vault lifecycle listeners on transport failure.
 */
export function useConfirmedSessionOwner(initialOwnerId?: string) {
  const {data: session, status} = useSession()
  const [verifiedState, setVerifiedState] = useState<{
    initialOwnerId: string | undefined
    ownerId: string | null | undefined
  }>({initialOwnerId, ownerId: initialOwnerId})

  const liveOwnerId = !session?.error ? session?.user?.id : undefined
  const rememberedOwnerId =
    verifiedState.initialOwnerId === initialOwnerId
      ? verifiedState.ownerId
      : initialOwnerId

  useEffect(() => {
    if (liveOwnerId) {
      queueMicrotask(() =>
        setVerifiedState((current) =>
          current.initialOwnerId === initialOwnerId &&
          current.ownerId === liveOwnerId
            ? current
            : {initialOwnerId, ownerId: liveOwnerId},
        ),
      )
      return
    }
    if (status === 'loading') return

    let stopped = false
    let running = false
    let signedOut = false

    async function verify() {
      if (stopped || running) return
      if (!navigator.onLine) return
      running = true
      try {
        const data = await readSession()
        if (stopped) return
        if (data === null) {
          signedOut = true
          setVerifiedState({initialOwnerId, ownerId: null})
          return
        }
        if (!data || typeof data !== 'object' || Array.isArray(data)) return
        const hasError = 'error' in data && Boolean(data.error)
        const user = 'user' in data ? data.user : undefined
        const confirmed =
          !hasError &&
          user &&
          typeof user === 'object' &&
          'id' in user &&
          typeof user.id === 'string' &&
          user.id
            ? user.id
            : null
        signedOut = !confirmed
        setVerifiedState({initialOwnerId, ownerId: confirmed})
        if (confirmed) recoverSession()
      } catch {
        // Keep the last confirmed owner when the session check cannot reach the server.
      } finally {
        running = false
      }
    }

    const onOnline = () => void verify()
    // The server can be briefly unreachable while the browser stays online, and
    // NextAuth does not refetch on focus once it has cached no session. Ask
    // again when the user returns, unless the sign-out is already confirmed.
    const onReturn = () => {
      if (!signedOut && document.visibilityState === 'visible') void verify()
    }
    window.addEventListener('online', onOnline)
    window.addEventListener('focus', onReturn)
    document.addEventListener('visibilitychange', onReturn)
    void verify()
    return () => {
      stopped = true
      window.removeEventListener('online', onOnline)
      window.removeEventListener('focus', onReturn)
      document.removeEventListener('visibilitychange', onReturn)
    }
  }, [initialOwnerId, liveOwnerId, status])

  if (liveOwnerId) return liveOwnerId
  return rememberedOwnerId
}

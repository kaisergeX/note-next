'use client'

import {useEffect, useRef, useSyncExternalStore} from 'react'
import {
  installVaultLifecycle,
  lockForeignVault,
  lockVault,
} from '~/lib/notes/encryption/runtime'
import {useSession} from 'next-auth/react'
import {useRouter} from 'next/navigation'
import {useConfirmedSessionOwner} from './use-confirmed-session-owner'
import {
  ACCOUNT_EVENT_KEY,
  clearDeletedAccountBrowserData,
} from '~/lib/account/client-events'
import {usePersistStore} from '~/store'
import {
  pauseAccountDrafts,
  removeAccountRecovery,
} from '~/lib/notes/session-sync'

let pageOwners: {ownerId: string}[] = []
const pageOwnerListeners = new Set<() => void>()
const subscribePageOwner = (onChange: () => void) => {
  pageOwnerListeners.add(onChange)
  return () => {
    pageOwnerListeners.delete(onChange)
  }
}
const getPageOwner = () => pageOwners.at(-1)?.ownerId
const getServerPageOwner = () => undefined

/**
 * Registers the server-rendered owner of a mounted authenticated page so
 * AccountDataSync and NotePersistence can still act when /api/auth/session
 * fails from load. Confirmed sign-out (`null`) or switch always wins.
 */
export function useAccountPageOwner(ownerId?: string) {
  useEffect(() => {
    if (!ownerId) return
    const entry = {ownerId}
    pageOwners = [...pageOwners, entry]
    pageOwnerListeners.forEach((onChange) => onChange())
    return () => {
      pageOwners = pageOwners.filter((item) => item !== entry)
      pageOwnerListeners.forEach((onChange) => onChange())
    }
  }, [ownerId])
}

export function usePageOwner() {
  return useSyncExternalStore(
    subscribePageOwner,
    getPageOwner,
    getServerPageOwner,
  )
}

export default function AccountDataSync() {
  const router = useRouter()
  const {data: session} = useSession()
  const confirmedOwner = useConfirmedSessionOwner()
  const pageOwner = usePageOwner()
  const id = confirmedOwner ?? undefined
  // A failed session check returns `undefined`, not `null`: keep handling
  // cross-tab events for the server-rendered owner while offline/503.
  const eventOwnerId = confirmedOwner === undefined ? pageOwner : id
  const email = session?.user?.email
  const previousOwner = useRef<string | undefined>(undefined)
  const knownOwner = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (confirmedOwner !== undefined) {
      if (
        knownOwner.current &&
        knownOwner.current !== (confirmedOwner ?? undefined)
      )
        void lockVault(knownOwner.current)
      lockForeignVault(confirmedOwner)
      knownOwner.current = confirmedOwner ?? undefined
    } else if (eventOwnerId) {
      knownOwner.current = eventOwnerId
    }
  }, [confirmedOwner, eventOwnerId])
  useEffect(() => {
    if (previousOwner.current && previousOwner.current !== id)
      void lockVault(previousOwner.current)
    previousOwner.current = id
    if (id) return installVaultLifecycle(id)
  }, [id])
  useEffect(() => {
    async function onStorage(event: StorageEvent) {
      if (event.key !== ACCOUNT_EVENT_KEY || !event.newValue || !eventOwnerId)
        return
      try {
        const value: unknown = JSON.parse(event.newValue)
        if (
          !value ||
          typeof value !== 'object' ||
          !('ownerId' in value) ||
          value.ownerId !== eventOwnerId ||
          !('type' in value)
        )
          return
        if (value.type === 'trash-updated') {
          router.refresh()
          return
        }
        if (value.type !== 'notes-trashed' && value.type !== 'account-deleted')
          return
        if (value.type === 'account-deleted') {
          let localRecoveryFailed = false
          try {
            await removeAccountRecovery(eventOwnerId)
          } catch {
            localRecoveryFailed = true
          }
          usePersistStore.getState().setMutateNoteData(undefined)
          clearDeletedAccountBrowserData(email)
          const locale = document.documentElement.lang === 'vi' ? 'vi' : 'en'
          window.location.replace(
            `/${locale}/account-deleted${localRecoveryFailed ? '?localRecovery=failed' : ''}`,
          )
        } else {
          // Lock first: encrypted edits must be saved before reloading, and a
          // blocked lock must leave the ordinary draft controllers running.
          if (!(await lockVault(eventOwnerId, false))) return
          if (await pauseAccountDrafts(eventOwnerId)) window.location.reload()
        }
      } catch {
        /* Ignore malformed cross-tab messages. */
      }
    }
    window.addEventListener('storage', onStorage)
    return () => window.removeEventListener('storage', onStorage)
  }, [eventOwnerId, email, router])
  return null
}

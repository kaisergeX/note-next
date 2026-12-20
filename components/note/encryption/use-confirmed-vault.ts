'use client'

import {useCallback, useEffect, useRef, useState} from 'react'
import {VaultAuthenticationRequired} from '~/lib/notes/encryption/passkey'
import {lockVault, type ConfirmedVault} from '~/lib/notes/encryption/runtime'
import {EncryptedAccountChangedError} from '~/lib/notes/encryption/sync'
import {encryptedFetch} from '~/lib/notes/encryption/vault-client'
import {
  cacheConfirmedVault,
  clearUnusedCachedVault,
  getCachedVault,
  parseConfirmedVault,
} from '~/lib/notes/encryption/storage'

export function useConfirmedVault(ownerId: string) {
  const [vault, setVault] = useState<ConfirmedVault | null>()
  const [passkeysConfigured, setPasskeysConfigured] = useState<boolean | null>(
    null,
  )
  const [failed, setFailed] = useState(false)
  const [signedOut, setSignedOut] = useState(false)
  const [accountChanged, setAccountChanged] = useState(false)
  const [refreshFailed, setRefreshFailed] = useState(false)
  const [offline, setOffline] = useState(false)
  const alive = useRef(false)
  const loadedVault = useRef<ConfirmedVault | null | undefined>(undefined)
  const refreshSeq = useRef(0)
  const latestRefresh = useRef<Promise<{
    vault: ConfirmedVault | null
    cached?: boolean
  }> | null>(null)
  const latestOnlineSeq = useRef(0)
  const latestOnline = useRef<{
    seq: number
    vault: ConfirmedVault | null
  } | null>(null)
  const cacheWrites = useRef(Promise.resolve())

  const refresh = useCallback(
    async (
      requireOnline = false,
      validate?: (vault: ConfirmedVault | null) => void | Promise<void>,
    ) => {
      const seq = ++refreshSeq.current
      const onlineAtStart = latestOnlineSeq.current
      const run = (async () => {
        let res: Response
        let body:
          | {
              status: string
              vault: ConfirmedVault | null
              passkeysConfigured?: boolean
            }
          | undefined
        try {
          res = await encryptedFetch(ownerId, '/api/note-vault')
          if (res.status >= 500) throw new Error('Vault server error')
          // A body that stalls past the deadline is no answer either.
          if (res.ok) body = await res.json()
        } catch (error) {
          if (requireOnline || error instanceof SyntaxError) throw error
          const cached = await getCachedVault(ownerId)
          if (!cached) throw error
          if (
            alive.current &&
            seq === refreshSeq.current &&
            latestOnlineSeq.current === onlineAtStart
          ) {
            loadedVault.current = cached
            setVault(cached)
            setOffline(true)
            setFailed(false)
            setRefreshFailed(false)
          }
          return {vault: cached, cached: true}
        }
        if (res.status === 401) throw new VaultAuthenticationRequired()
        if (res.status === 409) {
          if (alive.current) setAccountChanged(true)
          void lockVault(ownerId, false)
          throw new EncryptedAccountChangedError()
        }
        if (!body) throw new Error('Vault unavailable')
        const {status, vault: row} = body
        if (status !== 'success') throw new Error('Vault unavailable')
        let next: ConfirmedVault | null = null
        if (row !== null) {
          next = parseConfirmedVault(
            {
              id: row.id,
              ownerId: row.ownerId,
              revision: row.revision,
              setupId: row.setupId,
              lastOperationId: row.lastOperationId,
              authorizationVersion: row.authorizationVersion,
              authorization: row.authorization,
              primaryWrapper: row.primaryWrapper,
              recoveryWrapper: row.recoveryWrapper,
            },
            ownerId,
          )
          await validate?.(next)
        } else {
          await validate?.(null)
        }
        if (alive.current && seq > latestOnlineSeq.current) {
          latestOnlineSeq.current = seq
          latestOnline.current = {seq, vault: next}
          loadedVault.current = next
          setVault(next)
          if (typeof body.passkeysConfigured === 'boolean')
            setPasskeysConfigured(body.passkeysConfigured)
          setOffline(false)
          setFailed(false)
          setSignedOut(false)
          setAccountChanged(false)
          setRefreshFailed(false)
          // The copy only serves offline use; failing to store it must not hide
          // the vault the server just returned.
          const write = cacheWrites.current.then(async () => {
            if (!alive.current || latestOnlineSeq.current !== seq) return
            if (next) await cacheConfirmedVault(next).catch(() => {})
            else await clearUnusedCachedVault(ownerId).catch(() => {})
          })
          cacheWrites.current = write.catch(() => {})
          await write
        }
        return {vault: next, cached: false}
      })()
      latestRefresh.current = run
      const result = await run
      if (seq !== refreshSeq.current && latestRefresh.current) {
        let current: {
          vault: ConfirmedVault | null
          cached?: boolean
        } | null = null
        try {
          current = await latestRefresh.current
        } catch (error) {
          // A newer failure does not discard an older validated online answer.
          if (result.cached) throw error
        }
        if (current && !(requireOnline && current.cached)) {
          await validate?.(current.vault)
          return current.vault
        }
        const applied = latestOnline.current
        if (applied) {
          if (applied.seq !== seq) await validate?.(applied.vault)
          return applied.vault
        }
        return result.vault
      }
      return result.vault
    },
    [ownerId],
  )

  useEffect(() => {
    alive.current = true
    const read = () =>
      void refresh().catch((error) => {
        if (!alive.current) return
        setSignedOut(error instanceof VaultAuthenticationRequired)
        setAccountChanged(error instanceof EncryptedAccountChangedError)
        // Keep an already-loaded vault (including `null` during first-time
        // setup) and any open editor mounted on a transient reconnect/server
        // error; show a non-blocking notice instead.
        if (loadedVault.current !== undefined) setRefreshFailed(true)
        else setFailed(true)
      })
    read()
    window.addEventListener('online', read)
    return () => {
      alive.current = false
      window.removeEventListener('online', read)
    }
  }, [refresh])

  return {
    vault,
    passkeysConfigured,
    failed,
    setFailed,
    signedOut,
    setSignedOut,
    accountChanged,
    setAccountChanged,
    refreshFailed,
    setRefreshFailed,
    offline,
    alive,
    refresh,
  }
}

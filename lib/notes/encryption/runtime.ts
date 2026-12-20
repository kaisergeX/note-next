'use client'

import {useSyncExternalStore} from 'react'
import type {VaultAuthorization} from './authorization'
import type {VaultWrapper} from './protocol'

export type ConfirmedVault = {
  id: string
  ownerId: string
  revision: string
  setupId: string
  lastOperationId: string
  authorizationVersion?: 0 | 1
  authorization?: VaultAuthorization | null
  primaryWrapper: VaultWrapper
  recoveryWrapper: VaultWrapper
}

type State = 'locked' | 'unlocked' | 'locking' | 'blocked'
let epoch = 0
let session: {ownerId: string; vaultId: string; root: CryptoKey} | null = null
let releaseSessionLifecycle: (() => void) | null = null
const lifecycles = new Map<string, {refs: number; stop: () => void}>()
const discardedEpochs = new Set<number>()
const ownerEpochs = new Map<string, Set<number>>()
const pendingLocks = new Map<string, Promise<boolean>>()
const pendingLockStates = new Map<string, {discarded: boolean}>()
const blockedCheckpoints = new Map<string, (() => Promise<void>)[]>()
const listeners = new Set<() => void>()
type CheckpointState = {isDirty(): boolean; isMounted(): boolean}
const checkpoints = new Map<
  () => Promise<void>,
  {ownerId: string; state?: CheckpointState}
>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
function publish() {
  for (const listener of listeners) listener()
}

export const currentVaultEpoch = () => epoch
export const isVaultEpochDiscarded = (value: number) =>
  discardedEpochs.has(value)

// How long a passkey prompt may keep the page hidden: twice the prompt's own 60
// second timeout, so a slow confirmation can finish, and well inside the
// server's 5 minute challenge.
export const CEREMONY_HIDDEN_LIMIT_MS = 2 * 60_000
const IDLE_LOCK_MS = 15 * 60_000

const ceremonies = new Map<AbortController, string>()

export type VaultTask = ReturnType<typeof startVaultTask>

// Work the user started on a vault. Hiding the page cancels it, except while its
// own passkey prompt is open, and so does locking the vault for any other reason.
export function startVaultTask(ownerId: string) {
  const controller = new AbortController()
  const {signal} = controller
  let prompting = false
  let hiddenAt: number | null = null
  let limit: ReturnType<typeof setTimeout> | undefined
  const cancel = () => controller.abort()
  const visibility = () => {
    clearTimeout(limit)
    if (!prompting) {
      if (document.hidden) cancel()
    } else if (document.hidden) {
      hiddenAt ??= Date.now()
      limit = setTimeout(
        cancel,
        CEREMONY_HIDDEN_LIMIT_MS - (Date.now() - hiddenAt),
      )
    } else {
      // A sleeping device may not have run the timer.
      if (hiddenAt && Date.now() - hiddenAt >= CEREMONY_HIDDEN_LIMIT_MS)
        cancel()
      hiddenAt = null
    }
  }
  const shown = () =>
    new Promise<void>((resolve) => {
      const settle = () => {
        if (document.hidden && !signal.aborted) return
        document.removeEventListener('visibilitychange', settle)
        signal.removeEventListener('abort', settle)
        resolve()
      }
      document.addEventListener('visibilitychange', settle)
      signal.addEventListener('abort', settle)
      settle()
    })
  const check = () => {
    if (signal.aborted || document.hidden) throw new Error('Interrupted')
  }
  ceremonies.set(controller, ownerId)
  document.addEventListener('visibilitychange', visibility)
  return {
    ownerId,
    signal,
    check,
    cancel,
    // Returns only to a visible page. `discard` clears what the prompt handed
    // out when the task was cancelled meanwhile.
    async prompt<T>(run: () => Promise<T>, discard?: (value: T) => void) {
      check()
      prompting = true
      try {
        const value = await run()
        try {
          await shown()
          check()
        } catch (error) {
          discard?.(value)
          throw error
        }
        return value
      } finally {
        prompting = false
        hiddenAt = null
        clearTimeout(limit)
      }
    },
    end() {
      ceremonies.delete(controller)
      clearTimeout(limit)
      document.removeEventListener('visibilitychange', visibility)
    },
  }
}

export function activateVault(
  ownerId: string,
  vaultId: string,
  root: CryptoKey,
  expectedEpoch: number,
) {
  if (
    expectedEpoch !== epoch ||
    document.hidden ||
    pendingLocks.has(ownerId) ||
    blockedCheckpoints.has(ownerId) ||
    (session && (session.ownerId !== ownerId || session.vaultId !== vaultId))
  )
    throw new Error('Unlock expired')
  // Re-verifying credentials for this already active vault must not invalidate
  // the editor's captured epoch or replace its non-extractable root reference.
  if (session) return
  epoch++
  session = {ownerId, vaultId, root}
  releaseSessionLifecycle = retainVaultLifecycle(ownerId)
  const epochs = ownerEpochs.get(ownerId) ?? new Set<number>()
  epochs.add(epoch)
  ownerEpochs.set(ownerId, epochs)
  publish()
}
export function getVaultRoot(ownerId: string, vaultId: string) {
  return session?.ownerId === ownerId && session.vaultId === vaultId
    ? session.root
    : null
}
export function useVaultUnlocked(ownerId: string, vaultId: string) {
  return useSyncExternalStore(
    subscribe,
    () => Boolean(getVaultRoot(ownerId, vaultId)),
    () => false,
  )
}
export function useUnlockedVaultId(ownerId: string) {
  return useSyncExternalStore(
    subscribe,
    () => (session?.ownerId === ownerId ? session.vaultId : null),
    () => null,
  )
}
export function useLockState(ownerId: string) {
  return useSyncExternalStore(
    subscribe,
    (): State => {
      if (pendingLocks.has(ownerId)) return 'locking'
      if (blockedCheckpoints.has(ownerId)) return 'blocked'
      return session?.ownerId === ownerId ? 'unlocked' : 'locked'
    },
    () => 'locked' as State,
  )
}
// Each lock that cannot save makes a new list, which tells one episode from the
// next.
export function useBlockedEdits(ownerId: string) {
  return useSyncExternalStore(
    subscribe,
    () => blockedCheckpoints.get(ownerId) ?? null,
    () => null,
  )
}
export function registerVaultCheckpoint(
  ownerId: string,
  flush: () => Promise<void>,
  state?: CheckpointState,
) {
  checkpoints.set(flush, {ownerId, state})
  return () => {
    checkpoints.delete(flush)
  }
}
// Includes unmounted and blocked checkpoints: unloading the document would lose
// the only copy of their edits.
export const hasUnsavedVaultEdits = () =>
  [...checkpoints.values()].some(({state}) => state?.isDirty())
// Only mounted editors can hold up in-app navigation. Unmounted and blocked
// checkpoints stay in memory across it.
const mountedDirtyCheckpoints = () =>
  [...checkpoints]
    .filter(([, {state}]) => state?.isDirty() && state.isMounted())
    .map(([flush]) => flush)
export const hasMountedVaultEdits = () => mountedDirtyCheckpoints().length > 0
export async function flushMountedVaultEdits() {
  const results = await Promise.allSettled(
    mountedDirtyCheckpoints().map((flush) => Promise.resolve().then(flush)),
  )
  return results.every((result) => result.status === 'fulfilled')
}
// Cancels what this tab holds only in memory: a prompt in flight, typed secrets
// and setup keys. The page going out of sight does not come through here.
function revokeSecrets(ownerId: string) {
  for (const [ceremony, owner] of ceremonies)
    if (owner === ownerId) ceremony.abort()
  if (typeof window !== 'undefined')
    window.dispatchEvent(
      new CustomEvent('eton-vault-revoked', {detail: ownerId}),
    )
}
function endSessionLifecycle() {
  const release = releaseSessionLifecycle
  releaseSessionLifecycle = null
  release?.()
}
export function lockForeignVault(confirmedOwnerId: string | null) {
  if (session && session.ownerId !== confirmedOwnerId)
    void lockVault(session.ownerId)
}
export function lockVault(
  ownerId: string,
  broadcast = true,
  // Only the page going out of sight, which a passkey prompt can cause itself.
  backgrounded = false,
): Promise<boolean> {
  if (broadcast && typeof window !== 'undefined') {
    try {
      localStorage.setItem(
        'eton-vault-lock',
        JSON.stringify([ownerId, crypto.randomUUID()]),
      )
    } catch {
      /* Storage may be unavailable. */
    }
  }
  if (!backgrounded) revokeSecrets(ownerId)
  const pending = pendingLocks.get(ownerId)
  if (pending) return pending
  if (!session || session.ownerId === ownerId) {
    epoch++
    session = null
    endSessionLifecycle()
  }
  // Capture callbacks before subscribers unmount the editing surface. Each
  // callback retains the key needed to seal its own draft after locking.
  const tasks =
    blockedCheckpoints.get(ownerId) ??
    [...checkpoints]
      .filter(([, checkpoint]) => checkpoint.ownerId === ownerId)
      .map(([flush]) => flush)
  const lockState = {discarded: false}
  const lock = Promise.allSettled(
    tasks.map((flush) => Promise.resolve().then(flush)),
  ).then((results) => {
    const failed = lockState.discarded
      ? []
      : tasks.filter((task, index) => {
          if (results[index].status === 'rejected') return true
          checkpoints.delete(task)
          return false
        })
    if (failed.length) blockedCheckpoints.set(ownerId, failed)
    else blockedCheckpoints.delete(ownerId)
    pendingLockStates.delete(ownerId)
    pendingLocks.delete(ownerId)
    publish()
    return failed.length === 0
  })
  pendingLockStates.set(ownerId, lockState)
  pendingLocks.set(ownerId, lock)
  if (typeof window !== 'undefined')
    window.dispatchEvent(
      new CustomEvent('eton-vault-invalidated', {detail: ownerId}),
    )
  publish()
  return lock
}
function discardOwnerEpochs(ownerId: string) {
  const epochs = ownerEpochs.get(ownerId)
  if (!epochs) return
  for (const value of epochs) discardedEpochs.add(value)
  ownerEpochs.delete(ownerId)
}
export function discardBlockedEdits(ownerId: string) {
  const blocked = blockedCheckpoints.get(ownerId)
  if (!blocked || pendingLocks.has(ownerId)) return
  if (!session) epoch++
  discardOwnerEpochs(ownerId)
  for (const task of blocked) checkpoints.delete(task)
  blockedCheckpoints.delete(ownerId)
  publish()
}
// The account's browser data is being removed, so nothing is left to save,
// including edits no lock has tried to checkpoint yet.
export function discardVaultEdits(ownerId: string) {
  discardOwnerEpochs(ownerId)
  const pendingLock = pendingLockStates.get(ownerId)
  if (pendingLock) pendingLock.discarded = true
  const blocked = blockedCheckpoints.get(ownerId)
  if (blocked) for (const task of blocked) checkpoints.delete(task)
  blockedCheckpoints.delete(ownerId)
  for (const [task, checkpoint] of checkpoints)
    if (checkpoint.ownerId === ownerId) checkpoints.delete(task)
  revokeSecrets(ownerId)
  if (session?.ownerId === ownerId) {
    discardedEpochs.add(epoch)
    epoch++
    session = null
    endSessionLifecycle()
  }
  publish()
}
function createVaultLifecycle(ownerId: string) {
  let idle: ReturnType<typeof setTimeout> | undefined
  const lockHere = () => {
    void lockVault(ownerId, false)
  }
  let lastActivity = Date.now()
  const expireIdle = () => {
    if (Date.now() - lastActivity < IDLE_LOCK_MS) return false
    // Locking a locked or blocked vault again would redraw what the user is
    // about to press.
    if (session?.ownerId === ownerId) lockHere()
    else revokeSecrets(ownerId)
    return true
  }
  // One timer per idle period, so each event of a long scroll only reads the
  // clock.
  const arm = (delay: number) => {
    idle = setTimeout(() => {
      const left = lastActivity + IDLE_LOCK_MS - Date.now()
      if (left > 0) return arm(left)
      idle = undefined
      expireIdle()
    }, delay)
  }
  const activity = () => {
    // A sleeping device may not have run the timer.
    expireIdle()
    lastActivity = Date.now()
    if (idle === undefined) arm(IDLE_LOCK_MS)
  }
  // Not `scroll`, which the app also causes itself, and not mouse movement.
  const scrolling = ['wheel', 'touchstart', 'touchmove'] as const
  const inputs = ['pointerdown', 'keydown', 'input'] as const
  const visibility = () => {
    if (document.hidden) {
      // A sleeping device may not have run the idle timer while visible.
      if (!expireIdle()) void lockVault(ownerId, false, true)
      // Leaving is something the user did: the idle limit counts from here, so
      // time spent reading does not cut short what is kept for the trip.
      lastActivity = Date.now()
    } else activity()
  }
  const restored = (event: PageTransitionEvent) => {
    if (event.persisted) lockHere()
  }
  const sibling = (event: StorageEvent) => {
    if (event.key !== 'eton-vault-lock' || !event.newValue) return
    try {
      if (JSON.parse(event.newValue)[0] === ownerId) lockHere()
    } catch {
      /* Ignore malformed events. */
    }
  }
  activity()
  document.addEventListener('visibilitychange', visibility)
  window.addEventListener('pagehide', lockHere)
  window.addEventListener('pageshow', restored)
  window.addEventListener('storage', sibling)
  // Captured, so a surface that stops these events cannot hide them.
  for (const type of inputs)
    window.addEventListener(type, activity, {capture: true})
  for (const type of scrolling)
    window.addEventListener(type, activity, {capture: true, passive: true})
  return () => {
    clearTimeout(idle)
    document.removeEventListener('visibilitychange', visibility)
    window.removeEventListener('pagehide', lockHere)
    window.removeEventListener('pageshow', restored)
    window.removeEventListener('storage', sibling)
    for (const type of inputs)
      window.removeEventListener(type, activity, {capture: true})
    for (const type of scrolling)
      window.removeEventListener(type, activity, {capture: true})
  }
}
/**
 * Holds a reference to the owner's lifecycle listeners without locking on
 * cleanup (for mounted views showing setup keys or typed secrets before unlock,
 * and for active vault sessions regardless of `/api/auth/session`).
 */
export function retainVaultLifecycle(ownerId: string) {
  if (
    typeof window === 'undefined' ||
    typeof document === 'undefined' ||
    typeof document.addEventListener !== 'function'
  )
    return () => {}
  let entry = lifecycles.get(ownerId)
  if (!entry) {
    entry = {refs: 0, stop: createVaultLifecycle(ownerId)}
    lifecycles.set(ownerId, entry)
  }
  entry.refs++
  let released = false
  return () => {
    if (released) return
    released = true
    const current = lifecycles.get(ownerId)
    if (!current || current !== entry) return
    current.refs--
    if (current.refs === 0) {
      current.stop()
      lifecycles.delete(ownerId)
    }
  }
}
export function installVaultLifecycle(ownerId: string) {
  const release = retainVaultLifecycle(ownerId)
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    release()
    void lockVault(ownerId, false)
  }
}

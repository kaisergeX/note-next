'use client'

import {useEffect, useLayoutEffect, useRef, useState} from 'react'
import {useTranslations} from 'next-intl'
import {z} from 'zod'
import {
  createReplacementCandidate,
  confirmReplacement,
  replacementCandidateSchema,
  vaultCandidateSchema,
  type ReplacementCandidate,
  type VaultCandidate,
} from '~/lib/notes/encryption/candidate'
import {
  canonicalIdSchema,
  vaultWrapperSchema,
} from '~/lib/notes/encryption/protocol'
import {
  authorizationSchema,
  replacementIntentDigest,
  type SignedReplacement,
} from '~/lib/notes/encryption/authorization'
import {
  assertPasskey,
  PasskeyUnavailable,
  type UnusedPasskey,
} from '~/lib/notes/encryption/passkey'
import {
  decodeRecoveryKey,
  importRoot,
  unwrapRoot,
} from '~/lib/notes/encryption/crypto'
import {
  clearCorruptReplacementIntent,
  clearReplacementIntent,
  CorruptReplacementIntentError,
  getReplacementIntent,
  provisionalVaultKey,
  ReplacementPendingError,
  saveReplacementIntent,
} from '~/lib/notes/encryption/storage'
import {
  fetchVaultOperation,
  patchVaultReplacement,
  receiptSchema,
} from '~/lib/notes/encryption/vault-client'
import {
  activateVault,
  currentVaultEpoch,
  type ConfirmedVault,
  type VaultTask,
} from '~/lib/notes/encryption/runtime'
import type {SetupStage} from './setup-scene'
import type {SetupSecretName} from './vault-setup'

// An earlier client may have submitted a replacement before writes closed.
export const replacementSchema = z.strictObject({
  operationId: canonicalIdSchema,
  expectedRevision: canonicalIdSchema,
  primaryWrapper: vaultWrapperSchema,
  submitted: z.boolean(),
})

export class StorageWriteError extends Error {}

// How long unsaved setup keys stay in memory for a page that is out of sight.
const HIDDEN_KEYS_LIMIT_MS = 5 * 60_000

export function removeSessionItem(key: string) {
  try {
    sessionStorage.removeItem(key)
  } catch {
    // Best-effort cleanup; in-memory state has already moved on.
  }
}

export type ReplacementClearedReason = 'hidden' | 'locked' | 'closed' | null

export type VaultSecretsCallbacks = {
  onError: (message: string) => void
  onOwnerReset: () => void
  onClearFocus: () => void
  onCancelTask: () => void
}

export function hasVaultBrowserSupport() {
  return (
    typeof crypto !== 'undefined' &&
    Boolean(crypto.subtle) &&
    typeof navigator !== 'undefined' &&
    Boolean(navigator.locks)
  )
}

export type ReplacementTranslate = (
  key:
    | 'browserUnsupported'
    | 'failed'
    | 'replacementActive'
    | 'replacementChanged'
    | 'replacementHistorical'
    | 'replacementPasskeyExpired'
    | 'replacementStale'
    | 'replacementUnconfirmed',
) => string

export type VaultSecretsHandle = ReturnType<typeof useVaultSecrets>

export async function runReconcileSignedReplacement({
  ownerId,
  request,
  current,
  fresh = false,
  secrets,
  onRefresh,
  onMessage,
  onFocusUnlock,
  t,
}: {
  ownerId: string
  request: SignedReplacement
  current: VaultTask
  fresh?: boolean
  secrets: VaultSecretsHandle
  onRefresh: (requireOnline?: boolean) => Promise<ConfirmedVault | null>
  onMessage: (message: string) => void
  onFocusUnlock: () => void
  t: ReplacementTranslate
}) {
  const result = await fetchVaultOperation(ownerId, request.operationId)
  current.check()
  if (
    result.status !== 'success' ||
    !result.vault ||
    result.vault.ownerId !== ownerId ||
    result.vault.id !== request.vaultId
  )
    throw new Error('Replacement status unavailable')
  if (!result.receipt) {
    await onRefresh(true)
    current.check()
    onMessage(
      t(
        result.vault.revision === request.expectedRevision
          ? 'replacementUnconfirmed'
          : 'replacementStale',
      ),
    )
    return
  }
  const receipt = receiptSchema.parse(result.receipt)
  const {signature: _signature, ...intent} = request
  if (
    receipt.operationId !== request.operationId ||
    receipt.intentDigest !== (await replacementIntentDigest(intent))
  )
    throw new Error('Receipt mismatch')
  const confirmed = await onRefresh(true)
  current.check()
  if (
    !confirmed ||
    confirmed.ownerId !== ownerId ||
    confirmed.id !== request.vaultId
  )
    throw new Error('Vault unavailable')
  const isCurrent =
    confirmed.revision === receipt.appliedRevision &&
    JSON.stringify(vaultWrapperSchema.parse(confirmed.primaryWrapper)) ===
      JSON.stringify(request.primaryWrapper)
  await clearReplacementIntent(ownerId, request)
  current.check()
  secrets.setSignedReplacement(null)
  if (isCurrent && fresh) {
    secrets.setRecovery(false)
    secrets.setReplaceAuth('primary')
    secrets.setReveal(false)
    onFocusUnlock()
    onMessage(t('replacementChanged'))
  } else {
    onMessage(t(isCurrent ? 'replacementActive' : 'replacementHistorical'))
  }
}

export async function runSendSignedReplacement({
  ownerId,
  request,
  current,
  fresh = false,
  secrets,
  onRefresh,
  onError,
  onMessage,
  onFocusUnlock,
  t,
}: {
  ownerId: string
  request: SignedReplacement
  current: VaultTask
  fresh?: boolean
  secrets: VaultSecretsHandle
  onRefresh: (requireOnline?: boolean) => Promise<ConfirmedVault | null>
  onError: (message: string) => void
  onMessage: (message: string) => void
  onFocusUnlock: () => void
  t: ReplacementTranslate
}) {
  current.check()
  const binding = request.primaryWrapper.passkeyBinding
  let status = await patchVaultReplacement(ownerId, request)
  current.check()
  if (binding && status === 'passkey_assertion_required') {
    try {
      const output = await assertPasskey(request.vaultId, binding, current)
      output.fill(0)
    } catch (err) {
      if (!(err instanceof PasskeyUnavailable)) throw err
      return onError(t('replacementPasskeyExpired'))
    }
    current.check()
    status = await patchVaultReplacement(ownerId, request)
    current.check()
  }
  if (status === 'passkey_unavailable')
    return onError(t('replacementPasskeyExpired'))
  if (
    status === 'disabled' ||
    status === 'invalid_input' ||
    status === 'retryable_error'
  )
    return onError(t('failed'))
  await runReconcileSignedReplacement({
    ownerId,
    request,
    current,
    fresh,
    secrets,
    onRefresh,
    onMessage,
    onFocusUnlock,
    t,
  })
}

export async function unwrapVaultRoot({
  vault,
  method,
  entry,
  current,
}: {
  vault: ConfirmedVault | null
  method: 'primary' | 'recovery'
  entry: string
  current: VaultTask
}) {
  if (!vault) throw new Error('Missing vault')
  const secret =
    method === 'recovery'
      ? await decodeRecoveryKey(entry)
      : vault.primaryWrapper.purpose === 'passkey'
        ? await assertPasskey(
            vault.id,
            vault.primaryWrapper.passkeyBinding!,
            current,
          )
        : entry
  try {
    return await unwrapRoot(
      method === 'recovery' ? vault.recoveryWrapper : vault.primaryWrapper,
      secret,
    )
  } finally {
    if (secret instanceof Uint8Array) secret.fill(0)
  }
}

export async function runUnlockVault({
  ownerId,
  vault,
  active,
  current,
  secrets,
  onError,
  t,
}: {
  ownerId: string
  vault: ConfirmedVault | null
  active: boolean
  current: VaultTask
  secrets: Pick<VaultSecretsHandle, 'entry' | 'recovery'>
  onError: (message: string) => void
  t: ReplacementTranslate
}) {
  if (!vault || active) return
  if (!hasVaultBrowserSupport()) return onError(t('browserUnsupported'))
  const raw = await unwrapVaultRoot({
    vault,
    method: secrets.recovery ? 'recovery' : 'primary',
    entry: secrets.entry,
    current,
  })
  const epoch = currentVaultEpoch()
  try {
    const root = await importRoot(raw)
    current.check()
    activateVault(ownerId, vault.id, root, epoch)
  } finally {
    raw.fill(0)
  }
}

export async function runForgetReplacementIntent({
  ownerId,
  request,
  current,
  secrets,
  onRefresh,
  onMessage,
  message,
}: {
  ownerId: string
  request: SignedReplacement | null
  current: VaultTask
  secrets: Pick<
    VaultSecretsHandle,
    'setSignedReplacement' | 'setCorruptReplacement'
  >
  onRefresh: (requireOnline?: boolean) => Promise<ConfirmedVault | null>
  onMessage: (message: string) => void
  message: string
}) {
  await onRefresh(true)
  current.check()
  if (request) {
    await clearReplacementIntent(ownerId, request)
    current.check()
    secrets.setSignedReplacement(null)
  } else {
    await clearCorruptReplacementIntent(ownerId)
    current.check()
    secrets.setCorruptReplacement(false)
  }
  onMessage(message)
}

export async function runBeginReplacementDraft({
  vault,
  method,
  authMethod,
  current,
  unusedPasskey,
  secrets,
  onError,
  onFocusConfirm,
  t,
}: {
  vault: ConfirmedVault | null
  method: 'passphrase' | 'passkey'
  authMethod: 'primary' | 'recovery'
  current: VaultTask
  unusedPasskey: UnusedPasskey
  secrets: VaultSecretsHandle
  onError: (message: string) => void
  onFocusConfirm: () => void
  t: ReplacementTranslate
}) {
  if (!hasVaultBrowserSupport()) return onError(t('browserUnsupported'))
  if (
    !vault ||
    vault.authorizationVersion !== 1 ||
    secrets.signedReplacement ||
    secrets.corruptReplacement ||
    secrets.replacement ||
    secrets.activeReplacementDraft
  )
    return
  const authorization = authorizationSchema.parse(vault.authorization)
  const raw = await unwrapVaultRoot({
    vault,
    method: authMethod,
    entry: secrets.entry,
    current,
  })
  try {
    current.check()
    const created = await createReplacementCandidate(
      raw,
      {...vault, authorization},
      method,
      () => current.check(),
      {task: current, unused: unusedPasskey},
    )
    current.check()
    onFocusConfirm()
    secrets.setReplacementReveal(false)
    secrets.setPhraseReveal(true)
    secrets.setReplacementClearedReason(null)
    secrets.clearCopyTimer()
    secrets.setCopy(null)
    secrets.saveReplacementDraft(created.candidate)
    secrets.setPhrase(created.passphrase)
    secrets.setEntry('')
    secrets.setReplacementEntry('')
  } finally {
    raw.fill(0)
  }
}

export async function runSubmitReplacementDraft({
  ownerId,
  current,
  secrets,
  onRefresh,
  onError,
  onMessage,
  onFocusCancel,
  onFocusUnlock,
  t,
}: {
  ownerId: string
  current: VaultTask
  secrets: VaultSecretsHandle
  onRefresh: (requireOnline?: boolean) => Promise<ConfirmedVault | null>
  onError: (message: string) => void
  onMessage: (message: string) => void
  onFocusCancel: () => void
  onFocusUnlock: () => void
  t: ReplacementTranslate
}) {
  const draft = secrets.activeReplacementDraft
  if (!draft || secrets.signedReplacement) return
  let secret: string | Uint8Array = secrets.replacementEntry
  if (draft.primaryWrapper.purpose === 'passkey') {
    try {
      secret = await assertPasskey(
        draft.vaultId,
        draft.primaryWrapper.passkeyBinding!,
        current,
      )
    } catch (err) {
      if (!(err instanceof PasskeyUnavailable)) throw err
      onFocusCancel()
      secrets.saveReplacementDraft({...draft, passkeyExpired: true})
      return
    }
  }
  try {
    const request = await confirmReplacement(draft, secret)
    current.check()
    try {
      await saveReplacementIntent(request, () => current.check())
    } catch (err) {
      if (err instanceof CorruptReplacementIntentError) {
        secrets.setCorruptReplacement(true)
        secrets.clearDraftSecrets()
        return
      }
      if (!(err instanceof ReplacementPendingError)) throw err
      const existing = await getReplacementIntent(ownerId)
      current.check()
      if (!existing) throw err
      secrets.setSignedReplacement(existing)
      secrets.clearDraftSecrets()
      return
    }
    secrets.setSignedReplacement(request)
    secrets.clearDraftSecrets()
    current.check()
    await runSendSignedReplacement({
      ownerId,
      request,
      current,
      fresh: true,
      secrets,
      onRefresh,
      onError,
      onMessage,
      onFocusUnlock,
      t,
    })
  } finally {
    if (secret instanceof Uint8Array) secret.fill(0)
  }
}

/**
 * Single owner of transient vault secrets, session restoration, hidden-tab
 * expiry, and revocation/invalidation cleanup.
 */
export function useVaultSecrets({
  ownerId,
  vault,
  active,
  details,
  credentialsOpen,
  callbacks,
}: {
  ownerId: string
  vault: ConfirmedVault | null
  active: boolean
  details: boolean
  credentialsOpen: boolean
  callbacks: VaultSecretsCallbacks
}) {
  const t = useTranslations('note.vault')
  const storageKey = provisionalVaultKey(ownerId)

  const [candidate, setCandidate] = useState<VaultCandidate | null>(null)
  const [replacement, setReplacement] = useState<z.infer<
    typeof replacementSchema
  > | null>(null)
  const [replacementDraft, setReplacementDraft] =
    useState<ReplacementCandidate | null>(null)
  const [signedReplacement, setSignedReplacement] =
    useState<SignedReplacement | null>(null)
  const [corruptReplacement, setCorruptReplacement] = useState(false)
  const [replacementClearedReason, setReplacementClearedReason] =
    useState<ReplacementClearedReason>(null)
  const [phrase, setPhrase] = useState('')
  const [kit, setKit] = useState('')
  const [entry, setEntry] = useState('')
  const [replacementEntry, setReplacementEntry] = useState('')
  const [recovery, setRecovery] = useState(false)
  const [replaceAuth, setReplaceAuth] = useState<'primary' | 'recovery'>(
    'primary',
  )
  // reveal/setupReveal are shared across secret fields; safe while only one
  // secret field is ever visible at a time. Split per field if that changes.
  const [reveal, setReveal] = useState(false)
  const [replacementReveal, setReplacementReveal] = useState(false)
  const [setupReveal, setSetupReveal] = useState(false)
  const [phraseReveal, setPhraseReveal] = useState(true)
  const [atVerify, setAtVerify] = useState(false)
  const [copy, setCopy] = useState<{
    secret: SetupSecretName
    failed: boolean
  } | null>(null)

  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // Unsaved first-time setup keys are the only secrets allowed to survive brief
  // hiding; an existing vault's replacement passphrase is always cleared immediately.
  const showingKeys = useRef<'setup' | null>(null)
  const showingReplacementPhrase = useRef(false)
  const callbacksRef = useRef(callbacks)
  useEffect(() => {
    callbacksRef.current = callbacks
  })

  const activeReplacementDraft =
    replacementDraft &&
    !signedReplacement &&
    vault &&
    replacementDraft.ownerId === ownerId &&
    replacementDraft.vaultId === vault.id &&
    replacementDraft.expectedRevision === vault.revision
      ? replacementDraft
      : null

  const hasReplacementPhrase = Boolean(
    details &&
    activeReplacementDraft &&
    activeReplacementDraft.primaryWrapper.purpose !== 'passkey' &&
    phrase,
  )

  const setupStage: SetupStage = !candidate
    ? 'setup'
    : candidate.submitted ||
        atVerify ||
        candidate.primaryChecked ||
        candidate.recoveryChecked ||
        (!phrase && !kit)
      ? 'verify'
      : 'backup'

  useLayoutEffect(() => {
    showingKeys.current = !vault && setupStage === 'backup' ? 'setup' : null
    showingReplacementPhrase.current = Boolean(
      vault && active && credentialsOpen && hasReplacementPhrase,
    )
  }, [vault, setupStage, hasReplacementPhrase, active, credentialsOpen])

  function clearCopyTimer() {
    if (copyTimer.current) {
      clearTimeout(copyTimer.current)
      copyTimer.current = null
    }
  }

  function clearCredentialFields() {
    setEntry('')
    setReplacementEntry('')
    setReveal(false)
    setReplacementReveal(false)
    setPhraseReveal(false)
    setRecovery(false)
    setReplaceAuth('primary')
  }

  function clearSecretsOnDialogClose() {
    clearCopyTimer()
    setCopy(null)
    clearCredentialFields()
    if (
      activeReplacementDraft &&
      activeReplacementDraft.primaryWrapper.purpose !== 'passkey' &&
      phrase
    ) {
      setPhrase('')
      setReplacementClearedReason('closed')
    }
  }

  function saveCandidate(next: VaultCandidate) {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(next))
    } catch (err) {
      throw new StorageWriteError('Session storage write failed', {cause: err})
    }
    setCandidate(next)
  }

  function saveReplacementDraft(next: ReplacementCandidate | null) {
    if (next) {
      try {
        sessionStorage.setItem(
          `${storageKey}:replacement-draft`,
          JSON.stringify(next),
        )
      } catch {
        // Keep the in-memory replacement candidate usable if sessionStorage is unavailable.
      }
    } else {
      removeSessionItem(`${storageKey}:replacement-draft`)
    }
    setReplacementDraft(next)
  }

  function clearSetupSecrets(nextAtVerify: boolean) {
    clearCopyTimer()
    setAtVerify(nextAtVerify)
    setPhrase('')
    setKit('')
    setCopy(null)
  }

  function clearDraftSecrets(reason: ReplacementClearedReason = null) {
    clearCopyTimer()
    setCopy(null)
    saveReplacementDraft(null)
    setReplacementClearedReason(reason)
    setPhrase('')
    setReplacementEntry('')
    setReplacementReveal(false)
  }

  async function copySecret(secret: SetupSecretName) {
    const value = secret === 'phrase' ? phrase : kit
    if (!value) return
    clearCopyTimer()
    try {
      await navigator.clipboard.writeText(value)
      setCopy({secret, failed: false})
    } catch {
      setCopy({secret, failed: true})
      return
    }
    copyTimer.current = setTimeout(() => setCopy(null), 2000)
  }

  useEffect(() => {
    let disposed = false
    queueMicrotask(() => {
      if (disposed) return
      callbacksRef.current.onOwnerReset()
      setReplacementClearedReason(null)
      setCandidate(null)
      setReplacement(null)
      setReplacementDraft(null)
      setSignedReplacement(null)
      setCorruptReplacement(false)
      setAtVerify(false)
      try {
        const stored = sessionStorage.getItem(storageKey)
        if (stored) {
          const value = vaultCandidateSchema.parse(JSON.parse(stored))
          if (value.ownerId === ownerId) {
            if (
              !value.submitted &&
              !value.primaryChecked &&
              !value.recoveryChecked
            )
              sessionStorage.removeItem(storageKey)
            else setCandidate(value)
          }
        }
        const savedReplacement = sessionStorage.getItem(
          `${storageKey}:replacement`,
        )
        if (savedReplacement) {
          const value = replacementSchema.parse(JSON.parse(savedReplacement))
          if (value.primaryWrapper.ownerId === ownerId) {
            if (value.submitted) setReplacement(value)
            else sessionStorage.removeItem(storageKey + ':replacement')
          }
        }
        const savedDraft = sessionStorage.getItem(
          `${storageKey}:replacement-draft`,
        )
        if (savedDraft) {
          const value = replacementCandidateSchema.parse(JSON.parse(savedDraft))
          if (value.ownerId === ownerId) setReplacementDraft(value)
          else sessionStorage.removeItem(`${storageKey}:replacement-draft`)
        }
      } catch {
        callbacksRef.current.onError(t('storageError'))
      }
    })
    void getReplacementIntent(ownerId)
      .then((saved) => {
        if (!disposed) setSignedReplacement(saved)
      })
      .catch((err) => {
        if (disposed) return
        if (err instanceof CorruptReplacementIntentError)
          setCorruptReplacement(true)
        else callbacksRef.current.onError(t('storageError'))
      })
    let hiddenAt: number | null = null
    let limit: ReturnType<typeof setTimeout> | undefined
    const expired = () =>
      hiddenAt !== null && Date.now() - hiddenAt >= HIDDEN_KEYS_LIMIT_MS
    function clearHiddenReplacement() {
      if (!showingReplacementPhrase.current) return
      showingReplacementPhrase.current = false
      setReplacementClearedReason('hidden')
    }
    function drop(locked = false) {
      const current = showingKeys.current
      if (current === 'setup') {
        if (expired()) callbacksRef.current.onError(t('setupKeysCleared'))
        else if (locked) callbacksRef.current.onError(t('setupKeysLocked'))
      } else if (showingReplacementPhrase.current && locked) {
        setReplacementClearedReason('locked')
      }
      hiddenAt = null
      clearTimeout(limit)
      showingKeys.current = null
      showingReplacementPhrase.current = false
      clearSecrets()
    }
    function expire() {
      if (expired()) return drop()
      limit = setTimeout(
        expire,
        HIDDEN_KEYS_LIMIT_MS - (Date.now() - hiddenAt!),
      )
    }
    function visibility() {
      if (document.hidden) {
        clearHiddenReplacement()
        const keep = showingKeys.current === 'setup'
        clearSecrets(keep)
        if (!keep) return
        hiddenAt = Date.now()
        clearTimeout(limit)
        limit = setTimeout(expire, HIDDEN_KEYS_LIMIT_MS)
      } else if (expired()) drop()
      else {
        hiddenAt = null
        clearTimeout(limit)
      }
    }
    function revoke(event: Event) {
      if ((event as CustomEvent<string>).detail === ownerId) drop(true)
    }
    function invalidate(event: Event) {
      if ((event as CustomEvent<string>).detail !== ownerId) return
      if (document.hidden) clearHiddenReplacement()
      clearSecrets(document.hidden && showingKeys.current === 'setup')
      if (!document.hidden) callbacksRef.current.onCancelTask()
    }
    function clearSecrets(keepSetupKeys = false) {
      callbacksRef.current.onClearFocus()
      clearCopyTimer()
      if (!keepSetupKeys) {
        setPhrase('')
        setKit('')
      }
      setEntry('')
      setReplacementEntry('')
      setReveal(false)
      setReplacementReveal(false)
      setSetupReveal(false)
      setPhraseReveal(!keepSetupKeys)
      setRecovery(false)
      setReplaceAuth('primary')
      setCopy(null)
    }
    document.addEventListener('visibilitychange', visibility)
    window.addEventListener('eton-vault-revoked', revoke)
    window.addEventListener('eton-vault-invalidated', invalidate)
    return () => {
      disposed = true
      clearTimeout(limit)
      showingKeys.current = null
      showingReplacementPhrase.current = false
      clearSecrets()
      document.removeEventListener('visibilitychange', visibility)
      window.removeEventListener('eton-vault-revoked', revoke)
      window.removeEventListener('eton-vault-invalidated', invalidate)
    }
  }, [ownerId, storageKey, t])

  useEffect(() => {
    if (!replacementDraft || !vault) return
    if (
      signedReplacement ||
      replacementDraft.ownerId !== ownerId ||
      replacementDraft.vaultId !== vault.id ||
      replacementDraft.expectedRevision !== vault.revision
    ) {
      removeSessionItem(`${storageKey}:replacement-draft`)
      queueMicrotask(() => {
        setReplacementDraft(null)
        setReplacementClearedReason(null)
      })
    }
  }, [ownerId, replacementDraft, signedReplacement, storageKey, vault])

  return {
    storageKey,
    candidate,
    setCandidate,
    saveCandidate,
    replacement,
    setReplacement,
    replacementDraft,
    activeReplacementDraft,
    saveReplacementDraft,
    signedReplacement,
    setSignedReplacement,
    corruptReplacement,
    setCorruptReplacement,
    replacementClearedReason,
    setReplacementClearedReason,
    phrase,
    setPhrase,
    kit,
    setKit,
    entry,
    setEntry,
    replacementEntry,
    setReplacementEntry,
    recovery,
    setRecovery,
    replaceAuth,
    setReplaceAuth,
    reveal,
    setReveal,
    replacementReveal,
    setReplacementReveal,
    setupReveal,
    setSetupReveal,
    phraseReveal,
    setPhraseReveal,
    atVerify,
    setAtVerify,
    setupStage,
    copy,
    setCopy,
    clearCopyTimer,
    copySecret,
    clearCredentialFields,
    clearSecretsOnDialogClose,
    clearSetupSecrets,
    clearDraftSecrets,
    continueToVerify() {
      clearSetupSecrets(true)
      setSetupReveal(false)
      setPhraseReveal(false)
    },
    discardCandidateState() {
      removeSessionItem(storageKey)
      clearCopyTimer()
      setCandidate(null)
      setPhrase('')
      setKit('')
      setEntry('')
      setReveal(false)
      setAtVerify(false)
      setCopy(null)
    },
  }
}

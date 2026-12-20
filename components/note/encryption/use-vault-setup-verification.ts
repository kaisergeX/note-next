'use client'

import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  useTransition,
} from 'react'
import {unstable_rethrow} from 'next/navigation'
import {useTranslations} from 'next-intl'
import {beginVaultSetupVerificationAction} from '~/app/[locale]/(note)/collection/encrypted/actions'
import {
  createVaultCandidate,
  verifyCandidate,
  type VaultCandidate,
} from '~/lib/notes/encryption/candidate'
import {
  assertPasskey,
  PasskeyUnavailable,
  VaultAuthenticationRequired,
  VaultVerificationRequired,
  type UnusedPasskey,
} from '~/lib/notes/encryption/passkey'
import {VaultSecretError} from '~/lib/notes/encryption/crypto'
import type {ConfirmedVault, VaultTask} from '~/lib/notes/encryption/runtime'
import {EncryptedAccountChangedError} from '~/lib/notes/encryption/sync'
import {
  fetchVaultStatus,
  submitVaultSetup,
  verifySetupMatch,
} from '~/lib/notes/encryption/vault-client'
import {vaultWrapperSchema} from '~/lib/notes/encryption/protocol'

function subscribeConnection(onChange: () => void) {
  window.addEventListener('online', onChange)
  window.addEventListener('offline', onChange)
  return () => {
    window.removeEventListener('online', onChange)
    window.removeEventListener('offline', onChange)
  }
}

export type SetupVerificationState = 'unknown' | 'ready' | 'needed' | 'refused'

export type SetupFlowSecrets = {
  candidate: VaultCandidate | null
  entry: string
  saveCandidate: (next: VaultCandidate) => void
  setSetupReveal: (value: boolean) => void
  setPhraseReveal: (value: boolean) => void
  setAtVerify: (value: boolean) => void
  setCopy: (value: null) => void
  setPhrase: (value: string) => void
  setKit: (value: string) => void
  setReveal: (value: boolean) => void
}

export type SetupFlowTranslate = (
  key: 'browserUnsupported' | 'signInExpired' | 'signInRequired',
) => string

export function expireSetupPasskey({
  currentCandidate,
  secrets,
  onFocusSetupAction,
}: {
  currentCandidate: VaultCandidate
  secrets: Pick<SetupFlowSecrets, 'saveCandidate' | 'setAtVerify'>
  onFocusSetupAction: () => void
}) {
  secrets.saveCandidate({
    ...currentCandidate,
    submitted: false,
    primaryChecked: false,
    passkeyExpired: true,
  })
  secrets.setAtVerify(true)
  onFocusSetupAction()
}

export async function runStartSetup({
  ownerId,
  method,
  current,
  unusedPasskey,
  secrets,
  hasBrowserSupport,
  isVerificationFresh,
  requireVerification,
  setStarting,
  onError,
  t,
}: {
  ownerId: string
  method: 'passphrase' | 'passkey'
  current: VaultTask
  unusedPasskey: UnusedPasskey
  secrets: SetupFlowSecrets
  hasBrowserSupport: () => boolean
  isVerificationFresh: () => boolean
  requireVerification: (next: 'needed' | 'refused') => void
  setStarting: (value: 'passkey' | 'passphrase' | null) => void
  onError: (message: string) => void
  t: SetupFlowTranslate
}) {
  if (!hasBrowserSupport()) return onError(t('browserUnsupported'))
  if (!isVerificationFresh()) return requireVerification('needed')
  setStarting(method)
  try {
    const created = await createVaultCandidate(ownerId, method, {
      task: current,
      unused: unusedPasskey,
    })
    current.check()
    secrets.setSetupReveal(false)
    secrets.setPhraseReveal(true)
    secrets.setAtVerify(false)
    secrets.setCopy(null)
    secrets.saveCandidate(created.candidate)
    secrets.setPhrase(created.passphrase)
    secrets.setKit(created.recoveryKit)
  } finally {
    setStarting(null)
  }
}

export async function runVerifySetup({
  purpose,
  current,
  secrets,
  onFocusSetupAction,
  onVerifyFocus,
}: {
  purpose: 'primary' | 'recovery'
  current: VaultTask
  secrets: SetupFlowSecrets
  onFocusSetupAction: () => void
  onVerifyFocus: (target: 'entry' | 'activate') => void
}) {
  const candidate = secrets.candidate
  if (!candidate) return
  let secret: string | Uint8Array = secrets.entry
  if (purpose === 'primary' && candidate.primaryWrapper.purpose === 'passkey') {
    try {
      secret = await assertPasskey(
        candidate.vaultId,
        candidate.primaryWrapper.passkeyBinding!,
        current,
      )
    } catch (err) {
      if (!(err instanceof PasskeyUnavailable)) throw err
      return expireSetupPasskey({
        currentCandidate: candidate,
        secrets,
        onFocusSetupAction,
      })
    }
  }
  let checked: VaultCandidate
  try {
    checked = await verifyCandidate(candidate, purpose, secret)
  } finally {
    if (secret instanceof Uint8Array) secret.fill(0)
  }
  current.check()
  secrets.saveCandidate(checked)
  secrets.setPhrase('')
  secrets.setKit('')
  secrets.setReveal(false)
  secrets.setCopy(null)
  onVerifyFocus(purpose === 'primary' ? 'entry' : 'activate')
}

export async function runSubmitSetup({
  ownerId,
  current,
  secrets,
  requireVerification,
  onFocusSetupAction,
  onRefresh,
  onFinish,
  onError,
  t,
}: {
  ownerId: string
  current: VaultTask
  secrets: SetupFlowSecrets
  requireVerification: (next: 'needed' | 'refused') => void
  onFocusSetupAction: () => void
  onRefresh: (
    requireOnline?: boolean,
    validate?: (vault: ConfirmedVault | null) => void | Promise<void>,
  ) => Promise<ConfirmedVault | null>
  onFinish: (msg: 'created' | 'reconciled' | 'lostSetup') => void
  onError: (message: string) => void
  t: SetupFlowTranslate
}) {
  const candidate = secrets.candidate
  if (!candidate?.primaryChecked || !candidate.recoveryChecked) return
  const pending = {...candidate, submitted: true}
  secrets.saveCandidate(pending)
  const body = {
    setupId: pending.setupId,
    vaultId: pending.vaultId,
    primaryWrapper: pending.primaryWrapper,
    recoveryWrapper: pending.recoveryWrapper,
    ...(pending.authorization
      ? {authorizationVersion: 1, authorization: pending.authorization}
      : {}),
  }
  const binding = pending.primaryWrapper.passkeyBinding
  let result = await submitVaultSetup(ownerId, body)
  current.check()
  if (binding && result.status === 'passkey_assertion_required') {
    secrets.saveCandidate({...pending, submitted: candidate.submitted})
    try {
      const output = await assertPasskey(pending.vaultId, binding, current)
      output.fill(0)
    } catch (err) {
      if (!(err instanceof PasskeyUnavailable)) throw err
      return expireSetupPasskey({
        currentCandidate: pending,
        secrets,
        onFocusSetupAction,
      })
    }
    current.check()
    secrets.saveCandidate(pending)
    result = await submitVaultSetup(ownerId, body)
    current.check()
  }
  if (
    result.status === 'verification_required' ||
    result.status === 'unauthenticated'
  ) {
    secrets.saveCandidate({...pending, submitted: candidate.submitted})
    requireVerification('refused')
    onError(
      t(
        result.status === 'unauthenticated'
          ? 'signInRequired'
          : 'signInExpired',
      ),
    )
    return
  }
  if (result.status === 'account_changed') {
    secrets.saveCandidate({...pending, submitted: candidate.submitted})
    throw new EncryptedAccountChangedError()
  }
  if (result.status === 'passkey_unavailable')
    return expireSetupPasskey({
      currentCandidate: pending,
      secrets,
      onFocusSetupAction,
    })
  if (['disabled', 'invalid_input', 'reload_required'].includes(result.status))
    secrets.saveCandidate({...pending, submitted: candidate.submitted})
  if (
    (result.status !== 'success' && result.status !== 'conflict') ||
    !result.vault
  )
    throw new Error('Unconfirmed setup')
  const sameSetup = await verifySetupMatch(
    ownerId,
    result.vault,
    pending,
    current,
  )
  if (result.status === 'success' && !sameSetup)
    throw new Error('Invalid setup acknowledgement')
  const confirmed = await onRefresh(true, async (fetched) => {
    if (
      !fetched ||
      (await verifySetupMatch(ownerId, fetched, pending, current)) !== sameSetup
    )
      throw new Error('Unconfirmed setup')
  })
  current.check()
  if (!confirmed) throw new Error('Unconfirmed setup')
  const confirmedMessage =
    candidate.submitted || result.status === 'conflict'
      ? 'reconciled'
      : 'created'
  onFinish(sameSetup ? confirmedMessage : 'lostSetup')
}

export async function runReconcileSetupOrLegacyReplacement({
  ownerId,
  candidate,
  replacement,
  storageKey,
  current,
  onRefresh,
  onFinishSetup,
  onClearReplacement,
  onMessage,
  t,
}: {
  ownerId: string
  candidate: VaultCandidate | null
  replacement: {
    operationId: string
    primaryWrapper: {vaultId: string}
  } | null
  storageKey: string
  current: VaultTask
  onRefresh: (
    requireOnline?: boolean,
    validate?: (vault: ConfirmedVault | null) => void | Promise<void>,
  ) => Promise<ConfirmedVault | null>
  onFinishSetup: (msg: 'created' | 'reconciled' | 'lostSetup') => void
  onClearReplacement: (key: string) => void
  onMessage: (message: string) => void
  t: (
    key: 'replacementActive' | 'replacementInactive' | 'retrySameSetup',
  ) => string
}) {
  if (!replacement && candidate) {
    let setupMatch = false
    const confirmed = await onRefresh(true, async (fetched) => {
      if (fetched)
        setupMatch = await verifySetupMatch(
          ownerId,
          fetched,
          candidate,
          current,
        )
    })
    current.check()
    if (!confirmed) return onMessage(t('retrySameSetup'))
    return onFinishSetup(setupMatch ? 'reconciled' : 'lostSetup')
  }
  const confirmed = await onRefresh(true)
  current.check()
  if (!confirmed) {
    if (replacement) throw new Error('Unconfirmed replacement')
    return onMessage(t('retrySameSetup'))
  }
  if (replacement) {
    const isCurrent =
      confirmed.id === replacement.primaryWrapper.vaultId &&
      confirmed.lastOperationId === replacement.operationId &&
      JSON.stringify(vaultWrapperSchema.parse(confirmed.primaryWrapper)) ===
        JSON.stringify(replacement.primaryWrapper)
    onClearReplacement(storageKey + ':replacement')
    onMessage(t(isCurrent ? 'replacementActive' : 'replacementInactive'))
  }
}

export function handleVaultTaskError({
  err,
  hasVault,
  isStorageWriteError,
  requireVerification,
  setSignedOut,
  onError,
  t,
}: {
  err: unknown
  hasVault: boolean
  isStorageWriteError: boolean
  requireVerification: (next: 'needed' | 'refused') => void
  setSignedOut: (value: boolean) => void
  onError: (message: string) => void
  t: (
    key:
      | 'failed'
      | 'passkeyUnlockUnavailable'
      | 'secretRejected'
      | 'setupFailed'
      | 'signInAccountChanged'
      | 'signInExpired'
      | 'signInRequired'
      | 'signedOut'
      | 'storageError',
  ) => string
}) {
  if (err instanceof VaultAuthenticationRequired) {
    if (!hasVault) {
      requireVerification('refused')
      setSignedOut(true)
      onError(t('signInRequired'))
    } else {
      setSignedOut(true)
      onError(t('signedOut'))
    }
    return
  }
  if (err instanceof VaultVerificationRequired) {
    requireVerification('needed')
    onError(t('signInExpired'))
    return
  }
  if (err instanceof EncryptedAccountChangedError) {
    onError(t('signInAccountChanged'))
    return
  }
  if (err instanceof PasskeyUnavailable && hasVault) {
    onError(t('passkeyUnlockUnavailable'))
    return
  }
  onError(
    t(
      isStorageWriteError
        ? 'storageError'
        : err instanceof VaultSecretError
          ? 'secretRejected'
          : hasVault
            ? 'failed'
            : 'setupFailed',
    ),
  )
}

/**
 * Owns WebAuthn passkey capability probing, setup re-verification polling,
 * return query-param cleanup, BFCache sign-in reset, and online status.
 */
export function useVaultSetupVerification({
  ownerId,
  locale,
  hasVault,
  closed,
  onError,
  onMessage,
  onFocusVerification,
}: {
  ownerId: string
  locale: string
  hasVault: boolean
  closed: boolean
  onError: (message: string) => void
  onMessage: (message: string) => void
  onFocusVerification: () => void
}) {
  const t = useTranslations('note.vault')
  const [returned] = useState(() =>
    typeof window === 'undefined'
      ? null
      : new URLSearchParams(window.location.search).get('vaultVerification'),
  )
  const [verification, setVerification] =
    useState<SetupVerificationState>('unknown')
  const [signedOut, setSignedOut] = useState(false)
  const [verifiedOwner, setVerifiedOwner] = useState(ownerId)
  if (verifiedOwner !== ownerId) {
    setVerifiedOwner(ownerId)
    setVerification('unknown')
    setSignedOut(false)
  }
  const [signingIn, setSigningIn] = useState(false)
  const [, startSignIn] = useTransition()
  const [passkeyCapable, setPasskeyCapable] = useState<boolean | null>(null)
  const [serverPasskeysConfigured, setServerPasskeysConfigured] = useState<
    boolean | null
  >(null)
  const verifiedUntil = useRef(0)
  const initialOwner = useRef(ownerId)
  const pendingReturn = useRef(returned)
  const callbacksRef = useRef({onError, onMessage, onFocusVerification})
  useEffect(() => {
    callbacksRef.current = {onError, onMessage, onFocusVerification}
  })

  const online = useSyncExternalStore(
    subscribeConnection,
    () => navigator.onLine,
    () => true,
  )

  useEffect(
    () => () => {
      verifiedUntil.current = 0
    },
    [ownerId],
  )

  useEffect(() => {
    let disposed = false
    let resolved = false
    let fallbackTimer: ReturnType<typeof setTimeout> | null = null
    const probe =
      window.PublicKeyCredential?.isUserVerifyingPlatformAuthenticatorAvailable?.()
    const settle = (capable: boolean) => {
      resolved = true
      if (fallbackTimer) {
        clearTimeout(fallbackTimer)
        fallbackTimer = null
      }
      if (!disposed) setPasskeyCapable(capable)
    }
    if (probe) {
      fallbackTimer = setTimeout(() => {
        fallbackTimer = null
        if (!disposed && !resolved) setPasskeyCapable(false)
      }, 1500)
      probe
        .then((available) => settle(Boolean(available)))
        .catch(() => settle(false))
    } else {
      queueMicrotask(() => settle(false))
    }
    return () => {
      disposed = true
      if (fallbackTimer) clearTimeout(fallbackTimer)
    }
  }, [])

  useEffect(() => {
    if (hasVault || closed) return
    let disposed = false
    void (async () => {
      let remaining = 0
      let configured: boolean | null = null
      try {
        const data = await fetchVaultStatus(ownerId)
        remaining = Number(data.setupVerificationMs) || 0
        if (typeof data.passkeysConfigured === 'boolean')
          configured = data.passkeysConfigured
      } catch (err) {
        if (err instanceof VaultAuthenticationRequired) {
          if (disposed) return
          verifiedUntil.current = 0
          setVerification('needed')
          callbacksRef.current.onError(t('signInRequired'))
          return
        }
        if (err instanceof EncryptedAccountChangedError) {
          if (disposed) return
          verifiedUntil.current = 0
          callbacksRef.current.onError(t('signInAccountChanged'))
          return
        }
        // Unknown counts as not verified; signing in again is harmless.
      }
      if (disposed) return
      if (configured !== null) setServerPasskeysConfigured(configured)
      verifiedUntil.current = Date.now() + remaining
      setVerification(remaining > 0 ? 'ready' : 'needed')
      const outcome =
        ownerId === initialOwner.current ? pendingReturn.current : null
      pendingReturn.current = null
      if (outcome === 'failed')
        callbacksRef.current.onError(t('signInMismatch'))
      else if (outcome === 'cancelled')
        callbacksRef.current.onError(t('signInCancelled'))
      else if (outcome === 'expired')
        callbacksRef.current.onError(t('signInExpired'))
      else if (outcome === 'done' && remaining > 0)
        callbacksRef.current.onMessage(t('signInDone'))
    })()
    return () => {
      disposed = true
    }
  }, [hasVault, closed, ownerId, t])

  useEffect(() => {
    if (!returned) return
    const url = new URL(window.location.href)
    url.searchParams.delete('vaultVerification')
    window.history.replaceState(null, '', url)
  }, [returned])

  useEffect(() => {
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) setSigningIn(false)
    }
    window.addEventListener('pageshow', restore)
    return () => window.removeEventListener('pageshow', restore)
  }, [])

  function requireVerification(next: 'needed' | 'refused') {
    verifiedUntil.current = 0
    callbacksRef.current.onFocusVerification()
    setVerification(next)
  }

  function isVerificationFresh() {
    return Date.now() < verifiedUntil.current
  }

  function beginSignIn() {
    setSigningIn(true)
    callbacksRef.current.onError('')
    callbacksRef.current.onMessage('')
    startSignIn(async () => {
      try {
        const result = await beginVaultSetupVerificationAction(locale, ownerId)
        if (result?.status !== 'account_changed') return
        callbacksRef.current.onError(t('signInAccountChanged'))
      } catch (err) {
        unstable_rethrow(err)
        callbacksRef.current.onError(t('signInFailed'))
      }
      setSigningIn(false)
    })
  }

  return {
    returned,
    verification,
    signedOut,
    setSignedOut,
    signingIn,
    passkeyCapable,
    serverPasskeysConfigured,
    online,
    requireVerification,
    isVerificationFresh,
    beginSignIn,
  }
}

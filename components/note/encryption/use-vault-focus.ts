'use client'

import {
  useEffect,
  useLayoutEffect,
  useRef,
  type KeyboardEvent as ReactKeyboardEvent,
} from 'react'
import type {
  ReplacementCandidate,
  VaultCandidate,
} from '~/lib/notes/encryption/candidate'
import type {SignedReplacement} from '~/lib/notes/encryption/authorization'
import type {SetupStage} from './setup-scene'
import type {SetupVerificationState} from './use-vault-setup-verification'

export type ReplacementFocusTarget =
  'confirm' | 'cancel' | 'passphrase' | 'passkey' | 'unlock' | null

/**
 * Owns vault control focus refs and coordinates focus restoration across setup,
 * verification, unlock, replacement, and credential dialog transitions.
 */
export function useVaultFocus({
  returned,
  setupStage,
  busy,
  candidate,
  passkeyCapable,
  verification,
  replacementDraft,
  signedReplacement,
  active,
  credentialsOpen,
  hasCredentialsDialog,
}: {
  returned: string | null
  setupStage: SetupStage
  busy: boolean
  candidate: VaultCandidate | null
  passkeyCapable: boolean | null
  verification: SetupVerificationState
  replacementDraft: ReplacementCandidate | null
  signedReplacement: SignedReplacement | null
  active: boolean
  credentialsOpen: boolean
  hasCredentialsDialog: boolean
}) {
  const focusSetupAction = useRef(false)
  const focusVerification = useRef(returned !== null)
  const replacementFocus = useRef<ReplacementFocusTarget>(null)
  const verifyFocus = useRef<'entry' | 'activate' | null>(null)
  const previousStage = useRef<SetupStage | undefined>(undefined)

  const signInButton = useRef<HTMLButtonElement>(null)
  const restartButton = useRef<HTMLButtonElement>(null)
  const setupPrimaryButton = useRef<HTMLButtonElement>(null)
  const cancelDraftButton = useRef<HTMLButtonElement>(null)
  const credentialEntry = useRef<HTMLInputElement>(null)
  const confirmationEntry = useRef<HTMLInputElement>(null)
  const confirmButton = useRef<HTMLButtonElement>(null)
  const verifyEntry = useRef<HTMLInputElement>(null)
  const verifyPrimaryButton = useRef<HTMLButtonElement>(null)
  const verifyRecoveryButton = useRef<HTMLButtonElement>(null)
  const activateButton = useRef<HTMLButtonElement>(null)
  const replacePassphraseButton = useRef<HTMLButtonElement>(null)
  const replacePasskeyButton = useRef<HTMLButtonElement>(null)
  const unlockButton = useRef<HTMLButtonElement>(null)
  const methodButton = useRef<HTMLButtonElement>(null)
  const setupHeading = useRef<HTMLHeadingElement>(null)
  const credentialsDialog = useRef<HTMLDialogElement>(null)
  const credentialsOpener = useRef<Element | null>(null)

  useLayoutEffect(() => {
    if (credentialsOpen) credentialsOpener.current = document.activeElement
  }, [active, credentialsOpen])

  useEffect(() => {
    if (!credentialsOpen || !active) return
    const target = credentialsDialog.current?.querySelector<HTMLElement>(
      'input:not(:disabled), button:not(:disabled)',
    )
    target?.focus()
  }, [active, credentialsOpen])

  useLayoutEffect(() => {
    const dialog = credentialsDialog.current
    return () => dialog?.close()
  }, [hasCredentialsDialog])

  useEffect(() => {
    if (previousStage.current === undefined) {
      previousStage.current = setupStage
      return
    }
    if (previousStage.current !== setupStage)
      setupHeading.current?.focus({preventScroll: true})
    previousStage.current = setupStage
  }, [setupStage])

  useEffect(() => {
    if (
      !focusSetupAction.current ||
      busy ||
      document.hidden ||
      (!candidate && passkeyCapable === null)
    )
      return
    focusSetupAction.current = false
    const button = candidate ? restartButton : setupPrimaryButton
    ;(signInButton.current ?? button.current)?.focus()
  }, [busy, candidate, passkeyCapable])

  useEffect(() => {
    if (
      !focusVerification.current ||
      verification === 'unknown' ||
      busy ||
      document.hidden
    )
      return
    const control =
      signInButton.current ??
      (candidate ? activateButton.current : setupPrimaryButton.current)
    if (!control || control.disabled) return
    focusVerification.current = false
    control.focus()
  }, [busy, candidate, passkeyCapable, verification])

  useEffect(() => {
    const target = verifyFocus.current
    if (!target || busy || document.hidden) return
    verifyFocus.current = null
    const control =
      target === 'entry' ? verifyEntry.current : activateButton.current
    control?.focus()
  }, [busy, candidate])

  useEffect(() => {
    const target = replacementFocus.current
    if (!target || busy || document.hidden) return
    replacementFocus.current = null
    if (target === 'confirm') {
      ;(confirmationEntry.current ?? confirmButton.current)?.focus()
      return
    }
    if (target === 'cancel') {
      cancelDraftButton.current?.focus()
      return
    }
    const button =
      target === 'passphrase'
        ? replacePassphraseButton.current
        : target === 'passkey'
          ? replacePasskeyButton.current
          : unlockButton.current
    const fallback =
      credentialEntry.current ??
      methodButton.current ??
      replacePasskeyButton.current ??
      replacePassphraseButton.current
    const control = button && !button.disabled ? button : fallback
    control?.focus()
  }, [busy, replacementDraft, signedReplacement])

  function clearPendingFocus() {
    focusSetupAction.current = false
    replacementFocus.current = null
    verifyFocus.current = null
  }

  function restoreDialogOpener() {
    const previous = credentialsOpener.current
    if (
      previous instanceof HTMLElement &&
      previous.isConnected &&
      !previous.matches(':disabled')
    )
      previous.focus()
    else document.getElementById('encrypted-collection-heading')?.focus()
  }

  function handleDialogEscape(
    event: ReactKeyboardEvent<HTMLDialogElement>,
    canClose: boolean,
    onClose: () => void,
  ) {
    if (
      event.target instanceof Element &&
      event.target.closest('dialog') !== event.currentTarget
    )
      return
    if (event.key !== 'Escape') return
    if (event.currentTarget.querySelector(':popover-open')) return
    event.preventDefault()
    if (canClose) onClose()
  }

  return {
    focusSetupAction,
    focusVerification,
    replacementFocus,
    verifyFocus,
    clearPendingFocus,
    restoreDialogOpener,
    handleDialogEscape,
    refs: {
      signInButton,
      restartButton,
      setupPrimaryButton,
      cancelDraftButton,
      credentialEntry,
      confirmationEntry,
      confirmButton,
      verifyEntry,
      verifyPrimaryButton,
      verifyRecoveryButton,
      activateButton,
      replacePassphraseButton,
      replacePasskeyButton,
      unlockButton,
      methodButton,
      setupHeading,
      credentialsDialog,
      credentialsOpener,
    },
  }
}

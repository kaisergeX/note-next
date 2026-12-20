'use client'

import {
  forwardRef,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from 'react'
import {useLocale, useTranslations} from 'next-intl'
import {Dialog} from '@kaiverse/k/ui'
import {IconX} from '@tabler/icons-react'
import Button, {buttonClass} from '~/components/ui/button'
import {type UnusedPasskey} from '~/lib/notes/encryption/passkey'
import {Link, usePathname} from '~/i18n/navigation'
import {
  startVaultTask,
  useVaultUnlocked,
  type ConfirmedVault,
  type VaultTask,
} from '~/lib/notes/encryption/runtime'
import {
  authorizationSchema,
  type SignedReplacement,
} from '~/lib/notes/encryption/authorization'
import SetupScene from './setup-scene'
import {ignoreHeldEnter} from './secret-field'
import VaultSetup from './vault-setup'
import VaultUnlockForm from './vault-unlock-form'
import VaultReplacementContent, {
  VaultReplacementDraft,
  VaultReplacementPending,
} from './vault-replacement'
import {buildSignInHref} from './vault-notices'
import {
  hasVaultBrowserSupport,
  removeSessionItem,
  runBeginReplacementDraft,
  runForgetReplacementIntent,
  runReconcileSignedReplacement,
  runSendSignedReplacement,
  runSubmitReplacementDraft,
  runUnlockVault,
  StorageWriteError,
  useVaultSecrets,
} from './use-vault-secrets'
import {
  handleVaultTaskError,
  runReconcileSetupOrLegacyReplacement,
  runStartSetup,
  runSubmitSetup,
  runVerifySetup,
  useVaultSetupVerification,
} from './use-vault-setup-verification'
import {useVaultFocus} from './use-vault-focus'

export type VaultControlsHandle = {
  openCredentials(): void
}

type VaultControlsProps = {
  ownerId: string
  vault: ConfirmedVault | null
  enrollmentEnabled: boolean
  /** Whether the server has a usable AUTH_URL for WebAuthn passkeys. */
  passkeysConfigured?: boolean | null
  /** Show credential settings once the vault is unlocked. */
  details?: boolean
  /** Drop the surrounding card when the controls sit inside a dialog. */
  bare?: boolean
  onRefresh: (
    requireOnline?: boolean,
    validate?: (vault: ConfirmedVault | null) => void | Promise<void>,
  ) => Promise<ConfirmedVault | null>
  onActivated?: () => void
}

export const VaultControls = forwardRef<
  VaultControlsHandle,
  VaultControlsProps
>(function VaultControls(
  {
    ownerId,
    vault,
    enrollmentEnabled,
    passkeysConfigured,
    details = true,
    bare = false,
    onRefresh,
    onActivated,
  },
  ref,
) {
  const t = useTranslations('note.vault')
  const tEditor = useTranslations('note.encryptedEditor')
  const locale = useLocale()
  const pathname = usePathname()
  // SignInButton prepends `/`, so keep callbackUrl without a leading slash.
  const signInHref = buildSignInHref(locale, pathname)

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [message, setMessage] = useState('')
  const [credentialsOpen, setCredentialsOpen] = useState(false)
  const [starting, setStarting] = useState<'passkey' | 'passphrase' | null>(
    null,
  )

  const active = useVaultUnlocked(ownerId, vault?.id ?? '')
  const primaryHeadingId = useId()
  const recoveryHeadingId = useId()
  const signInHelpId = useId()
  const credentialsHeadingId = useId()
  const task = useRef<VaultTask | null>(null)
  const unusedPasskey: UnusedPasskey = useRef(null)
  const clearPendingFocusRef = useRef<() => void>(() => {})
  const focusVerificationRef = useRef<() => void>(() => {})

  const secrets = useVaultSecrets({
    ownerId,
    vault,
    active,
    details,
    credentialsOpen,
    callbacks: {
      onError: setError,
      onOwnerReset: () => setError(''),
      onClearFocus: () => clearPendingFocusRef.current(),
      onCancelTask: () => task.current?.cancel(),
    },
  })
  const closed = !secrets.candidate && !enrollmentEnabled

  const setup = useVaultSetupVerification({
    ownerId,
    locale,
    hasVault: Boolean(vault),
    closed,
    onError: setError,
    onMessage: setMessage,
    onFocusVerification: () => focusVerificationRef.current(),
  })

  const focus = useVaultFocus({
    returned: setup.returned,
    setupStage: secrets.setupStage,
    busy,
    candidate: secrets.candidate,
    passkeyCapable: setup.passkeyCapable,
    verification: setup.verification,
    replacementDraft: secrets.replacementDraft,
    signedReplacement: secrets.signedReplacement,
    active,
    credentialsOpen,
    hasCredentialsDialog: Boolean(vault && details),
  })
  useEffect(() => {
    clearPendingFocusRef.current = focus.clearPendingFocus
    focusVerificationRef.current = () => {
      focus.focusVerification.current = true
    }
  })

  const {setRecovery, setReplaceAuth} = secrets
  useImperativeHandle(
    ref,
    () => ({
      openCredentials() {
        if (active && details && !busy) {
          setRecovery(false)
          setReplaceAuth('primary')
          setCredentialsOpen(true)
        }
      },
    }),
    [active, busy, details, setRecovery, setReplaceAuth],
  )

  useEffect(
    () => () => {
      task.current?.cancel()
      unusedPasskey.current = null
    },
    [ownerId],
  )

  function closeCredentials() {
    setCredentialsOpen(false)
    secrets.clearSecretsOnDialogClose()
  }
  if (!active && credentialsOpen) {
    setCredentialsOpen(false)
    secrets.clearCredentialFields()
  }

  async function run(work: (current: VaultTask) => Promise<void>) {
    if (task.current) return
    const current = startVaultTask(ownerId)
    task.current = current
    setBusy(true)
    setError('')
    setMessage('')
    setup.setSignedOut(false)
    try {
      await work(current)
    } catch (err) {
      handleVaultTaskError({
        err,
        hasVault: Boolean(vault),
        isStorageWriteError: err instanceof StorageWriteError,
        requireVerification: setup.requireVerification,
        setSignedOut: setup.setSignedOut,
        onError: setError,
        t,
      })
    } finally {
      current.end()
      task.current = null
      setBusy(false)
      secrets.setEntry('')
      secrets.setReplacementEntry('')
    }
  }

  const finishSetup = (msg: 'created' | 'reconciled' | 'lostSetup') => {
    removeSessionItem(secrets.storageKey)
    secrets.clearSetupSecrets(false)
    secrets.setCandidate(null)
    setMessage(t(msg))
    onActivated?.()
  }
  const discardCandidate = () => {
    focus.focusSetupAction.current = true
    secrets.discardCandidateState()
    setError('')
    setup.setSignedOut(false)
  }
  const focusSetupAction = () => {
    focus.focusSetupAction.current = true
  }
  const focusUnlock = () => {
    focus.replacementFocus.current = 'unlock'
  }
  const start = (method: 'passphrase' | 'passkey') =>
    run((current) =>
      runStartSetup({
        ownerId,
        method,
        current,
        unusedPasskey,
        secrets,
        hasBrowserSupport: hasVaultBrowserSupport,
        isVerificationFresh: setup.isVerificationFresh,
        requireVerification: setup.requireVerification,
        setStarting,
        onError: setError,
        t,
      }),
    )
  const verify = (purpose: 'primary' | 'recovery') =>
    run((current) =>
      runVerifySetup({
        purpose,
        current,
        secrets,
        onFocusSetupAction: focusSetupAction,
        onVerifyFocus: (target) => {
          focus.verifyFocus.current = target
        },
      }),
    )
  const submit = () =>
    run((current) =>
      runSubmitSetup({
        ownerId,
        current,
        secrets,
        requireVerification: setup.requireVerification,
        onFocusSetupAction: focusSetupAction,
        onRefresh,
        onFinish: finishSetup,
        onError: setError,
        t,
      }),
    )
  const beginReplacement = (
    method: 'passphrase' | 'passkey',
    authMethod: 'primary' | 'recovery',
  ) =>
    run((current) =>
      runBeginReplacementDraft({
        vault,
        method,
        authMethod,
        current,
        unusedPasskey,
        secrets,
        onError: setError,
        onFocusConfirm: () => {
          focus.replacementFocus.current = 'confirm'
        },
        t,
      }),
    )
  const submitReplacement = () =>
    run((current) =>
      runSubmitReplacementDraft({
        ownerId,
        current,
        secrets,
        onRefresh,
        onError: setError,
        onMessage: setMessage,
        onFocusCancel: () => {
          focus.replacementFocus.current = 'cancel'
        },
        onFocusUnlock: focusUnlock,
        t,
      }),
    )
  const reconcile = () =>
    run((current) =>
      secrets.signedReplacement
        ? runReconcileSignedReplacement({
            ownerId,
            request: secrets.signedReplacement,
            current,
            secrets,
            onRefresh,
            onMessage: setMessage,
            onFocusUnlock: focusUnlock,
            t,
          })
        : runReconcileSetupOrLegacyReplacement({
            ownerId,
            candidate: secrets.candidate,
            replacement: secrets.replacement,
            storageKey: secrets.storageKey,
            current,
            onRefresh,
            onFinishSetup: finishSetup,
            onClearReplacement: (key) => {
              removeSessionItem(key)
              secrets.setReplacement(null)
            },
            onMessage: setMessage,
            t,
          }),
    )
  const unlock = () =>
    run((current) =>
      runUnlockVault({
        ownerId,
        vault,
        active,
        current,
        secrets,
        onError: setError,
        t,
      }),
    )

  const {candidate} = secrets
  const setupMethod =
    candidate?.primaryWrapper.purpose === 'passkey' ? 'passkey' : 'passphrase'
  const pending = !candidate?.primaryChecked
    ? 'primary'
    : !candidate?.recoveryChecked
      ? 'recovery'
      : null
  const verificationMissing =
    setup.verification === 'needed' || setup.verification === 'refused'
  const showSignIn = candidate
    ? !pending &&
      (setup.verification === 'refused' ||
        (setup.verification === 'needed' && !candidate.submitted))
    : verificationMissing
  const passkeysUnavailableOnServer =
    (passkeysConfigured ?? setup.serverPasskeysConfigured) === false
  const setupBlocked =
    busy || setup.passkeyCapable === null || setup.verification === 'unknown'
  const renderSignInAction = (size: 'md' | 'lg', describedBy = true) => (
    <Button
      key="sign-in"
      ref={focus.refs.signInButton}
      size={size}
      loading={setup.signingIn}
      disabled={busy || setup.signingIn}
      aria-describedby={describedBy ? signInHelpId : undefined}
      onClick={setup.beginSignIn}
      onKeyDown={ignoreHeldEnter}
    >
      {t('signInGoogle')}
    </Button>
  )
  const messages = (
    <>
      {error ? (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      ) : null}
      {vault && setup.signedOut && error ? (
        <div>
          <Link
            href={signInHref}
            className={buttonClass({variant: 'secondary', size: 'sm'})}
          >
            {t('signIn')}
          </Link>
        </div>
      ) : null}
      {message ? (
        <p role="status" className="text-ink-muted text-sm">
          {message}
        </p>
      ) : null}
    </>
  )

  if (!vault) {
    return (
      <VaultSetup
        closed={closed}
        setupStage={secrets.setupStage}
        setupMethod={setupMethod}
        candidate={candidate}
        phrase={secrets.phrase}
        kit={secrets.kit}
        entry={secrets.entry}
        reveal={secrets.reveal}
        phraseReveal={secrets.phraseReveal}
        setupReveal={secrets.setupReveal}
        busy={busy}
        starting={starting}
        passkeyCapable={setup.passkeyCapable}
        passkeysUnavailableOnServer={passkeysUnavailableOnServer}
        setupBlocked={setupBlocked}
        showSignIn={showSignIn}
        signedOut={setup.signedOut}
        pending={pending}
        copy={secrets.copy}
        primaryHeadingId={primaryHeadingId}
        recoveryHeadingId={recoveryHeadingId}
        signInHelpId={signInHelpId}
        setupHeadingRef={focus.refs.setupHeading}
        setupPrimaryButtonRef={focus.refs.setupPrimaryButton}
        verifyEntryRef={focus.refs.verifyEntry}
        verifyPrimaryButtonRef={focus.refs.verifyPrimaryButton}
        verifyRecoveryButtonRef={focus.refs.verifyRecoveryButton}
        activateButtonRef={focus.refs.activateButton}
        restartButtonRef={focus.refs.restartButton}
        renderSignInAction={renderSignInAction}
        messages={messages}
        onStart={(method) => void start(method)}
        onEntryChange={secrets.setEntry}
        onToggleReveal={() => secrets.setReveal(!secrets.reveal)}
        onTogglePhraseReveal={() =>
          secrets.setPhraseReveal(!secrets.phraseReveal)
        }
        onToggleSetupReveal={() => secrets.setSetupReveal(!secrets.setupReveal)}
        onCopySecret={(secret) => void secrets.copySecret(secret)}
        onContinueToVerify={secrets.continueToVerify}
        onDiscard={discardCandidate}
        onVerify={(purpose) => void verify(purpose)}
        onSubmit={() => void submit()}
        onReconcile={() => void reconcile()}
      />
    )
  }

  const purpose = vault.primaryWrapper.purpose
  const unlockMethod = purpose === 'passkey' ? 'passkey' : 'passphrase'
  const replacementOpen =
    vault.authorizationVersion === 1 &&
    authorizationSchema.safeParse(vault.authorization).success
  const onRetrySigned = (request: SignedReplacement) =>
    void run((current) =>
      runSendSignedReplacement({
        ownerId,
        request,
        current,
        secrets,
        onRefresh,
        onError: setError,
        onMessage: setMessage,
        onFocusUnlock: focusUnlock,
        t,
      }),
    )
  const forgetIntent = (request: SignedReplacement | null) =>
    void run((current) =>
      runForgetReplacementIntent({
        ownerId,
        request,
        current,
        secrets,
        onRefresh,
        onMessage: setMessage,
        message: t('replacementForgotten'),
      }),
    )
  const onCancelDraft = () => {
    const draft = secrets.activeReplacementDraft
    if (!draft) return
    focus.replacementFocus.current =
      draft.primaryWrapper.purpose === 'passkey' ? 'passkey' : 'passphrase'
    secrets.clearDraftSecrets()
  }
  const hasPendingBlock = Boolean(
    secrets.signedReplacement ||
    secrets.corruptReplacement ||
    secrets.replacement,
  )
  const sharedReplacementProps = {
    signedReplacement: secrets.signedReplacement,
    corruptReplacement: secrets.corruptReplacement,
    replacement: secrets.replacement,
    busy,
    onRetrySigned,
    onReconcile: () => void reconcile(),
    onForgetSigned: forgetIntent,
    onForgetCorrupt: () => forgetIntent(null),
  }
  const sharedDraftProps = {
    phrase: secrets.phrase,
    phraseReveal: secrets.phraseReveal,
    copy:
      secrets.copy?.secret === 'phrase' ? {failed: secrets.copy.failed} : null,
    replacementEntry: secrets.replacementEntry,
    replacementReveal: secrets.replacementReveal,
    replacementClearedReason: secrets.replacementClearedReason,
    confirmationEntryRef: focus.refs.confirmationEntry,
    confirmButtonRef: focus.refs.confirmButton,
    cancelDraftButtonRef: focus.refs.cancelDraftButton,
    onTogglePhraseReveal: () => secrets.setPhraseReveal(!secrets.phraseReveal),
    onCopyPhrase: () => void secrets.copySecret('phrase'),
    onReplacementEntryChange: secrets.setReplacementEntry,
    onToggleReplacementReveal: () =>
      secrets.setReplacementReveal(!secrets.replacementReveal),
  }
  const unlockForm = (
    <VaultUnlockForm
      bare={bare}
      online={setup.online}
      recovery={secrets.recovery}
      purpose={purpose}
      passkeysUnavailableOnServer={passkeysUnavailableOnServer}
      entry={secrets.entry}
      reveal={secrets.reveal}
      busy={busy}
      active={active}
      credentialEntryRef={focus.refs.credentialEntry}
      unlockButtonRef={focus.refs.unlockButton}
      methodButtonRef={focus.refs.methodButton}
      onEntryChange={secrets.setEntry}
      onToggleReveal={() => secrets.setReveal(!secrets.reveal)}
      onUnlock={() => void unlock()}
      onToggleRecovery={() => {
        secrets.setRecovery(!secrets.recovery)
        secrets.setReveal(false)
        secrets.setEntry('')
      }}
    />
  )
  const unlockPanel = !active ? (
    bare ? (
      <div className="mx-auto flex w-full max-w-sm flex-col gap-4">
        <div className="mx-auto w-full max-w-40 [&>div]:md:min-h-0!">
          <SetupScene stage="verify" method={unlockMethod} />
        </div>
        {unlockForm}
        {messages}
      </div>
    ) : (
      <div className="mx-auto grid w-full max-w-5xl grid-cols-1 items-center gap-8 md:grid-cols-2">
        <div className="[&>div]:md:order-none! [&>div]:md:col-start-auto! [&>div]:md:row-span-1! [&>div]:md:row-start-auto! [&>div]:md:min-h-0!">
          <SetupScene stage="verify" method={unlockMethod} />
        </div>
        <div className="mx-auto w-full max-w-md space-y-4">
          {unlockForm}
          {details && (hasPendingBlock || secrets.activeReplacementDraft) ? (
            <div className="border-hairline space-y-4 border-t pt-4 text-sm">
              <VaultReplacementPending {...sharedReplacementProps} />
              {secrets.activeReplacementDraft ? (
                <VaultReplacementDraft
                  {...sharedDraftProps}
                  draft={secrets.activeReplacementDraft}
                  active={active}
                  busy={busy}
                  onConfirm={() => void submitReplacement()}
                  onCancel={onCancelDraft}
                />
              ) : null}
            </div>
          ) : null}
          {messages}
        </div>
      </div>
    )
  ) : null

  const dialogMessagesVisible = Boolean(details && credentialsOpen && active)
  const credentialDialog = details ? (
    <Dialog
      ref={focus.refs.credentialsDialog}
      open={credentialsOpen && active}
      preventClose
      aria-busy={busy}
      aria-labelledby={credentialsHeadingId}
      onKeyDownCapture={(event) =>
        focus.handleDialogEscape(event, !busy, closeCredentials)
      }
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) closeCredentials()
      }}
      onClose={focus.restoreDialogOpener}
      className="bg-paper-raised text-ink border-hairline shadow-sheet backdrop:bg-paper/50 m-auto max-h-full w-full max-w-md overflow-y-auto rounded-lg border p-5 backdrop:backdrop-blur max-sm:mx-3 max-sm:w-auto"
    >
      <div className="space-y-4">
        <div className="flex items-center justify-between gap-3">
          <h2 id={credentialsHeadingId} className="font-serif text-lg">
            {t('credentialSettings')}
          </h2>
          <Button
            variant="ghost"
            iconOnly
            size="md"
            aria-label={tEditor('close')}
            title={tEditor('close')}
            disabled={busy}
            onClick={closeCredentials}
          >
            <IconX size={18} aria-hidden />
          </Button>
        </div>
        {active ? (
          <VaultReplacementContent
            {...sharedReplacementProps}
            {...sharedDraftProps}
            hasPendingReplacement={hasPendingBlock}
            active={active}
            activeReplacementDraft={secrets.activeReplacementDraft}
            replacementOpen={replacementOpen}
            purpose={purpose}
            replaceAuth={secrets.replaceAuth}
            entry={secrets.entry}
            reveal={secrets.reveal}
            passkeysUnavailableOnServer={passkeysUnavailableOnServer}
            credentialEntryRef={focus.refs.credentialEntry}
            replacePassphraseButtonRef={focus.refs.replacePassphraseButton}
            replacePasskeyButtonRef={focus.refs.replacePasskeyButton}
            onEntryChange={secrets.setEntry}
            onToggleReveal={() => secrets.setReveal(!secrets.reveal)}
            onBeginReplacement={(method, authMethod) =>
              void beginReplacement(method, authMethod)
            }
            onToggleReplaceAuth={() => {
              secrets.setReplaceAuth(
                secrets.replaceAuth === 'recovery' ? 'primary' : 'recovery',
              )
              secrets.setReveal(false)
              secrets.setEntry('')
            }}
            onConfirmDraft={() => void submitReplacement()}
            onCancelDraft={onCancelDraft}
          />
        ) : null}
        {dialogMessagesVisible ? messages : null}
      </div>
    </Dialog>
  ) : null

  return (
    <>
      {unlockPanel}
      {dialogMessagesVisible || !active ? null : messages}
      {credentialDialog}
    </>
  )
})
export default VaultControls

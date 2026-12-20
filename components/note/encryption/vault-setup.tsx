'use client'

import {type ReactNode, type RefObject} from 'react'
import {useTranslations} from 'next-intl'
import {
  IconCheck,
  IconCopy,
  IconEye,
  IconEyeOff,
  IconFingerprint,
  IconInfoCircle,
  IconKey,
  IconPassword,
  IconRefresh,
  IconShieldCheck,
} from '@tabler/icons-react'
import {cn} from 'cn'
import Button, {buttonClass} from '~/components/ui/button'
import PopoverBase from '~/components/ui/popover'
import type {VaultCandidate} from '~/lib/notes/encryption/candidate'
import SetupScene, {type SetupStage} from './setup-scene'
import SecretField, {ignoreHeldEnter, pressOnEnter} from './secret-field'

export type SetupSecretName = 'phrase' | 'kit'

// One secret on the save step. While hidden, a same-length placeholder sits
// under the blur: identical metrics (no reflow on reveal) and no key material in
// the DOM until the user reveals it.
function SetupSecret({
  label,
  value,
  placeholder,
  hiddenLabel,
  shown,
  toggleLabel,
  onToggle,
  copyLabel,
  copiedLabel,
  failedLabel,
  copy,
  onCopy,
}: {
  label: string
  value: string
  placeholder: string
  hiddenLabel: string
  shown: boolean
  toggleLabel: string
  onToggle: () => void
  copyLabel: string
  copiedLabel: string
  failedLabel: string
  copy: {failed: boolean} | null
  onCopy: () => void
}) {
  const copied = copy && !copy.failed
  return (
    <div className="relative grid min-h-22 content-center gap-1 py-3 pr-14 pl-4">
      <dt className="text-ink-muted text-xs font-medium">{label}</dt>
      <dd>
        <p
          className={cn(
            'font-mono text-sm wrap-anywhere',
            shown ? 'select-all' : 'blur-xs select-none',
          )}
        >
          {shown ? (
            value
          ) : (
            <>
              <span className="sr-only">{hiddenLabel}</span>
              <span aria-hidden="true">{placeholder}</span>
            </>
          )}
        </p>
      </dd>
      <dd
        role="status"
        className={copy?.failed ? 'text-ink-muted text-xs' : 'sr-only'}
      >
        {copied ? copiedLabel : copy ? failedLabel : null}
      </dd>
      <div className="absolute top-1/2 right-2 flex -translate-y-1/2 flex-col gap-2">
        <Button
          variant="ghost"
          iconOnly
          size="sm"
          pressMotion={false}
          aria-label={toggleLabel}
          title={toggleLabel}
          onClick={onToggle}
        >
          {shown ? (
            <IconEyeOff size={18} aria-hidden />
          ) : (
            <IconEye size={18} aria-hidden />
          )}
        </Button>
        <Button
          variant="ghost"
          iconOnly
          size="sm"
          pressMotion={false}
          aria-label={copyLabel}
          title={copied ? copiedLabel : copyLabel}
          onClick={onCopy}
        >
          {copied ? (
            <IconCheck size={18} aria-hidden />
          ) : (
            <IconCopy size={18} aria-hidden />
          )}
        </Button>
      </div>
    </div>
  )
}

type VaultSetupProps = {
  closed: boolean
  setupStage: SetupStage
  setupMethod: 'passkey' | 'passphrase'
  candidate: VaultCandidate | null
  phrase: string
  kit: string
  entry: string
  reveal: boolean
  phraseReveal: boolean
  setupReveal: boolean
  busy: boolean
  starting: 'passkey' | 'passphrase' | null
  passkeyCapable: boolean | null
  passkeysUnavailableOnServer: boolean
  setupBlocked: boolean
  showSignIn: boolean
  signedOut: boolean
  pending: 'primary' | 'recovery' | null
  copy: {secret: SetupSecretName; failed: boolean} | null
  primaryHeadingId: string
  recoveryHeadingId: string
  signInHelpId: string
  setupHeadingRef: RefObject<HTMLHeadingElement | null>
  setupPrimaryButtonRef: RefObject<HTMLButtonElement | null>
  verifyEntryRef: RefObject<HTMLInputElement | null>
  verifyPrimaryButtonRef: RefObject<HTMLButtonElement | null>
  verifyRecoveryButtonRef: RefObject<HTMLButtonElement | null>
  activateButtonRef: RefObject<HTMLButtonElement | null>
  restartButtonRef: RefObject<HTMLButtonElement | null>
  renderSignInAction: (size: 'md' | 'lg', describedBy?: boolean) => ReactNode
  messages: ReactNode
  onStart: (method: 'passphrase' | 'passkey') => void
  onEntryChange: (value: string) => void
  onToggleReveal: () => void
  onTogglePhraseReveal: () => void
  onToggleSetupReveal: () => void
  onCopySecret: (secret: SetupSecretName) => void
  onContinueToVerify: () => void
  onDiscard: () => void
  onVerify: (purpose: 'primary' | 'recovery') => void
  onSubmit: () => void
  onReconcile: () => void
}

export default function VaultSetup({
  closed,
  setupStage,
  setupMethod,
  candidate,
  phrase,
  kit,
  entry,
  reveal,
  phraseReveal,
  setupReveal,
  busy,
  starting,
  passkeyCapable,
  passkeysUnavailableOnServer,
  setupBlocked,
  showSignIn,
  signedOut,
  pending,
  copy,
  primaryHeadingId,
  recoveryHeadingId,
  signInHelpId,
  setupHeadingRef,
  setupPrimaryButtonRef,
  verifyEntryRef,
  verifyPrimaryButtonRef,
  verifyRecoveryButtonRef,
  activateButtonRef,
  restartButtonRef,
  renderSignInAction,
  messages,
  onStart,
  onEntryChange,
  onToggleReveal,
  onTogglePhraseReveal,
  onToggleSetupReveal,
  onCopySecret,
  onContinueToVerify,
  onDiscard,
  onVerify,
  onSubmit,
  onReconcile,
}: VaultSetupProps) {
  const t = useTranslations('note.vault')
  if (closed) {
    return (
      <section
        aria-label={t('heading')}
        className="grid gap-y-5 md:grid-cols-2 md:gap-x-12 lg:gap-x-16"
      >
        <SetupScene stage="setup" />
        <div className="min-w-0 md:col-start-2 md:row-start-1 md:self-end">
          <h1
            ref={setupHeadingRef}
            tabIndex={-1}
            className="font-serif text-4xl font-normal tracking-tight outline-none sm:text-5xl"
          >
            {t('heading')}
          </h1>
        </div>
        <div className="min-w-0 md:col-start-2 md:row-start-2">
          <p className="text-ink text-base leading-relaxed">{t('disabled')}</p>
          <p className="text-ink-muted mt-2 text-sm leading-relaxed">
            {t('disabledHint')}
          </p>
        </div>
      </section>
    )
  }
  const primaryLabel = t(
    setupMethod === 'passkey' ? 'passkeyLabel' : 'passphraseLabel',
  )
  const PrimaryIcon = setupMethod === 'passkey' ? IconFingerprint : IconPassword
  const setupViews: Record<SetupStage, {title: string; hint: string}> = {
    setup: {title: t('heading'), hint: t('setupHint')},
    backup: {title: t('backupTitle'), hint: t('backupHint')},
    verify: {title: t('verifyTitle'), hint: t('verifyHint')},
  }
  const setupView = setupViews[setupStage]
  return (
    <section
      aria-label={t('heading')}
      className="grid gap-y-5 md:grid-cols-2 md:gap-x-12 lg:gap-x-16"
    >
      <div className="min-w-0 md:col-start-2 md:row-start-1 md:self-end">
        <h1
          ref={setupHeadingRef}
          tabIndex={-1}
          className="font-serif text-4xl font-normal tracking-tight outline-none sm:text-5xl"
        >
          {setupView.title}
        </h1>
        <p className="text-ink-muted mt-2 text-base leading-relaxed">
          {setupView.hint}
        </p>
      </div>
      <SetupScene
        stage={setupStage}
        method={setupMethod}
        primaryChecked={candidate?.primaryChecked}
        recoveryChecked={candidate?.recoveryChecked}
      />
      <div className="min-w-0 md:col-start-2 md:row-start-2">
        {setupStage === 'setup' ? (
          <>
            {showSignIn ? (
              <div className="space-y-3">
                <p id={signInHelpId} className="text-sm leading-relaxed">
                  {t('signInHelp')}
                </p>
                {renderSignInAction('lg')}
              </div>
            ) : passkeyCapable && !passkeysUnavailableOnServer ? (
              <>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  <Button
                    key="setup-passkey"
                    ref={setupPrimaryButtonRef}
                    size="lg"
                    loading={starting === 'passkey'}
                    disabled={setupBlocked}
                    onClick={() => onStart('passkey')}
                  >
                    {starting === 'passkey' ? null : (
                      <IconFingerprint size={20} aria-hidden />
                    )}
                    {t('setupPasskey')}
                  </Button>
                  <Button
                    key="setup-passphrase"
                    variant="link"
                    disabled={setupBlocked}
                    onClick={() => onStart('passphrase')}
                  >
                    {t('setup')}
                  </Button>
                </div>
                <p className="text-ink-muted mt-3 text-xs">
                  {t('passkeyPending')}
                </p>
              </>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  <Button
                    key="setup-passphrase"
                    ref={setupPrimaryButtonRef}
                    size="lg"
                    loading={starting === 'passphrase'}
                    disabled={setupBlocked}
                    onClick={() => onStart('passphrase')}
                  >
                    {starting === 'passphrase' ? null : (
                      <IconPassword size={20} aria-hidden />
                    )}
                    {t('setup')}
                  </Button>
                  {!passkeysUnavailableOnServer ? (
                    <Button
                      key="setup-passkey"
                      variant="link"
                      disabled={setupBlocked}
                      onClick={() => onStart('passkey')}
                    >
                      {t('setupPasskey')}
                    </Button>
                  ) : null}
                </div>
                {passkeysUnavailableOnServer ? (
                  <p className="text-ink-muted mt-3 text-xs">
                    {t('passkeyNotConfigured')}
                  </p>
                ) : passkeyCapable === false ? (
                  <p className="text-ink-muted mt-3 text-xs">
                    {t('passkeyUnavailable')}
                  </p>
                ) : null}
              </>
            )}
            <div className="border-hairline mt-6 border-t pt-1">
              <PopoverBase
                anchor="bottom-start"
                trigger={
                  <>
                    <IconInfoCircle size={16} aria-hidden />{' '}
                    {t('privacyTrigger')}
                  </>
                }
                triggerClassName={cn(
                  buttonClass({variant: 'ghost'}),
                  'text-ink-muted px-1',
                )}
                className="border-hairline bg-paper-raised text-ink shadow-sheet max-w-72 rounded-lg border p-4 text-sm leading-relaxed"
              >
                {t('privacy')}
              </PopoverBase>
            </div>
          </>
        ) : setupStage === 'backup' ? (
          <div className="space-y-5">
            <dl className="bg-paper-raised border-hairline divide-hairline divide-y rounded-lg border">
              {phrase ? (
                <SetupSecret
                  label={primaryLabel}
                  value={phrase}
                  // Spaces stay, so the placeholder wraps as the words do.
                  placeholder={phrase.replace(/[^ ]/g, 'x')}
                  hiddenLabel={t('phraseHidden')}
                  shown={phraseReveal}
                  toggleLabel={t(phraseReveal ? 'hidePhrase' : 'showPhrase')}
                  onToggle={onTogglePhraseReveal}
                  copyLabel={t('copyPhrase')}
                  copiedLabel={t('copyPhraseSuccess')}
                  failedLabel={t('copyPhraseFailed')}
                  copy={copy?.secret === 'phrase' ? copy : null}
                  onCopy={() => onCopySecret('phrase')}
                />
              ) : (
                <div className="space-y-1 p-4">
                  <dt className="text-ink-muted text-xs font-medium">
                    {primaryLabel}
                  </dt>
                  <dd className="text-sm break-words">{t('passkeySaved')}</dd>
                </div>
              )}
              <SetupSecret
                label={t('recoveryKey')}
                value={kit}
                placeholder={kit.replace(/[^.]/g, 'x')}
                hiddenLabel={t('kitHidden')}
                shown={setupReveal}
                toggleLabel={t(setupReveal ? 'hide' : 'reveal')}
                onToggle={onToggleSetupReveal}
                copyLabel={t('copyKey')}
                copiedLabel={t('copyKeySuccess')}
                failedLabel={t('copyKeyFailed')}
                copy={copy?.secret === 'kit' ? copy : null}
                onCopy={() => onCopySecret('kit')}
              />
            </dl>
            <p className="border-hairline bg-paper-raised text-ink flex gap-2 rounded-lg border p-3 text-sm leading-relaxed">
              <IconInfoCircle
                size={18}
                className="mt-0.5 shrink-0"
                aria-hidden
              />
              {t('backupWarning')}
            </p>
            <p className="text-ink-muted text-sm leading-relaxed">
              {t('lossWarning')}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button disabled={busy} onClick={onContinueToVerify}>
                {t('continueToVerify')}
              </Button>
              <Button variant="ghost" disabled={busy} onClick={onDiscard}>
                {t('changeMethod')}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-5">
            <div className="grid gap-2">
              <div
                className="border-hairline overflow-hidden rounded-lg border"
                role="group"
                aria-labelledby={primaryHeadingId}
              >
                <div
                  id={primaryHeadingId}
                  className="flex min-h-11 items-center gap-2 px-3 py-2 text-sm font-medium"
                >
                  {candidate?.primaryChecked ? (
                    <IconCheck size={18} className="text-success" aria-hidden />
                  ) : (
                    <PrimaryIcon size={18} aria-hidden />
                  )}
                  {primaryLabel}
                </div>
                {/* Height animates via grid-template-rows 0fr to 1fr. Closed
                    bodies carry visibility:hidden (excluded from role
                    queries and the accessibility tree once collapsed) plus
                    inert, which already covers the collapse window. Visibility
                    is not transitioned: a focus handoff right after expansion
                    must land, and focus() is a no-op on a hidden element. */}
                <div
                  className={cn(
                    'grid grid-rows-[0fr] transition-[grid-template-rows] duration-200 motion-reduce:transition-none',
                    pending === 'primary' ? 'grid-rows-[1fr]' : 'invisible',
                  )}
                >
                  <div
                    className="min-h-0 overflow-hidden"
                    inert={pending !== 'primary'}
                  >
                    <div className="space-y-3 px-3 pt-1 pb-3">
                      {setupMethod === 'passphrase' ? (
                        <SecretField
                          value={entry}
                          onChange={onEntryChange}
                          revealed={reveal}
                          onToggleReveal={onToggleReveal}
                          ariaLabel={primaryLabel}
                          toggleLabel={t(reveal ? 'hide' : 'reveal')}
                          onEnter={(event) =>
                            pressOnEnter(event, verifyPrimaryButtonRef.current)
                          }
                        />
                      ) : null}
                      {candidate?.passkeyExpired ? (
                        <p role="alert" className="text-destructive text-sm">
                          {t('setupPasskeyExpired')}
                        </p>
                      ) : (
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            ref={verifyPrimaryButtonRef}
                            variant="secondary"
                            size="sm"
                            loading={busy}
                            disabled={setupMethod === 'passphrase' && !entry}
                            onClick={() => onVerify('primary')}
                          >
                            {setupMethod === 'passkey'
                              ? t('verifyPasskey')
                              : t('verifyPrimary')}
                          </Button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>
              <div
                className="border-hairline overflow-hidden rounded-lg border"
                role="group"
                aria-labelledby={recoveryHeadingId}
              >
                <div
                  id={recoveryHeadingId}
                  className="flex min-h-11 items-center gap-2 px-3 py-2 text-sm font-medium"
                >
                  {candidate?.recoveryChecked ? (
                    <IconCheck size={18} className="text-success" aria-hidden />
                  ) : (
                    <IconKey size={18} aria-hidden />
                  )}
                  {t('recoveryKey')}
                </div>
                <div
                  className={cn(
                    'grid grid-rows-[0fr] transition-[grid-template-rows] duration-200 motion-reduce:transition-none',
                    pending === 'recovery' ? 'grid-rows-[1fr]' : 'invisible',
                  )}
                >
                  <div
                    className="min-h-0 overflow-hidden"
                    inert={pending !== 'recovery'}
                  >
                    <div className="space-y-3 px-3 pt-1 pb-3">
                      <SecretField
                        ref={verifyEntryRef}
                        value={entry}
                        onChange={onEntryChange}
                        revealed={reveal}
                        onToggleReveal={onToggleReveal}
                        ariaLabel={t('recoveryKey')}
                        toggleLabel={t(reveal ? 'hide' : 'reveal')}
                        onEnter={(event) =>
                          pressOnEnter(event, verifyRecoveryButtonRef.current)
                        }
                      />
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          ref={verifyRecoveryButtonRef}
                          variant="secondary"
                          size="sm"
                          loading={busy}
                          disabled={!entry}
                          onClick={() => onVerify('recovery')}
                        >
                          {t('verifyRecovery')}
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
            <p className="sr-only" role="status">
              {t('checksComplete', {
                done:
                  Number(Boolean(candidate?.primaryChecked)) +
                  Number(Boolean(candidate?.recoveryChecked)),
              })}
            </p>
            {showSignIn ? (
              <p id={signInHelpId} className="text-sm leading-relaxed">
                {t('signInFinishHelp')}
              </p>
            ) : null}
            <div className="flex flex-wrap items-center gap-2">
              {showSignIn ? (
                renderSignInAction('md')
              ) : (
                <Button
                  ref={activateButtonRef}
                  loading={busy}
                  disabled={
                    !candidate?.primaryChecked || !candidate?.recoveryChecked
                  }
                  onClick={onSubmit}
                  onKeyDown={ignoreHeldEnter}
                >
                  {busy ? null : <IconShieldCheck size={20} aria-hidden />}
                  {t(candidate?.submitted ? 'retrySetup' : 'activate')}
                </Button>
              )}
              {!showSignIn && pending === 'primary' && signedOut
                ? renderSignInAction('md', false)
                : null}
              {candidate?.submitted ? (
                <Button
                  variant="secondary"
                  loading={busy}
                  onClick={onReconcile}
                >
                  {t('reconcile')}
                </Button>
              ) : null}
              {!candidate?.submitted && (
                <Button
                  ref={restartButtonRef}
                  variant="ghost"
                  disabled={busy}
                  onClick={onDiscard}
                >
                  <IconRefresh size={18} aria-hidden /> {t('restart')}
                </Button>
              )}
            </div>
          </div>
        )}
        {messages}
      </div>
    </section>
  )
}

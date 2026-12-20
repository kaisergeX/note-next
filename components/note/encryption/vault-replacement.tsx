'use client'

import {type RefObject} from 'react'
import {useTranslations} from 'next-intl'
import {IconCheck, IconCopy, IconEye, IconEyeOff} from '@tabler/icons-react'
import {cn} from 'cn'
import Button from '~/components/ui/button'
import type {SignedReplacement} from '~/lib/notes/encryption/authorization'
import type {ReplacementCandidate} from '~/lib/notes/encryption/candidate'
import SecretField, {ignoreHeldEnter, pressOnEnter} from './secret-field'

export type LegacyReplacement = {
  operationId: string
  expectedRevision: string
  submitted: boolean
}

type PendingProps = {
  signedReplacement: SignedReplacement | null
  corruptReplacement: boolean
  replacement: LegacyReplacement | null
  busy: boolean
  onRetrySigned: (request: SignedReplacement) => void
  onReconcile: () => void
  onForgetSigned: (request: SignedReplacement) => void
  onForgetCorrupt: () => void
}

export function VaultReplacementPending({
  signedReplacement,
  corruptReplacement,
  replacement,
  busy,
  onRetrySigned,
  onReconcile,
  onForgetSigned,
  onForgetCorrupt,
}: PendingProps) {
  const t = useTranslations('note.vault')
  if (signedReplacement) {
    return (
      <div className="space-y-2">
        <p className="text-sm">{t('replacementPending')}</p>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="secondary"
            loading={busy}
            onClick={() => onRetrySigned(signedReplacement)}
          >
            {t('retryReplacement')}
          </Button>
          <Button variant="secondary" loading={busy} onClick={onReconcile}>
            {t('reconcile')}
          </Button>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => onForgetSigned(signedReplacement)}
          >
            {t('forgetReplacement')}
          </Button>
        </div>
      </div>
    )
  }
  if (corruptReplacement) {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-destructive text-sm">
          {t('replacementCorrupt')}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button variant="ghost" disabled={busy} onClick={onForgetCorrupt}>
            {t('forgetReplacement')}
          </Button>
        </div>
      </div>
    )
  }
  if (replacement) {
    return (
      <div className="space-y-2">
        <p className="text-sm">{t('replacementCheck')}</p>
        <Button variant="secondary" loading={busy} onClick={onReconcile}>
          {t('reconcile')}
        </Button>
      </div>
    )
  }
  return null
}

type DraftProps = {
  draft: ReplacementCandidate
  active: boolean
  phrase: string
  phraseReveal: boolean
  copy: {failed: boolean} | null
  replacementEntry: string
  replacementReveal: boolean
  replacementClearedReason: 'hidden' | 'locked' | 'closed' | null
  busy: boolean
  confirmationEntryRef: RefObject<HTMLInputElement | null>
  confirmButtonRef: RefObject<HTMLButtonElement | null>
  cancelDraftButtonRef: RefObject<HTMLButtonElement | null>
  onTogglePhraseReveal: () => void
  onCopyPhrase: () => void
  onReplacementEntryChange: (value: string) => void
  onToggleReplacementReveal: () => void
  onConfirm: () => void
  onCancel: () => void
}

export function VaultReplacementDraft({
  draft,
  active,
  phrase,
  phraseReveal,
  copy,
  replacementEntry,
  replacementReveal,
  replacementClearedReason,
  busy,
  confirmationEntryRef,
  confirmButtonRef,
  cancelDraftButtonRef,
  onTogglePhraseReveal,
  onCopyPhrase,
  onReplacementEntryChange,
  onToggleReplacementReveal,
  onConfirm,
  onCancel,
}: DraftProps) {
  const t = useTranslations('note.vault')
  const copied = copy && !copy.failed
  return (
    <div className="border-hairline space-y-3 rounded-lg border p-4">
      {draft.passkeyExpired ? (
        <p role="alert" className="text-destructive text-sm">
          {t('replacementDraftExpired')}
        </p>
      ) : (!active || !phrase) && draft.primaryWrapper.purpose !== 'passkey' ? (
        <p
          role={
            replacementClearedReason === 'hidden' ||
            replacementClearedReason === 'locked'
              ? 'alert'
              : undefined
          }
          className="text-ink-muted text-sm"
        >
          {t(
            replacementClearedReason === 'hidden'
              ? 'replacementPhraseCleared'
              : replacementClearedReason === 'locked'
                ? 'replacementPhraseLocked'
                : replacementClearedReason === 'closed'
                  ? 'replacementPhraseClosed'
                  : 'replacementPhraseHidden',
          )}
        </p>
      ) : (
        <p className="text-ink-muted text-sm">{t('replacementConfirmHelp')}</p>
      )}
      {active && phrase ? (
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <p
              className={cn(
                'min-w-0 flex-1 font-mono text-sm wrap-anywhere',
                phraseReveal ? 'select-all' : 'blur-xs select-none',
              )}
            >
              {phraseReveal ? (
                phrase
              ) : (
                <>
                  <span className="sr-only">{t('phraseHidden')}</span>
                  <span aria-hidden="true">{phrase.replace(/[^ ]/g, 'x')}</span>
                </>
              )}
            </p>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                variant="ghost"
                iconOnly
                size="sm"
                pressMotion={false}
                aria-label={t(phraseReveal ? 'hidePhrase' : 'showPhrase')}
                title={t(phraseReveal ? 'hidePhrase' : 'showPhrase')}
                onClick={onTogglePhraseReveal}
              >
                {phraseReveal ? (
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
                aria-label={t('copyPhrase')}
                title={t(copied ? 'copyPhraseSuccess' : 'copyPhrase')}
                onClick={onCopyPhrase}
              >
                {copied ? (
                  <IconCheck size={18} aria-hidden />
                ) : (
                  <IconCopy size={18} aria-hidden />
                )}
              </Button>
            </div>
          </div>
          <p
            role="status"
            className={copy?.failed ? 'text-ink-muted text-xs' : 'sr-only'}
          >
            {copied
              ? t('copyPhraseSuccess')
              : copy
                ? t('copyPhraseFailed')
                : null}
          </p>
        </div>
      ) : null}
      {draft.primaryWrapper.purpose !== 'passkey' ? (
        <div className="space-y-2">
          <span className="block">{t('replacementConfirmation')}</span>
          <SecretField
            ref={confirmationEntryRef}
            value={replacementEntry}
            onChange={onReplacementEntryChange}
            revealed={replacementReveal}
            onToggleReveal={onToggleReplacementReveal}
            ariaLabel={t('replacementConfirmation')}
            toggleLabel={t(replacementReveal ? 'hide' : 'reveal')}
            onEnter={(event) => pressOnEnter(event, confirmButtonRef.current)}
          />
        </div>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {!draft.passkeyExpired && (
          <Button
            ref={confirmButtonRef}
            loading={busy}
            disabled={
              !replacementEntry && draft.primaryWrapper.purpose !== 'passkey'
            }
            onClick={onConfirm}
            onKeyDown={ignoreHeldEnter}
          >
            {t('confirmReplacement')}
          </Button>
        )}
        <Button
          ref={cancelDraftButtonRef}
          onKeyDown={ignoreHeldEnter}
          variant="ghost"
          disabled={busy}
          onClick={onCancel}
        >
          {t('cancelReplacement')}
        </Button>
      </div>
    </div>
  )
}

type ContentProps = PendingProps & {
  active: boolean
  activeReplacementDraft: ReplacementCandidate | null
  replacementOpen: boolean
  hasPendingReplacement: boolean
  purpose: 'passkey' | 'passphrase' | 'recovery'
  replaceAuth: 'primary' | 'recovery'
  entry: string
  reveal: boolean
  passkeysUnavailableOnServer: boolean
  phrase: string
  phraseReveal: boolean
  copy: {failed: boolean} | null
  replacementEntry: string
  replacementReveal: boolean
  replacementClearedReason: 'hidden' | 'locked' | 'closed' | null
  credentialEntryRef: RefObject<HTMLInputElement | null>
  replacePassphraseButtonRef: RefObject<HTMLButtonElement | null>
  replacePasskeyButtonRef: RefObject<HTMLButtonElement | null>
  confirmationEntryRef: RefObject<HTMLInputElement | null>
  confirmButtonRef: RefObject<HTMLButtonElement | null>
  cancelDraftButtonRef: RefObject<HTMLButtonElement | null>
  onEntryChange: (value: string) => void
  onToggleReveal: () => void
  onTogglePhraseReveal: () => void
  onCopyPhrase: () => void
  onReplacementEntryChange: (value: string) => void
  onToggleReplacementReveal: () => void
  onBeginReplacement: (
    method: 'passphrase' | 'passkey',
    authMethod: 'primary' | 'recovery',
  ) => void
  onToggleReplaceAuth: () => void
  onConfirmDraft: () => void
  onCancelDraft: () => void
}

export default function VaultReplacementContent({
  signedReplacement,
  corruptReplacement,
  replacement,
  busy,
  onRetrySigned,
  onReconcile,
  onForgetSigned,
  onForgetCorrupt,
  active,
  activeReplacementDraft,
  replacementOpen,
  hasPendingReplacement,
  purpose,
  replaceAuth,
  entry,
  reveal,
  passkeysUnavailableOnServer,
  phrase,
  phraseReveal,
  copy,
  replacementEntry,
  replacementReveal,
  replacementClearedReason,
  credentialEntryRef,
  replacePassphraseButtonRef,
  replacePasskeyButtonRef,
  confirmationEntryRef,
  confirmButtonRef,
  cancelDraftButtonRef,
  onEntryChange,
  onToggleReveal,
  onTogglePhraseReveal,
  onCopyPhrase,
  onReplacementEntryChange,
  onToggleReplacementReveal,
  onBeginReplacement,
  onToggleReplaceAuth,
  onConfirmDraft,
  onCancelDraft,
}: ContentProps) {
  const t = useTranslations('note.vault')
  const replaceNeedsSecret = replaceAuth === 'recovery' || purpose !== 'passkey'
  return (
    <div className="space-y-4 text-sm">
      <VaultReplacementPending
        signedReplacement={signedReplacement}
        corruptReplacement={corruptReplacement}
        replacement={replacement}
        busy={busy}
        onRetrySigned={onRetrySigned}
        onReconcile={onReconcile}
        onForgetSigned={onForgetSigned}
        onForgetCorrupt={onForgetCorrupt}
      />
      {activeReplacementDraft ? (
        <VaultReplacementDraft
          draft={activeReplacementDraft}
          active={active}
          phrase={phrase}
          phraseReveal={phraseReveal}
          copy={copy}
          replacementEntry={replacementEntry}
          replacementReveal={replacementReveal}
          replacementClearedReason={replacementClearedReason}
          busy={busy}
          confirmationEntryRef={confirmationEntryRef}
          confirmButtonRef={confirmButtonRef}
          cancelDraftButtonRef={cancelDraftButtonRef}
          onTogglePhraseReveal={onTogglePhraseReveal}
          onCopyPhrase={onCopyPhrase}
          onReplacementEntryChange={onReplacementEntryChange}
          onToggleReplacementReveal={onToggleReplacementReveal}
          onConfirm={onConfirmDraft}
          onCancel={onCancelDraft}
        />
      ) : (
        <div className="space-y-4">
          <p className="text-ink-muted text-sm">{t('disclosure')}</p>
          {replacementOpen && !hasPendingReplacement ? (
            <div className="space-y-3">
              <p className="text-ink-muted text-sm">{t('replacementHelp')}</p>
              <p className="text-ink-muted text-sm">
                {t('replacementOldCopy')}
              </p>
              {replaceNeedsSecret ? (
                <div className="space-y-2">
                  <span className="block">
                    {t(
                      replaceAuth === 'recovery' ? 'recoveryKey' : 'passphrase',
                    )}
                  </span>
                  <SecretField
                    ref={credentialEntryRef}
                    value={entry}
                    onChange={onEntryChange}
                    revealed={reveal}
                    onToggleReveal={onToggleReveal}
                    ariaLabel={t(
                      replaceAuth === 'recovery' ? 'recoveryKey' : 'passphrase',
                    )}
                    toggleLabel={t(reveal ? 'hide' : 'reveal')}
                  />
                </div>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  ref={replacePassphraseButtonRef}
                  variant="secondary"
                  loading={busy}
                  disabled={busy || (replaceNeedsSecret && !entry)}
                  onClick={() => onBeginReplacement('passphrase', replaceAuth)}
                  onKeyDown={ignoreHeldEnter}
                >
                  {t('replacePassphrase')}
                </Button>
                {!passkeysUnavailableOnServer ? (
                  <Button
                    ref={replacePasskeyButtonRef}
                    variant="secondary"
                    loading={busy}
                    disabled={busy || (replaceNeedsSecret && !entry)}
                    onClick={() => onBeginReplacement('passkey', replaceAuth)}
                    onKeyDown={ignoreHeldEnter}
                  >
                    {t('replacePasskey')}
                  </Button>
                ) : null}
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={onToggleReplaceAuth}
                >
                  {t(
                    replaceAuth === 'recovery'
                      ? purpose === 'passkey'
                        ? 'usePasskey'
                        : 'usePassphrase'
                      : 'useRecovery',
                  )}
                </Button>
              </div>
              {passkeysUnavailableOnServer ? (
                <p className="text-ink-muted text-xs">
                  {t('passkeyNotConfigured')}
                </p>
              ) : null}
            </div>
          ) : replacementOpen ? null : (
            <p className="text-ink-muted text-sm">{t('replacementClosed')}</p>
          )}
        </div>
      )}
    </div>
  )
}

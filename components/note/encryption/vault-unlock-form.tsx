'use client'

import {type RefObject} from 'react'
import {useTranslations} from 'next-intl'
import {IconFingerprint, IconKey, IconPassword} from '@tabler/icons-react'
import Button from '~/components/ui/button'
import SecretField, {pressOnEnter} from './secret-field'

type VaultUnlockFormProps = {
  bare: boolean
  online: boolean
  recovery: boolean
  purpose: 'passkey' | 'passphrase' | 'recovery'
  passkeysUnavailableOnServer: boolean
  entry: string
  reveal: boolean
  busy: boolean
  active: boolean
  credentialEntryRef: RefObject<HTMLInputElement | null>
  unlockButtonRef: RefObject<HTMLButtonElement | null>
  methodButtonRef: RefObject<HTMLButtonElement | null>
  onEntryChange: (value: string) => void
  onToggleReveal: () => void
  onUnlock: () => void
  onToggleRecovery: () => void
}

export default function VaultUnlockForm({
  bare,
  online,
  recovery,
  purpose,
  passkeysUnavailableOnServer,
  entry,
  reveal,
  busy,
  active,
  credentialEntryRef,
  unlockButtonRef,
  methodButtonRef,
  onEntryChange,
  onToggleReveal,
  onUnlock,
  onToggleRecovery,
}: VaultUnlockFormProps) {
  const t = useTranslations('note.vault')
  return (
    <section aria-label={t('unlockHeading')} className="w-full space-y-4">
      {!bare && <h2 className="font-serif text-lg">{t('unlockHeading')}</h2>}
      {!online && !recovery && purpose === 'passkey' ? (
        <p role="status" className="text-ink text-sm leading-relaxed">
          {t('passkeyOffline')}
        </p>
      ) : !recovery && purpose === 'passkey' && passkeysUnavailableOnServer ? (
        <p role="status" className="text-ink text-sm leading-relaxed">
          {t('passkeyNotConfigured')}
        </p>
      ) : null}
      {recovery || purpose !== 'passkey' ? (
        <div className="space-y-2">
          <span className="block">
            {t(recovery ? 'recoveryKey' : 'passphrase')}
          </span>
          <SecretField
            ref={credentialEntryRef}
            value={entry}
            onChange={onEntryChange}
            revealed={reveal}
            onToggleReveal={onToggleReveal}
            ariaLabel={t(recovery ? 'recoveryKey' : 'passphrase')}
            toggleLabel={t(reveal ? 'hide' : 'reveal')}
            onEnter={(event) => pressOnEnter(event, unlockButtonRef.current)}
          />
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          ref={unlockButtonRef}
          loading={busy}
          onClick={onUnlock}
          disabled={active || (!entry && (recovery || purpose !== 'passkey'))}
        >
          {busy ? null : recovery ? (
            <IconKey size={18} aria-hidden />
          ) : purpose === 'passkey' ? (
            <IconFingerprint size={18} aria-hidden />
          ) : (
            <IconPassword size={18} aria-hidden />
          )}
          {t('unlock')}
        </Button>
        <Button
          ref={methodButtonRef}
          variant="ghost"
          disabled={busy}
          onClick={onToggleRecovery}
        >
          {t(
            recovery
              ? purpose === 'passkey'
                ? 'usePasskey'
                : 'usePassphrase'
              : 'useRecovery',
          )}
        </Button>
      </div>
    </section>
  )
}

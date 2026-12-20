'use client'

import {forwardRef} from 'react'
import {useLocale, useTranslations} from 'next-intl'
import Button, {buttonClass} from '~/components/ui/button'
import {Link, usePathname} from '~/i18n/navigation'

export function buildSignInHref(locale: string, pathname: string) {
  return {
    pathname: '/login' as const,
    query: {callbackUrl: `${locale}${pathname}`.replace(/^\/+/, '')},
  }
}

export const VaultBlockedNotice = forwardRef<
  HTMLDivElement,
  {
    discard: boolean
    onRetry: () => void
    onDiscard: () => void
  }
>(function VaultBlockedNotice({discard, onRetry, onDiscard}, ref) {
  const t = useTranslations('note.encryption')
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="alert"
      className="focus-visible:outline-accent space-y-3 focus-visible:outline-2 focus-visible:outline-offset-2"
    >
      <p>{t('blocked')}</p>
      <div className="flex flex-wrap gap-2">
        <Button onClick={onRetry}>{t('retry')}</Button>
        <Button variant="danger" onClick={onDiscard}>
          {t(discard ? 'confirmDiscard' : 'discard')}
        </Button>
      </div>
    </div>
  )
})

export const VaultLoadErrorNotice = forwardRef<
  HTMLDivElement,
  {
    signedOut: boolean
    accountChanged?: boolean
    onRetry: () => void
  }
>(function VaultLoadErrorNotice(
  {signedOut, accountChanged = false, onRetry},
  ref,
) {
  const t = useTranslations('note.encryption')
  const vaultText = useTranslations('note.vault')
  const locale = useLocale()
  const pathname = usePathname()
  const signInHref = buildSignInHref(locale, pathname)
  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="alert"
      className="focus-visible:outline-accent flex flex-wrap items-center gap-2 focus-visible:outline-2 focus-visible:outline-offset-2"
    >
      <p>
        {accountChanged
          ? vaultText('signInAccountChanged')
          : signedOut
            ? vaultText('signedOut')
            : t('loadFailed')}
      </p>
      {!accountChanged && signedOut && (
        <Link
          href={signInHref}
          className={buttonClass({variant: 'secondary', size: 'sm'})}
        >
          {vaultText('signIn')}
        </Link>
      )}
      <Button variant="secondary" onClick={onRetry}>
        {t('retry')}
      </Button>
    </div>
  )
})

export function VaultRefreshErrorNotice({
  accountChanged,
  signedOut,
  onRetry,
}: {
  accountChanged: boolean
  signedOut: boolean
  onRetry: () => void
}) {
  const t = useTranslations('note.encryption')
  const vaultText = useTranslations('note.vault')
  const locale = useLocale()
  const pathname = usePathname()
  const signInHref = buildSignInHref(locale, pathname)
  return (
    <div
      role="alert"
      className="mb-3 flex flex-wrap items-center gap-2 text-sm"
    >
      <p>
        {accountChanged
          ? vaultText('signInAccountChanged')
          : signedOut
            ? vaultText('signedOut')
            : t('refreshFailed')}
      </p>
      {!accountChanged && signedOut && (
        <Link
          href={signInHref}
          className={buttonClass({variant: 'secondary', size: 'sm'})}
        >
          {vaultText('signIn')}
        </Link>
      )}
      {!accountChanged && (
        <Button variant="secondary" size="sm" onClick={onRetry}>
          {t('retry')}
        </Button>
      )}
    </div>
  )
}

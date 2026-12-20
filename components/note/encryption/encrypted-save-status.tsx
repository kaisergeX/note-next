'use client'

import {useLocale, useTranslations} from 'next-intl'
import {
  IconAlertTriangle,
  IconCircleX,
  IconCloud,
  IconCloudCheck,
  IconCloudUp,
  IconLoader2,
} from '@tabler/icons-react'
import {cn} from 'cn'
import type {NoteTheme} from '~/db/schema/notes'
import Button, {buttonClass} from '~/components/ui/button'
import PopoverBase from '~/components/ui/popover'
import {Link, usePathname} from '~/i18n/navigation'
import type {PersistenceStatus} from '~/lib/notes/encryption/editor-session'
import {NoteThemePicker} from '../note-theme-picker'
import {buildSignInHref} from './vault-notices'

export type {PersistenceStatus}

const DANGER_STATUSES: PersistenceStatus[] = [
  'error',
  'open_error',
  'recovery_error',
  'unavailable',
  'disabled',
  'invalid_input',
  'reload_required',
]
const WARNING_STATUSES: PersistenceStatus[] = [
  'conflict',
  'review_required',
  'unauthenticated',
  'account_changed',
  'title_limit',
  'content_limit',
  'close_pending',
  'superseded',
]
// Saving or closing has stopped, so these are spelled out rather than left to
// an icon. The errors already have their own visible alert.
const STOPPED_STATUSES: PersistenceStatus[] = [
  ...DANGER_STATUSES,
  ...WARNING_STATUSES,
].filter(
  (status) =>
    status !== 'error' &&
    status !== 'open_error' &&
    status !== 'recovery_error',
)

export function StatusIcon({
  status,
  size = 18,
}: {
  status: PersistenceStatus
  size?: number
}) {
  const danger = DANGER_STATUSES.includes(status)
  const warning = WARNING_STATUSES.includes(status)
  const busy = status === 'syncing' || status === 'loading'
  const Icon = danger
    ? IconCircleX
    : warning
      ? IconAlertTriangle
      : busy
        ? IconLoader2
        : status === 'synced'
          ? IconCloudCheck
          : IconCloud
  return (
    <Icon
      size={size}
      aria-hidden
      className={cn(
        'shrink-0',
        danger && 'text-destructive',
        warning && 'text-warning',
        busy && 'animate-spin motion-reduce:animate-none',
      )}
    />
  )
}

export function EncryptedSaveStatus({status}: {status: PersistenceStatus}) {
  const t = useTranslations('note.encryptedEditor')
  const danger = DANGER_STATUSES.includes(status)
  return (
    <PopoverBase
      anchor="top-end"
      trigger={<StatusIcon status={status} />}
      triggerAriaLabel={t(status)}
      triggerClassName={cn(
        buttonClass({variant: 'ghost', iconOnly: true}),
        danger ? 'text-destructive' : 'text-ink-muted',
      )}
      className="border-hairline bg-paper-raised text-ink shadow-sheet rounded-lg border px-3 py-2 text-xs"
    >
      <p
        className={cn('flex items-center gap-2', danger && 'text-destructive')}
      >
        <StatusIcon status={status} size={16} />
        <span>{t(status)}</span>
      </p>
    </PopoverBase>
  )
}

export function EncryptedEditorErrorAlert({
  status,
  onRetry,
}: {
  status: 'error' | 'open_error' | 'recovery_error'
  onRetry: () => void
}) {
  const t = useTranslations('note.encryptedEditor')
  return (
    <div role="alert" className="text-destructive px-4 text-sm">
      {t(
        status === 'recovery_error'
          ? 'recoveryFailure'
          : status === 'open_error'
            ? 'open_error'
            : 'failure',
      )}{' '}
      <Button variant="link" onClick={onRetry}>
        {t(status === 'error' ? 'retry' : 'retryOpen')}
      </Button>
    </div>
  )
}

export default function EncryptedEditorStatusBar({
  status,
  ready,
  readOnly,
  editorReadOnly,
  theme,
  saveDisabled,
  canManualSave,
  onPickTheme,
  onReload,
  onReconcile,
  onSignIn,
  onResume,
  onSave,
}: {
  status: PersistenceStatus
  ready: boolean
  readOnly: boolean
  editorReadOnly: boolean
  theme: NoteTheme | null
  saveDisabled: boolean
  canManualSave: boolean
  onPickTheme: (value: NoteTheme | null) => void
  onReload: () => void
  onReconcile: () => void
  onSignIn: (signInHref: ReturnType<typeof buildSignInHref>) => void
  onResume: () => void
  onSave: () => void
}) {
  const t = useTranslations('note.encryptedEditor')
  const tNote = useTranslations('note')
  const locale = useLocale()
  const pathname = usePathname()
  const signInHref = buildSignInHref(locale, pathname)
  return (
    <div className="bg-paper/50 border-hairline sticky inset-x-0 bottom-0 z-20 grid w-full shrink-0 grid-cols-[auto_1fr_auto] items-center gap-x-3 border-t p-4 backdrop-blur-sm max-md:pb-[calc(1rem+env(safe-area-inset-bottom))]">
      {/* Mounted while empty so that screen readers announce what it gets. */}
      <p
        role="status"
        className="col-span-full flex items-start gap-2 text-sm not-empty:mb-3"
      >
        {STOPPED_STATUSES.includes(status) && (
          <>
            <StatusIcon status={status} />
            <span className="min-w-0">{t(status)}</span>
          </>
        )}
      </p>
      <div className="flex shrink-0 items-center gap-2">
        <NoteThemePicker
          disabled={!ready || editorReadOnly}
          theme={theme}
          onPick={onPickTheme}
        />
      </div>
      <div className="col-start-3 flex shrink-0 flex-wrap items-center justify-end gap-2">
        {!STOPPED_STATUSES.includes(status) && (
          <EncryptedSaveStatus status={status} />
        )}
        {!readOnly && status === 'reload_required' && (
          <Button variant="secondary" size="sm" onClick={onReload}>
            {t('reload')}
          </Button>
        )}
        {!readOnly && status === 'review_required' && (
          <Button variant="secondary" size="sm" onClick={onReconcile}>
            {tNote('encryption.retry')}
          </Button>
        )}
        {!readOnly &&
          (status === 'unauthenticated' || status === 'account_changed') && (
            <>
              <Link
                href={signInHref}
                className={buttonClass({variant: 'secondary', size: 'sm'})}
                onClick={(event) => {
                  if (
                    event.defaultPrevented ||
                    event.metaKey ||
                    event.ctrlKey ||
                    event.shiftKey ||
                    event.altKey ||
                    event.button !== 0
                  )
                    return
                  event.preventDefault()
                  onSignIn(signInHref)
                }}
              >
                {t('signIn')}
              </Link>
              <Button variant="secondary" size="sm" onClick={onResume}>
                {t('resumeAfterSignIn')}
              </Button>
            </>
          )}
        {!readOnly && status !== 'synced' && (
          <Button
            variant="ghost"
            iconOnly
            // The status trigger beside it is a muted cloud glyph too; the
            // accent keeps the action distinguishable from the status.
            className="text-accent"
            disabled={saveDisabled || !canManualSave}
            aria-label={t('save')}
            title={t('save')}
            onClick={onSave}
          >
            <IconCloudUp size={18} aria-hidden />
          </Button>
        )}
      </div>
    </div>
  )
}

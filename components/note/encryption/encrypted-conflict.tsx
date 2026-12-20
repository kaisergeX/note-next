'use client'

import {useTranslations} from 'next-intl'
import Button from '~/components/ui/button'
import {sanitizeNoteHtml} from '~/lib/notes/html'

export default function EncryptedConflict({
  conflict,
  remoteChanged,
  disabled,
  onKeepMine,
  onUseRemote,
}: {
  conflict: {title: string | null; content: string | null}
  remoteChanged: boolean
  disabled: boolean
  onKeepMine: () => void
  onUseRemote: () => void
}) {
  const t = useTranslations('note.encryptedEditor')
  return (
    <div className="border-control-border rounded-lg border p-4">
      <h2 className="mb-3 font-semibold">{t('review')}</h2>
      <p role="status" className="text-ink-muted text-sm not-empty:mb-3">
        {remoteChanged ? t('remoteChanged') : null}
      </p>
      <div
        className="prose prose-appearance mb-4 max-w-none wrap-anywhere"
        dangerouslySetInnerHTML={{
          __html: sanitizeNoteHtml(
            (conflict.title ?? '') + (conflict.content ?? ''),
          ),
        }}
      />
      <div className="flex flex-wrap gap-2">
        <Button disabled={disabled} onClick={onKeepMine}>
          {t('keepMine')}
        </Button>
        <Button variant="secondary" disabled={disabled} onClick={onUseRemote}>
          {t('useRemote')}
        </Button>
      </div>
    </div>
  )
}

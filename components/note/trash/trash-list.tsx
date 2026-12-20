'use client'

import {useRef, useState} from 'react'
import {useTranslations} from 'next-intl'
import {useRouter} from '~/i18n/navigation'
import Button from '~/components/ui/button'
import NoteCard, {
  noteCardTriggerClass,
  NoteCardEmpty,
  NoteCardFooter,
  NoteCardSummary,
  NoteEmptyState,
} from '~/components/note/note-card'
import type {TrashItem} from '~/lib/notes/text'
import TrashActions from './trash-actions'
import ExpiryDate from './expiry-date'
import {useTrashRefresh} from './use-trash-refresh'
import TrashBulkActions from './trash-bulk-actions'
import EncryptedDetail from '../encryption/encrypted-detail'
import TrashPreviewDialog from './trash-preview-dialog'

export default function TrashList({
  items,
  serverNow,
  ownerId,
}: {
  items: TrashItem[]
  serverNow: number
  ownerId: string
}) {
  const t = useTranslations('note.trash')
  const tNote = useTranslations('note')
  const router = useRouter()
  const [removed, setRemoved] = useState<string[]>([])
  const [selected, setSelected] = useState<{item: TrashItem; request: number}>()
  const [previewOpen, setPreviewOpen] = useState(false)
  const previewRequest = useRef(0)
  const previewOpener = useRef<HTMLElement | null>(null)
  const {now, online} = useTrashRefresh(
    serverNow,
    items.map((item) => item.deadlineToken),
  )
  const visible = items.filter(
    (item) =>
      Date.parse(item.deadlineToken) > now &&
      !removed.includes(`${item.id}:${item.deadlineToken}`),
  )
  return (
    <>
      <TrashBulkActions
        ownerId={ownerId}
        count={visible.length}
        online={online}
        onComplete={() => router.refresh()}
      />
      {!online && (
        <p role="status" className="text-ink-muted text-sm">
          {t('offline')}
        </p>
      )}
      {visible.length ? (
        <ul className="note-trash-grid grid gap-4">
          {visible.map((item) => (
            <li key={`${item.id}:${item.deadlineToken}`} className="min-w-0">
              <NoteCard theme={item.theme} className="flex h-full flex-col">
                <Button
                  variant="ghost"
                  pressMotion={false}
                  className={noteCardTriggerClass}
                  aria-label={t('previewNamed', {
                    title: item.isEncrypted
                      ? tNote('encryption.lockedNote')
                      : item.isEmpty
                        ? tNote('emptyNote')
                        : item.title || t('untitled'),
                  })}
                  onClick={(event) => {
                    previewOpener.current = event.currentTarget
                    setSelected({item, request: ++previewRequest.current})
                    setPreviewOpen(true)
                  }}
                >
                  {item.isEncrypted ? (
                    <p>{tNote('encryption.lockedNote')}</p>
                  ) : item.isEmpty ? (
                    <NoteCardEmpty label={tNote('emptyNote')} />
                  ) : (
                    <>
                      <NoteCardSummary
                        title={item.title || null}
                        content={item.excerpt}
                        theme={item.theme}
                        plainText
                        compact
                      />
                      {!item.title && !item.excerpt && (
                        <hr className="border-hairline my-3" />
                      )}
                    </>
                  )}
                </Button>
                <NoteCardFooter
                  actions={
                    <TrashActions
                      ownerId={ownerId}
                      item={item}
                      compact
                      disabled={!online}
                      onComplete={() => {
                        setRemoved((previous) => [
                          ...previous,
                          `${item.id}:${item.deadlineToken}`,
                        ])
                        router.refresh()
                      }}
                    />
                  }
                >
                  <ExpiryDate deadline={item.deadlineToken} />
                </NoteCardFooter>
              </NoteCard>
            </li>
          ))}
        </ul>
      ) : (
        <NoteEmptyState title={t('emptyTitle')} body={t('emptyBody')} />
      )}
      {selected?.item.isEncrypted
        ? previewOpen && (
            <EncryptedDetail
              key={selected.request}
              ownerId={ownerId}
              noteId={selected.item.id}
              readOnly
              modal
              onClose={() => {
                setPreviewOpen(false)
                const opener = previewOpener.current
                previewOpener.current = null
                requestAnimationFrame(() => {
                  if (opener?.isConnected) opener.focus()
                })
              }}
            />
          )
        : selected && (
            <TrashPreviewDialog
              key={selected.request}
              item={selected.item}
              ownerId={ownerId}
              open={previewOpen}
              online={online}
              available={visible.some(
                (item) =>
                  item.id === selected.item.id &&
                  item.deadlineToken === selected.item.deadlineToken,
              )}
              onClose={() => setPreviewOpen(false)}
              onComplete={() => {
                setPreviewOpen(false)
                setRemoved((previous) => [
                  ...previous,
                  `${selected.item.id}:${selected.item.deadlineToken}`,
                ])
                router.refresh()
              }}
            />
          )}
    </>
  )
}

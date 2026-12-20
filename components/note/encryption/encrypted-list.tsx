'use client'

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react'
import {useLocale, useTranslations} from 'next-intl'
import {cn} from 'cn'
import {
  IconChevronLeft,
  IconChevronRight,
  IconChevronsLeft,
  IconDeviceLaptop,
  IconDotsVertical,
  IconTrash,
} from '@tabler/icons-react'
import {moveNoteToTrashAction} from '~/app/[locale]/(note)/eton/actions'
import MenuCustom from '~/components/ui/menu'
import Button, {buttonClass} from '~/components/ui/button'
import LoadingIndicator from '~/components/ui/loading-indicator'
import NoteCard, {
  noteCardTriggerClass,
  NoteCardEmpty,
  NoteCardFooter,
  NoteCardSummary,
  NoteEmptyState,
} from '~/components/note/note-card'
import NoteMasonry from '~/components/note/note-masonry'
import {noteText} from '~/lib/notes/text'
import {meaningfulContent} from '~/lib/notes/sync'
import {performNoteMutation} from '~/lib/notes/client-mutation'
import {noteMutationSucceeded} from '~/lib/notes/lifecycle'
import {openNote, openNoteTitle} from '~/lib/notes/encryption/crypto'
import {
  EncryptedAccountChangedError,
  EncryptedAuthenticationRequiredError,
  fetchEncryptedNote,
} from '~/lib/notes/encryption/sync'
import {encryptedFetch} from '~/lib/notes/encryption/vault-client'
import {NOTE_PREVIEW_LENGTH} from '~/lib/notes/pages'
import {
  canonicalIdSchema,
  type SealedEnvelope,
} from '~/lib/notes/encryption/protocol'
import {
  clearEncryptedRecovery,
  isPreferredWorkingRecovery,
  listEncryptedRecovery,
  listUnsavedEncryptedNoteIds,
  subscribeEncryptedRecoveryChanges,
  type RecoveryHeader,
} from '~/lib/notes/encryption/storage'
import {getVaultRoot, lockVault} from '~/lib/notes/encryption/runtime'
import type {NoteTheme} from '~/db/schema/notes'

type Header = {
  id: string
  vaultId: string
  contentId: string
  title: SealedEnvelope
  theme?: NoteTheme | null
  updatedAt: string | number
}
type Row = {
  id: string
  label: string
  bodyText?: string
  empty?: boolean
  theme?: NoteTheme | null
  updatedAt: string | number
}
export type Selected = {
  noteId: string
  creating?: boolean
  readOnly?: boolean
  recordId?: string
  focusOnOpen?: boolean
}
const noLayout = () => {}

function DiscardConfirmationPanel({
  label,
  warning,
  cancelLabel,
  buttonRef,
  disabled,
  onConfirm,
  onCancel,
}: {
  label: string
  warning: string
  cancelLabel: string
  buttonRef: RefObject<HTMLButtonElement | null>
  disabled: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  return (
    <div
      role="region"
      aria-label={label}
      className="bg-paper-raised text-ink border-hairline border-t p-3 text-sm"
    >
      <p>{warning}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        <Button
          ref={buttonRef}
          variant="danger"
          size="sm"
          disabled={disabled}
          onClick={onConfirm}
        >
          {label}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={disabled}
          onClick={onCancel}
        >
          {cancelLabel}
        </Button>
      </div>
    </div>
  )
}

export default function EncryptedList({
  ownerId,
  vaultId,
  select,
}: {
  ownerId: string
  vaultId: string
  select: (value: Selected, opener: HTMLButtonElement) => void
}) {
  const t = useTranslations('note.encryption')
  const tNote = useTranslations('note')
  const locale = useLocale()
  const dateFormat = new Intl.DateTimeFormat(locale, {
    dateStyle: 'short',
    timeStyle: 'short',
  })
  const [page, setPage] = useState<{
    rows: Row[]
    next: string | null
  }>()
  const list = useRef<HTMLUListElement>(null)
  const listRoot = useRef<HTMLDivElement>(null)
  const pendingFocus = useRef<'synced' | 'local' | null>(null)
  const bodyCache = useRef(
    new Map<
      string,
      {
        contentId: string
        label: string
        bodyText: string | undefined
        empty: boolean
      }
    >(),
  )
  const [local, setLocal] = useState<RecoveryHeader[]>([])
  const [offset, setOffset] = useState(0)
  const [moreLocal, setMoreLocal] = useState(false)
  const [before, setBefore] = useState<string | null>(null)
  const [localError, setLocalError] = useState(false)
  const [remoteError, setRemoteError] = useState(false)
  const [localRetry, setLocalRetry] = useState(0)
  const [retry, setRetry] = useState(0)
  const [confirmTrashId, setConfirmTrashId] = useState<string | null>(null)
  const [trashPending, setTrashPending] = useState(false)
  const [trashErrorId, setTrashErrorId] = useState<string | null>(null)
  const [confirmDiscardId, setConfirmDiscardId] = useState<string | null>(null)
  const [discardPending, setDiscardPending] = useState(false)
  const [discardErrorId, setDiscardErrorId] = useState<string | null>(null)
  const [unsaved, setUnsaved] = useState<{
    ids: Set<string>
    truncated: boolean
  }>(() => ({ids: new Set(), truncated: false}))
  const discardConfirmButton = useRef<HTMLButtonElement>(null)
  // A cached hidden route receives no lock events, so it must not keep
  // decrypted rows. The load effect reads them again when it is shown.
  useLayoutEffect(
    () => () => {
      bodyCache.current = new Map()
      setPage(undefined)
    },
    [],
  )
  useEffect(() => {
    if (confirmDiscardId)
      requestAnimationFrame(() => discardConfirmButton.current?.focus())
  }, [confirmDiscardId])
  useEffect(() => {
    let active = true
    void listUnsavedEncryptedNoteIds(ownerId).then(
      ({ids, truncated}) => {
        if (active) setUnsaved({ids: new Set(ids), truncated})
      },
      () => {},
    )
    return () => {
      active = false
    }
  }, [ownerId, retry, localRetry])
  useEffect(() => {
    let active = true
    void Promise.all([
      listEncryptedRecovery(ownerId, offset, 50),
      // A full page alone does not show that another one follows.
      listEncryptedRecovery(ownerId, offset + 50, 1),
    ])
      .then(([records, following]) => {
        if (active) {
          setLocalError(false)
          setLocal(records)
          setMoreLocal(following.length > 0)
        }
      })
      .catch(() => {
        if (active) {
          setLocalError(true)
          pendingFocus.current = null
        }
      })
    return () => {
      active = false
    }
  }, [ownerId, offset, retry, localRetry])
  useEffect(() => {
    if (pendingFocus.current !== 'local') return
    pendingFocus.current = null
    const target =
      listRoot.current?.querySelector<HTMLElement>('li [data-note-id]') ??
      listRoot.current
    target?.focus()
  }, [local, offset])
  useEffect(() => {
    // The dialog editor can stay open over this list. Saved notes announce
    // themselves so the grid behind the dialog stays current.
    const refresh = () => setRetry((value) => value + 1)
    const refreshLocal = () => setLocalRetry((value) => value + 1)
    window.addEventListener('encrypted-notes-changed', refresh)
    const unsubscribe = subscribeEncryptedRecoveryChanges(refreshLocal)
    return () => {
      window.removeEventListener('encrypted-notes-changed', refresh)
      unsubscribe()
    }
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    let active = true
    async function load() {
      // Replaced on hide, which runs before this effect can abort the load.
      const cache = bodyCache.current
      const res = await encryptedFetch(
        ownerId,
        '/api/note-encryption' +
          (before ? '?before=' + encodeURIComponent(before) : ''),
        {signal: controller.signal},
      )
      if (res.status === 401) throw new EncryptedAuthenticationRequiredError()
      if (res.status === 409) throw new EncryptedAccountChangedError()
      if (!res.ok) throw new Error('Read failed')
      const {notes, nextCursor} = (await res.json()) as {
        notes: Header[]
        nextCursor: string | null
      }
      const root = getVaultRoot(ownerId, vaultId)
      const rows = new Array<Row>(notes.length)
      let cursor = 0
      const workers = Array.from(
        {length: Math.min(6, notes.length)},
        async () => {
          while (!controller.signal.aborted) {
            const index = cursor++
            if (index >= notes.length) return
            const row = notes[index]
            if (
              !canonicalIdSchema.safeParse(row.id).success ||
              row.vaultId !== vaultId
            ) {
              controller.abort()
              throw new Error('Invalid header')
            }
            let label = t('lockedNote')
            let bodyText: string | undefined
            let empty = false
            if (root) {
              try {
                label = noteText(
                  await openNoteTitle(
                    root,
                    ownerId,
                    {...row, noteId: row.id},
                    {vaultId, noteId: row.id},
                  ),
                )
                // The list payload carries the title envelope only. Fetch the
                // note when the title is blank so an empty note can use the same
                // "Empty note" card as the ordinary collection.
                if (!label && !controller.signal.aborted) {
                  const cached = cache.get(row.id)
                  if (cached && cached.contentId === row.contentId) {
                    label = cached.label
                    bodyText = cached.bodyText
                    empty = cached.empty
                  } else {
                    let remote = null
                    try {
                      remote = await fetchEncryptedNote(
                        row.id,
                        controller.signal,
                        ownerId,
                      )
                    } catch (fetchErr) {
                      if (
                        controller.signal.aborted ||
                        fetchErr instanceof EncryptedAccountChangedError
                      )
                        throw fetchErr
                      // Network/503 read failure must not mislabel an already
                      // authenticated blank-title note as damaged ciphertext or
                      // render an empty card box.
                      label = t('untitled')
                    }
                    if (remote) {
                      const opened = await openNote(
                        root,
                        ownerId,
                        remote.encryptedPayload,
                        {vaultId, noteId: row.id},
                      )
                      label = noteText(opened.title)
                      bodyText =
                        noteText(opened.content).slice(
                          0,
                          NOTE_PREVIEW_LENGTH,
                        ) || undefined
                      empty = !meaningfulContent(opened)
                      if (remote.encryptedPayload.contentId === row.contentId) {
                        cache.set(row.id, {
                          contentId: row.contentId,
                          label,
                          bodyText,
                          empty,
                        })
                      }
                    } else if (!label) {
                      label = t('untitled')
                    }
                  }
                }
              } catch (err) {
                if (
                  controller.signal.aborted ||
                  err instanceof EncryptedAccountChangedError
                ) {
                  controller.abort()
                  throw err
                }
                label = t('damagedTitle')
              }
            }
            rows[index] = {
              id: row.id,
              label,
              bodyText,
              empty,
              theme: row.theme ?? null,
              updatedAt: row.updatedAt,
            }
          }
        },
      )
      await Promise.all(workers)
      if (active && !controller.signal.aborted && cache === bodyCache.current) {
        setRemoteError(false)
        setPage({rows, next: nextCursor})
      }
    }
    void load().catch((err) => {
      if (err instanceof EncryptedAccountChangedError) {
        void lockVault(ownerId, false)
      }
      if (active) {
        setRemoteError(true)
        pendingFocus.current = null
      }
    })
    return () => {
      active = false
      controller.abort()
    }
  }, [ownerId, vaultId, before, retry, t])
  useEffect(() => {
    if (pendingFocus.current !== 'synced') return
    pendingFocus.current = null
    const target =
      list.current?.querySelector<HTMLElement>('li [data-note-id]') ??
      listRoot.current
    target?.focus()
  }, [page])
  const syncedIds = new Set(page?.rows.map((row) => row.id) ?? [])
  const versionsFor = (noteId: string) =>
    local.filter((row) => row.stableNoteId === noteId)
  // A retained header is historical work: opening one starts a new working
  // copy, so a card must target the record findEncryptedWorkingRecovery would
  // pick and keep the retained ones as browser versions.
  const primaryFor = (noteId: string) => {
    const rows = local.filter((row) => row.stableNoteId === noteId)
    return (
      rows.reduce<RecoveryHeader | undefined>(
        (best, row) => (isPreferredWorkingRecovery(row, best) ? row : best),
        undefined,
      ) ?? rows[0]
    )
  }
  // Synced checkpoints already live on the server, so trashing the note loses
  // nothing. Only unsaved browser work asks for confirmation.
  const unsavedFor = (noteId: string) =>
    local.filter(
      (row) => row.stableNoteId === noteId && row.status !== 'synced',
    )
  // When the server list cannot load, the browser copies are all the user has,
  // so synced checkpoints must stay reachable. They hide again once the list
  // loads, which is what keeps trashed notes from resurfacing as ghost cards.
  const hasError = localError || remoteError
  const listUnavailable = remoteError && !page
  const ids = [
    ...syncedIds,
    ...(listUnavailable
      ? // One card per note while the list cannot load. First-appearance order
        // keeps today's slot, because local arrives newest first.
        [...new Set(local.map((row) => row.stableNoteId))]
          .filter((noteId) => !syncedIds.has(noteId))
          .map((noteId) => `local:${primaryFor(noteId).id}`)
      : local
          .filter(
            (row) =>
              row.status !== 'synced' && !syncedIds.has(row.stableNoteId),
          )
          .map((row) => `local:${row.id}`)),
  ]
  const trashNote = async (noteId: string) => {
    setTrashPending(true)
    setTrashErrorId(null)
    try {
      const result = await performNoteMutation(() =>
        moveNoteToTrashAction(noteId),
      )
      if (!noteMutationSucceeded(result)) {
        setTrashErrorId(noteId)
        return
      }
      window.dispatchEvent(new CustomEvent('note-saved', {detail: result.note}))
      window.dispatchEvent(new Event('encrypted-notes-changed'))
      setConfirmTrashId(null)
      pendingFocus.current = 'synced'
    } finally {
      setTrashPending(false)
    }
  }
  const canDiscardLocal = (row: RecoveryHeader) =>
    row.status !== 'synced' &&
    (row.noteId === null || row.status === 'retained' || Boolean(row.refused))
  const discardLocalDraft = async (row: RecoveryHeader) => {
    if (!canDiscardLocal(row)) return
    setDiscardPending(true)
    setDiscardErrorId(null)
    try {
      const deleted = await clearEncryptedRecovery(
        ownerId,
        row.id,
        row.generation,
      )
      if (!deleted) {
        setDiscardErrorId(row.id)
        setLocalRetry((value) => value + 1)
        return
      }
      window.dispatchEvent(new Event('encrypted-notes-changed'))
      setConfirmDiscardId(null)
      pendingFocus.current = 'local'
    } catch {
      setDiscardErrorId(row.id)
    } finally {
      setDiscardPending(false)
    }
  }
  const discardWarning = (row: RecoveryHeader) =>
    t(
      row.noteId !== null && row.refused
        ? 'confirmDiscardLocalRefused'
        : row.status === 'local' && row.mutationId === null
          ? 'confirmDiscardLocal'
          : 'confirmDiscardLocalFlight',
    )
  const localDraftActions = (row: RecoveryHeader) =>
    canDiscardLocal(row) ? (
      <MenuCustom
        ariaLabel={tNote('accessibility.moreActions')}
        triggerTitle={tNote('accessibility.moreActions')}
        className={buttonClass({variant: 'ghost', size: 'sm', iconOnly: true})}
        anchor="top-end"
        itemsClassName="bg-paper-raised border-hairline rounded-lg border shadow-sheet"
        items={[
          {
            type: 'action',
            label: (
              <>
                <IconTrash size="1rem" /> {t('discardLocal')}
              </>
            ),
            destructive: true,
            disabled: discardPending,
            onSelect: () => {
              setDiscardErrorId(null)
              setConfirmDiscardId(row.id)
            },
          },
        ]}
      >
        <IconDotsVertical size="1rem" />
      </MenuCustom>
    ) : null
  const cardActions = (noteId: string, hasSaved = true) =>
    hasSaved ? (
      <MenuCustom
        ariaLabel={tNote('accessibility.moreActions')}
        triggerTitle={tNote('accessibility.moreActions')}
        className={buttonClass({variant: 'ghost', size: 'sm', iconOnly: true})}
        anchor="top-end"
        itemsClassName="bg-paper-raised border-hairline rounded-lg border shadow-sheet"
        items={[
          {
            type: 'action',
            label: (
              <>
                <IconTrash size="1rem" /> {tNote('trash.move')}
              </>
            ),
            destructive: true,
            disabled: trashPending,
            onSelect: () =>
              unsaved.truncated ||
              unsaved.ids.has(noteId) ||
              unsavedFor(noteId).length > 0
                ? setConfirmTrashId(noteId)
                : void trashNote(noteId),
          },
        ]}
      >
        <IconDotsVertical size="1rem" />
      </MenuCustom>
    ) : null
  return (
    <div
      ref={listRoot}
      tabIndex={-1}
      className="focus-visible:outline-accent space-y-6 focus-visible:outline-2 focus-visible:outline-offset-2"
    >
      {hasError && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          <p>{t(remoteError ? 'listFailed' : 'localListFailed')}</p>
          <Button
            variant="secondary"
            onClick={() => {
              setLocalError(false)
              setRemoteError(false)
              setRetry((value) => value + 1)
              requestAnimationFrame(() => listRoot.current?.focus())
            }}
          >
            {t('retry')}
          </Button>
        </div>
      )}
      {page || listUnavailable || ids.length ? (
        ids.length ? (
          <section aria-label={t('heading')} className="note-collection">
            <h2 className="sr-only">{t('heading')}</h2>
            <NoteMasonry
              ids={ids}
              listRef={list}
              onLayout={noLayout}
              renderCard={(id) => {
                if (id.startsWith('local:')) {
                  const row = local.find((item) => `local:${item.id}` === id)!
                  // Only the merged offline card carries browser versions; the
                  // primary record is the card itself, so it is filtered out.
                  const versions = listUnavailable
                    ? versionsFor(row.stableNoteId).filter(
                        (version) => version.id !== row.id,
                      )
                    : []
                  return (
                    <NoteCard className="flex h-full flex-col">
                      <Button
                        variant="ghost"
                        pressMotion={false}
                        data-note-id={id}
                        className={cn(
                          noteCardTriggerClass,
                          'hover:bg-transparent active:bg-transparent',
                        )}
                        aria-label={t('localVersion', {
                          date: dateFormat.format(row.updatedAt),
                        })}
                        onClick={(event) =>
                          select(
                            {
                              noteId: row.stableNoteId,
                              recordId: row.id,
                              focusOnOpen: event.detail === 0,
                            },
                            event.currentTarget,
                          )
                        }
                      >
                        <p className="text-ink-muted text-sm">
                          {dateFormat.format(row.updatedAt)}
                        </p>
                      </Button>
                      {versions.length > 0 && (
                        <div className="flex flex-wrap gap-1 px-3 pb-2">
                          {versions.map((version) => (
                            <Button
                              key={version.id}
                              variant="link"
                              size="sm"
                              aria-label={t('localVersion', {
                                date: dateFormat.format(version.updatedAt),
                              })}
                              title={t('localVersion', {
                                date: dateFormat.format(version.updatedAt),
                              })}
                              onClick={(event) =>
                                select(
                                  {
                                    noteId: row.stableNoteId,
                                    recordId: version.id,
                                    focusOnOpen: event.detail === 0,
                                  },
                                  event.currentTarget,
                                )
                              }
                            >
                              <IconDeviceLaptop size={14} aria-hidden />
                              {dateFormat.format(version.updatedAt)}
                            </Button>
                          ))}
                        </div>
                      )}
                      <NoteCardFooter actions={localDraftActions(row)}>
                        <span className="flex items-center gap-1.5">
                          <IconDeviceLaptop size={14} aria-hidden />
                          {t('local')}
                        </span>
                      </NoteCardFooter>
                      {discardErrorId === row.id && (
                        <p
                          role="alert"
                          className="text-destructive px-4 pb-3 text-sm"
                        >
                          {t('discardLocalFailed')}
                        </p>
                      )}
                      {canDiscardLocal(row) && confirmDiscardId === row.id && (
                        <DiscardConfirmationPanel
                          label={t('discardLocal')}
                          warning={discardWarning(row)}
                          cancelLabel={tNote('recovery.cancel')}
                          buttonRef={discardConfirmButton}
                          disabled={discardPending}
                          onConfirm={() => void discardLocalDraft(row)}
                          onCancel={() => {
                            setConfirmDiscardId(null)
                            setDiscardErrorId(null)
                            requestAnimationFrame(() =>
                              list.current
                                ?.querySelector<HTMLElement>(
                                  `[data-note-id="${id}"]`,
                                )
                                ?.focus(),
                            )
                          }}
                        />
                      )}
                    </NoteCard>
                  )
                }
                const row = page?.rows.find((item) => item.id === id)
                if (!row) return null
                return (
                  <NoteCard theme={row.theme} className="flex h-full flex-col">
                    <Button
                      variant="ghost"
                      pressMotion={false}
                      data-note-id={id}
                      className={cn(
                        noteCardTriggerClass,
                        'hover:bg-transparent active:bg-transparent',
                      )}
                      aria-label={
                        row.empty
                          ? tNote('emptyNote')
                          : row.label || t('untitled')
                      }
                      onClick={(event) =>
                        select(
                          {
                            noteId: id,
                            focusOnOpen: event.detail === 0,
                          },
                          event.currentTarget,
                        )
                      }
                    >
                      {row.empty ? (
                        <NoteCardEmpty label={tNote('emptyNote')} />
                      ) : (
                        <>
                          <NoteCardSummary
                            title={row.label || null}
                            content={null}
                            bodyText={row.bodyText}
                            theme={row.theme}
                            plainText
                            compact={!row.bodyText}
                          />
                          {!row.label && !row.bodyText && (
                            <hr className="border-hairline my-3" />
                          )}
                        </>
                      )}
                    </Button>
                    {versionsFor(id).length > 0 && (
                      <div className="flex flex-wrap items-center gap-1 px-3 pb-2">
                        {versionsFor(id).map((version) => (
                          <span
                            key={version.id}
                            className="inline-flex items-center"
                          >
                            <Button
                              variant="link"
                              size="sm"
                              aria-label={t('localVersion', {
                                date: dateFormat.format(version.updatedAt),
                              })}
                              title={t('localVersion', {
                                date: dateFormat.format(version.updatedAt),
                              })}
                              onClick={(event) =>
                                select(
                                  {
                                    noteId: id,
                                    recordId: version.id,
                                    focusOnOpen: event.detail === 0,
                                  },
                                  event.currentTarget,
                                )
                              }
                            >
                              <IconDeviceLaptop size={14} aria-hidden />
                              {dateFormat.format(version.updatedAt)}
                            </Button>
                            {canDiscardLocal(version) && (
                              <Button
                                variant="ghost"
                                size="sm"
                                iconOnly
                                disabled={discardPending}
                                data-discard={version.id}
                                aria-label={t('discardLocal')}
                                title={t('discardLocal')}
                                onClick={() => {
                                  setDiscardErrorId(null)
                                  setConfirmDiscardId(version.id)
                                }}
                              >
                                <IconTrash size={14} aria-hidden />
                              </Button>
                            )}
                          </span>
                        ))}
                      </div>
                    )}
                    {(() => {
                      const discarding = versionsFor(id).find(
                        (version) =>
                          canDiscardLocal(version) &&
                          (confirmDiscardId === version.id ||
                            discardErrorId === version.id),
                      )
                      if (!discarding) return null
                      return (
                        <>
                          {discardErrorId === discarding.id && (
                            <p
                              role="alert"
                              className="text-destructive px-4 pb-3 text-sm"
                            >
                              {t('discardLocalFailed')}
                            </p>
                          )}
                          {confirmDiscardId === discarding.id && (
                            <DiscardConfirmationPanel
                              label={t('discardLocal')}
                              warning={discardWarning(discarding)}
                              cancelLabel={tNote('recovery.cancel')}
                              buttonRef={discardConfirmButton}
                              disabled={discardPending}
                              onConfirm={() =>
                                void discardLocalDraft(discarding)
                              }
                              onCancel={() => {
                                setConfirmDiscardId(null)
                                setDiscardErrorId(null)
                                requestAnimationFrame(() =>
                                  list.current
                                    ?.querySelector<HTMLElement>(
                                      `[data-discard="${discarding.id}"]`,
                                    )
                                    ?.focus(),
                                )
                              }}
                            />
                          )}
                        </>
                      )
                    })()}
                    {trashErrorId === id && (
                      <p role="alert" className="text-destructive px-4 pb-10">
                        {tNote('trash.moveFailed')}
                      </p>
                    )}
                    {confirmTrashId === id && (
                      <div
                        role="region"
                        aria-label={tNote('trash.move')}
                        className="bg-paper-raised text-ink border-hairline border-t p-3 text-sm"
                      >
                        <p>{t('trashWithLocal')}</p>
                        <div className="mt-2 flex flex-wrap gap-2">
                          <Button
                            variant="danger"
                            size="sm"
                            disabled={trashPending}
                            onClick={() => void trashNote(id)}
                          >
                            {tNote('trash.move')}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={trashPending}
                            onClick={() => setConfirmTrashId(null)}
                          >
                            {tNote('recovery.cancel')}
                          </Button>
                        </div>
                      </div>
                    )}
                    <NoteCardFooter actions={cardActions(id)} />
                  </NoteCard>
                )
              }}
            />
          </section>
        ) : listUnavailable ? null : (
          <NoteEmptyState title={t('noneTitle')} body={t('none')} status />
        )
      ) : (
        <div className="flex-center min-h-48">
          <LoadingIndicator label={t('loading')} />
        </div>
      )}
      {(ids.length > 0 || before || offset > 0) && (
        <div className="flex flex-wrap gap-2">
          {before && (
            <Button
              variant="ghost"
              iconOnly
              aria-label={`${t('synced')} · ${t('first')}`}
              title={t('first')}
              onClick={() => {
                setBefore(null)
                pendingFocus.current = 'synced'
              }}
            >
              <IconChevronsLeft size={18} aria-hidden />
            </Button>
          )}
          {offset > 0 && (
            <Button
              variant="ghost"
              iconOnly
              aria-label={`${t('local')} · ${t('previous')}`}
              title={t('previous')}
              onClick={() => {
                setOffset(offset - 50)
                pendingFocus.current = 'local'
              }}
            >
              <IconChevronLeft size={18} aria-hidden />
            </Button>
          )}
          {page?.next && (
            <Button
              variant="ghost"
              iconOnly
              aria-label={`${t('synced')} · ${t('next')}`}
              title={t('next')}
              onClick={() => {
                setBefore(page.next)
                pendingFocus.current = 'synced'
              }}
            >
              <IconChevronRight size={18} aria-hidden />
            </Button>
          )}
          {moreLocal && (
            <Button
              variant="ghost"
              iconOnly
              aria-label={`${t('local')} · ${t('next')}`}
              title={t('next')}
              onClick={() => {
                setOffset(offset + 50)
                pendingFocus.current = 'local'
              }}
            >
              <IconChevronRight size={18} aria-hidden />
            </Button>
          )}
        </div>
      )}
    </div>
  )
}

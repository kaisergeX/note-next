'use client'

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
} from 'react'
import {useLocale, useTranslations} from 'next-intl'
import {Dialog} from '@kaiverse/k/ui'
import {cn} from 'cn'
import {
  IconArrowLeft,
  IconChevronLeft,
  IconChevronRight,
  IconChevronsLeft,
  IconDeviceLaptop,
  IconDotsVertical,
  IconKey,
  IconLock,
  IconPencilPlus,
  IconSparkles,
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
import {fetchEncryptedNote} from '~/lib/notes/encryption/sync'
import {isMobileNoteView} from '~/lib/notes/mobile'
import {useRouter} from '~/i18n/navigation'
import {
  canonicalIdSchema,
  type SealedEnvelope,
} from '~/lib/notes/encryption/protocol'
import {
  cacheConfirmedVault,
  clearCachedVault,
  clearEncryptedRecovery,
  getCachedVault,
  listEncryptedRecovery,
  listUnsavedEncryptedNoteIds,
  parseConfirmedVault,
  type RecoveryHeader,
} from '~/lib/notes/encryption/storage'
import {
  currentVaultEpoch,
  discardBlockedEdits,
  getVaultRoot,
  lockVault,
  useLockState,
  useVaultUnlocked,
  type ConfirmedVault,
} from '~/lib/notes/encryption/runtime'
import type {NoteTheme} from '~/db/schema/notes'
import VaultControls, {type VaultControlsHandle} from './vault-controls'
import EncryptedEditor from './encrypted-editor'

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
type Selected = {
  noteId: string
  creating?: boolean
  readOnly?: boolean
  recordId?: string
  focusOnOpen?: boolean
}
const noLayout = () => {}

/**
 * The library Dialog opens itself but never closes on unmount. Cached routes
 * disconnect effects without removing their DOM: the browser drops the dialog
 * from the top layer but keeps its `open` attribute, so the next `showModal()`
 * on the restored element throws "already open as a non-modal dialog". Close
 * in the unmount cleanup so the dialog can become modal again — the same
 * pattern as `note-dialog.tsx`.
 */
function VaultDialog(props: ComponentProps<typeof Dialog>) {
  const ref = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const dialog = ref.current
    const beforeToggle = (event: ToggleEvent) => {
      if (event.newState === 'open')
        document.activeViewTransition?.skipTransition()
    }
    dialog?.addEventListener('beforetoggle', beforeToggle)
    return () => {
      dialog?.removeEventListener('beforetoggle', beforeToggle)
      dialog?.close()
    }
  }, [])
  return <Dialog ref={ref} {...props} />
}

function EncryptedList({
  ownerId,
  vaultId,
  unlocked,
  select,
  requestUnlock,
}: {
  ownerId: string
  vaultId: string
  unlocked: boolean
  select: (value: Selected, opener: HTMLButtonElement) => void
  requestUnlock: () => void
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
  const [local, setLocal] = useState<RecoveryHeader[]>([])
  const [offset, setOffset] = useState(0)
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
    void listEncryptedRecovery(ownerId, offset, 50)
      .then((records) => {
        if (active) {
          setLocalError(false)
          setLocal(records)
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
    window.addEventListener('encrypted-notes-changed', refresh)
    return () => window.removeEventListener('encrypted-notes-changed', refresh)
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    let active = true
    async function load() {
      const res = await fetch(
        '/api/note-encryption' +
          (before ? '?before=' + encodeURIComponent(before) : ''),
        {cache: 'no-store', signal: controller.signal},
      )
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
                  let remote = null
                  try {
                    remote = await fetchEncryptedNote(row.id, controller.signal)
                  } catch (fetchErr) {
                    if (controller.signal.aborted) throw fetchErr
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
                    bodyText = noteText(opened.content) || undefined
                    empty = !meaningfulContent(opened)
                  } else if (!label) {
                    label = t('untitled')
                  }
                }
              } catch (err) {
                if (controller.signal.aborted) throw err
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
      if (active && !controller.signal.aborted) {
        setRemoteError(false)
        setPage({rows, next: nextCursor})
      }
    }
    void load().catch(() => {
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
  // copy, so a card must target the newest non-retained record and keep the
  // retained ones as browser versions. Mirrors findEncryptedWorkingRecovery.
  const primaryFor = (noteId: string) => {
    const rows = local.filter((row) => row.stableNoteId === noteId)
    return rows.find((row) => row.status !== 'retained') ?? rows[0]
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
    unlocked &&
    row.status !== 'synced' &&
    (row.noteId === null || row.status === 'retained')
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
                  const saved = page?.rows.find(
                    (item) => item.id === row.stableNoteId,
                  )
                  // Only the merged offline card carries browser versions; the
                  // primary record is the card itself, so it is filtered out.
                  const versions = listUnavailable
                    ? versionsFor(row.stableNoteId).filter(
                        (version) => version.id !== row.id,
                      )
                    : []
                  return (
                    <NoteCard
                      theme={saved?.theme}
                      className="flex h-full flex-col"
                    >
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
                          unlocked
                            ? select(
                                {
                                  noteId: row.stableNoteId,
                                  recordId: row.id,
                                  focusOnOpen: event.detail === 0,
                                },
                                event.currentTarget,
                              )
                            : requestUnlock()
                        }
                      >
                        {unlocked && saved ? (
                          saved.empty ? (
                            <NoteCardEmpty label={tNote('emptyNote')} />
                          ) : (
                            <NoteCardSummary
                              title={saved.label || null}
                              content={null}
                              bodyText={saved.bodyText}
                              theme={saved.theme}
                              plainText
                              compact={!saved.bodyText}
                            />
                          )
                        ) : unlocked ? (
                          <p className="text-ink-muted text-sm">
                            {dateFormat.format(row.updatedAt)}
                          </p>
                        ) : (
                          <p className="flex items-center gap-2 font-serif">
                            <IconLock size={16} aria-hidden />
                            {t('lockedNote')}
                          </p>
                        )}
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
                                unlocked
                                  ? select(
                                      {
                                        noteId: row.stableNoteId,
                                        recordId: version.id,
                                        focusOnOpen: event.detail === 0,
                                      },
                                      event.currentTarget,
                                    )
                                  : requestUnlock()
                              }
                            >
                              <IconDeviceLaptop size={14} aria-hidden />
                              {dateFormat.format(version.updatedAt)}
                            </Button>
                          ))}
                        </div>
                      )}
                      <NoteCardFooter
                        actions={
                          saved
                            ? cardActions(row.stableNoteId, true)
                            : localDraftActions(row)
                        }
                      >
                        <span className="flex items-center gap-1.5">
                          <IconDeviceLaptop size={14} aria-hidden />
                          {t('local')}
                        </span>
                      </NoteCardFooter>
                      {unlocked && discardErrorId === row.id && (
                        <p
                          role="alert"
                          className="text-destructive px-4 pb-3 text-sm"
                        >
                          {t('discardLocalFailed')}
                        </p>
                      )}
                      {canDiscardLocal(row) && confirmDiscardId === row.id && (
                        <div
                          role="region"
                          aria-label={t('discardLocal')}
                          className="bg-paper-raised text-ink border-hairline border-t p-3 text-sm"
                        >
                          <p>
                            {t(
                              row.status === 'local' && row.mutationId === null
                                ? 'confirmDiscardLocal'
                                : 'confirmDiscardLocalFlight',
                            )}
                          </p>
                          <div className="mt-2 flex flex-wrap gap-2">
                            <Button
                              ref={discardConfirmButton}
                              variant="danger"
                              size="sm"
                              disabled={discardPending}
                              onClick={() => void discardLocalDraft(row)}
                            >
                              {t('discardLocal')}
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              disabled={discardPending}
                              onClick={() => {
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
                            >
                              {tNote('recovery.cancel')}
                            </Button>
                          </div>
                        </div>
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
                        unlocked
                          ? row.empty
                            ? tNote('emptyNote')
                            : row.label || t('untitled')
                          : t('openLocked')
                      }
                      onClick={(event) =>
                        unlocked
                          ? select(
                              {
                                noteId: id,
                                focusOnOpen: event.detail === 0,
                              },
                              event.currentTarget,
                            )
                          : requestUnlock()
                      }
                    >
                      {unlocked ? (
                        row.empty ? (
                          <NoteCardEmpty label={tNote('emptyNote')} />
                        ) : (
                          <NoteCardSummary
                            title={row.label || null}
                            content={null}
                            bodyText={row.bodyText}
                            theme={row.theme}
                            plainText
                            compact={!row.bodyText}
                          />
                        )
                      ) : (
                        <p className="flex items-center gap-2 font-serif">
                          <IconLock size={16} aria-hidden />
                          {t('lockedNote')}
                        </p>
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
                                unlocked
                                  ? select(
                                      {
                                        noteId: id,
                                        recordId: version.id,
                                        focusOnOpen: event.detail === 0,
                                      },
                                      event.currentTarget,
                                    )
                                  : requestUnlock()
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
                          {unlocked && discardErrorId === discarding.id && (
                            <p
                              role="alert"
                              className="text-destructive px-4 pb-3 text-sm"
                            >
                              {t('discardLocalFailed')}
                            </p>
                          )}
                          {confirmDiscardId === discarding.id && (
                            <div
                              role="region"
                              aria-label={t('discardLocal')}
                              className="bg-paper-raised text-ink border-hairline border-t p-3 text-sm"
                            >
                              <p>{t('confirmDiscardLocalFlight')}</p>
                              <div className="mt-2 flex flex-wrap gap-2">
                                <Button
                                  ref={discardConfirmButton}
                                  variant="danger"
                                  size="sm"
                                  disabled={discardPending}
                                  onClick={() =>
                                    void discardLocalDraft(discarding)
                                  }
                                >
                                  {t('discardLocal')}
                                </Button>
                                <Button
                                  variant="ghost"
                                  size="sm"
                                  disabled={discardPending}
                                  onClick={() => {
                                    setConfirmDiscardId(null)
                                    setDiscardErrorId(null)
                                  }}
                                >
                                  {tNote('recovery.cancel')}
                                </Button>
                              </div>
                            </div>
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
                      <div className="bg-paper-raised text-ink border-hairline border-t p-3 text-sm">
                        <p>{t('trashWithLocal')}</p>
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
                    )}
                    <NoteCardFooter actions={cardActions(id)} />
                  </NoteCard>
                )
              }}
            />
          </section>
        ) : (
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
          {local.length === 50 && (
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

export default function EncryptedWorkspace({
  ownerId,
  initial,
  enrollmentEnabled = false,
  creationEnabled = false,
  onClose,
  modal = false,
}: {
  ownerId: string
  initial?: Selected
  enrollmentEnabled?: boolean
  creationEnabled?: boolean
  onClose?: () => void
  modal?: boolean
}) {
  const t = useTranslations('note.encryption')
  const vaultText = useTranslations('note.vault')
  const router = useRouter()
  const [vault, setVault] = useState<ConfirmedVault | null>()
  const [selected, select] = useState(initial)
  const [failed, setFailed] = useState(false)
  const [offline, setOffline] = useState(false)
  const [discard, setDiscard] = useState(false)
  const [unlockFocus, setUnlockFocus] = useState(0)
  const [editorTheme, setEditorTheme] = useState<NoteTheme | null>(null)
  // Stable identity: the editor's load effect depends on this callback, so a
  // new identity on every render re-opens and re-decrypts the record.
  const selectNote = useCallback((value?: Selected) => {
    setEditorTheme(null)
    select(value)
  }, [])
  const alive = useRef(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const failedNotice = useRef<HTMLDivElement>(null)
  const blockedNotice = useRef<HTMLDivElement>(null)
  const section = useRef<HTMLElement>(null)
  const editorClose = useRef<() => void>(() => {})
  const vaultControls = useRef<VaultControlsHandle>(null)
  const focusHeading = () =>
    requestAnimationFrame(() => (heading.current ?? section.current)?.focus())
  const opener = useRef<HTMLButtonElement | null>(null)
  const unlocked = useVaultUnlocked(ownerId, vault?.id ?? '')
  const state = useLockState(ownerId)
  const fullPage = Boolean(initial && !modal)
  const refreshSeq = useRef(0)
  const latestRefresh = useRef<Promise<ConfirmedVault | null> | null>(null)
  const refresh = useCallback(
    async (
      requireOnline = false,
      validate?: (vault: ConfirmedVault | null) => void | Promise<void>,
    ) => {
      const seq = ++refreshSeq.current
      const run = (async (): Promise<ConfirmedVault | null> => {
        let res: Response
        try {
          res = await fetch('/api/note-vault', {cache: 'no-store'})
        } catch (error) {
          if (requireOnline) throw error
          const cached = await getCachedVault(ownerId)
          if (!cached) throw error
          if (alive.current && seq === refreshSeq.current) {
            setVault(cached)
            setOffline(true)
            setFailed(false)
          }
          return cached
        }
        if (!res.ok) throw new Error('Vault unavailable')
        const {
          status,
          vault: row,
        }: {status: string; vault: ConfirmedVault | null} = await res.json()
        if (status !== 'success') throw new Error('Vault unavailable')
        let next: ConfirmedVault | null = null
        if (row !== null) {
          next = parseConfirmedVault(
            {
              id: row.id,
              ownerId: row.ownerId,
              revision: row.revision,
              setupId: row.setupId,
              lastOperationId: row.lastOperationId,
              authorizationVersion: row.authorizationVersion,
              authorization: row.authorization,
              primaryWrapper: row.primaryWrapper,
              recoveryWrapper: row.recoveryWrapper,
            },
            ownerId,
          )
          await validate?.(next)
          if (seq === refreshSeq.current) await cacheConfirmedVault(next)
        } else {
          await validate?.(null)
          if (seq === refreshSeq.current)
            await clearCachedVault(ownerId).catch(() => {})
        }
        if (alive.current && seq === refreshSeq.current) {
          setVault(next)
          setOffline(false)
          setFailed(false)
        }
        return next
      })()
      latestRefresh.current = run
      const result = await run
      if (seq !== refreshSeq.current && latestRefresh.current) {
        const current = await latestRefresh.current
        await validate?.(current)
        return current
      }
      return result
    },
    [ownerId, setOffline, setFailed],
  )
  useEffect(() => {
    alive.current = true
    const read = () =>
      void refresh().catch(() => {
        if (alive.current) setFailed(true)
      })
    read()
    window.addEventListener('online', read)
    return () => {
      alive.current = false
      window.removeEventListener('online', read)
    }
  }, [refresh])
  const close = () => {
    if (onClose) {
      onClose()
      return
    }
    const focus = opener.current
    opener.current = null
    selectNote(undefined)
    requestAnimationFrame(() => {
      const target = focus?.isConnected ? focus : heading.current
      target?.focus()
    })
  }
  const open = (value: Selected, trigger: HTMLButtonElement) => {
    if (!value.creating && !value.recordId && isMobileNoteView()) {
      router.push(`/full/eton/${value.noteId}?focus=1&from=encrypted`)
      return
    }
    opener.current = trigger
    selectNote(value)
  }
  const registerEditorClose = (fn: () => void) => {
    editorClose.current = fn
  }
  const requestEditorClose = () => editorClose.current()
  const lock = () =>
    void lockVault(ownerId).then((ok) => {
      if (ok) focusHeading()
      else requestAnimationFrame(() => blockedNotice.current?.focus())
    })
  const create = () => {
    opener.current = null
    selectNote({noteId: crypto.randomUUID(), creating: true, focusOnOpen: true})
  }
  const requestUnlock = () => setUnlockFocus((value) => value + 1)
  const opened = Boolean(selected)
  const editorOpen = Boolean(vault && selected && unlocked && !failed)

  const editorDialog = editorOpen ? (
    <VaultDialog
      open
      preventClose
      className={cn(
        'backdrop:bg-paper/50 backdrop:backdrop-blur',
        'min-h-80 flex-col rounded-lg open:flex max-sm:h-dvh max-sm:rounded-none sm:max-h-[calc(100dvh-2rem)]',
        'w-dvw sm:w-3/4 sm:max-w-(--breakpoint-md) md:w-2/3 2xl:max-w-(--breakpoint-xl)',
        editorTheme && editorTheme !== 'encrypted'
          ? `dialog-${editorTheme} shadow-xl max-sm:shadow-none shadow-theme-${editorTheme}`
          : 'bg-paper-raised shadow-sheet',
      )}
      aria-label={t('heading')}
      onKeyDownCapture={(event) => {
        if (
          event.target instanceof Element &&
          event.target.closest('dialog') !== event.currentTarget
        )
          return
        if (
          event.key === 'Escape' &&
          !event.currentTarget.querySelector(':popover-open')
        ) {
          event.preventDefault()
          requestEditorClose()
        }
      }}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) requestEditorClose()
      }}
    >
      <EncryptedEditor
        key={selected!.recordId ?? selected!.noteId}
        ownerId={ownerId}
        vaultId={vault!.id}
        {...selected!}
        creationEnabled={creationEnabled}
        onRecover={selectNote}
        onClose={close}
        onThemeChange={setEditorTheme}
        onCloseReady={registerEditorClose}
        dialog
      />
    </VaultDialog>
  ) : null

  if (modal) {
    if (editorOpen) return editorDialog
    return (
      <VaultDialog
        open
        preventClose
        className={cn(
          'backdrop:bg-paper/50 backdrop:backdrop-blur',
          'bg-paper-raised text-ink shadow-sheet m-auto max-h-dvh w-full max-w-sm flex-col overflow-y-auto rounded-lg open:flex',
        )}
        aria-label={t('heading')}
        onKeyDownCapture={(event) => {
          if (
            event.target instanceof Element &&
            event.target.closest('dialog') !== event.currentTarget
          )
            return
          if (
            event.key === 'Escape' &&
            !event.currentTarget.querySelector(':popover-open')
          ) {
            event.preventDefault()
            close()
          }
        }}
        onMouseDown={(event) => {
          if (event.target === event.currentTarget) close()
        }}
      >
        <div className="flex items-center gap-3 px-4 pt-4 sm:px-6">
          <Button
            variant="ghost"
            iconOnly
            aria-label={t('back')}
            onClick={close}
          >
            <IconArrowLeft />
          </Button>
          <h2 className="font-serif text-lg">{vaultText('unlockHeading')}</h2>
        </div>
        <div className="mx-auto flex w-full max-w-sm flex-col gap-4 p-4 pb-6 sm:p-6">
          {state === 'blocked' ? (
            <div
              ref={blockedNotice}
              tabIndex={-1}
              role="alert"
              className="focus-visible:outline-accent space-y-3 focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              <p>{t('blocked')}</p>
              <div className="flex flex-wrap gap-2">
                <Button
                  onClick={() =>
                    void lockVault(ownerId, false).then((ok) => {
                      if (ok) focusHeading()
                      else
                        requestAnimationFrame(() =>
                          blockedNotice.current?.focus(),
                        )
                    })
                  }
                >
                  {t('retry')}
                </Button>
                <Button
                  variant="danger"
                  onClick={() => {
                    if (discard) {
                      discardBlockedEdits(ownerId)
                      setDiscard(false)
                      focusHeading()
                    } else setDiscard(true)
                  }}
                >
                  {t(discard ? 'confirmDiscard' : 'discard')}
                </Button>
              </div>
            </div>
          ) : failed ? (
            <div
              ref={failedNotice}
              tabIndex={-1}
              role="alert"
              className="focus-visible:outline-accent flex flex-wrap items-center gap-2 focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              <p>{t('loadFailed')}</p>
              <Button
                variant="secondary"
                onClick={() => {
                  void refresh()
                    .then(() => focusHeading())
                    .catch(() => {
                      setFailed(true)
                      requestAnimationFrame(() => failedNotice.current?.focus())
                    })
                }}
              >
                {t('retry')}
              </Button>
            </div>
          ) : vault === undefined ? (
            <LoadingIndicator label={t('loading')} />
          ) : vault ? (
            <>
              {offline && <p role="status">{t('offline')}</p>}
              <VaultControls
                ownerId={ownerId}
                vault={vault}
                bare
                details={false}
                enrollmentEnabled={enrollmentEnabled && !offline}
                onRefresh={refresh}
                focusRequest={unlockFocus}
              />
            </>
          ) : null}
        </div>
      </VaultDialog>
    )
  }

  return (
    <section
      ref={section}
      tabIndex={-1}
      className={cn(
        'text-ink flex min-h-0 min-w-0 flex-1 flex-col',
        !unlocked && 'sm:justify-center',
        !vault && 'mx-auto w-full max-w-5xl',
      )}
    >
      {vault && unlocked && !(fullPage && selected) && (
        <div className="bg-paper sticky top-16 z-10 mb-4 flex min-h-10 items-center justify-between gap-2 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <h1
              ref={heading}
              id="encrypted-collection-heading"
              tabIndex={-1}
              className="focus-visible:outline-accent sr-only focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              {t('heading')}
            </h1>
            {opened && !unlocked && (
              <Button
                variant="ghost"
                iconOnly
                aria-label={t('back')}
                onClick={close}
              >
                <IconArrowLeft />
              </Button>
            )}
            {unlocked && !(opened && unlocked && !fullPage) && (
              <>
                <Button
                  variant="ghost"
                  iconOnly
                  size="md"
                  disabled={state === 'locking'}
                  aria-label={vaultText('lock')}
                  title={vaultText('lock')}
                  onClick={lock}
                >
                  <IconLock size={18} aria-hidden />
                </Button>
                <Button
                  variant="ghost"
                  iconOnly
                  size="md"
                  disabled={state === 'locking'}
                  aria-label={vaultText('credentialSettings')}
                  title={vaultText('credentialSettings')}
                  onClick={() => vaultControls.current?.openCredentials()}
                >
                  <IconKey size={18} aria-hidden />
                </Button>
              </>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {!opened && unlocked && creationEnabled && (
              <Button
                variant="secondary"
                className="note-create-action group btn-light-sweep max-sm:shadow-sheet w-auto gap-0 p-2 transition-all duration-300 max-sm:fixed max-sm:right-4 max-sm:z-20 max-sm:size-12 max-sm:rounded-full sm:hover:gap-2"
                aria-label={t('create')}
                onClick={create}
              >
                <IconPencilPlus className="sm:group-hover:hidden" />
                <IconSparkles className="hidden sm:group-hover:block" />
                <span className="max-w-0 overflow-clip whitespace-nowrap opacity-0 transition-all duration-300 ease-in-out group-hover:max-w-36 group-hover:opacity-100 max-sm:hidden">
                  {t('create')}
                </span>
              </Button>
            )}
          </div>
          <p role="status" className="sr-only">
            {state === 'locking'
              ? t('locking')
              : unlocked
                ? vaultText('unlocked')
                : vaultText('locked')}
          </p>
        </div>
      )}
      {state === 'blocked' ? (
        <div
          ref={blockedNotice}
          tabIndex={-1}
          role="alert"
          className="focus-visible:outline-accent space-y-3 focus-visible:outline-2 focus-visible:outline-offset-2"
        >
          <p>{t('blocked')}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() =>
                void lockVault(ownerId, false).then((ok) => {
                  if (ok) focusHeading()
                  else
                    requestAnimationFrame(() => blockedNotice.current?.focus())
                })
              }
            >
              {t('retry')}
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                if (discard) {
                  discardBlockedEdits(ownerId)
                  setDiscard(false)
                  focusHeading()
                } else setDiscard(true)
              }}
            >
              {t(discard ? 'confirmDiscard' : 'discard')}
            </Button>
          </div>
        </div>
      ) : failed ? (
        <div
          ref={failedNotice}
          tabIndex={-1}
          role="alert"
          className="focus-visible:outline-accent flex flex-wrap items-center gap-2 focus-visible:outline-2 focus-visible:outline-offset-2"
        >
          <p>{t('loadFailed')}</p>
          <Button
            variant="secondary"
            onClick={() => {
              void refresh()
                .then(() => focusHeading())
                .catch(() => {
                  setFailed(true)
                  requestAnimationFrame(() => failedNotice.current?.focus())
                })
            }}
          >
            {t('retry')}
          </Button>
        </div>
      ) : vault === undefined ? (
        <div className="flex-center flex-1">
          <LoadingIndicator label={t('loading')} />
        </div>
      ) : (
        <>
          {offline && <p role="status">{t('offline')}</p>}
          {!(fullPage && unlocked) && (
            <VaultControls
              ref={vaultControls}
              ownerId={ownerId}
              vault={vault}
              details={!fullPage}
              enrollmentEnabled={enrollmentEnabled && !offline}
              onRefresh={refresh}
              onActivated={() =>
                requestAnimationFrame(() => heading.current?.focus())
              }
              focusRequest={unlockFocus}
            />
          )}
          {vault && unlocked && (!fullPage || !selected) && (
            <EncryptedList
              key={String(unlocked) + currentVaultEpoch()}
              ownerId={ownerId}
              vaultId={vault.id}
              unlocked={unlocked}
              select={open}
              requestUnlock={requestUnlock}
            />
          )}
          {vault && selected && unlocked && !fullPage && editorDialog}
          {vault && selected && unlocked && fullPage && (
            <section
              className={cn(
                'mx-auto flex w-full max-w-3xl flex-col gap-5',
                editorTheme && editorTheme !== 'encrypted'
                  ? `dialog-${editorTheme} shadow-theme-${editorTheme} rounded-xl p-2`
                  : 'text-ink',
              )}
            >
              <EncryptedEditor
                key={selected.recordId ?? selected.noteId}
                ownerId={ownerId}
                vaultId={vault.id}
                {...selected}
                creationEnabled={creationEnabled}
                onRecover={selectNote}
                onClose={close}
                onThemeChange={setEditorTheme}
                onCloseReady={registerEditorClose}
              />
            </section>
          )}
        </>
      )}
    </section>
  )
}

'use client'

import {useEffect, useRef, useState} from 'react'
import {useTranslations} from 'next-intl'
import {
  IconAlertTriangle,
  IconArrowLeft,
  IconCircleX,
  IconCloud,
  IconCloudCheck,
  IconCloudUp,
  IconLoader2,
  IconMaximize,
} from '@tabler/icons-react'
import {cn} from 'cn'
import PopoverBase from '~/components/ui/popover'
import {useNoteEditor} from '../note-editor'
import NoteWriting from '../note-writing'
import {NoteThemePicker} from '../note-theme-picker'
import {NOTE_TITLE_MAX_LENGTH, type NoteTheme} from '~/db/schema/notes'
import Button, {buttonClass} from '~/components/ui/button'
import {Link, usePathname, useRouter} from '~/i18n/navigation'
import {sanitizeNoteHtml} from '~/lib/notes/html'
import {meaningfulContent} from '~/lib/notes/sync'
import {
  exceedsEncryptedNoteLimit,
  openNote,
  sealNote,
} from '~/lib/notes/encryption/crypto'
import {MAX_ENCRYPTED_TITLE_LENGTH} from '~/lib/notes/encryption/protocol'
import RefusedRecovery from './refused-recovery'
import {stageEncryptedRecovery} from '~/lib/notes/encryption/stage-recovery'
import type {EncryptedRemote} from '~/lib/notes/encryption/sync'
import {
  currentVaultEpoch,
  getVaultRoot,
  registerVaultCheckpoint,
} from '~/lib/notes/encryption/runtime'
import {
  initializeEncryptedNote,
  findEncryptedWorkingRecovery,
  getEncryptedRecoveryHeader,
  openEncryptedRecovery,
  clearEncryptedRecovery,
  putEncryptedRecovery,
} from '~/lib/notes/encryption/storage'
import {
  RecoverySealQueue,
  hasPendingEncryptedEdits,
  type RecoveryPayload,
} from '~/lib/notes/encryption/recovery'
import {
  fetchEncryptedNote,
  prepareEncryptedWrite,
  sendEncryptedFlight,
  validateEncryptedFlight,
} from '~/lib/notes/encryption/sync'

const seals = new RecoverySealQueue()
type PersistenceStatus =
  | 'loading'
  | 'local'
  | 'unsaved'
  | 'syncing'
  | 'synced'
  | 'conflict'
  | 'error'
  | 'unavailable'
  | 'disabled'
  | 'invalid_input'
  | 'reload_required'
  | 'review_required'
  | 'superseded'
  | 'title_limit'
  | 'content_limit'
  | 'close_pending'
  | 'recovery_error'
  | 'unauthenticated'
type SaveProgress =
  'saved' | 'changed' | 'retryable' | 'needsAttention' | undefined
type Actions = {
  edit: (field: 'title' | 'content' | 'theme', value: string) => void
  flush: () => Promise<void>
  close: () => Promise<boolean>
  save: () => Promise<SaveProgress>
  resume: () => Promise<void>
  retry: () => Promise<void>
  resolve: (mine: boolean) => Promise<void>
  recover: (target: EncryptedRemote | null) => Promise<void>
}

/** An empty new draft has no note yet; syncing it would create an empty note. */
function emptyNewDraft(record: RecoveryPayload | null) {
  return Boolean(
    record &&
    !record.route.noteId &&
    !record.flight &&
    !meaningfulContent(record.draft) &&
    !record.draft.theme,
  )
}

export default function EncryptedEditor({
  ownerId,
  vaultId,
  noteId,
  creating = false,
  readOnly = false,
  recordId,
  onClose,
  focusOnOpen = false,
  creationEnabled = false,
  onRecover,
  dialog = false,
  onThemeChange,
  onCloseReady,
}: {
  ownerId: string
  vaultId: string
  noteId: string
  creating?: boolean
  readOnly?: boolean
  recordId?: string
  onClose?: () => void
  focusOnOpen?: boolean
  creationEnabled?: boolean
  onRecover?: (value: {
    noteId: string
    recordId: string
    creating: boolean
  }) => void
  dialog?: boolean
  onThemeChange?: (theme: NoteTheme | null) => void
  onCloseReady?: (close: () => void) => void
}) {
  const t = useTranslations('note.encryptedEditor')
  const tNote = useTranslations('note')
  const pathname = usePathname()
  const router = useRouter()
  const [content, setContent] = useState({
    title: null as string | null,
    content: null as string | null,
  })
  const [version, setVersion] = useState(0)
  const [ready, setReady] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [status, setStatus] = useState<PersistenceStatus>('loading')
  const [canManualSave, setCanManualSave] = useState(false)
  const [canMaximize, setCanMaximize] = useState(false)
  const [refused, setRefused] = useState(false)
  const [recoveryPending, setRecoveryPending] = useState(false)
  const [resolutionPending, setResolutionPending] = useState(false)
  const [closePending, setClosePending] = useState(false)
  const [conflict, setConflict] = useState<{
    title: string | null
    content: string | null
  } | null>(null)
  const [theme, setTheme] = useState<NoteTheme | null>(null)
  const actions = useRef<Actions | null>(null)
  const [field, setField] = useState<'title' | 'body'>('body')
  const editorReadOnly =
    readOnly || Boolean(conflict) || recoveryPending || closePending
  const body = useNoteEditor({
    initialValue: content.content,
    onChange: (v) => actions.current?.edit('content', v),
    onFocus: () => setField('body'),
    placeholder: tNote('editor.body'),
    ariaLabel: t('body'),
    editorVersion: version,
    pending: !ready,
    readOnly: editorReadOnly,
    theme,
    editorClassName: 'h-full min-h-64',
  })
  const title = useNoteEditor({
    initialValue: content.title,
    onChange: (v) => actions.current?.edit('title', v),
    onFocus: () => setField('title'),
    onPressEnter: () => body?.commands.focus('start'),
    placeholder: tNote('editor.title'),
    limitCharacter: NOTE_TITLE_MAX_LENGTH,
    autofocus: focusOnOpen ? 'start' : false,
    ariaLabel: t('title'),
    editorVersion: version,
    pending: !ready,
    readOnly: editorReadOnly,
    theme,
    editorClassName: 'text-lg font-semibold wrap-anywhere sm:text-xl',
  })

  useEffect(() => {
    const root = getVaultRoot(ownerId, vaultId)
    if (!root) return
    const epoch = currentVaultEpoch()
    let mounted = true,
      closing = false,
      resolving = false,
      recovering = false,
      durable = -1,
      preserved = -1,
      announcedGeneration = -1,
      lastAttempt = 0
    let pendingSave: Promise<SaveProgress> | undefined
    let retainedId: string | undefined
    let retainedFlight: string | null = null
    let inspectingRetained = false
    let canClosePending = false
    let record: RecoveryPayload | null = null
    let persistedFlight: string | null = null
    let revision: string | null = null
    let needsReconciliation = false
    let idle: ReturnType<typeof setTimeout>,
      maximum: ReturnType<typeof setTimeout>
    let saveIdle: ReturnType<typeof setTimeout>,
      saveMaximum: ReturnType<typeof setTimeout>
    const valid = () =>
      mounted &&
      currentVaultEpoch() === epoch &&
      getVaultRoot(ownerId, vaultId) === root
    // The list behind the dialog refreshes on this event. Announce whenever
    // this editor has a real browser copy to show, including after a close
    // that did not upload, but never when nothing was persisted.
    const announceLocal = () => {
      const latest = Math.max(durable, preserved)
      if (latest < 0 || latest <= announcedGeneration) return
      if (!record || emptyNewDraft(record)) return
      announcedGeneration = latest
      window.dispatchEvent(new Event('encrypted-notes-changed'))
    }
    const report = (next: PersistenceStatus) => {
      if (valid()) {
        setStatus(next)
        setRefused(Boolean(record?.refusal) && !retainedId)
        setCanManualSave(Boolean(record && !emptyNewDraft(record)))
        setCanMaximize(Boolean(record?.route.noteId))
      }
    }
    const titleTooLong = () =>
      (record?.draft.title?.length ?? 0) > MAX_ENCRYPTED_TITLE_LENGTH
    const bodyTooLarge = () =>
      Boolean(record && exceedsEncryptedNoteLimit(record.draft))
    const localStatus = (): PersistenceStatus =>
      (retainedId ? 'superseded' : null) ??
      record?.refusal ??
      (record?.authenticationRequired ? 'unauthenticated' : null) ??
      (record?.conflict
        ? 'conflict'
        : needsReconciliation
          ? 'review_required'
          : titleTooLong()
            ? 'title_limit'
            : bodyTooLarge()
              ? 'content_limit'
              : record && !hasPendingEncryptedEdits(record)
                ? 'synced'
                : 'local')
    const checkpoint = async () => {
      // An empty new draft has no note to checkpoint. Persisting one would
      // leave a phantom browser copy after the editor closes.
      if (emptyNewDraft(record)) return
      if (!record || record.route.generation <= Math.max(durable, preserved))
        return
      const snapshot = structuredClone(record)
      const committed =
        !retainedId &&
        (await putEncryptedRecovery(
          root,
          snapshot,
          {
            updatedAt: Date.now(),
            status: snapshot.conflict
              ? 'conflict'
              : snapshot.flight
                ? 'flight'
                : snapshot.baselineVerified &&
                    !hasPendingEncryptedEdits(snapshot)
                  ? 'synced'
                  : 'local',
            versionId: snapshot.route.recordId,
          },
          persistedFlight,
          durable,
        ))
      if (committed) {
        durable = snapshot.route.generation
        persistedFlight = snapshot.route.mutationId
      } else {
        retainedId ??= crypto.randomUUID()
        snapshot.route.recordId = retainedId
        // A flight first staged by the stale editor never reached the server.
        if (snapshot.flight && snapshot.route.mutationId !== persistedFlight) {
          snapshot.flight = null
          snapshot.route.mutationId = null
          snapshot.route.flightDestination = null
        }
        if (
          !(await putEncryptedRecovery(
            root,
            snapshot,
            {
              updatedAt: Date.now(),
              status: 'retained',
              versionId: retainedId,
            },
            retainedFlight,
            preserved,
          ))
        )
          throw new Error('Could not retain superseded checkpoint')
        preserved = snapshot.route.generation
        retainedFlight = snapshot.route.mutationId
      }
      report(
        record.route.generation <= Math.max(durable, preserved)
          ? localStatus()
          : 'unsaved',
      )
    }
    const flush = async () => {
      if (readOnly || inspectingRetained) return
      clearTimeout(idle)
      clearTimeout(maximum)
      maximum = undefined!
      await seals.enqueue(noteId, checkpoint)
      if (
        record &&
        !emptyNewDraft(record) &&
        Math.max(durable, preserved) < record.route.generation
      )
        throw new Error('Latest edits are not saved')
    }
    const discardEmptyDraft = async () => {
      if (!record || !emptyNewDraft(record)) return
      const header = await getEncryptedRecoveryHeader(
        ownerId,
        record.route.recordId,
      ).catch(() => undefined)
      if (
        header &&
        (await clearEncryptedRecovery(ownerId, header.id, header.generation))
      )
        window.dispatchEvent(new Event('encrypted-notes-changed'))
    }
    const unregister = registerVaultCheckpoint(ownerId, flush)
    const display = () => {
      if (!valid() || !record) return
      setContent({
        title: sanitizeNoteHtml(record.draft.title),
        content: sanitizeNoteHtml(record.draft.content),
      })
      setVersion((v) => v + 1)
      setReady(true)
      setConflict(record.conflict)
      setTheme((record.draft.theme as NoteTheme) ?? null)
      onThemeChange?.((record.draft.theme as NoteTheme) ?? null)
    }
    const performSave = async (): Promise<SaveProgress> => {
      if (
        !record ||
        !valid() ||
        retainedId ||
        resolving ||
        readOnly ||
        record.conflict ||
        record.refusal ||
        record.authenticationRequired ||
        needsReconciliation ||
        !navigator.onLine ||
        (!record.flight && (titleTooLong() || bodyTooLarge())) ||
        !hasPendingEncryptedEdits(record) ||
        emptyNewDraft(record)
      )
        return
      clearTimeout(saveIdle)
      clearTimeout(saveMaximum)
      saveMaximum = undefined!
      try {
        if (!record.flight) {
          const generation = record.route.generation
          const draft = structuredClone(record.draft)
          const envelope = await sealNote(
            root,
            ownerId,
            {vaultId, noteId, contentId: crypto.randomUUID()},
            draft,
          )
          if (!valid()) return
          if (record.route.generation !== generation) return 'changed'
          const request = prepareEncryptedWrite(envelope, revision, draft.theme)
          const write = validateEncryptedFlight(request, noteId)
          record.flight = {
            destination: noteId,
            mutationId: write.mutationId,
            expectedRevision: revision,
            request,
          }
          Object.assign(record.route, {
            generation: generation + 1,
            flightDestination: noteId,
            mutationId: write.mutationId,
            expectedRevision: revision,
          })
        }
        await flush() // Immutable exact request must be durable before upload.
        if (!valid() || retainedId) return
        report('syncing')
        lastAttempt = Date.now()
        const result = await sendEncryptedFlight(
          noteId,
          record.flight!.request,
          fetch,
          AbortSignal.timeout(15_000),
        )
        if (!valid()) return
        if (result.status === 'success' || result.status === 'conflict') {
          if (result.note.authorId !== ownerId || result.note.id !== noteId)
            throw new Error('Remote identity mismatch')
          const remote = await openNote(
            root,
            ownerId,
            result.note.encryptedPayload,
            {vaultId, noteId},
          )
          if (!valid()) return
          revision = result.note.revision
          if (result.status === 'conflict') {
            record.conflict = {...remote, theme: result.note.theme}
            record.conflictRevision = revision
            record.route.noteId = noteId
            record.route.generation++
            await flush()
            display()
            report('conflict')
            return 'needsAttention'
          }
          record.baseline = {...remote, theme: result.note.theme}
          record.baselineVerified = true
          record.flight = null
          Object.assign(record.route, {
            generation: record.route.generation + 1,
            mutationId: null,
            flightDestination: null,
            expectedRevision: revision,
            noteId,
          })
          await flush()
          canClosePending = false
          report(localStatus())
          window.dispatchEvent(new Event('encrypted-notes-changed'))
          return 'saved'
        } else if (result.status === 'retryable_error') {
          report(localStatus())
          return 'retryable'
        } else if (result.status === 'unauthenticated') {
          record.authenticationRequired = true
          record.route.generation++
          await flush()
          report('unauthenticated')
          return 'needsAttention'
        } else {
          // Keep the exact flight for recovery, but persist a terminal stop so
          // timers, reconnects and reopening cannot resend a refused operation.
          record.refusal = result.status
          record.route.generation++
          await flush()
          report(result.status)
          return 'needsAttention'
        }
      } catch {
        report('error')
        return 'retryable'
      } finally {
        if (valid() && record && hasPendingEncryptedEdits(record))
          scheduleSave()
      }
    }
    const save = () =>
      (pendingSave ??= performSave().finally(() => {
        pendingSave = undefined
      }))
    const scheduleSave = () => {
      if (emptyNewDraft(record)) {
        clearTimeout(saveIdle)
        clearTimeout(saveMaximum)
        saveMaximum = undefined!
        return
      }
      if (
        readOnly ||
        closing ||
        retainedId ||
        inspectingRetained ||
        canClosePending ||
        !record ||
        record.conflict ||
        record.refusal ||
        record.authenticationRequired ||
        needsReconciliation ||
        (!record.flight && (titleTooLong() || bodyTooLarge())) ||
        !navigator.onLine
      )
        return
      clearTimeout(saveIdle)
      const wait = Math.max(3000, 10_000 - (Date.now() - lastAttempt))
      saveIdle = setTimeout(() => {
        void save()
      }, wait)
      saveMaximum ??= setTimeout(() => {
        saveMaximum = undefined!
        void save()
      }, 30_000)
    }
    actions.current = {
      flush,
      async close() {
        closing = true
        setClosePending(true)
        try {
          await flush()
          if (record && emptyNewDraft(record)) {
            await discardEmptyDraft()
            return valid()
          }
          if (
            record &&
            record.route.generation > 0 &&
            !inspectingRetained &&
            !canClosePending &&
            !emptyNewDraft(record)
          ) {
            let result = await save()
            // A prior flight may cover older input. A seal can also yield to
            // an edit made just before the editor became read-only.
            if (result === 'saved' || result === 'changed')
              result = await save()
            await flush()
            if (result === 'needsAttention') return false
            if (result === 'retryable') {
              canClosePending = true
              report('close_pending')
              return false
            }
          }
          return valid()
        } finally {
          closing = false
          if (valid()) {
            setClosePending(false)
            if (record && hasPendingEncryptedEdits(record)) scheduleSave()
          }
          announceLocal()
        }
      },
      save() {
        inspectingRetained = false
        return save()
      },
      async retry() {
        await flush()
        if (!valid()) return
        display()
        report(localStatus())
        if (record && hasPendingEncryptedEdits(record)) scheduleSave()
      },
      async recover(target) {
        if (
          !record?.refusal ||
          !valid() ||
          pendingSave ||
          retainedId ||
          recovering ||
          readOnly ||
          !onRecover ||
          (!target && !creationEnabled)
        )
          throw new Error('Recovery unavailable')
        recovering = true
        setRecoveryPending(true)
        try {
          await flush()
          if (!valid()) throw new Error('Vault locked')
          const source = structuredClone(record)
          const selected = await stageEncryptedRecovery(
            root,
            source,
            target,
            valid,
          )
          // Preserve any input already queued before the editor became read-only.
          await flush()
          if (valid()) onRecover(selected)
        } finally {
          recovering = false
          if (valid()) setRecoveryPending(false)
        }
      },
      async resume() {
        if (
          !record?.authenticationRequired ||
          !valid() ||
          pendingSave ||
          retainedId
        )
          return
        try {
          const response = await fetch('/api/auth/session', {
            cache: 'no-store',
            credentials: 'same-origin',
          })
          const session = await response.json()
          if (
            !valid() ||
            !response.ok ||
            session.error ||
            session.user?.id !== ownerId
          )
            return
          inspectingRetained = false
          delete record.authenticationRequired
          record.route.generation++
          await flush()
          await save()
        } catch {
          report('unauthenticated')
        }
      },
      edit(field, value) {
        if (!record || !valid() || readOnly || record.conflict || resolving)
          return
        inspectingRetained = false
        canClosePending = false
        if (field === 'theme') {
          record.draft.theme = (value || null) as NoteTheme | null
          setTheme(record.draft.theme)
          onThemeChange?.(record.draft.theme)
        } else {
          record.draft[field] = value || null
        }
        setCanManualSave(!emptyNewDraft(record))
        record.route.generation++
        report('unsaved')
        clearTimeout(idle)
        idle = setTimeout(() => {
          void seals.enqueue(noteId, checkpoint).catch(() => report('error'))
        }, 500)
        maximum ??= setTimeout(() => {
          maximum = undefined!
          void seals.enqueue(noteId, checkpoint).catch(() => report('error'))
        }, 2000)
        scheduleSave()
      },
      async resolve(mine) {
        if (
          !record?.conflict ||
          !valid() ||
          readOnly ||
          resolving ||
          pendingSave ||
          retainedId
        )
          return
        resolving = true
        setResolutionPending(true)
        const remote = structuredClone(record.conflict)
        try {
          // Preserve the original local/base/remote/flight before resolving.
          const retained = structuredClone(record)
          retained.route.recordId = crypto.randomUUID()
          if (
            !(await putEncryptedRecovery(root, retained, {
              updatedAt: Date.now(),
              status: 'retained',
              versionId: retained.route.recordId,
            }))
          )
            throw new Error('Preservation failed')
          if (!valid()) return
          inspectingRetained = false
          if (!mine) record.draft = structuredClone(remote)
          record.baseline = remote
          record.baselineVerified = true
          record.conflict = null
          record.conflictRevision = null
          record.flight = null
          Object.assign(record.route, {
            generation: record.route.generation + 1,
            mutationId: null,
            flightDestination: null,
            expectedRevision: revision,
          })
          await flush()
          display()
          report(localStatus())
          if (hasPendingEncryptedEdits(record)) scheduleSave()
        } catch {
          display()
          report('error')
        } finally {
          resolving = false
          if (valid()) setResolutionPending(false)
        }
      },
    }
    void (async () => {
      try {
        // Wait for any unmounting dialog/editor checkpoint to finish sealing
        // before reading IndexedDB so a route transition cannot self-supersede.
        await seals.flush().catch(() => {})
        if (!valid()) return
        const header = recordId
          ? await getEncryptedRecoveryHeader(ownerId, recordId)
          : readOnly
            ? undefined
            : await findEncryptedWorkingRecovery(ownerId, noteId)
        if (header) {
          if (
            header.vaultId !== vaultId ||
            header.stableNoteId !== noteId ||
            header.recordId !== header.id
          )
            throw new Error('Recovery selection mismatch')
          // A cancelled run (Strict Mode remount, note switch) must not read and
          // decrypt the payload again.
          if (!valid()) return
          const openedRecord = await openEncryptedRecovery(
            root,
            ownerId,
            header.id,
          )
          if (
            openedRecord.route.ownerId !== ownerId ||
            openedRecord.route.vaultId !== vaultId ||
            openedRecord.route.stableNoteId !== noteId ||
            openedRecord.route.recordId !== header.id
          )
            throw new Error('Recovery selection mismatch')
          record = openedRecord
          durable = record.route.generation
          persistedFlight = record.route.mutationId
          revision = record.conflictRevision ?? record.route.expectedRevision
          if (header.status === 'retained') {
            // Reviewing historical work starts a new working copy. The
            // preserved original must never become an editable checkpoint.
            record.route.recordId = crypto.randomUUID()
            durable = -1
            persistedFlight = null
            inspectingRetained = true
          }
          if (
            record.route.noteId &&
            !record.flight &&
            !record.conflict &&
            !record.refusal
          ) {
            // Local recovery remains usable offline; an online reopen checks
            // whether another device has changed or removed the note.
            const remote = await fetchEncryptedNote(noteId).catch(
              () => undefined,
            )
            if (!valid()) return
            needsReconciliation = !record.baselineVerified
            if (remote === null) {
              record.refusal = 'unavailable'
              record.route.generation++
              await flush()
            }
            if (
              remote &&
              (remote.revision !== revision ||
                needsReconciliation ||
                header.status === 'retained')
            ) {
              if (remote.authorId !== ownerId || remote.id !== noteId)
                throw new Error('Remote identity mismatch')
              const opened = await openNote(
                root,
                ownerId,
                remote.encryptedPayload,
                {vaultId, noteId},
              )
              if (!valid()) return
              revision = remote.revision
              const matchesRemote =
                record.draft.title === opened.title &&
                record.draft.content === opened.content &&
                record.draft.theme === remote.theme
              const clean =
                matchesRemote ||
                (record.baselineVerified &&
                  header.status !== 'retained' &&
                  !hasPendingEncryptedEdits(record))
              if (clean) {
                record.baseline = {...opened, theme: remote.theme}
                record.baselineVerified = true
                record.draft = structuredClone(record.baseline)
                record.route.expectedRevision = revision
              } else {
                record.conflict = {...opened, theme: remote.theme}
                record.conflictRevision = revision
              }
              needsReconciliation = false
              record.route.generation++
              await flush()
            }
          }
        } else {
          const remote = creating ? null : await fetchEncryptedNote(noteId)
          if (!valid()) return
          if (!creating && !remote) {
            report('unavailable')
            return
          }
          if (remote && (remote.authorId !== ownerId || remote.id !== noteId))
            throw new Error('Remote identity mismatch')
          const opened = remote
            ? await openNote(root, ownerId, remote.encryptedPayload, {
                vaultId,
                noteId,
              })
            : {title: null, content: null}
          if (!valid()) return
          const capturedEpoch = await initializeEncryptedNote(ownerId, noteId)
          const id = crypto.randomUUID()
          revision = remote?.revision ?? null
          const draft = {...opened, theme: remote?.theme ?? null}
          record = {
            version: 1,
            route: {
              ownerId,
              vaultId,
              stableNoteId: noteId,
              recordId: id,
              generation: 0,
              capturedEpoch,
              mode: 'encrypted',
              noteId: remote ? noteId : null,
              creationId: noteId,
              sourceNoteId: null,
              sourceEpoch: null,
              flightDestination: null,
              mutationId: null,
              expectedRevision: revision,
            },
            baseline: remote ? structuredClone(draft) : null,
            baselineVerified: true,
            draft,
            conflict: null,
            flight: null,
            resolution: null,
          }
        }
        if (!valid()) return
        display()
        report(localStatus())
        if (
          header &&
          header.status !== 'retained' &&
          hasPendingEncryptedEdits(record) &&
          !emptyNewDraft(record)
        ) {
          if (record.flight) void save()
          else scheduleSave()
        }
      } catch {
        report(recordId ? 'recovery_error' : 'error')
      }
    })()
    const online = () => {
      if (inspectingRetained) return
      if (needsReconciliation)
        void flush()
          .then(() => {
            if (valid()) {
              setReady(false)
              setAttempt((value) => value + 1)
            }
          })
          .catch(() => report('error'))
      else void save()
    }
    window.addEventListener('online', online)
    return () => {
      mounted = false
      actions.current = null
      // Keep the finalizer registered until the last dirty snapshot is durable.
      // A failed navigation checkpoint still participates in blocked locking.
      void flush()
        .then(async () => {
          await discardEmptyDraft()
          unregister()
        })
        .catch(() => {})
        .finally(() => announceLocal())
      clearTimeout(idle)
      clearTimeout(maximum)
      clearTimeout(saveIdle)
      clearTimeout(saveMaximum)
      window.removeEventListener('online', online)
    }
  }, [
    ownerId,
    vaultId,
    noteId,
    creating,
    readOnly,
    recordId,
    attempt,
    creationEnabled,
    onRecover,
    onThemeChange,
  ])

  const closeFlow = () => {
    if (closePending || recoveryPending || resolutionPending) return
    void actions.current
      ?.close()
      .then((closed) => {
        if (closed) onClose?.()
      })
      .catch(() => setStatus('error'))
  }
  useEffect(() => {
    onCloseReady?.(closeFlow)
  })
  const saveDisabled =
    !ready ||
    closePending ||
    refused ||
    Boolean(conflict) ||
    [
      'unavailable',
      'disabled',
      'invalid_input',
      'reload_required',
      'review_required',
      'superseded',
      'title_limit',
      'content_limit',
      'unauthenticated',
      // No record exists, so a save would silently do nothing.
      'recovery_error',
    ].includes(status)
  const maximizeHref =
    pathname === '/collection/encrypted'
      ? `/full/eton/${noteId}?from=encrypted`
      : `/full/eton/${noteId}`
  return (
    <>
      <NoteWriting
        id={`encrypted-editor-${noteId}`}
        exposeCountStorage={false}
        editors={
          // A selected browser version that cannot be opened has no record, so
          // the surfaces would be empty and every keystroke discarded. Keep the
          // toolbar and close arrow, drop the textboxes.
          status === 'recovery_error'
            ? {title: null, body: null, field, readOnly: editorReadOnly}
            : {title, body, field, readOnly: editorReadOnly}
        }
        pending={!ready}
        leadingActions={
          onClose ? (
            <Button
              variant="ghost"
              iconOnly
              disabled={closePending || recoveryPending || resolutionPending}
              onClick={closeFlow}
              aria-label={t('close')}
            >
              <IconArrowLeft />
            </Button>
          ) : undefined
        }
        viewAction={
          !dialog ||
          !canMaximize ||
          readOnly ||
          Boolean(recordId) ? undefined : (
            <Link
              href={maximizeHref}
              className={cn(
                buttonClass({variant: 'ghost', iconOnly: true}),
                'max-sm:hidden',
              )}
              aria-label={tNote('editor.fullPage')}
              replace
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
                void (actions.current?.flush() ?? Promise.resolve())
                  .then(() => router.replace(maximizeHref))
                  .catch(() => setStatus('error'))
              }}
            >
              <IconMaximize />
            </Link>
          )
        }
      />
      {ready && refused && !readOnly && onRecover && (
        <div className="px-4">
          <RefusedRecovery
            ownerId={ownerId}
            vaultId={vaultId}
            creationEnabled={creationEnabled}
            recover={async (target) => {
              if (!actions.current) throw new Error('Recovery unavailable')
              await actions.current.recover(target)
            }}
          />
        </div>
      )}
      {conflict && (
        <div className="border-control-border rounded-lg border p-4">
          <h2 className="mb-3 font-semibold">{t('review')}</h2>
          <div
            className="prose prose-appearance mb-4 max-w-none wrap-anywhere"
            dangerouslySetInnerHTML={{
              __html: sanitizeNoteHtml(
                (conflict.title ?? '') + (conflict.content ?? ''),
              ),
            }}
          />
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={
                closePending || resolutionPending || status === 'superseded'
              }
              onClick={() => {
                void actions.current?.resolve(true)
              }}
            >
              {t('keepMine')}
            </Button>
            <Button
              variant="secondary"
              disabled={
                closePending || resolutionPending || status === 'superseded'
              }
              onClick={() => {
                void actions.current?.resolve(false)
              }}
            >
              {t('useRemote')}
            </Button>
          </div>
        </div>
      )}
      {(status === 'error' || status === 'recovery_error') && (
        <div role="alert" className="text-destructive px-4 text-sm">
          {t(status === 'recovery_error' ? 'recoveryFailure' : 'failure')}{' '}
          <Button
            variant="link"
            onClick={() => {
              // A failed open has nothing to retry in place; re-run the load.
              // Clearing `ready` keeps the surfaces pending until it settles, so
              // typing cannot land on a record that does not exist yet.
              if (!ready || status === 'recovery_error') {
                setStatus('loading')
                setReady(false)
                setAttempt((value) => value + 1)
                return
              }
              void actions.current?.retry().catch(() => setStatus('error'))
            }}
          >
            {t(status === 'recovery_error' ? 'retryOpen' : 'retry')}
          </Button>
        </div>
      )}
      <div className="bg-paper/50 border-hairline sticky inset-x-0 bottom-0 z-20 grid w-full shrink-0 grid-cols-[auto_1fr_auto] items-center gap-x-3 gap-y-3 border-t p-4 backdrop-blur-sm max-md:pb-[calc(1rem+env(safe-area-inset-bottom))]">
        <div className="flex shrink-0 items-center gap-2">
          <NoteThemePicker
            disabled={!ready || editorReadOnly}
            theme={theme}
            onPick={(value: NoteTheme | null) =>
              actions.current?.edit('theme', value ?? '')
            }
          />
        </div>
        <div className="col-start-3 flex shrink-0 flex-wrap items-center justify-end gap-2">
          <EncryptedSaveStatus status={status} />
          {!readOnly && status === 'reload_required' && (
            <Button
              variant="secondary"
              size="sm"
              onClick={() => window.location.reload()}
            >
              {t('reload')}
            </Button>
          )}
          {!readOnly && status === 'unauthenticated' && (
            <>
              <Link
                href="/login"
                className={buttonClass({variant: 'secondary', size: 'sm'})}
              >
                {t('signIn')}
              </Link>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void actions.current?.resume()}
              >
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
              onClick={() => {
                void actions.current?.save()
              }}
            >
              <IconCloudUp size={18} aria-hidden />
            </Button>
          )}
        </div>
      </div>
    </>
  )
}

const DANGER_STATUSES: PersistenceStatus[] = [
  'error',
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
  'title_limit',
  'content_limit',
  'close_pending',
  'superseded',
]

function EncryptedSaveStatus({status}: {status: PersistenceStatus}) {
  const t = useTranslations('note.encryptedEditor')
  const Icon = DANGER_STATUSES.includes(status)
    ? IconCircleX
    : WARNING_STATUSES.includes(status)
      ? IconAlertTriangle
      : status === 'syncing' || status === 'loading'
        ? IconLoader2
        : status === 'synced'
          ? IconCloudCheck
          : IconCloud
  const danger = DANGER_STATUSES.includes(status)
  const warning = WARNING_STATUSES.includes(status)
  return (
    <PopoverBase
      anchor="top-end"
      trigger={
        <Icon
          size={18}
          aria-hidden
          className={cn(
            (status === 'syncing' || status === 'loading') &&
              'animate-spin motion-reduce:animate-none',
          )}
        />
      }
      triggerAriaLabel={t(status)}
      triggerClassName={cn(
        buttonClass({variant: 'ghost', iconOnly: true}),
        danger
          ? 'text-destructive'
          : warning
            ? 'text-warning'
            : 'text-ink-muted',
      )}
      className="border-hairline bg-paper-raised text-ink shadow-sheet rounded-lg border px-3 py-2 text-xs"
    >
      <p
        className={cn(
          'flex items-center gap-2',
          danger && 'text-destructive',
          warning && 'text-warning',
        )}
      >
        <Icon size={16} aria-hidden />
        <span>{t(status)}</span>
      </p>
    </PopoverBase>
  )
}

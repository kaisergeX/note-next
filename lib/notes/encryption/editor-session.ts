import type {NoteTheme} from '~/db/schema/notes'
import {sanitizeNoteHtml} from '../html'
import {meaningfulContent, retryDelay, sameContent} from '../sync'
import {exceedsEncryptedNoteLimit, openNote, sealNote} from './crypto'
import {MAX_ENCRYPTED_TITLE_LENGTH} from './protocol'
import {
  RecoverySealQueue,
  hasPendingEncryptedEdits,
  type RecoveryPayload,
} from './recovery'
import {
  currentVaultEpoch,
  getVaultRoot,
  isVaultEpochDiscarded,
  registerVaultCheckpoint,
} from './runtime'
import {stageEncryptedRecovery} from './stage-recovery'
import {
  clearEncryptedNoteMarker,
  clearEncryptedRecovery,
  findEncryptedWorkingRecovery,
  getEncryptedRecoveryHeader,
  hasEncryptedRecovery,
  initializeEncryptedNote,
  openEncryptedRecovery,
  putEncryptedRecovery,
} from './storage'
import {
  ENCRYPTED_TIMEOUT_MS,
  EncryptedAccountChangedError,
  EncryptedAuthenticationRequiredError,
  fetchEncryptedNote,
  prepareEncryptedWrite,
  sendEncryptedFlight,
  validateEncryptedFlight,
  type EncryptedRemote,
} from './sync'

export type PersistenceStatus =
  | 'loading'
  | 'local'
  | 'unsaved'
  | 'syncing'
  | 'synced'
  | 'conflict'
  | 'error'
  | 'open_error'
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
  | 'account_changed'

export type EncryptedNotesChangedDetail = {
  noteId: string
  vaultId: string
  title: string | null
}

export type SaveProgress =
  'saved' | 'changed' | 'retryable' | 'needsAttention' | undefined

/** The committed working copy of the retained browser version `source`. */
export type WorkingCopy = {source: string; recordId: string}

export type EditorDisplayState = {
  title: string | null
  content: string | null
  conflict: {
    title: string | null
    content: string | null
  } | null
  theme: NoteTheme | null
}

export type EditorReportState = {
  status: PersistenceStatus
  refused: boolean
  canDiscardRefused: boolean
  canManualSave: boolean
  canMaximize: boolean
}

export type EncryptedEditorSessionOptions = {
  ownerId: string
  vaultId: string
  noteId: string
  root: CryptoKey
  epoch?: number
  creating?: boolean
  readOnly?: boolean
  recordId?: string
  creationEnabled?: boolean
  /** Outlives this editor, which a lock unmounts. */
  workingCopyRef?: {current: WorkingCopy | null}
  /** The id of a note the server is known to hold, for the same reason. */
  savedNoteRef?: {current: string | null}
  onDisplay: (state: EditorDisplayState) => void
  onReport: (state: EditorReportState) => void
  onCanManualSave: (canSave: boolean) => void
  onThemeChange?: (theme: NoteTheme | null) => void
  onClosePending: (pending: boolean) => void
  onRecoveryPending: (pending: boolean) => void
  onResolutionPending: (pending: boolean) => void
  onConflictChanged: (changed: boolean) => void
  onReconcileRequested: () => void
  onRecover?: (value: {
    noteId: string
    recordId: string
    creating: boolean
  }) => void
  onDiscarded: () => void
}

type TimerHandle = ReturnType<typeof setTimeout>

export type EncryptedEditorSessionDeps = {
  seals: Pick<RecoverySealQueue, 'enqueue' | 'flush'>
  currentVaultEpoch: typeof currentVaultEpoch
  getVaultRoot: typeof getVaultRoot
  isVaultEpochDiscarded: typeof isVaultEpochDiscarded
  registerVaultCheckpoint: typeof registerVaultCheckpoint
  initializeEncryptedNote: typeof initializeEncryptedNote
  clearEncryptedNoteMarker: typeof clearEncryptedNoteMarker
  findEncryptedWorkingRecovery: typeof findEncryptedWorkingRecovery
  getEncryptedRecoveryHeader: typeof getEncryptedRecoveryHeader
  hasEncryptedRecovery: typeof hasEncryptedRecovery
  openEncryptedRecovery: typeof openEncryptedRecovery
  clearEncryptedRecovery: typeof clearEncryptedRecovery
  putEncryptedRecovery: typeof putEncryptedRecovery
  openNote: typeof openNote
  sealNote: typeof sealNote
  exceedsEncryptedNoteLimit: typeof exceedsEncryptedNoteLimit
  fetchEncryptedNote: typeof fetchEncryptedNote
  prepareEncryptedWrite: typeof prepareEncryptedWrite
  sendEncryptedFlight: typeof sendEncryptedFlight
  validateEncryptedFlight: typeof validateEncryptedFlight
  stageEncryptedRecovery: typeof stageEncryptedRecovery
  sanitizeHtml: typeof sanitizeNoteHtml
  fetchImpl: typeof fetch
  isOnline: () => boolean
  now: () => number
  setTimer: (fn: () => void, ms: number) => TimerHandle
  clearTimer: (id: TimerHandle | undefined) => void
  randomUUID: () => string
  dispatchNotesChanged: (detail?: EncryptedNotesChangedDetail) => void
  addOnlineListener: (listener: () => void) => void
  removeOnlineListener: (listener: () => void) => void
}

export type EncryptedEditorSession = {
  start: () => void
  dispose: () => void
  edit: (field: 'title' | 'content' | 'theme', value: string) => void
  setTheme: (theme: NoteTheme | null) => void
  flush: () => Promise<void>
  save: () => Promise<SaveProgress>
  retry: () => Promise<void>
  close: () => Promise<boolean>
  reconcile: () => void
  recover: (target: EncryptedRemote | null) => Promise<void>
  discardRefused: () => Promise<void>
  keepMine: () => Promise<void>
  useRemote: () => Promise<void>
  resumeAfterSignIn: () => Promise<void>
}

const defaultSeals = new RecoverySealQueue()

const defaultDeps: EncryptedEditorSessionDeps = {
  seals: defaultSeals,
  currentVaultEpoch,
  getVaultRoot,
  isVaultEpochDiscarded,
  registerVaultCheckpoint,
  initializeEncryptedNote,
  clearEncryptedNoteMarker,
  findEncryptedWorkingRecovery,
  getEncryptedRecoveryHeader,
  hasEncryptedRecovery,
  openEncryptedRecovery,
  clearEncryptedRecovery,
  putEncryptedRecovery,
  openNote,
  sealNote,
  exceedsEncryptedNoteLimit,
  fetchEncryptedNote,
  prepareEncryptedWrite,
  sendEncryptedFlight,
  validateEncryptedFlight,
  stageEncryptedRecovery,
  sanitizeHtml: sanitizeNoteHtml,
  fetchImpl: (...args) => fetch(...args),
  isOnline: () => navigator.onLine,
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (id) => {
    if (id !== undefined) clearTimeout(id)
  },
  randomUUID: () => crypto.randomUUID(),
  dispatchNotesChanged: (detail) => {
    window.dispatchEvent(
      detail
        ? new CustomEvent<EncryptedNotesChangedDetail>(
            'encrypted-notes-changed',
            {detail},
          )
        : new Event('encrypted-notes-changed'),
    )
  },
  addOnlineListener: (listener) => {
    window.addEventListener('online', listener)
  },
  removeOnlineListener: (listener) => {
    window.removeEventListener('online', listener)
  },
}

/** An empty new draft has no note yet; syncing it would create an empty note. */
export function isEmptyNewDraft(record: RecoveryPayload | null) {
  return Boolean(
    record &&
    !record.route.noteId &&
    !record.flight &&
    !meaningfulContent(record.draft),
  )
}

export function createEncryptedEditorSession(
  options: EncryptedEditorSessionOptions,
  overrides?: Partial<EncryptedEditorSessionDeps>,
): EncryptedEditorSession {
  const deps: EncryptedEditorSessionDeps = {...defaultDeps, ...overrides}
  const {
    ownerId,
    vaultId,
    noteId,
    root,
    creating = false,
    readOnly = false,
    recordId,
    creationEnabled = false,
    workingCopyRef,
    savedNoteRef,
  } = options
  const epoch = options.epoch ?? deps.currentVaultEpoch()

  let started = false,
    disposed = false,
    mounted = true,
    closing = false,
    resolving = false,
    recovering = false,
    resuming = false,
    needsMarker = false,
    durable = -1,
    preserved = -1,
    derived = -1,
    announcedGeneration = -1,
    lastAttempt = 0,
    failures = 0,
    retryAt = 0
  let pendingSave: Promise<SaveProgress> | undefined
  let retainedId: string | undefined
  let retainedFlight: string | null = null
  let inspectingRetained = false
  let canClosePending = false
  let record: RecoveryPayload | null = null
  // What the browser copy holds, when this editor has one.
  let browserCopy: RecoveryPayload | null = null
  let persistedFlight: string | null = null
  let revision: string | null = null
  let needsReconciliation = false
  let accountChanged = false
  let idle: TimerHandle | undefined,
    maximum: TimerHandle | undefined,
    saveIdle: TimerHandle | undefined,
    saveMaximum: TimerHandle | undefined
  let saveMaximumAt: number | null = null
  let unregister: (() => void) | null = null

  const valid = () =>
    mounted &&
    deps.currentVaultEpoch() === epoch &&
    deps.getVaultRoot(ownerId, vaultId) === root

  // The list behind the dialog refreshes on this event. Announce whenever
  // this editor has a real browser copy to show, including after a close
  // that did not upload, but never when nothing was persisted.
  const announceLocal = () => {
    const latest = Math.max(durable, preserved)
    if (latest < 0 || latest <= announcedGeneration) return
    if (!record || isEmptyNewDraft(record)) return
    announcedGeneration = latest
    deps.dispatchNotesChanged()
  }

  const report = (next: PersistenceStatus) => {
    if (!valid()) return
    if (record?.route.noteId && savedNoteRef) savedNoteRef.current = noteId
    const isRefused = Boolean(record?.refusal) && !retainedId
    options.onReport({
      status: next,
      refused: isRefused,
      canDiscardRefused: isRefused && !inspectingRetained && durable >= 0,
      canManualSave: Boolean(record && !isEmptyNewDraft(record)),
      canMaximize: Boolean(record?.route.noteId),
    })
  }

  const titleTooLong = () =>
    (record?.draft.title?.length ?? 0) > MAX_ENCRYPTED_TITLE_LENGTH
  const bodyTooLarge = () =>
    Boolean(record && deps.exceedsEncryptedNoteLimit(record.draft))

  // The server already has this text and the browser copy holds no other
  // unsent work, so a refused cache write loses nothing.
  const onlyCacheBehind = () =>
    Boolean(
      record?.baselineVerified &&
      !record.conflict &&
      !hasPendingEncryptedEdits(record) &&
      (!browserCopy ||
        !hasPendingEncryptedEdits(browserCopy) ||
        sameContent(browserCopy.draft, record.draft)),
    )

  // Edits that exist only in memory. Emptying a new draft is one while this
  // editor's copy of the deleted text is still stored.
  const isDirty = () => {
    if (readOnly || inspectingRetained || !record) return false
    if (!isEmptyNewDraft(record))
      return (
        record.route.generation > Math.max(0, durable, preserved, derived) &&
        !onlyCacheBehind()
      )
    const stored = retainedId ? preserved : durable
    return stored >= 0 && record.route.generation > stored
  }

  const localStatus = (): PersistenceStatus =>
    (retainedId ? 'superseded' : null) ??
    record?.refusal ??
    (accountChanged ? 'account_changed' : null) ??
    (record?.authenticationRequired ? 'unauthenticated' : null) ??
    (record?.conflict
      ? 'conflict'
      : needsReconciliation
        ? 'review_required'
        : titleTooLong()
          ? 'title_limit'
          : bodyTooLarge()
            ? 'content_limit'
            : isDirty()
              ? 'unsaved'
              : record && !hasPendingEncryptedEdits(record)
                ? 'synced'
                : 'local')

  // Removes only this editor's own copy, and only at the generation it wrote.
  const discardEmptiedCopy = async (currentRecordId: string) => {
    const stored = retainedId ? preserved : durable
    if (stored >= 0) {
      const deleted = await deps.clearEncryptedRecovery(
        ownerId,
        retainedId ?? currentRecordId,
        stored,
      )
      if (retainedId) {
        preserved = -1
        retainedFlight = null
      } else if (deleted) {
        durable = -1
        derived = -1
        persistedFlight = null
        if (workingCopyRef?.current?.recordId === currentRecordId)
          workingCopyRef.current = null
      } else {
        // Another tab advanced or removed it, so this editor is superseded.
        retainedId = deps.randomUUID()
      }
      if (deleted) deps.dispatchNotesChanged()
    }
    report(localStatus())
  }

  const checkpoint = async () => {
    if (deps.isVaultEpochDiscarded(epoch)) return
    // An empty new draft has no note to checkpoint. Persisting one would
    // leave a phantom browser copy, and so would an earlier copy of text
    // that has since been deleted.
    if (record && isEmptyNewDraft(record)) {
      await discardEmptiedCopy(record.route.recordId)
      return
    }
    if (!record || record.route.generation <= Math.max(durable, preserved))
      return
    // Opened while the browser refused to store even this note's marker.
    if (needsMarker) {
      await deps.initializeEncryptedNote(ownerId, noteId)
      needsMarker = false
      if (deps.isVaultEpochDiscarded(epoch)) {
        await deps.clearEncryptedNoteMarker(ownerId, noteId).catch(() => {})
        return
      }
    }
    const snapshot = structuredClone(record)
    const committed =
      !retainedId &&
      (await deps.putEncryptedRecovery(
        root,
        snapshot,
        {
          updatedAt: deps.now(),
          status: snapshot.conflict
            ? 'conflict'
            : snapshot.flight
              ? 'flight'
              : snapshot.baselineVerified && !hasPendingEncryptedEdits(snapshot)
                ? 'synced'
                : 'local',
          versionId: snapshot.route.recordId,
        },
        persistedFlight,
        durable,
      ))
    if (committed) {
      browserCopy = snapshot
      durable = snapshot.route.generation
      persistedFlight = snapshot.route.mutationId
      // Opened from a retained version, but stored under its own id.
      if (workingCopyRef && recordId && snapshot.route.recordId !== recordId)
        workingCopyRef.current = {
          source: recordId,
          recordId: snapshot.route.recordId,
        }
    } else {
      retainedId ??= deps.randomUUID()
      // A flight first staged by the stale editor never reached the server.
      if (snapshot.flight && snapshot.route.mutationId !== persistedFlight) {
        snapshot.flight = null
        snapshot.route.mutationId = null
        snapshot.route.flightDestination = null
      }
      const retain = (id: string) => {
        snapshot.route.recordId = id
        return deps.putEncryptedRecovery(
          root,
          snapshot,
          {updatedAt: deps.now(), status: 'retained', versionId: id},
          retainedFlight,
          preserved,
        )
      }
      let kept = await retain(retainedId)
      if (!kept && preserved >= 0) {
        // Another tab discarded this editor's retained copy; start a new one.
        retainedId = deps.randomUUID()
        retainedFlight = null
        preserved = -1
        kept = await retain(retainedId)
      }
      if (!kept) throw new Error('Could not retain superseded checkpoint')
      browserCopy = snapshot
      preserved = snapshot.route.generation
      retainedFlight = snapshot.route.mutationId
    }
    report(
      record.route.generation <= Math.max(durable, preserved)
        ? localStatus()
        : 'unsaved',
    )
  }

  // Guarantees the edits present at call time. Input typed while the seal runs
  // has its own debounce and must not fail this call.
  const flush = async () => {
    if (readOnly || inspectingRetained) return
    deps.clearTimer(idle)
    deps.clearTimer(maximum)
    maximum = undefined
    // An empty draft has nothing to store, so later input has no target here.
    const target = isEmptyNewDraft(record) ? 0 : (record?.route.generation ?? 0)
    try {
      await deps.seals.enqueue(noteId, checkpoint)
      if (
        record &&
        !isEmptyNewDraft(record) &&
        Math.max(durable, preserved, derived) < target
      )
        throw new Error('Latest edits are not saved')
    } catch (error) {
      // A clean note or derived-only state must still close and lock when
      // storage is refused.
      if (
        !onlyCacheBehind() &&
        (isEmptyNewDraft(record) ||
          Math.max(durable, preserved, derived) < target)
      )
        throw error
    }
  }

  // For callers about to close, navigate or reload, which need later ones too.
  const flushLatest = async () => {
    do await flush()
    while (isDirty())
  }

  // Writes state that came from opening or from the server. Never lowers
  // generation: a refused write is covered only when every earlier generation
  // already was, so later queued flushes stay safe and typed edits stay dirty.
  const flushDerived = async () => {
    if (!record || readOnly || inspectingRetained) return
    const covered =
      record.route.generation <= Math.max(0, durable, preserved, derived)
    record.route.generation++
    if (covered) derived = record.route.generation
    try {
      await deps.seals.enqueue(noteId, checkpoint)
    } catch {
      // Leave the derived state in memory so opening can still show it.
    }
  }

  const display = () => {
    if (!valid() || !record) return
    const nextTheme = (record.draft.theme as NoteTheme) ?? null
    options.onDisplay({
      title: deps.sanitizeHtml(record.draft.title),
      content: deps.sanitizeHtml(record.draft.content),
      conflict: record.conflict,
      theme: nextTheme,
    })
    options.onThemeChange?.(nextTheme)
  }

  // Replaces the other side of a conflict with what the server holds now.
  const adoptRemote = async (
    latest: NonNullable<Awaited<ReturnType<typeof fetchEncryptedNote>>>,
  ) => {
    if (latest.authorId !== ownerId || latest.id !== noteId)
      throw new Error('Remote identity mismatch')
    const opened = await deps.openNote(root, ownerId, latest.encryptedPayload, {
      vaultId,
      noteId,
    })
    if (!valid() || !record) return
    revision = latest.revision
    record.conflict = {...opened, theme: latest.theme}
    record.conflictRevision = revision
    // The server has this version, so a refused write loses nothing.
    await flushDerived()
  }

  const backOff = () => {
    retryAt = deps.now() + retryDelay(++failures)
  }

  const retryNow = () => {
    failures = 0
    retryAt = 0
  }

  const scheduleSave = () => {
    if (isEmptyNewDraft(record)) {
      deps.clearTimer(saveIdle)
      deps.clearTimer(saveMaximum)
      saveMaximum = undefined
      saveMaximumAt = null
      return
    }
    if (
      readOnly ||
      closing ||
      retainedId ||
      inspectingRetained ||
      !record ||
      record.conflict ||
      record.refusal ||
      accountChanged ||
      record.authenticationRequired ||
      needsReconciliation ||
      (!record.flight && (titleTooLong() || bodyTooLarge())) ||
      !deps.isOnline()
    )
      return
    deps.clearTimer(saveIdle)
    const backoff = retryAt - deps.now()
    if (backoff > 0) {
      // Edits made during an outage must not bring the retry forward.
      deps.clearTimer(saveMaximum)
      saveMaximum = undefined
      saveMaximumAt = null
      saveIdle = deps.setTimer(() => {
        void save()
      }, backoff)
      return
    }
    const wait = Math.max(3000, 10_000 - (deps.now() - lastAttempt))
    saveIdle = deps.setTimer(() => {
      void save()
    }, wait)
    saveMaximumAt ??= deps.now() + 30_000
    deps.clearTimer(saveMaximum)
    saveMaximum = deps.setTimer(
      () => {
        saveMaximum = undefined
        void save()
      },
      Math.max(0, saveMaximumAt - deps.now()),
    )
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
      accountChanged ||
      record.authenticationRequired ||
      needsReconciliation ||
      !deps.isOnline() ||
      (!record.flight && (titleTooLong() || bodyTooLarge())) ||
      !hasPendingEncryptedEdits(record) ||
      isEmptyNewDraft(record)
    ) {
      if (isEmptyNewDraft(record)) saveMaximumAt = null
      return
    }
    deps.clearTimer(saveIdle)
    deps.clearTimer(saveMaximum)
    saveMaximum = undefined
    try {
      if (!record.flight) {
        // Not a color, and the server refuses it as one.
        if (record.draft.theme === 'encrypted') record.draft.theme = null
        const generation = record.route.generation
        const draft = structuredClone(record.draft)
        const envelope = await deps.sealNote(
          root,
          ownerId,
          {vaultId, noteId, contentId: deps.randomUUID()},
          draft,
        )
        if (!valid()) return
        if (record.route.generation !== generation) return 'changed'
        const request = deps.prepareEncryptedWrite(
          envelope,
          revision,
          draft.theme,
        )
        const write = deps.validateEncryptedFlight(request, noteId)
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
      lastAttempt = deps.now()
      const result = await deps.sendEncryptedFlight(
        noteId,
        record.flight!.request,
        deps.fetchImpl,
        AbortSignal.timeout(ENCRYPTED_TIMEOUT_MS),
        ownerId,
      )
      if (!valid()) return
      if (result.status === 'retryable_error') backOff()
      else retryNow()
      if (result.status === 'success' || result.status === 'conflict') {
        if (result.note.authorId !== ownerId || result.note.id !== noteId)
          throw new Error('Remote identity mismatch')
        const remote = await deps.openNote(
          root,
          ownerId,
          result.note.encryptedPayload,
          {vaultId, noteId},
        )
        if (!valid()) return
        revision = result.note.revision
        if (result.status === 'conflict') {
          saveMaximumAt = null
          record.conflict = {...remote, theme: result.note.theme}
          record.conflictRevision = revision
          record.route.noteId = noteId
          record.route.generation++
          // edit() now ignores input, so make the surface read-only before
          // awaiting the write.
          display()
          await flush()
          report(localStatus())
          return 'needsAttention'
        }
        saveMaximumAt = null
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
        deps.dispatchNotesChanged({
          noteId,
          vaultId,
          title: record.baseline?.title ?? null,
        })
        return 'saved'
      } else if (result.status === 'retryable_error') {
        report(localStatus())
        return 'retryable'
      } else if (result.status === 'account_changed') {
        saveMaximumAt = null
        accountChanged = true
        report(localStatus())
        return 'needsAttention'
      } else if (result.status === 'unauthenticated') {
        saveMaximumAt = null
        record.authenticationRequired = true
        record.route.generation++
        await flush()
        report(localStatus())
        return 'needsAttention'
      } else {
        // Keep the exact flight for recovery, but persist a terminal stop so
        // timers, reconnects and reopening cannot resend a refused operation.
        saveMaximumAt = null
        record.refusal = result.status
        record.route.generation++
        await flush()
        report(localStatus())
        return 'needsAttention'
      }
    } catch {
      backOff()
      report('error')
      return 'retryable'
    } finally {
      if (valid() && record && hasPendingEncryptedEdits(record)) scheduleSave()
    }
  }

  const save = () =>
    (pendingSave ??= performSave().finally(() => {
      pendingSave = undefined
    }))

  const reconcile = () => {
    void flush()
      .then(() => {
        if (valid()) options.onReconcileRequested()
      })
      .catch(() => report('error'))
  }

  const resolve = async (mine: boolean) => {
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
    options.onResolutionPending(true)
    options.onConflictChanged(false)
    try {
      // Offline, the stored copy of the other version is all there is.
      if (record.route.noteId && deps.isOnline()) {
        const latest = await deps.fetchEncryptedNote(noteId, undefined, ownerId)
        if (!valid()) return
        const gone =
          !latest || Boolean(latest.pendingDeleteAt || latest.deletedAt)
        if (gone || latest!.revision !== record.conflictRevision) {
          if (gone) {
            record.refusal = 'unavailable'
            record.route.generation++
            await flush()
          } else {
            // Never settle against a version the user has not seen.
            await adoptRemote(latest!)
            options.onConflictChanged(true)
          }
          display()
          report(localStatus())
          return
        }
      }
      const remote = structuredClone(record.conflict!)
      // Preserve the original local/base/remote/flight before resolving.
      const retained = structuredClone(record)
      retained.route.recordId = deps.randomUUID()
      if (
        !(await deps.putEncryptedRecovery(root, retained, {
          updatedAt: deps.now(),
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
    } catch (error) {
      if (error instanceof EncryptedAccountChangedError) {
        accountChanged = true
        display()
        report(localStatus())
        return
      }
      if (error instanceof EncryptedAuthenticationRequiredError) {
        record.authenticationRequired = true
        display()
        report('unauthenticated')
        return
      }
      display()
      report('error')
    } finally {
      resolving = false
      if (valid()) options.onResolutionPending(false)
    }
  }

  const edit = (field: 'title' | 'content' | 'theme', value: string) => {
    if (!record || !valid() || readOnly || record.conflict || resolving) return
    inspectingRetained = false
    canClosePending = false
    if (field === 'theme') {
      record.draft.theme = (value || null) as NoteTheme | null
      options.onThemeChange?.(record.draft.theme)
    } else {
      record.draft[field] = value || null
    }
    options.onCanManualSave(!isEmptyNewDraft(record))
    record.route.generation++
    report(accountChanged ? 'account_changed' : 'unsaved')
    deps.clearTimer(idle)
    idle = deps.setTimer(() => {
      void deps.seals.enqueue(noteId, checkpoint).catch(() => report('error'))
    }, 500)
    maximum ??= deps.setTimer(() => {
      maximum = undefined
      void deps.seals.enqueue(noteId, checkpoint).catch(() => report('error'))
    }, 2000)
    scheduleSave()
  }

  const online = () => {
    if (inspectingRetained || accountChanged) return
    retryNow()
    if (needsReconciliation) reconcile()
    else void save()
  }

  const load = async () => {
    try {
      // Wait for any unmounting dialog/editor checkpoint to finish sealing
      // before reading IndexedDB so a route transition cannot self-supersede.
      await deps.seals.flush().catch(() => {})
      if (!valid()) return
      // A remount after a lock, or an in-place reload, continues the working
      // copy of a retained version. The original holds older text.
      const kept = workingCopyRef?.current
      let openId = recordId
      if (kept && kept.source === recordId) {
        // Another tab may have discarded that copy; the selected version is
        // then the one to open.
        if (await deps.hasEncryptedRecovery(kept.recordId))
          openId = kept.recordId
        else workingCopyRef!.current = null
      }
      const header = openId
        ? await deps.getEncryptedRecoveryHeader(ownerId, openId)
        : readOnly
          ? undefined
          : await deps.findEncryptedWorkingRecovery(ownerId, noteId)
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
        const openedRecord = await deps.openEncryptedRecovery(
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
        if (header.status !== 'retained')
          browserCopy = structuredClone(openedRecord)
        durable = record.route.generation
        persistedFlight = record.route.mutationId
        revision = record.conflictRevision ?? record.route.expectedRevision
        if (header.status === 'retained') {
          // Reviewing historical work starts a new working copy. The
          // preserved original must never become an editable checkpoint.
          record.route.recordId = deps.randomUUID()
          durable = -1
          persistedFlight = null
          inspectingRetained = true
        }
        // This client has reloaded since it was told to. Resend the exact
        // flight; a still-old client is refused again, once per open.
        if (!readOnly && record.refusal === 'reload_required') {
          delete record.refusal
          await flushDerived()
          if (!valid()) return
        }
        // A request sealed with this theme can only have been refused, so
        // drop it and let the next save seal the draft again.
        if (
          !readOnly &&
          record.flight &&
          JSON.parse(record.flight.request).theme === 'encrypted'
        ) {
          record.flight = null
          if (record.refusal === 'invalid_input') delete record.refusal
          Object.assign(record.route, {
            mutationId: null,
            flightDestination: null,
          })
          await flushDerived()
          if (!valid()) return
        }
        const unavailable = record.refusal === 'unavailable'
        if (
          !readOnly &&
          record.route.noteId &&
          (record.conflict ||
            unavailable ||
            (!record.flight && !record.refusal))
        ) {
          // Local recovery remains usable offline; an online reopen checks
          // whether another device has changed, removed or restored the note.
          const remote = await deps
            .fetchEncryptedNote(noteId, undefined, ownerId)
            .catch((error) => {
              if (error instanceof EncryptedAccountChangedError)
                accountChanged = true
              else if (error instanceof EncryptedAuthenticationRequiredError)
                record!.authenticationRequired = true
              return undefined
            })
          if (!valid()) return
          const remoteTrashed = Boolean(
            remote && (remote.pendingDeleteAt || remote.deletedAt),
          )
          if (
            unavailable &&
            remote &&
            !remoteTrashed &&
            remote.authorId === ownerId &&
            remote.id === noteId
          ) {
            delete record.refusal
            await flushDerived()
            if (!valid()) return
          }
          if (record.conflict) {
            if (remote === null || remoteTrashed) {
              record.refusal = 'unavailable'
              await flushDerived()
            } else if (remote && remote.revision !== record.conflictRevision) {
              // An unreadable server copy must not hide the local work.
              await adoptRemote(remote).catch(() => {})
            }
          } else if (!record.refusal && !record.flight) {
            needsReconciliation = !record.baselineVerified
            if (remote === null || remoteTrashed) {
              record.refusal = 'unavailable'
              // With nothing unsent, keep it in memory only so a restored
              // note does not stay refused.
              if (!record.baselineVerified || hasPendingEncryptedEdits(record))
                await flushDerived()
            } else if (
              remote &&
              (remote.revision !== revision ||
                needsReconciliation ||
                header.status === 'retained')
            ) {
              if (remote.authorId !== ownerId || remote.id !== noteId)
                throw new Error('Remote identity mismatch')
              const opened = await deps.openNote(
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
              await flushDerived()
            }
          }
        }
      } else {
        // `creating` outlives the first save, and a saved note whose browser
        // copy is gone must not open blank.
        const isNew = creating && savedNoteRef?.current !== noteId
        const remote = isNew
          ? null
          : await deps.fetchEncryptedNote(noteId, undefined, ownerId)
        if (!valid()) return
        if (
          !isNew &&
          (!remote ||
            (!readOnly && Boolean(remote.pendingDeleteAt || remote.deletedAt)))
        ) {
          report('unavailable')
          return
        }
        if (remote && (remote.authorId !== ownerId || remote.id !== noteId))
          throw new Error('Remote identity mismatch')
        const opened = remote
          ? await deps.openNote(root, ownerId, remote.encryptedPayload, {
              vaultId,
              noteId,
            })
          : {title: null, content: null}
        if (!valid()) return
        let capturedEpoch = 0
        if (!readOnly)
          try {
            if (deps.isVaultEpochDiscarded(epoch)) return
            capturedEpoch = await deps.initializeEncryptedNote(ownerId, noteId)
            if (deps.isVaultEpochDiscarded(epoch)) {
              await deps
                .clearEncryptedNoteMarker(ownerId, noteId)
                .catch(() => {})
              return
            }
          } catch (error) {
            // Full storage must not stop a synced note being read. The first
            // checkpoint tries again, and an edit stays unsaved until it can.
            if (!remote) throw error
            needsMarker = true
          }
        const id = deps.randomUUID()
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
        !isEmptyNewDraft(record)
      ) {
        if (record.flight) void save()
        else scheduleSave()
      }
    } catch (error) {
      if (error instanceof EncryptedAccountChangedError) {
        report('account_changed')
        return
      }
      if (error instanceof EncryptedAuthenticationRequiredError) {
        if (record) record.authenticationRequired = true
        report('unauthenticated')
        return
      }
      // Without a record nothing was read, so nothing is waiting to be saved.
      report(recordId ? 'recovery_error' : record ? 'error' : 'open_error')
    }
  }

  return {
    start() {
      if (started || disposed) return
      started = true
      unregister = deps.registerVaultCheckpoint(
        ownerId,
        () =>
          flush().catch((error) => {
            report('error')
            throw error
          }),
        {isDirty, isMounted: valid},
      )
      deps.addOnlineListener(online)
      void load()
    },
    dispose() {
      if (disposed) return
      disposed = true
      mounted = false
      const release = unregister
      unregister = null
      // Keep the finalizer registered until the last dirty snapshot is durable.
      // A failed navigation checkpoint still participates in blocked locking.
      if (started) {
        void flush()
          .then(() => {
            release?.()
          })
          .catch(() => {})
          .finally(() => announceLocal())
      }
      deps.clearTimer(idle)
      deps.clearTimer(maximum)
      deps.clearTimer(saveIdle)
      deps.clearTimer(saveMaximum)
      deps.removeOnlineListener(online)
    },
    edit,
    setTheme(theme) {
      edit('theme', theme ?? '')
    },
    flush: flushLatest,
    save() {
      inspectingRetained = false
      retryNow()
      return save()
    },
    async retry() {
      await flush()
      if (!valid()) return
      display()
      report(localStatus())
      if (record && hasPendingEncryptedEdits(record)) scheduleSave()
    },
    async close() {
      if (closing) return false
      closing = true
      options.onClosePending(true)
      try {
        await flush()
        if (record && isEmptyNewDraft(record)) return valid()
        if (
          record &&
          hasPendingEncryptedEdits(record) &&
          !inspectingRetained &&
          !canClosePending &&
          !isEmptyNewDraft(record)
        ) {
          let result = await save()
          // A prior flight may cover older input. A seal can also yield to
          // an edit made just before the editor became read-only.
          if (result === 'saved' || result === 'changed') result = await save()
          await flush()
          if (result === 'needsAttention') return false
          if (result === 'retryable') {
            canClosePending = true
            report('close_pending')
            return false
          }
        }
        await flushLatest()
        return valid()
      } finally {
        closing = false
        if (valid()) {
          options.onClosePending(false)
          if (record && hasPendingEncryptedEdits(record)) scheduleSave()
        }
        announceLocal()
      }
    },
    reconcile,
    async recover(target) {
      if (
        !record?.refusal ||
        !valid() ||
        pendingSave ||
        retainedId ||
        recovering ||
        readOnly ||
        !options.onRecover ||
        (!target && !creationEnabled)
      )
        throw new Error('Recovery unavailable')
      recovering = true
      options.onRecoveryPending(true)
      try {
        await flush()
        if (!valid()) throw new Error('Vault locked')
        const source = structuredClone(record)
        const selected = await deps.stageEncryptedRecovery(
          root,
          source,
          target,
          valid,
        )
        // Preserve any input already queued before the editor became read-only.
        await flushLatest()
        if (valid()) options.onRecover(selected)
      } finally {
        recovering = false
        if (valid()) options.onRecoveryPending(false)
      }
    },
    async discardRefused() {
      if (
        !record?.refusal ||
        !valid() ||
        pendingSave ||
        retainedId ||
        inspectingRetained ||
        recovering ||
        readOnly ||
        durable < 0
      )
        throw new Error('Discard unavailable')
      recovering = true
      options.onRecoveryPending(true)
      try {
        await flush()
        if (!valid()) throw new Error('Vault locked')
        // Never delete input typed while that flush was running.
        if (record.route.generation > Math.max(durable, derived))
          throw new Error('Discard failed')
        const deleted = await deps.clearEncryptedRecovery(
          ownerId,
          record.route.recordId,
          durable,
        )
        if (!deleted) throw new Error('Discard failed')
        record = null
        durable = -1
        derived = -1
        persistedFlight = null
        deps.dispatchNotesChanged()
        if (valid()) options.onDiscarded()
      } finally {
        recovering = false
        if (valid()) options.onRecoveryPending(false)
      }
    },
    keepMine: () => resolve(true),
    useRemote: () => resolve(false),
    async resumeAfterSignIn() {
      if (
        !record ||
        (!record.authenticationRequired && !accountChanged) ||
        !valid() ||
        resuming ||
        pendingSave ||
        retainedId
      )
        return
      resuming = true
      const hadAuthRequired = Boolean(record.authenticationRequired)
      const wasAccountChanged = accountChanged
      let clearingAuth = false
      let flushedAuthClear = false
      try {
        const response = await deps.fetchImpl('/api/auth/session', {
          cache: 'no-store',
          credentials: 'same-origin',
          signal: AbortSignal.timeout(ENCRYPTED_TIMEOUT_MS),
        })
        // `null` when signed out.
        const session = await response.json()
        if (
          !valid() ||
          !response.ok ||
          !session ||
          session.error ||
          session.user?.id !== ownerId
        )
          return
        inspectingRetained = false
        if (hadAuthRequired) {
          clearingAuth = true
          delete record.authenticationRequired
          record.route.generation++
          await flush()
          clearingAuth = false
          flushedAuthClear = true
        }
        accountChanged = false
        if (wasAccountChanged && !record.flight && record.route.noteId)
          reconcile()
        else if (record.flight || hasPendingEncryptedEdits(record)) await save()
        else report(localStatus())
      } catch {
        if (!flushedAuthClear && record) {
          accountChanged = wasAccountChanged
          if (hadAuthRequired) record.authenticationRequired = true
        }
        report(
          clearingAuth
            ? 'error'
            : accountChanged
              ? 'account_changed'
              : 'unauthenticated',
        )
      } finally {
        resuming = false
      }
    },
  }
}

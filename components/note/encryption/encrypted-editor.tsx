'use client'

import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from 'react'
import {useTranslations} from 'next-intl'
import {IconArrowLeft, IconLock, IconMaximize} from '@tabler/icons-react'
import {cn} from 'cn'
import {useNoteEditor} from '../note-editor'
import NoteWriting from '../note-writing'
import {NOTE_TITLE_MAX_LENGTH, type NoteTheme} from '~/db/schema/notes'
import Button, {buttonClass} from '~/components/ui/button'
import {Link, usePathname, useRouter} from '~/i18n/navigation'
import {
  createEncryptedEditorSession,
  type EncryptedEditorSession,
  type WorkingCopy,
} from '~/lib/notes/encryption/editor-session'
import {currentVaultEpoch, getVaultRoot} from '~/lib/notes/encryption/runtime'
import RefusedRecovery from './refused-recovery'
import EncryptedConflict from './encrypted-conflict'
import EncryptedEditorStatusBar, {
  EncryptedEditorErrorAlert,
  type PersistenceStatus,
} from './encrypted-save-status'

export type {WorkingCopy}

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
  onLock,
  workingCopyRef,
  savedNoteRef,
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
  onLock?: () => void
  /** Outlives this editor, which a lock unmounts. */
  workingCopyRef?: RefObject<WorkingCopy | null>
  /** The id of a note the server is known to hold, for the same reason. */
  savedNoteRef?: RefObject<string | null>
}) {
  const t = useTranslations('note.encryptedEditor')
  const tNote = useTranslations('note')
  const tVault = useTranslations('note.vault')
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
  const [canDiscardRefused, setCanDiscardRefused] = useState(false)
  const [recoveryPending, setRecoveryPending] = useState(false)
  const [resolutionPending, setResolutionPending] = useState(false)
  const [closePending, setClosePending] = useState(false)
  const [conflict, setConflict] = useState<{
    title: string | null
    content: string | null
  } | null>(null)
  const [conflictChanged, setConflictChanged] = useState(false)
  const [theme, setTheme] = useState<NoteTheme | null>(null)
  const sessionRef = useRef<EncryptedEditorSession | null>(null)
  const onCloseRef = useRef(onClose)
  const routerRef = useRef(router)
  useEffect(() => {
    onCloseRef.current = onClose
    routerRef.current = router
  }, [onClose, router])
  const [field, setField] = useState<'title' | 'body'>('body')
  // Activity keeps a hidden route mounted but deaf to lock events, so drop the
  // decrypted state as it hides. The load effect restores it on re-show.
  useLayoutEffect(
    () => () => {
      setReady(false)
      setStatus('loading')
      setContent({title: null, content: null})
      setConflict(null)
      setConflictChanged(false)
    },
    [],
  )
  const editorReadOnly =
    readOnly || Boolean(conflict) || recoveryPending || closePending
  const body = useNoteEditor({
    initialValue: content.content,
    onChange: (v) => sessionRef.current?.edit('content', v),
    onFocus: () => setField('body'),
    placeholder: tNote('editor.body'),
    ariaLabel: t('body'),
    editorVersion: version,
    pending: !ready,
    readOnly: editorReadOnly,
    theme,
    editorClassName: 'h-full min-h-64',
    spellCheck: false,
  })
  const title = useNoteEditor({
    initialValue: content.title,
    onChange: (v) => sessionRef.current?.edit('title', v),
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
    spellCheck: false,
  })

  useEffect(() => {
    const root = getVaultRoot(ownerId, vaultId)
    if (!root) return
    const session = createEncryptedEditorSession({
      ownerId,
      vaultId,
      noteId,
      root,
      epoch: currentVaultEpoch(),
      creating,
      readOnly,
      recordId,
      creationEnabled,
      workingCopyRef,
      savedNoteRef,
      onDisplay(next) {
        setContent({title: next.title, content: next.content})
        setVersion((v) => v + 1)
        setReady(true)
        setConflict(next.conflict)
        setTheme(next.theme)
      },
      onReport(next) {
        setStatus(next.status)
        setRefused(next.refused)
        setCanDiscardRefused(next.canDiscardRefused)
        setCanManualSave(next.canManualSave)
        setCanMaximize(next.canMaximize)
      },
      onCanManualSave: setCanManualSave,
      onThemeChange,
      onClosePending: setClosePending,
      onRecoveryPending: setRecoveryPending,
      onResolutionPending: setResolutionPending,
      onConflictChanged: setConflictChanged,
      onReconcileRequested() {
        setReady(false)
        setAttempt((value) => value + 1)
      },
      onRecover,
      onDiscarded() {
        if (onCloseRef.current) onCloseRef.current()
        else routerRef.current.replace('/collection/encrypted')
      },
    })
    sessionRef.current = session
    session.start()
    return () => {
      sessionRef.current = null
      session.dispose()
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
    workingCopyRef,
    savedNoteRef,
  ])

  const closeFlow = () => {
    if (closePending || recoveryPending || resolutionPending) return
    void sessionRef.current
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
      'account_changed',
      // No record exists, so a save would silently do nothing.
      'recovery_error',
    ].includes(status)
  // resolve() ignores clicks until the save that found the conflict finishes.
  const resolveDisabled =
    closePending ||
    resolutionPending ||
    refused ||
    status === 'syncing' ||
    status === 'superseded'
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
          !dialog && onLock ? (
            <Button
              variant="ghost"
              iconOnly
              onClick={onLock}
              aria-label={tVault('lock')}
              title={tVault('lock')}
            >
              <IconLock size={18} aria-hidden />
            </Button>
          ) : !dialog ||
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
                void (sessionRef.current?.flush() ?? Promise.resolve())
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
              if (!sessionRef.current) throw new Error('Recovery unavailable')
              await sessionRef.current.recover(target)
            }}
            discard={
              canDiscardRefused
                ? async () => {
                    if (!sessionRef.current)
                      throw new Error('Discard unavailable')
                    await sessionRef.current.discardRefused()
                  }
                : undefined
            }
          />
        </div>
      )}
      {conflict && (
        <EncryptedConflict
          conflict={conflict}
          remoteChanged={conflictChanged}
          disabled={resolveDisabled}
          onKeepMine={() => {
            void sessionRef.current?.keepMine()
          }}
          onUseRemote={() => {
            void sessionRef.current?.useRemote()
          }}
        />
      )}
      {(status === 'error' ||
        status === 'open_error' ||
        status === 'recovery_error') && (
        <EncryptedEditorErrorAlert
          status={status}
          onRetry={() => {
            // A failed open has nothing to retry in place; re-run the load.
            // Clearing `ready` keeps the surfaces pending until it settles, so
            // typing cannot land on a record that does not exist yet.
            if (!ready || status === 'recovery_error') {
              setStatus('loading')
              setReady(false)
              setAttempt((value) => value + 1)
              return
            }
            void sessionRef.current?.retry().catch(() => setStatus('error'))
          }}
        />
      )}
      <EncryptedEditorStatusBar
        status={status}
        ready={ready}
        readOnly={readOnly}
        editorReadOnly={editorReadOnly}
        theme={theme}
        saveDisabled={saveDisabled}
        canManualSave={canManualSave}
        onPickTheme={(value) => sessionRef.current?.setTheme(value)}
        onReload={() => {
          void (sessionRef.current?.flush() ?? Promise.resolve())
            .then(() => window.location.reload())
            .catch(() => setStatus('error'))
        }}
        onReconcile={() => sessionRef.current?.reconcile()}
        onSignIn={(signInHref) => {
          void (sessionRef.current?.flush() ?? Promise.resolve())
            .then(() => router.push(signInHref))
            .catch(() => setStatus('error'))
        }}
        onResume={() => {
          if (status === 'account_changed' && !ready) {
            setStatus('loading')
            setReady(false)
            setAttempt((value) => value + 1)
            return
          }
          void sessionRef.current?.resumeAfterSignIn()
        }}
        onSave={() => {
          void sessionRef.current?.save()
        }}
      />
    </>
  )
}

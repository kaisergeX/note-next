'use client'

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
} from 'react'
import {useTranslations} from 'next-intl'
import {Dialog} from '@kaiverse/k/ui'
import {cn} from 'cn'
import {
  IconArrowLeft,
  IconKey,
  IconLock,
  IconPencilPlus,
  IconSparkles,
} from '@tabler/icons-react'
import Button from '~/components/ui/button'
import LoadingIndicator from '~/components/ui/loading-indicator'
import {VaultAuthenticationRequired} from '~/lib/notes/encryption/passkey'
import {EncryptedAccountChangedError} from '~/lib/notes/encryption/sync'
import {isMobileNoteView} from '~/lib/notes/mobile'
import {useRouter} from '~/i18n/navigation'
import {
  currentVaultEpoch,
  discardBlockedEdits,
  lockVault,
  retainVaultLifecycle,
  useBlockedEdits,
  useLockState,
  useVaultUnlocked,
} from '~/lib/notes/encryption/runtime'
import type {NoteTheme} from '~/db/schema/notes'
import VaultControls, {type VaultControlsHandle} from './vault-controls'
import EncryptedEditor, {type WorkingCopy} from './encrypted-editor'
import EncryptedList, {type Selected} from './encrypted-list'
import {useConfirmedVault} from './use-confirmed-vault'
import {
  VaultBlockedNotice,
  VaultLoadErrorNotice,
  VaultRefreshErrorNotice,
} from './vault-notices'

function focusIsIdle() {
  const active = document.activeElement
  if (
    !active ||
    active === document.body ||
    active === document.documentElement
  )
    return true
  if (!active.isConnected) return true
  const element = active as HTMLElement
  return typeof element.checkVisibility === 'function'
    ? !element.checkVisibility()
    : element.getClientRects().length === 0
}

/**
 * The library Dialog opens itself but never closes on unmount. Cached routes
 * disconnect effects without removing their DOM: the browser drops the dialog
 * from the top layer but keeps its `open` attribute, so the next `showModal()`
 * on the restored element throws "already open as a non-modal dialog". Close
 * in the unmount cleanup so the dialog can become modal again — the same
 * pattern as `note-dialog.tsx`.
 *
 * The dialog itself holds initial focus, not Close: a repeated Space or Enter
 * would otherwise close the note while it loads.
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
    if (dialog) dialog.tabIndex = -1
    return () => {
      dialog?.removeEventListener('beforetoggle', beforeToggle)
      dialog?.close()
    }
  }, [])
  useEffect(() => ref.current?.focus(), [])
  // Loading content that held focus is replaced in this same dialog. Without
  // focus inside it, Escape never reaches its key handler.
  useEffect(() => {
    if (document.activeElement === document.body) ref.current?.focus()
  })
  return (
    <Dialog
      ref={ref}
      {...props}
      className={cn(props.className, 'focus-visible:outline-none')}
    />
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
  const {
    vault,
    passkeysConfigured,
    failed,
    setFailed,
    signedOut,
    setSignedOut,
    accountChanged,
    setAccountChanged,
    refreshFailed,
    setRefreshFailed,
    offline,
    alive,
    refresh,
  } = useConfirmedVault(ownerId)
  const [selected, select] = useState(initial)
  const [editorTheme, setEditorTheme] = useState<NoteTheme | null>(null)
  // Kept here because a lock unmounts the editor. Selection is unchanged, so
  // the next editor must be told which copy holds the user's work.
  const workingCopyRef = useRef<WorkingCopy | null>(null)
  const savedNoteRef = useRef<string | null>(null)
  // Stable identity: the editor's load effect depends on this callback, so a
  // new identity on every render re-opens and re-decrypts the record.
  const selectNote = useCallback((value?: Selected) => {
    workingCopyRef.current = null
    setEditorTheme(null)
    select(value)
  }, [])
  const heading = useRef<HTMLHeadingElement>(null)
  const failedNotice = useRef<HTMLDivElement>(null)
  const blockedNotice = useRef<HTMLDivElement>(null)
  const section = useRef<HTMLElement>(null)
  const editorClose = useRef<() => void>(() => {})
  const vaultControls = useRef<VaultControlsHandle>(null)
  const focusHeading = () =>
    requestAnimationFrame(() => {
      if (!focusIsIdle()) return
      ;(heading.current ?? section.current)?.focus()
    })
  const opener = useRef<HTMLButtonElement | null>(null)
  const unlocked = useVaultUnlocked(ownerId, vault?.id ?? '')
  const state = useLockState(ownerId)
  const blocked = useBlockedEdits(ownerId)
  const [discardArmed, setDiscardArmed] = useState<typeof blocked>(null)
  // Another episode puts other edits at stake, so it must be confirmed again.
  if (discardArmed && discardArmed !== blocked) setDiscardArmed(null)
  const discard = Boolean(blocked) && discardArmed === blocked
  const fullPage = Boolean(initial && !modal)
  useEffect(() => retainVaultLifecycle(ownerId), [ownerId])

  const retryBlocked = () =>
    void lockVault(ownerId, false).then((ok) => {
      if (ok) focusHeading()
      else requestAnimationFrame(() => blockedNotice.current?.focus())
    })
  const discardBlocked = () => {
    if (discard) {
      discardBlockedEdits(ownerId)
      setDiscardArmed(null)
      focusHeading()
    } else setDiscardArmed(blocked)
  }
  const retryLoad = () => {
    void refresh()
      .then(() => focusHeading())
      .catch((error) => {
        setSignedOut(error instanceof VaultAuthenticationRequired)
        setAccountChanged(error instanceof EncryptedAccountChangedError)
        setFailed(true)
        requestAnimationFrame(() => failedNotice.current?.focus())
      })
  }
  const retryRefresh = () => {
    void refresh().catch((error) => {
      if (!alive.current) return
      setSignedOut(error instanceof VaultAuthenticationRequired)
      setAccountChanged(error instanceof EncryptedAccountChangedError)
      setRefreshFailed(true)
    })
  }

  const close = () => {
    if (onClose) {
      workingCopyRef.current = null
      onClose()
      return
    }
    const focus = opener.current
    opener.current = null
    selectNote(undefined)
    requestAnimationFrame(() => {
      if (!focusIsIdle()) return
      const target = focus?.isConnected ? focus : heading.current
      target?.focus()
    })
  }
  const open = (value: Selected, trigger: HTMLButtonElement) => {
    if (!value.creating && !value.recordId && isMobileNoteView()) {
      const focusParam = value.focusOnOpen ? 'focus=1&' : ''
      router.push(`/full/eton/${value.noteId}?${focusParam}from=encrypted`)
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
        workingCopyRef={workingCopyRef}
        savedNoteRef={savedNoteRef}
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
          // The user chose a control; the editor must not take focus from it.
          if (event.key === 'Tab' && vault === undefined)
            select((value) => value && {...value, focusOnOpen: false})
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
            <VaultBlockedNotice
              ref={blockedNotice}
              discard={discard}
              onRetry={retryBlocked}
              onDiscard={discardBlocked}
            />
          ) : failed ? (
            <VaultLoadErrorNotice
              ref={failedNotice}
              signedOut={signedOut}
              accountChanged={accountChanged}
              onRetry={retryLoad}
            />
          ) : vault === undefined ? (
            <LoadingIndicator label={t('loading')} />
          ) : vault ? (
            <>
              {offline && <p role="status">{t('offline')}</p>}
              {(refreshFailed || accountChanged) && (
                <VaultRefreshErrorNotice
                  accountChanged={accountChanged}
                  signedOut={signedOut}
                  onRetry={retryRefresh}
                />
              )}
              <VaultControls
                ownerId={ownerId}
                vault={vault}
                bare
                details={false}
                enrollmentEnabled={enrollmentEnabled && !offline}
                passkeysConfigured={passkeysConfigured}
                onRefresh={refresh}
              />
            </>
          ) : (
            <VaultLoadErrorNotice
              ref={failedNotice}
              signedOut={signedOut}
              accountChanged={accountChanged}
              onRetry={retryLoad}
            />
          )}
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
            {!opened && (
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
            {!opened && creationEnabled && (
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
            {state === 'locking' ? t('locking') : vaultText('unlocked')}
          </p>
        </div>
      )}
      {state === 'blocked' ? (
        <VaultBlockedNotice
          ref={blockedNotice}
          discard={discard}
          onRetry={retryBlocked}
          onDiscard={discardBlocked}
        />
      ) : failed ? (
        <VaultLoadErrorNotice
          ref={failedNotice}
          signedOut={signedOut}
          accountChanged={accountChanged}
          onRetry={retryLoad}
        />
      ) : vault === undefined ? (
        <div className="flex-center flex-1">
          <LoadingIndicator label={t('loading')} />
        </div>
      ) : (
        <>
          {offline && <p role="status">{t('offline')}</p>}
          {(refreshFailed || accountChanged) && (
            <VaultRefreshErrorNotice
              accountChanged={accountChanged}
              signedOut={signedOut}
              onRetry={retryRefresh}
            />
          )}
          {!(fullPage && unlocked) && (
            <VaultControls
              ref={vaultControls}
              ownerId={ownerId}
              vault={vault}
              details={!fullPage}
              enrollmentEnabled={enrollmentEnabled && !offline}
              passkeysConfigured={passkeysConfigured}
              onRefresh={refresh}
              onActivated={() =>
                requestAnimationFrame(() => heading.current?.focus())
              }
            />
          )}
          {vault && unlocked && (!fullPage || !selected) && (
            <EncryptedList
              key={currentVaultEpoch()}
              ownerId={ownerId}
              vaultId={vault.id}
              select={open}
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
                onLock={lock}
                onThemeChange={setEditorTheme}
                onCloseReady={registerEditorClose}
                workingCopyRef={workingCopyRef}
                savedNoteRef={savedNoteRef}
              />
            </section>
          )}
        </>
      )}
    </section>
  )
}

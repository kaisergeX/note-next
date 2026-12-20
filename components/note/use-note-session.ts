'use client'

import {
  createElement,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import {useSession} from 'next-auth/react'
import {useSearchParams} from 'next/navigation'
import type {Note} from '~/db/schema/notes'
import {listDrafts, type RecoveryDraft} from '~/lib/notes/drafts'
import {noteRecoveryGroups} from '~/lib/notes/recovery-copies'
import {useRouter} from '~/i18n/navigation'
import {useTranslations} from 'next-intl'
import Button from '~/components/ui/button'
import NoteVersionPicker from './note-version-picker'
import {
  beginNoteSync,
  getNoteSync,
  getNoteSyncAccount,
  subscribeNoteSyncAccount,
} from '~/lib/notes/session-sync'
import {sameContent} from '~/lib/notes/sync'
import {usePersistStore} from '~/store'
import {noteReturnPath} from '~/lib/notes/navigation'
import {useRecoveryDrafts} from '~/lib/notes/use-recovery-drafts'
import {selectNoteVersion, writeNoteSelection} from './note-version-selection'

export const noteDraftChanged = (
  draft: Partial<Note> | undefined,
  baseline: Partial<Note>,
) => !sameContent(draft ?? {}, baseline)

export function useNoteSession(
  note?: Note,
  active = true,
  recovery?: RecoveryDraft,
) {
  const {data: auth} = useSession()
  // Without a session user, keep editing for the account drafts are still
  // attached to; it is cleared once the server confirms a sign-out.
  const attachedAccount = useSyncExternalStore(
    subscribeNoteSyncAccount,
    getNoteSyncAccount,
    () => undefined,
  )
  const ownerId = auth?.user?.id ?? attachedAccount
  const session = usePersistStore((state) => state.noteSession)
  const current = getNoteSync()
  const key = recovery
    ? current?.record.ownerId === ownerId && current?.record.id === recovery.id
      ? (session?.key ?? `recovery:${recovery.id}`)
      : `recovery:${recovery.id}`
    : note
      ? `${note.authorId}:${note.id}`
      : `new:${ownerId}`
  const router = useRouter()
  const search = useSearchParams()
  const returnPath = noteReturnPath(search.get('from'))
  const versionId = search.get('version')
  const t = useTranslations('note.recovery')
  const [selection, setSelection] = useState<{
    key: string
    records: RecoveryDraft[]
    error?: boolean
  }>()
  const [attempt, setAttempt] = useState(0)
  const [selecting, setSelecting] = useState(false)
  const [mountedKey, setMountedKey] = useState<string>()
  const leaving = useRef<string | undefined>(undefined)
  const documentKey = `${ownerId}:${recovery?.id ?? note?.id ?? 'new'}`
  const matches =
    active && current?.record.ownerId === ownerId && session?.key === key
  const hydrated = Boolean(matches && session?.hydrated)
  if (hydrated && !selecting && mountedKey !== documentKey)
    setMountedKey(documentKey)
  if (!active && mountedKey !== undefined) setMountedKey(undefined)
  const hidden = useRef(false)
  const timesHidden = useRef(0)
  useLayoutEffect(() => {
    hidden.current = false
    const hiddenBefore = timesHidden.current
    // Cached routes disconnect layout effects when hidden. A later visit may
    // resume this view after its outgoing navigation has finished.
    return () => {
      hidden.current = true
      timesHidden.current = hiddenBefore + 1
      leaving.current = undefined
      setMountedKey(undefined)
    }
  }, [])
  useLayoutEffect(() => {
    let alive = true
    if (!active) leaving.current = undefined
    // A successful leave clears the store before asynchronous navigation
    // unmounts this view. Do not resume its outgoing recovery snapshot again.
    if (leaving.current === documentKey) return
    if (active && ownerId && (!note || note.authorId === ownerId)) {
      // Effect reruns resume the mounted session; only explicit version choices
      // may replace it with the supplied recovery snapshot.
      if (
        recovery &&
        getNoteSync()?.record.ownerId === ownerId &&
        usePersistStore.getState().noteSession?.key === key
      )
        return
      if (
        recovery ||
        !note ||
        (getNoteSync()?.record.ownerId === ownerId &&
          usePersistStore.getState().noteSession?.key === key)
      ) {
        beginNoteSync(ownerId, key, note, recovery)
      } else
        void listDrafts(ownerId).then(
          (records) => {
            if (!alive) return
            const groups = noteRecoveryGroups(records, ownerId, note.id)
            const candidates = groups.flatMap((group) => group.copies)
            const selected = versionId
              ? candidates.find(
                  (row) => row.versionId === versionId || row.id === versionId,
                )
              : undefined
            if (versionId)
              beginNoteSync(
                ownerId,
                key,
                note,
                selected,
                !selected,
                Boolean(selected),
              )
            else if (groups.length > 1) setSelection({key, records: candidates})
            else
              beginNoteSync(
                ownerId,
                key,
                note,
                groups[0]?.record,
                !groups.length,
              )
          },
          () => {
            if (alive) setSelection({key, records: [], error: true})
          },
        )
    }
    return () => {
      alive = false
    }
  }, [active, ownerId, key, note, recovery, attempt, documentKey, versionId])
  const live = useRecoveryDrafts(
    selection?.key === key ? (ownerId ?? '') : '',
    true,
  )
  const choices =
    live.loaded && !live.error && ownerId && note
      ? noteRecoveryGroups(live.records, ownerId, note.id).flatMap(
          (group) => group.copies,
        )
      : (selection?.records ?? [])
  const recoveryView =
    selection?.key === key && ownerId && note
      ? selection.error
        ? createElement(
            'div',
            {className: 'bg-paper-raised p-4', role: 'alert'},
            createElement('p', null, t('recoveryFailed')),
            createElement(
              Button,
              {onClick: () => setAttempt((value) => value + 1)},
              t('retry'),
            ),
          )
        : createElement(NoteVersionPicker, {
            note,
            records: choices,
            busy: selecting,
            error: live.error,
            onClose: () => router.replace(returnPath),
            onChoose: (record?: RecoveryDraft) => {
              if (selecting) return
              setSelecting(true)
              void selectNoteVersion(ownerId, key, note, record)
                .then((next) => {
                  if (!next) return
                  writeNoteSelection(next, record)
                  setSelection(undefined)
                })
                .finally(() => setSelecting(false))
            },
          })
      : null
  return {
    recoveryView,
    identity: session?.identity,
    ready: matches && !selecting && (hydrated || mountedKey === documentKey),
    pending: session?.key === key && Boolean(session.operation),
    error: session?.key === key ? session.error : undefined,
    /** `left` tells the caller that Back left this view while it was saving. */
    saveAndLeave: (onSuccess: (left: boolean) => void | Promise<void>) => {
      const visit = timesHidden.current
      return getNoteSync()?.leave('save', () => {
        const left = timesHidden.current !== visit
        // Back left while saving and the note has been opened again since.
        // That visit did not ask to close.
        if (left && !hidden.current) return false
        // Marking a hidden view would leave its next visit blank.
        if (!hidden.current) leaving.current = documentKey
        return onSuccess(left)
      })
    },
    trashAndLeave: (onSuccess: () => void | Promise<void>) =>
      getNoteSync()?.leave('trash', () => {
        leaving.current = documentKey
        return onSuccess()
      }),
  }
}

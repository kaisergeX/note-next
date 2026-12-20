'use client'

import {useTranslations} from 'next-intl'
import {useRouter} from '~/i18n/navigation'
import {
  startTransition,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import NoteDialog from '~/components/note/note-dialog'
import {holdLinkClicks} from '~/lib/notes/hold-link-clicks'
import {useNoteSession} from '~/components/note/use-note-session'
import type {Note} from '~/db/schema/notes'
import {sleep} from '~/util'
import {isMobileNoteView} from '~/lib/notes/mobile'
import {useSearchParams} from 'next/navigation'
import {noteReturnPath, withBrowserWorkReturn} from '~/lib/notes/navigation'

// A leaving navigation that never unmounts this route would keep swallowing
// every link on the page, so the hold is bounded.
const HOLD_FALLBACK_MS = 3000

export default function NoteDetailModal({noteData}: {noteData: Note}) {
  const t = useTranslations('note')
  const router = useRouter()
  const search = useSearchParams()
  const source = search.get('from')
  const version = search.get('version')
  const fromBrowserWork = source === 'browser-work'
  const [open, setOpen] = useState(false)
  const session = useNoteSession(noteData)
  const shown = useRef(false)
  const releaseClicks = useRef<() => void>(undefined)
  const holdFallback = useRef<ReturnType<typeof setTimeout>>(undefined)
  useLayoutEffect(() => {
    shown.current = true
    // Runs once the navigation that leaves this route commits.
    return () => {
      shown.current = false
      clearTimeout(holdFallback.current)
      releaseClicks.current?.()
      releaseClicks.current = undefined
    }
  }, [])
  useEffect(() => {
    if (isMobileNoteView()) {
      router.replace(
        withBrowserWorkReturn(
          `/full/eton/${noteData.id}${version ? `?version=${encodeURIComponent(version)}` : ''}`,
          fromBrowserWork,
        ),
      )
      return
    }
    startTransition(() => setOpen(true))
  }, [noteData.id, router, fromBrowserWork, version])
  const close = async () => {
    // Browser Back may already have left; going back again would overshoot. A
    // close already waiting to leave also holds the clicks.
    if (!shown.current || releaseClicks.current) return
    setOpen(false)
    // The closed dialog no longer covers the collection, so its cards take
    // clicks while this route is still the current one.
    releaseClicks.current = holdLinkClicks()
    await sleep(200)
    if (!shown.current) return
    if (fromBrowserWork) router.replace(noteReturnPath(source))
    // This intercepted route only mounts after in-app navigation. Going back
    // restores the collection beneath the modal, including its scroll position.
    else router.back()
    // Unmounting releases the hold. When the navigation never commits, this
    // bound releases it instead, so links and Close keep working.
    holdFallback.current = setTimeout(() => {
      holdFallback.current = undefined
      releaseClicks.current?.()
      releaseClicks.current = undefined
    }, HOLD_FALLBACK_MS)
  }
  if (!session.ready) return session.recoveryView
  return (
    <NoteDialog
      open={open}
      loading={session.pending}
      error={
        session.error
          ? t(
              session.error === 'trash'
                ? 'trash.moveFailed'
                : 'status.saveFailed',
            )
          : undefined
      }
      onClose={() => void session.saveAndLeave(close)}
      onMoveToTrash={() =>
        void session.trashAndLeave(() => {
          setOpen(false)
          router.replace(noteReturnPath(source))
        })
      }
    />
  )
}

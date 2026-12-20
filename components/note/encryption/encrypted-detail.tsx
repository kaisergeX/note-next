'use client'

import {useSearchParams} from 'next/navigation'
import {useLayoutEffect, useRef, useState} from 'react'
import {useRouter} from '~/i18n/navigation'
import {noteReturnPath} from '~/lib/notes/navigation'
import EncryptedWorkspace from './encrypted-workspace'

export default function EncryptedDetail({
  ownerId,
  noteId,
  modal = false,
  readOnly = false,
  creationEnabled = false,
  onClose,
}: {
  ownerId: string
  noteId: string
  modal?: boolean
  readOnly?: boolean
  creationEnabled?: boolean
  onClose?: () => void
}) {
  const router = useRouter()
  const search = useSearchParams()
  // Keyboard opens from the collection hand off focus through the ?focus
  // parameter, because the mobile route switch cannot carry component state.
  const focusOnOpen = search.get('focus') === '1'
  // A cached intercepted route keeps its state while hidden, and each visit must
  // follow how it was opened. The count alone is not enough: a hidden route
  // renders its next workspace before the new URL arrives.
  const [visit, setVisit] = useState(0)
  // The dialog stays up until Back commits, so a second press must not go back
  // a second time.
  const wentBack = useRef(false)
  useLayoutEffect(() => {
    wentBack.current = false
    return () => setVisit((value) => value + 1)
  }, [])
  const close =
    onClose ??
    (modal
      ? () => {
          if (wentBack.current) return
          wentBack.current = true
          router.back()
        }
      : () => router.replace(noteReturnPath(search.get('from'))))
  return (
    <EncryptedWorkspace
      key={modal ? `${visit}:${focusOnOpen}` : 0}
      ownerId={ownerId}
      initial={{noteId, readOnly, focusOnOpen}}
      creationEnabled={creationEnabled}
      onClose={close}
      modal={modal}
    />
  )
}

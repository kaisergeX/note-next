'use client'

import {useSearchParams} from 'next/navigation'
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
  const close =
    onClose ??
    (modal
      ? () => router.back()
      : () => router.replace(noteReturnPath(search.get('from'))))
  return (
    <EncryptedWorkspace
      ownerId={ownerId}
      initial={{noteId, readOnly, focusOnOpen}}
      creationEnabled={creationEnabled}
      onClose={close}
      modal={modal}
    />
  )
}

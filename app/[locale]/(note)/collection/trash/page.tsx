import TrashList from '~/components/note/trash/trash-list'
import {noteRepository} from '~/db/helper/notes'
import {noteText} from '~/lib/notes/text'
import {meaningfulContent} from '~/lib/notes/sync'
import {requireAuth} from '~/server-utils'

export default async function TrashPage() {
  const {userInfo} = await requireAuth()
  const notes = await noteRepository.getTrashNotes(userInfo.id)
  const serverNow = await noteRepository.getServerTime()
  return (
    <main className="w-full space-y-4">
      <TrashList
        ownerId={userInfo.id}
        items={notes.map((note) => ({
          id: note.id,
          isEncrypted: note.isEncrypted,
          title: note.isEncrypted ? '' : noteText(note.title),
          excerpt: note.isEncrypted ? '' : noteText(note.content).slice(0, 240),
          isEmpty: !note.isEncrypted && !meaningfulContent(note),
          deadlineToken: note.deadlineToken!,
          theme: note.theme,
        }))}
        serverNow={serverNow}
      />
    </main>
  )
}

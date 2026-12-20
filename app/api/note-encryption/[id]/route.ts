import {revalidateTag} from 'next/cache'
import type {NextRequest} from 'next/server'
import {getNoteMutationCacheKeys} from '~/db/helper'
import {canonicalIdSchema} from '~/lib/notes/encryption/protocol'
import {
  encryptionAuth,
  encryptionReply,
  encryptionRepository,
  encryptedMutation,
  logEncryptionError,
} from '~/lib/notes/encryption/server-http'
type Context = {params: Promise<{id: string}>}
export async function GET(request: NextRequest, context: Context) {
  const access = await encryptionAuth(request)
  if (access.error) return access.error
  const {id} = await context.params
  if (!canonicalIdSchema.safeParse(id).success)
    return encryptionReply({status: 'invalid_input'}, 400)
  try {
    const note = await encryptionRepository.getNote(access.ownerId!, id)
    return encryptionReply(
      note ? {status: 'success', note} : {status: 'unavailable'},
    )
  } catch (error) {
    logEncryptionError('GET /api/note-encryption/[id]', error)
    return encryptionReply({status: 'retryable_error'}, 503)
  }
}
export async function PUT(request: NextRequest, context: Context) {
  const {id} = await context.params
  return encryptedMutation(request, async (owner, input) => {
    if (!canonicalIdSchema.safeParse(id).success)
      return {status: 'invalid_input'}
    const result = await encryptionRepository.write(owner, id, input)
    if (result.status === 'success' && result.note) {
      try {
        for (const tag of getNoteMutationCacheKeys(owner, result.note.id))
          revalidateTag(tag, 'max')
      } catch {
        /* A cache failure cannot undo a committed save. */
      }
    }
    return result
  })
}

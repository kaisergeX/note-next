import 'server-only'
import {cache} from 'react'
import {NextResponse, type NextRequest} from 'next/server'
import {auth} from '~/auth'
import {db} from '~/db'
import {createNoteEncryptionRepository} from '~/db/repositories/note-encryption'
import {
  handleEncryptedMutation,
  hasValidOrigin,
  logEncryptionError,
} from './mutation-http'
export {hasValidOrigin, logEncryptionError}
export const encryptionRepository = createNoteEncryptionRepository(db)
export const isEncryptionVisible = cache(async (ownerId: string) => {
  return (
    process.env.NOTE_ENCRYPTION_ENROLLMENT_ENABLED === 'true' ||
    (await encryptionRepository.hasVault(ownerId))
  )
})
export const encryptionReply = (value: unknown, status = 200) =>
  NextResponse.json(value, {
    status,
    headers: {'Cache-Control': 'private, no-store'},
  })
export async function encryptionAuth(request: NextRequest, mutate = false) {
  if (mutate && !hasValidOrigin(request))
    return {error: encryptionReply({status: 'invalid_input'}, 403)}
  const session = await auth()
  if (!session?.user?.id || session.error)
    return {error: encryptionReply({status: 'unauthenticated'}, 401)}
  if (mutate && request.headers.get('x-note-encryption-protocol') !== '1')
    return {error: encryptionReply({status: 'reload_required'}, 426)}
  return {ownerId: session.user.id}
}
export function encryptedMutation(
  request: NextRequest,
  run: (ownerId: string, input: unknown) => Promise<unknown>,
  limit?: number,
  route = `${request.method} ${request.nextUrl.pathname}`,
) {
  return handleEncryptedMutation(
    request,
    route,
    () => encryptionAuth(request, true),
    run,
    encryptionReply,
    limit,
  )
}

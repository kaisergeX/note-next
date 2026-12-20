import 'server-only'
import {cache} from 'react'
import {NextResponse, type NextRequest} from 'next/server'
import {auth} from '~/auth'
import {db} from '~/db'
import {createNoteEncryptionRepository} from '~/db/repositories/note-encryption'
import {
  handleEncryptedMutation,
  hasValidOrigin,
  hasValidSaveOrigin,
  logEncryptionError,
} from './mutation-http'
import {ENCRYPTED_OWNER_HEADER, ENCRYPTED_PROTOCOL_HEADER} from './sync'
export {hasValidOrigin, hasValidSaveOrigin, logEncryptionError}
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
  if (mutate && request.headers.get(ENCRYPTED_PROTOCOL_HEADER) !== '1')
    return {error: encryptionReply({status: 'reload_required'}, 426)}
  // Never trust this header for authorization; the session alone decides ownerId.
  const expectedOwner = request.headers.get(ENCRYPTED_OWNER_HEADER)
  if (expectedOwner !== null && expectedOwner !== session.user.id)
    return {error: encryptionReply({status: 'account_changed'}, 409)}
  return {
    ownerId: session.user.id,
    vaultSetupVerifiedAt: session.vaultSetupVerifiedAt,
  }
}
export function encryptedMutation(
  request: NextRequest,
  run: (
    ownerId: string,
    input: unknown,
    vaultSetupVerifiedAt?: number,
  ) => Promise<unknown>,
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

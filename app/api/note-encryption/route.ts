import type {NextRequest} from 'next/server'
import {
  encryptedHeaderCursor,
  parseEncryptedHeaderCursor,
} from '~/db/repositories/note-encryption'
import {
  encryptionAuth,
  encryptionReply,
  encryptionRepository,
  logEncryptionError,
} from '~/lib/notes/encryption/server-http'
export async function GET(request: NextRequest) {
  const access = await encryptionAuth(request)
  if (access.error) return access.error
  const before = request.nextUrl.searchParams.get('before')
  if (before !== null && !parseEncryptedHeaderCursor(before))
    return encryptionReply({status: 'invalid_input'}, 400)
  try {
    const rows = await encryptionRepository.headers(
      access.ownerId!,
      before,
      request.nextUrl.searchParams.get('trash') === 'true',
    )
    const last = rows[49]
    return encryptionReply({
      status: 'success',
      notes: rows.slice(0, 50),
      nextCursor:
        rows.length > 50 && last
          ? encryptedHeaderCursor(last.createdOrder, last.id)
          : null,
    })
  } catch (error) {
    logEncryptionError('GET /api/note-encryption', error)
    return encryptionReply({status: 'retryable_error'}, 503)
  }
}

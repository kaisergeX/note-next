import type {NextRequest} from 'next/server'
import {
  encryptionAuth,
  encryptionReply,
  encryptionRepository,
  encryptedMutation,
  logEncryptionError,
} from '~/lib/notes/encryption/server-http'
import {canonicalIdSchema} from '~/lib/notes/encryption/protocol'
import {vaultSetupVerificationRemainingMs} from '~/lib/account/policy'
import {configuredPasskeyOrigin} from '~/lib/notes/encryption/server-passkeys'
export async function GET(request: NextRequest) {
  const access = await encryptionAuth(request)
  if (access.error) return access.error
  const operationId = request.nextUrl.searchParams.get('operationId')
  if (
    [...request.nextUrl.searchParams.keys()].some(
      (key) => key !== 'operationId',
    ) ||
    request.nextUrl.searchParams.getAll('operationId').length > 1 ||
    (operationId !== null && !canonicalIdSchema.safeParse(operationId).success)
  )
    return encryptionReply({status: 'invalid_input'}, 400)
  try {
    if (operationId)
      return encryptionReply(
        await encryptionRepository.getOperation(access.ownerId!, operationId),
      )
    const vault = await encryptionRepository.getVault(access.ownerId!)
    return encryptionReply({
      status: 'success',
      vault,
      passkeysConfigured: configuredPasskeyOrigin() !== null,
      // A duration rather than a time, so the device clock does not matter.
      // Only a hint for the setup screen: POST checks the session itself.
      ...(vault
        ? {}
        : {
            setupVerificationMs: vaultSetupVerificationRemainingMs(
              access.vaultSetupVerifiedAt,
            ),
          }),
    })
  } catch (error) {
    logEncryptionError('GET /api/note-vault', error)
    return encryptionReply({status: 'retryable_error'}, 503)
  }
}
export const POST = (request: NextRequest) =>
  encryptedMutation(
    request,
    (owner, input, verifiedAt) =>
      encryptionRepository.setup(owner, input, verifiedAt),
    16384,
  )
export const PATCH = (request: NextRequest) =>
  encryptedMutation(
    request,
    (owner, input) => encryptionRepository.replacePrimary(owner, input),
    16384,
  )

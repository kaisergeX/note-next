import type {NextRequest} from 'next/server'
import {encryptedMutation} from '~/lib/notes/encryption/server-http'
import {passkeyCeremony} from '~/lib/notes/encryption/server-passkeys'
export const POST = (request: NextRequest) =>
  encryptedMutation(
    request,
    (owner, input, vaultSetupVerifiedAt) =>
      passkeyCeremony(
        owner,
        request.headers.get('origin') ?? '',
        input,
        undefined,
        vaultSetupVerifiedAt,
      ),
    100000,
  )

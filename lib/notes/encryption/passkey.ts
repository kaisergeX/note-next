import {decodeBase64url, encodeBase64url, type VaultWrapper} from './protocol'
import {
  ENCRYPTED_OWNER_HEADER,
  ENCRYPTED_PROTOCOL_HEADER,
  ENCRYPTED_TIMEOUT_MS,
  EncryptedAccountChangedError,
} from './sync'
import type {VaultTask} from './runtime'
type OptionsJSON = Record<string, unknown>
type PasskeyBinding = NonNullable<VaultWrapper['passkeyBinding']>
// A passkey the server has confirmed, but that nothing uses yet.
export type UnusedPasskey = {
  current: {vaultId: string; binding: PasskeyBinding} | null
}
export class VaultVerificationRequired extends Error {}
export class VaultAuthenticationRequired extends Error {}
// The server no longer has the passkey, so no prompt can bring it back.
export class PasskeyUnavailable extends Error {}
async function ceremony(body: unknown, task: VaultTask) {
  const response = await fetch('/api/note-vault/passkey', {
    method: 'POST',
    cache: 'no-store',
    signal: AbortSignal.any([
      task.signal,
      AbortSignal.timeout(ENCRYPTED_TIMEOUT_MS),
    ]),
    headers: {
      'Content-Type': 'application/json',
      [ENCRYPTED_PROTOCOL_HEADER]: '1',
      [ENCRYPTED_OWNER_HEADER]: task.ownerId,
    },
    body: JSON.stringify(body),
  })
  if (response.status === 401) throw new VaultAuthenticationRequired()
  if (response.status === 409) throw new EncryptedAccountChangedError()
  const data = (await response.json()) as {
    status: string
    ceremonyId: string
    options: OptionsJSON
    credentialId?: string
  }
  if (data.status === 'unauthenticated') throw new VaultAuthenticationRequired()
  if (data.status === 'account_changed')
    throw new EncryptedAccountChangedError()
  if (data.status === 'verification_required')
    throw new VaultVerificationRequired()
  if (data.status === 'passkey_unavailable') throw new PasskeyUnavailable()
  if (data.status !== 'success') throw new Error('Passkey ceremony failed')
  return data
}
function descriptors(input: unknown) {
  return (
    input as
      | {
          id: string
          type: 'public-key'
          transports?: AuthenticatorTransport[]
        }[]
      | undefined
  )?.map((value) => ({...value, id: decodeBase64url(value.id)}))
}
function prf(credential: PublicKeyCredential) {
  const result =
    credential.getClientExtensionResults() as AuthenticationExtensionsClientOutputs & {
      prf?: {results?: {first?: ArrayBuffer}}
    }
  const first = result.prf?.results?.first
  if (!first || first.byteLength !== 32) throw new Error('PRF unavailable')
  return new Uint8Array(first)
}
const encoded = (value: ArrayBuffer) => encodeBase64url(new Uint8Array(value))
export async function assertPasskey(
  vaultId: string,
  binding: PasskeyBinding,
  task: VaultTask,
) {
  const [rpId, credentialId, input] = binding
  const data = await ceremony(
    {operation: 'assertion-options', vaultId, credentialId},
    task,
  )
  if (data.options.rpId !== rpId) throw new Error('Relying party mismatch')
  const rawAllowCredentials = data.options.allowCredentials as
    | {
        id: string
        type?: 'public-key'
        transports?: AuthenticatorTransport[]
      }[]
    | undefined
  const matched = rawAllowCredentials?.find((item) => item.id === credentialId)
  const publicKey = {
    ...data.options,
    challenge: decodeBase64url(data.options.challenge as string),
    rpId,
    userVerification: 'required',
    allowCredentials: [
      {
        id: decodeBase64url(credentialId),
        type: 'public-key',
        ...(matched?.transports?.length
          ? {transports: matched.transports}
          : {}),
      },
    ],
    extensions: {prf: {eval: {first: decodeBase64url(input)}}},
  } as PublicKeyCredentialRequestOptions
  const {credential, output} = await task.prompt(
    async () => {
      const credential = (await navigator.credentials.get({
        publicKey,
        signal: task.signal,
      })) as PublicKeyCredential | null
      if (!credential || encoded(credential.rawId) !== credentialId)
        throw new Error('Credential mismatch')
      return {credential, output: prf(credential)}
    },
    ({output}) => output.fill(0),
  )
  try {
    const response = credential.response as AuthenticatorAssertionResponse
    await ceremony(
      {
        operation: 'assertion-verify',
        ceremonyId: data.ceremonyId,
        response: {
          id: credential.id,
          rawId: encoded(credential.rawId),
          type: 'public-key',
          authenticatorAttachment:
            credential.authenticatorAttachment ?? undefined,
          clientExtensionResults: {},
          response: {
            clientDataJSON: encoded(response.clientDataJSON),
            authenticatorData: encoded(response.authenticatorData),
            signature: encoded(response.signature),
            userHandle: response.userHandle
              ? encoded(response.userHandle)
              : undefined,
          },
        },
      },
      task,
    )
    return output
  } catch (error) {
    output.fill(0)
    throw error
  }
}
export async function enrollPasskey(
  vaultId: string,
  task: VaultTask,
  unused?: UnusedPasskey,
) {
  // Offered once, so a passkey removed since then cannot block the next try.
  const kept = unused?.current?.vaultId === vaultId ? unused.current : null
  if (unused) unused.current = null
  const binding = kept ? kept.binding : await registerPasskey(vaultId, task)
  if (unused && !kept) unused.current = {vaultId, binding}
  // A separate assertion must actually return PRF output before setup can proceed.
  const output = await assertPasskey(vaultId, binding, task)
  if (unused) unused.current = null
  return {binding, output}
}
async function registerPasskey(
  vaultId: string,
  task: VaultTask,
): Promise<PasskeyBinding> {
  if (!window.PublicKeyCredential) throw new Error('Passkeys unavailable')
  const input = crypto.getRandomValues(new Uint8Array(32))
  const data = await ceremony({operation: 'register-options', vaultId}, task)
  const user = data.options.user as {
    id: string
    name: string
    displayName: string
  }
  const rp = data.options.rp as PublicKeyCredentialRpEntity
  if (!rp.id) throw new Error('Missing relying party')
  const publicKey = {
    ...data.options,
    rp,
    pubKeyCredParams: data.options
      .pubKeyCredParams as PublicKeyCredentialParameters[],
    challenge: decodeBase64url(data.options.challenge as string),
    user: {...user, id: decodeBase64url(user.id)},
    excludeCredentials: descriptors(data.options.excludeCredentials),
    authenticatorSelection: {
      ...(data.options.authenticatorSelection as object),
      userVerification: 'required',
    },
    extensions: {prf: {eval: {first: input}}},
  } as PublicKeyCredentialCreationOptions
  const credential = await task.prompt(
    async () =>
      (await navigator.credentials.create({
        publicKey,
        signal: task.signal,
      })) as PublicKeyCredential | null,
  )
  if (!credential) throw new Error('Enrollment cancelled')
  const response = credential.response as AuthenticatorAttestationResponse
  await ceremony(
    {
      operation: 'register-verify',
      ceremonyId: data.ceremonyId,
      response: {
        id: credential.id,
        rawId: encoded(credential.rawId),
        type: 'public-key',
        authenticatorAttachment:
          credential.authenticatorAttachment ?? undefined,
        clientExtensionResults: {},
        response: {
          clientDataJSON: encoded(response.clientDataJSON),
          attestationObject: encoded(response.attestationObject),
          transports: response.getTransports?.() ?? [],
        },
      },
    },
    task,
  )
  return [rp.id, encoded(credential.rawId), encodeBase64url(input)]
}

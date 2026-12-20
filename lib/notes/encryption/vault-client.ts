import {z} from 'zod'
import {authorizationSchema, type SignedReplacement} from './authorization'
import type {VaultCandidate} from './candidate'
import {VaultAuthenticationRequired} from './passkey'
import {canonicalIdSchema, vaultWrapperSchema} from './protocol'
import type {ConfirmedVault, VaultTask} from './runtime'
import {
  ENCRYPTED_OWNER_HEADER,
  ENCRYPTED_PROTOCOL_HEADER,
  ENCRYPTED_TIMEOUT_MS,
  EncryptedAccountChangedError,
} from './sync'

export {ENCRYPTED_PROTOCOL_HEADER}

export const receiptSchema = z.strictObject({
  operationId: canonicalIdSchema,
  intentDigest: z.string(),
  appliedRevision: canonicalIdSchema,
})

export function encryptedFetch(
  ownerId: string,
  url: string,
  init?: RequestInit & {signal?: AbortSignal},
) {
  const headers = new Headers(init?.headers)
  headers.set(ENCRYPTED_OWNER_HEADER, ownerId)
  const timeout = AbortSignal.timeout(ENCRYPTED_TIMEOUT_MS)
  const signal = init?.signal
    ? AbortSignal.any([init.signal, timeout])
    : timeout
  return fetch(url, {
    ...init,
    headers,
    cache: 'no-store',
    signal,
  })
}

export async function fetchVaultStatus(ownerId: string): Promise<{
  setupVerificationMs?: unknown
  passkeysConfigured?: unknown
}> {
  const response = await encryptedFetch(ownerId, '/api/note-vault')
  if (response.status === 401) throw new VaultAuthenticationRequired()
  if (response.status === 409) throw new EncryptedAccountChangedError()
  if (!response.ok) throw new Error('Vault status unavailable')
  return (await response.json()) as {
    setupVerificationMs?: unknown
    passkeysConfigured?: unknown
  }
}

export async function submitVaultSetup(
  ownerId: string,
  body: unknown,
): Promise<{status: string; vault?: ConfirmedVault}> {
  const response = await encryptedFetch(ownerId, '/api/note-vault', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      [ENCRYPTED_PROTOCOL_HEADER]: '1',
    },
    body: JSON.stringify(body),
  })
  if (response.status === 401) return {status: 'unauthenticated'}
  if (response.status === 409) return {status: 'account_changed'}
  return (await response.json()) as {
    status: string
    vault?: ConfirmedVault
  }
}

export async function fetchVaultOperation(
  ownerId: string,
  operationId: string,
): Promise<{
  status: string
  vault: ConfirmedVault | null
  receipt: unknown
}> {
  const response = await encryptedFetch(
    ownerId,
    '/api/note-vault?operationId=' + encodeURIComponent(operationId),
  )
  if (response.status === 401) throw new VaultAuthenticationRequired()
  if (response.status === 409) throw new EncryptedAccountChangedError()
  if (!response.ok) throw new Error('Vault operation status unavailable')
  return (await response.json()) as {
    status: string
    vault: ConfirmedVault | null
    receipt: unknown
  }
}

export async function patchVaultReplacement(
  ownerId: string,
  request: SignedReplacement,
): Promise<string | undefined> {
  const response = await encryptedFetch(ownerId, '/api/note-vault', {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      [ENCRYPTED_PROTOCOL_HEADER]: '1',
    },
    body: JSON.stringify(request),
  })
  const status = (await response.json().catch(() => null))?.status as
    string | undefined
  if (response.status === 401 || status === 'unauthenticated')
    throw new VaultAuthenticationRequired()
  if (response.status === 409 || status === 'account_changed')
    throw new EncryptedAccountChangedError()
  return status
}

export function inspectSetup(
  ownerId: string,
  current: ConfirmedVault,
  candidate: VaultCandidate,
): 'exact' | 'rotated' | 'competing' {
  const vaultId = canonicalIdSchema.parse(current.id)
  const setupId = canonicalIdSchema.parse(current.setupId)
  const primary = vaultWrapperSchema.parse(current.primaryWrapper)
  const recovery = vaultWrapperSchema.parse(current.recoveryWrapper)
  if (
    current.ownerId !== ownerId ||
    primary.ownerId !== ownerId ||
    recovery.ownerId !== ownerId ||
    primary.vaultId !== vaultId ||
    recovery.vaultId !== vaultId ||
    primary.purpose === 'recovery' ||
    recovery.purpose !== 'recovery'
  )
    throw new Error('Invalid setup status')
  const authorizationVersion = current.authorizationVersion ?? 0
  if (
    authorizationVersion !== 1 &&
    (authorizationVersion !== 0 || current.authorization != null)
  )
    throw new Error('Invalid vault authorization')
  const installedAuthorization =
    authorizationVersion === 1
      ? authorizationSchema.parse(current.authorization)
      : null
  const savedAuthorization = candidate.authorization
    ? authorizationSchema.parse(candidate.authorization)
    : null
  if (vaultId !== candidate.vaultId && setupId !== candidate.setupId)
    return 'competing'
  if (
    vaultId !== candidate.vaultId ||
    setupId !== candidate.setupId ||
    JSON.stringify(recovery) !==
      JSON.stringify(vaultWrapperSchema.parse(candidate.recoveryWrapper)) ||
    JSON.stringify(installedAuthorization) !==
      JSON.stringify(savedAuthorization)
  )
    throw new Error('Unconfirmed setup identity')
  const samePrimary =
    JSON.stringify(primary) ===
    JSON.stringify(vaultWrapperSchema.parse(candidate.primaryWrapper))
  if (samePrimary) return 'exact'
  // A signed replacement accepted after this setup moves lastOperationId and
  // legitimately changes the primary wrapper. Verify the receipt before
  // treating a changed primary as an authorized rotation.
  if (current.lastOperationId === candidate.setupId)
    throw new Error('Unconfirmed setup identity')
  return 'rotated'
}

// Verifies server-side receipt consistency for a rotated primary wrapper
// (operationId, appliedRevision, and primaryWrapper match). Receipts do not
// carry the original ECDSA signature, so a hostile server could forge a
// receipt; any substituted wrapper still fails visibly at unlock.
export async function verifySetupMatch(
  ownerId: string,
  confirmed: ConfirmedVault,
  candidate: VaultCandidate,
  current: VaultTask,
): Promise<boolean> {
  const inspection = inspectSetup(ownerId, confirmed, candidate)
  if (inspection === 'competing') return false
  if (inspection === 'exact') return true
  const operationId = canonicalIdSchema.parse(confirmed.lastOperationId)
  const revision = canonicalIdSchema.parse(confirmed.revision)
  const result = await fetchVaultOperation(ownerId, operationId)
  current.check()
  if (
    result.status !== 'success' ||
    !result.vault ||
    result.vault.ownerId !== ownerId ||
    result.vault.id !== confirmed.id ||
    result.vault.revision !== revision ||
    result.vault.lastOperationId !== operationId ||
    JSON.stringify(vaultWrapperSchema.parse(result.vault.primaryWrapper)) !==
      JSON.stringify(vaultWrapperSchema.parse(confirmed.primaryWrapper))
  )
    throw new Error('Unconfirmed setup identity')
  const receipt = receiptSchema.parse(result.receipt)
  if (
    receipt.operationId !== operationId ||
    receipt.appliedRevision !== revision
  )
    throw new Error('Unconfirmed setup identity')
  return true
}

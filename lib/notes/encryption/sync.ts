import {z} from 'zod'
import {
  canonicalIdSchema,
  encryptedNotePayloadSchema,
  type EncryptedNotePayload,
} from './protocol'
import {trashDraftSchema} from '../validation'

export const ENCRYPTED_TIMEOUT_MS = 15_000
export const ENCRYPTED_OWNER_HEADER = 'x-note-encryption-owner'
export const ENCRYPTED_PROTOCOL_HEADER = 'x-note-encryption-protocol'

export class EncryptedAccountChangedError extends Error {
  constructor() {
    super('Encrypted note account changed')
    this.name = 'EncryptedAccountChangedError'
  }
}

export class EncryptedAuthenticationRequiredError extends Error {
  constructor() {
    super('Encrypted note authentication required')
    this.name = 'EncryptedAuthenticationRequiredError'
  }
}

// A request already stored in the browser may hold the theme the server refuses,
// and its record must still open.
const storedWriteSchema = z
  .strictObject({
    mode: z.literal('encrypted'),
    operation: z.enum(['create', 'save']),
    mutationId: canonicalIdSchema,
    expectedRevision: canonicalIdSchema.nullable(),
    payload: encryptedNotePayloadSchema,
    theme: trashDraftSchema.shape.theme,
  })
  .refine(
    (write) =>
      (write.operation === 'create') === (write.expectedRevision === null),
  )
export const encryptedWriteSchema = storedWriteSchema.refine(
  (write) => write.theme !== 'encrypted',
)
export type EncryptedWrite = z.infer<typeof encryptedWriteSchema>
export const encryptedRemoteSchema = z.object({
  id: canonicalIdSchema,
  authorId: canonicalIdSchema,
  revision: canonicalIdSchema,
  isEncrypted: z.literal(true),
  encryptedPayload: encryptedNotePayloadSchema,
  theme: trashDraftSchema.shape.theme,
  deletedAt: z.string().nullable().optional(),
  pendingDeleteAt: z.string().nullable().optional(),
})
export type EncryptedRemote = z.infer<typeof encryptedRemoteSchema>
export type EncryptedSyncResult =
  | {status: 'success' | 'conflict'; note: EncryptedRemote}
  | {
      status:
        | 'unavailable'
        | 'retryable_error'
        | 'reload_required'
        | 'invalid_input'
        | 'disabled'
        | 'unauthenticated'
        | 'account_changed'
    }

export function prepareEncryptedWrite(
  payload: EncryptedNotePayload,
  revision: string | null,
  theme: EncryptedWrite['theme'],
  mutationId = crypto.randomUUID(),
) {
  return JSON.stringify(
    encryptedWriteSchema.parse({
      mode: 'encrypted',
      operation: revision === null ? 'create' : 'save',
      mutationId,
      expectedRevision: revision,
      payload,
      theme,
    }),
  )
}
export function validateEncryptedFlight(request: string, noteId: string) {
  const write = storedWriteSchema.parse(JSON.parse(request))
  if (write.payload.noteId !== noteId)
    throw new Error('Encrypted flight destination mismatch')
  return write
}
export async function sendEncryptedFlight(
  noteId: string,
  request: string,
  fetcher: typeof fetch = fetch,
  signal?: AbortSignal,
  expectedOwnerId?: string,
): Promise<EncryptedSyncResult> {
  validateEncryptedFlight(request, noteId)
  try {
    const response = await fetcher(
      `/api/note-encryption/${encodeURIComponent(noteId)}`,
      {
        method: 'PUT',
        signal,
        headers: {
          'Content-Type': 'application/json',
          [ENCRYPTED_PROTOCOL_HEADER]: '1',
          ...(expectedOwnerId
            ? {[ENCRYPTED_OWNER_HEADER]: expectedOwnerId}
            : {}),
        },
        body: request,
        cache: 'no-store',
        credentials: 'same-origin',
      },
    )
    if (response.status === 401) return {status: 'unauthenticated'}
    // An Origin/AUTH_URL mismatch or a proxy rejects before reading the body.
    // That is fixable, so it must not become a persisted refusal.
    if (response.status === 403) return {status: 'retryable_error'}
    const result = await response.json()
    if (
      result.status === 'conflict' &&
      result.note &&
      typeof result.note === 'object' &&
      (result.note as {isEncrypted?: unknown}).isEncrypted === false
    )
      return {status: 'invalid_input'}
    if (result.status === 'success' || result.status === 'conflict')
      return {
        status: result.status,
        note: encryptedRemoteSchema.parse(result.note),
      }
    if (
      [
        'unavailable',
        'reload_required',
        'invalid_input',
        'disabled',
        'account_changed',
      ].includes(result.status)
    )
      return {status: result.status}
    return {status: 'retryable_error'}
  } catch {
    return {status: 'retryable_error'}
  }
}
export async function fetchEncryptedNote(
  noteId: string,
  signal?: AbortSignal,
  expectedOwnerId?: string,
): Promise<EncryptedRemote | null> {
  const timeout = AbortSignal.timeout(ENCRYPTED_TIMEOUT_MS)
  const response = await fetch(
    `/api/note-encryption/${encodeURIComponent(noteId)}`,
    {
      cache: 'no-store',
      credentials: 'same-origin',
      headers: expectedOwnerId
        ? {[ENCRYPTED_OWNER_HEADER]: expectedOwnerId}
        : undefined,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    },
  )
  if (response.status === 401) throw new EncryptedAuthenticationRequiredError()
  const result = await response.json()
  if (result.status === 'unauthenticated')
    throw new EncryptedAuthenticationRequiredError()
  if (result.status === 'account_changed')
    throw new EncryptedAccountChangedError()
  if (result.status === 'success')
    return encryptedRemoteSchema.parse(result.note)
  if (result.status === 'unavailable') return null
  throw new Error('Encrypted note read could not be confirmed')
}

import {Dexie, type EntityTable} from 'dexie'
import type {ConfirmedVault} from './runtime'
import {z} from 'zod'
import {
  authorizationSchema,
  signedReplacementSchema,
  type SignedReplacement,
} from './authorization'
import {openRecovery, sealRecoveryBytes} from './crypto'
import {
  canonicalIdSchema,
  vaultWrapperSchema,
  type SealedEnvelope,
} from './protocol'
import {
  RECOVERY_STORED_LIMIT,
  recoveryRouteSchema,
  validateRecoveryPayload,
  prepareRecoveryPayload,
  type RecoveryPayload,
  type RecoveryRoute,
} from './recovery'

export type RecoveryHeader = RecoveryRoute & {
  id: string
  updatedAt: number
  // 'quarantined' is a reserved read-side guard (never written today) so any
  // future quarantined recovery record refuses silent reopen or ordinary export.
  status:
    'local' | 'synced' | 'flight' | 'conflict' | 'retained' | 'quarantined'
  versionId: string
  encodedBytes: number
  refused?: boolean
}
type SealedRecord = {id: string; ownerId: string; envelope: SealedEnvelope}
export function recoveryRouteFromHeader(header: RecoveryHeader): RecoveryRoute {
  return recoveryRouteSchema.parse(
    Object.fromEntries(
      Object.keys(recoveryRouteSchema.shape).map((key) => [
        key,
        header[key as keyof RecoveryRoute],
      ]),
    ),
  )
}
type ModeMarker = {
  id: string
  ownerId: string
  stableNoteId: string
  epoch: number
  mode: 'encrypted'
}
const db = new Dexie('etoN-encrypted-note-recovery') as Dexie & {
  intents: EntityTable<{ownerId: string; request: SignedReplacement}, 'ownerId'>
  headers: EntityTable<RecoveryHeader, 'id'>
  payloads: EntityTable<SealedRecord, 'id'>
  modes: EntityTable<ModeMarker, 'id'>
  vaults: EntityTable<
    {ownerId: string; vaultId: string; revision: string; publicVault: unknown},
    'ownerId'
  >
}
db.version(1).stores({
  headers:
    'id, ownerId, [ownerId+stableNoteId], [ownerId+updatedAt], status, versionId',
  payloads: 'id, ownerId',
  modes: 'id, ownerId',
  vaults: 'ownerId',
})
db.version(2).stores({intents: 'ownerId'})
const markerId = (owner: string, note: string) => `${owner}:${note}`
const RECOVERY_CHANNEL_NAME = 'eton-note-recovery'
function changed() {
  if (typeof window !== 'undefined')
    window.dispatchEvent(new Event('note-recovery-changed'))
  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const channel = new BroadcastChannel(RECOVERY_CHANNEL_NAME)
      channel.postMessage({type: 'changed'})
      channel.close()
    } catch {
      // BroadcastChannel is best-effort; same-tab events still fire.
    }
  }
}
export function subscribeEncryptedRecoveryChanges(callback: () => void) {
  if (typeof BroadcastChannel === 'undefined') return () => {}
  let channel: BroadcastChannel | null = null
  try {
    channel = new BroadcastChannel(RECOVERY_CHANNEL_NAME)
    channel.addEventListener('message', callback)
  } catch {
    return () => {}
  }
  return () => {
    channel?.removeEventListener('message', callback)
    channel?.close()
  }
}
async function locked<T>(
  ownerId: string,
  action: () => Promise<T>,
): Promise<T> {
  if (typeof navigator === 'undefined' || !navigator.locks)
    throw new Error('Encrypted browser storage requires Web Locks')
  return navigator.locks.request(`eton-note-writes:${ownerId}`, action)
}
// Only new encrypted notes are initialized. Conversion is deliberately absent.
export async function initializeEncryptedNote(ownerId: string, noteId: string) {
  return locked(ownerId, () =>
    db.transaction('rw', db.modes, async () => {
      const id = markerId(ownerId, noteId)
      const previous = await db.modes.get(id)
      if (previous) return previous.epoch
      await db.modes.add({
        id,
        ownerId,
        stableNoteId: noteId,
        epoch: 0,
        mode: 'encrypted',
      })
      return 0
    }),
  )
}
export async function clearEncryptedNoteMarker(
  ownerId: string,
  noteId: string,
) {
  await locked(ownerId, () => db.modes.delete(markerId(ownerId, noteId)))
}
export function canCommitCheckpoint(
  previous: RecoveryHeader | undefined,
  next: RecoveryHeader,
  expectedFlight = next.mutationId,
  expectedGeneration?: number,
) {
  if (!previous)
    return expectedGeneration === undefined || expectedGeneration === -1
  return (
    (expectedGeneration === undefined ||
      previous.generation === expectedGeneration) &&
    next.generation > previous.generation &&
    previous.ownerId === next.ownerId &&
    previous.stableNoteId === next.stableNoteId &&
    previous.capturedEpoch === next.capturedEpoch &&
    previous.mutationId === expectedFlight
  )
}
export async function putEncryptedRecovery(
  root: CryptoKey,
  payload: RecoveryPayload,
  metadata: Pick<RecoveryHeader, 'updatedAt' | 'status' | 'versionId'>,
  expectedFlight = payload.route.mutationId,
  expectedGeneration?: number,
  destinationGuard?: {
    sourceRecordId: string
    versions: {id: string; generation: number}[]
  },
) {
  const {record: checked, serialized} = prepareRecoveryPayload(
    payload,
    payload.route,
  )
  const envelope = await sealRecoveryBytes(root, checked.route, serialized)
  const encodedBytes = recoveryEnvelopeBytes(envelope)
  if (encodedBytes > RECOVERY_STORED_LIMIT)
    throw new Error('Recovery record exceeds storage limit')
  const header: RecoveryHeader = {
    ...checked.route,
    ...metadata,
    id: checked.route.recordId,
    encodedBytes,
    ...(checked.refusal ? {refused: true} : {}),
  }
  const committed = await locked(header.ownerId, () =>
    db.transaction('rw', db.headers, db.payloads, db.modes, async () => {
      const marker = await db.modes.get(
        markerId(header.ownerId, header.stableNoteId),
      )
      const source =
        header.sourceNoteId === null
          ? null
          : await db.modes.get(markerId(header.ownerId, header.sourceNoteId))
      if (
        !marker ||
        marker.epoch !== header.capturedEpoch ||
        (header.sourceNoteId !== null &&
          (!source || source.epoch !== header.sourceEpoch))
      )
        return false
      if (destinationGuard) {
        const expected = new Map(
          destinationGuard.versions.map((row) => [row.id, row.generation]),
        )
        let changed = false
        await db.headers
          .where('[ownerId+stableNoteId]')
          .equals([header.ownerId, header.stableNoteId])
          .each((row) => {
            if (
              row.status === 'retained' ||
              row.id === destinationGuard.sourceRecordId
            )
              return
            if (expected.get(row.id) !== row.generation) changed = true
            expected.delete(row.id)
          })
        if (changed || expected.size) return false
      }
      if (
        !canCommitCheckpoint(
          await db.headers.get(header.id),
          header,
          expectedFlight,
          expectedGeneration,
        )
      )
        return false
      await db.payloads.put({id: header.id, ownerId: header.ownerId, envelope})
      await db.headers.put(header)
      return true
    }),
  )
  if (committed) changed()
  return committed
}
export function recoveryEnvelopeBytes(envelope: SealedEnvelope) {
  // Locally sealed fields contain only base64url ASCII. Count the exact JSON
  // representation without serializing and allocating another large string.
  const overhead = JSON.stringify({salt: '', iv: '', ciphertext: ''}).length
  return (
    overhead +
    envelope.salt.length +
    envelope.iv.length +
    envelope.ciphertext.length
  )
}
export async function listEncryptedRecovery(
  ownerId: string,
  offset = 0,
  limit = 50,
) {
  return db.headers
    .where('[ownerId+updatedAt]')
    .between([ownerId, Dexie.minKey], [ownerId, Dexie.maxKey])
    .reverse()
    .offset(Math.max(0, offset))
    .limit(Math.min(50, Math.max(1, limit)))
    .toArray()
}
export async function hasUnsavedEncryptedRecovery(
  ownerId: string,
): Promise<boolean> {
  const count = await db.headers
    .where('ownerId')
    .equals(ownerId)
    .filter((header) => header.status !== 'synced')
    .limit(1)
    .count()
  return count > 0
}
const MAX_UNSAVED_ENCRYPTED_SCAN = 500
export async function listUnsavedEncryptedNoteIds(
  ownerId: string,
): Promise<{ids: string[]; truncated: boolean}> {
  const rows = await db.headers
    .where('ownerId')
    .equals(ownerId)
    .filter((header) => header.status !== 'synced')
    .limit(MAX_UNSAVED_ENCRYPTED_SCAN + 1)
    .toArray()
  const truncated = rows.length > MAX_UNSAVED_ENCRYPTED_SCAN
  const bounded = truncated ? rows.slice(0, MAX_UNSAVED_ENCRYPTED_SCAN) : rows
  return {
    ids: [...new Set(bounded.map((header) => header.stableNoteId))],
    truncated,
  }
}
export async function listEncryptedNoteRecovery(
  ownerId: string,
  noteId: string,
  offset = 0,
) {
  return db.headers
    .where('[ownerId+stableNoteId]')
    .equals([ownerId, noteId])
    .offset(offset)
    .limit(50)
    .toArray()
}
export function isPreferredWorkingRecovery(
  candidate: RecoveryHeader,
  current: RecoveryHeader | undefined,
) {
  if (candidate.status === 'retained') return false
  if (!current) return true
  const candidateUnsynced = candidate.status !== 'synced'
  const currentUnsynced = current.status !== 'synced'
  if (candidateUnsynced !== currentUnsynced) return candidateUnsynced
  return (
    candidate.updatedAt > current.updatedAt ||
    (candidate.updatedAt === current.updatedAt &&
      (candidate.generation > current.generation ||
        (candidate.generation === current.generation &&
          candidate.id > current.id)))
  )
}
export async function findEncryptedWorkingRecovery(
  ownerId: string,
  noteId: string,
) {
  // Walk headers only, retaining one candidate. List-page limits do not apply
  // to locating the working checkpoint, and no historical payload is read.
  // Prefer unsynced records over synced ones so a clean tab cannot shadow
  // pending local edits in another window.
  let latest: RecoveryHeader | undefined
  await db.headers
    .where('[ownerId+stableNoteId]')
    .equals([ownerId, noteId])
    .each((header) => {
      if (isPreferredWorkingRecovery(header, latest)) latest = header
    })
  return latest
}
/** False only when no record is stored under `id`; a failed read rejects. */
export async function hasEncryptedRecovery(id: string) {
  return Boolean(await db.headers.get(id))
}
export async function getEncryptedRecoveryHeader(ownerId: string, id: string) {
  const header = await db.headers.get(id)
  if (!header || header.ownerId !== ownerId || header.id !== header.recordId)
    throw new Error('Recovery unavailable')
  return header
}
export async function openEncryptedRecovery(
  root: CryptoKey,
  ownerId: string,
  id: string,
) {
  const pair = await db.transaction(
    'r',
    db.headers,
    db.payloads,
    db.modes,
    async () => {
      const header = await db.headers.get(id)
      if (
        !header ||
        header.ownerId !== ownerId ||
        header.id !== id ||
        header.recordId !== id
      )
        throw new Error('Recovery unavailable')
      const marker = await db.modes.get(markerId(ownerId, header.stableNoteId))
      if (
        !marker ||
        marker.epoch !== header.capturedEpoch ||
        header.status === 'quarantined'
      )
        throw new Error('Recovery requires reconciliation')
      const record = await db.payloads.get(id)
      if (!record || record.ownerId !== ownerId)
        throw new Error('Recovery unavailable')
      return {header, envelope: record.envelope}
    },
  )
  const route = recoveryRouteFromHeader(pair.header)
  const opened = validateRecoveryPayload(
    await openRecovery(root, route, pair.envelope),
    route,
  )
  await locked(ownerId, async () => {
    const marker = await db.modes.get(
      markerId(ownerId, pair.header.stableNoteId),
    )
    const source =
      pair.header.sourceNoteId === null
        ? null
        : await db.modes.get(markerId(ownerId, pair.header.sourceNoteId))
    if (
      !marker ||
      marker.epoch !== pair.header.capturedEpoch ||
      (pair.header.sourceNoteId !== null &&
        source?.epoch !== pair.header.sourceEpoch)
    )
      throw new Error('Recovery requires reconciliation')
  })
  return opened
}
export async function clearEncryptedRecovery(
  ownerId: string,
  id: string,
  generation: number,
): Promise<boolean> {
  let deleted = false
  await locked(ownerId, () =>
    db.transaction('rw', db.headers, db.payloads, db.modes, async () => {
      const header = await db.headers.get(id)
      if (
        !header ||
        header.ownerId !== ownerId ||
        header.generation !== generation
      )
        return
      const marker = await db.modes.get(markerId(ownerId, header.stableNoteId))
      if (!marker || marker.epoch !== header.capturedEpoch) return
      if (header.sourceNoteId !== null) {
        const source = await db.modes.get(
          markerId(ownerId, header.sourceNoteId),
        )
        if (!source || source.epoch !== header.sourceEpoch) return
      }
      await db.headers.delete(id)
      await db.payloads.delete(id)
      deleted = true
    }),
  )
  if (deleted) changed()
  return deleted
}
// For notes the server has permanently deleted. Only copies it once held in full
// go: unsaved, conflicting, retained and refused work stays for the user.
export async function clearSyncedEncryptedRecovery(
  ownerId: string,
  noteIds: string[],
) {
  let deleted = 0
  await locked(ownerId, () =>
    db.transaction('rw', db.headers, db.payloads, async () => {
      const ids = await db.headers
        .where('[ownerId+stableNoteId]')
        .anyOf(noteIds.map((noteId) => [ownerId, noteId]))
        .filter((header) => header.status === 'synced' && !header.refused)
        .primaryKeys()
      await db.headers.bulkDelete(ids)
      await db.payloads.bulkDelete(ids)
      deleted = ids.length
    }),
  )
  if (deleted) changed()
}
/** sessionStorage key of this tab's unfinished vault setup and replacement. */
export const provisionalVaultKey = (ownerId: string) =>
  `eton-provisional-vault:${ownerId}`
export function clearProvisionalVault(ownerId: string) {
  const key = provisionalVaultKey(ownerId)
  try {
    for (const suffix of ['', ':replacement', ':replacement-draft'])
      sessionStorage.removeItem(key + suffix)
  } catch {
    // Storage that cannot be reached holds nothing this tab can restore.
  }
}

export async function clearEncryptedAccountStorage(ownerId: string) {
  const remove = () =>
    db.transaction(
      'rw',
      db.headers,
      db.payloads,
      db.modes,
      db.vaults,
      db.intents,
      async () => {
        await db.headers.where('ownerId').equals(ownerId).delete()
        await db.payloads.where('ownerId').equals(ownerId).delete()
        await db.modes.where('ownerId').equals(ownerId).delete()
        await db.vaults.delete(ownerId)
        await db.intents.delete(ownerId)
      },
    )
  if (typeof navigator !== 'undefined' && navigator.locks)
    await locked(ownerId, remove)
  else await remove()
  changed()
}
export const cachedVaultSchema = z
  .strictObject({
    id: canonicalIdSchema,
    ownerId: canonicalIdSchema,
    revision: canonicalIdSchema,
    setupId: canonicalIdSchema,
    lastOperationId: canonicalIdSchema,
    authorizationVersion: z.union([z.literal(0), z.literal(1)]).default(0),
    authorization: authorizationSchema
      .nullable()
      .optional()
      .transform((value) => value ?? null),
    primaryWrapper: vaultWrapperSchema,
    recoveryWrapper: vaultWrapperSchema,
  })
  .refine(
    (v) =>
      v.primaryWrapper.ownerId === v.ownerId &&
      v.recoveryWrapper.ownerId === v.ownerId &&
      v.primaryWrapper.vaultId === v.id &&
      v.recoveryWrapper.vaultId === v.id &&
      v.recoveryWrapper.purpose === 'recovery' &&
      v.primaryWrapper.purpose !== 'recovery' &&
      (v.authorizationVersion === 1
        ? v.authorization !== null
        : v.authorization === null),
  )
export function parseConfirmedVault(
  input: unknown,
  expectedOwnerId?: string,
): ConfirmedVault {
  const vault = cachedVaultSchema.parse(input)
  if (expectedOwnerId && vault.ownerId !== expectedOwnerId)
    throw new Error('Invalid vault')
  return vault
}
export async function cacheConfirmedVault(input: ConfirmedVault) {
  const vault = cachedVaultSchema.parse(input)
  await db.vaults.put({
    ownerId: vault.ownerId,
    vaultId: vault.id,
    revision: vault.revision,
    publicVault: vault,
  })
}
// Used when the server reports no vault. Keep the cached copy while encrypted
// records for that owner and vault remain in this browser (for example after
// server data loss), and if storage cannot be checked.
export async function clearUnusedCachedVault(ownerId: string) {
  await db.transaction('rw', db.vaults, db.headers, async () => {
    const entry = await db.vaults.get(ownerId)
    if (!entry) return
    const count = await db.headers
      .where('ownerId')
      .equals(ownerId)
      .filter((header) => header.vaultId === entry.vaultId)
      .limit(1)
      .count()
    if (count === 0) await db.vaults.delete(ownerId)
  })
}
export async function getCachedVault(
  ownerId: string,
): Promise<ConfirmedVault | null> {
  const entry = await db.vaults.get(ownerId)
  if (!entry) return null
  const parsed = cachedVaultSchema.safeParse(entry.publicVault)
  if (!parsed.success || parsed.data.ownerId !== ownerId) {
    await db
      .transaction('rw', db.vaults, async () => {
        const current = await db.vaults.get(ownerId)
        if (!current) return
        const check = cachedVaultSchema.safeParse(current.publicVault)
        if (!check.success || check.data.ownerId !== ownerId)
          await db.vaults.delete(ownerId)
      })
      .catch(() => {})
    return null
  }
  return parsed.data
}

export class ReplacementPendingError extends Error {
  constructor() {
    super('An earlier replacement needs reconciliation')
    this.name = 'ReplacementPendingError'
  }
}

export class CorruptReplacementIntentError extends Error {
  constructor() {
    super('A saved replacement request is unreadable')
    this.name = 'CorruptReplacementIntentError'
  }
}

export async function saveReplacementIntent(
  input: SignedReplacement,
  assertCurrent: () => void,
) {
  const request = signedReplacementSchema.parse(input)
  await locked(request.ownerId, () =>
    db.transaction('rw', db.intents, async () => {
      const previous = await db.intents.get(request.ownerId)
      assertCurrent()
      if (previous) {
        const parsed = signedReplacementSchema.safeParse(previous.request)
        if (!parsed.success || parsed.data.ownerId !== request.ownerId)
          throw new CorruptReplacementIntentError()
        if (JSON.stringify(parsed.data) !== JSON.stringify(request))
          throw new ReplacementPendingError()
      }
      await db.intents.put({ownerId: request.ownerId, request})
    }),
  )
}
export async function getReplacementIntent(ownerId: string) {
  const row = await db.intents.get(ownerId)
  if (!row) return null
  const parsed = signedReplacementSchema.safeParse(row.request)
  if (!parsed.success || parsed.data.ownerId !== ownerId)
    throw new CorruptReplacementIntentError()
  return parsed.data
}
export async function clearCorruptReplacementIntent(ownerId: string) {
  await locked(ownerId, () =>
    db.transaction('rw', db.intents, async () => {
      const row = await db.intents.get(ownerId)
      if (!row) return
      const parsed = signedReplacementSchema.safeParse(row.request)
      if (!parsed.success || parsed.data.ownerId !== ownerId)
        await db.intents.delete(ownerId)
    }),
  )
}
export async function clearReplacementIntent(
  ownerId: string,
  request: SignedReplacement,
) {
  await locked(ownerId, () =>
    db.transaction('rw', db.intents, async () => {
      if (
        JSON.stringify((await db.intents.get(ownerId))?.request) ===
        JSON.stringify(signedReplacementSchema.parse(request))
      )
        await db.intents.delete(ownerId)
    }),
  )
}

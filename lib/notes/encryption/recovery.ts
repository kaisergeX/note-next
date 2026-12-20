import {z} from 'zod'
import {trashDraftSchema} from '../validation'
import {canonicalIdSchema} from './protocol'
import {validateEncryptedFlight} from './sync'

export const RECOVERY_DECODED_LIMIT = 8 * 1024 * 1024
export const RECOVERY_STORED_LIMIT = 12 * 1024 * 1024
// A draft over the sync limit must still checkpoint locally. Each character is
// at least one serialized byte, so the record size check stays the real limit.
const recoveryDraftText = z.string().max(RECOVERY_DECODED_LIMIT).nullable()
export const recoveryRouteSchema = z
  .strictObject({
    ownerId: canonicalIdSchema,
    vaultId: canonicalIdSchema,
    stableNoteId: canonicalIdSchema,
    recordId: canonicalIdSchema,
    generation: z.number().int().nonnegative(),
    capturedEpoch: z.number().int().nonnegative(),
    mode: z.literal('encrypted'),
    noteId: canonicalIdSchema.nullable(),
    creationId: canonicalIdSchema,
    sourceNoteId: canonicalIdSchema.nullable(),
    sourceEpoch: z.number().int().nonnegative().nullable(),
    flightDestination: canonicalIdSchema.nullable(),
    mutationId: canonicalIdSchema.nullable(),
    expectedRevision: canonicalIdSchema.nullable(),
  })
  .refine((r) => r.stableNoteId === (r.noteId ?? r.creationId))
  .refine((r) => (r.sourceNoteId === null) === (r.sourceEpoch === null))
  .refine(
    (r) =>
      r.flightDestination === null || r.flightDestination === r.stableNoteId,
  )
export type RecoveryRoute = z.infer<typeof recoveryRouteSchema>

// Versions are separate records, never a recursively embedded history.
export const recoveryPayloadSchema = z
  .strictObject({
    version: z.literal(1),
    route: recoveryRouteSchema,
    baseline: trashDraftSchema.nullable(),
    // Absent in checkpoints from the editor that aliased baseline and draft.
    baselineVerified: z.literal(true).optional(),
    // Unsent input can exceed the sync limits; upload is refused separately.
    draft: trashDraftSchema.extend({
      title: recoveryDraftText,
      content: recoveryDraftText,
    }),
    conflict: trashDraftSchema.nullable(),
    conflictRevision: canonicalIdSchema.nullable().optional(),
    flight: z
      .strictObject({
        destination: canonicalIdSchema,
        mutationId: canonicalIdSchema,
        expectedRevision: canonicalIdSchema.nullable(),
        // Exact serialized encrypted request, including its immutable envelope.
        request: z.string().max(1_500_000),
      })
      .nullable(),
    resolution: z.literal('mine').nullable(),
    authenticationRequired: z.literal(true).optional(),
    refusal: z
      .enum(['unavailable', 'disabled', 'invalid_input', 'reload_required'])
      .optional(),
  })
  .superRefine((record, ctx) => {
    const flight = record.flight
    if (
      flight &&
      (flight.destination !== record.route.flightDestination ||
        flight.mutationId !== record.route.mutationId ||
        flight.expectedRevision !== record.route.expectedRevision)
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Recovery flight routing mismatch',
      })
    if (
      !flight &&
      (record.route.flightDestination !== null ||
        record.route.mutationId !== null)
    )
      ctx.addIssue({
        code: 'custom',
        message: 'Unexpected recovery flight routing',
      })
  })
export type RecoveryPayload = z.infer<typeof recoveryPayloadSchema>

export function hasPendingEncryptedEdits(record: RecoveryPayload) {
  return Boolean(
    record.flight ||
    !record.baseline ||
    record.draft.title !== record.baseline.title ||
    record.draft.content !== record.baseline.content ||
    record.draft.theme !== record.baseline.theme,
  )
}

export function sameRecoveryRoute(a: RecoveryRoute, b: RecoveryRoute) {
  return (
    Object.keys(recoveryRouteSchema.shape) as (keyof RecoveryRoute)[]
  ).every((key) => a[key] === b[key])
}

export function prepareRecoveryPayload(value: unknown, outer: RecoveryRoute) {
  const record = recoveryPayloadSchema.parse(value)
  if (!sameRecoveryRoute(record.route, recoveryRouteSchema.parse(outer)))
    throw new Error('Recovery routing mismatch')
  if (record.flight) {
    const write = validateEncryptedFlight(
      record.flight.request,
      record.flight.destination,
    )
    if (
      write.mutationId !== record.flight.mutationId ||
      write.expectedRevision !== record.flight.expectedRevision ||
      write.payload.vaultId !== record.route.vaultId
    )
      throw new Error('Recovery flight payload mismatch')
  }
  const serialized = new TextEncoder().encode(JSON.stringify(record))
  if (serialized.byteLength > RECOVERY_DECODED_LIMIT)
    throw new Error('Recovery record exceeds storage limit')
  return {record, serialized}
}

export function validateRecoveryPayload(value: unknown, outer: RecoveryRoute) {
  return prepareRecoveryPayload(value, outer).record
}

type PendingSeal = {
  seal: () => Promise<void>
  done: Promise<void>
  settle: (failure?: {error: unknown}) => void
}

/** A single tab-wide loop: one active seal and one newest pending per note. */
export class RecoverySealQueue {
  private pending = new Map<string, PendingSeal>()
  private running: Promise<void> | null = null
  /**
   * Settles with the seal that covers this call. A newer call for the same note
   * replaces a waiting seal and shares its outcome; other notes' failures do
   * not reject it.
   */
  enqueue(noteId: string, seal: () => Promise<void>) {
    let entry = this.pending.get(noteId)
    if (entry) entry.seal = seal
    else {
      let settle!: PendingSeal['settle']
      const done = new Promise<void>((resolve, reject) => {
        settle = (failure) => (failure ? reject(failure.error) : resolve())
      })
      // A caller may ignore the result, and flush() reports failures too.
      done.catch(() => {})
      entry = {seal, done, settle}
      this.pending.set(noteId, entry)
    }
    if (!this.running) this.start().catch(() => {})
    return entry.done
  }
  private start(): Promise<void> {
    let active = true
    const running = this.run(() => {
      active = false
      this.running = null
    })
    if (active) this.running = running
    return running
  }
  private async run(done: () => void) {
    const failures: unknown[] = []
    try {
      while (this.pending.size) {
        const [id, {seal, settle}] = this.pending.entries().next().value!
        this.pending.delete(id)
        try {
          await seal()
          settle()
        } catch (error) {
          failures.push(error)
          settle({error})
        }
      }
      if (failures.length) throw failures[0]
    } finally {
      done()
    }
  }
  async flush() {
    while (this.running || this.pending.size) {
      await (this.running ?? this.start())
    }
  }
  get queuedNotes() {
    return this.pending.size
  }
}

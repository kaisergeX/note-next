import 'server-only'

import {
  and,
  count,
  desc,
  eq,
  getTableColumns,
  gt,
  isNull,
  inArray,
  min,
  sql,
} from 'drizzle-orm'
import type {PostgresJsDatabase} from 'drizzle-orm/postgres-js'
import {writeSearchDocument} from './note-search'
import {
  NOTE_RETENTION_SECONDS,
  type NoteMutationResult,
  type LifecycleNote,
} from '~/lib/notes/lifecycle'
import {
  createNoteSchema,
  deadlineSchema,
  editNoteSchema,
  noteIdSchema,
  trashDraftSchema,
  syncRequestSchema,
} from '~/lib/notes/validation'
import {notesTable, noteCreationKeysTable, type Note} from '../schema/notes'
import {
  sameContent,
  meaningfulContent,
  type SyncResult,
} from '../../lib/notes/sync'
import type {TrashIdentity} from '../../lib/notes/trash-bulk'
import {
  NOTE_PAGE_SIZE,
  NOTE_PREVIEW_LENGTH,
  notePreview,
  type NoteCursor,
  type NotePage,
} from '../../lib/notes/pages'

type NoteDatabase = Pick<
  PostgresJsDatabase,
  'select' | 'insert' | 'update' | 'delete'
>

// Internal factory, not a Server Action. Callers derive ownerId from auth.
// Connection injection lets tests exercise real queries in a disposable database.
function createNoteQueries(db: NoteDatabase) {
  const projection = {
    ...getTableColumns(notesTable),
    // Ordinary note queries and mutations omit ciphertext; encrypted bodies load
    // exclusively through db/repositories/note-encryption.ts.
    encryptedPayload: sql<null>`null`,
    // Preserve PostgreSQL microseconds; Date alone loses precision.
    deadlineToken: sql<
      string | null
    >`to_char(${notesTable.pendingDeleteAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  }
  const owned = (ownerId: string, noteId?: string) =>
    and(
      eq(notesTable.authorId, ownerId),
      noteId ? eq(notesTable.id, noteId) : undefined,
    )
  const active = isNull(notesTable.pendingDeleteAt)
  const recoverable = gt(notesTable.pendingDeleteAt, sql`now()`)
  const validOwner = (ownerId: string) =>
    noteIdSchema.safeParse(ownerId).success
  const valid = (ownerId: string, noteId: string) =>
    validOwner(ownerId) && noteIdSchema.safeParse(noteId).success
  const result = (rows: LifecycleNote[]): NoteMutationResult =>
    rows[0] ? {status: 'success', note: rows[0]} : {status: 'unavailable'}

  async function getNote(ownerId: string, noteId: string) {
    if (!valid(ownerId, noteId)) return null
    const rows = await db
      .select(projection)
      .from(notesTable)
      .where(and(owned(ownerId, noteId), active))
      .limit(1)
    return rows[0] ?? null
  }
  async function getListNote(ownerId: string) {
    if (!validOwner(ownerId)) return []
    return db
      .select(projection)
      .from(notesTable)
      .where(and(owned(ownerId), active))
      .orderBy(desc(notesTable.createdAt), desc(notesTable.id))
  }
  const previewProjection = {
    id: notesTable.id,
    authorId: notesTable.authorId,
    title: notesTable.title,
    content: sql<
      string | null
    >`case when ${notesTable.isEncrypted} then null else left(${notesTable.content}, ${NOTE_PREVIEW_LENGTH}) end`,
    isEncrypted: notesTable.isEncrypted,
    revision: notesTable.revision,
    theme: notesTable.theme,
    createdAt: notesTable.createdAt,
    // Retain microseconds for both page boundaries and client-side ordering.
    createdOrder: sql<string>`to_char(${notesTable.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    updatedAt: notesTable.updatedAt,
    pendingDeleteAt: notesTable.pendingDeleteAt,
  }
  async function getNotePage(
    ownerId: string,
    cursor: NoteCursor | null = null,
  ): Promise<NotePage> {
    if (!validOwner(ownerId)) return {notes: [], nextCursor: null}
    const rows = await db
      .select(previewProjection)
      .from(notesTable)
      .where(
        and(
          owned(ownerId),
          active,
          cursor
            ? sql`(${notesTable.createdAt}, ${notesTable.id}) < (${cursor.createdAt}::timestamptz, ${cursor.id}::uuid)`
            : undefined,
        ),
      )
      .orderBy(
        sql`${notesTable.createdAt} desc nulls last`,
        sql`${notesTable.id} desc nulls last`,
      )
      .limit(NOTE_PAGE_SIZE + 1)
    const page = rows.slice(0, NOTE_PAGE_SIZE)
    const last = page.at(-1)
    return {
      notes: page.map(notePreview),
      nextCursor:
        rows.length > NOTE_PAGE_SIZE && last
          ? {createdAt: last.createdOrder, id: last.id}
          : null,
    }
  }
  async function getNotePreviews(ownerId: string, ids: string[]) {
    if (
      !validOwner(ownerId) ||
      !ids.length ||
      ids.length > 100 ||
      ids.some((id) => !valid(ownerId, id))
    )
      return []
    const rows = await db
      .select(previewProjection)
      .from(notesTable)
      .where(and(owned(ownerId), active, inArray(notesTable.id, ids)))
    return rows.map(notePreview)
  }
  async function getTrashNote(ownerId: string, noteId: string) {
    if (!valid(ownerId, noteId)) return null
    const rows = await db
      .select(projection)
      .from(notesTable)
      .where(and(owned(ownerId, noteId), recoverable))
      .limit(1)
    return rows[0] ?? null
  }
  async function getTrashNotes(ownerId: string) {
    if (!validOwner(ownerId)) return []
    return db
      .select(projection)
      .from(notesTable)
      .where(and(owned(ownerId), recoverable))
      .orderBy(desc(notesTable.pendingDeleteAt), desc(notesTable.id))
  }
  async function getTrashSummary(ownerId: string) {
    const [summary] = await db
      .select({count: count(), nextExpiry: min(notesTable.pendingDeleteAt)})
      .from(notesTable)
      .where(
        and(
          owned(ownerId),
          gt(notesTable.pendingDeleteAt, sql`clock_timestamp()`),
        ),
      )
    return summary
  }
  async function getTrashIdentities(ownerId: string): Promise<TrashIdentity[]> {
    if (!validOwner(ownerId)) return []
    return db
      .select({
        id: notesTable.id,
        deadlineToken: sql<string>`${projection.deadlineToken}`,
      })
      .from(notesTable)
      .where(
        and(
          owned(ownerId),
          gt(notesTable.pendingDeleteAt, sql`clock_timestamp()`),
        ),
      )
      .orderBy(notesTable.id)
  }
  // Called within the owner transaction, using server-read identities. Exact
  // deadlines protect each trash cycle; the statement clock excludes expiry.
  async function mutateTrashBatch(
    ownerId: string,
    items: TrashIdentity[],
    remove: boolean,
  ) {
    if (
      !validOwner(ownerId) ||
      items.some(
        (item) =>
          !valid(ownerId, item.id) ||
          !deadlineSchema.safeParse(item.deadlineToken).success,
      )
    )
      throw new Error('Invalid trash batch')
    if (!items.length) return []
    const values = sql.join(
      items.map(
        (item) => sql`(${item.id}::uuid, ${item.deadlineToken}::timestamptz)`,
      ),
      sql`, `,
    )
    const predicate = and(
      owned(ownerId),
      gt(notesTable.pendingDeleteAt, sql`clock_timestamp()`),
      sql`(${notesTable.id}, ${notesTable.pendingDeleteAt}) IN (VALUES ${values})`,
    )
    return remove
      ? db.delete(notesTable).where(predicate).returning({id: notesTable.id})
      : db
          .update(notesTable)
          .set({pendingDeleteAt: null})
          .where(predicate)
          .returning({id: notesTable.id})
  }
  async function createNote(
    ownerId: string,
    input: unknown,
  ): Promise<NoteMutationResult> {
    const parsed = createNoteSchema.safeParse(input)
    if (!validOwner(ownerId) || !parsed.success)
      return {status: 'invalid_input'}
    return result(
      await db
        .insert(notesTable)
        .values({...parsed.data, authorId: ownerId, pendingDeleteAt: null})
        .returning(projection),
    )
  }
  async function updateNote(
    ownerId: string,
    noteId: string,
    input: unknown,
  ): Promise<NoteMutationResult> {
    const parsed = editNoteSchema.safeParse(input)
    if (!valid(ownerId, noteId) || !parsed.success)
      return {status: 'invalid_input'}
    return result(
      await db
        .update(notesTable)
        .set(parsed.data)
        .where(
          and(
            owned(ownerId, noteId),
            active,
            eq(notesTable.isEncrypted, false),
          ),
        )
        .returning(projection),
    )
  }
  async function moveNoteToTrash(
    ownerId: string,
    noteId: string,
    draft?: unknown,
  ): Promise<NoteMutationResult> {
    const parsed =
      draft === undefined ? undefined : trashDraftSchema.safeParse(draft)
    if (!valid(ownerId, noteId) || (parsed && !parsed.success))
      return {status: 'invalid_input'}
    const rows = await db
      .update(notesTable)
      .set({
        ...(parsed?.success ? parsed.data : {}),
        // Use the actual transition clock even inside a longer transaction. Seconds
        // are elapsed time; calendar days vary across daylight-saving changes.
        pendingDeleteAt: sql`clock_timestamp() + ${NOTE_RETENTION_SECONDS} * interval '1 second'`,
      })
      .where(
        and(
          owned(ownerId, noteId),
          active,
          // Trashing without an attached draft permits encrypted notes: their
          // ciphertext stays untouched while only metadata moves to Trash.
          parsed ? eq(notesTable.isEncrypted, false) : undefined,
        ),
      )
      .returning(projection)
    if (rows[0]) return {status: 'success', note: rows[0]}
    const current = await getTrashNote(ownerId, noteId)
    return current
      ? {status: 'already_applied', note: current}
      : {status: 'unavailable'}
  }
  async function mutateTrash(
    ownerId: string,
    noteId: string,
    expectedDeadline: unknown,
    remove: boolean,
  ): Promise<NoteMutationResult> {
    const token = deadlineSchema.safeParse(expectedDeadline)
    if (!valid(ownerId, noteId) || !token.success)
      return {status: 'invalid_input'}
    const predicate = and(
      owned(ownerId, noteId),
      recoverable,
      eq(notesTable.pendingDeleteAt, sql`${token.data}::timestamptz`),
    )
    const rows = remove
      ? await db.delete(notesTable).where(predicate).returning(projection)
      : await db
          .update(notesTable)
          .set({pendingDeleteAt: null})
          .where(predicate)
          .returning(projection)
    if (rows[0]) return {status: 'success', note: rows[0]}
    // Only classify a currently owner-visible recoverable row. Other states share
    // unavailable; don't infer completion of a request we haven't recorded.
    if (await getTrashNote(ownerId, noteId)) return {status: 'conflict'}
    if (remove) {
      const [creation] = await db
        .select({id: noteCreationKeysTable.id})
        .from(noteCreationKeysTable)
        .where(
          and(
            eq(noteCreationKeysTable.id, noteId),
            eq(noteCreationKeysTable.authorId, ownerId),
          ),
        )
        .limit(1)
      if (creation) {
        const [existing] = await db
          .select({id: notesTable.id})
          .from(notesTable)
          .where(eq(notesTable.id, noteId))
          .limit(1)
        if (!existing) return {status: 'unavailable', deleted: true}
      }
    }
    return {status: 'unavailable'}
  }
  async function getServerTime() {
    const [clock] = await db
      .select({
        now: sql<number>`extract(epoch from clock_timestamp())::double precision * 1000`,
      })
      .from(sql`(select 1) as clock`)
    return clock.now
  }
  // Caller MUST hold the existing owner transaction lock. Revision comparison
  // remains in the UPDATE predicate, including editor Trash with a draft.
  async function syncNote(
    ownerId: string,
    input: unknown,
  ): Promise<SyncResult> {
    const parsed = syncRequestSchema.safeParse(input)
    if (!validOwner(ownerId) || !parsed.success)
      return {status: 'invalid_input'}
    const request = parsed.data
    if (request.ownerId !== ownerId) return {status: 'account_changed'}
    if (!request.noteId) {
      if (!meaningfulContent(request.content)) return {status: 'invalid_input'}
      const keys = await db
        .insert(noteCreationKeysTable)
        .values({id: request.creationId, authorId: ownerId})
        .onConflictDoNothing()
        .returning({id: noteCreationKeysTable.id})
      if (keys.length) {
        const [note] = await db
          .insert(notesTable)
          .values({
            id: request.creationId,
            authorId: ownerId,
            ...request.content,
            lastMutationId: request.mutationId,
          })
          .returning(projection)
        return {status: 'success', note}
      }
      const note = await getNote(ownerId, request.creationId)
      if (!note) return {status: 'unavailable'}
      return {
        status: sameContent(note, request.content) ? 'success' : 'conflict',
        note,
      }
    }
    const current = await getNote(ownerId, request.noteId)
    if (!current) {
      if (request.kind === 'trash') {
        const trashed = await getTrashNote(ownerId, request.noteId)
        if (
          trashed?.lastMutationId === request.mutationId &&
          sameContent(trashed, request.content)
        )
          return {status: 'success', note: trashed}
      }
      return {status: 'unavailable'}
    }
    if (current.isEncrypted) return {status: 'conflict', note: current}
    if (
      current.lastMutationId === request.mutationId &&
      sameContent(current, request.content) &&
      request.kind === 'save'
    )
      return {status: 'success', note: current}
    if (current.revision !== request.expectedRevision)
      return {status: 'conflict', note: current}
    const [note] = await db
      .update(notesTable)
      .set({
        ...request.content,
        lastMutationId: request.mutationId,
        ...(request.kind === 'trash'
          ? {
              pendingDeleteAt: sql`clock_timestamp() + ${NOTE_RETENTION_SECONDS} * interval '1 second'`,
            }
          : {}),
      })
      .where(
        and(
          owned(ownerId, request.noteId),
          active,
          eq(notesTable.revision, request.expectedRevision!),
          eq(notesTable.isEncrypted, false),
        ),
      )
      .returning(projection)
    return note ? {status: 'success', note} : {status: 'unavailable'}
  }
  return {
    syncNote,
    getServerTime,
    getNote,
    getListNote,
    getNotePage,
    getNotePreviews,
    getTrashNote,
    getTrashNotes,
    getTrashSummary,
    getTrashIdentities,
    mutateTrashBatch,
    createNote,
    updateNote,
    moveNoteToTrash,
    restoreNote: (ownerId: string, noteId: string, deadline: unknown) =>
      mutateTrash(ownerId, noteId, deadline, false),
    permanentlyDeleteTrashedNote: (
      ownerId: string,
      noteId: string,
      deadline: unknown,
    ) => mutateTrash(ownerId, noteId, deadline, true),
  }
}

// A projection and its note commit together. Existing owner transactions use
// savepoints here; no intermediate plaintext projection is visible to readers.
export function createNoteRepository(
  db: NoteDatabase & Pick<PostgresJsDatabase, 'transaction'>,
) {
  const queries = createNoteQueries(db)
  function indexed<
    Args extends unknown[],
    Result extends {status: string; note?: Note},
  >(
    run: (
      repo: ReturnType<typeof createNoteQueries>,
      ...args: Args
    ) => Promise<Result>,
  ) {
    return (...args: Args) =>
      db.transaction(async (tx) => {
        const result = await run(createNoteQueries(tx), ...args)
        if (
          result.note &&
          (result.status === 'success' || result.status === 'already_applied')
        )
          await writeSearchDocument(tx, result.note)
        return result
      })
  }
  return {
    ...queries,
    createNote: indexed(
      (repo, ...args: Parameters<typeof queries.createNote>) =>
        repo.createNote(...args),
    ),
    updateNote: indexed(
      (repo, ...args: Parameters<typeof queries.updateNote>) =>
        repo.updateNote(...args),
    ),
    syncNote: indexed((repo, ...args: Parameters<typeof queries.syncNote>) =>
      repo.syncNote(...args),
    ),
    moveNoteToTrash: indexed(
      (repo, ...args: Parameters<typeof queries.moveNoteToTrash>) =>
        repo.moveNoteToTrash(...args),
    ),
    restoreNote: indexed(
      (repo, ...args: Parameters<typeof queries.restoreNote>) =>
        repo.restoreNote(...args),
    ),
    permanentlyDeleteTrashedNote: queries.permanentlyDeleteTrashedNote,
  }
}

import { db } from "@/db";
import { apiKeys, notes, objects, records, users } from "@/db/schema";
import { notizQuelle, type NotizQuelle } from "@/lib/updates";
import { eq, and, desc, inArray, sql } from "drizzle-orm";
import { batchGetRecordDisplayNames } from "./display-names";

export interface NoteData {
  id: string;
  recordId: string;
  title: string;
  content: unknown;
  createdBy: string | null;
  createdAt: Date;
  updatedAt: Date;
  recordDisplayName?: string;
  objectSlug?: string;
  objectName?: string;
}

// ─── Workspace verification ──────────────────────────────────────────

/** Verify that a note belongs to a given workspace via records → objects chain. */
export async function verifyNoteWorkspace(noteId: string, workspaceId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: notes.id })
    .from(notes)
    .innerJoin(records, eq(notes.recordId, records.id))
    .innerJoin(objects, eq(records.objectId, objects.id))
    .where(and(eq(notes.id, noteId), eq(objects.workspaceId, workspaceId)))
    .limit(1);
  return !!row;
}

/** Gehört der Datensatz zu diesem Workspace? Schützt das Anlegen einer Notiz an fremden Datensätzen. */
export async function verifyRecordWorkspace(recordId: string, workspaceId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: records.id })
    .from(records)
    .innerJoin(objects, eq(records.objectId, objects.id))
    .where(and(eq(records.id, recordId), eq(objects.workspaceId, workspaceId)))
    .limit(1);
  return !!row;
}

// ─── Herkunft ────────────────────────────────────────────────────────

/**
 * Quelle und Name für eine neue Notiz aus dem Aufrufer: Sitzung = Mensch,
 * API-Schlüssel (MCP, Bots) = Bot. Der Bot darf sich selbst nennen
 * (`authorName`), sonst steht der Name des Schlüssels da.
 */
export async function noteHerkunft(
  ctx: { authMethod?: "cookie" | "api_key"; apiKeyId?: string },
  authorName: unknown
): Promise<{ source: NotizQuelle; authorName: string | null }> {
  if (ctx.authMethod !== "api_key") return { source: "mensch", authorName: null };
  const gewuenscht = typeof authorName === "string" ? authorName.trim() : "";
  if (gewuenscht !== "") return { source: "bot", authorName: gewuenscht };
  const [key] = ctx.apiKeyId
    ? await db.select({ name: apiKeys.name }).from(apiKeys).where(eq(apiKeys.id, ctx.apiKeyId)).limit(1)
    : [];
  return { source: "bot", authorName: key?.name ?? "Bot" };
}

// ─── CRUD ────────────────────────────────────────────────────────────

export async function listNotes(workspaceId: string, options: { limit?: number; offset?: number } = {}) {
  const { limit = 50, offset = 0 } = options;

  // Get all records belonging to this workspace's objects
  const workspaceObjects = await db
    .select({ id: objects.id })
    .from(objects)
    .where(eq(objects.workspaceId, workspaceId));

  if (workspaceObjects.length === 0) return { notes: [], total: 0 };

  const objectIds = workspaceObjects.map((o) => o.id);

  const workspaceRecords = await db
    .select({ id: records.id })
    .from(records)
    .where(inArray(records.objectId, objectIds));

  if (workspaceRecords.length === 0) return { notes: [], total: 0 };

  const recordIds = workspaceRecords.map((r) => r.id);

  const [noteRows, [countResult]] = await Promise.all([
    db
      .select()
      .from(notes)
      .where(inArray(notes.recordId, recordIds))
      .orderBy(desc(notes.updatedAt))
      .limit(limit)
      .offset(offset),
    db
      .select({ count: sql<number>`count(*)` })
      .from(notes)
      .where(inArray(notes.recordId, recordIds)),
  ]);

  // Batch-resolve display names for all records referenced by notes
  const noteRecordIds = [...new Set(noteRows.map((n) => n.recordId))];
  const displayMap = await batchGetRecordDisplayNames(noteRecordIds);

  const enriched: NoteData[] = noteRows.map((note) => {
    const info = displayMap.get(note.recordId);
    return {
      ...note,
      source: notizQuelle(note.source, note.createdBy),
      recordDisplayName: info?.displayName || "Unknown",
      objectSlug: info?.objectSlug || "",
      objectName: info?.objectName || "",
    };
  });

  return { notes: enriched, total: Number(countResult.count) };
}

/**
 * Notizen eines Datensatzes, neueste Änderung zuerst. `source` ist die
 * wirksame Quelle (alte Zeilen ohne Verfasser zählen als System) und
 * `authorName` der Anzeigename: der gespeicherte, sonst der des Nutzers.
 */
export async function getNotesForRecord(recordId: string, options: { limit?: number } = {}) {
  const abfrage = db
    .select({ note: notes, userName: users.name })
    .from(notes)
    .leftJoin(users, eq(users.id, notes.createdBy))
    .where(eq(notes.recordId, recordId))
    .orderBy(desc(notes.updatedAt));
  const rows = await (options.limit ? abfrage.limit(options.limit) : abfrage);
  return rows.map(({ note, userName }) => {
    const source = notizQuelle(note.source, note.createdBy);
    return { ...note, source, authorName: note.authorName ?? (source === "mensch" ? userName : null) };
  });
}

/** Anzahl Notizen je Deal im Workspace, für die Sprechblase auf Karte und Zeile. */
export async function countNotesByDeal(workspaceId: string): Promise<Record<string, number>> {
  const rows = await db
    .select({ recordId: notes.recordId, anzahl: sql<number>`count(*)` })
    .from(notes)
    .innerJoin(records, eq(notes.recordId, records.id))
    .innerJoin(objects, eq(records.objectId, objects.id))
    .where(and(eq(objects.workspaceId, workspaceId), eq(objects.slug, "deals")))
    .groupBy(notes.recordId);
  return Object.fromEntries(rows.map((r) => [r.recordId, Number(r.anzahl)]));
}

export async function getNote(noteId: string) {
  const [note] = await db
    .select()
    .from(notes)
    .where(eq(notes.id, noteId))
    .limit(1);
  return note || null;
}

export async function createNote(
  recordId: string,
  title: string,
  content: unknown,
  createdBy: string | null,
  herkunft: { source?: NotizQuelle; authorName?: string | null } = {}
) {
  const [note] = await db
    .insert(notes)
    .values({
      recordId,
      title,
      content,
      createdBy,
      source: herkunft.source ?? (createdBy ? "mensch" : "system"),
      authorName: herkunft.authorName?.trim().slice(0, 80) || null,
    })
    .returning();
  if (note) {
    try {
      const { enqueueDealRecordIfDeal } = await import("@/services/deal-enrichment-queue");
      await enqueueDealRecordIfDeal(recordId);
    } catch (err) {
      console.error("[notes] enrichment enqueue failed:", err);
    }
  }
  return note;
}

export async function updateNote(
  noteId: string,
  updates: { title?: string; content?: unknown }
) {
  // Nur Titel und Inhalt: der Körper der Anfrage darf weder Datensatz noch Quelle oder Verfasser umschreiben.
  const felder: { title?: string; content?: unknown } = {};
  if (typeof updates.title === "string") felder.title = updates.title;
  if (updates.content !== undefined) felder.content = updates.content;
  const [note] = await db
    .update(notes)
    .set({ ...felder, updatedAt: new Date() })
    .where(eq(notes.id, noteId))
    .returning();
  if (note) {
    try {
      const { enqueueDealRecordIfDeal } = await import("@/services/deal-enrichment-queue");
      await enqueueDealRecordIfDeal(note.recordId);
    } catch (err) {
      console.error("[notes] enrichment enqueue failed:", err);
    }
  }
  return note;
}

export async function deleteNote(noteId: string) {
  const [note] = await db
    .delete(notes)
    .where(eq(notes.id, noteId))
    .returning();
  return note;
}

import { NextRequest } from "next/server";
import { getAuthContext, unauthorized, success, badRequest, notFound } from "@/lib/api-utils";
import { listNotes, createNote, noteHerkunft, verifyRecordWorkspace } from "@/services/notes";

/** GET /api/v1/notes — All notes in workspace */
export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);

  const { searchParams } = new URL(req.url);
  const limit = Math.min(Number(searchParams.get("limit") || 50), 200);
  const offset = Number(searchParams.get("offset") || 0);

  const result = await listNotes(ctx.workspaceId, { limit, offset });

  return success({
    notes: result.notes,
    pagination: { limit, offset, total: result.total },
  });
}

/** POST /api/v1/notes — Create a new note */
export async function POST(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);

  const body = await req.json();
  const { recordId, title, content } = body;

  if (!recordId || typeof recordId !== "string") {
    return badRequest("recordId is required");
  }
  // Ohne diese Prüfung ließe sich eine Notiz an den Datensatz eines fremden Workspace hängen.
  if (!(await verifyRecordWorkspace(recordId, ctx.workspaceId))) {
    return notFound("Record not found");
  }

  const note = await createNote(
    recordId,
    title || "Untitled",
    content || null,
    ctx.userId,
    await noteHerkunft(ctx, body.authorName)
  );

  return success(note, 201);
}

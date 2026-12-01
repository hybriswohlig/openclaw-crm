import { NextRequest, NextResponse } from "next/server";
import { getAuthContext, unauthorized, notFound, success } from "@/lib/api-utils";
import { db } from "@/db";
import { inboxMessageAttachments } from "@/db/schema/inbox";
import { and, eq } from "drizzle-orm";
import { findDealInternalPhoto } from "@/services/deal-photos";
import { getAttachmentWithContent } from "@/services/inbox";
import { toAttachmentPayload } from "@/lib/attachment-content";
import { fileResponseHeaders } from "@/lib/file-response";
import { istPdfMime } from "@/services/pdf-seiten";
import { pdfSeitenSicherstellen } from "@/services/pdf-seiten-cache";

export const maxDuration = 60;

// Streams the base64-decoded bytes of an attachment. The inbox renders
// <img src="/api/v1/inbox/attachments/{id}/content" /> against this route.
// Auth is mandatory — we never expose customer attachments without a session.
//
// ?format=json returns the same bytes base64-wrapped in JSON instead of raw
// binary. It exists because this URL is the one visible in the inbox markup,
// so agents copy it and then die on the binary body; ../[id] is the canonical
// JSON route. Anything other than format=json keeps streaming bytes, so the
// <img> path is byte-for-byte unchanged.
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);

  const { id } = await params;

  const pageRaw = req.nextUrl.searchParams.get("page");
  if (pageRaw && req.nextUrl.searchParams.get("format") !== "json") {
    const seite = Number(pageRaw);
    if (!Number.isInteger(seite) || seite < 1) return notFound();
    const pdf = await getAttachmentWithContent(id, ctx.workspaceId);
    if (!pdf || !istPdfMime(pdf.mimeType)) return notFound();
    const seiten = await pdfSeitenSicherstellen({
      id: pdf.id,
      fileName: pdf.fileName,
      mimeType: pdf.mimeType,
      fileContent: pdf.fileContent,
    });
    const hit = seiten.find((s) => s.page === seite);
    if (!hit) return notFound();
    const bytes = Buffer.from(hit.fileContent, "base64");
    return new NextResponse(new Uint8Array(bytes), {
      status: 200,
      headers: {
        ...fileResponseHeaders({ mimeType: "image/jpeg", fileName: hit.fileName }),
        "Content-Length": String(bytes.length),
        "Cache-Control": "private, max-age=3600",
      },
    });
  }

  if (req.nextUrl.searchParams.get("format") === "json") {
    const full = await getAttachmentWithContent(id, ctx.workspaceId);
    if (!full) return notFound();
    return success(toAttachmentPayload(full));
  }

  const [row] = await db
    .select({
      fileName: inboxMessageAttachments.fileName,
      mimeType: inboxMessageAttachments.mimeType,
      fileContent: inboxMessageAttachments.fileContent,
    })
    .from(inboxMessageAttachments)
    .where(
      and(
        eq(inboxMessageAttachments.id, id),
        eq(inboxMessageAttachments.workspaceId, ctx.workspaceId)
      )
    )
    .limit(1);

  if (!row) {
    const internal = await findDealInternalPhoto(ctx.workspaceId, id);
    if (!internal) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }
    const bytes = Buffer.from(internal.fileContent, "base64");
    return new NextResponse(new Uint8Array(bytes), {
      status: 200,
      headers: {
        ...fileResponseHeaders({ mimeType: internal.mimeType, fileName: internal.fileName }),
        "Content-Length": String(bytes.length),
        "Cache-Control": "private, max-age=3600",
      },
    });
  }

  const bytes = Buffer.from(row.fileContent, "base64");
  return new NextResponse(new Uint8Array(bytes), {
    status: 200,
    headers: {
      ...fileResponseHeaders({ mimeType: row.mimeType, fileName: row.fileName }),
      "Content-Length": String(bytes.length),
      "Cache-Control": "private, max-age=3600",
    },
  });
}

import { NextRequest } from "next/server";
import { getAuthContext, unauthorized, notFound } from "@/lib/api-utils";
import { db } from "@/db";
import { inboxMessageAttachments, inboxMessages } from "@/db/schema/inbox";
import { dealSurfacePhotoMessageMatch, findDealInternalPhoto } from "@/services/deal-photos";
import { istPdfMime, parseFotoId } from "@/services/pdf-seiten";
import { pdfSeitenSicherstellen } from "@/services/pdf-seiten-cache";
import { and, eq, like } from "drizzle-orm";
import { fileResponseHeaders } from "@/lib/file-response";

export const maxDuration = 60;

/**
 * Streams one portal photo of the deal for the curation UI.
 * Allows inbound customer images, operator portal-uploads, and internal agent photos.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ recordId: string; attachmentId: string }> }
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);

  const { recordId, attachmentId } = await params;
  const seite = parseFotoId(attachmentId);

  if (seite.seite != null) {
    const [pdf] = await db
      .select({
        id: inboxMessageAttachments.id,
        fileName: inboxMessageAttachments.fileName,
        mimeType: inboxMessageAttachments.mimeType,
        fileContent: inboxMessageAttachments.fileContent,
      })
      .from(inboxMessageAttachments)
      .innerJoin(inboxMessages, eq(inboxMessages.id, inboxMessageAttachments.messageId))
      .where(
        and(
          eq(inboxMessageAttachments.id, seite.attachmentId),
          eq(inboxMessageAttachments.workspaceId, ctx.workspaceId),
          eq(inboxMessageAttachments.dealRecordId, recordId),
          dealSurfacePhotoMessageMatch()
        )
      )
      .limit(1);
    if (!pdf || !istPdfMime(pdf.mimeType)) return notFound();
    const seiten = await pdfSeitenSicherstellen(pdf);
    const hit = seiten.find((s) => s.page === seite.seite);
    if (!hit) return notFound();
    const jpeg = Buffer.from(hit.fileContent, "base64");
    return new Response(jpeg, {
      status: 200,
      headers: {
        ...fileResponseHeaders({ mimeType: "image/jpeg", fileName: hit.fileName }),
        "Cache-Control": "private, max-age=3600",
      },
    });
  }

  const [att] = await db
    .select({
      fileName: inboxMessageAttachments.fileName,
      mimeType: inboxMessageAttachments.mimeType,
      fileContent: inboxMessageAttachments.fileContent,
    })
    .from(inboxMessageAttachments)
    .innerJoin(inboxMessages, eq(inboxMessages.id, inboxMessageAttachments.messageId))
    .where(
      and(
        eq(inboxMessageAttachments.id, attachmentId),
        eq(inboxMessageAttachments.workspaceId, ctx.workspaceId),
        eq(inboxMessageAttachments.dealRecordId, recordId),
        like(inboxMessageAttachments.mimeType, "image/%"),
        dealSurfacePhotoMessageMatch()
      )
    )
    .limit(1);
  const internal = att
    ? null
    : await findDealInternalPhoto(ctx.workspaceId, attachmentId, { dealRecordId: recordId });
  const photo = att ?? internal;
  if (!photo) return notFound();

  const bytes = Buffer.from(photo.fileContent, "base64");
  return new Response(bytes, {
    status: 200,
    headers: {
      ...fileResponseHeaders({ mimeType: photo.mimeType, fileName: photo.fileName }),
      "Cache-Control": "private, max-age=3600",
    },
  });
}

import { NextRequest } from "next/server";
import { getAuthContext, success, unauthorized } from "@/lib/api-utils";
import { pdfKachelnFuerDeal } from "@/services/pdf-seiten-cache";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Gerasterte Seiten der Kunden-PDFs am Deal, als Foto-Kacheln.
 * Die Bytes liegen unter `/api/v1/inbox/attachments/{id}/content?page=N`.
 * Ein Fehler beim Zeichnen liefert eine leere Liste, die normalen Fotos bleiben.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ recordId: string }> },
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const { recordId } = await params;
  try {
    return success(await pdfKachelnFuerDeal(ctx.workspaceId, recordId));
  } catch (err) {
    console.warn("[pdf-fotos]", recordId, err instanceof Error ? err.message : "fehler");
    return success([]);
  }
}

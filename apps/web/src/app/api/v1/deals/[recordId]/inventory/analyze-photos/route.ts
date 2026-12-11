import { NextRequest, NextResponse } from "next/server";
import { getAuthContext, unauthorized, success } from "@/lib/api-utils";
import { analyzeInventoryPhotos, getDealInventory } from "@/services/deal-inventory";
import { fotosManuellAusgewertet, fotosVormerken } from "@/services/inventar-fotos";

// Bis zu 3 sequenzielle Vision-Batches à 30–90 s (Grok Build auf dem VPS).
export const maxDuration = 300;

/**
 * Foto-Analyse der Kundenbilder + Matching gegen die Inventarliste
 * (AI-Umzugsanalyse Phase 2b). Antwortet mit Zählern + aktueller Liste;
 * photosSkipped > 0 heißt: nochmal klicken für die restlichen Batches.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ recordId: string }> }
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);

  const { recordId } = await params;
  const result = await analyzeInventoryPhotos(ctx.workspaceId, recordId, {
    background: true,
  });
  if (result.error && result.photosAnalyzed === 0) {
    return NextResponse.json({ error: result.error }, { status: 422 });
  }
  // Restliche PDF-Seiten als eigene Stapel, dann den Roh-PDF-Stapel schließen.
  if (result.skippedIds && result.skippedIds.length > 0) {
    await fotosVormerken(ctx.workspaceId, recordId, null, result.skippedIds).catch((err) =>
      console.error("[analyze-photos] Seiten nicht vorgemerkt:", err)
    );
  }
  await fotosManuellAusgewertet(ctx.workspaceId, recordId, result.analyzedIds ?? []).catch((err) =>
    console.error("[analyze-photos] Vermerk fehlgeschlagen:", err)
  );

  const items = await getDealInventory(ctx.workspaceId, recordId);
  return success({
    items,
    photosAnalyzed: result.photosAnalyzed,
    photosSkipped: result.photosSkipped,
    matched: result.matched,
    added: result.added,
  });
}

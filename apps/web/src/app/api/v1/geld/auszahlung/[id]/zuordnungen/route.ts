/**
 * GET /api/v1/geld/auszahlung/[id]/zuordnungen → `{ data: AuszahlungGruppe }`
 * (Typ in `services/auszahlung-gruppe.ts`): die Auszahlung mit den
 * Forderungen, auf die sie verteilt ist, und ihrem Vorschuss. Hat die Zeile
 * eine `sammelId`, kommt die ganze Sammelauszahlung (alle Personen, Beträge
 * und je Zeile die Zuordnung) samt Empfänger. Keine Auszahlung dieses
 * Workspace: 404. Liest nur.
 */
import { NextRequest } from "next/server";
import { getAuthContext, notFound, success, unauthorized } from "@/lib/api-utils";
import { ladeAuszahlungGruppe } from "@/services/auszahlung-gruppe";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const { id } = await params;
  const gruppe = await ladeAuszahlungGruppe(ctx.workspaceId, id);
  if (!gruppe) return notFound("Diese Auszahlung gibt es nicht.");
  return success(gruppe);
}

/**
 * GET /api/v1/einsatz/mitarbeiter/[employeeId]/konto → `{ data: MitarbeiterKonto }`:
 * Saldo je Firma und gesamt, dazu alle Zeilen der Person (Beträge in Cent).
 * Bürodaten, darum nur hier im Einsatz-Namensraum (nur Menschen, kein API-Schlüssel).
 * Person aus einem anderen Workspace → 404.
 */
import { type NextRequest } from "next/server";
import { notFound, success } from "@/lib/api-utils";
import { einsatzVorlauf } from "@/lib/einsatz-route";
import { ladeKonto } from "@/services/mitarbeiter-konto";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, { params }: { params: Promise<{ employeeId: string }> }) {
  const vor = await einsatzVorlauf(req);
  if (vor.antwort) return vor.antwort;
  const { employeeId } = await params;
  const konto = await ladeKonto(vor.ctx.workspaceId, employeeId);
  if (!konto) return notFound("Person nicht gefunden.");
  return success(konto);
}

/**
 * Crew-API v1 `GET /abrechnung` (Lohn P2, „Meine Abrechnungen“): Saldo je Firma
 * und gesamt, offene Forderungen, Firmengeld in der Hand. Nur die Person des
 * Links; Parameter in der Adresse ändern daran nichts. Die Antwort läuft durch
 * das Schema des Vertrags: unbekannte Felder fallen weg.
 */
import type { NextRequest } from "next/server";
import { crewOk } from "@/lib/crew/antwort";
import { CrewMoneySummaryResponse } from "@/lib/crew/contract";
import { crewAbrechnung } from "@/services/crew/abrechnung";
import { requireCrew } from "@/services/crew/auth";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const a = await requireCrew(req);
  if (!a.ok) return a.antwort;
  return crewOk(CrewMoneySummaryResponse.parse({ summary: await crewAbrechnung(a.k) }));
}

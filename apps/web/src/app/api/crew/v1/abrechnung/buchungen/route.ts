/**
 * Crew-API v1 `GET /abrechnung/buchungen?from&to&cursor&limit` (Lohn P2):
 * meine Buchungen, neueste zuerst, mit Rechenbasis und Zuordnungen je
 * Auszahlung. Nur die Person des Links. Antwort durch das Schema des Vertrags.
 */
import type { NextRequest } from "next/server";
import { crewFehler, crewOk } from "@/lib/crew/antwort";
import { SEITEN_HINWEIS, seitenAnfrageAus } from "@/lib/crew/abrechnung";
import { CrewMoneyEntriesResponse } from "@/lib/crew/contract";
import { crewBuchungen } from "@/services/crew/abrechnung";
import { requireCrew } from "@/services/crew/auth";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const a = await requireCrew(req);
  if (!a.ok) return a.antwort;
  const anfrage = seitenAnfrageAus(req.nextUrl.searchParams);
  if (!anfrage) return crewFehler("UNGUELTIG", SEITEN_HINWEIS);
  return crewOk(CrewMoneyEntriesResponse.parse(await crewBuchungen(a.k, anfrage)));
}

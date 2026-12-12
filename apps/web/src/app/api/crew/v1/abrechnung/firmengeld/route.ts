/**
 * Crew-API v1 `GET /abrechnung/firmengeld?from&to&cursor&limit` (Lohn P2):
 * Firmengeld in meiner Hand (Bestand meiner Geldorte „person“ je Firma) und die
 * Bewegungen dazu. Keine Namen von Geldorten oder Kollegen.
 */
import type { NextRequest } from "next/server";
import { crewFehler, crewOk } from "@/lib/crew/antwort";
import { SEITEN_HINWEIS, seitenAnfrageAus } from "@/lib/crew/abrechnung";
import { CrewCashResponse } from "@/lib/crew/contract";
import { crewFirmengeld } from "@/services/crew/abrechnung";
import { requireCrew } from "@/services/crew/auth";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const a = await requireCrew(req);
  if (!a.ok) return a.antwort;
  const anfrage = seitenAnfrageAus(req.nextUrl.searchParams);
  if (!anfrage) return crewFehler("UNGUELTIG", SEITEN_HINWEIS);
  return crewOk(CrewCashResponse.parse(await crewFirmengeld(a.k, anfrage)));
}

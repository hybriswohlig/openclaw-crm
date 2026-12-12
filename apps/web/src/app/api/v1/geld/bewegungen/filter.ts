/**
 * Filter der Bewegungen aus der Anfrage (Liste und Export): Art, Zeitraum,
 * Firma, Geldort und Person, gegen den Workspace geprüft. Unbekannte oder
 * fremde ids: 404 „Diesen Filter gibt es nicht.“
 */
import type { NextResponse } from "next/server";
import { badRequest, notFound } from "@/lib/api-utils";
import type { BewegungArt } from "@/lib/geldorte";
import { mitarbeiterImWorkspace } from "@/services/einsatz-personen";
import { geldortImWorkspace } from "@/services/geldorte";
import { betriebsfirmaImWorkspace } from "@/services/kasse";

const ARTEN: readonly BewegungArt[] = ["einnahme", "ausgabe", "auszahlung", "umbuchung"];
const FILTER_UNBEKANNT = "Diesen Filter gibt es nicht.";

export interface BewegungFilterWerte {
  firmaId?: string;
  geldortId?: string;
  art?: BewegungArt;
  von?: string;
  bis?: string;
  employeeId?: string;
}

function istDatum(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export async function bewegungFilterAus(
  ws: string,
  q: URLSearchParams,
): Promise<{ ok: true; filter: BewegungFilterWerte } | { ok: false; antwort: NextResponse }> {
  const firma = q.get("firma") || undefined;
  const geldort = q.get("geldort") || undefined;
  const art = q.get("art") || undefined;
  const von = q.get("von") || undefined;
  const bis = q.get("bis") || undefined;
  const person = q.get("person") || undefined;

  if (art && !(ARTEN as readonly string[]).includes(art)) return { ok: false, antwort: badRequest("Die Art ist ungültig.") };
  if (von && !istDatum(von)) return { ok: false, antwort: badRequest("„von“ muss JJJJ-MM-TT sein.") };
  if (bis && !istDatum(bis)) return { ok: false, antwort: badRequest("„bis“ muss JJJJ-MM-TT sein.") };
  if (von && bis && von > bis) return { ok: false, antwort: badRequest("„von“ liegt nach „bis“.") };
  if (firma && !(await betriebsfirmaImWorkspace(ws, firma))) return { ok: false, antwort: notFound(FILTER_UNBEKANNT) };
  if (geldort && !(await geldortImWorkspace(ws, geldort))) return { ok: false, antwort: notFound(FILTER_UNBEKANNT) };
  if (person && !(await mitarbeiterImWorkspace(ws, person))) return { ok: false, antwort: notFound(FILTER_UNBEKANNT) };
  return { ok: true, filter: { firmaId: firma, geldortId: geldort, art: art as BewegungArt | undefined, von, bis, employeeId: person } };
}

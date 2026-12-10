/**
 * GET /api/v1/geld/auszahlung/vorschlag?person=&firma=&betrag=
 *   → `{ data: { forderungen, verteilung } }`: offene Forderungen der Person bei
 *   der Firma (älteste zuerst) und die automatische Verteilung des Betrags
 *   (Cent). Ohne `betrag` ist `verteilung` null. Liest nur.
 */
import { NextRequest, NextResponse } from "next/server";
import { badRequest, getAuthContext, success, unauthorized } from "@/lib/api-utils";
import { verteile } from "@/lib/zuordnung";
import { offeneForderungen } from "@/services/auszahlung";
import { mitarbeiterImWorkspace } from "@/services/einsatz-personen";
import { betriebsfirmaImWorkspace } from "@/services/kasse";
import { pruefeVorschlag } from "../eingabe";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest): Promise<NextResponse> {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const ws = ctx.workspaceId;
  const geprueft = pruefeVorschlag(req.nextUrl.searchParams);
  if (!geprueft.ok) return badRequest(geprueft.fehler);
  const { employeeId, firmaId, betragCents } = geprueft.wert;
  if (!(await betriebsfirmaImWorkspace(ws, firmaId))) return badRequest("Die Firma gibt es nicht.");
  if (!(await mitarbeiterImWorkspace(ws, employeeId))) return badRequest("Die Person gibt es nicht.");

  const forderungen = await offeneForderungen(ws, employeeId, firmaId);
  return success({ forderungen, verteilung: betragCents === null ? null : verteile(betragCents, forderungen) });
}

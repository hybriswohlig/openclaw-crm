import { type NextRequest } from "next/server";
import { success } from "@/lib/api-utils";
import { pruefeStammdaten } from "@/lib/einsatz";
import { einsatzFehler, einsatzVorlauf } from "@/lib/einsatz-route";
import { istTelefonDoppelt, ladePersonen, personAnlegen } from "@/services/einsatz-personen";
import { listEmployeeSaldos } from "@/services/employees";
import { liesJson, stammdatenAus } from "./eingabe";

export async function GET(req: NextRequest) {
  const vor = await einsatzVorlauf(req);
  if (vor.antwort) return vor.antwort;
  const [personen, saldos] = await Promise.all([ladePersonen(vor.ctx.workspaceId), listEmployeeSaldos(vor.ctx.workspaceId)]);
  // Saldo über alle Firmen in Cent (Euro-Summe aus dem Ledger, einmal gerundet).
  return success(personen.map((p) => ({ ...p, saldoCent: Math.round((saldos.get(p.id) ?? 0) * 100) })));
}

export async function POST(req: NextRequest) {
  const vor = await einsatzVorlauf(req);
  if (vor.antwort) return vor.antwort;
  const gelesen = await liesJson(req);
  if ("antwort" in gelesen) return gelesen.antwort;
  const eingabe = stammdatenAus(gelesen.body);
  if (!eingabe) return einsatzFehler("STAMMDATEN_UNGUELTIG", 400);
  const fehler = pruefeStammdaten(eingabe, true);
  if (fehler) return einsatzFehler("STAMMDATEN_UNGUELTIG", 400, { feld: fehler });
  try {
    return success(await personAnlegen(vor.ctx.workspaceId, eingabe), 201);
  } catch (err) {
    if (istTelefonDoppelt(err)) return einsatzFehler("TELEFON_DOPPELT", 409);
    throw err;
  }
}

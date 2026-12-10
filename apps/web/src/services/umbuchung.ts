/**
 * Umbuchungen (P1a, Entwurf 3.3): Geld wechselt nur den Ort, etwa Abhebung,
 * Einzahlung, Bargeldabgabe oder Ausgleich zwischen den Firmen. Jede Abfrage
 * ist auf den Workspace beschränkt. Storno ist eine Gegenzeile mit
 * vertauschten Orten (Art `storno`); die Originalzeile bekommt
 * `storniertVonId`. Beide Zeilen bleiben stehen, der Bestand hebt sich auf.
 */
import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { geldUmbuchungen, geldorte, payments } from "@/db/schema";
import { pruefeUmbuchung, type UmbuchungArt, type UmbuchungFehler } from "@/lib/geldorte";
import type { DbExecutor } from "@/services/einsatz-personen";
import { UMBUCHUNG_ART_TEXT } from "@/services/geld-bewegungen";

export type UmbuchungStornoFehler = "NICHT_GEFUNDEN" | "SCHON_STORNIERT" | "IST_STORNO";

export class UmbuchungAbgelehnt extends Error {
  readonly code: UmbuchungFehler | UmbuchungStornoFehler;
  constructor(code: UmbuchungFehler | UmbuchungStornoFehler) {
    super(code);
    this.name = "UmbuchungAbgelehnt";
    this.code = code;
  }
}

export interface UmbuchungEingabe {
  datum: string;
  betragCents: number;
  vonGeldortId: string | null;
  nachGeldortId: string | null;
  art: Exclude<UmbuchungArt, "storno">;
  notiz?: string | null;
  paymentId?: string | null;
}

/**
 * Eine Umbuchung buchen. Prüft Betrag, Orte und Art (`pruefeUmbuchung`) gegen
 * die Geldorte dieses Workspace und wirft `UmbuchungAbgelehnt`. Eine
 * `paymentId` muss im Workspace liegen, sonst wirft die Funktion, damit nie
 * eine fremde Zahlung verknüpft wird. Mit `ex` läuft alles in der
 * Transaktion des Aufrufers.
 */
export async function umbuchungBuchen(
  ws: string,
  e: UmbuchungEingabe,
  userId: string | null,
  ex: DbExecutor = db
): Promise<{ id: string }> {
  // Reine Prüfung zuerst: Art und Betrag brauchen keine Datenbank.
  const ohneOrte = pruefeUmbuchung(e, []);
  if (ohneOrte && ohneOrte !== "ORT_UNBEKANNT") throw new UmbuchungAbgelehnt(ohneOrte);

  const ids = [e.vonGeldortId, e.nachGeldortId].filter((x): x is string => !!x);
  const orte = await ex
    .select({ id: geldorte.id, firmaId: geldorte.operatingCompanyId, aktiv: geldorte.aktiv })
    .from(geldorte)
    .where(and(eq(geldorte.workspaceId, ws), inArray(geldorte.id, ids)));
  const fehler = pruefeUmbuchung(e, orte);
  if (fehler) throw new UmbuchungAbgelehnt(fehler);

  if (e.paymentId) {
    const [z] = await ex
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.id, e.paymentId), eq(payments.workspaceId, ws)))
      .limit(1);
    if (!z) throw new Error("Zahlung nicht gefunden");
  }

  const [row] = await ex
    .insert(geldUmbuchungen)
    .values({
      workspaceId: ws,
      datum: e.datum,
      betragCents: e.betragCents,
      vonGeldortId: e.vonGeldortId,
      nachGeldortId: e.nachGeldortId,
      art: e.art,
      notiz: e.notiz?.trim() || null,
      paymentId: e.paymentId ?? null,
      createdBy: userId,
    })
    .returning({ id: geldUmbuchungen.id });
  return { id: row.id };
}

/**
 * Storno als Gegenzeile in einer Transaktion: gleiches Datum und gleicher
 * Betrag, Orte vertauscht, Art `storno`, Verweis auf dieselbe Zahlung. Das
 * gleiche Datum sorgt dafür, dass sich beide Zeilen in jedem Zeitraum und in
 * jedem Bestand (Flüsse ab Startdatum) aufheben. Auch an stillgelegten
 * Geldorten erlaubt. Die Originalzeile wird gesperrt, ein zweites Storno
 * wirft `SCHON_STORNIERT`. Mit `ex` läuft es in der Transaktion des Aufrufers
 * (etwa beim Storno der Zahlung, zu der die Abgabe gehört).
 */
export async function umbuchungStornieren(
  ws: string,
  id: string,
  userId: string | null,
  ex?: DbExecutor
): Promise<{ id: string }> {
  if (ex) return stornoZeile(ex, ws, id, userId);
  return db.transaction((tx) => stornoZeile(tx, ws, id, userId));
}

async function stornoZeile(tx: DbExecutor, ws: string, id: string, userId: string | null): Promise<{ id: string }> {
  // Sperrreihenfolge wie „Bar erhalten“ (bargeldAbgeben): erst die Zahlungszeile, dann die
  // Umbuchung, danach (beim Einfügen) die Geldorte. Ohne die Zahlungssperre vorab hielte das
  // Storno die Umbuchung und den Personen-Geldort, während „Bar erhalten“ die Zahlung hält
  // und auf den Geldort wartet: beide warteten im Kreis (Verklemmung, 500).
  const [kopf] = await tx
    .select({ paymentId: geldUmbuchungen.paymentId })
    .from(geldUmbuchungen)
    .where(and(eq(geldUmbuchungen.id, id), eq(geldUmbuchungen.workspaceId, ws)))
    .limit(1);
  if (kopf?.paymentId) {
    await tx
      .select({ id: payments.id })
      .from(payments)
      .where(and(eq(payments.id, kopf.paymentId), eq(payments.workspaceId, ws)))
      .for("update");
  }
  const [alt] = await tx
    .select()
    .from(geldUmbuchungen)
    .where(and(eq(geldUmbuchungen.id, id), eq(geldUmbuchungen.workspaceId, ws)))
    .for("update")
    .limit(1);
  if (!alt) throw new UmbuchungAbgelehnt("NICHT_GEFUNDEN");
  if (alt.art === "storno") throw new UmbuchungAbgelehnt("IST_STORNO");
  if (alt.storniertVonId) throw new UmbuchungAbgelehnt("SCHON_STORNIERT");

  const notiz = alt.notiz?.trim();
  const [neu] = await tx
    .insert(geldUmbuchungen)
    .values({
      workspaceId: ws,
      datum: alt.datum,
      betragCents: alt.betragCents,
      vonGeldortId: alt.nachGeldortId,
      nachGeldortId: alt.vonGeldortId,
      art: "storno",
      notiz: notiz ? `${UMBUCHUNG_ART_TEXT[alt.art]}: ${notiz}` : UMBUCHUNG_ART_TEXT[alt.art],
      paymentId: alt.paymentId,
      createdBy: userId,
    })
    .returning({ id: geldUmbuchungen.id });
  await tx
    .update(geldUmbuchungen)
    .set({ storniertVonId: neu.id })
    .where(and(eq(geldUmbuchungen.id, alt.id), eq(geldUmbuchungen.workspaceId, ws)));
  return { id: neu.id };
}

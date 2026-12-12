/**
 * Import von Geldbewegungen aus CSV (Lohn P1b, Entwurf 5.3): Vorschau mit
 * Fehlern je Zeile (`importPruefen`), Buchen erst nach Bestätigung
 * (`importBuchen`) mit dem Prüfcode der gezeigten Datei, alles oder nichts in
 * EINER Transaktion. Jede gebuchte Zeile hinterlässt ihre Prüfsumme in
 * `geld_import_zeilen`; ein zweiter Import derselben Zeile wird übersprungen
 * (der eindeutige Index fängt auch gleichzeitige Importe ab).
 *
 * Gebucht wird über dieselben Dienste wie in der Oberfläche: Ausgabe
 * (`ausgabeBuchen`, auch aufgeteilt), Auszahlung (`auszahlungBuchen`, auf
 * offene Forderungen verteilt), Umbuchung (`umbuchungBuchen`), Einnahme am
 * Auftrag (`createPayment`) oder ohne Auftrag als Firmenbuchung.
 */
import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "@/db";
import { attributes, dealNumbers, employees, geldImportZeilen, objects, payments, records } from "@/db/schema";
import { importPlanen, planPruefcode, type ImportBuchung, type ImportPlan, type ImportStamm } from "@/lib/geld-import";
import { centZuDezimal } from "@/lib/kosten-aufteilen";
import { GeldFehler } from "@/lib/geld";
import { GeldortBuchungFehler, LohnNichtEingerichtet, type GeldortArt } from "@/lib/geldorte";
import { AusgabeFehler, ausgabeBuchen } from "./ausgabe";
import { AuszahlungFehler, auszahlungBuchen } from "./auszahlung";
import type { DbExecutor } from "./einsatz-personen";
import { assignReceiptNumber, createPayment } from "./financial";
import { geldortFuerBuchung, ladeFirmen, listeGeldorte, startPruefen } from "./geldorte";
import { UmbuchungAbgelehnt, umbuchungBuchen } from "./umbuchung";

/** Deutsche Texte der Dienstfehler, die beim Import vorkommen können (Auszahlung und Umbuchung tragen nur Codes). */
const DIENST_CODE_TEXT: Record<string, string> = {
  BETRAG_UNGUELTIG: "Der Betrag ist ungültig.",
  GELDORT_UNBEKANNT: "Den Geldort gibt es nicht.",
  GELDORT_INAKTIV: "Dieser Geldort ist stillgelegt.",
  ORT_FEHLT: "Es fehlt ein Geldort.",
  ORTE_GLEICH: "Von und nach müssen verschiedene Geldorte sein.",
  ORT_UNBEKANNT: "Diesen Geldort gibt es nicht.",
  ORT_INAKTIV: "Dieser Geldort ist stillgelegt.",
  AUSGLEICH_GLEICHE_FIRMA: "Ein Ausgleich zwischen den Firmen geht nur zwischen Geldorten verschiedener Firmen.",
  ART_UNGUELTIG: "Diese Art von Umbuchung gibt es nicht.",
};

/** Text eines abgelehnten Dienstaufrufs oder null (dann ist es kein Regelfehler, sondern unerwartet). */
export function dienstFehlerText(err: unknown): string | null {
  if (err instanceof AusgabeFehler || err instanceof GeldortBuchungFehler || err instanceof LohnNichtEingerichtet || err instanceof GeldFehler) return err.message;
  if (err instanceof AuszahlungFehler || err instanceof UmbuchungAbgelehnt) return DIENST_CODE_TEXT[err.code] ?? "Die Buchung wurde abgelehnt.";
  return null;
}

export class ImportFehler extends Error {
  constructor(
    readonly code: "GEAENDERT" | "FEHLER_IN_DATEI" | "NICHTS_NEU" | "DOPPELT" | "ZEILE_ABGELEHNT",
    text: string,
  ) {
    super(text);
    this.name = "ImportFehler";
  }
}

/** Firmen, Geldorte (auch stillgelegte, für die Meldung), Personen und lebende Aufträge mit Nummer, Name und Firma. */
export async function importStammLaden(ws: string): Promise<ImportStamm> {
  const [firmen, orte, personen, auftraege] = await Promise.all([
    ladeFirmen(ws),
    listeGeldorte(ws),
    db.select({ id: employees.id, name: employees.name }).from(employees).where(eq(employees.workspaceId, ws)),
    ladeAuftraege(ws),
  ]);
  return {
    firmen,
    orte: orte.map((o) => ({ id: o.id, firmaId: o.operatingCompanyId, name: o.name, art: o.art as GeldortArt, aktiv: o.aktiv })),
    personen: personen.map((p) => ({ id: p.id, name: p.name?.trim() || "" })),
    auftraege,
  };
}

async function ladeAuftraege(ws: string): Promise<ImportStamm["auftraege"]> {
  const [obj] = await db
    .select({ id: objects.id })
    .from(objects)
    .where(and(eq(objects.workspaceId, ws), eq(objects.slug, "deals")))
    .limit(1);
  if (!obj) return [];
  const attrs = await db
    .select({ id: attributes.id, slug: attributes.slug })
    .from(attributes)
    .where(eq(attributes.objectId, obj.id));
  const nameId = attrs.find((a) => a.slug === "name")?.id ?? "-";
  const firmaId = attrs.find((a) => a.slug === "operating_company")?.id ?? "-";
  const rows = await db
    .select({
      id: records.id,
      nummer: dealNumbers.dealNumber,
      name: sql<string | null>`(select v.text_value from record_values v where v.record_id = "records"."id" and v.attribute_id = ${nameId} limit 1)`,
      firmaId: sql<string | null>`(select v.referenced_record_id from record_values v where v.record_id = "records"."id" and v.attribute_id = ${firmaId} limit 1)`,
    })
    .from(records)
    .leftJoin(dealNumbers, and(eq(dealNumbers.dealRecordId, records.id), eq(dealNumbers.workspaceId, ws)))
    .where(and(eq(records.objectId, obj.id), isNull(records.deletedAt)));
  return rows.map((r) => ({ id: r.id, nummer: r.nummer ?? null, name: r.name?.trim() || null, firmaId: r.firmaId ?? null }));
}

async function schonImportiert(ex: DbExecutor, ws: string): Promise<Set<string>> {
  const rows = await ex.select({ p: geldImportZeilen.pruefsumme }).from(geldImportZeilen).where(eq(geldImportZeilen.workspaceId, ws));
  return new Set(rows.map((r) => r.p));
}

export interface ImportVorschau extends ImportPlan {
  /** Mit diesem Code bestätigt die Oberfläche genau diese Datei. */
  pruefcode: string;
}

/** Vorschau: liest nur. */
export async function importPruefen(ws: string, text: string): Promise<ImportVorschau> {
  const [stamm, schon] = await Promise.all([importStammLaden(ws), schonImportiert(db, ws)]);
  const plan = importPlanen(text, stamm, schon);
  return { ...plan, pruefcode: planPruefcode(text, plan) };
}

const zahlweg = (art: GeldortArt | null): string | null =>
  art === "bar" || art === "person" ? "cash" : art === "bank" || art === "paypal" || art === "fremdkonto" ? "bank_transfer" : art ? "other" : null;

async function einnahmeBuchen(tx: DbExecutor, ws: string, b: Extract<ImportBuchung, { art: "einnahme" }>, userId: string | null): Promise<string> {
  const ort = b.geldortId ? await geldortFuerBuchung(ws, b.geldortId, tx) : null;
  if (b.dealId) {
    const row = await createPayment(
      ws,
      b.dealId,
      {
        date: b.datum,
        amount: centZuDezimal(b.betragCents),
        paymentMethod: zahlweg(ort?.art ?? null),
        notes: b.notiz ?? undefined,
        quelle: "hand",
        createdBy: userId,
        geldortId: ort?.id ?? null,
        // Firma des Auftrags (der Plan setzt sie; eine abweichende Spalte Firma ist dort ein Fehler).
        ...(b.firmaId ? { operatingCompanyId: b.firmaId } : {}),
      },
      tx,
    );
    return row.id;
  }
  // Ohne Auftrag wie `createCompanyBooking` (Einnahme), in dieser Transaktion.
  const belegnummer = await assignReceiptNumber(tx, { workspaceId: ws, operatingCompanyId: b.firmaId, year: Number(b.datum.slice(0, 4)), kind: "income" });
  const [row] = await tx
    .insert(payments)
    .values({
      workspaceId: ws,
      dealRecordId: null,
      operatingCompanyId: b.firmaId,
      date: b.datum,
      amount: centZuDezimal(b.betragCents),
      paymentMethod: zahlweg(ort?.art ?? null),
      notes: b.notiz,
      taxTreatment: "betriebseinnahme",
      receiptNumber: belegnummer,
      quelle: "hand",
      createdBy: userId,
      geldortId: ort?.id ?? null,
    })
    .returning({ id: payments.id });
  return row.id;
}

async function zeileBuchen(tx: DbExecutor, ws: string, b: ImportBuchung, userId: string | null): Promise<string> {
  switch (b.art) {
    case "ausgabe":
      return (
        await ausgabeBuchen(
          ws,
          {
            betragCents: b.betragCents,
            kategorie: b.kategorie,
            datum: b.datum,
            geldortId: b.geldortId,
            firmaId: b.firmaId,
            dealId: b.dealId,
            anteile: b.anteile,
            beschreibung: b.notiz,
          },
          userId,
          tx,
        )
      ).id;
    case "auszahlung":
      return (
        await auszahlungBuchen(
          ws,
          { employeeId: b.employeeId, firmaId: b.firmaId, betragCents: b.betragCents, datum: b.datum, geldortId: b.geldortId, notiz: b.notiz },
          userId,
          tx,
        )
      ).ledgerId;
    case "umbuchung":
      return (
        await umbuchungBuchen(
          ws,
          { datum: b.datum, betragCents: b.betragCents, vonGeldortId: b.vonGeldortId, nachGeldortId: b.nachGeldortId, art: b.umbuchungArt, notiz: b.notiz },
          userId,
          tx,
        )
      ).id;
    case "einnahme":
      return einnahmeBuchen(tx, ws, b, userId);
  }
}

export interface ImportErgebnis {
  gebucht: number;
  uebersprungen: number;
  ids: { nr: number; art: ImportBuchung["art"]; id: string }[];
}

/**
 * Bucht die Datei, wenn sie die gezeigte ist (`pruefcode`) und keine Zeile
 * einen Fehler hat. Alles in einer Transaktion: ein Fehler einer Zeile (auch
 * eine Regel des Dienstes, etwa ein inzwischen stillgelegter Geldort) rollt
 * alles zurück. Wirft `ImportFehler` oder die Fehler der Dienste.
 */
export async function importBuchen(ws: string, text: string, pruefcode: string, userId: string | null): Promise<ImportErgebnis> {
  const stamm = await importStammLaden(ws);
  const ergebnis = await db.transaction(async (tx) => {
    await startPruefen(ws, tx);
    // Zwei Importe gleichzeitig: nacheinander, damit die Prüfsummen stimmen.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`geld-import:${ws}`}, 0))`);
    const plan = importPlanen(text, stamm, await schonImportiert(tx, ws));
    // Prüfcode über Datei und Auflösung: andere Datei, geänderte Stammdaten oder inzwischen importierte Zeilen → neu prüfen.
    if (planPruefcode(text, plan) !== pruefcode) {
      throw new ImportFehler("GEAENDERT", "Seit der Vorschau hat sich etwas geändert (Datei, Stammdaten oder schon importierte Zeilen). Nichts gebucht. Bitte neu prüfen.");
    }
    if (plan.dateiFehler.length > 0 || plan.zeilen.some((z) => z.fehler.length > 0)) {
      throw new ImportFehler("FEHLER_IN_DATEI", "Die Datei hat Fehler. Nichts gebucht. Bitte die Vorschau ansehen.");
    }
    if (plan.neu === 0) throw new ImportFehler("NICHTS_NEU", "Alle Zeilen sind schon importiert. Nichts gebucht.");
    const ids: ImportErgebnis["ids"] = [];
    for (const z of plan.zeilen) {
      if (z.schonImportiert || !z.buchung) continue;
      let id: string;
      try {
        id = await zeileBuchen(tx, ws, z.buchung, userId);
      } catch (err) {
        // Regel eines Dienstes (Fixwelle 1, K4): deutscher Text mit Zeilennummer, die Transaktion rollt zurück.
        const text = dienstFehlerText(err);
        if (text) throw new ImportFehler("ZEILE_ABGELEHNT", `Nichts gebucht. Zeile ${z.nr}: ${text}`);
        throw err;
      }
      await tx.insert(geldImportZeilen).values({ workspaceId: ws, pruefsumme: z.pruefsumme, art: z.buchung.art, zielId: id, createdBy: userId });
      ids.push({ nr: z.nr, art: z.buchung.art, id });
    }
    return { gebucht: ids.length, uebersprungen: plan.uebersprungen, ids, plan };
  });
  // Nach dem Commit je Auftrag mit neuer Einnahme die Folgen einer Zahlung wie bei der
  // Handerfassung: „Rechnung offen“ (`aktualisiereWartet`) und `nachZahlung` (bezahlt am,
  // Stufe Bezahlt, Bewertung). Fehler nur loggen, gebucht ist schon (Fixwelle 1, W4).
  const deals = new Set(
    ergebnis.plan.zeilen.flatMap((z) => (z.buchung?.art === "einnahme" && z.buchung.dealId && !z.schonImportiert ? [z.buchung.dealId] : [])),
  );
  if (deals.size > 0) {
    const { aktualisiereWartet } = await import("./wartet");
    const { nachZahlung } = await import("./nach-zahlung");
    for (const d of deals) {
      try {
        await aktualisiereWartet(ws, d);
      } catch (err) {
        console.error("[wartet] nach Import fehlgeschlagen:", err);
      }
      try {
        await nachZahlung(ws, d, userId);
      } catch (err) {
        console.error("[nach-zahlung] nach Import fehlgeschlagen:", err);
      }
    }
  }
  return { gebucht: ergebnis.gebucht, uebersprungen: ergebnis.uebersprungen, ids: ergebnis.ids };
}

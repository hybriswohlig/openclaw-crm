/**
 * Freie Buchungen im Mitarbeiterkonto der neuen Oberfläche (Lohn P1b):
 *
 * - Lohn ohne Auftrag (Bürotag, Schulung): `earning`, `quelle` lohn, ohne
 *   Auftrag, nach Stunden (Satz Arbeit der Person, festgeschrieben in `basis`)
 *   oder als Betrag (Pauschale). Mehrere je Person sind erlaubt (der Teilindex
 *   gilt nur je Auftrag). Danach wird offener Vorschuss verrechnet.
 * - Erstattung (Auslage ohne Beleg-Ausgabe): `reimbursement`, `quelle` auslage,
 *   optional an einem Auftrag. Zählt als Kosten (keine verknüpfte Ausgabe) und
 *   ist eine offene Forderung. Danach wird offener Vorschuss verrechnet.
 * - Sachbezug: `in_kind`, `quelle` sachbezug. Senkt den Saldo wie eine
 *   Auszahlung ohne Geldort und wird wie eine Auszahlung auf offene
 *   Forderungen verteilt (älteste zuerst), der Rest später mit neuen
 *   Forderungen verrechnet. Zählt NICHT in Kosten und Marge (Inhaber).
 *
 * Korrektur und Storno gehen wie bei Lohn über Gegenbuchungen
 * (`lohnStornieren` für Lohn). Vor dem Start bucht nichts. Alles in einer
 * Transaktion mit der Zuordnungssperre der Person und Firma.
 */
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { employeeLedger, employees, ledgerZuordnungen, objects, records } from "@/db/schema";
import { centZuDezimal } from "@/lib/kosten-aufteilen";
import { stundenBetragCents, type LohnBasis } from "@/lib/lohn";
import { verteile } from "@/lib/zuordnung";
import { offeneForderungen, vorschussAnwenden, zuordnungSperren } from "./auszahlung";
import type { DbExecutor } from "./einsatz-personen";
import { startPruefen } from "./geldorte";

export const KONTO_BUCHUNG_ARTEN = ["lohn", "sachbezug", "erstattung"] as const;
export type KontoBuchungArt = (typeof KONTO_BUCHUNG_ARTEN)[number];

/** Obergrenzen: 10 Mio. € und 24 Stunden je Buchung. */
export const KONTO_MAX_CENTS = 1_000_000_000;
export const KONTO_MAX_MIN = 24 * 60;

export interface KontoBuchungEingabe {
  art: KontoBuchungArt;
  employeeId: string;
  firmaId: string;
  /** JJJJ-MM-TT. */
  datum: string;
  /** Betrag in Cent (Sachbezug, Erstattung, Lohn als Betrag). */
  betragCents?: number | null;
  /** Nur Lohn: Arbeitszeit in Minuten (mit dem Satz Arbeit der Person). */
  arbeitMin?: number | null;
  /** Nur Erstattung: optional ein Auftrag. */
  dealId?: string | null;
  notiz?: string | null;
}

export type KontoBuchungFehlerCode =
  | "ART_UNGUELTIG"
  | "DATUM_UNGUELTIG"
  | "BETRAG_UNGUELTIG"
  | "BETRAG_ODER_STUNDEN"
  | "STUNDEN_UNGUELTIG"
  | "KEIN_SATZ"
  | "PERSON_UNBEKANNT"
  | "FIRMA_UNBEKANNT"
  | "AUFTRAG_UNBEKANNT";

export const KONTO_BUCHUNG_TEXT: Record<KontoBuchungFehlerCode, string> = {
  ART_UNGUELTIG: "Diese Art von Buchung gibt es nicht.",
  DATUM_UNGUELTIG: "Das Datum muss JJJJ-MM-TT sein.",
  BETRAG_UNGUELTIG: "Der Betrag muss größer als 0 sein.",
  BETRAG_ODER_STUNDEN: "Lohn braucht entweder Stunden oder einen Betrag, nicht beides.",
  STUNDEN_UNGUELTIG: "Die Stunden müssen über 0 und höchstens 24 sein.",
  KEIN_SATZ: "Für diese Person ist kein Stundensatz hinterlegt.",
  PERSON_UNBEKANNT: "Diese Person gibt es nicht.",
  FIRMA_UNBEKANNT: "Diese Firma gibt es nicht.",
  AUFTRAG_UNBEKANNT: "Diesen Auftrag gibt es nicht.",
};

export class KontoBuchungFehler extends Error {
  readonly code: KontoBuchungFehlerCode;
  constructor(code: KontoBuchungFehlerCode) {
    super(KONTO_BUCHUNG_TEXT[code]);
    this.name = "KontoBuchungFehler";
    this.code = code;
  }
}

function istDatum(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const betragOk = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= KONTO_MAX_CENTS;

/** Reine Prüfung der Form. */
export function pruefeKontoBuchung(e: KontoBuchungEingabe): KontoBuchungFehlerCode | null {
  if (!(KONTO_BUCHUNG_ARTEN as readonly string[]).includes(e.art)) return "ART_UNGUELTIG";
  if (!istDatum(e.datum)) return "DATUM_UNGUELTIG";
  const mitBetrag = e.betragCents !== undefined && e.betragCents !== null;
  const mitStunden = e.arbeitMin !== undefined && e.arbeitMin !== null;
  if (e.art === "lohn") {
    if (mitBetrag === mitStunden) return "BETRAG_ODER_STUNDEN";
    if (mitStunden && (!Number.isInteger(e.arbeitMin) || e.arbeitMin! <= 0 || e.arbeitMin! > KONTO_MAX_MIN)) return "STUNDEN_UNGUELTIG";
    if (mitBetrag && !betragOk(e.betragCents)) return "BETRAG_UNGUELTIG";
    return null;
  }
  if (mitStunden) return "BETRAG_ODER_STUNDEN";
  if (!betragOk(e.betragCents)) return "BETRAG_UNGUELTIG";
  return null;
}

async function imWorkspace(ex: DbExecutor, ws: string, id: string, slug: "operating_companies" | "deals"): Promise<boolean> {
  const [row] = await ex
    .select({ id: records.id })
    .from(records)
    .innerJoin(objects, and(eq(objects.id, records.objectId), eq(objects.workspaceId, ws), eq(objects.slug, slug)))
    .where(and(eq(records.id, id), isNull(records.deletedAt)))
    .limit(1);
  return !!row;
}

export interface KontoGebucht {
  ledgerId: string;
  betragCents: number;
  /** Sachbezug: so viel ging auf offene Forderungen. */
  zugeordnetCents: number;
}

/**
 * Lohn ohne Auftrag, Sachbezug oder Erstattung buchen (siehe Kopf). Wirft
 * `KontoBuchungFehler` oder `LohnNichtEingerichtet`. Mit `ex` in der
 * Transaktion des Aufrufers.
 */
export async function kontoBuchen(ws: string, e: KontoBuchungEingabe, _userId: string | null, ex?: DbExecutor): Promise<KontoGebucht> {
  const f = pruefeKontoBuchung(e);
  if (f) throw new KontoBuchungFehler(f);
  const lauf = async (tx: DbExecutor): Promise<KontoGebucht> => {
    await startPruefen(ws, tx);
    const [person] = await tx
      .select({ id: employees.id, name: employees.name, rateWorkCents: employees.rateWorkCents, rateDriveCents: employees.rateDriveCents })
      .from(employees)
      .where(and(eq(employees.id, e.employeeId), eq(employees.workspaceId, ws)))
      .limit(1);
    if (!person) throw new KontoBuchungFehler("PERSON_UNBEKANNT");
    if (!(await imWorkspace(tx, ws, e.firmaId, "operating_companies"))) throw new KontoBuchungFehler("FIRMA_UNBEKANNT");
    const dealId = e.art === "erstattung" ? (e.dealId ?? null) : null;
    if (dealId && !(await imWorkspace(tx, ws, dealId, "deals"))) throw new KontoBuchungFehler("AUFTRAG_UNBEKANNT");

    await zuordnungSperren(tx, ws, e.employeeId, e.firmaId);
    const notiz = e.notiz?.trim() || null;

    let betragCents: number;
    let basis: LohnBasis | null = null;
    if (e.art === "lohn" && e.arbeitMin) {
      if (!(person.rateWorkCents > 0)) throw new KontoBuchungFehler("KEIN_SATZ");
      basis = { art: "stunden", arbeitMin: e.arbeitMin, fahrtMin: 0, satzArbeitCents: person.rateWorkCents, satzFahrtCents: person.rateDriveCents, herkunft: "manuell" };
      betragCents = stundenBetragCents(basis);
      if (betragCents <= 0) throw new KontoBuchungFehler("BETRAG_UNGUELTIG");
    } else {
      betragCents = e.betragCents!;
      if (e.art === "lohn") basis = { art: "pauschale", betragCents };
    }

    const werte = {
      lohn: { kind: "earning" as const, quelle: "lohn" as const, description: "Lohn ohne Auftrag" },
      erstattung: { kind: "reimbursement" as const, quelle: "auslage" as const, description: "Erstattung" },
      sachbezug: { kind: "in_kind" as const, quelle: "sachbezug" as const, description: "Sachbezug" },
    }[e.art];

    const [zeile] = await tx
      .insert(employeeLedger)
      .values({
        workspaceId: ws,
        employeeId: e.employeeId,
        date: e.datum,
        kind: werte.kind,
        amount: centZuDezimal(betragCents),
        operatingCompanyId: e.firmaId,
        dealRecordId: dealId,
        description: werte.description,
        notes: notiz,
        quelle: werte.quelle,
        basis,
      })
      .returning({ id: employeeLedger.id });

    let zugeordnetCents = 0;
    if (e.art === "sachbezug") {
      // Wie eine Auszahlung ohne Geldort: auf offene Forderungen, älteste zuerst.
      const offen = await offeneForderungen(ws, e.employeeId, e.firmaId, tx);
      const { zuordnungen } = verteile(betragCents, offen);
      if (zuordnungen.length > 0) {
        await tx
          .insert(ledgerZuordnungen)
          .values(zuordnungen.map((z) => ({ workspaceId: ws, auszahlungId: zeile.id, forderungId: z.forderungId, betragCents: z.betragCents })));
        zugeordnetCents = zuordnungen.reduce((s, z) => s + z.betragCents, 0);
      }
    } else {
      // Neue Forderung: offenen Vorschuss (auch Sachbezug-Reste) verrechnen.
      await vorschussAnwenden(ws, e.employeeId, e.firmaId, tx);
    }
    return { ledgerId: zeile.id, betragCents, zugeordnetCents };
  };
  return ex ? lauf(ex) : db.transaction((tx) => lauf(tx));
}

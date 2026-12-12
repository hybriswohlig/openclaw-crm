/**
 * Lohn P1a (Entwurf 4.1 und 4.2): automatischer Lohn je bestätigtem
 * Teammitglied, wenn ein Auftrag auf „Durchgeführt“ wechselt; Korrektur und
 * Storno nur per Gegenzeile; Liste „Zu prüfen“.
 *
 * Gegenzeilen tragen `quelle = 'korrektur'` und einen negativen Betrag, die
 * alte Zeile bekommt `storniert_von_id`. So bleibt je Person und Auftrag
 * höchstens eine aktive Lohn- bzw. Spritgeldzeile (Teilindizes aus 0073).
 * Jede Abfrage ist auf den Workspace beschränkt.
 */
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { employeeLedger, employeeTimeEntries, employees, geldorte, ledgerZuordnungen, lohnEinstellungen, objects, records } from "@/db/schema";
import { berlinDateString } from "@/lib/berlin-date";
import { zeilen } from "@/lib/db-werte";
import type { GeldortArt } from "@/lib/geldorte";
import { centZuDezimal } from "@/lib/kosten-aufteilen";
import { LohnAltauftrag, basisImRahmen, lohnRechnen, stundenBetragCents, type LohnBasis } from "@/lib/lohn";
import { teamLohnLesen, type TeamLohnZeile } from "./einsatz";
import type { DbExecutor } from "./einsatz-personen";
import { vorschussAnwenden, zuordnungenSperren } from "./auszahlung";
import { resolveDealOperatingCompany } from "./financial";
import { auftragsDatum, auftragsDatumSql, lohnZeilenDatum } from "./auftrags-datum";
import { featureStart, startPruefen } from "./geldorte";
import { mitTransaktion } from "./probelauf";
import { ladeDealKopf } from "./kalkulations-ansicht-db";

export interface LohnZeile {
  id: string;
  employeeId: string;
  employeeName: string;
  quelle: "lohn" | "spritgeld";
  betragCents: number;
  basis: LohnBasis | null;
  pruefen: string | null;
  offenCents: number;
  /** Zuordnungen von Auszahlungen, älteste zuerst; `geldortArt` für den Zahlweg („bar“, „Überweisung“). */
  bezahlt: { datum: string; geldortName: string | null; geldortArt: GeldortArt | null; betragCents: number }[];
}

export interface LohnPruefung {
  dealId: string;
  dealName: string;
  employeeId: string;
  employeeName: string;
  /**
   * NICHT_GEBUCHT: Lohn wäre berechenbar, aber es gibt keine Lohnzeile (Lauf fehlt).
   * KEINE_FIRMA: der Auftrag hat keine Firma, darum bucht der Lauf nichts.
   * ALTBUCHUNG: die Person hat an diesem Auftrag schon einen Lohn aus der alten
   * Erfassung (`quelle` leer); der Lauf bucht nichts dazu (nur im Ergebnis des Laufs).
   */
  grund: "KEINE_ZEITEN" | "KEIN_SATZ" | "ABWEICHUNG" | "NEUE_ZEITEN" | "STORNIERT" | "NICHT_GEBUCHT" | "KEINE_FIRMA" | "ALTBUCHUNG";
  /** Bei ALTBUCHUNG die alte Zeile. */
  ledgerId: string | null;
}

/** Wer in einem Lauf wirklich eine Lohn- oder Spritgeldzeile bekommen hat. */
export interface LohnGebuchtFuer {
  employeeId: string;
  employeeName: string;
  /** true, wenn dieser Lauf eine Lohnzeile für die Person eingefügt hat. */
  lohn: boolean;
  /** true, wenn dieser Lauf Spritgeld gebucht hat (mit oder ohne Lohn). */
  spritgeld: boolean;
}

/** Ergebnis des Laufs `lohnFuerAuftragBuchen`. */
export interface LohnLauf {
  gebucht: number;
  uebersprungen: LohnPruefung[];
  gebuchtFuer: LohnGebuchtFuer[];
}

/** Alter Lohn einer Person an einem Auftrag (`quelle` leer, `kind` earning), für die Akte. */
export interface LohnAltbuchung {
  id: string;
  employeeId: string;
  employeeName: string;
  betragCents: number;
  datum: string;
  text: string;
}

/** Spritgeld, wenn die Firma keine Zeile in `lohn_einstellungen` hat. */
export const SPRITGELD_STANDARD_CENTS = 1500;
/** „Zu prüfen“ sucht ungebuchte Teammitglieder in Aufträgen dieser letzten Tage. */
export const PRUEF_TAGE = 60;

/** Mögliche Werte der Spalte `pruefen` (NICHT_GEBUCHT steht nie in einer Zeile). */
const GRUENDE: ReadonlySet<string> = new Set(["KEINE_ZEITEN", "KEIN_SATZ", "ABWEICHUNG", "NEUE_ZEITEN", "STORNIERT"]);

/** `pruefen`-Wert nach „Geprüft, passt“: nichts zu prüfen, und neue Zeiten markieren die Zeile nicht mehr. */
export const PRUEFEN_OK = "OK";

export type LohnFehlerCode =
  | "NICHT_GEFUNDEN"
  | "SCHON_STORNIERT"
  | "NICHT_KORRIGIERBAR"
  | "BETRAG_UNGUELTIG"
  | "GEAENDERT"
  | "AUSSER_RAHMEN"
  | "NUR_VERRINGERN";

/** Text zu `GEAENDERT`: Person oder Firma der Zeile hat sich zwischen Lesen und Sperren geändert. */
export const LOHN_GEAENDERT_TEXT = "Die Buchung wurde gerade geändert. Bitte noch einmal versuchen.";

/** Texte zu den Fehlern der Lohnkorrektur (Route und MCP-Werkzeug). */
export const LOHN_FEHLER_TEXT: Record<LohnFehlerCode, string> = {
  NICHT_GEFUNDEN: "Lohnzeile nicht gefunden.",
  SCHON_STORNIERT: "Die Buchung wurde schon storniert.",
  NICHT_KORRIGIERBAR: "Diese Zeile kannst du so nicht korrigieren. Spritgeld geht nur als Pauschale.",
  BETRAG_UNGUELTIG: "Der neue Betrag muss über 0 liegen. Zum Streichen nimm Stornieren.",
  GEAENDERT: LOHN_GEAENDERT_TEXT,
  AUSSER_RAHMEN: "Die Rechenbasis liegt außerhalb des Rahmens: Pauschale 1 bis 2000 Euro, Minuten 0 bis 1440, Sätze 1 bis 200 Euro je Stunde.",
  NUR_VERRINGERN: "Den Altsaldo kannst du nur verringern: der neue Betrag muss unter dem bisherigen liegen. Zum Streichen nimm Stornieren.",
};

export class LohnFehler extends Error {
  constructor(readonly code: LohnFehlerCode) {
    super(code === "GEAENDERT" ? LOHN_GEAENDERT_TEXT : code);
  }
}

/** numeric(14,2) als Text → Cent, auch negativ (Gegenzeilen). */
// Nicht `euroZuCent`: das lehnt negative Werte ab; bei zwei Nachkommastellen rundet das hier exakt.
function zuCent(betrag: string): number {
  return Math.round(Number(betrag) * 100);
}

/**
 * Minuten aus abgeschlossenen Stempeln: je Eintrag gerundete Dauer minus Pause,
 * mindestens 0. Ohne abgeschlossenen Eintrag `null`.
 */
export function stempelMinuten(eintraege: { startAt: Date; endAt: Date | null; breakMinutes: number }[]): number | null {
  let summe: number | null = null;
  for (const e of eintraege) {
    if (!e.endAt) continue;
    const min = Math.round((e.endAt.getTime() - e.startAt.getTime()) / 60000) - (e.breakMinutes ?? 0);
    summe = (summe ?? 0) + Math.max(0, min);
  }
  return summe;
}

function rechnen(p: TeamLohnZeile, stempelMin: number | null) {
  return lohnRechnen({
    lohnart: p.lohnartOverride ?? p.lohnart,
    pauschaleCents: p.pauschaleOverrideCents ?? p.pauschaleCents,
    satzArbeitCents: p.rateWorkCents,
    satzFahrtCents: p.rateDriveCents,
    planFahrtMin: p.plannedDriveMinutes,
    planArbeitMin: p.plannedWorkMinutes,
    stempelMin,
  });
}

/** Vom Büro vorgegebene Rechenbasis: Stunden immer `herkunft: manuell`, Betrag über 0, sonst KEIN_SATZ. */
function festeBasis(vorgabe: LohnBasis): ReturnType<typeof lohnRechnen> {
  const basis = manuelleBasis(vorgabe);
  if (!basisImRahmen(basis)) throw new LohnFehler("AUSSER_RAHMEN");
  const betragCents = basis.art === "stunden" ? stundenBetragCents(basis) : basis.betragCents;
  if (!Number.isInteger(betragCents) || betragCents <= 0) return { ok: false, grund: "KEIN_SATZ" };
  return { ok: true, betragCents, basis, pruefen: null };
}

/** Rechenbasis einer Eingabe des Büros: Stunden immer mit `herkunft: manuell`. */
function manuelleBasis(b: LohnBasis): LohnBasis {
  return b.art === "stunden"
    ? { art: "stunden", arbeitMin: b.arbeitMin, fahrtMin: b.fahrtMin, satzArbeitCents: b.satzArbeitCents, satzFahrtCents: b.satzFahrtCents, herkunft: "manuell" }
    : { art: "pauschale", betragCents: b.betragCents };
}

/** Stempel je Person an einem Auftrag. */
async function stempelJePerson(ws: string, dealId: string, employeeIds: string[], ex: DbExecutor = db): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  if (employeeIds.length === 0) return out;
  const rows = await ex
    .select({
      employeeId: employeeTimeEntries.employeeId,
      startAt: employeeTimeEntries.startAt,
      endAt: employeeTimeEntries.endAt,
      breakMinutes: employeeTimeEntries.breakMinutes,
    })
    .from(employeeTimeEntries)
    .where(
      and(
        eq(employeeTimeEntries.workspaceId, ws),
        eq(employeeTimeEntries.dealRecordId, dealId),
        inArray(employeeTimeEntries.employeeId, employeeIds)
      )
    );
  for (const id of employeeIds) out.set(id, stempelMinuten(rows.filter((r) => r.employeeId === id)));
  return out;
}

async function spritgeldDerFirma(ws: string, firmaId: string | null): Promise<number> {
  if (!firmaId) return SPRITGELD_STANDARD_CENTS;
  const [row] = await db
    .select({ cents: lohnEinstellungen.spritgeldCents })
    .from(lohnEinstellungen)
    .where(and(eq(lohnEinstellungen.operatingCompanyId, firmaId), eq(lohnEinstellungen.workspaceId, ws)))
    .limit(1);
  return row?.cents ?? SPRITGELD_STANDARD_CENTS;
}

const dealNameAus = (name: string | null | undefined) => name?.trim() || "Ohne Namen";

/** Lebender Deal dieses Workspace (wie `dealImWorkspace`, ohne dessen Routen-Abhängigkeiten). */
async function auftragImWorkspace(ws: string, dealId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: records.id })
    .from(records)
    .innerJoin(objects, eq(objects.id, records.objectId))
    .where(and(eq(records.id, dealId), eq(objects.workspaceId, ws), eq(objects.slug, "deals"), isNull(records.deletedAt)))
    .limit(1);
  return Boolean(row);
}

/**
 * Altbuchungen an einem Auftrag: je Person die älteste Zeile `kind` earning
 * ohne `quelle` (Lohn aus der alten Erfassung). Wer so eine Zeile hat, ist für
 * diesen Auftrag schon bezahlt worden bzw. steckt im Altsaldo: kein neuer Lohn,
 * kein Spritgeld, kein „Lohn noch nicht gebucht“.
 */
async function altbuchungenJe(ex: DbExecutor, ws: string, dealId: string, employeeIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (employeeIds.length === 0) return out;
  const rows = await ex
    .select({ id: employeeLedger.id, employeeId: employeeLedger.employeeId })
    .from(employeeLedger)
    .where(
      and(
        eq(employeeLedger.workspaceId, ws),
        eq(employeeLedger.dealRecordId, dealId),
        inArray(employeeLedger.employeeId, employeeIds),
        eq(employeeLedger.kind, "earning"),
        isNull(employeeLedger.quelle)
      )
    )
    .orderBy(asc(employeeLedger.date), asc(employeeLedger.createdAt), asc(employeeLedger.id));
  for (const r of rows) if (!out.has(r.employeeId)) out.set(r.employeeId, r.id);
  return out;
}

/** Alte Lohnzeilen (`quelle` leer, `kind` earning) eines Auftrags mit Person, für die Akte. */
export async function ladeAltbuchungen(ws: string, dealId: string): Promise<LohnAltbuchung[]> {
  const rows = await db
    .select({
      id: employeeLedger.id,
      employeeId: employeeLedger.employeeId,
      employeeName: employees.name,
      amount: employeeLedger.amount,
      datum: employeeLedger.date,
      description: employeeLedger.description,
    })
    .from(employeeLedger)
    .innerJoin(employees, and(eq(employees.id, employeeLedger.employeeId), eq(employees.workspaceId, ws)))
    .where(
      and(
        eq(employeeLedger.workspaceId, ws),
        eq(employeeLedger.dealRecordId, dealId),
        eq(employeeLedger.kind, "earning"),
        isNull(employeeLedger.quelle)
      )
    )
    .orderBy(asc(employees.name), asc(employeeLedger.date), asc(employeeLedger.id));
  return rows.map((r) => ({
    id: r.id,
    employeeId: r.employeeId,
    employeeName: r.employeeName,
    betragCents: zuCent(r.amount),
    datum: r.datum,
    text: r.description?.trim() || "Lohn (Altbuchung)",
  }));
}

/** Auftragsdatum der Lohnlogik (eine Regel, services/auftrags-datum.ts): `move_date`, Kundenwahl, `move_completed_at`, Anlage. */
export { auftragsDatum };

/**
 * Altauftrag: das Auftragsdatum (`auftragsDatum`) liegt vor dem Starttag der
 * neuen Lohnabrechnung (`featureStart` als Tag in Berlin). Ein Auftrag am
 * Starttag selbst ist normal. Stufe und Stufenzeit spielen keine Rolle: so
 * bleibt ein alter Auftrag alt, egal wie oft seine Stufe wechselt, und ein
 * neuer ist neu, auch wenn er schon vor dem Start geplant war. Ohne Start: false
 * (dann greift vorher `LohnNichtEingerichtet`).
 */
export async function istAltauftrag(ws: string, dealId: string, ex: DbExecutor = db): Promise<boolean> {
  const start = await featureStart(ws, ex);
  if (!start) return false;
  const datum = await auftragsDatum(ws, dealId, ex);
  return datum !== null && datum < berlinDateString(start);
}

/** Was beide Buchungswege je Auftrag brauchen: Name, Firma, Datum, Spritgeld, Stempel. */
async function auftragKontext(ws: string, dealId: string, ids: string[], ex: DbExecutor = db) {
  const [kopf, firmaId, termin, stempel] = await Promise.all([
    ladeDealKopf(ws, dealId),
    resolveDealOperatingCompany(ws, dealId),
    // Datum der Lohn- und Spritgeldzeilen: Termin oder Erledigt-Tag wie im Kalender, sonst der Buchungstag.
    lohnZeilenDatum(ws, dealId).catch(() => null),
    // Stempel in der Transaktion des Aufrufers: so zählen dort gerade eingetragene Zeiten mit.
    stempelJePerson(ws, dealId, ids, ex),
  ]);
  return {
    dealName: dealNameAus(kopf.name),
    datum: termin ?? berlinDateString(),
    firmaId,
    spritgeldCents: await spritgeldDerFirma(ws, firmaId),
    stempel,
  };
}

type AuftragKontext = Awaited<ReturnType<typeof auftragKontext>>;

/** Neue Lohnzeile; der Teilindex lässt nur eine aktive je Person und Auftrag zu. true, wenn eingefügt. */
async function lohnZeileEinfuegen(
  tx: DbExecutor,
  ws: string,
  dealId: string,
  employeeId: string,
  k: AuftragKontext,
  r: { betragCents: number; basis: LohnBasis; pruefen: string | null }
): Promise<boolean> {
  const neu = await tx
    .insert(employeeLedger)
    .values({
      workspaceId: ws,
      employeeId,
      date: k.datum,
      kind: "earning",
      amount: centZuDezimal(r.betragCents),
      operatingCompanyId: k.firmaId,
      dealRecordId: dealId,
      description: `Lohn ${k.dealName}`,
      quelle: "lohn",
      basis: r.basis,
      pruefen: r.pruefen,
    })
    .onConflictDoNothing({
      target: [employeeLedger.employeeId, employeeLedger.dealRecordId],
      where: sql.raw(`quelle = 'lohn' AND storniert_von_id IS NULL`),
    })
    .returning({ id: employeeLedger.id });
  if (neu.length === 0) return false;
  // Neue Forderung: offenen Vorschuss dieser Person und Firma verrechnen.
  if (k.firmaId) await vorschussAnwenden(ws, employeeId, k.firmaId, tx);
  return true;
}

/**
 * Neue Spritgeldzeile, höchstens eine aktive je Person und Auftrag. true, wenn
 * eingefügt. Spritgeld 0 (oder weniger) heißt „aus“: dann keine Zeile.
 */
async function spritgeldEinfuegen(tx: DbExecutor, ws: string, dealId: string, employeeId: string, k: AuftragKontext): Promise<boolean> {
  if (k.spritgeldCents <= 0) return false;
  const neu = await tx
    .insert(employeeLedger)
    .values({
      workspaceId: ws,
      employeeId,
      date: k.datum,
      kind: "earning",
      amount: centZuDezimal(k.spritgeldCents),
      operatingCompanyId: k.firmaId,
      dealRecordId: dealId,
      description: `Spritgeld ${k.dealName}`,
      quelle: "spritgeld",
      basis: { art: "pauschale", betragCents: k.spritgeldCents } satisfies LohnBasis,
    })
    .onConflictDoNothing({
      target: [employeeLedger.employeeId, employeeLedger.dealRecordId],
      where: sql.raw(`quelle = 'spritgeld' AND storniert_von_id IS NULL`),
    })
    .returning({ id: employeeLedger.id });
  if (neu.length === 0) return false;
  // Neue Forderung: offenen Vorschuss dieser Person und Firma verrechnen.
  if (k.firmaId) await vorschussAnwenden(ws, employeeId, k.firmaId, tx);
  return true;
}

/**
 * Bucht Lohn (und Spritgeld bei „ist gefahren“) für das bestätigte Team.
 * Idempotent über die Teilindizes. Eine schon aktive Lohnzeile wird nie still
 * geändert: weicht der neu gerechnete Betrag ab, nur `pruefen = NEUE_ZEITEN`
 * (außer die Zeile stammt aus einer Korrektur). Wurde die Lohnzeile storniert,
 * bucht ein erneuter Lauf nicht wieder, sondern meldet `STORNIERT`. Wer am
 * Auftrag eine Altbuchung hat (alter Lohn ohne `quelle`), bekommt weder Lohn
 * noch Spritgeld (`ALTBUCHUNG`). Ohne Firma am Auftrag bucht der Lauf nichts
 * (`KEINE_FIRMA`). `gebuchtFuer`: wer in diesem Lauf wirklich eine Zeile bekam.
 * Vor dem Start der neuen Logik (`featureStart` null) wirft der Lauf
 * `LohnNichtEingerichtet`, ohne etwas zu buchen. Auf einem Altauftrag
 * (`istAltauftrag`) ohne `bestaetigt` wirft er `LohnAltauftrag`. Mit `ex`
 * läuft der Lauf in der Transaktion des Aufrufers (Team und Stempel inklusive).
 */
export async function lohnFuerAuftragBuchen(
  ws: string,
  dealId: string,
  _userId: string | null,
  opts: { bestaetigt?: boolean } = {},
  ex?: DbExecutor
): Promise<LohnLauf> {
  const uebersprungen: LohnPruefung[] = [];
  const gebuchtFuer: LohnGebuchtFuer[] = [];
  if (!(await auftragImWorkspace(ws, dealId))) return { gebucht: 0, uebersprungen, gebuchtFuer };
  // Vor dem Start (kein echter Geldort) bucht der Lauf nichts: `LohnNichtEingerichtet`.
  await startPruefen(ws);
  // Altauftrag nur mit Bestätigung (der Hook bestätigt nie): `LohnAltauftrag`.
  if (!opts.bestaetigt && (await istAltauftrag(ws, dealId))) throw new LohnAltauftrag();
  const team = await teamLohnLesen(ws, dealId, ex);
  if (team.length === 0) return { gebucht: 0, uebersprungen, gebuchtFuer };

  const ids = team.map((p) => p.employeeId);
  const k = await auftragKontext(ws, dealId, ids, ex);
  const { dealName } = k;

  let gebucht = 0;
  await mitTransaktion(ex, async (tx) => {
    // Vor jedem Schreiben alle Personen sperren, sortiert wie die Sammelauszahlung. Sonst
    // nähme der Lauf die Sperren erst beim Einfügen in Teamreihenfolge (Verklemmung mit
    // Sammelauszahlung oder Korrektur, und der ganze Lauf fiele aus).
    if (k.firmaId) await zuordnungenSperren(tx, ws, ids, k.firmaId);
    const vorhanden = await tx
      .select({
        id: employeeLedger.id,
        employeeId: employeeLedger.employeeId,
        quelle: employeeLedger.quelle,
        amount: employeeLedger.amount,
        storniertVonId: employeeLedger.storniertVonId,
        ersetztId: employeeLedger.ersetztId,
        pruefen: employeeLedger.pruefen,
      })
      .from(employeeLedger)
      .where(
        and(
          eq(employeeLedger.workspaceId, ws),
          eq(employeeLedger.dealRecordId, dealId),
          inArray(employeeLedger.employeeId, ids),
          inArray(employeeLedger.quelle, ["lohn", "spritgeld"])
        )
      )
      .orderBy(desc(employeeLedger.createdAt), desc(employeeLedger.id));
    const alt = await altbuchungenJe(tx, ws, dealId, ids);

    for (const p of team) {
      const eigene = vorhanden.filter((z) => z.employeeId === p.employeeId);
      const aktiv = eigene.find((z) => z.quelle === "lohn" && z.storniertVonId === null);
      const storniert = eigene.find((z) => z.quelle === "lohn" && z.storniertVonId !== null);
      const altId = alt.get(p.employeeId) ?? null;
      const r = rechnen(p, k.stempel.get(p.employeeId) ?? null);
      const melden = (grund: LohnPruefung["grund"], ledgerId: string | null) =>
        uebersprungen.push({ dealId, dealName, employeeId: p.employeeId, employeeName: p.name, grund, ledgerId });
      let lohnGebucht = false;
      let spritGebucht = false;

      if (aktiv) {
        // Korrigierte Zeilen (ersetzt_id) hat das Büro festgelegt; neue Zeiten ändern daran nichts.
        // „Geprüft“ (PRUEFEN_OK) bleibt geprüft, auch wenn die Zeiten weiter abweichen.
        // Ohne Firma keine Sperre, darum dann auch keine Markierung.
        if (k.firmaId && r.ok && aktiv.ersetztId === null && aktiv.pruefen !== PRUEFEN_OK && zuCent(aktiv.amount) !== r.betragCents) {
          let markiert = aktiv.pruefen === "NEUE_ZEITEN";
          if (!markiert) {
            // „Geprüft“ kann zwischen Lesen und Schreiben gesetzt worden sein (lohnGeprueft sperrt
            // nicht); dann bleibt OK stehen und die Zeile wird nicht gemeldet.
            const getroffen = await tx
              .update(employeeLedger)
              .set({ pruefen: "NEUE_ZEITEN", updatedAt: new Date() })
              .where(
                and(
                  eq(employeeLedger.id, aktiv.id),
                  eq(employeeLedger.workspaceId, ws),
                  isNull(employeeLedger.storniertVonId),
                  sql`${employeeLedger.pruefen} IS DISTINCT FROM ${PRUEFEN_OK}`
                )
              )
              .returning({ id: employeeLedger.id });
            markiert = getroffen.length > 0;
          }
          if (markiert) melden("NEUE_ZEITEN", aktiv.id);
        }
      } else if (storniert) {
        melden("STORNIERT", storniert.id);
      } else if (altId) {
        melden("ALTBUCHUNG", altId);
      } else if (!k.firmaId) {
        melden("KEINE_FIRMA", null);
      } else if (!r.ok) {
        melden(r.grund, null);
      } else if (await lohnZeileEinfuegen(tx, ws, dealId, p.employeeId, k, r)) {
        gebucht++;
        lohnGebucht = true;
      }

      // Spritgeld: nur einmal je Person und Auftrag; eine stornierte Zeile bleibt storniert.
      // Spritgeld 0 bucht nichts (prüft `spritgeldEinfuegen`). Altbuchung oder keine Firma: nie.
      if (k.firmaId && !altId && p.istGefahren && !eigene.some((z) => z.quelle === "spritgeld")) {
        if (await spritgeldEinfuegen(tx, ws, dealId, p.employeeId, k)) {
          gebucht++;
          spritGebucht = true;
        }
      }
      if (lohnGebucht || spritGebucht) gebuchtFuer.push({ employeeId: p.employeeId, employeeName: p.name, lohn: lohnGebucht, spritgeld: spritGebucht });
    }
  });
  return { gebucht, uebersprungen, gebuchtFuer };
}

/**
 * Bucht eine Person bewusst (neu): Lohn für genau dieses bestätigte
 * Teammitglied, gerechnet und eingefügt wie im normalen Lauf. Spritgeld bei
 * „ist gefahren“ nach derselben Regel wie dort: nur, wenn es für Person und
 * Auftrag noch gar keine Spritgeldzeile gibt (eine stornierte bleibt
 * storniert) und das Spritgeld der Firma über 0 liegt. Stornierte Zeilen
 * bleiben, wie sie sind. Gibt es schon eine aktive Lohnzeile, passiert nichts
 * (`SCHON_GEBUCHT`); ebenso bei einer Altbuchung der Person an diesem Auftrag
 * (`ALTBUCHUNG`) und bei einem Auftrag ohne Firma (`KEINE_FIRMA`). Vor dem
 * Start wirft er `LohnNichtEingerichtet`, auf einem Altauftrag ohne
 * `bestaetigt` `LohnAltauftrag`.
 * `spritgeld`: true, wenn dieser Aufruf Spritgeld gebucht hat.
 * `basis` (P3): statt aus Stempel oder Plan zu rechnen, genau diese
 * Rechenbasis buchen (Stunden immer `herkunft: manuell`); alle anderen Regeln
 * bleiben. Mit `ex` läuft alles in der Transaktion des Aufrufers.
 */
export async function lohnErneutBuchen(
  ws: string,
  dealId: string,
  employeeId: string,
  _userId: string | null,
  opts: { bestaetigt?: boolean; basis?: LohnBasis } = {},
  ex?: DbExecutor
): Promise<{ gebucht: boolean; spritgeld: boolean; grund?: "KEINE_ZEITEN" | "KEIN_SATZ" | "SCHON_GEBUCHT" | "NICHT_IM_TEAM" | "ALTBUCHUNG" | "KEINE_FIRMA" }> {
  if (!(await auftragImWorkspace(ws, dealId))) return { gebucht: false, spritgeld: false, grund: "NICHT_IM_TEAM" };
  await startPruefen(ws);
  if (!opts.bestaetigt && (await istAltauftrag(ws, dealId))) throw new LohnAltauftrag();
  const p = (await teamLohnLesen(ws, dealId, ex)).find((t) => t.employeeId === employeeId);
  if (!p) return { gebucht: false, spritgeld: false, grund: "NICHT_IM_TEAM" };

  const k = await auftragKontext(ws, dealId, [employeeId], ex);
  const r = opts.basis ? festeBasis(opts.basis) : rechnen(p, k.stempel.get(employeeId) ?? null);

  return mitTransaktion(ex, async (tx) => {
    // Sperre vor jedem Schreiben, wie im normalen Lauf.
    if (k.firmaId) await zuordnungenSperren(tx, ws, [employeeId], k.firmaId);
    const [aktiv] = await tx
      .select({ id: employeeLedger.id })
      .from(employeeLedger)
      .where(
        and(
          eq(employeeLedger.workspaceId, ws),
          eq(employeeLedger.dealRecordId, dealId),
          eq(employeeLedger.employeeId, employeeId),
          eq(employeeLedger.quelle, "lohn"),
          isNull(employeeLedger.storniertVonId)
        )
      )
      .limit(1);
    if (aktiv) return { gebucht: false, spritgeld: false, grund: "SCHON_GEBUCHT" as const };
    // Alter Lohn an diesem Auftrag steckt schon im Altsaldo: nichts dazubuchen.
    if ((await altbuchungenJe(tx, ws, dealId, [employeeId])).size > 0) return { gebucht: false, spritgeld: false, grund: "ALTBUCHUNG" as const };
    if (!k.firmaId) return { gebucht: false, spritgeld: false, grund: "KEINE_FIRMA" as const };
    if (!r.ok) return { gebucht: false, spritgeld: false, grund: r.grund };
    // Parallel schon gebucht: der Teilindex lässt die zweite Zeile nicht zu.
    if (!(await lohnZeileEinfuegen(tx, ws, dealId, employeeId, k, r))) return { gebucht: false, spritgeld: false, grund: "SCHON_GEBUCHT" as const };
    let spritgeld = false;
    if (p.istGefahren) {
      // Wie im normalen Lauf: jede Spritgeldzeile zählt, auch eine stornierte.
      const [sprit] = await tx
        .select({ id: employeeLedger.id })
        .from(employeeLedger)
        .where(
          and(
            eq(employeeLedger.workspaceId, ws),
            eq(employeeLedger.dealRecordId, dealId),
            eq(employeeLedger.employeeId, employeeId),
            eq(employeeLedger.quelle, "spritgeld")
          )
        )
        .limit(1);
      if (!sprit) spritgeld = await spritgeldEinfuegen(tx, ws, dealId, employeeId, k);
    }
    return { gebucht: true, spritgeld };
  });
}

/**
 * „Geprüft, passt“: setzt `pruefen` einer aktiven Lohn- oder Spritgeldzeile auf
 * `PRUEFEN_OK`. Leser behandeln das wie „nichts zu prüfen“, und ein späterer
 * Lauf markiert die Zeile nicht wieder mit NEUE_ZEITEN. Nur die Markierung, der
 * Betrag bleibt; darum keine Gegenzeile. true, wenn eine aktive Zeile dieses
 * Workspace getroffen wurde.
 */
export async function lohnGeprueft(ws: string, ledgerId: string): Promise<boolean> {
  const rows = await db
    .update(employeeLedger)
    .set({ pruefen: PRUEFEN_OK, updatedAt: new Date() })
    .where(
      and(
        eq(employeeLedger.id, ledgerId),
        eq(employeeLedger.workspaceId, ws),
        isNull(employeeLedger.storniertVonId),
        inArray(employeeLedger.quelle, ["lohn", "spritgeld"])
      )
    )
    .returning({ id: employeeLedger.id });
  return rows.length > 0;
}

/** Herkünfte, die Lohnkorrektur und Lohnstorno zurückbuchen. */
const LOHN_QUELLEN: ReadonlySet<string> = new Set(["lohn", "spritgeld"]);
/** Herkunft des Altsaldos (Übertrag beim Start, `lib/geld-uebertrag.ts`). */
const ALTSALDO_QUELLEN: ReadonlySet<string> = new Set(["uebertrag"]);

/**
 * Gegenzeile zur aktiven Zeile (Lohn, Spritgeld oder Altsaldo, je nach
 * `erlaubt`), alte Zeile als storniert markieren, bei `neu` eine Ersatzzeile
 * anlegen und die Zuordnungen der alten Zeile umhängen (älteste zuerst),
 * soweit der neue Betrag reicht. Den Rest kürzen bzw. entfernen: die
 * Auszahlung behält dann einen unzugeordneten Rest (Vorschuss), den
 * `vorschussAnwenden` am Ende mit anderen offenen Forderungen verrechnet.
 * Eine Forderung (earning) hängt ihre Zuordnungen auf der Forderungsseite um,
 * eine Altsaldo-Zahlung (payment `uebertrag`) auf der Auszahlungsseite.
 * Einzige Stelle, die Zuordnungen umhängt oder löscht (neue legt
 * services/auszahlung.ts an, das Storno einer Auszahlung löscht ihre eigenen).
 * `notiz` steht an der Gegenzeile (Grund). Läuft in der Transaktion des Aufrufers.
 */
async function gegenbuchen(
  tx: DbExecutor,
  ws: string,
  ledgerId: string,
  neu: { betragCents: number; basis: LohnBasis | null } | null,
  erlaubt: ReadonlySet<string> = LOHN_QUELLEN,
  notiz: string | null = null
): Promise<string | null> {
  // Erst Person und Firma lesen und die Zuordnungssperre nehmen, dann die Zeile sperren:
  // gleiche Reihenfolge wie bei Auszahlungen, so ordnet keine gleichzeitige Auszahlung
  // auf die Zeile zu, die hier gerade storniert wird.
  const [kopf] = await tx
    .select({ employeeId: employeeLedger.employeeId, firmaId: employeeLedger.operatingCompanyId })
    .from(employeeLedger)
    .where(and(eq(employeeLedger.id, ledgerId), eq(employeeLedger.workspaceId, ws)))
    .limit(1);
  if (!kopf) throw new LohnFehler("NICHT_GEFUNDEN");
  if (kopf.firmaId) await zuordnungenSperren(tx, ws, [kopf.employeeId], kopf.firmaId);
  const [alt] = await tx
    .select()
    .from(employeeLedger)
    .where(and(eq(employeeLedger.id, ledgerId), eq(employeeLedger.workspaceId, ws)))
    .limit(1)
    .for("update");
  if (!alt) throw new LohnFehler("NICHT_GEFUNDEN");
  // Die Sperre gilt der Person und Firma von vorhin. Hat sich eins davon inzwischen geändert,
  // abbrechen (die Transaktion rollt zurück), statt unter der falschen Sperre weiterzubuchen.
  if (alt.employeeId !== kopf.employeeId || alt.operatingCompanyId !== kopf.firmaId) throw new LohnFehler("GEAENDERT");
  if (!alt.quelle || !erlaubt.has(alt.quelle)) throw new LohnFehler("NICHT_KORRIGIERBAR");
  if (alt.storniertVonId) throw new LohnFehler("SCHON_STORNIERT");
  if (neu && alt.quelle === "spritgeld" && neu.basis?.art !== "pauschale") throw new LohnFehler("NICHT_KORRIGIERBAR");
  // Altsaldo nur verringern: ein höherer Betrag schüfe ohne Geldfluss neue Forderung oder neuen Vorschuss.
  if (neu && alt.quelle === "uebertrag" && neu.betragCents >= zuCent(alt.amount)) throw new LohnFehler("NUR_VERRINGERN");

  const gemeinsam = {
    workspaceId: ws,
    employeeId: alt.employeeId,
    kind: alt.kind,
    operatingCompanyId: alt.operatingCompanyId,
    payingOperatingCompanyId: alt.payingOperatingCompanyId,
    dealRecordId: alt.dealRecordId,
    isTaxDeductible: alt.isTaxDeductible,
  };
  const [gegen] = await tx
    .insert(employeeLedger)
    .values({
      ...gemeinsam,
      // Datum der stornierten Zeile, nicht der Tag der Korrektur: die Statistik ordnet jede
      // Zeile nach ihrem eigenen Datum zu. Stünde die Gegenzeile im Folgemonat, zählte der
      // alte Monat den Betrag doppelt (alt + Ersatz) und der neue Monat ginge ins Minus.
      // So heben sich Zeile und Gegenzeile im selben Zeitraum auf; `createdAt` zeigt die
      // echte Zeit der Korrektur.
      date: alt.date,
      amount: centZuDezimal(-zuCent(alt.amount)),
      description: `${neu ? "Korrektur" : "Storno"}: ${alt.description ?? ""}`.trim(),
      notes: notiz?.trim() || null,
      quelle: "korrektur",
      ersetztId: alt.id,
    })
    .returning({ id: employeeLedger.id });
  await tx
    .update(employeeLedger)
    .set({ storniertVonId: gegen.id, updatedAt: new Date() })
    .where(and(eq(employeeLedger.id, alt.id), eq(employeeLedger.workspaceId, ws)));

  let neuId: string | null = null;
  if (neu) {
    const [ersatz] = await tx
      .insert(employeeLedger)
      .values({
        ...gemeinsam,
        // Datum des Auftrags bleibt, wie bei der Gegenzeile.
        date: alt.date,
        amount: centZuDezimal(neu.betragCents),
        description: alt.description,
        quelle: alt.quelle,
        basis: neu.basis,
        pruefen: null,
        ersetztId: alt.id,
      })
      .returning({ id: employeeLedger.id });
    neuId = ersatz.id;
  }

  // Forderung: Zuordnungen, die auf sie zeigen (älteste Auszahlung zuerst). Altsaldo-Zahlung:
  // Zuordnungen, die von ihr ausgehen (älteste Forderung zuerst).
  const zahlung = alt.kind === "payment";
  const eigeneSeite = zahlung ? ledgerZuordnungen.auszahlungId : ledgerZuordnungen.forderungId;
  const andereSeite = zahlung ? ledgerZuordnungen.forderungId : ledgerZuordnungen.auszahlungId;
  const zuordnungen = await tx
    .select({ id: ledgerZuordnungen.id, betragCents: ledgerZuordnungen.betragCents })
    .from(ledgerZuordnungen)
    .innerJoin(employeeLedger, eq(employeeLedger.id, andereSeite))
    .where(and(eq(eigeneSeite, alt.id), eq(ledgerZuordnungen.workspaceId, ws)))
    .orderBy(asc(employeeLedger.date), asc(ledgerZuordnungen.createdAt), asc(ledgerZuordnungen.id));
  let rest = neu ? neu.betragCents : 0;
  for (const z of zuordnungen) {
    const betrag = Math.min(z.betragCents, rest);
    if (neuId && betrag > 0) {
      await tx
        .update(ledgerZuordnungen)
        .set({ ...(zahlung ? { auszahlungId: neuId } : { forderungId: neuId }), betragCents: betrag })
        .where(and(eq(ledgerZuordnungen.id, z.id), eq(ledgerZuordnungen.workspaceId, ws)));
      rest -= betrag;
    } else {
      await tx.delete(ledgerZuordnungen).where(and(eq(ledgerZuordnungen.id, z.id), eq(ledgerZuordnungen.workspaceId, ws)));
    }
  }
  // Erst nach dem Umhängen: freigewordene Reste (Korrektur nach unten, Storno) und der
  // noch offene Teil einer Ersatzzeile werden mit offenem Vorschuss verrechnet. Vorher
  // würde die Ersatzzeile doppelt bedient.
  if (alt.operatingCompanyId) await vorschussAnwenden(ws, alt.employeeId, alt.operatingCompanyId, tx);
  return neuId;
}

/**
 * Neue Rechenbasis für eine aktive Lohn- oder Spritgeldzeile (Stunden immer
 * `herkunft: manuell`). `notiz` steht an der Gegenzeile. Mit `ex` in der
 * Transaktion des Aufrufers.
 */
export async function lohnKorrigieren(
  ws: string,
  ledgerId: string,
  neu: { basis: LohnBasis },
  _userId: string | null,
  opts: { notiz?: string | null } = {},
  ex?: DbExecutor
): Promise<{ neuId: string }> {
  const basis = manuelleBasis(neu.basis);
  if (!basisImRahmen(basis)) throw new LohnFehler("AUSSER_RAHMEN");
  const betragCents = basis.art === "stunden" ? stundenBetragCents(basis) : basis.betragCents;
  if (!Number.isInteger(betragCents) || betragCents <= 0) throw new LohnFehler("BETRAG_UNGUELTIG");
  const neuId = await mitTransaktion(ex, (tx) => gegenbuchen(tx, ws, ledgerId, { betragCents, basis }, LOHN_QUELLEN, opts.notiz ?? null));
  return { neuId: neuId! };
}

/** Wie Korrektur ohne Ersatzzeile; alle Zuordnungen der Zeile fallen weg. */
export async function lohnStornieren(
  ws: string,
  ledgerId: string,
  _userId: string | null,
  opts: { notiz?: string | null } = {},
  ex?: DbExecutor
): Promise<void> {
  await mitTransaktion(ex, (tx) => gegenbuchen(tx, ws, ledgerId, null, LOHN_QUELLEN, opts.notiz ?? null));
}

/**
 * Altsaldo (Zeile `quelle` uebertrag, „Altsaldo bis …“) ganz oder teilweise
 * zurücknehmen, etwa weil die Person längst bezahlt war. Gegenzeile mit
 * negativem Betrag (`korrektur`, `ersetzt_id` auf den Übertrag), bei
 * `neuBetragCents` (über 0, unter dem bisherigen Betrag) eine Ersatzzeile (`uebertrag`), sonst
 * Storno. Kein Geldort: es geht kein Geld weg, und die Bewegungen zählen die
 * Gegenzeile nicht (`auszahlungBewegtGeld`: Gegenzeile eines Übertrags).
 * Zuordnungen wandern wie bei der Lohnkorrektur mit, soweit der neue Betrag
 * reicht. Die Gegenbuchung des Starts (`korrektur` ohne `ersetzt_id`) bleibt
 * unberührt. Fehler: `LohnFehler` (NICHT_GEFUNDEN, NICHT_KORRIGIERBAR,
 * SCHON_STORNIERT, BETRAG_UNGUELTIG, GEAENDERT).
 */
export async function altsaldoKorrigieren(
  ws: string,
  ledgerId: string,
  neuBetragCents: number | null,
  _userId: string | null,
  opts: { notiz?: string | null } = {},
  ex?: DbExecutor
): Promise<{ neuId: string | null }> {
  if (neuBetragCents !== null && (!Number.isInteger(neuBetragCents) || neuBetragCents < 0)) {
    throw new LohnFehler("BETRAG_UNGUELTIG");
  }
  // 0 heißt: ganz weg (Storno); höher als bisher lehnt `gegenbuchen` ab (NUR_VERRINGERN).
  const neu = neuBetragCents === null || neuBetragCents === 0 ? null : { betragCents: neuBetragCents, basis: null };
  const neuId = await mitTransaktion(ex, (tx) => gegenbuchen(tx, ws, ledgerId, neu, ALTSALDO_QUELLEN, opts.notiz ?? null));
  return { neuId };
}

/** Aktive Lohn- und Spritgeldzeilen eines Auftrags mit offenem Rest und Zahlungen (mit `ex` in dessen Transaktion). */
export async function ladeLohnZeilen(ws: string, dealId: string, ex: DbExecutor = db): Promise<LohnZeile[]> {
  const rows = await ex
    .select({
      id: employeeLedger.id,
      employeeId: employeeLedger.employeeId,
      employeeName: employees.name,
      quelle: employeeLedger.quelle,
      amount: employeeLedger.amount,
      basis: employeeLedger.basis,
      pruefen: employeeLedger.pruefen,
    })
    .from(employeeLedger)
    .innerJoin(employees, and(eq(employees.id, employeeLedger.employeeId), eq(employees.workspaceId, ws)))
    .where(
      and(
        eq(employeeLedger.workspaceId, ws),
        eq(employeeLedger.dealRecordId, dealId),
        isNull(employeeLedger.storniertVonId),
        inArray(employeeLedger.quelle, ["lohn", "spritgeld"])
      )
    )
    .orderBy(asc(employees.name), asc(employeeLedger.quelle), asc(employeeLedger.id));
  if (rows.length === 0) return [];

  const zuo = await ex
    .select({
      forderungId: ledgerZuordnungen.forderungId,
      betragCents: ledgerZuordnungen.betragCents,
      datum: employeeLedger.date,
      geldortName: geldorte.name,
      geldortArt: geldorte.art,
    })
    .from(ledgerZuordnungen)
    .innerJoin(employeeLedger, and(eq(employeeLedger.id, ledgerZuordnungen.auszahlungId), eq(employeeLedger.workspaceId, ws)))
    .leftJoin(geldorte, and(eq(geldorte.id, employeeLedger.geldortId), eq(geldorte.workspaceId, ws)))
    .where(
      and(
        eq(ledgerZuordnungen.workspaceId, ws),
        inArray(
          ledgerZuordnungen.forderungId,
          rows.map((r) => r.id)
        )
      )
    )
    .orderBy(asc(employeeLedger.date), asc(ledgerZuordnungen.createdAt), asc(ledgerZuordnungen.id));

  return rows.map((r) => {
    const bezahlt = zuo
      .filter((z) => z.forderungId === r.id)
      .map((z) => ({ datum: z.datum, geldortName: z.geldortName ?? null, geldortArt: z.geldortArt ?? null, betragCents: z.betragCents }));
    const betragCents = zuCent(r.amount);
    return {
      id: r.id,
      employeeId: r.employeeId,
      employeeName: r.employeeName,
      quelle: r.quelle as "lohn" | "spritgeld",
      betragCents,
      basis: (r.basis ?? null) as LohnBasis | null,
      pruefen: r.pruefen === PRUEFEN_OK ? null : r.pruefen,
      offenCents: betragCents - bezahlt.reduce((s, z) => s + z.betragCents, 0),
      bezahlt,
    };
  });
}

/**
 * „Zu prüfen“: aktive, markierte Lohn- und Spritgeldzeilen; dazu bestätigte
 * Teammitglieder ohne Lohnzeile in Aufträgen „Durchgeführt“ oder „Bezahlt“
 * (siehe Fenster unten): mit dem Grund aus `lohnRechnen`,
 * oder `NICHT_GEBUCHT`, wenn der Lohn berechenbar wäre (Lauf fehlt, etwa weil
 * der Auftrag direkt auf „Bezahlt“ ging). Wer eine stornierte Lohnzeile hat,
 * erscheint dort nicht (bewusst storniert). Mit `dealId` nur dieser Auftrag
 * (in beiden Abfragen per SQL eingegrenzt, für die Akte).
 *
 * Personen ohne Lohnzeile erscheinen nur für Aufträge, die keine Altaufträge
 * sind (Auftragsdatum `auftragsDatumSql` ab dem Starttag, wie `istAltauftrag`),
 * und nur, wenn der spätere von Auftragsdatum und Tag der heutigen Stufe in den
 * letzten 60 Tagen liegt; ohne Start gar nicht. Auch „direkt auf Bezahlt“ (der
 * Hook lief nie) und spät abgerechnete Aufträge erscheinen so als NICHT_GEBUCHT. Wer eine Altbuchung am Auftrag hat (alter Lohn ohne
 * `quelle`), erscheint nie. Auftrag ohne Firma: Grund `KEINE_FIRMA`.
 */
export async function ladePruefliste(ws: string, dealId?: string, jetzt: Date = new Date()): Promise<LohnPruefung[]> {
  const markiert = await db
    .select({
      id: employeeLedger.id,
      dealId: employeeLedger.dealRecordId,
      employeeId: employeeLedger.employeeId,
      employeeName: employees.name,
      pruefen: employeeLedger.pruefen,
    })
    .from(employeeLedger)
    .innerJoin(employees, and(eq(employees.id, employeeLedger.employeeId), eq(employees.workspaceId, ws)))
    .where(
      and(
        eq(employeeLedger.workspaceId, ws),
        isNull(employeeLedger.storniertVonId),
        isNotNull(employeeLedger.pruefen),
        ne(employeeLedger.pruefen, PRUEFEN_OK),
        dealId ? eq(employeeLedger.dealRecordId, dealId) : isNotNull(employeeLedger.dealRecordId),
        inArray(employeeLedger.quelle, ["lohn", "spritgeld"])
      )
    );

  const start = await featureStart(ws);
  // Nicht-Altauftrag: Auftragsdatum ab dem Starttag. Fenster: der spätere von Auftragsdatum und dem Tag,
  // an dem die heutige Stufe betreten wurde, liegt in den letzten 60 Tagen (die Stufenzeit zählt nur fürs
  // Fenster, nie für alt oder neu). So erscheint auch ein Auftrag, der erst Monate später abgerechnet wird.
  const startTag = start ? berlinDateString(start) : null;
  const grenzeTag = berlinDateString(new Date(jetzt.getTime() - PRUEF_TAGE * 24 * 60 * 60 * 1000));
  const kandidaten = !startTag
    ? []
    : zeilen<{ deal_id: string; employee_id: string }>(
        await db.execute(sql`
      SELECT DISTINCT x.deal_id, x.employee_id FROM (
        SELECT de.deal_record_id AS deal_id, de.employee_id AS employee_id,
          ${auftragsDatumSql(ws, "r")} AS datum,
          to_char((COALESCE(w.stage_entered_at, r.updated_at) AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Berlin', 'YYYY-MM-DD') AS stufe_tag
        FROM deal_employees de
        INNER JOIN employees e ON e.id = de.employee_id AND e.workspace_id = ${ws}
        INNER JOIN records r ON r.id = de.deal_record_id AND r.deleted_at IS NULL
        INNER JOIN objects o ON o.id = r.object_id AND o.workspace_id = ${ws} AND o.slug = 'deals'
        INNER JOIN record_values sv ON sv.record_id = r.id
        INNER JOIN attributes sa ON sa.id = sv.attribute_id AND sa.slug = 'stage' AND sa.object_id = r.object_id
        INNER JOIN statuses st ON st.attribute_id = sa.id AND st.id = sv.text_value
        LEFT JOIN deal_workflow_state w ON w.record_id = r.id
        WHERE de.confirmed_at IS NOT NULL
          ${dealId ? sql`AND de.deal_record_id = ${dealId}` : sql``}
          AND st.stage_category IN ('done_unpaid', 'paid')
          AND NOT EXISTS (
            SELECT 1 FROM employee_ledger l
            WHERE l.workspace_id = ${ws} AND l.employee_id = de.employee_id
              AND l.deal_record_id = de.deal_record_id
              AND (l.quelle = 'lohn' OR (l.quelle IS NULL AND l.kind = 'earning'))
          )
      ) x
      WHERE x.datum >= ${startTag} AND GREATEST(x.datum, x.stufe_tag) >= ${grenzeTag}
    `)
      );

  const dealIds = [...new Set([...markiert.map((m) => m.dealId!), ...kandidaten.map((k) => k.deal_id)])];
  const namen = new Map(await Promise.all(dealIds.map(async (id) => [id, dealNameAus((await ladeDealKopf(ws, id)).name)] as const)));
  const out: LohnPruefung[] = [];

  for (const m of markiert) {
    if (!m.pruefen || !GRUENDE.has(m.pruefen)) continue;
    out.push({
      dealId: m.dealId!,
      dealName: namen.get(m.dealId!) ?? "Ohne Namen",
      employeeId: m.employeeId,
      employeeName: m.employeeName,
      grund: m.pruefen as LohnPruefung["grund"],
      ledgerId: m.id,
    });
  }

  const jeDeal = new Map<string, Set<string>>();
  for (const k of kandidaten) jeDeal.set(k.deal_id, (jeDeal.get(k.deal_id) ?? new Set()).add(k.employee_id));
  await Promise.all(
    [...jeDeal].map(async ([dealId, personen]) => {
      const team = (await teamLohnLesen(ws, dealId)).filter((p) => personen.has(p.employeeId));
      const [stempel, firmaId] = await Promise.all([
        stempelJePerson(
          ws,
          dealId,
          team.map((p) => p.employeeId)
        ),
        resolveDealOperatingCompany(ws, dealId),
      ]);
      for (const p of team) {
        const r = rechnen(p, stempel.get(p.employeeId) ?? null);
        const grund: LohnPruefung["grund"] = !firmaId ? "KEINE_FIRMA" : r.ok ? "NICHT_GEBUCHT" : r.grund;
        out.push({ dealId, dealName: namen.get(dealId) ?? "Ohne Namen", employeeId: p.employeeId, employeeName: p.name, grund, ledgerId: null });
      }
    })
  );

  return out.sort((a, b) => a.dealName.localeCompare(b.dealName, "de") || a.employeeName.localeCompare(b.employeeName, "de") || a.grund.localeCompare(b.grund));
}

/**
 * Auszahlungen an Mitarbeiter (P1a, Entwurf 3.5, 4.3, 4.3a): Zuordnung auf
 * offene Forderungen (Lohn, Spritgeld, Auslage), Sammelauszahlung (eine Person
 * nimmt das Geld für mehrere entgegen) und Vorschuss, der automatisch mit neuen
 * Forderungen verrechnet wird.
 *
 * Forderung: aktive `earning`/`reimbursement`-Zeile (nicht storniert, keine
 * Gegenzeile) mit `quelle` lohn/spritgeld/auslage oder `uebertrag` (Altsaldo).
 * Auszahlung: `payment`. Altzeilen ohne `quelle` nehmen an der Zuordnung gar
 * nicht teil, weder als Forderung noch als Zahlung: die Vorgeschichte kommt
 * beim Livegang einmal als Übertragszeile je Person und Firma (`quelle`
 * `uebertrag`) ins System. Automatisch verrechnet werden Auszahlungen aus
 * diesem Ablauf (`quelle` auszahlung/vorschuss) und `uebertrag`-Zahlungen
 * (Rest = Vorschuss). Gegenzeilen des Übertrags (`korrektur`) zählen nie.
 *
 * Alles, was offene Beträge liest und Zuordnungen schreibt, hält vorher eine
 * Transaktionssperre je Workspace, Person und Firma (`zuordnungSperren`);
 * mehrere Personen immer vorab und sortiert über `zuordnungenSperren`.
 * Jede Abfrage ist auf den Workspace beschränkt.
 */
import { and, asc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { employeeLedger, geldorte, ledgerZuordnungen } from "@/db/schema";
import { centZuDezimal, euroZuCent } from "@/lib/kosten-aufteilen";
import { betragCentAus } from "./geld-bewegungen";
import { pruefeZuordnung, verteile, type OffeneForderung, type Zuordnung, type ZuordnungFehler } from "@/lib/zuordnung";
import type { DbExecutor } from "./einsatz-personen";
import { geldortImWorkspace, startPruefen, type GeldortZeile } from "./geldorte";
import { mitTransaktion } from "./probelauf";

/** Obergrenze je Betrag, passt sicher in die integer-Spalte `betrag_cents`. */
export const AUSZAHLUNG_MAX_CENTS = 1_000_000_000;

export type AuszahlungFehlerCode =
  | ZuordnungFehler
  | "GELDORT_UNBEKANNT"
  | "GELDORT_INAKTIV"
  | "BETRAG_UNGUELTIG"
  | "TEILE_UNGUELTIG"
  | "NICHT_GEFUNDEN"
  | "SCHON_STORNIERT"
  | "NICHT_STORNIERBAR";

export class AuszahlungFehler extends Error {
  constructor(readonly code: AuszahlungFehlerCode) {
    super(code);
  }
}

export type OffeneForderungZeile = OffeneForderung & { text: string; dealId: string | null; quelle: string | null };

export interface AuszahlungEingabe {
  employeeId: string;
  firmaId: string;
  betragCents: number;
  datum: string;
  geldortId: string;
  notiz?: string | null;
  /** Weglassen: automatisch verteilen (älteste zuerst). Leeres Array: alles Vorschuss. */
  zuordnungen?: Zuordnung[];
}

export interface SammelEingabe {
  empfaengerEmployeeId: string;
  firmaId: string;
  datum: string;
  geldortId: string;
  notiz?: string | null;
  teile: { employeeId: string; betragCents: number }[];
}

const betragGueltig = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= AUSZAHLUNG_MAX_CENTS;

/**
 * Transaktionssperre je Workspace, Person und Firma. Zwei Auszahlungen (oder
 * Auszahlung und Lohnkorrektur) derselben Person lesen offene Beträge so nie
 * gleichzeitig. Gilt bis zum Ende der Transaktion; nur in einer Transaktion aufrufen.
 */
export async function zuordnungSperren(tx: DbExecutor, ws: string, employeeId: string, firmaId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`zuordnung:${ws}:${employeeId}:${firmaId}`}, 0))`);
}

/**
 * Sperren mehrerer Personen derselben Firma in fester Reihenfolge (nach id
 * sortiert, doppelte einmal). Wer mehr als eine Person sperrt, nimmt alle
 * Sperren vorab über diese Funktion, bevor er etwas schreibt: so warten zwei
 * Transaktionen nie im Kreis aufeinander. Erneutes Sperren derselben Person in
 * derselben Transaktion (etwa in `vorschussAnwenden`) ist danach harmlos.
 */
export async function zuordnungenSperren(tx: DbExecutor, ws: string, employeeIds: readonly string[], firmaId: string): Promise<void> {
  for (const id of [...new Set(employeeIds)].sort()) await zuordnungSperren(tx, ws, id, firmaId);
}

/**
 * Anzeigetext einer Forderung: Beschreibung, sonst Lohn/Auslage; Übertrag als
 * „Altsaldo“ (beginnt die Beschreibung schon mit „Altsaldo“, bleibt sie, wie sie ist).
 */
export function forderungText(r: { kind: string; quelle: string | null; description: string | null }): string {
  const beschreibung = r.description?.trim();
  if (r.quelle === "uebertrag") {
    if (!beschreibung) return "Altsaldo";
    return beschreibung.toLocaleLowerCase("de").startsWith("altsaldo") ? beschreibung : `Altsaldo: ${beschreibung}`;
  }
  return beschreibung || (r.kind === "reimbursement" ? "Auslage" : "Lohn");
}

/** Summe der Zuordnungen je Forderung bzw. je Auszahlung. */
async function zugeordnetJe(ex: DbExecutor, ws: string, seite: "forderung" | "auszahlung", ids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (ids.length === 0) return out;
  const spalte = seite === "forderung" ? ledgerZuordnungen.forderungId : ledgerZuordnungen.auszahlungId;
  const rows = await ex
    .select({ id: spalte, summe: sql<string>`sum(${ledgerZuordnungen.betragCents})` })
    .from(ledgerZuordnungen)
    .where(and(eq(ledgerZuordnungen.workspaceId, ws), inArray(spalte, ids)))
    .groupBy(spalte);
  for (const r of rows) out.set(r.id, Number(r.summe));
  return out;
}

/**
 * Offene Forderungen einer Person bei einer Firma, älteste zuerst: aktive
 * Zeilen mit `quelle` lohn, spritgeld, auslage oder uebertrag (Altsaldo) mit
 * Betrag minus Zuordnungen > 0. Altzeilen ohne `quelle` zählen nicht.
 */
export async function offeneForderungen(ws: string, employeeId: string, firmaId: string, ex: DbExecutor = db): Promise<OffeneForderungZeile[]> {
  const rows = await ex
    .select({
      id: employeeLedger.id,
      datum: employeeLedger.date,
      kind: employeeLedger.kind,
      amount: employeeLedger.amount,
      description: employeeLedger.description,
      dealId: employeeLedger.dealRecordId,
      quelle: employeeLedger.quelle,
    })
    .from(employeeLedger)
    .where(
      and(
        eq(employeeLedger.workspaceId, ws),
        eq(employeeLedger.employeeId, employeeId),
        eq(employeeLedger.operatingCompanyId, firmaId),
        inArray(employeeLedger.kind, ["earning", "reimbursement"]),
        isNull(employeeLedger.storniertVonId),
        inArray(employeeLedger.quelle, ["lohn", "spritgeld", "auslage", "uebertrag"])
      )
    )
    .orderBy(asc(employeeLedger.date), asc(employeeLedger.createdAt), asc(employeeLedger.id));
  if (rows.length === 0) return [];
  const zugeordnet = await zugeordnetJe(
    ex,
    ws,
    "forderung",
    rows.map((r) => r.id)
  );
  const out: OffeneForderungZeile[] = [];
  for (const r of rows) {
    // Negative oder kaputte Beträge sind keine Forderung.
    const cents = euroZuCent(r.amount);
    if (cents === null) continue;
    const offenCents = cents - (zugeordnet.get(r.id) ?? 0);
    if (offenCents <= 0) continue;
    out.push({
      id: r.id,
      datum: r.datum,
      offenCents,
      text: forderungText(r),
      dealId: r.dealId,
      quelle: r.quelle,
    });
  }
  return out;
}

/**
 * `FOR KEY SHARE` auf den Geldort, wie ein Fremdschlüssel sie beim Einfügen
 * nimmt: Auszahlungen untereinander blockieren sich nicht, aber eine
 * Bargeldabgabe (`FOR UPDATE` auf den Personen-Geldort, `bargeldAbgeben`)
 * liest ihren Bestand erst, wenn diese Transaktion fertig ist. Immer nach den
 * Zuordnungssperren nehmen; die Abgabe nimmt keine Zuordnungssperre, darum
 * kein Warten im Kreis.
 */
async function geldortTeilen(tx: DbExecutor, ws: string, geldortId: string): Promise<void> {
  await tx
    .select({ id: geldorte.id })
    .from(geldorte)
    .where(and(eq(geldorte.id, geldortId), eq(geldorte.workspaceId, ws)))
    .for("key share");
}

/** Geldort im Workspace und aktiv, sonst `AuszahlungFehler`. */
async function geldortFuerAuszahlung(ws: string, geldortId: string): Promise<GeldortZeile> {
  const ort = await geldortImWorkspace(ws, geldortId);
  if (!ort) throw new AuszahlungFehler("GELDORT_UNBEKANNT");
  if (!ort.aktiv) throw new AuszahlungFehler("GELDORT_INAKTIV");
  return ort;
}

/** Eine Auszahlung in der Transaktion des Aufrufers buchen (Sperre, Zuordnung, Zeilen). */
async function buchenInTx(
  tx: DbExecutor,
  ws: string,
  e: AuszahlungEingabe,
  ort: GeldortZeile,
  sammel: { sammelId: string; erhaltenUeberEmployeeId: string | null } | null
): Promise<{ ledgerId: string; vorschussCents: number }> {
  await zuordnungSperren(tx, ws, e.employeeId, e.firmaId);
  await geldortTeilen(tx, ws, ort.id);
  // Erst nach der Sperre lesen: so sieht diese Auszahlung, was eine gleichzeitige schon zugeordnet hat.
  const offen = await offeneForderungen(ws, e.employeeId, e.firmaId, tx);
  let zuordnungen: Zuordnung[];
  if (e.zuordnungen === undefined) {
    zuordnungen = verteile(e.betragCents, offen).zuordnungen;
  } else {
    const fehler = pruefeZuordnung(e.betragCents, e.zuordnungen, offen);
    if (fehler) throw new AuszahlungFehler(fehler);
    zuordnungen = e.zuordnungen.map((z) => ({ forderungId: z.forderungId, betragCents: z.betragCents }));
  }
  const zugeordnet = zuordnungen.reduce((s, z) => s + z.betragCents, 0);
  const istVorschuss = zuordnungen.length === 0;

  const [zeile] = await tx
    .insert(employeeLedger)
    .values({
      workspaceId: ws,
      employeeId: e.employeeId,
      date: e.datum,
      kind: "payment",
      amount: centZuDezimal(e.betragCents),
      operatingCompanyId: e.firmaId,
      // Geldort einer anderen Firma: Quersubvention, fließt in die Firmenverrechnung.
      payingOperatingCompanyId: ort.operatingCompanyId !== e.firmaId ? ort.operatingCompanyId : null,
      paymentMethod: ort.art === "bar" || ort.art === "person" ? "cash" : "bank_transfer",
      description: istVorschuss ? "Vorschuss" : "Auszahlung",
      notes: e.notiz?.trim() || null,
      quelle: istVorschuss ? "vorschuss" : "auszahlung",
      geldortId: ort.id,
      sammelId: sammel?.sammelId ?? null,
      erhaltenUeberEmployeeId: sammel?.erhaltenUeberEmployeeId ?? null,
    })
    .returning({ id: employeeLedger.id });

  if (zuordnungen.length > 0) {
    await tx.insert(ledgerZuordnungen).values(
      zuordnungen.map((z) => ({ workspaceId: ws, auszahlungId: zeile.id, forderungId: z.forderungId, betragCents: z.betragCents }))
    );
  }
  return { ledgerId: zeile.id, vorschussCents: e.betragCents - zugeordnet };
}

/**
 * Auszahlung buchen. Ohne `zuordnungen` verteilt sie sich auf die offenen
 * Forderungen (älteste zuerst), sonst wird die Zuordnung geprüft. Der nicht
 * zugeordnete Rest ist Vorschuss. Person und Firma prüft die Route. Vor dem
 * Start der neuen Logik (kein echter Geldort): `LohnNichtEingerichtet`. Mit
 * `ex` läuft die Buchung in der Transaktion des Aufrufers (Probelauf, MCP).
 */
export async function auszahlungBuchen(
  ws: string,
  e: AuszahlungEingabe,
  _userId: string | null,
  /** Transaktion des Aufrufers (Import: alles oder nichts; Probelauf, MCP). */
  ex?: DbExecutor
): Promise<{ ledgerId: string; vorschussCents: number }> {
  if (!betragGueltig(e.betragCents)) throw new AuszahlungFehler("BETRAG_UNGUELTIG");
  // Erst der Start: vor dem Start gibt es keinen Geldort, „Den Geldort gibt es nicht.“ wäre irreführend.
  await startPruefen(ws, ex);
  const ort = await geldortFuerAuszahlung(ws, e.geldortId);
  return mitTransaktion(ex, (tx) => buchenInTx(tx, ws, e, ort, null));
}

/**
 * Sammelauszahlung: eine Person (Empfänger) nimmt das Geld für mehrere
 * entgegen. Je Teil eine Auszahlung (automatisch verteilt) mit derselben
 * `sammelId`; `erhaltenUeberEmployeeId` nur bei Teilen anderer Personen.
 * Alles in einer Transaktion (mit `ex` in der des Aufrufers).
 */
export async function sammelAuszahlungBuchen(
  ws: string,
  e: SammelEingabe,
  _userId: string | null,
  ex?: DbExecutor
): Promise<{ sammelId: string; ledgerIds: string[] }> {
  const teile = Array.isArray(e.teile) ? e.teile : [];
  const personen = teile.map((t) => t.employeeId);
  if (
    teile.length === 0 ||
    teile.some((t) => typeof t.employeeId !== "string" || t.employeeId === "" || !betragGueltig(t.betragCents)) ||
    new Set(personen).size !== personen.length
  ) {
    throw new AuszahlungFehler("TEILE_UNGUELTIG");
  }
  await startPruefen(ws, ex);
  const ort = await geldortFuerAuszahlung(ws, e.geldortId);
  const sammelId = crypto.randomUUID();

  return mitTransaktion(ex, async (tx) => {
    // Alle Sperren vorab in fester Reihenfolge (wie der Lohnlauf), sonst warten zwei Transaktionen im Kreis.
    await zuordnungenSperren(tx, ws, personen, e.firmaId);
    const ledgerIds: string[] = [];
    for (const t of teile) {
      const r = await buchenInTx(
        tx,
        ws,
        { employeeId: t.employeeId, firmaId: e.firmaId, betragCents: t.betragCents, datum: e.datum, geldortId: e.geldortId, notiz: e.notiz },
        ort,
        { sammelId, erhaltenUeberEmployeeId: t.employeeId !== e.empfaengerEmployeeId ? e.empfaengerEmployeeId : null }
      );
      ledgerIds.push(r.ledgerId);
    }
    return { sammelId, ledgerIds };
  });
}

/**
 * Unzugeordnete Reste der Auszahlungen dieser Person und Firma (älteste
 * zuerst) auf offene Forderungen (älteste zuerst) verteilen. Nur Auszahlungen
 * aus diesem Ablauf (`quelle` auszahlung/vorschuss), `uebertrag`-Zahlungen
 * der Altdaten-Übernahme und Sachbezüge (`in_kind`, `quelle` sachbezug, P1b);
 * Altzahlungen ohne `quelle` nie. `quelle` bleibt dabei,
 * wie sie ist. Gibt die Anzahl neuer Zuordnungen zurück. Mit `ex` läuft es in
 * der Transaktion des Aufrufers, sonst in einer eigenen.
 */
export async function vorschussAnwenden(ws: string, employeeId: string, firmaId: string, ex: DbExecutor = db): Promise<number> {
  const lauf = async (tx: DbExecutor): Promise<number> => {
    await zuordnungSperren(tx, ws, employeeId, firmaId);
    const auszahlungen = await tx
      .select({ id: employeeLedger.id, amount: employeeLedger.amount })
      .from(employeeLedger)
      .where(
        and(
          eq(employeeLedger.workspaceId, ws),
          eq(employeeLedger.employeeId, employeeId),
          eq(employeeLedger.operatingCompanyId, firmaId),
          isNull(employeeLedger.storniertVonId),
          or(
            and(eq(employeeLedger.kind, "payment"), inArray(employeeLedger.quelle, ["auszahlung", "vorschuss", "uebertrag"])),
            // Sachbezug (P1b) begleicht Forderungen wie eine Auszahlung ohne Geldort.
            and(eq(employeeLedger.kind, "in_kind"), eq(employeeLedger.quelle, "sachbezug"))
          )
        )
      )
      .orderBy(asc(employeeLedger.date), asc(employeeLedger.createdAt), asc(employeeLedger.id));
    if (auszahlungen.length === 0) return 0;
    const zugeordnet = await zugeordnetJe(
      tx,
      ws,
      "auszahlung",
      auszahlungen.map((a) => a.id)
    );
    const reste = auszahlungen
      .map((a) => ({ id: a.id, rest: (euroZuCent(a.amount) ?? 0) - (zugeordnet.get(a.id) ?? 0) }))
      .filter((a) => a.rest > 0);
    if (reste.length === 0) return 0;

    let offen: OffeneForderung[] = await offeneForderungen(ws, employeeId, firmaId, tx);
    const neu: (typeof ledgerZuordnungen.$inferInsert)[] = [];
    for (const a of reste) {
      const { zuordnungen } = verteile(a.rest, offen);
      if (zuordnungen.length === 0) break;
      for (const z of zuordnungen) {
        neu.push({ workspaceId: ws, auszahlungId: a.id, forderungId: z.forderungId, betragCents: z.betragCents });
        offen = offen.map((f) => (f.id === z.forderungId ? { ...f, offenCents: f.offenCents - z.betragCents } : f));
      }
    }
    if (neu.length > 0) await tx.insert(ledgerZuordnungen).values(neu);
    return neu.length;
  };
  return ex === db ? db.transaction((tx) => lauf(tx)) : lauf(ex);
}

/** Forderungen, auf die eine Auszahlung verteilt ist, älteste zuerst. */
export async function zuordnungenDerAuszahlung(
  ws: string,
  ledgerId: string
): Promise<{ forderungId: string; betragCents: number; text: string; dealId: string | null }[]> {
  const rows = await db
    .select({
      forderungId: ledgerZuordnungen.forderungId,
      betragCents: ledgerZuordnungen.betragCents,
      kind: employeeLedger.kind,
      quelle: employeeLedger.quelle,
      description: employeeLedger.description,
      dealId: employeeLedger.dealRecordId,
    })
    .from(ledgerZuordnungen)
    .innerJoin(employeeLedger, and(eq(employeeLedger.id, ledgerZuordnungen.forderungId), eq(employeeLedger.workspaceId, ws)))
    .where(and(eq(ledgerZuordnungen.workspaceId, ws), eq(ledgerZuordnungen.auszahlungId, ledgerId)))
    .orderBy(asc(employeeLedger.date), asc(ledgerZuordnungen.createdAt), asc(ledgerZuordnungen.id));
  return rows.map((r) => ({
    forderungId: r.forderungId,
    betragCents: r.betragCents,
    text: forderungText(r),
    dealId: r.dealId,
  }));
}

/** Herkünfte, die `auszahlungStornieren` zurücknimmt; `uebertrag` nie (das ist der Altsaldo). */
const STORNIERBAR: ReadonlySet<string> = new Set(["auszahlung", "vorschuss"]);

/**
 * Auszahlung stornieren (Tippfehler, Doppelklick): für jede Zeile eine
 * Gegenzeile (gleiche Art, negativer Betrag, `quelle` korrektur, `ersetztId`,
 * gleiche Person, Firma, zahlende Firma, Geldort, Datum und `sammelId`), die
 * Zeile bekommt `storniertVonId`, ihre Zuordnungen fallen weg, danach
 * `vorschussAnwenden` je Person und Firma (andere Vorschussreste verrechnen
 * die wieder offenen Forderungen). Alles in einer Transaktion (mit `ex` in der des Aufrufers), die
 * Zuordnungssperren aller betroffenen Personen zuerst (je Firma sortiert).
 *
 * `gruppe`: bei einer Zeile mit `sammelId` alle noch nicht stornierten
 * Zeilen der Sammelauszahlung. Fehler: `NICHT_GEFUNDEN` (keine Zeile dieses
 * Workspace), `SCHON_STORNIERT`, `NICHT_STORNIERBAR` (keine Auszahlung aus
 * diesem Ablauf, etwa Übertrag, Altzahlung oder Gegenzeile).
 */
export async function auszahlungStornieren(
  ws: string,
  ledgerId: string,
  _userId: string | null,
  opts: { gruppe?: boolean } = {},
  ex?: DbExecutor
): Promise<{ storniert: number }> {
  const [kopf] = await (ex ?? db)
    .select({ kind: employeeLedger.kind, quelle: employeeLedger.quelle, sammelId: employeeLedger.sammelId, storniertVonId: employeeLedger.storniertVonId })
    .from(employeeLedger)
    .where(and(eq(employeeLedger.id, ledgerId), eq(employeeLedger.workspaceId, ws)))
    .limit(1);
  if (!kopf) throw new AuszahlungFehler("NICHT_GEFUNDEN");
  if (kopf.kind !== "payment" || !STORNIERBAR.has(kopf.quelle ?? "")) throw new AuszahlungFehler("NICHT_STORNIERBAR");
  const gruppe = opts.gruppe === true && kopf.sammelId !== null;
  if (!gruppe && kopf.storniertVonId) throw new AuszahlungFehler("SCHON_STORNIERT");

  const welche = gruppe
    ? and(
        eq(employeeLedger.workspaceId, ws),
        eq(employeeLedger.sammelId, kopf.sammelId!),
        eq(employeeLedger.kind, "payment"),
        inArray(employeeLedger.quelle, [...STORNIERBAR] as ("auszahlung" | "vorschuss")[])
      )
    : and(eq(employeeLedger.id, ledgerId), eq(employeeLedger.workspaceId, ws));

  return mitTransaktion(ex, async (tx) => {
    // Erst Person und Firma lesen und alle Zuordnungssperren nehmen (wie Lauf und Sammelauszahlung),
    // dann die Zeilen sperren und neu lesen.
    const vorab = await tx.select({ employeeId: employeeLedger.employeeId, firmaId: employeeLedger.operatingCompanyId }).from(employeeLedger).where(welche);
    const jeFirma = new Map<string, string[]>();
    for (const v of vorab) if (v.firmaId) jeFirma.set(v.firmaId, [...(jeFirma.get(v.firmaId) ?? []), v.employeeId]);
    for (const firmaId of [...jeFirma.keys()].sort()) await zuordnungenSperren(tx, ws, jeFirma.get(firmaId)!, firmaId);

    const zeilen = await tx.select().from(employeeLedger).where(welche).orderBy(asc(employeeLedger.createdAt), asc(employeeLedger.id)).for("update");
    // Auszahlungszeilen ändert niemand (gesperrt für freie Änderung); fehlt die Sperre trotzdem, lieber abbrechen.
    for (const z of zeilen) {
      if (z.operatingCompanyId && !(jeFirma.get(z.operatingCompanyId) ?? []).includes(z.employeeId)) throw new AuszahlungFehler("NICHT_STORNIERBAR");
    }
    if (zeilen.length === 0) throw new AuszahlungFehler("NICHT_GEFUNDEN");
    const offen = zeilen.filter((z) => z.storniertVonId === null && z.kind === "payment" && STORNIERBAR.has(z.quelle ?? ""));
    if (offen.length === 0) throw new AuszahlungFehler("SCHON_STORNIERT");

    for (const ort of [...new Set(offen.map((z) => z.geldortId).filter((x): x is string => !!x))].sort()) await geldortTeilen(tx, ws, ort);

    for (const z of offen) {
      const [gegen] = await tx
        .insert(employeeLedger)
        .values({
          workspaceId: ws,
          employeeId: z.employeeId,
          date: z.date,
          kind: z.kind,
          amount: centZuDezimal(-betragCentAus(z.amount)),
          operatingCompanyId: z.operatingCompanyId,
          payingOperatingCompanyId: z.payingOperatingCompanyId,
          dealRecordId: z.dealRecordId,
          paymentMethod: z.paymentMethod,
          description: `Storno: ${z.description?.trim() || (z.quelle === "vorschuss" ? "Vorschuss" : "Auszahlung")}`,
          isTaxDeductible: z.isTaxDeductible,
          quelle: "korrektur",
          ersetztId: z.id,
          geldortId: z.geldortId,
          sammelId: z.sammelId,
          erhaltenUeberEmployeeId: z.erhaltenUeberEmployeeId,
        })
        .returning({ id: employeeLedger.id });
      await tx
        .update(employeeLedger)
        .set({ storniertVonId: gegen.id, updatedAt: new Date() })
        .where(and(eq(employeeLedger.id, z.id), eq(employeeLedger.workspaceId, ws)));
      await tx.delete(ledgerZuordnungen).where(and(eq(ledgerZuordnungen.workspaceId, ws), eq(ledgerZuordnungen.auszahlungId, z.id)));
    }

    // Wieder offene Forderungen mit den Vorschussresten anderer Auszahlungen verrechnen.
    const paare = [...new Set(offen.filter((z) => z.operatingCompanyId).map((z) => `${z.operatingCompanyId}\u0000${z.employeeId}`))].sort();
    for (const paar of paare) {
      const [firmaId, employeeId] = paar.split("\u0000");
      await vorschussAnwenden(ws, employeeId, firmaId, tx);
    }
    return { storniert: offen.length };
  });
}

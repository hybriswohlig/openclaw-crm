/**
 * Claude-Werkzeuge für Lohn und Geld (P3, Entwurf Abschnitt 7).
 *
 * Anders als die übrigen MCP-Werkzeuge gehen diese nicht über die HTTP-API:
 * Auszahlung, Umbuchung und Lohn sind dort bewusst „nur Menschen“ (jeder
 * API-Schlüssel 403), und das bleibt so. Die Werkzeuge rufen die Dienste
 * direkt auf, im Workspace und mit dem Nutzer der MCP-Anmeldung (Büro-Rechte
 * wie die übrigen Werkzeuge; Nur-Lese-Schlüssel sperrt `handleTool` vorher).
 *
 * Schreibende Werkzeuge laufen immer in einer Transaktion. `dryRun` (Standard
 * true) rollt sie am Ende zurück: die Vorschau zeigt genau, was die Dienste
 * anlegen würden. Vor dem Start der Lohnabrechnung (`featureStart` null)
 * lehnen sie ab. Beträge immer in ganzen Cent.
 */
import { KEIN_GELD_ZUGRIFF_TEXT, NUR_LESEN_GELD_TEXT } from "@/lib/api-key-scopes";
import { berlinDateString } from "@/lib/berlin-date";
import { ANTEIL_FEHLER_TEXT, anteileGleichmaessig, type Anteil } from "@/lib/ausgabe-anteile";
import { EXPENSE_CATEGORIES, type ExpenseTaxTreatment } from "@/lib/expense-categories";
import { GeldortBuchungFehler, LohnNichtEingerichtet, NICHT_EINGERICHTET_TEXT, type BewegungArt, zahlendeFirmaMitGeldort } from "@/lib/geldorte";
import { LohnAltauftrag, stundenBetragCents, type LohnBasis } from "@/lib/lohn";
import { berlinZeitZuIso } from "@/lib/plan-heute";
import { AUSZAHLUNG_FEHLER_TEXT, pruefeAuszahlung } from "@/app/api/v1/geld/auszahlung/eingabe";
import { UMBUCHUNG_FEHLER_TEXT, pruefeUmbuchungEingabe } from "@/app/api/v1/geld/umbuchung/eingabe";
import { pruefeGeldortPatch } from "@/app/api/v1/geld/orte/eingabe";
import { pruefeBasis } from "@/app/api/v1/deals/[recordId]/lohn/eingabe";
import { ANTEILE_MAX, TEXT_MAX } from "@/app/api/v1/geld/ausgabe/eingabe";
import { ladeLohnTeam } from "@/app/api/v1/deals/[recordId]/lohn/team";
import { AuszahlungFehler, auszahlungBuchen, offeneForderungen, sammelAuszahlungBuchen, zuordnungenSperren } from "@/services/auszahlung";
import { auftragsDatum } from "@/services/auftrags-datum";
import {
  AUSGABE_FEHLER_TEXT,
  AusgabeFehler,
  ausgabeBuchen,
  ausgabeLesen,
  ausgabeStornieren,
  ausgabenDesAuftrags,
  ausgabenLesen,
  pruefeAusgabeEingabe,
  type AusgabeAnteilAnsicht,
} from "@/services/ausgabe";
import { aboDubletten, ausgabeDubletten, auszahlungDubletten, dublettenSperren, kontoDubletten, umbuchungDubletten, zahlungDubletten } from "@/services/dubletten";
import { teamLohnLesen, teamLohnSetzen } from "@/services/einsatz";
import type { DbExecutor } from "@/services/einsatz-personen";
import { createPayment, getProfitSummary, resolveDealOperatingCompany } from "@/services/financial";
import { maybeNotifyDepositReceived } from "@/services/customer-portal-notifications";
import { nachZahlung } from "@/services/nach-zahlung";
import { bezahltBisherCent, offenerRest } from "@/services/offener-rest";
import { erinnerungenStoppen } from "@/services/rechnungen";
import { stilleSperreAufheben, stillGebuchtMerken, type StillGebucht } from "@/services/still-gebucht";
import { aktualisiereWartet } from "@/services/wartet";
import { ladeZahlungsmeldungen } from "@/services/zahlungsmeldungen";
import type { IncomeTaxTreatment } from "@/lib/expense-categories";
import { centZuDezimal } from "@/lib/kosten-aufteilen";
import { ZAHLUNGSART_FEHLER, zahlungsartAus } from "@/lib/zahlungsart";
import { geldortBestandCents, ladeBewegungen, ladeGeldUebersicht } from "@/services/geld-bewegungen";
import { featureStart, geldortAendern, ladeFirmen } from "@/services/geldorte";
import { KONTO_BUCHUNG_TEXT, KontoBuchungFehler, kontoBuchen, pruefeKontoBuchung, type KontoBuchungArt, type KontoBuchungEingabe } from "@/services/konto-buchung";
import { KontoKorrekturFehler, kontoBuchungKorrigieren } from "@/services/konto-korrektur";
import { KontoStornoFehler } from "@/services/konto-storno";
import {
  LOHN_FEHLER_TEXT,
  LohnFehler,
  istAltauftrag,
  ladeAltbuchungen,
  ladeLohnZeilen,
  ladePruefliste,
  lohnErneutBuchen,
  lohnFuerAuftragBuchen,
  lohnKorrigieren,
  type LohnLauf,
} from "@/services/lohn";
import { ladeKonto, ladeKontoDetails, saldoJeFirma } from "@/services/mitarbeiter-konto";
import { geschriebeneZeilen, inTransaktion, type GeschriebeneZeilen } from "@/services/probelauf";
import { UmbuchungAbgelehnt, umbuchungBuchen } from "@/services/umbuchung";
import { ZeitFehler, auftragStufenKategorie, zeitEintragenUndRechnen, zeitenDerPerson } from "@/services/zeiten";
import { AboFehler, aboBuchen, faelligeAbos, vorlagenLesen } from "@/services/abo-vorlagen";
import { ladeFirmenverrechnung } from "@/services/firmenverrechnung";
import { saldoSatz, type FirmenSaldo } from "@/lib/firmenverrechnung";
import { euroText } from "@/lib/anzeige";
import { employeeLedger, employees } from "@/db/schema";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import {
  auftragAufloesen,
  eindeutig,
  firmaAufloesen,
  geldortAufloesen,
  geldorteMitFirma,
  personAufloesen,
  personenDesWorkspace,
  type Geldort,
  type Person,
} from "./geld-aufloesen";
import { ToolAntwortFehler } from "./tool-antwort-fehler";

/** Was die Werkzeuge aus der MCP-Anmeldung brauchen. */
export interface GeldKontext {
  workspaceId: string;
  userId: string;
  workspaceRole: "admin" | "member";
}

export const GELD_LESE_WERKZEUGE = [
  "crm_geld_uebersicht",
  "crm_geld_bewegungen",
  "crm_mitarbeiter_konto",
  "crm_auftrag_kosten",
  // P4: Verrechnung zwischen den Firmen, fällige Abos.
  "crm_firmenverrechnung",
  "crm_abos_faellig",
] as const;
export const GELD_SCHREIB_WERKZEUGE = [
  "crm_zeiten_eintragen",
  "crm_lohn_buchen",
  "crm_auszahlung_buchen",
  "crm_konto_buchung_korrigieren",
  "crm_umbuchung_buchen",
  "crm_ausgabe_buchen",
  "crm_geldort_startbestand",
  // Integration P1b: Storno einer Ausgabe, freie Buchungen im Konto (Lohn ohne Auftrag, Sachbezug, Erstattung).
  "crm_ausgabe_stornieren",
  "crm_konto_buchen",
  // P4: Abo aus einer Vorlage als Ausgabe buchen.
  "crm_abo_buchen",
  // Kundenzahlung (Anzahlung oder Zahlung) an einem Auftrag, auch zum Nachbuchen.
  "crm_kundenzahlung_buchen",
] as const;
export const GELD_WERKZEUGE = [...GELD_LESE_WERKZEUGE, ...GELD_SCHREIB_WERKZEUGE] as const;
export type GeldWerkzeug = (typeof GELD_WERKZEUGE)[number];

/** Was ein Schlüssel bei Lohn und Geld darf: Scope „geld“ und ob er nur lesen darf. */
export interface GeldZugriff {
  geld: boolean;
  readOnly: boolean;
}

export { KEIN_GELD_ZUGRIFF_TEXT };
export const NUR_LESEN_TEXT = NUR_LESEN_GELD_TEXT;

/** Darf ein Werkzeug angeboten werden? Lesende mit Scope, schreibende nur mit Scope und Schreibrecht. */
export function geldWerkzeugErlaubt(name: GeldWerkzeug, z: GeldZugriff): boolean {
  if (!z.geld) return false;
  return !(z.readOnly && (GELD_SCHREIB_WERKZEUGE as readonly string[]).includes(name));
}

/** null, wenn der Aufruf erlaubt ist; sonst die deutsche Ablehnung. */
export function geldZugriffFehler(name: GeldWerkzeug, z: GeldZugriff): { error: true; code: string; message: string } | null {
  if (!z.geld) return { error: true, code: "KEIN_GELD_ZUGRIFF", message: KEIN_GELD_ZUGRIFF_TEXT };
  if (!geldWerkzeugErlaubt(name, z)) return { error: true, code: "NUR_LESEN", message: NUR_LESEN_TEXT };
  return null;
}

type Args = Record<string, unknown>;

// ─── Hilfen ─────────────────────────────────────────────────────────────────

function fehler(code: string, message: string, extra: Record<string, unknown> = {}): ToolAntwortFehler {
  return new ToolAntwortFehler({ error: true, code, message, ...extra });
}

const text = (v: unknown): string | undefined => (typeof v === "string" && v.trim() !== "" ? v.trim() : undefined);
const ganz = (v: unknown): number | undefined => (typeof v === "number" && Number.isInteger(v) ? v : undefined);

function istDatum(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function datumAus(v: unknown, feld = "datum"): string {
  const s = text(v);
  if (s === undefined) return berlinDateString();
  if (!istDatum(s)) throw fehler("EINGABE", `„${feld}“ muss JJJJ-MM-TT sein.`);
  return s;
}

function cents(v: unknown, feld: string, { pflicht = true, negativ = false } = {}): number | undefined {
  if (v === undefined || v === null) {
    if (pflicht) throw fehler("EINGABE", `„${feld}“ fehlt (ganze Cent, 200 € = 20000).`);
    return undefined;
  }
  const n = ganz(v);
  if (n === undefined || (!negativ && n <= 0)) throw fehler("EINGABE", `„${feld}“ muss eine ganze Zahl in Cent${negativ ? "" : " über 0"} sein (200 € = 20000).`);
  return n;
}

/** Nur `dryRun: false` schreibt; fehlt das Feld, ist es eine Vorschau. */
const istVorschau = (a: Args): boolean => a.dryRun !== false;

async function startPruefen(ws: string): Promise<void> {
  if (!(await featureStart(ws))) throw fehler("NICHT_EINGERICHTET", NICHT_EINGERICHTET_TEXT);
}

/** Fehler der Dienste als deutsche Werkzeug-Antwort; Unbekanntes weiterwerfen. */
function uebersetzen(err: unknown): never {
  if (err instanceof ToolAntwortFehler) throw err;
  if (err instanceof AuszahlungFehler) throw fehler(err.code, AUSZAHLUNG_FEHLER_TEXT[err.code]);
  if (err instanceof UmbuchungAbgelehnt) throw fehler(err.code, UMBUCHUNG_FEHLER_TEXT[err.code]);
  if (err instanceof LohnFehler) throw fehler(err.code, LOHN_FEHLER_TEXT[err.code]);
  if (err instanceof KontoKorrekturFehler || err instanceof ZeitFehler || err instanceof GeldortBuchungFehler) throw fehler(err.code, err.message);
  if (err instanceof LohnAltauftrag) throw fehler(err.code, `${err.message} Zum Buchen trotzdem: altauftragBestaetigt: true.`);
  if (err instanceof LohnNichtEingerichtet) throw fehler(err.code, err.message);
  if (err instanceof AusgabeFehler) throw fehler(err.code, AUSGABE_FEHLER_TEXT[err.code]);
  if (err instanceof KontoBuchungFehler) throw fehler(err.code, KONTO_BUCHUNG_TEXT[err.code]);
  if (err instanceof KontoStornoFehler) throw fehler(err.code, err.message);
  if (err instanceof AboFehler) throw fehler(err.code, err.message);
  throw err;
}

interface Gebucht<T> {
  ergebnis: T;
  geschrieben: GeschriebeneZeilen;
}

/** Schreibt in einer Transaktion; Vorschau rollt zurück. Liest danach, was angelegt wurde. */
async function buchen<T>(ws: string, vorschau: boolean, fn: (tx: DbExecutor) => Promise<T>): Promise<Gebucht<T>> {
  try {
    return await inTransaktion(vorschau, async (tx) => {
      const ergebnis = await fn(tx);
      return { ergebnis, geschrieben: await geschriebeneZeilen(tx, ws) };
    });
  } catch (err) {
    uebersetzen(err);
  }
}

/** Nur nicht leere Listen; dazu der Hinweis, dass Vorschau-IDs nicht bleiben. */
function angelegt(g: GeschriebeneZeilen, vorschau: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(g)) if (Array.isArray(v) && v.length > 0) out[k] = v;
  if (vorschau) out.hinweis = "Vorschau: diese IDs gibt es nach der Vorschau nicht mehr.";
  return out;
}

function kopf(vorschau: boolean): Record<string, unknown> {
  return {
    vorschau,
    status: vorschau ? "Vorschau, nichts gespeichert. Zum Buchen denselben Aufruf mit dryRun: false schicken." : "Gebucht.",
  };
}

function dublettenRegel(vorschau: boolean, treffer: string[], trotz: boolean, was: string): string | null {
  if (treffer.length === 0) return null;
  const warnung = `Achtung, mögliche Dublette: ${was} gibt es schon (${treffer.join(", ")}).`;
  if (!vorschau && !trotz) {
    throw fehler("DUBLETTE", `${warnung} Nichts gebucht. Ist es wirklich eine zweite Buchung, ruf mit trotzDublette: true auf.`, { treffer });
  }
  return warnung;
}

const ortKurz = (o: Geldort) => ({ id: o.id, name: o.name, art: o.art, firmaId: o.operatingCompanyId, firma: o.firmaName });

/** Deutsche Texte zu den Gründen des Lohnlaufs und von lohnErneutBuchen. */
const GRUND_TEXT: Record<string, string> = {
  KEINE_ZEITEN: "weder Stempel noch Plan, kein Lohn gebucht",
  KEIN_SATZ: "weder Satz noch Pauschale hinterlegt, kein Lohn gebucht",
  ABWEICHUNG: "Stempel weichen mehr als 25 Prozent vom Plan ab, bitte prüfen",
  NEUE_ZEITEN: "neue Zeiten, die Lohnzeile bleibt und ist zum Prüfen markiert",
  STORNIERT: "Lohn wurde bewusst storniert, der Lauf bucht ihn nicht wieder",
  NICHT_GEBUCHT: "Lohn noch nicht gebucht",
  KEINE_FIRMA: "der Auftrag hat keine Firma, kein Lohn gebucht",
  ALTBUCHUNG: "hat an diesem Auftrag schon Lohn aus der alten Erfassung, kein neuer Lohn",
  SCHON_GEBUCHT: "Lohn ist schon gebucht",
  NICHT_IM_TEAM: "ist nicht im Team des Auftrags",
};

const grundText = (grund: string | undefined) => (grund ? GRUND_TEXT[grund] ?? grund : undefined);

/** Lauf-Ergebnis mit deutschen Gründen. */
function laufAntwort(l: LohnLauf | null) {
  if (!l) return null;
  return {
    gebucht: l.gebucht,
    gebuchtFuer: l.gebuchtFuer,
    uebersprungen: l.uebersprungen.map((u) => ({ ...u, text: `${u.employeeName}: ${grundText(u.grund)}` })),
  };
}

/**
 * Warnung, wenn ein Lohnlauf im Mitarbeiterkonto anderer Personen geschrieben
 * hat (neue Zeile oder Markierung „zu prüfen“). Liest die geschriebenen Zeilen,
 * nicht nur die neuen.
 */
function andereWarnung(g: GeschriebeneZeilen, personId: string): string | null {
  const andere = g.mitarbeiterkonto.filter((z) => z.employeeId !== personId);
  if (andere.length === 0) return null;
  const namen = [...new Set(andere.map((z) => z.employeeName ?? z.employeeId))].sort((x, y) => x.localeCompare(y, "de"));
  return `Der Lohnlauf gilt dem ganzen Auftrag und hat auch bei ${namen.join(", ")} gebucht oder markiert (siehe angelegt).`;
}

const personKurz = (p: Person) => ({ id: p.id, name: p.name, aktiv: p.aktiv });

function inaktivWarnung(p: Person): string | null {
  return p.aktiv ? null : `${p.name} ist ausgeschieden (inaktiv).`;
}

const personOpts = (a: Args) => ({ auchInaktive: a.auchInaktive === true });

// ─── Lesen ──────────────────────────────────────────────────────────────────

async function geldUebersicht(ctx: GeldKontext) {
  const u = await ladeGeldUebersicht(ctx.workspaceId);
  return {
    eingerichtet: u.eingerichtet,
    einheit: "Cent",
    firmen: u.firmen.map((f) => {
      const orte = u.orte.filter((o) => o.firmaId === f.id);
      return {
        id: f.id,
        name: f.name,
        summeCents: orte.reduce((s, o) => s + o.bestandCents, 0),
        geldorte: orte.map((o) => ({
          id: o.id,
          name: o.name,
          art: o.art,
          liegtBei: o.liegtBei,
          bestandCents: o.bestandCents,
          startbestandCents: o.startbestandCents,
          startDatum: o.startDatum,
        })),
      };
    }),
    offeneLoehneCents: u.offeneLoehneCents,
    inhaberSchuldCents: u.inhaberSchuldCents,
    // P4: je Inhaber-Geldort im Minus, welche Firma wie viel schuldet, und der Stand zwischen den Firmen.
    inhaberSchulden: (u.inhaberSchulden ?? []).map((x) => ({ geldort: { id: x.geldortId, name: x.geldortName }, firma: { id: x.firmaId, name: x.firmaName }, betragCents: x.betragCents })),
    firmenverrechnung: (u.firmenStand ?? []).map((s) => ({
      satz: saldoSatz(s, (id) => u.firmen.find((f) => f.id === id)?.name ?? "Unbekannte Firma", euroText),
      schuldnerFirmaId: s.schuldnerFirmaId,
      glaeubigerFirmaId: s.glaeubigerFirmaId,
      betragCents: s.betragCents,
    })),
  };
}

/** Anteile einer Ausgabe für Antworten: Auftrag mit Namen, nach Namen sortiert. */
function anteileAnsicht(anteile: readonly AusgabeAnteilAnsicht[]) {
  return [...anteile]
    .sort((x, y) => (x.dealName ?? "").localeCompare(y.dealName ?? "", "de") || x.dealId.localeCompare(y.dealId))
    .map((a) => ({ auftrag: { id: a.dealId, name: a.dealName }, betragCents: a.betragCents }));
}

const BEWEGUNG_ARTEN: readonly BewegungArt[] = ["einnahme", "ausgabe", "auszahlung", "umbuchung"];

async function geldBewegungen(ctx: GeldKontext, a: Args) {
  const ws = ctx.workspaceId;
  const art = text(a.art);
  if (art && !(BEWEGUNG_ARTEN as readonly string[]).includes(art)) throw fehler("EINGABE", "Die Art muss einnahme, ausgabe, auszahlung oder umbuchung sein.");
  const von = text(a.von);
  const bis = text(a.bis);
  if (von && !istDatum(von)) throw fehler("EINGABE", "„von“ muss JJJJ-MM-TT sein.");
  if (bis && !istDatum(bis)) throw fehler("EINGABE", "„bis“ muss JJJJ-MM-TT sein.");
  if (von && bis && von > bis) throw fehler("EINGABE", "„von“ liegt nach „bis“.");
  const limit = Math.min(Math.max(ganz(a.limit) ?? 50, 1), 500);
  const orte = await geldorteMitFirma(ws);
  const firma = text(a.firma) ? await firmaAufloesen(ws, text(a.firma)!) : undefined;
  const geldort = text(a.geldort) ? await geldortAufloesen(ws, text(a.geldort)!, orte) : undefined;
  const person = text(a.person) ? await personAufloesen(ws, text(a.person)!, undefined, personOpts(a)) : undefined;
  const liste = await ladeBewegungen(ws, {
    firmaId: firma?.id,
    geldortId: geldort?.id,
    art: art as BewegungArt | undefined,
    von,
    bis,
    employeeId: person?.id,
  });
  const ortName = new Map(orte.map((o) => [o.id, o.name]));
  const gezeigt = liste.slice(0, limit);
  // Geteilte Ausgaben (P1b): die Anteile je Auftrag statt nur ihrer Zahl.
  const geteilt = await ausgabenLesen(
    ws,
    gezeigt.filter((b) => b.art === "ausgabe" && (b.anteile ?? 0) > 0).map((b) => b.id)
  );
  return {
    einheit: "Cent",
    // Angewandter Filter mit ID und vollem Namen (Namen werden auch per Teil aufgelöst).
    filter: {
      ...(firma ? { firma: { id: firma.id, name: firma.name } } : {}),
      ...(geldort ? { geldort: { id: geldort.id, name: geldort.name, firma: geldort.firmaName } } : {}),
      ...(person ? { person: personKurz(person) } : {}),
      ...(art ? { art } : {}),
      ...(von ? { von } : {}),
      ...(bis ? { bis } : {}),
    },
    anzahl: liste.length,
    gezeigt: gezeigt.length,
    bewegungen: gezeigt.map((b) => ({
      ...b,
      ...(b.art === "ausgabe" ? { anteile: anteileAnsicht(geteilt.get(b.id)?.anteile ?? []) } : {}),
      von: b.vonGeldortId ? ortName.get(b.vonGeldortId) ?? null : null,
      nach: b.nachGeldortId ? ortName.get(b.nachGeldortId) ?? null : null,
    })),
  };
}

async function mitarbeiterKonto(ctx: GeldKontext, a: Args) {
  const ws = ctx.workspaceId;
  const person = await personAufloesen(ws, text(a.person) ?? "", undefined, personOpts(a));
  const limit = Math.min(Math.max(ganz(a.limit) ?? 100, 1), 1000);
  const [konto, details, firmen] = await Promise.all([ladeKonto(ws, person.id), ladeKontoDetails(ws, person.id), ladeFirmen(ws)]);
  if (!konto) throw fehler("UNBEKANNT", "Diese Person gibt es nicht.");
  const offen = await Promise.all(
    firmen.map(async (f) => ({ firmaId: f.id, firma: f.name, forderungen: await offeneForderungen(ws, person.id, f.id) }))
  );
  const neueste = [...konto.zeilen].sort((x, y) => (x.datum < y.datum ? 1 : x.datum > y.datum ? -1 : 0));
  return {
    einheit: "Cent",
    vorzeichen: "Plus heißt: die Firma schuldet der Person.",
    person,
    salden: konto.salden,
    gesamtCents: konto.gesamtCents,
    offeneForderungen: offen
      .filter((o) => o.forderungen.length > 0)
      .map((o) => ({
        firmaId: o.firmaId,
        firma: o.firma,
        summeCents: o.forderungen.reduce((s, f) => s + f.offenCents, 0),
        forderungen: o.forderungen.map((f) => ({ id: f.id, datum: f.datum, text: f.text, offenCents: f.offenCents, dealId: f.dealId, quelle: f.quelle })),
      })),
    anzahlBuchungen: konto.zeilen.length,
    buchungen: neueste.slice(0, limit).map((z) => ({
      ...z,
      basis: details.basis.get(z.id) ?? null,
      ...(z.kind === "payment" ? { zuordnungen: details.zuordnungen.get(z.id) ?? [] } : {}),
    })),
  };
}

async function auftragKosten(ctx: GeldKontext, a: Args) {
  const ws = ctx.workspaceId;
  const auftrag = await auftragAufloesen(ws, text(a.auftrag) ?? "");
  const [zeilen, team, alt, altauftrag, ausgaben, gewinn, pruefen] = await Promise.all([
    ladeLohnZeilen(ws, auftrag.id),
    ladeLohnTeam(ws, auftrag.id),
    ladeAltbuchungen(ws, auftrag.id),
    istAltauftrag(ws, auftrag.id),
    ausgabenDesAuftrags(ws, auftrag.id),
    getProfitSummary(auftrag.id),
    ladePruefliste(ws, auftrag.id),
  ]);
  const zuCent = (euro: number) => Math.round(euro * 100);
  const lohnZeile = (z: (typeof zeilen)[number]) => ({
    ledgerId: z.id,
    employeeId: z.employeeId,
    person: z.employeeName,
    betragCents: z.betragCents,
    basis: z.basis,
    offenCents: z.offenCents,
    stand: z.offenCents <= 0 ? "bezahlt" : z.bezahlt.length > 0 ? "teilweise bezahlt" : "offen",
    bezahlt: z.bezahlt,
    pruefen: z.pruefen,
  });
  return {
    einheit: "Cent",
    auftrag,
    altauftrag,
    lohn: zeilen.filter((z) => z.quelle === "lohn").map(lohnZeile),
    spritgeld: zeilen.filter((z) => z.quelle === "spritgeld").map(lohnZeile),
    team,
    altbuchungen: alt,
    // Direkte Ausgaben und Anteile geteilter Ausgaben (P1b): betragCents ist, was dieser Auftrag trägt.
    ausgaben: ausgaben.map((x) => ({
      id: x.id,
      datum: x.datum,
      betragCents: x.betragCents,
      kategorie: x.kategorie,
      beschreibung: x.beschreibung,
      belegnummer: x.belegnummer,
      anteil: x.anteil,
      storniert: x.storniert,
      stornoVonId: x.stornoVonId,
    })),
    marge: {
      erloesCents: zuCent(gewinn.revenue),
      ausgabenCents: zuCent(gewinn.costs.expenses.total),
      personalCents: zuCent(gewinn.costs.employees.total),
      kostenCents: zuCent(gewinn.costs.total),
      gewinnCents: zuCent(gewinn.profit),
      margeProzent: gewinn.margin,
    },
    zuPruefen: pruefen,
  };
}

// ─── Schreiben ──────────────────────────────────────────────────────────────

/** Uhrzeit HH:MM in Berlin am Tag `datum` → Date; Fehler bei ungültiger Angabe. */
function berlinZeit(datum: string, uhrzeit: string, feld: string): Date {
  const iso = berlinZeitZuIso(datum, uhrzeit);
  if (!iso) throw fehler("EINGABE", `„${feld}“ muss eine Uhrzeit HH:MM sein.`);
  return new Date(iso);
}

async function zeitenEintragen(ctx: GeldKontext, a: Args) {
  const ws = ctx.workspaceId;
  const vorschau = istVorschau(a);
  await startPruefen(ws);
  const auftrag = await auftragAufloesen(ws, text(a.auftrag) ?? "");
  const person = await personAufloesen(ws, text(a.person) ?? "", undefined, personOpts(a));
  const datum = text(a.datum) ? datumAus(a.datum) : (await auftragsDatum(ws, auftrag.id)) ?? berlinDateString();
  const pause = a.pauseMinuten === undefined ? 0 : ganz(a.pauseMinuten);
  if (pause === undefined || pause < 0) throw fehler("EINGABE", "„pauseMinuten“ muss eine ganze Zahl ab 0 sein.");
  const von = text(a.von);
  const bis = text(a.bis);
  const minuten = a.minuten === undefined ? undefined : ganz(a.minuten);
  let startAt: Date;
  let endAt: Date;
  if (von && bis && minuten === undefined) {
    startAt = berlinZeit(datum, von, "von");
    endAt = berlinZeit(datum, bis, "bis");
  } else if (minuten !== undefined && !bis) {
    if (minuten <= 0) throw fehler("EINGABE", "„minuten“ muss über 0 liegen.");
    startAt = berlinZeit(datum, von ?? "08:00", "von");
    endAt = new Date(startAt.getTime() + (minuten + pause) * 60_000);
  } else {
    throw fehler("EINGABE", "Gib entweder „von“ und „bis“ (HH:MM) oder „minuten“ (Arbeitszeit ohne Pause, optional mit „von“) an.");
  }

  const vorher = await zeitenDerPerson(ws, auftrag.id, person.id);
  const warnungen: string[] = [];
  const inaktiv = inaktivWarnung(person);
  if (inaktiv) warnungen.push(inaktiv);
  if (vorher.length > 0) {
    const w = `Für ${person.name} gibt es an diesem Auftrag schon ${vorher.length} Zeiteintrag(e) mit zusammen ${vorher.reduce((s, z) => s + (z.minuten ?? 0), 0)} Minuten. Die neue Zeit kommt dazu.`;
    if (!vorschau && a.trotzVorhandenerZeiten !== true) {
      throw fehler("ZEITEN_VORHANDEN", `${w} Nichts gebucht. Soll sie wirklich dazukommen, ruf mit trotzVorhandenerZeiten: true auf.`, { vorhandeneZeiten: vorher });
    }
    warnungen.push(w);
  }

  const g = await buchen(ws, vorschau, async (tx) => {
    const r = await zeitEintragenUndRechnen(
      ws,
      { dealId: auftrag.id, employeeId: person.id, datum, startAt, endAt, pauseMinuten: pause, notiz: text(a.notiz) ?? "über Claude eingetragen" },
      ctx.userId,
      { bestaetigt: a.altauftragBestaetigt === true },
      tx
    );
    const lohnDanach = (await ladeLohnZeilen(ws, auftrag.id, tx)).filter((z) => z.employeeId === person.id);
    const zeitenDanach = await zeitenDerPerson(ws, auftrag.id, person.id, tx);
    return { r, lohnDanach, zeitenDanach };
  });
  const { r, lohnDanach, zeitenDanach } = g.ergebnis;
  if (r.altauftrag) warnungen.push("Altauftrag (Auftragsdatum vor dem Start): Zeit eingetragen, Lohn nicht gerechnet. Mit altauftragBestaetigt: true rechnet der Lohnlauf trotzdem.");
  if (!r.lohn && !r.altauftrag) warnungen.push("Der Auftrag ist noch nicht durchgeführt: der Lohn entsteht beim Wechsel auf „Durchgeführt“.");
  const andere = andereWarnung(g.geschrieben, person.id);
  if (andere) warnungen.push(andere);
  return {
    ...kopf(vorschau),
    auftrag,
    person: personKurz(person),
    zeitId: r.zeitId,
    zeit: { datum, startAt: startAt.toISOString(), endAt: endAt.toISOString(), pauseMinuten: pause },
    summeMinutenDanach: zeitenDanach.reduce((s, z) => s + (z.minuten ?? 0), 0),
    lohnlauf: laufAntwort(r.lohn),
    lohnDanach,
    warnungen,
    angelegt: angelegt(g.geschrieben, vorschau),
  };
}

/** Rechenbasis aus `stunden` oder `pauschaleCents`; Sätze fehlen → aus `standard`. */
function basisAus(a: Args, standard: { satzArbeitCents: number; satzFahrtCents: number } | null): LohnBasis | undefined {
  const stunden = a.stunden as Record<string, unknown> | undefined;
  const pauschale = a.pauschaleCents;
  if (stunden && pauschale !== undefined) throw fehler("EINGABE", "Gib entweder „stunden“ oder „pauschaleCents“ an, nicht beides.");
  let roh: unknown;
  if (stunden && typeof stunden === "object") {
    roh = {
      art: "stunden",
      arbeitMin: stunden.arbeitMinuten,
      fahrtMin: stunden.fahrtMinuten ?? 0,
      satzArbeitCents: stunden.satzArbeitCents ?? standard?.satzArbeitCents,
      satzFahrtCents: stunden.satzFahrtCents ?? standard?.satzFahrtCents,
    };
  } else if (pauschale !== undefined) {
    roh = { art: "pauschale", betragCents: pauschale };
  } else {
    return undefined;
  }
  const r = pruefeBasis(roh);
  if (!r.ok) throw fehler("EINGABE", r.fehler);
  return r.wert;
}

/** Stufen, ab denen der Lohn gebucht wird (wie der Hook „Durchgeführt“). */
const LOHN_STUFEN: ReadonlySet<string> = new Set(["done_unpaid", "paid"]);

async function lohnBuchen(ctx: GeldKontext, a: Args) {
  const ws = ctx.workspaceId;
  const vorschau = istVorschau(a);
  await startPruefen(ws);
  const auftrag = await auftragAufloesen(ws, text(a.auftrag) ?? "");
  const person = await personAufloesen(ws, text(a.person) ?? "", undefined, personOpts(a));
  const team = await teamLohnLesen(ws, auftrag.id);
  const p = team.find((t) => t.employeeId === person.id);
  if (!p) throw fehler("NICHT_IM_TEAM", `${person.name} ist nicht im bestätigten Team dieses Auftrags.`);
  const basis = basisAus(a, { satzArbeitCents: p.rateWorkCents, satzFahrtCents: p.rateDriveCents });
  if (a.istGefahren !== undefined && typeof a.istGefahren !== "boolean") throw fehler("EINGABE", "„istGefahren“ muss ja oder nein sein.");
  const istGefahren = a.istGefahren as boolean | undefined;
  const nachbuchen = a.nachbuchen === true;
  if (!basis && istGefahren === undefined && !nachbuchen) {
    throw fehler("EINGABE", "Nichts zu tun: gib „stunden“, „pauschaleCents“ oder „istGefahren“ an, oder nachbuchen: true (Lohn aus Stempel oder Plan rechnen).");
  }
  const bestaetigt = a.altauftragBestaetigt === true;
  const notiz = text(a.notiz) ?? null;
  const [stufe, firmaId] = await Promise.all([auftragStufenKategorie(ws, auftrag.id), resolveDealOperatingCompany(ws, auftrag.id)]);
  const durchgefuehrt = stufe !== null && LOHN_STUFEN.has(stufe);
  const warnungen: string[] = [];
  const inaktiv = inaktivWarnung(person);
  if (inaktiv) warnungen.push(inaktiv);

  const g = await buchen(ws, vorschau, async (tx) => {
    // Erst das ganze Team sperren, sortiert wie Lohnlauf und Sammelauszahlung; die Dienste sperren danach
    // nur noch Personen, die sie schon halten. So wartet nie eine Korrektur gegen einen Lauf im Kreis.
    if (firmaId) await zuordnungenSperren(tx, ws, team.map((t) => t.employeeId), firmaId);
    if (istGefahren !== undefined) await teamLohnSetzen(ws, auftrag.id, person.id, { istGefahren }, tx);
    const vorher = (await ladeLohnZeilen(ws, auftrag.id, tx)).filter((z) => z.employeeId === person.id);
    const aktiv = vorher.find((z) => z.quelle === "lohn");
    let aktion: string;
    let grund: string | undefined;
    if (aktiv && basis) {
      await lohnKorrigieren(ws, aktiv.id, { basis }, ctx.userId, { notiz }, tx);
      aktion = "korrigiert";
    } else if (aktiv) {
      aktion = "unverändert";
      grund = istGefahren === undefined ? "SCHON_GEBUCHT" : undefined;
    } else if (basis || nachbuchen) {
      // Lohn entsteht erst ab „Durchgeführt“; vorher nur mit ausdrücklichem nachbuchen.
      if (!durchgefuehrt && !nachbuchen) {
        throw fehler(
          "NICHT_DURCHGEFUEHRT",
          "Der Auftrag ist noch nicht durchgeführt. Lohn bucht hier erst ab „Durchgeführt“; soll er trotzdem jetzt gebucht werden, ruf mit nachbuchen: true auf."
        );
      }
      if (!durchgefuehrt) warnungen.push("Achtung: der Auftrag ist noch nicht durchgeführt. Der Lohn wird trotzdem gebucht, weil nachbuchen: true gesetzt ist.");
      const r = await lohnErneutBuchen(ws, auftrag.id, person.id, ctx.userId, { bestaetigt, basis }, tx);
      aktion = r.gebucht ? "gebucht" : "nicht gebucht";
      grund = r.grund;
    } else {
      // Nur der Schalter, wie in der Akte: Lohn und Spritgeld bucht der Lauf beim Wechsel auf „Durchgeführt“.
      aktion = "nur „ist gefahren“ gesetzt";
      if (!durchgefuehrt) warnungen.push("Lohn und Spritgeld bucht der Lauf beim Wechsel auf „Durchgeführt“.");
    }
    // Wie der Schalter in der Akte: „ist gefahren“ an, Lohn steht schon → Lauf bucht das Spritgeld (nie still am Altauftrag).
    if (istGefahren === true && aktiv) {
      if (!bestaetigt && (await istAltauftrag(ws, auftrag.id))) {
        warnungen.push("Altauftrag: „ist gefahren“ gespeichert, Spritgeld nicht gebucht. Mit altauftragBestaetigt: true bucht der Lauf es.");
      } else {
        await lohnFuerAuftragBuchen(ws, auftrag.id, ctx.userId, { bestaetigt }, tx);
      }
    }
    if (istGefahren === false && vorher.some((z) => z.quelle === "spritgeld")) {
      warnungen.push("Spritgeld bleibt gebucht. Zum Streichen: crm_konto_buchung_korrigieren mit aktion stornieren.");
    }
    const lohnDanach = (await ladeLohnZeilen(ws, auftrag.id, tx)).filter((z) => z.employeeId === person.id);
    return { aktion, grund, lohnDanach };
  });
  const andere = andereWarnung(g.geschrieben, person.id);
  if (andere) warnungen.push(andere);
  return {
    ...kopf(vorschau),
    auftrag,
    stufe,
    person: personKurz(person),
    aktion: g.ergebnis.aktion,
    ...(g.ergebnis.grund ? { grund: g.ergebnis.grund, grundText: grundText(g.ergebnis.grund) } : {}),
    lohnDanach: g.ergebnis.lohnDanach,
    warnungen,
    angelegt: angelegt(g.geschrieben, vorschau),
  };
}

async function personStand(ws: string, employeeId: string, firmaId: string, ex?: DbExecutor) {
  const [offen, salden] = await Promise.all([offeneForderungen(ws, employeeId, firmaId, ex), saldoJeFirma(ws, employeeId, ex)]);
  return {
    saldoCents: salden.get(firmaId) ?? 0,
    offenCents: offen.reduce((s, f) => s + f.offenCents, 0),
    offeneForderungen: offen.map((f) => ({ id: f.id, datum: f.datum, text: f.text, offenCents: f.offenCents, dealId: f.dealId })),
  };
}

async function auszahlungBuchenWerkzeug(ctx: GeldKontext, a: Args) {
  const ws = ctx.workspaceId;
  const vorschau = istVorschau(a);
  const trotz = a.trotzDublette === true;
  await startPruefen(ws);
  const orte = await geldorteMitFirma(ws);
  const ort = await geldortAufloesen(ws, text(a.geldort) ?? "", orte);
  const firmen = await ladeFirmen(ws);
  const firmaAngegeben = text(a.firma) !== undefined;
  const firma = firmaAngegeben ? await firmaAufloesen(ws, text(a.firma)!) : { id: ort.operatingCompanyId, name: ort.firmaName };
  const datum = datumAus(a.datum);
  const notiz = text(a.notiz) ?? null;
  const personen = await personenDesWorkspace(ws);
  const opts = personOpts(a);

  let body: Record<string, unknown>;
  const beteiligte: Person[] = [];
  let empfaenger: Person | null = null;
  if (Array.isArray(a.teile)) {
    empfaenger = await personAufloesen(ws, text(a.empfaenger) ?? text(a.person) ?? "", personen, opts);
    const teile = [];
    for (const t of a.teile as Record<string, unknown>[]) {
      const p = await personAufloesen(ws, text(t?.person) ?? "", personen, opts);
      beteiligte.push(p);
      teile.push({ employeeId: p.id, betragCents: t?.betragCents });
    }
    body = { art: "sammel", empfaengerEmployeeId: empfaenger.id, firmaId: firma.id, datum, geldortId: ort.id, notiz, teile };
  } else {
    const p = await personAufloesen(ws, text(a.person) ?? "", personen, opts);
    beteiligte.push(p);
    body = { art: "einzeln", employeeId: p.id, firmaId: firma.id, betragCents: a.betragCents, datum, geldortId: ort.id, notiz };
    if (a.zuordnungen !== undefined) body.zuordnungen = a.zuordnungen;
  }
  const geprueft = pruefeAuszahlung(body);
  if (!geprueft.ok) throw fehler("EINGABE", geprueft.fehler);
  const e = geprueft.wert;
  if (e.art === "stornieren") throw fehler("EINGABE", "Ungültige Eingabe.");
  const teileListe = e.art === "sammel" ? e.teile : [{ employeeId: e.employeeId, betragCents: e.betragCents }];
  const nameVon = (id: string) => beteiligte.find((b) => b.id === id)?.name ?? id;
  const dublettenText = (t: { employeeId: string; betragCents: number }) =>
    `eine Auszahlung von ${t.betragCents} Cent an ${nameVon(t.employeeId)} am ${datum} aus ${ort.name}`;

  // Vorher: Stand je Person, frühe Dubletten-Suche (für die Vorschau), offene Forderungen bei der anderen Firma.
  const warnungen: string[] = [];
  for (const p of beteiligte) {
    const w = inaktivWarnung(p);
    if (w) warnungen.push(w);
  }
  const vorher = new Map<string, Awaited<ReturnType<typeof personStand>>>();
  for (const t of teileListe) {
    vorher.set(t.employeeId, await personStand(ws, t.employeeId, firma.id));
    const d = await auszahlungDubletten(ws, { employeeId: t.employeeId, firmaId: firma.id, betragCents: t.betragCents, datum, geldortId: ort.id });
    const w = dublettenRegel(vorschau, d, trotz, dublettenText(t));
    if (w) warnungen.push(w);
    for (const f of firmen.filter((x) => x.id !== firma.id)) {
      const anderswo = await offeneForderungen(ws, t.employeeId, f.id);
      if (anderswo.length === 0) continue;
      const summe = anderswo.reduce((s, x) => s + x.offenCents, 0);
      const hier = vorher.get(t.employeeId)?.offenCents ?? 0;
      warnungen.push(
        firmaAngegeben
          ? `Hinweis: ${nameVon(t.employeeId)} hat auch bei ${f.name} ${summe} Cent offen; diese Auszahlung geht an ${firma.name}.`
          : `Achtung: ${nameVon(t.employeeId)} hat bei ${firma.name} ${hier} Cent offen und bei ${f.name} ${summe} Cent. Ohne firma gilt die Firma des Geldorts (${firma.name}). Gehört die Auszahlung zu ${f.name}, gib firma an.`
      );
    }
  }
  if (ort.operatingCompanyId !== firma.id) warnungen.push(`Der Geldort gehört ${ort.firmaName}, der Lohn ${firma.name}: das läuft als Verrechnung zwischen den Firmen.`);

  const bestandVorher = await geldortBestandCents(db, ws, ort.id);
  const g = await buchen(ws, vorschau, async (tx) => {
    // Unter der Zuordnungssperre der Personen (dieselbe, die die Auszahlung nimmt) noch einmal suchen:
    // zwei gleiche Aufrufe laufen so nacheinander, und der zweite findet die Buchung des ersten.
    await zuordnungenSperren(tx, ws, teileListe.map((t) => t.employeeId), firma.id);
    for (const t of teileListe) {
      const d = await auszahlungDubletten(ws, { employeeId: t.employeeId, firmaId: firma.id, betragCents: t.betragCents, datum, geldortId: ort.id }, tx);
      dublettenRegel(vorschau, d, trotz, dublettenText(t));
    }
    const ledgerIds =
      e.art === "sammel"
        ? (await sammelAuszahlungBuchen(ws, { empfaengerEmployeeId: e.empfaengerEmployeeId, firmaId: e.firmaId, datum: e.datum, geldortId: e.geldortId, notiz: e.notiz, teile: e.teile }, ctx.userId, tx))
        : await auszahlungBuchen(ws, { employeeId: e.employeeId, firmaId: e.firmaId, betragCents: e.betragCents, datum: e.datum, geldortId: e.geldortId, notiz: e.notiz, zuordnungen: e.zuordnungen }, ctx.userId, tx);
    const danach = new Map<string, Awaited<ReturnType<typeof personStand>>>();
    for (const t of teileListe) danach.set(t.employeeId, await personStand(ws, t.employeeId, firma.id, tx));
    return { r: ledgerIds, danach, bestandDanach: await geldortBestandCents(tx, ws, ort.id) };
  });

  // Zeilen-IDs aus den Rückgaben der Dienste (Sammelauszahlung: in der Reihenfolge der Teile), nicht aus `neu`.
  const r = g.ergebnis.r;
  const idJe = new Map<string, string>(
    "sammelId" in r ? teileListe.map((t, i) => [t.employeeId, r.ledgerIds[i]] as const) : [[teileListe[0].employeeId, r.ledgerId]]
  );
  return {
    ...kopf(vorschau),
    art: e.art,
    geldort: ortKurz(ort),
    firma,
    ...(empfaenger ? { empfaenger: personKurz(empfaenger) } : {}),
    datum,
    personen: teileListe.map((t) => {
      const ledgerId = idJe.get(t.employeeId) ?? null;
      const zuordnung = ledgerId ? g.geschrieben.zuordnungen.filter((z) => z.auszahlungId === ledgerId) : [];
      const zugeordnet = zuordnung.reduce((s, z) => s + z.betragCents, 0);
      const p = beteiligte.find((b) => b.id === t.employeeId);
      return {
        employeeId: t.employeeId,
        name: p?.name ?? null,
        aktiv: p?.aktiv ?? null,
        betragCents: t.betragCents,
        ledgerId,
        zuordnung: zuordnung.map((z) => {
          const f = vorher.get(t.employeeId)?.offeneForderungen.find((x) => x.id === z.forderungId);
          return { forderungId: z.forderungId, betragCents: z.betragCents, text: f?.text ?? null, dealId: f?.dealId ?? null };
        }),
        vorschussCents: t.betragCents - zugeordnet,
        vorher: { saldoCents: vorher.get(t.employeeId)?.saldoCents ?? 0, offenCents: vorher.get(t.employeeId)?.offenCents ?? 0 },
        danach: g.ergebnis.danach.get(t.employeeId) ?? null,
      };
    }),
    ...("sammelId" in r ? { sammelId: r.sammelId } : {}),
    geldortBestand: { vorherCents: bestandVorher, danachCents: g.ergebnis.bestandDanach },
    warnungen,
    angelegt: angelegt(g.geschrieben, vorschau),
  };
}

async function kontoBuchungKorrigierenWerkzeug(ctx: GeldKontext, a: Args) {
  const ws = ctx.workspaceId;
  const vorschau = istVorschau(a);
  await startPruefen(ws);
  const id = text(a.buchungId);
  if (!id) throw fehler("EINGABE", "„buchungId“ fehlt (ID der Zeile aus crm_mitarbeiter_konto).");
  const aktion = a.aktion;
  if (aktion !== "stornieren" && aktion !== "korrigieren") throw fehler("EINGABE", "„aktion“ muss stornieren oder korrigieren sein.");
  const [zeile] = await db
    .select({ employeeId: employeeLedger.employeeId, firmaId: employeeLedger.operatingCompanyId, basis: employeeLedger.basis, sammelId: employeeLedger.sammelId })
    .from(employeeLedger)
    .where(and(eq(employeeLedger.id, id), eq(employeeLedger.workspaceId, ws)))
    .limit(1);
  if (!zeile) throw fehler("NICHT_GEFUNDEN", "Diese Buchung gibt es nicht.");
  const alteBasis = zeile.basis as LohnBasis | null;
  let k: Parameters<typeof kontoBuchungKorrigieren>[2];
  if (aktion === "stornieren") {
    k = { aktion, gruppe: a.gruppe === true };
  } else {
    let standardSaetze = alteBasis?.art === "stunden" ? { satzArbeitCents: alteBasis.satzArbeitCents, satzFahrtCents: alteBasis.satzFahrtCents } : null;
    if (!standardSaetze && a.stunden) {
      // Sätze nicht angegeben und die alte Zeile hatte keine Stunden: die Sätze der Person.
      const [p] = await db
        .select({ satzArbeitCents: employees.rateWorkCents, satzFahrtCents: employees.rateDriveCents })
        .from(employees)
        .where(and(eq(employees.id, zeile.employeeId), eq(employees.workspaceId, ws)))
        .limit(1);
      standardSaetze = p ?? null;
    }
    const basis = a.stunden || a.pauschaleCents !== undefined ? basisAus(a, standardSaetze) : undefined;
    k = { aktion, basis, betragCents: cents(a.betragCents, "betragCents", { pflicht: false }) };
  }

  // Betroffene Personen: bei Storno einer ganzen Sammelauszahlung alle ihre Personen, sonst die eine.
  const betroffen =
    aktion === "stornieren" && a.gruppe === true && zeile.sammelId
      ? [...new Set((await db.select({ employeeId: employeeLedger.employeeId }).from(employeeLedger).where(and(eq(employeeLedger.workspaceId, ws), eq(employeeLedger.sammelId, zeile.sammelId)))).map((r) => r.employeeId))]
      : [zeile.employeeId];
  const firmaId = zeile.firmaId;
  const [alle, firmen] = await Promise.all([personenDesWorkspace(ws), ladeFirmen(ws)]);
  const vorher = new Map<string, Awaited<ReturnType<typeof personStand>>>();
  if (firmaId) for (const p of betroffen) vorher.set(p, await personStand(ws, p, firmaId));
  const g = await buchen(ws, vorschau, async (tx) => {
    const r = await kontoBuchungKorrigieren(ws, id, k, ctx.userId, text(a.notiz) ?? null, tx);
    const danach = new Map<string, Awaited<ReturnType<typeof personStand>>>();
    if (firmaId) for (const p of betroffen) danach.set(p, await personStand(ws, p, firmaId, tx));
    return { r, danach };
  });
  const warnungen: string[] = [];
  if (g.ergebnis.r.art === "altsaldo") warnungen.push("Altsaldo: es fließt kein Geld aus einem Geldort, und die Korrektur erscheint nicht in den Bewegungen.");
  return {
    ...kopf(vorschau),
    art: g.ergebnis.r.art,
    neuId: g.ergebnis.r.neuId,
    storniert: g.ergebnis.r.storniert,
    firma: firmaId ? { id: firmaId, name: firmen.find((f) => f.id === firmaId)?.name ?? null } : null,
    personen: betroffen.map((pid) => {
      const p = alle.find((x) => x.id === pid);
      const v = vorher.get(pid);
      return {
        id: pid,
        name: p?.name ?? null,
        aktiv: p?.aktiv ?? null,
        vorher: v ? { saldoCents: v.saldoCents, offenCents: v.offenCents } : null,
        danach: g.ergebnis.danach.get(pid) ?? null,
      };
    }),
    warnungen,
    angelegt: angelegt(g.geschrieben, vorschau),
  };
}

async function umbuchungBuchenWerkzeug(ctx: GeldKontext, a: Args) {
  const ws = ctx.workspaceId;
  const vorschau = istVorschau(a);
  const trotz = a.trotzDublette === true;
  await startPruefen(ws);
  const orte = await geldorteMitFirma(ws);
  const von = text(a.von) ? await geldortAufloesen(ws, text(a.von)!, orte) : null;
  const nach = text(a.nach) ? await geldortAufloesen(ws, text(a.nach)!, orte) : null;
  const datum = datumAus(a.datum);
  const geprueft = pruefeUmbuchungEingabe({
    aktion: "buchen",
    datum,
    betragCents: a.betragCents,
    vonGeldortId: von?.id ?? null,
    nachGeldortId: nach?.id ?? null,
    art: a.art,
    notiz: text(a.notiz) ?? null,
  });
  if (!geprueft.ok) throw fehler("EINGABE", geprueft.fehler);
  if (geprueft.wert.aktion !== "buchen") throw fehler("EINGABE", "Ungültige Eingabe.");
  const { aktion: _aktion, ...e } = geprueft.wert;
  const was = `eine Umbuchung (${e.art}) über ${e.betragCents} Cent am ${datum} von ${von?.name ?? "außen"} nach ${nach?.name ?? "außen"}`;
  const warnungen: string[] = [];
  const w = dublettenRegel(vorschau, await umbuchungDubletten(ws, e), trotz, was);
  if (w) warnungen.push(w);
  const bestand = async (ex: DbExecutor) => ({
    ...(von ? { [von.name]: await geldortBestandCents(ex, ws, von.id) } : {}),
    ...(nach ? { [nach.name]: await geldortBestandCents(ex, ws, nach.id) } : {}),
  });
  const vorher = await bestand(db);
  const g = await buchen(ws, vorschau, async (tx) => {
    // Unter Sperre noch einmal suchen (zwei gleiche Aufrufe nacheinander).
    await dublettenSperren(tx, ws, "umbuchung", [e.vonGeldortId, e.nachGeldortId]);
    dublettenRegel(vorschau, await umbuchungDubletten(ws, e, tx), trotz, was);
    return { r: await umbuchungBuchen(ws, e, ctx.userId, tx), danach: await bestand(tx) };
  });
  return {
    ...kopf(vorschau),
    id: g.ergebnis.r.id,
    art: e.art,
    betragCents: e.betragCents,
    datum,
    von: von ? ortKurz(von) : null,
    nach: nach ? ortKurz(nach) : null,
    bestandVorherCents: vorher,
    bestandDanachCents: g.ergebnis.danach,
    warnungen,
    angelegt: angelegt(g.geschrieben, vorschau),
  };
}

/** Kategorie per Wert („fuel“) oder Bezeichnung („Kraftstoff“). */
function kategorieAus(v: unknown): string {
  const s = text(v);
  const k = s ? EXPENSE_CATEGORIES.find((c) => c.value === s || c.label.toLocaleLowerCase("de") === s.toLocaleLowerCase("de")) : undefined;
  if (!k) {
    throw fehler("EINGABE", "Diese Kategorie gibt es nicht.", { kategorien: EXPENSE_CATEGORIES.map((c) => ({ wert: c.value, name: c.label })) });
  }
  return k.value;
}

const STEUER_WERTE: readonly ExpenseTaxTreatment[] = ["voll", "teilweise", "nicht"];

/**
 * `anteile` einer geteilten Ausgabe: Liste von Deal-IDs (gleichmäßig verteilt
 * wie in der Oberfläche, `anteileGleichmaessig`) oder Liste von {auftrag, betragCents}
 * (ausdrücklich). Die Summe prüft der Dienst (`pruefeAusgabeEingabe`).
 */
function anteileAus(v: unknown, betragCents: number): Anteil[] | null {
  if (v === undefined || v === null) return null;
  const form = "„anteile“ ist entweder eine Liste von Deal-IDs (gleichmäßig verteilt) oder eine Liste von {auftrag, betragCents} (ausdrückliche Beträge), nicht gemischt.";
  if (!Array.isArray(v) || v.length === 0) throw fehler("EINGABE", form);
  if (v.length > ANTEILE_MAX) throw fehler("EINGABE", `Höchstens ${ANTEILE_MAX} Aufträge je Ausgabe.`);
  if (v.every((x) => typeof x === "string")) {
    const ids = (v as string[]).map((x) => x.trim());
    if (new Set(ids).size !== ids.length) throw fehler("DOPPELT", ANTEIL_FEHLER_TEXT.DOPPELT);
    return anteileGleichmaessig(betragCents, ids);
  }
  if (v.every((x) => x !== null && typeof x === "object" && !Array.isArray(x))) {
    return (v as Record<string, unknown>[]).map((x) => {
      const auftrag = text(x.auftrag);
      const c = ganz(x.betragCents);
      if (!auftrag || c === undefined) throw fehler("EINGABE", "Jeder Anteil braucht auftrag (Deal-ID) und betragCents (ganze Cent).");
      return { dealId: auftrag, betragCents: c };
    });
  }
  throw fehler("EINGABE", form);
}

function textAus(v: unknown, feld: string): string | null {
  const s = text(v) ?? null;
  if (s && s.length > TEXT_MAX) throw fehler("EINGABE", `„${feld}“ darf höchstens ${TEXT_MAX} Zeichen haben.`);
  return s;
}

/**
 * Ausgabe buchen über den Dienst von P1b (`ausgabeBuchen`): an einem Auftrag,
 * als Gemeinkosten oder aufgeteilt auf mehrere Aufträge (`anteile`).
 */
async function ausgabeBuchenWerkzeug(ctx: GeldKontext, a: Args) {
  const ws = ctx.workspaceId;
  const vorschau = istVorschau(a);
  await startPruefen(ws);
  const betragCents = cents(a.betragCents, "betragCents")!;
  const kategorie = kategorieAus(a.kategorie);
  const datum = datumAus(a.datum);
  const steuerRoh = text(a.steuer);
  if (steuerRoh !== undefined && !(STEUER_WERTE as readonly string[]).includes(steuerRoh)) {
    throw fehler("EINGABE", "„steuer“ muss voll, teilweise oder nicht sein (ohne Angabe: wie die Kategorie).");
  }
  const steuer = (steuerRoh as ExpenseTaxTreatment | undefined) ?? null;
  const beschreibung = textAus(a.beschreibung, "beschreibung");
  const empfaenger = textAus(a.empfaenger, "empfaenger");
  const anteile = anteileAus(a.anteile, betragCents);
  if (anteile && text(a.auftrag)) throw fehler("AUFTRAG_UND_ANTEILE", AUSGABE_FEHLER_TEXT.AUFTRAG_UND_ANTEILE);
  // Form, Summe der Anteile und Betrag rein prüfen, bevor etwas aufgelöst wird (Firma kommt danach).
  const form = pruefeAusgabeEingabe({ betragCents, kategorie, datum, geldortId: null, firmaId: "x", dealId: text(a.auftrag) ?? null, anteile });
  if (form) throw fehler(form, AUSGABE_FEHLER_TEXT[form]);

  const orte = await geldorteMitFirma(ws);
  const ort = await geldortAufloesen(ws, text(a.geldort) ?? "", orte);
  const zahlende = text(a.zahlendeFirma) ? await firmaAufloesen(ws, text(a.zahlendeFirma)!) : null;
  const auftrag = text(a.auftrag) ? await auftragAufloesen(ws, text(a.auftrag)!) : null;
  const anteilAuftraege = new Map<string, { id: string; name: string }>();
  for (const x of anteile ?? []) anteilAuftraege.set(x.dealId, await auftragAufloesen(ws, x.dealId));

  let firmaId: string | null;
  if (auftrag) {
    firmaId = await resolveDealOperatingCompany(ws, auftrag.id);
    if (text(a.firma)) {
      const f = await firmaAufloesen(ws, text(a.firma)!);
      if (firmaId && f.id !== firmaId) throw fehler("EINGABE", "Mit Auftrag gilt die Firma des Auftrags. Lass „firma“ weg oder buch ohne Auftrag.");
      firmaId ??= f.id;
    }
  } else {
    // Gemeinkosten: Firma, zu der die Kosten gehören; Aufteilung: Firma des Belegs (Standard die des Geldorts).
    firmaId = text(a.firma) ? (await firmaAufloesen(ws, text(a.firma)!)).id : ort.operatingCompanyId;
  }
  // Die zahlende Firma folgt dem Geldort; eine abweichende Angabe ist ein Fehler.
  if (zahlende && !zahlendeFirmaMitGeldort({ firmaId, zahlendeFirmaId: zahlende.id, geldortFirmaId: ort.operatingCompanyId }).ok) {
    uebersetzen(new GeldortBuchungFehler("ZAHLENDE_FIRMA"));
  }

  const warnungen: string[] = [];
  const trotz = a.trotzDublette === true;
  const dublette = { firmaId, betragCents, datum, geldortId: ort.id, kategorie, dealId: auftrag?.id ?? null, anteilDealIds: anteile?.map((x) => x.dealId) ?? null };
  const ziel = auftrag
    ? ` am Auftrag ${auftrag.name}`
    : anteile
      ? ` aufgeteilt auf ${anteile.map((x) => anteilAuftraege.get(x.dealId)?.name ?? x.dealId).join(", ")}`
      : "";
  const kategorieName = EXPENSE_CATEGORIES.find((c) => c.value === kategorie)?.label ?? kategorie;
  const was = `eine Ausgabe (${kategorieName}) über ${betragCents} Cent am ${datum} aus ${ort.name}${ziel}`;
  const w = dublettenRegel(vorschau, await ausgabeDubletten(ws, dublette), trotz, was);
  if (w) warnungen.push(w);
  const bestandVorher = await geldortBestandCents(db, ws, ort.id);
  const g = await buchen(ws, vorschau, async (tx) => {
    // Unter Sperre noch einmal suchen (zwei gleiche Aufrufe nacheinander).
    await dublettenSperren(tx, ws, "ausgabe", [ort.id]);
    dublettenRegel(vorschau, await ausgabeDubletten(ws, dublette, tx), trotz, was);
    const r = await ausgabeBuchen(
      ws,
      { betragCents, kategorie, datum, geldortId: ort.id, firmaId, dealId: auftrag?.id ?? null, anteile, beschreibung, empfaenger, steuer },
      ctx.userId,
      tx
    );
    return { ...r, bestandDanach: await geldortBestandCents(tx, ws, ort.id) };
  });
  const firmaName = firmaId ? ((await ladeFirmen(ws)).find((f) => f.id === firmaId)?.name ?? null) : null;
  return {
    ...kopf(vorschau),
    id: g.ergebnis.id,
    belegnummer: g.ergebnis.belegnummer,
    gehoertZu: auftrag ? { auftrag } : anteile ? "aufgeteilt" : "Gemeinkosten",
    firma: firmaId ? { id: firmaId, name: firmaName } : null,
    anteile: g.ergebnis.anteile.map((x) => ({ auftrag: anteilAuftraege.get(x.dealId) ?? { id: x.dealId, name: null }, betragCents: x.betragCents })),
    firmaId,
    geldort: ortKurz(ort),
    betragCents,
    kategorie,
    steuer: g.ergebnis.steuer,
    datum,
    geldortBestand: { vorherCents: bestandVorher, danachCents: g.ergebnis.bestandDanach },
    warnungen,
    angelegt: angelegt(g.geschrieben, vorschau),
  };
}

/**
 * Ausgabe stornieren über den Dienst von P1b (`ausgabeStornieren`): Gegenbuchung
 * mit negativem Betrag, gleichem Datum und Geldort, Anteile gespiegelt, eigene
 * Belegnummer. Nichts wird gelöscht.
 */
async function ausgabeStornierenWerkzeug(ctx: GeldKontext, a: Args) {
  const ws = ctx.workspaceId;
  const vorschau = istVorschau(a);
  await startPruefen(ws);
  const id = text(a.ausgabeId);
  if (!id) throw fehler("EINGABE", "„ausgabeId“ fehlt (ID aus crm_geld_bewegungen oder crm_auftrag_kosten).");
  const grund = textAus(a.grund, "grund");
  const alt = await ausgabeLesen(ws, id);
  if (!alt) throw fehler("NICHT_GEFUNDEN", AUSGABE_FEHLER_TEXT.NICHT_GEFUNDEN);
  const orte = await geldorteMitFirma(ws);
  const ort = alt.geldortId ? orte.find((o) => o.id === alt.geldortId) ?? null : null;
  const bestandVorher = alt.geldortId ? await geldortBestandCents(db, ws, alt.geldortId) : null;
  const g = await buchen(ws, vorschau, async (tx) => {
    // Gleiche Sperre wie das Buchen einer Ausgabe aus diesem Geldort über die Werkzeuge.
    if (alt.geldortId) await dublettenSperren(tx, ws, "ausgabe", [alt.geldortId]);
    const r = await ausgabeStornieren(ws, id, ctx.userId, { grund }, tx);
    return { r, bestandDanach: alt.geldortId ? await geldortBestandCents(tx, ws, alt.geldortId) : null };
  });
  const gegen = g.geschrieben.ausgaben.find((x) => x.id === g.ergebnis.r.id);
  const namen = new Map(alt.anteile.map((x) => [x.dealId, x.dealName]));
  const gegenAnteile = g.geschrieben.anteile
    .filter((x) => x.ausgabeId === g.ergebnis.r.id)
    .map((x) => ({ dealId: x.dealId, dealName: namen.get(x.dealId) ?? null, betragCents: x.betragCents }));
  const warnungen: string[] = [];
  if (alt.dealId || alt.anteile.length > 0) warnungen.push("Die Kosten der betroffenen Aufträge sinken um diesen Betrag (Marge steigt).");
  return {
    ...kopf(vorschau),
    ausgabe: {
      id: alt.id,
      datum: alt.datum,
      betragCents: alt.betragCents,
      kategorie: alt.kategorie,
      beschreibung: alt.beschreibung,
      belegnummer: alt.belegnummer,
      dealId: alt.dealId,
      anteile: anteileAnsicht(alt.anteile),
    },
    gegenbuchung: {
      id: g.ergebnis.r.id,
      belegnummer: g.ergebnis.r.belegnummer,
      datum: gegen?.datum ?? alt.datum,
      betragCents: gegen?.betragCents ?? -alt.betragCents,
      beschreibung: gegen?.beschreibung ?? null,
      anteile: anteileAnsicht(gegenAnteile),
    },
    geldort: ort ? ortKurz(ort) : null,
    geldortBestand: bestandVorher === null ? null : { vorherCents: bestandVorher, danachCents: g.ergebnis.bestandDanach },
    warnungen,
    angelegt: angelegt(g.geschrieben, vorschau),
  };
}

const KONTO_ARTEN: Record<KontoBuchungArt, { kind: "earning" | "in_kind" | "reimbursement"; quelle: "lohn" | "sachbezug" | "auslage"; name: string }> = {
  lohn: { kind: "earning", quelle: "lohn", name: "Lohn ohne Auftrag" },
  sachbezug: { kind: "in_kind", quelle: "sachbezug", name: "Sachbezug" },
  erstattung: { kind: "reimbursement", quelle: "auslage", name: "Erstattung" },
};

/**
 * Freie Buchung im Mitarbeiterkonto über den Dienst von P1b (`kontoBuchen`):
 * Lohn ohne Auftrag (Betrag oder Arbeitsminuten mit dem Satz der Person),
 * Sachbezug oder Erstattung (optional an einem Auftrag).
 */
async function kontoBuchenWerkzeug(ctx: GeldKontext, a: Args) {
  const ws = ctx.workspaceId;
  const vorschau = istVorschau(a);
  const trotz = a.trotzDublette === true;
  await startPruefen(ws);
  const art = text(a.art);
  if (!art || !(art in KONTO_ARTEN)) throw fehler("EINGABE", "„art“ muss lohn (ohne Auftrag), sachbezug oder erstattung sein.");
  const k = KONTO_ARTEN[art as KontoBuchungArt];
  const notiz = textAus(a.notiz, "notiz");
  const datum = datumAus(a.datum);
  if (text(a.auftrag) && art !== "erstattung") {
    throw fehler("EINGABE", "Einen Auftrag gibt es hier nur bei der Erstattung. Lohn an einem Auftrag bucht crm_lohn_buchen.");
  }
  const roh: Omit<KontoBuchungEingabe, "employeeId" | "firmaId"> = {
    art: art as KontoBuchungArt,
    datum,
    betragCents: (a.betragCents ?? null) as number | null,
    arbeitMin: (a.arbeitMinuten ?? null) as number | null,
    dealId: text(a.auftrag) ?? null,
    notiz,
  };
  const form = pruefeKontoBuchung({ ...roh, employeeId: "x", firmaId: "x" });
  if (form) throw fehler(form, KONTO_BUCHUNG_TEXT[form]);

  const person = await personAufloesen(ws, text(a.person) ?? "", undefined, personOpts(a));
  const auftrag = roh.dealId ? await auftragAufloesen(ws, roh.dealId) : null;
  const firmen = await ladeFirmen(ws);
  let firma: { id: string; name: string };
  if (auftrag) {
    const id = await resolveDealOperatingCompany(ws, auftrag.id);
    const angegeben = text(a.firma) ? await firmaAufloesen(ws, text(a.firma)!) : null;
    if (id && angegeben && angegeben.id !== id) throw fehler("EINGABE", "Mit Auftrag gilt die Firma des Auftrags. Lass „firma“ weg.");
    const fid = id ?? angegeben?.id;
    if (!fid) throw fehler("EINGABE", "Der Auftrag hat keine Firma. Gib „firma“ an.");
    firma = { id: fid, name: firmen.find((f) => f.id === fid)?.name ?? angegeben?.name ?? "" };
  } else if (text(a.firma)) {
    firma = await firmaAufloesen(ws, text(a.firma)!);
  } else if (firmen.length === 1) {
    firma = firmen[0];
  } else {
    throw fehler("EINGABE", `„firma“ fehlt. Gib die Firma an, zu der die Buchung gehört (${firmen.map((f) => f.name).join(", ")}).`, { firmen });
  }

  // Betrag wie der Dienst: Stunden mit dem Satz Arbeit der Person, sonst der Betrag.
  let betragCents = roh.betragCents ?? 0;
  if (art === "lohn" && roh.arbeitMin) {
    const [p] = await db
      .select({ satzArbeitCents: employees.rateWorkCents, satzFahrtCents: employees.rateDriveCents })
      .from(employees)
      .where(and(eq(employees.id, person.id), eq(employees.workspaceId, ws)))
      .limit(1);
    if (!p || !(p.satzArbeitCents > 0)) throw fehler("KEIN_SATZ", KONTO_BUCHUNG_TEXT.KEIN_SATZ);
    betragCents = stundenBetragCents({ art: "stunden", arbeitMin: roh.arbeitMin, fahrtMin: 0, satzArbeitCents: p.satzArbeitCents, satzFahrtCents: p.satzFahrtCents, herkunft: "manuell" });
  }
  const eingabe: KontoBuchungEingabe = { ...roh, employeeId: person.id, firmaId: firma.id };

  const warnungen: string[] = [];
  const inaktiv = inaktivWarnung(person);
  if (inaktiv) warnungen.push(inaktiv);
  const dublette = { employeeId: person.id, firmaId: firma.id, kind: k.kind, quelle: k.quelle, betragCents, datum, dealId: auftrag?.id ?? null };
  const was = `${k.name} über ${betragCents} Cent für ${person.name} am ${datum}${auftrag ? ` am Auftrag ${auftrag.name}` : ""}`;
  const w = dublettenRegel(vorschau, await kontoDubletten(ws, dublette), trotz, was);
  if (w) warnungen.push(w);
  const vorher = await personStand(ws, person.id, firma.id);
  const g = await buchen(ws, vorschau, async (tx) => {
    // Zuordnungssperre der Person (dieselbe wie Auszahlung und Dienst), dann noch einmal suchen.
    await zuordnungenSperren(tx, ws, [person.id], firma.id);
    dublettenRegel(vorschau, await kontoDubletten(ws, dublette, tx), trotz, was);
    const r = await kontoBuchen(ws, eingabe, ctx.userId, tx);
    return { r, danach: await personStand(ws, person.id, firma.id, tx) };
  });
  const { r, danach } = g.ergebnis;
  if (art === "sachbezug") {
    warnungen.push("Sachbezug zählt nicht als Kosten in der Marge.");
    if (r.zugeordnetCents < r.betragCents) {
      warnungen.push(`${r.betragCents - r.zugeordnetCents} Cent sind noch keiner Forderung zugeordnet und werden mit späteren Forderungen verrechnet.`);
    }
  }
  const zuordnung = g.geschrieben.zuordnungen
    .filter((z) => z.auszahlungId === r.ledgerId)
    .map((z) => {
      const f = vorher.offeneForderungen.find((x) => x.id === z.forderungId);
      return { forderungId: z.forderungId, betragCents: z.betragCents, text: f?.text ?? null, dealId: f?.dealId ?? null };
    });
  return {
    ...kopf(vorschau),
    art,
    person: personKurz(person),
    firma,
    ...(auftrag ? { auftrag } : {}),
    datum,
    ledgerId: r.ledgerId,
    betragCents: r.betragCents,
    zugeordnetCents: r.zugeordnetCents,
    zuordnung,
    vorher: { saldoCents: vorher.saldoCents, offenCents: vorher.offenCents },
    danach,
    warnungen,
    angelegt: angelegt(g.geschrieben, vorschau),
  };
}

async function geldortStartbestand(ctx: GeldKontext, a: Args) {
  const ws = ctx.workspaceId;
  const vorschau = istVorschau(a);
  // Wie PATCH /api/v1/geld/orte/[id]: Geldorte ändern nur Admins.
  if (ctx.workspaceRole !== "admin") throw fehler("NUR_ADMIN", "Das dürfen nur Admins.");
  await startPruefen(ws);
  const ort = await geldortAufloesen(ws, text(a.geldort) ?? "");
  const patch: Record<string, unknown> = { startbestandCents: a.startbestandCents };
  if (a.startDatum !== undefined) patch.startDatum = a.startDatum;
  const geprueft = pruefeGeldortPatch(patch);
  if (!geprueft.ok) throw fehler("EINGABE", geprueft.fehler);
  const vorher = await geldortBestandCents(db, ws, ort.id);
  const g = await buchen(ws, vorschau, async (tx) => {
    const neu = await geldortAendern(ws, ort.id, geprueft.wert, tx);
    if (!neu) throw fehler("UNBEKANNT", "Diesen Geldort gibt es nicht.");
    return { neu, danach: await geldortBestandCents(tx, ws, ort.id) };
  });
  return {
    ...kopf(vorschau),
    geldort: ortKurz(ort),
    vorher: { startbestandCents: ort.startbestandCents, startDatum: ort.startDatum, bestandCents: vorher },
    danach: { startbestandCents: g.ergebnis.neu.startbestandCents, startDatum: g.ergebnis.neu.startDatum, bestandCents: g.ergebnis.danach },
    angelegt: angelegt(g.geschrieben, vorschau),
  };
}

// ─── P4: Verrechnung zwischen den Firmen und Abos ─────────────────────────────

/** Zeitraum aus von und bis (beide optional, JJJJ-MM-TT). */
function zeitraumAus(a: Args): { von: string | undefined; bis: string | undefined } {
  const von = text(a.von);
  const bis = text(a.bis);
  if (von && !istDatum(von)) throw fehler("EINGABE", "„von“ muss JJJJ-MM-TT sein.");
  if (bis && !istDatum(bis)) throw fehler("EINGABE", "„bis“ muss JJJJ-MM-TT sein.");
  if (von && bis && von > bis) throw fehler("EINGABE", "„von“ liegt nach „bis“.");
  return { von, bis };
}

/**
 * Verrechnung zwischen den Firmen lesen (`ladeFirmenverrechnung`): Stand je
 * Firmenpaar, Posten im Zeitraum, Umbuchungen über Kreuz, die nicht zählen.
 */
async function firmenverrechnungWerkzeug(ctx: GeldKontext, a: Args) {
  const ws = ctx.workspaceId;
  const { von, bis } = zeitraumAus(a);
  const limit = Math.min(Math.max(ganz(a.limit) ?? 100, 1), 500);
  const v = await ladeFirmenverrechnung(ws, { von, bis });
  const firmaName = new Map(v.firmen.map((f) => [f.id, f.name]));
  const firma = (id: string | null) => (id ? { id, name: firmaName.get(id) ?? null } : null);
  const saldo = (s: FirmenSaldo) => ({
    satz: saldoSatz(s, (id) => firmaName.get(id) ?? "Unbekannte Firma", euroText),
    schuldner: firma(s.schuldnerFirmaId),
    glaeubiger: firma(s.glaeubigerFirmaId),
    betragCents: s.betragCents,
  });
  const gezeigt = v.posten.slice(0, limit);
  return {
    einheit: "Cent",
    eingerichtet: v.startTag !== null,
    gezaehltAb: v.startTag,
    regel:
      "Abgeleitet, keine eigene Buchung: Auszahlung, Ausgabe (je Anteil) oder Kundenzahlung, bei der die Firma des Geldorts nicht die Firma des Lohns oder Auftrags ist, und jede Umbuchung zwischen Geldorten verschiedener Firmen (gleich welcher Art). Nur mit Geldort und wie im Bestand ab dem Startdatum des Geldorts; ein Storno folgt seinem Original. Ausgleich buchen: crm_umbuchung_buchen mit art firmenausgleich.",
    stand: v.stand.map(saldo),
    standHeute: v.standHeute.map(saldo),
    zeitraum: { von: von ?? null, bis: bis ?? null },
    imZeitraum: v.imZeitraum.map(saldo),
    anzahl: v.posten.length,
    gezeigt: gezeigt.length,
    posten: gezeigt.map((p) => ({
      id: p.id,
      quelleId: p.quelleId,
      art: p.art,
      datum: p.datum,
      betragCents: p.betragCents,
      schuldner: firma(p.schuldnerFirmaId),
      glaeubiger: firma(p.glaeubigerFirmaId),
      geldort: { id: p.geldortId, name: p.geldortName },
      text: p.text,
      auftrag: p.dealId ? { id: p.dealId, name: p.dealName } : null,
      person: p.employeeId ? { id: p.employeeId, name: p.employeeName } : null,
      umkehr: p.umkehr,
      storniert: p.storniert,
      anteil: p.anteil,
    })),
  };
}

/** Fällige Abos (`faelligeAbos`); mit alle: true auch alle Vorlagen. */
async function abosFaelligWerkzeug(ctx: GeldKontext, a: Args) {
  const ws = ctx.workspaceId;
  const [faellig, vorlagen] = await Promise.all([faelligeAbos(ws), a.alle === true ? vorlagenLesen(ws) : Promise.resolve(null)]);
  return {
    einheit: "Cent",
    heute: berlinDateString(),
    hinweis: "Abos buchen sich nie von selbst. Buchen mit crm_abo_buchen (Vorschau zuerst).",
    faellig: faellig.map((f) => ({
      vorlageId: f.vorlageId,
      name: f.name,
      betragCents: f.betragCents,
      kategorie: f.kategorie,
      kategorieText: f.kategorieText,
      geldort: { id: f.geldortId, name: f.geldortName, aktiv: f.geldortAktiv },
      firma: { id: f.firmaId, name: f.firmaName },
      rhythmus: f.rhythmus,
      zeitraum: f.zeitraum,
      zeitraumText: f.zeitraumText,
      faelligAm: f.faelligAm,
      ueberfaellig: f.ueberfaellig,
      notiz: f.notiz,
    })),
    ...(vorlagen
      ? {
          vorlagen: vorlagen.map((v) => ({
            id: v.id,
            name: v.name,
            betragCents: v.betragCents,
            kategorie: v.kategorie,
            geldort: { id: v.geldortId, name: v.geldortName, aktiv: v.geldortAktiv },
            firma: { id: v.firmaId, name: v.firmaName },
            rhythmus: v.rhythmusText,
            faelligAb: v.giltAb,
            aktiv: v.aktiv,
            notiz: v.notiz,
          })),
        }
      : {}),
  };
}

/**
 * Ein Abo als Ausgabe buchen (`aboBuchen` über `ausgabeBuchen`): Gemeinkosten
 * der Firma des Abos, Betrag, Datum und Geldort änderbar. Die Ausgabe merkt
 * sich Abo und Zeitraum; ein zweites Buchen im selben Zeitraum lehnt der
 * Dienst ab.
 */
async function aboBuchenWerkzeug(ctx: GeldKontext, a: Args) {
  const ws = ctx.workspaceId;
  const vorschau = istVorschau(a);
  const trotz = a.trotzDublette === true;
  await startPruefen(ws);
  const vorlagen = await vorlagenLesen(ws);
  const v = eindeutigVorlage(vorlagen, text(a.vorlage) ?? "");
  const betragCents = cents(a.betragCents, "betragCents", { pflicht: false });
  const datum = text(a.datum) ? datumAus(a.datum) : null;
  const zeitraum = text(a.zeitraum) ?? null;
  const beschreibung = textAus(a.beschreibung, "beschreibung");
  const steuerRoh = text(a.steuer);
  if (steuerRoh !== undefined && !(STEUER_WERTE as readonly string[]).includes(steuerRoh)) {
    throw fehler("EINGABE", "„steuer“ muss voll, teilweise oder nicht sein (ohne Angabe: wie die Kategorie).");
  }
  const orte = await geldorteMitFirma(ws);
  const ort = text(a.geldort) ? await geldortAufloesen(ws, text(a.geldort)!, orte) : orte.find((o) => o.id === v.geldortId);
  if (!ort) throw fehler("GELDORT_UNBEKANNT", "Den Geldort dieses Abos gibt es nicht mehr. Gib „geldort“ an.");

  const warnungen: string[] = [];
  const betrag = betragCents ?? v.betragCents;
  if (betrag !== v.betragCents) warnungen.push(`Der Betrag weicht vom Abo ab (Abo: ${v.betragCents} Cent).`);
  if (ort.operatingCompanyId !== v.firmaId) warnungen.push(`Der Geldort gehört nicht zu ${v.firmaName}: die Buchung zählt in der Verrechnung zwischen den Firmen.`);
  const bestandVorher = await geldortBestandCents(db, ws, ort.id);
  // Probelauf liefert Datum und Zeitraum, wie der Dienst sie wählt; erst danach die Dublettensuche.
  const g = await buchen(ws, vorschau, async (tx) => {
    await dublettenSperren(tx, ws, "ausgabe", [ort.id]);
    const r = await aboBuchen(
      ws,
      // Die Dublettenregel des Werkzeugs (Vorschau warnt, Buchen nur mit trotzDublette) gilt unten; der Dienst prüft hier nicht noch einmal.
      { vorlageId: v.id, zeitraum, betragCents: betrag, datum, geldortId: ort.id, beschreibung, steuer: (steuerRoh as ExpenseTaxTreatment | undefined) ?? null, trotzDublette: true },
      ctx.userId,
      tx,
    );
    // Gleiche Ausgabe ohne dieses Abo im Fenster ±7 Tage (etwa per Import oder von Hand), wie der Abo-Dialog (Abschlussreview K5).
    const treffer = (await aboDubletten(ws, { vorlageId: v.id, betragCents: betrag, datum: r.datum, firmaId: v.firmaId, geldortId: ort.id }, tx)).map(
      (d) => `${d.id} vom ${d.datum}`,
    );
    const was = `eine Ausgabe über ${betrag} Cent um den ${r.datum} (±7 Tage) aus ${ort.name}`;
    const w = dublettenRegel(vorschau, treffer, trotz, was);
    return { r, warnung: w, bestandDanach: await geldortBestandCents(tx, ws, ort.id) };
  });
  if (g.ergebnis.warnung) warnungen.push(g.ergebnis.warnung);
  const { r } = g.ergebnis;
  return {
    ...kopf(vorschau),
    abo: { id: v.id, name: v.name, betragCents: v.betragCents, rhythmus: v.rhythmusText },
    zeitraum: r.zeitraum,
    id: r.id,
    belegnummer: r.belegnummer,
    betragCents: r.betragCents,
    datum: r.datum,
    beschreibung: r.beschreibung,
    kategorie: v.kategorie,
    steuer: r.steuer,
    firma: { id: v.firmaId, name: v.firmaName },
    geldort: ortKurz(ort),
    geldortBestand: { vorherCents: bestandVorher, danachCents: g.ergebnis.bestandDanach },
    warnungen,
    angelegt: angelegt(g.geschrieben, vorschau),
  };
}

/** Abo per ID oder eindeutigem Namen; ausgeschaltete nur per ID oder genauem Namen. */
function eindeutigVorlage<T extends { id: string; name: string; aktiv: boolean }>(liste: readonly T[], q: string): T {
  const perId = liste.find((v) => v.id === q.trim());
  if (perId) return perId;
  return eindeutig(
    liste.filter((v) => v.aktiv),
    q,
    "Abo",
    () => ({}),
    { genauGewinnt: true },
  );
}

/** Höchstbetrag je Kundenzahlung (100.000 €) und frühestes Datum: Tippfehler verbrauchen sonst eine Belegnummer. */
export const KUNDENZAHLUNG_MAX_CENTS = 10_000_000;
export const KUNDENZAHLUNG_FRUEHESTENS = "2020-01-01";
const ZAHLUNG_STEUER: readonly IncomeTaxTreatment[] = ["betriebseinnahme", "nicht_steuerbar"];

/** Wie `textAus`, aber ein falscher Typ ist ein Fehler statt still leer (die Route hat kein Schema davor). */
function zahlungText(v: unknown, feld: string): string | undefined {
  if (v !== undefined && v !== null && typeof v !== "string") throw fehler("EINGABE", `„${feld}“ muss Text sein.`);
  return textAus(v, feld) ?? undefined;
}

/**
 * Kundenzahlung an einem Auftrag buchen, über denselben Dienst wie
 * `POST /deals/[recordId]/payments` (`createPayment`), Quelle „api“. Auch
 * `POST /api/v1/geld/kundenzahlung` läuft hierüber.
 *
 * Der Kunde bekommt nur mit `kundeBenachrichtigen: true` eine Nachricht. Ohne
 * den Schalter fällt die Meldung „Anzahlung erhalten“ weg, und `nachZahlung`
 * setzt `bezahlt_am` nicht: daran hängt die automatische Bewertungsanfrage.
 * `stillGebuchtMerken` hält das am Auftrag fest, damit auch ein späterer
 * Vorgang (Rechnung hochladen, Zahlung bearbeiten) nichts auslöst. Steht der
 * Umzug noch aus, bleibt die Bewertungsanfrage danach möglich.
 */
async function kundenzahlungBuchenWerkzeug(ctx: GeldKontext, a: Args) {
  const ws = ctx.workspaceId;
  const vorschau = istVorschau(a);
  const trotz = a.trotzDublette === true;
  const benachrichtigen = a.kundeBenachrichtigen === true;
  await startPruefen(ws);
  const betragCents = cents(a.betragCents, "betragCents")!;
  if (betragCents > KUNDENZAHLUNG_MAX_CENTS) {
    throw fehler("EINGABE", `„betragCents“ ist zu hoch: höchstens ${euroText(KUNDENZAHLUNG_MAX_CENTS)} je Zahlung (ganze Cent, 200 € = 20000).`);
  }
  if (a.datum !== undefined && a.datum !== null && typeof a.datum !== "string") throw fehler("EINGABE", "„datum“ muss JJJJ-MM-TT sein.");
  const datum = datumAus(a.datum);
  if (datum < KUNDENZAHLUNG_FRUEHESTENS) throw fehler("EINGABE", `„datum“ liegt vor dem ${KUNDENZAHLUNG_FRUEHESTENS}. Bitte den Tag des Zahlungseingangs angeben.`);
  if (datum > berlinDateString()) throw fehler("EINGABE", "„datum“ liegt in der Zukunft. Bitte den Tag des Zahlungseingangs angeben.");
  const art = zahlungsartAus(a.zahlungsart);
  if (art === "ungueltig") throw fehler("EINGABE", ZAHLUNGSART_FEHLER);
  const steuer = (zahlungText(a.steuer, "steuer") ?? "betriebseinnahme") as IncomeTaxTreatment;
  if (!ZAHLUNG_STEUER.includes(steuer)) throw fehler("EINGABE", "„steuer“ muss betriebseinnahme oder nicht_steuerbar sein.");
  const zahler = zahlungText(a.zahler, "zahler");
  const referenz = zahlungText(a.referenz, "referenz");
  const notiz = zahlungText(a.notiz, "notiz");

  const auftrag = await auftragAufloesen(ws, text(a.auftrag) ?? "");
  const ort = await geldortAufloesen(ws, text(a.geldort) ?? "");
  const [firmaId, firmen, wert, bestandVorher, meldungen] = await Promise.all([
    resolveDealOperatingCompany(ws, auftrag.id),
    ladeFirmen(ws),
    offenerRest(ws, auftrag.id),
    geldortBestandCents(db, ws, ort.id),
    ladeZahlungsmeldungen(ws, auftrag.id),
  ]);
  const firma = firmaId ? { id: firmaId, name: firmen.find((f) => f.id === firmaId)?.name ?? null } : null;
  // Kaution und durchlaufende Posten zählen wie überall nicht auf den Preis.
  const zaehlt = steuer === "betriebseinnahme";
  const warnungen: string[] = [];
  const was = `eine Zahlung über ${betragCents} Cent um den ${datum} (±3 Tage) am Auftrag ${auftrag.name}`;
  const suche = (ex: DbExecutor) => zahlungDubletten(ws, { dealId: auftrag.id, betragCents, datum }, ex);
  const trefferText = (d: { id: string; datum: string }) => `${d.id} vom ${d.datum}`;
  const w = dublettenRegel(vorschau, (await suche(db)).map(trefferText), trotz, was);
  if (w) warnungen.push(w);
  for (const m of meldungen) {
    warnungen.push(
      `Der Kunde hat ${euroText(m.betragCent)} schon selbst als bezahlt gemeldet (${m.variante === "deposit" ? "Anzahlung" : "Restzahlung"}, ${berlinDateString(new Date(m.gemeldetAm))}), die Meldung ist noch offen. Ist es dieselbe Zahlung: nur hier buchen und die Meldung in der Akte verwerfen, sonst steht das Geld doppelt da.`
    );
  }
  if (!zaehlt) warnungen.push("Nicht steuerbar (etwa Kaution): zählt nicht auf den Auftragswert und bekommt keine Belegnummer.");
  if (!firma) warnungen.push("Der Auftrag hat keine Firma: die Zahlung bekommt keine Belegnummer.");
  else if (ort.operatingCompanyId !== firma.id) {
    warnungen.push(`Der Geldort gehört zu ${ort.firmaName}, nicht zur Firma des Auftrags: die Zahlung zählt in der Verrechnung zwischen den Firmen.`);
  }
  if (datum < ort.startDatum) warnungen.push(`Das Datum liegt vor dem Startdatum des Geldorts (${ort.startDatum}): die Zahlung ändert seinen Bestand nicht.`);

  const g = await buchen(ws, vorschau, async (tx) => {
    // Unter Sperre noch einmal suchen (zwei gleiche Aufrufe nacheinander).
    await dublettenSperren(tx, ws, "kundenzahlung", [auftrag.id]);
    const bekannt = await suche(tx);
    dublettenRegel(vorschau, bekannt.map(trefferText), trotz, was);
    // Erst unter der Sperre lesen: eine gleichzeitige andere Zahlung zählt dann mit.
    const bezahltVorher = await bezahltBisherCent(ws, auftrag.id, tx);
    const zahlung = await createPayment(
      ws,
      auftrag.id,
      {
        date: datum,
        amount: centZuDezimal(betragCents),
        payer: zahler,
        paymentMethod: art,
        reference: referenz,
        notes: notiz,
        operatingCompanyId: firmaId,
        taxTreatment: steuer,
        quelle: "api",
        createdBy: ctx.userId,
        geldortId: ort.id,
      },
      tx
    );
    let still: StillGebucht | null = null;
    if (benachrichtigen) await stilleSperreAufheben(tx, ws, auftrag.id);
    else still = await stillGebuchtMerken(tx, { workspaceId: ws, dealId: auftrag.id, firmaId, userId: ctx.userId });
    return { zahlung, bezahltVorher, still, bekannt: bekannt.map((d) => d.id), bestandDanach: await geldortBestandCents(tx, ws, ort.id) };
  });
  const { zahlung, bezahltVorher, still, bekannt, bestandDanach } = g.ergebnis;
  const summeDanach = bezahltVorher + (zaehlt ? betragCents : 0);
  const rest = (bezahlt: number) => (wert.gesamtCent === null ? null : Math.max(0, wert.gesamtCent - bezahlt));
  const restDanach = rest(summeDanach);
  if (zaehlt && wert.gesamtCent !== null && summeDanach > wert.gesamtCent) {
    warnungen.push(`Die Zahlungen übersteigen den Auftragswert: danach ${euroText(summeDanach)} gezahlt bei ${euroText(wert.gesamtCent)}.`);
  }
  const folgen = vorschau ? null : await kundenzahlungFolgen(ctx, auftrag.id, benachrichtigen);
  if (folgen) {
    warnungen.push(...folgen.warnungen);
    // Die Oberfläche nimmt die Sperre nicht: hat jemand dort im selben Moment gebucht, steht es jetzt da.
    try {
      const neu = (await suche(db)).filter((d) => d.id !== zahlung.id && !bekannt.includes(d.id));
      if (neu.length > 0) warnungen.push(`Achtung, mögliche Dublette: ${was} kam gleichzeitig dazu (${neu.map(trefferText).join(", ")}). Bitte prüfen und eine davon stornieren.`);
    } catch (err) {
      console.error("[kundenzahlung] Dublettensuche nach dem Buchen fehlgeschlagen:", err);
    }
  }

  return {
    ...kopf(vorschau),
    id: zahlung.id,
    belegnummer: zahlung.receiptNumber,
    auftrag,
    firma,
    betragCents,
    datum,
    zahlungsart: art,
    zahler: zahler ?? null,
    referenz: referenz ?? null,
    notiz: notiz ?? null,
    steuer,
    bisherGezahltCents: bezahltVorher,
    summeDanachCents: summeDanach,
    // quelle: rechnung, annahme, angebot, stunden (Betrag steht erst mit der Rechnung fest) oder keins.
    auftragswert: { betragCents: wert.gesamtCent, quelle: wert.quelle },
    offenerRest: { vorherCents: rest(bezahltVorher), danachCents: restDanach },
    geldort: ortKurz(ort),
    geldortBestand: { vorherCents: bestandVorher, danachCents: bestandDanach },
    kundeBenachrichtigen: benachrichtigen,
    // Stand nach der Buchung, in der Vorschau die Vorhersage; auch true, wenn eine frühere stille Buchung gesperrt hat.
    bewertungsAutomatikGesperrt: still?.bewertungGesperrt ?? false,
    ...(folgen ? { stufeAufBezahlt: folgen.stufeGesetzt } : {}),
    hinweise: [
      ...(still === null
        ? [
            "Der Kunde kann eine Nachricht bekommen: „Anzahlung erhalten“, wenn die vereinbarte Anzahlung damit gedeckt ist, und nach voller Zahlung die automatische Bewertungsanfrage (je nach Einstellung der Firma).",
          ]
        : [
            stillHinweis(still),
            still.anzahlungStumm
              ? "Die vereinbarte Anzahlung ist gedeckt. „Anzahlung erhalten“ geht für diesen Auftrag auch später nicht automatisch raus."
              : "„Anzahlung erhalten“ kann später noch rausgehen: wenn ein Mensch in der Oberfläche eine Zahlung bucht oder bearbeitet, eine vereinbarte Anzahlung dann gedeckt ist und Portal-Nachrichten eingeschaltet sind.",
          ]),
      ...(vorschau && restDanach === 0 ? ["Der Auftrag ist danach voll bezahlt. Ist er durchgeführt und die Rechnung gestellt, wechselt er auf Bezahlt."] : []),
      ...(vorschau ? ["Vorschau: ID und Belegnummer gibt es nach der Vorschau nicht mehr."] : []),
    ],
    warnungen,
  };
}

function stillHinweis(s: StillGebucht): string {
  const keine = "Der Kunde bekommt durch diese Buchung keine Nachricht.";
  if (!s.bewertungGesperrt) return `${keine} Der Umzug steht noch aus, die automatische Bewertungsanfrage nach dem Umzug bleibt möglich.`;
  if (s.umzugStehtAus) {
    return `${keine} Der Umzug steht noch aus, aber eine frühere stille Buchung hat die automatische Bewertungsanfrage für den Auftrag schon gesperrt, und das bleibt so; von Hand geht sie weiter.`;
  }
  return `${keine} Für den Auftrag wird auch später keine automatische Bewertungsanfrage mehr vorgemerkt; von Hand geht sie weiter.`;
}

/**
 * Folgen nach dem Festschreiben, wie an der Zahlungs-Route. Die Zahlung steht
 * schon: ein Fehler hier wird Warnung, nie ein Fehler des Aufrufs (sonst bucht
 * jemand noch einmal).
 */
async function kundenzahlungFolgen(ctx: GeldKontext, dealId: string, benachrichtigen: boolean): Promise<{ stufeGesetzt: boolean; warnungen: string[] }> {
  const ws = ctx.workspaceId;
  const warnungen: string[] = [];
  const schritt = async <T>(was: string, fn: () => Promise<T>): Promise<T | null> => {
    try {
      return await fn();
    } catch (err) {
      console.error(`[kundenzahlung] ${was} fehlgeschlagen:`, err);
      warnungen.push(`Die Zahlung ist gebucht, aber dieser Schritt hat nicht geklappt: ${was}.`);
      return null;
    }
  };
  // `createPayment` lässt das mit eigener Transaktion des Aufrufers aus.
  await schritt("Anzeige „Rechnung offen“ nachführen", () => aktualisiereWartet(ws, dealId));
  if (benachrichtigen) await schritt("Kunden benachrichtigen", () => maybeNotifyDepositReceived({ workspaceId: ws, dealRecordId: dealId }));
  const nach = await schritt("Stufe nachführen", () => nachZahlung(ws, dealId, ctx.userId, { ohneBewertungsAnker: !benachrichtigen }));
  await schritt("offene Zahlungserinnerungen stoppen", () => erinnerungenStoppen(ws, dealId, "zahlung"));
  return { stufeGesetzt: nach?.stufeGesetzt === true, warnungen };
}

// ─── Einstieg ───────────────────────────────────────────────────────────────

export function istGeldWerkzeug(name: string): name is GeldWerkzeug {
  return (GELD_WERKZEUGE as readonly string[]).includes(name);
}

export const UNERWARTET_LESEN_TEXT = "Das ließ sich gerade nicht laden. Bitte versuch es gleich noch einmal.";
export const UNERWARTET_BUCHEN_TEXT =
  "Das hat nicht geklappt. Bitte prüf mit crm_mitarbeiter_konto oder crm_geld_bewegungen, ob etwas gebucht wurde, bevor du es noch einmal versuchst.";

/**
 * Führt ein Geld-Werkzeug aus. Fehler kommen als `ToolAntwortFehler` mit
 * deutschem Text; Unerwartetes (Datenbank, Verklemmung) als allgemeine deutsche
 * Meldung, die Einzelheiten ins Protokoll.
 */
export async function geldWerkzeug(ctx: GeldKontext, name: GeldWerkzeug, args: Args): Promise<unknown> {
  try {
    return await geldWerkzeugAusfuehren(ctx, name, args);
  } catch (err) {
    if (err instanceof ToolAntwortFehler) throw err;
    try {
      uebersetzen(err);
    } catch (bekannt) {
      if (bekannt instanceof ToolAntwortFehler) throw bekannt;
    }
    console.error(`[geld-werkzeug] ${name} fehlgeschlagen:`, err);
    const schreibend = (GELD_SCHREIB_WERKZEUGE as readonly string[]).includes(name);
    throw fehler("UNERWARTET", schreibend ? UNERWARTET_BUCHEN_TEXT : UNERWARTET_LESEN_TEXT);
  }
}

async function geldWerkzeugAusfuehren(ctx: GeldKontext, name: GeldWerkzeug, args: Args): Promise<unknown> {
  switch (name) {
    case "crm_geld_uebersicht":
      return geldUebersicht(ctx);
    case "crm_geld_bewegungen":
      return geldBewegungen(ctx, args);
    case "crm_mitarbeiter_konto":
      return mitarbeiterKonto(ctx, args);
    case "crm_auftrag_kosten":
      return auftragKosten(ctx, args);
    case "crm_zeiten_eintragen":
      return zeitenEintragen(ctx, args);
    case "crm_lohn_buchen":
      return lohnBuchen(ctx, args);
    case "crm_auszahlung_buchen":
      return auszahlungBuchenWerkzeug(ctx, args);
    case "crm_konto_buchung_korrigieren":
      return kontoBuchungKorrigierenWerkzeug(ctx, args);
    case "crm_umbuchung_buchen":
      return umbuchungBuchenWerkzeug(ctx, args);
    case "crm_ausgabe_buchen":
      return ausgabeBuchenWerkzeug(ctx, args);
    case "crm_geldort_startbestand":
      return geldortStartbestand(ctx, args);
    case "crm_ausgabe_stornieren":
      return ausgabeStornierenWerkzeug(ctx, args);
    case "crm_konto_buchen":
      return kontoBuchenWerkzeug(ctx, args);
    case "crm_firmenverrechnung":
      return firmenverrechnungWerkzeug(ctx, args);
    case "crm_abos_faellig":
      return abosFaelligWerkzeug(ctx, args);
    case "crm_abo_buchen":
      return aboBuchenWerkzeug(ctx, args);
    case "crm_kundenzahlung_buchen":
      return kundenzahlungBuchenWerkzeug(ctx, args);
  }
}

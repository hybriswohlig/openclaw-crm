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
import { berlinDateString } from "@/lib/berlin-date";
import { EXPENSE_CATEGORIES } from "@/lib/expense-categories";
import { GeldortBuchungFehler, LohnNichtEingerichtet, NICHT_EINGERICHTET_TEXT, type BewegungArt, zahlendeFirmaMitGeldort } from "@/lib/geldorte";
import { centZuDezimal } from "@/lib/kosten-aufteilen";
import { LohnAltauftrag, type LohnBasis } from "@/lib/lohn";
import { berlinZeitZuIso } from "@/lib/plan-heute";
import { AUSZAHLUNG_FEHLER_TEXT, pruefeAuszahlung } from "@/app/api/v1/geld/auszahlung/eingabe";
import { UMBUCHUNG_FEHLER_TEXT, pruefeUmbuchungEingabe } from "@/app/api/v1/geld/umbuchung/eingabe";
import { pruefeGeldortPatch } from "@/app/api/v1/geld/orte/eingabe";
import { pruefeBasis } from "@/app/api/v1/deals/[recordId]/lohn/eingabe";
import { ladeLohnTeam } from "@/app/api/v1/deals/[recordId]/lohn/team";
import { AuszahlungFehler, auszahlungBuchen, offeneForderungen, sammelAuszahlungBuchen, zuordnungenSperren } from "@/services/auszahlung";
import { auftragsDatum } from "@/services/auftrags-datum";
import { ausgabeDubletten, auszahlungDubletten, dublettenSperren, umbuchungDubletten } from "@/services/dubletten";
import { teamLohnLesen, teamLohnSetzen } from "@/services/einsatz";
import type { DbExecutor } from "@/services/einsatz-personen";
import { createCompanyBooking, createExpense, getProfitSummary, listExpenses, resolveDealOperatingCompany } from "@/services/financial";
import { geldortBestandCents, ladeBewegungen, ladeGeldUebersicht } from "@/services/geld-bewegungen";
import { featureStart, geldortAendern, ladeFirmen } from "@/services/geldorte";
import { KontoKorrekturFehler, kontoBuchungKorrigieren } from "@/services/konto-korrektur";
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
import { employeeLedger, employees } from "@/db/schema";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import {
  auftragAufloesen,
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

export const GELD_LESE_WERKZEUGE = ["crm_geld_uebersicht", "crm_geld_bewegungen", "crm_mitarbeiter_konto", "crm_auftrag_kosten"] as const;
export const GELD_SCHREIB_WERKZEUGE = [
  "crm_zeiten_eintragen",
  "crm_lohn_buchen",
  "crm_auszahlung_buchen",
  "crm_konto_buchung_korrigieren",
  "crm_umbuchung_buchen",
  "crm_ausgabe_buchen",
  "crm_geldort_startbestand",
] as const;
export const GELD_WERKZEUGE = [...GELD_LESE_WERKZEUGE, ...GELD_SCHREIB_WERKZEUGE] as const;
export type GeldWerkzeug = (typeof GELD_WERKZEUGE)[number];

/** Was ein Schlüssel bei Lohn und Geld darf: Scope „geld“ und ob er nur lesen darf. */
export interface GeldZugriff {
  geld: boolean;
  readOnly: boolean;
}

export const KEIN_GELD_ZUGRIFF_TEXT =
  "Dieser API-Schlüssel darf Lohn und Geld nicht sehen. Dafür braucht es einen eigenen Schlüssel mit „Lohn und Geld“ (Einstellungen › API-Schlüssel).";
export const NUR_LESEN_TEXT = "Dieser API-Schlüssel darf Lohn und Geld nur lesen, nicht buchen.";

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
  };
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
  return {
    einheit: "Cent",
    anzahl: liste.length,
    gezeigt: Math.min(limit, liste.length),
    bewegungen: liste.slice(0, limit).map((b) => ({
      ...b,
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
    listExpenses(auftrag.id),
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
    ausgaben: ausgaben.map((x) => ({
      id: x.id,
      datum: x.date,
      betragCents: zuCent(Number(x.amount)),
      kategorie: x.category,
      beschreibung: x.description,
      belegnummer: x.receiptNumber,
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

async function ausgabeBuchenWerkzeug(ctx: GeldKontext, a: Args) {
  const ws = ctx.workspaceId;
  const vorschau = istVorschau(a);
  await startPruefen(ws);
  // Aufgeteilte Ausgaben (mehrere Aufträge) kommen mit P1b; das Feld ist dafür reserviert.
  if (a.anteile !== undefined && a.anteile !== null) {
    throw fehler("NOCH_NICHT", "Eine Ausgabe auf mehrere Aufträge aufteilen geht hier noch nicht. Buch sie als Gemeinkosten (ohne auftrag) oder je Auftrag einzeln.");
  }
  const betragCents = cents(a.betragCents, "betragCents")!;
  if (betragCents > 1_000_000_000) throw fehler("EINGABE", "Der Betrag ist zu hoch.");
  const kategorie = kategorieAus(a.kategorie);
  const datum = datumAus(a.datum);
  const orte = await geldorteMitFirma(ws);
  const ort = await geldortAufloesen(ws, text(a.geldort) ?? "", orte);
  const zahlende = text(a.zahlendeFirma) ? await firmaAufloesen(ws, text(a.zahlendeFirma)!) : null;
  const auftrag = text(a.auftrag) ? await auftragAufloesen(ws, text(a.auftrag)!) : null;
  const beschreibung = text(a.beschreibung) ?? null;
  const empfaenger = text(a.empfaenger) ?? null;

  let firmaId: string | null;
  if (auftrag) {
    firmaId = await resolveDealOperatingCompany(ws, auftrag.id);
    if (text(a.firma)) {
      const f = await firmaAufloesen(ws, text(a.firma)!);
      if (f.id !== firmaId) throw fehler("EINGABE", "Mit Auftrag gilt die Firma des Auftrags. Lass „firma“ weg oder buch ohne Auftrag.");
    }
  } else {
    firmaId = text(a.firma) ? (await firmaAufloesen(ws, text(a.firma)!)).id : ort.operatingCompanyId;
    // Firmenbuchungen leiten die zahlende Firma aus dem Geldort ab; eine abweichende Angabe ist ein Fehler (wie am Auftrag).
    if (zahlende && !zahlendeFirmaMitGeldort({ firmaId, zahlendeFirmaId: zahlende.id, geldortFirmaId: ort.operatingCompanyId }).ok) {
      uebersetzen(new GeldortBuchungFehler("ZAHLENDE_FIRMA"));
    }
  }

  const warnungen: string[] = [];
  const trotz = a.trotzDublette === true;
  const dublette = { firmaId, betragCents, datum, geldortId: ort.id, kategorie, dealId: auftrag?.id ?? null };
  const was = `eine Ausgabe (${kategorie}) über ${betragCents} Cent am ${datum} aus ${ort.name}${auftrag ? ` am Auftrag ${auftrag.name}` : ""}`;
  const w = dublettenRegel(vorschau, await ausgabeDubletten(ws, dublette), trotz, was);
  if (w) warnungen.push(w);
  const bestandVorher = await geldortBestandCents(db, ws, ort.id);
  const g = await buchen(ws, vorschau, async (tx) => {
    // Unter Sperre noch einmal suchen (zwei gleiche Aufrufe nacheinander).
    await dublettenSperren(tx, ws, "ausgabe", [ort.id]);
    dublettenRegel(vorschau, await ausgabeDubletten(ws, dublette, tx), trotz, was);
    const amount = centZuDezimal(betragCents);
    const row = auftrag
      ? await createExpense(
          ws,
          auftrag.id,
          {
            date: datum,
            amount,
            category: kategorie as Parameters<typeof createExpense>[2]["category"],
            description: beschreibung ?? undefined,
            recipient: empfaenger ?? undefined,
            geldortId: ort.id,
            payingOperatingCompanyId: zahlende?.id ?? null,
            operatingCompanyId: firmaId,
          },
          tx
        )
      : await createCompanyBooking(
          ws,
          {
            type: "expense",
            operatingCompanyId: firmaId!,
            date: datum,
            amount,
            category: kategorie as Parameters<typeof createExpense>[2]["category"],
            description: beschreibung,
            recipient: empfaenger,
            geldortId: ort.id,
          },
          tx
        );
    return { id: row.id, belegnummer: row.receiptNumber ?? null, bestandDanach: await geldortBestandCents(tx, ws, ort.id) };
  });
  return {
    ...kopf(vorschau),
    id: g.ergebnis.id,
    belegnummer: g.ergebnis.belegnummer,
    gehoertZu: auftrag ? { auftrag } : "Gemeinkosten",
    firmaId,
    geldort: ortKurz(ort),
    betragCents,
    kategorie,
    datum,
    geldortBestand: { vorherCents: bestandVorher, danachCents: g.ergebnis.bestandDanach },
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
  }
}

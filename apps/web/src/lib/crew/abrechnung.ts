/**
 * „Meine Abrechnungen“ im Crew-Portal (Lohn P2, Entwurf 6): reine Aufbereitung
 * des Mitarbeiterkontos und des Firmengelds einer Person für die Crew-API.
 * Keine Datenbank, kein Netz; der Dienst `services/crew/abrechnung.ts` lädt.
 *
 * Regeln:
 * - Nur die eigenen Zeilen. Keine Geldort-Namen, keine Beschreibungen oder
 *   Notizen (Freitext des Büros), keine Kundennamen; ein Auftrag erscheint nur
 *   als Tag, Ort und Art (`CrewMoneyJob`). Einziger fremder Name: der Vorname
 *   dessen, über den eine Sammelauszahlung lief.
 * - Betrag = Wirkung auf den Saldo in Cent (plus: die Firma schuldet dir).
 * - Altsaldo: Der Übertrag beim Start („Altsaldo bis …“) bleibt eine Zeile.
 *   Seine Gegenbuchung und die Altzeilen davor (gleiche Firma, angelegt bis
 *   zur Gegenbuchung) heben sich auf und werden nicht gezeigt. Heben sie sich
 *   nicht ganz auf (Firma des Auftrags inzwischen geändert o. Ä.), bleibt eine
 *   Zeile „ältere Buchungen“ mit dem Rest. So ergibt die Summe der Zeilen
 *   immer genau den Saldo.
 * - Korrekturen: Die alte Zeile heißt „korrigiert“, die Gegenzeile
 *   „correction“ (mit der Art der alten Zeile), die neue Zeile „replaces“.
 */
import { createHash } from "node:crypto";
import type {
  CrewCashMovement,
  CrewCompany,
  CrewEntryKind,
  CrewExpenseCategory,
  CrewMoneyBasis,
  CrewMoneyCover,
  CrewMoneyEntry,
  CrewMoneyJob,
  CrewMoneySummary,
} from "./contract";
import { vornameAus } from "./logik";

type LedgerKind = "earning" | "reimbursement" | "payment" | "in_kind";
type GeldortArt = "bank" | "paypal" | "bar" | "person" | "inhaber" | "fremdkonto";

/** Eine Zeile des Mitarbeiterkontos, wie der Dienst sie lädt. */
export interface AbrZeile {
  id: string;
  datum: string;
  /** ISO-Zeitpunkt der Anlage (Reihenfolge, Altsaldo-Faltung). */
  angelegt: string;
  kind: LedgerKind;
  /** Gespeicherter Betrag in Cent mit Vorzeichen (Gegenzeilen negativ). */
  betragCents: number;
  quelle: string | null;
  beschreibung: string | null;
  storniertVonId: string | null;
  ersetztId: string | null;
  dealId: string | null;
  /** Gespeicherte Firma, sonst Firma des Auftrags; null: ohne Firma. */
  firmaId: string | null;
  geldortArt: GeldortArt | null;
  /** Bei Geldort `person`: wessen Bargeld. */
  geldortEmployeeId: string | null;
  paymentMethod: string | null;
  ueberEmployeeId: string | null;
  ueberName: string | null;
  basis: unknown;
  /** Kategorie der verknüpften Ausgabe (Auslage mit Beleg). */
  ausgabeKategorie: string | null;
}

export interface AbrZuordnung {
  auszahlungId: string;
  forderungId: string;
  betragCents: number;
}

export interface AbrKontext {
  /** Die angemeldete Person. */
  ich: string;
  /** Firma → Marke (null: nicht gezeigt). */
  marke: ReadonlyMap<string, CrewCompany | null>;
  /** Auftrag → Tag, Ort, Art. */
  jobs: ReadonlyMap<string, CrewMoneyJob>;
}

/** Text der Gegenbuchung beim Übertrag (`lib/geld-uebertrag.ts`, `GEGENBUCHUNG_TEXT`). */
const FORDERUNG_QUELLEN = new Set(["lohn", "spritgeld", "auslage", "uebertrag"]);
const ZAHLUNG_QUELLEN = new Set(["auszahlung", "vorschuss", "sachbezug"]);

/** Wirkung auf den Saldo (wie `ledgerDelta`): earning und reimbursement plus, payment und in_kind minus. */
export function wirkung(kind: LedgerKind, gespeichertCents: number): number {
  const w = kind === "earning" || kind === "reimbursement" ? gespeichertCents : -gespeichertCents;
  return w === 0 ? 0 : w;
}

/** Gegenbuchung des Übertrags beim Start: `korrektur` ohne `ersetzt_id` und ohne Auftrag (wie `altsaldoKette`). */
export function istStartGegenbuchung(z: Pick<AbrZeile, "quelle" | "ersetztId" | "dealId">): boolean {
  return z.quelle === "korrektur" && z.ersetztId === null && z.dealId === null;
}

/** Art einer Zeile ohne Blick auf Zuordnungen. */
export function artAus(z: Pick<AbrZeile, "quelle" | "kind">): CrewEntryKind {
  switch (z.quelle) {
    case "lohn":
      return "wage";
    case "spritgeld":
      return "fuel";
    case "auslage":
      return "expense";
    case "uebertrag":
      return "carryover";
    case "auszahlung":
      return "payout";
    case "vorschuss":
      return "advance";
    case "sachbezug":
      return "in_kind";
    case "korrektur":
      return "correction";
    default:
      return z.kind === "earning" ? "wage" : z.kind === "reimbursement" ? "expense" : z.kind === "in_kind" ? "in_kind" : "payout";
  }
}

const zahl = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : null);

/** Rechenbasis aus `basis` (jsonb). Unbekannte Formen: null. */
export function basisAus(b: unknown): CrewMoneyBasis | null {
  if (!b || typeof b !== "object") return null;
  const o = b as Record<string, unknown>;
  if (o.art === "pauschale") {
    const betrag = zahl(o.betragCents);
    return betrag === null ? null : { kind: "flat", amountCents: betrag };
  }
  if (o.art === "stunden") {
    const arbeit = zahl(o.arbeitMin);
    const fahrt = zahl(o.fahrtMin) ?? 0;
    const satzA = zahl(o.satzArbeitCents);
    const satzF = zahl(o.satzFahrtCents) ?? 0;
    if (arbeit === null || satzA === null) return null;
    const source = o.herkunft === "stempel" ? "clock" : o.herkunft === "plan" ? "plan" : "manual";
    return { kind: "hours", workMinutes: arbeit, driveMinutes: fahrt, rateWorkCents: satzA, rateDriveCents: satzF, source };
  }
  return null;
}

/** Ausgabe-Kategorie des CRM → grobe Gruppe fürs Portal. */
export function kategorieAus(k: string | null): CrewExpenseCategory | null {
  if (!k) return null;
  if (k === "fuel") return "fuel";
  if (k === "toll") return "toll";
  if (k === "truck_rental" || k === "vehicle") return "vehicle";
  if (k === "equipment" || k === "repairs" || k === "office") return "material";
  return "other";
}

/** Zahlweg einer Auszahlung aus der Art des Geldorts, ohne Namen. */
export function zahlwegAus(
  z: Pick<AbrZeile, "geldortArt" | "geldortEmployeeId" | "paymentMethod">,
  ich: string,
): NonNullable<CrewMoneyEntry["payout"]>["method"] {
  switch (z.geldortArt) {
    case "person":
      return z.geldortEmployeeId === ich ? "firmengeld" : "bar";
    case "bar":
      return "bar";
    case "bank":
    case "fremdkonto":
    case "inhaber":
      return "ueberweisung";
    case "paypal":
      return "paypal";
    default:
      break;
  }
  const m = z.paymentMethod?.trim().toLowerCase() ?? "";
  if (m === "cash" || m === "bar") return "bar";
  if (m === "bank_transfer" || m === "ueberweisung" || m === "überweisung") return "ueberweisung";
  if (m === "paypal") return "paypal";
  return null;
}

/** Reihenfolge: neueste zuerst (Datum, dann Anlage, dann id). */
function neuesteZuerst(a: { datum: string; angelegt: string; id: string }, b: { datum: string; angelegt: string; id: string }): number {
  if (a.datum !== b.datum) return a.datum < b.datum ? 1 : -1;
  if (a.angelegt !== b.angelegt) return a.angelegt < b.angelegt ? 1 : -1;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/** Alle Einträge einer Person, neueste zuerst. Ihre Summe ist der Saldo. */
export function eintraegeAus(zeilen: readonly AbrZeile[], zuordnungen: readonly AbrZuordnung[], k: AbrKontext): CrewMoneyEntry[] {
  const jeId = new Map(zeilen.map((z) => [z.id, z]));
  const firma = (id: string | null): CrewCompany | null => (id ? k.marke.get(id) ?? null : null);
  const job = (id: string | null): CrewMoneyJob | null => (id ? k.jobs.get(id) ?? null : null);

  // ── Altsaldo falten ──
  const gefaltet = new Set<string>();
  const letzteGegen = new Map<string, string>();
  for (const z of zeilen) {
    if (!istStartGegenbuchung(z)) continue;
    const key = z.firmaId ?? "";
    const bis = letzteGegen.get(key);
    if (!bis || z.angelegt > bis) letzteGegen.set(key, z.angelegt);
  }
  const rest = new Map<string, { cents: number; datum: string; angelegt: string }>();
  for (const z of zeilen) {
    const key = z.firmaId ?? "";
    const bis = letzteGegen.get(key);
    if (bis === undefined) continue;
    const alt = z.quelle === null && z.angelegt <= bis;
    if (!alt && !istStartGegenbuchung(z)) continue;
    gefaltet.add(z.id);
    const r = rest.get(key) ?? { cents: 0, datum: z.datum, angelegt: z.angelegt };
    r.cents += wirkung(z.kind, z.betragCents);
    if (z.datum > r.datum) r.datum = z.datum;
    if (z.angelegt > r.angelegt) r.angelegt = z.angelegt;
    rest.set(key, r);
  }

  // ── Zuordnungen ──
  const aufForderung = new Map<string, number>();
  const jeAuszahlung = new Map<string, AbrZuordnung[]>();
  for (const zu of zuordnungen) {
    aufForderung.set(zu.forderungId, (aufForderung.get(zu.forderungId) ?? 0) + zu.betragCents);
    const l = jeAuszahlung.get(zu.auszahlungId) ?? [];
    l.push(zu);
    jeAuszahlung.set(zu.auszahlungId, l);
  }

  const out: (CrewMoneyEntry & { angelegt: string })[] = [];
  for (const z of zeilen) {
    if (gefaltet.has(z.id)) continue;
    const legacy = z.quelle === null;
    const storniert = z.storniertVonId !== null;
    const istForderung =
      !legacy && (z.kind === "earning" || z.kind === "reimbursement") && FORDERUNG_QUELLEN.has(z.quelle ?? "") && !storniert && z.betragCents > 0;
    const istZahlung = z.kind === "payment" || z.kind === "in_kind";
    let art = artAus(z);

    let payout: CrewMoneyEntry["payout"] = null;
    // Negativer Altsaldo („zu viel gezahlt“, `payment` uebertrag) wirkt wie ein Vorschuss (K3): seine Zuordnungen zeigen, womit er verrechnet wurde.
    const altsaldoMinus = art === "carryover" && z.kind === "payment" && !storniert && z.betragCents > 0;
    if ((istZahlung && art !== "correction" && art !== "carryover") || altsaldoMinus) {
      const liste = legacy ? [] : (jeAuszahlung.get(z.id) ?? []);
      const covers: CrewMoneyCover[] = [];
      for (const zu of liste) {
        const f = jeId.get(zu.forderungId);
        if (!f) continue;
        const fa = artAus(f);
        const kind = fa === "wage" || fa === "fuel" || fa === "expense" || fa === "carryover" ? fa : "wage";
        covers.push({ kind, date: f.datum, job: job(f.dealId), amountCents: zu.betragCents });
      }
      covers.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      const gedeckt = liste.reduce((s, zu) => s + zu.betragCents, 0);
      const advanceCents =
        legacy || storniert || !(ZAHLUNG_QUELLEN.has(z.quelle ?? "") || altsaldoMinus) ? 0 : Math.max(0, z.betragCents - gedeckt);
      if (art === "advance" && covers.length > 0) art = "payout";
      payout = {
        method: art === "in_kind" || art === "carryover" ? null : zahlwegAus(z, k.ich),
        via: z.ueberEmployeeId && z.ueberEmployeeId !== k.ich && z.ueberName ? vornameAus(z.ueberName) : null,
        covers,
        advanceCents,
      };
    }

    const original = z.quelle === "korrektur" && z.ersetztId ? jeId.get(z.ersetztId) : undefined;
    out.push({
      id: z.id,
      date: z.datum,
      company: firma(z.firmaId),
      kind: art,
      amountCents: wirkung(z.kind, z.betragCents),
      legacy,
      corrected: storniert,
      replaces: z.ersetztId !== null && z.quelle !== "korrektur",
      correctsKind: art === "correction" ? (original ? artAus(original) : null) : null,
      job: job(z.dealId),
      basis: z.quelle === "lohn" || z.quelle === "spritgeld" ? basisAus(z.basis) : null,
      openCents: istForderung ? Math.max(0, z.betragCents - (aufForderung.get(z.id) ?? 0)) : null,
      expenseCategory: art === "expense" ? kategorieAus(z.ausgabeKategorie) : null,
      until: art === "carryover" ? z.datum : null,
      payout,
      angelegt: z.angelegt,
    });
  }

  let nr = 0;
  for (const [key, r] of [...rest].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (r.cents === 0) continue;
    nr += 1;
    out.push({
      // Ohne Firmen-ID (K1): Marke und laufende Nummer.
      id: `aelter-${firma(key || null) ?? "ohne"}-${nr}`,
      date: r.datum,
      company: firma(key || null),
      kind: "older",
      amountCents: r.cents,
      legacy: true,
      corrected: false,
      replaces: false,
      correctsKind: null,
      job: null,
      basis: null,
      openCents: null,
      expenseCategory: null,
      until: r.datum,
      payout: null,
      angelegt: r.angelegt,
    });
  }

  return out
    .sort((a, b) => neuesteZuerst({ datum: a.date, angelegt: a.angelegt, id: a.id }, { datum: b.date, angelegt: b.angelegt, id: b.id }))
    .map(({ angelegt: _a, ...e }) => e);
}

const markenSchluessel = (c: CrewCompany | null) => c ?? "";

/** Saldo und offene Forderungen je Marke und gesamt aus allen Einträgen. Kottke vor Rümpeltürken, ohne Firma zuletzt. */
export function saldenAus(eintraege: readonly CrewMoneyEntry[]): Pick<CrewMoneySummary, "balances" | "totalCents" | "openCents"> {
  const je = new Map<string, { company: CrewCompany | null; balanceCents: number; openCents: number }>();
  let totalCents = 0;
  let openCents = 0;
  for (const e of eintraege) {
    const key = markenSchluessel(e.company);
    const s = je.get(key) ?? { company: e.company, balanceCents: 0, openCents: 0 };
    s.balanceCents += e.amountCents;
    s.openCents += e.openCents ?? 0;
    je.set(key, s);
    totalCents += e.amountCents;
    openCents += e.openCents ?? 0;
  }
  const rang = (c: CrewCompany | null) => (c === "kottke" ? 0 : c === "ruempeltuerken" ? 1 : 2);
  const balances = [...je.values()]
    .filter((s) => s.balanceCents !== 0 || s.openCents !== 0)
    .sort((a, b) => rang(a.company) - rang(b.company));
  return { balances, totalCents, openCents };
}

// ─── Zeitraum und Seiten ─────────────────────────────────────────────────────

export const SEITE_STANDARD = 50;
/** Text zu `UNGUELTIG` bei falschen Parametern (für Entwickler des Portals, nicht für Mitarbeiter). */
export const SEITEN_HINWEIS = "from und to als JJJJ-MM-TT (from ≤ to), cursor aus next, limit 1 bis 100";
export const SEITE_MAX = 100;

export interface SeitenAnfrage {
  von: string | null;
  bis: string | null;
  /** Wie viele schon gezeigt wurden (Cursor). */
  ab: number;
  limit: number;
}

const TAG_RE = /^\d{4}-\d{2}-\d{2}$/;
function istTag(s: string): boolean {
  if (!TAG_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** `from`, `to`, `cursor`, `limit` aus der Adresse. null bei ungültigen Werten. */
export function seitenAnfrageAus(p: URLSearchParams): SeitenAnfrage | null {
  const von = p.get("from");
  const bis = p.get("to");
  if (von !== null && !istTag(von)) return null;
  if (bis !== null && !istTag(bis)) return null;
  if (von !== null && bis !== null && von > bis) return null;
  const cursor = p.get("cursor");
  let ab = 0;
  if (cursor !== null) {
    if (!/^\d{1,6}$/.test(cursor)) return null;
    ab = Number(cursor);
  }
  const l = p.get("limit");
  let limit = SEITE_STANDARD;
  if (l !== null) {
    if (!/^\d{1,3}$/.test(l)) return null;
    limit = Number(l);
    if (limit < 1 || limit > SEITE_MAX) return null;
  }
  return { von, bis, ab, limit };
}

/** Zeitraum anwenden, dann eine Seite schneiden. `next` ist der Cursor der nächsten Seite. */
export function seite<T extends { date: string }>(liste: readonly T[], a: SeitenAnfrage): { teil: T[]; next: string | null } {
  const gefiltert = liste.filter((e) => (a.von === null || e.date >= a.von) && (a.bis === null || e.date <= a.bis));
  const teil = gefiltert.slice(a.ab, a.ab + a.limit);
  const weiter = a.ab + a.limit < gefiltert.length;
  return { teil, next: weiter ? String(a.ab + a.limit) : null };
}

// ─── Firmengeld in der Hand ──────────────────────────────────────────────────

export interface KasseOrt {
  id: string;
  firmaId: string;
  startbestandCents: number;
  startDatum: string;
}

export interface KasseFluss {
  id: string;
  datum: string;
  angelegt: string;
  art: "zahlung" | "auszahlung" | "ausgabe" | "umbuchung";
  /** Zahlung, Auszahlung, Ausgabe: gespeicherter Betrag mit Vorzeichen; Umbuchung: immer positiv. */
  betragCents: number;
  vonGeldortId: string | null;
  nachGeldortId: string | null;
  dealId: string | null;
  /** Auszahlung: an wen (nur zum Unterscheiden ich oder Kollege, nie gezeigt). */
  employeeId: string | null;
  /** Umbuchung: Art (`storno` = Rücknahme). */
  umbuchungArt: string | null;
}

/**
 * Bewegungen meines Firmengelds und Bestand je Marke. Wie `bestandCents`:
 * Startbestand plus Flüsse ab dem Startdatum des Geldorts. Auszahlungen, die
 * kein Geld bewegt haben, filtert der Dienst vorher (`auszahlungBewegtGeld`).
 */
/**
 * ID einer Bewegung im Firmengeld: stabil, aber nicht rückführbar (K1). Die
 * Quellzeilen sind Kundenzahlungen, Umbuchungen der Firma oder Kontozeilen von
 * Kollegen; ihre IDs gehören nicht ins Portal. Mit der Person gesalzen, damit
 * zwei Personen für dieselbe Zeile nicht dieselbe ID sehen.
 */
export function bewegungsId(ich: string, roh: string): string {
  return `b-${createHash("sha256").update(`${ich}|${roh}`, "utf8").digest("hex").slice(0, 20)}`;
}

export function kasseAus(
  orte: readonly KasseOrt[],
  fluesse: readonly KasseFluss[],
  k: AbrKontext,
): { cash: { company: CrewCompany | null; amountCents: number }[]; cashTotalCents: number; movements: CrewCashMovement[] } {
  const ortJe = new Map(orte.map((o) => [o.id, o]));
  const firma = (ortId: string) => {
    const o = ortJe.get(ortId);
    return o ? (k.marke.get(o.firmaId) ?? null) : null;
  };
  const job = (id: string | null) => (id ? k.jobs.get(id) ?? null : null);
  const gilt = (ortId: string | null, datum: string): ortId is string => {
    const o = ortId ? ortJe.get(ortId) : undefined;
    return !!o && datum >= o.startDatum;
  };

  const roh: (CrewCashMovement & { angelegt: string; ortId: string })[] = [];
  for (const o of orte) {
    if (o.startbestandCents === 0) continue;
    roh.push({ id: `start-${o.id}`, date: o.startDatum, company: firma(o.id), kind: "start", amountCents: o.startbestandCents, job: null, angelegt: "", ortId: o.id });
  }
  for (const f of fluesse) {
    const basis = { date: f.datum, job: job(f.dealId), angelegt: f.angelegt };
    if (f.art === "umbuchung") {
      const rueck = f.umbuchungArt === "storno";
      if (gilt(f.vonGeldortId, f.datum)) {
        roh.push({ ...basis, id: `${f.id}-von`, company: firma(f.vonGeldortId), kind: rueck ? "correction" : "handed_in", amountCents: -f.betragCents, ortId: f.vonGeldortId, job: null });
      }
      if (gilt(f.nachGeldortId, f.datum)) {
        roh.push({ ...basis, id: `${f.id}-nach`, company: firma(f.nachGeldortId), kind: rueck ? "correction" : "received", amountCents: f.betragCents, ortId: f.nachGeldortId, job: null });
      }
      continue;
    }
    const ortId = f.art === "zahlung" ? f.nachGeldortId : f.vonGeldortId;
    if (!gilt(ortId, f.datum)) continue;
    // Zahlung erhöht den Bestand, Auszahlung und Ausgabe senken ihn; Gegenzeilen umgekehrt.
    const wirk = f.art === "zahlung" ? f.betragCents : -f.betragCents;
    const zurueck = f.betragCents < 0;
    const kind: CrewCashMovement["kind"] = zurueck
      ? "correction"
      : f.art === "zahlung"
        ? "collected"
        : f.art === "ausgabe"
          ? "expense"
          : f.employeeId === k.ich
            ? "paid_self"
            : "paid_colleague";
    roh.push({ ...basis, id: f.id, company: firma(ortId), kind, amountCents: wirk, ortId });
  }

  const jeMarke = new Map<string, { company: CrewCompany | null; amountCents: number }>();
  let cashTotalCents = 0;
  for (const o of orte) {
    const c = firma(o.id);
    if (!jeMarke.has(markenSchluessel(c))) jeMarke.set(markenSchluessel(c), { company: c, amountCents: 0 });
  }
  for (const m of roh) {
    const s = jeMarke.get(markenSchluessel(m.company))!;
    s.amountCents += m.amountCents;
    cashTotalCents += m.amountCents;
  }
  const rang = (c: CrewCompany | null) => (c === "kottke" ? 0 : c === "ruempeltuerken" ? 1 : 2);
  const cash = [...jeMarke.values()].filter((c) => c.amountCents !== 0).sort((a, b) => rang(a.company) - rang(b.company));
  const movements = roh
    .sort((a, b) => neuesteZuerst({ datum: a.date, angelegt: a.angelegt, id: a.id }, { datum: b.date, angelegt: b.angelegt, id: b.id }))
    .map(({ angelegt: _a, ortId: _o, ...m }) => ({ ...m, id: bewegungsId(k.ich, m.id) }));
  return { cash, cashTotalCents, movements };
}

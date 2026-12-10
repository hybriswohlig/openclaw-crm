/**
 * Livegang Lohn und Geld (Task 14): Geldorte, Spritgeld je Firma und der
 * einmalige Übertrag der Altsalden im Mitarbeiterkonto.
 *
 * Phase LESEN (Standard): liest nur und druckt
 *   1. ob Migration 0073 gelaufen ist,
 *   2. die beiden Firmen,
 *   3. fehlende Geldorte,
 *   4. fehlende Spritgeld-Einstellungen (lohn_einstellungen, 15,00 €),
 *   5. Altbuchungen ohne Herkunft (`quelle` leer), auch die ohne Firma,
 *   6. den Übertrag der Altsalden je Person und Firma (lib/geld-uebertrag.ts),
 *   7. eine Gegenprobe der schon vorhandenen neuen Daten.
 * Am Ende der Lesephase steht ein Plan-Code (SHA-256 über alles, was
 * geschrieben würde) und der fertige Befehl zum Schreiben.
 *
 * Phase SCHREIBEN nur mit SCHREIBEN=j und PLAN=<Code aus der Lesephase>:
 * nimmt eine Sitzungssperre je Workspace auf einer eigenen Verbindung (läuft
 * das Skript schon, bricht es sofort ab), liest dann alles noch einmal in EINER
 * Transaktion, rechnet den Plan-Code neu und schreibt nur, wenn er gleich dem
 * gelesenen ist. Danach prüft es in derselben Transaktion, dass jeder Saldo je
 * Person und Firma gleich geblieben ist. Stimmt etwas nicht, wird alles
 * zurückgerollt. Bestehende Zeilen werden nie geändert oder gelöscht. Wer schon
 * einen Übertrag hat, bekommt nie einen zweiten; weicht sein Altsaldo seitdem
 * ab, bricht das Schreiben ab (außer ABWEICHUNG_OK=j: dann nur die anderen).
 * Ebenso bei Lohn, der für dieselbe Person und denselben Auftrag alt (`quelle`
 * leer) und neu (`quelle` lohn) erfasst ist: diese Personen stehen nie im Plan.
 * Sperre und serializable schützen nur vor einem zweiten Lauf dieses Skripts,
 * nicht vor gleichzeitigen Buchungen in der App: darum zu einer ruhigen Zeit
 * schreiben.
 *
 * Hindernisse (nichts wird geschrieben): Widersprüche in den neuen Daten,
 * Aufträge mit mehreren Firmen, Altsaldo bei einer gelöschten Firma und
 * Altbuchungen, deren gespeicherte Firma nicht die Firma ihres Auftrags ist
 * (bei Personen, die jetzt einen Übertrag bekämen). Letzteres nur ohne
 * FIRMA_ABWEICHUNG_OK=j; damit landet der Übertrag bei der gespeicherten Firma.
 *
 * Steuerung über Umgebung:
 *   SCHREIBEN=j          schreiben (sonst nur lesen)
 *   PLAN=<Code>          Plan-Code aus der Lesephase (Pflicht beim Schreiben)
 *   STICHTAG=JJJJ-MM-TT  Datum der Übertragszeilen (Standard heute, Berlin; nicht in der Zukunft)
 *   OHNE_UEBERTRAG=j     nur Geldorte und Spritgeld schreiben, keinen Übertrag
 *   ABWEICHUNG_OK=j      trotz Abweichung seit dem Übertrag die anderen Personen schreiben
 *   FIRMA_ABWEICHUNG_OK=j  Übertrag trotz abweichender Firma, bei der gespeicherten Firma (geht in den Plan-Code ein)
 *   WORKSPACE, FIRMA_KOTTKE, FIRMA_CEYLAN  andere IDs (Standard: die echten)
 *   GELD_START_SKRIPT    absoluter Pfad des Wrappers (setzt der Wrapper selbst)
 *
 * Lädt bewusst KEINE .env-Dateien: DATABASE_URL kommt nur aus der Umgebung
 * (Wrapper `geld-start.sh`).
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import type postgres from "postgres";
import { db } from "@/db";
import { employeeLedger, geldorte, lohnEinstellungen } from "@/db/schema";
import { berlinDateString } from "@/lib/berlin-date";
import { zeilen } from "@/lib/db-werte";
import type { EmployeeLedgerKind } from "@/lib/employee-ledger";
import {
  betragCents,
  deDatum,
  fehlendeGeldorte,
  firmaAbweichend,
  firmaAbweichungHindernisse,
  FIRMA_ABWEICHUNG_TEXT,
  geloeschteFirmaHindernisse,
  GRUND_GEAENDERT,
  istGepoolt,
  lohnDoppelt,
  lohnDoppeltText,
  NICHTS_BIS_GEKLAERT,
  NUR_PERSON_NICHTS,
  planOhnePersonen,
  saldenJe,
  planCode,
  saldenVergleichen,
  schluessel,
  stichtagGegenAltbuchungen,
  stichtagPruefen,
  uebertragPlanen,
  uebertragsZeilen,
  type Abweichung,
  type LohnDoppelt,
  type UebertragPlan,
} from "@/lib/geld-uebertrag";
import type { GeldortArt } from "@/lib/geldorte";
import { centZuDezimal, centZuEuroText } from "@/lib/kosten-aufteilen";
import { auftragsDatumSql } from "@/services/auftrags-datum";
import type { DbExecutor } from "@/services/einsatz-personen";

// ─── Feste Fakten ────────────────────────────────────────────────────────────

export const STANDARD = {
  ws: "fb25b83b-5876-4f92-a190-02e921c5a0af",
  kottkeId: "5af07382-33b5-4538-a6d5-017132543ac4",
  ceylanId: "fbb8a6e6-e869-483b-b47d-b140dc33aa56",
} as const;

export const SPRITGELD_CENTS = 1500;
const LISTE_MAX = 50;
const KINDS: readonly EmployeeLedgerKind[] = ["earning", "reimbursement", "payment", "in_kind"];
const KIND_TEXT: Record<EmployeeLedgerKind, string> = {
  earning: "Verdienst (earning)",
  reimbursement: "Erstattung (reimbursement)",
  payment: "Auszahlung (payment)",
  in_kind: "Sachbezug (in_kind)",
};

export class GeldStartFehler extends Error {}

/** Fehler NACH dem Festschreiben: die Daten sind geschrieben, nichts wurde zurückgerollt. */
export class NachCommitFehler extends Error {}

/** Meldung, wenn eine andere Schreibphase gerade läuft. */
export const LAEUFT_SCHON = "Das Skript läuft gerade schon (anderes Fenster?). Nichts geschrieben.";
/**
 * Meldung bei SQLSTATE 40001 (serializable): ein zweiter Lauf dieses Skripts kam
 * dazwischen. Buchungen der App laufen nicht serializable und lösen das nicht aus.
 */
export const DAZWISCHEN = "Ein anderer Lauf des Skripts kam dazwischen. Nichts geschrieben. Bitte noch einmal lesen und dann schreiben.";
/** Letzte Zeile der Lesephase. */
export const RUHIGE_ZEIT = "Bitte zu einer ruhigen Zeit schreiben: Während des Schreibens sollte niemand Löhne oder Auszahlungen buchen.";
/** Meldung, wenn zum Schreiben nur eine gepoolte Adresse da ist. */
export const NUR_GEPOOLT =
  "Zum Schreiben braucht das Skript die direkte Datenbank-Adresse (nicht die gepoolte). Nichts geschrieben. Bitte Claude Bescheid sagen.";
export const FESTGESCHRIEBEN =
  "ACHTUNG: Die Daten oben SIND festgeschrieben (nicht zurückgerollt). Bitte nicht noch einmal starten und Claude Bescheid sagen.";

/**
 * Text für einen unerwarteten Fehler: nur `message` und, wenn vorhanden, der
 * Fehlercode (Postgres SQLSTATE oder Systemcode). Nie das ganze Objekt, das
 * Verbindungsdaten tragen kann.
 */
export function fehlerText(err: unknown): string {
  if (err instanceof NachCommitFehler) return `${FESTGESCHRIEBEN}\nGrund: ${err.message}`;
  if (err instanceof GeldStartFehler) return `ABBRUCH: ${err.message}`;
  const e = (typeof err === "object" && err !== null ? err : {}) as { message?: unknown; code?: unknown };
  const text = typeof e.message === "string" && e.message.trim() !== "" ? e.message.trim() : "ohne Fehlertext";
  const code = typeof e.code === "string" && /^[A-Z0-9_]{1,32}$/.test(e.code) ? ` (Code ${e.code})` : "";
  return `ABBRUCH: unerwarteter Fehler, nichts weiter geschrieben. ${text}${code}`;
}

/** Umgebungsvariablen (process.env oder im Test ein einfaches Objekt). */
export type Umgebung = Readonly<Record<string, string | undefined>>;

export interface StartOptionen {
  ws: string;
  kottkeId: string;
  ceylanId: string;
  /** Datum der Übertragszeilen (JJJJ-MM-TT). */
  stichtag: string;
  /** STICHTAG kam aus der Umgebung (sonst heute). */
  stichtagGesetzt: boolean;
  /** Heute in Berlin (Startdatum der Geldorte). */
  heute: string;
  ohneUebertrag: boolean;
  /** Plan-Code aus der Lesephase (nur beim Schreiben), klein geschrieben; null: fehlt. */
  plan: string | null;
  abweichungOk: boolean;
  /** FIRMA_ABWEICHUNG_OK=j: Übertrag trotz abweichender Firma bei der gespeicherten Firma. */
  firmaAbweichungOk: boolean;
  /** Absoluter Pfad des Wrappers für die gedruckten Befehle. */
  wrapper: string;
}

const ja = (v: string | undefined) => (v ?? "").trim().toLowerCase() === "j";

/** Pfad des Wrappers neben diesem Skript (falls der Wrapper ihn nicht mitgibt). */
function wrapperNebenan(): string {
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "geld-start.sh");
}

export function optionenAusUmgebung(env: Umgebung = process.env, heute: string = berlinDateString()): StartOptionen {
  const st = stichtagPruefen(env.STICHTAG, heute);
  if ("fehler" in st) throw new GeldStartFehler(st.fehler);
  const wrapper = env.GELD_START_SKRIPT?.trim();
  return {
    ws: env.WORKSPACE?.trim() || STANDARD.ws,
    kottkeId: env.FIRMA_KOTTKE?.trim() || STANDARD.kottkeId,
    ceylanId: env.FIRMA_CEYLAN?.trim() || STANDARD.ceylanId,
    stichtag: st.stichtag,
    stichtagGesetzt: (env.STICHTAG ?? "").trim() !== "",
    heute,
    ohneUebertrag: ja(env.OHNE_UEBERTRAG),
    plan: env.PLAN?.trim().toLowerCase() || null,
    abweichungOk: ja(env.ABWEICHUNG_OK),
    firmaAbweichungOk: ja(env.FIRMA_ABWEICHUNG_OK),
    wrapper: wrapper && path.isAbsolute(wrapper) ? wrapper : wrapperNebenan(),
  };
}

/** Grund im Schlusssatz der Lesephase; nennt beide Arten, wenn beide da sind. */
export function abbruchGrund(abweichungen: number, doppelt: number): string {
  return [abweichungen > 0 ? "der Abweichung seit dem Übertrag" : null, doppelt > 0 ? "des doppelt erfassten Lohns" : null]
    .filter((x): x is string => !!x)
    .join(" und ");
}

/** JJJJ-MM-TT minus n Kalendertage (UTC-Arithmetik, keine Zeitzone im Spiel). */
export function tagMinus(tag: string, n: number): string {
  const [j, m, t] = tag.split("-").map(Number);
  return new Date(Date.UTC(j, m - 1, t - n)).toISOString().slice(0, 10);
}

/** Für die Shell: nur einfache Zeichen bleiben, sonst in einfachen Anführungszeichen (' als '\''). */
function shellWort(w: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`;
}

/** Zuweisung für die Shell: nur der Wert wird gequotet, damit bash sie als Zuweisung liest. */
function zuweisung(name: string, wert: string): string {
  return `${name}=${shellWort(wert)}`;
}

/**
 * Vollständiger Befehl für den Wrapper, ohne Platzhalter. Lesen: nur die
 * Optionen. Schreiben: SCHREIBEN=j PLAN=… STICHTAG=… und die übrigen gesetzten
 * Optionen. STICHTAG steht immer ausdrücklich da. FIRMA_ABWEICHUNG_OK geht in
 * den Plan-Code ein und steht darum in beiden Befehlen.
 */
export function befehl(
  o: StartOptionen,
  art: "lesen" | "schreiben",
  plan?: string,
  extra: { abweichungOk?: boolean; firmaAbweichungOk?: boolean } = {},
): string {
  const teile = [
    art === "schreiben" ? zuweisung("SCHREIBEN", "j") : null,
    art === "schreiben" ? zuweisung("PLAN", plan ?? "") : null,
    zuweisung("STICHTAG", o.stichtag),
    o.ohneUebertrag ? zuweisung("OHNE_UEBERTRAG", "j") : null,
    art === "schreiben" && (extra.abweichungOk ?? o.abweichungOk) ? zuweisung("ABWEICHUNG_OK", "j") : null,
    (extra.firmaAbweichungOk ?? o.firmaAbweichungOk) ? zuweisung("FIRMA_ABWEICHUNG_OK", "j") : null,
    o.ws !== STANDARD.ws ? zuweisung("WORKSPACE", o.ws) : null,
    o.kottkeId !== STANDARD.kottkeId ? zuweisung("FIRMA_KOTTKE", o.kottkeId) : null,
    o.ceylanId !== STANDARD.ceylanId ? zuweisung("FIRMA_CEYLAN", o.ceylanId) : null,
  ].filter((x): x is string => !!x);
  return [...teile, "bash", shellWort(o.wrapper)].join(" ");
}

export interface GeldortSoll {
  firmaId: string;
  name: string;
  art: Exclude<GeldortArt, "person">;
  liegtBeiText: string | null;
}

export function sollGeldorte(o: Pick<StartOptionen, "kottkeId" | "ceylanId">): GeldortSoll[] {
  return [
    { firmaId: o.kottkeId, name: "Bankkonto FINOM", art: "bank", liegtBeiText: null },
    { firmaId: o.kottkeId, name: "PayPal", art: "paypal", liegtBeiText: null },
    { firmaId: o.kottkeId, name: "Barkasse Kottke", art: "bar", liegtBeiText: "Ceylan" },
    { firmaId: o.kottkeId, name: "Dario privat", art: "inhaber", liegtBeiText: null },
    { firmaId: o.ceylanId, name: "Barkasse Ceylan", art: "bar", liegtBeiText: null },
  ];
}

// ─── Lesen ───────────────────────────────────────────────────────────────────

export interface LedgerZeile {
  id: string;
  employeeId: string;
  datum: string;
  /** Angelegt (UTC, Text wie gespeichert). */
  angelegt: string;
  kind: EmployeeLedgerKind;
  betrag: string;
  /** Gespeicherte Firma. */
  firmaId: string | null;
  dealId: string | null;
  quelle: string | null;
  storniertVonId: string | null;
  beschreibung: string | null;
}

export interface Bericht {
  wsName: string;
  /** Alle Firmen des Workspace (id → Name). */
  firmen: Map<string, string>;
  personen: Map<string, string>;
  geldorte: {
    fehlt: GeldortSoll[];
    da: { soll: GeldortSoll; id: string; art: string; name: string; aktiv: boolean }[];
  };
  einstellungen: { fehlt: string[]; da: { firmaId: string; cents: number }[] };
  zeilen: LedgerZeile[];
  /** Heutige Firma je Auftrag (wie `resolveDealOperatingCompany`). */
  dealFirma: Map<string, string>;
  alt: {
    jeKind: Record<EmployeeLedgerKind, number>;
    gesamt: number;
    ohneFirma: LedgerZeile[];
    /** Gespeicherte Firma leer, Firma kommt aus dem Auftrag. */
    ueberAuftrag: number;
    /** Gespeicherte Firma weicht von der heutigen Firma des Auftrags ab. */
    abweichend: { zeile: LedgerZeile; dealFirma: string }[];
    /** Altbuchungen, die nach der frühesten aktiven Übertragszeile angelegt wurden. */
    seitUebertrag: LedgerZeile[];
    /** Altbuchungen, die vorher angelegt, aber nach der frühesten aktiven Übertragszeile geändert wurden (updated_at). */
    geaendertSeitUebertrag: LedgerZeile[];
    /** Alte Löhne ohne Auftrag aus den letzten 90 Tagen (nur Information). */
    ohneAuftrag90: LedgerZeile[];
    /**
     * Aufträge mit Auftragsdatum in den 30 Tagen vor heute (heute nicht), jede Stufe außer verloren/kein Lead,
     * mit bestätigten Personen ganz ohne Lohnbuchung (nur Information): nach dem Start Altaufträge.
     */
    ohneLohn30: { dealId: string; name: string; datum: string; stufe: string; personen: string[] }[];
    /** Offene Aufträge ganz ohne Datum, angelegt vor heute (nur wichtig bei direktem „Bezahlt“: dann alt). */
    ohneDatumOffen: number;
    /** Stichtag vor der jüngsten Altbuchung bei OHNE_UEBERTRAG=j: nur ein Hinweis. */
    stichtagHinweis: string | null;
    /** Anlagezeit der frühesten aktiven Übertragszeile; null: noch kein Übertrag. */
    uebertragAb: string | null;
  };
  plan: UebertragPlan;
  /** Plan-Code über alles, was geschrieben würde. */
  planCode: string;
  /** Widersprüche in den neuen Daten (Abschnitt 7). */
  widersprueche: string[];
  /** Lohn alt und neu am selben Auftrag (Abschnitt 7): nie im Plan, Schreiben bricht ab außer ABWEICHUNG_OK=j. */
  lohnDoppelt: LohnDoppelt[];
  /** Alles, was das Schreiben verhindert (Widersprüche und Mehrdeutigkeiten). */
  hindernisse: string[];
}

async function lies<T>(ex: DbExecutor, q: ReturnType<typeof sql>): Promise<T[]> {
  return zeilen<T>(await ex.execute(q));
}

/** Prüft Migration 0073; wirft mit klarer Meldung, wenn etwas fehlt. */
export async function migrationPruefen(ex: DbExecutor): Promise<void> {
  const [r] = await lies<{ geldorte: boolean; umbuchungen: boolean; zuordnungen: boolean; einstellungen: boolean; quelle: boolean }>(
    ex,
    sql`
      SELECT
        to_regclass('geldorte') IS NOT NULL AS geldorte,
        to_regclass('geld_umbuchungen') IS NOT NULL AS umbuchungen,
        to_regclass('ledger_zuordnungen') IS NOT NULL AS zuordnungen,
        to_regclass('lohn_einstellungen') IS NOT NULL AS einstellungen,
        EXISTS (
          SELECT 1 FROM information_schema.columns
          WHERE table_schema = current_schema() AND table_name = 'employee_ledger' AND column_name = 'quelle'
        ) AS quelle
    `,
  );
  const fehlt = [
    !r?.geldorte && "Tabelle geldorte",
    !r?.umbuchungen && "Tabelle geld_umbuchungen",
    !r?.zuordnungen && "Tabelle ledger_zuordnungen",
    !r?.einstellungen && "Tabelle lohn_einstellungen",
    !r?.quelle && "Spalte employee_ledger.quelle",
  ].filter((x): x is string => !!x);
  if (fehlt.length > 0) throw new GeldStartFehler(`Migration 0073 ist noch nicht gelaufen. Es fehlt: ${fehlt.join(", ")}.`);
}

/** Firma, die der Übertrag nimmt: gespeicherte Firma, sonst die heutige Firma des Auftrags. */
export function uebertragsFirma(z: Pick<LedgerZeile, "firmaId" | "dealId">, dealFirma: ReadonlyMap<string, string>): string | null {
  return z.firmaId ?? (z.dealId ? dealFirma.get(z.dealId) ?? null : null);
}

/** Firma, unter der das Mitarbeiterkonto eine Zeile zeigt: Auftragsfirma, sonst gespeicherte (wie `getEmployeeDetailExtras`). */
export function anzeigeFirma(z: Pick<LedgerZeile, "firmaId" | "dealId">, dealFirma: ReadonlyMap<string, string>): string | null {
  return z.dealId ? dealFirma.get(z.dealId) ?? null : z.firmaId;
}

/** Saldo je Person und Firma auf drei Arten zugeordnet; alle drei müssen der Übertrag unverändert lassen. */
export function saldenDreifach(zs: readonly LedgerZeile[], dealFirma: ReadonlyMap<string, string>) {
  const mit = (f: (z: LedgerZeile) => string | null) => saldenJe(zs.map((z) => ({ employeeId: z.employeeId, firmaId: f(z), kind: z.kind, betrag: z.betrag })));
  return {
    gespeichert: mit((z) => z.firmaId),
    uebertrag: mit((z) => uebertragsFirma(z, dealFirma)),
    anzeige: mit((z) => anzeigeFirma(z, dealFirma)),
  };
}

export async function lesen(ex: DbExecutor, o: StartOptionen): Promise<Bericht> {
  await migrationPruefen(ex);
  const hindernisse: string[] = [];

  const [ws] = await lies<{ name: string }>(ex, sql`SELECT name FROM workspaces WHERE id = ${o.ws}`);
  if (!ws) throw new GeldStartFehler(`Workspace ${o.ws} gibt es nicht.`);

  const firmenRoh = await lies<{ id: string; name: string | null; geloescht: boolean }>(
    ex,
    sql`
      SELECT r.id,
        (SELECT NULLIF(TRIM(v.text_value), '') FROM record_values v
           INNER JOIN attributes a ON a.id = v.attribute_id AND a.slug = 'name' AND a.object_id = o.id
           WHERE v.record_id = r.id ORDER BY v.id LIMIT 1) AS name,
        r.deleted_at IS NOT NULL AS geloescht
      FROM records r
      INNER JOIN objects o ON o.id = r.object_id AND o.slug = 'operating_companies' AND o.workspace_id = ${o.ws}
    `,
  );
  const firmen = new Map(firmenRoh.map((f) => [f.id, f.name ?? "Ohne Namen"]));
  const geloeschteFirmen = new Set(firmenRoh.filter((f) => f.geloescht).map((f) => f.id));
  for (const [id, wer] of [
    [o.kottkeId, "Kottke"],
    [o.ceylanId, "Ceylan"],
  ] as const) {
    const f = firmenRoh.find((x) => x.id === id);
    if (!f) throw new GeldStartFehler(`Firma ${wer} (${id}) gibt es im Workspace nicht.`);
    if (f.geloescht) throw new GeldStartFehler(`Firma ${wer} (${id}) ist gelöscht.`);
  }

  // Geldorte
  const vorhandeneOrte = await lies<{ id: string; firma_id: string; name: string; art: string; aktiv: boolean }>(
    ex,
    sql`SELECT id, operating_company_id AS firma_id, name, art, aktiv FROM geldorte WHERE workspace_id = ${o.ws}`,
  );
  const soll = sollGeldorte(o);
  const vergleich = fehlendeGeldorte(soll, vorhandeneOrte.map((v) => ({ firmaId: v.firma_id, name: v.name })));
  const da = vergleich.da.map((s) => {
    const treffer = vorhandeneOrte.filter((v) => v.firma_id === s.firmaId && v.name.trim().toLocaleLowerCase("de") === s.name.trim().toLocaleLowerCase("de"));
    if (treffer.length > 1) hindernisse.push(`Geldort „${s.name}“ gibt es bei ${firmen.get(s.firmaId)} ${treffer.length}-mal.`);
    const t = treffer[0];
    return { soll: s, id: t.id, art: t.art, name: t.name, aktiv: t.aktiv };
  });

  // Spritgeld je Firma
  const einst = await lies<{ firma_id: string; ws: string; cents: number }>(
    ex,
    sql`SELECT operating_company_id AS firma_id, workspace_id AS ws, spritgeld_cents AS cents FROM lohn_einstellungen
        WHERE operating_company_id IN (${o.kottkeId}, ${o.ceylanId})`,
  );
  for (const e of einst) {
    if (e.ws !== o.ws) hindernisse.push(`lohn_einstellungen der Firma ${firmen.get(e.firma_id)} gehören zu einem anderen Workspace (${e.ws}).`);
  }
  const einstellungen = {
    fehlt: [o.kottkeId, o.ceylanId].filter((f) => !einst.some((e) => e.firma_id === f)),
    da: einst.map((e) => ({ firmaId: e.firma_id, cents: Number(e.cents) })),
  };

  // Mitarbeiterkonto
  const personenRoh = await lies<{ id: string; name: string | null }>(ex, sql`SELECT id, name FROM employees WHERE workspace_id = ${o.ws}`);
  const personen = new Map(personenRoh.map((p) => [p.id, p.name?.trim() || "Ohne Namen"]));
  const roh = await lies<{
    id: string; employee_id: string; datum: string; angelegt: string; kind: EmployeeLedgerKind; betrag: string;
    firma_id: string | null; deal_id: string | null; quelle: string | null; storniert_von_id: string | null; beschreibung: string | null;
  }>(
    ex,
    sql`
      SELECT id, employee_id, date::text AS datum, created_at::text AS angelegt, kind::text AS kind, amount::text AS betrag,
        operating_company_id AS firma_id, deal_record_id AS deal_id, quelle, storniert_von_id, description AS beschreibung
      FROM employee_ledger WHERE workspace_id = ${o.ws}
      ORDER BY date, created_at, id
    `,
  );
  const ledger: LedgerZeile[] = roh.map((r) => ({
    id: r.id,
    employeeId: r.employee_id,
    datum: r.datum,
    angelegt: r.angelegt,
    kind: r.kind,
    betrag: r.betrag,
    firmaId: r.firma_id,
    dealId: r.deal_id,
    quelle: r.quelle,
    storniertVonId: r.storniert_von_id,
    beschreibung: r.beschreibung,
  }));
  for (const z of ledger) if (!personen.has(z.employeeId)) personen.set(z.employeeId, `Person außerhalb des Workspace (${z.employeeId})`);

  // Heutige Firma der Aufträge (wie resolveDealOperatingCompany: Attribut operating_company am Deal).
  const dealRoh = await lies<{ deal_id: string; firma_id: string }>(
    ex,
    sql`
      SELECT DISTINCT v.record_id AS deal_id, v.referenced_record_id AS firma_id
      FROM record_values v
      INNER JOIN attributes a ON a.id = v.attribute_id AND a.slug = 'operating_company'
      INNER JOIN objects o ON o.id = a.object_id AND o.slug = 'deals' AND o.workspace_id = ${o.ws}
      WHERE v.referenced_record_id IS NOT NULL
        AND v.record_id IN (SELECT deal_record_id FROM employee_ledger WHERE workspace_id = ${o.ws} AND deal_record_id IS NOT NULL)
      ORDER BY 1, 2
    `,
  );
  const dealFirma = new Map<string, string>();
  const mehrdeutig = new Set<string>();
  for (const d of dealRoh) {
    if (dealFirma.has(d.deal_id) && dealFirma.get(d.deal_id) !== d.firma_id) mehrdeutig.add(d.deal_id);
    else dealFirma.set(d.deal_id, d.firma_id);
  }

  // Aufträge der letzten 30 Tage ohne Lohnbuchung (Information): nach dem Start sind sie Altaufträge.
  // Jede Stufe außer verloren/kein Lead, auch „Geplant“: wer morgen auf „Durchgeführt“ geht, bucht nicht mehr von selbst.
  const ohneLohnRoh = await lies<{ deal_id: string; name: string | null; datum: string; stufe: string | null; person: string | null }>(
    ex,
    sql`
      SELECT * FROM (
        SELECT r.id AS deal_id,
          (SELECT NULLIF(TRIM(v.text_value), '') FROM record_values v
             INNER JOIN attributes a ON a.id = v.attribute_id AND a.slug = 'name' AND a.object_id = r.object_id
             WHERE v.record_id = r.id ORDER BY v.id LIMIT 1) AS name,
          ${auftragsDatumSql(o.ws, "r")} AS datum,
          st.title AS stufe,
          e.name AS person
        FROM records r
        INNER JOIN objects ob ON ob.id = r.object_id AND ob.workspace_id = ${o.ws} AND ob.slug = 'deals'
        INNER JOIN record_values sv ON sv.record_id = r.id
        INNER JOIN attributes sa ON sa.id = sv.attribute_id AND sa.slug = 'stage' AND sa.object_id = r.object_id
        INNER JOIN statuses st ON st.attribute_id = sa.id AND st.id = sv.text_value
        INNER JOIN deal_employees de ON de.deal_record_id = r.id AND de.confirmed_at IS NOT NULL
        INNER JOIN employees e ON e.id = de.employee_id AND e.workspace_id = ${o.ws}
        WHERE r.deleted_at IS NULL AND st.stage_category IS DISTINCT FROM 'lost' AND st.stage_category IS DISTINCT FROM 'kein_lead'
          AND NOT EXISTS (
            SELECT 1 FROM employee_ledger l
            WHERE l.workspace_id = ${o.ws} AND l.employee_id = de.employee_id AND l.deal_record_id = r.id
              AND ((l.quelle IS NULL AND l.kind = 'earning') OR (l.quelle = 'lohn' AND l.storniert_von_id IS NULL))
          )
      ) x
      WHERE x.datum >= ${tagMinus(o.heute, 30)} AND x.datum < ${o.heute}
      ORDER BY x.datum, x.name, x.deal_id, x.person
    `,
  );
  const ohneLohn30: Bericht["alt"]["ohneLohn30"] = [];
  for (const z of ohneLohnRoh) {
    let d = ohneLohn30.find((x) => x.dealId === z.deal_id);
    if (!d) {
      d = { dealId: z.deal_id, name: z.name ?? "Ohne Namen", datum: z.datum, stufe: z.stufe?.trim() || "ohne Stufe", personen: [] };
      ohneLohn30.push(d);
    }
    d.personen.push(z.person?.trim() || "Ohne Namen");
  }
  // Offene Aufträge ganz ohne Datum: nur wichtig, wenn sie direkt auf „Bezahlt“ gehen; dann zählt der Tag der
  // Anlage und sie gelten als alt. Auf „Durchgeführt“ setzt der Hook vorher den Erledigt-Tag, der Lohn bucht dann.
  const [ohneDatum] = await lies<{ n: number }>(
    ex,
    sql`
      SELECT COUNT(DISTINCT r.id)::int AS n
      FROM records r
      INNER JOIN objects ob ON ob.id = r.object_id AND ob.workspace_id = ${o.ws} AND ob.slug = 'deals'
      INNER JOIN record_values sv ON sv.record_id = r.id
      INNER JOIN attributes sa ON sa.id = sv.attribute_id AND sa.slug = 'stage' AND sa.object_id = r.object_id
      INNER JOIN statuses st ON st.attribute_id = sa.id AND st.id = sv.text_value
      WHERE r.deleted_at IS NULL
        AND (st.stage_category IS NULL OR st.stage_category NOT IN ('done_unpaid', 'paid', 'lost', 'kein_lead'))
        AND to_char((r.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Europe/Berlin', 'YYYY-MM-DD') < ${o.heute}
        AND NOT EXISTS (SELECT 1 FROM record_values v INNER JOIN attributes a ON a.id = v.attribute_id AND a.object_id = r.object_id
          AND a.slug IN ('move_date', 'move_completed_at') WHERE v.record_id = r.id AND (v.date_value IS NOT NULL OR v.timestamp_value IS NOT NULL))
        AND NOT EXISTS (SELECT 1 FROM customer_date_selections s WHERE s.workspace_id = ${o.ws} AND s.deal_record_id = r.id)
    `,
  );
  const ohneDatumOffen = ohneDatum?.n ?? 0;

  // Altbuchungen
  const alt = ledger.filter((z) => z.quelle === null);
  const stichtagFehler = stichtagGegenAltbuchungen(o.stichtag, alt.map((z) => z.datum), o.stichtagGesetzt);
  // Ohne Übertrag wird kein „Altsaldo bis …“ geschrieben: dann nur ein Hinweis.
  if (stichtagFehler && !o.ohneUebertrag) throw new GeldStartFehler(stichtagFehler);
  const stichtagHinweis = stichtagFehler && o.ohneUebertrag ? stichtagFehler : null;
  const jeKind = Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<EmployeeLedgerKind, number>;
  for (const z of alt) jeKind[z.kind] += 1;
  const ohneFirma = alt.filter((z) => uebertragsFirma(z, dealFirma) === null);
  const ueberAuftrag = alt.filter((z) => z.firmaId === null && z.dealId !== null && dealFirma.has(z.dealId)).length;
  const abweichend = firmaAbweichend(alt, dealFirma);
  // Altbuchungen, die nach dem ersten Übertrag noch auf die alte Art angelegt wurden (Vergleich in SQL, gleiche Spalte).
  const [ab] = await lies<{ ab: string | null }>(
    ex,
    sql`SELECT MIN(created_at)::text AS ab FROM employee_ledger WHERE workspace_id = ${o.ws} AND quelle = 'uebertrag' AND storniert_von_id IS NULL`,
  );
  const uebertragAb = ab?.ab ?? null;
  const seitIds = uebertragAb
    ? new Set(
        (
          await lies<{ id: string }>(
            ex,
            sql`SELECT id FROM employee_ledger WHERE workspace_id = ${o.ws} AND quelle IS NULL AND created_at > ${uebertragAb}::timestamp`,
          )
        ).map((r) => r.id),
      )
    : new Set<string>();
  const seitUebertrag = alt.filter((z) => seitIds.has(z.id));
  const geaendertIds = uebertragAb
    ? new Set(
        (
          await lies<{ id: string }>(
            ex,
            sql`SELECT id FROM employee_ledger WHERE workspace_id = ${o.ws} AND quelle IS NULL
                AND created_at <= ${uebertragAb}::timestamp AND updated_at > ${uebertragAb}::timestamp`,
          )
        ).map((r) => r.id),
      )
    : new Set<string>();
  const geaendertSeitUebertrag = alt.filter((z) => geaendertIds.has(z.id));
  const mehrdeutigGenutzt = [...new Set(alt.filter((z) => z.firmaId === null && z.dealId && mehrdeutig.has(z.dealId)).map((z) => z.dealId!))];
  if (mehrdeutigGenutzt.length > 0) {
    hindernisse.push(`Diese Aufträge haben mehrere Firmen, ihre Altbuchungen ohne Firma lassen sich nicht eindeutig zuordnen: ${mehrdeutigGenutzt.join(", ")}`);
  }

  // Übertrag
  const schonRoh = ledger.filter((z) => z.quelle === "uebertrag" && z.storniertVonId === null);
  const planRoh = uebertragPlanen(
    alt.map((z) => ({ employeeId: z.employeeId, firmaId: uebertragsFirma(z, dealFirma), kind: z.kind, betrag: z.betrag, quelle: null })),
    ledger
      .filter((z) => z.quelle === "uebertrag" || z.quelle === "korrektur")
      .map((z) => ({
        employeeId: z.employeeId,
        firmaId: z.firmaId,
        kind: z.kind,
        betrag: z.betrag,
        quelle: z.quelle,
        aktiv: z.storniertVonId === null,
        dealId: z.dealId,
        beschreibung: z.beschreibung,
      })),
  );

  // Lohn alt und neu am selben Auftrag: diese Personen bekommen keinen Übertrag.
  const lohnAltUndNeu = lohnDoppelt(ledger);
  const plan = planOhnePersonen(planRoh, new Set(lohnAltUndNeu.map((d) => d.employeeId)));

  // Gegenprobe der neuen Daten
  const widersprueche: string[] = [];
  const name = (id: string | null | undefined) => (id ? personen.get(id) ?? id : "?");
  const firmaName = (id: string | null | undefined) => (id ? firmen.get(id) ?? `Firma ${id}` : "ohne Firma");

  // Übertrag, der bei der falschen Firma landen würde: gelöschte Firma immer, abweichende ohne FIRMA_ABWEICHUNG_OK.
  const geschriebenWuerde = o.ohneUebertrag ? [] : plan.zuSchreiben;
  hindernisse.push(
    ...geloeschteFirmaHindernisse(geschriebenWuerde, (id) => (geloeschteFirmen.has(id) ? "geloescht" : firmen.has(id) ? "da" : "unbekannt"), name, firmaName),
    ...firmaAbweichungHindernisse(abweichend, geschriebenWuerde, o.firmaAbweichungOk, name),
  );
  for (const seite of ["auszahlung", "forderung"] as const) {
    const spalte = seite === "auszahlung" ? sql.raw("auszahlung_id") : sql.raw("forderung_id");
    const rows = await lies<{ id: string; summe: string; betrag: string | null; kind: string | null; lws: string | null; emp: string | null; quelle: string | null }>(
      ex,
      sql`
        SELECT z.${spalte} AS id, SUM(z.betrag_cents)::text AS summe, l.amount::text AS betrag, l.kind::text AS kind,
          l.workspace_id AS lws, l.employee_id AS emp, l.quelle
        FROM ledger_zuordnungen z
        LEFT JOIN employee_ledger l ON l.id = z.${spalte}
        WHERE z.workspace_id = ${o.ws}
        GROUP BY z.${spalte}, l.amount, l.kind, l.workspace_id, l.employee_id, l.quelle
      `,
    );
    for (const r of rows) {
      const art = seite === "auszahlung" ? "Auszahlung" : "Forderung";
      if (r.betrag === null) {
        widersprueche.push(`Zuordnung zeigt auf eine ${art}, die es nicht gibt (${r.id}).`);
        continue;
      }
      if (r.lws !== o.ws) widersprueche.push(`${art} ${r.id} liegt in einem anderen Workspace.`);
      const passend = seite === "auszahlung" ? r.kind === "payment" : r.kind === "earning" || r.kind === "reimbursement";
      if (!passend) widersprueche.push(`${art} ${r.id} hat die Art ${r.kind}.`);
      const summe = Number(r.summe);
      const cents = betragCents(r.betrag);
      if (summe > cents) {
        widersprueche.push(
          `${art} ${r.id} (${name(r.emp)}): zugeordnet ${centZuEuroText(summe)}, Betrag nur ${centZuEuroText(cents)}.`,
        );
      }
    }
  }
  const quer = await lies<{ id: string; a_emp: string; f_emp: string; a_firma: string | null; f_firma: string | null }>(
    ex,
    sql`
      SELECT z.id, a.employee_id AS a_emp, f.employee_id AS f_emp, a.operating_company_id AS a_firma, f.operating_company_id AS f_firma
      FROM ledger_zuordnungen z
      INNER JOIN employee_ledger a ON a.id = z.auszahlung_id
      INNER JOIN employee_ledger f ON f.id = z.forderung_id
      WHERE z.workspace_id = ${o.ws}
        AND (a.employee_id <> f.employee_id OR a.operating_company_id IS DISTINCT FROM f.operating_company_id)
    `,
  );
  for (const q of quer) {
    widersprueche.push(
      `Zuordnung ${q.id} verbindet Auszahlung von ${name(q.a_emp)} (${firmaName(q.a_firma)}) mit Forderung von ${name(q.f_emp)} (${firmaName(q.f_firma)}).`,
    );
  }
  const doppelt = await lies<{ emp: string; deal: string; quelle: string; n: number }>(
    ex,
    sql`
      SELECT employee_id AS emp, deal_record_id AS deal, quelle, COUNT(*)::int AS n
      FROM employee_ledger
      WHERE workspace_id = ${o.ws} AND quelle IN ('lohn', 'spritgeld') AND storniert_von_id IS NULL AND deal_record_id IS NOT NULL
      GROUP BY employee_id, deal_record_id, quelle
      HAVING COUNT(*) > 1
    `,
  );
  for (const d of doppelt) {
    widersprueche.push(`${name(d.emp)} hat am Auftrag ${d.deal} ${d.n} aktive ${d.quelle === "lohn" ? "Lohnzeilen" : "Spritgeldzeilen"}.`);
  }
  const uebertragJe = new Map<string, number>();
  for (const z of schonRoh) uebertragJe.set(schluessel(z.employeeId, z.firmaId), (uebertragJe.get(schluessel(z.employeeId, z.firmaId)) ?? 0) + 1);
  for (const [k, n] of uebertragJe) {
    if (n > 1) {
      const [emp, firma] = k.split("|");
      widersprueche.push(`${name(emp)} hat bei ${firmaName(firma)} ${n} aktive Übertragszeilen.`);
    }
  }
  hindernisse.push(...widersprueche);

  return {
    wsName: ws.name,
    firmen,
    personen,
    geldorte: { fehlt: vergleich.fehlt, da },
    einstellungen,
    zeilen: ledger,
    dealFirma,
    alt: {
      jeKind,
      gesamt: alt.length,
      ohneFirma,
      ueberAuftrag,
      abweichend,
      seitUebertrag,
      geaendertSeitUebertrag,
      ohneAuftrag90: alt.filter((z) => z.kind === "earning" && z.dealId === null && z.datum >= tagMinus(o.heute, 90) && z.datum <= o.heute),
      ohneLohn30,
      ohneDatumOffen,
      stichtagHinweis,
      uebertragAb,
    },
    plan,
    planCode: planCode({
      ws: o.ws,
      stichtag: o.stichtag,
      ohneUebertrag: o.ohneUebertrag,
      firmaAbweichungOk: o.firmaAbweichungOk,
      geldorte: vergleich.fehlt.map((g) => ({ firmaId: g.firmaId, name: g.name, art: g.art, liegtBeiText: g.liegtBeiText, startDatum: o.heute })),
      einstellungen: einstellungen.fehlt.map((f) => ({ firmaId: f, cents: SPRITGELD_CENTS })),
      paare: plan.zuSchreiben,
    }),
    widersprueche,
    lohnDoppelt: lohnAltUndNeu,
    hindernisse,
  };
}

// ─── Ausgabe ─────────────────────────────────────────────────────────────────

type Log = (zeile: string) => void;

const euro = centZuEuroText;

function kindText(k: EmployeeLedgerKind): string {
  return KIND_TEXT[k];
}

export function drucke(b: Bericht, o: StartOptionen, log: Log = console.log): void {
  const firmaName = (id: string) => b.firmen.get(id) ?? `Firma ${id}`;
  const person = (id: string) => b.personen.get(id) ?? id;

  log(`Workspace: ${b.wsName} (${o.ws})`);

  log("\n1. Migration 0073");
  log("  ✓ Tabellen geldorte, geld_umbuchungen, ledger_zuordnungen, lohn_einstellungen und Spalte employee_ledger.quelle sind da.");

  log("\n2. Firmen");
  log(`  Kottke: ${firmaName(o.kottkeId)} (${o.kottkeId})`);
  log(`  Ceylan: ${firmaName(o.ceylanId)} (${o.ceylanId})`);

  log(`\n3. Geldorte (Startbestand 0,00 €, Startdatum ${deDatum(o.heute)})`);
  for (const d of b.geldorte.da) {
    const extra = [d.art !== d.soll.art ? `Art ${d.art}, geplant war ${d.soll.art}` : null, d.aktiv ? null : "stillgelegt"].filter(Boolean);
    log(`  schon da:  ${firmaName(d.soll.firmaId)} · „${d.name}“${extra.length ? ` (${extra.join(", ")})` : ""}`);
  }
  for (const f of b.geldorte.fehlt) {
    log(`  anlegen:   ${firmaName(f.firmaId)} · „${f.name}“ (${f.art}${f.liegtBeiText ? `, liegt bei „${f.liegtBeiText}“` : ""})`);
  }
  if (b.geldorte.fehlt.length === 0) log("  Nichts anzulegen.");

  log("\n4. Spritgeld je Firma (lohn_einstellungen)");
  for (const d of b.einstellungen.da) log(`  schon da:  ${firmaName(d.firmaId)} · ${euro(d.cents)}`);
  for (const f of b.einstellungen.fehlt) log(`  anlegen:   ${firmaName(f)} · ${euro(SPRITGELD_CENTS)}`);
  if (b.einstellungen.fehlt.length === 0) log("  Nichts anzulegen.");

  log("\n5. Altbuchungen im Mitarbeiterkonto (ohne Herkunft, quelle leer)");
  log(`  Zusammen: ${b.alt.gesamt}`);
  for (const k of KINDS) log(`    ${kindText(k)}: ${b.alt.jeKind[k]}`);
  log(`  Firma nur über den Auftrag bekannt (gespeicherte Firma leer): ${b.alt.ueberAuftrag}`);
  log(`  Ganz ohne Firma (weder gespeichert noch über den Auftrag): ${b.alt.ohneFirma.length}`);
  for (const z of b.alt.ohneFirma.slice(0, LISTE_MAX)) {
    log(`    ${person(z.employeeId)} · ${deDatum(z.datum)} · ${kindText(z.kind)} · ${euro(betragCents(z.betrag))}${z.dealId ? ` · Auftrag ${z.dealId} (ohne Firma)` : ""}`);
  }
  if (b.alt.ohneFirma.length > LISTE_MAX) log(`    … und ${b.alt.ohneFirma.length - LISTE_MAX} weitere`);
  if (b.alt.abweichend.length > 0) {
    log(`  ${FIRMA_ABWEICHUNG_TEXT}: ${b.alt.abweichend.length} Altbuchungen`);
    druckeFirmaAbweichung(b, log);
    log("    Der Übertrag nimmt die gespeicherte Firma, das Mitarbeiterkonto zeigt diese Zeilen aber bei der Firma des Auftrags.");
    if (o.firmaAbweichungOk) {
      log("    FIRMA_ABWEICHUNG_OK=j: der Übertrag wird trotzdem bei der gespeicherten Firma geschrieben.");
    } else {
      log("    Wer davon jetzt einen Übertrag bekäme, ist ein Hindernis (Abschnitt 7): dann schreibt das Skript nichts.");
      log("    Am besten zuerst die Firma der Buchung oder des Auftrags richtigstellen und neu lesen.");
      log(`    Nur wenn der Übertrag trotzdem bei der gespeicherten Firma landen soll, neu lesen mit: ${befehl({ ...o, firmaAbweichungOk: true }, "lesen")}`);
    }
  }
  if (b.alt.uebertragAb === null) {
    log("  Seit dem Übertrag neu angelegte Altbuchungen: 0 (es gibt noch keinen Übertrag)");
    log("  Seit dem Übertrag geänderte Altbuchungen: 0 (es gibt noch keinen Übertrag)");
  } else {
    for (const [titel, liste] of [
      ["Seit dem Übertrag neu angelegte Altbuchungen", b.alt.seitUebertrag],
      ["Seit dem Übertrag geänderte Altbuchungen", b.alt.geaendertSeitUebertrag],
    ] as const) {
      log(`  ${titel}: ${liste.length}`);
      for (const z of liste.slice(0, LISTE_MAX)) {
        log(`    ${person(z.employeeId)} · ${deDatum(z.datum)} · ${kindText(z.kind)} · ${euro(betragCents(z.betrag))}`);
      }
      if (liste.length > LISTE_MAX) log(`    … und ${liste.length - LISTE_MAX} weitere`);
    }
  }
  log(`  Altlöhne ohne Auftrag (letzte 90 Tage): ${b.alt.ohneAuftrag90.length}`);
  for (const z of b.alt.ohneAuftrag90.slice(0, LISTE_MAX)) log(`    ${person(z.employeeId)} · ${deDatum(z.datum)} · ${euro(betragCents(z.betrag))}`);
  if (b.alt.ohneAuftrag90.length > LISTE_MAX) log(`    … und ${b.alt.ohneAuftrag90.length - LISTE_MAX} weitere`);
  if (b.alt.ohneAuftrag90.length > 0) {
    log("    Diese Löhne erkennt die Akte nicht als gebucht. Bei Aufträgen aus dieser Zeit fragt sie deshalb vor dem Buchen nach.");
  }
  log(`  Aufträge der letzten 30 Tage ohne Lohnbuchung: ${b.alt.ohneLohn30.length}`);
  for (const d of b.alt.ohneLohn30.slice(0, LISTE_MAX)) log(`    ${d.name} · ${deDatum(d.datum)} · ${d.stufe} · ohne Lohn: ${d.personen.join(", ")}`);
  if (b.alt.ohneLohn30.length > LISTE_MAX) log(`    … und ${b.alt.ohneLohn30.length - LISTE_MAX} weitere`);
  if (b.alt.ohneLohn30.length > 0) {
    log(
      "    Diese Aufträge liegen vor dem Start. Nach dem Start wird ihr Lohn nicht automatisch gebucht. Falls er noch fehlt, bitte in der Akte unter Kosten nachbuchen (die Akte fragt vorher nach).",
    );
  }
  log(
    `  Offene Aufträge ganz ohne Datum, angelegt vor heute: ${b.alt.ohneDatumOffen} (nur von Bedeutung, wenn sie direkt auf „Bezahlt“ gesetzt werden: dann gelten sie als alt)`,
  );
  if (b.alt.stichtagHinweis) log(`  Hinweis (OHNE_UEBERTRAG=j, daher kein Abbruch): ${b.alt.stichtagHinweis}`);

  log(`\n6. Übertrag der Altsalden (Stichtag ${deDatum(o.stichtag)})`);
  if (o.ohneUebertrag) log("  OHNE_UEBERTRAG=j: dieser Übertrag wird beim Schreiben übersprungen. Der Plan steht nur zur Information hier.");
  const ordnung = (a: { employeeId: string; firmaId: string }, c: { employeeId: string; firmaId: string }) =>
    firmaName(a.firmaId).localeCompare(firmaName(c.firmaId), "de") || person(a.employeeId).localeCompare(person(c.employeeId), "de");
  const zuSchreiben = [...b.plan.zuSchreiben].sort(ordnung);
  for (const p of zuSchreiben) {
    const [gegen, haupt] = uebertragsZeilen(p, o.stichtag);
    const was =
      p.saldoCents > 0
        ? `Forderung „${haupt.beschreibung}“ ${euro(haupt.betragCents)}`
        : `Auszahlung „${haupt.beschreibung}“ ${euro(haupt.betragCents)}, wird mit dem nächsten Lohn verrechnet`;
    log(`  ${person(p.employeeId)} · ${firmaName(p.firmaId)}: Altsaldo ${euro(p.saldoCents)} → ${was}; Gegenbuchung ${euro(gegen.betragCents)}`);
  }
  for (const p of [...b.plan.schonUebertragen].sort(ordnung)) {
    log(`  ${person(p.employeeId)} · ${firmaName(p.firmaId)}: schon übertragen (Altsaldo ${euro(p.saldoCents)}), übersprungen`);
  }
  if (zuSchreiben.length === 0) log("  Nichts zu übertragen.");
  log(`  Ausgeglichen (Altsaldo 0,00 €, nichts zu tun): ${b.plan.ausgeglichen.length}`);
  log(`  Zu schreiben: ${zuSchreiben.length} Paare (${zuSchreiben.length * 2} Zeilen)${o.ohneUebertrag ? ", wegen OHNE_UEBERTRAG=j nicht" : ""}`);
  for (const s of b.plan.summenJeFirma) {
    log(`  Summe ${firmaName(s.firmaId)}: schuldet den Leuten ${euro(s.schuldCents)} · zu viel gezahlt (Vorschuss) ${euro(s.vorschussCents)}`);
  }
  if (b.plan.abweichungen.length > 0) {
    log("  Abweichung seit dem Übertrag:");
    druckeAbweichungen(b.plan.abweichungen, firmaName, person, log, o.abweichungOk);
    log(
      o.abweichungOk
        ? "  ABWEICHUNG_OK=j: für diese Personen wird nichts geschrieben, für die anderen schon."
        : "  Beim Schreiben bricht das Skript deshalb ab. Nur mit ABWEICHUNG_OK=j schreibt es die anderen Personen.",
    );
  }
  if (b.lohnDoppelt.length > 0) {
    const n = new Set(b.lohnDoppelt.map((d) => d.employeeId)).size;
    log(
      o.abweichungOk
        ? `  Lohn doppelt erfasst bei ${n} Person(en): ${NUR_PERSON_NICHTS} (siehe Abschnitt 7)`
        : `  Lohn doppelt erfasst bei ${n} Person(en): ${NICHTS_BIS_GEKLAERT} (siehe Abschnitt 7)`,
    );
  }
  if (b.plan.ohneFirma.length > 0) {
    log("  Ohne Firma (wird NICHT geschrieben):");
    for (const p of [...b.plan.ohneFirma].sort((a, c) => person(a.employeeId).localeCompare(person(c.employeeId), "de"))) {
      log(`    ${person(p.employeeId)}: Saldo ${euro(p.saldoCents)} aus ${p.anzahl} Buchungen`);
    }
    log("  Diese Buchungen haben keine Firma. Bitte zuerst zuordnen, sonst bleiben sie außerhalb der neuen Abrechnung.");
  }

  log("\n7. Gegenprobe der neuen Daten (Zuordnungen, Lohn- und Spritgeldzeilen)");
  if (b.widersprueche.length === 0 && b.lohnDoppelt.length === 0) log("  ✓ Keine Widersprüche.");
  for (const w of b.widersprueche) log(`  ✗ ${w}`);
  for (const d of b.lohnDoppelt) log(`  ✗ ${lohnDoppeltText(d, person, o.abweichungOk)}`);
  if (b.lohnDoppelt.length > 0) {
    log("  Der alte Lohn käme in den Altsaldo, der neue bliebe offen: die Person stünde doppelt im Plus. Bitte eine der beiden Buchungen zurücknehmen.");
    log(
      o.abweichungOk
        ? "  ABWEICHUNG_OK=j: für diese Personen wird nichts geschrieben, für die anderen schon."
        : "  Beim Schreiben bricht das Skript deshalb ab. Nur mit ABWEICHUNG_OK=j schreibt es die anderen Personen.",
    );
  }
  const sonstige = b.hindernisse.filter((h) => !b.widersprueche.includes(h));
  for (const h of sonstige) log(`  ✗ ${h}`);
  if (b.hindernisse.length > 0) log("  Mit diesen Punkten schreibt das Skript nichts.");
}

/** Altbuchungen mit abweichender Firma: Person, Datum, Art, Betrag, gespeicherte Firma, Firma des Auftrags. */
export function druckeFirmaAbweichung(b: Pick<Bericht, "alt" | "firmen" | "personen">, log: Log = console.log): void {
  const firmaName = (id: string) => b.firmen.get(id) ?? `Firma ${id}`;
  const person = (id: string) => b.personen.get(id) ?? id;
  const liste = [...b.alt.abweichend].sort(
    (x, y) => person(x.zeile.employeeId).localeCompare(person(y.zeile.employeeId), "de") || (x.zeile.datum < y.zeile.datum ? -1 : x.zeile.datum > y.zeile.datum ? 1 : 0),
  );
  for (const a of liste.slice(0, LISTE_MAX)) {
    const z = a.zeile;
    log(`    ${person(z.employeeId)} · ${deDatum(z.datum)} · ${kindText(z.kind)} · ${euro(betragCents(z.betrag))} · gespeichert ${firmaName(z.firmaId!)}, Auftrag ${firmaName(a.dealFirma)}`);
  }
  if (liste.length > LISTE_MAX) log(`    … und ${liste.length - LISTE_MAX} weitere`);
}

/** Liste der Abweichungen seit dem Übertrag, je Person alle Firmen und die Summe. */
export function druckeAbweichungen(
  liste: readonly Abweichung[],
  firmaName: (id: string) => string,
  person: (id: string) => string,
  log: Log = console.log,
  /** ABWEICHUNG_OK=j (oder schon geschrieben): nur diese Person bleibt außen vor; sonst schreibt der Lauf nichts. */
  ok = false,
): void {
  for (const a of [...liste].sort((x, y) => person(x.employeeId).localeCompare(person(y.employeeId), "de"))) {
    if (a.grund === "geaendert") log(`    ${person(a.employeeId)}: ${GRUND_GEAENDERT}`);
    for (const f of a.firmen) {
      log(
        `    ${person(a.employeeId)} · ${f.firmaId ? firmaName(f.firmaId) : "ohne Firma"}: übertragen ${euro(f.uebertragenCents)}, Altsaldo heute ${euro(f.altCents)}, Differenz ${euro(f.differenzCents)}`,
      );
    }
    log(
      `    ${person(a.employeeId)} · zusammen: übertragen ${euro(a.gesamtUebertragenCents)}, Altsaldo heute ${euro(a.gesamtAltCents)}, Differenz ${euro(a.gesamtAltCents - a.gesamtUebertragenCents)}`,
    );
    log(`    ${ok ? NUR_PERSON_NICHTS : NICHTS_BIS_GEKLAERT} Bitte melden, das muss von Hand geklärt werden.`);
  }
}

// ─── Schreiben ───────────────────────────────────────────────────────────────

export interface Ergebnis {
  geldorte: { id: string; firmaId: string; name: string }[];
  einstellungen: string[];
  paare: { employeeId: string; firmaId: string; saldoCents: number; gegenId: string; hauptId: string }[];
  gegenprobe: string[];
}

/** Rohe postgres-js-Verbindung hinter Drizzle (auch durch den Proxy aus `@/db`). */
function rohClient(): postgres.Sql {
  const c = (db as unknown as { _?: { session?: { client?: unknown } } })._?.session?.client as postgres.Sql | undefined;
  if (typeof c !== "function" || typeof c.reserve !== "function") throw new GeldStartFehler("Datenbank-Verbindung ohne reserve(), Sperre nicht möglich. Nichts geschrieben.");
  return c;
}

export function planGeaendertText(o: StartOptionen): string {
  return `Der Plan hat sich seit der Lesephase geändert (oder PLAN fehlt). Nichts geschrieben. Bitte zuerst noch einmal lesen: ${befehl(o, "lesen")}`;
}

/**
 * Schreibt den Plan. Erst eine Sitzungssperre je Workspace auf einer eigenen
 * Verbindung (`pg_try_advisory_lock`; ist sie vergeben, sofort Abbruch), dann
 * EINE Transaktion (repeatable read; der Schnappschuss entsteht erst nach der
 * Sperre): alles neu lesen, Plan-Code neu rechnen und mit `o.plan` vergleichen,
 * schreiben, Gegenprobe. Stimmt etwas nicht, wird alles zurückgerollt.
 */
export async function schreiben(
  o: StartOptionen,
  log: Log = console.log,
  /** Nur für Tests: läuft in derselben Transaktion bzw. nach der Sperre; `sperreErzwingen` tut so, als wäre die Sperre frei. */
  haken?: { nachDerSperre?: () => Promise<void>; nachDemSchreiben?: (tx: DbExecutor) => Promise<void>; sperreErzwingen?: boolean },
): Promise<{ ergebnis: Ergebnis; bericht: Bericht }> {
  schreibAdressePruefen();
  if (!o.plan) throw new GeldStartFehler(planGeaendertText(o));
  const sperre = `geld-start:${o.ws}`;
  const verbindung = await rohClient().reserve();
  try {
    const [r] = await verbindung<{ ok: boolean }[]>`SELECT pg_try_advisory_lock(hashtextextended(${sperre}, 0)) AS ok`;
    if (!r?.ok && !haken?.sperreErzwingen) throw new GeldStartFehler(LAEUFT_SCHON);
    try {
      if (haken?.nachDerSperre) await haken.nachDerSperre();
      return await schreibenInTx(o, log, haken);
    } catch (err) {
      // Serializable: ein zweiter Lauf dieses Skripts hat dieselben Daten gelesen und geschrieben (Buchungen der App nicht).
      if (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "40001") throw new GeldStartFehler(DAZWISCHEN);
      throw err;
    } finally {
      // Eine fehlgeschlagene Freigabe darf den eigentlichen Fehler nicht verdecken (die Sperre endet mit der Verbindung).
      try {
        await verbindung`SELECT pg_advisory_unlock(hashtextextended(${sperre}, 0))`;
      } catch {
        /* ignorieren */
      }
    }
  } finally {
    verbindung.release();
  }
}

/**
 * Schreiben nie über eine gepoolte Adresse (PgBouncer, Host mit „-pooler“):
 * dort landet die Sitzungssperre auf einem beliebigen Backend. Liest nur
 * `process.env.DATABASE_URL` (die Adresse, mit der `@/db` verbindet) und
 * druckt nichts daraus.
 */
export function schreibAdressePruefen(url: string | undefined = process.env.DATABASE_URL): void {
  if (istGepoolt(url)) throw new GeldStartFehler(NUR_GEPOOLT);
}

async function schreibenInTx(
  o: StartOptionen,
  log: Log,
  haken?: { nachDemSchreiben?: (tx: DbExecutor) => Promise<void> },
): Promise<{ ergebnis: Ergebnis; bericht: Bericht }> {
  return db.transaction(
    async (tx) => {
      const b = await lesen(tx, o);
      if (b.hindernisse.length > 0) {
        throw new GeldStartFehler(`Nichts geschrieben. Erst diese Punkte klären:\n  - ${b.hindernisse.join("\n  - ")}`);
      }
      if (b.planCode !== o.plan) throw new GeldStartFehler(planGeaendertText(o));
      if (b.lohnDoppelt.length > 0 && !o.abweichungOk) {
        throw new GeldStartFehler(
          `${b.lohnDoppelt.length}-mal Lohn doppelt erfasst (alt und neu), siehe Abschnitt 7. Nichts geschrieben. ` +
            `Bitte eine der Buchungen zurücknehmen. Nur wenn die anderen Personen trotzdem jetzt geschrieben werden sollen: ${befehl(o, "schreiben", o.plan, { abweichungOk: true })}`,
        );
      }
      if (b.plan.abweichungen.length > 0 && !o.abweichungOk) {
        throw new GeldStartFehler(
          `Abweichung seit dem Übertrag bei ${b.plan.abweichungen.length} Person(en), siehe Abschnitt 6. Nichts geschrieben. ` +
            `Bitte melden, das muss von Hand geklärt werden. Nur wenn die anderen Personen trotzdem jetzt geschrieben werden sollen: ${befehl(o, "schreiben", o.plan, { abweichungOk: true })}`,
        );
      }
      const vorher = saldenDreifach(b.zeilen, b.dealFirma);
      const ergebnis: Ergebnis = { geldorte: [], einstellungen: [], paare: [], gegenprobe: [] };

      for (const g of b.geldorte.fehlt) {
        // Wie geldortAnlegen (services/geldorte.ts), nur in dieser Transaktion.
        const [row] = await tx
          .insert(geldorte)
          .values({
            workspaceId: o.ws,
            operatingCompanyId: g.firmaId,
            art: g.art,
            name: g.name,
            liegtBeiText: g.liegtBeiText,
            liegtBeiEmployeeId: null,
            startbestandCents: 0,
            startDatum: o.heute,
          })
          .returning({ id: geldorte.id });
        ergebnis.geldorte.push({ id: row.id, firmaId: g.firmaId, name: g.name });
      }

      for (const f of b.einstellungen.fehlt) {
        await tx.insert(lohnEinstellungen).values({ operatingCompanyId: f, workspaceId: o.ws, spritgeldCents: SPRITGELD_CENTS });
        ergebnis.einstellungen.push(f);
      }

      const geplant = o.ohneUebertrag ? [] : b.plan.zuSchreiben;
      if (geplant.length > 0) {
        const werte: (typeof employeeLedger.$inferInsert)[] = [];
        for (const p of geplant) {
          const [gegen, haupt] = uebertragsZeilen(p, o.stichtag);
          const gegenId = crypto.randomUUID();
          const hauptId = crypto.randomUUID();
          for (const [id, z] of [
            [gegenId, gegen],
            [hauptId, haupt],
          ] as const) {
            werte.push({
              id,
              workspaceId: o.ws,
              employeeId: p.employeeId,
              date: o.stichtag,
              kind: z.kind,
              amount: centZuDezimal(z.betragCents),
              operatingCompanyId: p.firmaId,
              payingOperatingCompanyId: null,
              dealRecordId: null,
              description: z.beschreibung,
              quelle: z.quelle,
              storniertVonId: null,
              ersetztId: null,
              geldortId: null,
            });
          }
          ergebnis.paare.push({ employeeId: p.employeeId, firmaId: p.firmaId, saldoCents: p.saldoCents, gegenId, hauptId });
        }
        await tx.insert(employeeLedger).values(werte);
      }

      if (haken?.nachDemSchreiben) await haken.nachDemSchreiben(tx);

      // Gegenprobe in derselben Transaktion.
      const n = await lesen(tx, o);
      const nachher = saldenDreifach(n.zeilen, n.dealFirma);
      const fehler: string[] = [];
      const person = (id: string) => n.personen.get(id) ?? id;
      const firmaName = (id: string) => (id ? n.firmen.get(id) ?? `Firma ${id}` : "ohne Firma");
      for (const [art, text] of [
        ["gespeichert", "gespeicherte Firma (offene Löhne)"],
        ["uebertrag", "Firma wie im Übertrag"],
        ["anzeige", "Firma wie im Mitarbeiterkonto"],
      ] as const) {
        const diff = saldenVergleichen(vorher[art], nachher[art]);
        if (diff.length === 0) {
          ergebnis.gegenprobe.push(`✓ Saldo je Person und Firma unverändert (${text}, ${vorher[art].size} Salden geprüft)`);
        } else {
          for (const d of diff) {
            const [emp, firma] = d.schluessel.split("|");
            fehler.push(`Saldo ${person(emp)} · ${firmaName(firma)} (${text}): vorher ${euro(d.vorherCents)}, nachher ${euro(d.nachherCents)}`);
          }
        }
      }
      const neueUebertraege = n.zeilen.filter((z) => z.quelle === "uebertrag").length - b.zeilen.filter((z) => z.quelle === "uebertrag").length;
      const neueGegen = n.zeilen.filter((z) => z.quelle === "korrektur").length - b.zeilen.filter((z) => z.quelle === "korrektur").length;
      if (neueUebertraege === geplant.length && neueGegen === geplant.length) {
        ergebnis.gegenprobe.push(`✓ ${geplant.length} Paare geschrieben, ${geplant.length} geplant`);
      } else {
        fehler.push(`Geplant ${geplant.length} Paare, geschrieben ${neueUebertraege} Übertragszeilen und ${neueGegen} Gegenbuchungen`);
      }
      const offenNoch = o.ohneUebertrag ? 0 : n.plan.zuSchreiben.length;
      if (offenNoch === 0 && n.geldorte.fehlt.length === 0 && n.einstellungen.fehlt.length === 0) {
        ergebnis.gegenprobe.push("✓ Ein zweiter Lauf hätte nichts mehr zu schreiben");
      } else {
        fehler.push(`Nach dem Schreiben noch offen: ${offenNoch} Überträge, ${n.geldorte.fehlt.length} Geldorte, ${n.einstellungen.fehlt.length} Spritgeld-Einstellungen`);
      }
      if (n.hindernisse.length === 0) ergebnis.gegenprobe.push("✓ Zuordnungen, Lohn- und Spritgeldzeilen ohne Widerspruch");
      else fehler.push(...n.hindernisse);

      for (const g of ergebnis.gegenprobe) log(`  ${g}`);
      if (fehler.length > 0) {
        throw new GeldStartFehler(`Gegenprobe stimmt nicht. Alles zurückgerollt, nichts geschrieben:\n  - ${fehler.join("\n  - ")}`);
      }
      return { ergebnis, bericht: b };
    },
    // serializable: zwei Läufe dieses Skripts, die beide das Konto lesen und hineinschreiben, können nicht beide
    // festschreiben (40001). Gegen Buchungen der App (read committed) schützt das nicht: ruhige Zeit wählen.
    { isolationLevel: "serializable" },
  );
}

export function druckeErgebnis(e: Ergebnis, b: Bericht, o: StartOptionen, log: Log = console.log): void {
  const firmaName = (id: string) => b.firmen.get(id) ?? `Firma ${id}`;
  const person = (id: string) => b.personen.get(id) ?? id;
  log("\nGeschrieben:");
  for (const g of e.geldorte) log(`  Geldort ${firmaName(g.firmaId)} · „${g.name}“ · ${g.id}`);
  for (const f of e.einstellungen) log(`  Spritgeld ${firmaName(f)} · ${euro(SPRITGELD_CENTS)} · lohn_einstellungen ${f}`);
  for (const p of e.paare) {
    log(`  Übertrag ${person(p.employeeId)} · ${firmaName(p.firmaId)} · ${euro(p.saldoCents)} · Zeile ${p.hauptId}, Gegenbuchung ${p.gegenId}`);
  }
  if (o.ohneUebertrag) log("  Übertrag übersprungen (OHNE_UEBERTRAG=j).");
  if (e.geldorte.length + e.einstellungen.length + e.paare.length === 0) log("  Nichts, alles war schon da.");
}

// ─── Hauptteil ───────────────────────────────────────────────────────────────

export async function main(
  env: Umgebung = process.env,
  log: Log = console.log,
  /** Nur für Tests: läuft nach dem Festschreiben (vor dem Neulesen). */
  haken?: { nachDemCommit?: () => Promise<void> },
): Promise<void> {
  const schreib = ja(env.SCHREIBEN);
  const o = optionenAusUmgebung(env);
  log(`=== Geld-Start · Phase ${schreib ? "SCHREIBEN" : "LESEN (schreibt nichts)"} · Stichtag ${deDatum(o.stichtag)}`);
  if (schreib) schreibAdressePruefen();
  if (schreib && !o.plan) throw new GeldStartFehler(planGeaendertText(o));
  const b = await lesen(db, o);
  drucke(b, o, log);
  log(`\nPlan-Code: ${b.planCode}`);
  if (!schreib) {
    log(`\nNichts geschrieben. Zum Schreiben: ${befehl(o, "schreiben", b.planCode)}`);
    if ((b.plan.abweichungen.length > 0 || b.lohnDoppelt.length > 0) && !o.abweichungOk) {
      const grund = abbruchGrund(b.plan.abweichungen.length, b.lohnDoppelt.length);
      log(`Wegen ${grund} bricht dieser Befehl ab. Nur wenn die anderen Personen trotzdem jetzt geschrieben werden sollen: ${befehl(o, "schreiben", b.planCode, { abweichungOk: true })}`);
    }
    log(RUHIGE_ZEIT);
    return;
  }
  log("\n=== SCHREIBEN (eine Transaktion)");
  const { ergebnis: e, bericht: inTx } = await schreiben(o, log);

  // Ab hier ist festgeschrieben. Jeder Fehler muss das klar sagen, kein „ABBRUCH“, kein Rollback.
  try {
    druckeErgebnis(e, inTx, o, log);
    if (haken?.nachDemCommit) await haken.nachDemCommit();
    const n = await lesen(db, o);
    const rest = (o.ohneUebertrag ? 0 : n.plan.zuSchreiben.length) + n.geldorte.fehlt.length + n.einstellungen.fehlt.length;
    if (rest !== 0 || n.hindernisse.length > 0) {
      throw new Error(
        `Nach dem Festschreiben stimmt etwas nicht (noch offen: ${rest}, Hindernisse: ${n.hindernisse.length}).` +
          (n.hindernisse.length > 0 ? `\n  - ${n.hindernisse.join("\n  - ")}` : ""),
      );
    }
    log("  ✓ Nach dem Festschreiben neu gelesen: nichts mehr offen, keine Hindernisse");
    if (o.firmaAbweichungOk && inTx.alt.abweichend.length > 0) {
      log(`\n${FIRMA_ABWEICHUNG_TEXT} (FIRMA_ABWEICHUNG_OK=j), der Übertrag liegt bei der gespeicherten Firma:`);
      druckeFirmaAbweichung(inTx, log);
    }
    if (n.plan.abweichungen.length > 0) {
      log(
        `\nWeiterhin offen${o.abweichungOk ? " (ABWEICHUNG_OK=j)" : ""}, für diese Personen wurde nichts geschrieben:`,
      );
      druckeAbweichungen(n.plan.abweichungen, (id) => n.firmen.get(id) ?? `Firma ${id}`, (id) => n.personen.get(id) ?? id, log, true);
    }
    if (n.lohnDoppelt.length > 0) {
      log("\nWeiterhin offen (ABWEICHUNG_OK=j), Lohn doppelt erfasst, für diese Personen wurde nichts geschrieben:");
      for (const d of n.lohnDoppelt) log(`    ${lohnDoppeltText(d, (id) => n.personen.get(id) ?? id, true)}`);
    }
    log("Fertig.");
  } catch (err) {
    const grund = err instanceof Error && err.message.trim() !== "" ? err.message.trim() : "ohne Fehlertext";
    const roh = typeof err === "object" && err !== null ? (err as { code?: unknown }).code : undefined;
    const code = typeof roh === "string" && /^[A-Z0-9_]{1,32}$/.test(roh) ? ` (Code ${roh})` : "";
    throw new NachCommitFehler(`${grund}${code}`);
  }
}

function direktAufgerufen(): boolean {
  const einstieg = process.argv[1];
  if (!einstieg) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(einstieg)).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(einstieg)).href;
  }
}

// Nicht beim Import ausführen (der DB-Test lädt nur die Funktionen).
if (direktAufgerufen()) {
  main()
    .then(() => process.exit(0))
    .catch((err: unknown) => {
      console.error(`\n${fehlerText(err)}`);
      process.exit(1);
    });
}

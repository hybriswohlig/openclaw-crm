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
 * Phase SCHREIBEN nur mit SCHREIBEN=j: liest alles noch einmal in EINER
 * Transaktion, schreibt genau den gedruckten Plan und prüft danach in derselben
 * Transaktion, dass jeder Saldo je Person und Firma gleich geblieben ist.
 * Stimmt etwas nicht, wird alles zurückgerollt. Bestehende Zeilen werden nie
 * geändert oder gelöscht. Ein zweiter Lauf schreibt nichts mehr.
 *
 * Steuerung über Umgebung:
 *   SCHREIBEN=j          schreiben (sonst nur lesen)
 *   STICHTAG=JJJJ-MM-TT  Datum der Übertragszeilen (Standard heute, Berlin; nicht in der Zukunft)
 *   OHNE_UEBERTRAG=j     nur Geldorte und Spritgeld schreiben, keinen Übertrag
 *   WORKSPACE, FIRMA_KOTTKE, FIRMA_CEYLAN  andere IDs (Standard: die echten)
 *
 * Lädt bewusst KEINE .env-Dateien: DATABASE_URL kommt nur aus der Umgebung
 * (Wrapper `geld-start.sh`).
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { employeeLedger, geldorte, lohnEinstellungen } from "@/db/schema";
import { berlinDateString } from "@/lib/berlin-date";
import { zeilen } from "@/lib/db-werte";
import type { EmployeeLedgerKind } from "@/lib/employee-ledger";
import {
  betragCents,
  deDatum,
  fehlendeGeldorte,
  saldenJe,
  saldenVergleichen,
  schluessel,
  stichtagPruefen,
  uebertragPlanen,
  uebertragsZeilen,
  type UebertragPlan,
} from "@/lib/geld-uebertrag";
import type { GeldortArt } from "@/lib/geldorte";
import { centZuDezimal, centZuEuroText } from "@/lib/kosten-aufteilen";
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

/** Umgebungsvariablen (process.env oder im Test ein einfaches Objekt). */
export type Umgebung = Readonly<Record<string, string | undefined>>;

export interface StartOptionen {
  ws: string;
  kottkeId: string;
  ceylanId: string;
  /** Datum der Übertragszeilen (JJJJ-MM-TT). */
  stichtag: string;
  /** Heute in Berlin (Startdatum der Geldorte). */
  heute: string;
  ohneUebertrag: boolean;
}

export function optionenAusUmgebung(env: Umgebung = process.env, heute: string = berlinDateString()): StartOptionen {
  const st = stichtagPruefen(env.STICHTAG, heute);
  if ("fehler" in st) throw new GeldStartFehler(st.fehler);
  return {
    ws: env.WORKSPACE?.trim() || STANDARD.ws,
    kottkeId: env.FIRMA_KOTTKE?.trim() || STANDARD.kottkeId,
    ceylanId: env.FIRMA_CEYLAN?.trim() || STANDARD.ceylanId,
    stichtag: st.stichtag,
    heute,
    ohneUebertrag: (env.OHNE_UEBERTRAG ?? "").trim().toLowerCase() === "j",
  };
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
    nachStichtag: number;
  };
  plan: UebertragPlan;
  /** Widersprüche in den neuen Daten (Abschnitt 7). */
  widersprueche: string[];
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
    id: string; employee_id: string; datum: string; kind: EmployeeLedgerKind; betrag: string;
    firma_id: string | null; deal_id: string | null; quelle: string | null; storniert_von_id: string | null; beschreibung: string | null;
  }>(
    ex,
    sql`
      SELECT id, employee_id, date::text AS datum, kind::text AS kind, amount::text AS betrag,
        operating_company_id AS firma_id, deal_record_id AS deal_id, quelle, storniert_von_id, description AS beschreibung
      FROM employee_ledger WHERE workspace_id = ${o.ws}
      ORDER BY date, created_at, id
    `,
  );
  const ledger: LedgerZeile[] = roh.map((r) => ({
    id: r.id,
    employeeId: r.employee_id,
    datum: r.datum,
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

  // Altbuchungen
  const alt = ledger.filter((z) => z.quelle === null);
  const jeKind = Object.fromEntries(KINDS.map((k) => [k, 0])) as Record<EmployeeLedgerKind, number>;
  for (const z of alt) jeKind[z.kind] += 1;
  const ohneFirma = alt.filter((z) => uebertragsFirma(z, dealFirma) === null);
  const ueberAuftrag = alt.filter((z) => z.firmaId === null && z.dealId !== null && dealFirma.has(z.dealId)).length;
  const abweichend = alt
    .filter((z) => z.firmaId !== null && z.dealId !== null && dealFirma.has(z.dealId) && dealFirma.get(z.dealId) !== z.firmaId)
    .map((z) => ({ zeile: z, dealFirma: dealFirma.get(z.dealId!)! }));
  const nachStichtag = alt.filter((z) => z.datum > o.stichtag).length;
  const mehrdeutigGenutzt = [...new Set(alt.filter((z) => z.firmaId === null && z.dealId && mehrdeutig.has(z.dealId)).map((z) => z.dealId!))];
  if (mehrdeutigGenutzt.length > 0) {
    hindernisse.push(`Diese Aufträge haben mehrere Firmen, ihre Altbuchungen ohne Firma lassen sich nicht eindeutig zuordnen: ${mehrdeutigGenutzt.join(", ")}`);
  }

  // Übertrag
  const schonRoh = ledger.filter((z) => z.quelle === "uebertrag" && z.storniertVonId === null && z.firmaId !== null);
  const plan = uebertragPlanen(
    alt.map((z) => ({ employeeId: z.employeeId, firmaId: uebertragsFirma(z, dealFirma), kind: z.kind, betrag: z.betrag, quelle: null })),
    schonRoh.map((z) => ({ employeeId: z.employeeId, firmaId: z.firmaId! })),
  );

  // Gegenprobe der neuen Daten
  const widersprueche: string[] = [];
  const name = (id: string | null | undefined) => (id ? personen.get(id) ?? id : "?");
  const firmaName = (id: string | null | undefined) => (id ? firmen.get(id) ?? `Firma ${id}` : "ohne Firma");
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
    alt: { jeKind, gesamt: alt.length, ohneFirma, ueberAuftrag, abweichend, nachStichtag },
    plan,
    widersprueche,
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
    log(`  Hinweis: ${b.alt.abweichend.length} Altbuchungen haben eine gespeicherte Firma, die nicht mehr die Firma ihres Auftrags ist.`);
    log("    Der Übertrag nimmt die gespeicherte Firma. Das Mitarbeiterkonto zeigt diese Zeilen bei der Firma des Auftrags.");
    for (const a of b.alt.abweichend.slice(0, LISTE_MAX)) {
      const z = a.zeile;
      log(`    ${person(z.employeeId)} · ${deDatum(z.datum)} · ${kindText(z.kind)} · ${euro(betragCents(z.betrag))} · gespeichert ${firmaName(z.firmaId!)}, Auftrag ${firmaName(a.dealFirma)}`);
    }
    if (b.alt.abweichend.length > LISTE_MAX) log(`    … und ${b.alt.abweichend.length - LISTE_MAX} weitere`);
  }
  if (b.alt.nachStichtag > 0) {
    log(`  Hinweis: ${b.alt.nachStichtag} Altbuchungen liegen nach dem Stichtag ${deDatum(o.stichtag)}; sie zählen trotzdem zum Altsaldo.`);
  }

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
  if (b.plan.ohneFirma.length > 0) {
    log("  Ohne Firma (wird NICHT geschrieben):");
    for (const p of [...b.plan.ohneFirma].sort((a, c) => person(a.employeeId).localeCompare(person(c.employeeId), "de"))) {
      log(`    ${person(p.employeeId)}: Saldo ${euro(p.saldoCents)} aus ${p.anzahl} Buchungen`);
    }
    log("  Diese Buchungen haben keine Firma. Bitte zuerst zuordnen, sonst bleiben sie außerhalb der neuen Abrechnung.");
  }

  log("\n7. Gegenprobe der neuen Daten (Zuordnungen, Lohn- und Spritgeldzeilen)");
  if (b.widersprueche.length === 0) log("  ✓ Keine Widersprüche.");
  for (const w of b.widersprueche) log(`  ✗ ${w}`);
  const sonstige = b.hindernisse.filter((h) => !b.widersprueche.includes(h));
  for (const h of sonstige) log(`  ✗ ${h}`);
  if (b.hindernisse.length > 0) log("  Mit diesen Punkten schreibt das Skript nichts.");
}

// ─── Schreiben ───────────────────────────────────────────────────────────────

export interface Ergebnis {
  geldorte: { id: string; firmaId: string; name: string }[];
  einstellungen: string[];
  paare: { employeeId: string; firmaId: string; saldoCents: number; gegenId: string; hauptId: string }[];
  gegenprobe: string[];
}

function fingerabdruck(b: Bericht, o: StartOptionen): string {
  return JSON.stringify({
    orte: b.geldorte.fehlt.map((f) => `${f.firmaId}|${f.name}`),
    einst: b.einstellungen.fehlt,
    plan: o.ohneUebertrag ? [] : b.plan.zuSchreiben.map((p) => `${p.employeeId}|${p.firmaId}|${p.saldoCents}`),
  });
}

/**
 * Schreibt den Plan in EINER Transaktion (repeatable read, Sperre je
 * Workspace). `vorab` ist der gedruckte Bericht: weicht der in der Transaktion
 * neu gelesene Plan davon ab, wird nichts geschrieben. Nach dem Schreiben prüft
 * die Gegenprobe in derselben Transaktion; stimmt sie nicht, wird alles zurückgerollt.
 */
export async function schreiben(
  o: StartOptionen,
  vorab: Bericht,
  log: Log = console.log,
  /** Nur für Tests: läuft nach dem Schreiben und vor der Gegenprobe in derselben Transaktion. */
  haken?: { nachDemSchreiben?: (tx: DbExecutor) => Promise<void> },
): Promise<Ergebnis> {
  if (vorab.hindernisse.length > 0) {
    throw new GeldStartFehler(`Nichts geschrieben. Erst diese Punkte klären:\n  - ${vorab.hindernisse.join("\n  - ")}`);
  }
  return db.transaction(
    async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`geld-start:${o.ws}`}, 0))`);
      const b = await lesen(tx, o);
      if (b.hindernisse.length > 0) {
        throw new GeldStartFehler(`Nichts geschrieben. Erst diese Punkte klären:\n  - ${b.hindernisse.join("\n  - ")}`);
      }
      if (fingerabdruck(b, o) !== fingerabdruck(vorab, o)) {
        throw new GeldStartFehler("Die Daten haben sich seit der Lesephase geändert. Nichts geschrieben. Bitte das Skript noch einmal starten.");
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
      return ergebnis;
    },
    { isolationLevel: "repeatable read" },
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

export async function main(env: Umgebung = process.env, log: Log = console.log): Promise<void> {
  const schreib = (env.SCHREIBEN ?? "").trim().toLowerCase() === "j";
  const o = optionenAusUmgebung(env);
  log(`=== Geld-Start · Phase ${schreib ? "SCHREIBEN" : "LESEN (schreibt nichts)"} · Stichtag ${deDatum(o.stichtag)}`);
  const b = await lesen(db, o);
  drucke(b, o, log);
  if (!schreib) {
    // Gleiche Optionen wie in dieser Lesephase, damit genau der gedruckte Plan geschrieben wird.
    const mit = [
      env.STICHTAG?.trim() ? `STICHTAG=${o.stichtag}` : null,
      o.ohneUebertrag ? "OHNE_UEBERTRAG=j" : null,
      env.WORKSPACE?.trim() ? `WORKSPACE=${o.ws}` : null,
      env.FIRMA_KOTTKE?.trim() ? `FIRMA_KOTTKE=${o.kottkeId}` : null,
      env.FIRMA_CEYLAN?.trim() ? `FIRMA_CEYLAN=${o.ceylanId}` : null,
    ].filter(Boolean);
    const aufruf = env.GELD_START_AUFRUF?.trim() || "bash geld-start.sh";
    log(`\nNichts geschrieben. Zum Schreiben: SCHREIBEN=j ${[...mit, aufruf].join(" ")}`);
    return;
  }
  log("\n=== SCHREIBEN (eine Transaktion)");
  const e = await schreiben(o, b, log);
  druckeErgebnis(e, b, o, log);

  // Nach dem Festschreiben noch einmal von außen lesen.
  const n = await lesen(db, o);
  const rest = (o.ohneUebertrag ? 0 : n.plan.zuSchreiben.length) + n.geldorte.fehlt.length + n.einstellungen.fehlt.length;
  if (rest !== 0) throw new GeldStartFehler(`Nach dem Festschreiben ist noch etwas offen (${rest}). Bitte Claude Bescheid sagen.`);
  log("  ✓ Nach dem Festschreiben neu gelesen: nichts mehr offen");
  log("Fertig.");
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
    .catch((err) => {
      if (err instanceof GeldStartFehler) console.error(`\nABBRUCH: ${err.message}`);
      else console.error("\nABBRUCH: unerwarteter Fehler, nichts weiter geschrieben.\n", err);
      process.exit(1);
    });
}

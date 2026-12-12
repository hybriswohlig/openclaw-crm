/**
 * Sixt-Zeilen zusammenführen (Lohn P1b, Entwurf 8): die sieben
 * Auftragsausgaben K-A-2026-0057 bis 0063 (zusammen 890 €) werden EINE
 * Ausgabe mit sieben Anteilen. Planung rein in `src/lib/sixt-zusammenfuehren.ts`.
 *
 * Phase LESEN (Standard): liest nur und druckt die alten Zeilen, den Plan,
 * die Kosten je Auftrag vorher und den Plan-Code samt fertigem Befehl zum
 * Schreiben.
 *
 * Phase SCHREIBEN nur mit SCHREIBEN=j und PLAN=<Code aus der Lesephase>:
 * Sitzungssperre auf einer eigenen Verbindung (läuft das Skript schon, sofort
 * Abbruch), dann EINE Transaktion (serializable): alles neu lesen, Plan-Code
 * vergleichen, jede alte Zeile per Gegenbuchung stornieren
 * (`ausgabeStornieren`), die neue Ausgabe mit Anteilen buchen
 * (`ausgabeBuchen`), Gegenprobe in derselben Transaktion: Kosten je Auftrag
 * und Bestand des Geldorts unverändert, Anteile gehen auf, alle alten Zeilen
 * storniert. Stimmt etwas nicht, wird alles zurückgerollt. Nichts wird
 * gelöscht oder überschrieben.
 *
 * Steuerung über Umgebung:
 *   SCHREIBEN=j               schreiben (sonst nur lesen)
 *   PLAN=<Code>               Plan-Code aus der Lesephase (Pflicht beim Schreiben)
 *   ZAHLENDE_FIRMA=<firmaId>  nur, wenn unklar ist, wer Sixt bezahlt hat (geht in den Plan ein)
 *   WORKSPACE=<id>            anderer Workspace (Standard: der echte)
 *   BELEGE=<a,b,…>            andere Belegnummern (nur für Tests)
 *   SUMME_CENTS=<n>           andere Summe in Cent (nur für Tests)
 *   SIXT_SKRIPT               absoluter Pfad des Wrappers (setzt der Wrapper selbst)
 *
 * Lädt bewusst KEINE .env-Dateien: DATABASE_URL kommt nur aus der Umgebung
 * (Wrapper `sixt-zusammenfuehren.sh`).
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { sql } from "drizzle-orm";
import type postgres from "postgres";
import { db } from "@/db";
import { zeilen } from "@/lib/db-werte";
import { istGepoolt } from "@/lib/geld-uebertrag";
import { centZuEuroText } from "@/lib/kosten-aufteilen";
import {
  SIXT_BELEGE,
  SIXT_STORNO_GRUND,
  SIXT_SUMME_CENTS,
  alteBelegeText,
  sixtPlanCode,
  sixtPlanen,
  type SixtAltZeile,
  type SixtErgebnis,
  type SixtPlan,
} from "@/lib/sixt-zusammenfuehren";
import { ausgabeBuchen, ausgabeStornieren, gegenprobeAufteilung } from "@/services/ausgabe";
import type { DbExecutor } from "@/services/einsatz-personen";
import { geldortBestandCents } from "@/services/geld-bewegungen";

export const STANDARD_WS = "fb25b83b-5876-4f92-a190-02e921c5a0af";

export class SixtFehler extends Error {}
export class NachCommitFehler extends Error {}

export const LAEUFT_SCHON = "Das Skript läuft gerade schon (anderes Fenster?). Nichts geschrieben.";
export const DAZWISCHEN = "Ein anderer Lauf des Skripts kam dazwischen. Nichts geschrieben. Bitte noch einmal lesen und dann schreiben.";
export const NUR_GEPOOLT =
  "Zum Schreiben braucht das Skript die direkte Datenbank-Adresse (nicht die gepoolte). Nichts geschrieben. Bitte Claude Bescheid sagen.";
export const FESTGESCHRIEBEN =
  "ACHTUNG: Die Daten oben SIND festgeschrieben (nicht zurückgerollt). Bitte nicht noch einmal starten und Claude Bescheid sagen.";

type Log = (zeile: string) => void;
export type Umgebung = Readonly<Record<string, string | undefined>>;

export interface SixtOptionen {
  ws: string;
  belege: string[];
  summeCents: number;
  zahlendeFirmaId: string | null;
  plan: string | null;
  wrapper: string;
}

const ja = (v: string | undefined) => (v ?? "").trim().toLowerCase() === "j";

export function optionenAusUmgebung(env: Umgebung = process.env): SixtOptionen {
  const belege = (env.BELEGE ?? "").split(",").map((b) => b.trim()).filter(Boolean);
  const summe = env.SUMME_CENTS?.trim() ? Number(env.SUMME_CENTS) : SIXT_SUMME_CENTS;
  if (!Number.isInteger(summe) || summe <= 0) throw new SixtFehler("SUMME_CENTS muss eine ganze Zahl über 0 sein.");
  const wrapper = env.SIXT_SKRIPT?.trim();
  return {
    ws: env.WORKSPACE?.trim() || STANDARD_WS,
    belege: belege.length > 0 ? belege : [...SIXT_BELEGE],
    summeCents: summe,
    zahlendeFirmaId: env.ZAHLENDE_FIRMA?.trim() || null,
    plan: env.PLAN?.trim().toLowerCase() || null,
    wrapper: wrapper && path.isAbsolute(wrapper) ? wrapper : path.join(path.dirname(fileURLToPath(import.meta.url)), "sixt-zusammenfuehren.sh"),
  };
}

function shellWort(w: string): string {
  return /^[A-Za-z0-9_./:=@%+,-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`;
}

/** Vollständiger Befehl für den Wrapper, ohne Platzhalter. */
export function befehl(o: SixtOptionen, art: "lesen" | "schreiben", plan?: string): string {
  const teile = [
    art === "schreiben" ? `SCHREIBEN=j` : null,
    art === "schreiben" ? `PLAN=${shellWort(plan ?? "")}` : null,
    o.zahlendeFirmaId ? `ZAHLENDE_FIRMA=${shellWort(o.zahlendeFirmaId)}` : null,
    o.ws !== STANDARD_WS ? `WORKSPACE=${shellWort(o.ws)}` : null,
    o.belege.join(",") !== SIXT_BELEGE.join(",") ? `BELEGE=${shellWort(o.belege.join(","))}` : null,
    o.summeCents !== SIXT_SUMME_CENTS ? `SUMME_CENTS=${o.summeCents}` : null,
  ].filter((x): x is string => !!x);
  return [...teile, "bash", shellWort(o.wrapper)].join(" ");
}

export function fehlerText(err: unknown): string {
  if (err instanceof NachCommitFehler) return `${FESTGESCHRIEBEN}\nGrund: ${err.message}`;
  if (err instanceof SixtFehler) return `ABBRUCH: ${err.message}`;
  const e = (typeof err === "object" && err !== null ? err : {}) as { message?: unknown; code?: unknown };
  const text = typeof e.message === "string" && e.message.trim() !== "" ? e.message.trim() : "ohne Fehlertext";
  const code = typeof e.code === "string" && /^[A-Z0-9_]{1,32}$/.test(e.code) ? ` (Code ${e.code})` : "";
  return `ABBRUCH: unerwarteter Fehler, nichts weiter geschrieben. ${text}${code}`;
}

// ─── Lesen ───────────────────────────────────────────────────────────────────

export interface SixtBericht {
  wsName: string | null;
  alt: SixtAltZeile[];
  dealNamen: Map<string, string>;
  ergebnis: SixtErgebnis;
  planCode: string | null;
  /** Kosten je Auftrag der beteiligten Aufträge in Cent (direkt plus Anteile). */
  kostenJeAuftrag: Map<string, number>;
  /** Bestand des Geldorts der Zeilen (null: kein Geldort). */
  bestandCents: number | null;
}

async function lies<T>(ex: DbExecutor, q: ReturnType<typeof sql>): Promise<T[]> {
  return zeilen<T>(await ex.execute(q));
}

function idListe(ids: readonly string[]) {
  return sql`ARRAY[${sql.join(ids.length ? ids.map((id) => sql`${id}`) : [sql`'-'`], sql`, `)}]::text[]`;
}

/** Kosten je Auftrag (direkte Ausgaben plus Anteile) in der Transaktion `ex`. */
export async function kostenJeAuftrag(ex: DbExecutor, ws: string, dealIds: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>(dealIds.map((d) => [d, 0]));
  const rows = await lies<{ deal_id: string; summe: string }>(
    ex,
    sql`
      select x.deal_id, sum(x.cents)::bigint::text as summe from (
        select e.deal_record_id as deal_id, round(e.amount * 100)::bigint as cents
          from expenses e where e.workspace_id = ${ws} and e.deal_record_id = any(${idListe(dealIds)})
        union all
        select a.deal_record_id, a.betrag_cents::bigint
          from expense_allocations a where a.workspace_id = ${ws} and a.deal_record_id = any(${idListe(dealIds)})
      ) x group by x.deal_id`,
  );
  for (const r of rows) out.set(r.deal_id, Number(r.summe));
  return out;
}

export async function lesen(ex: DbExecutor, o: SixtOptionen): Promise<SixtBericht> {
  const [w] = await lies<{ name: string }>(ex, sql`select name from workspaces where id = ${o.ws}`);
  if (!w) throw new SixtFehler(`Workspace ${o.ws} gibt es nicht.`);
  const roh = await lies<{
    id: string;
    beleg: string;
    deal_id: string | null;
    betrag: string;
    datum: string;
    firma_id: string | null;
    zahlende_firma_id: string | null;
    geldort_id: string | null;
    kategorie: string;
    steuer: string;
    beschreibung: string | null;
    empfaenger: string | null;
    storniert: boolean;
    ist_storno: boolean;
    anteile: number;
    privat: boolean;
  }>(
    ex,
    sql`
      select e.id, e.receipt_number as beleg, e.deal_record_id as deal_id, e.amount::text as betrag, e.date::text as datum,
        e.operating_company_id as firma_id, e.paying_operating_company_id as zahlende_firma_id, e.geldort_id,
        e.category::text as kategorie, e.tax_treatment as steuer, e.description as beschreibung, e.recipient as empfaenger,
        exists (select 1 from expenses s where s.storno_von_expense_id = e.id) as storniert,
        (e.storno_von_expense_id is not null) as ist_storno,
        (select count(*)::int from expense_allocations a where a.expense_id = e.id) as anteile,
        (e.bezahlt_von_employee_id is not null) as privat
      from expenses e
      where e.workspace_id = ${o.ws} and e.receipt_number = any(${idListe(o.belege)})
      order by e.receipt_number, e.created_at`,
  );
  const alt: SixtAltZeile[] = roh.map((r) => ({
    id: r.id,
    beleg: r.beleg,
    dealId: r.deal_id,
    betragCents: Math.round(Number(r.betrag) * 100),
    datum: r.datum,
    firmaId: r.firma_id,
    zahlendeFirmaId: r.zahlende_firma_id,
    geldortId: r.geldort_id,
    kategorie: r.kategorie,
    steuer: r.steuer,
    beschreibung: r.beschreibung,
    empfaenger: r.empfaenger,
    storniert: !!r.storniert,
    istStorno: !!r.ist_storno,
    anteile: Number(r.anteile),
    privat: !!r.privat,
  }));
  const [vorhanden] = await lies<{ id: string }>(
    ex,
    sql`select e.id from expenses e where e.workspace_id = ${o.ws} and e.storno_von_expense_id is null
          and e.description like ${`%${alteBelegeText(o.belege)}%`}
          and exists (select 1 from expense_allocations a where a.expense_id = e.id)
        order by e.created_at limit 1`,
  );
  const ergebnis = sixtPlanen(alt, { belege: o.belege, summeCents: o.summeCents, zahlendeFirmaId: o.zahlendeFirmaId, vorhandeneNeuId: vorhanden?.id ?? null });
  const dealIds = [...new Set(alt.map((z) => z.dealId).filter((x): x is string => !!x))];
  const namen = await lies<{ id: string; name: string | null }>(
    ex,
    sql`select v.record_id as id, v.text_value as name from record_values v
          join attributes a on a.id = v.attribute_id and a.slug = 'name'
          join objects ob on ob.id = a.object_id and ob.slug = 'deals' and ob.workspace_id = ${o.ws}
        where v.record_id = any(${idListe(dealIds)})`,
  );
  const ort = ergebnis.art === "plan" ? ergebnis.plan.neu.geldortId : (alt[0]?.geldortId ?? null);
  return {
    wsName: w.name,
    alt,
    dealNamen: new Map(namen.map((n) => [n.id, n.name?.trim() || n.id])),
    ergebnis,
    planCode: ergebnis.art === "plan" ? sixtPlanCode(o.ws, ergebnis.plan) : null,
    kostenJeAuftrag: await kostenJeAuftrag(ex, o.ws, dealIds),
    bestandCents: ort ? await geldortBestandCents(ex, o.ws, ort) : null,
  };
}

export function drucke(b: SixtBericht, o: SixtOptionen, log: Log = console.log): void {
  const euro = centZuEuroText;
  const name = (id: string | null) => (id ? b.dealNamen.get(id) ?? id : "ohne Auftrag");
  log(`Workspace: ${b.wsName} (${o.ws})`);
  log(`\n1. Alte Zeilen (${b.alt.length} von ${o.belege.length} gefunden)`);
  for (const z of b.alt) {
    const marken = [z.storniert ? "storniert" : null, z.istStorno ? "Storno" : null, z.anteile ? `${z.anteile} Anteile` : null].filter(Boolean).join(", ");
    log(`  ${z.beleg}  ${euro(z.betragCents).padStart(12)}  ${z.datum}  ${name(z.dealId)}${marken ? `  [${marken}]` : ""}`);
  }
  log(`  Summe: ${euro(b.alt.reduce((s, z) => s + z.betragCents, 0))} (soll ${euro(o.summeCents)})`);
  log("\n2. Kosten je Auftrag vorher (direkt plus Anteile)");
  for (const [d, c] of b.kostenJeAuftrag) log(`  ${name(d)}: ${euro(c)}`);
  if (b.bestandCents !== null) log(`  Bestand des Geldorts: ${euro(b.bestandCents)}`);
  log("\n3. Plan");
  const e = b.ergebnis;
  if (e.art === "erledigt") {
    log(`  Schon erledigt: zusammengeführte Ausgabe ${e.neuId}, alle alten Zeilen storniert. Nichts zu tun.`);
    return;
  }
  if (e.art === "hindernis") {
    log("  Nichts möglich, erst klären:");
    for (const h of e.hindernisse) log(`    - ${h}`);
    return;
  }
  for (const s of e.plan.storno) log(`  Storno ${s.beleg} (${euro(s.betragCents)}, ${name(s.dealId)}) als Gegenbuchung`);
  log(`  Neue Ausgabe ${euro(e.plan.neu.betragCents)} am ${e.plan.neu.datum}, Firma ${e.plan.neu.firmaId}, Geldort ${e.plan.neu.geldortId ?? "unbekannt"}`);
  log(`    „${e.plan.neu.beschreibung}“`);
  for (const a of e.plan.neu.anteile) log(`    Anteil ${name(a.dealId)}: ${euro(a.betragCents)}`);
  for (const h of e.hinweise) log(`  Hinweis: ${h}`);
  log("  Kosten je Auftrag und Bestand bleiben gleich (Storno minus, Anteil plus).");
}

// ─── Schreiben ───────────────────────────────────────────────────────────────

export function schreibAdressePruefen(url: string | undefined = process.env.DATABASE_URL): void {
  if (istGepoolt(url)) throw new SixtFehler(NUR_GEPOOLT);
}

function rohClient(): postgres.Sql {
  const c = (db as unknown as { _?: { session?: { client?: unknown } } })._?.session?.client as postgres.Sql | undefined;
  if (typeof c !== "function" || typeof c.reserve !== "function") throw new SixtFehler("Datenbank-Verbindung ohne reserve(), Sperre nicht möglich. Nichts geschrieben.");
  return c;
}

export interface SixtGeschrieben {
  neuId: string;
  belegnummer: string | null;
  stornoIds: string[];
  gegenprobe: string[];
}

export async function schreiben(o: SixtOptionen, log: Log = console.log): Promise<SixtGeschrieben> {
  schreibAdressePruefen();
  if (!o.plan) throw new SixtFehler(`PLAN fehlt. Bitte zuerst lesen: ${befehl(o, "lesen")}`);
  const sperre = `sixt-zusammenfuehren:${o.ws}`;
  const verbindung = await rohClient().reserve();
  try {
    const [r] = await verbindung<{ ok: boolean }[]>`SELECT pg_try_advisory_lock(hashtextextended(${sperre}, 0)) AS ok`;
    if (!r?.ok) throw new SixtFehler(LAEUFT_SCHON);
    try {
      return await db.transaction((tx) => schreibenInTx(tx, o, log), { isolationLevel: "serializable" });
    } catch (err) {
      if (typeof err === "object" && err !== null && (err as { code?: unknown }).code === "40001") throw new SixtFehler(DAZWISCHEN);
      throw err;
    } finally {
      try {
        await verbindung`SELECT pg_advisory_unlock(hashtextextended(${sperre}, 0))`;
      } catch {
        /* Sperre endet mit der Verbindung */
      }
    }
  } finally {
    verbindung.release();
  }
}

async function schreibenInTx(tx: DbExecutor, o: SixtOptionen, log: Log): Promise<SixtGeschrieben> {
  const b = await lesen(tx, o);
  const e = b.ergebnis;
  if (e.art === "erledigt") throw new SixtFehler(`Schon erledigt (Ausgabe ${e.neuId}). Nichts geschrieben.`);
  if (e.art === "hindernis") throw new SixtFehler(`Nichts geschrieben. Erst klären:\n  - ${e.hindernisse.join("\n  - ")}`);
  if (b.planCode !== o.plan) throw new SixtFehler(`Der Plan hat sich seit der Lesephase geändert. Nichts geschrieben. Bitte zuerst noch einmal lesen: ${befehl(o, "lesen")}`);
  const plan: SixtPlan = e.plan;

  const stornoIds: string[] = [];
  for (const s of plan.storno) {
    const r = await ausgabeStornieren(o.ws, s.id, null, { grund: SIXT_STORNO_GRUND }, tx);
    stornoIds.push(r.id);
  }
  const neu = await ausgabeBuchen(
    o.ws,
    {
      betragCents: plan.neu.betragCents,
      kategorie: plan.neu.kategorie,
      datum: plan.neu.datum,
      geldortId: plan.neu.geldortId,
      firmaId: plan.neu.firmaId,
      dealId: null,
      anteile: plan.neu.anteile,
      beschreibung: plan.neu.beschreibung,
      empfaenger: plan.neu.empfaenger,
      steuer: plan.neu.steuer as "voll" | "teilweise" | "nicht",
    },
    null,
    tx,
  );

  // Gegenprobe in derselben Transaktion.
  const fehler: string[] = [];
  const gegenprobe: string[] = [];
  const nachher = await kostenJeAuftrag(tx, o.ws, [...b.kostenJeAuftrag.keys()]);
  const diff = [...b.kostenJeAuftrag].filter(([d, c]) => nachher.get(d) !== c);
  if (diff.length === 0) gegenprobe.push(`✓ Kosten je Auftrag unverändert (${b.kostenJeAuftrag.size} Aufträge)`);
  else for (const [d, c] of diff) fehler.push(`Kosten ${b.dealNamen.get(d) ?? d}: vorher ${centZuEuroText(c)}, nachher ${centZuEuroText(nachher.get(d) ?? 0)}`);
  if (plan.neu.geldortId) {
    const bestand = await geldortBestandCents(tx, o.ws, plan.neu.geldortId);
    if (bestand === b.bestandCents) gegenprobe.push("✓ Bestand des Geldorts unverändert");
    else fehler.push(`Bestand des Geldorts: vorher ${b.bestandCents}, nachher ${bestand}`);
  }
  const kaputt = (await gegenprobeAufteilung(o.ws, tx)).filter((g) => g.expenseId === neu.id || stornoIds.includes(g.expenseId));
  if (kaputt.length === 0) gegenprobe.push("✓ Anteile der neuen Ausgabe ergeben genau den Betrag");
  else fehler.push(`Aufteilung geht nicht auf: ${JSON.stringify(kaputt)}`);
  const n = await lesen(tx, o);
  if (n.ergebnis.art === "erledigt" && n.ergebnis.neuId === neu.id) gegenprobe.push(`✓ Alle ${plan.storno.length} alten Zeilen storniert, ein zweiter Lauf hätte nichts zu tun`);
  else fehler.push(`Nach dem Schreiben nicht erledigt (${n.ergebnis.art}).`);

  for (const g of gegenprobe) log(`  ${g}`);
  if (fehler.length > 0) throw new SixtFehler(`Gegenprobe stimmt nicht. Alles zurückgerollt, nichts geschrieben:\n  - ${fehler.join("\n  - ")}`);
  return { neuId: neu.id, belegnummer: neu.belegnummer, stornoIds, gegenprobe };
}

// ─── Hauptteil ───────────────────────────────────────────────────────────────

export async function main(env: Umgebung = process.env, log: Log = console.log): Promise<void> {
  const schreib = ja(env.SCHREIBEN);
  const o = optionenAusUmgebung(env);
  log(`=== Sixt zusammenführen · Phase ${schreib ? "SCHREIBEN" : "LESEN (schreibt nichts)"}`);
  if (schreib) schreibAdressePruefen();
  const b = await lesen(db, o);
  drucke(b, o, log);
  if (b.ergebnis.art !== "plan") {
    if (schreib && b.ergebnis.art === "hindernis") throw new SixtFehler("Nichts geschrieben, siehe Abschnitt 3.");
    return;
  }
  log(`\nPlan-Code: ${b.planCode}`);
  if (!schreib) {
    log(`\nNichts geschrieben. Zum Schreiben: ${befehl(o, "schreiben", b.planCode!)}`);
    return;
  }
  log("\n=== SCHREIBEN (eine Transaktion)");
  const g = await schreiben(o, log);
  try {
    log(`\nGeschrieben: neue Ausgabe ${g.neuId}${g.belegnummer ? ` (Beleg ${g.belegnummer})` : ""}, ${g.stornoIds.length} Gegenbuchungen.`);
    const n = await lesen(db, o);
    if (n.ergebnis.art !== "erledigt") throw new Error("Nach dem Festschreiben neu gelesen: nicht erledigt.");
    log("  ✓ Nach dem Festschreiben neu gelesen: erledigt");
    log("Fertig.");
  } catch (err) {
    throw new NachCommitFehler(err instanceof Error ? err.message : "ohne Fehlertext");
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

if (direktAufgerufen()) {
  main()
    .then(() => process.exit(0))
    .catch((err: unknown) => {
      console.error(`\n${fehlerText(err)}`);
      process.exit(1);
    });
}

import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ToolAntwortFehler } from "./tool-antwort-fehler";

/**
 * P4: Claude-Werkzeuge crm_firmenverrechnung, crm_abos_faellig und
 * crm_abo_buchen gegen eine Wegwerf-Datenbank mit Migration 0076. Die Vorschau
 * von crm_abo_buchen ändert keine Zeile in keiner Tabelle (Abdruck aller
 * Tabellen, gefiltert auf die Zeilen dieses Tests). Nur mit EINSATZ_TEST_DATABASE_URL.
 */
const url = process.env.EINSATZ_TEST_DATABASE_URL;

const h = vi.hoisted(() => ({ client: null as null | { end: (o?: { timeout?: number }) => Promise<void> } }));

vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const pg = (await import("postgres")).default;
  const schema = await import("@/db/schema");
  const client = pg(process.env.EINSATZ_TEST_DATABASE_URL ?? "postgres://ungenutzt@127.0.0.1:1/x", { max: 4, onnotice: () => {} });
  h.client = client;
  return { db: drizzle(client, { schema }) };
});
vi.mock("@/services/wartet", () => ({ aktualisiereWartet: async () => {}, aktualisiereWartetNachBesuch: async () => {}, setzeStufeBetreten: async () => {} }));
vi.mock("@/services/activity-events", () => ({ emitEvent: async () => {} }));

async function fehlerVon(p: Promise<unknown>): Promise<Record<string, any>> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ToolAntwortFehler) return err.antwort as Record<string, any>;
    throw err;
  }
  throw new Error("kein Fehler");
}

describe.skipIf(!url)("Geld-Werkzeuge P4: Firmenverrechnung und Abos", { timeout: 60_000 }, () => {
  let sql: postgres.Sql;
  let w: typeof import("./geld-werkzeuge");
  const ws = randomUUID();
  const ohneStart = randomUUID();
  const ctx = { workspaceId: ws, userId: "", workspaceRole: "admin" as const };
  const [ocObj, ocName, dealObj, aName, aFirma] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [firmaK, firmaC] = [randomUUID(), randomUUID()];
  const dealC = randomUUID();
  const [privat, kasseK, bankC] = [randomUUID(), randomUUID(), randomUUID()];
  const [aboSoft, aboVers, aboTel] = [randomUUID(), randomUUID(), randomUUID()];
  const heute = new Intl.DateTimeFormat("sv-SE", { timeZone: "Europe/Berlin" }).format(new Date());
  const monat = heute.slice(0, 7);
  // Fällig heute (die Lohnabrechnung startet in diesem Test heute; frühere Fälligkeiten wären nie offen).
  const tagHeute = Number(heute.slice(8, 10));
  const eigeneIds = [ws, firmaK, firmaC, dealC, privat, kasseK, bankC, aboSoft, aboVers];

  async function abdruck(): Promise<Record<string, string>> {
    const tabellen = await sql<{ t: string }[]>`
      select table_name as t from information_schema.tables where table_schema = 'public' and table_type = 'BASE TABLE' order by 1`;
    const muster = eigeneIds.map((i) => `%${i}%`);
    const out: Record<string, string> = {};
    for (const { t } of tabellen) {
      const [r] = await sql`
        select count(*)::int as n, coalesce(md5(string_agg(x::text, '|' order by x::text)), '') as h
          from ${sql(t)} x where x::text like any(${muster}::text[])`;
      out[t] = `${r.n}:${r.h}`;
    }
    return out;
  }

  const aufruf = async (name: Parameters<typeof w.geldWerkzeug>[1], args: Record<string, unknown>) => (await w.geldWerkzeug(ctx, name, args)) as Record<string, any>;

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'P4-Test', ${`t-${ws}`}), (${ohneStart}, 'Ohne Start', ${`t-${ohneStart}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen'), (${dealObj}, ${ws}, 'deals', 'Deal', 'Deals')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${ocName}, ${ocObj}, 'name', 'Name', 'text'), (${aName}, ${dealObj}, 'name', 'Name', 'text'), (${aFirma}, ${dealObj}, 'operating_company', 'Firma', 'record_reference')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${ocObj}), (${firmaC}, ${ocObj}), (${dealC}, ${dealObj})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value, referenced_record_id) values
      (${randomUUID()}, ${firmaK}, ${ocName}, 'Kottke-Umzüge', null), (${randomUUID()}, ${firmaC}, ${ocName}, 'Ceylan Operations', null),
      (${randomUUID()}, ${dealC}, ${aName}, 'Umzug Yilmaz', null), (${randomUUID()}, ${dealC}, ${aFirma}, null, ${firmaC})`;
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, start_datum) values
      (${privat}, ${ws}, ${firmaK}, 'inhaber', 'Dario privat', '2026-01-01'),
      (${kasseK}, ${ws}, ${firmaK}, 'bar', 'Barkasse Kottke', '2026-01-01'),
      (${bankC}, ${ws}, ${firmaC}, 'bank', 'Bank Ceylan', '2026-01-01')`;
    // Kundengeld eines Ceylan-Auftrags in der Kottke-Kasse: Kottke schuldet Ceylan 120 €.
    await sql`insert into payments (id, workspace_id, deal_record_id, operating_company_id, date, amount, payer, geldort_id) values
      (${randomUUID()}, ${ws}, ${dealC}, ${firmaC}, ${heute}, '120.00', 'Familie Yilmaz', ${kasseK})`;
    await sql`insert into ausgabe_vorlagen (id, workspace_id, name, betrag_cents, kategorie, geldort_id, operating_company_id, rhythmus, tag) values
      (${aboSoft}, ${ws}, 'Software', 4900, 'office', ${privat}, ${firmaK}, 'monatlich', ${tagHeute})`;
    await sql`insert into ausgabe_vorlagen (id, workspace_id, name, betrag_cents, kategorie, geldort_id, operating_company_id, rhythmus, tag, monat, aktiv) values
      (${aboVers}, ${ws}, 'Versicherung', 30000, 'insurance', ${bankC}, ${firmaC}, 'jaehrlich', 1, 1, false)`;
    w = await import("./geld-werkzeuge");
  });

  afterAll(async () => {
    if (sql) {
      await sql`update expenses set storno_von_expense_id = null where workspace_id = ${ws}`;
      await sql`delete from expenses where workspace_id = ${ws}`;
      await sql`delete from payments where workspace_id = ${ws}`;
      await sql`delete from ausgabe_vorlagen_uebersprungen where workspace_id = ${ws}`;
      await sql`delete from ausgabe_vorlagen where workspace_id = ${ws}`;
      await sql`delete from beleg_number_counters where workspace_id = ${ws}`;
      await sql`delete from geldorte where workspace_id = ${ws}`;
      await sql`delete from record_values where record_id in ${sql([firmaK, firmaC, dealC])}`;
      await sql`delete from records where id in ${sql([firmaK, firmaC, dealC])}`;
      await sql`delete from workspaces where id in ${sql([ws, ohneStart])}`;
      await sql.end({ timeout: 5 });
    }
    await h.client?.end({ timeout: 5 });
  });

  it("crm_firmenverrechnung: Stand als Satz mit vollen Namen, Posten mit Richtung und Auftrag", async () => {
    const r = await aufruf("crm_firmenverrechnung", {});
    expect(r.eingerichtet).toBe(true);
    expect(r.stand).toEqual([
      expect.objectContaining({ satz: "Kottke-Umzüge schuldet Ceylan Operations 120 €", betragCents: 12000, schuldner: { id: firmaK, name: "Kottke-Umzüge" } }),
    ]);
    expect(r.posten).toEqual([expect.objectContaining({ art: "einnahme", auftrag: { id: dealC, name: "Umzug Yilmaz" }, geldort: expect.objectContaining({ name: "Barkasse Kottke" }) })]);
    expect((await fehlerVon(aufruf("crm_firmenverrechnung", { von: "2026-12-31", bis: "2026-12-01" }))).message).toBe("„von“ liegt nach „bis“.");
  });

  it("crm_geld_uebersicht nennt Stand und Schuld je Inhaber-Geldort", async () => {
    const r = await aufruf("crm_geld_uebersicht", {});
    expect(r.firmenverrechnung).toEqual([expect.objectContaining({ satz: "Kottke-Umzüge schuldet Ceylan Operations 120 €" })]);
    expect(r.inhaberSchulden).toEqual([]);
  });

  it("crm_abos_faellig: nur eingeschaltete, mit alle: true auch die Vorlagen", async () => {
    const r = await aufruf("crm_abos_faellig", {});
    expect(r.faellig.map((f: any) => [f.name, f.zeitraum, f.geldort.name])).toEqual([["Software", monat, "Dario privat"]]);
    expect(r.vorlagen).toBeUndefined();
    const alle = await aufruf("crm_abos_faellig", { alle: true });
    expect(alle.vorlagen.map((v: any) => [v.name, v.aktiv])).toEqual([
      ["Software", true],
      ["Versicherung", false],
    ]);
  });

  it("crm_abo_buchen: Vorschau ändert keine Zeile, zeigt Betrag, Datum und Bestand danach", async () => {
    const vorher = await abdruck();
    const v = await aufruf("crm_abo_buchen", { vorlage: "Software", betragCents: 5100 });
    expect(await abdruck()).toEqual(vorher);
    expect(v).toMatchObject({ vorschau: true, zeitraum: monat, betragCents: 5100, datum: heute, abo: { name: "Software" } });
    expect(v.geldortBestand).toEqual({ vorherCents: 0, danachCents: -5100 });
    expect(v.warnungen).toEqual(["Der Betrag weicht vom Abo ab (Abo: 4900 Cent)."]);
    expect(v.angelegt.ausgaben?.length).toBe(1);
  });

  it("crm_abo_buchen bucht, danach ist das Abo nicht mehr fällig; ein zweites Mal wird abgelehnt", async () => {
    const r = await aufruf("crm_abo_buchen", { vorlage: aboSoft, dryRun: false });
    expect(r).toMatchObject({ vorschau: false, betragCents: 4900 });
    const [z] = await sql`select vorlage_id, vorlage_zeitraum, amount::text from expenses where id = ${r.id}`;
    expect(z).toEqual({ vorlage_id: aboSoft, vorlage_zeitraum: monat, amount: "49.00" });
    expect((await aufruf("crm_abos_faellig", {})).faellig).toEqual([]);
    const f = await fehlerVon(aufruf("crm_abo_buchen", { vorlage: "Software", dryRun: false }));
    expect(f.code).toBe("VORLAGE_SCHON_GEBUCHT");
    expect(f.message).toContain("schon gebucht");
    // Die Übersicht nennt jetzt die Schuld an den Inhaber.
    expect((await aufruf("crm_geld_uebersicht", {})).inhaberSchulden).toEqual([
      { geldort: { id: privat, name: "Dario privat" }, firma: { id: firmaK, name: "Kottke-Umzüge" }, betragCents: 4900 },
    ]);
  });

  it("gleiche Ausgabe ohne Abo am selben Tag: Warnung, Buchen nur mit trotzDublette; ausgeschaltetes Abo per Name nicht", async () => {
    await sql`insert into ausgabe_vorlagen (id, workspace_id, name, betrag_cents, kategorie, geldort_id, operating_company_id, rhythmus, tag) values
      (${aboTel}, ${ws}, 'Telefon', 2000, 'phone_internet', ${kasseK}, ${firmaK}, 'monatlich', ${tagHeute})`;
    // Wie aus dem Import: drei Tage später abgebucht (Fenster ±7 Tage, Abschlussreview K5).
    const d = new Date(`${heute}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 3);
    await sql`insert into expenses (id, workspace_id, operating_company_id, geldort_id, date, amount, category) values
      (${randomUUID()}, ${ws}, ${firmaK}, ${kasseK}, ${d.toISOString().slice(0, 10)}, '20.00', 'phone_internet')`;
    const v = await aufruf("crm_abo_buchen", { vorlage: "Telefon" });
    expect(v.warnungen.join(" ")).toContain("mögliche Dublette");
    const f = await fehlerVon(aufruf("crm_abo_buchen", { vorlage: "Telefon", dryRun: false }));
    expect(f.code).toBe("DUBLETTE");
    expect(Number((await sql`select count(*)::int as n from expenses where vorlage_id = ${aboTel}`)[0].n)).toBe(0);
    const ok = await aufruf("crm_abo_buchen", { vorlage: "Telefon", dryRun: false, trotzDublette: true });
    expect(ok.vorschau).toBe(false);
    expect((await fehlerVon(aufruf("crm_abo_buchen", { vorlage: "Versicherung" }))).code).toBe("UNBEKANNT");
  });

  it("vor dem Start lehnt crm_abo_buchen ab", async () => {
    const f = await fehlerVon(w.geldWerkzeug({ workspaceId: ohneStart, userId: "", workspaceRole: "admin" }, "crm_abo_buchen", { vorlage: "x" }));
    expect(f.code).toBe("NICHT_EINGERICHTET");
  });
});

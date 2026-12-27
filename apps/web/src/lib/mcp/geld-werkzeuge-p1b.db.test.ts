import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ToolAntwortFehler } from "./tool-antwort-fehler";

/**
 * Integration P1b und P3: die Claude-Werkzeuge mit den P1b-Diensten (geteilte
 * Ausgabe, Ausgabe stornieren, Lohn ohne Auftrag, Sachbezug, Erstattung,
 * Storno im Konto) gegen eine Wegwerf-Datenbank. Für jeden neu angebundenen
 * Dienst: die Vorschau ändert keine Zeile in keiner Tabelle (Abdruck aller
 * Tabellen, gefiltert auf die Zeilen dieses Tests, auch Belegnummern-Zähler,
 * Anteile und Import-Prüfsummen). Nur mit EINSATZ_TEST_DATABASE_URL.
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
vi.mock("@/services/einsatz-geo", () => ({ anfahrtenLaden: async () => [] }));
vi.mock("@/services/wartet", () => ({ aktualisiereWartet: async () => {}, aktualisiereWartetNachBesuch: async () => {}, setzeStufeBetreten: async () => {} }));
vi.mock("@/services/activity-events", () => ({ emitEvent: async () => {} }));
vi.mock("@/services/nach-zahlung", () => ({ nachZahlung: async () => ({}) }));

async function fehlerVon(p: Promise<unknown>): Promise<Record<string, any>> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ToolAntwortFehler) return err.antwort as Record<string, any>;
    throw err;
  }
  throw new Error("kein Fehler");
}

describe.skipIf(!url)("Geld-Werkzeuge mit den P1b-Diensten", { timeout: 60_000 }, () => {
  let sql: postgres.Sql;
  let w: typeof import("./geld-werkzeuge");
  const ws = randomUUID();
  const ctx = { workspaceId: ws, userId: "", workspaceRole: "admin" as const };
  const [ocObj, dealObj, ocName] = [randomUUID(), randomUUID(), randomUUID()];
  const [aName, aFirma, aDatum] = [randomUUID(), randomUUID(), randomUUID()];
  const firmaK = randomUUID();
  const [barK, bankK] = [randomUUID(), randomUUID()];
  const [dealA, dealB, dealC] = [randomUUID(), randomUUID(), randomUUID()];
  const [ali, bea] = [randomUUID(), randomUUID()];
  const lohnAli = randomUUID();
  /** Alle Ids dieses Tests: jede Zeile, die zu ihm gehört, enthält mindestens eine davon. */
  const eigeneIds = [ws, firmaK, barK, bankK, dealA, dealB, dealC, ali, bea, lohnAli];

  /**
   * Abdruck aller Tabellen des Schemas `public`: je Tabelle Anzahl und md5 der
   * Zeilen, deren Text eine Id dieses Tests enthält (andere Testdateien laufen
   * gleichzeitig auf derselben Datenbank). Ändert eine Vorschau irgendeine
   * Zeile (anlegen, ändern, löschen), weicht der Abdruck ab.
   */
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

  /** Vorschau aufrufen und prüfen, dass sich keine Zeile geändert hat. */
  async function vorschauOhneSpur(name: Parameters<typeof w.geldWerkzeug>[1], args: Record<string, unknown>): Promise<Record<string, any>> {
    const vorher = await abdruck();
    const r = (await w.geldWerkzeug(ctx, name, args)) as Record<string, any>;
    expect(r.vorschau, name).toBe(true);
    expect(await abdruck(), name).toEqual(vorher);
    return r;
  }

  const buchen = async (name: Parameters<typeof w.geldWerkzeug>[1], args: Record<string, unknown>) =>
    (await w.geldWerkzeug(ctx, name, { ...args, dryRun: false })) as Record<string, any>;

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'P1b-P3-Test', ${`t-${ws}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen'), (${dealObj}, ${ws}, 'deals', 'Deal', 'Deals')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${ocName}, ${ocObj}, 'name', 'Name', 'text'),
      (${aName}, ${dealObj}, 'name', 'Name', 'text'),
      (${aFirma}, ${dealObj}, 'operating_company', 'Firma', 'record_reference'),
      (${aDatum}, ${dealObj}, 'move_date', 'Umzug', 'date')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${ocObj}), (${dealA}, ${dealObj}), (${dealB}, ${dealObj}), (${dealC}, ${dealObj})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value, referenced_record_id, date_value) values
      (${randomUUID()}, ${firmaK}, ${ocName}, 'Kottke-Umzüge', null, null),
      (${randomUUID()}, ${dealA}, ${aName}, 'Umzug Meier', null, null),
      (${randomUUID()}, ${dealA}, ${aFirma}, null, ${firmaK}, null),
      (${randomUUID()}, ${dealA}, ${aDatum}, null, null, '2026-12-03'),
      (${randomUUID()}, ${dealB}, ${aName}, 'Umzug Schulz', null, null),
      (${randomUUID()}, ${dealB}, ${aFirma}, null, ${firmaK}, null),
      (${randomUUID()}, ${dealB}, ${aDatum}, null, null, '2026-12-04'),
      (${randomUUID()}, ${dealC}, ${aName}, 'Umzug Yilmaz', null, null),
      (${randomUUID()}, ${dealC}, ${aFirma}, null, ${firmaK}, null),
      (${randomUUID()}, ${dealC}, ${aDatum}, null, null, '2026-12-05')`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate, rate_work_cents, rate_drive_cents) values
      (${ali}, ${ws}, 'Ali', '20.00', 2000, 1500), (${bea}, ${ws}, 'Bea', '20.00', 2000, 1500)`;
    // Ali: 100 € Lohn offen bei Kottke (für die Zuordnung des Sachbezugs).
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, deal_record_id, quelle, description) values
      (${lohnAli}, ${ws}, ${ali}, '2026-12-03', 'earning', '100.00', ${firmaK}, ${dealA}, 'lohn', 'Lohn Umzug Meier')`;
    w = await import("./geld-werkzeuge");
  });

  afterAll(async () => {
    if (sql) {
      await sql`delete from ledger_zuordnungen where workspace_id = ${ws}`;
      await sql`delete from employee_ledger where workspace_id = ${ws}`;
      await sql`delete from expense_allocations where workspace_id = ${ws}`;
      await sql`delete from geld_umbuchungen where workspace_id = ${ws}`;
      await sql`update expenses set storno_von_expense_id = null where workspace_id = ${ws}`;
      await sql`delete from expenses where workspace_id = ${ws}`;
      await sql`update payments set storno_von_payment_id = null where workspace_id = ${ws}`;
      await sql`delete from payments where workspace_id = ${ws}`;
      await sql`delete from geld_import_zeilen where workspace_id = ${ws}`;
      await sql`delete from beleg_number_counters where workspace_id = ${ws}`;
      await sql`delete from geldorte where workspace_id = ${ws}`;
      await sql`delete from workspaces where id = ${ws}`;
      await sql.end({ timeout: 5 });
    }
    await h.client?.end({ timeout: 5 });
  });

  it("vor dem Start lehnen die neuen Werkzeuge ab (featureStart)", async () => {
    for (const [name, args] of [
      ["crm_ausgabe_stornieren", { ausgabeId: randomUUID() }],
      ["crm_konto_buchen", { art: "sachbezug", person: "Ali", betragCents: 1000 }],
      ["crm_ausgabe_buchen", { betragCents: 1000, kategorie: "fuel", geldort: "x", anteile: [dealA, dealB] }],
    ] as const) {
      expect((await fehlerVon(w.geldWerkzeug(ctx, name, { ...args, dryRun: false }))).code, name).toBe("NICHT_EINGERICHTET");
    }
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, start_datum, startbestand_cents, created_at) values
      (${barK}, ${ws}, ${firmaK}, 'bar', 'Barkasse Kottke', '2026-11-01', 100000, '2026-11-01T00:00:00Z')`;
  });

  let geteilt = "";

  it("Ausgabe auf mehrere Aufträge gleichmäßig: Vorschau zeigt die Anteile je Auftrag und schreibt nichts", async () => {
    const args = { betragCents: 10000, kategorie: "LKW-Miete", geldort: "Barkasse Kottke", datum: "2026-12-05", beschreibung: "Sixt", anteile: [dealA, dealB, dealC] };
    const v = await vorschauOhneSpur("crm_ausgabe_buchen", args);
    expect(v.anteile).toEqual([
      { auftrag: { id: dealA, name: "Umzug Meier" }, betragCents: 3334 },
      { auftrag: { id: dealB, name: "Umzug Schulz" }, betragCents: 3333 },
      { auftrag: { id: dealC, name: "Umzug Yilmaz" }, betragCents: 3333 },
    ]);
    expect(v.gehoertZu).toBe("aufgeteilt");
    expect(v.belegnummer).toMatch(/A-2026-/);
    expect(v.geldortBestand).toEqual({ vorherCents: 100000, danachCents: 90000 });
    expect(v.angelegt.anteile).toHaveLength(3);

    const b = await buchen("crm_ausgabe_buchen", args);
    geteilt = b.id;
    const [x] = await sql`select deal_record_id, amount::text from expenses where id = ${geteilt}`;
    expect(x).toEqual({ deal_record_id: null, amount: "100.00" });
    const anteile = await sql`select deal_record_id, betrag_cents from expense_allocations where expense_id = ${geteilt} order by betrag_cents desc, deal_record_id`;
    expect(anteile.reduce((s, a) => s + Number(a.betrag_cents), 0)).toBe(10000);

    // Gleiche Aufteilung nochmal: Dublette (Warnung in der Vorschau, Sperre beim Buchen).
    const v2 = await vorschauOhneSpur("crm_ausgabe_buchen", args);
    expect(v2.warnungen.join(" ")).toContain("mögliche Dublette");
    expect((await fehlerVon(buchen("crm_ausgabe_buchen", args))).code).toBe("DUBLETTE");
    // Andere Aufteilung desselben Betrags ist keine Dublette.
    const v3 = await vorschauOhneSpur("crm_ausgabe_buchen", { ...args, anteile: [dealA, dealB] });
    expect(v3.warnungen.join(" ")).not.toContain("Dublette");
  });

  it("ausdrückliche Beträge: Summe muss aufgehen, sonst deutsche Ablehnung", async () => {
    const basis = { betragCents: 9000, kategorie: "fuel", geldort: "Barkasse Kottke", datum: "2026-12-06" };
    const f = await fehlerVon(
      w.geldWerkzeug(ctx, "crm_ausgabe_buchen", { ...basis, anteile: [{ auftrag: dealA, betragCents: 6000 }, { auftrag: dealB, betragCents: 2000 }] })
    );
    expect(f.code).toBe("SUMME");
    expect(f.message).toBe("Die Anteile ergeben nicht den Betrag der Ausgabe.");
    expect((await fehlerVon(w.geldWerkzeug(ctx, "crm_ausgabe_buchen", { ...basis, anteile: [dealA] }))).code).toBe("ZU_WENIG");
    expect((await fehlerVon(w.geldWerkzeug(ctx, "crm_ausgabe_buchen", { ...basis, anteile: [dealA, dealA] }))).code).toBe("DOPPELT");
    expect((await fehlerVon(w.geldWerkzeug(ctx, "crm_ausgabe_buchen", { ...basis, auftrag: dealA, anteile: [dealA, dealB] }))).code).toBe("AUFTRAG_UND_ANTEILE");
    expect((await fehlerVon(w.geldWerkzeug(ctx, "crm_ausgabe_buchen", { ...basis, anteile: [dealA, { auftrag: dealB, betragCents: 1 }] }))).code).toBe("EINGABE");
    expect((await fehlerVon(w.geldWerkzeug(ctx, "crm_ausgabe_buchen", { ...basis, anteile: [dealA, randomUUID()] }))).code).toBe("AUFTRAG_UNBEKANNT");

    const v = await vorschauOhneSpur("crm_ausgabe_buchen", { ...basis, anteile: [{ auftrag: dealA, betragCents: 6000 }, { auftrag: dealB, betragCents: 3000 }] });
    expect(v.anteile.map((a: { betragCents: number }) => a.betragCents)).toEqual([6000, 3000]);
  });

  it("Ausgabe an einem Auftrag und Gemeinkosten über den P1b-Dienst, Steuer wie die Route", async () => {
    const an = { betragCents: 2500, kategorie: "Kraftstoff", geldort: "Barkasse Kottke", datum: "2026-12-07", auftrag: dealA, steuer: "teilweise" };
    const v = await vorschauOhneSpur("crm_ausgabe_buchen", an);
    expect(v.gehoertZu).toEqual({ auftrag: { id: dealA, name: "Umzug Meier" } });
    expect(v.steuer).toBe("teilweise");
    const g = await vorschauOhneSpur("crm_ausgabe_buchen", { betragCents: 2500, kategorie: "fuel", geldort: "Barkasse Kottke", datum: "2026-12-07" });
    expect(g.gehoertZu).toBe("Gemeinkosten");
    expect(g.firmaId).toBe(firmaK);
    // K2: Antworten nennen Firma und Geldort mit ID und vollem Namen.
    expect(g.firma).toEqual({ id: firmaK, name: "Kottke-Umzüge" });
    expect(g.geldort).toMatchObject({ id: barK, name: "Barkasse Kottke" });
    // Bußgeld bleibt nicht abziehbar, auch mit steuer voll; dann keine Belegnummer.
    const bus = await vorschauOhneSpur("crm_ausgabe_buchen", { betragCents: 3000, kategorie: "fines", geldort: "Barkasse Kottke", datum: "2026-12-07", steuer: "voll" });
    expect(bus.steuer).toBe("nicht");
    expect(bus.belegnummer).toBeNull();
    expect((await fehlerVon(w.geldWerkzeug(ctx, "crm_ausgabe_buchen", { ...an, steuer: "halb" }))).code).toBe("EINGABE");
  });

  it("lesende Werkzeuge zeigen Anteile: Auftragskosten und Bewegungen", async () => {
    const k = (await w.geldWerkzeug(ctx, "crm_auftrag_kosten", { auftrag: dealB })) as Record<string, any>;
    const zeile = k.ausgaben.find((a: { id: string }) => a.id === geteilt);
    expect(zeile).toMatchObject({ betragCents: 3333, anteil: { gesamtCents: 10000, auftraege: 3 }, storniert: false });
    expect(k.marge.ausgabenCents).toBe(3333);
    const bew = (await w.geldWerkzeug(ctx, "crm_geld_bewegungen", { art: "ausgabe", geldort: "barkasse kottke", firma: "kottke-umzüge" })) as Record<string, any>;
    expect(bew.filter).toMatchObject({ art: "ausgabe", geldort: { id: barK, name: "Barkasse Kottke" }, firma: { id: firmaK, name: "Kottke-Umzüge" } });
    const b = bew.bewegungen.find((x: { id: string }) => x.id === geteilt);
    expect(b.anteile).toEqual([
      { auftrag: { id: dealA, name: "Umzug Meier" }, betragCents: 3334 },
      { auftrag: { id: dealB, name: "Umzug Schulz" }, betragCents: 3333 },
      { auftrag: { id: dealC, name: "Umzug Yilmaz" }, betragCents: 3333 },
    ]);
  });

  it("Ausgabe stornieren: Vorschau schreibt nichts (Belegnummer, Anteile), dann Gegenbuchung; zweites Storno abgelehnt", async () => {
    const v = await vorschauOhneSpur("crm_ausgabe_stornieren", { ausgabeId: geteilt, grund: "doppelt erfasst" });
    expect(v.ausgabe).toMatchObject({ id: geteilt, betragCents: 10000 });
    expect(v.gegenbuchung.betragCents).toBe(-10000);
    expect(v.gegenbuchung.anteile.map((a: { betragCents: number }) => a.betragCents).sort()).toEqual([-3334, -3333, -3333].sort());
    expect(v.geldortBestand.danachCents - v.geldortBestand.vorherCents).toBe(10000);

    const b = await buchen("crm_ausgabe_stornieren", { ausgabeId: geteilt, grund: "doppelt erfasst" });
    const [s] = await sql`select storno_von_expense_id, amount::text, description from expenses where id = ${b.gegenbuchung.id}`;
    expect(s.storno_von_expense_id).toBe(geteilt);
    expect(s.amount).toBe("-100.00");
    expect(s.description).toContain("doppelt erfasst");

    const f = await fehlerVon(buchen("crm_ausgabe_stornieren", { ausgabeId: geteilt }));
    expect(f).toMatchObject({ code: "SCHON_STORNIERT", message: "Diese Ausgabe ist schon storniert." });
    expect((await fehlerVon(buchen("crm_ausgabe_stornieren", { ausgabeId: b.gegenbuchung.id }))).code).toBe("IST_STORNO");
    expect((await fehlerVon(buchen("crm_ausgabe_stornieren", { ausgabeId: randomUUID() }))).code).toBe("NICHT_GEFUNDEN");

    // Kosten je Auftrag wieder 0, stornierte Ausgabe ist keine Dublette mehr.
    const k = (await w.geldWerkzeug(ctx, "crm_auftrag_kosten", { auftrag: dealC })) as Record<string, any>;
    expect(k.marge.ausgabenCents).toBe(0);
    expect(k.ausgaben.find((a: { id: string }) => a.id === geteilt).storniert).toBe(true);
    const neu = await vorschauOhneSpur("crm_ausgabe_buchen", {
      betragCents: 10000, kategorie: "LKW-Miete", geldort: "Barkasse Kottke", datum: "2026-12-05", anteile: [dealA, dealB, dealC],
    });
    expect(neu.warnungen.join(" ")).not.toContain("Dublette");
  });

  let lohnOhne = "";
  let sachbezug = "";
  let erstattung = "";

  it("Lohn ohne Auftrag nach Stunden: Vorschau schreibt nichts, dann buchen; Dublette gesperrt", async () => {
    const args = { art: "lohn", person: "Ali", arbeitMinuten: 120, datum: "2026-12-08", notiz: "Bürotag" };
    const v = await vorschauOhneSpur("crm_konto_buchen", args);
    expect(v).toMatchObject({ art: "lohn", betragCents: 4000, firma: { id: firmaK, name: "Kottke-Umzüge" } });
    expect(v.danach.saldoCents - v.vorher.saldoCents).toBe(4000);
    const b = await buchen("crm_konto_buchen", args);
    lohnOhne = b.ledgerId;
    const [z] = await sql`select kind, quelle, deal_record_id, amount::text from employee_ledger where id = ${lohnOhne}`;
    expect(z).toEqual({ kind: "earning", quelle: "lohn", deal_record_id: null, amount: "40.00" });
    const v2 = await vorschauOhneSpur("crm_konto_buchen", args);
    expect(v2.warnungen.join(" ")).toContain("mögliche Dublette");
    expect((await fehlerVon(buchen("crm_konto_buchen", args))).code).toBe("DUBLETTE");
    expect((await fehlerVon(w.geldWerkzeug(ctx, "crm_konto_buchen", { art: "lohn", person: "Ali" }))).code).toBe("BETRAG_ODER_STUNDEN");
  });

  it("Sachbezug: Vorschau schreibt nichts (auch keine Zuordnung), dann buchen und auf offene Forderungen verteilen", async () => {
    const args = { art: "sachbezug", person: "Ali", betragCents: 5000, datum: "2026-12-08", notiz: "Handy" };
    const v = await vorschauOhneSpur("crm_konto_buchen", args);
    expect(v.zugeordnetCents).toBe(5000);
    expect(v.angelegt.zuordnungen).toHaveLength(1);
    const b = await buchen("crm_konto_buchen", args);
    sachbezug = b.ledgerId;
    const konto = (await w.geldWerkzeug(ctx, "crm_mitarbeiter_konto", { person: "Ali" })) as Record<string, any>;
    const z = konto.buchungen.find((x: { id: string }) => x.id === sachbezug);
    expect(z).toMatchObject({ quelle: "sachbezug", freiStornierbar: true });
  });

  it("Erstattung am Auftrag: Vorschau schreibt nichts, dann buchen; Firma ist die des Auftrags", async () => {
    const args = { art: "erstattung", person: "Bea", betragCents: 1990, auftrag: dealB, datum: "2026-12-08", notiz: "Klebeband" };
    const v = await vorschauOhneSpur("crm_konto_buchen", args);
    expect(v).toMatchObject({ art: "erstattung", auftrag: { id: dealB, name: "Umzug Schulz" }, firma: { id: firmaK } });
    const b = await buchen("crm_konto_buchen", args);
    erstattung = b.ledgerId;
    const [z] = await sql`select kind, quelle, deal_record_id from employee_ledger where id = ${erstattung}`;
    expect(z).toEqual({ kind: "reimbursement", quelle: "auslage", deal_record_id: dealB });
  });

  it("Konto-Korrektur verzweigt bei Sachbezug, Erstattung und Lohn ohne Auftrag auf das P1b-Storno; Vorschau schreibt nichts", async () => {
    for (const [id, art] of [
      [sachbezug, "sachbezug"],
      [erstattung, "erstattung"],
      [lohnOhne, "lohn"],
    ] as const) {
      const v = await vorschauOhneSpur("crm_konto_buchung_korrigieren", { buchungId: id, aktion: "stornieren", notiz: "falsch gebucht" });
      expect(v.art, art).toBe(art);
      const k = await fehlerVon(w.geldWerkzeug(ctx, "crm_konto_buchung_korrigieren", { buchungId: id, aktion: "korrigieren", betragCents: 100 }));
      if (art !== "lohn") expect(k, art).toMatchObject({ code: "NUR_STORNO_FREI", message: "Sachbezug und Erstattung lassen sich nur stornieren. Buch sie danach neu." });
    }
    for (const id of [sachbezug, erstattung, lohnOhne]) {
      const r = await buchen("crm_konto_buchung_korrigieren", { buchungId: id, aktion: "stornieren", notiz: "falsch gebucht" });
      expect(r.vorschau).toBe(false);
      const [z] = await sql`select storniert_von_id from employee_ledger where id = ${id}`;
      expect(z.storniert_von_id).not.toBeNull();
      const [g] = await sql`select notes, quelle from employee_ledger where id = ${z.storniert_von_id}`;
      expect(g).toEqual({ notes: "falsch gebucht", quelle: "korrektur" });
    }
    expect((await fehlerVon(buchen("crm_konto_buchung_korrigieren", { buchungId: sachbezug, aktion: "stornieren" }))).code).toBe("SCHON_STORNIERT");
  });

  it("Import und Dubletten: eine importierte Ausgabe ist für das Werkzeug eine mögliche Dublette", async () => {
    const { IMPORT_SPALTEN } = await import("@/lib/geld-import");
    const { importBuchen, importPruefen } = await import("@/services/geld-import");
    const text = `﻿${IMPORT_SPALTEN.join(";")}\r\n09.12.2026;Ausgabe;12,34;Kottke-Umzüge;Barkasse Kottke;;;;Kraftstoff;Tanken\r\n`;
    const p = await importPruefen(ws, text);
    expect(p.ok).toBe(true);
    await importBuchen(ws, text, p.pruefcode, null);
    const v = await vorschauOhneSpur("crm_ausgabe_buchen", { betragCents: 1234, kategorie: "fuel", geldort: "Barkasse Kottke", datum: "2026-12-09" });
    expect(v.warnungen.join(" ")).toContain("mögliche Dublette");
    // Umgekehrt: dieselbe Datei nochmal importiert bucht nichts Neues.
    const p2 = await importPruefen(ws, text);
    expect(p2).toMatchObject({ neu: 0, uebersprungen: 1 });
  });

  it("Import-Vorschau warnt je Zeile vor Buchungen, die es von Hand oder per Claude schon gibt; Buchen bleibt möglich (K1)", async () => {
    const { IMPORT_SPALTEN } = await import("@/lib/geld-import");
    const { importBuchen, importPruefen } = await import("@/services/geld-import");
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, start_datum, startbestand_cents, created_at) values
      (${bankK}, ${ws}, ${firmaK}, 'bank', 'Bank Kottke', '2026-11-01', 0, '2026-11-01T00:00:00Z')`;
    await buchen("crm_ausgabe_buchen", { betragCents: 777, kategorie: "fuel", geldort: "Barkasse Kottke", datum: "2026-12-10" });
    await buchen("crm_auszahlung_buchen", { person: "Ali", betragCents: 2000, geldort: "Barkasse Kottke", datum: "2026-12-10" });
    await buchen("crm_umbuchung_buchen", { art: "einzahlung", betragCents: 5000, von: "Barkasse Kottke", nach: "Bank Kottke", datum: "2026-12-10" });
    const text = `\ufeff${IMPORT_SPALTEN.join(";")}\r\n${[
      "10.12.2026;Ausgabe;7,77;Kottke-Umzüge;Barkasse Kottke;;;;Kraftstoff;",
      "10.12.2026;Auszahlung;20,00;Kottke-Umzüge;Barkasse Kottke;;Ali;;;",
      "10.12.2026;Umbuchung;50,00;;Barkasse Kottke;Bank Kottke;;;;",
      "10.12.2026;Ausgabe;8,88;Kottke-Umzüge;Barkasse Kottke;;;;Kraftstoff;",
    ].join("\r\n")}\r\n`;
    const v = await importPruefen(ws, text);
    expect(v.ok).toBe(true);
    const w = v.zeilen.map((z) => z.warnungen ?? []);
    for (const i of [0, 1, 2]) expect(w[i].join(" "), String(i)).toContain("Sieht aus wie eine schon vorhandene Buchung vom 10.12.2026");
    expect(w[3]).toEqual([]);
    const r = await importBuchen(ws, text, v.pruefcode, null);
    expect(r.gebucht).toBe(4);
  });

  it("Kundenzahlung: Vorschau ohne Spur, Buchen mit Belegnummer und Bestand, Dublette ±3 Tage, storniert zählt nicht", async () => {
    const args = { auftrag: dealA, betragCents: 50000, geldort: "Barkasse Kottke", datum: "2026-12-15", zahlungsart: "Bar", zahler: "Meier", referenz: "Anzahlung" };
    const v = await vorschauOhneSpur("crm_kundenzahlung_buchen", args);
    expect(v).toMatchObject({ bisherGezahltCents: 0, summeDanachCents: 50000, auftrag: { id: dealA, name: "Umzug Meier" }, firma: { id: firmaK, name: "Kottke-Umzüge" }, warnungen: [] });
    expect(v.geldortBestand.danachCents - v.geldortBestand.vorherCents).toBe(50000);

    const b = await buchen("crm_kundenzahlung_buchen", args);
    const [z] = await sql`select *, date::text as tag from payments where id = ${b.id}`;
    expect(z).toMatchObject({
      workspace_id: ws, deal_record_id: dealA, operating_company_id: firmaK, amount: "500.00", tag: "2026-12-15", payer: "Meier", payment_method: "cash",
      reference: "Anzahlung", quelle: "api", geldort_id: barK, tax_treatment: "betriebseinnahme", receipt_number: b.belegnummer,
    });
    expect(b.belegnummer).toMatch(/^K-E-2026-\d{4}$/);
    expect(b.geldortBestand).toEqual(v.geldortBestand);

    // Fenster ±3 Tage, anderer Tag davor, anderer Betrag und anderer Auftrag sind frei.
    expect((await vorschauOhneSpur("crm_kundenzahlung_buchen", { ...args, datum: "2026-12-18" })).warnungen.join()).toContain("mögliche Dublette");
    expect((await fehlerVon(buchen("crm_kundenzahlung_buchen", { ...args, datum: "2026-12-12" }))).code).toBe("DUBLETTE");
    for (const frei of [{ datum: "2026-12-19" }, { datum: "2026-12-11" }, { betragCents: 50001 }, { auftrag: dealB }]) {
      expect((await vorschauOhneSpur("crm_kundenzahlung_buchen", { ...args, ...frei })).warnungen, JSON.stringify(frei)).toEqual([]);
    }
    // Zwei gleiche Aufrufe gleichzeitig: genau einer bucht.
    const doppelt = await Promise.allSettled([1, 2].map(() => buchen("crm_kundenzahlung_buchen", { ...args, auftrag: dealC })));
    expect(doppelt.map((d) => d.status).sort()).toEqual(["fulfilled", "rejected"]);

    const { stornierePayment } = await import("@/services/financial");
    await stornierePayment(ws, dealA, b.id, "falsch gebucht", "u");
    expect((await vorschauOhneSpur("crm_kundenzahlung_buchen", args)).warnungen).toEqual([]);
  });
});

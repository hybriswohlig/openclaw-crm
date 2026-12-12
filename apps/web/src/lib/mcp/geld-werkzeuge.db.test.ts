import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ToolAntwortFehler } from "./tool-antwort-fehler";

/**
 * Die Geld-Werkzeuge (P3) mit echten Diensten gegen eine Wegwerf-Datenbank:
 * die Memo-Fälle des Inhabers („Mehmet 200 bar aus Barkasse Kottke am 3.12.“,
 * „Yusuf war längst bezahlt“, „Imad 6 Stunden bei Auftrag Jonas“). Nur mit
 * EINSATZ_TEST_DATABASE_URL.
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

async function fehlerVon(p: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ToolAntwortFehler) return err.antwort;
    throw err;
  }
  throw new Error("kein Fehler");
}

describe.skipIf(!url)("Geld-Werkzeuge mit echten Diensten", { timeout: 30_000 }, () => {
  let sql: postgres.Sql;
  let w: typeof import("./geld-werkzeuge");
  const ws = randomUUID();
  const ctx = { workspaceId: ws, userId: "", workspaceRole: "admin" as const };
  const [ocObj, dealObj, ocName] = [randomUUID(), randomUUID(), randomUUID()];
  const [aName, aFirma, aDatum, aStufe, stDone] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [firmaK, firmaC] = [randomUUID(), randomUUID()];
  const [barK, bankK] = [randomUUID(), randomUUID()];
  const dealJonas = randomUUID();
  const [mehmet, yusuf, imad, kai] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const fremdWs = randomUUID();
  const [dealAlt, fremdDealObj, fremdDeal, fremdZeile] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  let lohnMehmet = "";
  let altsaldoYusuf = "";

  const anzahl = async (tabelle: "employee_ledger" | "ledger_zuordnungen" | "geld_umbuchungen" | "expenses" | "employee_time_entries") =>
    Number((await sql`select count(*)::int as n from ${sql(tabelle)} where workspace_id = ${ws}`)[0].n);

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'P3-Test', ${`t-${ws}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen'), (${dealObj}, ${ws}, 'deals', 'Deal', 'Deals')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${ocName}, ${ocObj}, 'name', 'Name', 'text'),
      (${aName}, ${dealObj}, 'name', 'Name', 'text'),
      (${aFirma}, ${dealObj}, 'operating_company', 'Firma', 'record_reference'),
      (${aDatum}, ${dealObj}, 'move_date', 'Umzug', 'date'),
      (${aStufe}, ${dealObj}, 'stage', 'Stufe', 'status')`;
    await sql`insert into statuses (id, attribute_id, title, stage_category) values (${stDone}, ${aStufe}, 'Durchgeführt', 'done_unpaid')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${ocObj}), (${firmaC}, ${ocObj}), (${dealJonas}, ${dealObj})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value, referenced_record_id, date_value) values
      (${randomUUID()}, ${firmaK}, ${ocName}, 'Kottke-Umzüge', null, null),
      (${randomUUID()}, ${firmaC}, ${ocName}, 'Ceylan Operations', null, null),
      (${randomUUID()}, ${dealJonas}, ${aName}, 'Umzug Jonas', null, null),
      (${randomUUID()}, ${dealJonas}, ${aFirma}, null, ${firmaK}, null),
      (${randomUUID()}, ${dealJonas}, ${aDatum}, null, null, '2026-12-03'),
      (${randomUUID()}, ${dealJonas}, ${aStufe}, ${stDone}, null, null)`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate, rate_work_cents, rate_drive_cents) values
      (${mehmet}, ${ws}, 'Mehmet', '20.00', 2000, 1500), (${yusuf}, ${ws}, 'Yusuf', '20.00', 2000, 1500), (${imad}, ${ws}, 'Imad', '20.00', 2000, 1500)`;
    await sql`insert into deal_employees (id, deal_record_id, employee_id, planned_drive_minutes, planned_work_minutes, confirmed_at, ist_gefahren) values
      (gen_random_uuid()::text, ${dealJonas}, ${imad}, 60, 240, now(), false)`;
    // Mehmet: 250 € Lohn offen bei Kottke. Yusuf: Altsaldo 180 € aus dem Übertrag.
    lohnMehmet = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, description) values
      (${lohnMehmet}, ${ws}, ${mehmet}, '2026-12-01', 'earning', '250.00', ${firmaK}, 'lohn', 'Lohn Umzug Alt')`;
    altsaldoYusuf = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, description) values
      (${randomUUID()}, ${ws}, ${yusuf}, '2026-10-01', 'earning', '180.00', ${firmaK}, null, 'Lohn alt'),
      (${randomUUID()}, ${ws}, ${yusuf}, '2026-12-12', 'earning', '-180.00', ${firmaK}, 'korrektur', 'Übertrag Altsaldo (Gegenbuchung)'),
      (${altsaldoYusuf}, ${ws}, ${yusuf}, '2026-12-12', 'earning', '180.00', ${firmaK}, 'uebertrag', 'Altsaldo bis 12.12.2026')`;
    w = await import("./geld-werkzeuge");
  });

  afterAll(async () => {
    if (sql) {
      await sql`delete from ledger_zuordnungen where workspace_id = ${ws}`;
      await sql`delete from employee_ledger where workspace_id = ${ws}`;
      await sql`delete from employee_time_entries where workspace_id = ${ws}`;
      await sql`delete from geld_umbuchungen where workspace_id = ${ws}`;
      await sql`delete from expenses where workspace_id = ${ws}`;
      await sql`delete from beleg_number_counters where workspace_id = ${ws}`;
      await sql`delete from geldorte where workspace_id = ${ws}`;
      await sql`delete from employee_ledger where workspace_id = ${fremdWs}`;
      await sql`delete from workspaces where id in (${ws}, ${fremdWs})`;
      await sql.end({ timeout: 5 });
    }
    await h.client?.end({ timeout: 5 });
  });

  it("vor dem Start: Übersicht sagt nicht eingerichtet, Buchen lehnt ab", async () => {
    expect(((await w.geldWerkzeug(ctx, "crm_geld_uebersicht", {})) as { eingerichtet: boolean }).eingerichtet).toBe(false);
    const f = await fehlerVon(w.geldWerkzeug(ctx, "crm_auszahlung_buchen", { person: "Mehmet", betragCents: 20000, geldort: "x" }));
    expect(f.code).toBe("NICHT_EINGERICHTET");
    // Start der Lohnabrechnung am 01.11.: der Auftrag vom 03.12. ist kein Altauftrag.
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, start_datum, startbestand_cents, created_at) values
      (${barK}, ${ws}, ${firmaK}, 'bar', 'Barkasse Kottke', '2026-11-01', 50000, '2026-11-01T00:00:00Z'),
      (${bankK}, ${ws}, ${firmaK}, 'bank', 'Bankkonto FINOM', '2026-11-01', 0, '2026-11-01T00:00:00Z')`;
  });

  it("„Mehmet 200 bar aus Barkasse Kottke am 3.12.“: Vorschau schreibt nichts, dann buchen", async () => {
    const vorher = await anzahl("employee_ledger");
    const args = { person: "mehmet", betragCents: 20000, geldort: "barkasse kottke", datum: "2026-12-03", notiz: "Memo" };
    const v = (await w.geldWerkzeug(ctx, "crm_auszahlung_buchen", args)) as Record<string, any>;
    expect(v.vorschau).toBe(true);
    expect(v.firma).toEqual({ id: firmaK, name: "Kottke-Umzüge" });
    expect(v.personen[0]).toMatchObject({
      name: "Mehmet",
      vorschussCents: 0,
      zuordnung: [{ forderungId: lohnMehmet, betragCents: 20000, text: "Lohn Umzug Alt" }],
      vorher: { saldoCents: 25000, offenCents: 25000 },
      danach: { saldoCents: 5000, offenCents: 5000 },
    });
    expect(v.geldortBestand).toEqual({ vorherCents: 50000, danachCents: 30000 });
    expect(await anzahl("employee_ledger")).toBe(vorher);
    expect(await anzahl("ledger_zuordnungen")).toBe(0);

    const b = (await w.geldWerkzeug(ctx, "crm_auszahlung_buchen", { ...args, dryRun: false })) as Record<string, any>;
    expect(b.vorschau).toBe(false);
    const ledgerId = b.personen[0].ledgerId as string;
    const [zeile] = await sql`select quelle, amount::text as amount, geldort_id, notes from employee_ledger where id = ${ledgerId}`;
    expect(zeile).toEqual({ quelle: "auszahlung", amount: "200.00", geldort_id: barK, notes: "Memo" });
    expect(b.angelegt.mitarbeiterkonto.map((z: { id: string }) => z.id)).toEqual([ledgerId]);

    // Gleicher Aufruf noch einmal: Dublette, nichts gebucht.
    const f = await fehlerVon(w.geldWerkzeug(ctx, "crm_auszahlung_buchen", { ...args, dryRun: false }));
    expect(f.code).toBe("DUBLETTE");
    expect(f.treffer).toEqual([ledgerId]);
    expect(await anzahl("employee_ledger")).toBe(vorher + 1);
  });

  it("„Yusuf war längst bezahlt“: Altsaldo per Konto lesen und stornieren, kein Geld fließt", async () => {
    const k = (await w.geldWerkzeug(ctx, "crm_mitarbeiter_konto", { person: "Yusuf" })) as Record<string, any>;
    expect(k.gesamtCents).toBe(18000);
    expect(k.offeneForderungen[0].forderungen.map((f: { id: string; text: string }) => [f.id, f.text])).toEqual([[altsaldoYusuf, "Altsaldo bis 12.12.2026"]]);
    const bestandVorher = ((await w.geldWerkzeug(ctx, "crm_geld_uebersicht", {})) as Record<string, any>).firmen[0].summeCents;

    const r = (await w.geldWerkzeug(ctx, "crm_konto_buchung_korrigieren", { buchungId: altsaldoYusuf, aktion: "stornieren", notiz: "war längst bezahlt", dryRun: false })) as Record<string, any>;
    expect(r).toMatchObject({
      art: "altsaldo",
      firma: { id: firmaK, name: "Kottke-Umzüge" },
      personen: [{ id: yusuf, name: "Yusuf", aktiv: true, vorher: { saldoCents: 18000, offenCents: 18000 }, danach: { saldoCents: 0, offenCents: 0 } }],
    });
    expect(((await w.geldWerkzeug(ctx, "crm_mitarbeiter_konto", { person: "Yusuf" })) as Record<string, any>).gesamtCents).toBe(0);
    const bew = (await w.geldWerkzeug(ctx, "crm_geld_bewegungen", { person: "Yusuf" })) as Record<string, any>;
    expect(bew.anzahl).toBe(0);
    expect(((await w.geldWerkzeug(ctx, "crm_geld_uebersicht", {})) as Record<string, any>).firmen[0].summeCents).toBe(bestandVorher);
  });

  it("„Imad 6 Stunden bei Auftrag Jonas“: Zeit und Lohn, erst Vorschau", async () => {
    const v = (await w.geldWerkzeug(ctx, "crm_zeiten_eintragen", { auftrag: dealJonas, person: "Imad", minuten: 360 })) as Record<string, any>;
    expect(v.zeit).toEqual({ datum: "2026-12-03", startAt: "2026-12-03T07:00:00.000Z", endAt: "2026-12-03T13:00:00.000Z", pauseMinuten: 0 });
    expect(v.lohnDanach.map((z: { quelle: string; betragCents: number }) => [z.quelle, z.betragCents])).toEqual([["lohn", 11500]]);
    expect(await anzahl("employee_time_entries")).toBe(0);
    const b = (await w.geldWerkzeug(ctx, "crm_zeiten_eintragen", { auftrag: dealJonas, person: "Imad", minuten: 360, dryRun: false })) as Record<string, any>;
    expect(b.angelegt.zeiten).toHaveLength(1);
    const kosten = (await w.geldWerkzeug(ctx, "crm_auftrag_kosten", { auftrag: dealJonas })) as Record<string, any>;
    expect(kosten.lohn.map((z: { person: string; betragCents: number; stand: string }) => [z.person, z.betragCents, z.stand])).toEqual([["Imad", 11500, "offen"]]);
    expect(kosten.marge.personalCents).toBe(11500);
  });

  it("Umbuchung, Ausgabe und Startbestand: Vorschau mit Bestand, dann buchen", async () => {
    const u = (await w.geldWerkzeug(ctx, "crm_umbuchung_buchen", { art: "einzahlung", betragCents: 10000, von: "Barkasse Kottke", nach: "Bankkonto FINOM", datum: "2026-12-05" })) as Record<string, any>;
    expect(u.bestandVorherCents).toEqual({ "Barkasse Kottke": 30000, "Bankkonto FINOM": 0 });
    expect(u.bestandDanachCents).toEqual({ "Barkasse Kottke": 20000, "Bankkonto FINOM": 10000 });
    expect(await anzahl("geld_umbuchungen")).toBe(0);

    const x = (await w.geldWerkzeug(ctx, "crm_ausgabe_buchen", { betragCents: 4599, kategorie: "Kraftstoff", geldort: "Barkasse Kottke", datum: "2026-12-05", dryRun: false })) as Record<string, any>;
    expect(x.belegnummer).toBe("K-A-2026-0001");
    expect(x.geldortBestand).toEqual({ vorherCents: 30000, danachCents: 25401 });

    const s = (await w.geldWerkzeug(ctx, "crm_geldort_startbestand", { geldort: "Bankkonto FINOM", startbestandCents: 123456 })) as Record<string, any>;
    expect(s.danach.startbestandCents).toBe(123456);
    const [ort] = await sql`select startbestand_cents from geldorte where id = ${bankK}`;
    expect(ort.startbestand_cents).toBe(0);
    expect((await fehlerVon(w.geldWerkzeug({ ...ctx, workspaceRole: "member" }, "crm_geldort_startbestand", { geldort: "Bankkonto FINOM", startbestandCents: 1 }))).code).toBe("NUR_ADMIN");
  });

  it("„ist gefahren“ bei gebuchtem Lohn: Lauf bucht Spritgeld und auch für andere, mit Warnung", async () => {
    await sql`insert into employees (id, workspace_id, name, hourly_rate, rate_work_cents, rate_drive_cents) values (${kai}, ${ws}, 'Kai', '20.00', 2000, 1500)`;
    await sql`insert into deal_employees (id, deal_record_id, employee_id, planned_drive_minutes, planned_work_minutes, confirmed_at, ist_gefahren) values
      (gen_random_uuid()::text, ${dealJonas}, ${kai}, 0, 120, now(), false)`;
    const r = (await w.geldWerkzeug(ctx, "crm_lohn_buchen", { auftrag: dealJonas, person: "Imad", istGefahren: true, dryRun: false })) as Record<string, any>;
    expect(r.aktion).toBe("unverändert");
    expect(r.lohnDanach.map((z: { quelle: string }) => z.quelle).sort()).toEqual(["lohn", "spritgeld"]);
    expect(r.warnungen.join(" ")).toContain("auch bei Kai");
    const [kaiLohn] = await sql`select amount::text as amount from employee_ledger where employee_id = ${kai} and quelle = 'lohn'`;
    expect(kaiLohn.amount).toBe("40.00");
  });

  it("Sammelauszahlung über das Werkzeug: je Person eine Zeile, Empfänger notiert", async () => {
    const r = (await w.geldWerkzeug(ctx, "crm_auszahlung_buchen", {
      empfaenger: "Imad",
      geldort: "Bankkonto FINOM",
      datum: "2026-12-06",
      teile: [
        { person: "Imad", betragCents: 11500 },
        { person: "Kai", betragCents: 4000 },
      ],
      dryRun: false,
    })) as Record<string, any>;
    expect(r.sammelId).toBeTruthy();
    expect(r.personen.map((p: { name: string; vorschussCents: number; danach: { offenCents: number } }) => [p.name, p.vorschussCents, p.danach.offenCents])).toEqual([
      ["Imad", 0, 1500],
      ["Kai", 0, 0],
    ]);
    const zeilen = await sql`select employee_id, erhalten_ueber_employee_id, sammel_id from employee_ledger where sammel_id = ${r.sammelId} order by amount desc`;
    expect(zeilen.map((z) => [z.employee_id, z.erhalten_ueber_employee_id])).toEqual([
      [imad, null],
      [kai, imad],
    ]);
  });

  it("Vorschau des Altsaldo-Stornos schreibt nichts", async () => {
    const u = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, description) values
      (${u}, ${ws}, ${mehmet}, '2026-12-12', 'earning', '30.00', ${firmaC}, 'uebertrag', 'Altsaldo bis 12.12.2026')`;
    const vorher = await anzahl("employee_ledger");
    const v = (await w.geldWerkzeug(ctx, "crm_konto_buchung_korrigieren", { buchungId: u, aktion: "stornieren" })) as Record<string, any>;
    expect(v.vorschau).toBe(true);
    expect(v.personen[0].danach.saldoCents).toBe(0);
    expect(await anzahl("employee_ledger")).toBe(vorher);
    const [z] = await sql`select storniert_von_id from employee_ledger where id = ${u}`;
    expect(z.storniert_von_id).toBeNull();
    // Erhöhen geht nicht.
    expect((await fehlerVon(w.geldWerkzeug(ctx, "crm_konto_buchung_korrigieren", { buchungId: u, aktion: "korrigieren", betragCents: 3100 }))).code).toBe("NUR_VERRINGERN");
  });

  it("fremde IDs aus einem anderen Workspace: nichts gefunden, nichts gebucht", async () => {
    await sql`insert into workspaces (id, name, slug) values (${fremdWs}, 'Fremd', ${`t-${fremdWs}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values (${fremdDealObj}, ${fremdWs}, 'deals', 'Deal', 'Deals')`;
    await sql`insert into records (id, object_id) values (${fremdDeal}, ${fremdDealObj})`;
    const fremdPerson = randomUUID();
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${fremdPerson}, ${fremdWs}, 'Fremd', '20.00')`;
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, description) values
      (${fremdZeile}, ${fremdWs}, ${fremdPerson}, '2026-12-01', 'earning', '99.00', ${firmaK}, 'lohn', 'Lohn fremd')`;
    const vorher = await anzahl("employee_ledger");
    expect((await fehlerVon(w.geldWerkzeug(ctx, "crm_konto_buchung_korrigieren", { buchungId: fremdZeile, aktion: "stornieren", dryRun: false }))).code).toBe("NICHT_GEFUNDEN");
    expect((await fehlerVon(w.geldWerkzeug(ctx, "crm_auftrag_kosten", { auftrag: fremdDeal }))).code).toBe("AUFTRAG_UNBEKANNT");
    expect((await fehlerVon(w.geldWerkzeug(ctx, "crm_zeiten_eintragen", { auftrag: fremdDeal, person: "Imad", minuten: 60, dryRun: false }))).code).toBe("AUFTRAG_UNBEKANNT");
    expect((await fehlerVon(w.geldWerkzeug(ctx, "crm_mitarbeiter_konto", { person: fremdPerson }))).code).toBe("UNBEKANNT");
    const f = await fehlerVon(
      w.geldWerkzeug(ctx, "crm_auszahlung_buchen", {
        person: "Mehmet",
        betragCents: 1000,
        geldort: "Barkasse Kottke",
        zuordnungen: [{ forderungId: fremdZeile, betragCents: 1000 }],
        dryRun: false,
      })
    );
    expect(f.code).toBe("FORDERUNG_UNBEKANNT");
    expect(await anzahl("employee_ledger")).toBe(vorher);
    const [z] = await sql`select storniert_von_id from employee_ledger where id = ${fremdZeile}`;
    expect(z.storniert_von_id).toBeNull();
  });

  it("Fehler mitten in dryRun: false rollt alles zurück (Schalter gesetzt, dann Altauftrag)", async () => {
    await sql`insert into records (id, object_id) values (${dealAlt}, ${dealObj})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value, referenced_record_id, date_value) values
      (${randomUUID()}, ${dealAlt}, ${aName}, 'Umzug Alt', null, null),
      (${randomUUID()}, ${dealAlt}, ${aFirma}, null, ${firmaK}, null),
      (${randomUUID()}, ${dealAlt}, ${aDatum}, null, null, '2026-08-01'),
      (${randomUUID()}, ${dealAlt}, ${aStufe}, ${stDone}, null, null)`;
    await sql`insert into deal_employees (id, deal_record_id, employee_id, planned_drive_minutes, planned_work_minutes, confirmed_at, ist_gefahren) values
      (gen_random_uuid()::text, ${dealAlt}, ${imad}, 30, 120, now(), false)`;
    const vorher = await anzahl("employee_ledger");
    const f = await fehlerVon(w.geldWerkzeug(ctx, "crm_lohn_buchen", { auftrag: dealAlt, person: "Imad", istGefahren: true, nachbuchen: true, dryRun: false }));
    expect(f.code).toBe("ALTAUFTRAG");
    const [de] = await sql`select ist_gefahren from deal_employees where deal_record_id = ${dealAlt} and employee_id = ${imad}`;
    expect(de.ist_gefahren).toBe(false);
    expect(await anzahl("employee_ledger")).toBe(vorher);
  });
});

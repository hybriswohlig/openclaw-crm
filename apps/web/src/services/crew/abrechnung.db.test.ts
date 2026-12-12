import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * „Meine Abrechnungen“ (Lohn P2) gegen eine Wegwerf-Datenbank mit dem ganzen
 * Schema: Saldo je Firma, Buchungen mit Rechenbasis und Zuordnungen,
 * Sammelauszahlung, Altsaldo, Firmengeld. Nur eigene Daten: eine zweite Person
 * und ein fremder Workspace tauchen nie auf. Nur mit GELD_TEST_DATABASE_URL.
 */
const url = process.env.GELD_TEST_DATABASE_URL;

vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const pg = (await import("postgres")).default;
  const schema = await import("@/db/schema");
  const client = pg(process.env.GELD_TEST_DATABASE_URL ?? "postgres://ungenutzt@127.0.0.1:1/x", { max: 4, onnotice: () => {} });
  return { db: drizzle(client, { schema }), __client: client };
});
vi.mock("../wartet", () => ({ aktualisiereWartet: async () => {}, aktualisiereWartetNachBesuch: async () => {}, setzeStufeBetreten: async () => {} }));
vi.mock("../activity-events", () => ({ emitEvent: async () => {} }));

import type { CrewKontext } from "./auth";
import { crewAbrechnung, crewBuchungen, crewFirmengeld } from "./abrechnung";
import { auszahlungBuchen, sammelAuszahlungBuchen } from "../auszahlung";
import { geldortBestandCents } from "../geld-bewegungen";
import { kontoBuchen } from "../konto-buchung";
import { CrewCashResponse, CrewMoneyEntriesResponse, CrewMoneySummaryResponse } from "@/lib/crew/contract";

afterAll(async () => {
  const mod = (await import("@/db")) as { __client?: { end: (opts?: { timeout?: number }) => Promise<void> } };
  await mod.__client?.end({ timeout: 5 });
});

const alle = { von: null, bis: null, ab: 0, limit: 100 };

describe.skipIf(!url)("Meine Abrechnungen auf Postgres", { timeout: 60_000 }, () => {
  let sql: postgres.Sql;
  const ws = randomUUID();
  const fremdWs = randomUUID();
  const [ocObj, dealObj] = [randomUUID(), randomUUID()];
  const [ocName, dealName, dealDatum, dealAdresse, dealFirma] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const kottke = randomUUID();
  const ceylan = randomUUID();
  const deal = randomUUID();
  const dealCeylan = randomUUID();
  const bank = randomUUID();
  const paypal = randomUUID();
  const barkasse = randomUUID();
  const ich = randomUUID();
  const ali = randomUUID();
  const hasan = randomUUID();
  const fremd = randomUUID();
  let k: CrewKontext;
  let meinOrt: string;

  beforeAll(async () => {
    sql = postgres(url!, { max: 2, onnotice: () => {} });
    for (const w of [ws, fremdWs]) await sql`insert into workspaces (id, name, slug) values (${w}, 'Abrechnung', ${`t-${w}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen'), (${dealObj}, ${ws}, 'deals', 'Deal', 'Deals')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${ocName}, ${ocObj}, 'name', 'Name', 'text'),
      (${dealName}, ${dealObj}, 'name', 'Name', 'text'),
      (${dealDatum}, ${dealObj}, 'move_date', 'Datum', 'date'),
      (${dealAdresse}, ${dealObj}, 'move_from_address', 'Von', 'text'),
      (${dealFirma}, ${dealObj}, 'operating_company', 'Firma', 'record_reference')`;
    await sql`insert into records (id, object_id) values (${kottke}, ${ocObj}), (${ceylan}, ${ocObj}), (${deal}, ${dealObj}), (${dealCeylan}, ${dealObj})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value) values
      (${randomUUID()}, ${kottke}, ${ocName}, 'Kottke Umzüge GmbH'),
      (${randomUUID()}, ${ceylan}, ${ocName}, 'Ceylan Operations'),
      (${randomUUID()}, ${deal}, ${dealName}, 'Umzug Familie Geheimname'),
      (${randomUUID()}, ${deal}, ${dealAdresse}, ${JSON.stringify({ line1: "Geheimstraße 7", postcode: "70173", city: "Stuttgart" })})`;
    await sql`insert into record_values (id, record_id, attribute_id, date_value) values (${randomUUID()}, ${deal}, ${dealDatum}, '2026-12-14')`;
    await sql`insert into record_values (id, record_id, attribute_id, referenced_record_id) values
      (${randomUUID()}, ${deal}, ${dealFirma}, ${kottke}), (${randomUUID()}, ${dealCeylan}, ${dealFirma}, ${ceylan})`;
    for (const [id, name, w] of [
      [ich, "Mehmet Demir", ws],
      [ali, "Ali Yılmaz", ws],
      [hasan, "Hasan Kaya", ws],
      [fremd, "Fremde Person", fremdWs],
    ] as const) {
      await sql`insert into employees (id, workspace_id, name, hourly_rate, rate_work_cents, rate_drive_cents) values (${id}, ${w}, ${name}, '20.00', 2000, 1500)`;
    }
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, start_datum, created_at) values
      (${bank}, ${ws}, ${kottke}, 'bank', 'Bankkonto FINOM', '2026-12-12', '2026-12-12 20:00:00'),
      (${paypal}, ${ws}, ${kottke}, 'paypal', 'PayPal', '2026-12-12', '2026-12-12 20:00:00'),
      (${barkasse}, ${ws}, ${kottke}, 'bar', 'Barkasse Kottke (liegt bei Ceylan)', '2026-12-12', '2026-12-12 20:00:00')`;
    meinOrt = randomUUID();
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, employee_id, start_datum) values
      (${meinOrt}, ${ws}, ${kottke}, 'person', 'Bargeld bei Mehmet Demir', ${ich}, '2026-12-12')`;

    // Altzeilen vor dem Start und das Übertragspaar (wie geld-start).
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, deal_record_id, description, created_at) values
      (${randomUUID()}, ${ws}, ${ich}, '2026-10-01', 'earning', '300.00', ${deal}, 'Lohn alt', '2026-10-01 10:00:00'),
      (${randomUUID()}, ${ws}, ${ich}, '2026-11-01', 'payment', '100.00', null, 'Auszahlung alt', '2026-11-01 10:00:00')`;
    await sql`update employee_ledger set operating_company_id = ${kottke} where employee_id = ${ich} and deal_record_id is null and quelle is null`;
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, description, created_at) values
      (${randomUUID()}, ${ws}, ${ich}, '2026-12-12', 'earning', '-200.00', ${kottke}, 'korrektur', 'Übertrag Altsaldo (Gegenbuchung)', '2026-12-12 21:00:00'),
      (${randomUUID()}, ${ws}, ${ich}, '2026-12-12', 'earning', '200.00', ${kottke}, 'uebertrag', 'Altsaldo bis 12.12.2026', '2026-12-12 21:00:00')`;

    // Lohn am Auftrag mit Rechenbasis, Spritgeld, Lohn bei Ceylan.
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, deal_record_id, quelle, description, notes, basis) values
      (${randomUUID()}, ${ws}, ${ich}, '2026-12-14', 'earning', '170.00', ${kottke}, ${deal}, 'lohn', 'Lohn Umzug Familie Geheimname', 'Kunde zahlt schlecht, Marge 41 %',
        ${sql.json({ art: "stunden", arbeitMin: 360, fahrtMin: 120, satzArbeitCents: 2000, satzFahrtCents: 2500, herkunft: "stempel" })})`;
    // Eigene Anweisung: später angelegt, also nach dem Lohn gedeckt.
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, deal_record_id, quelle, description, basis) values
      (${randomUUID()}, ${ws}, ${ich}, '2026-12-14', 'earning', '15.00', ${kottke}, ${deal}, 'spritgeld', 'Spritgeld', ${sql.json({ art: "pauschale", betragCents: 1500 })})`;
    await kontoBuchen(ws, { art: "lohn", employeeId: ich, firmaId: ceylan, datum: "2026-12-15", betragCents: 9000 }, "u1");

    // Sammelauszahlung über Ali (PayPal) deckt den Altsaldo zuerst, dann den Lohn.
    await sammelAuszahlungBuchen(ws, { empfaengerEmployeeId: ali, firmaId: kottke, datum: "2026-12-16", geldortId: paypal, teile: [
      { employeeId: ali, betragCents: 20000 },
      { employeeId: ich, betragCents: 30000 },
      { employeeId: hasan, betragCents: 15000 },
    ] }, "u1");
    // Ali und Hasan haben eigene Zeilen, die nie auftauchen dürfen.
    await kontoBuchen(ws, { art: "lohn", employeeId: ali, firmaId: kottke, datum: "2026-12-14", betragCents: 77700 }, "u1");
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, quelle) values (${randomUUID()}, ${fremdWs}, ${fremd}, '2026-12-14', 'earning', '555.55', 'lohn')`;

    // Bargeld: kassiert 800, eigener Lohn 50 daraus (Ceylan-Lohn wird nicht berührt), Ali 120 bar daraus, 500 abgegeben.
    await sql`insert into payments (id, workspace_id, deal_record_id, operating_company_id, date, amount, geldort_id, quelle, employee_id, tax_treatment) values
      (${randomUUID()}, ${ws}, ${deal}, ${kottke}, '2026-12-14', '800.00', ${meinOrt}, 'mitarbeiter', ${ich}, 'betriebseinnahme')`;
    await auszahlungBuchen(ws, { employeeId: ich, firmaId: kottke, betragCents: 5000, datum: "2026-12-14", geldortId: meinOrt }, "u1");
    await auszahlungBuchen(ws, { employeeId: ali, firmaId: kottke, betragCents: 12000, datum: "2026-12-14", geldortId: meinOrt }, "u1");
    await sql`insert into geld_umbuchungen (id, workspace_id, datum, betrag_cents, von_geldort_id, nach_geldort_id, art) values
      (${randomUUID()}, ${ws}, '2026-12-15', 50000, ${meinOrt}, ${barkasse}, 'abgabe')`;

    k = { workspaceId: ws, linkId: "l1", employee: { id: ich, name: "Mehmet Demir", locale: "de", canDriveSprinter: false, rateWorkCents: 2000, rateDriveCents: 1500 } };
  });

  afterAll(async () => {
    if (!sql) return;
    for (const w of [ws, fremdWs]) {
      await sql`delete from ledger_zuordnungen where workspace_id = ${w}`;
      await sql`update employee_ledger set storniert_von_id = null, ersetzt_id = null where workspace_id = ${w}`;
      await sql`delete from employee_ledger where workspace_id = ${w}`;
      await sql`delete from geld_umbuchungen where workspace_id = ${w}`;
      await sql`delete from payments where workspace_id = ${w}`;
      await sql`delete from geldorte where workspace_id = ${w}`;
      await sql`delete from employees where workspace_id = ${w}`;
    }
    await sql`delete from record_values where record_id in (${kottke}, ${ceylan}, ${deal}, ${dealCeylan})`;
    await sql`delete from records where id in (${kottke}, ${ceylan}, ${deal}, ${dealCeylan})`;
    await sql`delete from attributes where object_id in (${ocObj}, ${dealObj})`;
    await sql`delete from objects where id in (${ocObj}, ${dealObj})`;
    for (const w of [ws, fremdWs]) await sql`delete from workspaces where id = ${w}`;
    await sql.end({ timeout: 5 });
  });

  it("Saldo je Firma und gesamt, offene Forderungen, Firmengeld; passt zum Vertrag", async () => {
    const s = await crewAbrechnung(k);
    CrewMoneySummaryResponse.parse({ summary: s });
    // Kottke: Altsaldo 200 + Lohn 170 + Sprit 15 − Sammel 300 − eigener Lohn bar 50 = 35. Ceylan: 90.
    expect(s.started).toBe(true);
    expect(s.balances).toEqual([
      { company: "kottke", balanceCents: 3500, openCents: 3500 },
      { company: "ruempeltuerken", balanceCents: 9000, openCents: 9000 },
    ]);
    expect(s.totalCents).toBe(12500);
    expect(s.openCents).toBe(12500);
    // 800 kassiert − 50 eigener Lohn − 120 an Ali − 500 abgegeben = 130.
    expect(s.cash).toEqual([{ company: "kottke", amountCents: 13000 }]);
    expect(s.cashTotalCents).toBe(13000);
    expect(await geldortBestandCents((await import("@/db")).db, ws, meinOrt)).toBe(13000);
  });

  it("Buchungen: Rechenbasis, Auftrag nur Tag und Ort, Sammelauszahlung über Ali, Altsaldo als eine Zeile", async () => {
    const r = await crewBuchungen(k, alle);
    CrewMoneyEntriesResponse.parse(r);
    const e = r.entries;
    expect(e.reduce((s, x) => s + x.amountCents, 0)).toBe(12500);
    const arten = e.map((x) => x.kind).sort();
    expect(arten).toEqual(["carryover", "fuel", "payout", "payout", "wage", "wage"]);
    const lohn = e.find((x) => x.kind === "wage" && x.company === "kottke")!;
    expect(lohn.basis).toEqual({ kind: "hours", workMinutes: 360, driveMinutes: 120, rateWorkCents: 2000, rateDriveCents: 2500, source: "clock" });
    expect(lohn.job).toEqual({ date: "2026-12-14", town: "Stuttgart", district: "70173", type: "move" });
    const sammel = e.find((x) => x.payout?.method === "paypal")!;
    expect(sammel.amountCents).toBe(-30000);
    expect(sammel.payout).toMatchObject({ via: "Ali", advanceCents: 0 });
    expect(sammel.payout!.covers.map((c) => [c.kind, c.amountCents])).toEqual([
      ["carryover", 20000],
      ["wage", 10000],
    ]);
    const bar = e.find((x) => x.payout?.method === "firmengeld")!;
    expect(bar.amountCents).toBe(-5000);
    const alt = e.find((x) => x.kind === "carryover")!;
    expect(alt).toMatchObject({ until: "2026-12-12", amountCents: 20000, openCents: 0 });
    expect(e.some((x) => x.legacy)).toBe(false);
  });

  it("nie fremde Daten: keine Kundennamen, Adressen, Notizen, Geldort-Namen, keine anderen Personen", async () => {
    const text = JSON.stringify([await crewAbrechnung(k), await crewBuchungen(k, alle), await crewFirmengeld(k, alle)]);
    for (const verboten of ["Geheimname", "Geheimstraße", "Marge", "zahlt schlecht", "FINOM", "Barkasse", "PayPal", "Bargeld bei", "Hasan", "Yılmaz", ali, hasan, fremd, kottke, ceylan, bank, barkasse, meinOrt, ws]) {
      expect(text).not.toContain(verboten);
    }
  });

  it("Zeitraum und Seiten", async () => {
    const dez15 = await crewBuchungen(k, { von: "2026-12-15", bis: "2026-12-16", ab: 0, limit: 100 });
    expect(dez15.entries.map((x) => x.date).sort()).toEqual(["2026-12-15", "2026-12-16"]);
    const a = await crewBuchungen(k, { ...alle, limit: 4 });
    expect(a.entries).toHaveLength(4);
    expect(a.next).toBe("4");
    const b = await crewBuchungen(k, { ...alle, ab: 4, limit: 4 });
    expect(b.entries).toHaveLength(2);
    expect(b.next).toBeNull();
    expect(new Set([...a.entries, ...b.entries].map((x) => x.id)).size).toBe(6);
  });

  it("Firmengeld: kassiert bei Auftrag, eigener Lohn, Kollege ohne Namen, abgegeben", async () => {
    const r = await crewFirmengeld(k, alle);
    CrewCashResponse.parse(r);
    expect(r.movements.map((m) => [m.kind, m.amountCents]).sort()).toEqual(
      [
        ["collected", 80000],
        ["handed_in", -50000],
        ["paid_colleague", -12000],
        ["paid_self", -5000],
      ].sort(),
    );
    expect(r.movements.find((m) => m.kind === "collected")!.job).toMatchObject({ town: "Stuttgart", date: "2026-12-14" });
    expect(r.cashTotalCents).toBe(13000);
  });

  it("fremder Workspace oder andere Person: leer", async () => {
    const fremdK = { ...k, workspaceId: fremdWs };
    expect((await crewBuchungen(fremdK, alle)).entries).toEqual([]);
    expect((await crewAbrechnung(fremdK)).balances).toEqual([]);
    const hasanK = { ...k, employee: { ...k.employee, id: hasan } };
    const h = await crewBuchungen(hasanK, alle);
    expect(h.entries.map((x) => [x.kind, x.amountCents, x.payout?.via])).toEqual([["advance", -15000, "Ali"]]);
    expect((await crewFirmengeld(hasanK, alle)).movements).toEqual([]);
  });

  it("vor dem Start: started false, Altzeilen einzeln", async () => {
    const w = randomUUID();
    const p = randomUUID();
    await sql`insert into workspaces (id, name, slug) values (${w}, 'Ohne Start', ${`t-${w}`})`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${p}, ${w}, 'Neu', '20.00')`;
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, payment_method) values
      (${randomUUID()}, ${w}, ${p}, '2026-11-01', 'earning', '50.00', null), (${randomUUID()}, ${w}, ${p}, '2026-11-02', 'payment', '20.00', 'cash')`;
    try {
      const pk = { ...k, workspaceId: w, employee: { ...k.employee, id: p } };
      const s = await crewAbrechnung(pk);
      expect(s).toMatchObject({ started: false, totalCents: 3000, openCents: 0, cash: [], cashTotalCents: 0 });
      expect(s.balances).toEqual([{ company: null, balanceCents: 3000, openCents: 0 }]);
      const e = (await crewBuchungen(pk, alle)).entries;
      expect(e.map((x) => [x.kind, x.legacy, x.payout?.method ?? null])).toEqual([
        ["payout", true, "bar"],
        ["wage", true, null],
      ]);
    } finally {
      await sql`delete from employee_ledger where workspace_id = ${w}`;
      await sql`delete from employees where workspace_id = ${w}`;
      await sql`delete from workspaces where id = ${w}`;
    }
  });

  it("K1: keine internen IDs (Geldort, Firma, Zeilen anderer) in den IDs, auch mit Startbestand und Altsaldo-Rest", async () => {
    const p = randomUUID();
    const ort = randomUUID();
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${p}, ${ws}, 'Rest Person', '20.00')`;
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, employee_id, start_datum, startbestand_cents) values
      (${ort}, ${ws}, ${kottke}, 'person', 'Bargeld bei Rest Person', ${p}, '2026-12-12', 1500)`;
    // Altzeilen 300, Übertrag nur 250: Rest 50 als „ältere Buchungen“.
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, description, created_at) values
      (${randomUUID()}, ${ws}, ${p}, '2026-11-01', 'earning', '300.00', ${kottke}, 'alt', '2026-11-01 10:00:00')`;
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, description, created_at) values
      (${randomUUID()}, ${ws}, ${p}, '2026-12-12', 'earning', '-250.00', ${kottke}, 'korrektur', 'Übertrag Altsaldo (Gegenbuchung)', '2026-12-12 21:00:00'),
      (${randomUUID()}, ${ws}, ${p}, '2026-12-12', 'earning', '250.00', ${kottke}, 'uebertrag', 'Altsaldo bis 12.12.2026', '2026-12-12 21:00:00')`;
    // Ein Kollege bekommt Lohn aus dem Firmengeld der Person.
    const kollegenZeile = (await auszahlungBuchen(ws, { employeeId: ali, firmaId: kottke, betragCents: 500, datum: "2026-12-14", geldortId: ort }, "u1")).ledgerId;
    const pk = { ...k, employee: { ...k.employee, id: p } };
    const e = await crewBuchungen(pk, alle);
    expect(e.entries.find((x) => x.kind === "older")).toMatchObject({ amountCents: 5000 });
    const c = await crewFirmengeld(pk, alle);
    expect(c.movements.map((m) => m.kind).sort()).toEqual(["paid_colleague", "start"]);
    expect(c.cashTotalCents).toBe(1000);
    const ids = [...e.entries.map((x) => x.id), ...c.movements.map((m) => m.id)].join(" ");
    for (const intern of [ort, kottke, ceylan, ws, kollegenZeile, ali]) expect(ids).not.toContain(intern);
    // Stabil: derselbe Aufruf gibt dieselben IDs.
    expect((await crewFirmengeld(pk, alle)).movements.map((m) => m.id)).toEqual(c.movements.map((m) => m.id));
    await sql`delete from ledger_zuordnungen where auszahlung_id = ${kollegenZeile}`;
    await sql`delete from employee_ledger where id = ${kollegenZeile} or employee_id = ${p}`;
    await sql`delete from geldorte where id = ${ort}`;
    await sql`delete from employees where id = ${p}`;
  });
});

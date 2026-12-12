import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * P3: Dubletten-Suche, Saldo je Firma und Kontodetails (Rechenbasis,
 * Zuordnungen) gegen eine Wegwerf-Datenbank, nur mit EINSATZ_TEST_DATABASE_URL.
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

describe.skipIf(!url)("Dubletten und Kontodetails auf Postgres", { timeout: 20_000 }, () => {
  let sql: postgres.Sql;
  let dub: typeof import("./dubletten");
  let konto: typeof import("./mitarbeiter-konto");
  let auszahlung: typeof import("./auszahlung");
  let umbuchung: typeof import("./umbuchung");
  let financial: typeof import("./financial");
  const ws = randomUUID();
  const fremdWs = randomUUID();
  const ocObj = randomUUID();
  const [firmaK, firmaC] = [randomUUID(), randomUUID()];
  const [bar, bank] = [randomUUID(), randomUUID()];
  const [mehmet, yusuf] = [randomUUID(), randomUUID()];

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Dubletten-Test', ${`t-${ws}`}), (${fremdWs}, 'Fremd', ${`t-${fremdWs}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${ocObj}), (${firmaC}, ${ocObj})`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${mehmet}, ${ws}, 'Mehmet', '20.00'), (${yusuf}, ${ws}, 'Yusuf', '20.00')`;
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, start_datum, created_at) values
      (${bar}, ${ws}, ${firmaK}, 'bar', 'Barkasse Kottke', '2026-01-01', '2026-11-01T00:00:00Z'),
      (${bank}, ${ws}, ${firmaC}, 'bank', 'Bank Ceylan', '2026-01-01', '2026-11-01T00:00:00Z')`;
    dub = await import("./dubletten");
    konto = await import("./mitarbeiter-konto");
    auszahlung = await import("./auszahlung");
    umbuchung = await import("./umbuchung");
    financial = await import("./financial");
  });

  afterAll(async () => {
    if (sql) {
      await sql`delete from ledger_zuordnungen where workspace_id in (${ws}, ${fremdWs})`;
      await sql`delete from employee_ledger where workspace_id in (${ws}, ${fremdWs})`;
      await sql`delete from geld_umbuchungen where workspace_id in (${ws}, ${fremdWs})`;
      await sql`delete from expenses where workspace_id in (${ws}, ${fremdWs})`;
      await sql`delete from geldorte where workspace_id in (${ws}, ${fremdWs})`;
      await sql`delete from workspaces where id in (${ws}, ${fremdWs})`;
      await sql.end({ timeout: 5 });
    }
    await h.client?.end({ timeout: 5 });
  });

  it("findet die gleiche Auszahlung am selben Tag, aber keine stornierte und keine abweichende", async () => {
    const e = { employeeId: mehmet, firmaId: firmaK, betragCents: 20000, datum: "2026-12-03", geldortId: bar };
    expect(await dub.auszahlungDubletten(ws, e)).toEqual([]);
    const a = await auszahlung.auszahlungBuchen(ws, e, null);
    expect(await dub.auszahlungDubletten(ws, e)).toEqual([a.ledgerId]);
    expect(await dub.auszahlungDubletten(ws, { ...e, datum: "2026-12-04" })).toEqual([]);
    expect(await dub.auszahlungDubletten(ws, { ...e, betragCents: 20001 })).toEqual([]);
    expect(await dub.auszahlungDubletten(fremdWs, e)).toEqual([]);
    await auszahlung.auszahlungStornieren(ws, a.ledgerId, null);
    expect(await dub.auszahlungDubletten(ws, e)).toEqual([]);
  });

  it("findet gleiche Umbuchung und gleiche Ausgabe", async () => {
    const u = { art: "abhebung" as const, betragCents: 5000, datum: "2026-12-03", vonGeldortId: null, nachGeldortId: bar };
    expect(await dub.umbuchungDubletten(ws, u)).toEqual([]);
    const { id } = await umbuchung.umbuchungBuchen(ws, u, null);
    expect(await dub.umbuchungDubletten(ws, u)).toEqual([id]);
    expect(await dub.umbuchungDubletten(ws, { ...u, vonGeldortId: bank })).toEqual([]);

    const x = { firmaId: firmaK, betragCents: 1999, datum: "2026-12-03", geldortId: bar, kategorie: "fuel", dealId: null };
    expect(await dub.ausgabeDubletten(ws, x)).toEqual([]);
    const row = await financial.createCompanyBooking(ws, { type: "expense", operatingCompanyId: firmaK, date: "2026-12-03", amount: "19.99", category: "fuel", geldortId: bar });
    expect(await dub.ausgabeDubletten(ws, x)).toEqual([row.id]);
    expect(await dub.ausgabeDubletten(ws, { ...x, kategorie: "other" })).toEqual([]);
  });

  it("Bußgeld ist auch als Firmenbuchung nie abziehbar", async () => {
    const row = await financial.createCompanyBooking(ws, { type: "expense", operatingCompanyId: firmaK, date: "2026-12-05", amount: "30.00", category: "fines", taxTreatment: "voll" });
    expect(row.taxTreatment).toBe("nicht");
    expect(row.receiptNumber).toBeNull();
  });

  it("Saldo je Firma und Kontodetails mit Rechenbasis und Zuordnung", async () => {
    const lohnId = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, description, basis)
      values (${lohnId}, ${ws}, ${yusuf}, '2026-12-01', 'earning', '120.00', ${firmaK}, 'lohn', 'Lohn Umzug Jonas',
        ${sql.json({ art: "pauschale", betragCents: 12000 })})`;
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, description)
      values (${randomUUID()}, ${ws}, ${yusuf}, '2026-12-01', 'earning', '40.00', ${firmaC}, 'lohn', 'Lohn Ceylan')`;
    const a = await auszahlung.auszahlungBuchen(ws, { employeeId: yusuf, firmaId: firmaK, betragCents: 10000, datum: "2026-12-02", geldortId: bar }, null);

    const salden = await konto.saldoJeFirma(ws, yusuf);
    expect(Object.fromEntries(salden)).toEqual({ [firmaK]: 2000, [firmaC]: 4000 });

    const d = await konto.ladeKontoDetails(ws, yusuf);
    expect(d.basis.get(lohnId)).toEqual({ art: "pauschale", betragCents: 12000 });
    expect(d.zuordnungen.get(a.ledgerId)).toEqual([{ forderungId: lohnId, betragCents: 10000, text: "Lohn Umzug Jonas", dealId: null }]);
    expect((await konto.ladeKontoDetails(fremdWs, yusuf)).zuordnungen.size).toBe(0);
  });
});

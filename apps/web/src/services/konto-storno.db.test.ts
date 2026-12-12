import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Storno von Sachbezug, Erstattung und Lohn ohne Auftrag im Mitarbeiterkonto
 * (P1b, Fixwelle 1) gegen eine Wegwerf-Datenbank. Nur mit EINSATZ_TEST_DATABASE_URL.
 */
const url = process.env.EINSATZ_TEST_DATABASE_URL;

vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const pg = (await import("postgres")).default;
  const schema = await import("@/db/schema");
  const client = pg(process.env.EINSATZ_TEST_DATABASE_URL ?? "postgres://ungenutzt@127.0.0.1:1/x", { max: 4, onnotice: () => {} });
  return { db: drizzle(client, { schema }), __client: client };
});
vi.mock("./wartet", () => ({ aktualisiereWartet: async () => {}, aktualisiereWartetNachBesuch: async () => {}, setzeStufeBetreten: async () => {} }));
vi.mock("./activity-events", () => ({ emitEvent: async () => {} }));

import { auszahlungBuchen, offeneForderungen } from "./auszahlung";
import { kontoBuchen } from "./konto-buchung";
import { kontoBuchungStornieren } from "./konto-storno";

afterAll(async () => {
  const mod = (await import("@/db")) as { __client?: { end: (opts?: { timeout?: number }) => Promise<void> } };
  await mod.__client?.end({ timeout: 5 });
});

async function fehlerCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    return (err as { code?: string }).code ?? (err as Error).message;
  }
  return "kein Fehler";
}

describe.skipIf(!url)("Storno im Mitarbeiterkonto auf Postgres", { timeout: 30_000 }, () => {
  let sql: postgres.Sql;
  const ws = randomUUID();
  const [ocObj, dealObj] = [randomUUID(), randomUUID()];
  const firma = randomUUID();
  const deal = randomUUID();
  const bank = randomUUID();
  const neuePerson = async () => {
    const id = randomUUID();
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${id}, ${ws}, 'Person', '20.00')`;
    return id;
  };
  const saldo = async (p: string) =>
    Number(
      (
        await sql`select coalesce(sum(case when kind in ('earning','reimbursement') then amount else -amount end), 0)::numeric(14,2)::text as s
                   from employee_ledger where employee_id = ${p}`
      )[0].s,
    );
  const zuordnungen = async (p: string) =>
    (await sql`select z.auszahlung_id, z.forderung_id, z.betrag_cents from ledger_zuordnungen z join employee_ledger l on l.id = z.forderung_id where l.employee_id = ${p} order by z.betrag_cents`).map(
      (z) => [z.auszahlung_id, z.forderung_id, z.betrag_cents],
    );

  beforeAll(async () => {
    sql = postgres(url!, { max: 2, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Konto-Storno', ${`t-${ws}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen'), (${dealObj}, ${ws}, 'deals', 'Deal', 'Deals')`;
    await sql`insert into records (id, object_id) values (${firma}, ${ocObj}), (${deal}, ${dealObj})`;
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, start_datum) values (${bank}, ${ws}, ${firma}, 'bank', 'Bank', '2026-01-01')`;
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from ledger_zuordnungen where workspace_id = ${ws}`;
    await sql`update employee_ledger set storniert_von_id = null, ersetzt_id = null where workspace_id = ${ws}`;
    await sql`delete from employee_ledger where workspace_id = ${ws}`;
    await sql`delete from geldorte where workspace_id = ${ws}`;
    await sql`delete from employees where workspace_id = ${ws}`;
    await sql`delete from records where id in (${firma}, ${deal})`;
    await sql`delete from workspaces where id = ${ws}`;
    await sql.end({ timeout: 5 });
  });

  it("Sachbezug: Gegenzeile, Zuordnung fällt weg, Lohn wieder offen, Saldo zurück, nichts gelöscht", async () => {
    const p = await neuePerson();
    const lohn = await kontoBuchen(ws, { art: "lohn", employeeId: p, firmaId: firma, datum: "2026-12-01", betragCents: 10000 }, "u1");
    const s = await kontoBuchen(ws, { art: "sachbezug", employeeId: p, firmaId: firma, datum: "2026-12-02", betragCents: 100000 - 97000 }, "u1");
    expect((await offeneForderungen(ws, p, firma)).map((f) => f.offenCents)).toEqual([7000]);
    const vorher = await saldo(p);

    const r = await kontoBuchungStornieren(ws, s.ledgerId, "u1", { grund: "falscher Betrag" });
    expect(r.art).toBe("sachbezug");
    const [gegen] = await sql`select kind, quelle, amount::text, ersetzt_id, notes, date::text from employee_ledger where id = ${r.gegenId}`;
    expect(gegen).toMatchObject({ kind: "in_kind", quelle: "korrektur", amount: "-30.00", ersetzt_id: s.ledgerId, notes: "falscher Betrag", date: "2026-12-02" });
    const [orig] = await sql`select storniert_von_id, amount::text from employee_ledger where id = ${s.ledgerId}`;
    expect(orig).toMatchObject({ storniert_von_id: r.gegenId, amount: "30.00" });
    expect(await zuordnungen(p)).toEqual([]);
    expect((await offeneForderungen(ws, p, firma)).map((f) => [f.id, f.offenCents])).toEqual([[lohn.ledgerId, 10000]]);
    expect(await saldo(p)).toBe(vorher + 30);

    expect(await fehlerCode(kontoBuchungStornieren(ws, s.ledgerId, "u1"))).toBe("SCHON_STORNIERT");
    expect(await fehlerCode(kontoBuchungStornieren(ws, r.gegenId!, "u1"))).toBe("NICHT_STORNIERBAR");
  });

  it("Erstattung: Zuordnung der Auszahlung fällt weg und geht auf anderen offenen Lohn", async () => {
    const p = await neuePerson();
    const e = await kontoBuchen(ws, { art: "erstattung", employeeId: p, firmaId: firma, datum: "2026-12-01", betragCents: 2500 }, "u1");
    const a = await auszahlungBuchen(ws, { employeeId: p, firmaId: firma, betragCents: 2500, datum: "2026-12-02", geldortId: bank }, "u1");
    expect(await zuordnungen(p)).toEqual([[a.ledgerId, e.ledgerId, 2500]]);
    const lohn = await kontoBuchen(ws, { art: "lohn", employeeId: p, firmaId: firma, datum: "2026-12-03", betragCents: 4000 }, "u1");

    const r = await kontoBuchungStornieren(ws, e.ledgerId, "u1");
    expect(r.art).toBe("erstattung");
    // Die 25 € der Auszahlung sind jetzt Vorschuss und gehen auf den Lohn.
    expect(await zuordnungen(p)).toEqual([[a.ledgerId, lohn.ledgerId, 2500]]);
    expect((await offeneForderungen(ws, p, firma)).map((f) => f.offenCents)).toEqual([1500]);
  });

  it("Lohn ohne Auftrag über die Lohn-Gegenbuchung, Lohn am Auftrag und Auszahlung nicht", async () => {
    const p = await neuePerson();
    const l = await kontoBuchen(ws, { art: "lohn", employeeId: p, firmaId: firma, datum: "2026-12-01", arbeitMin: 60 }, "u1");
    expect((await kontoBuchungStornieren(ws, l.ledgerId, "u1")).art).toBe("lohn");
    const [z] = await sql`select storniert_von_id from employee_ledger where id = ${l.ledgerId}`;
    expect(z.storniert_von_id).not.toBeNull();
    expect(await saldo(p)).toBe(0);

    const amAuftrag = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, deal_record_id, quelle)
      values (${amAuftrag}, ${ws}, ${p}, '2026-12-01', 'earning', '50.00', ${firma}, ${deal}, 'lohn')`;
    expect(await fehlerCode(kontoBuchungStornieren(ws, amAuftrag, "u1"))).toBe("NICHT_STORNIERBAR");
    const a = await auszahlungBuchen(ws, { employeeId: p, firmaId: firma, betragCents: 100, datum: "2026-12-02", geldortId: bank }, "u1");
    expect(await fehlerCode(kontoBuchungStornieren(ws, a.ledgerId, "u1"))).toBe("NICHT_STORNIERBAR");
    expect(await fehlerCode(kontoBuchungStornieren(randomUUID(), l.ledgerId, "u1"))).toBe("NICHT_GEFUNDEN");
  });

  it("Auslage mit Ausgabe aus dem Portal: Storno nimmt Gutschrift und Ausgabe zurück (Lohn P2)", async () => {
    const p = await neuePerson();
    const ausgabe = randomUUID();
    await sql`insert into expenses (id, workspace_id, date, amount, category, deal_record_id, bezahlt_von_employee_id) values (${ausgabe}, ${ws}, '2026-12-01', '12.00', 'fuel', ${deal}, ${p})`;
    const id = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, expense_id)
      values (${id}, ${ws}, ${p}, '2026-12-01', 'reimbursement', '12.00', ${firma}, 'auslage', ${ausgabe})`;
    const r = await kontoBuchungStornieren(ws, id, "u1");
    expect(r.art).toBe("erstattung");
    const [gegenAusgabe] = await sql`select id, amount::text, bezahlt_von_employee_id from expenses where storno_von_expense_id = ${ausgabe}`;
    expect(gegenAusgabe).toMatchObject({ amount: "-12.00", bezahlt_von_employee_id: p });
    const [gegen] = await sql`select expense_id, amount::text from employee_ledger where id = ${r.gegenId}`;
    expect(gegen).toMatchObject({ expense_id: gegenAusgabe.id, amount: "-12.00" });
    expect(await saldo(p)).toBe(0);
    await sql`update employee_ledger set storniert_von_id = null where id = ${id}`;
    await sql`delete from employee_ledger where id in (${id}, ${r.gegenId})`;
    await sql`delete from expenses where id = ${gegenAusgabe.id}`;
    await sql`delete from expenses where id = ${ausgabe}`;
  });
});

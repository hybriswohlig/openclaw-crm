import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Lohn ohne Auftrag, Sachbezug und Erstattung im Mitarbeiterkonto (Lohn P1b)
 * gegen eine Wegwerf-Datenbank. Nur mit EINSATZ_TEST_DATABASE_URL.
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

import { LohnNichtEingerichtet } from "@/lib/geldorte";
import { personalkostenJeAuftrag } from "./auftragskosten";
import { auszahlungBuchen, offeneForderungen } from "./auszahlung";
import { kontoBuchen, type KontoBuchungEingabe } from "./konto-buchung";

afterAll(async () => {
  const mod = (await import("@/db")) as { __client?: { end: (opts?: { timeout?: number }) => Promise<void> } };
  await mod.__client?.end({ timeout: 5 });
});

async function fehlerCode(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof LohnNichtEingerichtet) return "NICHT_EINGERICHTET";
    return (err as { code?: string }).code ?? (err as Error).message;
  }
  return "kein Fehler";
}

describe.skipIf(!url)("Konto-Buchungen auf Postgres", { timeout: 30_000 }, () => {
  let sql: postgres.Sql;
  const ws = randomUUID();
  const ohneStart = randomUUID();
  const [ocObj, dealObj] = [randomUUID(), randomUUID()];
  const firmaK = randomUUID();
  const deal = randomUUID();
  const bank = randomUUID();
  const neuePerson = async (rate = 2000) => {
    const id = randomUUID();
    await sql`insert into employees (id, workspace_id, name, hourly_rate, rate_work_cents) values (${id}, ${ws}, 'Person', ${(rate / 100).toFixed(2)}, ${rate})`;
    return id;
  };
  const basis = (employeeId: string, x: Partial<KontoBuchungEingabe>): KontoBuchungEingabe => ({ art: "lohn", employeeId, firmaId: firmaK, datum: "2026-12-10", ...x });

  beforeAll(async () => {
    sql = postgres(url!, { max: 2, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Konto-Test', ${`t-${ws}`}), (${ohneStart}, 'Ohne Start', ${`t-${ohneStart}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen'), (${dealObj}, ${ws}, 'deals', 'Deal', 'Deals')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${ocObj}), (${deal}, ${dealObj})`;
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, start_datum) values (${bank}, ${ws}, ${firmaK}, 'bank', 'Bank', '2026-01-01')`;
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from ledger_zuordnungen where workspace_id in (${ws}, ${ohneStart})`;
    await sql`delete from employee_ledger where workspace_id in (${ws}, ${ohneStart})`;
    await sql`delete from geldorte where workspace_id in (${ws}, ${ohneStart})`;
    await sql`delete from employees where workspace_id in (${ws}, ${ohneStart})`;
    await sql`delete from records where id in (${firmaK}, ${deal})`;
    await sql`delete from workspaces where id in (${ws}, ${ohneStart})`;
    await sql.end({ timeout: 5 });
  });

  it("Lohn ohne Auftrag nach Stunden: Satz festgeschrieben, ohne Auftrag, mehrere erlaubt", async () => {
    const p = await neuePerson(2000);
    const a = await kontoBuchen(ws, basis(p, { arbeitMin: 450, notiz: "Bürotag" }), "u1");
    expect(a.betragCents).toBe(15000);
    const b = await kontoBuchen(ws, basis(p, { arbeitMin: 60 }), "u1");
    const zeilen = await sql`select id, kind, quelle, amount::text, deal_record_id, basis, notes, description from employee_ledger where employee_id = ${p} order by created_at, id`;
    expect(zeilen).toHaveLength(2);
    expect(zeilen[0]).toMatchObject({ id: a.ledgerId, kind: "earning", quelle: "lohn", amount: "150.00", deal_record_id: null, notes: "Bürotag", description: "Lohn ohne Auftrag" });
    expect(zeilen[0].basis).toMatchObject({ art: "stunden", arbeitMin: 450, fahrtMin: 0, satzArbeitCents: 2000, herkunft: "manuell" });
    expect(zeilen[1].id).toBe(b.ledgerId);
    expect((await offeneForderungen(ws, p, firmaK)).map((f) => f.offenCents)).toEqual([15000, 2000]);
  });

  it("Lohn als Betrag verrechnet offenen Vorschuss", async () => {
    const p = await neuePerson();
    await auszahlungBuchen(ws, { employeeId: p, firmaId: firmaK, betragCents: 5000, datum: "2026-12-01", geldortId: bank }, "u1");
    const r = await kontoBuchen(ws, basis(p, { betragCents: 12000 }), "u1");
    const [z] = await sql`select sum(betrag_cents)::int as s from ledger_zuordnungen where forderung_id = ${r.ledgerId}`;
    expect(z.s).toBe(5000);
    const [zeile] = await sql`select basis from employee_ledger where id = ${r.ledgerId}`;
    expect(zeile.basis).toEqual({ art: "pauschale", betragCents: 12000 });
  });

  it("Erstattung: offene Forderung und Kosten am Auftrag; Sachbezug begleicht Lohn und ist keine Kosten", async () => {
    const p = await neuePerson();
    const vorher = (await personalkostenJeAuftrag(ws, [deal])).get(deal)!;
    await kontoBuchen(ws, { art: "erstattung", employeeId: p, firmaId: firmaK, datum: "2026-12-02", betragCents: 2500, dealId: deal, notiz: "Parkticket" }, "u1");
    expect((await personalkostenJeAuftrag(ws, [deal])).get(deal)).toBe(vorher + 2500);
    const lohn = await kontoBuchen(ws, basis(p, { betragCents: 10000 }), "u1");

    const s = await kontoBuchen(ws, { art: "sachbezug", employeeId: p, firmaId: firmaK, datum: "2026-12-11", betragCents: 4000, notiz: "Handy" }, "u1");
    // Älteste Forderung zuerst: Erstattung 25 €, dann 15 € vom Lohn.
    expect(s.zugeordnetCents).toBe(4000);
    expect((await offeneForderungen(ws, p, firmaK)).map((f) => [f.id, f.offenCents])).toEqual([[lohn.ledgerId, 8500]]);
    const [z] = await sql`select kind, quelle, amount::text from employee_ledger where id = ${s.ledgerId}`;
    expect(z).toMatchObject({ kind: "in_kind", quelle: "sachbezug", amount: "40.00" });
    expect((await personalkostenJeAuftrag(ws, [deal])).get(deal)).toBe(vorher + 2500);
  });

  it("Firmenübersicht: Sachbezug zählt nicht als Personalkosten (W2, wie Marge und Statistik)", async () => {
    const { getFinancialOverview } = await import("./financial");
    const p = await neuePerson();
    const vorher = (await getFinancialOverview(ws, "2026-11")).summary.totalEmployeeCosts;
    await kontoBuchen(ws, { art: "lohn", employeeId: p, firmaId: firmaK, datum: "2026-11-20", betragCents: 30000 }, "u1");
    await kontoBuchen(ws, { art: "sachbezug", employeeId: p, firmaId: firmaK, datum: "2026-11-21", betragCents: 10000 }, "u1");
    const nachher = (await getFinancialOverview(ws, "2026-11")).summary.totalEmployeeCosts;
    expect(nachher - vorher).toBeCloseTo(300, 6);
  });

  it("Sachbezug-Rest wird mit dem nächsten Lohn verrechnet", async () => {
    const p = await neuePerson();
    const s = await kontoBuchen(ws, { art: "sachbezug", employeeId: p, firmaId: firmaK, datum: "2026-12-01", betragCents: 3000 }, "u1");
    expect(s.zugeordnetCents).toBe(0);
    const l = await kontoBuchen(ws, basis(p, { betragCents: 10000 }), "u1");
    const [z] = await sql`select auszahlung_id, betrag_cents from ledger_zuordnungen where forderung_id = ${l.ledgerId}`;
    expect(z).toMatchObject({ auszahlung_id: s.ledgerId, betrag_cents: 3000 });
  });

  it("Fehler: Form, unbekannte Person, Firma oder Auftrag, kein Satz, vor dem Start", async () => {
    const p = await neuePerson();
    expect(await fehlerCode(kontoBuchen(ws, basis(p, { betragCents: 100, arbeitMin: 60 }), "u1"))).toBe("BETRAG_ODER_STUNDEN");
    expect(await fehlerCode(kontoBuchen(ws, basis(p, {}), "u1"))).toBe("BETRAG_ODER_STUNDEN");
    expect(await fehlerCode(kontoBuchen(ws, basis(p, { arbeitMin: 25 * 60 }), "u1"))).toBe("STUNDEN_UNGUELTIG");
    expect(await fehlerCode(kontoBuchen(ws, { art: "sachbezug", employeeId: p, firmaId: firmaK, datum: "2026-12-01", arbeitMin: 60 }, "u1"))).toBe("BETRAG_ODER_STUNDEN");
    expect(await fehlerCode(kontoBuchen(ws, basis(randomUUID(), { betragCents: 100 }), "u1"))).toBe("PERSON_UNBEKANNT");
    expect(await fehlerCode(kontoBuchen(ws, { ...basis(p, { betragCents: 100 }), firmaId: randomUUID() }, "u1"))).toBe("FIRMA_UNBEKANNT");
    expect(await fehlerCode(kontoBuchen(ws, { art: "erstattung", employeeId: p, firmaId: firmaK, datum: "2026-12-01", betragCents: 100, dealId: randomUUID() }, "u1"))).toBe(
      "AUFTRAG_UNBEKANNT",
    );
    await sql`update employees set rate_work_cents = 0, hourly_rate = 0 where id = ${p}`;
    expect(await fehlerCode(kontoBuchen(ws, basis(p, { arbeitMin: 60 }), "u1"))).toBe("KEIN_SATZ");
    expect(await fehlerCode(kontoBuchen(ohneStart, basis(p, { betragCents: 100 }), "u1"))).toBe("NICHT_EINGERICHTET");
    expect((await sql`select count(*)::int as n from employee_ledger where employee_id = ${p}`)[0].n).toBe(0);
  });
});

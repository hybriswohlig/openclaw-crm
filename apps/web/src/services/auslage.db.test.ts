import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Auslage aus dem Portal mit Gutschrift (Lohn P2, Entwurf 4.5) gegen eine
 * Wegwerf-Datenbank: Ausgabe am Auftrag (privat ausgelegt, ohne Geldort) und
 * Zeile `auslage` im Konto mit `expense_id`, in einer Transaktion, nur nach
 * dem Start. Zählt in Kosten und Marge nur einmal (über die Ausgabe). Storno
 * nimmt beides zurück. Nur mit GELD_TEST_DATABASE_URL.
 */
const url = process.env.GELD_TEST_DATABASE_URL;

vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const pg = (await import("postgres")).default;
  const schema = await import("@/db/schema");
  const client = pg(process.env.GELD_TEST_DATABASE_URL ?? "postgres://ungenutzt@127.0.0.1:1/x", { max: 4, onnotice: () => {} });
  return { db: drizzle(client, { schema }), __client: client };
});
vi.mock("./wartet", () => ({ aktualisiereWartet: async () => {}, aktualisiereWartetNachBesuch: async () => {}, setzeStufeBetreten: async () => {} }));
vi.mock("./activity-events", () => ({ emitEvent: async () => {} }));

import { auslageAusPortal } from "./auslage";
import { auszahlungBuchen, offeneForderungen } from "./auszahlung";
import { ausgabenJeAuftrag, personalkostenJeAuftrag } from "./auftragskosten";
import { deleteExpense, getProfitSummary, updateExpense } from "./financial";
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

describe.skipIf(!url)("Auslage aus dem Portal auf Postgres", { timeout: 60_000 }, () => {
  let sql: postgres.Sql;
  const ws = randomUUID();
  const ohneStartWs = randomUUID();
  const [ocObj, dealObj, ocObj2, dealObj2] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [dealFirmaAttr, dealFirmaAttr2] = [randomUUID(), randomUUID()];
  const firma = randomUUID();
  const deal = randomUUID();
  const deal2 = randomUUID();
  const dealOhneStart = randomUUID();
  const bank = randomUUID();
  const neuePerson = async (w = ws) => {
    const id = randomUUID();
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${id}, ${w}, 'Bea Beispiel', '20.00')`;
    return id;
  };
  const saldoCents = async (p: string) =>
    Math.round(
      Number(
        (
          await sql`select coalesce(sum(case when kind in ('earning','reimbursement') then amount else -amount end), 0)::text as s
                     from employee_ledger where employee_id = ${p}`
        )[0].s,
      ) * 100,
    );

  beforeAll(async () => {
    sql = postgres(url!, { max: 2, onnotice: () => {} });
    for (const w of [ws, ohneStartWs]) await sql`insert into workspaces (id, name, slug) values (${w}, 'Auslage', ${`t-${w}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen'), (${dealObj}, ${ws}, 'deals', 'Deal', 'Deals'),
      (${ocObj2}, ${ohneStartWs}, 'operating_companies', 'Firma', 'Firmen'), (${dealObj2}, ${ohneStartWs}, 'deals', 'Deal', 'Deals')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${dealFirmaAttr}, ${dealObj}, 'operating_company', 'Firma', 'record_reference'),
      (${dealFirmaAttr2}, ${dealObj2}, 'operating_company', 'Firma', 'record_reference')`;
    await sql`insert into records (id, object_id) values (${firma}, ${ocObj}), (${deal}, ${dealObj}), (${deal2}, ${dealObj}), (${dealOhneStart}, ${dealObj2})`;
    await sql`insert into record_values (id, record_id, attribute_id, referenced_record_id) values
      (${randomUUID()}, ${deal}, ${dealFirmaAttr}, ${firma}), (${randomUUID()}, ${deal2}, ${dealFirmaAttr}, ${firma})`;
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, start_datum) values (${bank}, ${ws}, ${firma}, 'bank', 'Bank', '2026-01-01')`;
  });

  afterAll(async () => {
    if (!sql) return;
    for (const w of [ws, ohneStartWs]) {
      await sql`delete from ledger_zuordnungen where workspace_id = ${w}`;
      await sql`update employee_ledger set storniert_von_id = null, ersetzt_id = null where workspace_id = ${w}`;
      await sql`delete from employee_ledger where workspace_id = ${w}`;
      await sql`update expenses set storno_von_expense_id = null where workspace_id = ${w}`;
      await sql`delete from expenses where workspace_id = ${w}`;
      await sql`delete from geldorte where workspace_id = ${w}`;
      await sql`delete from employees where workspace_id = ${w}`;
    }
    await sql`delete from record_values where record_id in (${deal}, ${deal2}, ${dealOhneStart})`;
    await sql`delete from records where id in (${firma}, ${deal}, ${deal2}, ${dealOhneStart})`;
    await sql`delete from attributes where object_id in (${dealObj}, ${dealObj2})`;
    await sql`delete from objects where id in (${ocObj}, ${dealObj}, ${ocObj2}, ${dealObj2})`;
    for (const w of [ws, ohneStartWs]) await sql`delete from workspaces where id = ${w}`;
    await sql.end({ timeout: 5 });
  });

  it("legt Ausgabe (privat ausgelegt, ohne Geldort) und Gutschrift im Konto an, verrechnet offenen Vorschuss", async () => {
    const p = await neuePerson();
    const v = await auszahlungBuchen(ws, { employeeId: p, firmaId: firma, betragCents: 1000, datum: "2026-12-10", geldortId: bank }, "u1");
    const r = await auslageAusPortal(ws, { employeeId: p, dealId: deal, betragCents: 2350, kategorie: "fuel", beschreibung: "Tanken", jobMediaId: null, datum: "2026-12-14" });
    expect(r.ledgerId).not.toBeNull();

    const [a] = await sql`select deal_record_id, amount::text, category::text, geldort_id, bezahlt_von_employee_id, operating_company_id, description, date::text from expenses where id = ${r.expense.id}`;
    expect(a).toMatchObject({ deal_record_id: deal, amount: "23.50", category: "fuel", geldort_id: null, bezahlt_von_employee_id: p, operating_company_id: firma, description: "Tanken", date: "2026-12-14" });
    const [l] = await sql`select kind, quelle, amount::text, expense_id, deal_record_id, operating_company_id, date::text from employee_ledger where id = ${r.ledgerId}`;
    expect(l).toMatchObject({ kind: "reimbursement", quelle: "auslage", amount: "23.50", expense_id: r.expense.id, deal_record_id: deal, operating_company_id: firma, date: "2026-12-14" });
    // Vorschuss 10 € geht auf die neue Forderung.
    const zuo = await sql`select auszahlung_id, forderung_id, betrag_cents from ledger_zuordnungen where forderung_id = ${r.ledgerId}`;
    expect(zuo.map((z) => [z.auszahlung_id, z.betrag_cents])).toEqual([[v.ledgerId, 1000]]);
    expect((await offeneForderungen(ws, p, firma)).map((f) => f.offenCents)).toEqual([1350]);
    expect(await saldoCents(p)).toBe(2350 - 1000);
  });

  it("zählt in Kosten und Marge nur einmal, über die Ausgabe", async () => {
    const p = await neuePerson();
    await auslageAusPortal(ws, { employeeId: p, dealId: deal2, betragCents: 4000, kategorie: "equipment", beschreibung: null, jobMediaId: null, datum: "2026-12-14" });
    expect((await personalkostenJeAuftrag(ws, [deal2])).get(deal2)).toBe(0);
    expect((await ausgabenJeAuftrag(ws, [deal2])).get(deal2)).toBe(4000);
    const profit = await getProfitSummary(deal2);
    expect(profit.costs.employees.total).toBe(0);
    expect(profit.costs.expenses.total).toBe(40);
    expect(profit.costs.total).toBe(40);
  });

  it("alles oder nichts: scheitert die Kontozeile, bleibt auch keine Ausgabe", async () => {
    const p = await neuePerson();
    // Auslöser nur für diesen Test: die Kontozeile mit dieser Notiz scheitert nach dem Anlegen der Ausgabe.
    const fn = `p2_auslage_fehler_${randomUUID().replace(/-/g, "")}`;
    await sql.unsafe(`create function ${fn}() returns trigger language plpgsql as $$ begin
      if new.notes = 'FEHLER-TEST-${fn}' then raise exception 'Testfehler'; end if; return new; end $$`);
    await sql.unsafe(`create trigger ${fn} before insert on employee_ledger for each row execute function ${fn}()`);
    try {
      const vorher = (await sql`select count(*)::int as n from expenses where workspace_id = ${ws}`)[0].n;
      await expect(
        auslageAusPortal(ws, { employeeId: p, dealId: deal, betragCents: 700, kategorie: "other", beschreibung: `FEHLER-TEST-${fn}`, jobMediaId: null, datum: "2026-12-14" }),
      ).rejects.toThrow();
      expect((await sql`select count(*)::int as n from expenses where workspace_id = ${ws}`)[0].n).toBe(vorher);
      expect((await sql`select count(*)::int as n from employee_ledger where employee_id = ${p}`)[0].n).toBe(0);
    } finally {
      await sql.unsafe(`drop trigger if exists ${fn} on employee_ledger`);
      await sql.unsafe(`drop function if exists ${fn}()`);
    }
  });

  it("unbekannte Person oder Betrag 0: Fehler, nichts gebucht", async () => {
    const vorher = (await sql`select count(*)::int as n from expenses where workspace_id = ${ws}`)[0].n;
    const fremd = await neuePerson(ohneStartWs);
    expect(await fehlerCode(auslageAusPortal(ws, { employeeId: fremd, dealId: deal, betragCents: 500, kategorie: "other", beschreibung: null, jobMediaId: null, datum: "2026-12-14" }))).toBe("PERSON_UNBEKANNT");
    expect((await sql`select count(*)::int as n from expenses where workspace_id = ${ws}`)[0].n).toBe(vorher);
    expect(await fehlerCode(auslageAusPortal(ws, { employeeId: fremd, dealId: deal, betragCents: 0, kategorie: "other", beschreibung: null, jobMediaId: null, datum: "2026-12-14" }))).toBe("BETRAG_UNGUELTIG");
  });

  it("vor dem Start: nur die Ausgabe wie bisher, keine Kontozeile", async () => {
    const p = await neuePerson(ohneStartWs);
    const r = await auslageAusPortal(ohneStartWs, { employeeId: p, dealId: dealOhneStart, betragCents: 1200, kategorie: "toll", beschreibung: null, jobMediaId: null, datum: "2026-12-14" });
    expect(r.ledgerId).toBeNull();
    const [a] = await sql`select bezahlt_von_employee_id, geldort_id, amount::text from expenses where id = ${r.expense.id}`;
    expect(a).toMatchObject({ bezahlt_von_employee_id: null, geldort_id: null, amount: "12.00" });
    expect((await sql`select count(*)::int as n from employee_ledger where employee_id = ${p}`)[0].n).toBe(0);
  });

  it("Storno im Konto nimmt Gutschrift und Ausgabe zurück, Auszahlung wird Vorschuss; nichts gelöscht", async () => {
    const p = await neuePerson();
    const r = await auslageAusPortal(ws, { employeeId: p, dealId: deal, betragCents: 3000, kategorie: "fuel", beschreibung: "Tanken", jobMediaId: null, datum: "2026-12-14" });
    const aus = await auszahlungBuchen(ws, { employeeId: p, firmaId: firma, betragCents: 3000, datum: "2026-12-15", geldortId: bank }, "u1");
    const kostenVorher = (await ausgabenJeAuftrag(ws, [deal])).get(deal)!;

    const s = await kontoBuchungStornieren(ws, r.ledgerId!, "u1", { grund: "Beleg doppelt" });
    expect(s.art).toBe("erstattung");
    const [gegen] = await sql`select kind, quelle, amount::text, ersetzt_id, expense_id, notes from employee_ledger where id = ${s.gegenId}`;
    const [gegenAusgabe] = await sql`select id, amount::text, storno_von_expense_id, bezahlt_von_employee_id, geldort_id, deal_record_id from expenses where storno_von_expense_id = ${r.expense.id}`;
    expect(gegenAusgabe).toMatchObject({ amount: "-30.00", bezahlt_von_employee_id: p, geldort_id: null, deal_record_id: deal });
    expect(gegen).toMatchObject({ kind: "reimbursement", quelle: "korrektur", amount: "-30.00", ersetzt_id: r.ledgerId, expense_id: gegenAusgabe.id, notes: "Beleg doppelt" });
    expect((await sql`select count(*)::int as n from expenses where id = ${r.expense.id}`)[0].n).toBe(1);
    expect((await ausgabenJeAuftrag(ws, [deal])).get(deal)).toBe(kostenVorher - 3000);
    expect(await sql`select * from ledger_zuordnungen where forderung_id = ${r.ledgerId}`).toHaveLength(0);
    // Saldo: Gutschrift weg, Auszahlung bleibt (jetzt Vorschuss).
    expect(await saldoCents(p)).toBe(-3000);
    expect(aus.vorschussCents).toBe(0);
    expect(await fehlerCode(kontoBuchungStornieren(ws, r.ledgerId!, "u1"))).toBe("SCHON_STORNIERT");
  });

  it("W1: die Ausgabe einer Auslage lässt sich über die alten Wege nicht ändern oder löschen, nur Text, Kategorie und Beleg", async () => {
    const p = await neuePerson();
    const r = await auslageAusPortal(ws, { employeeId: p, dealId: deal, betragCents: 4000, kategorie: "fuel", beschreibung: "Tanken", jobMediaId: null, datum: "2026-12-14" });
    const id = r.expense.id;
    const text = async (q: Promise<unknown>) => {
      try {
        await q;
      } catch (err) {
        return `${(err as { code?: string }).code}: ${(err as Error).message}`;
      }
      return "kein Fehler";
    };
    const gesperrt = "AUSGABE_GESPERRT: Diese Ausgabe gehört zu einer Auslage im Mitarbeiterkonto. Storniere sie dort.";
    expect(await text(updateExpense(id, ws, { amount: "30.00" }))).toBe(gesperrt);
    expect(await text(updateExpense(id, ws, { date: "2026-12-01" }))).toBe(gesperrt);
    expect(await text(updateExpense(id, ws, { bezahltVonEmployeeId: null, geldortId: bank }))).toBe(gesperrt);
    expect(await text(updateExpense(id, ws, { dealRecordId: deal2 } as never))).toBe(gesperrt);
    expect(await text(deleteExpense(id, ws))).toBe(gesperrt);
    // Frei: Text und Kategorie; gleiche Werte sind keine Änderung.
    expect(await updateExpense(id, ws, { description: "Tanken Shell", amount: "40", category: "toll" })).toMatchObject({ description: "Tanken Shell" });
    const [a] = await sql`select amount::text, geldort_id, bezahlt_von_employee_id from expenses where id = ${id}`;
    expect(a).toMatchObject({ amount: "40.00", geldort_id: null, bezahlt_von_employee_id: p });
  });

  it("W1: Konto-Storno, wenn die Ausgabe fehlt oder schon storniert ist: nur die Gutschrift geht zurück", async () => {
    for (const fall of ["fehlt", "storniert"] as const) {
      const p = await neuePerson();
      const ausgabe = randomUUID();
      await sql`insert into expenses (id, workspace_id, date, amount, category, deal_record_id, bezahlt_von_employee_id) values (${ausgabe}, ${ws}, '2026-12-01', '12.00', 'fuel', ${deal}, ${p})`;
      const id = randomUUID();
      await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, deal_record_id, quelle, expense_id)
        values (${id}, ${ws}, ${p}, '2026-12-01', 'reimbursement', '12.00', ${firma}, ${deal}, 'auslage', ${ausgabe})`;
      let gegenAusgabe: string | null = null;
      if (fall === "fehlt") await sql`delete from expenses where id = ${ausgabe}`;
      else {
        gegenAusgabe = randomUUID();
        await sql`insert into expenses (id, workspace_id, date, amount, category, deal_record_id, bezahlt_von_employee_id, storno_von_expense_id)
          values (${gegenAusgabe}, ${ws}, '2026-12-01', '-12.00', 'fuel', ${deal}, ${p}, ${ausgabe})`;
      }
      const vorher = (await sql`select count(*)::int as n from expenses where workspace_id = ${ws}`)[0].n;
      const s = await kontoBuchungStornieren(ws, id, "u1");
      expect(s.art).toBe("erstattung");
      const [gegen] = await sql`select amount::text, expense_id from employee_ledger where id = ${s.gegenId}`;
      expect(gegen).toMatchObject({ amount: "-12.00", expense_id: null });
      expect((await sql`select count(*)::int as n from expenses where workspace_id = ${ws}`)[0].n).toBe(vorher);
      expect(await saldoCents(p)).toBe(0);
    }
  });

  it("K2: derselbe Beleg zweimal (auch gleichzeitig) bucht nur einmal", async () => {
    const p = await neuePerson();
    const beleg = `jm-${randomUUID()}`;
    const e = { employeeId: p, dealId: deal, betragCents: 1990, kategorie: "fuel" as const, beschreibung: "Tanken", jobMediaId: beleg, datum: "2026-12-14" };
    const [a, b] = await Promise.all([auslageAusPortal(ws, e), auslageAusPortal(ws, e)]);
    const c = await auslageAusPortal(ws, e);
    expect(new Set([a.expense.id, b.expense.id, c.expense.id]).size).toBe(1);
    expect(new Set([a.ledgerId, b.ledgerId, c.ledgerId]).size).toBe(1);
    expect((await sql`select count(*)::int as n from expenses where receipt_job_media_id = ${beleg}`)[0].n).toBe(1);
    expect((await sql`select count(*)::int as n from employee_ledger where employee_id = ${p}`)[0].n).toBe(1);
    // Ohne Beleg-Foto zählt jeder Aufruf für sich.
    await auslageAusPortal(ws, { ...e, jobMediaId: null });
    expect((await sql`select count(*)::int as n from employee_ledger where employee_id = ${p}`)[0].n).toBe(2);
  });

  it("Abschlussreview K2: nach einem Storno bucht derselbe Beleg neu; anderer Betrag bucht neu statt die alte Buchung zurückzugeben", async () => {
    const p = await neuePerson();
    const beleg = `jm-${randomUUID()}`;
    const e = { employeeId: p, dealId: deal, betragCents: 40000, kategorie: "fuel" as const, beschreibung: "Tanken", jobMediaId: beleg, datum: "2026-12-14" };
    const falsch = await auslageAusPortal(ws, e);
    await kontoBuchungStornieren(ws, falsch.ledgerId!, "u1", { grund: "400 statt 40" });
    // Derselbe Beleg mit demselben Betrag nach dem Storno: neue Buchung, nicht die stornierte zurück.
    const nochmal = await auslageAusPortal(ws, e);
    expect(nochmal.expense.id).not.toBe(falsch.expense.id);
    // Richtiger Betrag: wieder neu.
    const richtig = await auslageAusPortal(ws, { ...e, betragCents: 4000 });
    expect(richtig.expense.id).not.toBe(nochmal.expense.id);
    expect(richtig.ledgerId).not.toBeNull();
    // Wiederholung mit gleichem Betrag gibt die letzte gültige Buchung zurück.
    expect((await auslageAusPortal(ws, { ...e, betragCents: 4000 })).expense.id).toBe(richtig.expense.id);
    expect(await saldoCents(p)).toBe(44000);
  });

  it("K6: Auftrag ohne Firma: klare Ablehnung, nichts gebucht", async () => {
    const ohneFirma = randomUUID();
    await sql`insert into records (id, object_id) values (${ohneFirma}, ${dealObj})`;
    const p = await neuePerson();
    try {
      const vorher = (await sql`select count(*)::int as n from expenses where workspace_id = ${ws}`)[0].n;
      let fehler: { code?: string; message?: string } = {};
      try {
        await auslageAusPortal(ws, { employeeId: p, dealId: ohneFirma, betragCents: 500, kategorie: "other", beschreibung: null, jobMediaId: null, datum: "2026-12-14" });
      } catch (err) {
        fehler = err as { code?: string; message?: string };
      }
      expect(fehler.code).toBe("KEINE_FIRMA");
      expect(fehler.message).toBe("Für diesen Auftrag fehlt noch die Firma. Sag uns bitte kurz Bescheid, dann buchen wir deinen Beleg.");
      expect((await sql`select count(*)::int as n from expenses where workspace_id = ${ws}`)[0].n).toBe(vorher);
      expect((await sql`select count(*)::int as n from employee_ledger where employee_id = ${p}`)[0].n).toBe(0);
    } finally {
      await sql`delete from records where id = ${ohneFirma}`;
    }
  });
});

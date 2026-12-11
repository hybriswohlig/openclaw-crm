import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Geldorte, Bestände und Bewegungen gegen eine Wegwerf-Datenbank mit
 * Migration 0073. Nur mit EINSATZ_TEST_DATABASE_URL (nie die Anwendungsdatenbank).
 */
const url = process.env.EINSATZ_TEST_DATABASE_URL;

vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const pg = (await import("postgres")).default;
  const schema = await import("@/db/schema");
  const client = pg(process.env.EINSATZ_TEST_DATABASE_URL ?? "postgres://ungenutzt@127.0.0.1:1/x", { max: 4 });
  return { db: drizzle(client, { schema }), __client: client };
});

import { ladeBewegungen, ladeGeldUebersicht } from "./geld-bewegungen";
import { geldortAendern, geldortAnlegen, geldortImWorkspace, listeGeldorte, personGeldort } from "./geldorte";

afterAll(async () => {
  const mod = (await import("@/db")) as { __client?: { end: (opts?: { timeout?: number }) => Promise<void> } };
  await mod.__client?.end({ timeout: 5 });
});

describe.skipIf(!url)("Geldorte auf Postgres", () => {
  let sql: postgres.Sql;
  const ws = randomUUID();
  const fremdWs = randomUUID();
  const ocObj = randomUUID();
  const firmaK = randomUUID();
  const firmaC = randomUUID();
  const ali = randomUUID();

  beforeAll(async () => {
    sql = postgres(url!, { max: 1 });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Geld-Test', ${`t-${ws}`}), (${fremdWs}, 'Fremd', ${`t-${fremdWs}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${ocObj}), (${firmaC}, ${ocObj})`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${ali}, ${ws}, 'Ali', '20.00')`;
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from workspaces where id in (${ws}, ${fremdWs})`;
    await sql.end({ timeout: 5 });
  });

  it("personGeldort legt einmal an und gibt danach dieselbe id", async () => {
    const a = await personGeldort(ws, firmaK, ali);
    const b = await personGeldort(ws, firmaK, ali);
    expect(b).toBe(a);
    const ort = await geldortImWorkspace(ws, a);
    expect(ort).toMatchObject({ art: "person", name: "Bargeld bei Ali", employeeId: ali, operatingCompanyId: firmaK });
    await expect(personGeldort(fremdWs, firmaK, ali)).rejects.toThrow();
  });

  it("Bestände, offene Löhne je Person und Firma, Schuld an Inhaber", async () => {
    const bar = await geldortAnlegen(ws, { firmaId: firmaK, art: "bar", name: "Barkasse", startbestandCents: 1000, startDatum: "2026-12-01" });
    const inhaber = await geldortAnlegen(ws, { firmaId: firmaK, art: "inhaber", name: "Dario privat", startDatum: "2026-12-01" });
    const bank = await geldortAnlegen(ws, { firmaId: firmaC, art: "bank", name: "Bank Ceylan", startDatum: "2026-12-01" });

    const p1 = randomUUID();
    await sql`insert into payments (id, workspace_id, operating_company_id, date, amount, geldort_id) values
      (${p1}, ${ws}, ${firmaK}, '2026-12-02', '100.00', ${bar.id}),
      (${randomUUID()}, ${ws}, ${firmaK}, '2026-12-03', '-20.00', ${bar.id}),
      (${randomUUID()}, ${ws}, ${firmaK}, '2026-12-03', '999.00', null)`;
    await sql`insert into expenses (id, workspace_id, operating_company_id, date, amount, geldort_id) values
      (${randomUUID()}, ${ws}, ${firmaK}, '2026-12-04', '30.00', ${bar.id}),
      (${randomUUID()}, ${ws}, ${firmaK}, '2026-12-04', '45.00', ${inhaber.id})`;
    // Ali: Firma K verdient 100, ausgezahlt 30 aus Bar; Firma C Vorschuss 50 von der Bank.
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, geldort_id) values
      (${randomUUID()}, ${ws}, ${ali}, '2026-12-02', 'earning', '100.00', ${firmaK}, null),
      (${randomUUID()}, ${ws}, ${ali}, '2026-12-05', 'payment', '30.00', ${firmaK}, ${bar.id}),
      (${randomUUID()}, ${ws}, ${ali}, '2026-12-05', 'payment', '50.00', ${firmaC}, ${bank.id})`;
    await sql`insert into geld_umbuchungen (id, workspace_id, datum, betrag_cents, von_geldort_id, nach_geldort_id, art) values
      (${randomUUID()}, ${ws}, '2026-12-06', 1500, ${bar.id}, ${inhaber.id}, 'inhaber')`;
    // Fremder Workspace darf nichts beitragen.
    await sql`insert into payments (id, workspace_id, date, amount, geldort_id) values (${randomUUID()}, ${fremdWs}, '2026-12-02', '500.00', ${bar.id})`;

    const u = await ladeGeldUebersicht(ws);
    const bestand = (id: string) => u.orte.find((o) => o.id === id)?.bestandCents;
    // 10 + 100 − 20 − 30 − 30 − 15
    expect(bestand(bar.id)).toBe(1000 + 10000 - 2000 - 3000 - 3000 - 1500);
    expect(bestand(inhaber.id)).toBe(-4500 + 1500);
    expect(bestand(bank.id)).toBe(-5000);
    expect(u.inhaberSchuldCents).toBe(3000);
    // K: 100 − 30 = 70 offen; C: −50 Vorschuss zählt nicht dagegen.
    expect(u.offeneLoehneCents).toBe(7000);
    expect(u.firmen.map((f) => f.id).sort()).toEqual([firmaK, firmaC].sort());

    const nurBank = await ladeBewegungen(ws, { geldortId: bank.id });
    expect(nurBank.map((b) => [b.art, b.betragCents, b.vonGeldortId])).toEqual([["auszahlung", 5000, bank.id]]);
    const firmaKListe = await ladeBewegungen(ws, { firmaId: firmaK, art: "einnahme" });
    expect(firmaKListe).toHaveLength(3);
    expect(firmaKListe.find((b) => b.nachGeldortId === null && b.vonGeldortId === null)?.text).toBe("Kundenzahlung (Geldort unbekannt)");
    const zeitraum = await ladeBewegungen(ws, { von: "2026-12-05", bis: "2026-12-05" });
    expect(zeitraum.every((b) => b.datum === "2026-12-05")).toBe(true);
    expect(zeitraum).toHaveLength(2);
    const person = await ladeBewegungen(ws, { employeeId: ali });
    expect(person.filter((b) => b.art === "auszahlung")).toHaveLength(2);

    const aus = await geldortAendern(ws, bank.id, { aktiv: false, name: "Bank alt" });
    expect(aus).toMatchObject({ aktiv: false, name: "Bank alt" });
    expect((await ladeGeldUebersicht(ws)).orte.some((o) => o.id === bank.id)).toBe(false);
    expect((await listeGeldorte(ws)).some((o) => o.id === bank.id)).toBe(true);
    expect(await geldortAendern(fremdWs, bank.id, { name: "x" })).toBeNull();
  });

  it("Auftragsname und Firma des Auftrags, wenn die Zeile keine Firma trägt", async () => {
    const dealObj = randomUUID();
    const deal = randomUUID();
    const aName = randomUUID();
    const aFirma = randomUUID();
    const aFirmaName = randomUUID();
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values (${dealObj}, ${ws}, 'deals', 'Deal', 'Deals')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${aName}, ${dealObj}, 'name', 'Name', 'text'),
      (${aFirma}, ${dealObj}, 'operating_company', 'Firma', 'record_reference'),
      (${aFirmaName}, ${ocObj}, 'name', 'Name', 'text')`;
    await sql`insert into records (id, object_id) values (${deal}, ${dealObj})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value, referenced_record_id) values
      (${randomUUID()}, ${deal}, ${aName}, 'Umzug Meier', null),
      (${randomUUID()}, ${deal}, ${aFirma}, null, ${firmaC}),
      (${randomUUID()}, ${firmaC}, ${aFirmaName}, 'Ceylan', null)`;
    const p = randomUUID();
    await sql`insert into payments (id, workspace_id, deal_record_id, date, amount, payer) values (${p}, ${ws}, ${deal}, '2026-12-07', '80.00', 'Meier')`;

    const liste = await ladeBewegungen(ws, { firmaId: firmaC, art: "einnahme" });
    expect(liste.map((b) => [b.id, b.firmaId, b.dealName, b.text])).toEqual([[p, firmaC, "Umzug Meier", "Meier (Geldort unbekannt)"]]);
    const u = await ladeGeldUebersicht(ws);
    expect(u.firmen.find((f) => f.id === firmaC)?.name).toBe("Ceylan");
  });
});

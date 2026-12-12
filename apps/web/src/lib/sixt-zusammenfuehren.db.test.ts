import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Skript `scripts/sixt-zusammenfuehren.ts` gegen eine Wegwerf-Datenbank mit
 * nachgestellten Sixt-Zeilen. Nur mit EINSATZ_TEST_DATABASE_URL (nie die
 * Anwendungsdatenbank, nie Produktion).
 */
const url = process.env.EINSATZ_TEST_DATABASE_URL;

vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const pg = (await import("postgres")).default;
  const schema = await import("@/db/schema");
  const client = pg(process.env.EINSATZ_TEST_DATABASE_URL ?? "postgres://ungenutzt@127.0.0.1:1/x", { max: 4, onnotice: () => {} });
  return { db: drizzle(client, { schema }), __client: client };
});
vi.mock("@/services/wartet", () => ({ aktualisiereWartet: async () => {}, aktualisiereWartetNachBesuch: async () => {}, setzeStufeBetreten: async () => {} }));
vi.mock("@/services/activity-events", () => ({ emitEvent: async () => {} }));

const BETRAEGE = ["296.67", "148.33", "148.33", "148.34", "52.78", "52.78", "42.77"];

describe.skipIf(!url)("Sixt zusammenführen auf Postgres", { timeout: 60_000 }, () => {
  let sql: postgres.Sql;
  let skript: typeof import("../../scripts/sixt-zusammenfuehren");
  const ws = randomUUID();
  const [objDeals, objFirmen, attrFirma, attrName, attrFirmaName] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const firmaK = randomUUID();
  const deals = BETRAEGE.map(() => randomUUID());
  const alteIds = BETRAEGE.map(() => randomUUID());
  const bank = randomUUID();
  const env = { WORKSPACE: ws };
  const logs: string[] = [];
  const log = (z: string) => logs.push(z);

  beforeAll(async () => {
    sql = postgres(url!, { max: 2, onnotice: () => {} });
    skript = await import("../../scripts/sixt-zusammenfuehren");
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Sixt-Test', ${`t-${ws}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${objDeals}, ${ws}, 'deals', 'Deal', 'Deals'), (${objFirmen}, ${ws}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${attrFirma}, ${objDeals}, 'operating_company', 'Firma', 'record_reference'), (${attrName}, ${objDeals}, 'name', 'Name', 'text'),
      (${attrFirmaName}, ${objFirmen}, 'name', 'Name', 'text')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${objFirmen})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value) values (${randomUUID()}, ${firmaK}, ${attrFirmaName}, 'Kottke-Umzüge')`;
    for (const [i, d] of deals.entries()) {
      await sql`insert into records (id, object_id) values (${d}, ${objDeals})`;
      await sql`insert into record_values (id, record_id, attribute_id, referenced_record_id) values (${randomUUID()}, ${d}, ${attrFirma}, ${firmaK})`;
      await sql`insert into record_values (id, record_id, attribute_id, text_value) values (${randomUUID()}, ${d}, ${attrName}, ${`Umzug ${i + 1}`})`;
    }
    // Start der Geldlogik (ein echter Geldort) und die sieben alten Zeilen wie am 29.11. gebucht.
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, start_datum) values (${bank}, ${ws}, ${firmaK}, 'bank', 'Bankkonto FINOM', '2026-01-01')`;
    for (const [i, betrag] of BETRAEGE.entries()) {
      await sql`insert into expenses (id, workspace_id, deal_record_id, operating_company_id, date, amount, category, description, recipient, tax_treatment, receipt_number)
        values (${alteIds[i]}, ${ws}, ${deals[i]}, ${firmaK}, '2026-11-26', ${betrag}, 'truck_rental',
          ${`Sixt 7,5 t Iveco 26.11.–03.12., Anteil ${i + 1}`}, 'Sixt', 'voll', ${`K-A-2026-00${57 + i}`})`;
    }
    // Belegzähler steht nach 0063.
    await sql`insert into beleg_number_counters (id, workspace_id, operating_company_id, year, kind, last_number) values (${randomUUID()}, ${ws}, ${firmaK}, 2026, 'expense', 63)`;
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from expense_allocations where workspace_id = ${ws}`;
    await sql`delete from expenses where workspace_id = ${ws}`;
    await sql`delete from geldorte where workspace_id = ${ws}`;
    await sql`delete from beleg_number_counters where workspace_id = ${ws}`;
    await sql`delete from record_values where record_id in ${sql([firmaK, ...deals])}`;
    await sql`delete from records where id in ${sql([firmaK, ...deals])}`;
    await sql`delete from workspaces where id = ${ws}`;
    await sql.end({ timeout: 5 });
    const mod = (await import("@/db")) as { __client?: { end: (o?: { timeout?: number }) => Promise<void> } };
    await mod.__client?.end({ timeout: 5 });
  });

  it("Lesen schreibt nichts und druckt Plan-Code und fertigen Befehl", async () => {
    const vorher = (await sql`select count(*)::int as n from expenses where workspace_id = ${ws}`)[0].n;
    logs.length = 0;
    await skript.main(env, log);
    expect((await sql`select count(*)::int as n from expenses where workspace_id = ${ws}`)[0].n).toBe(vorher);
    const text = logs.join("\n");
    expect(text).toContain("7 von 7 gefunden");
    expect(text).toMatch(/Plan-Code: [0-9a-f]{10}/);
    const code = /Plan-Code: ([0-9a-f]{10})/.exec(text)![1];
    expect(text).toContain(`SCHREIBEN=j PLAN=${code} WORKSPACE=${ws} bash `);
    expect(text).not.toMatch(/postgres:\/\//);
  });

  it("falscher Plan-Code schreibt nichts", async () => {
    await expect(skript.main({ ...env, SCHREIBEN: "j", PLAN: "0000000000" }, log)).rejects.toThrow("Der Plan hat sich seit der Lesephase geändert");
    expect((await sql`select count(*)::int as n from expenses where workspace_id = ${ws}`)[0].n).toBe(7);
  });

  it("Schreiben: sieben Gegenbuchungen, eine Ausgabe mit sieben Anteilen, Kosten je Auftrag gleich, Gegenprobe grün", async () => {
    const o = skript.optionenAusUmgebung(env);
    const b = await skript.lesen((await import("@/db")).db, o);
    const kostenVorher = b.kostenJeAuftrag;
    logs.length = 0;
    await skript.main({ ...env, SCHREIBEN: "j", PLAN: b.planCode! }, log);
    const text = logs.join("\n");
    expect(text).toContain("✓ Kosten je Auftrag unverändert (7 Aufträge)");
    expect(text).toContain("✓ Anteile der neuen Ausgabe ergeben genau den Betrag");
    expect(text).toContain("Fertig.");

    // Alte Zeilen stehen unverändert, jede hat genau eine Gegenbuchung.
    const alt = await sql`select id, amount::text, deal_record_id from expenses where id in ${sql(alteIds)} order by receipt_number`;
    expect(alt.map((r) => r.amount)).toEqual(BETRAEGE);
    const storno = await sql`select storno_von_expense_id, amount::text, deal_record_id, description from expenses where storno_von_expense_id in ${sql(alteIds)}`;
    expect(storno).toHaveLength(7);
    expect(storno.every((s) => s.amount.startsWith("-"))).toBe(true);

    // Die neue Ausgabe: 890 €, kein eigener Auftrag, sieben Anteile, alte Belege in der Notiz.
    const [neu] = await sql`select id, amount::text, deal_record_id, operating_company_id, description, receipt_number from expenses
      where workspace_id = ${ws} and storno_von_expense_id is null and deal_record_id is null`;
    expect(neu).toMatchObject({ amount: "890.00", deal_record_id: null, operating_company_id: firmaK });
    expect(neu.description).toContain("Alte Belege: K-A-2026-0057, K-A-2026-0058, K-A-2026-0059, K-A-2026-0060, K-A-2026-0061, K-A-2026-0062, K-A-2026-0063");
    expect(neu.receipt_number).toBe("K-A-2026-0071");
    const anteile = await sql`select deal_record_id, betrag_cents from expense_allocations where expense_id = ${neu.id}`;
    expect(anteile).toHaveLength(7);
    expect(anteile.reduce((s, a) => s + Number(a.betrag_cents), 0)).toBe(89000);

    const { ausgabenJeAuftrag } = await import("@/services/auftragskosten");
    expect(await ausgabenJeAuftrag(ws, deals)).toEqual(kostenVorher);
    const { gegenprobeAufteilung } = await import("@/services/ausgabe");
    expect(await gegenprobeAufteilung(ws)).toEqual([]);
  });

  it("zweiter Lauf: erledigt, schreibt nichts", async () => {
    logs.length = 0;
    await skript.main(env, log);
    expect(logs.join("\n")).toContain("Schon erledigt");
    const n = (await sql`select count(*)::int as n from expenses where workspace_id = ${ws}`)[0].n;
    expect(n).toBe(15);
  });
});

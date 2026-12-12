import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Ausgaben buchen, aufteilen und stornieren (Lohn P1b) gegen eine
 * Wegwerf-Datenbank. Nur mit EINSATZ_TEST_DATABASE_URL (nie die Anwendungsdatenbank).
 */
const url = process.env.EINSATZ_TEST_DATABASE_URL;

vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const pg = (await import("postgres")).default;
  const schema = await import("@/db/schema");
  const client = pg(process.env.EINSATZ_TEST_DATABASE_URL ?? "postgres://ungenutzt@127.0.0.1:1/x", { max: 6, onnotice: () => {} });
  return { db: drizzle(client, { schema }), __client: client };
});
vi.mock("./wartet", () => ({ aktualisiereWartet: async () => {}, aktualisiereWartetNachBesuch: async () => {}, setzeStufeBetreten: async () => {} }));
vi.mock("./activity-events", () => ({ emitEvent: async () => {} }));

import { GeldortBuchungFehler, LohnNichtEingerichtet } from "@/lib/geldorte";
import { ausgabenJeAuftrag } from "./auftragskosten";
import {
  AusgabeFehler,
  ausgabeBuchen,
  ausgabeLesen,
  ausgabeStornieren,
  ausgabenDesAuftrags,
  gegenprobeAufteilung,
  type AusgabeBuchenEingabe,
} from "./ausgabe";
import { deleteCompanyBooking, deleteExpense, getProfitSummary, updateCompanyBooking, updateExpense } from "./financial";
import { ladeGeldUebersicht } from "./geld-bewegungen";
import { geldortAnlegen } from "./geldorte";
import { getCompanyComparison } from "./statistics";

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

describe.skipIf(!url)("Ausgaben buchen, aufteilen, stornieren auf Postgres", { timeout: 30_000 }, () => {
  let sql: postgres.Sql;
  const ws = randomUUID();
  const fremdWs = randomUUID();
  const ohneStartWs = randomUUID();
  const [objDeals, objFirmen, attrFirma, attrName, fremdObj, attrFirmaName] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [firmaK, firmaC] = [randomUUID(), randomUUID()];
  const [d1, d2, d3, dC, dGeloescht, dFremd] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const heute = new Date().toISOString().slice(0, 10);
  let bankK = "";
  let bankC = "";

  const basis = (x: Partial<AusgabeBuchenEingabe> = {}): AusgabeBuchenEingabe => ({
    betragCents: 9000,
    kategorie: "truck_rental",
    datum: heute,
    geldortId: bankK,
    firmaId: firmaK,
    dealId: null,
    beschreibung: "LKW Woche",
    ...x,
  });
  const anzahl = async () => Number((await sql`select count(*)::int as n from expenses where workspace_id = ${ws}`)[0].n);
  const bestand = async (id: string) => (await ladeGeldUebersicht(ws)).orte.find((o) => o.id === id)?.bestandCents;

  beforeAll(async () => {
    sql = postgres(url!, { max: 2, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Ausgabe-Test', ${`t-${ws}`}), (${fremdWs}, 'Fremd', ${`t-${fremdWs}`}), (${ohneStartWs}, 'Ohne Start', ${`t-${ohneStartWs}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${objDeals}, ${ws}, 'deals', 'Deal', 'Deals'), (${objFirmen}, ${ws}, 'operating_companies', 'Firma', 'Firmen'),
      (${fremdObj}, ${fremdWs}, 'deals', 'Deal', 'Deals')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${attrFirma}, ${objDeals}, 'operating_company', 'Firma', 'record_reference'), (${attrName}, ${objDeals}, 'name', 'Name', 'text'),
      (${attrFirmaName}, ${objFirmen}, 'name', 'Name', 'text')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${objFirmen}), (${firmaC}, ${objFirmen}),
      (${d1}, ${objDeals}), (${d2}, ${objDeals}), (${d3}, ${objDeals}), (${dC}, ${objDeals}), (${dFremd}, ${fremdObj})`;
    await sql`insert into records (id, object_id, deleted_at) values (${dGeloescht}, ${objDeals}, now())`;
    await sql`insert into record_values (id, record_id, attribute_id, referenced_record_id) values
      (${randomUUID()}, ${d1}, ${attrFirma}, ${firmaK}), (${randomUUID()}, ${d2}, ${attrFirma}, ${firmaK}),
      (${randomUUID()}, ${d3}, ${attrFirma}, ${firmaK}), (${randomUUID()}, ${dC}, ${attrFirma}, ${firmaC})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value) values
      (${randomUUID()}, ${d1}, ${attrName}, 'Umzug Meier'), (${randomUUID()}, ${d2}, ${attrName}, 'Umzug Schulz'), (${randomUUID()}, ${dC}, ${attrName}, 'Umzug Ceylan'),
      (${randomUUID()}, ${firmaK}, ${attrFirmaName}, 'Kottke-Umzüge'), (${randomUUID()}, ${firmaC}, ${attrFirmaName}, 'Ceylan Operations')`;
    bankK = (await geldortAnlegen(ws, { firmaId: firmaK, art: "bank", name: "Bank K", startDatum: "2026-01-01" })).id;
    bankC = (await geldortAnlegen(ws, { firmaId: firmaC, art: "bank", name: "Bank C", startDatum: "2026-01-01" })).id;
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from expense_allocations where workspace_id in (${ws}, ${fremdWs}, ${ohneStartWs})`;
    await sql`delete from expenses where workspace_id in (${ws}, ${fremdWs}, ${ohneStartWs})`;
    await sql`delete from geldorte where workspace_id in (${ws}, ${fremdWs}, ${ohneStartWs})`;
    await sql`delete from beleg_number_counters where workspace_id in (${ws}, ${fremdWs}, ${ohneStartWs})`;
    await sql`delete from record_values where record_id in (${d1}, ${d2}, ${d3}, ${dC}, ${firmaK}, ${firmaC})`;
    await sql`delete from records where id in (${d1}, ${d2}, ${d3}, ${dC}, ${dGeloescht}, ${dFremd}, ${firmaK}, ${firmaC})`;
    await sql`delete from workspaces where id in (${ws}, ${fremdWs}, ${ohneStartWs})`;
    await sql.end({ timeout: 5 });
  });

  it("Ausgabe am Auftrag: Firma aus dem Auftrag, Geldort sinkt, Kosten am Auftrag", async () => {
    const vorher = await bestand(bankK);
    const r = await ausgabeBuchen(ws, basis({ dealId: d3, firmaId: null, betragCents: 4590, kategorie: "fuel" }), "u1");
    const [z] = await sql`select deal_record_id, operating_company_id, amount::text, geldort_id from expenses where id = ${r.id}`;
    expect(z).toMatchObject({ deal_record_id: d3, operating_company_id: firmaK, amount: "45.90", geldort_id: bankK });
    expect(await bestand(bankK)).toBe(vorher! - 4590);
    expect((await ausgabenJeAuftrag(ws, [d3])).get(d3)).toBe(4590);
  });

  it("Gemeinkosten ohne Auftrag brauchen eine Firma", async () => {
    expect(await fehlerCode(ausgabeBuchen(ws, basis({ firmaId: null }), "u1"))).toBe("FIRMA_FEHLT");
    const r = await ausgabeBuchen(ws, basis({ betragCents: 1200, kategorie: "office" }), "u1");
    const [z] = await sql`select deal_record_id, operating_company_id from expenses where id = ${r.id}`;
    expect(z).toMatchObject({ deal_record_id: null, operating_company_id: firmaK });
    expect(r.anteile).toEqual([]);
  });

  it("aufgeteilt: kein eigener Auftrag, Anteile = Betrag, Kosten je Auftrag, Gegenprobe leer", async () => {
    const r = await ausgabeBuchen(
      ws,
      basis({ anteile: [{ dealId: d1, betragCents: 3000 }, { dealId: d2, betragCents: 3000 }, { dealId: dC, betragCents: 3000 }] }),
      "u1",
    );
    const [z] = await sql`select deal_record_id, operating_company_id, receipt_number from expenses where id = ${r.id}`;
    expect(z.deal_record_id).toBeNull();
    expect(z.operating_company_id).toBe(firmaK);
    expect(z.receipt_number).toMatch(/^K-A-\d{4}-\d{4}$/);
    const anteile = await sql`select deal_record_id, betrag_cents from expense_allocations where expense_id = ${r.id} order by betrag_cents, deal_record_id`;
    expect(anteile.reduce((s, a) => s + Number(a.betrag_cents), 0)).toBe(9000);

    const kosten = await ausgabenJeAuftrag(ws, [d1, d2, dC]);
    expect(kosten.get(d1)).toBe(3000);
    expect(kosten.get(dC)).toBe(3000);
    expect(await gegenprobeAufteilung(ws)).toEqual([]);

    // Marge im Auftrag und Akte zeigen den Anteil mit Gesamtbetrag.
    const p = await getProfitSummary(d1);
    expect(p.costs.expenses.total).toBe(30);
    expect(p.costs.expenses.byCategory).toEqual({ truck_rental: 30 });
    const akte = await ausgabenDesAuftrags(ws, d1);
    expect(akte).toEqual([expect.objectContaining({ id: r.id, betragCents: 3000, anteil: { gesamtCents: 9000, auftraege: 3 } })]);
    const lesen = await ausgabeLesen(ws, r.id);
    expect(lesen?.anteile.map((a) => a.dealName).sort()).toEqual(["Umzug Ceylan", "Umzug Meier", "Umzug Schulz"]);

    // Statistik: Kottke trägt 9000 (6000 eigene Aufträge, 3000 für Ceylan als Quersubvention).
    const stat = await getCompanyComparison(ws, "30d");
    const k = stat.find((s) => s.companyId === firmaK);
    const c = stat.find((s) => s.companyId === firmaC);
    expect(k?.expenses).toBeGreaterThanOrEqual(90);
    expect(c?.expenses ?? 0).toBe(0);
  });

  it("Aufteilung, die nicht aufgeht, schreibt nichts", async () => {
    const vorher = await anzahl();
    expect(
      await fehlerCode(ausgabeBuchen(ws, basis({ anteile: [{ dealId: d1, betragCents: 3000 }, { dealId: d2, betragCents: 3001 }], betragCents: 6000 }), "u1")),
    ).toBe("SUMME");
    expect(await fehlerCode(ausgabeBuchen(ws, basis({ anteile: [{ dealId: d1, betragCents: 6000 }] , betragCents: 6000 }), "u1"))).toBe("ZU_WENIG");
    expect(
      await fehlerCode(ausgabeBuchen(ws, basis({ dealId: d1, anteile: [{ dealId: d1, betragCents: 3000 }, { dealId: d2, betragCents: 3000 }], betragCents: 6000 }), "u1")),
    ).toBe("AUFTRAG_UND_ANTEILE");
    expect(await anzahl()).toBe(vorher);
  });

  it("fremde, gelöschte oder unbekannte Aufträge und Geldorte: nichts gebucht", async () => {
    const vorher = await anzahl();
    for (const fremd of [dFremd, dGeloescht, "gibt-es-nicht"]) {
      expect(await fehlerCode(ausgabeBuchen(ws, basis({ anteile: [{ dealId: d1, betragCents: 4500 }, { dealId: fremd, betragCents: 4500 }] }), "u1"))).toBe(
        "AUFTRAG_UNBEKANNT",
      );
    }
    expect(await fehlerCode(ausgabeBuchen(ws, basis({ dealId: dFremd, firmaId: null }), "u1"))).toBe("AUFTRAG_UNBEKANNT");
    expect(await fehlerCode(ausgabeBuchen(ws, basis({ firmaId: randomUUID() }), "u1"))).toBe("FIRMA_UNBEKANNT");
    const fremdOrt = await geldortAnlegen(fremdWs, { firmaId: firmaK, art: "bar", name: "Fremd", startDatum: "2026-01-01" });
    expect(await fehlerCode(ausgabeBuchen(ws, basis({ geldortId: fremdOrt.id }), "u1"))).toBe("UNBEKANNT");
    expect(await anzahl()).toBe(vorher);
  });

  it("Geldort einer anderen Firma: Quersubvention als zahlende Firma", async () => {
    const r = await ausgabeBuchen(ws, basis({ geldortId: bankC, betragCents: 500 }), "u1");
    const [z] = await sql`select operating_company_id, paying_operating_company_id from expenses where id = ${r.id}`;
    expect(z).toMatchObject({ operating_company_id: firmaK, paying_operating_company_id: firmaC });
  });

  it("Storno einer geteilten Ausgabe: Gegenzeile, Anteile negativ, Bestand und Kosten zurück, nichts gelöscht", async () => {
    const vorBestand = await bestand(bankK);
    const vorKosten = await ausgabenJeAuftrag(ws, [d1, d2]);
    const r = await ausgabeBuchen(ws, basis({ betragCents: 1001, anteile: [{ dealId: d1, betragCents: 501 }, { dealId: d2, betragCents: 500 }] }), "u1");
    expect(await bestand(bankK)).toBe(vorBestand! - 1001);

    const s = await ausgabeStornieren(ws, r.id, "u1", { grund: "doppelt erfasst" });
    const [g] = await sql`select amount::text, date::text, geldort_id, deal_record_id, storno_von_expense_id, description from expenses where id = ${s.id}`;
    expect(g).toMatchObject({ amount: "-10.01", geldort_id: bankK, deal_record_id: null, storno_von_expense_id: r.id });
    expect(g.description).toContain("Storno: LKW Woche");
    expect(g.description).toContain("doppelt erfasst");
    const anteile = await sql`select deal_record_id, betrag_cents from expense_allocations where expense_id = ${s.id} order by betrag_cents`;
    expect(anteile.map((a) => [a.deal_record_id, a.betrag_cents])).toEqual([
      [d1, -501],
      [d2, -500],
    ]);
    expect(await bestand(bankK)).toBe(vorBestand);
    expect(await ausgabenJeAuftrag(ws, [d1, d2])).toEqual(vorKosten);
    expect((await sql`select count(*)::int as n from expenses where id = ${r.id}`)[0].n).toBe(1);
    expect(await gegenprobeAufteilung(ws)).toEqual([]);

    expect(await fehlerCode(ausgabeStornieren(ws, r.id, "u1"))).toBe("SCHON_STORNIERT");
    expect(await fehlerCode(ausgabeStornieren(ws, s.id, "u1"))).toBe("IST_STORNO");
    expect(await fehlerCode(ausgabeStornieren(ws, randomUUID(), "u1"))).toBe("NICHT_GEFUNDEN");
    expect(await fehlerCode(ausgabeStornieren(fremdWs, r.id, "u1"))).toBe("NICHT_GEFUNDEN");

    const lesen = await ausgabeLesen(ws, r.id);
    expect(lesen?.storniert).toBe(true);
    const akte = await ausgabenDesAuftrags(ws, d1);
    const zeilen = akte.filter((a) => a.id === r.id || a.id === s.id);
    expect(zeilen.reduce((sum, a) => sum + a.betragCents, 0)).toBe(0);
  });

  it("Storno einer direkten Ausgabe am Auftrag", async () => {
    const r = await ausgabeBuchen(ws, basis({ dealId: d2, firmaId: null, betragCents: 2500 }), "u1");
    const vor = (await ausgabenJeAuftrag(ws, [d2])).get(d2)!;
    await ausgabeStornieren(ws, r.id, "u1");
    expect((await ausgabenJeAuftrag(ws, [d2])).get(d2)).toBe(vor - 2500);
  });

  it("privat ausgelegte Ausgabe storniert diese Funktion nicht", async () => {
    const id = randomUUID();
    const emp = randomUUID();
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${emp}, ${ws}, 'Ali', '20.00')`;
    await sql`insert into expenses (id, workspace_id, date, amount, category, deal_record_id, bezahlt_von_employee_id) values (${id}, ${ws}, ${heute}, '12.00', 'fuel', ${d1}, ${emp})`;
    expect(await fehlerCode(ausgabeStornieren(ws, id, "u1"))).toBe("AUSLAGE");
    await sql`delete from expenses where id = ${id}`;
    await sql`delete from employees where id = ${emp}`;
  });

  it("alte Wege ändern oder löschen geteilte und stornierte Ausgaben nicht", async () => {
    const r = await ausgabeBuchen(ws, basis({ anteile: [{ dealId: d1, betragCents: 4500 }, { dealId: d2, betragCents: 4500 }] }), "u1");
    expect(await fehlerCode(updateExpense(r.id, ws, { amount: "100.00" }))).toBe("AUSGABE_GESPERRT");
    expect(await fehlerCode(updateCompanyBooking(r.id, "expense", ws, { amount: "100.00" }))).toBe("AUSGABE_GESPERRT");
    expect(await fehlerCode(updateCompanyBooking(r.id, "expense", ws, { date: "2026-01-02" }))).toBe("AUSGABE_GESPERRT");
    expect(await fehlerCode(deleteExpense(r.id, ws))).toBe("AUSGABE_GESPERRT");
    expect(await fehlerCode(deleteCompanyBooking(r.id, "expense", ws))).toBe("AUSGABE_GESPERRT");
    // Text bleibt frei.
    expect(await updateCompanyBooking(r.id, "expense", ws, { description: "LKW Woche 49" })).toMatchObject({ description: "LKW Woche 49" });

    const direkt = await ausgabeBuchen(ws, basis({ dealId: d1, firmaId: null, betragCents: 700 }), "u1");
    const storno = await ausgabeStornieren(ws, direkt.id, "u1");
    for (const id of [direkt.id, storno.id]) {
      expect(await fehlerCode(updateExpense(id, ws, { amount: "1.00" }))).toBe("AUSGABE_GESPERRT");
      expect(await fehlerCode(deleteExpense(id, ws))).toBe("AUSGABE_GESPERRT");
    }
    expect((await sql`select count(*)::int as n from expense_allocations where expense_id = ${r.id}`)[0].n).toBe(2);
    expect(GeldortBuchungFehler).toBeDefined();
  });

  it("Auftrag mit nur Anteilen gilt als Auftrag mit Buchungen (K2: 409 statt 500 beim Löschen)", async () => {
    const { dealHasFinancialBookings } = await import("./auftrag-buchungen");
    const nurAnteil = randomUUID();
    await sql`insert into records (id, object_id) values (${nurAnteil}, ${objDeals})`;
    expect(await dealHasFinancialBookings(nurAnteil)).toBe(false);
    await ausgabeBuchen(ws, basis({ betragCents: 200, anteile: [{ dealId: nurAnteil, betragCents: 100 }, { dealId: d1, betragCents: 100 }] }), "u1");
    expect(await dealHasFinancialBookings(nurAnteil)).toBe(true);
  });

  it("K3: alte Wege mit vollem Datensatz, aber unveränderten Werten dürfen den Text ändern", async () => {
    const r = await ausgabeBuchen(ws, basis({ anteile: [{ dealId: d1, betragCents: 4500 }, { dealId: d2, betragCents: 4500 }] }), "u1");
    const [z] = await sql`select date::text, amount::text, operating_company_id, paying_operating_company_id, geldort_id from expenses where id = ${r.id}`;
    const gleich = { date: z.date, amount: "90.00", operatingCompanyId: z.operating_company_id, payingOperatingCompanyId: z.paying_operating_company_id, geldortId: z.geldort_id };
    expect(await updateCompanyBooking(r.id, "expense", ws, { ...gleich, amount: "90", description: "neuer Text" })).toMatchObject({ description: "neuer Text" });
    expect(await updateExpense(r.id, ws, { ...gleich, description: "noch einer" })).toMatchObject({ description: "noch einer" });
    expect(await fehlerCode(updateExpense(r.id, ws, { ...gleich, amount: "91.00" }))).toBe("AUSGABE_GESPERRT");
  });

  it("K1: Original mit Storno lässt sich auch roh nicht löschen (Fremdschlüssel RESTRICT)", async () => {
    const r = await ausgabeBuchen(ws, basis({ dealId: d1, firmaId: null, betragCents: 300 }), "u1");
    await ausgabeStornieren(ws, r.id, "u1");
    const fehler = await sql`delete from expenses where id = ${r.id}`.catch((e: { code?: string }) => e.code);
    expect(fehler).toBe("23503");
  });

  it("vor dem Start bucht nichts", async () => {
    const obj = randomUUID();
    const firma = randomUUID();
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values (${obj}, ${ohneStartWs}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into records (id, object_id) values (${firma}, ${obj})`;
    expect(await fehlerCode(ausgabeBuchen(ohneStartWs, basis({ geldortId: null, firmaId: firma }), "u1"))).toBe("NICHT_EINGERICHTET");
    expect((await sql`select count(*)::int as n from expenses where workspace_id = ${ohneStartWs}`)[0].n).toBe(0);
    await sql`delete from records where id = ${firma}`;
  });

  it("Gegenprobe meldet kaputte Aufteilungen", async () => {
    const id = randomUUID();
    await sql`insert into expenses (id, workspace_id, date, amount, category, operating_company_id) values (${id}, ${ws}, ${heute}, '10.00', 'other', ${firmaK})`;
    await sql`insert into expense_allocations (id, workspace_id, expense_id, deal_record_id, betrag_cents) values (${randomUUID()}, ${ws}, ${id}, ${d1}, 900)`;
    expect(await gegenprobeAufteilung(ws)).toEqual([{ expenseId: id, grund: "SUMME", betragCents: 1000, anteileCents: 900 }]);
    await sql`delete from expense_allocations where expense_id = ${id}`;
    await sql`delete from expenses where id = ${id}`;
    expect(await gegenprobeAufteilung(ws)).toEqual([]);
    expect(AusgabeFehler).toBeDefined();
  });
});

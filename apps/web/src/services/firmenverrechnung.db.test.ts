import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Verrechnung zwischen den Firmen (P4, Entwurf 4.7) gegen eine
 * Wegwerf-Datenbank: echte Buchungsdienste (Auszahlung, Ausgabe mit Anteilen,
 * Umbuchung, Storno) plus Kundenzahlungen per SQL. Nur mit
 * EINSATZ_TEST_DATABASE_URL (nie die Anwendungsdatenbank).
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

import { berlinDateString } from "@/lib/berlin-date";
import { ausgabeBuchen, ausgabeStornieren } from "./ausgabe";
import { auszahlungBuchen, auszahlungStornieren } from "./auszahlung";
import { ladeFirmenverrechnung } from "./firmenverrechnung";
import { ladeGeldUebersicht } from "./geld-bewegungen";
import { geldortAnlegen } from "./geldorte";
import { umbuchungBuchen, umbuchungStornieren } from "./umbuchung";

afterAll(async () => {
  const mod = (await import("@/db")) as { __client?: { end: (opts?: { timeout?: number }) => Promise<void> } };
  await mod.__client?.end({ timeout: 5 });
});

function tagVerschoben(tag: string, tage: number): string {
  const d = new Date(`${tag}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + tage);
  return d.toISOString().slice(0, 10);
}

describe.skipIf(!url)("Firmenverrechnung auf Postgres", { timeout: 60_000 }, () => {
  let sql: postgres.Sql;
  const ws = randomUUID();
  const fremdWs = randomUUID();
  const [objDeals, objFirmen, attrFirma, attrName, attrFirmaName] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [firmaK, firmaC] = [randomUUID(), randomUUID()];
  const [dK, dC] = [randomUUID(), randomUUID()];
  const person = randomUUID();
  const heute = berlinDateString();
  const gestern = tagVerschoben(heute, -1);
  const morgen = tagVerschoben(heute, 1);
  const o = { bankK: "", kasseK: "", kasseC: "", privat: "", fremd: "" };

  beforeAll(async () => {
    sql = postgres(url!, { max: 2, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Verrechnung-Test', ${`t-${ws}`}), (${fremdWs}, 'Fremd', ${`t-${fremdWs}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${objDeals}, ${ws}, 'deals', 'Deal', 'Deals'), (${objFirmen}, ${ws}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${attrFirma}, ${objDeals}, 'operating_company', 'Firma', 'record_reference'), (${attrName}, ${objDeals}, 'name', 'Name', 'text'),
      (${attrFirmaName}, ${objFirmen}, 'name', 'Name', 'text')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${objFirmen}), (${firmaC}, ${objFirmen}), (${dK}, ${objDeals}), (${dC}, ${objDeals})`;
    await sql`insert into record_values (id, record_id, attribute_id, referenced_record_id) values
      (${randomUUID()}, ${dK}, ${attrFirma}, ${firmaK}), (${randomUUID()}, ${dC}, ${attrFirma}, ${firmaC})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value) values
      (${randomUUID()}, ${dK}, ${attrName}, 'Umzug Meier'), (${randomUUID()}, ${dC}, ${attrName}, 'Umzug Yilmaz'),
      (${randomUUID()}, ${firmaK}, ${attrFirmaName}, 'Kottke-Umzüge'), (${randomUUID()}, ${firmaC}, ${attrFirmaName}, 'Ceylan Operations')`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${person}, ${ws}, 'Mehmet', '20.00')`;
    o.bankK = (await geldortAnlegen(ws, { firmaId: firmaK, art: "bank", name: "Bankkonto FINOM", startDatum: "2026-01-01" })).id;
    o.kasseK = (await geldortAnlegen(ws, { firmaId: firmaK, art: "bar", name: "Barkasse Kottke", startDatum: "2026-01-01" })).id;
    o.kasseC = (await geldortAnlegen(ws, { firmaId: firmaC, art: "bar", name: "Barkasse Ceylan", startDatum: "2026-01-01" })).id;
    o.privat = (await geldortAnlegen(ws, { firmaId: firmaK, art: "inhaber", name: "Dario privat", startDatum: "2026-01-01" })).id;
    o.fremd = (await geldortAnlegen(fremdWs, { firmaId: firmaK, art: "bar", name: "Fremde Kasse", startDatum: "2026-01-01" })).id;

    // 1. Lohn von Ceylan aus der Kasse von Kottke: Ceylan schuldet Kottke 500 €.
    await auszahlungBuchen(ws, { employeeId: person, firmaId: firmaC, betragCents: 50000, datum: heute, geldortId: o.kasseK, notiz: null }, "u1");
    // 2. Lohn von Ceylan aus der eigenen Kasse: kein Posten.
    await auszahlungBuchen(ws, { employeeId: person, firmaId: firmaC, betragCents: 10000, datum: heute, geldortId: o.kasseC, notiz: null }, "u1");
    // 3. Auszahlung über Kreuz, dann storniert: hebt sich auf.
    const falsch = await auszahlungBuchen(ws, { employeeId: person, firmaId: firmaC, betragCents: 7000, datum: heute, geldortId: o.kasseK, notiz: null }, "u1");
    await auszahlungStornieren(ws, falsch.ledgerId, "u1");
    // 4. Sixt von Kottke bezahlt, halb für einen Ceylan-Auftrag: Ceylan schuldet 45 €.
    await ausgabeBuchen(
      ws,
      { betragCents: 9000, kategorie: "truck_rental", datum: heute, geldortId: o.bankK, firmaId: firmaK, dealId: null, anteile: [{ dealId: dK, betragCents: 4500 }, { dealId: dC, betragCents: 4500 }], beschreibung: "Sixt" },
      "u1",
    );
    // 5. Ausgabe am Ceylan-Auftrag aus der Kottke-Kasse, dann storniert: hebt sich auf.
    const tanken = await ausgabeBuchen(ws, { betragCents: 2000, kategorie: "fuel", datum: heute, geldortId: o.kasseK, firmaId: null, dealId: dC, beschreibung: "Tanken" }, "u1");
    await ausgabeStornieren(ws, tanken.id, "u1");
    // 6. Kundengeld eines Ceylan-Auftrags in der Kottke-Kasse: Kottke schuldet Ceylan 120 €.
    await sql`insert into payments (id, workspace_id, deal_record_id, operating_company_id, date, amount, payer, geldort_id) values
      (${randomUUID()}, ${ws}, ${dC}, ${firmaC}, ${heute}, '120.00', 'Familie Yilmaz', ${o.kasseK})`;
    // 7. Ausgleich Ceylan an Kottke 40 €.
    await umbuchungBuchen(ws, { art: "firmenausgleich", datum: heute, betragCents: 4000, vonGeldortId: o.kasseC, nachGeldortId: o.bankK, notiz: "Teil Dezember" }, "u1");
    // 8. Ausgleich, dann storniert: hebt sich auf.
    const zuviel = await umbuchungBuchen(ws, { art: "firmenausgleich", datum: heute, betragCents: 1000, vonGeldortId: o.kasseC, nachGeldortId: o.bankK }, "u1");
    await umbuchungStornieren(ws, zuviel.id, "u1");
    // 9. Umbuchung über Kreuz, aber Art „sonstiges“: zählt nicht, steht als Hinweis da.
    await umbuchungBuchen(ws, { art: "sonstiges", datum: heute, betragCents: 777, vonGeldortId: o.kasseC, nachGeldortId: o.kasseK, notiz: "Wechselgeld" }, "u1");
    // 10. Altzeilen: Kundengeld über Kreuz vor dem Start, Auszahlung ohne Geldort.
    await sql`insert into payments (id, workspace_id, deal_record_id, operating_company_id, date, amount, geldort_id) values
      (${randomUUID()}, ${ws}, ${dC}, ${firmaC}, ${gestern}, '999.00', ${o.kasseK})`;
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id) values
      (${randomUUID()}, ${ws}, ${person}, ${heute}, 'payment', '333.00', ${firmaC})`;
    // 11. Anderer Workspace: zählt hier nie.
    await sql`insert into payments (id, workspace_id, operating_company_id, date, amount, geldort_id) values
      (${randomUUID()}, ${fremdWs}, ${firmaC}, ${heute}, '555.00', ${o.fremd})`;
  });

  afterAll(async () => {
    if (!sql) return;
    const alle = [ws, fremdWs];
    await sql`delete from ledger_zuordnungen where workspace_id in ${sql(alle)}`;
    await sql`delete from employee_ledger where workspace_id in ${sql(alle)}`;
    await sql`delete from expense_allocations where workspace_id in ${sql(alle)}`;
    await sql`update expenses set storno_von_expense_id = null where workspace_id in ${sql(alle)}`;
    await sql`delete from expenses where workspace_id in ${sql(alle)}`;
    await sql`delete from payments where workspace_id in ${sql(alle)}`;
    await sql`update geld_umbuchungen set storniert_von_id = null where workspace_id in ${sql(alle)}`;
    await sql`delete from geld_umbuchungen where workspace_id in ${sql(alle)}`;
    await sql`delete from beleg_number_counters where workspace_id in ${sql(alle)}`;
    await sql`delete from employees where workspace_id in ${sql(alle)}`;
    await sql`delete from geldorte where workspace_id in ${sql(alle)}`;
    await sql`delete from record_values where record_id in ${sql([dK, dC, firmaK, firmaC])}`;
    await sql`delete from records where id in ${sql([dK, dC, firmaK, firmaC])}`;
    await sql`delete from workspaces where id in ${sql(alle)}`;
    await sql.end({ timeout: 5 });
  });

  it("Stand: 500 Lohn + 45 Anteil − 120 Kundengeld − 40 Ausgleich = Ceylan schuldet Kottke 385 €", async () => {
    const v = await ladeFirmenverrechnung(ws);
    expect(v.startTag).toBe(heute);
    expect(v.stand).toEqual([
      { firmen: [firmaC, firmaK].sort() as [string, string], schuldnerFirmaId: firmaC, glaeubigerFirmaId: firmaK, betragCents: 38500 },
    ]);
    expect(v.saetze).toEqual(["Ceylan Operations schuldet Kottke-Umzüge 385 €"]);
  });

  it("Posten mit Art, Richtung, Geldort und Auftrag oder Person; Stornos stehen mit Umkehr da", async () => {
    const v = await ladeFirmenverrechnung(ws);
    const kurz = v.posten.map((p) => [p.art, p.betragCents, p.schuldnerFirmaId === firmaC ? "C>K" : "K>C", p.umkehr, p.storniert]);
    expect(kurz).toEqual(
      expect.arrayContaining([
        ["auszahlung", 50000, "C>K", false, false],
        ["auszahlung", 7000, "C>K", false, true],
        ["auszahlung", 7000, "K>C", true, false],
        ["ausgabe", 4500, "C>K", false, false],
        ["ausgabe", 2000, "C>K", false, true],
        ["ausgabe", 2000, "K>C", true, false],
        ["einnahme", 12000, "K>C", false, false],
        ["ausgleich", 4000, "K>C", false, false],
        ["ausgleich", 1000, "K>C", false, true],
        ["ausgleich", 1000, "C>K", true, false],
      ]),
    );
    expect(v.posten).toHaveLength(10);
    const lohn = v.posten.find((p) => p.art === "auszahlung" && p.betragCents === 50000)!;
    expect(lohn).toMatchObject({ geldortName: "Barkasse Kottke", employeeName: "Mehmet", text: "Auszahlung an Mehmet" });
    const anteil = v.posten.find((p) => p.art === "ausgabe" && p.betragCents === 4500)!;
    expect(anteil).toMatchObject({ dealId: dC, dealName: "Umzug Yilmaz", text: "Sixt", anteil: { gesamtCents: 9000, auftraege: 2 } });
    const kunde = v.posten.find((p) => p.art === "einnahme")!;
    expect(kunde).toMatchObject({ dealName: "Umzug Yilmaz", text: "Familie Yilmaz", geldortName: "Barkasse Kottke" });
  });

  it("Umbuchung über Kreuz mit anderer Art zählt nicht, steht aber als Hinweis da", async () => {
    const v = await ladeFirmenverrechnung(ws);
    expect(v.nichtGezaehlt).toEqual([
      expect.objectContaining({ betragCents: 777, art: "sonstiges", von: "Barkasse Ceylan", nach: "Barkasse Kottke", datum: heute }),
    ]);
  });

  it("Zeitraum: Liste nur im Zeitraum, Stand bis zum Ende des Zeitraums", async () => {
    const spaeter = await ladeFirmenverrechnung(ws, { von: morgen });
    expect(spaeter.posten).toEqual([]);
    expect(spaeter.imZeitraum).toEqual([]);
    expect(spaeter.stand[0]?.betragCents).toBe(38500);
    const frueher = await ladeFirmenverrechnung(ws, { bis: gestern });
    expect(frueher.posten).toEqual([]);
    expect(frueher.stand).toEqual([]);
    const heuteNur = await ladeFirmenverrechnung(ws, { von: heute, bis: heute });
    expect(heuteNur.imZeitraum[0]).toMatchObject({ schuldnerFirmaId: firmaC, betragCents: 38500 });
  });

  it("Übersicht nimmt den Stand aus derselben Quelle und nennt die Schuld je Inhaber-Geldort", async () => {
    await ausgabeBuchen(ws, { betragCents: 4900, kategorie: "office", datum: heute, geldortId: o.privat, firmaId: firmaK, dealId: null, beschreibung: "Software-Abo" }, "u1");
    const u = await ladeGeldUebersicht(ws);
    expect(u.firmenStand).toEqual((await ladeFirmenverrechnung(ws)).stand);
    expect(u.inhaberSchulden).toEqual([{ geldortId: o.privat, geldortName: "Dario privat", firmaId: firmaK, firmaName: "Kottke-Umzüge", betragCents: 4900 }]);
  });

  it("Workspaces bleiben getrennt: die Kundenzahlung im anderen Workspace zählt nur dort", async () => {
    const hier = await ladeFirmenverrechnung(ws);
    expect(hier.posten.some((p) => p.betragCents === 55500)).toBe(false);
    const dort = await ladeFirmenverrechnung(fremdWs);
    expect(dort.posten.map((p) => [p.art, p.betragCents, p.geldortName])).toEqual([["einnahme", 55500, "Fremde Kasse"]]);
  });
});

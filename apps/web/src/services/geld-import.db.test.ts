import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Import von Geldbewegungen (Lohn P1b) gegen eine Wegwerf-Datenbank: alles
 * oder nichts, Dubletten per Prüfsumme. Nur mit EINSATZ_TEST_DATABASE_URL.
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
const nz = vi.hoisted(() => ({ aufrufe: [] as string[][] }));
vi.mock("./nach-zahlung", () => ({ nachZahlung: async (ws: string, deal: string, user: string | null) => { nz.aufrufe.push([ws, deal, String(user)]); return {}; } }));
// Eine Regel, die erst der Dienst prüft: Beschreibung „Dienst lehnt ab“ wird abgelehnt.
vi.mock("./ausgabe", async (orig) => {
  const echt = await orig<typeof import("./ausgabe")>();
  return {
    ...echt,
    ausgabeBuchen: async (...a: Parameters<typeof echt.ausgabeBuchen>) => {
      if (a[1].beschreibung === "Dienst lehnt ab") throw new echt.AusgabeFehler("FIRMA_UNBEKANNT");
      return echt.ausgabeBuchen(...a);
    },
  };
});

import { IMPORT_SPALTEN } from "@/lib/geld-import";
import { ausgabenJeAuftrag } from "./auftragskosten";
import { gegenprobeAufteilung } from "./ausgabe";
import { ladeGeldUebersicht } from "./geld-bewegungen";
import { ImportFehler, importBuchen, importPruefen } from "./geld-import";

afterAll(async () => {
  const mod = (await import("@/db")) as { __client?: { end: (opts?: { timeout?: number }) => Promise<void> } };
  await mod.__client?.end({ timeout: 5 });
});

describe.skipIf(!url)("Import von Geldbewegungen auf Postgres", { timeout: 60_000 }, () => {
  let sql: postgres.Sql;
  const ws = randomUUID();
  const [objDeals, objFirmen, attrFirma, attrName, attrFirmaName] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const firmaK = randomUUID();
  const [d1, d2] = [randomUUID(), randomUUID()];
  const [bank, bar] = [randomUUID(), randomUUID()];
  const ben = randomUUID();
  const kopf = IMPORT_SPALTEN.join(";");
  const datei = (...z: string[]) => `﻿${[kopf, ...z].join("\r\n")}\r\n`;
  const anzahl = async (t: "expenses" | "payments" | "employee_ledger" | "geld_umbuchungen") =>
    Number((await sql`select count(*)::int as n from ${sql(t)} where workspace_id = ${ws}`)[0].n);
  const bestand = async (id: string) => (await ladeGeldUebersicht(ws)).orte.find((o) => o.id === id)?.bestandCents;

  beforeAll(async () => {
    sql = postgres(url!, { max: 2, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Import-Test', ${`t-${ws}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${objDeals}, ${ws}, 'deals', 'Deal', 'Deals'), (${objFirmen}, ${ws}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${attrFirma}, ${objDeals}, 'operating_company', 'Firma', 'record_reference'), (${attrName}, ${objDeals}, 'name', 'Name', 'text'),
      (${attrFirmaName}, ${objFirmen}, 'name', 'Name', 'text')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${objFirmen}), (${d1}, ${objDeals}), (${d2}, ${objDeals})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value) values
      (${randomUUID()}, ${firmaK}, ${attrFirmaName}, 'Kottke-Umzüge'), (${randomUUID()}, ${d1}, ${attrName}, 'Umzug Meier'), (${randomUUID()}, ${d2}, ${attrName}, 'Umzug Schulz')`;
    await sql`insert into record_values (id, record_id, attribute_id, referenced_record_id) values
      (${randomUUID()}, ${d1}, ${attrFirma}, ${firmaK}), (${randomUUID()}, ${d2}, ${attrFirma}, ${firmaK})`;
    await sql`insert into deal_numbers (id, workspace_id, deal_record_id, year, sequence, deal_number) values
      (${randomUUID()}, ${ws}, ${d1}, 2026, 31, '2026-031'), (${randomUUID()}, ${ws}, ${d2}, 2026, 32, '2026-032')`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${ben}, ${ws}, 'Ben', '20.00')`;
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, start_datum) values
      (${bank}, ${ws}, ${firmaK}, 'bank', 'Bankkonto FINOM', '2026-01-01'), (${bar}, ${ws}, ${firmaK}, 'bar', 'Barkasse Kottke', '2026-01-01')`;
  });

  afterAll(async () => {
    if (!sql) return;
    for (const t of ["geld_import_zeilen", "ledger_zuordnungen", "geld_umbuchungen", "employee_ledger", "expense_allocations", "expenses", "payments", "beleg_number_counters", "deal_numbers"]) {
      await sql`delete from ${sql(t)} where workspace_id = ${ws}`;
    }
    await sql`delete from geldorte where workspace_id = ${ws}`;
    await sql`delete from employees where workspace_id = ${ws}`;
    await sql`delete from record_values where record_id in (${firmaK}, ${d1}, ${d2})`;
    await sql`delete from records where id in (${firmaK}, ${d1}, ${d2})`;
    await sql`delete from workspaces where id = ${ws}`;
    await sql.end({ timeout: 5 });
  });

  const gut = datei(
    "26.11.2026;Ausgabe;890,00;Kottke;Bankkonto FINOM;;;2026-031, 2026-032;LKW-Miete;Sixt Woche 48",
    "27.11.2026;Einnahme;1.200,00;;Bankkonto FINOM;;;Umzug Meier;;Restzahlung",
    "27.11.2026;Einnahme;50,00;Kottke;Barkasse Kottke;;;;;Gerät verkauft",
    "28.11.2026;Auszahlung;150;Kottke;Barkasse Kottke;;Ben;;;",
    "29.11.2026;Umbuchung;300,00;Kottke;Barkasse Kottke;Bankkonto FINOM;;;;Einzahlung",
  );

  it("Vorschau liest nur und nennt Fehler je Zeile", async () => {
    const v = await importPruefen(ws, datei("26.11.2026;Ausgabe;10,00;Kottke;;;;;Tanken;"));
    expect(v.ok).toBe(false);
    expect(v.zeilen[0].fehler).toEqual(["Kategorie „Tanken“ gibt es nicht."]);
    const g = await importPruefen(ws, gut);
    expect(g).toMatchObject({ ok: true, neu: 5, uebersprungen: 0 });
    expect(await anzahl("expenses")).toBe(0);
  });

  it("falscher Prüfcode oder Datei mit Fehler: nichts gebucht", async () => {
    await expect(importBuchen(ws, gut, "falsch", "u1")).rejects.toBeInstanceOf(ImportFehler);
    const kaputt = datei("26.11.2026;Ausgabe;10,00;Kottke;;;;;Kraftstoff;", "26.11.2026;Ausgabe;10,00;Kottke;;;;;Tanken;");
    const v = await importPruefen(ws, kaputt);
    await expect(importBuchen(ws, kaputt, v.pruefcode, "u1")).rejects.toThrow("Die Datei hat Fehler");
    expect(await anzahl("expenses")).toBe(0);
  });

  it("Stammdaten nach der Vorschau geändert: Abbruch mit „bitte neu prüfen“, nichts gebucht (K6)", async () => {
    const v = await importPruefen(ws, gut);
    await sql`update geldorte set aktiv = false where id = ${bar}`;
    try {
      await expect(importBuchen(ws, gut, v.pruefcode, "u1")).rejects.toThrow("Bitte neu prüfen.");
    } finally {
      await sql`update geldorte set aktiv = true where id = ${bar}`;
    }
    expect(await anzahl("expenses")).toBe(0);
    expect(await anzahl("payments")).toBe(0);
  });

  it("Regel eines Dienstes lehnt eine Zeile ab: alles zurück, Meldung nennt die Zeile (K4)", async () => {
    const text = datei("26.11.2026;Ausgabe;10,00;Kottke;;;;;Kraftstoff;Tanken", "27.11.2026;Ausgabe;11,00;Kottke;;;;;Kraftstoff;Dienst lehnt ab");
    const v = await importPruefen(ws, text);
    expect(v.ok).toBe(true);
    const err = await importBuchen(ws, text, v.pruefcode, "u1").catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(ImportFehler);
    expect((err as Error).message).toBe("Nichts gebucht. Zeile 3: Diese Firma gibt es nicht.");
    expect(await anzahl("expenses")).toBe(0);
    expect(await anzahl("payments")).toBe(0);
    expect((await sql`select count(*)::int as n from geld_import_zeilen where workspace_id = ${ws}`)[0].n).toBe(0);
  });

  it("bucht alle Arten in einer Transaktion, Ausgabe aufgeteilt, Bestände stimmen", async () => {
    const v = await importPruefen(ws, gut);
    const r = await importBuchen(ws, gut, v.pruefcode, "u1");
    expect(r).toMatchObject({ gebucht: 5, uebersprungen: 0 });
    // W4: nach dem Commit je Auftrag mit Einnahme die Folgen einer Zahlung, wie bei der Handerfassung.
    expect(nz.aufrufe).toEqual([[ws, d1, "u1"]]);
    expect(await anzahl("expenses")).toBe(1);
    expect(await anzahl("payments")).toBe(2);
    expect(await anzahl("employee_ledger")).toBe(1);
    expect(await anzahl("geld_umbuchungen")).toBe(1);
    expect(await ausgabenJeAuftrag(ws, [d1, d2])).toEqual(new Map([[d1, 44500], [d2, 44500]]));
    expect(await gegenprobeAufteilung(ws)).toEqual([]);
    // Bank: −890 + 1.200 + 300 = 610; Kasse: +50 − 150 − 300 = −400.
    expect(await bestand(bank)).toBe(61000);
    expect(await bestand(bar)).toBe(-40000);
    const [meier] = await sql`select deal_record_id, operating_company_id, geldort_id, quelle, payment_method from payments where workspace_id = ${ws} and deal_record_id = ${d1}`;
    expect(meier).toMatchObject({ operating_company_id: firmaK, geldort_id: bank, quelle: "hand", payment_method: "bank_transfer" });
  });

  it("derselbe Import noch einmal: alles schon da, nichts doppelt; neue Zeile kommt dazu", async () => {
    const v = await importPruefen(ws, gut);
    expect(v).toMatchObject({ ok: false, neu: 0, uebersprungen: 5 });
    await expect(importBuchen(ws, gut, v.pruefcode, "u1")).rejects.toThrow("Alle Zeilen sind schon importiert");
    const mehr = `${gut}30.11.2026;Ausgabe;20,00;Kottke;Barkasse Kottke;;;;Kraftstoff;Tanken\r\n`;
    const v2 = await importPruefen(ws, mehr);
    expect(v2).toMatchObject({ ok: true, neu: 1, uebersprungen: 5 });
    expect(await importBuchen(ws, mehr, v2.pruefcode, "u1")).toMatchObject({ gebucht: 1, uebersprungen: 5 });
    expect(await anzahl("expenses")).toBe(2);
  });
});

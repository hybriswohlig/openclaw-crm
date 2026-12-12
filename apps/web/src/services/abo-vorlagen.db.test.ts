import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Abo-Vorlagen (P4) gegen eine Wegwerf-Datenbank mit Migration 0076: anlegen,
 * ändern, fällig, buchen über `ausgabeBuchen` (die Ausgabe merkt sich Vorlage
 * und Zeitraum), überspringen und zurücknehmen, Storno macht wieder fällig.
 * Nur mit EINSATZ_TEST_DATABASE_URL (nie die Anwendungsdatenbank).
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

import { db } from "@/db";
import { berlinDateString } from "@/lib/berlin-date";
import {
  AboFehler,
  aboBuchen,
  aboUeberspringen,
  aboUeberspringenZuruecknehmen,
  faelligeAbos,
  vorlageAendern,
  vorlageAnlegen,
  vorlagenLesen,
} from "./abo-vorlagen";
import { AusgabeFehler, ausgabeBuchen, ausgabeStornieren } from "./ausgabe";
import { geldortAendern, geldortAnlegen } from "./geldorte";

afterAll(async () => {
  const mod = (await import("@/db")) as { __client?: { end: (opts?: { timeout?: number }) => Promise<void> } };
  await mod.__client?.end({ timeout: 5 });
});

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (err) {
    if (err instanceof AboFehler || err instanceof AusgabeFehler) return err.code;
    return (err as { code?: string }).code ?? (err as Error).message;
  }
  return "kein Fehler";
}

describe.skipIf(!url)("Abo-Vorlagen auf Postgres", { timeout: 60_000 }, () => {
  let sql: postgres.Sql;
  const ws = randomUUID();
  const fremdWs = randomUUID();
  const [objFirmen, attrFirmaName] = [randomUUID(), randomUUID()];
  const [firmaK, firmaC] = [randomUUID(), randomUUID()];
  const heute = berlinDateString();
  const monat = heute.slice(0, 7);
  const o = { privat: "", bankC: "", alt: "", fremd: "" };
  const basis = () => ({
    name: "Software",
    betragCents: 4900,
    kategorie: "office",
    geldortId: o.privat,
    firmaId: firmaK,
    rhythmus: "monatlich" as const,
    tag: 1,
    monat: null,
    notiz: "Monatsabo",
    aktiv: true,
  });

  beforeAll(async () => {
    sql = postgres(url!, { max: 2, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Abo-Test', ${`t-${ws}`}), (${fremdWs}, 'Fremd', ${`t-${fremdWs}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values (${objFirmen}, ${ws}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values (${attrFirmaName}, ${objFirmen}, 'name', 'Name', 'text')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${objFirmen}), (${firmaC}, ${objFirmen})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value) values
      (${randomUUID()}, ${firmaK}, ${attrFirmaName}, 'Kottke-Umzüge'), (${randomUUID()}, ${firmaC}, ${attrFirmaName}, 'Ceylan Operations')`;
    o.privat = (await geldortAnlegen(ws, { firmaId: firmaK, art: "inhaber", name: "Dario privat", startDatum: "2026-01-01" })).id;
    o.bankC = (await geldortAnlegen(ws, { firmaId: firmaC, art: "bank", name: "Bank Ceylan", startDatum: "2026-01-01" })).id;
    o.alt = (await geldortAnlegen(ws, { firmaId: firmaK, art: "bar", name: "Alte Kasse", startDatum: "2026-01-01" })).id;
    await geldortAendern(ws, o.alt, { aktiv: false });
    o.fremd = (await geldortAnlegen(fremdWs, { firmaId: firmaK, art: "bar", name: "Fremd", startDatum: "2026-01-01" })).id;
  });

  afterAll(async () => {
    if (!sql) return;
    const alle = [ws, fremdWs];
    await sql`delete from expense_allocations where workspace_id in ${sql(alle)}`;
    await sql`update expenses set storno_von_expense_id = null where workspace_id in ${sql(alle)}`;
    await sql`delete from expenses where workspace_id in ${sql(alle)}`;
    await sql`delete from ausgabe_vorlagen_uebersprungen where workspace_id in ${sql(alle)}`;
    await sql`delete from ausgabe_vorlagen where workspace_id in ${sql(alle)}`;
    await sql`delete from beleg_number_counters where workspace_id in ${sql(alle)}`;
    await sql`delete from geldorte where workspace_id in ${sql(alle)}`;
    await sql`delete from record_values where record_id in ${sql([firmaK, firmaC])}`;
    await sql`delete from records where id in ${sql([firmaK, firmaC])}`;
    await sql`delete from workspaces where id in ${sql(alle)}`;
    await sql.end({ timeout: 5 });
  });

  it("anlegen prüft Geldort und Firma im Workspace, stillgelegter Geldort geht nicht", async () => {
    expect(await code(vorlageAnlegen(ws, { ...basis(), geldortId: o.fremd }, "u1"))).toBe("GELDORT_UNBEKANNT");
    expect(await code(vorlageAnlegen(ws, { ...basis(), geldortId: o.alt }, "u1"))).toBe("GELDORT_INAKTIV");
    expect(await code(vorlageAnlegen(ws, { ...basis(), firmaId: randomUUID() }, "u1"))).toBe("FIRMA_UNBEKANNT");
    const v = await vorlageAnlegen(ws, basis(), "u1");
    const [liste] = await vorlagenLesen(ws);
    expect(liste).toMatchObject({ id: v.id, name: "Software", geldortName: "Dario privat", firmaName: "Kottke-Umzüge", rhythmusText: "monatlich am 1.", kategorieText: "Bürobedarf" });
    expect(await vorlagenLesen(fremdWs)).toEqual([]);
  });

  it("fällig, buchen mit geändertem Betrag, danach nicht mehr fällig; die Ausgabe merkt sich Vorlage und Zeitraum", async () => {
    const [v] = await vorlagenLesen(ws);
    const vorher = await faelligeAbos(ws);
    expect(vorher.map((x) => [x.vorlageId, x.zeitraum, x.geldortName])).toEqual([[v.id, monat, "Dario privat"]]);

    const r = await aboBuchen(ws, { vorlageId: v.id, betragCents: 5100 }, "u1");
    const [z] = await sql`select amount::text, vorlage_id, vorlage_zeitraum, geldort_id, operating_company_id, category, description, date::text from expenses where id = ${r.id}`;
    expect(z).toMatchObject({ amount: "51.00", vorlage_id: v.id, vorlage_zeitraum: monat, geldort_id: o.privat, operating_company_id: firmaK, category: "office" });
    expect(z.description).toContain("Software");
    expect(z.date).toBe(`${monat}-01`);
    expect(await faelligeAbos(ws)).toEqual([]);
    expect(await code(aboBuchen(ws, { vorlageId: v.id }, "u1"))).toBe("VORLAGE_SCHON_GEBUCHT");
  });

  it("Storno der Ausgabe macht den Zeitraum wieder fällig", async () => {
    const [v] = await vorlagenLesen(ws);
    const [e] = await sql`select id from expenses where vorlage_id = ${v.id}`;
    await ausgabeStornieren(ws, e.id, "u1");
    const [storno] = await sql`select vorlage_id from expenses where storno_von_expense_id = ${e.id}`;
    expect(storno.vorlage_id).toBeNull();
    expect((await faelligeAbos(ws)).map((x) => x.vorlageId)).toEqual([v.id]);
  });

  it("überspringen und zurücknehmen; nichts wird gelöscht", async () => {
    const [v] = await vorlagenLesen(ws);
    await aboUeberspringen(ws, v.id, monat, "u1");
    expect(await faelligeAbos(ws)).toEqual([]);
    expect(await code(aboUeberspringen(ws, v.id, monat, "u1"))).toBe("SCHON_UEBERSPRUNGEN");
    await aboUeberspringenZuruecknehmen(ws, v.id, monat);
    expect((await faelligeAbos(ws)).map((x) => x.vorlageId)).toEqual([v.id]);
    expect(await code(aboUeberspringenZuruecknehmen(ws, v.id, monat))).toBe("NICHT_UEBERSPRUNGEN");
    const zeilen = await sql`select zurueckgenommen_am from ausgabe_vorlagen_uebersprungen where vorlage_id = ${v.id}`;
    expect(zeilen).toHaveLength(1);
    expect(zeilen[0].zurueckgenommen_am).not.toBeNull();
    expect(await code(aboUeberspringen(ws, v.id, "2026", "u1"))).toBe("ZEITRAUM_UNGUELTIG");
  });

  it("Zeitraum passt nicht zum Rhythmus, fremde Vorlage, ausgeschaltete Vorlage: Ausgabe wird nicht gebucht", async () => {
    const [v] = await vorlagenLesen(ws);
    const eingabe = { betragCents: 100, kategorie: "office", datum: heute, geldortId: o.privat, firmaId: firmaK, dealId: null };
    expect(await code(ausgabeBuchen(ws, { ...eingabe, vorlage: { id: v.id, zeitraum: "2026" } }, "u1"))).toBe("VORLAGE_ZEITRAUM");
    expect(await code(ausgabeBuchen(fremdWs, { ...eingabe, geldortId: o.fremd, vorlage: { id: v.id, zeitraum: monat } }, "u1"))).toBe("VORLAGE_UNBEKANNT");
    await vorlageAendern(ws, v.id, { aktiv: false });
    expect(await faelligeAbos(ws)).toEqual([]);
    expect(await code(aboBuchen(ws, { vorlageId: v.id }, "u1"))).toBe("VORLAGE_INAKTIV");
    await vorlageAendern(ws, v.id, { aktiv: true });
  });

  it("ändern: ganze Vorlage wird neu geprüft, jährlich braucht den Monat; andere Firma geht", async () => {
    const [v] = await vorlagenLesen(ws);
    expect(await code(vorlageAendern(ws, v.id, { rhythmus: "jaehrlich" }))).toBe("EINGABE");
    const neu = await vorlageAendern(ws, v.id, { rhythmus: "jaehrlich", monat: 3, tag: 15, geldortId: o.bankC, firmaId: firmaC, betragCents: 12000 });
    expect(neu).toMatchObject({ rhythmus: "jaehrlich", monat: 3, tag: 15, geldortId: o.bankC, firmaId: firmaC, betragCents: 12000 });
    expect(await code(vorlageAendern(ws, randomUUID(), { aktiv: false }))).toBe("NICHT_GEFUNDEN");
    const [f] = await faelligeAbos(ws);
    expect(f).toMatchObject({ zeitraum: heute.slice(0, 4), faelligAm: `${heute.slice(0, 4)}-03-15`, firmaName: "Ceylan Operations" });
  });

  it("Vorschau in einer Transaktion schreibt nichts", async () => {
    const [v] = await vorlagenLesen(ws);
    const zaehlen = async () => Number((await sql`select count(*)::int as n from expenses where workspace_id = ${ws}`)[0].n);
    const vorher = await zaehlen();
    await expect(
      db.transaction(async (tx) => {
        await aboBuchen(ws, { vorlageId: v.id }, "u1", tx);
        throw new Error("zurück");
      }),
    ).rejects.toThrow("zurück");
    expect(await zaehlen()).toBe(vorher);
  });
});

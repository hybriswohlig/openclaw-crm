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
import { naechsterZeitraum } from "@/lib/abo-vorlagen";
import { AusgabeFehler, ausgabeBuchen, ausgabeStornieren } from "./ausgabe";
import { aboDubletten } from "./dubletten";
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
  // Fällig heute: so ist der laufende Monat sofort in der Liste (die Lohnabrechnung startet in diesem Test heute).
  const tagHeute = Number(heute.slice(8, 10));
  const o = { privat: "", bankC: "", alt: "", fremd: "" };
  const basis = () => ({
    name: "Software",
    betragCents: 4900,
    kategorie: "office",
    geldortId: o.privat,
    firmaId: firmaK,
    rhythmus: "monatlich" as const,
    tag: tagHeute,
    monat: null,
    notiz: "Monatsabo",
    aktiv: true,
    giltAb: heute,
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
    expect(liste).toMatchObject({ id: v.id, name: "Software", geldortName: "Dario privat", firmaName: "Kottke-Umzüge", rhythmusText: `monatlich am ${tagHeute}.`, kategorieText: "Bürobedarf", giltAb: heute });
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
    expect(z.date).toBe(heute);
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
    const monatHeute = Number(heute.slice(5, 7));
    const neu = await vorlageAendern(ws, v.id, { rhythmus: "jaehrlich", monat: monatHeute, tag: tagHeute, geldortId: o.bankC, firmaId: firmaC, betragCents: 12000 });
    expect(neu).toMatchObject({ rhythmus: "jaehrlich", monat: monatHeute, tag: tagHeute, geldortId: o.bankC, firmaId: firmaC, betragCents: 12000, giltAb: heute });
    expect(await code(vorlageAendern(ws, randomUUID(), { aktiv: false }))).toBe("NICHT_GEFUNDEN");
    const [f] = await faelligeAbos(ws);
    expect(f).toMatchObject({ zeitraum: heute.slice(0, 4), faelligAm: heute, firmaName: "Ceylan Operations" });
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

  it("W1: ein verpasster Monat bleibt stehen, je Zeitraum eine Zeile; Buchen des späteren erledigt nur diesen", async () => {
    const v = await vorlageAnlegen(ws, { ...basis(), name: "Telefon", betragCents: 4901 }, "u1");
    const d = new Date(`${heute}T12:00:00Z`);
    d.setUTCDate(d.getUTCDate() + 40);
    const spaeter = d.toISOString().slice(0, 10);
    const naechster = naechsterZeitraum("monatlich", monat);
    const meine = async () => (await faelligeAbos(ws, { heute: spaeter })).filter((x) => x.vorlageId === v.id).map((x) => x.zeitraum);
    expect(await meine()).toEqual([monat, naechster]);
    await aboBuchen(ws, { vorlageId: v.id, zeitraum: naechster }, "u1");
    expect(await meine()).toEqual([monat]);
  });

  it("K6: eine neue Vorlage ist nicht rückwirkend fällig (Fälligkeitstag vor „fällig ab“)", async () => {
    const tag = tagHeute === 1 ? 28 : tagHeute - 1;
    const v = await vorlageAnlegen(ws, { ...basis(), name: "Neu", tag, giltAb: null }, "u1");
    expect((await vorlagenLesen(ws)).find((x) => x.id === v.id)?.giltAb).toBe(heute);
    expect((await faelligeAbos(ws)).filter((x) => x.vorlageId === v.id)).toEqual([]);
  });

  it("Abschlussreview K1: Rhythmuswechsel setzt „Fällig ab“ auf heute, ein gebuchter Monat sperrt das Jahr nicht; „Fällig ab“ wählbar", async () => {
    const v = await vorlageAnlegen(ws, { ...basis(), name: "Wechsel", betragCents: 4902, giltAb: "2026-01-01" }, "u1");
    await aboBuchen(ws, { vorlageId: v.id, zeitraum: monat }, "u1");
    const neu = await vorlageAendern(ws, v.id, { rhythmus: "jaehrlich", monat: Number(heute.slice(5, 7)) });
    expect(neu.giltAb).toBe(heute);
    // Fälligkeit heute, „Fällig ab“ heute: das Jahr ist offen und lässt sich buchen.
    expect((await faelligeAbos(ws)).filter((x) => x.vorlageId === v.id).map((x) => x.zeitraum)).toEqual([heute.slice(0, 4)]);
    await aboBuchen(ws, { vorlageId: v.id, zeitraum: heute.slice(0, 4) }, "u1");
    expect((await faelligeAbos(ws)).filter((x) => x.vorlageId === v.id)).toEqual([]);
    // Ausdrücklich gewähltes „Fällig ab“ gewinnt beim Wechsel.
    const w = await vorlageAendern(ws, v.id, { rhythmus: "monatlich", monat: null, giltAb: "2027-02-01" });
    expect(w.giltAb).toBe("2027-02-01");
    // Ohne Wechsel des Rhythmus bleibt „Fällig ab“.
    expect((await vorlageAendern(ws, v.id, { betragCents: 5000 })).giltAb).toBe("2027-02-01");
  });

  it("K11: zwei gleichzeitige Buchungen desselben Abos und Zeitraums: genau eine gelingt, die andere VORLAGE_SCHON_GEBUCHT", async () => {
    const v = await vorlageAnlegen(ws, { ...basis(), name: "Gleichzeitig", betragCents: 4903 }, "u1");
    const r = await Promise.allSettled([aboBuchen(ws, { vorlageId: v.id, zeitraum: monat }, "u1"), aboBuchen(ws, { vorlageId: v.id, zeitraum: monat }, "u2")]);
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const abgelehnt = r.find((x) => x.status === "rejected") as PromiseRejectedResult;
    expect((abgelehnt.reason as AusgabeFehler).code).toBe("VORLAGE_SCHON_GEBUCHT");
    expect(Number((await sql`select count(*)::int as n from expenses where vorlage_id = ${v.id}`)[0].n)).toBe(1);
  });

  it("Abschlussreview K5: gleiche Ausgabe ohne dieses Abo im Fenster ±7 Tage (etwa aus dem Import): Warnung, mit trotzDublette gebucht", async () => {
    const v = await vorlageAnlegen(ws, { ...basis(), name: "Adobe", betragCents: 6000 }, "u1");
    const plus = (t: number) => {
      const d = new Date(`${heute}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() + t);
      return d.toISOString().slice(0, 10);
    };
    // Wie aus dem Bank-Import: zwei Tage später abgebucht, ohne Vorlage.
    const importiert = await ausgabeBuchen(ws, { betragCents: 6000, kategorie: "office", datum: plus(2), geldortId: o.privat, firmaId: firmaK, dealId: null, beschreibung: "ADOBE SYSTEMS" }, "u1");
    // Andere Beträge, Firmen, Geldorte oder mehr als 7 Tage zählen nicht.
    await ausgabeBuchen(ws, { betragCents: 6001, kategorie: "office", datum: heute, geldortId: o.privat, firmaId: firmaK, dealId: null }, "u1");
    await ausgabeBuchen(ws, { betragCents: 6000, kategorie: "office", datum: plus(9), geldortId: o.privat, firmaId: firmaK, dealId: null }, "u1");
    const f = await aboBuchen(ws, { vorlageId: v.id, zeitraum: monat }, "u1").catch((e) => e as AusgabeFehler);
    expect(f).toBeInstanceOf(AusgabeFehler);
    expect((f as AusgabeFehler).code).toBe("MOEGLICHE_DUBLETTE");
    expect((f as AusgabeFehler).message).toContain("ADOBE SYSTEMS");
    expect(Number((await sql`select count(*)::int as n from expenses where vorlage_id = ${v.id}`)[0].n)).toBe(0);
    // Dienst direkt: die gefundene Ausgabe.
    expect((await aboDubletten(ws, { vorlageId: v.id, betragCents: 6000, datum: heute, firmaId: firmaK, geldortId: o.privat })).map((d) => d.id)).toEqual([importiert.id]);
    // Storniert: keine Warnung mehr. Vorher mit trotzDublette: gebucht.
    const r = await aboBuchen(ws, { vorlageId: v.id, zeitraum: monat, trotzDublette: true }, "u1");
    expect(r.id).toBeTruthy();
    await ausgabeStornieren(ws, importiert.id, "u1");
    expect(await aboDubletten(ws, { vorlageId: v.id, betragCents: 6000, datum: heute, firmaId: firmaK, geldortId: o.privat })).toEqual([]);
  });
});

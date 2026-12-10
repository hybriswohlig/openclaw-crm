import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Umbuchungen, Geldort an Zahlung und Ausgabe, Bargeldabgabe gegen eine
 * Wegwerf-Datenbank. Nur mit EINSATZ_TEST_DATABASE_URL (nie die Anwendungsdatenbank).
 */
const url = process.env.EINSATZ_TEST_DATABASE_URL;

vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const pg = (await import("postgres")).default;
  const schema = await import("@/db/schema");
  const client = pg(process.env.EINSATZ_TEST_DATABASE_URL ?? "postgres://ungenutzt@127.0.0.1:1/x", { max: 6 });
  return { db: drizzle(client, { schema }), __client: client };
});
vi.mock("./wartet", () => ({ aktualisiereWartet: async () => {}, aktualisiereWartetNachBesuch: async () => {}, setzeStufeBetreten: async () => {} }));
vi.mock("./activity-events", () => ({ emitEvent: async () => {} }));
vi.mock("./nach-zahlung", () => ({ nachZahlung: async () => ({}) }));
vi.mock("./rechnungen", () => ({ erinnerungenStoppen: async () => {} }));

import { berlinDateString } from "@/lib/berlin-date";
import { GeldortBuchungFehler } from "@/lib/geldorte";
import { barErhalten, createExpense, createPayment, stornierePayment, updateExpense, updatePayment } from "./financial";
import { ladeBewegungen, ladeGeldUebersicht } from "./geld-bewegungen";
import { geldortAendern, geldortAnlegen } from "./geldorte";
import { UmbuchungAbgelehnt, umbuchungBuchen, umbuchungStornieren } from "./umbuchung";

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

describe.skipIf(!url)("Umbuchungen und Bargeld auf Postgres", { timeout: 30_000 }, () => {
  let sql: postgres.Sql;
  const ws = randomUUID();
  const fremdWs = randomUUID();
  const objDeals = randomUUID();
  const objFirmen = randomUUID();
  const attrFirma = randomUUID();
  const firmaK = randomUUID();
  const firmaC = randomUUID();
  const dealK = randomUUID();
  const dealC = randomUUID();
  const ali = randomUUID();
  const heute = berlinDateString();

  let barK = "";
  let bankK = "";
  let bankC = "";
  let fremdOrt = "";

  const kassiert = (deal: string, amount: string, extra: Partial<Parameters<typeof createPayment>[2]> = {}) =>
    createPayment(ws, deal, { date: heute, amount, paymentMethod: "cash", quelle: "mitarbeiter", employeeId: ali, ...extra });
  const umbuchungenZu = (paymentId: string) =>
    sql`select * from geld_umbuchungen where payment_id = ${paymentId} order by created_at, id`;
  const bestand = async (id: string) => (await ladeGeldUebersicht(ws)).orte.find((o) => o.id === id)?.bestandCents;

  beforeAll(async () => {
    sql = postgres(url!, { max: 2 });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Umbuchung-Test', ${`t-${ws}`}), (${fremdWs}, 'Fremd', ${`t-${fremdWs}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${objDeals}, ${ws}, 'deals', 'Deal', 'Deals'), (${objFirmen}, ${ws}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values (${attrFirma}, ${objDeals}, 'operating_company', 'Firma', 'record_reference')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${objFirmen}), (${firmaC}, ${objFirmen}), (${dealK}, ${objDeals}), (${dealC}, ${objDeals})`;
    await sql`insert into record_values (id, record_id, attribute_id, referenced_record_id) values
      (${randomUUID()}, ${dealK}, ${attrFirma}, ${firmaK}), (${randomUUID()}, ${dealC}, ${attrFirma}, ${firmaC})`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${ali}, ${ws}, 'Ali', '20.00')`;

    // Inaktive Kasse heißt alphabetisch zuerst: darf nie gewählt werden.
    const alt = await geldortAnlegen(ws, { firmaId: firmaK, art: "bar", name: "AAA alte Kasse", startDatum: "2026-01-01" });
    await geldortAendern(ws, alt.id, { aktiv: false });
    barK = (await geldortAnlegen(ws, { firmaId: firmaK, art: "bar", name: "Barkasse", startDatum: "2026-01-01" })).id;
    await geldortAnlegen(ws, { firmaId: firmaK, art: "bar", name: "Zweite Kasse", startDatum: "2026-01-01" });
    bankK = (await geldortAnlegen(ws, { firmaId: firmaK, art: "bank", name: "Bank K", startDatum: "2026-01-01" })).id;
    bankC = (await geldortAnlegen(ws, { firmaId: firmaC, art: "bank", name: "Bank C", startDatum: "2026-01-01" })).id;
    fremdOrt = (await geldortAnlegen(fremdWs, { firmaId: firmaK, art: "bar", name: "Fremd", startDatum: "2026-01-01" })).id;
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from geld_umbuchungen where workspace_id in (${ws}, ${fremdWs})`;
    await sql`delete from payments where workspace_id in (${ws}, ${fremdWs})`;
    await sql`delete from expenses where workspace_id in (${ws}, ${fremdWs})`;
    await sql`delete from geldorte where workspace_id in (${ws}, ${fremdWs})`;
    await sql`delete from workspaces where id in (${ws}, ${fremdWs})`;
    await sql.end({ timeout: 5 });
  });

  it("barErhalten zweimal → eine Umbuchung vom Personen-Geldort in die erste aktive Barkasse", async () => {
    const p = await kassiert(dealK, "120.50");
    expect(p.geldortId).not.toBeNull();
    const [ort] = await sql`select art, employee_id, operating_company_id from geldorte where id = ${p.geldortId}`;
    expect(ort).toMatchObject({ art: "person", employee_id: ali, operating_company_id: firmaK });

    expect(await barErhalten(ws, dealK, [p.id], "u1")).toBe(1);
    expect(await barErhalten(ws, dealK, [p.id], "u1")).toBe(0);

    const u = await umbuchungenZu(p.id);
    expect(u).toHaveLength(1);
    expect(u[0]).toMatchObject({ art: "abgabe", betrag_cents: 12050, von_geldort_id: p.geldortId, nach_geldort_id: barK, created_by: "u1", storniert_von_id: null });
    expect(await bestand(p.geldortId!)).toBe(0);
    expect(await bestand(barK)).toBe(12050);
  });

  it("zwei gleichzeitige Aufrufe buchen nur eine Abgabe", async () => {
    const p = await kassiert(dealK, "80.00");
    const [a, b] = await Promise.all([barErhalten(ws, dealK, [p.id], "u1"), barErhalten(ws, dealK, [p.id], "u2")]);
    expect(a + b).toBe(1);
    expect(await umbuchungenZu(p.id)).toHaveLength(1);
  });

  it("nur bar kassiert landet bei der Person; Überweisung, Hand und null bleiben ohne Geldort", async () => {
    expect((await kassiert(dealK, "10.00", { paymentMethod: "bank_transfer" })).geldortId).toBeNull();
    expect((await kassiert(dealK, "10.00", { geldortId: null })).geldortId).toBeNull();
    expect((await kassiert(dealK, "10.00", { quelle: "hand", employeeId: null })).geldortId).toBeNull();
    expect((await createPayment(ws, dealK, { date: heute, amount: "10.00", quelle: "hand", geldortId: bankK })).geldortId).toBe(bankK);
  });

  it("ohne Barkasse keine Umbuchung; sobald es eine gibt, holt ein neuer Aufruf sie nach", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const p = await kassiert(dealC, "50.00");
    expect(await barErhalten(ws, dealC, [p.id], "u1")).toBe(1);
    expect(await umbuchungenZu(p.id)).toHaveLength(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();

    const barC = await geldortAnlegen(ws, { firmaId: firmaC, art: "bar", name: "Kasse C", startDatum: "2026-01-01" });
    expect(await barErhalten(ws, dealC, [p.id], "u1")).toBe(0);
    const u = await umbuchungenZu(p.id);
    expect(u).toHaveLength(1);
    expect(u[0]).toMatchObject({ nach_geldort_id: barC.id, betrag_cents: 5000 });
  });

  it("Storno: Gegenzeile mit vertauschten Orten, beide in der Liste, Bestand hebt sich auf", async () => {
    const p = await kassiert(dealK, "30.00");
    await barErhalten(ws, dealK, [p.id], "u1");
    const vorherBar = await bestand(barK);
    const [abgabe] = await umbuchungenZu(p.id);

    const storno = await umbuchungStornieren(ws, abgabe.id, "u2");
    const [s] = await sql`select * from geld_umbuchungen where id = ${storno.id}`;
    expect(s).toMatchObject({ art: "storno", betrag_cents: 3000, von_geldort_id: barK, nach_geldort_id: p.geldortId, payment_id: p.id, created_by: "u2" });
    expect(String(s.datum)).toBe(String(abgabe.datum));
    const [o] = await sql`select storniert_von_id from geld_umbuchungen where id = ${abgabe.id}`;
    expect(o.storniert_von_id).toBe(storno.id);

    const liste = await ladeBewegungen(ws, { geldortId: p.geldortId! });
    const zeilen = liste.filter((b) => b.id === abgabe.id || b.id === storno.id);
    expect(zeilen.map((b) => [b.art, b.betragCents, b.vonGeldortId, b.nachGeldortId]).sort()).toEqual(
      [
        ["umbuchung", 3000, p.geldortId, barK],
        ["umbuchung", 3000, barK, p.geldortId],
      ].sort()
    );
    expect(zeilen.find((b) => b.id === storno.id)?.text).toBe("Storno: Bargeldabgabe");
    expect(await bestand(barK)).toBe(vorherBar! - 3000);
    expect(await bestand(p.geldortId!)).toBe(3000);

    expect(await fehlerCode(umbuchungStornieren(ws, abgabe.id, "u2"))).toBe("SCHON_STORNIERT");
    expect(await fehlerCode(umbuchungStornieren(ws, storno.id, "u2"))).toBe("IST_STORNO");
    expect(await fehlerCode(umbuchungStornieren(fremdWs, abgabe.id, "u2"))).toBe("NICHT_GEFUNDEN");

    // Nach dem Storno der Abgabe bucht „Bar erhalten“ sie neu.
    expect(await barErhalten(ws, dealK, [p.id], "u1")).toBe(0);
    const u = await umbuchungenZu(p.id);
    expect(u.filter((x) => x.art === "abgabe" && x.storniert_von_id === null)).toHaveLength(1);
    expect(await bestand(p.geldortId!)).toBe(0);
  });

  it("umbuchungBuchen prüft Orte im Workspace, aktiv, Firmenausgleich und Zahlung", async () => {
    const gut = { datum: heute, betragCents: 1000, vonGeldortId: barK, nachGeldortId: bankK, art: "einzahlung" as const };
    const { id } = await umbuchungBuchen(ws, { ...gut, notiz: "  Einzahlung Filiale  " }, "u1");
    const [row] = await sql`select notiz, workspace_id from geld_umbuchungen where id = ${id}`;
    expect(row).toMatchObject({ notiz: "Einzahlung Filiale", workspace_id: ws });

    expect(await fehlerCode(umbuchungBuchen(ws, { ...gut, nachGeldortId: fremdOrt }, "u1"))).toBe("ORT_UNBEKANNT");
    expect(await fehlerCode(umbuchungBuchen(fremdWs, gut, "u1"))).toBe("ORT_UNBEKANNT");
    expect(await fehlerCode(umbuchungBuchen(ws, { ...gut, betragCents: 0 }, "u1"))).toBe("BETRAG_UNGUELTIG");
    expect(await fehlerCode(umbuchungBuchen(ws, { ...gut, art: "firmenausgleich" }, "u1"))).toBe("AUSGLEICH_GLEICHE_FIRMA");
    expect(await umbuchungBuchen(ws, { ...gut, art: "firmenausgleich", nachGeldortId: bankC }, "u1")).toHaveProperty("id");
    expect(await umbuchungBuchen(ws, { ...gut, art: "sonstiges", vonGeldortId: null }, "u1")).toHaveProperty("id");

    const stillgelegt = await geldortAnlegen(ws, { firmaId: firmaK, art: "bank", name: "Bank zu", startDatum: "2026-01-01" });
    await geldortAendern(ws, stillgelegt.id, { aktiv: false });
    expect(await fehlerCode(umbuchungBuchen(ws, { ...gut, nachGeldortId: stillgelegt.id }, "u1"))).toBe("ORT_INAKTIV");

    const fremdeZahlung = randomUUID();
    await sql`insert into payments (id, workspace_id, date, amount) values (${fremdeZahlung}, ${fremdWs}, ${heute}, '5.00')`;
    await expect(umbuchungBuchen(ws, { ...gut, paymentId: fremdeZahlung }, "u1")).rejects.toThrow();
    expect(await fehlerCode(umbuchungBuchen(ws, { ...gut, art: "storno" as never }, "u1"))).toBe("ART_UNGUELTIG");
    expect(new UmbuchungAbgelehnt("ORT_FEHLT").code).toBe("ORT_FEHLT");
  });

  it("Zahlung: Geldort fremd oder stillgelegt wird abgelehnt; Storno bucht am selben Geldort", async () => {
    await expect(createPayment(ws, dealK, { date: heute, amount: "10.00", quelle: "hand", geldortId: fremdOrt })).rejects.toBeInstanceOf(GeldortBuchungFehler);
    const zu = await geldortAnlegen(ws, { firmaId: firmaK, art: "bank", name: "Bank stillgelegt", startDatum: "2026-01-01" });
    await geldortAendern(ws, zu.id, { aktiv: false });
    expect(await fehlerCode(createPayment(ws, dealK, { date: heute, amount: "10.00", quelle: "hand", geldortId: zu.id }))).toBe("INAKTIV");

    const vorher = await bestand(bankC);
    const z = await createPayment(ws, dealC, { date: heute, amount: "200.00", paymentMethod: "bank_transfer", quelle: "hand", geldortId: bankC });
    expect(await bestand(bankC)).toBe(vorher! + 20000);
    const storno = await stornierePayment(ws, dealC, z.id, "Rücklastschrift", "u1");
    expect(storno.geldortId).toBe(bankC);
    expect(await bestand(bankC)).toBe(vorher);
  });

  it("Zahlung bearbeiten: Geldort wechseln geht, nach der Bargeldabgabe nicht mehr", async () => {
    const z = await createPayment(ws, dealK, { date: heute, amount: "15.00", paymentMethod: "bank_transfer", quelle: "hand" });
    const neu = await updatePayment(z.id, ws, { geldortId: bankK }, { dealRecordId: dealK });
    expect(neu?.geldortId).toBe(bankK);
    expect(await fehlerCode(updatePayment(z.id, ws, { geldortId: fremdOrt }, { dealRecordId: dealK }))).toBe("UNBEKANNT");

    const p = await kassiert(dealK, "40.00");
    await barErhalten(ws, dealK, [p.id], "u1");
    expect(await fehlerCode(updatePayment(p.id, ws, { geldortId: barK }, { dealRecordId: dealK }))).toBe("ABGEGEBEN");
    // Andere Felder bleiben änderbar.
    expect((await updatePayment(p.id, ws, { notes: "abgegeben" }, { dealRecordId: dealK }))?.notes).toBe("abgegeben");
  });

  it("Ausgabe: Geldort setzt die zahlende Firma, passt sie nicht, Fehler; privat ausgelegt ohne Geldort", async () => {
    const quer = await createExpense(ws, dealK, { date: heute, amount: "25.00", geldortId: bankC });
    expect(quer).toMatchObject({ geldortId: bankC, payingOperatingCompanyId: firmaC, operatingCompanyId: firmaK });
    const gleich = await createExpense(ws, dealK, { date: heute, amount: "25.00", geldortId: bankK });
    expect(gleich.payingOperatingCompanyId).toBeNull();
    const passt = await createExpense(ws, dealK, { date: heute, amount: "25.00", geldortId: bankC, payingOperatingCompanyId: firmaC });
    expect(passt.payingOperatingCompanyId).toBe(firmaC);
    expect(await fehlerCode(createExpense(ws, dealK, { date: heute, amount: "25.00", geldortId: bankC, payingOperatingCompanyId: firmaK }))).toBe("ZAHLENDE_FIRMA");
    expect(await fehlerCode(createExpense(ws, dealK, { date: heute, amount: "25.00", geldortId: bankK, bezahltVonEmployeeId: ali }))).toBe("PRIVAT_MIT_GELDORT");
    expect(await fehlerCode(createExpense(ws, dealK, { date: heute, amount: "25.00", geldortId: fremdOrt }))).toBe("UNBEKANNT");
    const privat = await createExpense(ws, dealK, { date: heute, amount: "12.00", bezahltVonEmployeeId: ali });
    expect(privat).toMatchObject({ geldortId: null, bezahltVonEmployeeId: ali, payingOperatingCompanyId: null });
    // Ohne Geldort bleibt alles wie bisher.
    const alt = await createExpense(ws, dealK, { date: heute, amount: "9.00", payingOperatingCompanyId: firmaC });
    expect(alt).toMatchObject({ geldortId: null, payingOperatingCompanyId: firmaC });

    const umgestellt = await updateExpense(gleich.id, ws, { geldortId: bankC });
    expect(umgestellt).toMatchObject({ geldortId: bankC, payingOperatingCompanyId: firmaC });
    expect(await fehlerCode(updateExpense(gleich.id, ws, { bezahltVonEmployeeId: ali }))).toBe("PRIVAT_MIT_GELDORT");
    expect(await updateExpense(gleich.id, fremdWs, { geldortId: bankK })).toBeNull();
  });
});

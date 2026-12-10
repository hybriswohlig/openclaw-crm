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
import { GeldortBuchungFehler, bestandCents } from "@/lib/geldorte";
import {
  barErhalten,
  createExpense,
  createPayment,
  deletePayment,
  stornierePayment,
  updateExpense,
  updatePayment,
  zahlungKorrigieren,
} from "./financial";
import { ladeBewegungen, ladeGeldUebersicht } from "./geld-bewegungen";
import { auszahlungBuchen } from "./auszahlung";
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
  /** Bestand auch eines stillgelegten Geldorts (die Übersicht zeigt nur aktive). */
  const bestandAuchInaktiv = async (id: string) => {
    const [o] = await sql`select startbestand_cents, to_char(start_datum, 'YYYY-MM-DD') as start_datum from geldorte where id = ${id}`;
    const ort = { id, startbestandCents: Number(o.startbestand_cents), startDatum: String(o.start_datum) };
    return bestandCents(ort, await ladeBewegungen(ws, { geldortId: id }));
  };
  /** Eigene Person je Test, damit der Bestand ihres Geldorts nur diesen Test zeigt. */
  const neuePerson = async (name: string) => {
    const id = randomUUID();
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${id}, ${ws}, ${name}, '20.00')`;
    return id;
  };
  const korrektur = (amountCent: number, paymentMethod: "cash" | "bank_transfer" = "cash") => ({
    date: heute,
    amountCent,
    paymentMethod,
    kaution: false,
    grund: "Betrag falsch",
  });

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
    await sql`delete from ledger_zuordnungen where workspace_id in (${ws}, ${fremdWs})`;
    await sql`delete from employee_ledger where workspace_id in (${ws}, ${fremdWs})`;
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

  it("ohne Barkasse lehnt Bar erhalten ab (409, nichts geändert); mit Barkasse geht es", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const p = await kassiert(dealC, "50.00");
    const fehler = await barErhalten(ws, dealC, [p.id], "u1").catch((e: unknown) => e);
    expect(fehler).toBeInstanceOf(GeldortBuchungFehler);
    expect(fehler).toMatchObject({
      code: "KEINE_BARKASSE",
      status: 409,
      message: "Für diese Firma gibt es noch keine Barkasse. Leg sie unter Einstellungen › Geld an.",
    });
    const [zeile] = await sql`select bar_erhalten_am from payments where id = ${p.id}`;
    expect(zeile.bar_erhalten_am).toBeNull();
    expect(await umbuchungenZu(p.id)).toHaveLength(0);

    // Altdaten ohne Geldort: wie bisher, nur als erhalten markiert.
    const ohneOrt = await kassiert(dealC, "20.00", { geldortId: null });
    expect(ohneOrt.geldortId).toBeNull();
    expect(await barErhalten(ws, dealC, [ohneOrt.id], "u1")).toBe(1);
    expect(await umbuchungenZu(ohneOrt.id)).toHaveLength(0);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();

    const barC = await geldortAnlegen(ws, { firmaId: firmaC, art: "bar", name: "Kasse C", startDatum: "2026-01-01" });
    expect(await barErhalten(ws, dealC, [p.id], "u1")).toBe(1);
    const u = await umbuchungenZu(p.id);
    expect(u).toHaveLength(1);
    expect(u[0]).toMatchObject({ nach_geldort_id: barC.id, betrag_cents: 5000 });
  });

  it("Bar erhalten gibt nur ab, was noch bei der Person liegt (1.000 kassiert, 155 ausgezahlt → 845)", async () => {
    const fahrer = await neuePerson("Fahrer Dirk");
    const helfer = await neuePerson("Helfer Hans");
    const vorherBar = await bestand(barK);
    const p = await kassiert(dealK, "1000.00", { employeeId: fahrer });
    expect(await bestand(p.geldortId!)).toBe(100000);
    // Der Fahrer zahlt dem Helfer 155 € Lohn aus seinem Bargeld.
    await auszahlungBuchen(ws, { employeeId: helfer, firmaId: firmaK, betragCents: 15500, datum: heute, geldortId: p.geldortId! }, "u1");
    expect(await bestand(p.geldortId!)).toBe(84500);

    expect(await barErhalten(ws, dealK, [p.id], "u1")).toBe(1);
    const u = await umbuchungenZu(p.id);
    expect(u.map((x) => [x.art, x.betrag_cents, x.von_geldort_id, x.nach_geldort_id])).toEqual([["abgabe", 84500, p.geldortId, barK]]);
    expect(await bestand(p.geldortId!)).toBe(0);
    expect(await bestand(barK)).toBe(vorherBar! + 84500);

    // Ein zweites „Bar erhalten“ ändert nichts.
    expect(await barErhalten(ws, dealK, [p.id], "u1")).toBe(0);
    expect(await umbuchungenZu(p.id)).toHaveLength(1);
    expect(await bestand(p.geldortId!)).toBe(0);
    expect(await bestand(barK)).toBe(vorherBar! + 84500);
  });

  it("Bestand 0 oder weniger: keine Umbuchung, Zahlung trotzdem erhalten", async () => {
    const fahrer = await neuePerson("Fahrer Null");
    const helfer = await neuePerson("Helfer Null");
    const vorherBar = await bestand(barK);
    const p = await kassiert(dealK, "100.00", { employeeId: fahrer });
    await auszahlungBuchen(ws, { employeeId: helfer, firmaId: firmaK, betragCents: 12000, datum: heute, geldortId: p.geldortId! }, "u1");
    expect(await bestand(p.geldortId!)).toBe(-2000);
    expect(await barErhalten(ws, dealK, [p.id], "u1")).toBe(1);
    expect(await umbuchungenZu(p.id)).toHaveLength(0);
    const [zeile] = await sql`select bar_erhalten_am from payments where id = ${p.id}`;
    expect(zeile.bar_erhalten_am).not.toBeNull();
    expect(await bestand(p.geldortId!)).toBe(-2000);
    expect(await bestand(barK)).toBe(vorherBar);
  });

  it("zwei Zahlungen 600 + 400 mit 155 Auszahlung dazwischen: zusammen 845 abgegeben", async () => {
    const fahrer = await neuePerson("Fahrer Zwei");
    const helfer = await neuePerson("Helfer Zwei");
    const vorherBar = await bestand(barK);
    const p1 = await kassiert(dealK, "600.00", { employeeId: fahrer });
    await auszahlungBuchen(ws, { employeeId: helfer, firmaId: firmaK, betragCents: 15500, datum: heute, geldortId: p1.geldortId! }, "u1");
    const p2 = await kassiert(dealK, "400.00", { employeeId: fahrer });
    expect(p2.geldortId).toBe(p1.geldortId);

    // Reihenfolge im Aufruf egal: älteste Zahlung zuerst (Datum, dann Anlage).
    expect(await barErhalten(ws, dealK, [p2.id, p1.id], "u1")).toBe(2);
    expect((await umbuchungenZu(p1.id)).map((x) => x.betrag_cents)).toEqual([60000]);
    expect((await umbuchungenZu(p2.id)).map((x) => x.betrag_cents)).toEqual([24500]);
    expect(await bestand(p1.geldortId!)).toBe(0);
    expect(await bestand(barK)).toBe(vorherBar! + 84500);
  });

  it("Bar erhalten und Auszahlung aus demselben Personen-Geldort gleichzeitig: nie mehr abgegeben als da ist", { timeout: 60_000 }, async () => {
    for (let i = 0; i < 6; i++) {
      const fahrer = await neuePerson(`Fahrer Parallel ${i}`);
      const helfer = await neuePerson(`Helfer Parallel ${i}`);
      const p = await kassiert(dealK, "500.00", { employeeId: fahrer });
      const ergebnisse = await Promise.allSettled([
        barErhalten(ws, dealK, [p.id], "u1"),
        auszahlungBuchen(ws, { employeeId: helfer, firmaId: firmaK, betragCents: 20000, datum: heute, geldortId: p.geldortId! }, "u1"),
      ]);
      expect(ergebnisse.flatMap((r) => (r.status === "rejected" ? [String(r.reason)] : []))).toEqual([]);
      const abgabe = (await umbuchungenZu(p.id)).reduce((s, x) => s + Number(x.betrag_cents), 0);
      // Entweder zuerst abgegeben (500, dann −200) oder zuerst ausgezahlt (300 abgegeben, dann 0).
      expect([50000, 30000]).toContain(abgabe);
      expect(await bestand(p.geldortId!)).toBe(abgabe === 50000 ? -20000 : 0);
    }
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

  it("Storno einer abgegebenen Barzahlung storniert die Abgabe mit: Person 0, Kasse 0", async () => {
    const bob = await neuePerson("Bob");
    const vorherBar = await bestand(barK);
    const p = await kassiert(dealK, "800.00", { employeeId: bob });
    expect(await barErhalten(ws, dealK, [p.id], "u1")).toBe(1);
    expect(await bestand(p.geldortId!)).toBe(0);
    expect(await bestand(barK)).toBe(vorherBar! + 80000);

    const s = await stornierePayment(ws, dealK, p.id, "Falsch erfasst", "u1");
    expect(s.geldortId).toBe(p.geldortId);
    expect(await bestand(p.geldortId!)).toBe(0);
    expect(await bestand(barK)).toBe(vorherBar);
    const u = await umbuchungenZu(p.id);
    expect(u.map((x) => x.art).sort()).toEqual(["abgabe", "storno"]);
    const abgabe = u.find((x) => x.art === "abgabe")!;
    const gegen = u.find((x) => x.art === "storno")!;
    expect(abgabe.storniert_von_id).toBe(gegen.id);
    expect(gegen).toMatchObject({ von_geldort_id: barK, nach_geldort_id: p.geldortId, betrag_cents: 80000 });

    // Ein zweites Storno scheitert wie bisher und bucht nichts.
    expect(await fehlerCode(stornierePayment(ws, dealK, p.id, "Nochmal", "u1"))).toBe("SCHON_STORNIERT");
    expect(await barErhalten(ws, dealK, [p.id], "u1")).toBe(0);
    expect(await umbuchungenZu(p.id)).toHaveLength(2);
    expect(await bestand(p.geldortId!)).toBe(0);
    expect(await bestand(barK)).toBe(vorherBar);
  });

  it("Korrektur nach der Abgabe: Abgabe storniert, neue Zahlung liegt in der Kasse und gilt als erhalten", async () => {
    const carl = await neuePerson("Carl");
    const vorherBar = await bestand(barK);
    const p = await kassiert(dealK, "800.00", { employeeId: carl });
    await barErhalten(ws, dealK, [p.id], "u1");

    const { storno, neu } = await zahlungKorrigieren(ws, dealK, p.id, korrektur(75000), "u2");
    expect(storno.geldortId).toBe(p.geldortId);
    expect(neu).toMatchObject({ geldortId: barK, quelle: "mitarbeiter", employeeId: carl, barErhaltenVon: "u1", amount: "750.00" });
    expect(neu.barErhaltenAm).not.toBeNull();
    expect(await bestand(p.geldortId!)).toBe(0);
    expect(await bestand(barK)).toBe(vorherBar! + 75000);
    expect((await umbuchungenZu(p.id)).find((x) => x.art === "abgabe")?.storniert_von_id).not.toBeNull();

    // Die neue Zeile ist schon erhalten: keine zweite Abgabe.
    expect(await barErhalten(ws, dealK, [neu.id], "u1")).toBe(0);
    expect(await umbuchungenZu(neu.id)).toHaveLength(0);
    expect(await bestand(barK)).toBe(vorherBar! + 75000);

    // Zweite Korrektur: die Zeile liegt schon in der Kasse; „kassiert von“ bleibt.
    const { neu: zweite } = await zahlungKorrigieren(ws, dealK, neu.id, korrektur(70000), "u2");
    expect(zweite).toMatchObject({ geldortId: barK, quelle: "mitarbeiter", employeeId: carl, barErhaltenVon: "u1", amount: "700.00" });
    expect(zweite.barErhaltenAm).not.toBeNull();
    expect(await bestand(p.geldortId!)).toBe(0);
    expect(await bestand(barK)).toBe(vorherBar! + 70000);
    expect(await barErhalten(ws, dealK, [zweite.id], "u1")).toBe(0);
    expect(await umbuchungenZu(zweite.id)).toHaveLength(0);
    expect(await umbuchungenZu(neu.id)).toHaveLength(0);
    expect(await bestand(p.geldortId!)).toBe(0);
    expect(await bestand(barK)).toBe(vorherBar! + 70000);
  });

  it("Löschen: abgegebene Zahlung ohne Belegnummer wird abgelehnt, vor der Abgabe geht es", async () => {
    const gina = await neuePerson("Gina");
    const vorherBar = await bestand(barK);
    // Kaution: nicht steuerbar, also ohne Belegnummer und damit grundsätzlich löschbar.
    const p = await kassiert(dealK, "300.00", { employeeId: gina, taxTreatment: "nicht_steuerbar" });
    expect(p.receiptNumber).toBeNull();
    expect(await barErhalten(ws, dealK, [p.id], "u1")).toBe(1);
    expect(await bestand(p.geldortId!)).toBe(0);
    expect(await bestand(barK)).toBe(vorherBar! + 30000);

    const fehler = await deletePayment(p.id, ws, dealK).catch((e: unknown) => e);
    expect(fehler).toBeInstanceOf(GeldortBuchungFehler);
    expect(fehler).toMatchObject({ code: "ABGEGEBEN", status: 409 });
    const [noch] = await sql`select id from payments where id = ${p.id}`;
    expect(noch).toBeDefined();
    expect((await umbuchungenZu(p.id)).filter((u) => u.art === "abgabe")).toHaveLength(1);
    expect(await bestand(p.geldortId!)).toBe(0);
    expect(await bestand(barK)).toBe(vorherBar! + 30000);

    // Vor der Abgabe: löschbar, die Person steht danach wieder auf 0.
    const q = await kassiert(dealK, "120.00", { employeeId: gina, taxTreatment: "nicht_steuerbar" });
    expect(await bestand(q.geldortId!)).toBe(12000);
    expect(await deletePayment(q.id, ws, dealK)).toEqual({ id: q.id, dealRecordId: dealK });
    expect(await bestand(q.geldortId!)).toBe(0);
    expect(await bestand(barK)).toBe(vorherBar! + 30000);
  });

  it("Korrektur vor der Abgabe: neue Zahlung bleibt bei der Person, Bar erhalten gibt den neuen Betrag ab", async () => {
    const dora = await neuePerson("Dora");
    const vorherBar = await bestand(barK);
    const p = await kassiert(dealK, "800.00", { employeeId: dora });
    const { neu } = await zahlungKorrigieren(ws, dealK, p.id, korrektur(75000), "u2");
    expect(neu).toMatchObject({ geldortId: p.geldortId, quelle: "mitarbeiter", employeeId: dora, barErhaltenAm: null });
    expect(await bestand(p.geldortId!)).toBe(75000);

    expect(await barErhalten(ws, dealK, [neu.id], "u1")).toBe(1);
    expect(await bestand(p.geldortId!)).toBe(0);
    expect(await bestand(barK)).toBe(vorherBar! + 75000);
    expect(await umbuchungenZu(p.id)).toHaveLength(0);

    // Zahlungsart wechselt weg von bar: kein Geldort, die Person steht danach auf 0.
    const eva = await neuePerson("Eva");
    const q = await kassiert(dealK, "100.00", { employeeId: eva });
    const { neu: ueberwiesen } = await zahlungKorrigieren(ws, dealK, q.id, korrektur(10000, "bank_transfer"), "u2");
    expect(ueberwiesen).toMatchObject({ geldortId: null, quelle: "hand" });
    expect(await bestand(q.geldortId!)).toBe(0);
  });

  it("Geldort einer stornierten Zahlung oder ihrer Stornozeile lässt sich nicht ändern", async () => {
    const finom = (await geldortAnlegen(ws, { firmaId: firmaK, art: "bank", name: "FINOM", startDatum: "2026-01-01" })).id;
    const z = await createPayment(ws, dealK, { date: heute, amount: "500.00", paymentMethod: "bank_transfer", quelle: "hand", geldortId: finom });
    const s = await stornierePayment(ws, dealK, z.id, "Doppelt", "u1");
    expect(await bestand(finom)).toBe(0);

    const fehler = await updatePayment(z.id, ws, { geldortId: bankK }, { dealRecordId: dealK }).catch((e: unknown) => e);
    expect(fehler).toBeInstanceOf(GeldortBuchungFehler);
    expect(fehler).toMatchObject({ code: "STORNIERT", status: 409, message: "Diese Zahlung ist storniert. Der Geldort lässt sich nicht mehr ändern." });
    expect(await fehlerCode(updatePayment(s.id, ws, { geldortId: bankK }, { dealRecordId: dealK }))).toBe("STORNIERT");
    expect(await fehlerCode(updatePayment(z.id, ws, { geldortId: null }, { dealRecordId: dealK }))).toBe("STORNIERT");
    expect(await bestand(finom)).toBe(0);
    const [zeile] = await sql`select geldort_id from payments where id = ${z.id}`;
    expect(zeile.geldort_id).toBe(finom);
  });

  it("stillgelegter Geldort der Person: Zahlung wird trotzdem gebucht, Bar erhalten gibt ab", async () => {
    const finn = await neuePerson("Finn");
    const p1 = await kassiert(dealK, "60.00", { employeeId: finn });
    await geldortAendern(ws, p1.geldortId!, { aktiv: false });
    const p2 = await kassiert(dealK, "40.00", { employeeId: finn });
    expect(p2.geldortId).toBe(p1.geldortId);
    expect(await bestandAuchInaktiv(p1.geldortId!)).toBe(10000);

    const vorherBar = await bestand(barK);
    expect(await barErhalten(ws, dealK, [p1.id, p2.id], "u1")).toBe(2);
    expect(await umbuchungenZu(p1.id)).toHaveLength(1);
    expect(await umbuchungenZu(p2.id)).toHaveLength(1);
    expect(await bestandAuchInaktiv(p1.geldortId!)).toBe(0);
    expect(await bestand(barK)).toBe(vorherBar! + 10000);
  });

  it("Ausgabe: nur die zahlende Firma ändern wird gegen den gespeicherten Geldort geprüft", async () => {
    const a = await createExpense(ws, dealK, { date: heute, amount: "5.00", geldortId: bankC });
    expect(a.payingOperatingCompanyId).toBe(firmaC);
    expect(await fehlerCode(updateExpense(a.id, ws, { payingOperatingCompanyId: firmaK }))).toBe("ZAHLENDE_FIRMA");
    const [zeile] = await sql`select paying_operating_company_id from expenses where id = ${a.id}`;
    expect(zeile.paying_operating_company_id).toBe(firmaC);
    expect((await updateExpense(a.id, ws, { payingOperatingCompanyId: firmaC }))?.payingOperatingCompanyId).toBe(firmaC);
    // Ohne Geldort bleibt die zahlende Firma frei.
    const ohne = await createExpense(ws, dealK, { date: heute, amount: "5.00" });
    expect((await updateExpense(ohne.id, ws, { payingOperatingCompanyId: firmaC }))?.payingOperatingCompanyId).toBe(firmaC);
    expect(await updateExpense(ohne.id, fremdWs, { payingOperatingCompanyId: firmaC })).toBeNull();
  });

  it("Storno der Abgabe und Bar erhalten gleichzeitig: gleiche Sperrreihenfolge, keine Verklemmung", { timeout: 60_000 }, async () => {
    for (let i = 0; i < 8; i++) {
      const fahrer = await neuePerson(`Storno Parallel ${i}`);
      const p = await kassiert(dealK, "50.00", { employeeId: fahrer });
      expect(await barErhalten(ws, dealK, [p.id], "u1")).toBe(1);
      const [abgabe] = await umbuchungenZu(p.id);
      const ergebnisse = await Promise.allSettled([
        umbuchungStornieren(ws, abgabe.id, "u2"),
        new Promise((r) => setTimeout(r, i % 3)).then(() => barErhalten(ws, dealK, [p.id], "u1")),
      ]);
      expect(ergebnisse.flatMap((r) => (r.status === "rejected" ? [String(r.reason)] : []))).toEqual([]);
      // Storno zuerst: Bar erhalten gibt neu ab (0 bei der Person). Bar erhalten zuerst: übersprungen, danach Storno (50 bei der Person).
      const b = await bestandAuchInaktiv(p.geldortId!);
      expect([0, 5000]).toContain(b);
      const geltend = (await umbuchungenZu(p.id)).filter((u) => u.art === "abgabe" && u.storniert_von_id === null);
      expect(geltend).toHaveLength(b === 0 ? 1 : 0);
    }
  });
});

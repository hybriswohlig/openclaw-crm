import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Firmenbuchungen (ohne Auftrag) mit Geldort und die Bewegungsliste mit
 * Umbuchungsart und Storno-Kennzeichen gegen eine Wegwerf-Datenbank. Nur mit
 * EINSATZ_TEST_DATABASE_URL (nie die Anwendungsdatenbank).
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
import { createCompanyBooking, createPayment, deleteCompanyBooking, listCompanyBookings, stornierePayment, updateCompanyBooking } from "./financial";
import { ladeBewegungen, ladeGeldUebersicht } from "./geld-bewegungen";
import { geldortAendern, geldortAnlegen } from "./geldorte";
import { umbuchungBuchen, umbuchungStornieren } from "./umbuchung";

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

describe.skipIf(!url)("Firmenbuchung mit Geldort auf Postgres", { timeout: 30_000 }, () => {
  let sql: postgres.Sql;
  const ws = randomUUID();
  const fremdWs = randomUUID();
  const objDeals = randomUUID();
  const objFirmen = randomUUID();
  const attrFirma = randomUUID();
  const firmaK = randomUUID();
  const firmaC = randomUUID();
  const dealK = randomUUID();
  const heute = berlinDateString();

  let barK = "";
  let bankK = "";
  let bankC = "";
  let zuK = "";
  let fremdOrt = "";

  const bestand = async (id: string) => (await ladeGeldUebersicht(ws)).orte.find((o) => o.id === id)?.bestandCents;
  const alleBestaende = async () =>
    Object.fromEntries((await ladeGeldUebersicht(ws)).orte.map((o) => [o.id, o.bestandCents]));
  const zeilen = async () => {
    const [p] = await sql`select count(*)::int as n from payments where workspace_id = ${ws}`;
    const [e] = await sql`select count(*)::int as n from expenses where workspace_id = ${ws}`;
    return p.n + e.n;
  };
  const ausgabe = (extra: Partial<Parameters<typeof createCompanyBooking>[1]> = {}) =>
    createCompanyBooking(ws, { type: "expense", operatingCompanyId: firmaK, date: heute, amount: "45.00", category: "other", ...extra });
  const einnahme = (extra: Partial<Parameters<typeof createCompanyBooking>[1]> = {}) =>
    createCompanyBooking(ws, { type: "income", operatingCompanyId: firmaK, date: heute, amount: "100.00", ...extra });

  beforeAll(async () => {
    sql = postgres(url!, { max: 2 });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Firmenbuchung-Test', ${`t-${ws}`}), (${fremdWs}, 'Fremd', ${`t-${fremdWs}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${objDeals}, ${ws}, 'deals', 'Deal', 'Deals'), (${objFirmen}, ${ws}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values (${attrFirma}, ${objDeals}, 'operating_company', 'Firma', 'record_reference')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${objFirmen}), (${firmaC}, ${objFirmen}), (${dealK}, ${objDeals})`;
    await sql`insert into record_values (id, record_id, attribute_id, referenced_record_id) values (${randomUUID()}, ${dealK}, ${attrFirma}, ${firmaK})`;

    barK = (await geldortAnlegen(ws, { firmaId: firmaK, art: "bar", name: "Barkasse", startDatum: "2026-01-01" })).id;
    bankK = (await geldortAnlegen(ws, { firmaId: firmaK, art: "bank", name: "Bank K", startDatum: "2026-01-01" })).id;
    bankC = (await geldortAnlegen(ws, { firmaId: firmaC, art: "bank", name: "Bank C", startDatum: "2026-01-01" })).id;
    zuK = (await geldortAnlegen(ws, { firmaId: firmaK, art: "bank", name: "Bank stillgelegt", startDatum: "2026-01-01" })).id;
    await geldortAendern(ws, zuK, { aktiv: false });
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

  it("Ausgabe ohne Auftrag aus der Barkasse: 45 € weniger in der Kasse", async () => {
    const vorher = await bestand(barK);
    const row = await ausgabe({ geldortId: barK });
    expect(row).toMatchObject({ geldortId: barK, dealRecordId: null, payingOperatingCompanyId: null });
    expect(await bestand(barK)).toBe(vorher! - 4500);
  });

  it("Einnahme ohne Auftrag auf der Bank: 100 € mehr", async () => {
    const vorher = await bestand(bankK);
    const row = await einnahme({ geldortId: bankK });
    expect(row.geldortId).toBe(bankK);
    expect(await bestand(bankK)).toBe(vorher! + 10000);
  });

  it("Ausgabe aus dem Geldort einer anderen Firma: zahlende Firma wird dessen Firma", async () => {
    const vorher = await bestand(bankC);
    const row = await ausgabe({ geldortId: bankC, amount: "12.00" });
    expect(row).toMatchObject({ geldortId: bankC, operatingCompanyId: firmaK, payingOperatingCompanyId: firmaC });
    expect(await bestand(bankC)).toBe(vorher! - 1200);
  });

  it("unbekannter, fremder oder stillgelegter Geldort wird abgelehnt, nichts gespeichert", async () => {
    const n = await zeilen();
    expect(await fehlerCode(ausgabe({ geldortId: randomUUID() }))).toBe("UNBEKANNT");
    expect(await fehlerCode(ausgabe({ geldortId: fremdOrt }))).toBe("UNBEKANNT");
    expect(await fehlerCode(ausgabe({ geldortId: zuK }))).toBe("INAKTIV");
    expect(await fehlerCode(einnahme({ geldortId: randomUUID() }))).toBe("UNBEKANNT");
    expect(await fehlerCode(einnahme({ geldortId: fremdOrt }))).toBe("UNBEKANNT");
    expect(await fehlerCode(einnahme({ geldortId: zuK }))).toBe("INAKTIV");
    expect(await zeilen()).toBe(n);
  });

  it("ohne geldortId ändert sich kein Bestand, Zeile ohne Geldort", async () => {
    const vorher = await alleBestaende();
    const a = await ausgabe();
    const e = await einnahme();
    const leer = await ausgabe({ geldortId: null });
    expect(a).toMatchObject({ geldortId: null, payingOperatingCompanyId: null });
    expect([e.geldortId, leer.geldortId]).toEqual([null, null]);
    expect(await alleBestaende()).toEqual(vorher);
  });

  it("Bearbeiten: Geldort setzen, prüfen, entfernen; Liste zeigt den Geldort", async () => {
    const a = await ausgabe({ amount: "20.00" });
    const e = await einnahme({ amount: "30.00" });
    const vorBar = await bestand(barK);
    const vorBank = await bestand(bankK);

    expect((await updateCompanyBooking(a.id, "expense", ws, { geldortId: barK }))?.geldortId).toBe(barK);
    expect((await updateCompanyBooking(e.id, "income", ws, { geldortId: bankK }))?.geldortId).toBe(bankK);
    expect(await bestand(barK)).toBe(vorBar! - 2000);
    expect(await bestand(bankK)).toBe(vorBank! + 3000);

    const liste = await listCompanyBookings(ws);
    expect(liste.find((r) => r.id === a.id)?.geldortId).toBe(barK);
    expect(liste.find((r) => r.id === e.id)?.geldortId).toBe(bankK);

    expect(await fehlerCode(updateCompanyBooking(a.id, "expense", ws, { geldortId: zuK }))).toBe("INAKTIV");
    expect(await fehlerCode(updateCompanyBooking(e.id, "income", ws, { geldortId: fremdOrt }))).toBe("UNBEKANNT");

    // Wechsel auf die Bank der anderen Firma: zahlende Firma folgt.
    expect(await updateCompanyBooking(a.id, "expense", ws, { geldortId: bankC })).toMatchObject({ geldortId: bankC, payingOperatingCompanyId: firmaC });

    expect((await updateCompanyBooking(e.id, "income", ws, { geldortId: null }))?.geldortId).toBeNull();
    expect(await bestand(bankK)).toBe(vorBank);
    // Ohne Feld bleibt der Geldort.
    expect((await updateCompanyBooking(a.id, "expense", ws, { description: "Miete" }))?.geldortId).toBe(bankC);
    // Fremder Workspace: nicht gefunden.
    expect(await updateCompanyBooking(a.id, "expense", fremdWs, { geldortId: null })).toBeNull();
  });

  it("Bewegungen: Umbuchungsart und storniert aus der Datenbank", async () => {
    const { id } = await umbuchungBuchen(ws, { datum: heute, betragCents: 500, vonGeldortId: barK, nachGeldortId: bankK, art: "sonstiges", notiz: "Storno vom Montag" }, "u1");
    let liste = await ladeBewegungen(ws, { art: "umbuchung" });
    expect(liste.find((b) => b.id === id)).toMatchObject({ umbuchungArt: "sonstiges", storniert: false, text: "Sonstiges: Storno vom Montag" });

    const gegen = await umbuchungStornieren(ws, id, "u1");
    liste = await ladeBewegungen(ws, { art: "umbuchung" });
    expect(liste.find((b) => b.id === id)).toMatchObject({ umbuchungArt: "sonstiges", storniert: true });
    expect(liste.find((b) => b.id === gegen.id)).toMatchObject({ umbuchungArt: "storno", storniert: false });

    const z = await createPayment(ws, dealK, { date: heute, amount: "60.00", paymentMethod: "bank_transfer", quelle: "hand", geldortId: bankK });
    const s = await stornierePayment(ws, dealK, z.id, "Rücklastschrift", "u1");
    const alle = await ladeBewegungen(ws, {});
    expect(alle.find((b) => b.id === z.id)).toMatchObject({ storniert: true, umbuchungArt: null });
    expect(alle.find((b) => b.id === s.id)).toMatchObject({ storniert: false, umbuchungArt: null });
  });

  it("Einnahme ohne Auftrag löschen: mit Belegnummer nur Storno, mit geltender Abgabe abgelehnt, sonst wie bisher", async () => {
    const mitBeleg = await einnahme({ amount: "70.00" });
    // Die Testfirma hat keinen Namen, also keine Nummer; hier wie vergeben setzen.
    await sql`update payments set receipt_number = 'K-E-2026-0999' where id = ${mitBeleg.id}`;
    const fehler = await deleteCompanyBooking(mitBeleg.id, "income", ws).catch((e: unknown) => e);
    expect(fehler).toMatchObject({ code: "NUR_STORNO", status: 409 });
    expect(await sql`select id from payments where id = ${mitBeleg.id}`).toHaveLength(1);

    // Ohne Belegnummer (nicht steuerbar), aber Bargeld schon umgebucht (geltende Umbuchung zur Zahlung).
    const ohneBeleg = await einnahme({ amount: "30.00", taxTreatment: "nicht_steuerbar", geldortId: barK });
    expect(ohneBeleg.receiptNumber).toBeNull();
    const u = await umbuchungBuchen(ws, { datum: heute, betragCents: 3000, vonGeldortId: barK, nachGeldortId: bankK, art: "einzahlung", paymentId: ohneBeleg.id }, "u1");
    expect(await fehlerCode(deleteCompanyBooking(ohneBeleg.id, "income", ws))).toBe("ABGEGEBEN");
    // Nach dem Storno der Umbuchung geht das Löschen.
    await umbuchungStornieren(ws, u.id, "u1");
    expect(await deleteCompanyBooking(ohneBeleg.id, "income", ws)).toEqual({ id: ohneBeleg.id });

    // Fremder Workspace und Einnahme mit Auftrag: nicht gefunden.
    const frei = await einnahme({ amount: "5.00", taxTreatment: "nicht_steuerbar" });
    expect(await deleteCompanyBooking(frei.id, "income", fremdWs)).toBeNull();
    const mitAuftrag = await createPayment(ws, dealK, { date: heute, amount: "5.00", quelle: "hand", taxTreatment: "nicht_steuerbar" });
    expect(await deleteCompanyBooking(mitAuftrag.id, "income", ws)).toBeNull();
    expect(await deleteCompanyBooking(frei.id, "income", ws)).toEqual({ id: frei.id });
  });
});

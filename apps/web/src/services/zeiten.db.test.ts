import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * P3: Zeiten eintragen (mit Lohnlauf), Lohn mit eigener Rechenbasis
 * nachbuchen und der Probelauf, gegen eine Wegwerf-Datenbank. Nur mit
 * EINSATZ_TEST_DATABASE_URL (nie die Anwendungsdatenbank).
 */
const url = process.env.EINSATZ_TEST_DATABASE_URL;

const h = vi.hoisted(() => ({ client: null as null | { end: (o?: { timeout?: number }) => Promise<void> } }));

vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const pg = (await import("postgres")).default;
  const schema = await import("@/db/schema");
  const client = pg(process.env.EINSATZ_TEST_DATABASE_URL ?? "postgres://ungenutzt@127.0.0.1:1/x", { max: 4, onnotice: () => {} });
  h.client = client;
  return { db: drizzle(client, { schema }) };
});
vi.mock("./einsatz-geo", () => ({ anfahrtenLaden: async () => [] }));

describe.skipIf(!url)("Zeiten und Lohn nachbuchen auf Postgres", { timeout: 20_000 }, () => {
  let sql: postgres.Sql;
  let zeiten: typeof import("./zeiten");
  let lohn: typeof import("./lohn");
  let probe: typeof import("./probelauf");
  const ws = randomUUID();
  const [ocObj, dealObj] = [randomUUID(), randomUUID()];
  const [aName, aFirma, aDatum, aStufe] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [stDone, stBooked] = [randomUUID(), randomUUID()];
  const firmaK = randomUUID();
  const [dealFertig, dealOffen, dealAlt] = [randomUUID(), randomUUID(), randomUUID()];
  // Imad: Stunden, Plan 60 Fahrt + 240 Arbeit. Jana: Stunden ohne Plan. Kai: nicht im Team. Lea: Pauschale, gefahren.
  const [imad, jana, kai, lea] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];

  const lohnZeilen = async (employee: string, deal: string) =>
    await sql`select id, quelle, amount::text as amount, storniert_von_id, ersetzt_id, pruefen, basis
      from employee_ledger where workspace_id = ${ws} and employee_id = ${employee} and deal_record_id = ${deal}
      order by created_at, id`;
  const zeitZeilen = async (employee: string, deal: string) =>
    await sql`select id, status, break_minutes, notes from employee_time_entries
      where workspace_id = ${ws} and employee_id = ${employee} and deal_record_id = ${deal} order by start_at`;
  const eingabe = (deal: string, employee: string, minuten: number) => ({
    dealId: deal,
    employeeId: employee,
    datum: "2026-12-03",
    startAt: new Date("2026-12-03T07:00:00Z"),
    endAt: new Date(Date.parse("2026-12-03T07:00:00Z") + minuten * 60_000),
    pauseMinuten: 0,
    notiz: "über Claude",
  });

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Zeiten-Test', ${`t-${ws}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen'), (${dealObj}, ${ws}, 'deals', 'Deal', 'Deals')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${aName}, ${dealObj}, 'name', 'Name', 'text'),
      (${aFirma}, ${dealObj}, 'operating_company', 'Firma', 'record_reference'),
      (${aDatum}, ${dealObj}, 'move_date', 'Umzug', 'date'),
      (${aStufe}, ${dealObj}, 'stage', 'Stufe', 'status')`;
    await sql`insert into statuses (id, attribute_id, title, stage_category) values
      (${stDone}, ${aStufe}, 'Durchgeführt', 'done_unpaid'), (${stBooked}, ${aStufe}, 'Gebucht', 'booked')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${ocObj})`;
    const deals: [string, string, string, string][] = [
      [dealFertig, "Umzug Jonas", "2026-12-03", stDone],
      [dealOffen, "Umzug Offen", "2026-12-20", stBooked],
      [dealAlt, "Umzug Alt", "2026-08-01", stDone],
    ];
    for (const [id, name, datum, stufe] of deals) {
      await sql`insert into records (id, object_id) values (${id}, ${dealObj})`;
      await sql`insert into record_values (id, record_id, attribute_id, text_value, referenced_record_id, date_value) values
        (${randomUUID()}, ${id}, ${aName}, ${name}, null, null),
        (${randomUUID()}, ${id}, ${aFirma}, null, ${firmaK}, null),
        (${randomUUID()}, ${id}, ${aDatum}, null, null, ${datum}),
        (${randomUUID()}, ${id}, ${aStufe}, ${stufe}, null, null)`;
    }
    await sql`insert into employees (id, workspace_id, name, hourly_rate, rate_work_cents, rate_drive_cents, lohnart, pauschale_cents) values
      (${imad}, ${ws}, 'Imad', '20.00', 2000, 1500, 'stunden', null),
      (${jana}, ${ws}, 'Jana', '20.00', 2000, 1500, 'stunden', null),
      (${kai}, ${ws}, 'Kai', '20.00', 2000, 1500, 'stunden', null),
      (${lea}, ${ws}, 'Lea', '20.00', 2000, 1500, 'pauschale', 10000)`;
    await sql`insert into deal_employees (id, deal_record_id, employee_id, planned_drive_minutes, planned_work_minutes, confirmed_at, ist_gefahren) values
      (gen_random_uuid()::text, ${dealFertig}, ${imad}, 60, 240, now(), false),
      (gen_random_uuid()::text, ${dealFertig}, ${jana}, null, null, now(), false),
      (gen_random_uuid()::text, ${dealFertig}, ${lea}, null, null, now(), true),
      (gen_random_uuid()::text, ${dealOffen}, ${imad}, 60, 240, now(), false),
      (gen_random_uuid()::text, ${dealAlt}, ${imad}, 60, 240, now(), false)`;
    await sql`insert into lohn_einstellungen (operating_company_id, workspace_id, spritgeld_cents) values (${firmaK}, ${ws}, 2000)`;
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, created_at) values
      (${randomUUID()}, ${ws}, ${firmaK}, 'bank', 'Bank', '2026-11-01T00:00:00Z')`;
    zeiten = await import("./zeiten");
    lohn = await import("./lohn");
    probe = await import("./probelauf");
  });

  afterAll(async () => {
    if (sql) {
      await sql`delete from ledger_zuordnungen where workspace_id = ${ws}`;
      await sql`delete from employee_ledger where workspace_id = ${ws}`;
      await sql`delete from employee_time_entries where workspace_id = ${ws}`;
      await sql`delete from geldorte where workspace_id = ${ws}`;
      await sql`delete from workspaces where id = ${ws}`;
      await sql.end({ timeout: 5 });
    }
    await h.client?.end({ timeout: 5 });
  });

  it("prüft Zeit, Auftrag und Team", async () => {
    const { ZeitFehler } = zeiten;
    await expect(zeiten.zeitEintragen(ws, { ...eingabe(dealFertig, imad, 60), pauseMinuten: 60 }, null)).rejects.toThrow(ZeitFehler);
    await expect(zeiten.zeitEintragen(ws, { ...eingabe(dealFertig, imad, 0) }, null)).rejects.toMatchObject({ code: "ZEIT_UNGUELTIG" });
    await expect(zeiten.zeitEintragen(ws, eingabe(randomUUID(), imad, 60), null)).rejects.toMatchObject({ code: "AUFTRAG_UNBEKANNT" });
    await expect(zeiten.zeitEintragen(ws, eingabe(dealFertig, randomUUID(), 60), null)).rejects.toMatchObject({ code: "PERSON_UNBEKANNT" });
    await expect(zeiten.zeitEintragen(ws, eingabe(dealFertig, kai, 60), null)).rejects.toMatchObject({ code: "NICHT_IM_TEAM" });
    expect(await zeitZeilen(imad, dealFertig)).toHaveLength(0);
  });

  it("Probelauf: rechnet Lohn aus den neuen Zeiten, schreibt aber nichts", async () => {
    const r = await probe.inTransaktion(true, async (tx) => {
      const lauf = await zeiten.zeitEintragenUndRechnen(ws, eingabe(dealFertig, imad, 360), null, {}, tx);
      return { lauf, zeilen: await probe.geschriebeneZeilen(tx, ws) };
    });
    expect(r.lauf.stufe).toBe("done_unpaid");
    expect(r.lauf.lohn?.gebuchtFuer.map((g) => g.employeeName).sort()).toEqual(["Imad", "Lea"]);
    expect(r.zeilen.zeiten).toEqual([
      expect.objectContaining({ id: r.lauf.zeitId, neu: true, employeeId: imad, dealId: dealFertig, pauseMinuten: 0, startAt: "2026-12-03T07:00:00.000Z" }),
    ]);
    // Imad: 360 Stempelminuten, Fahrt 60 → 300 × 20 €/h + 60 × 15 €/h = 100 + 15.
    const imadLohn = r.zeilen.mitarbeiterkonto.find((z) => z.employeeId === imad);
    expect(imadLohn).toMatchObject({ neu: true, quelle: "lohn", betragCents: 11500, dealId: dealFertig, firmaId: firmaK });
    expect(r.zeilen.mitarbeiterkonto.filter((z) => z.employeeId === lea).map((z) => [z.quelle, z.betragCents]).sort()).toEqual([
      ["lohn", 10000],
      ["spritgeld", 2000],
    ]);
    // Nichts festgeschrieben.
    expect(await zeitZeilen(imad, dealFertig)).toHaveLength(0);
    expect(await lohnZeilen(imad, dealFertig)).toHaveLength(0);
  });

  it("schreibt die Zeit freigegeben und bucht den Lohn; neue Zeiten markieren die Zeile nur", async () => {
    const r = await probe.inTransaktion(false, (tx) => zeiten.zeitEintragenUndRechnen(ws, eingabe(dealFertig, imad, 360), null, {}, tx));
    expect(r.lohn?.gebucht).toBeGreaterThan(0);
    const [zeit] = await zeitZeilen(imad, dealFertig);
    expect(zeit).toMatchObject({ id: r.zeitId, status: "approved", break_minutes: 0, notes: "über Claude" });
    expect((await lohnZeilen(imad, dealFertig)).map((z) => [z.quelle, z.amount, z.pruefen])).toEqual([["lohn", "115.00", null]]);

    // Noch eine Stunde: die Zeile bleibt, wie sie ist, und wird markiert.
    const r2 = await probe.inTransaktion(false, (tx) =>
      zeiten.zeitEintragenUndRechnen(ws, { ...eingabe(dealFertig, imad, 60), startAt: new Date("2026-12-03T15:00:00Z"), endAt: new Date("2026-12-03T16:00:00Z") }, null, {}, tx)
    );
    expect(r2.lohn?.uebersprungen.map((u) => [u.employeeName, u.grund])).toContainEqual(["Imad", "NEUE_ZEITEN"]);
    expect((await lohnZeilen(imad, dealFertig)).map((z) => [z.quelle, z.amount, z.pruefen])).toEqual([["lohn", "115.00", "NEUE_ZEITEN"]]);
    expect((await zeiten.zeitenDerPerson(ws, dealFertig, imad)).map((z) => z.minuten)).toEqual([360, 60]);
  });

  it("Auftrag noch nicht durchgeführt: nur die Zeit, kein Lohn", async () => {
    const r = await probe.inTransaktion(false, (tx) => zeiten.zeitEintragenUndRechnen(ws, eingabe(dealOffen, imad, 120), null, {}, tx));
    expect(r).toMatchObject({ stufe: "booked", lohn: null, altauftrag: false });
    expect(await zeitZeilen(imad, dealOffen)).toHaveLength(1);
    expect(await lohnZeilen(imad, dealOffen)).toHaveLength(0);
  });

  it("Altauftrag: Zeit steht, Lohn nur mit Bestätigung", async () => {
    const r = await probe.inTransaktion(false, (tx) => zeiten.zeitEintragenUndRechnen(ws, eingabe(dealAlt, imad, 120), null, {}, tx));
    expect(r).toMatchObject({ lohn: null, altauftrag: true });
    expect(await zeitZeilen(imad, dealAlt)).toHaveLength(1);
    expect(await lohnZeilen(imad, dealAlt)).toHaveLength(0);
    const b = await probe.inTransaktion(false, (tx) =>
      zeiten.zeitEintragenUndRechnen(ws, { ...eingabe(dealAlt, imad, 60), startAt: new Date("2026-12-03T15:00:00Z"), endAt: new Date("2026-12-03T16:00:00Z") }, null, { bestaetigt: true }, tx)
    );
    expect(b.lohn?.gebucht).toBe(1);
    // 180 Minuten, Fahrt 60: 120 × 20 €/h + 60 × 15 €/h.
    expect((await lohnZeilen(imad, dealAlt)).map((z) => [z.quelle, z.amount])).toEqual([["lohn", "55.00"]]);
  });

  it("lohnErneutBuchen mit eigener Rechenbasis bucht genau diese Basis (manuell)", async () => {
    const r = await lohn.lohnErneutBuchen(ws, dealFertig, jana, null, {
      basis: { art: "stunden", arbeitMin: 300, fahrtMin: 30, satzArbeitCents: 2000, satzFahrtCents: 1500, herkunft: "stempel" },
    });
    expect(r).toEqual({ gebucht: true, spritgeld: false });
    const [z] = await lohnZeilen(jana, dealFertig);
    expect(z).toMatchObject({ quelle: "lohn", amount: "107.50" });
    expect(z.basis).toEqual({ art: "stunden", arbeitMin: 300, fahrtMin: 30, satzArbeitCents: 2000, satzFahrtCents: 1500, herkunft: "manuell" });
    // Außerhalb der Grenzen der Route: abgelehnt, nichts gebucht.
    await expect(
      lohn.lohnErneutBuchen(ws, dealFertig, lea, null, { basis: { art: "pauschale", betragCents: 300_000 } })
    ).rejects.toMatchObject({ code: "AUSSER_RAHMEN" });
    // Schon gebucht: nichts Neues, auch mit anderer Basis.
    expect(await lohn.lohnErneutBuchen(ws, dealFertig, jana, null, { basis: { art: "pauschale", betragCents: 5000 } })).toEqual({
      gebucht: false,
      spritgeld: false,
      grund: "SCHON_GEBUCHT",
    });
  });
});

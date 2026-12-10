import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Altauftrag nach dem Auftragsdatum (Nachtrag 4), über den echten
 * Stufenwechsel `updateRecord` (Hook „Durchgeführt“ mit echtem Lohnlauf). Nur
 * mit EINSATZ_TEST_DATABASE_URL (nie die Anwendungsdatenbank).
 *
 * „Heute“: nur `Date` ist gefälscht (`vi.useFakeTimers({ toFake: ["Date"] })`
 * plus `vi.setSystemTime`), so laufen Hook, `move_completed_at`, Stufenzeit und
 * Prüfliste an festen Tagen; die Timer von postgres.js bleiben echt. Der Start
 * der Lohnabrechnung ist der Bank-Geldort mit `created_at` 15.12.2026 09:00 Berlin.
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
vi.mock("./activity-events", () => ({ emitEvent: async () => {} }));
vi.mock("./nach-zahlung", () => ({ nachZahlung: async () => ({}) }));

describe.skipIf(!url)("Altauftrag nach Auftragsdatum, echter Stufenwechsel", { timeout: 30_000 }, () => {
  let sql: postgres.Sql;
  let lohn: typeof import("./lohn");
  let records: typeof import("./records");
  const ws = randomUUID();
  const [dealObj, ocObj] = [randomUUID(), randomUUID()];
  const [aName, aFirma, aDatum, aStufe, aFertig] = Array.from({ length: 5 }, () => randomUUID());
  const [geplant, durch, bezahlt] = [randomUUID(), randomUUID(), randomUUID()];
  const firma = randomUUID();

  const an = (iso: string) => vi.setSystemTime(new Date(iso));
  const zeilenAm = async (deal: string) =>
    (await sql`select quelle, amount::text as amount, date::text as date from employee_ledger
      where workspace_id = ${ws} and deal_record_id = ${deal} order by quelle`) as postgres.RowList<postgres.Row[]>;

  // Zeitstempel als ISO mit Z: postgres.js wandelt Text für timestamp-Spalten über `new Date()` (sonst Ortszeit).
  /** Terminwahl des Kunden im Portal (mit Link und Angebot, wegen der Fremdschlüssel). */
  const kundenwahl = async (deal: string, datum: string) => {
    const [link, angebot] = [randomUUID(), randomUUID()];
    await sql`insert into customer_status_links (id, workspace_id, deal_record_id, token) values (${link}, ${ws}, ${deal}, ${randomUUID()})`;
    await sql`insert into quotation_date_offers (id, workspace_id, deal_record_id, offer_date) values (${angebot}, ${ws}, ${deal}, ${datum})`;
    await sql`insert into customer_date_selections (id, workspace_id, deal_record_id, customer_link_id, date_offer_id, selected_date) values
      (${randomUUID()}, ${ws}, ${deal}, ${link}, ${angebot}, ${datum})`;
  };
  /** Auftrag mit einer bestätigten Person (Pauschale 150 €, gefahren), ohne Stufe; Datum optional. */
  const auftrag = async (name: string, e: { datum?: string | null; angelegt?: string; fertigAm?: string } = {}) => {
    const [deal, person] = [randomUUID(), randomUUID()];
    await sql`insert into records (id, object_id, created_at, updated_at) values
      (${deal}, ${dealObj}, ${e.angelegt ?? "2026-10-01T10:00:00Z"}, ${e.angelegt ?? "2026-10-01T10:00:00Z"})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value, referenced_record_id) values
      (${randomUUID()}, ${deal}, ${aName}, ${name}, null), (${randomUUID()}, ${deal}, ${aFirma}, null, ${firma})`;
    if (e.datum) await sql`insert into record_values (id, record_id, attribute_id, date_value) values (${randomUUID()}, ${deal}, ${aDatum}, ${e.datum})`;
    if (e.fertigAm) await sql`insert into record_values (id, record_id, attribute_id, timestamp_value) values (${randomUUID()}, ${deal}, ${aFertig}, ${e.fertigAm})`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate, rate_work_cents, rate_drive_cents, lohnart, pauschale_cents) values
      (${person}, ${ws}, ${`Person ${name}`}, '20.00', 2000, 1500, 'pauschale', 15000)`;
    await sql`insert into deal_employees (id, deal_record_id, employee_id, confirmed_at, ist_gefahren) values
      (gen_random_uuid()::text, ${deal}, ${person}, now(), true)`;
    return { deal, person };
  };
  const stufe = (deal: string, status: string) => records.updateRecord(dealObj, deal, { stage: status }, null);

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Altauftrag-Test', ${`t-${ws}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${dealObj}, ${ws}, 'deals', 'Deal', 'Deals'), (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${aName}, ${dealObj}, 'name', 'Name', 'text'),
      (${aFirma}, ${dealObj}, 'operating_company', 'Firma', 'record_reference'),
      (${aDatum}, ${dealObj}, 'move_date', 'Umzug', 'date'),
      (${aStufe}, ${dealObj}, 'stage', 'Stufe', 'status'),
      (${aFertig}, ${dealObj}, 'move_completed_at', 'Durchgeführt am', 'timestamp')`;
    await sql`insert into statuses (id, attribute_id, title, stage_category) values
      (${geplant}, ${aStufe}, 'Geplant', 'booked'), (${durch}, ${aStufe}, 'Durchgeführt', 'done_unpaid'), (${bezahlt}, ${aStufe}, 'Bezahlt', 'paid')`;
    await sql`insert into records (id, object_id) values (${firma}, ${ocObj})`;
    await sql`insert into lohn_einstellungen (operating_company_id, workspace_id, spritgeld_cents) values (${firma}, ${ws}, 2000)`;
    // Start: erster echter Geldort am 15.12.2026, 09:00 Berlin (08:00 UTC, gespeichert ohne Zeitzone wie in Produktion).
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, created_at) values
      (${randomUUID()}, ${ws}, ${firma}, 'bank', 'Bank', '2026-12-15 08:00:00+00')`;
    vi.useFakeTimers({ toFake: ["Date"] });
    lohn = await import("./lohn");
    records = await import("./records");
  });

  afterEach(() => {
    vi.setSystemTime(new Date("2026-12-20T12:00:00Z"));
  });

  afterAll(async () => {
    vi.useRealTimers();
    if (sql) {
      await sql`delete from ledger_zuordnungen where workspace_id = ${ws}`;
      await sql`delete from employee_ledger where workspace_id = ${ws}`;
      await sql`delete from geldorte where workspace_id = ${ws}`;
      await sql`delete from workspaces where id = ${ws}`;
      await sql.end({ timeout: 5 });
    }
    await h.client?.end({ timeout: 5 });
  });

  it("1: Datum 18.12., seit 03.12. Geplant, am 18.12. Durchgeführt: Lohn und Spritgeld gebucht", async () => {
    const { deal } = await auftrag("Müller", { datum: "2026-12-18" });
    an("2026-12-03T09:00:00Z");
    await stufe(deal, geplant);
    an("2026-12-18T16:00:00Z");
    await stufe(deal, durch);
    expect((await zeilenAm(deal)).map((z) => [z.quelle, z.amount, z.date])).toEqual([
      ["lohn", "150.00", "2026-12-18"],
      ["spritgeld", "20.00", "2026-12-18"],
    ]);
    expect(await lohn.istAltauftrag(ws, deal)).toBe(false);
  });

  it("2: Datum 20.11., durchgeführt 20.11., nach dem Start zurück und wieder Durchgeführt: nichts, 409 ohne Bestätigung, nicht in Zu prüfen", async () => {
    const { LohnAltauftrag } = await import("@/lib/lohn");
    const { deal } = await auftrag("Alt Hin Her", { datum: "2026-11-20" });
    an("2026-11-20T15:00:00Z");
    await stufe(deal, durch);
    an("2026-12-16T09:00:00Z");
    await stufe(deal, geplant);
    an("2026-12-16T10:00:00Z");
    await stufe(deal, durch);
    expect(await zeilenAm(deal)).toHaveLength(0);
    expect(await lohn.istAltauftrag(ws, deal)).toBe(true);
    await expect(lohn.lohnFuerAuftragBuchen(ws, deal, "u1")).rejects.toBeInstanceOf(LohnAltauftrag);
    expect(await lohn.ladePruefliste(ws, deal)).toEqual([]);
    expect(await zeilenAm(deal)).toHaveLength(0);
  });

  it("3: Altdaten, Datum 25.10., ohne move_completed_at, nach dem Start geändert und auf Bezahlt: Altauftrag", async () => {
    const { LohnAltauftrag } = await import("@/lib/lohn");
    const { deal } = await auftrag("Alt Daten", { datum: "2026-10-25", angelegt: "2026-10-01T10:00:00Z" });
    an("2026-12-17T09:00:00Z");
    await records.updateRecord(dealObj, deal, { name: "Alt Daten (geändert)" }, null);
    await stufe(deal, bezahlt);
    expect(await lohn.istAltauftrag(ws, deal)).toBe(true);
    expect(await lohn.ladePruefliste(ws, deal)).toEqual([]);
    await expect(lohn.lohnFuerAuftragBuchen(ws, deal, "u1")).rejects.toBeInstanceOf(LohnAltauftrag);
    expect(await zeilenAm(deal)).toHaveLength(0);
  });

  it("4: Datum 16.12., direkt auf Bezahlt (nie Durchgeführt): kein Altauftrag, NICHT_GEBUCHT, buchen ohne Bestätigung", async () => {
    const { deal, person } = await auftrag("Direkt Bezahlt", { datum: "2026-12-16" });
    an("2026-12-17T09:00:00Z");
    await stufe(deal, geplant);
    await stufe(deal, bezahlt);
    expect(await zeilenAm(deal)).toHaveLength(0);
    expect(await lohn.istAltauftrag(ws, deal)).toBe(false);
    expect((await lohn.ladePruefliste(ws, deal)).map((p) => [p.employeeId, p.grund])).toEqual([[person, "NICHT_GEBUCHT"]]);
    expect((await lohn.lohnFuerAuftragBuchen(ws, deal, "u1")).gebucht).toBe(2);
    expect(await lohn.ladePruefliste(ws, deal)).toEqual([]);
  });

  it("5: ohne Datum zählt move_completed_at, sonst created_at (jeweils als Tag in Berlin)", async () => {
    an("2026-12-20T12:00:00Z");
    const fertigAlt = await auftrag("Ohne Datum fertig alt", { datum: null, fertigAm: "2026-12-01T10:00:00Z", angelegt: "2026-12-16T10:00:00Z" });
    const fertigNeu = await auftrag("Ohne Datum fertig neu", { datum: null, fertigAm: "2026-12-16T10:00:00Z", angelegt: "2026-11-01T10:00:00Z" });
    const angelegtAlt = await auftrag("Ohne Datum angelegt alt", { datum: null, angelegt: "2026-11-01T10:00:00Z" });
    const angelegtNeu = await auftrag("Ohne Datum angelegt neu", { datum: null, angelegt: "2026-12-16T10:00:00Z" });
    // 14.12., 23:30 UTC ist in Berlin schon der 15.12.: Starttag, also normal.
    const grenze = await auftrag("Ohne Datum Mitternacht", { datum: null, angelegt: "2026-12-14T23:30:00Z" });
    expect(await lohn.istAltauftrag(ws, fertigAlt.deal)).toBe(true);
    expect(await lohn.istAltauftrag(ws, fertigNeu.deal)).toBe(false);
    expect(await lohn.istAltauftrag(ws, angelegtAlt.deal)).toBe(true);
    expect(await lohn.istAltauftrag(ws, angelegtNeu.deal)).toBe(false);
    expect(await lohn.istAltauftrag(ws, grenze.deal)).toBe(false);
    // Auf Durchgeführt: der Hook bucht beim alten move_completed_at nicht (er überschreibt es nie), bei den neuen schon.
    for (const a of [fertigAlt, fertigNeu, angelegtNeu]) await stufe(a.deal, durch);
    expect(await zeilenAm(fertigAlt.deal)).toHaveLength(0);
    expect(await zeilenAm(fertigNeu.deal)).toHaveLength(2);
    expect(await zeilenAm(angelegtNeu.deal)).toHaveLength(2);
  });

  it("6: Datum am Starttag (15.12.): normaler Auftrag, Hook bucht", async () => {
    const { deal } = await auftrag("Starttag", { datum: "2026-12-15" });
    expect(await lohn.istAltauftrag(ws, deal)).toBe(false);
    an("2026-12-15T17:00:00Z");
    await stufe(deal, durch);
    expect((await zeilenAm(deal)).map((z) => z.quelle)).toEqual(["lohn", "spritgeld"]);
  });

  it("I1: Kundenwahl 12.12., im Plan auf 18.12. verschoben (move_date), am 18.12. Durchgeführt: kein Altauftrag, Lohn mit Datum 18.12.", async () => {
    const { deal } = await auftrag("Verschoben Später", { datum: "2026-12-18" });
    await kundenwahl(deal, "2026-12-12");
    expect(await lohn.auftragsDatum(ws, deal)).toBe("2026-12-18");
    expect(await lohn.istAltauftrag(ws, deal)).toBe(false);
    an("2026-12-18T16:00:00Z");
    await stufe(deal, durch);
    expect((await zeilenAm(deal)).map((z) => [z.quelle, z.date])).toEqual([
      ["lohn", "2026-12-18"],
      ["spritgeld", "2026-12-18"],
    ]);
  });

  it("I1 umgekehrt: Kundenwahl 18.12., move_date 12.12.: Altauftrag; ohne move_date zählt die Kundenwahl", async () => {
    const { deal } = await auftrag("Verschoben Früher", { datum: "2026-12-12" });
    await kundenwahl(deal, "2026-12-18");
    expect(await lohn.istAltauftrag(ws, deal)).toBe(true);
    const { deal: nurWahl } = await auftrag("Nur Kundenwahl", { datum: null, angelegt: "2026-11-01T10:00:00Z" });
    await kundenwahl(nurWahl, "2026-12-18");
    expect(await lohn.auftragsDatum(ws, nurWahl)).toBe("2026-12-18");
    expect(await lohn.istAltauftrag(ws, nurWahl)).toBe(false);
  });

  it("I3: Auftrag vom 21.12. (nach dem Start), erst am 01.03. auf Bezahlt ohne Lohn: in Zu prüfen; Stufe damals betreten: nicht", async () => {
    const spaet = await auftrag("Spät Abgerechnet", { datum: "2026-12-21" });
    const frueh = await auftrag("Früh Abgerechnet", { datum: "2026-12-21" });
    an("2026-12-21T12:00:00Z");
    await stufe(frueh.deal, bezahlt);
    an("2027-03-01T09:00:00Z");
    await stufe(spaet.deal, bezahlt);
    expect((await lohn.ladePruefliste(ws, spaet.deal)).map((p) => [p.employeeId, p.grund])).toEqual([[spaet.person, "NICHT_GEBUCHT"]]);
    // 70 Tage her, Stufe auch damals betreten: außerhalb des Fensters.
    expect(await lohn.ladePruefliste(ws, frueh.deal)).toEqual([]);
  });

  it("ohne jedes Datum direkt auf Bezahlt, von Hand gebucht: Zeilen tragen den Buchungstag; alt/neu richtet sich weiter nach der Anlage", async () => {
    // Angelegt 16.12. (nach dem Start), nie datiert, am 20.03.2027 direkt auf Bezahlt und dann gebucht.
    const neu = await auftrag("Ohne Datum Bezahlt", { datum: null, angelegt: "2026-12-16T10:00:00Z" });
    an("2027-03-20T09:00:00Z");
    await stufe(neu.deal, bezahlt);
    expect(await lohn.auftragsDatum(ws, neu.deal)).toBe("2026-12-16");
    expect(await lohn.istAltauftrag(ws, neu.deal)).toBe(false);
    expect((await lohn.lohnFuerAuftragBuchen(ws, neu.deal, "u1")).gebucht).toBe(2);
    expect((await zeilenAm(neu.deal)).map((z) => [z.quelle, z.date])).toEqual([
      ["lohn", "2027-03-20"],
      ["spritgeld", "2027-03-20"],
    ]);
    // Angelegt vor dem Start: weiter ein Altauftrag (Anlage zählt für alt/neu), gebucht nur mit Bestätigung, Zeilen am Buchungstag.
    const alt = await auftrag("Ohne Datum Alt Bezahlt", { datum: null, angelegt: "2026-11-01T10:00:00Z" });
    await stufe(alt.deal, bezahlt);
    expect(await lohn.istAltauftrag(ws, alt.deal)).toBe(true);
    await lohn.lohnFuerAuftragBuchen(ws, alt.deal, "u1", { bestaetigt: true });
    expect((await zeilenAm(alt.deal)).map((z) => z.date)).toEqual(["2027-03-20", "2027-03-20"]);
  });
});

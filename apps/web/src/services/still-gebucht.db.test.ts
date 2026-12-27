import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { berlinDateString } from "@/lib/berlin-date";

/**
 * Stille Kundenzahlung bis zum Cron, gegen eine Wegwerf-Datenbank: Werkzeug,
 * `nachZahlung`, Rechnungs-Upload und die Auswahl von `bewertung-auto` laufen
 * echt, dazu die Zahlungs-Route der Oberfläche. Ersetzt sind nur der Versand
 * (Bewertung, WhatsApp, E-Mail), der Kundenlink und die Anmeldung. Nur mit GELD_TEST_DATABASE_URL.
 */
const url = process.env.GELD_TEST_DATABASE_URL;
const m = vi.hoisted(() => ({ mails: [] as string[], ctx: null as null | Record<string, unknown> }));

vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const pg = (await import("postgres")).default;
  const schema = await import("@/db/schema");
  const client = pg(process.env.GELD_TEST_DATABASE_URL ?? "postgres://ungenutzt@127.0.0.1:1/x", { max: 6, onnotice: () => {} });
  return { db: drizzle(client, { schema }), __client: client };
});
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("./customer-portal-data", async (orig) => ({
  ...(await orig<typeof import("./customer-portal-data")>()),
  ensureCustomerStatusLink: async () => ({ token: "tok" }),
  loadContextByToken: async () => ({
    meta: { revoked: false, featureDisabled: false },
    customerDisplayName: "Anna Berger",
    dealNumber: null,
    branding: { displayName: "Kottke", googleReviewUrl: null, anrede: "sie" },
  }),
}));
vi.mock("./customer-portal-emails", () => ({
  sendPortalNotificationEmail: async (e: { dealRecordId: string; subject: string }) => {
    m.mails.push(`${e.dealRecordId}: ${e.subject}`);
    return { sent: true };
  },
}));

const TAG = 24 * 3600 * 1000;
/** Nächster Dienstag 11 Uhr Berlin, mindestens zwei Tage voraus: Verzug vorbei, Sendezeit offen. */
function cronZeit(): Date {
  const d = new Date(Date.now() + 2 * TAG);
  while (d.getUTCDay() !== 2) d.setTime(d.getTime() + TAG);
  d.setUTCHours(10, 0, 0, 0);
  return d;
}

describe.skipIf(!url)("Still gebuchte Kundenzahlung: später keine Bewertungsanfrage und keine Anzahlungsmeldung (DB)", { timeout: 60_000 }, () => {
  let sql: postgres.Sql;
  let w: typeof import("@/lib/mcp/geld-werkzeuge");
  let nach: typeof import("./nach-zahlung");
  let cron: typeof import("./bewertung-automatik");
  let portal: typeof import("./customer-portal-notifications");
  let rechnungen: typeof import("./rechnungen");
  const ws = randomUUID();
  const [oDeals, oPeople, oFirmen] = [randomUUID(), randomUUID(), randomUUID()];
  const a = { name: randomUUID(), firma: randomUUID(), stage: randomUUID(), umzug: randomUUID(), person: randomUUID(), firmaName: randomUUID(), fertig: randomUUID() };
  const st = { gebucht: randomUUID(), done: randomUUID(), paid: randomUUID() };
  const [firma, kasse] = [randomUUID(), randomUUID()];
  const nutzer = randomUUID();
  const ctx = { workspaceId: ws, userId: nutzer, workspaceRole: "admin" as const };
  let deal = "";

  const datum = new Date(Date.now() - 5 * TAG).toISOString().slice(0, 10);
  const buchen = async (e: Record<string, unknown> = {}) =>
    (await w.geldWerkzeug(ctx, "crm_kundenzahlung_buchen", { auftrag: deal, betragCents: 100000, geldort: "Barkasse", datum, zahlungsart: "Bar", dryRun: false, ...e })) as Record<string, any>;
  const vermerke = () => sql`select art, status, sperre, operating_company_record_id as firma from review_vormerkungen where deal_record_id = ${deal} and sperre = 'STILL_GEBUCHT'`;
  const bezahltAm = async () => (await sql`select bezahlt_am from deal_workflow_state where record_id = ${deal}`)[0]?.bezahlt_am ?? null;
  const mails = () => m.mails.filter((x) => x.startsWith(deal));

  async function rechnung(cent = 100000) {
    await sql`insert into deal_invoices (id, workspace_id, deal_record_id, operating_company_id, herkunft, status, brutto_cent, rechnungstag, faellig_am)
      values (${randomUUID()}, ${ws}, ${deal}, ${firma}, 'upload', 'gestellt', ${cent}, ${datum}, ${datum})`;
  }
  /** Rechnung über den echten Upload-Weg, der danach `nachZahlung` ohne Option aufruft. */
  const hochladen = (bruttoCent: number) =>
    rechnungen.rechnungHochladen(
      { workspaceId: ws, dealRecordId: deal, documentType: "invoice", fileName: "rechnung.pdf", fileContent: "JVBERi0xLjQ=", mimeType: "application/pdf", fileSize: 8 } as never,
      { bruttoCent, abweichungGrund: "Altbestand nachgetragen", faelligAm: null, durchAgent: false, userId: nutzer }
    );
  /** Zwei Läufe des Cron-Dienstes; Anzahl der Sendungen für diesen Auftrag. */
  async function cronSendungen(): Promise<number> {
    const senden = vi.fn(async (_ws: string, _deal: string) => ({ gesendet: true as const, gespraechId: "g" }));
    const jetzt = cronZeit();
    for (const t of [jetzt, new Date(jetzt.getTime() + 15 * 60 * 1000)]) await cron.bewertungAutomatikLauf(t, { senden: senden as never });
    return senden.mock.calls.filter((c) => c[1] === deal).length;
  }

  const tag = (tage: number) => berlinDateString(new Date(Date.now() + tage * TAG));
  const terminSetzen = (t: string) => sql`update record_values set date_value = ${t}::date where record_id = ${deal} and attribute_id = ${a.umzug}`;
  const terminLoeschen = () => sql`delete from record_values where record_id = ${deal} and attribute_id = ${a.umzug}`;
  /** Umzug in drei Tagen, Stufe Gebucht. */
  async function umzugStehtAus() {
    await terminSetzen(tag(3));
    await sql`update record_values set text_value = ${st.gebucht} where record_id = ${deal} and attribute_id = ${a.stage}`;
  }
  /** Die Uhr der App vorstellen (nur `Date`), der Umzug ist dann vorbei. */
  const uhrVor = (tage: number) => vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + tage * TAG });
  /** Stufe auf Durchgeführt über den echten Dienst, samt `move_completed_at` und `nachZahlung`. */
  async function durchgefuehrt() {
    const { updateRecord } = await import("./records");
    await updateRecord(oDeals, deal, { stage: st.done }, nutzer);
  }
  /** Zahlung wie ein Mensch in der Oberfläche, über die echte Route. */
  async function imBrowser(amount: string) {
    m.ctx = { userId: nutzer, workspaceId: ws, workspaceRole: "admin", authMethod: "cookie" };
    const { POST } = await import("@/app/api/v1/deals/[recordId]/payments/route");
    const req = new NextRequest(`http://x/api/v1/deals/${deal}/payments`, { method: "POST", body: JSON.stringify({ date: tag(0), amount, paymentMethod: "cash" }) });
    expect((await POST(req, { params: Promise.resolve({ recordId: deal }) })).status).toBe(201);
    // Die Route wartet nicht auf die Meldung; derselbe Aufruf noch einmal, damit der Test es tut.
    await portal.maybeNotifyDepositReceived({ workspaceId: ws, dealRecordId: deal });
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  beforeAll(async () => {
    sql = postgres(url!, { max: 2, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Still', ${`s-${ws}`})`;
    await sql`insert into users (id, name, email) values (${nutzer}, 'Test', ${`${nutzer}@example.com`})`;
    await sql`insert into workspace_settings (workspace_id, key, value_plain) values (${ws}, 'portal_notifications_enabled', 'true')`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${oDeals}, ${ws}, 'deals', 'Deal', 'Deals'), (${oPeople}, ${ws}, 'people', 'Person', 'Personen'), (${oFirmen}, ${ws}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${a.name}, ${oDeals}, 'name', 'Name', 'text'), (${a.firma}, ${oDeals}, 'operating_company', 'Firma', 'record_reference'),
      (${a.stage}, ${oDeals}, 'stage', 'Stufe', 'status'), (${a.umzug}, ${oDeals}, 'move_date', 'Umzug', 'date'), (${a.fertig}, ${oDeals}, 'move_completed_at', 'Durchgeführt am', 'timestamp'),
      (${a.person}, ${oDeals}, 'associated_people', 'Personen', 'record_reference'), (${a.firmaName}, ${oFirmen}, 'name', 'Name', 'text')`;
    await sql`insert into statuses (id, attribute_id, title, stage_category, sort_order) values
      (${st.gebucht}, ${a.stage}, 'Gebucht', 'booked', 4), (${st.done}, ${a.stage}, 'Durchgeführt', 'done_unpaid', 5), (${st.paid}, ${a.stage}, 'Bezahlt', 'paid', 6)`;
    await sql`insert into records (id, object_id) values (${firma}, ${oFirmen})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value) values (${randomUUID()}, ${firma}, ${a.firmaName}, 'Kottke Umzüge')`;
    await sql`insert into company_settings (operating_company_record_id, workspace_id, bewertung_modus, bewertung_modus_seit)
      values (${firma}, ${ws}, 'senden', ${new Date(Date.now() - 25 * TAG)})`;
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, start_datum, startbestand_cents, created_at)
      values (${kasse}, ${ws}, ${firma}, 'bar', 'Barkasse', '2026-01-01', 0, '2026-01-01T00:00:00Z')`;
    w = await import("@/lib/mcp/geld-werkzeuge");
    nach = await import("./nach-zahlung");
    cron = await import("./bewertung-automatik");
    portal = await import("./customer-portal-notifications");
    rechnungen = await import("./rechnungen");
  });

  /** Umzug vor 20 Tagen, durchgeführt, 1.000 € Festpreis, 200 € Anzahlung vereinbart. */
  beforeEach(async () => {
    m.mails = [];
    deal = randomUUID();
    const person = randomUUID();
    await sql`insert into records (id, object_id) values (${deal}, ${oDeals}), (${person}, ${oPeople})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value, referenced_record_id, date_value) values
      (${randomUUID()}, ${deal}, ${a.name}, 'Umzug Berger', null, null), (${randomUUID()}, ${deal}, ${a.stage}, ${st.done}, null, null),
      (${randomUUID()}, ${deal}, ${a.firma}, null, ${firma}, null), (${randomUUID()}, ${deal}, ${a.person}, null, ${person}, null),
      (${randomUUID()}, ${deal}, ${a.umzug}, null, null, ${new Date(Date.now() - 20 * TAG).toISOString().slice(0, 10)}::date)`;
    await sql`insert into quotations (id, deal_record_id, is_variable, fixed_price, deposit_required_cents) values (${randomUUID()}, ${deal}, false, '1000.00', 20000)`;
  });

  afterAll(async () => {
    if (sql) {
      for (const t of ["review_vormerkungen", "deal_invoices", "deal_documents", "payments", "customer_date_selections", "beleg_number_counters", "geldorte", "company_settings", "activity_events"]) {
        await sql`delete from ${sql(t)} where workspace_id = ${ws}`;
      }
      await sql`delete from workspaces where id = ${ws}`;
      await sql`delete from users where id = ${nutzer}`;
      await sql.end({ timeout: 5 });
    }
    await ((await import("@/db")) as unknown as { __client: postgres.Sql }).__client.end({ timeout: 5 });
  });

  it("voll bezahlt still gebucht, danach nachZahlung ohne Option: bezahlt_am steht, der Cron sendet nichts", async () => {
    await rechnung();
    await buchen();
    expect(await bezahltAm()).toBeNull();
    expect(await cronSendungen()).toBe(0);
    await nach.nachZahlung(ws, deal, nutzer);
    expect(await bezahltAm()).not.toBeNull();
    expect(await cronSendungen()).toBe(0);
    expect(await vermerke()).toMatchObject([{ art: "auto", status: "verworfen", firma }]);
  });

  it("Gegenprobe: mit kundeBenachrichtigen true sendet der Cron genau eine Anfrage", async () => {
    await rechnung();
    await buchen({ kundeBenachrichtigen: true });
    await nach.nachZahlung(ws, deal, nutzer);
    expect(await vermerke()).toHaveLength(0);
    expect(await cronSendungen()).toBe(1);
  });

  it("alte Rechnung wird erst nach der stillen Buchung hochgeladen: nichts gesendet", async () => {
    await buchen();
    await hochladen(100000);
    expect(await bezahltAm()).not.toBeNull();
    expect(await cronSendungen()).toBe(0);
  });

  it("Stunden-Auftrag: beim Buchen ist der Rest unbekannt, voll wird er erst mit der Rechnung: nichts gesendet", async () => {
    await sql`update quotations set is_variable = true, fixed_price = null where deal_record_id = ${deal}`;
    expect((await buchen()).offenerRest).toEqual({ vorherCents: null, danachCents: null });
    await hochladen(100000);
    expect(await bezahltAm()).not.toBeNull();
    expect(await cronSendungen()).toBe(0);
  });

  it("Teilzahlung still, Rest über die Oberfläche: nichts gesendet; zwei stille Buchungen, ein Vermerk", async () => {
    await rechnung();
    await buchen({ betragCents: 30000 });
    await buchen({ betragCents: 20000 });
    expect(await vermerke()).toHaveLength(1);
    const { createPayment } = await import("./financial");
    await createPayment(ws, deal, { date: datum, amount: "500.00", paymentMethod: "cash", quelle: "hand", createdBy: nutzer });
    await nach.nachZahlung(ws, deal, nutzer);
    expect(await bezahltAm()).not.toBeNull();
    expect(await cronSendungen()).toBe(0);
  });

  it("erst still, dann der Rest mit kundeBenachrichtigen true: die Automatik gilt wieder, die stille Anzahlung bleibt still", async () => {
    await rechnung();
    await buchen({ betragCents: 30000 });
    await buchen({ betragCents: 70000, kundeBenachrichtigen: true });
    expect(await vermerke()).toHaveLength(0);
    expect(mails()).toEqual([]);
    expect(await cronSendungen()).toBe(1);
  });

  it("Umzug steht aus: Anzahlung still, nach dem Umzug bucht ein Mensch den Rest: der Cron merkt vor und sendet einmal, „Anzahlung erhalten“ bleibt stumm", async () => {
    await umzugStehtAus();
    const v = await buchen({ betragCents: 20000, dryRun: true });
    const b = await buchen({ betragCents: 20000 });
    for (const r of [v, b]) {
      expect(r.bewertungsAutomatikGesperrt).toBe(false);
      expect(r.hinweise[0]).toContain("Der Umzug steht noch aus, die automatische Bewertungsanfrage nach dem Umzug bleibt möglich");
      expect(r.hinweise.join()).toContain("auch später nicht automatisch raus");
    }
    expect(await vermerke()).toHaveLength(0);
    expect(await cronSendungen()).toBe(0);

    uhrVor(4);
    await durchgefuehrt();
    await hochladen(100000);
    expect(await bezahltAm()).toBeNull();
    await imBrowser("800.00");
    expect(await bezahltAm()).not.toBeNull();
    expect(mails().filter((x) => x.includes("Anzahlung"))).toEqual([]);
    expect(await cronSendungen()).toBe(1);
    expect(await sql`select art, sperre from review_vormerkungen where deal_record_id = ${deal}`).toMatchObject([{ art: "auto", sperre: null }]);
  });

  it("Umzug steht aus und still voll bezahlt: vorher nichts, nach „Durchgeführt“ mit Rechnung genau eine Anfrage", async () => {
    await umzugStehtAus();
    await buchen();
    expect(await cronSendungen()).toBe(0);
    uhrVor(4);
    await rechnung();
    await durchgefuehrt();
    expect(await bezahltAm()).not.toBeNull();
    expect(await cronSendungen()).toBe(1);
  });

  it("vor dem Umzug still, danach noch einmal still: jetzt entsteht die Sperre, nichts gesendet", async () => {
    await umzugStehtAus();
    await rechnung();
    await buchen({ betragCents: 20000 });
    expect(await vermerke()).toHaveLength(0);
    uhrVor(4);
    await durchgefuehrt();
    expect((await buchen({ betragCents: 30000 })).bewertungsAutomatikGesperrt).toBe(true);
    expect(await vermerke()).toMatchObject([{ art: "auto", status: "verworfen", firma }]);
    await imBrowser("500.00");
    expect(await bezahltAm()).not.toBeNull();
    expect(await cronSendungen()).toBe(0);
  });

  it("Termin heute, vergangen oder unbekannt sperrt; morgen oder nur die Kundenwahl in der Zukunft nicht", async () => {
    const stand = async () => {
      const r = await buchen({ betragCents: 1000, trotzDublette: true });
      expect(r.bewertungsAutomatikGesperrt).toBe((await vermerke()).length === 1);
      expect((await buchen({ betragCents: 1000, dryRun: true, trotzDublette: true })).bewertungsAutomatikGesperrt).toBe(r.bewertungsAutomatikGesperrt);
      await sql`delete from review_vormerkungen where deal_record_id = ${deal}`;
      return r.bewertungsAutomatikGesperrt;
    };
    for (const [tage, gesperrt] of [[0, true], [-1, true], [1, false]] as const) {
      await terminSetzen(tag(tage));
      expect(await stand(), String(tage)).toBe(gesperrt);
    }
    await terminLoeschen();
    expect(await stand(), "ohne Termin").toBe(true);
    const [link, angebot] = [randomUUID(), randomUUID()];
    await sql`insert into customer_status_links (id, workspace_id, deal_record_id, token) values (${link}, ${ws}, ${deal}, ${link})`;
    await sql`insert into quotation_date_offers (id, workspace_id, deal_record_id, offer_date) values (${angebot}, ${ws}, ${deal}, ${tag(5)})`;
    await sql`insert into customer_date_selections (id, workspace_id, deal_record_id, customer_link_id, date_offer_id, selected_date) values (${randomUUID()}, ${ws}, ${deal}, ${link}, ${angebot}, ${tag(5)})`;
    expect(await stand(), "Kundenwahl").toBe(false);
  });

  it("eine frühere Sperre bleibt stehen, auch wenn der Termin danach in der Zukunft liegt; Antwort und Hinweis sagen es", async () => {
    await buchen({ betragCents: 1000 });
    await terminSetzen(tag(10));
    const r = await buchen({ betragCents: 2000 });
    expect(r.bewertungsAutomatikGesperrt).toBe(true);
    expect(r.hinweise[0]).toContain("eine frühere stille Buchung");
    expect(await vermerke()).toHaveLength(1);
  });

  it("Vorschau hinterlässt keinen Vermerk, nennt aber den Hinweis", async () => {
    const v = await buchen({ dryRun: true });
    expect(v.hinweise.join()).toContain("auch später nicht automatisch raus");
    expect(await vermerke()).toHaveLength(0);
    expect(await sql`select id from activity_events where record_id = ${deal}`).toHaveLength(0);
  });

  it("Anzahlung: still gedeckt geht die Meldung auch nach dem Bearbeiten nicht raus; sonst wie bisher", async () => {
    await buchen({ betragCents: 20000 });
    await buchen({ betragCents: 5000 });
    expect(await sql`select payload from activity_events where record_id = ${deal} and event_type = 'portal.notification_unterdrueckt'`).toHaveLength(1);
    // Was die Zahlungs-Route nach Bearbeiten und Korrigieren aufruft.
    await portal.maybeNotifyDepositReceived({ workspaceId: ws, dealRecordId: deal });
    expect(mails()).toEqual([]);
    // Andere Portal-Nachrichten bleiben an.
    await portal.maybeNotifyPortalEvent("departure", { workspaceId: ws, dealRecordId: deal });
    expect(mails()).toHaveLength(1);
  });

  it("Gegenprobe Anzahlung: nicht gedeckt still gebucht, dann im Browser gedeckt: die Meldung geht einmal raus, der Hinweis sagt es", async () => {
    const r = await buchen({ betragCents: 10000 });
    expect(r.hinweise.join()).toContain("kann später noch rausgehen");
    await portal.maybeNotifyDepositReceived({ workspaceId: ws, dealRecordId: deal });
    expect(mails()).toEqual([]);
    const { createPayment } = await import("./financial");
    await createPayment(ws, deal, { date: datum, amount: "100.00", paymentMethod: "cash", quelle: "hand", createdBy: nutzer });
    for (let i = 0; i < 2; i++) await portal.maybeNotifyDepositReceived({ workspaceId: ws, dealRecordId: deal });
    expect(mails()).toHaveLength(1);
  });

  it("zwei verschiedene Beträge gleichzeitig: beide gebucht, ein Vermerk, genau eine Antwort warnt vor der Überzahlung", async () => {
    const r = await Promise.all([buchen({ betragCents: 60000 }), buchen({ betragCents: 70000 })]);
    expect(r.map((x) => x.summeDanachCents).sort()).toContain(130000);
    expect(r.filter((x) => x.warnungen.join().includes("übersteigen"))).toHaveLength(1);
    expect(await vermerke()).toHaveLength(1);
  });
});

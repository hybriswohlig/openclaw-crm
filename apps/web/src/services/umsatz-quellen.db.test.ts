import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `ladeUmsatzQuellen` gegen eine Wegwerf-Datenbank (Schema aktuell).
 * Läuft nur mit UMSATZ_QUELLEN_TEST_DATABASE_URL (nie die Anwendungsdatenbank).
 * Die Website-Zuordnung (PostHog) ist gemockt, es gibt kein Netz.
 */
const url = process.env.UMSATZ_QUELLEN_TEST_DATABASE_URL;

type AttributeDealsOpts = { signal?: AbortSignal };
const held = vi.hoisted(() => ({
  client: null as { end: (opts?: { timeout?: number }) => Promise<void> } | null,
  posthog: true,
  attributeDeals: null as null | ((ws: string, ids: string[], opts?: { signal?: AbortSignal }) => Promise<Map<string, { quelle: string }>>),
  /** Workspaces, für die `ladeLeadsRoh` wirklich gelaufen ist. */
  boardGeladen: [] as string[],
}));

vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const pg = (await import("postgres")).default;
  const schema = await import("@/db/schema");
  const client = pg(process.env.UMSATZ_QUELLEN_TEST_DATABASE_URL ?? "postgres://ungenutzt@127.0.0.1:1/x", { max: 2, onnotice: () => {} });
  held.client = client;
  return { db: drizzle(client, { schema }) };
});

const attributeDeals = vi.fn((ws: string, ids: string[], opts?: AttributeDealsOpts) => held.attributeDeals!(ws, ids, opts));
vi.mock("@/services/website-analytics", () => ({ isPosthogConfigured: () => held.posthog }));
vi.mock("@/services/website-insights", () => ({
  attributeDeals: (ws: string, ids: string[], opts?: AttributeDealsOpts) => attributeDeals(ws, ids, opts),
}));
vi.mock("@/services/leads-board", async (importOriginal) => {
  const echt = await importOriginal<typeof import("@/services/leads-board")>();
  return {
    ...echt,
    ladeLeadsRoh: (ws: string, jetzt: Date) => {
      held.boardGeladen.push(ws);
      return echt.ladeLeadsRoh(ws, jetzt);
    },
  };
});

import { kennzahlen } from "@/lib/umsatz-quellen";
import { getProfitSummary } from "./financial";
import { ladeUmsatzQuellen, umsatzQuellenCacheLeeren, webHerkunftLaden } from "./umsatz-quellen";

async function clientSchliessen(): Promise<void> {
  const client = held.client;
  held.client = null;
  await client?.end({ timeout: 5 });
}

afterAll(async () => {
  await clientSchliessen();
});

/** 11.12.2026, 12:00 Berlin. 30 Tage: 12.11. bis 11.12.; davor 13.10. bis 11.11. */
const JETZT = new Date("2026-12-11T11:00:00.000Z");

describe.skipIf(!url)("ladeUmsatzQuellen gegen Postgres", { timeout: 30_000 }, () => {
  let sql: postgres.Sql | undefined;
  const ws = randomUUID();
  const wsFremd = randomUUID();
  const O = { deals: randomUUID(), oc: randomUUID(), fremdDeals: randomUUID() };
  const A = {
    name: randomUUID(),
    stage: randomUUID(),
    firma: randomUUID(),
    quelle: randomUUID(),
    payload: randomUUID(),
    besichtigung: randomUUID(),
    fremdStage: randomUUID(),
  };
  const S = {
    neu: randomUUID(),
    kontakt: randomUUID(),
    angebot: randomUUID(),
    gebucht: randomUUID(),
    durch: randomUUID(),
    bezahlt: randomUUID(),
    verloren: randomUUID(),
    keinLead: randomUUID(),
    fremdAngebot: randomUUID(),
  };
  const Q = { klein: randomUUID(), wa: randomUUID(), empfehlung: randomUUID(), formular: randomUUID() };
  const ocA = randomUUID();
  const ocB = randomUUID();
  const kanal = { mail: randomUUID(), wa: randomUUID(), sms: randomUUID(), fremd: randomUUID() };
  const kontakt = randomUUID();
  const mitarbeiter = randomUUID();
  const d = {
    klein: randomUUID(),
    waMail: randomUUID(),
    immo: randomUUID(),
    durchKosten: randomUUID(),
    ohnePersonal: randomUUID(),
    formular: randomUUID(),
    direkt: randomUUID(),
    unbekannt: randomUUID(),
    grenze: randomUUID(),
    besichtigt: randomUUID(),
    vorher: randomUUID(),
    alt: randomUUID(),
    keinLead: randomUUID(),
    kontaktart: randomUUID(),
    geloescht: randomUUID(),
    fremd: randomUUID(),
  };

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'UQ Test', ${`uq-${ws}`}), (${wsFremd}, 'Fremd', ${`uqf-${wsFremd}`})`;
    await sql`
      insert into objects (id, workspace_id, slug, singular_name, plural_name) values
        (${O.deals}, ${ws}, 'deals', 'Deal', 'Deals'),
        (${O.oc}, ${ws}, 'operating_companies', 'Firma', 'Firmen'),
        (${O.fremdDeals}, ${wsFremd}, 'deals', 'Deal', 'Deals')
    `;
    await sql`
      insert into attributes (id, object_id, slug, title, type) values
        (${A.name}, ${O.deals}, 'name', 'Name', 'text'),
        (${A.stage}, ${O.deals}, 'stage', 'Stufe', 'status'),
        (${A.firma}, ${O.deals}, 'operating_company', 'Firma', 'record_reference'),
        (${A.quelle}, ${O.deals}, 'source_channel', 'Quelle', 'select'),
        (${A.payload}, ${O.deals}, 'moving_lead_payload', 'Payload', 'json'),
        (${A.besichtigung}, ${O.deals}, 'besichtigung_am', 'Besichtigung', 'date'),
        (${A.fremdStage}, ${O.fremdDeals}, 'stage', 'Stufe', 'status')
    `;
    await sql`
      insert into statuses (id, attribute_id, title, stage_category, sort_order) values
        (${S.neu}, ${A.stage}, 'Neue Anfrage', 'open_new', 0),
        (${S.kontakt}, ${A.stage}, 'In Kontakt', 'open_engaged', 1),
        (${S.angebot}, ${A.stage}, 'Angebot', 'quoted', 2),
        (${S.gebucht}, ${A.stage}, 'Gebucht', 'booked', 3),
        (${S.durch}, ${A.stage}, 'Durchgeführt', 'done_unpaid', 4),
        (${S.bezahlt}, ${A.stage}, 'Bezahlt', 'paid', 5),
        (${S.verloren}, ${A.stage}, 'Verloren', 'lost', 6),
        (${S.keinLead}, ${A.stage}, 'Kein Lead', 'kein_lead', 7),
        (${S.fremdAngebot}, ${A.fremdStage}, 'Angebot', 'quoted', 0)
    `;
    await sql`
      insert into select_options (id, attribute_id, title) values
        (${Q.klein}, ${A.quelle}, 'Kleinanzeigen'),
        (${Q.wa}, ${A.quelle}, 'WhatsApp'),
        (${Q.empfehlung}, ${A.quelle}, 'Empfehlung'),
        (${Q.formular}, ${A.quelle}, 'Website-Formular')
    `;
    await sql`insert into records (id, object_id) values (${ocA}, ${O.oc}), (${ocB}, ${O.oc})`;
    await sql`
      insert into channel_accounts (id, workspace_id, channel_type, name, address) values
        (${kanal.mail}, ${ws}, 'email', 'Mail', 'info@test.de'),
        (${kanal.wa}, ${ws}, 'whatsapp', 'WA', '+491111'),
        (${kanal.sms}, ${ws}, 'sms', 'SMS', '+492222'),
        (${kanal.fremd}, ${wsFremd}, 'email', 'Fremd', 'x@fremd.de')
    `;
    await sql`insert into inbox_contacts (id, workspace_id) values (${kontakt}, ${ws})`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${mitarbeiter}, ${ws}, 'Ali', '20.00')`;

    // 1. Quelle Kleinanzeigen, sonst nichts.
    await deal(d.klein, { name: "Klein", stage: S.neu, at: "2026-12-01T10:00:00Z", firma: ocA, quelle: Q.klein });

    // 2. Quelle WhatsApp (Kanal), erste Mail von Check24 → check24 vermutet; Angebot über Kategorie.
    await deal(d.waMail, { name: "WaMail", stage: S.angebot, at: "2026-12-02T10:00:00Z", firma: ocA, quelle: Q.wa });
    const c2 = await unterhaltung(d.waMail, kanal.mail, "2026-12-02T10:05:00Z");
    await nachricht(c2, "inbound", "Check24 <auftrag@check24.de>", "2026-12-02T10:05:00Z");
    await nachricht(c2, "inbound", "noreply@formspree.io", "2026-12-03T10:05:00Z");

    // 3. Payload immoscout24, verloren, Verlauf zeigt Angebot.
    await deal(d.immo, { name: "Immo", stage: S.verloren, at: "2026-11-20T10:00:00Z", firma: ocB });
    await sql`insert into record_values (id, record_id, attribute_id, json_value) values (${randomUUID()}, ${d.immo}, ${A.payload}, ${sql.json({ source: "immoscout24", channel: "api" })})`;
    await stufenwechsel(d.immo, S.neu, S.angebot);
    await stufenwechsel(d.immo, S.angebot, S.verloren);

    // 4. Empfehlung, durchgeführt, Festpreis 1000 €, Ausgabe 100 €, Lohn 200 € + Auslage ohne Ausgabe 30 €; Auslage mit Ausgabe zählt nicht doppelt.
    await deal(d.durchKosten, { name: "Durch", stage: S.durch, at: "2026-11-15T10:00:00Z", firma: ocA, quelle: Q.empfehlung });
    await sql`insert into quotations (id, deal_record_id, fixed_price, is_variable) values (${randomUUID()}, ${d.durchKosten}, '1000.00', false)`;
    const ausgabe = randomUUID();
    await sql`insert into expenses (id, workspace_id, deal_record_id, date, amount, category) values (${ausgabe}, ${ws}, ${d.durchKosten}, '2026-11-30', '100.00', 'fuel')`;
    await lohn(d.durchKosten, "earning", "200.00");
    await lohn(d.durchKosten, "reimbursement", "30.00");
    await lohn(d.durchKosten, "reimbursement", "100.00", ausgabe);

    // 5. Ohne Quelle, bezahlt, Rechnung 500 €, Ausgabe 50 €, keine Personalkosten; erste Unterhaltung WhatsApp; Web: google_ads.
    await deal(d.ohnePersonal, { name: "OhnePersonal", stage: S.bezahlt, at: "2026-11-25T10:00:00Z", firma: ocB });
    await sql`
      insert into deal_invoices (id, workspace_id, deal_record_id, herkunft, status, brutto_cent, rechnungstag, faellig_am, nummer)
      values (${randomUUID()}, ${ws}, ${d.ohnePersonal}, 'crm', 'gestellt', 50000, '2026-12-01', '2026-12-10', 'RE-UQ-1')
    `;
    await sql`insert into expenses (id, workspace_id, deal_record_id, date, amount, category) values (${randomUUID()}, ${ws}, ${d.ohnePersonal}, '2026-11-28', '50.00', 'truck_rental')`;
    const c5 = await unterhaltung(d.ohnePersonal, kanal.wa, "2026-11-25T09:00:00Z");
    await nachricht(c5, "inbound", "+491701234", "2026-11-25T09:00:00Z");

    // 6. Website-Formular, nur Maschinen-Zwischenspeicher deal_calculations (zählt nicht als qualifiziert);
    //    Web: google_organisch → google_suche.
    await deal(d.formular, { name: "Formular", stage: S.kontakt, at: "2026-12-05T10:00:00Z", firma: ocA, quelle: Q.formular });
    await sql`insert into deal_calculations (deal_record_id, workspace_id, input_hash, request) values (${d.formular}, ${ws}, 'h', ${sql.json({})})`;

    // 7. Erste Unterhaltung SMS → direkt.
    await deal(d.direkt, { name: "Direkt", stage: S.neu, at: "2026-12-06T10:00:00Z", firma: ocA });
    await unterhaltung(d.direkt, kanal.sms, "2026-12-06T10:00:00Z");

    // 8. Nichts bekannt, aber gesendete Kalkulationsversion → Angebot.
    await deal(d.unbekannt, { name: "Unbekannt", stage: S.kontakt, at: "2026-12-07T10:00:00Z", firma: ocA });
    await sql`
      insert into deal_calculation_versions (id, workspace_id, deal_record_id, version, reference_date, status, sent_at)
      values (${randomUUID()}, ${ws}, ${d.unbekannt}, 1, '2026-12-07', 'gesperrt', '2026-12-08T10:00:00Z')
    `;

    // 9. Berliner Tag: 11.11. 23:30 UTC = 12.11. 00:30 Berlin → gehört in den Zeitraum.
    //    Kalkulationsversion im Entwurf → qualifiziert (jemand hat die Kalkulation geöffnet).
    await deal(d.grenze, { name: "Grenze", stage: S.neu, at: "2026-11-11T23:30:00Z", firma: ocA });
    await sql`
      insert into deal_calculation_versions (id, workspace_id, deal_record_id, version, reference_date, status)
      values (${randomUUID()}, ${ws}, ${d.grenze}, 1, '2026-11-12', 'entwurf')
    `;
    // 10. Besichtigung → qualifiziert.
    await deal(d.besichtigt, { name: "Besichtigt", stage: S.kontakt, at: "2026-12-08T10:00:00Z", firma: ocB, quelle: Q.klein });
    await sql`insert into record_values (id, record_id, attribute_id, date_value) values (${randomUUID()}, ${d.besichtigt}, ${A.besichtigung}, '2026-12-12')`;

    // Vorzeitraum: gewonnen mit Festpreis 800 €.
    await deal(d.vorher, { name: "Vorher", stage: S.gebucht, at: "2026-10-20T10:00:00Z", firma: ocA, quelle: Q.klein });
    await sql`insert into quotations (id, deal_record_id, fixed_price, is_variable) values (${randomUUID()}, ${d.vorher}, '800.00', false)`;

    // Ausgeschlossen: zu alt, Kein Lead, Kontaktart Bewerber, gelöscht, fremder Workspace.
    await deal(d.alt, { name: "Alt", stage: S.neu, at: "2026-09-01T10:00:00Z", firma: ocA });
    await deal(d.keinLead, { name: "KeinLead", stage: S.keinLead, at: "2026-12-03T10:00:00Z", firma: ocA });
    await deal(d.kontaktart, { name: "Bewerber", stage: S.neu, at: "2026-12-03T10:00:00Z", firma: ocA });
    await sql`
      insert into inbox_conversations (id, workspace_id, channel_account_id, contact_id, deal_record_id, kontaktart)
      values (${randomUUID()}, ${ws}, ${kanal.wa}, ${kontakt}, ${d.kontaktart}, 'bewerber')
    `;
    await deal(d.geloescht, { name: "Gelöscht", stage: S.neu, at: "2026-12-04T10:00:00Z", firma: ocA, deleted: true });
    await sql`insert into records (id, object_id, created_at) values (${d.fremd}, ${O.fremdDeals}, '2026-12-04T10:00:00Z')`;
    await text(d.fremd, A.fremdStage, S.fremdAngebot);

    // Werbung: 120 € Firma A (Zeitraum), 30 € über den Deal von Firma B (Zeitraum), 50 € Firma B (davor),
    // 10 € vor dem Vorzeitraum, 70 € andere Kategorie, 999 € fremder Workspace.
    await werbung({ date: "2026-12-01", amount: "120.00", firma: ocA });
    await werbung({ date: "2026-12-02", amount: "30.00", deal: d.ohnePersonal });
    await werbung({ date: "2026-11-01", amount: "50.00", firma: ocB });
    await werbung({ date: "2026-10-01", amount: "10.00", firma: ocA });
    await sql`insert into expenses (id, workspace_id, date, amount, category, operating_company_id) values (${randomUUID()}, ${ws}, '2026-12-01', '70.00', 'office', ${ocA})`;
    await sql`insert into expenses (id, workspace_id, date, amount, category) values (${randomUUID()}, ${wsFremd}, '2026-12-01', '999.00', 'advertising')`;
  }, 60_000);

  afterAll(async () => {
    if (sql) {
      await sql`delete from workspaces where id in (${ws}, ${wsFremd})`;
      await sql.end({ timeout: 5 });
    }
  });

  beforeEach(() => {
    umsatzQuellenCacheLeeren();
    attributeDeals.mockClear();
    held.posthog = true;
    held.attributeDeals = async (_ws, ids) => {
      const m = new Map<string, { quelle: string }>();
      if (ids.includes(d.ohnePersonal)) m.set(d.ohnePersonal, { quelle: "google_ads" });
      if (ids.includes(d.formular)) m.set(d.formular, { quelle: "google_organisch" });
      return m;
    };
  });

  async function text(recordId: string, attr: string, value: string) {
    await sql!`insert into record_values (id, record_id, attribute_id, text_value) values (${randomUUID()}, ${recordId}, ${attr}, ${value})`;
  }

  async function deal(id: string, o: { name: string; stage: string; at: string; firma?: string; quelle?: string; deleted?: boolean }) {
    await sql!`insert into records (id, object_id, created_at) values (${id}, ${O.deals}, ${o.at}::text::timestamp)`;
    await text(id, A.name, o.name);
    await text(id, A.stage, o.stage);
    if (o.firma) {
      await sql!`insert into record_values (id, record_id, attribute_id, referenced_record_id) values (${randomUUID()}, ${id}, ${A.firma}, ${o.firma})`;
    }
    if (o.quelle) await text(id, A.quelle, o.quelle);
    if (o.deleted) await sql!`update records set deleted_at = now(), merged_into_record_id = ${d.klein} where id = ${id}`;
  }

  async function unterhaltung(dealId: string, kanalId: string, at: string): Promise<string> {
    const id = randomUUID();
    await sql!`
      insert into inbox_conversations (id, workspace_id, channel_account_id, contact_id, deal_record_id, created_at)
      values (${id}, ${ws}, ${kanalId}, ${kontakt}, ${dealId}, ${at}::text::timestamp)
    `;
    return id;
  }

  async function nachricht(conv: string, direction: "inbound" | "outbound", from: string, at: string) {
    await sql!`
      insert into inbox_messages (id, workspace_id, conversation_id, direction, from_address, sent_at, body)
      values (${randomUUID()}, ${ws}, ${conv}, ${direction}, ${from}, ${at}::text::timestamp, 'Hallo')
    `;
  }

  async function stufenwechsel(dealId: string, von: string, nach: string) {
    await sql!`
      insert into activity_events (id, workspace_id, record_id, object_slug, event_type, payload)
      values (${randomUUID()}, ${ws}, ${dealId}, 'deals', 'deal.stage_changed', ${sql!.json({ attributeSlug: "stage", fromStatusId: von, toStatusId: nach })})
    `;
  }

  async function lohn(dealId: string, kind: string, amount: string, expenseId: string | null = null) {
    await sql!`
      insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, deal_record_id, expense_id)
      values (${randomUUID()}, ${ws}, ${mitarbeiter}, '2026-11-30', ${kind}, ${amount}, ${dealId}, ${expenseId})
    `;
  }

  async function werbung(o: { date: string; amount: string; firma?: string; deal?: string }) {
    await sql!`
      insert into expenses (id, workspace_id, deal_record_id, operating_company_id, date, amount, category)
      values (${randomUUID()}, ${ws}, ${o.deal ?? null}, ${o.firma ?? null}, ${o.date}, ${o.amount}, 'advertising')
    `;
  }

  it("Kohorte, Herkunft, Stufen, Beträge und Kosten je Auftrag", async () => {
    const a = await ladeUmsatzQuellen(ws, "30t", null, JETZT);
    expect(a.grenzen).toEqual({ von: "2026-11-12", bis: "2026-12-11", vorVon: "2026-10-13", vorBis: "2026-11-11", tage: 30 });
    expect(a.webDatenStand).toBe("ok");
    expect(new Set(a.auftraege.map((x) => x.id))).toEqual(
      new Set([d.klein, d.waMail, d.immo, d.durchKosten, d.ohnePersonal, d.formular, d.direkt, d.unbekannt, d.grenze, d.besichtigt]),
    );
    expect(a.vorher.map((x) => x.id)).toEqual([d.vorher]);
    expect(a.firmen.map((f) => f.id).sort()).toEqual([ocA, ocB].sort());

    const by = new Map(a.auftraege.map((x) => [x.id, x]));
    const nein = { qualifiziert: false, angebot: false, gewonnen: false, durchgefuehrt: false };
    expect(by.get(d.klein)).toMatchObject({ name: "Klein", stufe: "Neue Anfrage", angelegtTag: "2026-12-01", firmaId: ocA, herkunft: "kleinanzeigen", sicherheit: "belegt", kanal: null, ...nein, auftragCent: null, kostenCent: null, kostenUnvollstaendig: false });
    expect(by.get(d.waMail)).toMatchObject({ herkunft: "check24", sicherheit: "vermutet", kanal: "whatsapp", qualifiziert: true, angebot: true, gewonnen: false });
    expect(by.get(d.immo)).toMatchObject({ herkunft: "immoscout24", sicherheit: "belegt", stufe: "Verloren", qualifiziert: true, angebot: true, gewonnen: false });
    expect(by.get(d.durchKosten)).toMatchObject({
      herkunft: "empfehlung", sicherheit: "belegt", gewonnen: true, durchgefuehrt: true,
      auftragCent: 100_000, kostenCent: 33_000, kostenUnvollstaendig: false,
    });
    // Am Auftrag gebuchte Werbung (30 €) zählt NICHT in die Auftragskosten: nur 50 €.
    expect(by.get(d.ohnePersonal)).toMatchObject({
      herkunft: "google_ads", sicherheit: "belegt", kanal: "whatsapp", durchgefuehrt: true,
      auftragCent: 50_000, kostenCent: 5_000, kostenUnvollstaendig: true, firmaId: ocB,
    });
    // deal_calculations allein macht nicht qualifiziert.
    expect(by.get(d.formular)).toMatchObject({ herkunft: "google_suche", sicherheit: "belegt", kanal: "formular", qualifiziert: false, angebot: false });
    expect(by.get(d.direkt)).toMatchObject({ herkunft: "direkt", sicherheit: "offen", kanal: "telefon", ...nein });
    expect(by.get(d.unbekannt)).toMatchObject({ herkunft: "unbekannt", sicherheit: "offen", qualifiziert: true, angebot: true, gewonnen: false });
    expect(by.get(d.grenze)).toMatchObject({ angelegtTag: "2026-11-12", herkunft: "unbekannt", qualifiziert: true, angebot: false });
    expect(by.get(d.besichtigt)).toMatchObject({ herkunft: "kleinanzeigen", qualifiziert: true, angebot: false });
    expect(a.vorher[0]).toMatchObject({ herkunft: "kleinanzeigen", gewonnen: true, durchgefuehrt: false, auftragCent: 80_000, kostenCent: null });
    expect(a.vorher[0]).not.toHaveProperty("name");

    // Neueste zuerst.
    expect(a.auftraege[0].id).toBe(d.besichtigt);

    // Kosten wie getProfitSummary, solange am Auftrag keine Werbung gebucht ist.
    const profit = await getProfitSummary(d.durchKosten);
    expect(Math.round(profit.costs.total * 100)).toBe(33_000);
    // Bewusste Abweichung: getProfitSummary rechnet die Werbung am Auftrag (30 €) mit, wir nicht.
    const profit5 = await getProfitSummary(d.ohnePersonal);
    expect(Math.round(profit5.costs.total * 100)).toBe(8_000);
    expect(by.get(d.ohnePersonal)!.kostenCent).toBe(Math.round(profit5.costs.total * 100) - 3_000);

    // Werbekosten: 120 + 30 im Zeitraum, 50 davor.
    expect(a.werbekostenCent).toBe(15_000);
    expect(a.vorherWerbekostenCent).toBe(5_000);

    const k = kennzahlen(a.auftraege);
    expect(k).toMatchObject({ anfragen: 10, qualifiziert: 7, angebote: 5, auftraege: 2, umsatzCent: 150_000, schnittJeAuftragCent: 75_000, gewinnCent: 112_000, margeProzent: 75, kostenUnvollstaendig: 1, vermutet: 1 });
  });

  it("fragt die Website-Zuordnung nur für Aufträge, deren Herkunft sonst website, direkt oder unbekannt wäre", async () => {
    await ladeUmsatzQuellen(ws, "30t", null, JETZT);
    expect(attributeDeals).toHaveBeenCalledTimes(1);
    const [wsArg, ids] = attributeDeals.mock.calls[0];
    expect(wsArg).toBe(ws);
    expect(new Set(ids)).toEqual(new Set([d.ohnePersonal, d.formular, d.direkt, d.unbekannt, d.grenze]));
  });

  it("Firmenfilter für Aufträge und Werbekosten", async () => {
    const b = await ladeUmsatzQuellen(ws, "30t", ocB, JETZT);
    expect(b.firma).toBe(ocB);
    expect(new Set(b.auftraege.map((x) => x.id))).toEqual(new Set([d.immo, d.ohnePersonal, d.besichtigt]));
    expect(b.vorher).toEqual([]);
    expect(b.werbekostenCent).toBe(3_000);
    expect(b.vorherWerbekostenCent).toBe(5_000);
    const aa = await ladeUmsatzQuellen(ws, "30t", ocA, JETZT);
    expect(aa.werbekostenCent).toBe(12_000);
    expect(aa.vorherWerbekostenCent).toBe(0);
  });

  it("ohne PostHog: nicht_verfuegbar, keine Abfrage, Herkunft ohne Website-Daten", async () => {
    held.posthog = false;
    const a = await ladeUmsatzQuellen(ws, "30t", null, JETZT);
    expect(a.webDatenStand).toBe("nicht_verfuegbar");
    expect(attributeDeals).not.toHaveBeenCalled();
    const by = new Map(a.auftraege.map((x) => [x.id, x]));
    expect(by.get(d.ohnePersonal)).toMatchObject({ herkunft: "direkt", sicherheit: "offen" });
    expect(by.get(d.formular)).toMatchObject({ herkunft: "website", sicherheit: "belegt" });
  });

  it("Fehler der Website-Zuordnung bricht die Seite nicht", async () => {
    held.attributeDeals = async () => {
      throw new Error("PostHog-Abfrage fehlgeschlagen (500)");
    };
    const fehler = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = await ladeUmsatzQuellen(ws, "30t", null, JETZT);
    fehler.mockRestore();
    expect(a.webDatenStand).toBe("nicht_verfuegbar");
    expect(a.auftraege).toHaveLength(10);
  });

  it("Zeitlimit der Website-Zuordnung bricht die Anfrage über das Signal ab", async () => {
    let signal: AbortSignal | undefined;
    held.attributeDeals = (_ws, _ids, opts) => {
      signal = opts?.signal;
      return new Promise(() => {});
    };
    const fehler = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await webHerkunftLaden(ws, [d.formular], 50);
    fehler.mockRestore();
    expect(r.stand).toBe("nicht_verfuegbar");
    expect(r.herkunft.size).toBe(0);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal!.aborted).toBe(true);
  });

  it("ohne Zeitlimit bleibt das Signal unberührt", async () => {
    let signal: AbortSignal | undefined;
    held.attributeDeals = async (_ws, _ids, opts) => {
      signal = opts?.signal;
      return new Map([[d.formular, { quelle: "google_ads" }]]);
    };
    const r = await webHerkunftLaden(ws, [d.formular], 5_000);
    expect(r.stand).toBe("ok");
    expect(r.herkunft.get(d.formular)).toBe("google_ads");
    expect(signal!.aborted).toBe(false);
  });

  it("60 Sekunden Cache je Workspace, Zeitraum und Firma", async () => {
    const eins = await ladeUmsatzQuellen(ws, "30t", null, JETZT);
    const zwei = await ladeUmsatzQuellen(ws, "30t", null, new Date(JETZT.getTime() + 30_000));
    expect(zwei).toBe(eins);
    expect(attributeDeals).toHaveBeenCalledTimes(1);
    await ladeUmsatzQuellen(ws, "90t", null, JETZT);
    expect(attributeDeals).toHaveBeenCalledTimes(2);
    const drei = await ladeUmsatzQuellen(ws, "30t", null, new Date(JETZT.getTime() + 61_000));
    expect(drei).not.toBe(eins);
  });

  it("90 Tage: Vorzeitraum-Deal ist jetzt in der Kohorte, der alte bleibt draußen", async () => {
    const a = await ladeUmsatzQuellen(ws, "90t", null, JETZT);
    expect(a.grenzen.von).toBe("2026-09-13");
    const ids = new Set(a.auftraege.map((x) => x.id));
    expect(ids.has(d.vorher)).toBe(true);
    expect(ids.has(d.alt)).toBe(false);
    expect(a.vorher.map((x) => x.id)).toEqual([d.alt]);
  });
});

/**
 * Fehlerfälle aus der Prüfung (Fixwelle 1): Gegenzeilen beim Lohn, Vervielfachung
 * durch Joins, Workspace-Grenzen, fremde Status-Attribute, Spam, Zwischenspeicher.
 * Eigene Workspaces, damit die Zahlen oben unberührt bleiben.
 */
describe.skipIf(!url)("ladeUmsatzQuellen: Fehlerfälle", { timeout: 30_000 }, () => {
  let sql: postgres.Sql | undefined;
  const ws = randomUUID();
  const wsX = randomUUID();
  const O = { deals: randomUUID(), oc: randomUUID(), xDeals: randomUUID() };
  const A = { name: randomUUID(), stage: randomUUID(), firma: randomUUID(), zahlung: randomUUID(), xStage: randomUUID() };
  const S = { neu: randomUUID(), angebot: randomUUID(), durch: randomUUID(), bezahlt: randomUUID(), zahlungAngebot: randomUUID(), xNeu: randomUUID() };
  const ocA = randomUUID();
  const ocB = randomUUID();
  const kanal = { mail: randomUUID(), wa: randomUUID(), xMail: randomUUID() };
  const kontakt = randomUUID();
  const kontaktX = randomUUID();
  const ma = randomUUID();
  const maX = randomUUID();
  const d = {
    lohnStorno: randomUUID(),
    lohnKorrigiert: randomUUID(),
    fanout: randomUUID(),
    scope: randomUUID(),
    scopeDurch: randomUUID(),
    fremdAttr: randomUUID(),
    spam: randomUUID(),
    x: randomUUID(),
  };

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'UQ Fälle', ${`uqf2-${ws}`}), (${wsX}, 'UQ Fremd', ${`uqx-${wsX}`})`;
    await sql`
      insert into objects (id, workspace_id, slug, singular_name, plural_name) values
        (${O.deals}, ${ws}, 'deals', 'Deal', 'Deals'),
        (${O.oc}, ${ws}, 'operating_companies', 'Firma', 'Firmen'),
        (${O.xDeals}, ${wsX}, 'deals', 'Deal', 'Deals')
    `;
    await sql`
      insert into attributes (id, object_id, slug, title, type) values
        (${A.name}, ${O.deals}, 'name', 'Name', 'text'),
        (${A.stage}, ${O.deals}, 'stage', 'Stufe', 'status'),
        (${A.firma}, ${O.deals}, 'operating_company', 'Firma', 'record_reference'),
        (${A.zahlung}, ${O.deals}, 'zahlungsstand', 'Zahlungsstand', 'status'),
        (${A.xStage}, ${O.xDeals}, 'stage', 'Stufe', 'status')
    `;
    await sql`
      insert into statuses (id, attribute_id, title, stage_category, sort_order) values
        (${S.neu}, ${A.stage}, 'Neue Anfrage', 'open_new', 0),
        (${S.angebot}, ${A.stage}, 'Angebot', 'quoted', 1),
        (${S.durch}, ${A.stage}, 'Durchgeführt', 'done_unpaid', 2),
        (${S.bezahlt}, ${A.stage}, 'Bezahlt', 'paid', 3),
        (${S.zahlungAngebot}, ${A.zahlung}, 'Angebot', 'quoted', 0),
        (${S.xNeu}, ${A.xStage}, 'Neue Anfrage', 'open_new', 0)
    `;
    await sql`insert into records (id, object_id) values (${ocA}, ${O.oc}), (${ocB}, ${O.oc})`;
    await sql`
      insert into channel_accounts (id, workspace_id, channel_type, name, address) values
        (${kanal.mail}, ${ws}, 'email', 'Mail', 'info@faelle.de'),
        (${kanal.wa}, ${ws}, 'whatsapp', 'WA', '+493333'),
        (${kanal.xMail}, ${wsX}, 'email', 'Fremd', 'x@fremd.de')
    `;
    await sql`insert into inbox_contacts (id, workspace_id) values (${kontakt}, ${ws}), (${kontaktX}, ${wsX})`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${ma}, ${ws}, 'Bea', '20.00'), (${maX}, ${wsX}, 'Xaver', '20.00')`;

    // (a) Lohn mit Storno: Zeile + Gegenzeile (gleiche Art, negativ, quelle korrektur) = 0 → Kosten unvollständig.
    await deal(d.lohnStorno, { name: "LohnStorno", stage: S.durch, at: "2026-12-01T10:00:00Z", firma: ocA, festpreis: "1000.00" });
    const alt1 = await lohn(ws, ma, d.lohnStorno, "earning", "200.00", { quelle: "lohn" });
    await storno(alt1, d.lohnStorno, "earning", "-200.00");
    // (a) Korrigierter Lohn: alt 200, Gegenzeile −200, neu 250 → 250 einmal.
    await deal(d.lohnKorrigiert, { name: "LohnKorr", stage: S.durch, at: "2026-12-02T10:00:00Z", firma: ocA, festpreis: "1000.00" });
    const alt2 = await lohn(ws, ma, d.lohnKorrigiert, "earning", "200.00", { quelle: "lohn" });
    await storno(alt2, d.lohnKorrigiert, "earning", "-200.00");
    await lohn(ws, ma, d.lohnKorrigiert, "earning", "250.00", { quelle: "lohn", ersetztId: alt2 });

    // (b) Vervielfachung: drei Unterhaltungen, mehrere Nachrichten, Versionen, Ausgaben, Lohnzeilen, Stufenwechsel.
    await deal(d.fanout, { name: "Fanout", stage: S.bezahlt, at: "2026-12-03T10:00:00Z", firma: ocB, festpreis: "2000.00" });
    //   Unterhaltung 0 (zuerst angelegt, E-Mail): nur ausgehend, sehr früh, von einer Portal-Domain → zählt nicht.
    const c0 = await unterhaltung(ws, d.fanout, kanal.mail, "2026-12-03T08:00:00Z");
    await nachricht(ws, c0, "outbound", "x@mail.kleinanzeigen.de", "2026-12-03T08:00:00Z");
    //   Unterhaltung 1 (früher angelegt): eingehende Mail erst später, von gmail.
    const c1 = await unterhaltung(ws, d.fanout, kanal.mail, "2026-12-03T09:00:00Z");
    await nachricht(ws, c1, "inbound", "kunde@gmail.com", "2026-12-03T12:00:00Z");
    await nachricht(ws, c1, "inbound", "kunde@gmail.com", "2026-12-03T13:00:00Z");
    //   Unterhaltung 2 (später angelegt): die früheste eingehende Mail, von Check24.
    const c2 = await unterhaltung(ws, d.fanout, kanal.mail, "2026-12-03T09:30:00Z");
    await nachricht(ws, c2, "inbound", "Check24 <auftrag@check24.de>", "2026-12-03T10:30:00Z");
    await nachricht(ws, c2, "inbound", "auftrag@check24.de", "2026-12-03T14:00:00Z");
    await version(ws, d.fanout, 1, "gesperrt", "2026-12-04T10:00:00Z");
    await version(ws, d.fanout, 2, "gesperrt", null);
    await version(ws, d.fanout, 3, "entwurf", null);
    await ausgabe(ws, d.fanout, "100.00", "fuel");
    await ausgabe(ws, d.fanout, "50.00", "truck_rental");
    await ausgabe(ws, d.fanout, "40.00", "advertising");
    await lohn(ws, ma, d.fanout, "earning", "300.00");
    await lohn(ws, ma, d.fanout, "reimbursement", "20.00");
    await stufenwechsel(ws, d.fanout, S.neu, S.angebot);
    await stufenwechsel(ws, d.fanout, S.angebot, S.durch);
    await stufenwechsel(ws, d.fanout, S.durch, S.bezahlt);

    // (c) Workspace-Grenze: Zeilen eines fremden Workspace zeigen auf unsere Deal-IDs.
    await deal(d.scope, { name: "Scope", stage: S.neu, at: "2026-12-04T10:00:00Z", firma: ocA });
    await stufenwechsel(wsX, d.scope, S.neu, S.angebot);
    await version(wsX, d.scope, 1, "gesperrt", "2026-12-05T10:00:00Z");
    const cx = await unterhaltung(wsX, d.scope, kanal.xMail, "2026-12-04T09:00:00Z", { kontakt: kontaktX, kontaktart: "bewerber" });
    await nachricht(wsX, cx, "inbound", "auftrag@check24.de", "2026-12-04T09:00:00Z");
    await deal(d.scopeDurch, { name: "ScopeDurch", stage: S.durch, at: "2026-12-04T11:00:00Z", firma: ocA, festpreis: "1000.00" });
    await lohn(ws, ma, d.scopeDurch, "earning", "100.00");
    await lohn(wsX, maX, d.scopeDurch, "earning", "999.00");
    await ausgabe(wsX, d.scopeDurch, "999.00", "fuel");

    // (d) Stufenwechsel auf einen Status eines ANDEREN Status-Attributs (Kategorie quoted) macht kein Angebot.
    await deal(d.fremdAttr, { name: "FremdAttr", stage: S.neu, at: "2026-12-05T10:00:00Z", firma: ocB });
    await stufenwechsel(ws, d.fremdAttr, null, S.zahlungAngebot, "zahlungsstand");

    // (e) Spam: früheste Unterhaltung WhatsApp (spam), dann E-Mail von Check24 (spam), dann echte E-Mail von gmail.
    await deal(d.spam, { name: "Spam", stage: S.neu, at: "2026-12-06T10:00:00Z", firma: ocA });
    await unterhaltung(ws, d.spam, kanal.wa, "2026-12-06T08:00:00Z", { status: "spam" });
    const cs = await unterhaltung(ws, d.spam, kanal.mail, "2026-12-06T08:30:00Z", { status: "spam" });
    await nachricht(ws, cs, "inbound", "auftrag@check24.de", "2026-12-06T08:30:00Z");
    const ce = await unterhaltung(ws, d.spam, kanal.mail, "2026-12-06T09:00:00Z");
    await nachricht(ws, ce, "inbound", "kunde@gmail.com", "2026-12-06T09:00:00Z");

    // (f) Fremder Workspace mit eigenem Deal, für den Zwischenspeicher.
    await sql`insert into records (id, object_id, created_at) values (${d.x}, ${O.xDeals}, '2026-12-04T10:00:00Z')`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value) values (${randomUUID()}, ${d.x}, ${A.xStage}, ${S.xNeu})`;
  }, 60_000);

  afterAll(async () => {
    if (sql) {
      await sql`delete from workspaces where id in (${ws}, ${wsX})`;
      await sql.end({ timeout: 5 });
    }
  });

  beforeEach(() => {
    umsatzQuellenCacheLeeren();
    attributeDeals.mockClear();
    held.boardGeladen = [];
    held.posthog = true;
    held.attributeDeals = async () => new Map();
  });

  async function deal(id: string, o: { name: string; stage: string; at: string; firma: string; festpreis?: string }) {
    await sql!`insert into records (id, object_id, created_at) values (${id}, ${O.deals}, ${o.at}::text::timestamp)`;
    await sql!`insert into record_values (id, record_id, attribute_id, text_value) values (${randomUUID()}, ${id}, ${A.name}, ${o.name})`;
    await sql!`insert into record_values (id, record_id, attribute_id, text_value) values (${randomUUID()}, ${id}, ${A.stage}, ${o.stage})`;
    await sql!`insert into record_values (id, record_id, attribute_id, referenced_record_id) values (${randomUUID()}, ${id}, ${A.firma}, ${o.firma})`;
    if (o.festpreis) {
      await sql!`insert into quotations (id, deal_record_id, fixed_price, is_variable) values (${randomUUID()}, ${id}, ${o.festpreis}, false)`;
    }
  }

  async function unterhaltung(
    w: string,
    dealId: string,
    kanalId: string,
    at: string,
    o: { status?: "open" | "spam"; kontakt?: string; kontaktart?: string } = {},
  ): Promise<string> {
    const id = randomUUID();
    await sql!`
      insert into inbox_conversations (id, workspace_id, channel_account_id, contact_id, deal_record_id, created_at, status, kontaktart)
      values (${id}, ${w}, ${kanalId}, ${o.kontakt ?? kontakt}, ${dealId}, ${at}::text::timestamp, ${o.status ?? "open"}, ${o.kontaktart ?? "lead_kunde"})
    `;
    return id;
  }

  async function nachricht(w: string, conv: string, direction: "inbound" | "outbound", from: string, at: string) {
    await sql!`
      insert into inbox_messages (id, workspace_id, conversation_id, direction, from_address, sent_at, body)
      values (${randomUUID()}, ${w}, ${conv}, ${direction}, ${from}, ${at}::text::timestamp, 'Hallo')
    `;
  }

  async function version(w: string, dealId: string, nr: number, status: "entwurf" | "gesperrt", sentAt: string | null) {
    await sql!`
      insert into deal_calculation_versions (id, workspace_id, deal_record_id, version, reference_date, status, sent_at)
      values (${randomUUID()}, ${w}, ${dealId}, ${nr}, '2026-12-01', ${status}, ${sentAt}::text::timestamp)
    `;
  }

  async function ausgabe(w: string, dealId: string, amount: string, category: string) {
    await sql!`insert into expenses (id, workspace_id, deal_record_id, date, amount, category) values (${randomUUID()}, ${w}, ${dealId}, '2026-12-05', ${amount}, ${category})`;
  }

  async function lohn(
    w: string,
    mitarbeiter: string,
    dealId: string,
    kind: string,
    amount: string,
    o: { quelle?: string; ersetztId?: string } = {},
  ): Promise<string> {
    const id = randomUUID();
    await sql!`
      insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, deal_record_id, quelle, ersetzt_id)
      values (${id}, ${w}, ${mitarbeiter}, '2026-12-05', ${kind}, ${amount}, ${dealId}, ${o.quelle ?? null}, ${o.ersetztId ?? null})
    `;
    return id;
  }

  /** Gegenzeile wie `lohn.ts`: gleiche Art, negativer Betrag, quelle korrektur; die alte Zeile bekommt storniert_von_id. */
  async function storno(altId: string, dealId: string, kind: string, amount: string) {
    const gegen = await lohn(ws, ma, dealId, kind, amount, { quelle: "korrektur", ersetztId: altId });
    await sql!`update employee_ledger set storniert_von_id = ${gegen} where id = ${altId}`;
  }

  async function stufenwechsel(w: string, dealId: string, von: string | null, nach: string, slug = "stage") {
    await sql!`
      insert into activity_events (id, workspace_id, record_id, object_slug, event_type, payload)
      values (${randomUUID()}, ${w}, ${dealId}, 'deals', 'deal.stage_changed', ${sql!.json({ attributeSlug: slug, fromStatusId: von, toStatusId: nach })})
    `;
  }

  const laden = async () => {
    const a = await ladeUmsatzQuellen(ws, "30t", null, JETZT);
    return { a, by: new Map(a.auftraege.map((x) => [x.id, x])) };
  };

  it("(a) Lohn: Storno-Paar hebt sich auf (Kosten unvollständig), korrigierter Lohn zählt einmal", async () => {
    const { by } = await laden();
    expect(by.get(d.lohnStorno)).toMatchObject({ durchgefuehrt: true, auftragCent: 100_000, kostenCent: 0, kostenUnvollstaendig: true });
    expect(by.get(d.lohnKorrigiert)).toMatchObject({ durchgefuehrt: true, auftragCent: 100_000, kostenCent: 25_000, kostenUnvollstaendig: false });
    // Gleich getProfitSummary (keine Werbung am Auftrag).
    expect(Math.round((await getProfitSummary(d.lohnStorno)).costs.total * 100)).toBe(0);
    expect(Math.round((await getProfitSummary(d.lohnKorrigiert)).costs.total * 100)).toBe(25_000);
  });

  it("(b) mehrere Unterhaltungen, Nachrichten, Versionen, Ausgaben, Lohnzeilen und Stufenwechsel vervielfachen nichts", async () => {
    const { a, by } = await laden();
    expect(a.auftraege.filter((x) => x.id === d.fanout)).toHaveLength(1);
    // Früheste eingehende Mail über alle Unterhaltungen (Unterhaltung 2), ausgehende zählt nicht;
    // Kanal aus der zuerst angelegten Unterhaltung (E-Mail).
    expect(by.get(d.fanout)).toMatchObject({
      herkunft: "check24", sicherheit: "vermutet", kanal: "mail",
      qualifiziert: true, angebot: true, gewonnen: true, durchgefuehrt: true,
      auftragCent: 200_000,
      // Ausgaben 100 + 50 (Werbung 40 nicht), Lohn 300 + Auslage 20.
      kostenCent: 47_000, kostenUnvollstaendig: false,
    });
    const profit = await getProfitSummary(d.fanout);
    expect(Math.round(profit.costs.total * 100)).toBe(47_000 + 4_000);
    const k = kennzahlen(a.auftraege.filter((x) => x.id === d.fanout));
    expect(k).toMatchObject({ anfragen: 1, qualifiziert: 1, angebote: 1, auftraege: 1, umsatzCent: 200_000, kostenCent: 47_000, gewinnCent: 153_000 });
  });

  it("(c) Zeilen eines fremden Workspace mit unseren Deal-IDs wirken nicht", async () => {
    const { by } = await laden();
    // Fremde Kontaktart (bewerber) schließt nicht aus; fremder Verlauf, fremde Version, fremde Mail zählen nicht.
    expect(by.get(d.scope)).toMatchObject({
      herkunft: "unbekannt", sicherheit: "offen", kanal: null,
      qualifiziert: false, angebot: false, gewonnen: false,
    });
    // Fremde Ausgabe und fremder Lohn (je 999 €) zählen nicht.
    expect(by.get(d.scopeDurch)).toMatchObject({ durchgefuehrt: true, kostenCent: 10_000, kostenUnvollstaendig: false });
  });

  it("(d) Stufenwechsel auf einen Status eines anderen Status-Attributs macht kein Angebot", async () => {
    const { by } = await laden();
    expect(by.get(d.fremdAttr)).toMatchObject({ qualifiziert: false, angebot: false, gewonnen: false });
  });

  it("(e) Spam-Unterhaltungen bestimmen weder Herkunft noch Kanal", async () => {
    const { by } = await laden();
    expect(by.get(d.spam)).toMatchObject({ herkunft: "unbekannt", sicherheit: "offen", kanal: "mail" });
  });

  it("(f) Zwischenspeicher: ein Board-Laden je Workspace, Firmen und Workspaces bleiben getrennt", async () => {
    const alle = await ladeUmsatzQuellen(ws, "30t", null, JETZT);
    const nurA = await ladeUmsatzQuellen(ws, "30t", ocA, JETZT);
    const nurB = await ladeUmsatzQuellen(ws, "90t", ocB, new Date(JETZT.getTime() + 5_000));
    const ids = (x: { auftraege: { id: string }[] }) => new Set(x.auftraege.map((y) => y.id));
    expect(ids(alle)).toEqual(new Set([d.lohnStorno, d.lohnKorrigiert, d.fanout, d.scope, d.scopeDurch, d.fremdAttr, d.spam]));
    expect(ids(nurA)).toEqual(new Set([d.lohnStorno, d.lohnKorrigiert, d.scope, d.scopeDurch, d.spam]));
    expect(ids(nurB)).toEqual(new Set([d.fanout, d.fremdAttr]));
    expect(nurA.auftraege.every((x) => x.firmaId === ocA)).toBe(true);
    expect(nurB.auftraege.every((x) => x.firmaId === ocB)).toBe(true);
    // Drei Schlüssel, ein Board-Laden.
    expect(held.boardGeladen).toEqual([ws]);

    // Anderer Workspace im selben Zeitfenster: eigenes Laden, nur eigene Deals, keine Firmen von ws.
    const fremd = await ladeUmsatzQuellen(wsX, "30t", null, JETZT);
    expect(fremd.auftraege.map((x) => x.id)).toEqual([d.x]);
    expect(fremd.firmen).toEqual([]);
    expect(held.boardGeladen).toEqual([ws, wsX]);
    // Und zurück: ws kommt weiter aus dem eigenen Eintrag.
    const wieder = await ladeUmsatzQuellen(ws, "12m", null, JETZT);
    expect(ids(wieder).has(d.x)).toBe(false);
    expect(held.boardGeladen).toEqual([ws, wsX]);

    // Nach Ablauf der Grunddaten wird das Board neu geladen.
    await ladeUmsatzQuellen(ws, "jahr", null, new Date(JETZT.getTime() + 31_000));
    expect(held.boardGeladen).toEqual([ws, wsX, ws]);
  });
});

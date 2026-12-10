import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Lohn buchen, korrigieren, stornieren und „Zu prüfen“ gegen eine
 * Wegwerf-Datenbank mit Migration 0073. Nur mit EINSATZ_TEST_DATABASE_URL
 * (nie die Anwendungsdatenbank).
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

describe.skipIf(!url)("Lohn auf Postgres", { timeout: 20_000 }, () => {
  let sql: postgres.Sql;
  let svc: typeof import("./lohn");
  let einsatz: typeof import("./einsatz");
  const ws = randomUUID();
  const fremdWs = randomUUID();
  const [ocObj, dealObj] = [randomUUID(), randomUUID()];
  const [aName, aFirma, aDatum, aStufe, aFertig] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [stDone, stBooked, stPaid] = [randomUUID(), randomUUID(), randomUUID()];
  const firmaK = randomUUID();
  const [deal1, deal2, dealAlt, dealOffen, dealBezahlt] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  // Ali Stunden mit Stempel, Bea Pauschale (Override) und gefahren, Cem Pauschale 200 €, Dana ohne Zeiten, Emil unbestätigt.
  const [ali, bea, cem, dana, emil] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];

  const lohnZeilen = async (employee: string, deal: string) =>
    (await sql`select id, quelle, amount::text as amount, storniert_von_id, ersetzt_id, pruefen, date::text as date, description
      from employee_ledger where workspace_id = ${ws} and employee_id = ${employee} and deal_record_id = ${deal}
      order by created_at, id`) as postgres.RowList<postgres.Row[]>;

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Lohn-Test', ${`t-${ws}`}), (${fremdWs}, 'Fremd', ${`t-${fremdWs}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen'), (${dealObj}, ${ws}, 'deals', 'Deal', 'Deals')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${aName}, ${dealObj}, 'name', 'Name', 'text'),
      (${aFirma}, ${dealObj}, 'operating_company', 'Firma', 'record_reference'),
      (${aDatum}, ${dealObj}, 'move_date', 'Umzug', 'date'),
      (${aStufe}, ${dealObj}, 'stage', 'Stufe', 'status'),
      (${aFertig}, ${dealObj}, 'move_completed_at', 'Durchgeführt am', 'timestamp')`;
    await sql`insert into statuses (id, attribute_id, title, stage_category) values
      (${stDone}, ${aStufe}, 'Durchgeführt', 'done_unpaid'), (${stBooked}, ${aStufe}, 'Gebucht', 'booked'), (${stPaid}, ${aStufe}, 'Bezahlt', 'paid')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${ocObj})`;
    const deals: [string, string, string, string][] = [
      [deal1, "Umzug Meier", "2026-12-01", stDone],
      [deal2, "Umzug Schulz", "2026-12-02", stDone],
      [dealAlt, "Umzug Alt", "2026-08-01", stDone],
      [dealOffen, "Umzug Offen", "2026-12-03", stBooked],
    ];
    for (const [id, name, datum, stufe] of deals) {
      await sql`insert into records (id, object_id) values (${id}, ${dealObj})`;
      await sql`insert into record_values (id, record_id, attribute_id, text_value, referenced_record_id, date_value) values
        (${randomUUID()}, ${id}, ${aName}, ${name}, null, null),
        (${randomUUID()}, ${id}, ${aFirma}, null, ${firmaK}, null),
        (${randomUUID()}, ${id}, ${aDatum}, null, null, ${datum}),
        (${randomUUID()}, ${id}, ${aStufe}, ${stufe}, null, null)`;
    }
    await sql`insert into deal_workflow_state (record_id, stage_entered_at) values
      (${deal1}, now()), (${deal2}, now()), (${dealAlt}, now() - interval '90 days'), (${dealOffen}, now())`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate, rate_work_cents, rate_drive_cents, lohnart, pauschale_cents) values
      (${ali}, ${ws}, 'Ali', '20.00', 2000, 1500, 'stunden', null),
      (${bea}, ${ws}, 'Bea', '20.00', 2000, 1500, 'pauschale', 8000),
      (${cem}, ${ws}, 'Cem', '20.00', 2000, 1500, 'pauschale', 20000),
      (${dana}, ${ws}, 'Dana', '20.00', 2000, 1500, 'stunden', null),
      (${emil}, ${ws}, 'Emil', '20.00', 2000, 1500, 'stunden', null)`;
    await sql`insert into deal_employees (id, deal_record_id, employee_id, planned_drive_minutes, planned_work_minutes, confirmed_at, pauschale_override_cents, ist_gefahren) values
      (gen_random_uuid()::text, ${deal1}, ${ali}, 60, 300, now(), null, false),
      (gen_random_uuid()::text, ${deal1}, ${bea}, null, null, now(), 9000, true),
      (gen_random_uuid()::text, ${deal1}, ${dana}, null, null, now(), null, false),
      (gen_random_uuid()::text, ${deal1}, ${emil}, 60, 300, null, null, false),
      (gen_random_uuid()::text, ${deal2}, ${cem}, null, null, now(), null, false),
      (gen_random_uuid()::text, ${dealAlt}, ${dana}, null, null, now(), null, false),
      (gen_random_uuid()::text, ${dealOffen}, ${dana}, null, null, now(), null, false)`;
    // 08:00–12:00 mit 30 Pause und 13:00–15:10 → 340 Minuten.
    await sql`insert into employee_time_entries (id, workspace_id, deal_record_id, employee_id, date, start_at, end_at, break_minutes) values
      (${randomUUID()}, ${ws}, ${deal1}, ${ali}, '2026-12-01', '2026-12-01 08:00', '2026-12-01 12:00', 30),
      (${randomUUID()}, ${ws}, ${deal1}, ${ali}, '2026-12-01', '2026-12-01 13:00', '2026-12-01 15:10', 0)`;
    await sql`insert into lohn_einstellungen (operating_company_id, workspace_id, spritgeld_cents) values (${firmaK}, ${ws}, 2000)`;
    // Start der neuen Logik (frühester Geldort) vor gestern: alle Aufträge mit Stufe ab jetzt zählen für „Zu prüfen“.
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, created_at) values
      (${randomUUID()}, ${ws}, ${firmaK}, 'bank', 'Bank Start', now() - interval '36 hours')`;
    svc = await import("./lohn");
    einsatz = await import("./einsatz");
  });

  afterAll(async () => {
    if (sql) {
      await sql`delete from ledger_zuordnungen where workspace_id in (${ws}, ${fremdWs})`;
      await sql`delete from employee_ledger where workspace_id in (${ws}, ${fremdWs})`;
      await sql`delete from geldorte where workspace_id in (${ws}, ${fremdWs})`;
      await sql`delete from workspaces where id in (${ws}, ${fremdWs})`;
      await sql.end({ timeout: 5 });
    }
    await h.client?.end({ timeout: 5 });
  });

  it("bucht je Person genau eine Lohnzeile, auch beim zweiten Lauf", async () => {
    const r1 = await svc.lohnFuerAuftragBuchen(ws, deal1, "u1");
    expect(r1.gebucht).toBe(3); // Ali Lohn, Bea Lohn, Bea Spritgeld
    expect(r1.uebersprungen).toEqual([
      { dealId: deal1, dealName: "Umzug Meier", employeeId: dana, employeeName: "Dana", grund: "KEINE_ZEITEN", ledgerId: null },
    ]);
    expect([...r1.gebuchtFuer].sort((a, b) => a.employeeName.localeCompare(b.employeeName))).toEqual([
      { employeeId: ali, employeeName: "Ali", lohn: true, spritgeld: false },
      { employeeId: bea, employeeName: "Bea", lohn: true, spritgeld: true },
    ]);
    const r2 = await svc.lohnFuerAuftragBuchen(ws, deal1, "u1");
    expect(r2.gebucht).toBe(0);

    // Ali: 340 Stempelminuten, Fahrt 60 → 280 × 20 €/h + 60 × 15 €/h = 93,33 + 15,00.
    const a = await lohnZeilen(ali, deal1);
    expect(a.map((z) => [z.quelle, z.amount, z.date, z.description, z.pruefen])).toEqual([["lohn", "108.33", "2026-12-01", "Lohn Umzug Meier", null]]);
    const b = await lohnZeilen(bea, deal1);
    expect(b.map((z) => [z.quelle, z.amount, z.description]).sort()).toEqual([
      ["lohn", "90.00", "Lohn Umzug Meier"],
      ["spritgeld", "20.00", "Spritgeld Umzug Meier"],
    ]);
    expect(await lohnZeilen(dana, deal1)).toHaveLength(0);
    expect(await lohnZeilen(emil, deal1)).toHaveLength(0);
    const [firma] = await sql`select distinct operating_company_id from employee_ledger where workspace_id = ${ws} and deal_record_id = ${deal1}`;
    expect(firma.operating_company_id).toBe(firmaK);

    // Fremder Workspace bucht nichts.
    expect(await svc.lohnFuerAuftragBuchen(fremdWs, deal1, null)).toEqual({ gebucht: 0, uebersprungen: [], gebuchtFuer: [] });
  });

  it("neue Zeiten markieren die Zeile nur, ohne sie zu ändern", async () => {
    await sql`insert into employee_time_entries (id, workspace_id, deal_record_id, employee_id, date, start_at, end_at, break_minutes) values
      (${randomUUID()}, ${ws}, ${deal1}, ${ali}, '2026-12-01', '2026-12-01 16:00', '2026-12-01 17:00', 0)`;
    const r = await svc.lohnFuerAuftragBuchen(ws, deal1, null);
    expect(r.gebucht).toBe(0);
    const [zeile] = await lohnZeilen(ali, deal1);
    expect(r.uebersprungen.find((p) => p.employeeId === ali)).toMatchObject({ grund: "NEUE_ZEITEN", ledgerId: zeile.id });
    expect(zeile).toMatchObject({ amount: "108.33", pruefen: "NEUE_ZEITEN" });
  });

  it("Korrektur: Gegenzeile, Ersatz, Zuordnungen umgehängt und gekürzt", async () => {
    // Zwei Läufe gleichzeitig: der Teilindex lässt nur eine Zeile zu (ON CONFLICT DO NOTHING).
    const parallel = await Promise.all([svc.lohnFuerAuftragBuchen(ws, deal2, null), svc.lohnFuerAuftragBuchen(ws, deal2, null)]);
    expect(parallel.map((r) => r.gebucht).sort()).toEqual([0, 1]);
    const [alt, ...mehr] = await lohnZeilen(cem, deal2);
    expect(mehr).toHaveLength(0);
    expect(alt.amount).toBe("200.00");

    const bar = randomUUID();
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name) values (${bar}, ${ws}, ${firmaK}, 'bar', 'Barkasse')`;
    const [p1, p2] = [randomUUID(), randomUUID()];
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, geldort_id) values
      (${p1}, ${ws}, ${cem}, '2026-12-03', 'payment', '150.00', ${firmaK}, 'auszahlung', ${bar}),
      (${p2}, ${ws}, ${cem}, '2026-12-04', 'payment', '50.00', ${firmaK}, 'auszahlung', ${bar})`;
    await sql`insert into ledger_zuordnungen (id, workspace_id, auszahlung_id, forderung_id, betrag_cents) values
      (${randomUUID()}, ${ws}, ${p2}, ${alt.id}, 5000),
      (${randomUUID()}, ${ws}, ${p1}, ${alt.id}, 15000)`;

    await expect(svc.lohnKorrigieren(fremdWs, alt.id, { basis: { art: "pauschale", betragCents: 12000 } }, null)).rejects.toMatchObject({ code: "NICHT_GEFUNDEN" });
    const { neuId } = await svc.lohnKorrigieren(ws, alt.id, { basis: { art: "pauschale", betragCents: 12000 } }, "u1");

    const zeilen = await lohnZeilen(cem, deal2);
    expect(zeilen).toHaveLength(3);
    const gegen = zeilen.find((z) => z.quelle === "korrektur")!;
    const altNeu = zeilen.find((z) => z.id === alt.id)!;
    const neu = zeilen.find((z) => z.id === neuId)!;
    expect(altNeu.storniert_von_id).toBe(gegen.id);
    expect(gegen).toMatchObject({ amount: "-200.00", ersetzt_id: alt.id, storniert_von_id: null });
    expect(neu).toMatchObject({ quelle: "lohn", amount: "120.00", ersetzt_id: alt.id, storniert_von_id: null, date: "2026-12-02" });
    const summe = zeilen.reduce((s, z) => s + Math.round(Number(z.amount) * 100), 0);
    expect(summe).toBe(12000);
    const [saldo] = await sql`select sum(amount)::text as s from employee_ledger where workspace_id = ${ws} and employee_id = ${cem} and kind = 'earning'`;
    expect(saldo.s).toBe("120.00");

    // Älteste Auszahlung zuerst: 150 → auf 120 gekürzt und umgehängt, 50 entfernt (Rest Vorschuss).
    const zuo = await sql`select auszahlung_id, forderung_id, betrag_cents from ledger_zuordnungen where workspace_id = ${ws} order by betrag_cents`;
    expect(zuo.map((z) => [z.auszahlung_id, z.forderung_id, z.betrag_cents])).toEqual([[p1, neuId, 12000]]);

    const liste = await svc.ladeLohnZeilen(ws, deal2);
    expect(liste).toEqual([
      {
        id: neuId,
        employeeId: cem,
        employeeName: "Cem",
        quelle: "lohn",
        betragCents: 12000,
        basis: { art: "pauschale", betragCents: 12000 },
        pruefen: null,
        offenCents: 0,
        bezahlt: [{ datum: "2026-12-03", geldortName: "Barkasse", geldortArt: "bar", betragCents: 12000 }],
      },
    ]);
    expect(await svc.ladeLohnZeilen(fremdWs, deal2)).toEqual([]);

    // Alte Zeile nochmal: schon storniert. Neuer Lauf bucht nichts und markiert nichts (Korrektur gilt).
    await expect(svc.lohnKorrigieren(ws, alt.id, { basis: { art: "pauschale", betragCents: 10000 } }, null)).rejects.toMatchObject({ code: "SCHON_STORNIERT" });
    expect(await svc.lohnFuerAuftragBuchen(ws, deal2, null)).toEqual({ gebucht: 0, uebersprungen: [], gebuchtFuer: [] });

    // Stunden-Korrektur: Herkunft manuell, Betrag aus den Minuten.
    const { neuId: stundenId } = await svc.lohnKorrigieren(
      ws,
      neuId,
      { basis: { art: "stunden", arbeitMin: 240, fahrtMin: 30, satzArbeitCents: 2000, satzFahrtCents: 1500, herkunft: "stempel" } },
      null
    );
    const [st] = await sql`select amount::text as amount, basis from employee_ledger where id = ${stundenId}`;
    expect(st.amount).toBe("87.50");
    expect(st.basis).toMatchObject({ art: "stunden", herkunft: "manuell" });
    const zuo2 = await sql`select forderung_id, betrag_cents from ledger_zuordnungen where workspace_id = ${ws}`;
    expect(zuo2.map((z) => [z.forderung_id, z.betrag_cents])).toEqual([[stundenId, 8750]]);
  });

  it("Storno: keine Ersatzzeile, Zuordnungen weg, erneuter Lauf bucht nicht", async () => {
    const [aktiv] = await svc.ladeLohnZeilen(ws, deal2);
    await svc.lohnStornieren(ws, aktiv.id, null);
    expect(await svc.ladeLohnZeilen(ws, deal2)).toEqual([]);
    const zuo = await sql`select id from ledger_zuordnungen where workspace_id = ${ws}`;
    expect(zuo).toHaveLength(0);
    const [saldo] = await sql`select sum(amount)::text as s from employee_ledger where workspace_id = ${ws} and employee_id = ${cem} and kind = 'earning'`;
    expect(saldo.s).toBe("0.00");
    const r = await svc.lohnFuerAuftragBuchen(ws, deal2, null);
    expect(r.gebucht).toBe(0);
    expect(r.uebersprungen).toEqual([
      { dealId: deal2, dealName: "Umzug Schulz", employeeId: cem, employeeName: "Cem", grund: "STORNIERT", ledgerId: aktiv.id },
    ]);
    await expect(svc.lohnStornieren(ws, aktiv.id, null)).rejects.toMatchObject({ code: "SCHON_STORNIERT" });
  });

  it("Zu prüfen: markierte Zeilen und ungebuchte Teammitglieder der letzten 60 Tage", async () => {
    const liste = await svc.ladePruefliste(ws);
    const [aliZeile] = await lohnZeilen(ali, deal1);
    expect(liste).toEqual([
      { dealId: deal1, dealName: "Umzug Meier", employeeId: ali, employeeName: "Ali", grund: "NEUE_ZEITEN", ledgerId: aliZeile.id },
      { dealId: deal1, dealName: "Umzug Meier", employeeId: dana, employeeName: "Dana", grund: "KEINE_ZEITEN", ledgerId: null },
    ]);
    expect(await svc.ladePruefliste(fremdWs)).toEqual([]);
  });

  it("Teamfelder setzen; gefahren nachgetragen bucht Spritgeld beim nächsten Lauf", async () => {
    expect(await einsatz.teamLohnSetzen(fremdWs, deal1, ali, { istGefahren: true })).toBeNull();
    expect(await einsatz.teamLohnSetzen(ws, deal1, randomUUID(), { istGefahren: true })).toBeNull();
    expect(await einsatz.teamLohnSetzen(ws, deal1, ali, { istGefahren: true, lohnartOverride: "pauschale", pauschaleOverrideCents: null })).toEqual({
      employeeId: ali,
      istGefahren: true,
      lohnartOverride: "pauschale",
      pauschaleOverrideCents: null,
    });
    await einsatz.teamLohnSetzen(ws, deal1, ali, { lohnartOverride: null });
    const r = await svc.lohnFuerAuftragBuchen(ws, deal1, null);
    expect(r.gebucht).toBe(1);
    expect((await lohnZeilen(ali, deal1)).map((z) => [z.quelle, z.amount])).toEqual([
      ["lohn", "108.33"],
      ["spritgeld", "20.00"],
    ]);
  });

  it("Zu prüfen: bezahlter Auftrag ohne Lauf meldet berechenbaren Lohn als NICHT_GEBUCHT", async () => {
    // Auftrag direkt auf „Bezahlt“, der Hook lief nie. Cem: Pauschale 200 €, gefahren.
    await sql`insert into records (id, object_id) values (${dealBezahlt}, ${dealObj})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value, referenced_record_id, date_value) values
      (${randomUUID()}, ${dealBezahlt}, ${aName}, 'Umzug Bezahlt', null, null),
      (${randomUUID()}, ${dealBezahlt}, ${aFirma}, null, ${firmaK}, null),
      (${randomUUID()}, ${dealBezahlt}, ${aDatum}, null, null, '2026-12-04'),
      (${randomUUID()}, ${dealBezahlt}, ${aStufe}, ${stPaid}, null, null)`;
    await sql`insert into deal_workflow_state (record_id, stage_entered_at) values (${dealBezahlt}, now())`;
    await sql`insert into deal_employees (id, deal_record_id, employee_id, planned_drive_minutes, planned_work_minutes, confirmed_at, pauschale_override_cents, ist_gefahren) values
      (gen_random_uuid()::text, ${dealBezahlt}, ${cem}, null, null, now(), null, true)`;

    const vorher = await svc.ladePruefliste(ws);
    expect(vorher.filter((p) => p.dealId === dealBezahlt)).toEqual([
      { dealId: dealBezahlt, dealName: "Umzug Bezahlt", employeeId: cem, employeeName: "Cem", grund: "NICHT_GEBUCHT", ledgerId: null },
    ]);

    expect(await svc.lohnFuerAuftragBuchen(ws, dealBezahlt, null)).toEqual({
      gebucht: 2,
      uebersprungen: [],
      gebuchtFuer: [{ employeeId: cem, employeeName: "Cem", lohn: true, spritgeld: true }],
    });
    const nachher = await svc.ladePruefliste(ws);
    expect(nachher.filter((p) => p.dealId === dealBezahlt)).toEqual([]);
  });

  it("erneut buchen nach Storno: normaler Lauf bucht nicht, erneut genau eine aktive Zeile", async () => {
    const aktiv = await svc.ladeLohnZeilen(ws, dealBezahlt);
    expect(aktiv.map((z) => [z.quelle, z.betragCents])).toEqual([
      ["lohn", 20000],
      ["spritgeld", 2000],
    ]);
    for (const z of aktiv) await svc.lohnStornieren(ws, z.id, null);
    expect(await svc.ladeLohnZeilen(ws, dealBezahlt)).toEqual([]);

    const lauf = await svc.lohnFuerAuftragBuchen(ws, dealBezahlt, null);
    expect(lauf.gebucht).toBe(0);
    expect(lauf.uebersprungen.map((p) => p.grund)).toEqual(["STORNIERT"]);

    // Fremder Workspace, Person nicht im Team, Lohn nicht berechenbar: nichts gebucht.
    expect(await svc.lohnErneutBuchen(fremdWs, dealBezahlt, cem, null)).toEqual({ gebucht: false, spritgeld: false, grund: "NICHT_IM_TEAM" });
    expect(await svc.lohnErneutBuchen(ws, dealBezahlt, emil, null)).toEqual({ gebucht: false, spritgeld: false, grund: "NICHT_IM_TEAM" });
    expect(await svc.lohnErneutBuchen(ws, deal1, emil, null)).toEqual({ gebucht: false, spritgeld: false, grund: "NICHT_IM_TEAM" });
    expect(await svc.lohnErneutBuchen(ws, deal1, dana, null)).toEqual({ gebucht: false, spritgeld: false, grund: "KEINE_ZEITEN" });
    expect(await lohnZeilen(dana, deal1)).toHaveLength(0);

    // Cem ist gefahren, aber sein Spritgeld wurde storniert: erneut bucht nur den Lohn.
    expect(await svc.lohnErneutBuchen(ws, dealBezahlt, cem, "u1")).toEqual({ gebucht: true, spritgeld: false });
    const neu = await svc.ladeLohnZeilen(ws, dealBezahlt);
    // Die Reste der Auszahlungen aus dem Korrektur-Test (150 € und 50 €, nach den Stornos frei)
    // verrechnet die neue Lohnzeile sofort als Vorschuss.
    expect(neu.map((z) => [z.quelle, z.betragCents, z.offenCents])).toEqual([["lohn", 20000, 0]]);
    expect(neu[0].bezahlt.map((b) => [b.datum, b.betragCents])).toEqual([
      ["2026-12-03", 15000],
      ["2026-12-04", 5000],
    ]);
    const alle = await lohnZeilen(cem, dealBezahlt);
    const aktiveLohn = alle.filter((z) => z.quelle === "lohn" && z.storniert_von_id === null);
    expect(aktiveLohn).toHaveLength(1);
    expect(aktiveLohn[0]).toMatchObject({ amount: "200.00", date: "2026-12-04", description: "Lohn Umzug Bezahlt", ersetzt_id: null });

    expect(await svc.lohnErneutBuchen(ws, dealBezahlt, cem, null)).toEqual({ gebucht: false, spritgeld: false, grund: "SCHON_GEBUCHT" });
    expect((await lohnZeilen(cem, dealBezahlt)).filter((z) => z.storniert_von_id === null && z.quelle !== "korrektur")).toHaveLength(1);
    // Mit aktiver Zeile ist der normale Lauf wieder still.
    expect(await svc.lohnFuerAuftragBuchen(ws, dealBezahlt, null)).toEqual({ gebucht: 0, uebersprungen: [], gebuchtFuer: [] });
  });

  it("geprüft: setzt nur die Markierung der aktiven Zeile zurück, ohne Gegenzeile", async () => {
    const [aliZeile] = await lohnZeilen(ali, deal1);
    expect(aliZeile.pruefen).toBe("NEUE_ZEITEN");
    const anzahl = async () => (await sql`select count(*)::int as n from employee_ledger where workspace_id = ${ws}`)[0].n as number;
    const vorher = await anzahl();

    expect(await svc.lohnGeprueft(fremdWs, aliZeile.id)).toBe(false);
    expect(await svc.lohnGeprueft(ws, randomUUID())).toBe(false);
    expect(await svc.lohnGeprueft(ws, aliZeile.id)).toBe(true);

    const [danach] = await lohnZeilen(ali, deal1);
    expect(danach).toMatchObject({ id: aliZeile.id, amount: "108.33", pruefen: "OK", storniert_von_id: null });
    expect((await svc.ladeLohnZeilen(ws, deal1)).find((z) => z.id === aliZeile.id)?.pruefen).toBeNull();
    expect(await anzahl()).toBe(vorher);
    expect((await svc.ladePruefliste(ws)).some((p) => p.ledgerId === aliZeile.id)).toBe(false);

    // Stornierte Zeile bleibt, wie sie ist.
    const [storniert] = (await lohnZeilen(cem, deal2)).filter((z) => z.storniert_von_id !== null);
    await sql`update employee_ledger set pruefen = 'ABWEICHUNG' where id = ${storniert.id}`;
    expect(await svc.lohnGeprueft(ws, storniert.id)).toBe(false);
    const [still] = await sql`select pruefen from employee_ledger where id = ${storniert.id}`;
    expect(still.pruefen).toBe("ABWEICHUNG");
  });

  it("geprüft bleibt: ein neuer Lauf mit weiter abweichenden Zeiten markiert die Zeile nicht wieder", async () => {
    const [vorher] = await lohnZeilen(ali, deal1);
    expect(vorher.pruefen).toBe("OK");
    await sql`insert into employee_time_entries (id, workspace_id, deal_record_id, employee_id, date, start_at, end_at, break_minutes) values
      (${randomUUID()}, ${ws}, ${deal1}, ${ali}, '2026-12-01', '2026-12-01 18:00', '2026-12-01 19:30', 0)`;
    const r = await svc.lohnFuerAuftragBuchen(ws, deal1, null);
    expect(r.gebucht).toBe(0);
    expect(r.uebersprungen.some((p) => p.employeeId === ali)).toBe(false);

    const [danach] = await lohnZeilen(ali, deal1);
    expect(danach).toMatchObject({ id: vorher.id, amount: "108.33", pruefen: "OK" });
    expect((await svc.ladeLohnZeilen(ws, deal1)).find((z) => z.id === vorher.id)?.pruefen).toBeNull();
    expect((await svc.ladePruefliste(ws)).some((p) => p.ledgerId === vorher.id)).toBe(false);
  });

  it("Lauf, Sammelauszahlung und Korrektur gleichzeitig: Sperren in fester Reihenfolge, keine Verklemmung", { timeout: 120_000 }, async () => {
    const auszahlung = await import("./auszahlung");
    // x sortiert vor y (Reihenfolge der Sammelauszahlung); im Team steht y vor x (Reihenfolge des Laufs).
    const [x, y] = [randomUUID(), randomUUID()].sort();
    await sql`insert into employees (id, workspace_id, name, hourly_rate, rate_work_cents, rate_drive_cents, lohnart, pauschale_cents) values
      (${x}, ${ws}, 'Xaver', '20.00', 2000, 1500, 'stunden', null),
      (${y}, ${ws}, 'Yara', '20.00', 2000, 1500, 'pauschale', 10000)`;
    const kasse = randomUUID();
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name) values (${kasse}, ${ws}, ${firmaK}, 'bar', 'Kasse Gleichzeitig')`;
    const warte = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const deals: string[] = [];

    for (let i = 0; i < 12; i++) {
      const deal = randomUUID();
      deals.push(deal);
      await sql`insert into records (id, object_id) values (${deal}, ${dealObj})`;
      await sql`insert into record_values (id, record_id, attribute_id, text_value, referenced_record_id, date_value) values
        (${randomUUID()}, ${deal}, ${aName}, ${`Umzug Gleichzeitig ${i}`}, null, null),
        (${randomUUID()}, ${deal}, ${aFirma}, null, ${firmaK}, null),
        (${randomUUID()}, ${deal}, ${aDatum}, null, null, '2026-12-09'),
        (${randomUUID()}, ${deal}, ${aStufe}, ${stDone}, null, null)`;
      await sql`insert into deal_employees (id, deal_record_id, employee_id, planned_drive_minutes, planned_work_minutes, confirmed_at, ist_gefahren, created_at) values
        (gen_random_uuid()::text, ${deal}, ${y}, null, null, now(), false, now() - interval '1 minute'),
        (gen_random_uuid()::text, ${deal}, ${x}, 0, 120, now(), false, now())`;
      await sql`insert into employee_time_entries (id, workspace_id, deal_record_id, employee_id, date, start_at, end_at, break_minutes) values
        (${randomUUID()}, ${ws}, ${deal}, ${x}, '2026-12-09', '2026-12-09 08:00', '2026-12-09 10:00', 0)`;
      expect((await svc.lohnFuerAuftragBuchen(ws, deal, null)).gebucht).toBe(2);
      const [rx] = (await lohnZeilen(x, deal)).filter((z) => z.quelle === "lohn");

      // Jetzt beide gefahren (der Lauf fügt Spritgeld für y, dann für x ein) und neue Zeiten für x
      // (der Lauf markiert die Lohnzeile von x, bevor er ihr Spritgeld einfügt).
      await sql`update deal_employees set ist_gefahren = true where deal_record_id = ${deal}`;
      await sql`insert into employee_time_entries (id, workspace_id, deal_record_id, employee_id, date, start_at, end_at, break_minutes) values
        (${randomUUID()}, ${ws}, ${deal}, ${x}, '2026-12-09', '2026-12-09 11:00', '2026-12-09 12:00', 0)`;

      const ergebnisse = await Promise.allSettled([
        svc.lohnFuerAuftragBuchen(ws, deal, null),
        warte(i % 4).then(() =>
          auszahlung.sammelAuszahlungBuchen(
            ws,
            {
              empfaengerEmployeeId: x,
              firmaId: firmaK,
              datum: "2026-12-10",
              geldortId: kasse,
              teile: [
                { employeeId: x, betragCents: 3000 },
                { employeeId: y, betragCents: 3000 },
              ],
            },
            null
          )
        ),
        warte((i * 3) % 7).then(() => svc.lohnKorrigieren(ws, rx.id, { basis: { art: "pauschale", betragCents: 5000 + i } }, null)),
      ]);
      expect(ergebnisse.flatMap((r) => (r.status === "rejected" ? [String(r.reason)] : []))).toEqual([]);
    }

    // Je Person und Auftrag genau eine aktive Lohn- und eine aktive Spritgeldzeile: kein Lauf ging verloren.
    const aktiv = await sql`select employee_id, deal_record_id, quelle, count(*)::int as n from employee_ledger
      where workspace_id = ${ws} and employee_id in (${x}, ${y}) and quelle in ('lohn', 'spritgeld') and storniert_von_id is null
      group by 1, 2, 3`;
    expect(aktiv).toHaveLength(deals.length * 4);
    expect(aktiv.every((r) => r.n === 1)).toBe(true);
    // Keine Auszahlung und keine Forderung ist über ihren Betrag hinaus zugeordnet.
    const ueberAuszahlung = await sql`select l.id from employee_ledger l join ledger_zuordnungen z on z.auszahlung_id = l.id
      where l.workspace_id = ${ws} and l.employee_id in (${x}, ${y}) and l.kind = 'payment'
      group by l.id, l.amount having sum(z.betrag_cents) > round(l.amount * 100)`;
    expect(ueberAuszahlung).toHaveLength(0);
    const ueberForderung = await sql`select l.id from employee_ledger l join ledger_zuordnungen z on z.forderung_id = l.id
      where l.workspace_id = ${ws} and l.employee_id in (${x}, ${y})
      group by l.id, l.amount having sum(z.betrag_cents) > round(l.amount * 100)`;
    expect(ueberForderung).toHaveLength(0);
    // Stornierte Zeilen tragen keine Zuordnung mehr.
    const aufStorniert = await sql`select z.id from ledger_zuordnungen z join employee_ledger l on l.id = z.forderung_id
      where z.workspace_id = ${ws} and l.employee_id in (${x}, ${y}) and l.storniert_von_id is not null`;
    expect(aufStorniert).toHaveLength(0);
  });

  /** Wartet, bis eine andere Verbindung auf die Transaktion von `t` wartet (Zeilensperre). */
  const wartenAufSperre = async (t: postgres.TransactionSql) => {
    for (let i = 0; i < 250; i++) {
      const [w] = await t.unsafe(`select count(*)::int as n from pg_locks
        where not granted and locktype = 'transactionid' and transactionid::text = (txid_current() % 4294967296)::text`);
      if (w.n > 0) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("Niemand wartet auf die Sperre");
  };

  const auftragMitGuel = async () => {
    const [guel, deal] = [randomUUID(), randomUUID()];
    await sql`insert into employees (id, workspace_id, name, hourly_rate, rate_work_cents, rate_drive_cents, lohnart, pauschale_cents) values
      (${guel}, ${ws}, 'Gül', '20.00', 2000, 1500, 'pauschale', 10000)`;
    await sql`insert into records (id, object_id) values (${deal}, ${dealObj})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value, referenced_record_id, date_value) values
      (${randomUUID()}, ${deal}, ${aName}, 'Umzug Gül', null, null),
      (${randomUUID()}, ${deal}, ${aFirma}, null, ${firmaK}, null),
      (${randomUUID()}, ${deal}, ${aDatum}, null, null, '2026-12-08'),
      (${randomUUID()}, ${deal}, ${aStufe}, ${stDone}, null, null)`;
    await sql`insert into deal_employees (id, deal_record_id, employee_id, planned_drive_minutes, planned_work_minutes, confirmed_at, ist_gefahren) values
      (gen_random_uuid()::text, ${deal}, ${guel}, null, null, now(), false)`;
    expect((await svc.lohnFuerAuftragBuchen(ws, deal, null)).gebucht).toBe(1);
    const [zeile] = await lohnZeilen(guel, deal);
    return { guel, deal, zeile };
  };

  it("geprüft während eines Laufs: der Lauf überschreibt OK nicht mit NEUE_ZEITEN", async () => {
    const { guel, deal, zeile } = await auftragMitGuel();
    // Neuer Betrag weicht ab: der Lauf würde die Zeile markieren.
    await sql`update deal_employees set pauschale_override_cents = 12000 where deal_record_id = ${deal}`;
    let lauf!: Promise<Awaited<ReturnType<typeof svc.lohnFuerAuftragBuchen>>>;
    // „Geprüft“ ist geschrieben, aber noch nicht bestätigt, wenn der Lauf die Zeile liest; sein
    // UPDATE wartet auf die Sperre und sieht danach OK.
    await sql.begin(async (t) => {
      await t.unsafe("update employee_ledger set pruefen = 'OK' where id = $1", [zeile.id]);
      lauf = svc.lohnFuerAuftragBuchen(ws, deal, null);
      await wartenAufSperre(t);
    });
    const r = await lauf;
    expect(r).toEqual({ gebucht: 0, uebersprungen: [], gebuchtFuer: [] });
    const [danach] = await lohnZeilen(guel, deal);
    expect(danach).toMatchObject({ id: zeile.id, amount: "100.00", pruefen: "OK" });
  });

  it("Korrektur, während die Firma der Zeile wechselt: Abbruch mit GEAENDERT, nichts gebucht", async () => {
    const { guel, deal, zeile } = await auftragMitGuel();
    const firmaZ = randomUUID();
    await sql`insert into records (id, object_id) values (${firmaZ}, ${ocObj})`;
    let storno!: Promise<unknown>;
    await sql.begin(async (t) => {
      await t.unsafe("update employee_ledger set operating_company_id = $1 where id = $2", [firmaZ, zeile.id]);
      storno = svc.lohnStornieren(ws, zeile.id, null).then(
        () => null,
        (e: unknown) => e
      );
      await wartenAufSperre(t);
    });
    const fehler = await storno;
    expect(fehler).toBeInstanceOf(svc.LohnFehler);
    expect(fehler).toMatchObject({ code: "GEAENDERT", message: "Die Buchung wurde gerade geändert. Bitte noch einmal versuchen." });
    const zeilen = await lohnZeilen(guel, deal);
    expect(zeilen.map((z) => [z.id, z.storniert_von_id])).toEqual([[zeile.id, null]]);

    // Noch einmal versucht: jetzt mit der neuen Firma gesperrt und storniert.
    await svc.lohnStornieren(ws, zeile.id, null);
    expect((await lohnZeilen(guel, deal)).map((z) => [z.quelle, z.amount])).toEqual([
      ["lohn", "100.00"],
      ["korrektur", "-100.00"],
    ]);
  });

  it("Gegenzeile trägt das Datum der alten Zeile, auch aus einem früheren Monat", async () => {
    const [korrigiert, storniert] = [randomUUID(), randomUUID()];
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, deal_record_id, description) values
      (${korrigiert}, ${ws}, ${cem}, '2026-08-20', 'earning', '100.00', ${firmaK}, 'lohn', ${dealAlt}, 'Lohn Umzug Alt'),
      (${storniert}, ${ws}, ${bea}, '2026-08-21', 'earning', '80.00', ${firmaK}, 'lohn', ${dealAlt}, 'Lohn Umzug Alt')`;

    const { neuId } = await svc.lohnKorrigieren(ws, korrigiert, { basis: { art: "pauschale", betragCents: 12000 } }, null);
    await svc.lohnStornieren(ws, storniert, null);

    const zeilen = await sql`select id, quelle, amount::text as amount, date::text as date, ersetzt_id, created_at >= now() - interval '1 minute' as frisch
      from employee_ledger where workspace_id = ${ws} and deal_record_id = ${dealAlt} order by created_at, id`;
    const gegenKorrektur = zeilen.find((z) => z.quelle === "korrektur" && z.ersetzt_id === korrigiert)!;
    const gegenStorno = zeilen.find((z) => z.quelle === "korrektur" && z.ersetzt_id === storniert)!;
    const ersatz = zeilen.find((z) => z.id === neuId)!;
    expect(gegenKorrektur).toMatchObject({ amount: "-100.00", date: "2026-08-20", frisch: true });
    expect(gegenStorno).toMatchObject({ amount: "-80.00", date: "2026-08-21", frisch: true });
    expect(ersatz).toMatchObject({ amount: "120.00", date: "2026-08-20" });
    // Im Ursprungsmonat heben sich alte Zeile und Gegenzeile auf; nur der Ersatz bleibt.
    const [aug] = await sql`select sum(amount)::text as s from employee_ledger
      where workspace_id = ${ws} and deal_record_id = ${dealAlt} and date >= '2026-08-01' and date < '2026-09-01'`;
    expect(aug.s).toBe("120.00");
    const [spaeter] = await sql`select count(*)::int as n from employee_ledger
      where workspace_id = ${ws} and deal_record_id = ${dealAlt} and date >= '2026-09-01'`;
    expect(spaeter.n).toBe(0);
  });

  it("Zu prüfen nur für einen Auftrag: Kandidaten und markierte Zeilen in SQL eingegrenzt", async () => {
    // Zwei bezahlte Aufträge mit Dana (ohne Zeiten); in B dazu eine markierte Lohnzeile von Ali.
    const [dA, dB] = [randomUUID(), randomUUID()];
    for (const [id, name] of [
      [dA, "Umzug Filter A"],
      [dB, "Umzug Filter B"],
    ]) {
      await sql`insert into records (id, object_id) values (${id}, ${dealObj})`;
      await sql`insert into record_values (id, record_id, attribute_id, text_value, referenced_record_id, date_value) values
        (${randomUUID()}, ${id}, ${aName}, ${name}, null, null),
        (${randomUUID()}, ${id}, ${aFirma}, null, ${firmaK}, null),
        (${randomUUID()}, ${id}, ${aDatum}, null, null, '2026-12-06'),
        (${randomUUID()}, ${id}, ${aStufe}, ${stPaid}, null, null)`;
      await sql`insert into deal_workflow_state (record_id, stage_entered_at) values (${id}, now())`;
      await sql`insert into deal_employees (id, deal_record_id, employee_id, planned_drive_minutes, planned_work_minutes, confirmed_at, pauschale_override_cents, ist_gefahren) values
        (gen_random_uuid()::text, ${id}, ${dana}, null, null, now(), null, false)`;
    }
    const markiert = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, deal_record_id, description, pruefen) values
      (${markiert}, ${ws}, ${ali}, '2026-12-06', 'earning', '50.00', ${firmaK}, 'lohn', ${dB}, 'Lohn Umzug Filter B', 'ABWEICHUNG')`;

    const alle = await svc.ladePruefliste(ws);
    expect(new Set(alle.map((p) => p.dealId)).size).toBeGreaterThan(2);

    expect(await svc.ladePruefliste(ws, dA)).toEqual([
      { dealId: dA, dealName: "Umzug Filter A", employeeId: dana, employeeName: "Dana", grund: "KEINE_ZEITEN", ledgerId: null },
    ]);
    const nurB = await svc.ladePruefliste(ws, dB);
    expect(nurB).toEqual([
      { dealId: dB, dealName: "Umzug Filter B", employeeId: ali, employeeName: "Ali", grund: "ABWEICHUNG", ledgerId: markiert },
      { dealId: dB, dealName: "Umzug Filter B", employeeId: dana, employeeName: "Dana", grund: "KEINE_ZEITEN", ledgerId: null },
    ]);
    expect(nurB).toEqual(alle.filter((p) => p.dealId === dB));
    expect(await svc.ladePruefliste(fremdWs, dA)).toEqual([]);
  });

  /** Auftrag mit einer gefahrenen Person ohne Satz (Pauschale ohne Betrag) bei der Firma `firma`. */
  const auftragMitFahrer = async (name: string, firma: string) => {
    const [person, deal] = [randomUUID(), randomUUID()];
    await sql`insert into employees (id, workspace_id, name, hourly_rate, rate_work_cents, rate_drive_cents, lohnart, pauschale_cents) values
      (${person}, ${ws}, ${name}, '20.00', 2000, 1500, 'pauschale', null)`;
    await sql`insert into records (id, object_id) values (${deal}, ${dealObj})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value, referenced_record_id, date_value) values
      (${randomUUID()}, ${deal}, ${aName}, ${`Umzug ${name}`}, null, null),
      (${randomUUID()}, ${deal}, ${aFirma}, null, ${firma}, null),
      (${randomUUID()}, ${deal}, ${aDatum}, null, null, '2026-12-07'),
      (${randomUUID()}, ${deal}, ${aStufe}, ${stDone}, null, null)`;
    await sql`insert into deal_employees (id, deal_record_id, employee_id, planned_drive_minutes, planned_work_minutes, confirmed_at, ist_gefahren) values
      (gen_random_uuid()::text, ${deal}, ${person}, null, null, now(), true)`;
    return { person, deal };
  };

  const aktiveZeilen = async (person: string, deal: string) =>
    (await lohnZeilen(person, deal)).filter((z) => z.storniert_von_id === null && z.quelle !== "korrektur").map((z) => [z.quelle, z.amount]);

  it("Lohn buchen nach storniertem Spritgeld: nur Lohn, das Spritgeld bleibt storniert", async () => {
    const { person: ben, deal } = await auftragMitFahrer("Ben", firmaK);
    // Lauf: kein Satz, also nur Spritgeld.
    const lauf = await svc.lohnFuerAuftragBuchen(ws, deal, null);
    expect(lauf.gebucht).toBe(1);
    expect(lauf.uebersprungen.map((p) => p.grund)).toEqual(["KEIN_SATZ"]);
    // Nur Spritgeld, kein Lohn: gebuchtFuer sagt das je Person.
    expect(lauf.gebuchtFuer).toEqual([{ employeeId: ben, employeeName: "Ben", lohn: false, spritgeld: true }]);
    const [sprit] = await lohnZeilen(ben, deal);
    expect(sprit).toMatchObject({ quelle: "spritgeld", amount: "20.00" });

    // Büro storniert das Spritgeld, dann bekommt Ben einen Satz und jemand klickt „Lohn buchen“.
    await svc.lohnStornieren(ws, sprit.id, null);
    await sql`update employees set pauschale_cents = 9000 where id = ${ben}`;
    expect(await svc.lohnErneutBuchen(ws, deal, ben, "u1")).toEqual({ gebucht: true, spritgeld: false });

    expect(await aktiveZeilen(ben, deal)).toEqual([["lohn", "90.00"]]);
    expect((await lohnZeilen(ben, deal)).filter((z) => z.quelle === "spritgeld")).toHaveLength(1);
    // Auch der normale Lauf bucht das Spritgeld nicht wieder.
    expect(await svc.lohnFuerAuftragBuchen(ws, deal, null)).toEqual({ gebucht: 0, uebersprungen: [], gebuchtFuer: [] });
  });

  it("Lohn buchen ohne jede Spritgeldzeile und gefahren: Lohn und Spritgeld", async () => {
    const { person: hana, deal } = await auftragMitFahrer("Hana", firmaK);
    await sql`update employees set pauschale_cents = 11000 where id = ${hana}`;
    expect(await svc.lohnErneutBuchen(ws, deal, hana, "u1")).toEqual({ gebucht: true, spritgeld: true });
    expect((await aktiveZeilen(hana, deal)).sort()).toEqual([
      ["lohn", "110.00"],
      ["spritgeld", "20.00"],
    ]);
  });

  it("Spritgeld 0 heißt aus: weder Lauf noch Lohn buchen legen eine Spritgeldzeile an", async () => {
    const firmaNull = randomUUID();
    await sql`insert into records (id, object_id) values (${firmaNull}, ${ocObj})`;
    await sql`insert into lohn_einstellungen (operating_company_id, workspace_id, spritgeld_cents) values (${firmaNull}, ${ws}, 0)`;

    // Normaler Lauf: Person mit Satz, gefahren.
    const { person: ida, deal: d1 } = await auftragMitFahrer("Ida", firmaNull);
    await sql`update employees set pauschale_cents = 7000 where id = ${ida}`;
    expect(await svc.lohnFuerAuftragBuchen(ws, d1, null)).toEqual({
      gebucht: 1,
      uebersprungen: [],
      gebuchtFuer: [{ employeeId: ida, employeeName: "Ida", lohn: true, spritgeld: false }],
    });
    expect(await lohnZeilen(ida, d1).then((z) => z.map((x) => [x.quelle, x.amount]))).toEqual([["lohn", "70.00"]]);

    // Lohn buchen je Person: ebenfalls kein Spritgeld.
    const { person: jan, deal: d2 } = await auftragMitFahrer("Jan", firmaNull);
    await sql`update employees set pauschale_cents = 7500 where id = ${jan}`;
    expect(await svc.lohnErneutBuchen(ws, d2, jan, null)).toEqual({ gebucht: true, spritgeld: false });
    expect(await lohnZeilen(jan, d2).then((z) => z.map((x) => [x.quelle, x.amount]))).toEqual([["lohn", "75.00"]]);
  });

  /** Erledigter Auftrag mit einer bestätigten Person (Pauschale), Stufe vor `tageZurueck` Tagen betreten. */
  const erledigterAuftrag = async (name: string, e: { firma?: string | null; tageZurueck?: number; pauschaleCents?: number; gefahren?: boolean } = {}) => {
    const [person, deal] = [randomUUID(), randomUUID()];
    await sql`insert into employees (id, workspace_id, name, hourly_rate, rate_work_cents, rate_drive_cents, lohnart, pauschale_cents) values
      (${person}, ${ws}, ${name}, '20.00', 2000, 1500, 'pauschale', ${e.pauschaleCents ?? 18000})`;
    await sql`insert into records (id, object_id) values (${deal}, ${dealObj})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value, referenced_record_id, date_value) values
      (${randomUUID()}, ${deal}, ${aName}, ${`Umzug ${name}`}, null, null),
      (${randomUUID()}, ${deal}, ${aDatum}, null, null, '2026-11-19'),
      (${randomUUID()}, ${deal}, ${aStufe}, ${stDone}, null, null)`;
    const firma = e.firma === undefined ? firmaK : e.firma;
    if (firma) await sql`insert into record_values (id, record_id, attribute_id, referenced_record_id) values (${randomUUID()}, ${deal}, ${aFirma}, ${firma})`;
    await sql`insert into deal_workflow_state (record_id, stage_entered_at) values (${deal}, now() - make_interval(days => ${e.tageZurueck ?? 0}))`;
    await sql`insert into deal_employees (id, deal_record_id, employee_id, planned_drive_minutes, planned_work_minutes, confirmed_at, ist_gefahren) values
      (gen_random_uuid()::text, ${deal}, ${person}, null, null, now(), ${e.gefahren ?? true})`;
    return { person, deal };
  };

  it("Altbuchung: alter Lohn am Auftrag zählt als gebucht (kein zweiter Lohn, kein Spritgeld, nicht in Zu prüfen)", async () => {
    // Ali hat für den Auftrag schon 180 € auf die alte Art bekommen (quelle leer).
    const { person: alim, deal } = await erledigterAuftrag("Alim");
    const alt = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, deal_record_id, description) values
      (${alt}, ${ws}, ${alim}, '2026-11-19', 'earning', '180.00', ${firmaK}, ${deal}, 'Lohn Umzug alt')`;
    // Eine alte Auszahlung am selben Auftrag ist keine Altbuchung im Sinne des Lohns.
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, deal_record_id) values
      (${randomUUID()}, ${ws}, ${alim}, '2026-11-20', 'payment', '180.00', ${firmaK}, ${deal})`;

    const lauf = await svc.lohnFuerAuftragBuchen(ws, deal, null);
    expect(lauf).toEqual({
      gebucht: 0,
      uebersprungen: [{ dealId: deal, dealName: "Umzug Alim", employeeId: alim, employeeName: "Alim", grund: "ALTBUCHUNG", ledgerId: alt }],
      gebuchtFuer: [],
    });
    expect((await lohnZeilen(alim, deal)).map((z) => [z.quelle, z.amount])).toEqual([[null, "180.00"], [null, "180.00"]]);
    expect((await svc.ladePruefliste(ws)).filter((p) => p.employeeId === alim)).toEqual([]);
    expect(await svc.ladePruefliste(ws, deal)).toEqual([]);
    expect(await svc.lohnErneutBuchen(ws, deal, alim, "u1")).toEqual({ gebucht: false, spritgeld: false, grund: "ALTBUCHUNG" });
    expect(await svc.ladeLohnZeilen(ws, deal)).toEqual([]);
    expect(await svc.ladeAltbuchungen(ws, deal)).toEqual([
      { id: alt, employeeId: alim, employeeName: "Alim", betragCents: 18000, datum: "2026-11-19", text: "Lohn Umzug alt" },
    ]);
    expect(await svc.ladeAltbuchungen(fremdWs, deal)).toEqual([]);
    const { ladeLohnTeam } = await import("@/app/api/v1/deals/[recordId]/lohn/team");
    expect((await ladeLohnTeam(ws, deal)).map((p) => [p.employeeId, p.altbuchung])).toEqual([[alim, true]]);
    // Ohne Altbuchung, aber im selben Auftrag: bucht normal und meldet keine Altbuchung.
    expect((await ladeLohnTeam(ws, deal1)).every((p) => p.altbuchung === false)).toBe(true);
  });

  it("Zu prüfen: Personen ohne Lohnzeile erst für Aufträge ab dem Start der neuen Logik", async () => {
    // Start (frühester Geldort) vor 36 Stunden; „vorher“ betrat die Stufe vor 3 Tagen.
    const vorher = await erledigterAuftrag("Vera", { tageZurueck: 3 });
    const nachher = await erledigterAuftrag("Nils", { tageZurueck: 0 });
    const liste = await svc.ladePruefliste(ws);
    expect(liste.filter((p) => p.dealId === vorher.deal)).toEqual([]);
    expect(liste.filter((p) => p.dealId === nachher.deal)).toEqual([
      { dealId: nachher.deal, dealName: "Umzug Nils", employeeId: nachher.person, employeeName: "Nils", grund: "NICHT_GEBUCHT", ledgerId: null },
    ]);
    // Markierte Zeilen erscheinen weiter, auch an alten Aufträgen.
    const markiert = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, deal_record_id, pruefen) values
      (${markiert}, ${ws}, ${vorher.person}, '2026-11-19', 'earning', '180.00', ${firmaK}, 'lohn', ${vorher.deal}, 'ABWEICHUNG')`;
    expect(await svc.ladePruefliste(ws, vorher.deal)).toEqual([
      { dealId: vorher.deal, dealName: "Umzug Vera", employeeId: vorher.person, employeeName: "Vera", grund: "ABWEICHUNG", ledgerId: markiert },
    ]);
  });

  it("vor dem Start (kein Geldort oder nur der einer Person): Lauf und Lohn buchen gesperrt, Prüfliste leer; ab Bank-Geldort alles wie sonst", async () => {
    const { LohnNichtEingerichtet } = await import("@/lib/geldorte");
    const ohne = randomUUID();
    const [obj, aSt, aFi, st, deal, person] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await sql`insert into workspaces (id, name, slug) values (${ohne}, 'Ohne Geldort', ${`t-${ohne}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values (${obj}, ${ohne}, 'deals', 'Deal', 'Deals')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${aSt}, ${obj}, 'stage', 'Stufe', 'status'), (${aFi}, ${obj}, 'operating_company', 'Firma', 'record_reference')`;
    await sql`insert into statuses (id, attribute_id, title, stage_category) values (${st}, ${aSt}, 'Durchgeführt', 'done_unpaid')`;
    const [okObj, firma] = [randomUUID(), randomUUID()];
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values (${okObj}, ${ohne}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into records (id, object_id) values (${firma}, ${okObj}), (${deal}, ${obj})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value, referenced_record_id) values
      (${randomUUID()}, ${deal}, ${aSt}, ${st}, null), (${randomUUID()}, ${deal}, ${aFi}, null, ${firma})`;
    await sql`insert into deal_workflow_state (record_id, stage_entered_at) values (${deal}, now())`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate, lohnart, pauschale_cents) values (${person}, ${ohne}, 'Olaf', '20.00', 'pauschale', 10000)`;
    await sql`insert into deal_employees (id, deal_record_id, employee_id, confirmed_at, ist_gefahren) values (gen_random_uuid()::text, ${deal}, ${person}, now(), true)`;
    const zeilenOhne = async () => (await sql`select count(*)::int as n from employee_ledger where workspace_id = ${ohne}`)[0].n as number;
    try {
      const gesperrt = async () => {
        const lauf = await svc.lohnFuerAuftragBuchen(ohne, deal, null).catch((e: unknown) => e);
        expect(lauf).toBeInstanceOf(LohnNichtEingerichtet);
        expect((lauf as Error).message).toBe("Die Lohnabrechnung ist noch nicht eingerichtet. Zuerst müssen die Geldorte angelegt sein (Einstellungen › Geld).");
        await expect(svc.lohnErneutBuchen(ohne, deal, person, null)).rejects.toBeInstanceOf(LohnNichtEingerichtet);
        expect(await zeilenOhne()).toBe(0);
        expect(await svc.ladePruefliste(ohne)).toEqual([]);
      };
      await gesperrt();
      // Bar kassiert legt den Geldort der Person automatisch an: das schaltet nichts ein.
      await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, employee_id, created_at) values
        (${randomUUID()}, ${ohne}, ${firma}, 'person', 'Bargeld bei Olaf', ${person}, now() - interval '2 hours')`;
      await gesperrt();
      // Erster echter Geldort (Bank), vor dem Stufenwechsel angelegt: ab jetzt zählt der Auftrag.
      await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, created_at) values
        (${randomUUID()}, ${ohne}, ${firma}, 'bank', 'Bank', now() - interval '1 hour')`;
      expect((await svc.ladePruefliste(ohne)).map((p) => [p.employeeId, p.grund])).toEqual([[person, "NICHT_GEBUCHT"]]);
      expect((await svc.lohnFuerAuftragBuchen(ohne, deal, null)).gebuchtFuer).toEqual([{ employeeId: person, employeeName: "Olaf", lohn: true, spritgeld: true }]);
      expect(await zeilenOhne()).toBe(2);
      expect(await svc.ladePruefliste(ohne)).toEqual([]);
    } finally {
      await sql`delete from ledger_zuordnungen where workspace_id = ${ohne}`;
      await sql`delete from employee_ledger where workspace_id = ${ohne}`;
      await sql`delete from geldorte where workspace_id = ${ohne}`;
      await sql`delete from workspaces where id = ${ohne}`;
    }
  });

  it("Auftrag ohne Firma: kein Lohn, kein Spritgeld, Grund KEINE_FIRMA in Lauf, Zu prüfen und Lohn buchen", async () => {
    const { person: kai, deal } = await erledigterAuftrag("Kai", { firma: null });
    expect(await svc.lohnFuerAuftragBuchen(ws, deal, null)).toEqual({
      gebucht: 0,
      uebersprungen: [{ dealId: deal, dealName: "Umzug Kai", employeeId: kai, employeeName: "Kai", grund: "KEINE_FIRMA", ledgerId: null }],
      gebuchtFuer: [],
    });
    expect(await lohnZeilen(kai, deal)).toHaveLength(0);
    expect(await svc.ladePruefliste(ws, deal)).toEqual([
      { dealId: deal, dealName: "Umzug Kai", employeeId: kai, employeeName: "Kai", grund: "KEINE_FIRMA", ledgerId: null },
    ]);
    expect(await svc.lohnErneutBuchen(ws, deal, kai, null)).toEqual({ gebucht: false, spritgeld: false, grund: "KEINE_FIRMA" });
    expect(await lohnZeilen(kai, deal)).toHaveLength(0);
  });

  it("Altauftrag (vor dem Start durchgeführt): Lauf ohne Bestätigung bucht nichts, mit Bestätigung Ben ja, Ali Altbuchung", async () => {
    const { LohnAltauftrag } = await import("@/lib/lohn");
    // Start vor 36 Stunden, Stufe vor 3 Tagen betreten. Ali hat alten Lohn am Auftrag, Ben nichts.
    const { person: ben, deal } = await erledigterAuftrag("Ben Alt", { tageZurueck: 3, gefahren: false });
    const aliAlt = randomUUID();
    await sql`insert into employees (id, workspace_id, name, hourly_rate, rate_work_cents, rate_drive_cents, lohnart, pauschale_cents) values
      (${aliAlt}, ${ws}, 'Ali Alt', '20.00', 2000, 1500, 'pauschale', 15000)`;
    await sql`insert into deal_employees (id, deal_record_id, employee_id, confirmed_at, ist_gefahren) values (gen_random_uuid()::text, ${deal}, ${aliAlt}, now(), false)`;
    const alt = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, deal_record_id) values
      (${alt}, ${ws}, ${aliAlt}, '2026-11-19', 'earning', '150.00', ${firmaK}, ${deal})`;
    const anzahl = async () => (await sql`select count(*)::int as n from employee_ledger where workspace_id = ${ws} and deal_record_id = ${deal}`)[0].n as number;

    expect(await svc.istAltauftrag(ws, deal)).toBe(true);
    // Lauf wie aus dem Hook (ohne Bestätigung) und Lohn buchen je Person: abgelehnt, nichts geschrieben.
    await expect(svc.lohnFuerAuftragBuchen(ws, deal, null)).rejects.toBeInstanceOf(LohnAltauftrag);
    await expect(svc.lohnErneutBuchen(ws, deal, ben, null)).rejects.toBeInstanceOf(LohnAltauftrag);
    expect(await anzahl()).toBe(1);
    // Nicht in Zu prüfen (Stufe vor dem Start betreten).
    expect(await svc.ladePruefliste(ws, deal)).toEqual([]);

    const lauf = await svc.lohnFuerAuftragBuchen(ws, deal, "u1", { bestaetigt: true });
    expect(lauf.gebuchtFuer).toEqual([{ employeeId: ben, employeeName: "Ben Alt", lohn: true, spritgeld: false }]);
    expect(lauf.uebersprungen).toEqual([
      { dealId: deal, dealName: "Umzug Ben Alt", employeeId: aliAlt, employeeName: "Ali Alt", grund: "ALTBUCHUNG", ledgerId: alt },
    ]);
    expect((await lohnZeilen(ben, deal)).map((z) => [z.quelle, z.amount])).toEqual([["lohn", "180.00"]]);
    expect(await svc.lohnErneutBuchen(ws, deal, aliAlt, null, { bestaetigt: true })).toEqual({ gebucht: false, spritgeld: false, grund: "ALTBUCHUNG" });
  });

  it("Altauftrag auch nach Zurück- und Wiederherstellen der Stufe (move_completed_at vor dem Start); sonst kein Altauftrag", async () => {
    const { LohnAltauftrag } = await import("@/lib/lohn");
    // Stufe gerade neu betreten, aber zuerst durchgeführt vor 3 Tagen.
    const { deal } = await erledigterAuftrag("Hin Her", { tageZurueck: 0 });
    await sql`insert into record_values (id, record_id, attribute_id, timestamp_value) values (${randomUUID()}, ${deal}, ${aFertig}, now() - interval '3 days')`;
    expect(await svc.istAltauftrag(ws, deal)).toBe(true);
    await expect(svc.lohnFuerAuftragBuchen(ws, deal, null)).rejects.toBeInstanceOf(LohnAltauftrag);

    // Nach dem Start durchgeführt: kein Altauftrag, der Lauf bucht ohne Rückfrage.
    const { deal: neu } = await erledigterAuftrag("Neu Fertig", { tageZurueck: 0 });
    await sql`insert into record_values (id, record_id, attribute_id, timestamp_value) values (${randomUUID()}, ${neu}, ${aFertig}, now())`;
    expect(await svc.istAltauftrag(ws, neu)).toBe(false);
    expect((await svc.lohnFuerAuftragBuchen(ws, neu, null)).gebucht).toBe(2);
    expect(await svc.istAltauftrag(ws, deal1)).toBe(false);

    // Nicht durchgeführt (Stufe gebucht), auch mit alter Stufe: nie ein Altauftrag.
    await sql`update deal_workflow_state set stage_entered_at = now() - interval '10 days' where record_id = ${dealOffen}`;
    expect(await svc.istAltauftrag(ws, dealOffen)).toBe(false);
    await sql`update deal_workflow_state set stage_entered_at = now() where record_id = ${dealOffen}`;
    // Fremder Workspace: nie.
    expect(await svc.istAltauftrag(fremdWs, deal)).toBe(false);
  });
});

import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Auszahlung, Sammelauszahlung und Vorschuss gegen eine Wegwerf-Datenbank mit
 * Migration 0073. Nur mit EINSATZ_TEST_DATABASE_URL (nie die Anwendungsdatenbank).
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

describe.skipIf(!url)("Auszahlung auf Postgres", { timeout: 20_000 }, () => {
  let sql: postgres.Sql;
  let svc: typeof import("./auszahlung");
  const ws = randomUUID();
  const fremdWs = randomUUID();
  const ocObj = randomUUID();
  const [firmaK, firmaC] = [randomUUID(), randomUUID()];
  const [bar, bankC, still, fremdOrt] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  // a: 400 €, b: 600 €, v: reiner Vorschuss, c1..c3: Sammel, d: Fehler, o: Altzeilen, p: parallel,
  // q: Altzeile plus neuer Lohn, u: Übertrag-Forderung, w: Übertrag-Zahlung.
  const [a, b, v, c1, c2, c3, d, o, p, q, u, w] = Array.from({ length: 12 }, () => randomUUID());

  const forderung = async (
    employee: string,
    datum: string,
    betrag: string,
    extra: { quelle?: string | null; kind?: string; storniertVonId?: string | null; firma?: string } = {}
  ) => {
    const id = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, storniert_von_id, description)
      values (${id}, ${ws}, ${employee}, ${datum}, ${extra.kind ?? "earning"}, ${betrag}, ${extra.firma ?? firmaK},
        ${extra.quelle === undefined ? "lohn" : extra.quelle}, ${extra.storniertVonId ?? null}, ${`Lohn ${datum}`})`;
    return id;
  };
  const zuordnungen = async (auszahlungId: string) =>
    (
      await sql`select forderung_id, betrag_cents from ledger_zuordnungen where workspace_id = ${ws} and auszahlung_id = ${auszahlungId}
        order by created_at, betrag_cents desc`
    ).map((z) => [z.forderung_id, z.betrag_cents]);
  const zahlungen = async (employee: string) =>
    await sql`select id, kind, quelle, amount::text as amount, geldort_id, operating_company_id, paying_operating_company_id,
        payment_method, sammel_id, erhalten_ueber_employee_id, date::text as date, notes
      from employee_ledger where workspace_id = ${ws} and employee_id = ${employee} and kind = 'payment' order by created_at, id`;

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Auszahlung-Test', ${`t-${ws}`}), (${fremdWs}, 'Fremd', ${`t-${fremdWs}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${ocObj}), (${firmaC}, ${ocObj})`;
    const namen: [string, string][] = [[a, "Ali"], [b, "Bea"], [v, "Vera"], [c1, "Cem"], [c2, "Can"], [c3, "Cara"], [d, "Dana"], [o, "Olaf"], [p, "Paul"], [q, "Quirin"], [u, "Uwe"], [w, "Wanda"]];
    for (const [id, name] of namen) await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${id}, ${ws}, ${name}, '20.00')`;
    // Startdatum vor allen Testdaten: der Bestand zählt Flüsse ab dem Startdatum des Geldorts.
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, aktiv, start_datum) values
      (${bar}, ${ws}, ${firmaK}, 'bar', 'Barkasse', true, '2026-01-01'),
      (${bankC}, ${ws}, ${firmaC}, 'bank', 'Bank Ceylan', true, '2026-01-01'),
      (${still}, ${ws}, ${firmaK}, 'bank', 'Altes Konto', false, '2026-01-01'),
      (${fremdOrt}, ${fremdWs}, ${firmaK}, 'bar', 'Fremde Kasse', true, '2026-01-01')`;
    svc = await import("./auszahlung");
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

  it("400 € auf 200/150/150: Zuordnungen 200/150/50, kein Vorschuss", async () => {
    const f1 = await forderung(a, "2026-12-01", "200.00");
    const f2 = await forderung(a, "2026-12-02", "150.00");
    const f3 = await forderung(a, "2026-12-03", "150.00");

    const vorschlag = await svc.offeneForderungen(ws, a, firmaK);
    expect(vorschlag.map((f) => [f.id, f.offenCents, f.datum, f.quelle, f.text])).toEqual([
      [f1, 20000, "2026-12-01", "lohn", "Lohn 2026-12-01"],
      [f2, 15000, "2026-12-02", "lohn", "Lohn 2026-12-02"],
      [f3, 15000, "2026-12-03", "lohn", "Lohn 2026-12-03"],
    ]);
    expect(await svc.offeneForderungen(fremdWs, a, firmaK)).toEqual([]);
    expect(await svc.offeneForderungen(ws, a, firmaC)).toEqual([]);

    const r = await svc.auszahlungBuchen(ws, { employeeId: a, firmaId: firmaK, betragCents: 40000, datum: "2026-12-05", geldortId: bar, notiz: "Woche 49" }, "u1");
    expect(r.vorschussCents).toBe(0);
    expect(await zuordnungen(r.ledgerId)).toEqual([
      [f1, 20000],
      [f2, 15000],
      [f3, 5000],
    ]);
    const [zeile] = await zahlungen(a);
    expect(zeile).toMatchObject({
      id: r.ledgerId,
      quelle: "auszahlung",
      amount: "400.00",
      geldort_id: bar,
      operating_company_id: firmaK,
      paying_operating_company_id: null,
      payment_method: "cash",
      sammel_id: null,
      erhalten_ueber_employee_id: null,
      date: "2026-12-05",
      notes: "Woche 49",
    });
    expect((await svc.offeneForderungen(ws, a, firmaK)).map((f) => [f.id, f.offenCents])).toEqual([[f3, 10000]]);

    const liste = await svc.zuordnungenDerAuszahlung(ws, r.ledgerId);
    expect(liste.map((z) => [z.forderungId, z.betragCents, z.text, z.dealId])).toEqual([
      [f1, 20000, "Lohn 2026-12-01", null],
      [f2, 15000, "Lohn 2026-12-02", null],
      [f3, 5000, "Lohn 2026-12-03", null],
    ]);
    expect(await svc.zuordnungenDerAuszahlung(fremdWs, r.ledgerId)).toEqual([]);
  });

  it("600 €: Vorschuss 100, neue Forderung 80 wird automatisch zugeordnet, Rest 20", async () => {
    await forderung(b, "2026-12-01", "200.00");
    await forderung(b, "2026-12-02", "150.00");
    await forderung(b, "2026-12-03", "150.00");
    // Geldort der anderen Firma: Quersubvention, Überweisung.
    const r = await svc.auszahlungBuchen(ws, { employeeId: b, firmaId: firmaK, betragCents: 60000, datum: "2026-12-05", geldortId: bankC }, null);
    expect(r.vorschussCents).toBe(10000);
    const [zeile] = await zahlungen(b);
    expect(zeile).toMatchObject({ quelle: "auszahlung", operating_company_id: firmaK, paying_operating_company_id: firmaC, payment_method: "bank_transfer" });

    const neu = await forderung(b, "2026-12-08", "80.00");
    expect(await svc.vorschussAnwenden(ws, b, firmaK)).toBe(1);
    const alle = await zuordnungen(r.ledgerId);
    expect(alle.filter(([f]) => f === neu)).toEqual([[neu, 8000]]);
    expect(60000 - alle.reduce((s, [, c]) => s + Number(c), 0)).toBe(2000);
    expect(await svc.offeneForderungen(ws, b, firmaK)).toEqual([]);
    // Nichts mehr offen: zweiter Lauf ordnet nichts zu.
    expect(await svc.vorschussAnwenden(ws, b, firmaK)).toBe(0);
  });

  it("reiner Vorschuss: quelle vorschuss, bleibt so, wenn später zugeordnet", async () => {
    const r = await svc.auszahlungBuchen(ws, { employeeId: v, firmaId: firmaK, betragCents: 5000, datum: "2026-12-01", geldortId: bar }, null);
    expect(r.vorschussCents).toBe(5000);
    expect((await zahlungen(v))[0]).toMatchObject({ quelle: "vorschuss", amount: "50.00" });

    const f = await forderung(v, "2026-12-02", "30.00");
    expect(await svc.vorschussAnwenden(ws, v, firmaK)).toBe(1);
    expect(await zuordnungen(r.ledgerId)).toEqual([[f, 3000]]);
    expect((await zahlungen(v))[0].quelle).toBe("vorschuss");

    // Ausdrücklich ohne Zuordnung trotz offener Forderung: alles Vorschuss.
    const f2 = await forderung(v, "2026-12-03", "100.00");
    const r2 = await svc.auszahlungBuchen(ws, { employeeId: v, firmaId: firmaK, betragCents: 1000, datum: "2026-12-04", geldortId: bar, zuordnungen: [] }, null);
    expect(r2.vorschussCents).toBe(1000);
    expect(await zuordnungen(r2.ledgerId)).toEqual([]);
    // Der nächste Lauf verrechnet beide Reste (älteste Auszahlung zuerst) mit der offenen Forderung.
    expect(await svc.vorschussAnwenden(ws, v, firmaK)).toBe(2);
    expect(await zuordnungen(r.ledgerId)).toEqual([
      [f, 3000],
      [f2, 2000],
    ]);
    expect(await zuordnungen(r2.ledgerId)).toEqual([[f2, 1000]]);
  });

  it("Sammel 500 = 200/150/150: drei Zeilen mit gleicher sammelId, zwei über den Empfänger", async () => {
    const f = await forderung(c1, "2026-12-01", "120.00");
    const r = await svc.sammelAuszahlungBuchen(
      ws,
      {
        empfaengerEmployeeId: c1,
        firmaId: firmaK,
        datum: "2026-12-06",
        geldortId: bar,
        notiz: "Sammel",
        teile: [
          { employeeId: c1, betragCents: 20000 },
          { employeeId: c2, betragCents: 15000 },
          { employeeId: c3, betragCents: 15000 },
        ],
      },
      "u1"
    );
    expect(r.ledgerIds).toHaveLength(3);
    const zeilen = [...(await zahlungen(c1)), ...(await zahlungen(c2)), ...(await zahlungen(c3))];
    expect(zeilen.map((z) => z.id)).toEqual(r.ledgerIds);
    expect(zeilen.map((z) => [z.amount, z.sammel_id, z.erhalten_ueber_employee_id, z.quelle])).toEqual([
      ["200.00", r.sammelId, null, "auszahlung"],
      ["150.00", r.sammelId, c1, "vorschuss"],
      ["150.00", r.sammelId, c1, "vorschuss"],
    ]);
    expect(await zuordnungen(r.ledgerIds[0])).toEqual([[f, 12000]]);

    // Ungültige Aufteilung bucht nichts.
    const basis = { empfaengerEmployeeId: c1, firmaId: firmaK, datum: "2026-12-06", geldortId: bar };
    for (const teile of [[], [{ employeeId: c2, betragCents: 100 }, { employeeId: c2, betragCents: 100 }], [{ employeeId: c2, betragCents: 0 }]]) {
      await expect(svc.sammelAuszahlungBuchen(ws, { ...basis, teile }, null)).rejects.toMatchObject({ code: "TEILE_UNGUELTIG" });
    }
    expect(await zahlungen(c2)).toHaveLength(1);
  });

  it("Zuordnung über dem offenen Betrag wirft UEBER_OFFEN und bucht nichts", async () => {
    const f = await forderung(d, "2026-12-01", "100.00");
    const fremd = await forderung(a, "2026-12-01", "50.00");
    const e = { employeeId: d, firmaId: firmaK, betragCents: 20000, datum: "2026-12-05", geldortId: bar };
    await expect(svc.auszahlungBuchen(ws, { ...e, zuordnungen: [{ forderungId: f, betragCents: 15000 }] }, null)).rejects.toMatchObject({ code: "UEBER_OFFEN" });
    await expect(svc.auszahlungBuchen(ws, { ...e, betragCents: 5000, zuordnungen: [{ forderungId: f, betragCents: 6000 }] }, null)).rejects.toMatchObject({
      code: "SUMME_UEBER_BETRAG",
    });
    await expect(svc.auszahlungBuchen(ws, { ...e, zuordnungen: [{ forderungId: fremd, betragCents: 1000 }] }, null)).rejects.toMatchObject({
      code: "FORDERUNG_UNBEKANNT",
    });
    await expect(svc.auszahlungBuchen(ws, { ...e, geldortId: still }, null)).rejects.toMatchObject({ code: "GELDORT_INAKTIV" });
    await expect(svc.auszahlungBuchen(ws, { ...e, geldortId: fremdOrt }, null)).rejects.toMatchObject({ code: "GELDORT_UNBEKANNT" });
    for (const betragCents of [0, -100, 12.5, Number.NaN]) {
      await expect(svc.auszahlungBuchen(ws, { ...e, betragCents }, null)).rejects.toMatchObject({ code: "BETRAG_UNGUELTIG" });
    }
    expect(await zahlungen(d)).toHaveLength(0);
    expect(await sql`select id from ledger_zuordnungen where forderung_id = ${f}`).toHaveLength(0);

    // Teil zuordnen, Rest Vorschuss.
    const r = await svc.auszahlungBuchen(ws, { ...e, zuordnungen: [{ forderungId: f, betragCents: 4000 }] }, null);
    expect(r.vorschussCents).toBe(16000);
    expect(await zuordnungen(r.ledgerId)).toEqual([[f, 4000]]);
  });

  it("Altzeilen (quelle NULL) nehmen nicht teil: weder Forderung noch Zahlung; Korrektur und Storno zählen nicht", async () => {
    await forderung(o, "2025-03-01", "100.00", { quelle: null });
    await forderung(o, "2025-03-02", "20.00", { quelle: null, kind: "reimbursement" });
    const gegen = await forderung(o, "2026-12-02", "-70.00", { quelle: "korrektur" });
    await forderung(o, "2026-12-01", "70.00", { storniertVonId: gegen });
    await forderung(o, "2026-12-01", "40.00", { firma: firmaC });
    // Alte Zahlung ohne quelle und ohne Zuordnung.
    const altZahlung = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id)
      values (${altZahlung}, ${ws}, ${o}, '2025-03-05', 'payment', '500.00', ${firmaK})`;

    expect(await svc.offeneForderungen(ws, o, firmaK)).toEqual([]);
    expect(await svc.vorschussAnwenden(ws, o, firmaK)).toBe(0);
    expect(await sql`select id from ledger_zuordnungen where auszahlung_id = ${altZahlung}`).toHaveLength(0);

    // Neue Forderung nach dem Start: die alte Zahlung frisst sie nicht.
    const neu = await forderung(o, "2026-12-03", "90.00");
    expect((await svc.offeneForderungen(ws, o, firmaK)).map((f) => [f.id, f.offenCents])).toEqual([[neu, 9000]]);
    expect(await svc.vorschussAnwenden(ws, o, firmaK)).toBe(0);
    expect(await sql`select id from ledger_zuordnungen where auszahlung_id = ${altZahlung}`).toHaveLength(0);
  });

  it("alter Lohn (100 €) und neuer Lohn (80 €): nur die 80 € sind offen, eine 80-€-Auszahlung wird ihr ganz zugeordnet", async () => {
    await forderung(q, "2025-03-01", "100.00", { quelle: null });
    const neu = await forderung(q, "2026-12-01", "80.00");
    expect((await svc.offeneForderungen(ws, q, firmaK)).map((f) => [f.id, f.offenCents, f.quelle])).toEqual([[neu, 8000, "lohn"]]);
    const r = await svc.auszahlungBuchen(ws, { employeeId: q, firmaId: firmaK, betragCents: 8000, datum: "2026-12-05", geldortId: bar }, null);
    expect(r.vorschussCents).toBe(0);
    expect(await zuordnungen(r.ledgerId)).toEqual([[neu, 8000]]);
    expect(await svc.offeneForderungen(ws, q, firmaK)).toEqual([]);
  });

  it("Übertrag-Forderung (50 €) ist ein Altsaldo und wird als ältere Forderung zuerst zugeordnet", async () => {
    const alt = await forderung(u, "2026-11-30", "50.00", { quelle: "uebertrag" });
    // Gegenzeile des Übertrags (quelle korrektur) wird ignoriert.
    await forderung(u, "2026-11-30", "-50.00", { quelle: "korrektur" });
    const neu = await forderung(u, "2026-12-01", "80.00");
    const offen = await svc.offeneForderungen(ws, u, firmaK);
    expect(offen.map((f) => [f.id, f.offenCents, f.quelle])).toEqual([
      [alt, 5000, "uebertrag"],
      [neu, 8000, "lohn"],
    ]);
    expect(offen[0].text.startsWith("Altsaldo")).toBe(true);
    expect(offen[0].text).toBe("Altsaldo: Lohn 2026-11-30");
    const r = await svc.auszahlungBuchen(ws, { employeeId: u, firmaId: firmaK, betragCents: 6000, datum: "2026-12-05", geldortId: bar }, null);
    expect(r.vorschussCents).toBe(0);
    expect(await zuordnungen(r.ledgerId)).toEqual([
      [alt, 5000],
      [neu, 1000],
    ]);
    const liste = await svc.zuordnungenDerAuszahlung(ws, r.ledgerId);
    expect(liste[0].text.startsWith("Altsaldo")).toBe(true);
  });

  it("Übertrag-Zahlung (30 €) ist ein Vorschuss-Rest: vorschussAnwenden ordnet 30 € einer neuen 80-€-Forderung zu", async () => {
    const uz = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle)
      values (${uz}, ${ws}, ${w}, '2026-11-30', 'payment', '30.00', ${firmaK}, 'uebertrag')`;
    // Gegenzeile des Übertrags (quelle korrektur) bleibt außen vor.
    await forderung(w, "2026-11-30", "-30.00", { quelle: "korrektur", kind: "payment" });
    expect(await svc.vorschussAnwenden(ws, w, firmaK)).toBe(0);
    const neu = await forderung(w, "2026-12-01", "80.00");
    expect(await svc.vorschussAnwenden(ws, w, firmaK)).toBe(1);
    expect(await zuordnungen(uz)).toEqual([[neu, 3000]]);
    expect((await svc.offeneForderungen(ws, w, firmaK)).map((f) => [f.id, f.offenCents])).toEqual([[neu, 5000]]);
    expect(await svc.vorschussAnwenden(ws, w, firmaK)).toBe(0);
  });

  it("zwei Auszahlungen gleichzeitig ordnen denselben offenen Betrag nur einmal zu", async () => {
    const f = await forderung(p, "2026-12-01", "200.00");
    const e = { employeeId: p, firmaId: firmaK, betragCents: 20000, datum: "2026-12-05", geldortId: bar };
    const rs = await Promise.all([svc.auszahlungBuchen(ws, e, null), svc.auszahlungBuchen(ws, e, null)]);
    expect(rs.map((r) => r.vorschussCents).sort((x, y) => x - y)).toEqual([0, 20000]);
    const [summe] = await sql`select coalesce(sum(betrag_cents), 0)::int as s from ledger_zuordnungen where forderung_id = ${f}`;
    expect(summe.s).toBe(20000);
    expect((await zahlungen(p)).map((z) => z.quelle).sort()).toEqual(["auszahlung", "vorschuss"]);
  });

  // ─── Auszahlung stornieren ──────────────────────────────────────────────────

  const neuePerson = async (name: string) => {
    const id = randomUUID();
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${id}, ${ws}, ${name}, '20.00')`;
    return id;
  };
  /** Saldo der Person in Cent: earning/reimbursement plus, payment/in_kind minus (Vorzeichen wie gespeichert). */
  const saldo = async (employee: string) => {
    const [r] = await sql`select coalesce(sum(case when kind in ('earning', 'reimbursement') then amount else -amount end), 0)::text as s
      from employee_ledger where workspace_id = ${ws} and employee_id = ${employee}`;
    return Math.round(Number(r.s) * 100);
  };
  const bestandBar = async () => {
    const { geldortBestandCents } = await import("./geld-bewegungen");
    const { db } = await import("@/db");
    return geldortBestandCents(db, ws, bar);
  };
  const fehlerCode = (p: Promise<unknown>) => p.then(() => "kein Fehler", (e: { code?: string }) => e.code);

  it("Storno: Gegenzeile, Zuordnungen weg, Forderungen wieder offen, Geldort und Saldo wieder wie vorher", async () => {
    const s1 = await neuePerson("Selin");
    const f1 = await forderung(s1, "2026-12-01", "100.00");
    const f2 = await forderung(s1, "2026-12-02", "50.00");
    const vorherBar = await bestandBar();
    const vorherSaldo = await saldo(s1);
    const r = await svc.auszahlungBuchen(ws, { employeeId: s1, firmaId: firmaK, betragCents: 15000, datum: "2026-12-05", geldortId: bar, notiz: "Tippfehler" }, "u1");
    expect(await zuordnungen(r.ledgerId)).toHaveLength(2);
    expect(await bestandBar()).toBe(vorherBar! - 15000);
    expect(await svc.offeneForderungen(ws, s1, firmaK)).toEqual([]);

    expect(await fehlerCode(svc.auszahlungStornieren(fremdWs, r.ledgerId, "u1"))).toBe("NICHT_GEFUNDEN");
    expect(await svc.auszahlungStornieren(ws, r.ledgerId, "u1")).toEqual({ storniert: 1 });

    const alle = await sql`select id, kind, quelle, amount::text as amount, storniert_von_id, ersetzt_id, geldort_id, operating_company_id,
        date::text as date, sammel_id, description from employee_ledger where workspace_id = ${ws} and employee_id = ${s1} and kind = 'payment' order by created_at, id`;
    expect(alle).toHaveLength(2);
    const [orig, gegen] = alle;
    expect(orig).toMatchObject({ id: r.ledgerId, storniert_von_id: gegen.id, amount: "150.00" });
    expect(gegen).toMatchObject({
      kind: "payment",
      quelle: "korrektur",
      amount: "-150.00",
      ersetzt_id: r.ledgerId,
      storniert_von_id: null,
      geldort_id: bar,
      operating_company_id: firmaK,
      date: "2026-12-05",
      sammel_id: null,
      description: "Storno: Auszahlung",
    });
    expect(await zuordnungen(r.ledgerId)).toEqual([]);
    expect((await svc.offeneForderungen(ws, s1, firmaK)).map((f) => [f.id, f.offenCents])).toEqual([
      [f1, 10000],
      [f2, 5000],
    ]);
    expect(await bestandBar()).toBe(vorherBar);
    expect(await saldo(s1)).toBe(vorherSaldo);

    // Bewegungen: beide Zeilen, Auszahlung storniert, Gegenzeile in Gegenrichtung.
    const { ladeBewegungen } = await import("./geld-bewegungen");
    const liste = (await ladeBewegungen(ws, { geldortId: bar })).filter((b) => b.id === orig.id || b.id === gegen.id);
    expect(liste.map((b) => [b.id, b.art, b.betragCents, b.vonGeldortId, b.nachGeldortId, b.umkehr, b.storniert]).sort()).toEqual(
      [
        [orig.id, "auszahlung", 15000, bar, null, false, true],
        [gegen.id, "auszahlung", 15000, null, bar, true, false],
      ].sort()
    );

    // Zweites Storno, Gegenzeile, Forderung: abgelehnt, nichts gebucht.
    expect(await fehlerCode(svc.auszahlungStornieren(ws, r.ledgerId, "u1"))).toBe("SCHON_STORNIERT");
    expect(await fehlerCode(svc.auszahlungStornieren(ws, gegen.id, "u1"))).toBe("NICHT_STORNIERBAR");
    expect(await fehlerCode(svc.auszahlungStornieren(ws, f1, "u1"))).toBe("NICHT_STORNIERBAR");
    expect(await fehlerCode(svc.auszahlungStornieren(ws, randomUUID(), "u1"))).toBe("NICHT_GEFUNDEN");
    expect(await sql`select id from employee_ledger where workspace_id = ${ws} and employee_id = ${s1} and kind = 'payment'`).toHaveLength(2);
  });

  it("Übertrag- und Altzahlungen lassen sich hier nicht stornieren", async () => {
    const s2 = await neuePerson("Timo");
    const [uz, alt] = [randomUUID(), randomUUID()];
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle) values
      (${uz}, ${ws}, ${s2}, '2026-11-30', 'payment', '30.00', ${firmaK}, 'uebertrag'),
      (${alt}, ${ws}, ${s2}, '2025-03-05', 'payment', '30.00', ${firmaK}, null)`;
    expect(await fehlerCode(svc.auszahlungStornieren(ws, uz, "u1"))).toBe("NICHT_STORNIERBAR");
    expect(await fehlerCode(svc.auszahlungStornieren(ws, alt, "u1"))).toBe("NICHT_STORNIERBAR");
    const [n] = await sql`select count(*)::int as n from employee_ledger where employee_id = ${s2} and storniert_von_id is not null`;
    expect(n.n).toBe(0);
  });

  it("Sammelauszahlung als Gruppe stornieren; ohne gruppe nur die eine Zeile", async () => {
    const [g1, g2, g3] = [await neuePerson("Gina"), await neuePerson("Gero"), await neuePerson("Gabi")];
    const fg = await forderung(g1, "2026-12-01", "100.00");
    const vorherBar = await bestandBar();
    const sammel = await svc.sammelAuszahlungBuchen(
      ws,
      {
        empfaengerEmployeeId: g1,
        firmaId: firmaK,
        datum: "2026-12-06",
        geldortId: bar,
        teile: [
          { employeeId: g1, betragCents: 10000 },
          { employeeId: g2, betragCents: 5000 },
          { employeeId: g3, betragCents: 2500 },
        ],
      },
      "u1"
    );
    // Erst eine Zeile einzeln, dann der Rest als Gruppe.
    expect(await svc.auszahlungStornieren(ws, sammel.ledgerIds[2], "u1")).toEqual({ storniert: 1 });
    expect(await svc.auszahlungStornieren(ws, sammel.ledgerIds[2], "u1", { gruppe: true })).toEqual({ storniert: 2 });
    expect(await fehlerCode(svc.auszahlungStornieren(ws, sammel.ledgerIds[0], "u1", { gruppe: true }))).toBe("SCHON_STORNIERT");

    const zeilen = await sql`select employee_id, quelle, amount::text as amount, sammel_id, erhalten_ueber_employee_id, storniert_von_id
      from employee_ledger where workspace_id = ${ws} and sammel_id = ${sammel.sammelId} order by created_at, id`;
    expect(zeilen).toHaveLength(6);
    expect(zeilen.filter((z) => z.quelle === "korrektur").map((z) => z.amount).sort()).toEqual(["-100.00", "-25.00", "-50.00"]);
    expect(zeilen.filter((z) => z.quelle !== "korrektur").every((z) => z.storniert_von_id !== null)).toBe(true);
    expect(zeilen.find((z) => z.quelle === "korrektur" && z.employee_id === g2)?.erhalten_ueber_employee_id).toBe(g1);
    expect((await svc.offeneForderungen(ws, g1, firmaK)).map((f) => [f.id, f.offenCents])).toEqual([[fg, 10000]]);
    expect(await bestandBar()).toBe(vorherBar);
    for (const p of [g1, g2, g3]) expect(await saldo(p)).toBe(p === g1 ? 10000 : 0);
  });

  it("Vorschuss: storniert gibt die verrechnete Forderung frei; anderer Vorschuss wird neu verrechnet", async () => {
    // a) Stornierter Vorschuss, der schon automatisch verrechnet war: Forderung wieder offen.
    const vx = await neuePerson("Vroni");
    const v1 = await svc.auszahlungBuchen(ws, { employeeId: vx, firmaId: firmaK, betragCents: 6000, datum: "2026-12-01", geldortId: bar, zuordnungen: [] }, null);
    const w = await forderung(vx, "2026-12-03", "100.00");
    expect(await svc.vorschussAnwenden(ws, vx, firmaK)).toBe(1);
    expect(await zuordnungen(v1.ledgerId)).toEqual([[w, 6000]]);
    const p = await svc.auszahlungBuchen(ws, { employeeId: vx, firmaId: firmaK, betragCents: 4000, datum: "2026-12-04", geldortId: bar }, null);
    expect(await zuordnungen(p.ledgerId)).toEqual([[w, 4000]]);
    expect(await svc.auszahlungStornieren(ws, v1.ledgerId, null)).toEqual({ storniert: 1 });
    expect(await zuordnungen(v1.ledgerId)).toEqual([]);
    expect(await zuordnungen(p.ledgerId)).toEqual([[w, 4000]]);
    expect((await svc.offeneForderungen(ws, vx, firmaK)).map((f) => [f.id, f.offenCents])).toEqual([[w, 6000]]);

    // b) Auszahlung storniert, ein anderer Vorschussrest verrechnet die wieder offene Forderung.
    const rx = await neuePerson("Rolf");
    const w2 = await forderung(rx, "2026-12-01", "100.00");
    const p2 = await svc.auszahlungBuchen(ws, { employeeId: rx, firmaId: firmaK, betragCents: 10000, datum: "2026-12-02", geldortId: bar }, null);
    const v2 = await svc.auszahlungBuchen(ws, { employeeId: rx, firmaId: firmaK, betragCents: 3000, datum: "2026-12-03", geldortId: bar }, null);
    expect(v2.vorschussCents).toBe(3000);
    expect(await svc.auszahlungStornieren(ws, p2.ledgerId, null)).toEqual({ storniert: 1 });
    expect(await zuordnungen(v2.ledgerId)).toEqual([[w2, 3000]]);
    expect((await svc.offeneForderungen(ws, rx, firmaK)).map((f) => [f.id, f.offenCents])).toEqual([[w2, 7000]]);
    // Gegenzeilen zählen nie als Vorschuss oder Forderung.
    expect(await svc.vorschussAnwenden(ws, rx, firmaK)).toBe(0);
  });

  it("Storno und neue Auszahlung derselben Person gleichzeitig: nichts doppelt zugeordnet", { timeout: 60_000 }, async () => {
    for (let i = 0; i < 8; i++) {
      const px = await neuePerson(`Parallel ${i}`);
      const f = await forderung(px, "2026-12-01", "200.00");
      const p1 = await svc.auszahlungBuchen(ws, { employeeId: px, firmaId: firmaK, betragCents: 20000, datum: "2026-12-02", geldortId: bar }, null);
      const ergebnisse = await Promise.allSettled([
        svc.auszahlungStornieren(ws, p1.ledgerId, null),
        new Promise((r) => setTimeout(r, i % 3)).then(() =>
          svc.auszahlungBuchen(ws, { employeeId: px, firmaId: firmaK, betragCents: 20000, datum: "2026-12-03", geldortId: bar }, null)
        ),
      ]);
      expect(ergebnisse.flatMap((r) => (r.status === "rejected" ? [String(r.reason)] : []))).toEqual([]);
      const [summe] = await sql`select coalesce(sum(betrag_cents), 0)::int as s from ledger_zuordnungen where forderung_id = ${f}`;
      expect(summe.s).toBe(20000);
      expect(await zuordnungen(p1.ledgerId)).toEqual([]);
      const ueber = await sql`select l.id from employee_ledger l join ledger_zuordnungen z on z.auszahlung_id = l.id
        where l.workspace_id = ${ws} and l.employee_id = ${px} group by l.id, l.amount having sum(z.betrag_cents) > round(l.amount * 100)`;
      expect(ueber).toHaveLength(0);
    }
  });

  it("Mitarbeiterkonto zeigt die stornierte Auszahlung und die Gegenzeile", async () => {
    const kx = await neuePerson("Konto Klara");
    await forderung(kx, "2026-12-01", "80.00");
    const r = await svc.auszahlungBuchen(ws, { employeeId: kx, firmaId: firmaK, betragCents: 8000, datum: "2026-12-02", geldortId: bar }, null);
    await svc.auszahlungStornieren(ws, r.ledgerId, null);
    const { ladeKonto } = await import("./mitarbeiter-konto");
    const konto = await ladeKonto(ws, kx);
    const aus = konto!.zeilen.find((z) => z.id === r.ledgerId)!;
    const gegen = konto!.zeilen.find((z) => z.quelle === "korrektur")!;
    expect(aus).toMatchObject({ storniert: true, gegenzeile: false, betragCents: -8000 });
    expect(gegen).toMatchObject({ storniert: false, gegenzeile: true, text: "Storno", betragCents: 8000 });
    expect(konto!.gesamtCents).toBe(8000);
  });

  it("vor dem Start (nur Geldort einer Person): Auszahlung gesperrt; ab Bank-Geldort geht sie", async () => {
    const { LohnNichtEingerichtet } = await import("@/lib/geldorte");
    const w = randomUUID();
    const [obj, firma, person, ort] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await sql`insert into workspaces (id, name, slug) values (${w}, 'Vor dem Start', ${`t-${w}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values (${obj}, ${w}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into records (id, object_id) values (${firma}, ${obj})`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${person}, ${w}, 'Pit', '20.00')`;
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, employee_id) values (${ort}, ${w}, ${firma}, 'person', 'Bargeld bei Pit', ${person})`;
    const e = { employeeId: person, firmaId: firma, betragCents: 1000, datum: "2026-12-10", geldortId: ort };
    try {
      await expect(svc.auszahlungBuchen(w, e, null)).rejects.toBeInstanceOf(LohnNichtEingerichtet);
      await expect(svc.sammelAuszahlungBuchen(w, { empfaengerEmployeeId: person, firmaId: firma, datum: "2026-12-10", geldortId: ort, teile: [{ employeeId: person, betragCents: 1000 }] }, null)).rejects.toBeInstanceOf(LohnNichtEingerichtet);
      expect((await sql`select count(*)::int as n from employee_ledger where workspace_id = ${w}`)[0].n).toBe(0);
      await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name) values (${randomUUID()}, ${w}, ${firma}, 'bank', 'Bank')`;
      expect((await svc.auszahlungBuchen(w, e, null)).vorschussCents).toBe(1000);
    } finally {
      await sql`delete from employee_ledger where workspace_id = ${w}`;
      await sql`delete from geldorte where workspace_id = ${w}`;
      await sql`delete from workspaces where id = ${w}`;
    }
  });
});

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
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, aktiv) values
      (${bar}, ${ws}, ${firmaK}, 'bar', 'Barkasse', true),
      (${bankC}, ${ws}, ${firmaC}, 'bank', 'Bank Ceylan', true),
      (${still}, ${ws}, ${firmaK}, 'bank', 'Altes Konto', false),
      (${fremdOrt}, ${fremdWs}, ${firmaK}, 'bar', 'Fremde Kasse', true)`;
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
});

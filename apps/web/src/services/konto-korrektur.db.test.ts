import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * P3: Buchung im Mitarbeiterkonto stornieren oder korrigieren, vor allem der
 * Altsaldo aus dem Übertrag („Altsaldo bis 12.12.2026“). Gegen eine
 * Wegwerf-Datenbank, nur mit EINSATZ_TEST_DATABASE_URL.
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

describe.skipIf(!url)("Konto-Korrektur und Altsaldo auf Postgres", { timeout: 20_000 }, () => {
  let sql: postgres.Sql;
  let svc: typeof import("./konto-korrektur");
  let lohn: typeof import("./lohn");
  let auszahlung: typeof import("./auszahlung");
  let bewegungen: typeof import("./geld-bewegungen");
  let probe: typeof import("./probelauf");
  const ws = randomUUID();
  const ocObj = randomUUID();
  const firmaK = randomUUID();
  const bar = randomUUID();
  // Uwe: längst bezahlt, Altsaldo ganz weg. Wanda: Altsaldo teilweise, schon bezahlt. Paul: zu viel bekommen (Übertrag als Zahlung).
  const [uwe, wanda, paul, olga] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const ALTSALDO = "Altsaldo bis 12.12.2026";
  const GEGEN = "Übertrag Altsaldo (Gegenbuchung)";

  const zeile = async (
    employee: string,
    kind: string,
    betrag: string,
    quelle: string | null,
    beschreibung: string,
    datum = "2026-12-12"
  ) => {
    const id = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, description)
      values (${id}, ${ws}, ${employee}, ${datum}, ${kind}, ${betrag}, ${firmaK}, ${quelle}, ${beschreibung})`;
    return id;
  };
  /** Altzeile ohne Herkunft und Übertrag wie das Startskript: Gegenbuchung plus Übertragszeile. */
  const uebertrag = async (employee: string, kind: "earning" | "payment", betrag: string) => {
    await zeile(employee, kind, betrag, null, "Altbuchung", "2026-10-01");
    await zeile(employee, kind, `-${betrag}`, "korrektur", GEGEN);
    return zeile(employee, kind, betrag, "uebertrag", ALTSALDO);
  };
  const saldoCents = async (employee: string) => {
    const [r] = await sql`select coalesce(sum(case when kind in ('payment','in_kind') then -amount else amount end), 0)::text as s
      from employee_ledger where workspace_id = ${ws} and employee_id = ${employee}`;
    return Math.round(Number(r.s) * 100);
  };
  const kontoZeilen = async (employee: string) =>
    await sql`select id, kind, quelle, amount::text as amount, storniert_von_id, ersetzt_id, description, notes, geldort_id
      from employee_ledger where workspace_id = ${ws} and employee_id = ${employee} order by created_at, id`;

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Korrektur-Test', ${`t-${ws}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${ocObj})`;
    for (const [id, name] of [[uwe, "Uwe"], [wanda, "Wanda"], [paul, "Paul"], [olga, "Olga"]] as const) {
      await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${id}, ${ws}, ${name}, '20.00')`;
    }
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, start_datum, created_at) values
      (${bar}, ${ws}, ${firmaK}, 'bar', 'Barkasse Kottke', '2026-01-01', '2026-11-01T00:00:00Z')`;
    svc = await import("./konto-korrektur");
    lohn = await import("./lohn");
    auszahlung = await import("./auszahlung");
    bewegungen = await import("./geld-bewegungen");
    probe = await import("./probelauf");
  });

  afterAll(async () => {
    if (sql) {
      await sql`delete from ledger_zuordnungen where workspace_id = ${ws}`;
      await sql`delete from employee_ledger where workspace_id = ${ws}`;
      await sql`delete from geldorte where workspace_id = ${ws}`;
      await sql`delete from workspaces where id = ${ws}`;
      await sql.end({ timeout: 5 });
    }
    await h.client?.end({ timeout: 5 });
  });

  it("Altsaldo ganz weg (längst bezahlt): Gegenzeile ohne Geldort, Saldo 0, keine Bewegung", async () => {
    const u = await uebertrag(uwe, "earning", "300.00");
    expect(await saldoCents(uwe)).toBe(30000);

    // Vorschau schreibt nichts.
    const vorschau = await probe.inTransaktion(true, async (tx) => {
      const r = await svc.kontoBuchungKorrigieren(ws, u, { aktion: "stornieren" }, null, "war längst bezahlt", tx);
      return { r, zeilen: await probe.geschriebeneZeilen(tx, ws), offen: await auszahlung.offeneForderungen(ws, uwe, firmaK, tx) };
    });
    expect(vorschau.r).toEqual({ art: "altsaldo", neuId: null, storniert: 1 });
    expect(vorschau.offen).toEqual([]);
    expect(vorschau.zeilen.mitarbeiterkonto.map((z) => [z.neu, z.quelle, z.betragCents, z.ersetztId, z.geldortId])).toEqual([
      [false, "uebertrag", 30000, null, null],
      [true, "korrektur", -30000, u, null],
    ]);
    expect(await saldoCents(uwe)).toBe(30000);

    const r = await svc.kontoBuchungKorrigieren(ws, u, { aktion: "stornieren" }, null, "war längst bezahlt");
    expect(r.art).toBe("altsaldo");
    expect(await saldoCents(uwe)).toBe(0);
    const zeilen = await kontoZeilen(uwe);
    const gegen = zeilen.find((z) => z.ersetzt_id === u)!;
    expect(gegen).toMatchObject({ kind: "earning", quelle: "korrektur", amount: "-300.00", description: `Storno: ${ALTSALDO}`, notes: "war längst bezahlt", geldort_id: null });
    expect(zeilen.find((z) => z.id === u)?.storniert_von_id).toBe(gegen.id);
    expect(await auszahlung.offeneForderungen(ws, uwe, firmaK)).toEqual([]);
    expect(await bewegungen.ladeBewegungen(ws, { employeeId: uwe })).toEqual([]);

    // Zweites Storno: schon storniert.
    await expect(svc.kontoBuchungKorrigieren(ws, u, { aktion: "stornieren" }, null, null)).rejects.toMatchObject({ code: "SCHON_STORNIERT" });
  });

  it("Altsaldo teilweise: Ersatzzeile, Zuordnung wandert mit, Rest der Auszahlung wird Vorschuss, Bestand bleibt", async () => {
    const u = await uebertrag(wanda, "earning", "300.00");
    const a = await auszahlung.auszahlungBuchen(ws, { employeeId: wanda, firmaId: firmaK, betragCents: 10000, datum: "2026-12-13", geldortId: bar }, null);
    const bestandVorher = await bewegungen.geldortBestandCents((await import("@/db")).db, ws, bar);

    const r = await svc.kontoBuchungKorrigieren(ws, u, { aktion: "korrigieren", betragCents: 5000 }, null, "Teil war schon bezahlt");
    expect(r.art).toBe("altsaldo");
    const [ersatz] = await sql`select quelle, amount::text as amount, description, ersetzt_id from employee_ledger where id = ${r.neuId}`;
    expect(ersatz).toEqual({ quelle: "uebertrag", amount: "50.00", description: ALTSALDO, ersetzt_id: u });
    const zuo = await sql`select forderung_id, betrag_cents from ledger_zuordnungen where auszahlung_id = ${a.ledgerId}`;
    expect(zuo.map((z) => [z.forderung_id, z.betrag_cents])).toEqual([[r.neuId, 5000]]);
    // Saldo: Altsaldo 50 minus Auszahlung 100 = −50 (Vorschuss).
    expect(await saldoCents(wanda)).toBe(-5000);
    expect(await auszahlung.offeneForderungen(ws, wanda, firmaK)).toEqual([]);
    // Nur die echte Auszahlung ist eine Bewegung; die Korrektur bewegt kein Geld.
    expect((await bewegungen.ladeBewegungen(ws, { employeeId: wanda })).map((b) => [b.art, b.betragCents])).toEqual([["auszahlung", 10000]]);
    expect(await bewegungen.geldortBestandCents((await import("@/db")).db, ws, bar)).toBe(bestandVorher);
  });

  it("Altsaldo als Zahlung (zu viel bekommen) stornieren: Verrechnung mit neuem Lohn fällt weg, keine Bewegung", async () => {
    const u = await uebertrag(paul, "payment", "80.00");
    const lohnId = await zeile(paul, "earning", "100.00", "lohn", "Lohn Umzug X", "2026-12-14");
    expect(await auszahlung.vorschussAnwenden(ws, paul, firmaK)).toBe(1);
    expect((await auszahlung.offeneForderungen(ws, paul, firmaK)).map((f) => [f.id, f.offenCents])).toEqual([[lohnId, 2000]]);

    await svc.kontoBuchungKorrigieren(ws, u, { aktion: "stornieren" }, null, null);
    expect((await auszahlung.offeneForderungen(ws, paul, firmaK)).map((f) => [f.id, f.offenCents])).toEqual([[lohnId, 10000]]);
    expect(await saldoCents(paul)).toBe(10000);
    // Übertrag, Gegenbuchung und Storno sind keine Bewegung; nur die alte Zahlung selbst steht dort.
    expect((await bewegungen.ladeBewegungen(ws, { employeeId: paul })).map((b) => [b.datum, b.betragCents, b.umkehr, b.text])).toEqual([
      ["2026-10-01", 8000, false, "Altbuchung: Auszahlung an Paul (Geldort unbekannt)"],
    ]);
  });

  it("wählt den passenden Dienst und lehnt den Rest ab", async () => {
    const u = await uebertrag(olga, "earning", "40.00");
    const gegen = (await kontoZeilen(olga)).find((z) => z.quelle === "korrektur")!.id;
    // Die Lohnkorrektur selbst fasst den Altsaldo nicht an.
    await expect(lohn.lohnStornieren(ws, u, null)).rejects.toMatchObject({ code: "NICHT_KORRIGIERBAR" });
    await expect(svc.kontoBuchungKorrigieren(ws, gegen, { aktion: "stornieren" }, null, null)).rejects.toMatchObject({ code: "NICHT_KORRIGIERBAR" });
    await expect(svc.kontoBuchungKorrigieren(ws, u, { aktion: "korrigieren" }, null, null)).rejects.toMatchObject({ code: "EINGABE_FEHLT" });
    await expect(svc.kontoBuchungKorrigieren(ws, randomUUID(), { aktion: "stornieren" }, null, null)).rejects.toMatchObject({ code: "NICHT_GEFUNDEN" });
    await expect(svc.kontoBuchungKorrigieren(ws, u, { aktion: "korrigieren", betragCents: -1 }, null, null)).rejects.toMatchObject({ code: "BETRAG_UNGUELTIG" });

    // Lohn: Korrektur mit Rechenbasis; Spritgeld mit Betrag.
    const l = await zeile(olga, "earning", "90.00", "lohn", "Lohn Umzug Y");
    const k = await svc.kontoBuchungKorrigieren(ws, l, { aktion: "korrigieren", basis: { art: "pauschale", betragCents: 7000 } }, null, "falsch erfasst");
    expect(k.art).toBe("lohn");
    const [neu] = await sql`select amount::text as amount, quelle from employee_ledger where id = ${k.neuId}`;
    expect(neu).toEqual({ amount: "70.00", quelle: "lohn" });
    const s = await zeile(olga, "earning", "15.00", "spritgeld", "Spritgeld Umzug Y");
    const ks = await svc.kontoBuchungKorrigieren(ws, s, { aktion: "korrigieren", betragCents: 2000 }, null, null);
    expect(ks.art).toBe("spritgeld");

    // Auszahlung: nur Storno.
    const a = await auszahlung.auszahlungBuchen(ws, { employeeId: olga, firmaId: firmaK, betragCents: 3000, datum: "2026-12-15", geldortId: bar }, null);
    await expect(svc.kontoBuchungKorrigieren(ws, a.ledgerId, { aktion: "korrigieren", betragCents: 2000 }, null, null)).rejects.toMatchObject({ code: "NUR_STORNO" });
    expect(await svc.kontoBuchungKorrigieren(ws, a.ledgerId, { aktion: "stornieren" }, null, null)).toEqual({ art: "auszahlung", neuId: null, storniert: 1 });
  });

  it("Grenzen: Altsaldo nur verringern, 0 heißt stornieren; Spritgeld nur im Rahmen der Route", async () => {
    const u = await uebertrag(olga, "earning", "60.00");
    await expect(svc.kontoBuchungKorrigieren(ws, u, { aktion: "korrigieren", betragCents: 6001 }, null, null)).rejects.toMatchObject({ code: "NUR_VERRINGERN" });
    await expect(svc.kontoBuchungKorrigieren(ws, u, { aktion: "korrigieren", betragCents: 6000 }, null, null)).rejects.toMatchObject({ code: "NUR_VERRINGERN" });
    const r = await svc.kontoBuchungKorrigieren(ws, u, { aktion: "korrigieren", betragCents: 0 }, null, null);
    expect(r).toEqual({ art: "altsaldo", neuId: null, storniert: 1 });
    const s = await zeile(olga, "earning", "15.00", "spritgeld", "Spritgeld Umzug Z");
    await expect(svc.kontoBuchungKorrigieren(ws, s, { aktion: "korrigieren", betragCents: 2_000_000 }, null, null)).rejects.toMatchObject({ code: "AUSSER_RAHMEN" });
    const [spritgeld] = await sql`select storniert_von_id from employee_ledger where id = ${s}`;
    expect(spritgeld.storniert_von_id).toBeNull();
  });
});

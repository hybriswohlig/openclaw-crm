import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Bewegungen nach dem Start (Klicktest B1): Das Übertragspaar des
 * Startskripts (`uebertrag` plus Gegenbuchung `korrektur`) ist keine
 * Geldbewegung. Es erscheint weder als Auszahlung noch als Storno und zählt
 * nicht in „rein“ und „raus“; im Konto der Person bleibt der Altsaldo stehen.
 * Echte Auszahlungen, ihr Storno und Altzahlungen bleiben in der Liste.
 * Nur mit EINSATZ_TEST_DATABASE_URL (nie die Anwendungsdatenbank).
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

// Der gemeinsame Pool der App-Datenbank erst ganz am Ende schließen (zwei Blöcke nutzen ihn).
afterAll(async () => {
  await h.client?.end({ timeout: 5 });
});

describe.skipIf(!url)("Bewegungen mit Übertrag auf Postgres", { timeout: 20_000 }, () => {
  let sql: postgres.Sql;
  let bewegungen: typeof import("./geld-bewegungen");
  let auszahlung: typeof import("./auszahlung");
  let konto: typeof import("./mitarbeiter-konto");
  let logik: typeof import("@/components/neu/geld/geld-logik");
  let uebertrag: typeof import("@/lib/geld-uebertrag");

  const ws = randomUUID();
  const ocObj = randomUUID();
  const firmaK = randomUUID();
  const bar = randomUUID();
  const [ali, cem] = [randomUUID(), randomUUID()];
  const altzahlung = randomUUID();
  const STICHTAG = "2026-12-10";

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    bewegungen = await import("./geld-bewegungen");
    auszahlung = await import("./auszahlung");
    konto = await import("./mitarbeiter-konto");
    logik = await import("@/components/neu/geld/geld-logik");
    uebertrag = await import("@/lib/geld-uebertrag");

    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Bewegungen-Test', ${`t-${ws}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${ocObj})`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${ali}, ${ws}, 'Ali', '20.00'), (${cem}, ${ws}, 'Cem', '20.00')`;
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, aktiv, start_datum) values
      (${bar}, ${ws}, ${firmaK}, 'bar', 'Barkasse', true, '2026-01-01')`;

    // Vor dem Start: Cem bekam 50 € ohne Auftrag (Altzahlung, quelle leer, kein Geldort).
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, description)
      values (${altzahlung}, ${ws}, ${cem}, '2026-11-15', 'payment', '50.00', ${firmaK}, 'Abschlag')`;
    // Startskript: Cems Altsaldo −50 € wird als Vorschuss übertragen, genau die Zeilen aus `uebertragsZeilen`.
    for (const z of uebertrag.uebertragsZeilen({ saldoCents: -5000 }, STICHTAG)) {
      const betrag = (z.betragCents / 100).toFixed(2);
      await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, description)
        values (${randomUUID()}, ${ws}, ${cem}, ${STICHTAG}, ${z.kind}, ${betrag}, ${firmaK}, ${z.quelle}, ${z.beschreibung})`;
    }

    // Nach dem Start: 500 € Einlage in die Barkasse, Ali verdient 115 € und bekommt sie bar.
    await sql`insert into geld_umbuchungen (id, workspace_id, datum, betrag_cents, von_geldort_id, nach_geldort_id, art)
      values (${randomUUID()}, ${ws}, ${STICHTAG}, 50000, null, ${bar}, 'sonstiges')`;
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, description)
      values (${randomUUID()}, ${ws}, ${ali}, ${STICHTAG}, 'earning', '115.00', ${firmaK}, 'lohn', 'Lohn Weber')`;
    await auszahlung.auszahlungBuchen(ws, { employeeId: ali, firmaId: firmaK, betragCents: 11500, datum: STICHTAG, geldortId: bar }, null);
    // Ein Vorschuss von 30 €, der gleich wieder storniert wird: raus 30 und rein 30 bleiben sichtbar.
    const v = await auszahlung.auszahlungBuchen(ws, { employeeId: ali, firmaId: firmaK, betragCents: 3000, datum: STICHTAG, geldortId: bar }, null);
    await auszahlung.auszahlungStornieren(ws, v.ledgerId, null);
  });

  afterAll(async () => {
    if (sql) {
      await sql`delete from ledger_zuordnungen where workspace_id = ${ws}`;
      await sql`delete from employee_ledger where workspace_id = ${ws}`;
      await sql`delete from geld_umbuchungen where workspace_id = ${ws}`;
      await sql`delete from geldorte where workspace_id = ${ws}`;
      await sql`delete from workspaces where id = ${ws}`;
      await sql.end({ timeout: 5 });
    }
  });

  it("Übertrag und Gegenbuchung stehen nicht in den Bewegungen, Altzahlung als Altbuchung", async () => {
    const liste = await bewegungen.ladeBewegungen(ws, {});
    const cemZeilen = liste.filter((b) => b.employeeId === cem);
    expect(cemZeilen.map((b) => [b.id, b.datum, b.betragCents, b.umkehr, b.text])).toEqual([
      [altzahlung, "2026-11-15", 5000, false, "Altbuchung: Auszahlung an Cem (Geldort unbekannt)"],
    ]);
    // Kein „Storno“ ohne Storno: die einzige Umkehr ist die Gegenzeile des stornierten Vorschusses.
    const umkehr = liste.filter((b) => b.umkehr);
    expect(umkehr.map((b) => [b.employeeId, b.betragCents, b.nachGeldortId])).toEqual([[ali, 3000, bar]]);
    // Auch mit Filter auf die Person und die Art bleibt das Paar draußen.
    expect((await bewegungen.ladeBewegungen(ws, { employeeId: cem, art: "auszahlung" })).map((b) => b.id)).toEqual([altzahlung]);
  });

  it("rein und raus: Einlage 500 + Storno 30 rein, Auszahlung 115 + Vorschuss 30 + Altzahlung 50 raus", async () => {
    const liste = await bewegungen.ladeBewegungen(ws, {});
    expect(logik.summen(liste, null)).toEqual({ reinCents: 50000 + 3000, rausCents: 11500 + 3000 + 5000 });
    // Barkasse: 500 − 115 − 30 + 30 = 385; der Übertrag hat keinen Geldort und ändert nichts.
    const u = await bewegungen.ladeGeldUebersicht(ws);
    expect(u.orte.find((o) => o.id === bar)?.bestandCents).toBe(38500);
  });

  it("im Konto von Cem bleibt der Altsaldo mit Gegenbuchung stehen", async () => {
    const k = await konto.ladeKonto(ws, cem);
    expect(k).not.toBeNull();
    const zeilen = k!.zeilen.map((z) => [z.quelle, z.kind, z.betragCents]);
    expect(zeilen).toEqual(
      expect.arrayContaining([
        ["uebertrag", "payment", expect.any(Number)],
        ["korrektur", "payment", expect.any(Number)],
        [null, "payment", expect.any(Number)],
      ])
    );
    expect(k!.zeilen.find((z) => z.quelle === "uebertrag")?.text).toBe("Altsaldo");
    // Saldo: −50 alt, Übertrag und Gegenbuchung heben sich auf.
    expect(k!.gesamtCents).toBe(-5000);
  });
});

/**
 * Vor dem Start (Klicktest B3): Die Übersicht meldet `eingerichtet` falsch,
 * solange es nur Personen-Geldorte gibt, und eine Auszahlung scheitert am
 * Start, nicht am unbekannten Geldort.
 */
describe.skipIf(!url)("Vor dem Start auf Postgres", { timeout: 20_000 }, () => {
  let sql: postgres.Sql;
  const ws = randomUUID();
  const ocObj = randomUUID();
  const firmaK = randomUUID();
  const ali = randomUUID();

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Vor-Start-Test', ${`t-${ws}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${ocObj})`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${ali}, ${ws}, 'Ali', '20.00')`;
  });

  afterAll(async () => {
    if (!sql) return;
    await sql`delete from employee_ledger where workspace_id = ${ws}`;
    await sql`delete from geldorte where workspace_id = ${ws}`;
    await sql`delete from workspaces where id = ${ws}`;
    await sql.end({ timeout: 5 });
  });

  it("eingerichtet erst mit einem Geldort außer Art person; Auszahlung davor meldet den Start", async () => {
    const { ladeGeldUebersicht } = await import("./geld-bewegungen");
    const { auszahlungBuchen } = await import("./auszahlung");
    const { personGeldort } = await import("./geldorte");
    const { LohnNichtEingerichtet } = await import("@/lib/geldorte");

    expect((await ladeGeldUebersicht(ws)).eingerichtet).toBe(false);
    // Kassieren vor dem Start legt einen Personen-Geldort an; das startet nichts.
    const ortAli = await personGeldort(ws, firmaK, ali);
    expect((await ladeGeldUebersicht(ws)).eingerichtet).toBe(false);

    const eingabe = { employeeId: ali, firmaId: firmaK, betragCents: 5000, datum: "2026-12-10" };
    await expect(auszahlungBuchen(ws, { ...eingabe, geldortId: randomUUID() }, null)).rejects.toBeInstanceOf(LohnNichtEingerichtet);
    await expect(auszahlungBuchen(ws, { ...eingabe, geldortId: ortAli }, null)).rejects.toBeInstanceOf(LohnNichtEingerichtet);
    expect(await sql`select 1 from employee_ledger where workspace_id = ${ws}`).toHaveLength(0);

    // Ein stillgelegter echter Geldort reicht für den Start (wie `featureStart`).
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, aktiv, start_datum)
      values (${randomUUID()}, ${ws}, ${firmaK}, 'bar', 'Barkasse', false, '2026-12-01')`;
    expect((await ladeGeldUebersicht(ws)).eingerichtet).toBe(true);
  });
});

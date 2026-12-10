import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Auszahlung mit Zuordnung für die Seite Geld (`ladeAuszahlungGruppe`) gegen
 * eine Wegwerf-Datenbank mit Migration 0073. Nur mit EINSATZ_TEST_DATABASE_URL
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

describe.skipIf(!url)("Auszahlungsgruppe auf Postgres", { timeout: 20_000 }, () => {
  let sql: postgres.Sql;
  let svc: typeof import("./auszahlung");
  let gruppe: typeof import("./auszahlung-gruppe");
  const ws = randomUUID();
  const fremdWs = randomUUID();
  const ocObj = randomUUID();
  const firmaK = randomUUID();
  const bar = randomUUID();
  // a: einzeln, c1..c3: Sammel (c1 nimmt entgegen), o: Altzahlung, g: Gegenzeile, f: fremder Workspace.
  const [a, c1, c2, c3, o, g, f] = Array.from({ length: 7 }, () => randomUUID());

  const forderung = async (employee: string, datum: string, betrag: string) => {
    const id = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, description)
      values (${id}, ${ws}, ${employee}, ${datum}, 'earning', ${betrag}, ${firmaK}, 'lohn', ${`Lohn ${datum}`})`;
    return id;
  };
  const zeile = async (e: { workspace?: string; employee: string; kind?: string; betrag: string; quelle: string | null }) => {
    const id = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, quelle, geldort_id)
      values (${id}, ${e.workspace ?? ws}, ${e.employee}, '2026-11-20', ${e.kind ?? "payment"}, ${e.betrag}, ${firmaK}, ${e.quelle},
        ${e.workspace && e.workspace !== ws ? null : bar})`;
    return id;
  };

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Gruppe-Test', ${`t-${ws}`}), (${fremdWs}, 'Fremd', ${`t-${fremdWs}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${ocObj})`;
    const namen: [string, string, string][] = [
      [a, "Ali", ws],
      [c1, "Cem", ws],
      [c2, "Can", ws],
      [c3, "Cara", ws],
      [o, "Olaf", ws],
      [g, "Gert", ws],
      [f, "Fremd", fremdWs],
    ];
    for (const [id, name, w] of namen) await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${id}, ${w}, ${name}, '20.00')`;
    await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, aktiv) values (${bar}, ${ws}, ${firmaK}, 'bar', 'Barkasse', true)`;
    svc = await import("./auszahlung");
    gruppe = await import("./auszahlung-gruppe");
  });

  afterAll(async () => {
    if (sql) {
      await sql`delete from ledger_zuordnungen where workspace_id in (${ws}, ${fremdWs})`;
      await sql`delete from employee_ledger where workspace_id in (${ws}, ${fremdWs})`;
      await sql`delete from employees where workspace_id in (${ws}, ${fremdWs})`;
      await sql`delete from geldorte where workspace_id in (${ws}, ${fremdWs})`;
      await sql`delete from workspaces where id in (${ws}, ${fremdWs})`;
      await sql.end({ timeout: 5 });
    }
    await h.client?.end({ timeout: 5 });
  });

  it("einzelne Auszahlung 300 € auf 200 und 50: zwei Zuordnungen, Rest 50 Vorschuss", async () => {
    const f1 = await forderung(a, "2026-12-01", "200.00");
    const f2 = await forderung(a, "2026-12-02", "50.00");
    const r = await svc.auszahlungBuchen(ws, { employeeId: a, firmaId: firmaK, betragCents: 30000, datum: "2026-12-05", geldortId: bar }, null);

    expect(await gruppe.ladeAuszahlungGruppe(ws, r.ledgerId)).toEqual({
      sammelId: null,
      empfaenger: null,
      teile: [
        {
          ledgerId: r.ledgerId,
          employeeId: a,
          employeeName: "Ali",
          betragCents: 30000,
          vorschussCents: 5000,
          storniert: false,
          altbuchung: false,
          zuordnungen: [
            { forderungId: f1, betragCents: 20000, text: "Lohn 2026-12-01", dealId: null },
            { forderungId: f2, betragCents: 5000, text: "Lohn 2026-12-02", dealId: null },
          ],
        },
      ],
    });
  });

  it("Sammelauszahlung: drei Zeilen mit gleicher sammelId, Empfänger dabei, von jeder Zeile aus gleich", async () => {
    const f = await forderung(c1, "2026-12-01", "120.00");
    const r = await svc.sammelAuszahlungBuchen(
      ws,
      {
        empfaengerEmployeeId: c1,
        firmaId: firmaK,
        datum: "2026-12-06",
        geldortId: bar,
        teile: [
          { employeeId: c1, betragCents: 20000 },
          { employeeId: c2, betragCents: 15000 },
          { employeeId: c3, betragCents: 15000 },
        ],
      },
      null
    );
    const sortiert = (x: Awaited<ReturnType<typeof gruppe.ladeAuszahlungGruppe>>) =>
      x ? { ...x, teile: [...x.teile].sort((p, q) => p.employeeName!.localeCompare(q.employeeName!)) } : x;

    const erwartet = {
      sammelId: r.sammelId,
      empfaenger: { employeeId: c1, name: "Cem" },
      teile: [
        { employeeId: c2, employeeName: "Can", betragCents: 15000, vorschussCents: 15000, altbuchung: false, zuordnungen: [] },
        { employeeId: c3, employeeName: "Cara", betragCents: 15000, vorschussCents: 15000, altbuchung: false, zuordnungen: [] },
        {
          employeeId: c1,
          employeeName: "Cem",
          betragCents: 20000,
          vorschussCents: 8000,
          altbuchung: false,
          zuordnungen: [{ forderungId: f, betragCents: 12000, text: "Lohn 2026-12-01", dealId: null }],
        },
      ],
    };
    for (const id of r.ledgerIds) {
      const x = sortiert(await gruppe.ladeAuszahlungGruppe(ws, id));
      expect(x).toMatchObject(erwartet);
      expect(new Set(x!.teile.map((t) => t.ledgerId))).toEqual(new Set(r.ledgerIds));
    }
  });

  it("Altzahlung ohne quelle: altbuchung, kein Vorschuss, keine Zuordnung", async () => {
    const id = await zeile({ employee: o, betrag: "80.00", quelle: null });
    expect(await gruppe.ladeAuszahlungGruppe(ws, id)).toEqual({
      sammelId: null,
      empfaenger: null,
      teile: [{ ledgerId: id, employeeId: o, employeeName: "Olaf", betragCents: 8000, vorschussCents: 0, storniert: false, altbuchung: true, zuordnungen: [] }],
    });
  });

  it("Übertrag-Zahlung nimmt an der Verrechnung teil: keine Altbuchung, Rest ist Vorschuss", async () => {
    const id = await zeile({ employee: o, betrag: "40.00", quelle: "uebertrag" });
    const x = await gruppe.ladeAuszahlungGruppe(ws, id);
    expect(x?.teile[0]).toMatchObject({ altbuchung: false, vorschussCents: 4000 });
  });

  it("Zeile eines anderen Workspace: null, auch die eigene id aus fremder Sicht", async () => {
    const fremd = await zeile({ workspace: fremdWs, employee: f, betrag: "50.00", quelle: "auszahlung" });
    expect(await gruppe.ladeAuszahlungGruppe(ws, fremd)).toBeNull();
    const eigen = await zeile({ employee: o, betrag: "10.00", quelle: "auszahlung" });
    expect(await gruppe.ladeAuszahlungGruppe(fremdWs, eigen)).toBeNull();
  });

  it("Gegenzeile, Forderung oder unbekannte id: null", async () => {
    const gegen = await zeile({ employee: g, betrag: "-30.00", quelle: "korrektur" });
    expect(await gruppe.ladeAuszahlungGruppe(ws, gegen)).toBeNull();
    const negativOhneQuelle = await zeile({ employee: g, betrag: "-30.00", quelle: null });
    expect(await gruppe.ladeAuszahlungGruppe(ws, negativOhneQuelle)).toBeNull();
    const lohn = await forderung(g, "2026-12-01", "100.00");
    expect(await gruppe.ladeAuszahlungGruppe(ws, lohn)).toBeNull();
    expect(await gruppe.ladeAuszahlungGruppe(ws, randomUUID())).toBeNull();
  });

  it("stornierte Auszahlung: storniert, kein Vorschuss, keine Zuordnung; Sammel ohne Gegenzeilen als Teile", async () => {
    const [s1, s2] = [randomUUID(), randomUUID()];
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${s1}, ${ws}, 'Sven', '20.00'), (${s2}, ${ws}, 'Sara', '20.00')`;
    await forderung(s1, "2026-12-01", "100.00");
    const r = await svc.auszahlungBuchen(ws, { employeeId: s1, firmaId: firmaK, betragCents: 15000, datum: "2026-12-05", geldortId: bar }, null);
    expect(await svc.auszahlungStornieren(ws, r.ledgerId, null)).toEqual({ storniert: 1 });
    expect(await gruppe.ladeAuszahlungGruppe(ws, r.ledgerId)).toEqual({
      sammelId: null,
      empfaenger: null,
      teile: [{ ledgerId: r.ledgerId, employeeId: s1, employeeName: "Sven", betragCents: 15000, vorschussCents: 0, storniert: true, altbuchung: false, zuordnungen: [] }],
    });

    const sammel = await svc.sammelAuszahlungBuchen(
      ws,
      { empfaengerEmployeeId: s1, firmaId: firmaK, datum: "2026-12-06", geldortId: bar, teile: [{ employeeId: s1, betragCents: 1000 }, { employeeId: s2, betragCents: 2000 }] },
      null
    );
    expect(await svc.auszahlungStornieren(ws, sammel.ledgerIds[1], null, { gruppe: true })).toEqual({ storniert: 2 });
    const x = await gruppe.ladeAuszahlungGruppe(ws, sammel.ledgerIds[0]);
    expect(x?.teile.map((t) => [t.ledgerId, t.betragCents, t.storniert, t.vorschussCents]).sort()).toEqual(
      [
        [sammel.ledgerIds[0], 1000, true, 0],
        [sammel.ledgerIds[1], 2000, true, 0],
      ].sort()
    );
  });
});

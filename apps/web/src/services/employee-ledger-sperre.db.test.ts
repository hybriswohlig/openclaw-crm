import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Freies Ändern und Löschen im Mitarbeiterkonto: Zeilen der Lohnabrechnung
 * (`quelle` gesetzt oder mit Zuordnung) bleiben gesperrt, Altzeilen gehen wie
 * bisher. Nur mit EINSATZ_TEST_DATABASE_URL (nie die Anwendungsdatenbank).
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
vi.mock("./wartet", () => ({ aktualisiereWartet: async () => {}, aktualisiereWartetNachBesuch: async () => {}, setzeStufeBetreten: async () => {} }));
vi.mock("./activity-events", () => ({ emitEvent: async () => {} }));

describe.skipIf(!url)("Mitarbeiterkonto frei ändern auf Postgres", { timeout: 20_000 }, () => {
  let sql: postgres.Sql;
  let fin: typeof import("./financial");
  const ws = randomUUID();
  const fremdWs = randomUUID();
  const ali = randomUUID();
  const [lohn, auszahlung, altZugeordnet, altFrei, altLoeschen] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];

  const lesen = async (id: string) =>
    (await sql`select amount::text as amount, kind, description from employee_ledger where id = ${id}`)[0] as
      | { amount: string; kind: string; description: string | null }
      | undefined;

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Sperre-Test', ${`t-${ws}`}), (${fremdWs}, 'Fremd', ${`t-${fremdWs}`})`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${ali}, ${ws}, 'Ali', '20.00')`;
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, quelle, description) values
      (${lohn}, ${ws}, ${ali}, '2026-12-01', 'earning', '100.00', 'lohn', 'Lohn'),
      (${auszahlung}, ${ws}, ${ali}, '2026-12-02', 'payment', '50.00', 'auszahlung', 'Auszahlung'),
      (${altZugeordnet}, ${ws}, ${ali}, '2026-11-01', 'earning', '30.00', null, 'Alt mit Zuordnung'),
      (${altFrei}, ${ws}, ${ali}, '2026-11-02', 'earning', '40.00', null, 'Alt'),
      (${altLoeschen}, ${ws}, ${ali}, '2026-11-03', 'payment', '10.00', null, 'Alt weg')`;
    // Altzeilen nehmen sonst nicht an der Zuordnung teil; hier künstlich, um die Regel zu prüfen.
    await sql`insert into ledger_zuordnungen (id, workspace_id, auszahlung_id, forderung_id, betrag_cents) values
      (${randomUUID()}, ${ws}, ${auszahlung}, ${altZugeordnet}, 3000)`;
    fin = await import("./financial");
  });

  afterAll(async () => {
    if (sql) {
      await sql`delete from ledger_zuordnungen where workspace_id in (${ws}, ${fremdWs})`;
      await sql`delete from employee_ledger where workspace_id in (${ws}, ${fremdWs})`;
      await sql`delete from workspaces where id in (${ws}, ${fremdWs})`;
      await sql.end({ timeout: 5 });
    }
    await h.client?.end({ timeout: 5 });
  });

  it("updateEmployeeLedgerEntry: Zeilen der Lohnabrechnung gesperrt, Altzeile wie bisher", async () => {
    for (const id of [lohn, auszahlung, altZugeordnet]) {
      const vorher = await lesen(id);
      await expect(fin.updateEmployeeLedgerEntry(id, ws, { amount: "999.00", kind: "payment" })).rejects.toBeInstanceOf(fin.LedgerGesperrt);
      await expect(fin.updateEmployeeLedgerEntry(id, ws, { notes: "nur Notiz" })).rejects.toThrow(fin.LEDGER_GESPERRT_TEXT);
      expect(await lesen(id)).toEqual(vorher);
    }

    const row = await fin.updateEmployeeLedgerEntry(altFrei, ws, { amount: "45.00", description: "Alt geändert" });
    expect(row).toMatchObject({ id: altFrei, amount: "45.00", description: "Alt geändert" });
    expect(await lesen(altFrei)).toEqual({ amount: "45.00", kind: "earning", description: "Alt geändert" });

    // Fremder Workspace oder unbekannte Zeile: nicht gefunden, nicht gesperrt.
    expect(await fin.updateEmployeeLedgerEntry(lohn, fremdWs, { amount: "1.00" })).toBeNull();
    expect(await fin.updateEmployeeLedgerEntry(randomUUID(), ws, { amount: "1.00" })).toBeNull();
  });

  it("deleteEmployeeLedgerEntry: Zeilen der Lohnabrechnung gesperrt, Altzeile wie bisher", async () => {
    for (const id of [lohn, auszahlung, altZugeordnet]) {
      await expect(fin.deleteEmployeeLedgerEntry(id, ws)).rejects.toBeInstanceOf(fin.LedgerGesperrt);
      expect(await lesen(id)).toBeDefined();
    }
    const [zuo] = await sql`select count(*)::int as n from ledger_zuordnungen where workspace_id = ${ws}`;
    expect(zuo.n).toBe(1);

    expect(await fin.deleteEmployeeLedgerEntry(altLoeschen, fremdWs)).toBeNull();
    expect(await fin.deleteEmployeeLedgerEntry(altLoeschen, ws)).toEqual({ id: altLoeschen });
    expect(await lesen(altLoeschen)).toBeUndefined();
    expect(await fin.deleteEmployeeLedgerEntry(altLoeschen, ws)).toBeNull();
  });

  it("Altzeile als Auszahlung einer Zuordnung (quelle NULL): Ändern und Löschen gesperrt", async () => {
    const altAuszahlung = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, quelle, description) values
      (${altAuszahlung}, ${ws}, ${ali}, '2026-11-05', 'payment', '20.00', null, 'Alt ausgezahlt')`;
    await sql`insert into ledger_zuordnungen (id, workspace_id, auszahlung_id, forderung_id, betrag_cents) values
      (${randomUUID()}, ${ws}, ${altAuszahlung}, ${lohn}, 2000)`;
    const vorher = await lesen(altAuszahlung);
    // Nur die Zuordnung sperrt: quelle ist NULL.
    await expect(fin.updateEmployeeLedgerEntry(altAuszahlung, ws, { amount: "1.00" })).rejects.toBeInstanceOf(fin.LedgerGesperrt);
    await expect(fin.deleteEmployeeLedgerEntry(altAuszahlung, ws)).rejects.toBeInstanceOf(fin.LedgerGesperrt);
    expect(await lesen(altAuszahlung)).toEqual(vorher);
  });

  it("Altzeile einer Person mit Übertrag (Altsaldo): Ändern und Löschen gesperrt, ohne Übertrag frei", async () => {
    const [bea, cem] = [randomUUID(), randomUUID()];
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${bea}, ${ws}, 'Bea', '20.00'), (${cem}, ${ws}, 'Cem', '20.00')`;
    const [beaAlt, beaAlt2, cemAlt] = [randomUUID(), randomUUID(), randomUUID()];
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, quelle, description) values
      (${beaAlt}, ${ws}, ${bea}, '2026-10-01', 'earning', '180.00', null, 'Alt Bea'),
      (${beaAlt2}, ${ws}, ${bea}, '2026-10-02', 'in_kind', '20.00', null, 'Alt Bea Sachbezug'),
      (${randomUUID()}, ${ws}, ${bea}, '2026-12-01', 'earning', '160.00', 'uebertrag', 'Altsaldo bis 01.12.2026'),
      (${randomUUID()}, ${ws}, ${bea}, '2026-12-01', 'earning', '-160.00', 'korrektur', 'Übertrag Altsaldo (Gegenbuchung)'),
      (${cemAlt}, ${ws}, ${cem}, '2026-10-01', 'earning', '50.00', null, 'Alt Cem')`;

    for (const id of [beaAlt, beaAlt2]) {
      const vorher = await lesen(id);
      const fehler = await fin.updateEmployeeLedgerEntry(id, ws, { amount: "1.00" }).catch((e: unknown) => e);
      expect(fehler).toBeInstanceOf(fin.LedgerGesperrt);
      expect((fehler as Error).message).toBe("Diese Buchung steckt schon im Altsaldo. Bitte Claude Bescheid sagen, wenn sie falsch ist.");
      await expect(fin.deleteEmployeeLedgerEntry(id, ws)).rejects.toThrow(fin.LEDGER_IM_ALTSALDO_TEXT);
      expect(await lesen(id)).toEqual(vorher);
    }
    // Ohne Übertrag (Cem): wie bisher frei.
    expect(await fin.updateEmployeeLedgerEntry(cemAlt, ws, { amount: "55.00" })).toMatchObject({ amount: "55.00" });
  });

  it("alte Erfassung: nur Geldort einer Person startet nichts; nach dem Start Lohn und Auszahlung abgelehnt, Erstattung und Sachbezug erlaubt", async () => {
    const neu = randomUUID();
    const dana = randomUUID();
    await sql`insert into workspaces (id, name, slug) values (${neu}, 'Start-Test', ${`t-${neu}`})`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${dana}, ${neu}, 'Dana', '20.00')`;
    const firma = randomUUID();
    const obj = randomUUID();
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values (${obj}, ${neu}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into records (id, object_id) values (${firma}, ${obj})`;
    const eingabe = (kind: "earning" | "payment" | "reimbursement" | "in_kind") => ({
      employeeId: dana,
      date: "2026-12-10",
      kind,
      amount: "10.00",
      operatingCompanyId: firma,
    });
    try {
      // Vor dem Start (kein Geldort): alles wie bisher.
      expect(await fin.createEmployeeLedgerEntry(neu, eingabe("earning"))).toMatchObject({ kind: "earning", quelle: null });
      expect(await fin.createEmployeeLedgerEntry(neu, eingabe("payment"))).toMatchObject({ kind: "payment" });

      // Nur der automatisch angelegte Geldort der Person: noch kein Start, alte Erfassung geht weiter.
      await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name, employee_id) values
        (${randomUUID()}, ${neu}, ${firma}, 'person', 'Bargeld bei Dana', ${dana})`;
      expect(await fin.createEmployeeLedgerEntry(neu, eingabe("earning"))).toMatchObject({ kind: "earning", quelle: null });

      await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name) values (${randomUUID()}, ${neu}, ${firma}, 'bar', 'Barkasse')`;
      const anzahl = async () => (await sql`select count(*)::int as n from employee_ledger where workspace_id = ${neu}`)[0].n as number;
      const vorher = await anzahl();
      for (const kind of ["earning", "payment"] as const) {
        const fehler = await fin.createEmployeeLedgerEntry(neu, eingabe(kind)).catch((e: unknown) => e);
        expect(fehler).toBeInstanceOf(fin.AlteLohnerfassungGesperrt);
        expect((fehler as Error).message).toBe("Lohn und Auszahlungen buchst du jetzt in der neuen Oberfläche (Auftrag › Kosten und Geld).");
      }
      expect(await anzahl()).toBe(vorher);
      expect(await fin.createEmployeeLedgerEntry(neu, eingabe("reimbursement"))).toMatchObject({ kind: "reimbursement" });
      expect(await fin.createEmployeeLedgerEntry(neu, eingabe("in_kind"))).toMatchObject({ kind: "in_kind" });
    } finally {
      await sql`delete from employee_ledger where workspace_id = ${neu}`;
      await sql`delete from geldorte where workspace_id = ${neu}`;
      await sql`delete from workspaces where id = ${neu}`;
    }
  });

  it("alte Zeilen nach dem Start: Lohn und Auszahlung weder ändern noch löschen, keine Art wird zu Lohn; Erstattung bleibt änderbar", async () => {
    const w = randomUUID();
    const ben = randomUUID();
    const obj = randomUUID();
    const firma = randomUUID();
    await sql`insert into workspaces (id, name, slug) values (${w}, 'Nach-Start-Test', ${`t-${w}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values (${obj}, ${w}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into records (id, object_id) values (${firma}, ${obj})`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${ben}, ${w}, 'Ben', '20.00')`;
    const [erst, sach, lohnAlt, zahlAlt, vorher] = [randomUUID(), randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, quelle, description, operating_company_id) values
      (${erst}, ${w}, ${ben}, '2026-12-01', 'reimbursement', '120.00', null, 'Sprit', ${firma}),
      (${sach}, ${w}, ${ben}, '2026-11-01', 'in_kind', '30.00', null, 'Handy', ${firma}),
      (${lohnAlt}, ${w}, ${ben}, '2026-11-02', 'earning', '180.00', null, 'Lohn alt', ${firma}),
      (${zahlAlt}, ${w}, ${ben}, '2026-11-03', 'payment', '100.00', null, 'Auszahlung alt', ${firma}),
      (${vorher}, ${w}, ${ben}, '2026-11-04', 'reimbursement', '10.00', null, 'Vor dem Start', ${firma})`;
    try {
      // Vor dem Start (kein Geldort): wie bisher, auch der Wechsel zu Lohn.
      expect(await fin.updateEmployeeLedgerEntry(vorher, w, { kind: "earning" })).toMatchObject({ kind: "earning" });

      await sql`insert into geldorte (id, workspace_id, operating_company_id, art, name) values (${randomUUID()}, ${w}, ${firma}, 'bank', 'Bank')`;
      const abgelehnt = async (p: Promise<unknown>, text: string) => {
        const e = await p.catch((x: unknown) => x);
        expect(e).toBeInstanceOf(fin.LedgerGesperrt);
        expect((e as Error).message).toBe(text);
      };
      // Erstattung zu Lohn, Sachbezug zu Auszahlung: abgelehnt.
      await abgelehnt(fin.updateEmployeeLedgerEntry(erst, w, { kind: "earning" }), fin.ALTE_LOHNERFASSUNG_TEXT);
      await abgelehnt(fin.updateEmployeeLedgerEntry(sach, w, { kind: "payment" }), fin.ALTE_LOHNERFASSUNG_TEXT);
      // Alter Lohn ändern, alte Auszahlung löschen: abgelehnt.
      await abgelehnt(
        fin.updateEmployeeLedgerEntry(lohnAlt, w, { amount: "200.00" }),
        "Alte Lohn- und Auszahlungsbuchungen lassen sich nicht mehr ändern oder löschen. Bitte Claude Bescheid sagen, wenn eine falsch ist.",
      );
      await abgelehnt(fin.updateEmployeeLedgerEntry(lohnAlt, w, { kind: "reimbursement" }), fin.ALTE_LOHNZEILE_TEXT);
      await abgelehnt(fin.updateEmployeeLedgerEntry(zahlAlt, w, { notes: "nur Notiz" }), fin.ALTE_LOHNZEILE_TEXT);
      await abgelehnt(fin.deleteEmployeeLedgerEntry(zahlAlt, w), "Alte Lohn- und Auszahlungsbuchungen lassen sich nicht mehr ändern oder löschen. Bitte Claude Bescheid sagen, wenn eine falsch ist.");
      await abgelehnt(fin.deleteEmployeeLedgerEntry(lohnAlt, w), fin.ALTE_LOHNZEILE_TEXT);
      const stand = await sql`select id, kind::text, amount::text from employee_ledger where workspace_id = ${w} and id in (${erst}, ${sach}, ${lohnAlt}, ${zahlAlt}) order by date`;
      expect(stand.map((r) => [r.kind, r.amount])).toEqual([
        ["in_kind", "30.00"],
        ["earning", "180.00"],
        ["payment", "100.00"],
        ["reimbursement", "120.00"],
      ]);
      // Erstattung ohne Übertrag: Betrag, Datum, Text änderbar; Sachbezug löschbar.
      expect(await fin.updateEmployeeLedgerEntry(erst, w, { amount: "125.00", date: "2026-12-02", description: "Sprit Fahrt 2", kind: "reimbursement" })).toMatchObject({
        amount: "125.00",
        kind: "reimbursement",
      });
      expect(await fin.deleteEmployeeLedgerEntry(sach, w)).toEqual({ id: sach });
    } finally {
      await sql`delete from employee_ledger where workspace_id = ${w}`;
      await sql`delete from geldorte where workspace_id = ${w}`;
      await sql`delete from workspaces where id = ${w}`;
    }
  });
});

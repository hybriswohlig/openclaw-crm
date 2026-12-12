import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Personalkosten je Auftrag (Entwurf 4.6) gegen eine Wegwerf-Datenbank: eine
 * Regel für `getProfitSummary` und die Firmenstatistik. Nur mit
 * EINSATZ_TEST_DATABASE_URL (nie die Anwendungsdatenbank).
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

describe.skipIf(!url)("Personalkosten auf Postgres", { timeout: 20_000 }, () => {
  let sql: postgres.Sql;
  const ws = randomUUID();
  const fremdWs = randomUUID();
  const [ocObj, dealObj, aFirma] = [randomUUID(), randomUUID(), randomUUID()];
  const firmaK = randomUUID();
  const [deal1, deal2, dealLeer, dealFremd] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [ali, bea, fremdPerson] = [randomUUID(), randomUUID(), randomUUID()];
  let uebertragId = "";
  // Heute, damit alles im Zeitraum der Statistik liegt.
  const heute = new Date().toISOString().slice(0, 10);

  const zeile = (z: {
    employee: string;
    kind: string;
    amount: string;
    deal?: string | null;
    quelle?: string | null;
    expenseId?: string | null;
    storniertVon?: string | null;
    workspace?: string;
  }) => ({
    id: randomUUID(),
    workspace_id: z.workspace ?? ws,
    employee_id: z.employee,
    date: heute,
    kind: z.kind,
    amount: z.amount,
    operating_company_id: firmaK,
    deal_record_id: z.deal ?? null,
    quelle: z.quelle ?? null,
    expense_id: z.expenseId ?? null,
    storniert_von_id: z.storniertVon ?? null,
  });

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Kosten-Test', ${`t-${ws}`}), (${fremdWs}, 'Fremd', ${`t-${fremdWs}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen'), (${dealObj}, ${ws}, 'deals', 'Deal', 'Deals')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values (${aFirma}, ${dealObj}, 'operating_company', 'Firma', 'record_reference')`;
    await sql`insert into records (id, object_id) values (${firmaK}, ${ocObj}), (${deal1}, ${dealObj}), (${deal2}, ${dealObj}), (${dealLeer}, ${dealObj}), (${dealFremd}, ${dealObj})`;
    await sql`insert into record_values (id, record_id, attribute_id, referenced_record_id) values
      (${randomUUID()}, ${deal1}, ${aFirma}, ${firmaK}), (${randomUUID()}, ${deal2}, ${aFirma}, ${firmaK})`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values
      (${ali}, ${ws}, 'Ali', '20.00'), (${bea}, ${ws}, 'Bea', '20.00'), (${fremdPerson}, ${fremdWs}, 'Fremd', '20.00')`;

    // Auftrag 1 (Brief): Lohn 100, stornierter Lohn 80 mit Gegenzeile −80, Auslage 45 mit Ausgabe,
    // Alt-Erstattung 20 ohne Ausgabe, Auszahlung 100.
    const ausgabe = randomUUID();
    await sql`insert into expenses (id, workspace_id, date, amount, category, deal_record_id, operating_company_id) values
      (${ausgabe}, ${ws}, ${heute}, '45.00', 'other', ${deal1}, ${firmaK})`;
    const gegen = zeile({ employee: ali, kind: "earning", amount: "-80.00", deal: deal1, quelle: "korrektur" });
    const ueb = zeile({ employee: ali, kind: "earning", amount: "120.00", quelle: "uebertrag" });
    uebertragId = ueb.id;
    const zeilen = [
      zeile({ employee: ali, kind: "earning", amount: "100.00", deal: deal1, quelle: "lohn" }),
      zeile({ employee: ali, kind: "earning", amount: "80.00", deal: deal1, quelle: "lohn", storniertVon: gegen.id }),
      gegen,
      zeile({ employee: bea, kind: "reimbursement", amount: "45.00", deal: deal1, quelle: "auslage", expenseId: ausgabe }),
      zeile({ employee: bea, kind: "reimbursement", amount: "20.00", deal: deal1 }),
      zeile({ employee: ali, kind: "payment", amount: "100.00", deal: deal1, quelle: "auszahlung" }),
      // Auftrag 2: Sachbezug zählt nicht (keine Kosten, P1b), Auszahlung nicht.
      zeile({ employee: bea, kind: "in_kind", amount: "30.00", deal: deal2 }),
      zeile({ employee: bea, kind: "earning", amount: "50.00", deal: deal2 }),
      zeile({ employee: bea, kind: "payment", amount: "80.00", deal: deal2 }),
      // Übertrag beim Livegang: Altsaldo als Forderung samt Gegenzeile, ohne Auftrag.
      ueb,
      zeile({ employee: ali, kind: "earning", amount: "-120.00", quelle: "korrektur" }),
      // Anderer Workspace: zählt nur dort.
      zeile({ employee: fremdPerson, kind: "earning", amount: "999.00", deal: dealFremd, workspace: fremdWs }),
    ];
    await sql`insert into employee_ledger ${sql(zeilen)}`;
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

  it("Personalkosten je Auftrag: Storno hebt sich auf, Auslage mit Ausgabe zählt nur über die Ausgabe", async () => {
    const { personalkostenJeAuftrag } = await import("./auftragskosten");
    const kosten = await personalkostenJeAuftrag(ws, [deal1, deal2, dealLeer]);
    expect(kosten).toEqual(
      new Map([
        [deal1, 12000],
        [deal2, 5000],
        [dealLeer, 0],
      ])
    );
    expect(await personalkostenJeAuftrag(ws, [dealFremd])).toEqual(new Map([[dealFremd, 0]]));
    expect(await personalkostenJeAuftrag(fremdWs, [dealFremd, deal1])).toEqual(
      new Map([
        [dealFremd, 99900],
        [deal1, 0],
      ])
    );
    expect(await personalkostenJeAuftrag(ws, [])).toEqual(new Map());
  });

  it("getProfitSummary rechnet mit derselben Regel", async () => {
    const { getProfitSummary } = await import("./financial");
    const s = await getProfitSummary(deal1);
    expect(s.costs.employees.total).toBe(120);
    expect([...s.costs.employees.byPerson].sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: "Ali", total: 100 },
      { name: "Bea", total: 20 },
    ]);
    expect(s.costs.expenses.total).toBe(45);
    const s2 = await getProfitSummary(deal2);
    expect(s2.costs.employees.total).toBe(50);
  });

  it("Statistik: Übertrag mit Gegenzeile bringt keine Kosten, Auslage mit Ausgabe nur einmal", async () => {
    const { getCompanyComparison } = await import("./statistics");
    const zeilen = await getCompanyComparison(ws, "30d");
    const k = zeilen.find((z) => z.companyId === firmaK);
    // Auftrag 1: 100 Lohn + 20 Alt-Erstattung; Auftrag 2: 50 Lohn (Sachbezug 30 zählt nicht); Übertrag +120 −120 = 0.
    expect(k?.employeeCosts).toBeCloseTo(170, 6);
    expect(k?.expenses).toBeCloseTo(45, 6);
  });

  it("Altsaldo stornieren oder verringern ändert Personalkosten und Gewinn keines Monats (P3)", async () => {
    const { getCompanyComparison } = await import("./statistics");
    const vorher = (await getCompanyComparison(ws, "30d")).find((z) => z.companyId === firmaK)!;
    // Firmenübersicht und Firmendetails (Abschlussreview W1): gleiche Regel wie Marge und Statistik.
    const { getCompanyDetails, getFinancialOverview } = await import("./financial");
    const monat = heute.slice(0, 7);
    const firmenSicht = async () => {
      const out: Record<string, unknown> = {};
      for (const m of [monat, null]) {
        const o = await getFinancialOverview(ws, m);
        const k = o.companyBreakdown.find((z) => z.companyId === firmaK)!;
        const d = await getCompanyDetails(ws, firmaK, m);
        out[String(m)] = {
          summe: o.summary.totalEmployeeCosts,
          firma: k.employeeCosts,
          ergebnis: k.netResult,
          details: d.totals.employeeCosts,
          detailsErgebnis: d.totals.netResult,
        };
      }
      return out;
    };
    const sichtVorher = await firmenSicht();
    // 100 Lohn + 20 Alt-Erstattung + 50 Lohn: Auslage mit Ausgabe nur über die Ausgabe, kein Sachbezug, Übertragspaar 0.
    expect(sichtVorher[monat]).toMatchObject({ summe: 170, firma: 170, details: 170 });
    const { altsaldoKorrigieren } = await import("./lohn");
    // Teilweise (120 → 50), dann ganz weg: Gegenzeilen und Ersatzzeile hängen am Übertrag.
    const { neuId } = await altsaldoKorrigieren(ws, uebertragId, 5000, null, { notiz: "längst bezahlt" });
    await altsaldoKorrigieren(ws, neuId!, null, null);
    const nachher = (await getCompanyComparison(ws, "30d")).find((z) => z.companyId === firmaK)!;
    expect(nachher.employeeCosts).toBeCloseTo(vorher.employeeCosts, 6);
    expect(nachher.margin).toBeCloseTo(vorher.margin, 6);
    expect(nachher.monthlySeries).toEqual(vorher.monthlySeries);
    expect(await firmenSicht()).toEqual(sichtVorher);
    // 100 + 20 + 50 wie oben; Sachbezug (30) zählt seit P1b nicht, die Altsaldo-Kette seit P3 nicht.
    expect(nachher.employeeCosts).toBeCloseTo(170, 6);
    const [{ n }] = await sql`select count(*)::int as n from employee_ledger where workspace_id = ${ws} and quelle in ('uebertrag', 'korrektur')`;
    expect(n).toBe(6);
  });
});

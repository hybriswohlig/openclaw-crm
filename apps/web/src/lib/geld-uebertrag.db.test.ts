import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Startskript `scripts/geld-start.ts` (Task 14) gegen eine Wegwerf-Datenbank
 * mit Migration 0073: Lesephase, Schreibphase, zweiter Lauf ohne Änderung,
 * Salden unverändert, Altsaldo als offene Forderung und Vorschuss.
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

describe.skipIf(!url)("Geld-Start auf Postgres", { timeout: 60_000 }, () => {
  let sql: postgres.Sql;
  let skript: typeof import("../../scripts/geld-start");
  let auszahlung: typeof import("@/services/auszahlung");
  let financial: typeof import("@/services/financial");

  const ws = randomUUID();
  const ws2 = randomUUID();
  const [ocObj, dealObj, ocObj2] = [randomUUID(), randomUUID(), randomUUID()];
  const [nameAttr, firmaAttr, nameAttr2] = [randomUUID(), randomUUID(), randomUUID()];
  const [K, C, K2, C2] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [d1, d2, d3] = [randomUUID(), randomUUID(), randomUUID()];
  const [ali, bea, cem, dana, emil, fritz, gabi, hans, ida, zoe] = Array.from({ length: 10 }, () => randomUUID());
  const STICHTAG = "2026-12-01";
  const env = { WORKSPACE: ws, FIRMA_KOTTKE: K, FIRMA_CEYLAN: C, STICHTAG };
  const logs: string[] = [];
  const log = (z: string) => logs.push(z);

  const zeile = async (
    employee: string,
    kind: string,
    betrag: string,
    firma: string | null,
    extra: { deal?: string | null; quelle?: string | null; datum?: string; storniert?: string | null; w?: string } = {},
  ) => {
    const id = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, deal_record_id, quelle, storniert_von_id, description)
      values (${id}, ${extra.w ?? ws}, ${employee}, ${extra.datum ?? "2026-10-15"}, ${kind}, ${betrag}, ${firma}, ${extra.deal ?? null},
        ${extra.quelle ?? null}, ${extra.storniert ?? null}, ${"Altbuchung"})`;
    return id;
  };

  /** Saldo je Person und gespeicherter Firma in Cent, direkt in SQL; Saldo 0 fehlt (wie keine Zeile). */
  const salden = async (w: string) =>
    Object.fromEntries(
      (
        await sql`select employee_id || '|' || coalesce(operating_company_id, '') as k,
            (sum(case when kind in ('payment','in_kind') then -amount else amount end) * 100)::bigint::text as c
          from employee_ledger where workspace_id = ${w} group by 1 order by 1`
      )
        .map((r) => [r.k, Number(r.c)] as const)
        .filter(([, c]) => c !== 0),
    );
  const altZeilen = async () =>
    await sql`select id, employee_id, date::text, kind::text, amount::text, operating_company_id, deal_record_id, description, updated_at::text
      from employee_ledger where workspace_id = ${ws} and quelle is null order by id`;
  const neue = async (w: string = ws) =>
    await sql`select employee_id, operating_company_id as firma, kind::text, amount::text, quelle, description, date::text, deal_record_id,
        paying_operating_company_id, storniert_von_id, ersetzt_id, geldort_id
      from employee_ledger where workspace_id = ${w} and quelle in ('uebertrag', 'korrektur') and description <> 'Altbuchung'
      order by employee_id, operating_company_id, quelle`;

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Geld-Start-Test', ${`t-${ws}`}), (${ws2}, 'Geld-Start-Widerspruch', ${`t-${ws2}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${ocObj}, ${ws}, 'operating_companies', 'Firma', 'Firmen'),
      (${dealObj}, ${ws}, 'deals', 'Deal', 'Deals'),
      (${ocObj2}, ${ws2}, 'operating_companies', 'Firma', 'Firmen')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${nameAttr}, ${ocObj}, 'name', 'Name', 'text'),
      (${firmaAttr}, ${dealObj}, 'operating_company', 'Firma', 'record_reference'),
      (${nameAttr2}, ${ocObj2}, 'name', 'Name', 'text')`;
    await sql`insert into records (id, object_id) values (${K}, ${ocObj}), (${C}, ${ocObj}), (${K2}, ${ocObj2}), (${C2}, ${ocObj2}),
      (${d1}, ${dealObj}), (${d2}, ${dealObj}), (${d3}, ${dealObj})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value) values
      (${randomUUID()}, ${K}, ${nameAttr}, 'Kottke-Umzüge'), (${randomUUID()}, ${C}, ${nameAttr}, 'Ceylan Operations'),
      (${randomUUID()}, ${K2}, ${nameAttr2}, 'K2'), (${randomUUID()}, ${C2}, ${nameAttr2}, 'C2')`;
    // d1 und d3 gehören heute zu Ceylan, d2 hat keine Firma.
    await sql`insert into record_values (id, record_id, attribute_id, referenced_record_id) values
      (${randomUUID()}, ${d1}, ${firmaAttr}, ${C}), (${randomUUID()}, ${d3}, ${firmaAttr}, ${C})`;
    const namen: [string, string][] = [
      [ali, "Ali"], [bea, "Bea"], [cem, "Cem"], [dana, "Dana"], [emil, "Emil"], [fritz, "Fritz"], [gabi, "Gabi"], [hans, "Hans"], [ida, "Ida"],
    ];
    for (const [id, name] of namen) await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${id}, ${ws}, ${name}, '20.00')`;
    await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${zoe}, ${ws2}, 'Zoe', '20.00')`;

    // Ali: 100,10 + 0,20 − 50,00 = +50,30 bei Kottke.
    await zeile(ali, "earning", "100.10", K);
    await zeile(ali, "earning", "0.20", K);
    await zeile(ali, "payment", "50.00", K);
    // Bea: 100 − 150 = −50 bei Kottke (zu viel gezahlt).
    await zeile(bea, "earning", "100.00", K);
    await zeile(bea, "payment", "150.00", K);
    // Cem: 70 ohne gespeicherte Firma an d1 (heute Ceylan), 30 bei Kottke.
    await zeile(cem, "earning", "70.00", null, { deal: d1 });
    await zeile(cem, "earning", "30.00", K);
    // Dana: nur ohne Firma (frei und an d2 ohne Firma).
    await zeile(dana, "earning", "40.00", null);
    await zeile(dana, "earning", "10.00", null, { deal: d2 });
    // Emil: ausgeglichen.
    await zeile(emil, "earning", "20.00", K);
    await zeile(emil, "payment", "20.00", K);
    // Fritz: neue Lohnzeile 99 (zählt nicht), Altzeile 10, Auszahlung 50 auf den Lohn zugeordnet.
    const lohn = await zeile(fritz, "earning", "99.00", K, { deal: d1, quelle: "lohn", datum: "2026-12-05" });
    const ausz = await zeile(fritz, "payment", "50.00", K, { quelle: "auszahlung", datum: "2026-12-06" });
    await sql`insert into ledger_zuordnungen (id, workspace_id, auszahlung_id, forderung_id, betrag_cents) values (${randomUUID()}, ${ws}, ${ausz}, ${lohn}, 5000)`;
    await zeile(fritz, "earning", "10.00", K);
    // Gabi: schon übertragen.
    await zeile(gabi, "earning", "80.00", K);
    await zeile(gabi, "earning", "-80.00", K, { quelle: "korrektur", datum: "2026-11-30" });
    await zeile(gabi, "earning", "80.00", K, { quelle: "uebertrag", datum: "2026-11-30" });
    // Hans: gespeichert Kottke, Auftrag d3 gehört heute Ceylan; nach Dezember datiert.
    await zeile(hans, "earning", "25.00", K, { deal: d3, datum: "2026-12-08" });

    // Workspace 2: Zuordnung größer als die Forderung.
    const f2 = await zeile(zoe, "earning", "5.00", K2, { quelle: "lohn", w: ws2, deal: null });
    const a2 = await zeile(zoe, "payment", "10.00", K2, { quelle: "auszahlung", w: ws2 });
    await sql`insert into ledger_zuordnungen (id, workspace_id, auszahlung_id, forderung_id, betrag_cents) values (${randomUUID()}, ${ws2}, ${a2}, ${f2}, 1000)`;
    await zeile(zoe, "earning", "12.00", K2, { w: ws2 });

    skript = await import("../../scripts/geld-start");
    auszahlung = await import("@/services/auszahlung");
    financial = await import("@/services/financial");
  });

  afterAll(async () => {
    if (sql) {
      for (const w of [ws, ws2]) {
        await sql`delete from ledger_zuordnungen where workspace_id = ${w}`;
        await sql`delete from employee_ledger where workspace_id = ${w}`;
        await sql`delete from geldorte where workspace_id = ${w}`;
        await sql`delete from lohn_einstellungen where workspace_id = ${w}`;
        await sql`delete from workspaces where id = ${w}`;
      }
      await sql.end({ timeout: 5 });
    }
    await h.client?.end({ timeout: 5 });
  });

  it("Lesephase: Firmen, Geldorte, Spritgeld, Altbuchungen, Plan, keine Widersprüche, schreibt nichts", async () => {
    const vorher = await salden(ws);
    logs.length = 0;
    await skript.main(env, log);
    const text = logs.join("\n");

    expect(text).toContain("Phase LESEN (schreibt nichts)");
    expect(text).toContain("Kottke: Kottke-Umzüge");
    expect(text).toContain("Ceylan: Ceylan Operations");
    expect(text).toContain("anlegen:   Kottke-Umzüge · „Barkasse Kottke“ (bar, liegt bei „Ceylan“)");
    expect(text).toContain("anlegen:   Ceylan Operations · „Barkasse Ceylan“ (bar)");
    expect(text).toContain("anlegen:   Kottke-Umzüge · 15,00 €");
    expect(text).toContain("Ganz ohne Firma (weder gespeichert noch über den Auftrag): 2");
    expect(text).toContain("Firma nur über den Auftrag bekannt (gespeicherte Firma leer): 1");
    expect(text).toContain("Ali · Kottke-Umzüge: Altsaldo 50,30 € → Forderung „Altsaldo bis 01.12.2026“ 50,30 €; Gegenbuchung -50,30 €");
    expect(text).toContain("Bea · Kottke-Umzüge: Altsaldo -50,00 € → Auszahlung „Altsaldo bis 01.12.2026 (zu viel gezahlt)“ 50,00 €");
    expect(text).toContain("Cem · Ceylan Operations: Altsaldo 70,00 €");
    expect(text).toContain("Cem · Kottke-Umzüge: Altsaldo 30,00 €");
    expect(text).toContain("Gabi · Kottke-Umzüge: schon übertragen (Altsaldo 80,00 €), übersprungen");
    expect(text).toContain("Ausgeglichen (Altsaldo 0,00 €, nichts zu tun): 1");
    expect(text).toContain("Zu schreiben: 6 Paare (12 Zeilen)");
    expect(text).toContain("Summe Kottke-Umzüge: schuldet den Leuten 115,30 € · zu viel gezahlt (Vorschuss) 50,00 €");
    expect(text).toContain("Summe Ceylan Operations: schuldet den Leuten 70,00 € · zu viel gezahlt (Vorschuss) 0,00 €");
    expect(text).toContain("Dana: Saldo 50,00 € aus 2 Buchungen");
    expect(text).toContain("Diese Buchungen haben keine Firma. Bitte zuerst zuordnen, sonst bleiben sie außerhalb der neuen Abrechnung.");
    expect(text).toContain("Hinweis: 1 Altbuchungen haben eine gespeicherte Firma, die nicht mehr die Firma ihres Auftrags ist.");
    expect(text).toContain("Hinweis: 1 Altbuchungen liegen nach dem Stichtag 01.12.2026");
    expect(text).toContain("✓ Keine Widersprüche.");
    expect(text).toContain(`Nichts geschrieben. Zum Schreiben: SCHREIBEN=j STICHTAG=2026-12-01 WORKSPACE=${ws} FIRMA_KOTTKE=${K} FIRMA_CEYLAN=${C} bash geld-start.sh`);
    expect(text).not.toMatch(/—/);

    expect(await salden(ws)).toEqual(vorher);
    expect((await sql`select count(*)::int as n from geldorte where workspace_id = ${ws}`)[0].n).toBe(0);
    expect((await sql`select count(*)::int as n from lohn_einstellungen where workspace_id = ${ws}`)[0].n).toBe(0);
  });

  it("Firma des Auftrags wie resolveDealOperatingCompany", async () => {
    const b = await skript.lesen((await import("@/db")).db, skript.optionenAusUmgebung(env));
    for (const d of [d1, d2, d3]) expect(b.dealFirma.get(d) ?? null).toBe(await financial.resolveDealOperatingCompany(ws, d));
  });

  it("Daten geändert nach der Lesephase: nichts geschrieben", async () => {
    const { db } = await import("@/db");
    const o = skript.optionenAusUmgebung(env);
    const vorab = await skript.lesen(db, o);
    await zeile(ida, "earning", "5.00", K);
    await expect(skript.schreiben(o, vorab, () => {})).rejects.toThrow("Die Daten haben sich seit der Lesephase geändert");
    expect(await neue()).toEqual([]);
    expect((await sql`select count(*)::int as n from geldorte where workspace_id = ${ws}`)[0].n).toBe(0);
  });

  it("Gegenprobe schlägt fehl: alles zurückgerollt", async () => {
    const { db } = await import("@/db");
    const o = skript.optionenAusUmgebung(env);
    const vorab = await skript.lesen(db, o);
    await expect(
      skript.schreiben(o, vorab, () => {}, {
        nachDemSchreiben: async (tx) => {
          const { employeeLedger } = await import("@/db/schema");
          await tx.insert(employeeLedger).values({ workspaceId: ws, employeeId: ali, date: STICHTAG, kind: "earning", amount: "0.01", operatingCompanyId: K, quelle: "lohn" });
        },
      }),
    ).rejects.toThrow(/Gegenprobe stimmt nicht\. Alles zurückgerollt[\s\S]*Saldo Ali · Kottke-Umzüge/);
    expect(await neue()).toEqual([]);
    expect((await sql`select count(*)::int as n from geldorte where workspace_id = ${ws}`)[0].n).toBe(0);
    expect((await sql`select count(*)::int as n from employee_ledger where workspace_id = ${ws} and amount = 0.01`)[0].n).toBe(0);
  });

  it("Schreibphase: Geldorte, Spritgeld, Paare; Salden gleich; zweiter Lauf ändert nichts", async () => {
    const vorher = await salden(ws);
    const altVorher = await altZeilen();
    logs.length = 0;
    await skript.main({ ...env, SCHREIBEN: "j" }, log);
    const text = logs.join("\n");
    expect(text).toContain("✓ Saldo je Person und Firma unverändert (gespeicherte Firma (offene Löhne)");
    expect(text).toContain("✓ Saldo je Person und Firma unverändert (Firma wie im Mitarbeiterkonto");
    expect(text).toContain("✓ 7 Paare geschrieben, 7 geplant");
    expect(text).toContain("✓ Ein zweiter Lauf hätte nichts mehr zu schreiben");
    expect(text).toMatch(/Geldort Kottke-Umzüge · „Bankkonto FINOM“ · [0-9a-f-]{36}/);
    expect(text).toContain("Fertig.");

    expect(await salden(ws)).toEqual(vorher);
    expect(await altZeilen()).toEqual(altVorher);

    const orte = await sql`select operating_company_id as firma, name, art, liegt_bei_text, startbestand_cents, start_datum::text as start, aktiv
      from geldorte where workspace_id = ${ws} order by name`;
    const heute = (await import("@/lib/berlin-date")).berlinDateString();
    expect(orte).toEqual([
      { firma: K, name: "Bankkonto FINOM", art: "bank", liegt_bei_text: null, startbestand_cents: 0, start: heute, aktiv: true },
      { firma: C, name: "Barkasse Ceylan", art: "bar", liegt_bei_text: null, startbestand_cents: 0, start: heute, aktiv: true },
      { firma: K, name: "Barkasse Kottke", art: "bar", liegt_bei_text: "Ceylan", startbestand_cents: 0, start: heute, aktiv: true },
      { firma: K, name: "Dario privat", art: "inhaber", liegt_bei_text: null, startbestand_cents: 0, start: heute, aktiv: true },
      { firma: K, name: "PayPal", art: "paypal", liegt_bei_text: null, startbestand_cents: 0, start: heute, aktiv: true },
    ]);
    const einst = await sql`select operating_company_id as firma, spritgeld_cents as c from lohn_einstellungen where workspace_id = ${ws} order by spritgeld_cents, operating_company_id`;
    expect(einst.map((e) => [e.firma, e.c]).sort()).toEqual([[C, 1500], [K, 1500]].sort());

    const paare = await neue();
    const gesucht = (emp: string, firma: string) => paare.filter((p) => p.employee_id === emp && p.firma === firma).map((p) => [p.kind, p.amount, p.quelle, p.description]);
    expect(gesucht(ali, K)).toEqual([
      ["earning", "-50.30", "korrektur", "Übertrag Altsaldo (Gegenbuchung)"],
      ["earning", "50.30", "uebertrag", "Altsaldo bis 01.12.2026"],
    ]);
    expect(gesucht(bea, K)).toEqual([
      ["payment", "-50.00", "korrektur", "Übertrag Altsaldo (Gegenbuchung)"],
      ["payment", "50.00", "uebertrag", "Altsaldo bis 01.12.2026 (zu viel gezahlt)"],
    ]);
    expect(gesucht(cem, C).map((r) => r[1])).toEqual(["-70.00", "70.00"]);
    expect(gesucht(cem, K).map((r) => r[1])).toEqual(["-30.00", "30.00"]);
    expect(gesucht(fritz, K).map((r) => r[1])).toEqual(["-10.00", "10.00"]);
    expect(gesucht(hans, K).map((r) => r[1])).toEqual(["-25.00", "25.00"]);
    expect(gesucht(ida, K).map((r) => r[1])).toEqual(["-5.00", "5.00"]);
    expect(paare.filter((p) => p.employee_id === dana || p.employee_id === emil || p.employee_id === gabi)).toEqual([]);
    expect(paare).toHaveLength(14);
    for (const p of paare) {
      expect(p).toMatchObject({ date: STICHTAG, deal_record_id: null, paying_operating_company_id: null, storniert_von_id: null, ersetzt_id: null, geldort_id: null });
    }

    // Zweiter Lauf: nichts mehr.
    const zeilenVorher = (await sql`select count(*)::int as n from employee_ledger where workspace_id = ${ws}`)[0].n;
    logs.length = 0;
    await skript.main({ ...env, SCHREIBEN: "j" }, log);
    const zweiter = logs.join("\n");
    expect(zweiter).toContain("Nichts zu übertragen.");
    expect(zweiter).toContain("Ali · Kottke-Umzüge: schon übertragen (Altsaldo 50,30 €), übersprungen");
    expect(zweiter).toContain("✓ 0 Paare geschrieben, 0 geplant");
    expect(zweiter).toContain("Nichts, alles war schon da.");
    expect((await sql`select count(*)::int as n from employee_ledger where workspace_id = ${ws}`)[0].n).toBe(zeilenVorher);
    expect((await sql`select count(*)::int as n from geldorte where workspace_id = ${ws}`)[0].n).toBe(5);
    expect(await salden(ws)).toEqual(vorher);
  });

  it("Altsaldo ist eine offene Forderung; der Übertrag zu viel gezahlt wird mit neuem Lohn verrechnet", async () => {
    const offenAli = await auszahlung.offeneForderungen(ws, ali, K);
    expect(offenAli.map((f) => [f.offenCents, f.quelle, f.text, f.datum])).toEqual([[5030, "uebertrag", "Altsaldo: Altsaldo bis 01.12.2026", STICHTAG]]);
    // Gegenbuchung und Altzeilen sind keine Forderung.
    expect(await auszahlung.offeneForderungen(ws, dana, K)).toEqual([]);
    expect((await auszahlung.offeneForderungen(ws, cem, C)).map((f) => f.offenCents)).toEqual([7000]);

    const neuerLohn = await zeile(bea, "earning", "80.00", K, { deal: d1, quelle: "lohn", datum: "2026-12-09" });
    expect(await auszahlung.vorschussAnwenden(ws, bea, K)).toBe(1);
    const z = await sql`select z.betrag_cents, l.quelle as auszahlung_quelle from ledger_zuordnungen z
      join employee_ledger l on l.id = z.auszahlung_id where z.forderung_id = ${neuerLohn}`;
    expect(z.map((r) => [r.betrag_cents, r.auszahlung_quelle])).toEqual([[5000, "uebertrag"]]);
    expect((await auszahlung.offeneForderungen(ws, bea, K)).map((f) => [f.id, f.offenCents])).toEqual([[neuerLohn, 3000]]);

    // Nach Zuordnungen ist die Gegenprobe des Skripts weiter sauber und es gibt nichts zu schreiben.
    const b = await skript.lesen((await import("@/db")).db, skript.optionenAusUmgebung(env));
    expect(b.hindernisse).toEqual([]);
    expect(b.plan.zuSchreiben).toEqual([]);
  });

  it("Widerspruch in den neuen Daten: Lesephase zeigt ihn, Schreibphase bricht ab und schreibt nichts", async () => {
    const env2 = { WORKSPACE: ws2, FIRMA_KOTTKE: K2, FIRMA_CEYLAN: C2, STICHTAG };
    logs.length = 0;
    await skript.main(env2, log);
    const text = logs.join("\n");
    expect(text).toMatch(/✗ Forderung .* \(Zoe\): zugeordnet 10,00 €, Betrag nur 5,00 €\./);
    expect(text).toContain("Mit diesen Punkten schreibt das Skript nichts.");
    await expect(skript.main({ ...env2, SCHREIBEN: "j" }, () => {})).rejects.toThrow("Nichts geschrieben. Erst diese Punkte klären");
    expect((await sql`select count(*)::int as n from geldorte where workspace_id = ${ws2}`)[0].n).toBe(0);
    expect((await sql`select count(*)::int as n from lohn_einstellungen where workspace_id = ${ws2}`)[0].n).toBe(0);
    expect(await neue(ws2)).toEqual([]);
  });

  it("OHNE_UEBERTRAG und STICHTAG in der Zukunft", async () => {
    expect(() => skript.optionenAusUmgebung({ STICHTAG: "2999-01-01" }, "2026-12-10")).toThrow("liegt in der Zukunft");
    const o = skript.optionenAusUmgebung({ OHNE_UEBERTRAG: "j" }, "2026-12-10");
    expect(o).toMatchObject({ ohneUebertrag: true, stichtag: "2026-12-10", ws: skript.STANDARD.ws });
  });
});

import { randomUUID } from "node:crypto";
import path from "node:path";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Startskript `scripts/geld-start.ts` (Task 14) gegen eine Wegwerf-Datenbank
 * mit Migration 0073: Lesephase, Plan-Code, Schreibphase, zweiter Lauf ohne
 * Änderung, Salden unverändert, Altsaldo als offene Forderung und Vorschuss,
 * Abweichung nach dem Übertrag (Fall B), zwei Schreibläufe gleichzeitig.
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
  /** Hans' Altzeile hat eine abweichende Firma: Schreiben nur mit FIRMA_ABWEICHUNG_OK=j. */
  const envOk = { ...env, FIRMA_ABWEICHUNG_OK: "j" };
  const logs: string[] = [];
  const log = (z: string) => logs.push(z);
  const extraWs: string[] = [];

  /** Lesephase über main: Text und Plan-Code aus der Zeile „Zum Schreiben“. */
  const lesePlan = async (e: Record<string, string>) => {
    const l: string[] = [];
    await skript.main(e, (z) => l.push(z));
    const text = l.join("\n");
    const m = /Zum Schreiben: SCHREIBEN=j PLAN=([0-9a-f]{10}) /.exec(text);
    if (!m) throw new Error(`Kein Plan-Code in:\n${text}`);
    return { plan: m[1], text };
  };
  const anzahl = async (q: Promise<{ n: number }[]>) => (await q)[0].n;

  /** Eigener Workspace mit Kottke, Ceylan, Aufträgen und Personen (für Fall B und den Parallel-Test). */
  const aufbau = async (titel: string) => {
    const w = randomUUID();
    extraWs.push(w);
    const [oc, dl, na, fa, k, c] = Array.from({ length: 6 }, () => randomUUID());
    await sql`insert into workspaces (id, name, slug) values (${w}, ${titel}, ${`t-${w}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values
      (${oc}, ${w}, 'operating_companies', 'Firma', 'Firmen'), (${dl}, ${w}, 'deals', 'Deal', 'Deals')`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${na}, ${oc}, 'name', 'Name', 'text'), (${fa}, ${dl}, 'operating_company', 'Firma', 'record_reference')`;
    await sql`insert into records (id, object_id) values (${k}, ${oc}), (${c}, ${oc})`;
    await sql`insert into record_values (id, record_id, attribute_id, text_value) values
      (${randomUUID()}, ${k}, ${na}, 'Kottke-Umzüge'), (${randomUUID()}, ${c}, ${na}, 'Ceylan Operations')`;
    const deal = async (firma: string) => {
      const id = randomUUID();
      await sql`insert into records (id, object_id) values (${id}, ${dl})`;
      await sql`insert into record_values (id, record_id, attribute_id, referenced_record_id) values (${randomUUID()}, ${id}, ${fa}, ${firma})`;
      return id;
    };
    const person = async (name: string) => {
      const id = randomUUID();
      await sql`insert into employees (id, workspace_id, name, hourly_rate) values (${id}, ${w}, ${name}, '20.00')`;
      return id;
    };
    return { w, k, c, deal, person, env: { WORKSPACE: w, FIRMA_KOTTKE: k, FIRMA_CEYLAN: c, STICHTAG } };
  };

  const zeile = async (
    employee: string,
    kind: string,
    betrag: string,
    firma: string | null,
    extra: { deal?: string | null; quelle?: string | null; datum?: string; storniert?: string | null; w?: string; text?: string } = {},
  ) => {
    const id = randomUUID();
    await sql`insert into employee_ledger (id, workspace_id, employee_id, date, kind, amount, operating_company_id, deal_record_id, quelle, storniert_von_id, description)
      values (${id}, ${extra.w ?? ws}, ${employee}, ${extra.datum ?? "2026-10-15"}, ${kind}, ${betrag}, ${firma}, ${extra.deal ?? null},
        ${extra.quelle ?? null}, ${extra.storniert ?? null}, ${extra.text ?? "Altbuchung"})`;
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
      from employee_ledger where workspace_id = ${w} and quelle in ('uebertrag', 'korrektur') and description <> 'Altbuchung' and employee_id <> ${gabi}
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
    await zeile(gabi, "earning", "-80.00", K, { quelle: "korrektur", datum: "2026-11-30", text: "Übertrag Altsaldo (Gegenbuchung)" });
    await zeile(gabi, "earning", "80.00", K, { quelle: "uebertrag", datum: "2026-11-30" });
    // Hans: gespeichert Kottke, Auftrag d3 gehört heute Ceylan; jüngste Altbuchung.
    await zeile(hans, "earning", "25.00", K, { deal: d3, datum: "2026-11-28" });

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
      for (const w of [ws, ws2, ...extraWs]) {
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
    expect(text).toContain(
      "Gespeicherte Firma weicht von der Firma des Auftrags ab: 1 Altbuchungen\n    Hans · 28.11.2026 · Verdienst (earning) · 25,00 € · gespeichert Kottke-Umzüge, Auftrag Ceylan Operations",
    );
    expect(text).toContain(
      "✗ Gespeicherte Firma weicht von der Firma des Auftrags ab: Hans (1 Buchung, Liste in Abschnitt 5). Es wird nichts geschrieben, bis das geklärt ist.",
    );
    expect(text).toContain("Mit diesen Punkten schreibt das Skript nichts.");
    // Gabis Übertrag steht im Fixture vor Hans' Altzeile: die zählt als seitdem neu angelegt.
    expect(text).toContain("Seit dem Übertrag neu angelegte Altbuchungen: 1\n    Hans · 28.11.2026 · Verdienst (earning) · 25,00 €");
    expect(text).toContain("Seit dem Übertrag geänderte Altbuchungen: 0");
    expect(text).toContain("✓ Keine Widersprüche.");
    const wrapper = path.resolve(process.cwd(), "scripts/geld-start.sh");
    const m = /Plan-Code: ([0-9a-f]{10})/.exec(text);
    expect(m).not.toBeNull();
    expect(text).toContain(
      `Nur wenn der Übertrag trotzdem bei der gespeicherten Firma landen soll, neu lesen mit: STICHTAG=2026-12-01 FIRMA_ABWEICHUNG_OK=j WORKSPACE=${ws} FIRMA_KOTTKE=${K} FIRMA_CEYLAN=${C} bash ${wrapper}`,
    );
    expect(logs.at(-2)).toBe(
      `\nNichts geschrieben. Zum Schreiben: SCHREIBEN=j PLAN=${m![1]} STICHTAG=2026-12-01 WORKSPACE=${ws} FIRMA_KOTTKE=${K} FIRMA_CEYLAN=${C} bash ${wrapper}`,
    );
    expect(logs.at(-1)).toBe("Bitte zu einer ruhigen Zeit schreiben: Während des Schreibens sollte niemand Löhne oder Auszahlungen buchen.");
    expect(text).not.toMatch(/—/);

    // Ohne STICHTAG steht der Tag trotzdem ausdrücklich im Befehl; den Wrapper-Pfad gibt der Wrapper mit.
    const heute = (await import("@/lib/berlin-date")).berlinDateString();
    const ohne = await lesePlan({ WORKSPACE: ws, FIRMA_KOTTKE: K, FIRMA_CEYLAN: C, GELD_START_SKRIPT: "/x/y/geld-start.sh" });
    expect(ohne.text).toMatch(new RegExp(`Zum Schreiben: SCHREIBEN=j PLAN=[0-9a-f]{10} STICHTAG=${heute} WORKSPACE=${ws} FIRMA_KOTTKE=${K} FIRMA_CEYLAN=${C} bash /x/y/geld-start\\.sh$`, "m"));

    expect(await salden(ws)).toEqual(vorher);
    expect((await sql`select count(*)::int as n from geldorte where workspace_id = ${ws}`)[0].n).toBe(0);
    expect((await sql`select count(*)::int as n from lohn_einstellungen where workspace_id = ${ws}`)[0].n).toBe(0);
  });

  it("Gespeicherte Firma weicht ab: ohne FIRMA_ABWEICHUNG_OK bricht das Schreiben ab; mit dem Flag ändert sich der Plan", async () => {
    const { plan } = await lesePlan(env);
    await expect(skript.main({ ...env, SCHREIBEN: "j", PLAN: plan }, () => {})).rejects.toThrow(
      /Nichts geschrieben\. Erst diese Punkte klären:\n  - Gespeicherte Firma weicht von der Firma des Auftrags ab: Hans/,
    );
    expect(await neue()).toEqual([]);
    expect(await anzahl(sql`select count(*)::int as n from geldorte where workspace_id = ${ws}`)).toBe(0);
    // Mit dem Flag: anderer Plan-Code, kein Hindernis, Flag im Schreibbefehl.
    const mit = await lesePlan(envOk);
    expect(mit.plan).not.toBe(plan);
    expect(mit.text).toContain("FIRMA_ABWEICHUNG_OK=j: der Übertrag wird trotzdem bei der gespeicherten Firma geschrieben.");
    expect(mit.text).not.toContain("✗ Gespeicherte Firma");
    expect(mit.text).toMatch(/Zum Schreiben: SCHREIBEN=j PLAN=[0-9a-f]{10} STICHTAG=2026-12-01 FIRMA_ABWEICHUNG_OK=j /);
    // Plan ohne Flag gelesen, mit Flag geschrieben (oder umgekehrt): passt nicht.
    await expect(skript.main({ ...envOk, SCHREIBEN: "j", PLAN: plan }, () => {})).rejects.toThrow("Der Plan hat sich seit der Lesephase geändert");
    expect(await neue()).toEqual([]);
  });

  it("Altsaldo bei gelöschter Firma: Hindernis, nichts geschrieben", async () => {
    const G = await aufbau("Gelöschte Firma");
    const [obj] = await sql`select object_id from records where id = ${G.k}`;
    const weg = randomUUID();
    await sql`insert into records (id, object_id, deleted_at) values (${weg}, ${obj.object_id}, now())`;
    const olga = await G.person("Olga");
    await zeile(olga, "earning", "12.50", weg, { w: G.w });
    const gelesen = await lesePlan(G.env);
    expect(gelesen.text).toMatch(/✗ Altsaldo bei gelöschter Firma .*: Olga · 12,50 €\. Es wird nichts geschrieben, bis das geklärt ist\./);
    await expect(skript.main({ ...G.env, SCHREIBEN: "j", PLAN: gelesen.plan }, () => {})).rejects.toThrow("Nichts geschrieben. Erst diese Punkte klären");
    expect(await anzahl(sql`select count(*)::int as n from employee_ledger where workspace_id = ${G.w} and quelle is not null`)).toBe(0);
    expect(await anzahl(sql`select count(*)::int as n from geldorte where workspace_id = ${G.w}`)).toBe(0);
  });

  it("Firma des Auftrags wie resolveDealOperatingCompany", async () => {
    const b = await skript.lesen((await import("@/db")).db, skript.optionenAusUmgebung(env));
    for (const d of [d1, d2, d3]) expect(b.dealFirma.get(d) ?? null).toBe(await financial.resolveDealOperatingCompany(ws, d));
  });

  it("Stichtag vor der jüngsten Altbuchung: Lesephase bricht ab; mit OHNE_UEBERTRAG=j nur ein Hinweis", async () => {
    await expect(skript.main({ ...env, STICHTAG: "2026-11-27" }, () => {})).rejects.toThrow(
      "Der Stichtag liegt vor der jüngsten Altbuchung (28.11.2026). Bitte ohne STICHTAG starten oder ein späteres Datum wählen.",
    );
    const l: string[] = [];
    await skript.main({ ...env, STICHTAG: "2026-11-27", OHNE_UEBERTRAG: "j" }, (z) => l.push(z));
    expect(l.join("\n")).toContain(
      "Hinweis (OHNE_UEBERTRAG=j, daher kein Abbruch): Der Stichtag liegt vor der jüngsten Altbuchung (28.11.2026).",
    );
    expect(l.at(-2)).toMatch(/Zum Schreiben: SCHREIBEN=j PLAN=[0-9a-f]{10} STICHTAG=2026-11-27 OHNE_UEBERTRAG=j /);
  });

  it("Schreiben ohne PLAN oder mit veraltetem PLAN: Abbruch, nichts geschrieben", async () => {
    const { plan } = await lesePlan(envOk);
    const lesenBefehl = `STICHTAG=2026-12-01 FIRMA_ABWEICHUNG_OK=j WORKSPACE=${ws} FIRMA_KOTTKE=${K} FIRMA_CEYLAN=${C} bash ${path.resolve(process.cwd(), "scripts/geld-start.sh")}`;
    await expect(skript.main({ ...envOk, SCHREIBEN: "j" }, () => {})).rejects.toThrow(
      `Der Plan hat sich seit der Lesephase geändert (oder PLAN fehlt). Nichts geschrieben. Bitte zuerst noch einmal lesen: ${lesenBefehl}`,
    );
    // Nach der Lesephase kommt eine Altbuchung dazu: der gelesene Plan ist veraltet.
    await zeile(ida, "earning", "5.00", K);
    await expect(skript.main({ ...envOk, SCHREIBEN: "j", PLAN: plan }, () => {})).rejects.toThrow("Der Plan hat sich seit der Lesephase geändert");
    await expect(skript.schreiben(skript.optionenAusUmgebung({ ...envOk, PLAN: plan }), () => {})).rejects.toThrow("Der Plan hat sich seit der Lesephase geändert");
    // Anderer Stichtag ergibt einen anderen Plan.
    const neu = await lesePlan(envOk);
    expect(neu.plan).not.toBe(plan);
    await expect(skript.main({ ...envOk, STICHTAG: "2026-11-30", SCHREIBEN: "j", PLAN: neu.plan }, () => {})).rejects.toThrow("Der Plan hat sich seit der Lesephase geändert");
    expect(await neue()).toEqual([]);
    expect(await anzahl(sql`select count(*)::int as n from geldorte where workspace_id = ${ws}`)).toBe(0);
    expect(await anzahl(sql`select count(*)::int as n from lohn_einstellungen where workspace_id = ${ws}`)).toBe(0);
  });

  it("Gegenprobe schlägt fehl: alles zurückgerollt", async () => {
    const { plan } = await lesePlan(envOk);
    const o = skript.optionenAusUmgebung({ ...envOk, PLAN: plan });
    await expect(
      skript.schreiben(o, () => {}, {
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
    const { plan } = await lesePlan(envOk);
    logs.length = 0;
    await skript.main({ ...envOk, SCHREIBEN: "j", PLAN: plan }, log);
    const text = logs.join("\n");
    expect(text).toContain(`Plan-Code: ${plan}`);
    // Die abweichende Firma steht am Ende noch einmal da; Hans' Übertrag liegt bei der gespeicherten Firma.
    const ende = text.slice(text.indexOf("✓ Nach dem Festschreiben neu gelesen"));
    expect(ende).toContain(
      "Gespeicherte Firma weicht von der Firma des Auftrags ab (FIRMA_ABWEICHUNG_OK=j), der Übertrag liegt bei der gespeicherten Firma:\n    Hans · 28.11.2026 · Verdienst (earning) · 25,00 € · gespeichert Kottke-Umzüge, Auftrag Ceylan Operations",
    );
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
    const zweiterPlan = (await lesePlan(env)).plan;
    expect(zweiterPlan).not.toBe(plan);
    logs.length = 0;
    await skript.main({ ...env, SCHREIBEN: "j", PLAN: zweiterPlan }, log);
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
    expect(offenAli.map((f) => [f.offenCents, f.quelle, f.text, f.datum])).toEqual([[5030, "uebertrag", "Altsaldo bis 01.12.2026", STICHTAG]]);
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
    expect(b.plan.abweichungen).toEqual([]);
  });

  it("Widerspruch in den neuen Daten: Lesephase zeigt ihn, Schreibphase bricht ab und schreibt nichts", async () => {
    const env2 = { WORKSPACE: ws2, FIRMA_KOTTKE: K2, FIRMA_CEYLAN: C2, STICHTAG };
    logs.length = 0;
    await skript.main(env2, log);
    const text = logs.join("\n");
    expect(text).toMatch(/✗ Forderung .* \(Zoe\): zugeordnet 10,00 €, Betrag nur 5,00 €\./);
    expect(text).toContain("Mit diesen Punkten schreibt das Skript nichts.");
    const plan2 = /PLAN=([0-9a-f]{10})/.exec(text)![1];
    await expect(skript.main({ ...env2, SCHREIBEN: "j", PLAN: plan2 }, () => {})).rejects.toThrow("Nichts geschrieben. Erst diese Punkte klären");
    expect((await sql`select count(*)::int as n from geldorte where workspace_id = ${ws2}`)[0].n).toBe(0);
    expect((await sql`select count(*)::int as n from lohn_einstellungen where workspace_id = ${ws2}`)[0].n).toBe(0);
    expect(await neue(ws2)).toEqual([]);
  });

  it("Fall B: Auftrag wechselt nach dem Übertrag die Firma; zweiter Lauf schreibt für die Person nichts", async () => {
    const X = await aufbau("Fall B");
    const jan = await X.person("Jan");
    const dealJan = await X.deal(X.c);
    // Altzeile ohne gespeicherte Firma am Auftrag, der heute Ceylan gehört.
    await zeile(jan, "earning", "70.00", null, { deal: dealJan, w: X.w });
    const erst = await lesePlan(X.env);
    await skript.main({ ...X.env, SCHREIBEN: "j", PLAN: erst.plan }, () => {});
    const uebertraegeJan = () =>
      sql`select operating_company_id as firma, kind::text, amount::text from employee_ledger
        where workspace_id = ${X.w} and employee_id = ${jan} and quelle = 'uebertrag' order by created_at`;
    expect((await uebertraegeJan()).map((r) => [r.firma, r.amount])).toEqual([[X.c, "70.00"]]);

    // Das Büro stellt den Auftrag auf Kottke um.
    await sql`update record_values set referenced_record_id = ${X.k} where record_id = ${dealJan}`;
    const danach = await lesePlan(X.env);
    expect(danach.text).toContain("Abweichung seit dem Übertrag:");
    expect(danach.text).toContain("Jan · Ceylan Operations: übertragen 70,00 €, Altsaldo heute 0,00 €, Differenz -70,00 €");
    expect(danach.text).toContain("Jan · Kottke-Umzüge: übertragen 0,00 €, Altsaldo heute 70,00 €, Differenz 70,00 €");
    expect(danach.text).toContain("Jan · zusammen: übertragen 70,00 €, Altsaldo heute 70,00 €, Differenz 0,00 €");
    expect(danach.text).toContain("Es wird nichts geschrieben, bis das geklärt ist. Bitte melden, das muss von Hand geklärt werden.");
    expect(danach.text).toContain("Zu schreiben: 0 Paare (0 Zeilen)");
    expect(danach.text).toMatch(/Nur wenn die anderen Personen trotzdem jetzt geschrieben werden sollen: SCHREIBEN=j PLAN=[0-9a-f]{10} STICHTAG=2026-12-01 ABWEICHUNG_OK=j /);

    // Ohne ABWEICHUNG_OK: Abbruch, nichts geschrieben.
    const zeilenVorher = await anzahl(sql`select count(*)::int as n from employee_ledger where workspace_id = ${X.w}`);
    await expect(skript.main({ ...X.env, SCHREIBEN: "j", PLAN: danach.plan }, () => {})).rejects.toThrow("Abweichung seit dem Übertrag bei 1 Person(en)");
    expect(await anzahl(sql`select count(*)::int as n from employee_ledger where workspace_id = ${X.w}`)).toBe(zeilenVorher);

    // Eine neue Person kommt dazu; mit ABWEICHUNG_OK=j wird nur sie geschrieben, die Liste kommt am Ende noch einmal.
    const kai = await X.person("Kai");
    await zeile(kai, "earning", "15.00", X.k, { w: X.w });
    const mitKai = await lesePlan(X.env);
    const l: string[] = [];
    await skript.main({ ...X.env, SCHREIBEN: "j", PLAN: mitKai.plan, ABWEICHUNG_OK: "j" }, (z) => l.push(z));
    const t = l.join("\n");
    expect(t).toContain("✓ 1 Paare geschrieben, 1 geplant");
    expect(t).toContain("Weiterhin offen (ABWEICHUNG_OK=j), für diese Personen wurde nichts geschrieben:");
    expect(t.lastIndexOf("Jan · Kottke-Umzüge: übertragen 0,00 €")).toBeGreaterThan(t.indexOf("Weiterhin offen"));
    expect(t).toContain("Fertig.");
    expect((await uebertraegeJan()).map((r) => [r.firma, r.amount])).toEqual([[X.c, "70.00"]]);

    // Jans Altzeile wird nach dem Übertrag bearbeitet (updated_at): eigene Zeile in Abschnitt 5.
    await sql`update employee_ledger set updated_at = now() + interval '1 second' where workspace_id = ${X.w} and employee_id = ${jan} and quelle is null`;
    const bearbeitet = await lesePlan(X.env);
    expect(bearbeitet.text).toContain("Seit dem Übertrag geänderte Altbuchungen: 1\n    Jan · 15.10.2026 · Verdienst (earning) · 70,00 €");
    expect(
      (await sql`select amount::text from employee_ledger where workspace_id = ${X.w} and employee_id = ${kai} and quelle = 'uebertrag'`).map((r) => r.amount),
    ).toEqual(["15.00"]);
  });

  it("zwei Schreibläufe gleichzeitig: genau einer schreibt, der andere bricht sofort ab", async () => {
    const Y = await aufbau("Parallel");
    const [p1, p2] = [await Y.person("Pia"), await Y.person("Per")];
    await zeile(p1, "earning", "11.00", Y.k, { w: Y.w });
    await zeile(p2, "payment", "22.00", Y.c, { w: Y.w });
    const { plan } = await lesePlan(Y.env);
    const o = skript.optionenAusUmgebung({ ...Y.env, PLAN: plan });

    let gesperrt!: () => void;
    const sperreDa = new Promise<void>((r) => (gesperrt = r));
    let zweiterFertig!: () => void;
    const fertig2 = new Promise<void>((r) => (zweiterFertig = r));
    const lauf1 = skript.schreiben(o, () => {}, {
      nachDerSperre: async () => {
        gesperrt();
        await fertig2;
      },
    });
    await sperreDa;
    // Zweiter Lauf über main (eigene Lesephase, eigene Verbindung), während der erste die Sperre hält.
    const lauf2 = skript.main({ ...Y.env, SCHREIBEN: "j", PLAN: plan }, () => {}).finally(() => zweiterFertig());
    const [r1, r2] = await Promise.allSettled([lauf1, lauf2]);
    expect(r1.status).toBe("fulfilled");
    expect(r2.status).toBe("rejected");
    expect((r2 as PromiseRejectedResult).reason.message).toBe(skript.LAEUFT_SCHON);
    expect((r1 as PromiseFulfilledResult<{ ergebnis: { paare: unknown[] } }>).value.ergebnis.paare).toHaveLength(2);

    const paare = await sql`select employee_id, operating_company_id as firma, quelle, count(*)::int as n from employee_ledger
      where workspace_id = ${Y.w} and quelle in ('uebertrag', 'korrektur') group by 1, 2, 3 order by 1, 2, 3`;
    expect(paare.map((r) => [r.employee_id, r.firma, r.quelle, r.n]).sort()).toEqual(
      [
        [p1, Y.k, "korrektur", 1],
        [p1, Y.k, "uebertrag", 1],
        [p2, Y.c, "korrektur", 1],
        [p2, Y.c, "uebertrag", 1],
      ].sort(),
    );
    const orte = await sql`select operating_company_id as firma, lower(trim(name)) as name, count(*)::int as n from geldorte where workspace_id = ${Y.w} group by 1, 2`;
    expect(orte).toHaveLength(5);
    expect(orte.every((r) => r.n === 1)).toBe(true);
    expect(await anzahl(sql`select count(*)::int as n from lohn_einstellungen where workspace_id = ${Y.w}`)).toBe(2);

    // Die Sperre ist wieder frei: ein weiterer Lauf mit frischem Plan schreibt nichts mehr.
    const frisch = await lesePlan(Y.env);
    const l: string[] = [];
    await skript.main({ ...Y.env, SCHREIBEN: "j", PLAN: frisch.plan }, (z) => l.push(z));
    expect(l.join("\n")).toContain("Nichts, alles war schon da.");
  });

  it("Sperre ausgehebelt: serializable lässt trotzdem nur einen Lauf festschreiben (40001)", async () => {
    const Y = await aufbau("Serializable");
    const [p1, p2] = [await Y.person("Sina"), await Y.person("Sven")];
    await zeile(p1, "earning", "13.00", Y.k, { w: Y.w });
    await zeile(p2, "payment", "24.00", Y.c, { w: Y.w });
    // Wie im Fall der Nachprüfung: Spritgeld gibt es schon. (Sonst wartet der zweite Lauf am Primärschlüssel
    // von lohn_einstellungen auf den ersten und bekäme nach dessen Commit ebenfalls 40001.)
    await sql`insert into lohn_einstellungen (operating_company_id, workspace_id, spritgeld_cents) values (${Y.k}, ${Y.w}, 1500), (${Y.c}, ${Y.w}, 1500)`;
    const { plan } = await lesePlan(Y.env);
    const o = skript.optionenAusUmgebung({ ...Y.env, PLAN: plan });

    let einsDa!: () => void;
    const einsSignal = new Promise<void>((r) => (einsDa = r));
    let zweiDa!: () => void;
    const zweiSignal = new Promise<void>((r) => (zweiDa = r));
    // Lauf 1 schreibt und wartet, bis Lauf 2 auch geschrieben hat (oder fertig ist); beide haben dasselbe gelesen.
    const lauf1 = skript.schreiben(o, () => {}, {
      nachDemSchreiben: async () => {
        einsDa();
        // Höchstens 10 s warten, damit ein Fehler im Test nie hängen bleibt.
        await Promise.race([zweiSignal, new Promise((r) => setTimeout(r, 10_000))]);
      },
    });
    await Promise.race([einsSignal, lauf1.catch(() => {})]);
    // Lauf 2 tut so, als wäre die Sitzungssperre frei (wie hinter einem Pooler).
    const lauf2 = skript
      .schreiben(o, () => {}, { sperreErzwingen: true, nachDemSchreiben: async () => zweiDa() })
      .finally(() => zweiDa());
    const ergebnisse = await Promise.allSettled([lauf1, lauf2]);
    expect(ergebnisse.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const abgelehnt = ergebnisse.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(abgelehnt).toHaveLength(1);
    expect(abgelehnt[0].reason.message).toBe(skript.DAZWISCHEN);
    expect(skript.fehlerText(abgelehnt[0].reason)).toBe(
      "ABBRUCH: Ein anderer Lauf des Skripts kam dazwischen. Nichts geschrieben. Bitte noch einmal lesen und dann schreiben.",
    );

    const paare = await sql`select employee_id, operating_company_id as firma, quelle, count(*)::int as n from employee_ledger
      where workspace_id = ${Y.w} and quelle in ('uebertrag', 'korrektur') group by 1, 2, 3`;
    expect(paare.map((r) => [r.employee_id, r.firma, r.quelle, r.n]).sort()).toEqual(
      [
        [p1, Y.k, "korrektur", 1],
        [p1, Y.k, "uebertrag", 1],
        [p2, Y.c, "korrektur", 1],
        [p2, Y.c, "uebertrag", 1],
      ].sort(),
    );
    const orte = await sql`select operating_company_id as firma, lower(trim(name)) as name, count(*)::int as n from geldorte where workspace_id = ${Y.w} group by 1, 2`;
    expect(orte).toHaveLength(5);
    expect(orte.every((r) => r.n === 1)).toBe(true);
    expect(await anzahl(sql`select count(*)::int as n from lohn_einstellungen where workspace_id = ${Y.w}`)).toBe(2);
  });

  it("Übertrag nachträglich storniert (wie die App) oder gelöscht: aufgelistet, nie neu geplant", async () => {
    const W = await aufbau("Storno");
    const lea = await W.person("Lea");
    await zeile(lea, "earning", "40.00", W.k, { w: W.w });
    await skript.main({ ...W.env, SCHREIBEN: "j", PLAN: (await lesePlan(W.env)).plan }, () => {});
    const [ue] = await sql`select id from employee_ledger where workspace_id = ${W.w} and employee_id = ${lea} and quelle = 'uebertrag'`;
    // Storno wie services/lohn.ts: Korrektur −B „Storno: …“, Original bekommt storniert_von_id.
    const storno = await zeile(lea, "earning", "-40.00", W.k, { w: W.w, quelle: "korrektur", datum: STICHTAG, text: "Storno: Altsaldo bis 01.12.2026" });
    await sql`update employee_ledger set storniert_von_id = ${storno}, updated_at = now() where id = ${ue.id}`;

    const nach = await lesePlan(W.env);
    expect(nach.text).toContain("Lea: Übertrag wurde nachträglich geändert oder storniert");
    expect(nach.text).toContain("Zu schreiben: 0 Paare (0 Zeilen)");
    await expect(skript.main({ ...W.env, SCHREIBEN: "j", PLAN: nach.plan }, () => {})).rejects.toThrow("Abweichung seit dem Übertrag bei 1 Person(en)");

    // Übertragszeile ganz gelöscht (von Hand), Gegenbuchung bleibt: weiter aufgelistet.
    await sql`delete from employee_ledger where id in (${ue.id}, ${storno})`;
    const geloescht = await lesePlan(W.env);
    expect(geloescht.text).toContain("Lea: Übertrag wurde nachträglich geändert oder storniert");
    expect(geloescht.text).toContain("Zu schreiben: 0 Paare (0 Zeilen)");
    expect(await anzahl(sql`select count(*)::int as n from employee_ledger where workspace_id = ${W.w} and employee_id = ${lea} and quelle = 'uebertrag'`)).toBe(0);
  });

  it("Fehler nach dem Festschreiben: Daten bleiben, Meldung sagt klar, dass festgeschrieben ist", async () => {
    const Z = await aufbau("Nach Commit");
    const mo = await Z.person("Mo");
    await zeile(mo, "earning", "9.00", Z.k, { w: Z.w });
    const { plan } = await lesePlan(Z.env);
    const l: string[] = [];
    const fehler = await skript
      .main({ ...Z.env, SCHREIBEN: "j", PLAN: plan }, (z) => l.push(z), {
        nachDemCommit: async () => {
          throw new Error("Neulesen fehlgeschlagen (Test)");
        },
      })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(fehler).toBeInstanceOf(skript.NachCommitFehler);
    const ausgabe = skript.fehlerText(fehler);
    expect(ausgabe.split("\n")[0]).toBe(
      "ACHTUNG: Die Daten oben SIND festgeschrieben (nicht zurückgerollt). Bitte nicht noch einmal starten und Claude Bescheid sagen.",
    );
    expect(ausgabe).toContain("Neulesen fehlgeschlagen (Test)");
    expect(ausgabe).not.toContain("ABBRUCH");
    expect(l.join("\n")).toContain("Geschrieben:");
    expect(await anzahl(sql`select count(*)::int as n from employee_ledger where workspace_id = ${Z.w} and quelle in ('uebertrag', 'korrektur')`)).toBe(2);
    expect(await anzahl(sql`select count(*)::int as n from geldorte where workspace_id = ${Z.w}`)).toBe(5);
  });

  it("OHNE_UEBERTRAG und STICHTAG in der Zukunft", async () => {
    expect(() => skript.optionenAusUmgebung({ STICHTAG: "2999-01-01" }, "2026-12-10")).toThrow("liegt in der Zukunft");
    const o = skript.optionenAusUmgebung({ OHNE_UEBERTRAG: "j" }, "2026-12-10");
    expect(o).toMatchObject({ ohneUebertrag: true, stichtag: "2026-12-10", ws: skript.STANDARD.ws });
  });

  it("Lohn alt und neu am selben Auftrag: Hindernis in Abschnitt 7; ohne ABWEICHUNG_OK nichts, mit nur die anderen", async () => {
    const D = await aufbau("Doppelt");
    const [rita, sam] = [await D.person("Rita"), await D.person("Sam")];
    const auftrag = await D.deal(D.k);
    // Rita: alter Lohn 180 € und neuer Lohn 180 € für denselben Auftrag; Sam: normale Altbuchung.
    await zeile(rita, "earning", "180.00", D.k, { w: D.w, deal: auftrag });
    await zeile(rita, "earning", "180.00", D.k, { w: D.w, deal: auftrag, quelle: "lohn", datum: "2026-11-20", text: "Lohn neu" });
    await zeile(sam, "earning", "30.00", D.k, { w: D.w });
    const gelesen = await lesePlan(D.env);
    expect(gelesen.text).toContain(
      `✗ Lohn doppelt erfasst (alt und neu): Rita · Auftrag ${auftrag} · neu 180,00 € · alt 180,00 €. Es wird nichts geschrieben, bis das geklärt ist.`,
    );
    expect(gelesen.text).not.toContain("✓ Keine Widersprüche.");
    expect(gelesen.text).toContain("Lohn doppelt erfasst bei 1 Person(en): Es wird nichts geschrieben, bis das geklärt ist. (siehe Abschnitt 7)");
    expect(gelesen.text).toContain("Zu schreiben: 1 Paare (2 Zeilen)");
    expect(gelesen.text).toMatch(/Wegen des doppelt erfassten Lohns bricht dieser Befehl ab\. .*ABWEICHUNG_OK=j /);

    const vorher = await anzahl(sql`select count(*)::int as n from employee_ledger where workspace_id = ${D.w}`);
    await expect(skript.main({ ...D.env, SCHREIBEN: "j", PLAN: gelesen.plan }, () => {})).rejects.toThrow("1-mal Lohn doppelt erfasst (alt und neu)");
    expect(await anzahl(sql`select count(*)::int as n from employee_ledger where workspace_id = ${D.w}`)).toBe(vorher);
    expect(await anzahl(sql`select count(*)::int as n from geldorte where workspace_id = ${D.w}`)).toBe(0);

    const l: string[] = [];
    await skript.main({ ...D.env, SCHREIBEN: "j", PLAN: gelesen.plan, ABWEICHUNG_OK: "j" }, (x) => l.push(x));
    const t = l.join("\n");
    expect(t).toContain("✓ 1 Paare geschrieben, 1 geplant");
    expect(t).toContain("Weiterhin offen (ABWEICHUNG_OK=j), Lohn doppelt erfasst, für diese Personen wurde nichts geschrieben:");
    const uebertraege = await sql`select employee_id, amount::text from employee_ledger where workspace_id = ${D.w} and quelle = 'uebertrag'`;
    expect(uebertraege.map((r) => [r.employee_id, r.amount])).toEqual([[sam, "30.00"]]);
  });

  it("Abschnitt 5 nennt Altlöhne ohne Auftrag der letzten 90 Tage (nur Information, nicht im Plan-Code)", async () => {
    const A = await aufbau("Altlöhne ohne Auftrag");
    const [tom, uli] = [await A.person("Tom"), await A.person("Uli")];
    const heute = (await import("@/lib/berlin-date")).berlinDateString();
    const vor10 = skript.tagMinus(heute, 10);
    await zeile(tom, "earning", "90.00", A.k, { w: A.w, datum: vor10 });
    await zeile(uli, "earning", "60.00", A.k, { w: A.w, datum: skript.tagMinus(heute, 120) });
    await zeile(uli, "earning", "70.00", A.k, { w: A.w, datum: vor10, deal: await A.deal(A.k) });
    await zeile(uli, "payment", "20.00", A.k, { w: A.w, datum: vor10 });
    const env = { ...A.env, STICHTAG: heute };
    const vorher = await lesePlan(env);
    expect(vorher.text).toContain(`Altlöhne ohne Auftrag (letzte 90 Tage): 1\n    Tom · ${skript.tagMinus(heute, 10).split("-").reverse().join(".")} · 90,00 €`);
    expect(vorher.text).toContain("Diese Löhne erkennt die Akte nicht als gebucht. Bei Aufträgen aus dieser Zeit fragt sie deshalb vor dem Buchen nach.");
    expect(vorher.text).not.toContain("✗ Alt");
    // Nicht im Plan-Code: eine weitere solche Zeile ändert nur die Anzeige, nicht den Code (Saldo bleibt gleich).
    await zeile(tom, "earning", "5.00", A.k, { w: A.w, datum: vor10 });
    await zeile(tom, "earning", "-5.00", A.k, { w: A.w, datum: vor10 });
    const nachher = await lesePlan(env);
    expect(nachher.text).toContain("Altlöhne ohne Auftrag (letzte 90 Tage): 3");
    expect(nachher.plan).toBe(vorher.plan);
  });

  it("Abschnitt 5: Aufträge der letzten 30 Tage ohne Lohnbuchung (jede Stufe außer verloren, vor heute) und offene ohne Datum", async () => {
    const B = await aufbau("Ohne Lohn 30 Tage");
    const heute = (await import("@/lib/berlin-date")).berlinDateString();
    const [stufeAttr, datumAttr, nameAttr, done, geplant, verloren] = Array.from({ length: 6 }, () => randomUUID());
    const [obj] = await sql`select object_id from records where id = ${await B.deal(B.k)}`;
    await sql`insert into attributes (id, object_id, slug, title, type) values
      (${stufeAttr}, ${obj.object_id}, 'stage', 'Stufe', 'status'), (${datumAttr}, ${obj.object_id}, 'move_date', 'Umzug', 'date'),
      (${nameAttr}, ${obj.object_id}, 'name', 'Name', 'text')`;
    await sql`insert into statuses (id, attribute_id, title, stage_category) values
      (${done}, ${stufeAttr}, 'Durchgeführt', 'done_unpaid'), (${geplant}, ${stufeAttr}, 'Geplant', 'booked'), (${verloren}, ${stufeAttr}, 'Verloren', 'lost')`;
    const [vera, walt, xenia] = [await B.person("Vera"), await B.person("Walt"), await B.person("Xenia")];
    const auftrag = async (name: string, datum: string | null, stufe: string, team: string[], angelegt?: string) => {
      const d = randomUUID();
      await sql`insert into records (id, object_id, created_at) values (${d}, ${obj.object_id}, ${angelegt ?? new Date().toISOString()})`;
      await sql`insert into record_values (id, record_id, attribute_id, text_value) values (${randomUUID()}, ${d}, ${stufeAttr}, ${stufe}), (${randomUUID()}, ${d}, ${nameAttr}, ${name})`;
      if (datum) await sql`insert into record_values (id, record_id, attribute_id, date_value) values (${randomUUID()}, ${d}, ${datumAttr}, ${datum})`;
      for (const p of team) await sql`insert into deal_employees (id, deal_record_id, employee_id, confirmed_at) values (gen_random_uuid()::text, ${d}, ${p}, now())`;
      return d;
    };
    const vor5 = skript.tagMinus(heute, 5);
    const offen = await auftrag("Umzug Offen", vor5, done, [vera, walt]);
    const gedeckt = await auftrag("Umzug Gedeckt", vor5, done, [xenia]);
    await auftrag("Umzug Geplant", vor5, geplant, [vera]);
    await auftrag("Umzug Grenze 30", skript.tagMinus(heute, 30), geplant, [vera]);
    await auftrag("Umzug Zu Alt", skript.tagMinus(heute, 31), done, [vera]);
    await auftrag("Umzug Heute", heute, geplant, [vera]);
    await auftrag("Umzug Verloren", vor5, verloren, [vera]);
    // Vera hat am offenen Auftrag einen alten Lohn, Xenia am gedeckten einen neuen: beide gedeckt.
    await zeile(vera, "earning", "100.00", B.k, { w: B.w, deal: offen, datum: vor5 });
    await zeile(xenia, "earning", "100.00", B.k, { w: B.w, deal: gedeckt, datum: vor5, quelle: "lohn", text: "Lohn neu" });
    // Offene Aufträge ohne Datum: vor heute angelegt zählt, heute angelegt und durchgeführt nicht.
    const gestern = new Date(Date.now() - 36 * 60 * 60 * 1000).toISOString();
    await auftrag("Ohne Datum Offen", null, geplant, [], gestern);
    await auftrag("Ohne Datum Heute", null, geplant, []);
    await auftrag("Ohne Datum Fertig", null, done, [], gestern);
    const de = (d: string) => d.split("-").reverse().join(".");
    const gelesen = await lesePlan({ ...B.env, STICHTAG: heute });
    expect(gelesen.text).toContain(
      `Aufträge der letzten 30 Tage ohne Lohnbuchung: 3\n` +
        `    Umzug Grenze 30 · ${de(skript.tagMinus(heute, 30))} · Geplant · ohne Lohn: Vera\n` +
        `    Umzug Geplant · ${de(vor5)} · Geplant · ohne Lohn: Vera\n` +
        `    Umzug Offen · ${de(vor5)} · Durchgeführt · ohne Lohn: Walt\n` +
        "    Diese Aufträge liegen vor dem Start. Nach dem Start wird ihr Lohn nicht automatisch gebucht. Falls er noch fehlt, bitte in der Akte unter Kosten nachbuchen (die Akte fragt vorher nach).\n" +
        "  Offene Aufträge ganz ohne Datum, angelegt vor heute: 1 (nur von Bedeutung, wenn sie direkt auf „Bezahlt“ gesetzt werden: dann gelten sie als alt)",
    );
    // Information, nicht im Plan-Code.
    await auftrag("Umzug Offen 2", vor5, done, [walt]);
    expect((await lesePlan({ ...B.env, STICHTAG: heute })).plan).toBe(gelesen.plan);
  });
});

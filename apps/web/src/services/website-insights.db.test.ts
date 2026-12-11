import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `attributeDeals` gegen eine Wegwerf-Datenbank: Anfrage-Nr.-Suche nur über
 * passende eingehende Nachrichten (ILIKE in SQL, REF_PATTERN als genaue Prüfung)
 * und Abbruch über `signal`. PostHog (`hogql`) ist gemockt.
 * Läuft nur mit UMSATZ_QUELLEN_TEST_DATABASE_URL (nie die Anwendungsdatenbank).
 */
const url = process.env.UMSATZ_QUELLEN_TEST_DATABASE_URL;

const held = vi.hoisted(() => ({
  client: null as { end: (opts?: { timeout?: number }) => Promise<void> } | null,
  aufrufe: [] as { query: string; signal: AbortSignal | undefined }[],
}));

vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const pg = (await import("postgres")).default;
  const schema = await import("@/db/schema");
  const client = pg(process.env.UMSATZ_QUELLEN_TEST_DATABASE_URL ?? "postgres://ungenutzt@127.0.0.1:1/x", { max: 2, onnotice: () => {} });
  held.client = client;
  return { db: drizzle(client, { schema }) };
});

vi.mock("@/services/website-analytics", async (importOriginal) => {
  const echt = await importOriginal<typeof import("@/services/website-analytics")>();
  return {
    ...echt,
    isPosthogConfigured: () => true,
    hogql: async (query: string, _values: Record<string, string | number> = {}, opts: { signal?: AbortSignal } = {}) => {
      held.aufrufe.push({ query, signal: opts.signal });
      const refs = [...query.matchAll(/'([A-Z0-9]{5,6})'/g)].map((m) => m[1]);
      return refs.map((r) => [r, `did-${r}`, "google_organisch", "kottke"]);
    },
  };
});

import { attributeDeals } from "./website-insights";

afterAll(async () => {
  const c = held.client;
  held.client = null;
  await c?.end({ timeout: 5 });
});

describe.skipIf(!url)("attributeDeals gegen Postgres", { timeout: 30_000 }, () => {
  let sql: postgres.Sql | undefined;
  const ws = randomUUID();
  const obj = randomUUID();
  const kanal = randomUUID();
  const kontakt = randomUUID();
  const d = { gross: randomUUID(), klein: randomUUID(), spaeter: randomUUID(), ausgehend: randomUUID(), ohne: randomUUID(), falsch: randomUUID() };

  beforeAll(async () => {
    sql = postgres(url!, { max: 1, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'WI Test', ${`wi-${ws}`})`;
    await sql`insert into objects (id, workspace_id, slug, singular_name, plural_name) values (${obj}, ${ws}, 'deals', 'Deal', 'Deals')`;
    await sql`insert into channel_accounts (id, workspace_id, channel_type, name, address) values (${kanal}, ${ws}, 'whatsapp', 'WA', '+494444')`;
    await sql`insert into inbox_contacts (id, workspace_id) values (${kontakt}, ${ws})`;
    for (const id of Object.values(d)) await sql`insert into records (id, object_id) values (${id}, ${obj})`;
    await nachricht(d.gross, "inbound", "Hallo, Umzug in Calw.\n\nAnfrage-Nr. 4FKV6E");
    await nachricht(d.klein, "inbound", "anfrage-nr. qx7y5");
    await nachricht(d.spaeter, "inbound", "Hallo");
    await nachricht(d.spaeter, "inbound", "Nachtrag: Anfrage-Nr. ABCDE2");
    await nachricht(d.ausgehend, "outbound", "Deine Anfrage-Nr. ZZZZZ2");
    await nachricht(d.ohne, "inbound", "Was kostet ein Keller?");
    // Enthält „Anfrage-Nr“, aber keine gültige Nummer: REF_PATTERN bleibt die genaue Prüfung.
    await nachricht(d.falsch, "inbound", "Anfrage-Nr. 0OIL1");
  }, 60_000);

  afterAll(async () => {
    if (sql) {
      await sql`delete from workspaces where id = ${ws}`;
      await sql.end({ timeout: 5 });
    }
  });

  beforeEach(() => {
    held.aufrufe = [];
  });

  async function nachricht(dealId: string, direction: "inbound" | "outbound", body: string) {
    const conv = randomUUID();
    await sql!`
      insert into inbox_conversations (id, workspace_id, channel_account_id, contact_id, deal_record_id)
      values (${conv}, ${ws}, ${kanal}, ${kontakt}, ${dealId})
    `;
    await sql!`
      insert into inbox_messages (id, workspace_id, conversation_id, direction, from_address, body)
      values (${randomUUID()}, ${ws}, ${conv}, ${direction}, '+4917', ${body})
    `;
  }

  it("findet die Anfrage-Nr. nur in passenden eingehenden Nachrichten (auch klein geschrieben)", async () => {
    const out = await attributeDeals(ws, Object.values(d));
    expect(new Map([...out].map(([k, v]) => [k, v.distinctId]))).toEqual(
      new Map([
        [d.gross, "did-4FKV6E"],
        [d.klein, "did-QX7Y5"],
        [d.spaeter, "did-ABCDE2"],
      ]),
    );
    expect(out.get(d.gross)).toMatchObject({ quelle: "google_organisch", site: "kottke", how: "anfrage_nr" });
    expect(held.aufrufe).toHaveLength(1);
    expect(held.aufrufe[0].query).not.toContain("ZZZZZ2");
  });

  it("reicht das Signal an PostHog weiter und bricht bei abgebrochenem Signal vor jeder Abfrage ab", async () => {
    const ctrl = new AbortController();
    await attributeDeals(ws, [d.gross], { signal: ctrl.signal });
    expect(held.aufrufe[0].signal).toBe(ctrl.signal);

    held.aufrufe = [];
    const weg = new AbortController();
    weg.abort(new Error("Zeitlimit"));
    await expect(attributeDeals(ws, [d.gross], { signal: weg.signal })).rejects.toThrow("Zeitlimit");
    expect(held.aufrufe).toHaveLength(0);
  });
});

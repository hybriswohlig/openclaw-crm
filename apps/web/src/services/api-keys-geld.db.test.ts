import { createHash, randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Haken „Lohn und Geld“ an einem bestehenden Schlüssel gegen eine
 * Wegwerf-Datenbank: Schlüsselwert und Typ bleiben, Workspace-Trennung,
 * widerrufene Schlüssel bleiben unverändert, doppelt kodierte Altwerte.
 * Nur mit EINSATZ_TEST_DATABASE_URL (nie die Anwendungsdatenbank).
 */
const url = process.env.EINSATZ_TEST_DATABASE_URL;

vi.mock("@/db", async () => {
  const { drizzle } = await import("drizzle-orm/postgres-js");
  const pg = (await import("postgres")).default;
  const schema = await import("@/db/schema");
  const client = pg(process.env.EINSATZ_TEST_DATABASE_URL ?? "postgres://ungenutzt@127.0.0.1:1/x", { max: 4, onnotice: () => {} });
  return { db: drizzle(client, { schema }), __client: client };
});

import { setzeApiKeyGeld, listApiKeys } from "./api-keys";
import { hasApiKeyScope, isReadOnlyApiKeyScopes } from "@/lib/api-key-scopes";

afterAll(async () => {
  const mod = (await import("@/db")) as { __client?: { end: (opts?: { timeout?: number }) => Promise<void> } };
  await mod.__client?.end({ timeout: 5 });
});

describe.skipIf(!url)("setzeApiKeyGeld auf Postgres", { timeout: 60_000 }, () => {
  let sql: postgres.Sql;
  const ws = randomUUID();
  const fremdWs = randomUUID();
  const user = randomUUID();
  const ids = { voll: randomUUID(), lesen: randomUUID(), alt: randomUUID(), fremd: randomUUID(), weg: randomUUID() };
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");

  beforeAll(async () => {
    sql = postgres(url!, { max: 2, onnotice: () => {} });
    await sql`insert into workspaces (id, name, slug) values (${ws}, 'Schlüssel', ${`s-${ws}`}), (${fremdWs}, 'Fremd', ${`f-${fremdWs}`})`;
    await sql`insert into users (id, name, email) values (${user}, 'Dario', ${`d-${user}@test.de`})`;
    const zeile = async (id: string, w: string, scopes: unknown, widerrufen = false) => {
      await sql`insert into api_keys (id, key_prefix, key_hash, name, workspace_id, user_id, scopes, revoked_at)
        values (${id}, 'oc_sk_abc...', ${hash(id)}, ${`Schlüssel ${id.slice(0, 4)}`}, ${w}, ${user}, ${sql.json(scopes as never)}, ${widerrufen ? new Date() : null})`;
    };
    await zeile(ids.voll, ws, ["*"]);
    await zeile(ids.lesen, ws, ["read"]);
    // Produktion: jsonb-String statt Array.
    await zeile(ids.alt, ws, '["*"]');
    await zeile(ids.fremd, fremdWs, ["*"]);
    await zeile(ids.weg, ws, ["*"], true);
  });

  afterAll(async () => {
    await sql`delete from api_keys where workspace_id in (${ws}, ${fremdWs})`;
    await sql`delete from users where id = ${user}`;
    await sql`delete from workspaces where id in (${ws}, ${fremdWs})`;
    await sql.end({ timeout: 5 });
  });

  async function roh(id: string) {
    const [r] = await sql`select key_hash, key_prefix, scopes, revoked_at from api_keys where id = ${id}`;
    return r;
  }

  it("setzt und entfernt den Haken, Schlüsselwert und Typ bleiben", async () => {
    const an = await setzeApiKeyGeld(ids.voll, ws, true);
    expect(an?.scopes).toEqual(["*", "geld"]);
    let r = await roh(ids.voll);
    expect(r.key_hash).toBe(hash(ids.voll));
    expect(r.key_prefix).toBe("oc_sk_abc...");
    expect(Array.isArray(r.scopes)).toBe(true);
    expect(hasApiKeyScope(r.scopes, "geld")).toBe(true);
    expect(isReadOnlyApiKeyScopes(r.scopes)).toBe(false);

    // Zweimal setzen ändert nichts mehr.
    expect((await setzeApiKeyGeld(ids.voll, ws, true))?.scopes).toEqual(["*", "geld"]);

    expect((await setzeApiKeyGeld(ids.voll, ws, false))?.scopes).toEqual(["*"]);
    r = await roh(ids.voll);
    expect(r.scopes).toEqual(["*"]);
  });

  it("Nur-Lese-Schlüssel bleibt nur lesen", async () => {
    expect((await setzeApiKeyGeld(ids.lesen, ws, true))?.scopes).toEqual(["read", "geld"]);
    expect(isReadOnlyApiKeyScopes((await roh(ids.lesen)).scopes)).toBe(true);
    expect((await setzeApiKeyGeld(ids.lesen, ws, false))?.scopes).toEqual(["read"]);
  });

  it("doppelt kodierter Altwert wird ein echtes Array, voll bleibt voll", async () => {
    expect((await setzeApiKeyGeld(ids.alt, ws, true))?.scopes).toEqual(["*", "geld"]);
    const r = await roh(ids.alt);
    expect(r.scopes).toEqual(["*", "geld"]);
  });

  it("fremder Workspace und widerrufener Schlüssel: null, nichts geändert", async () => {
    expect(await setzeApiKeyGeld(ids.fremd, ws, true)).toBeNull();
    expect((await roh(ids.fremd)).scopes).toEqual(["*"]);
    expect(await setzeApiKeyGeld(ids.weg, ws, true)).toBeNull();
    expect((await roh(ids.weg)).scopes).toEqual(["*"]);
    expect(await setzeApiKeyGeld(randomUUID(), ws, true)).toBeNull();
  });

  it("die Liste zeigt den Haken", async () => {
    await setzeApiKeyGeld(ids.lesen, ws, true);
    const liste = await listApiKeys(ws);
    const zeile = liste.find((k) => k.id === ids.lesen);
    expect(zeile?.scopes).toEqual(["read", "geld"]);
    expect(liste.some((k) => k.id === ids.fremd || k.id === ids.weg)).toBe(false);
  });
});

import { readFileSync } from "node:fs";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const sql = readFileSync(new URL("./0073_geld_lohn.sql", import.meta.url), "utf8");
const schritte = sql.split("--> statement-breakpoint").map((s) => s.trim()).filter(Boolean);

describe("Migration 0073 Geld und Lohn (Text)", () => {
  it("nur additiv und idempotent", () => {
    expect(sql).not.toMatch(/\bDROP\b/i);
    const ohneFk = sql.replace(/ON (DELETE|UPDATE) (CASCADE|SET NULL|RESTRICT)/g, "");
    expect(ohneFk).not.toMatch(/\bDELETE\b/i);
    expect(ohneFk).not.toMatch(/\bUPDATE\b/i);
    for (const zeile of sql.split("\n")) {
      if (/^\s*CREATE (UNIQUE )?INDEX/.test(zeile)) expect(zeile).toMatch(/INDEX IF NOT EXISTS/);
      if (/^\s*CREATE TABLE/.test(zeile)) expect(zeile).toContain("CREATE TABLE IF NOT EXISTS");
      if (/^\s*ALTER TABLE/.test(zeile)) expect(zeile).toMatch(/ADD COLUMN IF NOT EXISTS/);
    }
  });

  it("steht im Journal als idx 73", () => {
    const journal = JSON.parse(readFileSync(new URL("./meta/_journal.json", import.meta.url), "utf8"));
    expect(journal.entries.find((e: { idx: number }) => e.idx === 73)).toMatchObject({ tag: "0073_geld_lohn" });
    const idx = journal.entries.map((e: { idx: number }) => e.idx);
    expect(new Set(idx).size).toBe(idx.length);
  });
});

const url = process.env.EINSATZ_TEST_DATABASE_URL;

describe.skipIf(!url)("Migration 0073 Geld und Lohn (DB)", () => {
  let db: postgres.Sql;
  const schema = `m0073_${Date.now().toString(36)}`;
  const lauf = async () => {
    for (const s of schritte) await db.unsafe(s);
  };

  beforeAll(async () => {
    db = postgres(url!, { max: 1, onnotice: () => {} });
    await db.unsafe(`CREATE SCHEMA ${schema}`);
    await db.unsafe(`SET search_path TO ${schema}`);
    await db.unsafe(`
      CREATE TABLE workspaces (id text PRIMARY KEY);
      CREATE TABLE records (id text PRIMARY KEY);
      CREATE TABLE employees (id text PRIMARY KEY);
      CREATE TABLE payments (id text PRIMARY KEY);
      CREATE TABLE expenses (id text PRIMARY KEY);
      CREATE TABLE employee_ledger (id text PRIMARY KEY, employee_id text, deal_record_id text);
      CREATE TABLE deal_employees (id text PRIMARY KEY);
      INSERT INTO workspaces VALUES ('w1'); INSERT INTO records VALUES ('d1'); INSERT INTO employees VALUES ('e1');
    `);
    await lauf();
    await lauf();
  });

  afterAll(async () => {
    await db?.unsafe(`DROP SCHEMA ${schema} CASCADE`);
    await db?.end();
  });

  it("zweite aktive Lohnzeile je Person und Auftrag wird abgelehnt", async () => {
    await db.unsafe(`INSERT INTO employee_ledger (id, employee_id, deal_record_id, quelle) VALUES ('l1','e1','d1','lohn')`);
    await expect(db.unsafe(`INSERT INTO employee_ledger (id, employee_id, deal_record_id, quelle) VALUES ('l2','e1','d1','lohn')`)).rejects.toThrow();
    await db.unsafe(`UPDATE employee_ledger SET storniert_von_id = 'x' WHERE id = 'l1'`);
    await db.unsafe(`INSERT INTO employee_ledger (id, employee_id, deal_record_id, quelle) VALUES ('l3','e1','d1','lohn')`);
  });

  it("Geldort person braucht employee_id, andere Arten nicht", async () => {
    await expect(db.unsafe(`INSERT INTO geldorte (id, workspace_id, operating_company_id, art, name) VALUES ('g1','w1','d1','person','x')`)).rejects.toThrow();
    await db.unsafe(`INSERT INTO geldorte (id, workspace_id, operating_company_id, art, name) VALUES ('g2','w1','d1','bank','FINOM')`);
  });

  it("Umbuchung braucht mindestens einen Ort und zwei verschiedene", async () => {
    await expect(db.unsafe(`INSERT INTO geld_umbuchungen (id, workspace_id, datum, betrag_cents, art) VALUES ('u1','w1','2026-01-01',100,'sonstiges')`)).rejects.toThrow(/geld_umbuchungen_orte_check/);
    await expect(db.unsafe(`INSERT INTO geld_umbuchungen (id, workspace_id, datum, betrag_cents, von_geldort_id, nach_geldort_id, art) VALUES ('u2','w1','2026-01-01',100,'g2','g2','sonstiges')`)).rejects.toThrow(/geld_umbuchungen_verschieden_check/);
    await db.unsafe(`INSERT INTO geld_umbuchungen (id, workspace_id, datum, betrag_cents, von_geldort_id, art) VALUES ('u3','w1','2026-01-01',100,'g2','abhebung')`);
  });
});

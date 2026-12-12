import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sql = readFileSync(new URL("./0075_ausgaben_aufteilung.sql", import.meta.url), "utf8");

describe("Migration 0075 Aufteilung, Storno und Import von Ausgaben", () => {
  it("nur additiv und idempotent, nichts gelöscht oder geändert", () => {
    expect(sql.replace(/ON DELETE (CASCADE|SET NULL|RESTRICT)/g, "")).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE|RENAME)\b/i);
    for (const zeile of sql.split("\n")) {
      if (/^\s*CREATE (UNIQUE )?(TABLE|INDEX)/.test(zeile)) expect(zeile).toContain("IF NOT EXISTS");
      if (/^\s*ALTER TABLE .* ADD COLUMN/.test(zeile)) expect(zeile).toContain("ADD COLUMN IF NOT EXISTS");
    }
    expect(sql.split("--> statement-breakpoint").length).toBeGreaterThan(5);
  });

  it("legt Anteile, Storno-Verweis und Import-Prüfsummen an", () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "expense_allocations"');
    expect(sql).toContain('"expense_id" text NOT NULL REFERENCES "expenses"("id") ON DELETE CASCADE');
    expect(sql).toContain('CONSTRAINT "expense_allocations_betrag_check" CHECK ("betrag_cents" <> 0)');
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "expense_allocations_expense_deal_uq"');
    expect(sql).toContain('ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "storno_von_expense_id" text REFERENCES "expenses"("id") ON DELETE RESTRICT');
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "expenses_storno_von_uniq"');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "geld_import_zeilen"');
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "geld_import_zeilen_pruefsumme_uq"');
  });

  it("steht im Journal als idx 75", () => {
    const journal = JSON.parse(readFileSync(new URL("./meta/_journal.json", import.meta.url), "utf8"));
    expect(journal.entries.find((e: { idx: number }) => e.idx === 75)).toMatchObject({ tag: "0075_ausgaben_aufteilung" });
    const idx = journal.entries.map((e: { idx: number }) => e.idx);
    expect(new Set(idx).size).toBe(idx.length);
  });
});

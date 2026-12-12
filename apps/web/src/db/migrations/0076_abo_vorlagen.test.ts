import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sql = readFileSync(new URL("./0076_abo_vorlagen.sql", import.meta.url), "utf8");

describe("Migration 0076 Abo-Vorlagen", () => {
  it("nur additiv und idempotent, nichts gelöscht oder geändert", () => {
    expect(sql.replace(/ON DELETE (CASCADE|SET NULL|RESTRICT)/g, "")).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE|RENAME)\b/i);
    for (const zeile of sql.split("\n")) {
      if (/^\s*CREATE (UNIQUE )?(TABLE|INDEX)/.test(zeile)) expect(zeile).toContain("IF NOT EXISTS");
      if (/^\s*ALTER TABLE .* ADD COLUMN/.test(zeile)) expect(zeile).toContain("ADD COLUMN IF NOT EXISTS");
      expect(zeile).not.toMatch(/ALTER TABLE .* (ALTER|DROP) COLUMN/);
    }
    expect(sql.split("--> statement-breakpoint").length).toBeGreaterThan(5);
  });

  it("legt Vorlagen, Übersprungenes und den Verweis an der Ausgabe an", () => {
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "ausgabe_vorlagen"');
    expect(sql).toContain('"geldort_id" text NOT NULL REFERENCES "geldorte"("id") ON DELETE RESTRICT');
    expect(sql).toContain(`CHECK ("rhythmus" IN ('monatlich','jaehrlich'))`);
    expect(sql).toContain('CHECK ("tag" BETWEEN 1 AND 31)');
    // Fixwelle 1 W1/K6: erste Fälligkeit frühestens ab diesem Tag; auch für eine Datenbank mit der ersten Fassung von 0076.
    expect(sql).toContain('"gilt_ab" date NOT NULL DEFAULT CURRENT_DATE');
    expect(sql).toContain('ALTER TABLE "ausgabe_vorlagen" ADD COLUMN IF NOT EXISTS "gilt_ab" date NOT NULL DEFAULT CURRENT_DATE');
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "ausgabe_vorlagen_uebersprungen"');
    expect(sql).toContain('CREATE UNIQUE INDEX IF NOT EXISTS "ausgabe_vorlagen_uebersprungen_uq"');
    expect(sql).toContain('WHERE "zurueckgenommen_am" IS NULL');
    expect(sql).toContain('ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "vorlage_id" text REFERENCES "ausgabe_vorlagen"("id") ON DELETE RESTRICT');
    expect(sql).toContain('ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "vorlage_zeitraum" text');
  });

  it("steht im Journal als idx 76 nach 0075", () => {
    const journal = JSON.parse(readFileSync(new URL("./meta/_journal.json", import.meta.url), "utf8"));
    const e76 = journal.entries.find((e: { idx: number }) => e.idx === 76);
    const e75 = journal.entries.find((e: { idx: number }) => e.idx === 75);
    expect(e76).toMatchObject({ tag: "0076_abo_vorlagen" });
    expect(e76.when).toBeGreaterThan(e75.when);
    const idx = journal.entries.map((e: { idx: number }) => e.idx);
    expect(new Set(idx).size).toBe(idx.length);
  });
});

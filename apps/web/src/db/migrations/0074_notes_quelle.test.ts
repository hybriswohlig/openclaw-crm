import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sql = readFileSync(new URL("./0074_notes_quelle.sql", import.meta.url), "utf8");

describe("Migration 0074 Quelle der Notizen (Text)", () => {
  it("nur zwei neue Spalten und eine Prüfung, idempotent, nichts gelöscht", () => {
    expect(sql).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE)\b/i);
    expect(sql).toContain(`ALTER TABLE "notes" ADD COLUMN IF NOT EXISTS "source" text DEFAULT 'mensch' NOT NULL;`);
    expect(sql).toContain('ALTER TABLE "notes" ADD COLUMN IF NOT EXISTS "author_name" text;');
    expect(sql).toContain("WHERE conname = 'notes_source_check'");
  });

  it("steht im Journal als idx 74", () => {
    const journal = JSON.parse(readFileSync(new URL("./meta/_journal.json", import.meta.url), "utf8"));
    expect(journal.entries.find((e: { idx: number }) => e.idx === 74)).toMatchObject({ tag: "0074_notes_quelle" });
    const idx = journal.entries.map((e: { idx: number }) => e.idx);
    expect(new Set(idx).size).toBe(idx.length);
  });
});

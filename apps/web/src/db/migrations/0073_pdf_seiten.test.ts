import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sql = readFileSync(new URL("./0073_pdf_seiten.sql", import.meta.url), "utf8");

describe("Migration 0073 PDF-Seiten (Cache)", () => {
  it("legt nur die Cache-Tabelle an, idempotent, nichts gelöscht", () => {
    expect(sql.replace(/ON DELETE CASCADE/g, "")).not.toMatch(/\b(DROP|DELETE|UPDATE|TRUNCATE|ALTER)\b/i);
    expect(sql).toContain('CREATE TABLE IF NOT EXISTS "inbox_attachment_pdf_pages"');
    expect(sql).toContain('REFERENCES "inbox_message_attachments"("id") ON DELETE CASCADE');
    expect(sql).toContain('CONSTRAINT "inbox_attachment_pdf_pages_page_uniq" UNIQUE ("attachment_id", "page_number")');
    expect(sql).toContain('CREATE INDEX IF NOT EXISTS "inbox_attachment_pdf_pages_attachment_idx"');
  });

  it("steht im Journal als idx 73", () => {
    const journal = JSON.parse(readFileSync(new URL("./meta/_journal.json", import.meta.url), "utf8"));
    expect(journal.entries.find((e: { idx: number }) => e.idx === 73)).toMatchObject({ tag: "0073_pdf_seiten" });
    const idx = journal.entries.map((e: { idx: number }) => e.idx);
    expect(new Set(idx).size).toBe(idx.length);
    expect(journal.entries.at(-1).idx).toBe(73);
  });
});

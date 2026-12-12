import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/db", () => ({ db: {} }));

const { personalkostenFilter, personalkostenJeAuftrag } = await import("./auftragskosten");

describe("personalkostenFilter", () => {
  it("Lohn und Sachbezug, Erstattung nur ohne Ausgabe, kein Filter auf Storno", () => {
    const q = new PgDialect().sqlToQuery(personalkostenFilter());
    expect(q.sql.startsWith(
      `(("employee_ledger"."kind" in ($1, $2) or ("employee_ledger"."kind" = $3 and "employee_ledger"."expense_id" is null)) and NOT coalesce(`
    )).toBe(true);
    expect(q.params).toEqual(["earning", "in_kind", "reimbursement"]);
    expect(q.sql).not.toContain("storniert_von_id");
  });

  it("lässt die Altsaldo-Kette weg (Übertrag, Start-Gegenbuchung, Korrektur auf einen Übertrag), null-sicher", () => {
    const q = new PgDialect().sqlToQuery(personalkostenFilter());
    const kette = q.sql.replace(/\s+/g, " ");
    expect(kette).toContain(`"employee_ledger"."quelle" = 'uebertrag'`);
    expect(kette).toContain(`("employee_ledger"."ersetzt_id" IS NULL AND "employee_ledger"."deal_record_id" IS NULL)`);
    expect(kette).toContain(`EXISTS (SELECT 1 FROM employee_ledger u WHERE u.id = "employee_ledger"."ersetzt_id" AND u.quelle = 'uebertrag')`);
    expect(kette).toContain(", false))");
  });

  it("ohne Aufträge keine Abfrage", async () => {
    expect(await personalkostenJeAuftrag("w1", [])).toEqual(new Map());
  });
});

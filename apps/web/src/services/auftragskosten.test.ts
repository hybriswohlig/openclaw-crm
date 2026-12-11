import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/db", () => ({ db: {} }));

const { personalkostenFilter, personalkostenJeAuftrag } = await import("./auftragskosten");

describe("personalkostenFilter", () => {
  it("Lohn und Sachbezug, Erstattung nur ohne Ausgabe, kein Filter auf Storno", () => {
    const q = new PgDialect().sqlToQuery(personalkostenFilter());
    expect(q.sql).toBe(
      `("employee_ledger"."kind" in ($1, $2) or ("employee_ledger"."kind" = $3 and "employee_ledger"."expense_id" is null))`
    );
    expect(q.params).toEqual(["earning", "in_kind", "reimbursement"]);
    expect(q.sql).not.toContain("storniert_von_id");
  });

  it("ohne Aufträge keine Abfrage", async () => {
    expect(await personalkostenJeAuftrag("w1", [])).toEqual(new Map());
  });
});

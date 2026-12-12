import { PgDialect } from "drizzle-orm/pg-core";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/db", () => ({ db: {} }));

const { ausgabenJeAuftrag, personalkostenFilter, personalkostenJeAuftrag } = await import("./auftragskosten");

describe("personalkostenFilter", () => {
  it("Lohn, Erstattung nur ohne Ausgabe, kein Sachbezug, kein Filter auf Storno", () => {
    const q = new PgDialect().sqlToQuery(personalkostenFilter());
    expect(q.sql).toBe(
      `("employee_ledger"."kind" = $1 or ("employee_ledger"."kind" = $2 and "employee_ledger"."expense_id" is null))`
    );
    expect(q.params).toEqual(["earning", "reimbursement"]);
    expect(q.params).not.toContain("in_kind");
    expect(q.sql).not.toContain("storniert_von_id");
  });

  it("ohne Aufträge keine Abfrage", async () => {
    expect(await personalkostenJeAuftrag("w1", [])).toEqual(new Map());
    expect(await ausgabenJeAuftrag("w1", [])).toEqual(new Map());
  });
});

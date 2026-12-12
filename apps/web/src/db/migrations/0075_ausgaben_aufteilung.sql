-- Lohn und Geld P1b: Aufteilung einer Ausgabe auf mehrere Aufträge (Entwurf 3.6),
-- Storno einer Ausgabe als Gegenbuchung und Prüfsummen des Imports (Entwurf 5.3).
-- Von Hand, idempotent, nur additiv. Läuft nach 0074.

CREATE TABLE IF NOT EXISTS "expense_allocations" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "expense_id" text NOT NULL REFERENCES "expenses"("id") ON DELETE CASCADE,
  "deal_record_id" text NOT NULL REFERENCES "records"("id"),
  "betrag_cents" integer NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "expense_allocations_betrag_check" CHECK ("betrag_cents" <> 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "expense_allocations_expense_deal_uq" ON "expense_allocations" ("expense_id", "deal_record_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "expense_allocations_deal_idx" ON "expense_allocations" ("deal_record_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "expense_allocations_workspace_idx" ON "expense_allocations" ("workspace_id");
--> statement-breakpoint

ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "storno_von_expense_id" text REFERENCES "expenses"("id") ON DELETE SET NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "expenses_storno_von_uniq" ON "expenses" ("storno_von_expense_id") WHERE "storno_von_expense_id" IS NOT NULL;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "geld_import_zeilen" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "pruefsumme" text NOT NULL,
  "art" text NOT NULL,
  "ziel_id" text NOT NULL,
  "created_by" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "geld_import_zeilen_art_check" CHECK ("art" IN ('einnahme','ausgabe','auszahlung','umbuchung'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "geld_import_zeilen_pruefsumme_uq" ON "geld_import_zeilen" ("workspace_id", "pruefsumme");

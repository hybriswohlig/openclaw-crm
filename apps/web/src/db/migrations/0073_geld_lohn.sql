-- Lohn und Geld P1a: Geldorte, Umbuchungen, Zuordnung Auszahlung zu Forderung,
-- Zusatzspalten. Von Hand, idempotent, nur additiv.

CREATE TABLE IF NOT EXISTS "geldorte" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "operating_company_id" text NOT NULL REFERENCES "records"("id") ON DELETE RESTRICT,
  "art" text NOT NULL,
  "name" text NOT NULL,
  "liegt_bei_employee_id" text REFERENCES "employees"("id") ON DELETE SET NULL,
  "liegt_bei_text" text,
  "employee_id" text REFERENCES "employees"("id") ON DELETE RESTRICT,
  "startbestand_cents" integer NOT NULL DEFAULT 0,
  "start_datum" date NOT NULL DEFAULT CURRENT_DATE,
  "gebuehr_prozent" numeric(5,2),
  "aktiv" boolean NOT NULL DEFAULT true,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "geldorte_art_check" CHECK ("art" IN ('bank','paypal','bar','person','inhaber','fremdkonto')),
  CONSTRAINT "geldorte_person_check" CHECK (("art" = 'person') = ("employee_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "geldorte_workspace_idx" ON "geldorte" ("workspace_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "geldorte_person_uq" ON "geldorte" ("operating_company_id", "employee_id") WHERE "art" = 'person';
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "geld_umbuchungen" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "datum" date NOT NULL,
  "betrag_cents" integer NOT NULL,
  "von_geldort_id" text REFERENCES "geldorte"("id") ON DELETE RESTRICT,
  "nach_geldort_id" text REFERENCES "geldorte"("id") ON DELETE RESTRICT,
  "art" text NOT NULL,
  "notiz" text,
  "payment_id" text REFERENCES "payments"("id") ON DELETE SET NULL,
  "storniert_von_id" text REFERENCES "geld_umbuchungen"("id") ON DELETE SET NULL,
  "created_by" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "geld_umbuchungen_art_check" CHECK ("art" IN ('abhebung','einzahlung','abgabe','inhaber','firmenausgleich','sonstiges','storno')),
  CONSTRAINT "geld_umbuchungen_orte_check" CHECK ("von_geldort_id" IS NOT NULL OR "nach_geldort_id" IS NOT NULL),
  CONSTRAINT "geld_umbuchungen_verschieden_check" CHECK ("von_geldort_id" IS DISTINCT FROM "nach_geldort_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "geld_umbuchungen_workspace_idx" ON "geld_umbuchungen" ("workspace_id", "datum");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "ledger_zuordnungen" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "auszahlung_id" text NOT NULL REFERENCES "employee_ledger"("id") ON DELETE RESTRICT,
  "forderung_id" text NOT NULL REFERENCES "employee_ledger"("id") ON DELETE RESTRICT,
  "betrag_cents" integer NOT NULL,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "ledger_zuordnungen_betrag_check" CHECK ("betrag_cents" > 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ledger_zuordnungen_auszahlung_idx" ON "ledger_zuordnungen" ("auszahlung_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ledger_zuordnungen_forderung_idx" ON "ledger_zuordnungen" ("forderung_id");
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "lohn_einstellungen" (
  "operating_company_id" text PRIMARY KEY REFERENCES "records"("id") ON DELETE CASCADE,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "spritgeld_cents" integer NOT NULL DEFAULT 1500,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint

ALTER TABLE "employee_ledger" ADD COLUMN IF NOT EXISTS "quelle" text;
--> statement-breakpoint
ALTER TABLE "employee_ledger" ADD COLUMN IF NOT EXISTS "basis" jsonb;
--> statement-breakpoint
ALTER TABLE "employee_ledger" ADD COLUMN IF NOT EXISTS "storniert_von_id" text;
--> statement-breakpoint
ALTER TABLE "employee_ledger" ADD COLUMN IF NOT EXISTS "ersetzt_id" text;
--> statement-breakpoint
ALTER TABLE "employee_ledger" ADD COLUMN IF NOT EXISTS "expense_id" text;
--> statement-breakpoint
ALTER TABLE "employee_ledger" ADD COLUMN IF NOT EXISTS "geldort_id" text REFERENCES "geldorte"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "employee_ledger" ADD COLUMN IF NOT EXISTS "pruefen" text;
--> statement-breakpoint
ALTER TABLE "employee_ledger" ADD COLUMN IF NOT EXISTS "sammel_id" text;
--> statement-breakpoint
ALTER TABLE "employee_ledger" ADD COLUMN IF NOT EXISTS "erhalten_ueber_employee_id" text REFERENCES "employees"("id") ON DELETE SET NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "employee_ledger_lohn_uq" ON "employee_ledger" ("employee_id", "deal_record_id") WHERE "quelle" = 'lohn' AND "storniert_von_id" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "employee_ledger_spritgeld_uq" ON "employee_ledger" ("employee_id", "deal_record_id") WHERE "quelle" = 'spritgeld' AND "storniert_von_id" IS NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "employee_ledger_sammel_idx" ON "employee_ledger" ("sammel_id") WHERE "sammel_id" IS NOT NULL;
--> statement-breakpoint

ALTER TABLE "payments" ADD COLUMN IF NOT EXISTS "geldort_id" text REFERENCES "geldorte"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "geldort_id" text REFERENCES "geldorte"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "bezahlt_von_employee_id" text REFERENCES "employees"("id") ON DELETE SET NULL;
--> statement-breakpoint

ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "lohnart" text NOT NULL DEFAULT 'stunden';
--> statement-breakpoint
ALTER TABLE "employees" ADD COLUMN IF NOT EXISTS "pauschale_cents" integer;
--> statement-breakpoint
ALTER TABLE "deal_employees" ADD COLUMN IF NOT EXISTS "lohnart_override" text;
--> statement-breakpoint
ALTER TABLE "deal_employees" ADD COLUMN IF NOT EXISTS "pauschale_override_cents" integer;
--> statement-breakpoint
ALTER TABLE "deal_employees" ADD COLUMN IF NOT EXISTS "ist_gefahren" boolean NOT NULL DEFAULT false;

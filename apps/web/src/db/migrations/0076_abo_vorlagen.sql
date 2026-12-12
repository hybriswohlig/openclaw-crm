-- Lohn und Geld P4: Abo-Vorlagen für wiederkehrende Ausgaben (stand.md Punkt 11).
-- Keine automatische Buchung: das Büro bucht eine fällige Vorlage über die
-- Ausgabe, die gebuchte Ausgabe merkt sich Vorlage und Zeitraum. Übersprungene
-- Zeiträume stehen in einer eigenen Tabelle (zurücknehmen setzt einen Zeitpunkt,
-- nichts wird gelöscht). Von Hand, idempotent, nur additiv. Läuft nach 0075.

CREATE TABLE IF NOT EXISTS "ausgabe_vorlagen" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "betrag_cents" integer NOT NULL,
  "kategorie" text NOT NULL,
  "geldort_id" text NOT NULL REFERENCES "geldorte"("id") ON DELETE RESTRICT,
  "operating_company_id" text NOT NULL REFERENCES "records"("id") ON DELETE RESTRICT,
  "rhythmus" text NOT NULL,
  "tag" integer NOT NULL,
  "monat" integer,
  "notiz" text,
  "aktiv" boolean NOT NULL DEFAULT true,
  "gilt_ab" date NOT NULL DEFAULT CURRENT_DATE,
  "created_by" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "updated_at" timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT "ausgabe_vorlagen_betrag_check" CHECK ("betrag_cents" > 0),
  CONSTRAINT "ausgabe_vorlagen_rhythmus_check" CHECK ("rhythmus" IN ('monatlich','jaehrlich')),
  CONSTRAINT "ausgabe_vorlagen_tag_check" CHECK ("tag" BETWEEN 1 AND 31),
  CONSTRAINT "ausgabe_vorlagen_monat_check" CHECK (("rhythmus" = 'monatlich' AND "monat" IS NULL) OR ("rhythmus" = 'jaehrlich' AND "monat" BETWEEN 1 AND 12))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ausgabe_vorlagen_workspace_idx" ON "ausgabe_vorlagen" ("workspace_id");
--> statement-breakpoint
-- Erste Fälligkeit frühestens ab diesem Tag (Fixwelle 1); auch für eine Datenbank mit der ersten Fassung dieser Migration.
ALTER TABLE "ausgabe_vorlagen" ADD COLUMN IF NOT EXISTS "gilt_ab" date NOT NULL DEFAULT CURRENT_DATE;
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "ausgabe_vorlagen_uebersprungen" (
  "id" text PRIMARY KEY,
  "workspace_id" text NOT NULL REFERENCES "workspaces"("id") ON DELETE CASCADE,
  "vorlage_id" text NOT NULL REFERENCES "ausgabe_vorlagen"("id") ON DELETE RESTRICT,
  "zeitraum" text NOT NULL,
  "created_by" text,
  "created_at" timestamptz NOT NULL DEFAULT now(),
  "zurueckgenommen_am" timestamptz,
  CONSTRAINT "ausgabe_vorlagen_uebersprungen_zeitraum_check" CHECK ("zeitraum" ~ '^[0-9]{4}(-[0-9]{2})?$')
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ausgabe_vorlagen_uebersprungen_uq" ON "ausgabe_vorlagen_uebersprungen" ("vorlage_id", "zeitraum") WHERE "zurueckgenommen_am" IS NULL;
--> statement-breakpoint

ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "vorlage_id" text REFERENCES "ausgabe_vorlagen"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "expenses" ADD COLUMN IF NOT EXISTS "vorlage_zeitraum" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "expenses_vorlage_idx" ON "expenses" ("vorlage_id", "vorlage_zeitraum") WHERE "vorlage_id" IS NOT NULL;

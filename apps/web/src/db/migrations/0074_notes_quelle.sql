-- Updates je Lead: jede Notiz weiß, wer sie geschrieben hat (Mensch, Bot über
-- API-Schlüssel oder MCP, System wie der Nachfass) und unter welchem Namen
-- ("Grok Bot"). Von Hand, idempotent und nur additiv. Läuft nach 0072.
ALTER TABLE "notes" ADD COLUMN IF NOT EXISTS "source" text DEFAULT 'mensch' NOT NULL;
--> statement-breakpoint
ALTER TABLE "notes" ADD COLUMN IF NOT EXISTS "author_name" text;
--> statement-breakpoint
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notes_source_check' AND conrelid = '"notes"'::regclass) THEN
    ALTER TABLE "notes" ADD CONSTRAINT "notes_source_check"
      CHECK ("source" IN ('mensch', 'bot', 'system'));
  END IF;
END $$;

-- Gerasterte JPEG-Seiten von Kunden-PDFs (Fotoanalyse, Akte). Das Roh-PDF
-- bleibt in inbox_message_attachments. Nur additiv, nichts wird gelöscht.
-- Von Hand anlegen; dieser Lauf führt die Migration nicht aus.
CREATE TABLE IF NOT EXISTS "inbox_attachment_pdf_pages" (
  "id" text PRIMARY KEY,
  "attachment_id" text NOT NULL REFERENCES "inbox_message_attachments"("id") ON DELETE CASCADE,
  "page_number" integer NOT NULL,
  "file_name" text NOT NULL,
  "mime_type" text NOT NULL,
  "file_size" integer NOT NULL,
  "file_content" text NOT NULL,
  "width" integer NOT NULL,
  "height" integer NOT NULL,
  "page_count" integer NOT NULL,
  "render_version" integer NOT NULL,
  "created_at" timestamp NOT NULL DEFAULT now(),
  CONSTRAINT "inbox_attachment_pdf_pages_page_uniq" UNIQUE ("attachment_id", "page_number")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_attachment_pdf_pages_attachment_idx"
  ON "inbox_attachment_pdf_pages" ("attachment_id");

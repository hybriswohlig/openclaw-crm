import { index, integer, pgTable, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { inboxMessageAttachments } from "./inbox";

// Gerasterte Seiten eines Kunden-PDFs. Das Roh-PDF bleibt der Anhang;
// diese Zeilen sind der Cache (Anhang + Seite), damit der Cron und die
// Akte nicht bei jedem Lauf neu zeichnen. Migration 0073, nur additiv.
export const inboxAttachmentPdfPages = pgTable(
  "inbox_attachment_pdf_pages",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    attachmentId: text("attachment_id")
      .notNull()
      .references(() => inboxMessageAttachments.id, { onDelete: "cascade" }),
    /** 1-basiert. 0 = das PDF wurde gerastert und hat keine brauchbare Seite. */
    pageNumber: integer("page_number").notNull(),
    fileName: text("file_name").notNull(),
    mimeType: text("mime_type").notNull(),
    fileSize: integer("file_size").notNull(),
    fileContent: text("file_content").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    /** Wie viele Seiten dieser Lauf gespeichert hat (0 = leer gerastert). */
    pageCount: integer("page_count").notNull(),
    renderVersion: integer("render_version").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("inbox_attachment_pdf_pages_page_uniq").on(table.attachmentId, table.pageNumber),
    index("inbox_attachment_pdf_pages_attachment_idx").on(table.attachmentId),
  ],
);

/**
 * Cache der gerasterten PDF-Seiten, eine Zeile je Anhang und Seite.
 * Fehlt die Tabelle noch (Migration 0073), wird gerastert und nicht
 * gespeichert — der Lauf bricht daran nicht ab.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import { db } from "@/db";
import { inboxAttachmentPdfPages } from "@/db/schema/pdf-pages";
import { inboxMessageAttachments, inboxMessages } from "@/db/schema/inbox";
import {
  PDF_RENDER_VERSION,
  istPdfMime,
  pdfSeitenName,
  pdfSeitenRastern,
  type GecachteSeitenZeile,
} from "./pdf-seiten";

export interface PdfAnhang {
  id: string;
  fileName: string;
  mimeType: string;
  fileContent: string;
}

export interface PdfKachel {
  id: string;
  parentId: string;
  page: number;
  fileName: string;
  mimeType: "image/jpeg";
  fileSize: number;
  createdAt: string;
  url: string;
}

/** `leer` = noch nie gerastert. Ein Array (auch leer) ist ein Treffer. */
export type CacheStand = "fehlt" | "leer" | GecachteSeitenZeile[];

interface GespeicherteSeite extends GecachteSeitenZeile {
  width: number;
  height: number;
}

export interface PdfSeitenSpeicher {
  lesen(attachmentId: string): Promise<CacheStand>;
  schreiben(attachmentId: string, seiten: readonly GespeicherteSeite[]): Promise<void>;
}

let tabelleGemeldet = false;

export function tabelleFehlt(err: unknown): boolean {
  const e = err as { code?: string; cause?: { code?: string } };
  if (e?.code === "42P01" || e?.cause?.code === "42P01") return true;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("42P01") || (msg.includes("inbox_attachment_pdf_pages") && /does not exist|existiert nicht/i.test(msg));
}

function meldeFehlendeTabelle(): void {
  if (tabelleGemeldet) return;
  tabelleGemeldet = true;
  console.warn("[pdf-seiten] Tabelle inbox_attachment_pdf_pages fehlt, Seiten werden nicht zwischengespeichert");
}

export const dbSpeicher: PdfSeitenSpeicher = {
  async lesen(attachmentId) {
    try {
      const rows = await db
        .select({
          pageNumber: inboxAttachmentPdfPages.pageNumber,
          fileName: inboxAttachmentPdfPages.fileName,
          mimeType: inboxAttachmentPdfPages.mimeType,
          fileSize: inboxAttachmentPdfPages.fileSize,
          fileContent: inboxAttachmentPdfPages.fileContent,
          pageCount: inboxAttachmentPdfPages.pageCount,
          renderVersion: inboxAttachmentPdfPages.renderVersion,
        })
        .from(inboxAttachmentPdfPages)
        .where(
          and(
            eq(inboxAttachmentPdfPages.attachmentId, attachmentId),
            eq(inboxAttachmentPdfPages.renderVersion, PDF_RENDER_VERSION),
          ),
        )
        .orderBy(asc(inboxAttachmentPdfPages.pageNumber));
      if (rows.length === 0) return "leer";
      if (rows.length === 1 && rows[0]!.pageNumber === 0 && rows[0]!.pageCount === 0) return [];
      const seiten = rows.filter((r) => r.pageNumber >= 1);
      const voll = seiten.length > 0
        && seiten.length === rows[0]!.pageCount
        && seiten.every((r, i) => r.pageNumber === i + 1);
      if (!voll) return "leer";
      return seiten.map((r) => ({
        page: r.pageNumber,
        fileName: r.fileName,
        mimeType: r.mimeType,
        fileSize: r.fileSize,
        fileContent: r.fileContent,
      }));
    } catch (err) {
      if (tabelleFehlt(err)) {
        meldeFehlendeTabelle();
        return "fehlt";
      }
      throw err;
    }
  },
  async schreiben(attachmentId, seiten) {
    try {
      const pageCount = seiten.length;
      const werte = pageCount === 0
        ? [{
            attachmentId,
            pageNumber: 0,
            fileName: "",
            mimeType: "image/jpeg",
            fileSize: 0,
            fileContent: "",
            width: 0,
            height: 0,
            pageCount: 0,
            renderVersion: PDF_RENDER_VERSION,
          }]
        : seiten.map((s) => ({
            attachmentId,
            pageNumber: s.page,
            fileName: s.fileName,
            mimeType: s.mimeType,
            fileSize: s.fileSize,
            fileContent: s.fileContent,
            width: s.width,
            height: s.height,
            pageCount,
            renderVersion: PDF_RENDER_VERSION,
          }));
      await db.transaction(async (tx) => {
        await tx.delete(inboxAttachmentPdfPages).where(eq(inboxAttachmentPdfPages.attachmentId, attachmentId));
        await tx.insert(inboxAttachmentPdfPages).values(werte);
      });
    } catch (err) {
      if (tabelleFehlt(err)) {
        meldeFehlendeTabelle();
        return;
      }
      throw err;
    }
  },
};

/** Liest den Cache oder rastert genau einmal. `speicher` nur für Tests. */
export async function pdfSeitenMitSpeicher(
  anhang: PdfAnhang,
  speicher: PdfSeitenSpeicher,
  rastern: typeof pdfSeitenRastern = pdfSeitenRastern,
): Promise<GecachteSeitenZeile[]> {
  if (!istPdfMime(anhang.mimeType)) return [];
  const cache = await speicher.lesen(anhang.id);
  if (Array.isArray(cache)) return cache;
  const roh = Buffer.from(anhang.fileContent.replace(/\s+/g, ""), "base64");
  const raster = await rastern(roh);
  const seiten: GespeicherteSeite[] = raster.seiten.map((s) => ({
    page: s.seite,
    fileName: pdfSeitenName(anhang.fileName, s.seite),
    mimeType: s.mimeType,
    fileSize: s.bytes.byteLength,
    fileContent: s.bytes.toString("base64"),
    width: s.width,
    height: s.height,
  }));
  if (cache !== "fehlt") await speicher.schreiben(anhang.id, seiten);
  return seiten.map(({ width: _w, height: _h, ...s }) => s);
}

export async function pdfSeitenSicherstellen(anhang: PdfAnhang): Promise<GecachteSeitenZeile[]> {
  return pdfSeitenMitSpeicher(anhang, dbSpeicher);
}

/** Kunden-PDFs eines Deals als Foto-Kacheln, ohne die JPEG-Bytes. */
export async function pdfKachelnFuerDeal(workspaceId: string, dealId: string): Promise<PdfKachel[]> {
  const rows = await db
    .select({
      id: inboxMessageAttachments.id,
      fileName: inboxMessageAttachments.fileName,
      mimeType: inboxMessageAttachments.mimeType,
      fileContent: inboxMessageAttachments.fileContent,
      createdAt: inboxMessageAttachments.createdAt,
    })
    .from(inboxMessageAttachments)
    .innerJoin(inboxMessages, eq(inboxMessages.id, inboxMessageAttachments.messageId))
    .where(
      and(
        eq(inboxMessageAttachments.workspaceId, workspaceId),
        eq(inboxMessageAttachments.dealRecordId, dealId),
        eq(inboxMessages.direction, "inbound"),
        sql`lower(split_part(${inboxMessageAttachments.mimeType}, ';', 1)) in ('application/pdf', 'application/x-pdf')`,
      ),
    );
  const kacheln: PdfKachel[] = [];
  for (const row of rows) {
    if (!istPdfMime(row.mimeType)) continue;
    const seiten = await pdfSeitenSicherstellen(row);
    for (const s of seiten) {
      kacheln.push({
        id: `${row.id}~p${s.page}`,
        parentId: row.id,
        page: s.page,
        fileName: s.fileName,
        mimeType: "image/jpeg",
        fileSize: s.fileSize,
        createdAt: row.createdAt.toISOString(),
        url: `/api/v1/inbox/attachments/${encodeURIComponent(row.id)}/content?page=${s.page}`,
      });
    }
  }
  return kacheln;
}

export async function pdfSeitenFuerIds(anhaenge: readonly PdfAnhang[]): Promise<Map<string, GecachteSeitenZeile[]>> {
  const map = new Map<string, GecachteSeitenZeile[]>();
  for (const anhang of anhaenge) {
    if (!istPdfMime(anhang.mimeType)) continue;
    map.set(anhang.id, await pdfSeitenSicherstellen(anhang));
  }
  return map;
}

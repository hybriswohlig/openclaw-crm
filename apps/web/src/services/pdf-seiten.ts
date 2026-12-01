/**
 * Kunden-PDFs (ein Möbelfoto je Datei, oft 2–4 MB) als JPEG-Seiten.
 *
 * Das Foto-Pipeline und die Sichtmodelle nehmen nur Bildbytes. Das Roh-PDF
 * geht nie an ein Modell. `unpdf` (pdf.js, schon für den KV-Text im Einsatz)
 * rastert auf Vercel über `@napi-rs/canvas` — dieselbe Klasse nativer
 * Abhängigkeit wie `sharp`, das die Seiten danach auf Kante und Größe drückt.
 * Eine Seite nach der anderen, damit ein 4-MB-PDF nicht alle Bitmaps hält.
 */
import sharp from "sharp";

/** Seiten je PDF. Danach ist der Rest für die Fotoanalyse unsichtbar. */
export const PDF_MAX_SEITEN = 8;
/** Lange Kante der JPEG-Seite, in Pixeln. */
export const PDF_MAX_KANTE = 1600;
/** Eine Seite bleibt unter der 8-MB-Grenze eines Sicht-Stapels, auch × 8. */
export const PDF_MAX_SEITEN_BYTES = 900 * 1024;
/** Höher setzen, wenn sich Auflösung oder Qualität ändern: der Cache gilt dann neu. */
export const PDF_RENDER_VERSION = 1;

const JPEG_QUALITAET = [70, 55, 40] as const;
const PIXEL_MAX = 40_000_000;

export function basisMime(mimeType: string): string {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  return base === "application/x-pdf" ? "application/pdf" : base;
}

export function istBildMime(mimeType: string): boolean {
  return basisMime(mimeType).startsWith("image/");
}

export function istPdfMime(mimeType: string): boolean {
  return basisMime(mimeType) === "application/pdf";
}

/** Bild oder Kunden-PDF: beides darf in die Foto-Warteschlange. */
export function istFotoQuelle(mimeType: string): boolean {
  return istBildMime(mimeType) || istPdfMime(mimeType);
}

/** Sichtbarer Name einer gerasterten Seite. */
export function pdfSeitenName(fileName: string, seite: number): string {
  const basis = fileName.trim() || "PDF";
  return `${basis} · Seite ${seite}`;
}

/**
 * Seiten-Id für Warteschlange und Auswahl. `~p` kommt in Anhang-Ids nicht vor
 * (UUID bzw. `att_…`). Die FK auf `inbox_message_attachments` bleibt die
 * Anhang-Id davor.
 */
export function pdfSeitenId(attachmentId: string, seite: number): string {
  return `${attachmentId}~p${seite}`;
}

export function parseFotoId(id: string): { attachmentId: string; seite: number | null } {
  const i = id.lastIndexOf("~p");
  if (i <= 0) return { attachmentId: id, seite: null };
  const rest = id.slice(i + 2);
  if (!/^[1-9]\d*$/.test(rest)) return { attachmentId: id, seite: null };
  const seite = Number(rest);
  if (!Number.isInteger(seite) || seite < 1) return { attachmentId: id, seite: null };
  return { attachmentId: id.slice(0, i), seite };
}

/**
 * Auswahl aus Anhang-Ids und Seiten-Ids.
 * `null` = alle Seiten (bzw. das Bild selbst). Eine Menge = nur diese Seiten.
 */
export function auswahlAufloesen(ids: readonly string[]): Map<string, Set<number> | null> {
  const map = new Map<string, Set<number> | null>();
  for (const id of ids) {
    const { attachmentId, seite } = parseFotoId(id);
    if (seite == null) {
      map.set(attachmentId, null);
      continue;
    }
    const bisher = map.get(attachmentId);
    if (bisher === null) continue;
    const menge = bisher ?? new Set<number>();
    menge.add(seite);
    map.set(attachmentId, menge);
  }
  return map;
}

export interface RasterSeite {
  seite: number;
  mimeType: "image/jpeg";
  bytes: Buffer;
  width: number;
  height: number;
}

export interface PdfRasterErgebnis {
  seiten: RasterSeite[];
  /** Mehr Seiten im PDF als `maxSeiten`. */
  gekappt: boolean;
}

/**
 * Seiten eines PDFs als JPEG. Wirft nicht: kaputte oder verschlüsselte
 * Dateien ergeben keine Seiten, der Aufrufer lässt das PDF aus.
 * Die übergebenen Bytes bleiben unverändert.
 */
export async function pdfSeitenRastern(
  bytes: Uint8Array,
  opts: { maxSeiten?: number; maxKante?: number } = {},
): Promise<PdfRasterErgebnis> {
  const maxSeiten = opts.maxSeiten ?? PDF_MAX_SEITEN;
  const maxKante = opts.maxKante ?? PDF_MAX_KANTE;
  if (bytes.byteLength === 0 || maxSeiten < 1) return { seiten: [], gekappt: false };
  try {
    const { getDocumentProxy, renderPageAsImage } = await import("unpdf");
    const canvasImport = () => import("@napi-rs/canvas");
    // pdf.js übernimmt den Puffer; die Kopie lässt die Bytes des Aufrufers ganz.
    const doc = await getDocumentProxy(new Uint8Array(bytes));
    const seiten: RasterSeite[] = [];
    try {
      const gesamt = doc.numPages;
      const n = Math.min(gesamt, maxSeiten);
      for (let seite = 1; seite <= n; seite++) {
        const page = await doc.getPage(seite);
        const vp = page.getViewport({ scale: 1 });
        const lang = Math.max(vp.width, vp.height) || 1;
        const scale = Math.min(2, maxKante / lang);
        page.cleanup();
        const roh = await renderPageAsImage(doc, seite, {
          canvasImport,
          scale,
          format: "jpeg",
          quality: 0.82,
        });
        const jpeg = await jpegBegrenzen(alsBytes(roh), maxKante);
        if (jpeg) seiten.push({ seite, ...jpeg });
      }
      return { seiten, gekappt: gesamt > n };
    } finally {
      // pdf.js räumt über den Ladeauftrag auf. `destroy` gibt es an dem
      // Proxy nicht, und ein Fehler hier darf die schon gezeichneten Seiten
      // nicht verwerfen.
      const task = (doc as { loadingTask?: { destroy?: () => Promise<void> } }).loadingTask;
      try {
        await task?.destroy?.();
      } catch {
        // Bytes sind schon in `seiten`.
      }
    }
  } catch (err) {
    console.warn("[pdf-seiten] nicht gerastert:", err instanceof Error ? err.message : "fehler");
    return { seiten: [], gekappt: false };
  }
}

function alsBytes(roh: Uint8Array | string): Uint8Array {
  if (typeof roh !== "string") return roh;
  const i = roh.indexOf(",");
  return Buffer.from(i >= 0 ? roh.slice(i + 1) : roh, "base64");
}

async function jpegBegrenzen(
  roh: Uint8Array,
  maxKante: number,
): Promise<{ mimeType: "image/jpeg"; bytes: Buffer; width: number; height: number } | null> {
  let qualitaetIndex = 0;
  let aus: Buffer | null = null;
  while (qualitaetIndex < JPEG_QUALITAET.length) {
    const q = JPEG_QUALITAET[qualitaetIndex]!;
    try {
      aus = await sharp(roh, { limitInputPixels: PIXEL_MAX, failOn: "error", animated: false })
        .rotate()
        .resize({ width: maxKante, height: maxKante, fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: q })
        .toBuffer();
    } catch {
      return null;
    }
    if (aus.byteLength > 0 && aus.byteLength <= PDF_MAX_SEITEN_BYTES) break;
    qualitaetIndex++;
  }
  if (!aus || aus.byteLength === 0 || aus.byteLength > PDF_MAX_SEITEN_BYTES) return null;
  const meta = await sharp(aus).metadata();
  return {
    mimeType: "image/jpeg",
    bytes: aus,
    width: meta.width ?? 0,
    height: meta.height ?? 0,
  };
}

export interface QuellenZeile {
  id: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  fileContent: string;
}

export interface GecachteSeitenZeile {
  page: number;
  fileName: string;
  mimeType: string;
  fileSize: number;
  fileContent: string;
}

export interface FotoZeile {
  /** Warteschlangen-Id: Anhang oder `anhang~pN`. */
  id: string;
  /** Echte Anhang-Id für die Inventar-FK. */
  quellId: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  fileContent: string;
  label: string | null;
  seite: number | null;
}

/**
 * Bilder bleiben, PDFs werden durch ihre JPEG-Seiten ersetzt.
 * Das Roh-PDF ist danach nicht mehr in `fileContent`.
 * `auswahl === null` nimmt alles. Eine Menge filtert PDF-Seiten.
 */
export function zeilenErweitern(
  rows: readonly QuellenZeile[],
  seitenNachId: ReadonlyMap<string, readonly GecachteSeitenZeile[]>,
  auswahl: ReadonlyMap<string, Set<number> | null> | null,
): FotoZeile[] {
  const out: FotoZeile[] = [];
  for (const row of rows) {
    const want = auswahl?.get(row.id);
    if (auswahl && want === undefined) continue;
    if (istBildMime(row.mimeType)) {
      if (want instanceof Set) continue;
      out.push({
        id: row.id,
        quellId: row.id,
        fileName: row.fileName,
        mimeType: row.mimeType,
        fileSize: row.fileSize,
        fileContent: row.fileContent,
        label: null,
        seite: null,
      });
      continue;
    }
    if (!istPdfMime(row.mimeType)) continue;
    const seiten = seitenNachId.get(row.id) ?? [];
    for (const s of seiten) {
      if (s.page < 1) continue;
      if (want instanceof Set && !want.has(s.page)) continue;
      out.push({
        id: pdfSeitenId(row.id, s.page),
        quellId: row.id,
        fileName: s.fileName,
        mimeType: s.mimeType,
        fileSize: s.fileSize,
        fileContent: s.fileContent,
        label: s.fileName,
        seite: s.page,
      });
    }
  }
  return out;
}

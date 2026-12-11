/**
 * AI-Umzugsanalyse Phase 2a: strukturierte Inventar-Extraktion aus dem
 * Gesprächsverlauf (deal_inventory_items statt Freitext inventory_notes).
 *
 * Ablauf: getDealTranscript → LLM (Task deal.extract-inventory, crm-tools:
 * Grok single-shot, Claude-Fallback) → Zod-validierte Item-Liste →
 * applyDealInventory ersetzt die früheren chat-Zeilen. Operator-Zeilen
 * (source='operator') und Foto-Zeilen (source='foto', Phase 2b) werden von
 * einer Re-Extraktion NIE angefasst — die KI überschreibt keine Handarbeit.
 */

import { z } from "zod";
import { db } from "@/db";
import { dealInventoryItems } from "@/db/schema/inventory";
import { inboxMessageAttachments, inboxMessages } from "@/db/schema/inbox";
import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { getDealTranscript, formatTranscriptForLLM } from "./deal-transcript";
import { runAITask } from "./ai/run-task";
import { AI_TASK_SLUGS } from "./ai/task-registry";
import { emitEvent } from "./activity-events";
import { kalkulationAnstossen } from "@/services/rechner/ausloeser";
import { namesMatch } from "@/lib/inventar-namen";
import { pdfSeitenFuerIds } from "./pdf-seiten-cache";
import { auswahlAufloesen, istFotoQuelle, istPdfMime, zeilenErweitern } from "./pdf-seiten";

const SIZE_CLASSES = ["klein", "mittel", "gross", "sperrig"] as const;
const CONFIDENCES = ["hoch", "mittel", "niedrig"] as const;

const InventoryItemSchema = z.object({
  name: z.string().min(1),
  category: z.string().nullish(),
  quantity: z.coerce.number().int().min(1).catch(1),
  size_class: z.enum(SIZE_CLASSES).nullish().catch(null),
  heavy: z.coerce.boolean().catch(false),
  fragile: z.coerce.boolean().catch(false),
  disassembly_required: z.coerce.boolean().catch(false),
  /** false = Kunde hat ausdrücklich gesagt, dass es NICHT mitkommt. */
  move: z.coerce.boolean().catch(true),
  dimensions_estimate: z.string().nullish(),
  volume_cbm_estimate: z.coerce.number().positive().nullish().catch(null),
  confidence: z.enum(CONFIDENCES).nullish().catch(null),
  /** Nur für wichtige unbestätigte Items true — steuert die Foto-Nachfrage. */
  needs_photo: z.coerce.boolean().catch(false),
  notes: z.string().nullish(),
});

const InventoryExtractionSchema = z.object({
  items: z.array(InventoryItemSchema).catch([]),
});

export type ExtractedInventoryItem = z.infer<typeof InventoryItemSchema>;

const SYSTEM_PROMPT = `Du bist Datenextraktions-Assistent eines Umzugsunternehmens. Du bekommst den Chatverlauf eines Umzugs-Leads (WhatsApp/E-Mail, Deutsch) und extrahierst daraus die GEGENSTANDSLISTE für den Umzug als JSON.

Regeln:
- Jeder konkret genannte Gegenstand wird EIN Item: {"name","category","quantity","size_class","heavy","fragile","disassembly_required","move","dimensions_estimate","volume_cbm_estimate","confidence","needs_photo","notes"}.
- name: kurzer deutscher Name ("Kleiderschrank 3-türig", "Waschmaschine", "Umzugskartons"). category: natürliche Kategorie ("Möbel", "Elektrogerät", "Kartons", "Pflanze", "Sonstiges").
- quantity: genannte Anzahl, sonst 1. Sammelmengen wie "ca. 30 Kartons" → ein Item mit quantity 30.
- size_class: klein (Karton-Format) / mittel (Stuhl, Regal) / gross (Sofa, Schrank, Bett) / sperrig (Klavier, Schrankwand, US-Kühlschrank, Tresor).
- heavy: true bei Klavier, Tresor, Waschmaschine, Aquarium, Massivholz o.ä. fragile: true bei Glas, Spiegel, TV, Aquarium, Antiquitäten.
- disassembly_required: true wenn der Gegenstand üblicherweise zerlegt werden muss (Schrank, Bett, große Tische) oder der Kunde es sagt.
- move: false NUR wenn der Kunde ausdrücklich sagt, dass etwas NICHT mitkommt (bleibt in der Wohnung, wird verkauft/entsorgt). Solche Items trotzdem listen — die Negativliste ist wichtig.
- dimensions_estimate: nur wenn der Kunde Maße nennt ("ca. 250×60×220 cm"), sonst null. NIEMALS Maße erfinden.
- volume_cbm_estimate: grobe Volumenschätzung in m³ pro Item (quantity eingerechnet), konservativ; null wenn unklar.
- confidence: hoch = ausdrücklich genannt, mittel = klar impliziert ("die Küche" → Küchenzeile), niedrig = vermutet.
- needs_photo: true NUR für Items die (a) gross/sperrig ODER heavy ODER fragile sind UND (b) zu denen noch Unklarheit besteht (keine Maße, unklares Modell). Kleinkram (Kartons, Lampen, Deko) bekommt IMMER false — dafür wird der Kunde nicht behelligt.
- KEINE Duplikate: derselbe Gegenstand mehrfach erwähnt = ein Item. Pauschalaussagen ohne Gegenstände ("2-Zimmer-Wohnung") erzeugen KEINE Items.
- Leerer/unbrauchbarer Verlauf → {"items":[]}.

Antworte NUR mit dem JSON-Objekt {"items":[...]}.`;

export interface DealInventoryResult {
  dealRecordId: string;
  items: ExtractedInventoryItem[] | null;
  error?: string;
  /** false: ein neuer Versuch ändert nichts (z. B. noch kein Chatverlauf) */
  retryable?: boolean;
}

export async function extractDealInventory(
  workspaceId: string,
  dealRecordId: string,
  opts: { background?: boolean } = {}
): Promise<DealInventoryResult> {
  const transcript = await getDealTranscript(workspaceId, dealRecordId);
  if (transcript.messageCount === 0) {
    return { dealRecordId, items: null, error: "kein Chatverlauf — nichts zu analysieren", retryable: false };
  }
  const { text } = formatTranscriptForLLM(transcript, null);

  const result = await runAITask({
    workspaceId,
    taskSlug: AI_TASK_SLUGS.DEAL_EXTRACT_INVENTORY,
    system: SYSTEM_PROMPT,
    prompt: `# Chatverlauf (alle Kanäle)\n\n${text}\n\nExtrahiere die Gegenstandsliste. Antworte in EINEM Schritt nur mit dem JSON-Objekt — keine Tools, keine Erklärungen.`,
    schema: InventoryExtractionSchema,
    attachments: undefined,
    background: opts.background,
  });

  if (!result.ok) return { dealRecordId, items: null, error: result.error };
  return { dealRecordId, items: result.output.items };
}

/**
 * Persistiert eine frische Chat-Extraktion: ersetzt ALLE bisherigen Zeilen mit
 * source='chat', lässt 'operator'- und 'foto'-Zeilen unangetastet. Duplikate
 * gegen bestehende Operator-Zeilen werden über den normalisierten Namen
 * unterdrückt (die bestätigte Zeile gewinnt).
 */
export async function applyDealInventory(
  workspaceId: string,
  dealRecordId: string,
  items: ExtractedInventoryItem[],
  actorId: string | null
): Promise<{ inserted: number; kept: number }> {
  const existing = await db
    .select()
    .from(dealInventoryItems)
    .where(
      and(
        eq(dealInventoryItems.workspaceId, workspaceId),
        eq(dealInventoryItems.dealRecordId, dealRecordId)
      )
    );
  const keptRows = existing.filter((r) => r.source !== "chat");
  const keptNames = new Set(keptRows.map((r) => r.name.trim().toLowerCase()));

  await db
    .delete(dealInventoryItems)
    .where(
      and(
        eq(dealInventoryItems.workspaceId, workspaceId),
        eq(dealInventoryItems.dealRecordId, dealRecordId),
        eq(dealInventoryItems.source, "chat")
      )
    );

  const fresh = items.filter((i) => !keptNames.has(i.name.trim().toLowerCase()));
  if (fresh.length > 0) {
    await db.insert(dealInventoryItems).values(
      fresh.map((i, idx) => ({
        workspaceId,
        dealRecordId,
        name: i.name.trim(),
        category: i.category?.trim() || null,
        quantity: i.quantity,
        sizeClass: i.size_class ?? null,
        heavyFlag: i.heavy,
        fragileFlag: i.fragile,
        disassemblyRequired: i.disassembly_required,
        moveFlag: i.move,
        dimensionsEstimate: i.dimensions_estimate?.trim() || null,
        volumeCbmEstimate:
          i.volume_cbm_estimate != null ? String(i.volume_cbm_estimate) : null,
        confidence: i.confidence ?? null,
        source: "chat" as const,
        needsPhoto: i.needs_photo,
        notes: i.notes?.trim() || null,
        sortOrder: idx,
      }))
    );
  }

  await emitEvent({
    workspaceId,
    recordId: dealRecordId,
    objectSlug: "deals",
    eventType: "ai.inventory_extracted",
    payload: { inserted: fresh.length, kept: keptRows.length },
    actorId,
  });

  kalkulationAnstossen(workspaceId, dealRecordId);
  return { inserted: fresh.length, kept: keptRows.length };
}

export async function getDealInventory(workspaceId: string, dealRecordId: string) {
  return db
    .select()
    .from(dealInventoryItems)
    .where(
      and(
        eq(dealInventoryItems.workspaceId, workspaceId),
        eq(dealInventoryItems.dealRecordId, dealRecordId)
      )
    )
    .orderBy(asc(dealInventoryItems.sortOrder), asc(dealInventoryItems.createdAt));
}

/** Cheap gate for the agent-worker auto-trigger: gibt es schon Inventar? */
export async function hasAnyInventory(
  workspaceId: string,
  dealRecordId: string
): Promise<boolean> {
  const [row] = await db
    .select({ id: dealInventoryItems.id })
    .from(dealInventoryItems)
    .where(
      and(
        eq(dealInventoryItems.workspaceId, workspaceId),
        eq(dealInventoryItems.dealRecordId, dealRecordId)
      )
    )
    .limit(1);
  return !!row;
}

// ─── Phase 2b: Foto-Analyse + Chat↔Foto-Matching ─────────────────────────────
// Gleiche Transportcaps wie scope-from-photos (VPS: Claude/Grok lesen die
// Dateien im Job-Arbeitsverzeichnis): max 6 Bilder / 8 MB pro Batch. Mehr
// Fotos werden in SEQUENZIELLE Batches zerlegt — der VPS hat 3 GB MemoryMax
// und eine OOM-Vorgeschichte. Pro Aufruf höchstens MAX_BATCHES_PER_RUN Batches
// (Vercel maxDuration 300 s, ~30–90 s pro Job); Übriges meldet die Antwort als
// "skipped" und der nächste Klick macht weiter. Ausnahme ist der Foto-Cron
// (inventar-fotos.ts): er lässt bis zu 4 Einzelfotos gleichzeitig erkennen.
// Gemessen 2026-10-09: ein Grok-Fotojob braucht ~90 MB, der Dienst selbst
// 160 MB, seit 06.09. kein OOM.

const MAX_IMAGES_PER_BATCH = 6;
const MAX_BYTES_PER_BATCH = 8 * 1024 * 1024;
const MAX_BATCHES_PER_RUN = 3;

const PhotoItemSchema = z.object({
  name: z.string().min(1),
  category: z.string().nullish(),
  quantity: z.coerce.number().int().min(1).catch(1),
  size_class: z.enum(SIZE_CLASSES).nullish().catch(null),
  heavy: z.coerce.boolean().catch(false),
  fragile: z.coerce.boolean().catch(false),
  disassembly_required: z.coerce.boolean().catch(false),
  /** Nur mit sichtbarer Referenz (Türrahmen, Person) — sonst null. */
  dimensions_estimate: z.string().nullish(),
  volume_cbm_estimate: z.coerce.number().positive().nullish().catch(null),
  /** Dateiname des Fotos, auf dem das Item am besten zu sehen ist. */
  photo_file: z.string().nullish(),
  notes: z.string().nullish(),
});

export const PhotoInventorySchema = z.object({
  // Je Item einzeln prüfen: ein kaputtes Item (z. B. leerer Name) leerte sonst
  // die ganze Liste, und das Foto galt trotzdem als ausgewertet. Ist items gar
  // keine Liste, scheitert die Prüfung, und das Foto kommt erneut dran.
  items: z
    .array(z.unknown())
    .transform((roh) =>
      roh.flatMap((x) => {
        const r = PhotoItemSchema.safeParse(x);
        return r.success ? [r.data] : [];
      })
    ),
});

/**
 * Knapp gehalten (2026-10-09, Lead „Jonas“): Mit allen elf Feldern schrieb Grok
 * für 2 Fotos 22 Items und 7,6 KB JSON in 122 bis 281 s, die Hälfte der Jobs
 * lief in die 270-s-Grenze. Ohne leere Felder und Maße: 28 bis 67 s je Foto,
 * Volumen, Größe, schwer und Abbau bleiben (die braucht der Kostenrechner).
 */
export const PHOTO_SYSTEM_PROMPT = `Du bist Assistent eines deutschen Umzugsunternehmens. Du analysierst Kundenfotos (Möbel, Räume, Keller, Kartons) und listest das sichtbare UMZUGSGUT als JSON.

Regeln:
- Jeder erkennbare Gegenstand ein Item: {"name","category","quantity","size_class","heavy","fragile","disassembly_required","volume_cbm_estimate","photo_file","notes"}.
- KURZ ANTWORTEN: Felder, die null, false oder leer wären, weglassen.
- name: kurzer deutscher Name ("Kleiderschrank 3-türig", "Waschmaschine"). Gleiche Gegenstände auf mehreren Fotos = EIN Item.
- size_class: klein/mittel/gross/sperrig. heavy/fragile/disassembly_required wie es ein Umzugsprofi einschätzen würde.
- volume_cbm_estimate: grobe konservative m³-Schätzung pro Item, quantity eingerechnet.
- photo_file: nur bei mehreren Fotos, der Dateiname aus der Liste, auf dem das Item am besten zu sehen ist.
- notes: nur echte Umzugs-Besonderheiten, höchstens 6 Wörter ("steht im Keller", "viele Kleinteile im Regal").
- Ignoriere fest verbaute Dinge (Einbauküche nur wenn eindeutig Umzugsgut). Kleinkram und Deko nicht einzeln listen, sondern zu wenigen Sammel-Items zusammenfassen ("Karton Deko/Kleinteile").
- Kein sichtbares Umzugsgut → {"items":[]}.

Antworte NUR mit dem JSON-Objekt {"items":[...]}.`;

/** Format-Hinweis am Ende des Prompts, passend zur knappen Antwort. */
const PHOTO_SCHEMA_HINT = `{"items":[{"name": string, "category": string, "quantity": number, "size_class": "klein"|"mittel"|"gross"|"sperrig", "heavy": true, "fragile": true, "disassembly_required": true, "volume_cbm_estimate": number, "photo_file": string, "notes": string}]}
Felder, die null, false oder leer wären, weglassen.`;

export interface DealPhotoRow {
  id: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  fileContent: string;
  /** Anhang-Id für die Inventar-FK, wenn `id` eine PDF-Seite (`anhang~pN`) ist. */
  quellId?: string;
  /** „Wohnzimmer.pdf · Seite 2“, nur bei gerasterten Seiten. */
  label?: string;
  seite?: number;
}

export async function loadDealInventoryPhotos(
  workspaceId: string,
  dealRecordId: string,
  attachmentIds?: string[]
): Promise<DealPhotoRow[]> {
  const auswahl = attachmentIds && attachmentIds.length > 0 ? auswahlAufloesen(attachmentIds) : null;
  const ids = auswahl ? [...auswahl.keys()] : undefined;
  const rows = await db
    .select({
      id: inboxMessageAttachments.id,
      fileName: inboxMessageAttachments.fileName,
      mimeType: inboxMessageAttachments.mimeType,
      fileSize: inboxMessageAttachments.fileSize,
      fileContent: inboxMessageAttachments.fileContent,
    })
    .from(inboxMessageAttachments)
    .innerJoin(inboxMessages, eq(inboxMessageAttachments.messageId, inboxMessages.id))
    .where(
      and(
        eq(inboxMessageAttachments.workspaceId, workspaceId),
        eq(inboxMessageAttachments.dealRecordId, dealRecordId),
        eq(inboxMessages.direction, "inbound"),
        ...(ids && ids.length > 0 ? [inArray(inboxMessageAttachments.id, ids)] : [])
      )
    )
    .orderBy(desc(inboxMessageAttachments.createdAt));
  const seiten = await pdfSeitenFuerIds(rows.filter((r) => istPdfMime(r.mimeType)));
  return zeilenErweitern(rows, seiten, auswahl).map((z) => ({
    id: z.id,
    quellId: z.quellId,
    fileName: z.fileName,
    mimeType: z.mimeType,
    fileSize: z.fileSize,
    fileContent: z.fileContent,
    ...(z.label ? { label: z.label } : {}),
    ...(z.seite != null ? { seite: z.seite } : {}),
  }));
}

/** Bild-Attachment-IDs der übergebenen Nachrichten (für den Auto-Trigger im
 *  Agent-Worker: nur die NEUEN Fotos analysieren, nicht jedes Mal alle). */
export async function inventoryAttachmentIdsForMessages(
  workspaceId: string,
  messageIds: string[]
): Promise<string[]> {
  if (messageIds.length === 0) return [];
  const rows = await db
    .select({
      id: inboxMessageAttachments.id,
      mimeType: inboxMessageAttachments.mimeType,
    })
    .from(inboxMessageAttachments)
    .where(
      and(
        eq(inboxMessageAttachments.workspaceId, workspaceId),
        inArray(inboxMessageAttachments.messageId, messageIds)
      )
    );
  return rows.filter((r) => istFotoQuelle(r.mimeType)).map((r) => r.id);
}

export interface PhotoAnalysisResult {
  dealRecordId: string;
  photosAnalyzed: number;
  photosSkipped: number;
  matched: number;
  added: number;
  error?: string;
  /** Attachment-IDs der tatsächlich ausgewerteten Fotos, plus fertige Eltern-PDFs. */
  analyzedIds?: string[];
  /** Seiten, die in diesem Lauf nicht dran waren und neu vorgemerkt werden. */
  skippedIds?: string[];
}

const BILD_ENDUNG = /^image\/([a-z0-9]+)$/i;

/**
 * Eindeutige Dateinamen je Stapel ("foto-1.jpeg", "foto-2.png"). WhatsApp
 * schickt jedes Foto als "image.jpeg", der VPS legt sie als "00_image.jpeg",
 * "01_image.jpeg" ab; über den Originalnamen fand keine Zeile ihr Foto wieder
 * (Lead „Jonas“: 35 Einträge, 0 mit Foto).
 */
export function fotoDateinamen(fotos: readonly Pick<DealPhotoRow, "mimeType">[]): string[] {
  return fotos.map((f, i) => `foto-${i + 1}.${BILD_ENDUNG.exec(f.mimeType)?.[1]?.toLowerCase() ?? "jpg"}`);
}

/**
 * Attachment-ID zum photo_file der KI. Ein Foto im Stapel: immer dieses. Sonst
 * der Name aus der Liste, auch mit Pfad oder Nummer davor ("01_foto-2.jpeg").
 */
export function fotoZuordnen(photoFile: string | null | undefined, namen: readonly string[], ids: readonly string[]): string | null {
  if (ids.length === 1) return ids[0] ?? null;
  if (!photoFile) return null;
  const name = (photoFile.split("/").pop() ?? "").replace(/^\d{2}_/, "").trim().toLowerCase();
  const i = namen.findIndex((n) => n.toLowerCase() === name);
  return i >= 0 ? (ids[i] ?? null) : null;
}

export type ErkanntesFotoItem = z.infer<typeof PhotoItemSchema> & { attachmentId: string | null };

export type FotoErkennung =
  | { ok: true; items: ErkanntesFotoItem[]; analyzed: number; skipped: number; analyzedIds: string[]; skippedIds: string[] }
  | { ok: false; error: string; skipped: number };

/**
 * Eltern-Anhang mit in die erledigten Ids, sobald jede seiner Seiten entweder
 * erkannt oder bewusst in `uebersprungen` liegt. Dann darf der offene Stapel
 * des Roh-PDFs zu, und die restlichen Seiten sind eigene Warteschlangen-Ids.
 */
function elternWennVollstaendig(
  fotos: readonly DealPhotoRow[],
  erledigt: readonly string[],
  uebersprungen: readonly string[] = [],
): string[] {
  const fertig = new Set(erledigt);
  const spaeter = new Set(uebersprungen);
  const jeEltern = new Map<string, string[]>();
  for (const f of fotos) {
    const eltern = f.quellId ?? f.id;
    const liste = jeEltern.get(eltern) ?? [];
    liste.push(f.id);
    jeEltern.set(eltern, liste);
  }
  const out = [...erledigt];
  for (const [eltern, ids] of jeEltern) {
    const istSeite = ids.some((id) => id !== eltern);
    const jedeVerrechnet = ids.every((id) => fertig.has(id) || spaeter.has(id));
    const eineFertig = ids.some((id) => fertig.has(id));
    if (istSeite && jedeVerrechnet && eineFertig) out.push(eltern);
  }
  return out;
}

/**
 * Nur die KI-Erkennung, ohne Schreiben: der Foto-Cron lässt mehrere Fotos
 * gleichzeitig erkennen und übernimmt die Ergebnisse danach je Lead
 * nacheinander (sonst legten zwei Fotos desselben Sofas zwei Zeilen an).
 */
export async function fotosErkennen(
  workspaceId: string,
  photos: readonly DealPhotoRow[],
  opts: { background?: boolean; bilderJeBatch?: number; maxBatches?: number }
): Promise<FotoErkennung> {
  // Roh-PDFs nie an das Modell, auch wenn ein Aufrufer das Expandieren vergessen hat.
  const bilder = photos.filter((p) => !istPdfMime(p.mimeType));
  if (bilder.length === 0) return { ok: false, error: "keine Kundenfotos am Lead", skipped: 0 };
  const jeBatch = opts.bilderJeBatch ?? MAX_IMAGES_PER_BATCH;
  const maxLaeufe = opts.maxBatches ?? MAX_BATCHES_PER_RUN;
  // Batches schneiden: ≤6 Bilder und ≤8 MB je Batch (der Cron enger, wegen 300 s).
  const batches: DealPhotoRow[][] = [];
  let current: DealPhotoRow[] = [];
  let currentBytes = 0;
  for (const p of bilder) {
    if (
      current.length >= jeBatch ||
      (current.length > 0 && currentBytes + p.fileSize > MAX_BYTES_PER_BATCH)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(p);
    currentBytes += p.fileSize;
  }
  if (current.length > 0) batches.push(current);

  const runBatches = batches.slice(0, maxLaeufe);
  const zurueck = batches.slice(maxLaeufe).flat();
  const skipped = zurueck.length;

  // Sequenziell — nie parallel gegen den VPS (MemoryMax 3G).
  const photoItems: ErkanntesFotoItem[] = [];
  const analyzedIds: string[] = [];
  let analyzed = 0;
  let naechster = 0;
  for (; naechster < runBatches.length; naechster++) {
    const batch = runBatches[naechster]!;
    const namen = fotoDateinamen(batch);
    const fk = batch.map((p) => p.quellId ?? p.id);
    const fileList = batch.map((p, i) => `- ${namen[i]} (${p.mimeType}${p.label ? `, ${p.label}` : ""})`).join("\n");
    const result = await runAITask({
      workspaceId,
      taskSlug: AI_TASK_SLUGS.DEAL_INVENTORY_FROM_PHOTOS,
      system: PHOTO_SYSTEM_PROMPT,
      prompt: `# Kundenfotos (${batch.length})\n\nDie Dateien liegen in deinem Arbeitsverzeichnis und sind dir über das Read-Tool zugänglich. Sieh dir JEDE Datei an:\n${fileList}\n\nListe das sichtbare Umzugsgut. Antworte nur mit dem JSON-Objekt.`,
      schema: PhotoInventorySchema,
      schemaHint: PHOTO_SCHEMA_HINT,
      attachments: batch.map((p, i) => ({
        filename: namen[i]!,
        mime: p.mimeType,
        contentB64: p.fileContent,
      })),
      background: opts.background,
    });
    if (!result.ok) {
      // Batch-Fehler beendet den Lauf, bereits analysierte Batches zählen.
      if (analyzed === 0) return { ok: false, error: result.error, skipped: zurueck.length };
      break;
    }
    analyzed += batch.length;
    analyzedIds.push(...batch.map((p) => p.id));
    // Batch-übergreifende Duplikate zusammenfassen (max quantity gewinnt).
    for (const item of result.output.items) {
      const dup = photoItems.find((p) => namesMatch(p.name, item.name));
      if (dup) {
        dup.quantity = Math.max(dup.quantity, item.quantity);
        if (!dup.dimensions_estimate && item.dimensions_estimate) {
          dup.dimensions_estimate = item.dimensions_estimate;
        }
      } else {
        photoItems.push({ ...item, attachmentId: fotoZuordnen(item.photo_file, namen, fk) });
      }
    }
  }
  const skippedIds = [...runBatches.slice(naechster).flat(), ...zurueck].map((p) => p.id);
  return {
    ok: true,
    items: photoItems,
    analyzed,
    skipped: skippedIds.length,
    analyzedIds: elternWennVollstaendig(bilder, analyzedIds, skippedIds),
    skippedIds,
  };
}

function groesseresVolumen(alt: string | null, neu: number | null | undefined): string | null {
  if (neu == null) return alt;
  const bisher = alt != null ? Number(alt) : NaN;
  return Number.isFinite(bisher) && bisher >= neu ? alt : String(neu);
}

/**
 * Erkannte Foto-Items gegen die bestehende Inventarliste matchen und speichern:
 *   - Match: Foto-Link setzen, needs_photo löschen, leere Maße/Volumen füllen,
 *     Chat-Konfidenz auf 'hoch' heben. Operator-Zeilen behalten alle Werte,
 *     bekommen aber ebenfalls Foto-Link + needs_photo=false.
 *   - Kein Match: neue Zeile source='foto' — das ist das "auf dem Foto gesehen,
 *     im Chat nie erwähnt"-Signal (vergessene Gegenstände).
 * Stößt die Kalkulation nicht an, das macht der Aufrufer.
 */
export async function fotoItemsUebernehmen(
  workspaceId: string,
  dealRecordId: string,
  photoItems: readonly ErkanntesFotoItem[],
  info: { analyzed: number; skipped: number }
): Promise<{ matched: number; added: number }> {
  const existing = await getDealInventory(workspaceId, dealRecordId);
  let matched = 0;
  let added = 0;
  let sortOrder = existing.length;
  for (const item of photoItems) {
    const attachmentId = item.attachmentId;
    const hit = existing.find((e) => namesMatch(e.name, item.name));
    if (hit) {
      matched++;
      // Foto-Zeile von einem anderen Foto: größere Menge und größeres Volumen
      // gewinnen, wie innerhalb eines Stapels. Chat- und Büro-Zeilen behalten ihre Menge.
      const fotoZeile = hit.source === "foto";
      await db
        .update(dealInventoryItems)
        .set({
          photoAttachmentId: hit.photoAttachmentId ?? attachmentId,
          needsPhoto: false,
          dimensionsEstimate: hit.dimensionsEstimate ?? item.dimensions_estimate?.trim() ?? null,
          volumeCbmEstimate: fotoZeile
            ? groesseresVolumen(hit.volumeCbmEstimate, item.volume_cbm_estimate)
            : (hit.volumeCbmEstimate ??
              (item.volume_cbm_estimate != null ? String(item.volume_cbm_estimate) : null)),
          ...(fotoZeile ? { quantity: Math.max(hit.quantity, item.quantity) } : {}),
          ...(hit.source === "chat" ? { confidence: "hoch" as const } : {}),
          updatedAt: new Date(),
        })
        .where(eq(dealInventoryItems.id, hit.id));
    } else {
      added++;
      await db.insert(dealInventoryItems).values({
        workspaceId,
        dealRecordId,
        name: item.name.trim(),
        category: item.category?.trim() || null,
        quantity: item.quantity,
        sizeClass: item.size_class ?? null,
        heavyFlag: item.heavy,
        fragileFlag: item.fragile,
        disassemblyRequired: item.disassembly_required,
        moveFlag: true,
        photoAttachmentId: attachmentId,
        dimensionsEstimate: item.dimensions_estimate?.trim() || null,
        volumeCbmEstimate:
          item.volume_cbm_estimate != null ? String(item.volume_cbm_estimate) : null,
        confidence: "mittel" as const,
        source: "foto" as const,
        needsPhoto: false,
        // Herkunft steht in `source = foto`; kein Arbeitskommentar in der Notiz (Inhaber 19.11.).
        notes: item.notes?.trim() || null,
        sortOrder: sortOrder++,
      });
    }
  }

  await emitEvent({
    workspaceId,
    recordId: dealRecordId,
    objectSlug: "deals",
    eventType: "ai.inventory_photos_analyzed",
    payload: { photosAnalyzed: info.analyzed, photosSkipped: info.skipped, matched, added },
    actorId: null,
  });
  return { matched, added };
}

/** Kundenfotos (alle oder die übergebenen Attachment-IDs) erkennen und übernehmen. */
export async function analyzeInventoryPhotos(
  workspaceId: string,
  dealRecordId: string,
  opts: { attachmentIds?: string[]; background?: boolean } = {}
): Promise<PhotoAnalysisResult> {
  const photos = await loadDealInventoryPhotos(workspaceId, dealRecordId, opts.attachmentIds);
  if (photos.length === 0) {
    return {
      dealRecordId, photosAnalyzed: 0, photosSkipped: 0, matched: 0, added: 0,
      error: "keine Kundenfotos am Lead",
    };
  }
  const hatSeiten = photos.some((p) => p.seite != null);
  const erkannt = await fotosErkennen(workspaceId, photos, {
    background: opts.background,
    // PDF-Seiten einzeln: ein Stapel aus sechs Seiten sprengt die 300 s.
    ...(hatSeiten ? { bilderJeBatch: 1, maxBatches: 2 } : {}),
  });
  if (!erkannt.ok) {
    return {
      dealRecordId, photosAnalyzed: 0, photosSkipped: erkannt.skipped, matched: 0, added: 0,
      error: erkannt.error,
    };
  }
  const { matched, added } = await fotoItemsUebernehmen(workspaceId, dealRecordId, erkannt.items, erkannt);
  if (matched + added > 0) kalkulationAnstossen(workspaceId, dealRecordId);
  return {
    dealRecordId,
    photosAnalyzed: erkannt.analyzed,
    photosSkipped: erkannt.skipped,
    matched,
    added,
    analyzedIds: erkannt.analyzedIds,
    skippedIds: erkannt.skippedIds,
  };
}

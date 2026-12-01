/**
 * Cutoff for a re-pair history catch-up.
 *
 * WhatsApp sends the phone's chat history once, when a linked device is
 * paired. The CRM cursor (`historySince`) is the start of the import
 * window. This module subtracts a short overlap; the CRM dedupes by
 * WhatsApp message id. When the cursor omits `historySince`, fall back to
 * a bounded window so a first pair does not mint leads out of years of
 * old chats. The default is 7 days (`HISTORY_SYNC_WINDOW_DAYS`, clamped
 * to 1..30) and matches the CRM cursor.
 */
export const HISTORY_OVERLAP_MS = 5 * 60 * 1000;
export const DEFAULT_HISTORY_WINDOW_DAYS = 7;
export const HISTORY_FALLBACK_MS = DEFAULT_HISTORY_WINDOW_DAYS * 24 * 60 * 60 * 1000;

export function historyWindowDays(
  raw: string | undefined = process.env.HISTORY_SYNC_WINDOW_DAYS,
): number {
  if (raw == null || raw.trim() === "") return DEFAULT_HISTORY_WINDOW_DAYS;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 30) return DEFAULT_HISTORY_WINDOW_DAYS;
  return n;
}

export function historyFallbackMs(raw?: string): number {
  return historyWindowDays(raw) * 24 * 60 * 60 * 1000;
}

export function historyCutoffMs(
  historySinceIso: string | null,
  now = Date.now(),
  fallbackMs = historyFallbackMs(),
): number {
  if (historySinceIso) {
    const since = Date.parse(historySinceIso);
    if (Number.isFinite(since)) return since - HISTORY_OVERLAP_MS;
  }
  return now - fallbackMs;
}

/**
 * Baileys defaults `shouldSyncHistoryMessage` to "everything except FULL".
 * `syncFullHistory: true` asks the phone for those FULL chunks, then the
 * library drops them unless this returns true. Accept FULL only while a
 * pairing catch-up is still pending. The handler still keeps only the
 * window. A restored session keeps the library default so a reconnect
 * does not decode a full history dump.
 */
export function allowHistorySyncType(args: {
  isFull: boolean;
  requestFullHistory: boolean;
}): boolean {
  if (args.isFull && !args.requestFullHistory) return false;
  return true;
}

/**
 * Whether this socket should ask for and accept `HistorySyncType.FULL`.
 *
 * The QR socket has no `me.id` yet, but WhatsApp reconnects after the scan
 * and the socket that actually receives history already has one. Keying off
 * `!me.id` therefore drops FULL. The persisted catch-up flag stays set from
 * the start of pairing or a reset until history progress reaches 100.
 *
 * A blob that predates the flag and already has an identity is left alone,
 * so other accounts do not start a full sync on upgrade.
 */
export function decideFullHistoryRequest(args: {
  /** `null` when the auth blob has no flag (older sessions). */
  catchupPending: boolean | null;
  hasIdentity: boolean;
}): { requestFullHistory: boolean } {
  if (args.catchupPending === true) return { requestFullHistory: true };
  if (args.catchupPending === false) return { requestFullHistory: false };
  if (!args.hasIdentity) return { requestFullHistory: true };
  return { requestFullHistory: false };
}

/**
 * Clear the catch-up flag once the phone reports the sync is finished.
 * On-demand pulls (`fetchMessageHistory`) must not clear it: they are a
 * later, single-chat repair and are not the pairing sync.
 */
export function historyCatchupComplete(args: {
  progress: number | null | undefined;
  onDemand: boolean;
}): boolean {
  if (args.onDemand) return false;
  return typeof args.progress === "number" && Number.isFinite(args.progress) && args.progress >= 100;
}

/** How many older messages one on-demand pull asks the phone for. */
export const ON_DEMAND_HISTORY_COUNT = 50;
/** How long a chat resync waits for WhatsApp to return a history chunk. */
export const HISTORY_RESYNC_TIMEOUT_MS = 20_000;

export interface HistoryChunkStats {
  received: number;
  inWindow: number;
  posted: number;
  duplicates: number;
  failed: number;
  mediaDownloaded: number;
  progress: number | null;
  onDemand: boolean;
}

export interface CrmIngestResult {
  ok: boolean;
  duplicate: boolean;
  skipped: boolean;
}

/**
 * Dedupe for a history resync. The CRM also rejects a second row on
 * `(conversation, externalMessageId)`. This set stops the same id being
 * posted twice from one bridge process (a chunk that repeats an id, or a
 * second pull of messages this process already stored). A CRM `duplicate`
 * is the same rule for rows that were stored before this process started.
 */
export function classifyHistoryDelivery(
  seen: Set<string>,
  id: string,
  crm: CrmIngestResult | null,
): "accept" | "in_process_duplicate" | "posted" | "crm_duplicate" | "skipped" | "failed" {
  if (seen.has(id)) return "in_process_duplicate";
  if (!crm) return "accept";
  if (!crm.ok) return "failed";
  seen.add(id);
  if (crm.duplicate) return "crm_duplicate";
  if (crm.skipped) return "skipped";
  return "posted";
}

export interface HistoryResyncOutcome {
  ok: true;
  empty: boolean;
  reason: "whatsapp_returned_nothing" | "outside_window" | null;
  received: number;
  inWindow: number;
  posted: number;
  duplicates: number;
  failed: number;
  mediaDownloaded: number;
}

/**
 * What to tell the operator. An empty WhatsApp reply is a result, not an
 * HTTP failure: the phone often has nothing older than the anchor.
 */
export function historyResyncOutcome(args: {
  timedOut: boolean;
  received: number;
  inWindow: number;
  posted: number;
  duplicates: number;
  failed?: number;
  mediaDownloaded: number;
}): HistoryResyncOutcome {
  const counts = {
    received: args.received,
    inWindow: args.inWindow,
    posted: args.posted,
    duplicates: args.duplicates,
    failed: args.failed ?? 0,
    mediaDownloaded: args.mediaDownloaded,
  };
  if (args.timedOut || args.received === 0) {
    return { ok: true, empty: true, reason: "whatsapp_returned_nothing", ...counts, received: args.timedOut ? 0 : args.received };
  }
  if (args.inWindow === 0) {
    return { ok: true, empty: true, reason: "outside_window", ...counts };
  }
  return {
    ok: true,
    empty: args.posted === 0 && args.duplicates === 0,
    reason: null,
    ...counts,
  };
}

export function isWithinHistoryWindow(
  sentAtMs: number,
  cutoffMs: number,
): boolean {
  return Number.isFinite(sentAtMs) && sentAtMs > 0 && sentAtMs >= cutoffMs;
}

export interface HistoryCatchup {
  cutoffMs: number;
  /**
   * False until the CRM confirms it can store the catch-up without arming
   * the sales agent. Callers then spool the rows instead of posting them.
   */
  postToCrm: boolean;
}

/**
 * Whether this socket should collect a catch-up at all.
 *
 * `postToCrm` stays false unless the CRM explicitly opts in. A missing
 * cursor route (404) is not that opt-in: a fresh pair still keeps the
 * window, but the rows are spooled. A restored session does not arm
 * catch-up, so a restart cannot replay old chats through live ingest.
 */
export function historyCatchupConfig(args: {
  freshPair: boolean;
  cursorSupported: boolean;
  historySince: string | null;
  now?: number;
}): HistoryCatchup | null {
  if (!args.freshPair && !args.cursorSupported) return null;
  return {
    cutoffMs: historyCutoffMs(
      args.cursorSupported ? args.historySince : null,
      args.now,
    ),
    postToCrm: args.cursorSupported === true,
  };
}

/**
 * Bridge sends are recorded by the HTTP handler (`origin: "bridge-send"`).
 * Baileys also emits that local echo as `messages.upsert` type `append`,
 * which is the same type offline rows use. Those ids must not be ingested
 * a second time as catch-up.
 */
export function shouldKeepHistoryMessage(
  sentAtMs: number,
  cutoffMs: number,
  messageId: string | null | undefined,
  isBridgeSend?: (id: string) => boolean,
): boolean {
  if (messageId && isBridgeSend?.(messageId)) return false;
  return isWithinHistoryWindow(sentAtMs, cutoffMs);
}

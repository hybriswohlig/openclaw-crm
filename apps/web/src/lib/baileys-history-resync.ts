/**
 * Pure helpers for "Verlauf nachladen".
 *
 * The bridge asks the linked phone for messages older than the oldest row
 * we already stored. Nothing here sends WhatsApp.
 */

const ONE_TO_ONE_JID =
  /^(\d{6,20})(?::\d+)?@(lid|hosted\.lid|hosted|s\.whatsapp\.net|c\.us)$/;

export interface HistorySyncAnchor {
  peerJid: string;
  remoteJid: string;
  anchorId: string;
  anchorFromMe: boolean;
  anchorTimestampMs: number;
}

export type HistoryAnchorError = "no_anchor" | "no_jid";

export function historySyncAnchor(args: {
  externalThreadId: string | null;
  contactPhone: string | null;
  oldest: {
    externalMessageId: string;
    direction: "inbound" | "outbound";
    sentAtMs: number;
  } | null;
}): HistorySyncAnchor | { error: HistoryAnchorError } {
  const oldest = args.oldest;
  if (!oldest?.externalMessageId || !Number.isFinite(oldest.sentAtMs) || oldest.sentAtMs <= 0) {
    return { error: "no_anchor" };
  }
  const peerJid = peerJidFrom(args.externalThreadId) ?? peerJidFromPhone(args.contactPhone);
  if (!peerJid) return { error: "no_jid" };
  return {
    peerJid,
    remoteJid: peerJid,
    anchorId: oldest.externalMessageId,
    anchorFromMe: oldest.direction === "outbound",
    anchorTimestampMs: oldest.sentAtMs,
  };
}

function peerJidFrom(raw: string | null): string | null {
  if (!raw) return null;
  const compact = raw.replace(/\s+/g, "");
  const match = compact.match(ONE_TO_ONE_JID);
  if (!match) return null;
  return `${match[1]}@${match[2]}`;
}

function peerJidFromPhone(raw: string | null): string | null {
  if (!raw) return null;
  const digits = raw.replace(/[^\d]/g, "");
  if (!/^\d{6,20}$/.test(digits)) return null;
  return `${digits}@s.whatsapp.net`;
}

export function verlaufNachladenText(body: {
  empty?: boolean;
  reason?: string | null;
  posted?: number;
  duplicates?: number;
}): string {
  if (body.reason === "outside_window") {
    return "WhatsApp hat ältere Nachrichten geschickt. Keine davon liegt im Importfenster.";
  }
  if (body.reason === "whatsapp_returned_nothing" || body.empty) {
    return "WhatsApp hat keinen älteren Verlauf für diesen Chat geliefert.";
  }
  const posted = body.posted ?? 0;
  const duplicates = body.duplicates ?? 0;
  if (posted === 0 && duplicates > 0) {
    return "Keine neuen Nachrichten. Der vorhandene Verlauf war schon vollständig.";
  }
  if (duplicates > 0) {
    return `${posted} Nachrichten nachgeladen. ${duplicates} waren schon im Chat.`;
  }
  return `${posted} Nachrichten nachgeladen.`;
}

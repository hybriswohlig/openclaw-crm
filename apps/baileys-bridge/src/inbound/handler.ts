/**
 * Inbound message handler for one Baileys socket.
 *
 * Subscribes to `messages.upsert`. Two cases:
 *   - `key.fromMe = false`  → customer message → POST /baileys-inbound
 *   - `key.fromMe = true`   → operator typed on the linked phone (NOT via the
 *                              CRM web app) → POST /baileys-outbound, so the
 *                              CRM timeline stays mirrored with the actual
 *                              phone. Messages that the CRM itself sent come
 *                              back here too as `fromMe`; the CRM endpoint
 *                              dedupes by (channel account, externalMessageId).
 *
 * Own sends from `POST /accounts/:id/send` are NOT recorded here. Baileys
 * emits those as `messages.upsert` type `append` on `nextTick` (see
 * messages-send.js, `emitOwnEvents`). Live ingest only handles `notify`, so
 * the echo is not stored as a phone-typed message. The HTTP send handler
 * posts the row itself (`origin: "bridge-send"`) after `sendMessage` returns.
 * A history catch-up may also see `append`, but it skips ids this process
 * just sent and does not post unless the CRM opted in (`postToCrm`).
 *
 * Idempotency on both sides is enforced server-side by the unique constraint
 * on (conversation_id, external_message_id) plus an account-scoped lookup, so
 * retries / echo are safe.
 */
import { appendFile } from "node:fs/promises";
import { proto, type WAMessage, type WAMessageKey, type WASocket } from "baileys";
import { isHostedLidUser, isHostedPnUser, isLidUser, isPnUser } from "baileys";
import type { Logger } from "../lib/logger.js";
import type {
  CrmClient,
  InboundAttachment,
  InboundPayload,
  OutboundPayload,
} from "../lib/crm-client.js";
import {
  textOf,
  mediaKindOf,
  previewLabelFor,
  jidToWaId,
  jidToPeerJid,
} from "./envelope.js";
import {
  historyMediaMaxBytes,
  tryDownloadAttachment,
  withHistoryMediaSlot,
} from "./media-downloader.js";
import {
  classifyHistoryDelivery,
  type CrmIngestResult,
  type HistoryChunkStats,
  shouldKeepHistoryMessage,
} from "./history.js";
import { declaredMediaBytes } from "./envelope.js";

export interface InboundHandlerArgs {
  accountId: string;
  sock: WASocket;
  crm: CrmClient;
  log: Logger;
  /**
   * Set for a fresh pair, and for any socket once the CRM can store a
   * catch-up safely. `postToCrm` is false until that confirmation: the
   * rows are spooled on disk instead of being sent through the live
   * ingest path, which would arm the sales agent.
   */
  history: { cutoffMs: number; postToCrm: boolean } | null;
  /**
   * Ids this process just sent via `POST /accounts/:id/send`. Their append
   * echo must not be stored again as catch-up.
   */
  isBridgeSend?: (externalMessageId: string) => boolean;
  /**
   * Fired after each `messaging-history.set` chunk has been ingested.
   * Progress 100 clears the pairing catch-up flag. On-demand chunks
   * resolve a chat resync.
   */
  onHistoryChunk?: (stats: HistoryChunkStats) => void;
}

/**
 * Derive the CRM addressing fields from a message key.
 *
 * For PN-routed chats (`...@s.whatsapp.net`) this is a plain unwrap. For
 * LID-routed chats (`...@lid`) the LID digits are NOT a phone number, so the
 * real phone is resolved via `key.remoteJidAlt` (set when WhatsApp includes
 * the alt attr on the stanza) or the socket's persisted LID<->PN mapping
 * store. `peerWaId` then carries the real phone while `peerJid` keeps the
 * `@lid` addressing replies must target. Without this resolution the CRM
 * keys a SECOND conversation/contact/deal on the LID digits whenever Meta
 * routes a chat through the LID identity.
 *
 * If neither source knows the phone, `peerWaId` falls back to the LID digits
 * (the CRM detects that case by comparing against `peerJid` and skips
 * phone-identity writes).
 */
async function resolvePeerAddressing(args: {
  key: WAMessageKey;
  sock: WASocket;
  log: Logger;
}): Promise<{
  peerWaId: string;
  peerJid: string;
  peerLid: string | null;
  lidPnSource: "remoteJidAlt" | "lidMapping" | null;
}> {
  const { key, sock, log } = args;
  const remoteJid = key.remoteJid ?? "";
  const peerJid = jidToPeerJid(remoteJid);
  let peerWaId = jidToWaId(remoteJid);
  let peerLid: string | null = null;
  let lidPnSource: "remoteJidAlt" | "lidMapping" | null = null;

  // remoteJidAlt names the PEER's other identity. Defensive guard: on fromMe
  // echoes WhatsApp's sender_pn/sender_lid attrs could carry OUR OWN number
  // or LID instead — accepting that would bind the operator's identity to a
  // customer record. Ignore any alt that matches the account's own ids.
  const ownIds = [
    jidToWaId(sock.user?.id ?? ""),
    jidToWaId(sock.user?.lid ?? ""),
  ].filter(Boolean);
  let alt = key.remoteJidAlt;
  if (alt && ownIds.includes(jidToWaId(alt))) {
    alt = undefined;
  }

  if (isLidUser(remoteJid) || isHostedLidUser(remoteJid)) {
    peerLid = peerJid;
    let pnJid =
      alt && (isPnUser(alt) || isHostedPnUser(alt)) ? alt : null;
    if (pnJid) {
      lidPnSource = "remoteJidAlt";
    } else {
      try {
        // Keystore-only lookup (no network); populated automatically from
        // message envelopes, history sync and USync results on send.
        pnJid = await sock.signalRepository.lidMapping.getPNForLID(remoteJid);
        if (pnJid) lidPnSource = "lidMapping";
      } catch (err) {
        log.warn({ err, remoteJid }, "[peer] LID->PN mapping lookup failed");
      }
    }
    if (pnJid) {
      peerWaId = jidToWaId(pnJid);
    } else {
      log.warn(
        { remoteJid },
        "[peer] no PN known for LID, ingesting under LID digits",
      );
    }
  } else if (alt && (isLidUser(alt) || isHostedLidUser(alt))) {
    // PN-routed stanza that also names the peer's LID. Forward it so the CRM
    // can match LID-keyed threads/identities of the same person — WhatsApp
    // flips addressing modes per message, and without this the PN-routed half
    // of a flip can re-split the lead. Deliberately NO lidMapping.getLIDForPN
    // here: that direction falls back to a USync network query per message.
    peerLid = jidToPeerJid(alt);
  }
  return { peerWaId, peerJid, peerLid, lidPnSource };
}

const HISTORY_SPOOL = "/tmp/baileys-history-catchup.jsonl";

export function attachInboundHandler(args: InboundHandlerArgs): void {
  const { accountId, sock, crm, log, history, isBridgeSend, onHistoryChunk } = args;
  // Ids already handed to the CRM by this socket. A resync of the same
  // chat must not post them again. The CRM unique key is the other half.
  const seenHistoryIds = new Set<string>();
  let historyChain: Promise<void> = Promise.resolve();
  const runHistory = (fn: () => Promise<HistoryChunkStats>) => {
    const job = historyChain.then(fn, fn);
    historyChain = job.then(
      () => undefined,
      () => undefined,
    );
    return job;
  };

  sock.ev.on("messages.upsert", ({ messages, type }) => {
    // 'notify' = real-time delivery (inbound, and fromMe typed on the phone).
    // 'append' is offline catch-up AND the local echo of sock.sendMessage
    // (Baileys emitOwnEvents, scheduled on nextTick). Without an armed
    // catch-up, append stays dropped so a history sync cannot recreate old
    // leads and a bridge send is recorded only by the HTTP handler.
    if (type === "notify") {
      void ingestBatch({
        accountId,
        messages,
        sock,
        crm,
        log,
        historySync: false,
        postToCrm: true,
      });
      return;
    }
    if (type === "append" && history) {
      const batch = messages.slice();
      // The echo is queued on nextTick inside sendMessage, which runs before
      // sendText/sendMedia can remember the id. Wait until that continuation
      // has marked the id, then drop it from the catch-up.
      setImmediate(() => {
        void runHistory(() =>
          ingestHistory({
            accountId,
            messages: batch,
            sock,
            crm,
            log,
            cutoffMs: history.cutoffMs,
            postToCrm: history.postToCrm,
            source: "append",
            isBridgeSend,
            seenHistoryIds,
            progress: null,
            onDemand: false,
          }),
        );
      });
    }
  });

  if (!history) return;

  sock.ev.on("messaging-history.set", (chunk) => {
    const messages = chunk.messages ?? [];
    const progress = typeof chunk.progress === "number" ? chunk.progress : null;
    const onDemand = chunk.syncType === proto.HistorySync.HistorySyncType.ON_DEMAND;
    log.info(
      {
        accountId,
        count: messages.length,
        progress,
        isLatest: chunk.isLatest ?? null,
        syncType: chunk.syncType ?? null,
      },
      "[history] chunk",
    );
    // One chunk at a time. FULL syncs are large; overlapping them held
    // every media buffer at once. Messages inside a chunk are posted
    // one by one and their proto body is dropped after the CRM write.
    void runHistory(() =>
      ingestHistory({
        accountId,
        messages,
        sock,
        crm,
        log,
        cutoffMs: history.cutoffMs,
        postToCrm: history.postToCrm,
        source: "messaging-history.set",
        isBridgeSend,
        seenHistoryIds,
        progress,
        onDemand,
      }),
    ).then((stats) => onHistoryChunk?.(stats));
  });
}

function messageSentAtMs(msg: WAMessage): number {
  const raw = msg.messageTimestamp;
  const seconds = typeof raw === "number" ? raw : Number(raw ?? 0);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return seconds * 1000;
}

interface HistoryDelivery {
  seen: Set<string>;
  posted: number;
  duplicates: number;
  failed: number;
  mediaDownloaded: number;
}

async function ingestBatch(args: {
  accountId: string;
  messages: WAMessage[];
  sock: WASocket;
  crm: CrmClient;
  log: Logger;
  historySync: boolean;
  /** History rows default to spool-only. Live notify passes true. */
  postToCrm?: boolean;
  delivery?: HistoryDelivery;
}): Promise<void> {
  const {
    accountId,
    messages,
    sock,
    crm,
    log,
    historySync,
    postToCrm = false,
    delivery,
  } = args;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    try {
      if (msg?.key?.fromMe) {
        await ingestOutboundOne({
          accountId,
          msg,
          sock,
          crm,
          log,
          historySync,
          postToCrm,
          delivery,
        });
      } else {
        await ingestOne({
          accountId,
          msg,
          sock,
          crm,
          log,
          historySync,
          postToCrm,
          delivery,
        });
      }
    } catch (err) {
      if (delivery) delivery.failed += 1;
      log.error(
        { err, accountId, msgId: msg?.key?.id, fromMe: !!msg?.key?.fromMe },
        "[inbound] ingest failed",
      );
    } finally {
      // The decoded history proto is the large object. The CRM payload
      // has already been posted, so the message tree can be collected
      // before the next row. Live notify has no delivery tracker.
      if (delivery && msg) msg.message = null;
      if (delivery && i > 0 && i % 20 === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    }
  }
}

async function ingestHistory(args: {
  accountId: string;
  messages: WAMessage[];
  sock: WASocket;
  crm: CrmClient;
  log: Logger;
  cutoffMs: number;
  postToCrm: boolean;
  source: string;
  isBridgeSend?: (externalMessageId: string) => boolean;
  seenHistoryIds: Set<string>;
  progress: number | null;
  onDemand: boolean;
}): Promise<HistoryChunkStats> {
  const {
    accountId,
    messages,
    sock,
    crm,
    log,
    cutoffMs,
    postToCrm,
    source,
    isBridgeSend,
    seenHistoryIds,
    progress,
    onDemand,
  } = args;
  const received = messages.length;
  const ranked = messages
    .map((msg, index) => ({ msg, index }))
    .filter(({ msg }) =>
      shouldKeepHistoryMessage(
        messageSentAtMs(msg),
        cutoffMs,
        msg.key?.id,
        isBridgeSend,
      ),
    )
    .sort(
      (a, b) =>
        messageSentAtMs(a.msg) - messageSentAtMs(b.msg) || a.index - b.index,
    );
  const delivery: HistoryDelivery = {
    seen: seenHistoryIds,
    posted: 0,
    duplicates: 0,
    failed: 0,
    mediaDownloaded: 0,
  };
  const stats = (): HistoryChunkStats => ({
    received,
    inWindow: ranked.length,
    posted: delivery.posted,
    duplicates: delivery.duplicates,
    failed: delivery.failed,
    mediaDownloaded: delivery.mediaDownloaded,
    progress,
    onDemand,
  });
  if (ranked.length === 0) {
    log.info(
      { accountId, source, received, cutoffMs },
      "[history] nothing inside the catch-up window",
    );
    return stats();
  }
  log.info(
    { accountId, source, received, ingesting: ranked.length },
    "[history] ingesting catch-up",
  );
  await ingestBatch({
    accountId,
    messages: ranked.map((row) => row.msg),
    sock,
    crm,
    log,
    historySync: true,
    postToCrm,
    delivery,
  });
  return stats();
}

function noteHistoryResult(delivery: HistoryDelivery | undefined, id: string, result: CrmIngestResult): void {
  if (!delivery) return;
  const outcome = classifyHistoryDelivery(delivery.seen, id, result);
  if (outcome === "posted") delivery.posted += 1;
  else if (outcome === "crm_duplicate" || outcome === "in_process_duplicate") delivery.duplicates += 1;
  else if (outcome === "failed") delivery.failed += 1;
}

async function spoolHistory(
  kind: "in" | "out",
  payload: InboundPayload | OutboundPayload,
): Promise<void> {
  await appendFile(HISTORY_SPOOL, JSON.stringify({ kind, payload }) + "\n");
}

async function attachmentsFor(args: {
  msg: WAMessage;
  sock: WASocket;
  log: Logger;
  historySync: boolean;
  delivery?: HistoryDelivery;
}): Promise<InboundAttachment[]> {
  if (!args.msg.message) return [];
  const kind = mediaKindOf(args.msg.message);
  if (!kind) return [];
  // Live notify stays one download on the existing 25 MB cap.
  if (!args.historySync) {
    const att = await tryDownloadAttachment({ msg: args.msg, sock: args.sock, log: args.log });
    return att ? [att] : [];
  }
  const cap = historyMediaMaxBytes();
  const declared = declaredMediaBytes(args.msg.message);
  if (declared != null && declared > cap) {
    args.log.info(
      { fileSize: declared, cap },
      "[history] media over cap, preview only",
    );
    return [];
  }
  const att = await withHistoryMediaSlot(() =>
    tryDownloadAttachment({
      msg: args.msg,
      sock: args.sock,
      log: args.log,
      maxBytes: cap,
    }),
  );
  if (att && args.delivery) args.delivery.mediaDownloaded += 1;
  return att ? [att] : [];
}

async function ingestOne(args: {
  accountId: string;
  msg: WAMessage;
  sock: WASocket;
  crm: CrmClient;
  log: Logger;
  historySync?: boolean;
  /** Default false so a catch-up cannot post unless the caller opts in. */
  postToCrm?: boolean;
  delivery?: HistoryDelivery;
}): Promise<void> {
  const {
    accountId,
    msg,
    sock,
    crm,
    log,
    historySync = false,
    postToCrm = false,
    delivery,
  } = args;
  const key = msg.key;
  if (!key?.id || !key?.remoteJid) return;
  if (key.fromMe) return;
  if (key.remoteJid === "status@broadcast") return;
  if (!msg.message) return;

  // Match the JID domain, not just the digits: new-format group ids
  // (120363…@g.us) are pure digits and would pass the numeric guard below,
  // then surface in the CRM as digit-named fake 1:1 chats.
  if (/@(?:g\.us|newsletter|broadcast)$/.test(key.remoteJid)) {
    log.debug(
      { accountId, remoteJid: key.remoteJid },
      "[inbound] skipping group/channel thread",
    );
    return;
  }

  const { peerWaId, peerJid, peerLid, lidPnSource } =
    await resolvePeerAddressing({ key, sock, log });
  if (!/^\d{6,20}$/.test(peerWaId)) {
    // Group / channel / newsletter — skip for now; CRM only ingests 1:1.
    log.debug(
      { accountId, remoteJid: key.remoteJid },
      "[inbound] skipping non-1:1 thread",
    );
    return;
  }

  const body = textOf(msg.message);
  const kind = mediaKindOf(msg.message);
  const previewLabel = previewLabelFor(kind);
  // Protocol, reaction, and other non-content history rows would mint empty
  // threads. Live notify keeps its previous behaviour.
  if (historySync && !body.trim() && !kind) return;
  if (
    historySync &&
    delivery &&
    classifyHistoryDelivery(delivery.seen, key.id, null) === "in_process_duplicate"
  ) {
    delivery.duplicates += 1;
    return;
  }

  const attachments = await attachmentsFor({ msg, sock, log, historySync, delivery });

  const sentAtSeconds =
    typeof msg.messageTimestamp === "number"
      ? msg.messageTimestamp
      : Number(msg.messageTimestamp ?? 0);
  const sentAt = sentAtSeconds
    ? new Date(sentAtSeconds * 1000).toISOString()
    : new Date().toISOString();

  const payload: InboundPayload = {
    accountId,
    peerWaId,
    peerJid,
    peerLid,
    peerName: msg.pushName ?? null,
    body,
    previewLabel,
    externalMessageId: key.id,
    sentAt,
    historySync: historySync || undefined,
    rawHeaders: {
      provider: "baileys-inhouse",
      messageType: kind ?? "text",
      participant: key.participant ?? null,
      ...(historySync ? { source: "history-sync" } : {}),
      ...(peerLid ? { lid: peerLid, lidPnSource } : {}),
    },
    attachments: attachments.length > 0 ? attachments : undefined,
  };

  if (historySync && !postToCrm) {
    await spoolHistory("in", payload);
    noteHistoryResult(delivery, key.id, { ok: true, duplicate: false, skipped: false });
  } else {
    noteHistoryResult(delivery, key.id, await crm.postInbound(payload));
  }
}

/**
 * Mirror of `ingestOne` for `key.fromMe = true` events: messages the operator
 * typed directly on the linked WhatsApp Business smartphone app. Posts to the
 * CRM's `/baileys-outbound` endpoint. Whichever side persists first wins; the
 * other side's insert silently no-ops via the unique-index constraint.
 */
async function ingestOutboundOne(args: {
  accountId: string;
  msg: WAMessage;
  sock: WASocket;
  crm: CrmClient;
  log: Logger;
  historySync?: boolean;
  /** Default false so a catch-up cannot post unless the caller opts in. */
  postToCrm?: boolean;
  delivery?: HistoryDelivery;
}): Promise<void> {
  const {
    accountId,
    msg,
    sock,
    crm,
    log,
    historySync = false,
    postToCrm = false,
    delivery,
  } = args;
  const key = msg.key;
  if (!key?.id || !key?.remoteJid) return;
  if (!key.fromMe) return;
  if (key.remoteJid === "status@broadcast") return;
  if (!msg.message) return;

  // See ingestOne: new-format group ids are pure digits — match the domain.
  if (/@(?:g\.us|newsletter|broadcast)$/.test(key.remoteJid)) {
    log.debug(
      { accountId, remoteJid: key.remoteJid },
      "[outbound] skipping group/channel thread",
    );
    return;
  }

  // remoteJid here is the *recipient* (the customer the operator is texting).
  const { peerWaId, peerJid, peerLid, lidPnSource } =
    await resolvePeerAddressing({ key, sock, log });
  if (!/^\d{6,20}$/.test(peerWaId)) {
    log.debug(
      { accountId, remoteJid: key.remoteJid },
      "[outbound] skipping non-1:1 thread",
    );
    return;
  }

  const body = textOf(msg.message);
  const kind = mediaKindOf(msg.message);
  const previewLabel = previewLabelFor(kind);
  if (historySync && !body.trim() && !kind) return;
  if (
    historySync &&
    delivery &&
    classifyHistoryDelivery(delivery.seen, key.id, null) === "in_process_duplicate"
  ) {
    delivery.duplicates += 1;
    return;
  }

  const attachments = await attachmentsFor({ msg, sock, log, historySync, delivery });

  const sentAtSeconds =
    typeof msg.messageTimestamp === "number"
      ? msg.messageTimestamp
      : Number(msg.messageTimestamp ?? 0);
  const sentAt = sentAtSeconds
    ? new Date(sentAtSeconds * 1000).toISOString()
    : new Date().toISOString();

  const payload: OutboundPayload = {
    accountId,
    peerWaId,
    peerJid,
    peerLid,
    body,
    previewLabel,
    externalMessageId: key.id,
    sentAt,
    historySync: historySync || undefined,
    rawHeaders: {
      provider: "baileys-inhouse",
      source: historySync ? "history-sync" : "phone-direct",
      messageType: kind ?? "text",
      ...(peerLid ? { lid: peerLid, lidPnSource } : {}),
    },
    attachments: attachments.length > 0 ? attachments : undefined,
  };

  if (historySync && !postToCrm) {
    await spoolHistory("out", payload);
    noteHistoryResult(delivery, key.id, { ok: true, duplicate: false, skipped: false });
  } else if (historySync) {
    noteHistoryResult(delivery, key.id, await crm.postOutboundResult(payload));
  } else {
    await crm.postOutbound(payload);
  }
}

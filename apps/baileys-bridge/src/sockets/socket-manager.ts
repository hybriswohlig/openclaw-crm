/**
 * Per-account Baileys socket manager.
 *
 * Owns one WhatsApp WebSocket per channel-account, plus the lifecycle
 * machinery that pushes pairing updates back to the CRM and
 * automatically reconnects on transient disconnects.
 *
 * Thread-safe-ish: each `start(accountId)` call coalesces with any
 * already-running entry, so the HTTP control plane can fire the same
 * call repeatedly without spawning duplicate sockets.
 */
import { makeWASocket, proto } from "baileys";
import type { WASocket } from "baileys";
import type { Logger } from "../lib/logger.js";
import type { CrmClient } from "../lib/crm-client.js";
import {
  makeCrmAuthState,
  type CrmAuthStateHandle,
} from "../auth-state/crm-auth-state.js";
import { attachInboundHandler } from "../inbound/handler.js";
import { allowHistorySyncType, historyCatchupConfig } from "../inbound/history.js";
import { attachStatusHandler } from "../inbound/status-handler.js";
import {
  peerJidFor,
  postBridgeSendRecord,
  type BridgeSendRecord,
} from "../outbound/record-send.js";
import {
  BAILEYS_RESUME_GIVE_UP_MS,
  classifyDisconnect,
  pushPairingUpdate,
  resumeConnectGaveUp,
} from "./lifecycle.js";

interface Entry {
  accountId: string;
  sock: WASocket | null;
  authState: CrmAuthStateHandle | null;
  status:
    | "starting"
    | "awaiting_qr"
    | "connecting"
    | "connected"
    | "stopped"
    | "logged_out"
    | "error";
  retryCount: number;
  lastError: string | null;
  // True between an explicit stop() and the close handler firing — prevents
  // the auto-reconnect logic from racing with operator intent.
  stopRequested: boolean;
  // Set when a restored session never leaves `connecting`. The close
  // handler must not schedule another resume of the same dead creds.
  resumeAbandoned: boolean;
  resumeWatch: ReturnType<typeof setTimeout> | null;
}

export interface SocketManagerOptions {
  crm: CrmClient;
  log: Logger;
}

export class SocketManager {
  private readonly entries = new Map<string, Entry>();
  private readonly crm: CrmClient;
  private readonly log: Logger;
  /** WhatsApp ids this process just sent. History catch-up must not re-ingest them. */
  private readonly bridgeSendIds = new Set<string>();

  constructor(opts: SocketManagerOptions) {
    this.crm = opts.crm;
    this.log = opts.log;
  }

  has(accountId: string): boolean {
    return this.entries.has(accountId);
  }

  health(): Array<{
    id: string;
    status: Entry["status"];
    retryCount: number;
    lastError: string | null;
  }> {
    return [...this.entries.values()].map((e) => ({
      id: e.accountId,
      status: e.status,
      retryCount: e.retryCount,
      lastError: e.lastError,
    }));
  }

  /** Idempotent. Starts a new socket if none is running for this account. */
  async start(accountId: string): Promise<void> {
    const existing = this.entries.get(accountId);
    if (existing && existing.status !== "stopped" && existing.status !== "error" && existing.status !== "logged_out") {
      this.log.debug({ accountId }, "[manager] already running, no-op");
      return;
    }
    const entry: Entry = existing ?? {
      accountId,
      sock: null,
      authState: null,
      status: "starting",
      retryCount: 0,
      lastError: null,
      stopRequested: false,
      resumeAbandoned: false,
      resumeWatch: null,
    };
    entry.status = "starting";
    entry.lastError = null;
    entry.stopRequested = false;
    entry.resumeAbandoned = false;
    this.entries.set(accountId, entry);
    await this.spawnSocket(entry);
  }

  /** Idempotent. Ends the socket but does NOT clear auth state. */
  async stop(accountId: string): Promise<void> {
    const entry = this.entries.get(accountId);
    if (!entry) return;
    this.clearResumeWatch(entry);
    entry.stopRequested = true;
    try {
      await entry.authState?.flush();
    } catch (err) {
      this.log.warn({ err, accountId }, "[manager] flush on stop failed");
    }
    try {
      entry.sock?.end(undefined);
    } catch (err) {
      this.log.warn({ err, accountId }, "[manager] sock.end threw");
    }
    entry.sock = null;
    entry.status = "stopped";
  }

  async stopAll(): Promise<void> {
    await Promise.all([...this.entries.keys()].map((id) => this.stop(id)));
  }

  /** Used by the HTTP send route. Returns the assigned key.id. */
  async sendText(
    accountId: string,
    peerWaId: string,
    body: string,
  ): Promise<{ keyId: string }> {
    const entry = this.entries.get(accountId);
    if (!entry || !entry.sock || entry.status !== "connected") {
      throw new Error(
        `account ${accountId} is not connected (status=${entry?.status ?? "missing"})`,
      );
    }
    const jid = peerJidFor(peerWaId);
    const result = await entry.sock.sendMessage(jid, { text: body });
    if (!result?.key?.id) {
      throw new Error("sendMessage returned no key.id");
    }
    this.rememberBridgeSend(result.key.id);
    return { keyId: result.key.id };
  }

  async sendMedia(
    accountId: string,
    peerWaId: string,
    media: {
      kind: "image" | "video" | "audio" | "document";
      mediaBase64: string;
      mimeType: string;
      fileName?: string;
      caption?: string;
    },
  ): Promise<{ keyId: string }> {
    const entry = this.entries.get(accountId);
    if (!entry || !entry.sock || entry.status !== "connected") {
      throw new Error(
        `account ${accountId} is not connected (status=${entry?.status ?? "missing"})`,
      );
    }
    const jid = peerJidFor(peerWaId);
    const buf = Buffer.from(media.mediaBase64, "base64");

    let content: Parameters<WASocket["sendMessage"]>[1];
    switch (media.kind) {
      case "image":
        content = {
          image: buf,
          mimetype: media.mimeType,
          caption: media.caption,
        };
        break;
      case "video":
        content = {
          video: buf,
          mimetype: media.mimeType,
          caption: media.caption,
        };
        break;
      case "audio":
        content = {
          audio: buf,
          mimetype: media.mimeType,
          ptt: media.mimeType.startsWith("audio/ogg"),
        };
        break;
      case "document":
        content = {
          document: buf,
          mimetype: media.mimeType,
          fileName: media.fileName ?? "document",
          caption: media.caption,
        };
        break;
    }
    const result = await entry.sock.sendMessage(jid, content);
    if (!result?.key?.id) {
      throw new Error("sendMessage returned no key.id");
    }
    this.rememberBridgeSend(result.key.id);
    return { keyId: result.key.id };
  }

  /**
   * Tell the CRM about a message `sendText` / `sendMedia` already delivered.
   * Never sends. A CRM failure is logged and reported as `false` so the HTTP
   * handler can still return the WhatsApp id (a 500 here would retry and
   * deliver a second copy).
   */
  async recordBridgeSend(args: BridgeSendRecord): Promise<boolean> {
    try {
      const result = await postBridgeSendRecord(this.crm, args);
      if (result === "skipped") {
        this.log.info(
          { accountId: args.accountId, peer: args.peerWaId },
          "[send] skip CRM record for non-1:1 peer",
        );
        return false;
      }
      if (result === "rejected") {
        this.log.error(
          {
            accountId: args.accountId,
            externalMessageId: args.externalMessageId,
          },
          "[send] CRM rejected outbound record",
        );
        return false;
      }
      return true;
    } catch (err) {
      this.log.error(
        {
          err,
          accountId: args.accountId,
          externalMessageId: args.externalMessageId,
        },
        "[send] CRM record failed",
      );
      return false;
    }
  }

  // ── private ───────────────────────────────────────────────────────────

  private rememberBridgeSend(id: string): void {
    this.bridgeSendIds.add(id);
    if (this.bridgeSendIds.size <= 4000) return;
    const oldest = this.bridgeSendIds.values().next().value;
    if (oldest) this.bridgeSendIds.delete(oldest);
  }

  private clearResumeWatch(entry: Entry): void {
    if (!entry.resumeWatch) return;
    clearTimeout(entry.resumeWatch);
    entry.resumeWatch = null;
  }

  /**
   * Only for a restored session. A socket that reaches `connected` or a
   * QR clears this timer; nothing here stops any other account, and a
   * deploy does not walk already-open sockets.
   */
  private armResumeWatch(entry: Entry, resuming: boolean): void {
    this.clearResumeWatch(entry);
    if (!resuming) return;
    const startedAt = Date.now();
    const { accountId } = entry;
    entry.resumeWatch = setTimeout(() => {
      const live = this.entries.get(accountId);
      if (!live || live !== entry) return;
      const elapsedMs = Date.now() - startedAt;
      if (!resumeConnectGaveUp({ resuming: true, status: live.status, elapsedMs })) {
        return;
      }
      live.resumeAbandoned = true;
      live.status = "error";
      live.lastError = "resume_timeout";
      live.resumeWatch = null;
      try {
        live.sock?.end(undefined);
      } catch (err) {
        this.log.warn({ err, accountId }, "[manager] end after resume timeout failed");
      }
      void pushPairingUpdate(
        { accountId, crm: this.crm, log: this.log.child({ accountId }) },
        { status: "error", disconnectReason: "resume_timeout" },
      );
    }, BAILEYS_RESUME_GIVE_UP_MS);
  }

  private async spawnSocket(entry: Entry): Promise<void> {
    const { accountId } = entry;
    const accountLog = this.log.child({ accountId });
    this.clearResumeWatch(entry);

    try {
      const authState = await makeCrmAuthState({
        accountId,
        crm: this.crm,
        log: accountLog,
      });
      entry.authState = authState;

      const cursor = await this.crm.getHistoryCursor(accountId);
      // `registered` stays false on restored sessions in this deployment.
      // A missing `me` id is the fresh-pair case that still needs a QR.
      const freshPair = !authState.state.creds.me?.id;
      // postToCrm stays false unless the CRM opted in. A missing cursor
      // spools a fresh pair and leaves a restored session with no catch-up,
      // so a restart cannot replay history through live ingest.
      const history = historyCatchupConfig({
        freshPair,
        cursorSupported: cursor.supported,
        historySince: cursor.historySince,
      });
      const requestFullHistory = freshPair;
      if (history) {
        accountLog.info(
          {
            cutoff: new Date(history.cutoffMs).toISOString(),
            requestFullHistory,
            postToCrm: history.postToCrm,
          },
          "[manager] history catch-up armed",
        );
      }

      const sock = makeWASocket({
        auth: authState.state,
        logger: accountLog as never,
        printQRInTerminal: false,
        markOnlineOnConnect: false,
        syncFullHistory: requestFullHistory,
        // Library default drops HistorySyncType.FULL, which is the chunk
        // syncFullHistory asks the phone to send. Accept it only on a fresh
        // pair; the handler then applies the CRM window.
        shouldSyncHistoryMessage: (notification) =>
          allowHistorySyncType({
            isFull: notification.syncType === proto.HistorySync.HistorySyncType.FULL,
            requestFullHistory,
          }),
      });
      entry.sock = sock;
      entry.status = "starting";
      this.armResumeWatch(entry, !freshPair);

      sock.ev.on("creds.update", () => authState.markDirty());

      attachInboundHandler({
        accountId,
        sock,
        crm: this.crm,
        log: accountLog,
        history,
        isBridgeSend: (id) => this.bridgeSendIds.has(id),
      });
      attachStatusHandler({ accountId, sock, crm: this.crm, log: accountLog });

      sock.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          this.clearResumeWatch(entry);
          entry.resumeAbandoned = false;
          entry.status = "awaiting_qr";
          await pushPairingUpdate(
            { accountId, crm: this.crm, log: accountLog },
            { status: "awaiting_qr", qrPayload: qr },
          );
        }

        if (connection === "connecting") {
          entry.status = "connecting";
          await pushPairingUpdate(
            { accountId, crm: this.crm, log: accountLog },
            { status: "connecting" },
          );
        }

        if (connection === "open") {
          this.clearResumeWatch(entry);
          entry.resumeAbandoned = false;
          entry.status = "connected";
          entry.retryCount = 0;
          entry.lastError = null;
          const ownJid = sock.user?.id ?? null;
          await pushPairingUpdate(
            { accountId, crm: this.crm, log: accountLog },
            { status: "connected", ownJid, qrPayload: null },
          );
        }

        if (connection === "close") {
          this.clearResumeWatch(entry);
          if (entry.stopRequested) {
            entry.status = "stopped";
            return;
          }
          if (entry.resumeAbandoned) {
            entry.status = "error";
            return;
          }
          const decision = classifyDisconnect(lastDisconnect, entry.retryCount);
          if (decision.action === "stop_logged_out") {
            entry.status = "logged_out";
            try {
              await authState.clear();
            } catch (err) {
              accountLog.warn(
                { err },
                "[manager] auth-state clear on logout failed",
              );
            }
            await pushPairingUpdate(
              { accountId, crm: this.crm, log: accountLog },
              { status: "logged_out", disconnectReason: decision.reason },
            );
            return;
          }
          if (decision.action === "stop_error") {
            entry.status = "error";
            entry.lastError = decision.reason;
            await pushPairingUpdate(
              { accountId, crm: this.crm, log: accountLog },
              { status: "error", disconnectReason: decision.reason },
            );
            return;
          }
          // Reconnect path.
          entry.retryCount += 1;
          accountLog.info(
            { delayMs: decision.delayMs, retryCount: entry.retryCount },
            "[manager] reconnecting after close",
          );
          setTimeout(() => {
            // Latest entry may have been replaced; re-fetch.
            const live = this.entries.get(accountId);
            if (!live || live.stopRequested) return;
            void this.spawnSocket(live);
          }, decision.delayMs);
        }
      });
    } catch (err) {
      this.clearResumeWatch(entry);
      entry.status = "error";
      entry.lastError = err instanceof Error ? err.message : String(err);
      accountLog.error({ err }, "[manager] spawn failed");
      await pushPairingUpdate(
        { accountId, crm: this.crm, log: accountLog },
        {
          status: "error",
          disconnectReason: entry.lastError ?? "spawn_failed",
        },
      );
    }
  }
}


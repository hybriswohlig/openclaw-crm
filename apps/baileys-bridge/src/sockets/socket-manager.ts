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
import {
  allowHistorySyncType,
  decideFullHistoryRequest,
  HISTORY_RESYNC_TIMEOUT_MS,
  historyCatchupComplete,
  historyCatchupConfig,
  historyCutoffMs,
  historyResyncOutcome,
  ON_DEMAND_HISTORY_COUNT,
  type HistoryChunkStats,
  type HistoryResyncOutcome,
} from "../inbound/history.js";
import { attachStatusHandler } from "../inbound/status-handler.js";
import {
  peerJidFor,
  postBridgeSendRecord,
  type BridgeSendRecord,
} from "../outbound/record-send.js";
import {
  BAILEYS_RESUME_GIVE_UP_MS,
  classifyDisconnect,
  isConnectionFailure,
  pushPairingUpdate,
  resumeConnectGaveUp,
} from "./lifecycle.js";
import { resolveWaWebVersion, type ResolvedWaVersion } from "./wa-version.js";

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
  // Bumped by stop/reset so a close or reconnect from the socket we just
  // ended cannot overwrite the next spawn for this same account.
  epoch: number;
  /** Consecutive CB:failure ("Connection Failure") closes. Reset by any other result. */
  connectionFailureStreak: number;
}

type OpenSocket = (config: Parameters<typeof makeWASocket>[0]) => WASocket;

export interface SocketManagerOptions {
  crm: CrmClient;
  log: Logger;
  /**
   * Production uses Baileys. Tests pass a fake so a reset can be exercised
   * without opening a WhatsApp socket.
   */
  openSocket?: OpenSocket;
  /**
   * Test seam. Production calls fetchLatestBaileysVersion. Tests pass a
   * stub so the suite does not call GitHub.
   */
  resolveWaVersion?: () => Promise<ResolvedWaVersion>;
}

export class SocketManager {
  private readonly entries = new Map<string, Entry>();
  private readonly crm: CrmClient;
  private readonly log: Logger;
  private readonly openSocket: OpenSocket;
  private readonly resolveWaVersion: () => Promise<ResolvedWaVersion>;
  /** Cached after a lookup that actually returned a tuple. */
  private cachedWaVersion: ResolvedWaVersion | null = null;
  /** WhatsApp ids this process just sent. History catch-up must not re-ingest them. */
  private readonly bridgeSendIds = new Set<string>();
  /** On-demand history pulls waiting for one `messaging-history.set` chunk. */
  private readonly historyWaiters = new Map<string, Array<(stats: HistoryChunkStats) => void>>();

  constructor(opts: SocketManagerOptions) {
    this.crm = opts.crm;
    this.log = opts.log;
    this.openSocket = opts.openSocket ?? ((config) => makeWASocket(config));
    this.resolveWaVersion = opts.resolveWaVersion ?? resolveWaWebVersion;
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
      epoch: 0,
      connectionFailureStreak: 0,
    };
    entry.status = "starting";
    entry.lastError = null;
    entry.stopRequested = false;
    entry.resumeAbandoned = false;
    entry.connectionFailureStreak = 0;
    this.entries.set(accountId, entry);
    await this.spawnSocket(entry);
  }

  /** Idempotent. Ends the socket but does NOT clear auth state. */
  async stop(accountId: string): Promise<void> {
    const entry = this.entries.get(accountId);
    if (!entry) return;
    await this.halt(entry, "flush");
  }

  /**
   * Drop this account's saved session and open a fresh socket that can
   * emit a QR. Does not flush the old creds. No other account is stopped
   * or started.
   */
  async reset(accountId: string): Promise<void> {
    const entry = this.entries.get(accountId);
    if (entry) {
      await this.halt(entry, "discard");
    } else {
      await this.crm.putAuthState(accountId, null);
    }
    await this.start(accountId);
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
   * Ask the linked phone for older messages in one chat.
   *
   * Uses Baileys `fetchMessageHistory`, a peer-data request to our own
   * phone. It does not call `sendMessage` and does not send a read receipt.
   * The result is ingested on `messaging-history.set` (same dedupe, LID
   * mapping, and history-media path as the pairing sync). WhatsApp often
   * returns nothing; that is `empty`, not an exception.
   */
  async syncChatHistory(
    accountId: string,
    args: {
      peerJid: string;
      anchor: { remoteJid: string; id: string; fromMe: boolean; timestampMs: number };
      count?: number;
      timeoutMs?: number;
    },
  ): Promise<
    | HistoryResyncOutcome
    | { ok: false; error: "not_connected" | "not_a_chat" | "unavailable"; message: string }
  > {
    if (/@(?:g\.us|newsletter|broadcast)$/.test(args.peerJid) || args.peerJid === "status@broadcast") {
      return {
        ok: false,
        error: "not_a_chat",
        message: "Verlauf kann nur für einen Einzelchat nachgeladen werden.",
      };
    }
    const entry = this.entries.get(accountId);
    if (!entry?.sock || entry.status !== "connected") {
      return {
        ok: false,
        error: "not_connected",
        message: "Dieses WhatsApp-Konto ist gerade nicht verbunden.",
      };
    }
    if (typeof entry.sock.fetchMessageHistory !== "function") {
      return {
        ok: false,
        error: "unavailable",
        message: "Diese Bridge-Version kann keinen Verlauf nachladen.",
      };
    }
    const count = Math.min(
      ON_DEMAND_HISTORY_COUNT,
      Math.max(1, args.count ?? ON_DEMAND_HISTORY_COUNT),
    );
    const timeoutMs = args.timeoutMs ?? HISTORY_RESYNC_TIMEOUT_MS;
    let rejected = false;
    const chunk = await new Promise<HistoryChunkStats | null>((resolve) => {
      let settled = false;
      const finish = (stats: HistoryChunkStats | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const list = this.historyWaiters.get(accountId) ?? [];
        this.historyWaiters.set(
          accountId,
          list.filter((waiter) => waiter !== onChunk),
        );
        resolve(stats);
      };
      const onChunk = (stats: HistoryChunkStats) => finish(stats);
      const timer = setTimeout(() => finish(null), timeoutMs);
      const list = this.historyWaiters.get(accountId) ?? [];
      list.push(onChunk);
      this.historyWaiters.set(accountId, list);
      void entry.sock!.fetchMessageHistory(
        count,
        {
          remoteJid: args.anchor.remoteJid,
          id: args.anchor.id,
          fromMe: args.anchor.fromMe,
        },
        args.anchor.timestampMs,
      ).then(
        () => undefined,
        (err: unknown) => {
          this.log.warn({ err, accountId }, "[history] on-demand request failed");
          rejected = true;
          finish(null);
        },
      );
    });
    if (rejected) {
      return {
        ok: false,
        error: "unavailable",
        message: "WhatsApp hat die Verlaufsanfrage abgelehnt.",
      };
    }
    if (!chunk) {
      return historyResyncOutcome({
        timedOut: true,
        received: 0,
        inWindow: 0,
        posted: 0,
        duplicates: 0,
        failed: 0,
        mediaDownloaded: 0,
      });
    }
    return historyResyncOutcome({ timedOut: false, ...chunk });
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

  private async currentWaVersion(): Promise<ResolvedWaVersion> {
    if (this.cachedWaVersion?.version) return this.cachedWaVersion;
    try {
      const resolved = await this.resolveWaVersion();
      if (resolved.version) {
        this.cachedWaVersion = resolved;
        this.log.info(
          { version: resolved.version.join("."), latest: resolved.isLatest },
          "[manager] whatsapp web version",
        );
      } else {
        this.log.warn("[manager] whatsapp web version unavailable, using library default");
      }
      return resolved;
    } catch (err) {
      this.log.warn({ err }, "[manager] whatsapp web version lookup failed");
      return { isLatest: false };
    }
  }

  private rememberBridgeSend(id: string): void {
    this.bridgeSendIds.add(id);
    if (this.bridgeSendIds.size <= 4000) return;
    const oldest = this.bridgeSendIds.values().next().value;
    if (oldest) this.bridgeSendIds.delete(oldest);
  }

  /**
   * `flush` writes the latest creds (normal stop). `discard` cancels that
   * write, deletes the CRM blob, and only then ends the socket so a
   * creds.update from the dying socket cannot put the old session back.
   */
  private async halt(entry: Entry, mode: "flush" | "discard"): Promise<void> {
    const { accountId } = entry;
    this.clearResumeWatch(entry);
    entry.stopRequested = true;
    entry.epoch += 1;

    const auth = entry.authState;
    if (mode === "discard") entry.authState = null;

    let discardError: unknown = null;
    try {
      if (mode === "flush") {
        await auth?.flush();
      } else if (auth) {
        await auth.clear();
      } else {
        await this.crm.putAuthState(accountId, null);
      }
    } catch (err) {
      if (mode === "flush") {
        this.log.warn({ err, accountId }, "[manager] flush on stop failed");
      } else {
        discardError = err;
        this.log.warn({ err, accountId }, "[manager] reset clear failed");
      }
    }

    try {
      entry.sock?.end(undefined);
    } catch (err) {
      this.log.warn({ err, accountId }, "[manager] sock.end threw");
    }
    entry.sock = null;
    entry.status = "stopped";
    if (discardError) throw discardError;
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
    const epoch = entry.epoch;
    entry.resumeWatch = setTimeout(() => {
      const live = this.entries.get(accountId);
      if (!live || live !== entry || live.epoch !== epoch) return;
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
    const epoch = entry.epoch;
    const accountLog = this.log.child({ accountId });
    this.clearResumeWatch(entry);
    const stale = () => entry.epoch !== epoch;

    try {
      const authState = await makeCrmAuthState({
        accountId,
        crm: this.crm,
        log: accountLog,
      });
      if (stale()) return;
      entry.authState = authState;

      const cursor = await this.crm.getHistoryCursor(accountId);
      if (stale()) return;
      const waVersion = await this.currentWaVersion();
      if (stale()) return;
      // `registered` stays false on restored sessions in this deployment.
      // A missing `me` id is the fresh-pair case that still needs a QR.
      // Full history does NOT use that: after the scan WhatsApp reconnects
      // with `me.id` already stored, and that is the socket that receives
      // the chunks. The catch-up flag is set when creds are first created
      // and cleared when progress reaches 100.
      const freshPair = !authState.state.creds.me?.id;
      const requestFullHistory = decideFullHistoryRequest({
        catchupPending: authState.isHistoryCatchupPending(),
        hasIdentity: !freshPair,
      }).requestFullHistory;
      // postToCrm stays false unless the CRM opted in. A missing cursor
      // spools a fresh pair and leaves a restored session with no catch-up,
      // so a restart cannot replay history through live ingest. A pending
      // catch-up still accepts FULL and spools when the cursor is absent.
      const history =
        historyCatchupConfig({
          freshPair,
          cursorSupported: cursor.supported,
          historySince: cursor.historySince,
        }) ??
        (requestFullHistory
          ? { cutoffMs: historyCutoffMs(null), postToCrm: false }
          : null);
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

      const sock = this.openSocket({
        // Browser stays the library default (macOS / Chrome). The handshake
        // rejection is the client revision, not that platform string.
        ...(waVersion.version ? { version: waVersion.version } : {}),
        auth: authState.state,
        logger: accountLog as never,
        printQRInTerminal: false,
        markOnlineOnConnect: false,
        syncFullHistory: requestFullHistory,
        // Library default drops HistorySyncType.FULL, which is the chunk
        // syncFullHistory asks the phone to send. Accept it only while the
        // pairing catch-up is still pending. The handler applies the window.
        shouldSyncHistoryMessage: (notification) =>
          allowHistorySyncType({
            isFull: notification.syncType === proto.HistorySync.HistorySyncType.FULL,
            requestFullHistory,
          }),
      });
      if (stale()) {
        try {
          sock.end(undefined);
        } catch (err) {
          accountLog.warn({ err }, "[manager] end stale socket failed");
        }
        return;
      }
      entry.sock = sock;
      entry.status = "starting";
      this.armResumeWatch(entry, !freshPair);

      sock.ev.on("creds.update", () => {
        // Nie am Drosselschutz vorbei schreiben. Früher lief hier bei gesetztem
        // Catch-up-Flag bei jeder Meldung ein sofortiger Voll-PUT des Blobs;
        // hing das Flag fest, wurden daraus 2,5 PUTs pro Sekunde (2,9 TB im
        // Dezember 2026). Den Pairing-Fall (neue creds.me.id, Reconnect nach
        // dem QR-Scan) schreibt crm-auth-state selbst sofort.
        authState.markDirty();
      });

      attachInboundHandler({
        accountId,
        sock,
        crm: this.crm,
        log: accountLog,
        history,
        isBridgeSend: (id) => this.bridgeSendIds.has(id),
        onHistoryChunk: (stats) => {
          if (historyCatchupComplete(stats) && authState.isHistoryCatchupPending()) {
            void authState.setHistoryCatchupPending(false).catch((err) => {
              accountLog.warn({ err }, "[manager] clearing history catch-up flag failed");
            });
          }
          if (!stats.onDemand) return;
          const waiters = this.historyWaiters.get(accountId) ?? [];
          this.historyWaiters.delete(accountId);
          for (const waiter of waiters) waiter(stats);
        },
      });
      attachStatusHandler({ accountId, sock, crm: this.crm, log: accountLog });

      sock.ev.on("connection.update", async (update) => {
        if (stale()) return;
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          this.clearResumeWatch(entry);
          entry.resumeAbandoned = false;
          entry.connectionFailureStreak = 0;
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
          entry.connectionFailureStreak = 0;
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
          if (isConnectionFailure(lastDisconnect)) {
            entry.connectionFailureStreak += 1;
          } else {
            entry.connectionFailureStreak = 0;
          }
          const decision = classifyDisconnect(
            lastDisconnect,
            entry.retryCount,
            entry.connectionFailureStreak,
          );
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
          // Reconnect path. Der nächste Socket lädt den Blob per GET: vorher
          // den letzten Stand schreiben (wartet auch auf einen laufenden PUT)
          // und diesen Handle schließen, damit er später nichts überschreibt.
          try {
            await authState.flush();
          } catch (err) {
            accountLog.warn(
              { err },
              "[manager] flush before reconnect failed; next socket may load an older state",
            );
          }
          authState.detach();
          entry.retryCount += 1;
          accountLog.info(
            { delayMs: decision.delayMs, retryCount: entry.retryCount },
            "[manager] reconnecting after close",
          );
          setTimeout(() => {
            // Latest entry may have been replaced; re-fetch.
            const live = this.entries.get(accountId);
            if (!live || live !== entry || live.epoch !== epoch || live.stopRequested) return;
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


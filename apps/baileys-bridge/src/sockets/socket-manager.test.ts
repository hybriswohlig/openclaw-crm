import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import { proto, type WASocket } from "baileys";
import { PERSIST_DEBOUNCE_MS } from "../auth-state/crm-auth-state.js";
import type { CrmClient, PairingPayload } from "../lib/crm-client.js";
import { createLogger } from "../lib/logger.js";
import { BAILEYS_CONNECTION_FAILURE_LIMIT } from "./lifecycle.js";
import { SocketManager } from "./socket-manager.js";

const A = "82027c02-f0da-49db-923a-12a1d0f9a552";
const B = "595a5e23-0000-0000-0000-000000000000";

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

type Handler = (payload: unknown) => unknown;

function fakeSocket() {
  const handlers = new Map<string, Handler[]>();
  const sock = {
    ended: false,
    ev: {
      on(event: string, handler: Handler) {
        const list = handlers.get(event) ?? [];
        list.push(handler);
        handlers.set(event, list);
      },
    },
    end() {
      sock.ended = true;
    },
    async emit(event: string, payload: unknown) {
      const list = handlers.get(event) ?? [];
      await Promise.all(list.map((handler) => handler(payload)));
    },
  };
  return sock;
}

describe("SocketManager.reset", () => {
  afterEach(() => {
    mock.timers.reset();
  });

  it("drops an inflight persist of the old creds and the next socket is a fresh QR pair", async () => {
    const log = createLogger("silent");
    mock.timers.enable({ apis: ["setTimeout"] });

    const blobs = new Map<string, unknown>([
      [A, { creds: { me: { id: "session-a" } }, keys: {} }],
      [B, { creds: { me: { id: "session-b" } }, keys: {} }],
    ]);
    const puts: Array<{ id: string; state: unknown }> = [];
    const pairings: PairingPayload[] = [];
    let releaseOld: (() => void) | null = null;
    let blockedOld = false;
    const crm = {
      async getAuthState(id: string) {
        return blobs.get(id) ?? null;
      },
      async putAuthState(id: string, state: unknown) {
        puts.push({ id, state });
        if (id === A && state !== null && !blockedOld) {
          blockedOld = true;
          await new Promise<void>((resolve) => {
            releaseOld = resolve;
          });
        }
        if (state === null) blobs.delete(id);
        else blobs.set(id, state);
      },
      async getHistoryCursor() {
        return { supported: false, historySince: null };
      },
      async postPairing(payload: PairingPayload) {
        pairings.push(payload);
      },
    } as unknown as CrmClient;

    const opened: Array<{
      meId: string | null;
      syncFullHistory: boolean;
      version: string | null;
      browserSet: boolean;
      sock: ReturnType<typeof fakeSocket>;
      creds: { registrationId: number } | null;
    }> = [];
    const manager = new SocketManager({
      crm,
      log,
      async resolveWaVersion() {
        return { version: [2, 3000, 1056491763], isLatest: true };
      },
      openSocket(config) {
        const sock = fakeSocket();
        opened.push({
          meId: config.auth?.creds?.me?.id ?? null,
          syncFullHistory: config.syncFullHistory === true,
          version: config.version ? config.version.join(".") : null,
          browserSet: config.browser != null,
          sock,
          creds: (config.auth?.creds as { registrationId: number } | undefined) ?? null,
        });
        return sock as unknown as WASocket;
      },
    });

    await manager.start(A);
    await manager.start(B);
    assert.equal(opened.length, 2);
    assert.equal(opened[0]?.meId, "session-a");
    assert.equal(opened[0]?.syncFullHistory, false);
    assert.equal(opened[1]?.meId, "session-b");
    assert.equal(opened[1]?.syncFullHistory, false);

    // Echte Änderung, sonst entfällt der PUT als „unverändert“.
    opened[0]!.creds!.registrationId = 4242;
    await opened[0]!.sock.emit("creds.update", {});
    mock.timers.tick(PERSIST_DEBOUNCE_MS);
    assert.equal(puts.length, 1);
    assert.equal(puts[0]?.id, A);
    assert.notEqual(puts[0]?.state, null);

    const pending = manager.reset(A);
    await tick();
    assert.equal(opened.length, 2);
    assert.equal(blobs.get(B) != null, true);

    releaseOld!();
    await pending;

    const writesForA = puts.filter((put) => put.id === A);
    assert.equal(writesForA.filter((put) => put.state !== null).length, 1);
    assert.equal(writesForA[writesForA.length - 1]?.state, null);
    assert.equal(blobs.has(A), false);
    assert.equal(puts.some((put) => put.id === B), false);
    assert.deepEqual(blobs.get(B), { creds: { me: { id: "session-b" } }, keys: {} });

    assert.equal(opened.length, 3);
    assert.equal(opened.every((row) => row.version === "2.3000.1056491763"), true);
    assert.equal(opened.every((row) => row.browserSet === false), true);
    const fresh = opened[2];
    assert.ok(fresh);
    assert.equal(fresh.meId, null);
    assert.equal(fresh.syncFullHistory, true);
    assert.equal(opened[0]?.sock.ended, true);
    assert.equal(opened[1]?.sock.ended, false);

    await fresh.sock.emit("connection.update", { qr: "fresh-qr" });
    assert.deepEqual(
      pairings.filter((row) => row.accountId === A && row.status === "awaiting_qr"),
      [
        {
          accountId: A,
          status: "awaiting_qr",
          qrPayload: "fresh-qr",
          pairingCode: undefined,
          ownJid: undefined,
          disconnectReason: undefined,
        },
      ],
    );
    assert.equal(pairings.some((row) => row.accountId === B), false);

    await opened[0]!.sock.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 408 } } },
    });
    mock.timers.tick(5_000);
    await tick();
    assert.equal(opened.length, 3);
    assert.equal(opened[1]?.sock.ended, false);
    assert.equal(fresh.sock.ended, false);
  });
});

describe("SocketManager connection failure", () => {
  afterEach(() => {
    mock.timers.reset();
  });

  it("passes the fetched WhatsApp version, leaves the browser default, and stops after 10 failures", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const pairings: PairingPayload[] = [];
    const crm = {
      async getAuthState() {
        return null;
      },
      async putAuthState() {},
      async getHistoryCursor() {
        return { supported: false, historySince: null };
      },
      async postPairing(payload: PairingPayload) {
        pairings.push(payload);
      },
    } as unknown as CrmClient;
    const opened: Array<{ version: string | null; browserSet: boolean; sock: ReturnType<typeof fakeSocket> }> = [];
    let fetches = 0;
    const manager = new SocketManager({
      crm,
      log: createLogger("silent"),
      async resolveWaVersion() {
        fetches += 1;
        return { version: [2, 3000, 1056491763], isLatest: true };
      },
      openSocket(config) {
        const sock = fakeSocket();
        opened.push({
          version: config.version ? config.version.join(".") : null,
          browserSet: config.browser != null,
          sock,
        });
        return sock as unknown as WASocket;
      },
    });

    await manager.start(A);
    const failure = {
      connection: "close",
      lastDisconnect: {
        error: { message: "Connection Failure", output: { statusCode: 405 } },
      },
    };
    for (let n = 1; n <= BAILEYS_CONNECTION_FAILURE_LIMIT - 1; n += 1) {
      await opened.at(-1)!.sock.emit("connection.update", failure);
      mock.timers.tick(80_000);
      await tick();
      await tick();
      assert.equal(opened.length, n + 1);
    }
    await opened.at(-1)!.sock.emit("connection.update", failure);
    mock.timers.tick(80_000);
    await tick();
    await tick();

    assert.equal(opened.length, BAILEYS_CONNECTION_FAILURE_LIMIT);
    assert.equal(fetches, 1);
    assert.equal(opened.every((row) => row.version === "2.3000.1056491763" && row.browserSet === false), true);
    const errors = pairings.filter((row) => row.status === "error");
    assert.equal(errors.length, 1);
    assert.equal(errors[0]?.accountId, A);
    assert.match(errors[0]?.disconnectReason ?? "", /Code 405/);
    assert.match(errors[0]?.disconnectReason ?? "", /10 Versuchen/);
    assert.equal(pairings.some((row) => row.accountId === B), false);
  });

  it("still opens a socket when the version lookup throws, without pinning a browser", async () => {
    const opened: Array<{ version: string | null; browserSet: boolean }> = [];
    const manager = new SocketManager({
      crm: {
        async getAuthState() {
          return null;
        },
        async putAuthState() {},
        async getHistoryCursor() {
          return { supported: false, historySince: null };
        },
        async postPairing() {},
      } as unknown as CrmClient,
      log: createLogger("silent"),
      async resolveWaVersion() {
        throw new Error("github down");
      },
      openSocket(config) {
        opened.push({
          version: config.version ? config.version.join(".") : null,
          browserSet: config.browser != null,
        });
        return fakeSocket() as unknown as WASocket;
      },
    });
    await manager.start(A);
    assert.deepEqual(opened, [{ version: null, browserSet: false }]);
  });

  it("resets the streak on a different close, so only consecutive failures stop the socket", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const pairings: PairingPayload[] = [];
    const socks: Array<ReturnType<typeof fakeSocket>> = [];
    const manager = new SocketManager({
      crm: {
        async getAuthState() {
          return null;
        },
        async putAuthState() {},
        async getHistoryCursor() {
          return { supported: false, historySince: null };
        },
        async postPairing(payload: PairingPayload) {
          pairings.push(payload);
        },
      } as unknown as CrmClient,
      log: createLogger("silent"),
      async resolveWaVersion() {
        return { version: [2, 3000, 1056491763], isLatest: true };
      },
      openSocket() {
        const sock = fakeSocket();
        socks.push(sock);
        return sock as unknown as WASocket;
      },
    });
    await manager.start(A);
    const failure = {
      connection: "close",
      lastDisconnect: {
        error: { message: "Connection Failure", output: { statusCode: 405 } },
      },
    };
    async function closeAndWait(payload: unknown) {
      await socks.at(-1)!.emit("connection.update", payload);
      mock.timers.tick(80_000);
      await tick();
      await tick();
    }
    await closeAndWait(failure);
    await closeAndWait({
      connection: "close",
      lastDisconnect: { error: { message: "Timed Out", output: { statusCode: 408 } } },
    });
    for (let n = 0; n < BAILEYS_CONNECTION_FAILURE_LIMIT - 1; n += 1) {
      await closeAndWait(failure);
    }
    // Initial socket, the first failure, the timeout, then nine more failures.
    assert.equal(socks.length, 1 + 1 + 1 + (BAILEYS_CONNECTION_FAILURE_LIMIT - 1));
    assert.equal(pairings.some((row) => row.status === "error"), false);
  });
});

describe("history catch-up and on-demand resync", () => {
  function harness(opts: {
    blob: unknown;
    cursorSupported?: boolean;
  }) {
    const posts: Array<{ id: string; duplicate: boolean }> = [];
    const puts: unknown[] = [];
    const opened: Array<{
      syncFullHistory: boolean | undefined;
      shouldSyncHistoryMessage: (notification: { syncType?: number }) => boolean;
      sock: ReturnType<typeof fakeSocket> & {
        sendMessage: (...args: unknown[]) => Promise<unknown>;
        fetchMessageHistory: (
          count: number,
          key: { id?: string; fromMe?: boolean },
          timestamp: number,
        ) => Promise<void>;
      };
    }> = [];
    const crm = {
      async getAuthState() {
        return opts.blob;
      },
      async putAuthState(_id: string, state: unknown) {
        puts.push(state);
      },
      async getHistoryCursor() {
        return { supported: opts.cursorSupported === true, historySince: null };
      },
      async postPairing() {},
      async postInbound(body: { externalMessageId?: string }) {
        const id = body.externalMessageId ?? "";
        const duplicate = posts.some((row) => row.id === id);
        posts.push({ id, duplicate });
        return { ok: true, duplicate, skipped: false };
      },
      async postOutboundResult(body: { externalMessageId?: string }) {
        const id = body.externalMessageId ?? "";
        const duplicate = posts.some((row) => row.id === id);
        posts.push({ id, duplicate });
        return { ok: true, duplicate, skipped: false };
      },
    } as unknown as CrmClient;
    const manager = new SocketManager({
      crm,
      log: createLogger("silent"),
      openSocket(config) {
        const base = fakeSocket();
        const sock = Object.assign(base, {
          user: { id: "4917000000000:1@s.whatsapp.net" },
          async sendMessage(...args: unknown[]) {
            throw new Error(`history resync must not send (${args.length})`);
          },
          async fetchMessageHistory() {},
        });
        opened.push({
          syncFullHistory: config.syncFullHistory,
          shouldSyncHistoryMessage: config.shouldSyncHistoryMessage as (notification: {
            syncType?: number;
          }) => boolean,
          sock,
        });
        return sock as unknown as WASocket;
      },
    });
    return { manager, opened, posts, puts };
  }

  it("requests FULL history when the catch-up flag is set even though me.id is already stored", async () => {
    const pending = harness({
      blob: {
        creds: { me: { id: "491511112233:1@s.whatsapp.net" } },
        keys: {},
        historyCatchupPending: true,
      },
    });
    await pending.manager.start(A);
    const first = pending.opened[0]!;
    assert.equal(first.syncFullHistory, true);
    assert.equal(
      first.shouldSyncHistoryMessage({ syncType: proto.HistorySync.HistorySyncType.FULL }),
      true,
    );

    const restored = harness({
      blob: { creds: { me: { id: "491511112233:1@s.whatsapp.net" } }, keys: {} },
    });
    await restored.manager.start(A);
    assert.equal(restored.opened[0]!.syncFullHistory, false);
    assert.equal(
      restored.opened[0]!.shouldSyncHistoryMessage({
        syncType: proto.HistorySync.HistorySyncType.FULL,
      }),
      false,
    );
    // Loading a restored session must not write the auth blob.
    assert.deepEqual(restored.puts, []);
  });

  it("ingests an on-demand pull once and reports nothing when WhatsApp stays silent", async () => {
    const { manager, opened, posts } = harness({
      blob: { creds: { me: { id: "491511112233:1@s.whatsapp.net" } }, keys: {} },
      cursorSupported: true,
    });
    await manager.start(A);
    const sock = opened[0]!.sock;
    await sock.emit("connection.update", { connection: "open" });

    const sent: unknown[] = [];
    sock.sendMessage = async (...args: unknown[]) => {
      sent.push(args);
      throw new Error("history resync must not send");
    };
    sock.fetchMessageHistory = async (count, key, timestamp) => {
      assert.equal(count, 50);
      assert.equal(key.id, "OLD1");
      assert.equal(key.fromMe, false);
      assert.equal(timestamp, 1_700_000_000_000);
      await sock.emit("messaging-history.set", {
        syncType: proto.HistorySync.HistorySyncType.ON_DEMAND,
        chats: [],
        contacts: [],
        messages: [
          {
            key: { remoteJid: "491511112233@s.whatsapp.net", id: "OLDER", fromMe: false },
            message: { conversation: "früher" },
            messageTimestamp: Math.floor(Date.now() / 1000) - 60,
          },
          {
            key: { remoteJid: "491511112233@s.whatsapp.net", id: "OLDER", fromMe: false },
            message: { conversation: "früher" },
            messageTimestamp: Math.floor(Date.now() / 1000) - 60,
          },
        ],
        progress: 100,
      });
    };

    const anchor = {
      remoteJid: "491511112233@s.whatsapp.net",
      id: "OLD1",
      fromMe: false,
      timestampMs: 1_700_000_000_000,
    };
    const first = await manager.syncChatHistory(A, {
      peerJid: "491511112233@s.whatsapp.net",
      anchor,
    });
    assert.equal(first.ok, true);
    if (first.ok) {
      assert.equal(first.posted, 1);
      assert.equal(first.duplicates, 1);
      assert.equal(first.empty, false);
    }
    assert.equal(posts.filter((row) => row.id === "OLDER").length, 1);
    assert.deepEqual(sent, []);

    const again = await manager.syncChatHistory(A, {
      peerJid: "491511112233@s.whatsapp.net",
      anchor,
    });
    assert.equal(again.ok, true);
    if (again.ok) {
      assert.equal(again.posted, 0);
      assert.equal(again.duplicates, 2);
    }
    assert.equal(posts.filter((row) => row.id === "OLDER").length, 1);
    assert.deepEqual(sent, []);

    const group = await manager.syncChatHistory(A, {
      peerJid: "120363000000000000@g.us",
      anchor: { ...anchor, remoteJid: "120363000000000000@g.us" },
    });
    assert.equal(group.ok, false);
    if (!group.ok) assert.equal(group.error, "not_a_chat");

    sock.fetchMessageHistory = async () => {};
    const silent = await manager.syncChatHistory(A, {
      peerJid: "491511112233@s.whatsapp.net",
      anchor,
      timeoutMs: 40,
    });
    assert.equal(silent.ok, true);
    if (silent.ok) {
      assert.equal(silent.empty, true);
      assert.equal(silent.reason, "whatsapp_returned_nothing");
    }
  });
});

describe("SocketManager reconnect", () => {
  afterEach(() => {
    mock.timers.reset();
  });

  it("writes the latest creds before the next socket loads them, and the old handle never writes again", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    let stored: unknown = { creds: { me: { id: "session-a" } }, keys: {} };
    const calls: string[] = [];
    const crm = {
      async getAuthState() {
        calls.push("get");
        return stored;
      },
      async putAuthState(_id: string, state: unknown) {
        calls.push("put");
        stored = state;
      },
      async getHistoryCursor() {
        return { supported: false, historySince: null };
      },
      async postPairing() {},
    } as unknown as CrmClient;
    const opened: Array<{
      sock: ReturnType<typeof fakeSocket>;
      creds: { registrationId: number; me?: { id: string } } | null;
    }> = [];
    const manager = new SocketManager({
      crm,
      log: createLogger("silent"),
      async resolveWaVersion() {
        return { version: [2, 3000, 1056491763], isLatest: true };
      },
      openSocket(config) {
        const sock = fakeSocket();
        opened.push({
          sock,
          creds: (config.auth?.creds as { registrationId: number } | undefined) ?? null,
        });
        return sock as unknown as WASocket;
      },
    });

    await manager.start(A);
    assert.equal(opened.length, 1);
    assert.deepEqual(calls, ["get"]);

    // Änderung, die noch auf dem Drossel-Timer liegt, dann Close 515.
    opened[0]!.creds!.registrationId = 4711;
    await opened[0]!.sock.emit("creds.update", {});
    await opened[0]!.sock.emit("connection.update", {
      connection: "close",
      lastDisconnect: { error: { output: { statusCode: 515 } } },
    });
    assert.deepEqual(calls, ["get", "put"]);

    mock.timers.tick(5_000);
    await tick();
    await tick();
    assert.equal(opened.length, 2);
    assert.deepEqual(calls, ["get", "put", "get"]);
    assert.equal(opened[1]!.creds!.registrationId, 4711);

    // Der alte Handle ist geschlossen: auch viel später kommt kein PUT von ihm.
    await opened[0]!.sock.emit("creds.update", {});
    mock.timers.tick(600_000);
    await tick();
    assert.deepEqual(calls, ["get", "put", "get"]);
  });
});

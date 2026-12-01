import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type { WASocket } from "baileys";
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

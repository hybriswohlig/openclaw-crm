import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type { WASocket } from "baileys";
import { PERSIST_DEBOUNCE_MS } from "../auth-state/crm-auth-state.js";
import type { CrmClient, PairingPayload } from "../lib/crm-client.js";
import { createLogger } from "../lib/logger.js";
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
      sock: ReturnType<typeof fakeSocket>;
    }> = [];
    const manager = new SocketManager({
      crm,
      log,
      openSocket(config) {
        const sock = fakeSocket();
        opened.push({
          meId: config.auth?.creds?.me?.id ?? null,
          syncFullHistory: config.syncFullHistory === true,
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

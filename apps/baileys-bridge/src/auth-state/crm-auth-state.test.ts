import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type { CrmClient } from "../lib/crm-client.js";
import { createLogger } from "../lib/logger.js";
import { PERSIST_DEBOUNCE_MS, makeCrmAuthState } from "./crm-auth-state.js";

const ACCOUNT = "82027c02-f0da-49db-923a-12a1d0f9a552";

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

describe("crm auth persist", () => {
  afterEach(() => {
    mock.timers.reset();
  });

  it("flush waits until an inflight persist and its follow-up have both finished", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const releases: Array<() => void> = [];
    const puts: unknown[] = [];
    let stored: unknown = {
      creds: { me: { id: "old-session" } },
      keys: {},
    };
    const crm = {
      async getAuthState() {
        return stored;
      },
      async putAuthState(_id: string, state: unknown) {
        puts.push(state);
        const pending = gate();
        releases.push(pending.release);
        await pending.promise;
        stored = state;
      },
    } as unknown as CrmClient;

    const handle = await makeCrmAuthState({
      accountId: ACCOUNT,
      crm,
      log: createLogger("silent"),
    });
    handle.markDirty();
    mock.timers.tick(PERSIST_DEBOUNCE_MS);
    assert.equal(puts.length, 1);
    assert.match(JSON.stringify(puts[0]), /old-session/);

    handle.state.creds.me = { id: "newer-session" };
    handle.markDirty();

    let flushDone = false;
    const pendingFlush = handle.flush().then(() => {
      flushDone = true;
    });
    await tick();
    assert.equal(flushDone, false);
    assert.equal(puts.length, 1);

    releases[0]!();
    await tick();
    assert.equal(flushDone, false);
    assert.equal(puts.length, 2);
    assert.match(JSON.stringify(puts[1]), /newer-session/);
    assert.doesNotMatch(JSON.stringify(puts[1]), /old-session/);

    releases[1]!();
    await pendingFlush;
    assert.equal(flushDone, true);
    mock.timers.tick(PERSIST_DEBOUNCE_MS * 4);
    await tick();
    assert.equal(puts.length, 2);
    assert.match(JSON.stringify(stored), /newer-session/);
  });

  it("clear lets an inflight write finish and does not put the old creds back", async () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const releases: Array<() => void> = [];
    const puts: unknown[] = [];
    let stored: unknown = {
      creds: { me: { id: "old-session" } },
      keys: {},
    };
    const crm = {
      async getAuthState(id: string) {
        assert.equal(id, ACCOUNT);
        return stored;
      },
      async putAuthState(id: string, state: unknown) {
        assert.equal(id, ACCOUNT);
        puts.push(state);
        const pending = gate();
        releases.push(pending.release);
        await pending.promise;
        stored = state;
      },
    } as unknown as CrmClient;

    const handle = await makeCrmAuthState({
      accountId: ACCOUNT,
      crm,
      log: createLogger("silent"),
    });
    handle.markDirty();
    mock.timers.tick(PERSIST_DEBOUNCE_MS);
    assert.equal(puts.length, 1);

    let clearDone = false;
    const pendingClear = handle.clear().then(() => {
      clearDone = true;
    });
    await tick();
    assert.equal(clearDone, false);

    releases[0]!();
    await tick();
    assert.equal(clearDone, false);
    assert.equal(puts.length, 2);
    assert.equal(puts[1], null);

    releases[1]!();
    await pendingClear;
    assert.equal(stored, null);

    handle.state.creds.me = { id: "old-session" };
    handle.markDirty();
    mock.timers.tick(PERSIST_DEBOUNCE_MS * 4);
    await tick();
    assert.equal(puts.length, 2);
    assert.equal(stored, null);
  });

  it("keeps the catch-up flag in memory until a persist, and clears it immediately", async () => {
    const puts: unknown[] = [];
    const crm = {
      async getAuthState() {
        return {
          creds: { me: { id: "491511112233:1@s.whatsapp.net" } },
          keys: {},
          historyCatchupPending: true,
        };
      },
      async putAuthState(_id: string, state: unknown) {
        puts.push(state);
      },
    } as unknown as CrmClient;
    const handle = await makeCrmAuthState({
      accountId: ACCOUNT,
      crm,
      log: createLogger("silent"),
    });
    assert.equal(handle.isHistoryCatchupPending(), true);
    assert.equal(puts.length, 0);
    await handle.setHistoryCatchupPending(false);
    assert.equal(handle.isHistoryCatchupPending(), false);
    assert.equal(puts.length, 1);
    assert.equal(
      (puts[0] as { historyCatchupPending: boolean }).historyCatchupPending,
      false,
    );
  });
});

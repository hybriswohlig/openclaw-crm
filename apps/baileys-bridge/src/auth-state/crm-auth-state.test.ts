import assert from "node:assert/strict";
import { afterEach, describe, it, mock } from "node:test";
import type { CrmClient } from "../lib/crm-client.js";
import { createLogger } from "../lib/logger.js";
import {
  MAX_PERSIST_BACKOFF_MS,
  MIN_PERSIST_INTERVAL_MS,
  PERSIST_DEBOUNCE_MS,
  makeCrmAuthState,
} from "./crm-auth-state.js";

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

/** Ändert die Zugangsdaten wirklich, damit der PUT nicht als „unverändert“ entfällt. */
function touch(handle: { state: { creds: { registrationId: number } } }, n: number) {
  handle.state.creds.registrationId = n;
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
    touch(handle, 1);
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
    touch(handle, 1);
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

  it("skips the PUT when the state equals what is already stored", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const puts: unknown[] = [];
    const crm = {
      async getAuthState() {
        return { creds: { me: { id: "same" } }, keys: {} };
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
    for (let i = 0; i < 5; i += 1) {
      handle.markDirty();
      mock.timers.tick(PERSIST_DEBOUNCE_MS);
      await tick();
    }
    assert.equal(puts.length, 0);

    touch(handle, 7);
    handle.markDirty();
    mock.timers.tick(PERSIST_DEBOUNCE_MS);
    await tick();
    assert.equal(puts.length, 1);

    // Derselbe Inhalt nach dem Mindestabstand wird nicht noch einmal gesendet.
    handle.markDirty();
    mock.timers.tick(MIN_PERSIST_INTERVAL_MS);
    await tick();
    assert.equal(puts.length, 1);
  });

  it("writes at most once per MIN_PERSIST_INTERVAL_MS under constant changes", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const puts: unknown[] = [];
    const crm = {
      async getAuthState() {
        return { creds: { me: { id: "busy" } }, keys: {} };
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

    // Zwei Minuten lang alle 100 ms eine echte Änderung.
    const totalMs = 120_000;
    for (let t = 0; t < totalMs; t += 100) {
      touch(handle, t + 1);
      handle.markDirty();
      mock.timers.tick(100);
      await tick();
    }
    // Erster Schreibvorgang nach 500 ms, danach höchstens alle 15 s.
    const maxWrites = 1 + Math.floor(totalMs / MIN_PERSIST_INTERVAL_MS);
    assert.ok(puts.length >= 7, `expected steady writes, got ${puts.length}`);
    assert.ok(
      puts.length <= maxWrites,
      `expected at most ${maxWrites} writes, got ${puts.length}`,
    );
  });

  it("retries after a rejected PUT instead of treating the state as stored", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const puts: unknown[] = [];
    let failNext = true;
    const crm = {
      async getAuthState() {
        return { creds: { me: { id: "flaky" } }, keys: {} };
      },
      async putAuthState(_id: string, state: unknown) {
        puts.push(state);
        if (failNext) {
          failNext = false;
          throw new Error("putAuthState failed: 500");
        }
      },
    } as unknown as CrmClient;
    const handle = await makeCrmAuthState({
      accountId: ACCOUNT,
      crm,
      log: createLogger("silent"),
    });
    touch(handle, 3);
    handle.markDirty();
    mock.timers.tick(PERSIST_DEBOUNCE_MS);
    await tick();
    assert.equal(puts.length, 1);

    // Nach einem Fehler verdoppelt sich der Abstand: nach 15 s noch nichts.
    handle.markDirty();
    mock.timers.tick(MIN_PERSIST_INTERVAL_MS);
    await tick();
    assert.equal(puts.length, 1);
    mock.timers.tick(MIN_PERSIST_INTERVAL_MS);
    await tick();
    assert.equal(puts.length, 2);
    assert.deepEqual(puts[1], puts[0]);
  });

  it("writes a new identity at once, even inside the minimum interval", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const puts: unknown[] = [];
    const crm = {
      async getAuthState() {
        return null;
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
    touch(handle, 11);
    handle.markDirty();
    mock.timers.tick(PERSIST_DEBOUNCE_MS);
    await tick();
    assert.equal(puts.length, 1);

    // QR-Scan: creds.me kommt dazu, 2 s nach dem letzten PUT.
    mock.timers.tick(2_000);
    handle.state.creds.me = { id: "491511112233:1@s.whatsapp.net" } as never;
    handle.markDirty();
    mock.timers.tick(0);
    await tick();
    assert.equal(puts.length, 2);
    assert.match(JSON.stringify(puts[1]), /491511112233/);

    // Weitere Änderungen ohne neue Identität bleiben gedrosselt.
    touch(handle, 12);
    handle.markDirty();
    mock.timers.tick(PERSIST_DEBOUNCE_MS * 2);
    await tick();
    assert.equal(puts.length, 2);
    mock.timers.tick(MIN_PERSIST_INTERVAL_MS);
    await tick();
    assert.equal(puts.length, 3);
  });

  it("keeps the backoff after a failed identity write, no matter how many events arrive", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const puts: unknown[] = [];
    let fail = true;
    const crm = {
      async getAuthState() {
        return null;
      },
      async putAuthState(_id: string, state: unknown) {
        puts.push(state);
        if (fail) throw new Error("putAuthState failed: 500");
      },
    } as unknown as CrmClient;
    const handle = await makeCrmAuthState({
      accountId: ACCOUNT,
      crm,
      log: createLogger("silent"),
    });
    handle.state.creds.me = { id: "491511112233:1@s.whatsapp.net" } as never;
    handle.markDirty();
    mock.timers.tick(0);
    await tick();
    assert.equal(puts.length, 1);

    // 20 Ereignisse in 25 s: der Backoff (30 s) gilt, nichts wird gesendet.
    for (let i = 0; i < 20; i += 1) {
      touch(handle, 100 + i);
      handle.markDirty();
      mock.timers.tick(1_250);
      await tick();
    }
    assert.equal(puts.length, 1);

    // Danach versucht der Retry-Timer es von selbst erneut, ohne neue Änderung.
    fail = false;
    mock.timers.tick(10_000);
    await tick();
    assert.equal(puts.length, 2);
    assert.match(JSON.stringify(puts[1]), /491511112233/);
  });

  it("remembers the identity of the snapshot, not of the state after the PUT", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const releases: Array<() => void> = [];
    const puts: unknown[] = [];
    let failSecond = true;
    const crm = {
      async getAuthState() {
        return null;
      },
      async putAuthState(_id: string, state: unknown) {
        puts.push(state);
        const pending = gate();
        releases.push(pending.release);
        await pending.promise;
        if (puts.length === 2 && failSecond) {
          failSecond = false;
          throw new Error("putAuthState failed: 500");
        }
      },
    } as unknown as CrmClient;
    const handle = await makeCrmAuthState({
      accountId: ACCOUNT,
      crm,
      log: createLogger("silent"),
    });
    touch(handle, 1);
    handle.markDirty();
    mock.timers.tick(PERSIST_DEBOUNCE_MS);
    await tick();
    assert.equal(puts.length, 1);

    // Während der erste PUT (ohne Identität) läuft, kommt der QR-Scan.
    handle.state.creds.me = { id: "491511112233:1@s.whatsapp.net" } as never;
    handle.markDirty();
    mock.timers.tick(0);
    releases[0]!();
    await tick();
    assert.equal(puts.length, 2);
    assert.match(JSON.stringify(puts[1]), /491511112233/);

    // Der zweite PUT scheitert. Die Identität gilt weiter als ungespeichert.
    releases[1]!();
    await tick();
    for (let i = 0; i < 10; i += 1) {
      touch(handle, 50 + i);
      handle.markDirty();
      mock.timers.tick(1_000);
      await tick();
    }
    assert.equal(puts.length, 2);
    mock.timers.tick(MIN_PERSIST_INTERVAL_MS * 2);
    await tick();
    assert.equal(puts.length, 3);
    assert.match(JSON.stringify(puts[2]), /491511112233/);
    releases[2]!();
    await tick();
  });

  it("flush ends under constant changes and writes inside the minimum interval", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const releases: Array<() => void> = [];
    const puts: unknown[] = [];
    const crm = {
      async getAuthState() {
        return { creds: { me: { id: "live" } }, keys: {} };
      },
      async putAuthState(_id: string, state: unknown) {
        puts.push(state);
        const pending = gate();
        releases.push(pending.release);
        await pending.promise;
      },
    } as unknown as CrmClient;
    const handle = await makeCrmAuthState({
      accountId: ACCOUNT,
      crm,
      log: createLogger("silent"),
    });
    touch(handle, 1);
    handle.markDirty();
    mock.timers.tick(PERSIST_DEBOUNCE_MS);
    await tick();
    assert.equal(puts.length, 1);
    releases[0]!();
    await tick();

    // 2 s nach dem letzten PUT: flush schreibt trotzdem sofort.
    mock.timers.tick(2_000);
    touch(handle, 2);
    let flushDone = false;
    const pendingFlush = handle.flush().then(() => {
      flushDone = true;
    });
    await tick();
    assert.equal(puts.length, 2);

    // Während des letzten PUT kommen weiter Änderungen: flush darf nicht nachziehen.
    for (let i = 0; i < 5; i += 1) {
      touch(handle, 10 + i);
      handle.markDirty();
    }
    releases[1]!();
    await pendingFlush;
    assert.equal(flushDone, true);
    // flush hat nicht nachgezogen; die späteren Änderungen gehen erst nach dem
    // Mindestabstand hinaus.
    assert.equal(puts.length, 2);
    mock.timers.tick(MIN_PERSIST_INTERVAL_MS - 1);
    await tick();
    assert.equal(puts.length, 2);
    mock.timers.tick(1);
    await tick();
    assert.equal(puts.length, 3);
    releases[2]!();
    await tick();
  });

  it("flush rejects when the PUT is refused, and detach stops later writes", async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const puts: unknown[] = [];
    let fail = true;
    const crm = {
      async getAuthState() {
        return { creds: { me: { id: "x" } }, keys: {} };
      },
      async putAuthState(_id: string, state: unknown) {
        puts.push(state);
        if (fail) throw new Error("putAuthState failed: 403");
      },
    } as unknown as CrmClient;
    const handle = await makeCrmAuthState({
      accountId: ACCOUNT,
      crm,
      log: createLogger("silent"),
    });
    touch(handle, 1);
    await assert.rejects(handle.flush(), /not persisted/);
    assert.equal(puts.length, 1);

    // detach: der Backoff-Timer aus dem Fehler schreibt nicht mehr.
    fail = false;
    handle.detach();
    touch(handle, 2);
    handle.markDirty();
    mock.timers.tick(MAX_PERSIST_BACKOFF_MS * 2);
    await tick();
    assert.equal(puts.length, 1);
  });
});

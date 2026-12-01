import assert from "node:assert/strict";
import test from "node:test";
import {
  HISTORY_FALLBACK_MS,
  HISTORY_OVERLAP_MS,
  allowHistorySyncType,
  classifyHistoryDelivery,
  decideFullHistoryRequest,
  historyCatchupComplete,
  historyCatchupConfig,
  historyCutoffMs,
  historyResyncOutcome,
  isWithinHistoryWindow,
  shouldKeepHistoryMessage,
} from "./history.js";

const NOW = Date.parse("2026-09-22T12:00:00.000Z");

test("cutoff follows the newest CRM message, with overlap", () => {
  const since = new Date(NOW - 14 * 24 * 60 * 60 * 1000).toISOString();
  assert.equal(historyCutoffMs(since, NOW), Date.parse(since) - HISTORY_OVERLAP_MS);
});

test("missing cursor falls back to 7 days", () => {
  assert.equal(HISTORY_FALLBACK_MS, 7 * 24 * 60 * 60 * 1000);
  assert.equal(historyCutoffMs(null, NOW), NOW - HISTORY_FALLBACK_MS);
  assert.equal(historyCutoffMs("not-a-date", NOW), NOW - HISTORY_FALLBACK_MS);
});

test("HISTORY_SYNC_WINDOW_DAYS overrides the fallback inside 1..30", () => {
  const prev = process.env.HISTORY_SYNC_WINDOW_DAYS;
  try {
    process.env.HISTORY_SYNC_WINDOW_DAYS = "3";
    assert.equal(historyCutoffMs(null, NOW), NOW - 3 * 24 * 60 * 60 * 1000);
    process.env.HISTORY_SYNC_WINDOW_DAYS = "0";
    assert.equal(historyCutoffMs(null, NOW), NOW - HISTORY_FALLBACK_MS);
    process.env.HISTORY_SYNC_WINDOW_DAYS = "90";
    assert.equal(historyCutoffMs(null, NOW), NOW - HISTORY_FALLBACK_MS);
  } finally {
    if (prev === undefined) delete process.env.HISTORY_SYNC_WINDOW_DAYS;
    else process.env.HISTORY_SYNC_WINDOW_DAYS = prev;
  }
});

test("window accepts the gap and rejects older history", () => {
  const cutoff = historyCutoffMs(
    new Date(NOW - 14 * 24 * 60 * 60 * 1000).toISOString(),
    NOW,
  );
  assert.equal(isWithinHistoryWindow(NOW - 2 * 24 * 60 * 60 * 1000, cutoff), true);
  assert.equal(isWithinHistoryWindow(NOW - 40 * 24 * 60 * 60 * 1000, cutoff), false);
  assert.equal(isWithinHistoryWindow(0, cutoff), false);
});

test("a restored session does not arm catch-up when the cursor route is missing", () => {
  assert.equal(
    historyCatchupConfig({
      freshPair: false,
      cursorSupported: false,
      historySince: null,
      now: NOW,
    }),
    null,
  );
});

test("a fresh pair with no cursor spools and does not post", () => {
  const history = historyCatchupConfig({
    freshPair: true,
    cursorSupported: false,
    historySince: "2026-09-01T00:00:00.000Z",
    now: NOW,
  });
  assert.ok(history);
  assert.equal(history.postToCrm, false);
  assert.equal(history.cutoffMs, NOW - HISTORY_FALLBACK_MS);
});

test("an opt-in cursor posts and uses the stored watermark", () => {
  const since = new Date(NOW - 3 * 24 * 60 * 60 * 1000).toISOString();
  const history = historyCatchupConfig({
    freshPair: false,
    cursorSupported: true,
    historySince: since,
    now: NOW,
  });
  assert.ok(history);
  assert.equal(history.postToCrm, true);
  assert.equal(history.cutoffMs, Date.parse(since) - HISTORY_OVERLAP_MS);
});

test("full history follows the catch-up flag, not the absence of me.id", () => {
  // Post-scan reconnect: the phone already wrote me.id, catch-up is still pending.
  assert.deepEqual(
    decideFullHistoryRequest({ catchupPending: true, hasIdentity: true }),
    { requestFullHistory: true },
  );
  // Ordinary restart of an account that already finished (or never had) catch-up.
  assert.deepEqual(
    decideFullHistoryRequest({ catchupPending: false, hasIdentity: true }),
    { requestFullHistory: false },
  );
  // Blob from before the flag. An identity means do not start a full sync.
  assert.deepEqual(
    decideFullHistoryRequest({ catchupPending: null, hasIdentity: true }),
    { requestFullHistory: false },
  );
  // Start of pairing: no identity, no flag yet.
  assert.deepEqual(
    decideFullHistoryRequest({ catchupPending: null, hasIdentity: false }),
    { requestFullHistory: true },
  );
});

test("catch-up completes at progress 100 and an on-demand pull does not clear it", () => {
  assert.equal(historyCatchupComplete({ progress: 100, onDemand: false }), true);
  assert.equal(historyCatchupComplete({ progress: 99, onDemand: false }), false);
  assert.equal(historyCatchupComplete({ progress: null, onDemand: false }), false);
  assert.equal(historyCatchupComplete({ progress: 100, onDemand: true }), false);
});

test("a resync dedupes ids already posted in this process and ids the CRM already stored", () => {
  const seen = new Set<string>();
  assert.equal(classifyHistoryDelivery(seen, "OLD", null), "accept");
  assert.equal(
    classifyHistoryDelivery(seen, "OLD", { ok: true, duplicate: false, skipped: false }),
    "posted",
  );
  assert.equal(classifyHistoryDelivery(seen, "OLD", null), "in_process_duplicate");

  const stored = new Set<string>();
  assert.equal(
    classifyHistoryDelivery(stored, "OLD", { ok: true, duplicate: true, skipped: false }),
    "crm_duplicate",
  );
  assert.equal(classifyHistoryDelivery(stored, "OLD", null), "in_process_duplicate");
  assert.equal(
    classifyHistoryDelivery(new Set(), "OLD", { ok: false, duplicate: false, skipped: false }),
    "failed",
  );
});

test("an empty WhatsApp history reply is reported instead of treated as success-with-rows", () => {
  const nothing = historyResyncOutcome({
    timedOut: true,
    received: 0,
    inWindow: 0,
    posted: 0,
    duplicates: 0,
    mediaDownloaded: 0,
  });
  assert.equal(nothing.empty, true);
  assert.equal(nothing.reason, "whatsapp_returned_nothing");

  const outside = historyResyncOutcome({
    timedOut: false,
    received: 40,
    inWindow: 0,
    posted: 0,
    duplicates: 0,
    mediaDownloaded: 0,
  });
  assert.equal(outside.empty, true);
  assert.equal(outside.reason, "outside_window");

  const dupes = historyResyncOutcome({
    timedOut: false,
    received: 3,
    inWindow: 3,
    posted: 0,
    duplicates: 3,
    mediaDownloaded: 0,
  });
  assert.equal(dupes.empty, false);
  assert.equal(dupes.duplicates, 3);
});

test("a fresh pair accepts FULL history chunks and a restored session does not", () => {
  assert.equal(allowHistorySyncType({ isFull: true, requestFullHistory: true }), true);
  assert.equal(allowHistorySyncType({ isFull: false, requestFullHistory: true }), true);
  assert.equal(allowHistorySyncType({ isFull: true, requestFullHistory: false }), false);
  assert.equal(allowHistorySyncType({ isFull: false, requestFullHistory: false }), true);
});

test("bridge-send echoes inside the window are not catch-up rows", () => {
  const cutoff = NOW - HISTORY_FALLBACK_MS;
  const sentAt = NOW - 60 * 1000;
  assert.equal(
    shouldKeepHistoryMessage(sentAt, cutoff, "BAE5SENT", (id) => id === "BAE5SENT"),
    false,
  );
  assert.equal(
    shouldKeepHistoryMessage(sentAt, cutoff, "BAE5PHONE", (id) => id === "BAE5SENT"),
    true,
  );
  assert.equal(shouldKeepHistoryMessage(NOW - 40 * 24 * 60 * 60 * 1000, cutoff, "OLD", () => false), false);
});

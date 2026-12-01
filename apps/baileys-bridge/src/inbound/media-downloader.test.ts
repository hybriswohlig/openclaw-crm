import assert from "node:assert/strict";
import test from "node:test";
import { declaredMediaBytes } from "./envelope.js";
import { createMediaGate, HISTORY_MEDIA_CONCURRENCY, historyMediaMaxBytes } from "./media-downloader.js";

test("history media cap stays inside 1..25 MB", () => {
  const prev = process.env.BAILEYS_HISTORY_MEDIA_MAX_BYTES;
  try {
    delete process.env.BAILEYS_HISTORY_MEDIA_MAX_BYTES;
    assert.equal(historyMediaMaxBytes(), 8 * 1024 * 1024);
    process.env.BAILEYS_HISTORY_MEDIA_MAX_BYTES = "1048576";
    assert.equal(historyMediaMaxBytes(), 1024 * 1024);
    process.env.BAILEYS_HISTORY_MEDIA_MAX_BYTES = "10";
    assert.equal(historyMediaMaxBytes(), 8 * 1024 * 1024);
  } finally {
    if (prev === undefined) delete process.env.BAILEYS_HISTORY_MEDIA_MAX_BYTES;
    else process.env.BAILEYS_HISTORY_MEDIA_MAX_BYTES = prev;
  }
});

test("declared file size is read before a history download", () => {
  assert.equal(
    declaredMediaBytes({ imageMessage: { fileLength: 3_000_000 } }),
    3_000_000,
  );
  assert.equal(
    declaredMediaBytes({
      imageMessage: { fileLength: { toNumber: () => 12_000_000 } },
    }),
    12_000_000,
  );
  assert.equal(declaredMediaBytes({ conversation: "hi" }), null);
});

test("the history media gate never runs more than the concurrency", async () => {
  const gate = createMediaGate(HISTORY_MEDIA_CONCURRENCY);
  let active = 0;
  let max = 0;
  const tasks = Array.from({ length: 6 }, () =>
    gate(async () => {
      active += 1;
      max = Math.max(max, active);
      await new Promise((resolve) => setTimeout(resolve, 20));
      active -= 1;
    }),
  );
  await Promise.all(tasks);
  assert.equal(max, HISTORY_MEDIA_CONCURRENCY);
  assert.equal(HISTORY_MEDIA_CONCURRENCY, 2);
});

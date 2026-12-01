import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { resolveWaWebVersion } from "./wa-version.js";

describe("resolveWaWebVersion", () => {
  it("uses the tuple from fetchLatestBaileysVersion when the lookup succeeds", async () => {
    const resolved = await resolveWaWebVersion(async () => ({
      version: [2, 3000, 1056491763],
      isLatest: true,
    }));
    assert.deepEqual(resolved, { version: [2, 3000, 1056491763], isLatest: true });
  });

  it("keeps a bundled tuple when master could not be read, and drops a thrown lookup", async () => {
    const bundled = await resolveWaWebVersion(async () => ({
      version: [2, 3000, 1043857760],
      isLatest: false,
    }));
    assert.deepEqual(bundled, { version: [2, 3000, 1043857760], isLatest: false });

    const thrown = await resolveWaWebVersion(async () => {
      throw new Error("github down");
    });
    assert.deepEqual(thrown, { isLatest: false });
  });
});
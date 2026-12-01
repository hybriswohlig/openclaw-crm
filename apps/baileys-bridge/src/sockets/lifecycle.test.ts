import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BAILEYS_RESUME_GIVE_UP_MS,
  resumeConnectGaveUp,
} from "./lifecycle.js";

describe("resumeConnectGaveUp", () => {
  it("reports a restored session that is still connecting after the deadline", () => {
    assert.equal(
      resumeConnectGaveUp({
        resuming: true,
        status: "connecting",
        elapsedMs: BAILEYS_RESUME_GIVE_UP_MS,
      }),
      true,
    );
    assert.equal(
      resumeConnectGaveUp({
        resuming: true,
        status: "starting",
        elapsedMs: BAILEYS_RESUME_GIVE_UP_MS,
      }),
      true,
    );
  });

  it("leaves a socket that already connected, and a fresh QR pair, alone", () => {
    assert.equal(
      resumeConnectGaveUp({
        resuming: true,
        status: "connected",
        elapsedMs: BAILEYS_RESUME_GIVE_UP_MS * 5,
      }),
      false,
    );
    assert.equal(
      resumeConnectGaveUp({
        resuming: false,
        status: "connecting",
        elapsedMs: BAILEYS_RESUME_GIVE_UP_MS * 5,
      }),
      false,
    );
    assert.equal(
      resumeConnectGaveUp({
        resuming: true,
        status: "awaiting_qr",
        elapsedMs: BAILEYS_RESUME_GIVE_UP_MS * 5,
      }),
      false,
    );
    assert.equal(
      resumeConnectGaveUp({
        resuming: true,
        status: "connecting",
        elapsedMs: BAILEYS_RESUME_GIVE_UP_MS - 1,
      }),
      false,
    );
  });
});

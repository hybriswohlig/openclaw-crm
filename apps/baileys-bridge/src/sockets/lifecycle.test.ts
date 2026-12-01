import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DisconnectReason } from "baileys";
import {
  BAILEYS_CONNECTION_FAILURE_LIMIT,
  BAILEYS_RESUME_GIVE_UP_MS,
  classifyDisconnect,
  connectionFailureReason,
  resumeConnectGaveUp,
} from "./lifecycle.js";

function connectionFailure(statusCode: number) {
  return { error: { message: "Connection Failure", output: { statusCode } } };
}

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

describe("classifyDisconnect connection failure", () => {
  it("reconnects until the consecutive limit, then reports an error", () => {
    const ninth = classifyDisconnect(
      connectionFailure(405),
      8,
      BAILEYS_CONNECTION_FAILURE_LIMIT - 1,
    );
    assert.equal(ninth.action, "reconnect");

    const tenth = classifyDisconnect(
      connectionFailure(405),
      9,
      BAILEYS_CONNECTION_FAILURE_LIMIT,
    );
    assert.deepEqual(tenth, {
      action: "stop_error",
      reason: connectionFailureReason(405),
    });
    assert.match(tenth.reason ?? "", /Code 405/);
    assert.match(tenth.reason ?? "", /10 Versuchen/);
  });

  it("still treats a logged-out failure as logout, and ignores the streak for other closes", () => {
    assert.deepEqual(classifyDisconnect(connectionFailure(DisconnectReason.loggedOut), 3, 10), {
      action: "stop_logged_out",
      reason: "loggedOut",
    });
    const restarted = classifyDisconnect(
      { error: { message: "Stream Errored (restart required)", output: { statusCode: 515 } } },
      2,
      BAILEYS_CONNECTION_FAILURE_LIMIT,
    );
    assert.equal(restarted.action, "reconnect");
  });
});

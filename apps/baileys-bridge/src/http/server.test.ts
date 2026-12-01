import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createLogger } from "../lib/logger.js";
import type { BridgeSendRecord } from "../outbound/record-send.js";
import { BRIDGE_BODY_LIMIT_BYTES, buildServer, type BridgeControl } from "./server.js";

const KOTTKE = "acc-kottke";

function fakeManager() {
  const sends: string[] = [];
  const records: BridgeSendRecord[] = [];
  const resets: string[] = [];
  let recordOk = true;
  const manager: BridgeControl = {
    async start() {},
    async stop() {},
    async reset(accountId: string) {
      resets.push(accountId);
    },
    health() {
      return [];
    },
    async sendText(accountId, peerWaId, body) {
      sends.push(`text:${accountId}:${peerWaId}:${body}`);
      return { keyId: "BAE5SENT" };
    },
    async sendMedia() {
      sends.push("media");
      return { keyId: "BAE5MEDIA" };
    },
    async recordBridgeSend(args) {
      records.push(args);
      return recordOk;
    },
    async syncChatHistory() {
      return {
        ok: true as const,
        empty: true,
        reason: "whatsapp_returned_nothing" as const,
        received: 0,
        inWindow: 0,
        posted: 0,
        duplicates: 0,
        failed: 0,
        mediaDownloaded: 0,
      };
    },
  };
  return {
    manager,
    sends,
    records,
    resets,
    failRecord() {
      recordOk = false;
    },
  };
}

describe("POST /accounts/:id/reset", () => {
  it("requires the bridge secret and resets only that account", async () => {
    const fake = fakeManager();
    const app = await buildServer({
      port: 0,
      bridgeSecret: "secret",
      manager: fake.manager,
      log: createLogger("silent"),
    });
    const denied = await app.inject({
      method: "POST",
      url: `/accounts/${KOTTKE}/reset`,
    });
    assert.equal(denied.statusCode, 401);
    assert.deepEqual(fake.resets, []);

    const res = await app.inject({
      method: "POST",
      url: `/accounts/${KOTTKE}/reset`,
      headers: { "x-bridge-secret": "secret" },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), { ok: true });
    assert.deepEqual(fake.resets, [KOTTKE]);
    assert.deepEqual(fake.sends, []);
    await app.close();
  });
});

describe("POST /accounts/:id/send", () => {
  it("sends once and records that account's outbound row", async () => {
    const fake = fakeManager();
    const app = await buildServer({
      port: 0,
      bridgeSecret: "secret",
      manager: fake.manager,
      log: createLogger("silent"),
    });
    const res = await app.inject({
      method: "POST",
      url: `/accounts/${KOTTKE}/send`,
      headers: { "x-bridge-secret": "secret", "content-type": "application/json" },
      payload: { kind: "text", peerWaId: "491511112233@s.whatsapp.net", text: "Hallo" },
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.json(), {
      ok: true,
      externalMessageId: "BAE5SENT",
      recorded: true,
    });
    assert.deepEqual(fake.sends, ["text:acc-kottke:491511112233@s.whatsapp.net:Hallo"]);
    assert.equal(fake.records.length, 1);
    assert.equal(fake.records[0]?.accountId, KOTTKE);
    assert.equal(fake.records[0]?.externalMessageId, "BAE5SENT");
    assert.equal(fake.records[0]?.body, "Hallo");
    assert.equal(fake.records[0]?.kind, "text");
    await app.close();
  });

  it("does not record or send when the secret is wrong", async () => {
    const fake = fakeManager();
    const app = await buildServer({
      port: 0,
      bridgeSecret: "secret",
      manager: fake.manager,
      log: createLogger("silent"),
    });
    const res = await app.inject({
      method: "POST",
      url: `/accounts/${KOTTKE}/send`,
      headers: { "content-type": "application/json" },
      payload: { kind: "text", peerWaId: "491511112233", text: "Hallo" },
    });
    assert.equal(res.statusCode, 401);
    assert.deepEqual(fake.sends, []);
    assert.deepEqual(fake.records, []);
    await app.close();
  });

  it("still returns the WhatsApp id when the CRM record fails, and does not send twice", async () => {
    const fake = fakeManager();
    fake.failRecord();
    const app = await buildServer({
      port: 0,
      bridgeSecret: "secret",
      manager: fake.manager,
      log: createLogger("silent"),
    });
    const res = await app.inject({
      method: "POST",
      url: `/accounts/${KOTTKE}/send`,
      headers: { "x-bridge-secret": "secret", "content-type": "application/json" },
      payload: { kind: "text", peerWaId: "491511112233", text: "Hallo" },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().recorded, false);
    assert.equal(res.json().externalMessageId, "BAE5SENT");
    assert.equal(fake.sends.length, 1);
    assert.equal(fake.records.length, 1);
    await app.close();
  });

  it("accepts a media body larger than Fastify's 1 MiB default", async () => {
    const fake = fakeManager();
    const app = await buildServer({
      port: 0,
      bridgeSecret: "secret",
      manager: fake.manager,
      log: createLogger("silent"),
    });
    assert.equal(app.initialConfig.bodyLimit, BRIDGE_BODY_LIMIT_BYTES);
    assert.equal(BRIDGE_BODY_LIMIT_BYTES, 30 * 1024 * 1024);
    const mediaBase64 = "A".repeat(1_500_000);
    const res = await app.inject({
      method: "POST",
      url: `/accounts/${KOTTKE}/send`,
      headers: { "x-bridge-secret": "secret", "content-type": "application/json" },
      payload: {
        kind: "document",
        peerWaId: "491511112233",
        mediaBase64,
        mimeType: "application/pdf",
        fileName: "angebot.pdf",
      },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().externalMessageId, "BAE5MEDIA");
    assert.equal(fake.sends.length, 1);
    await app.close();
  });

  it("does not record when the WhatsApp send itself fails", async () => {
    const fake = fakeManager();
    fake.manager.sendText = async () => {
      throw new Error("not connected");
    };
    const app = await buildServer({
      port: 0,
      bridgeSecret: "secret",
      manager: fake.manager,
      log: createLogger("silent"),
    });
    const res = await app.inject({
      method: "POST",
      url: `/accounts/${KOTTKE}/send`,
      headers: { "x-bridge-secret": "secret", "content-type": "application/json" },
      payload: { kind: "text", peerWaId: "491511112233", text: "Hallo" },
    });
    assert.equal(res.statusCode, 500);
    assert.deepEqual(fake.records, []);
    await app.close();
  });
});

describe("POST /accounts/:id/history-sync", () => {
  it("requires the bridge secret, does not send, and reports an empty WhatsApp reply", async () => {
    const fake = fakeManager();
    const calls: unknown[] = [];
    fake.manager.syncChatHistory = async (_id, args) => {
      calls.push(args);
      return {
        ok: true,
        empty: true,
        reason: "whatsapp_returned_nothing",
        received: 0,
        inWindow: 0,
        posted: 0,
        duplicates: 0,
        failed: 0,
        mediaDownloaded: 0,
      };
    };
    const app = await buildServer({
      port: 0,
      bridgeSecret: "secret",
      manager: fake.manager,
      log: createLogger("silent"),
    });
    const denied = await app.inject({
      method: "POST",
      url: `/accounts/${KOTTKE}/history-sync`,
      headers: { "content-type": "application/json" },
      payload: {
        peerJid: "491511112233@s.whatsapp.net",
        anchor: {
          remoteJid: "491511112233@s.whatsapp.net",
          id: "OLD",
          fromMe: false,
          timestampMs: 1_700_000_000_000,
        },
      },
    });
    assert.equal(denied.statusCode, 401);
    assert.deepEqual(calls, []);
    assert.deepEqual(fake.sends, []);

    const res = await app.inject({
      method: "POST",
      url: `/accounts/${KOTTKE}/history-sync`,
      headers: { "x-bridge-secret": "secret", "content-type": "application/json" },
      payload: {
        peerJid: "491511112233@s.whatsapp.net",
        anchor: {
          remoteJid: "491511112233@s.whatsapp.net",
          id: "OLD",
          fromMe: false,
          timestampMs: 1_700_000_000_000,
        },
      },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().empty, true);
    assert.equal(res.json().reason, "whatsapp_returned_nothing");
    assert.equal(calls.length, 1);
    assert.deepEqual(fake.sends, []);
    await app.close();
  });
});

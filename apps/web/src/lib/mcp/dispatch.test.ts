import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";

const kottkeMocks = vi.hoisted(() => ({
  dealBlocksInRepoCrmRenderer: vi.fn(async () => false),
}));

vi.mock("@/lib/kottke-crm-renderer-deal", () => ({
  dealBlocksInRepoCrmRenderer: kottkeMocks.dealBlocksInRepoCrmRenderer,
}));

import { handleTool, type ToolContent } from "./dispatch";
import { KOTTKE_CRM_RENDERER_MESSAGE } from "@/lib/kottke-crm-renderer";
import { CrmApiError, type CrmClient } from "./client";
import { MAX_JSON_INLINE_BYTES, MAX_MCP_INLINE_BYTES_LIMIT } from "@/lib/attachment-content";
import { jsonDealDocumentTooLargeMessage } from "@/lib/deal-document-upload";
import { jsonDealPhotoTooLargeMessage } from "@/lib/deal-photo-upload";
import type { AttachmentPayload } from "@/lib/attachment-content";

/**
 * Minimal CrmClient stand-in that records what dispatch forwarded.
 *
 * `response` is optional so the pre-existing call-shape tests keep the plain
 * `{ ok: true }` stub; tools that post-process the payload (crm_get_attachment)
 * pass the body they need to exercise.
 */
beforeEach(() => {
  kottkeMocks.dealBlocksInRepoCrmRenderer.mockReset();
  kottkeMocks.dealBlocksInRepoCrmRenderer.mockResolvedValue(false);
});

function fakeClient(response: unknown = { ok: true }) {
  const calls: Array<{ path: string; options: Record<string, unknown> }> = [];
  const client = {
    request: vi.fn(async (path: string, options: Record<string, unknown> = {}) => {
      calls.push({ path, options });
      return response;
    }),
    context: {
      baseUrl: "https://crm.example.test",
      userId: "u1",
      workspaceId: "w1",
      workspaceRole: "admin" as const,
    },
  };
  return { client: client as unknown as CrmClient, calls };
}

/**
 * Narrow a result to its text block.
 *
 * `handleTool` returns a text|image union now, so nothing may index `.text`
 * off `content[0]` — tsconfig includes the tests, and `next build` fails on it.
 */
function textOf(content: ToolContent[]): string {
  const block = content.find((c) => c.type === "text");
  if (!block || block.type !== "text") throw new Error("no text block in result");
  return block.text;
}

function textBlock(content: ToolContent[]): Record<string, unknown> {
  return JSON.parse(textOf(content)) as Record<string, unknown>;
}

function imageBlock(
  content: ToolContent[]
): { type: "image"; data: string; mimeType: string } | undefined {
  const block = content.find((c) => c.type === "image");
  return block && block.type === "image" ? block : undefined;
}

describe("crm_api keeps the WhatsApp bridge routes out of reach", () => {
  // Those routes hand out and replace the WhatsApp device session. An agent
  // that reads customer messages could be prompt-injected into fetching it;
  // only the bridge itself may call them, never through the generic proxy.
  it.each([
    "/api/v1/inbox/whatsapp/baileys-creds/acc",
    "/api/v1/inbox/whatsapp/baileys-pairing",
    "/api/v1/inbox/whatsapp/x/../baileys-creds/acc",
    "/api/v1/inbox/whatsapp/baileys%2Dcreds/acc",
    "/api/v1/inbox//whatsapp/baileys-status",
  ])("refuses %s", async (path) => {
    const { client, calls } = fakeClient();
    const res = await handleTool(client, "crm_api", { path, method: "GET" });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("still allows the normal WhatsApp send route", async () => {
    const { client, calls } = fakeClient();
    const res = await handleTool(client, "crm_api", {
      path: "/api/v1/inbox/whatsapp/send-baileys",
      method: "POST",
      body: { conversationId: "c1", text: "Hallo" },
    });
    expect(res.isError).toBeFalsy();
    expect(calls[0].path).toBe("/api/v1/inbox/whatsapp/send-baileys");
  });
});

describe("crm_api body coercion", () => {
  it("parses a body that arrived as a JSON string", async () => {
    // z.unknown() serializes to an empty JSON Schema, so MCP clients have
    // nothing to validate against and send the body as a JSON string. Passing
    // it through verbatim made req.json() yield a string, so every field read
    // off it was undefined ("skill is required" on a well-formed call).
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_api", {
      path: "/api/tools/run",
      method: "POST",
      body: '{"skill":"echo-test","params":{"a":1}}',
    });

    expect(calls[0].options.body).toEqual({
      skill: "echo-test",
      params: { a: 1 },
    });
  });

  it("passes an object body through untouched", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_api", {
      path: "/api/tools/run",
      method: "POST",
      body: { skill: "echo-test" },
    });

    expect(calls[0].options.body).toEqual({ skill: "echo-test" });
  });

  it("leaves a genuine string body alone", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_api", {
      path: "/api/v1/thing",
      method: "POST",
      body: "plain text, not JSON",
    });

    expect(calls[0].options.body).toBe("plain text, not JSON");
  });

  it("leaves malformed JSON alone rather than throwing", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_api", {
      path: "/api/v1/thing",
      method: "POST",
      body: '{"unterminated": ',
    });

    expect(calls[0].options.body).toBe('{"unterminated": ');
  });

  it("rejects paths outside /api/", async () => {
    const { client } = fakeClient();

    const res = await handleTool(client, "crm_api", { path: "/etc/passwd" });

    expect(res.isError).toBe(true);
    expect(textOf(res.content)).toContain("path must start with /api/");
  });
});

describe("crm_update_agent_draft", () => {
  it("patches the draft with human approval and a close action", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_update_agent_draft", {
      draftId: "draft 1",
      action: "approve_and_send",
      humanApproved: true,
      approvedBy: "Dario",
      note: "freigegeben",
      overrideConsent: true,
      finalText: "Hallo",
    });

    expect(calls[0].path).toBe("/api/v1/agent-drafts/draft%201");
    expect(calls[0].options).toMatchObject({
      method: "PATCH",
      body: {
        action: "approve_and_send",
        humanApproved: true,
        approvedBy: "Dario",
        note: "freigegeben",
        overrideConsent: true,
        finalText: "Hallo",
      },
    });
  });

  it("forwards mark_taken without treating a missing approval as true", async () => {
    const { client, calls } = fakeClient();
    await handleTool(client, "crm_update_agent_draft", {
      draftId: "draft-2",
      action: "mark_taken",
    });
    expect(calls[0].path).toBe("/api/v1/agent-drafts/draft-2");
    expect(calls[0].options).toMatchObject({
      method: "PATCH",
      body: { action: "mark_taken" },
    });
    const body = calls[0].options.body as Record<string, unknown>;
    expect(body.humanApproved).toBeUndefined();
    expect(body.overrideConsent).toBeUndefined();
  });

  it("forwards document attachments and refuses an inline file over 3 MB", async () => {
    const { client, calls } = fakeClient();
    await handleTool(client, "crm_update_agent_draft", {
      draftId: "draft-3",
      action: "approve_and_send",
      attachments: JSON.stringify([{ dealDocumentId: "doc-1" }]),
      bodyDelivery: "separate",
      idempotencyKey: "k1",
    });
    expect(calls[0].options).toMatchObject({
      method: "PATCH",
      body: {
        action: "approve_and_send",
        attachments: [{ dealDocumentId: "doc-1" }],
        bodyDelivery: "separate",
        idempotencyKey: "k1",
      },
    });

    const huge = "A".repeat(Math.ceil((MAX_JSON_INLINE_BYTES + 1) / 3) * 4);
    const blocked = await handleTool(client, "crm_send_conversation_message", {
      conversationId: "conv-1",
      attachments: [{ filename: "big.pdf", contentType: "application/pdf", dataBase64: huge }],
    });
    expect(blocked.isError).toBe(true);
    expect(textOf(blocked.content)).toMatch(/dealDocumentId/);
    expect(calls).toHaveLength(1);
  });
});

describe("crm_send_baileys_message and inventory owners", () => {
  it("posts the opening send and the inventory patch", async () => {
    const { client, calls } = fakeClient();
    await handleTool(client, "crm_send_baileys_message", {
      channelAccountId: "ch-1",
      toPhone: "+491701234567",
      dealRecordId: "deal-1",
      attachments: [{ dealDocumentId: "doc-1" }],
    });
    expect(calls[0].path).toBe("/api/v1/inbox/whatsapp/send-baileys");
    expect(calls[0].options).toMatchObject({
      method: "POST",
      body: {
        channelAccountId: "ch-1",
        toPhone: "+491701234567",
        dealRecordId: "deal-1",
        attachments: [{ dealDocumentId: "doc-1" }],
      },
    });

    await handleTool(client, "crm_update_deal_inventory_item", {
      recordId: "deal 1",
      itemId: "item/2",
      abbau: "company",
      aufbau: "customer",
    });
    expect(calls[1].path).toBe("/api/v1/deals/deal%201/inventory/item%2F2");
    expect(calls[1].options).toMatchObject({
      method: "PATCH",
      body: { abbau: "company", aufbau: "customer" },
    });
  });
});

describe("crm_generate_document", () => {
  it("accepts stringified params and injects the deal id", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_generate_document", {
      recordId: "deal-1",
      params: '{"firma":"kottke","document_type":"KV","service_type":"move"}',
    });

    expect(calls[0].path).toBe("/api/tools/run");
    expect(calls[0].options.body).toEqual({
      skill: "rechnungen-und-auftragsbestaetigungen",
      params: {
        firma: "kottke",
        document_type: "KV",
        service_type: "move",
        _deal_record_id: "deal-1",
      },
    });
  });

  it("keeps the VPS job when renderer is omitted and switches only for crm", async () => {
    const vps = fakeClient();
    await handleTool(vps.client, "crm_generate_document", {
      recordId: "deal-1",
      renderer: "vps",
      params: { document_type: "RE" },
    });
    expect(vps.calls[0].path).toBe("/api/tools/run");

    const crm = fakeClient();
    await handleTool(crm.client, "crm_generate_document", {
      recordId: "deal-1",
      renderer: "crm",
      params: {
        document_type: "KV",
        document_copy: { intro: "Guten Tag" },
        notes: "INTERN-NOTIZ-GEHEIM-4711",
      },
    });
    expect(crm.calls[0].path).toBe("/api/v1/deals/deal-1/documents/render");
    expect(crm.calls[0].options.body).toEqual({
      renderer: "crm",
      documentType: "KV",
      copy: { intro: "Guten Tag" },
      notifyCustomer: false,
    });
  });
});

describe("crm_render_document", () => {
  it("posts renderer crm and does not start a VPS job", async () => {
    const { client, calls } = fakeClient();
    await handleTool(client, "crm_render_document", {
      recordId: "deal-9",
      documentType: "RE",
      document_copy: '{"remarks":"Hof einfahrt"}',
    });
    expect(calls[0].path).toBe("/api/v1/deals/deal-9/documents/render");
    expect(calls[0].options.body).toEqual({
      renderer: "crm",
      documentType: "RE",
      copy: { remarks: "Hof einfahrt" },
      notifyCustomer: false,
    });
  });
});

describe("Kottke in-repo renderer lock", () => {
  it("keeps the VPS job for Kottke when renderer is omitted or vps", async () => {
    const omitted = fakeClient();
    await handleTool(omitted.client, "crm_generate_document", {
      recordId: "deal-1",
      params: { firma: "kottke", document_type: "KV" },
    });
    expect(omitted.calls[0].path).toBe("/api/tools/run");
    expect(omitted.calls[0].options.body).toMatchObject({
      skill: "rechnungen-und-auftragsbestaetigungen",
      params: { firma: "kottke", document_type: "KV", _deal_record_id: "deal-1" },
    });

    const vps = fakeClient();
    await handleTool(vps.client, "crm_generate_document", {
      recordId: "deal-1",
      renderer: "vps",
      params: { firma: "Kottke", document_type: "AB" },
    });
    expect(vps.calls[0].path).toBe("/api/tools/run");
    expect(kottkeMocks.dealBlocksInRepoCrmRenderer).not.toHaveBeenCalled();
  });

  it("rejects crm_generate_document when renderer crm is top-level or in params", async () => {
    for (const args of [
      { recordId: "deal-1", renderer: "crm", params: { firma: "kottke", document_type: "RE" } },
      {
        recordId: "deal-1",
        renderer: "vps",
        params: '{"firma":"kottke","renderer":"crm","document_type":"KV"}',
      },
      { recordId: "deal-1", firma: "kottke", params: { renderer: "crm", document_type: "AB" } },
    ]) {
      const { client, calls } = fakeClient();
      const res = await handleTool(client, "crm_generate_document", args);
      expect(res.isError).toBe(true);
      expect(JSON.parse(textOf(res.content)).message).toBe(KOTTKE_CRM_RENDERER_MESSAGE);
      expect(calls).toEqual([]);
    }
  });

  it("rejects crm_render_document and crm_preview_document for a Kottke deal", async () => {
    kottkeMocks.dealBlocksInRepoCrmRenderer.mockResolvedValue(true);
    for (const name of ["crm_render_document", "crm_preview_document"] as const) {
      for (const documentType of ["KV", "AB", "RE"]) {
        const { client, calls } = fakeClient();
        const res = await handleTool(client, name, { recordId: "deal-k", documentType });
        expect(res.isError).toBe(true);
        expect(JSON.parse(textOf(res.content)).message).toBe(KOTTKE_CRM_RENDERER_MESSAGE);
        expect(calls).toEqual([]);
      }
    }
    expect(kottkeMocks.dealBlocksInRepoCrmRenderer).toHaveBeenCalledWith("w1", "deal-k");
  });

  it("still renders with the CRM template for Ceylan", async () => {
    const { client, calls } = fakeClient();
    await handleTool(client, "crm_generate_document", {
      recordId: "deal-c",
      renderer: "crm",
      params: { firma: "ceylan", document_type: "KV" },
    });
    expect(calls[0].path).toBe("/api/v1/deals/deal-c/documents/render");

    const preview = fakeClient();
    await handleTool(preview.client, "crm_preview_document", {
      recordId: "deal-c",
      documentType: "AB",
    });
    expect(preview.calls[0].path).toBe("/api/v1/deals/deal-c/documents/preview");

    const mixed = fakeClient();
    await handleTool(mixed.client, "crm_generate_document", {
      recordId: "deal-c",
      renderer: "vps",
      params: { firma: "ceylan", renderer: "crm", document_type: "RE" },
    });
    expect(mixed.calls[0].path).toBe("/api/tools/run");
  });
});

/**
 * Base64 of a payload that really starts with the JPEG magic number.
 *
 * Built from bytes rather than a hand-written literal so a test can decode it
 * again and prove the bytes survived the round trip — the production failure
 * was an attachment that arrived as the Next.js HTML shell, which is still
 * perfectly valid base64 and would pass any string-only assertion.
 */
function jpegBase64(padding = 0): string {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.alloc(padding, 0x2a),
  ]).toString("base64");
}

/** Base64 of `bytes` bytes of non-image filler (PDF/video stand-in). */
function fillerBase64(bytes: number): string {
  return Buffer.alloc(bytes, 0x2a).toString("base64");
}

function attachmentPayload(over: Partial<AttachmentPayload> = {}): AttachmentPayload {
  return {
    id: "att-1",
    fileName: "kueche.jpg",
    mimeType: "image/jpeg",
    fileSize: 4,
    contentBase64: jpegBase64(),
    isImage: true,
    conversationId: "conv-1",
    messageId: "msg-1",
    dealRecordId: null,
    createdAt: "2026-08-01T10:00:00.000Z",
    ...over,
  };
}

describe("crm_get_attachment", () => {
  it("reads the inbox attachment route, not a deals subpath", async () => {
    // The bug: agents reached for /api/v1/deals/{id}/attachments/{id}/content,
    // which has no route handler, so Next.js answered with the HTML app shell.
    const { client, calls } = fakeClient(attachmentPayload());

    await handleTool(client, "crm_get_attachment", { id: "att/1" });

    expect(calls[0].path).toBe("/api/v1/inbox/attachments/att%2F1");
    expect(calls[0].path).not.toContain("/deals/");
    expect(
      (calls[0].options.query as Record<string, unknown>).dealRecordId
    ).toBeUndefined();
  });

  it("forwards recordId as the dealRecordId query param", async () => {
    const { client, calls } = fakeClient(attachmentPayload());

    await handleTool(client, "crm_get_attachment", {
      id: "att-1",
      recordId: "deal-9",
    });

    expect(calls[0].path).toBe("/api/v1/inbox/attachments/att-1");
    expect((calls[0].options.query as Record<string, unknown>).dealRecordId).toBe(
      "deal-9"
    );
  });

  it("returns real JPEG bytes in an image block plus metadata as text", async () => {
    const base64 = jpegBase64(8);
    const { client } = fakeClient(
      attachmentPayload({ contentBase64: base64, fileSize: 12 })
    );

    const res = await handleTool(client, "crm_get_attachment", { id: "att-1" });

    const image = imageBlock(res.content);
    expect(image).toBeDefined();
    expect(image!.mimeType).toBe("image/jpeg");
    expect(image!.data).toBe(base64);

    // The whole point of the fix: what the client renders has to decode to a
    // JPEG. Before this, res.text() on the binary body handed over UTF-8
    // replacement characters (or an HTML shell) under an image mime type.
    const decoded = Buffer.from(image!.data, "base64");
    expect([...decoded.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);

    // ImageContentSchema.data is z.string().base64() in the MCP SDK, so a
    // "data:image/jpeg;base64," prefix is rejected client-side before the
    // block ever reaches the model. Bare base64 only.
    expect(image!.data).not.toMatch(/^data:/);
    expect(image!.data).toMatch(/^[A-Za-z0-9+/]+={0,2}$/);

    const meta = textBlock(res.content);
    expect(meta.contentDelivery).toBe("image_block");
    expect(meta.id).toBe("att-1");
    expect(meta.fileName).toBe("kueche.jpg");
    expect(meta.mimeType).toBe("image/jpeg");
    expect(meta.isImage).toBe(true);
    expect(meta.conversationId).toBe("conv-1");
  });

  it("format:'base64' returns the bytes as text and no image block", async () => {
    const base64 = jpegBase64(8);
    const { client } = fakeClient(attachmentPayload({ contentBase64: base64 }));

    const res = await handleTool(client, "crm_get_attachment", {
      id: "att-1",
      format: "base64",
    });

    expect(imageBlock(res.content)).toBeUndefined();
    expect(textBlock(res.content).contentBase64).toBe(base64);
  });

  it("format:'both' returns the image block and the base64", async () => {
    const base64 = jpegBase64(8);
    const { client } = fakeClient(attachmentPayload({ contentBase64: base64 }));

    const res = await handleTool(client, "crm_get_attachment", {
      id: "att-1",
      format: "both",
    });

    expect(imageBlock(res.content)?.data).toBe(base64);
    const meta = textBlock(res.content);
    expect(meta.contentDelivery).toBe("image_block+base64");
    expect(meta.contentBase64).toBe(base64);
    // The contradiction: this hint used to tell the caller to re-call with
    // format: 'base64' to get bytes that were already in the same result.
    expect(String(meta.hint)).not.toContain("format: 'base64'");
    expect(String(meta.hint)).toContain("contentBase64");
  });

  it("never builds an image block for a non-renderable mime under budget", async () => {
    // A PDF in an image content block errors the whole tool call client-side,
    // so it has to degrade to base64 and say why instead of silently omitting.
    // Guards the ~95 real PDFs in the inbox against the byte budget: they are
    // small, so tightening the budget must not stop returning their bytes.
    const base64 = fillerBase64(64);
    const { client } = fakeClient(
      attachmentPayload({
        mimeType: "application/pdf",
        fileName: "angebot.pdf",
        contentBase64: base64,
        isImage: false,
      })
    );

    const res = await handleTool(client, "crm_get_attachment", { id: "att-1" });

    expect(imageBlock(res.content)).toBeUndefined();
    const meta = textBlock(res.content);
    expect(meta.contentDelivery).toBe("base64");
    expect(meta.contentBase64).toBe(base64);
    expect(meta.isImage).toBe(false);
    expect(String(meta.hint)).toContain("application/pdf");
    expect(String(meta.hint)).toContain("not a renderable image type");
  });

  it("renders image/jpg, the bogus mime WhatsApp sends, as image/jpeg", async () => {
    const base64 = jpegBase64(8);
    const { client } = fakeClient(
      attachmentPayload({ mimeType: "image/jpg", contentBase64: base64 })
    );

    const res = await handleTool(client, "crm_get_attachment", { id: "att-1" });

    const image = imageBlock(res.content);
    expect(image).toBeDefined();
    expect(image!.mimeType).toBe("image/jpeg");
    // The metadata keeps what the sender claimed; only the block is normalised.
    expect(textBlock(res.content).mimeType).toBe("image/jpg");
  });

  it("omits the bytes over the byte budget instead of erroring", async () => {
    // maxBytes caps the whole result, not just the image block: falling back
    // to base64 here would have inlined the payload anyway and defeated it.
    const base64 = jpegBase64(60);
    const { client } = fakeClient(attachmentPayload({ contentBase64: base64 }));

    const res = await handleTool(client, "crm_get_attachment", {
      id: "att-1",
      maxBytes: 8,
    });

    expect(res.isError).toBeFalsy();
    expect(imageBlock(res.content)).toBeUndefined();
    const meta = textBlock(res.content);
    expect(meta.contentDelivery).toBe("omitted_too_large");
    expect(meta.contentBase64).toBeUndefined();
    expect(String(meta.hint)).toContain("8-byte");
    expect(String(meta.hint)).toContain("maxBytes");
    expect(String(meta.hint)).toContain(String(MAX_MCP_INLINE_BYTES_LIMIT));
    // The bytes stay reachable, so the hint has to name the uncapped route.
    expect(String(meta.hint)).toContain("/api/v1/inbox/attachments/att-1");
  });

  it("returns no bytes at all for a non-renderable file over budget", async () => {
    // The case that motivated the budget: the largest production attachment is
    // a 9.1 MB video/mp4, which as base64 would be ~12 MB in one JSON-RPC
    // result. Non-renderable must not mean "exempt from the budget".
    const { client } = fakeClient(
      attachmentPayload({
        mimeType: "video/mp4",
        fileName: "wohnung.mp4",
        contentBase64: fillerBase64(64),
        isImage: false,
      })
    );

    const res = await handleTool(client, "crm_get_attachment", {
      id: "att-1",
      maxBytes: 8,
    });

    expect(res.isError).toBeFalsy();
    expect(imageBlock(res.content)).toBeUndefined();
    const meta = textBlock(res.content);
    expect(meta.contentDelivery).toBe("omitted_too_large");
    expect(meta.contentBase64).toBeUndefined();
    expect(String(meta.hint)).toContain("maxBytes");
    expect(String(meta.hint)).toContain("/api/v1/inbox/attachments/att-1");
  });

  it("stops offering a higher maxBytes past the hard ceiling", async () => {
    // The circular-advice branch: past MAX_MCP_INLINE_BYTES_LIMIT no maxBytes
    // can inline the payload, so repeating "raise maxBytes" would loop the
    // caller. Synthetic filler rather than real bytes — base64ByteLength only
    // reads .length, and allocating 24 MB of image data per run buys nothing.
    const overCeiling = "A".repeat(
      Math.ceil((MAX_MCP_INLINE_BYTES_LIMIT + 1024) / 3) * 4
    );
    const { client } = fakeClient(
      attachmentPayload({
        mimeType: "video/mp4",
        fileName: "besichtigung.mp4",
        contentBase64: overCeiling,
        isImage: false,
      })
    );

    const res = await handleTool(client, "crm_get_attachment", { id: "att-1" });

    expect(res.isError).toBeFalsy();
    expect(imageBlock(res.content)).toBeUndefined();
    const meta = textBlock(res.content);
    expect(meta.contentDelivery).toBe("omitted_too_large");
    expect(meta.contentBase64).toBeUndefined();

    const hint = String(meta.hint);
    expect(hint).not.toContain("Re-call with maxBytes above");
    expect(hint).toContain("hard ceiling");
    expect(hint).toContain(String(MAX_MCP_INLINE_BYTES_LIMIT));
    expect(hint).toContain("/api/v1/inbox/attachments/att-1");

    // Under the ceiling that advice is still the fastest way out, so the two
    // branches must not collapse into one message.
    const under = fakeClient(attachmentPayload({ contentBase64: jpegBase64(60) }));
    const underRes = await handleTool(under.client, "crm_get_attachment", {
      id: "att-1",
      maxBytes: 8,
    });
    const underHint = String(textBlock(underRes.content).hint);
    expect(underHint).toContain("Re-call with maxBytes above");
    expect(underHint).not.toBe(hint);
  });

  it("never emits an empty image block for an attachment stored with no bytes", async () => {
    // A zero-byte fileContent yielded { type: "image", data: "" }, which most
    // vision clients reject for the ENTIRE tool call — one broken row took out
    // the whole result rather than just itself.
    const { client } = fakeClient(
      attachmentPayload({ contentBase64: "", fileSize: 0 })
    );

    const res = await handleTool(client, "crm_get_attachment", { id: "att-1" });

    expect(res.isError).toBeFalsy();
    expect(imageBlock(res.content)).toBeUndefined();
    const meta = textBlock(res.content);
    expect(meta.contentDelivery).toBe("base64");
    expect(meta.byteLength).toBe(0);
    expect(meta.contentBase64).toBe("");
    expect(String(meta.hint)).toContain("empty content");
    expect(String(meta.hint)).toContain("missing");
  });

  it("does not duplicate the base64 into the text block by default", async () => {
    // Inlining it next to the image block doubles the token cost of every
    // photo for zero gain, so the default result must carry the bytes once.
    const { client } = fakeClient(
      attachmentPayload({ contentBase64: jpegBase64(8) })
    );

    const res = await handleTool(client, "crm_get_attachment", { id: "att-1" });

    expect(textBlock(res.content)).not.toHaveProperty("contentBase64");
  });
});

describe("removed tools", () => {
  it("no longer dispatches crm_tasks_pulse", async () => {
    // /api/v1/tasks/pulse is deleted with the Team-Pulse bar in phase 4. A
    // tool that outlives its route answers 404-as-HTML, which is worse than
    // an honest "Unknown tool".
    const { client, calls } = fakeClient();

    const res = await handleTool(client, "crm_tasks_pulse", {});

    expect(res.isError).toBe(true);
    expect(textOf(res.content)).toContain("Unknown tool: crm_tasks_pulse");
    expect(calls).toHaveLength(0);
  });
});

describe("crm_list_projects", () => {
  it("coerces the filter booleans and numbers into the query string", async () => {
    // MCP clients send booleans and numbers as strings often enough that a
    // raw pass-through means ?favoritesOnly=true reaches the route as the
    // string "true" — which its `=== true` check silently drops.
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_list_projects", {
      status: "aktiv",
      category: "fuhrpark",
      favoritesOnly: "true",
      includeArchived: "false",
      limit: "25",
      offset: "50",
    });

    expect(calls[0].path).toBe("/api/v1/projects");
    expect(calls[0].options.query).toEqual({
      status: "aktiv",
      category: "fuhrpark",
      sprintId: undefined,
      favoritesOnly: true,
      includeArchived: false,
      limit: 25,
      offset: 50,
    });
  });
});

describe("crm_create_project", () => {
  it("posts the project body, coercing cents and stringified scope arrays", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_create_project", {
      name: "Fuhrpark 2027",
      category: "fuhrpark",
      priority: "hoch",
      startDate: "2026-09-01",
      budgetPlannedCents: "1250000",
      scopeIn: '["Zwei 7,5-Tonner","Telematik"]',
      scopeOut: ["Anhaenger"],
    });

    expect(calls[0].path).toBe("/api/v1/projects");
    expect(calls[0].options.method).toBe("POST");
    expect(calls[0].options.body).toEqual({
      name: "Fuhrpark 2027",
      category: "fuhrpark",
      priority: "hoch",
      startDate: "2026-09-01",
      budgetPlannedCents: 1250000,
      scopeIn: ["Zwei 7,5-Tonner", "Telematik"],
      scopeOut: ["Anhaenger"],
    });
  });

  it("sends only the fields the caller passed", async () => {
    // The route is a real PATCH/POST pair, not a PUT: a body full of
    // explicit undefineds would blank half the project on the way in.
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_create_project", { name: "Nur Name" });

    expect(calls[0].options.body).toEqual({ name: "Nur Name" });
  });

  it("maps memberUserIds to the members array the route actually reads", async () => {
    // POST /api/v1/projects's parseProjectInput whitelists exactly
    // members/phases/milestones/risks/budgetEntries as its nested keys and
    // silently drops anything else — a raw `memberUserIds` key would 201
    // with none of the requested members attached. Dispatch must translate.
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_create_project", {
      name: "Fuhrpark 2027",
      memberUserIds: ["u-1", "u-2"],
    });

    expect(calls[0].options.body).toEqual({
      name: "Fuhrpark 2027",
      members: [{ userId: "u-1" }, { userId: "u-2" }],
    });
  });
});

describe("crm_update_project", () => {
  it("clears a nullable field when null is passed explicitly", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_update_project", {
      projectId: "p-1",
      budgetPlannedCents: null,
      shortDescription: null,
    });

    expect(calls[0].path).toBe("/api/v1/projects/p-1");
    expect(calls[0].options.method).toBe("PATCH");
    expect(calls[0].options.body).toEqual({
      shortDescription: null,
      budgetPlannedCents: null,
    });
  });
});

describe("crm_set_project_favorite", () => {
  it("PUTs to pin and DELETEs to unpin", async () => {
    const pin = fakeClient();
    await handleTool(pin.client, "crm_set_project_favorite", {
      projectId: "p-1",
      favorite: true,
    });
    expect(pin.calls[0].path).toBe("/api/v1/projects/p-1/favorite");
    expect(pin.calls[0].options.method).toBe("PUT");

    const unpin = fakeClient();
    await handleTool(unpin.client, "crm_set_project_favorite", {
      projectId: "p-1",
      favorite: "false",
    });
    expect(unpin.calls[0].options.method).toBe("DELETE");
  });
});

describe("crm_reorder_project_phases", () => {
  it("parses an orderedPhaseIds array that arrived as a JSON string", async () => {
    // z.array(z.string()) serialises fine, but clients that build the call
    // from a text template still send "[\"a\",\"b\"]". Forwarding that
    // verbatim gives the route a string where it expects an array.
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_reorder_project_phases", {
      projectId: "p-1",
      orderedPhaseIds: '["ph-3","ph-1","ph-2"]',
    });

    expect(calls[0].path).toBe("/api/v1/projects/p-1/phases/reorder");
    expect(calls[0].options.method).toBe("POST");
    expect(calls[0].options.body).toEqual({
      orderedPhaseIds: ["ph-3", "ph-1", "ph-2"],
    });
  });
});

describe("crm_create_project_phase", () => {
  it("posts to the project's phases collection with only the passed fields", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_create_project_phase", {
      projectId: "p-1",
      name: "Ausschreibung",
      dueDate: "2026-10-15",
    });

    expect(calls[0].path).toBe("/api/v1/projects/p-1/phases");
    expect(calls[0].options.method).toBe("POST");
    expect(calls[0].options.body).toEqual({
      name: "Ausschreibung",
      dueDate: "2026-10-15",
    });
  });
});

describe("crm_update_project_milestone", () => {
  it("PATCHes the nested milestone path and clears phaseId with null", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_update_project_milestone", {
      projectId: "p-1",
      milestoneId: "ms 7",
      status: "erreicht",
      phaseId: null,
    });

    expect(calls[0].path).toBe("/api/v1/projects/p-1/milestones/ms%207");
    expect(calls[0].options.method).toBe("PATCH");
    expect(calls[0].options.body).toEqual({
      status: "erreicht",
      phaseId: null,
    });
  });
});

describe("crm_add_project_member", () => {
  it("posts userId and role to the project's members collection", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_add_project_member", {
      projectId: "p-1",
      userId: "u-9",
      role: "leiter",
    });

    expect(calls[0].path).toBe("/api/v1/projects/p-1/members");
    expect(calls[0].options.method).toBe("POST");
    expect(calls[0].options.body).toEqual({ userId: "u-9", role: "leiter" });
  });
});

describe("crm_remove_project_member", () => {
  it("DELETEs the member subresource, url-encoding the user id", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_remove_project_member", {
      projectId: "p-1",
      userId: "u/9",
    });

    expect(calls[0].path).toBe("/api/v1/projects/p-1/members/u%2F9");
    expect(calls[0].options.method).toBe("DELETE");
  });
});

describe("crm_create_project_risk", () => {
  it("posts the risk body without inventing defaults", async () => {
    // severity/likelihood defaults belong to the service, not to dispatch —
    // a default sent from here would override whatever the service decides.
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_create_project_risk", {
      projectId: "p-1",
      title: "Lieferzeit der Transporter",
      severity: "hoch",
      mitigation: "Zweiten Haendler anfragen",
    });

    expect(calls[0].path).toBe("/api/v1/projects/p-1/risks");
    expect(calls[0].options.method).toBe("POST");
    expect(calls[0].options.body).toEqual({
      title: "Lieferzeit der Transporter",
      severity: "hoch",
      mitigation: "Zweiten Haendler anfragen",
    });
  });
});

describe("crm_create_project_budget_entry", () => {
  it("coerces amountCents from a string so cents never reach the route as text", async () => {
    // The whole money model is integer cents. A string amount would be
    // stored as NaN or rejected, and the budget bar would silently stall.
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_create_project_budget_entry", {
      projectId: "p-1",
      label: "Leasingrate Mai",
      amountCents: "89900",
      kind: "ist",
      bookedAt: "2026-05-02",
    });

    expect(calls[0].path).toBe("/api/v1/projects/p-1/budget");
    expect(calls[0].options.method).toBe("POST");
    expect(calls[0].options.body).toEqual({
      label: "Leasingrate Mai",
      amountCents: 89900,
      kind: "ist",
      bookedAt: "2026-05-02",
    });
  });
});

describe("crm_get_project_document", () => {
  it("reads the project document subresource, not a deals path", async () => {
    // Project documents live under /projects, deal PDFs under /deals. The
    // wrong prefix answers with the Next.js HTML shell, not a 404.
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_get_project_document", {
      projectId: "p-1",
      documentId: "doc-2",
    });

    expect(calls[0].path).toBe("/api/v1/projects/p-1/documents/doc-2");
    expect(calls[0].path).not.toContain("/deals/");
    expect(calls[0].options.method).toBeUndefined();
  });
});

describe("crm_add_task_dependency", () => {
  it("puts the successor in the path and the predecessor in the body", async () => {
    // The edge reads "predecessor must finish before successor can start".
    // Swapping the two silently inverts every arrow on the sprint timeline,
    // so the direction is pinned by a test rather than by a comment.
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_add_task_dependency", {
      predecessorTaskId: "t-vorher",
      successorTaskId: "t-danach",
    });

    expect(calls[0].path).toBe("/api/v1/tasks/t-danach/dependencies");
    expect(calls[0].options.method).toBe("POST");
    expect(calls[0].options.body).toEqual({ predecessorTaskId: "t-vorher" });
  });

  it("url-encodes both ids", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_add_task_dependency", {
      predecessorTaskId: "a/b",
      successorTaskId: "c/d",
    });

    expect(calls[0].path).toBe("/api/v1/tasks/c%2Fd/dependencies");
    expect(calls[0].options.body).toEqual({ predecessorTaskId: "a/b" });
  });
});

describe("crm_remove_task_dependency", () => {
  it("DELETEs the edge under the task it is listed on", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_remove_task_dependency", {
      taskId: "t-1",
      dependencyId: "dep-5",
    });

    expect(calls[0].path).toBe("/api/v1/tasks/t-1/dependencies/dep-5");
    expect(calls[0].options.method).toBe("DELETE");
  });
});

describe("crm_activate_sprint", () => {
  it("PATCHes the action verb and nothing else", async () => {
    // The route's PATCH is overloaded: anything that is not a known action
    // falls through to the plain edit branch, where an empty body would
    // blank name, goal and dates. The action must be the whole body.
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_activate_sprint", { sprintId: "s-3" });

    expect(calls[0].path).toBe("/api/v1/sprints/s-3");
    expect(calls[0].options.method).toBe("PATCH");
    expect(calls[0].options.body).toEqual({ action: "aktivieren" });
  });
});

describe("crm_close_sprint", () => {
  it("PATCHes the abschliessen action", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_close_sprint", { sprintId: "s-3" });

    expect(calls[0].options.body).toEqual({ action: "abschliessen" });
  });
});

describe("crm_update_sprint", () => {
  it("never sends an action key, and coerces capacityPoints", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_update_sprint", {
      sprintId: "s-3",
      name: "Sprint 4",
      capacityPoints: "18",
    });

    expect(calls[0].options.body).toEqual({
      name: "Sprint 4",
      capacityPoints: 18,
    });
    expect(calls[0].options.body).not.toHaveProperty("action");
  });
});

describe("crm_list_tasks", () => {
  it("coerces the new filters into query values the route can read", async () => {
    // Every one of these arrives as a string from at least one MCP client.
    // The route compares with === true and Number(), so an uncoerced
    // "false" is truthy and an uncoerced "7" is a string.
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_list_tasks", {
      showCompleted: "false",
      kind: "projekt",
      projectId: "p-1",
      phaseId: "ph-2",
      area: "auftrag",
      status: "in_arbeit",
      sprintId: "active",
      overdue: "true",
      dueWithinDays: "7",
      includeSubtasks: "true",
      limit: "100",
      offset: "0",
    });

    expect(calls[0].path).toBe("/api/v1/tasks");
    expect(calls[0].options.query).toEqual({
      showCompleted: false,
      kind: "projekt",
      projectId: "p-1",
      phaseId: "ph-2",
      area: "auftrag",
      status: "in_arbeit",
      sprintId: "active",
      overdue: true,
      dueWithinDays: 7,
      includeSubtasks: true,
      limit: 100,
      offset: 0,
    });
  });

  it("sends no filters at all when none were given", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_list_tasks", {});

    const query = calls[0].options.query as Record<string, unknown>;
    expect(query.kind).toBeUndefined();
    expect(query.overdue).toBeUndefined();
    expect(query.includeSubtasks).toBeUndefined();
  });
});

describe("crm_create_task", () => {
  it("forwards every project field of the new work model", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_create_task", {
      content: "Angebot Telematik einholen",
      description: "Drei Anbieter vergleichen",
      priority: "hoch",
      status: "in_arbeit",
      kind: "projekt",
      projectId: "p-1",
      phaseId: "ph-2",
      startDate: "2026-09-01",
      deadline: "2026-09-15",
      sprintId: "s-3",
      assigneeIds: ["u-1"],
      recordIds: ["r-1"],
    });

    expect(calls[0].path).toBe("/api/v1/tasks");
    expect(calls[0].options.method).toBe("POST");
    expect(calls[0].options.body).toEqual({
      content: "Angebot Telematik einholen",
      description: "Drei Anbieter vergleichen",
      priority: "hoch",
      status: "in_arbeit",
      kind: "projekt",
      projectId: "p-1",
      phaseId: "ph-2",
      startDate: "2026-09-01",
      deadline: "2026-09-15",
      sprintId: "s-3",
      assigneeIds: ["u-1"],
      recordIds: ["r-1"],
    });
  });
});

describe("crm_update_task", () => {
  it("runs isCompleted through bool() instead of forwarding the raw string", async () => {
    // The bug this test exists for: isCompleted was the only boolean in the
    // whole dispatch that skipped bool(). "true" reached the route as a
    // string, and "false" — which is truthy — completed the task.
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_update_task", {
      taskId: "t-1",
      isCompleted: "false",
    });

    expect(calls[0].path).toBe("/api/v1/tasks/t-1");
    expect(calls[0].options.method).toBe("PATCH");
    expect(calls[0].options.body).toEqual({ isCompleted: false });
  });

  it("passes every new field through to the PATCH body", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_update_task", {
      taskId: "t-1",
      content: "Neuer Titel",
      description: "Neuer Text",
      priority: "sehr_hoch",
      status: "erledigt",
      kind: "projekt",
      projectId: "p-1",
      phaseId: "ph-2",
      area: null,
      startDate: "2026-09-01",
      deadline: "2026-09-30",
      sprintId: "s-3",
      parentTaskId: null,
      assigneeIds: ["u-1", "u-2"],
      recordIds: [],
    });

    expect(calls[0].options.body).toEqual({
      content: "Neuer Titel",
      description: "Neuer Text",
      priority: "sehr_hoch",
      status: "erledigt",
      kind: "projekt",
      projectId: "p-1",
      phaseId: "ph-2",
      area: null,
      startDate: "2026-09-01",
      deadline: "2026-09-30",
      sprintId: "s-3",
      parentTaskId: null,
      assigneeIds: ["u-1", "u-2"],
      recordIds: [],
    });
  });

  it("omits fields the caller did not send", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_update_task", {
      taskId: "t-1",
      status: "in_arbeit",
    });

    expect(calls[0].options.body).toEqual({ status: "in_arbeit" });
  });
});

describe("crm_move_task", () => {
  it("always sends projectId and phaseId, even as null", async () => {
    // A move that omits projectId is not a move. Sending null explicitly is
    // what pulls the task out of its project and back to kind 'operativ'.
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_move_task", {
      taskId: "t-1",
      projectId: null,
      area: "buchhaltung",
    });

    expect(calls[0].path).toBe("/api/v1/tasks/t-1");
    expect(calls[0].options.method).toBe("PATCH");
    expect(calls[0].options.body).toEqual({
      projectId: null,
      phaseId: null,
      area: "buchhaltung",
    });
  });

  it("moves into a project and phase without touching area", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_move_task", {
      taskId: "t-1",
      projectId: "p-2",
      phaseId: "ph-9",
    });

    expect(calls[0].options.body).toEqual({
      projectId: "p-2",
      phaseId: "ph-9",
    });
  });
});

describe("crm_create_subtask", () => {
  it("posts to the parent's subtasks collection with the inherited fields left out", async () => {
    // kind/projectId/phaseId are inherited from the parent (invariant I4).
    // Sending them here would let an agent create a child in a different
    // project than its parent, which the service then has to undo.
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_create_subtask", {
      taskId: "t-1",
      content: "Angebote vergleichen",
      assigneeIds: ["u-1"],
    });

    expect(calls[0].path).toBe("/api/v1/tasks/t-1/subtasks");
    expect(calls[0].options.method).toBe("POST");
    expect(calls[0].options.body).toEqual({
      content: "Angebote vergleichen",
      assigneeIds: ["u-1"],
    });
  });
});

describe("crm_create_task_comment", () => {
  it("sends the comment text under the key the route reads", async () => {
    // The route reads body.body — the argument name is not cosmetic.
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_create_task_comment", {
      taskId: "t-1",
      body: "Termin steht, @Dario schaut drauf",
    });

    expect(calls[0].path).toBe("/api/v1/tasks/t-1/comments");
    expect(calls[0].options.method).toBe("POST");
    expect(calls[0].options.body).toEqual({
      body: "Termin steht, @Dario schaut drauf",
    });
  });
});

describe("crm_work_dashboard", () => {
  it("omits sprintId entirely when none was given", async () => {
    // An empty-string sprintId would be dropped by CrmClient anyway, but an
    // explicit "undefined" string would not — so the arg is passed through
    // the same cast every other optional query string uses.
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_work_dashboard", {});

    expect(calls[0].path).toBe("/api/v1/work/dashboard");
    expect((calls[0].options.query as Record<string, unknown>).sprintId).toBeUndefined();
  });

  it("scopes to one sprint when asked", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_work_dashboard", { sprintId: "s-3" });

    expect((calls[0].options.query as Record<string, unknown>).sprintId).toBe("s-3");
  });
});

describe("crm_sprint_timeline", () => {
  it("forwards both scopes and coerces maxBarsPerRow", async () => {
    // sprintId and projectId are different questions, not synonyms: one
    // scopes to a sprint across projects, the other to a project across
    // sprints. Both have to reach the route under their own key.
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_sprint_timeline", {
      sprintId: "s-3",
      projectId: "p-1",
      maxBarsPerRow: "12",
    });

    expect(calls[0].path).toBe("/api/v1/work/timeline");
    expect(calls[0].options.query).toEqual({
      sprintId: "s-3",
      projectId: "p-1",
      maxBarsPerRow: 12,
    });
  });

  it("sends no scope at all when none was given", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_sprint_timeline", {});

    const query = calls[0].options.query as Record<string, unknown>;
    expect(query.sprintId).toBeUndefined();
    expect(query.projectId).toBeUndefined();
    expect(query.maxBarsPerRow).toBeUndefined();
  });
});

describe("crm_generate_project_plan", () => {
  it("parses scope arrays that arrived as JSON strings", async () => {
    // The wizard's own client sends real arrays; MCP clients that build the
    // call from a text template send '["…"]'. Forwarding that verbatim made
    // the planner see a single scope item that is a JSON blob.
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_generate_project_plan", {
      name: "Standort Augsburg",
      category: "standorte",
      priority: "hoch",
      startDate: "2026-10-01",
      endDate: "2027-03-31",
      problemStatement: "Keine Praesenz im Westen",
      goalStatement: "Zweiter Standort betriebsbereit",
      scopeIn: '["Halle mieten","Team aufbauen"]',
      scopeOut: ["Franchise"],
    });

    expect(calls[0].path).toBe("/api/v1/projects/plan-generate");
    expect(calls[0].options.method).toBe("POST");
    expect(calls[0].options.body).toEqual({
      name: "Standort Augsburg",
      category: "standorte",
      priority: "hoch",
      startDate: "2026-10-01",
      endDate: "2027-03-31",
      problemStatement: "Keine Praesenz im Westen",
      goalStatement: "Zweiter Standort betriebsbereit",
      scopeIn: ["Halle mieten", "Team aufbauen"],
      scopeOut: ["Franchise"],
    });
  });

  it("leaves a scope string that is not JSON alone", async () => {
    const { client, calls } = fakeClient();

    await handleTool(client, "crm_generate_project_plan", {
      name: "Test",
      scopeIn: "Halle mieten",
    });

    expect(calls[0].options.body).toEqual({
      name: "Test",
      scopeIn: "Halle mieten",
    });
  });
});

describe("crm_upload_deal_document", () => {
  it("posts JSON base64 and leaves customer notification off", async () => {
    const { client, calls } = fakeClient();
    const contentBase64 = Buffer.from("%PDF-1.4").toString("base64");

    const result = await handleTool(client, "crm_upload_deal_document", {
      recordId: "deal-1",
      fileName: "RE-korrigiert.pdf",
      documentType: "invoice",
      contentBase64,
    });

    expect(result.isError).toBeUndefined();
    expect(calls).toEqual([
      {
        path: "/api/v1/deals/deal-1/documents",
        options: {
          method: "POST",
          body: {
            fileName: "RE-korrigiert.pdf",
            documentType: "invoice",
            mimeType: "application/pdf",
            contentBase64,
            notifyCustomer: false,
          },
        },
      },
    ]);
  });

  it("forwards notifyCustomer only when it is true", async () => {
    const { client, calls } = fakeClient();
    await handleTool(client, "crm_upload_deal_document", {
      recordId: "deal-1",
      fileName: "AB.pdf",
      documentType: "order_confirmation",
      mimeType: "application/pdf",
      contentBase64: Buffer.from("%PDF").toString("base64"),
      notifyCustomer: true,
    });
    expect(calls[0].options.body).toEqual(
      expect.objectContaining({ notifyCustomer: true, mimeType: "application/pdf" })
    );
  });

  it("forwards an explicit invoice due date and omits it otherwise", async () => {
    const dated = fakeClient();
    await handleTool(dated.client, "crm_upload_deal_document", {
      recordId: "deal-1",
      fileName: "RE-korrigiert.pdf",
      documentType: "invoice",
      contentBase64: Buffer.from("%PDF-1.4").toString("base64"),
      dueDate: "2026-12-01",
    });
    expect(dated.calls[0].options.body).toEqual(
      expect.objectContaining({ dueDate: "2026-12-01", documentType: "invoice" })
    );

    const plain = fakeClient();
    await handleTool(plain.client, "crm_upload_deal_document", {
      recordId: "deal-1",
      fileName: "RE-korrigiert.pdf",
      documentType: "invoice",
      contentBase64: Buffer.from("%PDF-1.4").toString("base64"),
    });
    expect(plain.calls[0].options.body).not.toHaveProperty("dueDate");
  });

  it("refuses a payload over the JSON cap before calling the API", async () => {
    const { client, calls } = fakeClient();
    const contentBase64 = "A".repeat(Math.ceil((MAX_JSON_INLINE_BYTES + 1) / 3) * 4);

    const result = await handleTool(client, "crm_upload_deal_document", {
      recordId: "deal-1",
      fileName: "zu-gross.pdf",
      documentType: "invoice",
      contentBase64,
    });

    expect(calls).toEqual([]);
    expect(result.isError).toBe(true);
    expect(textOf(result.content)).toContain(jsonDealDocumentTooLargeMessage());
  });
});

describe("crm_upload_deal_photo", () => {
  it("posts JSON base64 and does not notify the customer", async () => {
    const { client, calls } = fakeClient();
    const dataBase64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString("base64");

    const result = await handleTool(client, "crm_upload_deal_photo", {
      dealId: "deal-1",
      filename: "kueche.jpg",
      contentType: "image/jpeg",
      dataBase64,
    });

    expect(result.isError).toBeUndefined();
    expect(calls).toEqual([
      {
        path: "/api/v1/deals/deal-1/photos",
        options: {
          method: "POST",
          body: {
            filename: "kueche.jpg",
            contentType: "image/jpeg",
            dataBase64,
          },
        },
      },
    ]);
  });

  it("refuses a photo over the JSON cap before calling the API", async () => {
    const { client, calls } = fakeClient();
    const dataBase64 = "A".repeat(Math.ceil((MAX_JSON_INLINE_BYTES + 1) / 3) * 4);

    const result = await handleTool(client, "crm_upload_deal_photo", {
      dealId: "deal-1",
      filename: "zu-gross.jpg",
      contentType: "image/jpeg",
      dataBase64,
    });

    expect(calls).toEqual([]);
    expect(result.isError).toBe(true);
    expect(textOf(result.content)).toContain(jsonDealPhotoTooLargeMessage());
  });
});

describe("calculation MCP tools", () => {
  it("lists calculation versions and fetches one version", async () => {
    const listed = fakeClient();
    await handleTool(listed.client, "crm_get_calculation", { recordId: "d1" });
    expect(listed.calls[0].path).toBe("/api/v1/deals/d1/calculation/versions");
    expect(listed.calls[0].options.method ?? "GET").toBe("GET");

    const one = fakeClient();
    await handleTool(one.client, "crm_get_calculation", { recordId: "d1", version: 2 });
    expect(one.calls[0].path).toBe("/api/v1/deals/d1/calculation/versions/2");
    expect(one.calls[0].options.method ?? "GET").toBe("GET");
  });

  it("posts an override without an author field", async () => {
    const { client, calls } = fakeClient();
    await handleTool(client, "crm_override_calculation", {
      recordId: "d1",
      version: 3,
      art: "zeile",
      key: "personal.arbeit",
      wert: 120,
      grund: "gemessen",
      fotoRef: "foto-1",
      autor: "nicht-mitschicken",
    });
    expect(calls[0].path).toBe("/api/v1/deals/d1/calculation/versions/3/overrides");
    expect(calls[0].options.method).toBe("POST");
    expect(calls[0].options.body).toEqual({
      art: "zeile",
      key: "personal.arbeit",
      wert: 120,
      grund: "gemessen",
      fotoRef: "foto-1",
    });
    expect(calls[0].options.body).not.toHaveProperty("autor");
  });

  it("turns JSON-string wert and copy into objects", async () => {
    const o = fakeClient();
    await handleTool(o.client, "crm_override_calculation", {
      recordId: "d1", version: 1, art: "zeitposten", key: "klavier",
      wert: '{"bezeichnung":"Klavier","minuten":90}', grund: "Klavier im 3. OG",
    });
    expect((o.calls[0].options.body as { wert: unknown }).wert).toEqual({ bezeichnung: "Klavier", minuten: 90 });
    const k = fakeClient();
    await handleTool(k.client, "crm_render_kv_from_version", { recordId: "d1", version: 1, copy: '{"intro":"Hallo"}' });
    expect((k.calls[0].options.body as { copy: unknown }).copy).toEqual({ intro: "Hallo" });
  });

  it("Plan 16: proposes offer changes (only proposals) and reads the change state", async () => {
    const p = fakeClient();
    await handleTool(p.client, "crm_propose_offer_change", {
      recordId: "d1",
      aenderungen: '[{"art":"teil_hinzu","name":"Fahrrad"}]',
      zitat: "Das Fahrrad kommt noch mit",
    });
    expect(p.calls[0].path).toBe("/api/v1/deals/d1/angebot-aenderung/vorschlag");
    expect(p.calls[0].options.method).toBe("POST");
    expect(p.calls[0].options.body).toEqual({ aenderungen: [{ art: "teil_hinzu", name: "Fahrrad" }], zitat: "Das Fahrrad kommt noch mit" });
    const g = fakeClient();
    await handleTool(g.client, "crm_get_offer_change", { recordId: "d1" });
    expect(g.calls[0].path).toBe("/api/v1/deals/d1/angebot-aenderung");
  });

  it("locks a calculation version", async () => {
    const confirmed = fakeClient();
    await handleTool(confirmed.client, "crm_lock_calculation_version", {
      recordId: "d1",
      version: 2,
      bestaetigtSpanne: true,
    });
    expect(confirmed.calls[0].path).toBe("/api/v1/deals/d1/calculation/versions/2/lock");
    expect(confirmed.calls[0].options.method).toBe("POST");
    expect(confirmed.calls[0].options.body).toEqual({ bestaetigtSpanne: true });

    const plain = fakeClient();
    await handleTool(plain.client, "crm_lock_calculation_version", {
      recordId: "d1",
      version: 2,
    });
    expect(plain.calls[0].path).toBe("/api/v1/deals/d1/calculation/versions/2/lock");
    expect(plain.calls[0].options.method).toBe("POST");
    expect(plain.calls[0].options.body).toEqual({});
  });

  it("renders a KV from a calculation version", async () => {
    const { client, calls } = fakeClient();
    await handleTool(client, "crm_render_kv_from_version", {
      recordId: "d1",
      version: 4,
      copy: { intro: "Hallo", closing: "MfG", remarks: "Hinweis" },
    });
    expect(calls[0].path).toBe("/api/v1/deals/d1/calculation/versions/4/kv");
    expect(calls[0].options.method).toBe("POST");
    expect(calls[0].options.body).toEqual({
      copy: { intro: "Hallo", closing: "MfG", remarks: "Hinweis" },
    });
  });

  it("warns when a quotation is written without a calculation version", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client } = fakeClient({ id: "q1", fixedPrice: "100" });
    const res = await handleTool(client, "crm_update_deal_quotation", {
      recordId: "d1",
      fixedPrice: "100",
    });
    expect(textOf(res.content)).toContain("warning");
    expect(textBlock(res.content).warning).toBe(
      "crm_update_deal_quotation ist veraltet: Angebot ohne Kalkulationsversion geschrieben."
    );
    expect(textBlock(res.content).id).toBe("q1");
    expect(warn).toHaveBeenCalledWith("[mcp] crm_update_deal_quotation", { recordId: "d1" });
    warn.mockRestore();
  });
});

describe("PUT /quotation zählen und sperren (Plan 14)", () => {
  const STUFE = "QUOTATION_PUT_STUFE";
  let vorher: string | undefined;
  beforeEach(() => {
    vorher = process.env[STUFE];
    delete process.env[STUFE];
  });
  afterEach(() => {
    if (vorher === undefined) delete process.env[STUFE];
    else process.env[STUFE] = vorher;
  });

  it("sendet x-crm-mcp-tool bei crm_update_deal_quotation", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client, calls } = fakeClient({ id: "q1" });
    const res = await handleTool(client, "crm_update_deal_quotation", { recordId: "d1", notes: "x" });
    expect(res.isError).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0].path).toBe("/api/v1/deals/d1/quotation");
    expect(calls[0].options.method).toBe("PUT");
    expect(calls[0].options.headers).toEqual({ "x-crm-mcp-tool": "crm_update_deal_quotation" });
    warn.mockRestore();
  });

  it("sendet x-crm-mcp-tool bei crm_api, auch für andere Pfade", async () => {
    const { client, calls } = fakeClient();
    await handleTool(client, "crm_api", { path: "/api/v1/deals/d1/quotation", method: "put", body: { isVariable: false } });
    await handleTool(client, "crm_api", { path: "/api/v1/objects", method: "GET" });
    expect(calls[0].options).toMatchObject({ method: "PUT", headers: { "x-crm-mcp-tool": "crm_api" } });
    expect(calls[1].options.headers).toEqual({ "x-crm-mcp-tool": "crm_api" });
  });

  it("zählt in Stufe sperren über die Route und antwortet auf deren 410 mit Verweis", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { client, calls } = fakeClient();
    (client.request as unknown as ReturnType<typeof vi.fn>).mockImplementationOnce(async (path: string, options: Record<string, unknown>) => {
      calls.push({ path, options });
      throw new CrmApiError(410, "QUOTATION_PUT_GONE", "gone", { error: { code: "QUOTATION_PUT_GONE" } });
    });
    const res = await handleTool(client, "crm_update_deal_quotation", { recordId: "d1", fixedPrice: "100" });
    // Genau ein Aufruf mit Werkzeug-Header: die Route zählt ihn als mcp_werkzeug, abgelehnt.
    expect(calls).toHaveLength(1);
    expect(calls[0].options).toMatchObject({ method: "PUT", headers: { "x-crm-mcp-tool": "crm_update_deal_quotation" } });
    expect(res.isError).toBe(true);
    const antwort = textBlock(res.content);
    expect(antwort.error).toBe("QUOTATION_PUT_GONE");
    expect(antwort.message).toContain("crm_update_quotation_details");
    expect(antwort.ersatz).toContain("crm_update_quotation_details");
    expect(antwort.ersatz).toContain("crm_override_calculation");
    expect(warn).toHaveBeenCalledWith("[mcp] crm_update_deal_quotation gesperrt", { recordId: "d1" });
    warn.mockRestore();
  });

  it("reicht andere Fehler der Route unverändert durch", async () => {
    const { client } = fakeClient();
    (client.request as unknown as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new CrmApiError(404, "NOT_FOUND", "Deal nicht gefunden."));
    const res = await handleTool(client, "crm_update_deal_quotation", { recordId: "d1" });
    expect(res.isError).toBe(true);
    expect(textBlock(res.content)).toMatchObject({ status: 404, code: "NOT_FOUND" });
  });

  it("lässt crm_api in Stufe sperren durch; die Route entscheidet", async () => {
    process.env[STUFE] = "sperren";
    const { client, calls } = fakeClient();
    await handleTool(client, "crm_api", { path: "/api/v1/deals/d1/quotation", method: "PUT", body: {} });
    expect(calls).toHaveLength(1);
  });

  it("schreibt mit crm_update_quotation_details nur die genannten Detailfelder per PATCH", async () => {
    const { client, calls } = fakeClient({ id: "q1" });
    const res = await handleTool(client, "crm_update_quotation_details", {
      recordId: "d/1",
      validUntil: "2026-12-01",
      notes: null,
      serviceType: "clearance_move",
      showStandardInclusions: false,
    });
    expect(res.isError).toBeUndefined();
    expect(calls[0].path).toBe("/api/v1/deals/d%2F1/quotation/details");
    expect(calls[0].options.method).toBe("PATCH");
    expect(calls[0].options.body).toEqual({
      validUntil: "2026-12-01",
      notes: null,
      serviceType: "clearance_move",
      showStandardInclusions: false,
    });
  });

  it("sperrt crm_update_quotation_details für Nur-Lese-Schlüssel", async () => {
    const { client, calls } = fakeClient();
    (client.context as { readOnly?: boolean }).readOnly = true;
    const res = await handleTool(client, "crm_update_quotation_details", { recordId: "d1", notes: "x" });
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("crm_api gibt die Ablehnung „Lohn und Geld“ verständlich weiter (Sperre W2, Fixwelle C3)", () => {
  const BUCHEN =
    "Dieser API-Schlüssel darf in Lohn und Geld nicht buchen. Setze am Schlüssel den Haken „Lohn und Geld“ (Einstellungen › API-Schlüssel).";
  const LESEN =
    "Dieser API-Schlüssel darf Lohn und Geld nicht lesen. Setze am Schlüssel den Haken „Lohn und Geld“ (Einstellungen › API-Schlüssel).";
  function ablehnendClient(message: string, readOnly = false) {
    const { client } = fakeClient();
    (client.request as unknown as ReturnType<typeof vi.fn>).mockRejectedValue(
      new CrmApiError(403, "FORBIDDEN", message, { error: { code: "FORBIDDEN", message } })
    );
    (client.context as { readOnly?: boolean }).readOnly = readOnly;
    return client;
  }
  async function meldung(client: CrmClient, method: string, path: string) {
    const res = await handleTool(client, "crm_api", { path, method, body: method === "GET" ? undefined : { amount: 10 } });
    expect(res.isError).toBe(true);
    return String(textBlock(res.content).message);
  }

  it("voller Schlüssel bucht eine Ausgabe: Text plus Hinweis auf crm_ausgabe_buchen mit Vorschau", async () => {
    for (const [method, path] of [
      ["POST", "/api/v1/financial/bookings"],
      ["PATCH", "/api/v1/financial/bookings/b1"],
      ["POST", "/api/v1/deals/d1/expenses"],
      ["DELETE", "/api/v1/deals/d1/expenses/e1"],
    ]) {
      const text = await meldung(ablehnendClient(BUCHEN), method, path);
      expect(text, path).toContain(BUCHEN);
      expect(text, path).toContain("crm_ausgabe_buchen");
      expect(text, path).toContain("Vorschau");
    }
  });

  it("kein Hinweis beim Lesen, bei anderen Geld-Pfaden und für Nur-Lese-Schlüssel", async () => {
    expect(await meldung(ablehnendClient(LESEN), "GET", "/api/v1/private-transactions")).toBe(LESEN);
    expect(await meldung(ablehnendClient(BUCHEN), "POST", "/api/v1/private-transactions")).toBe(BUCHEN);
    // Nur-Lese-Schlüssel: crm_api lehnt schreibende Aufrufe schon vor dem Server ab, ohne Hinweis.
    for (const text of [BUCHEN, "Dieser API-Schlüssel darf Lohn und Geld nur lesen, nicht buchen."]) {
      const res = await handleTool(ablehnendClient(text, true), "crm_api", { path: "/api/v1/deals/d1/expenses", method: "POST", body: {} });
      expect(res.isError).toBe(true);
      expect(textOf(res.content)).not.toContain("crm_ausgabe_buchen");
    }
  });

  it("andere 403 bleiben, wie sie sind", async () => {
    expect(await meldung(ablehnendClient("Admin access required"), "PATCH", "/api/v1/workspace")).toBe("Admin access required");
  });
});

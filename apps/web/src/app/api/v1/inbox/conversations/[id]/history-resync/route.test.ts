import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const CONV = "11111111-1111-1111-1111-111111111111";
const KOTTKE = "82027c02-f0da-49db-923a-12a1d0f9a552";
const CEYLAN = "595a5e23-69c6-4f28-9254-307521ad1e74";

const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  conversationLimit: vi.fn(),
  messageLimit: vi.fn(),
}));

vi.mock("@/lib/api-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-utils")>();
  return { ...actual, getAuthContext: mocks.getAuthContext };
});

vi.mock("@/db", () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          innerJoin: () => ({
            where: () => ({ limit: mocks.conversationLimit }),
          }),
        }),
        where: () => ({
          orderBy: () => ({ limit: mocks.messageLimit }),
        }),
      }),
    }),
  },
}));

import { POST } from "./route";

const member = {
  userId: "usr_1",
  workspaceId: "ws",
  workspaceRole: "member" as const,
  permissions: {},
  authMethod: "cookie" as const,
};

function request() {
  return new NextRequest(`http://localhost/api/v1/inbox/conversations/${CONV}/history-resync`, {
    method: "POST",
  });
}

describe("POST /api/v1/inbox/conversations/:id/history-resync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.BAILEYS_BRIDGE_URL = "https://bridge.test";
    process.env.BAILEYS_BRIDGE_SECRET = "sek";
    mocks.getAuthContext.mockResolvedValue(member);
    mocks.conversationLimit.mockResolvedValue([
      {
        conversationId: CONV,
        accountId: KOTTKE,
        provider: "inhouse",
        waPhoneNumberId: null,
        channelType: "whatsapp",
        externalThreadId: "491511112233@s.whatsapp.net",
        phone: "+49 151 1112233",
        phoneRaw: null,
      },
    ]);
    mocks.messageLimit.mockResolvedValue([
      {
        externalMessageId: "OLD1",
        direction: "inbound",
        sentAt: new Date(1_700_000_000_000),
      },
    ]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not call the bridge for an excluded account", async () => {
    mocks.conversationLimit.mockResolvedValue([
      {
        conversationId: CONV,
        accountId: CEYLAN,
        provider: "inhouse",
        waPhoneNumberId: null,
        channelType: "whatsapp",
        externalThreadId: "4917000000000@s.whatsapp.net",
        phone: null,
        phoneRaw: null,
      },
    ]);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const res = await POST(request(), { params: Promise.resolve({ id: CONV }) });
    expect(res.status).toBe(403);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.messageLimit).not.toHaveBeenCalled();
  });

  it("asks the bridge for history and does not send a WhatsApp message", async () => {
    const calls: Array<{ url: string; body: string }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url: String(url), body: String(init?.body ?? "") });
        return new Response(
          JSON.stringify({
            ok: true,
            empty: true,
            reason: "whatsapp_returned_nothing",
            received: 0,
            inWindow: 0,
            posted: 0,
            duplicates: 0,
            mediaDownloaded: 0,
          }),
          { status: 200 },
        );
      }),
    );
    const res = await POST(request(), { params: Promise.resolve({ id: CONV }) });
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.empty).toBe(true);
    expect(json.reason).toBe("whatsapp_returned_nothing");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`https://bridge.test/accounts/${KOTTKE}/history-sync`);
    const body = JSON.parse(calls[0]!.body) as {
      peerJid: string;
      anchor: { id: string; fromMe: boolean };
      text?: string;
    };
    expect(body.peerJid).toBe("491511112233@s.whatsapp.net");
    expect(body.anchor.id).toBe("OLD1");
    expect(body.anchor.fromMe).toBe(false);
    expect(body.text).toBeUndefined();
    expect(calls[0]?.url.includes("/send")).toBe(false);
  });
});

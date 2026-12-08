import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  list: vi.fn(),
  one: vi.fn(),
  queue: vi.fn(),
}));

vi.mock("@/db", () => ({
  db: new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "then" || typeof prop === "symbol") return undefined;
        throw new Error(`@/db im Test (${String(prop)})`);
      },
    }
  ),
}));

vi.mock("@/lib/api-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-utils")>();
  return { ...actual, getAuthContext: mocks.getAuthContext };
});

vi.mock("@/services/agent/agent-draft-list", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/services/agent/agent-draft-list")>();
  return {
    ...actual,
    listWorkspaceAgentDrafts: (...args: unknown[]) => mocks.list(...args),
    loadConversationDraft: (...args: unknown[]) => mocks.one(...args),
    loadPendingReviewQueue: (...args: unknown[]) => mocks.queue(...args),
  };
});

import { GET } from "./route";

const CTX = {
  userId: "usr_dario",
  workspaceId: "ws_kottke",
  workspaceRole: "member" as const,
  permissions: {},
  authMethod: "cookie" as const,
};

const CONV = "22222222-2222-4222-8222-222222222222";

function get(query = "") {
  return GET(new NextRequest(`https://crm.test/api/v1/agent-drafts${query}`));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAuthContext.mockResolvedValue(CTX);
  mocks.list.mockResolvedValue({ drafts: [], nextCursor: null });
  mocks.one.mockResolvedValue(null);
  mocks.queue.mockResolvedValue({ drafts: [] });
});

describe("GET /api/v1/agent-drafts", () => {
  it("requires auth and does not read another workspace from the query", async () => {
    mocks.getAuthContext.mockResolvedValue(null);
    expect((await get()).status).toBe(401);
    expect(mocks.list).not.toHaveBeenCalled();

    mocks.getAuthContext.mockResolvedValue(CTX);
    const res = await get("?workspaceId=ws_other&source=nachfass-bot");
    expect(res.status).toBe(200);
    expect(mocks.list).toHaveBeenCalledWith(
      "ws_kottke",
      expect.objectContaining({ status: "pending", source: "nachfass-bot", limit: 50 })
    );
    expect(mocks.one).not.toHaveBeenCalled();
    expect(mocks.queue).not.toHaveBeenCalled();
  });

  it("lists with defaults when conversationId is omitted", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { drafts: [], nextCursor: null } });
    expect(mocks.list).toHaveBeenCalledWith("ws_kottke", { status: "pending", limit: 50 });
  });

  it("keeps the single-draft shape for a conversationId-only read", async () => {
    const draft = {
      id: "d1",
      messageClass: "followup",
      text: "Hallo",
      priceFlag: false,
      uncertain: false,
      createdAt: "2026-12-08T07:30:00.000Z",
    };
    mocks.one.mockResolvedValue(draft);
    const res = await get(`?conversationId=${CONV}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { draft } });
    expect(mocks.one).toHaveBeenCalledWith("ws_kottke", CONV);
    expect(mocks.list).not.toHaveBeenCalled();

    mocks.one.mockResolvedValue(null);
    const empty = await get(`?conversationId=${CONV}`);
    expect(await empty.json()).toEqual({ data: { draft: null } });
  });

  it("keeps the inbox review queue on scope=pending and skips the sweep for a read-only key", async () => {
    mocks.queue.mockResolvedValue({ drafts: [{ id: "q1" }] });
    const res = await get("?scope=pending");
    expect(await res.json()).toEqual({ data: { drafts: [{ id: "q1" }] } });
    expect(mocks.queue).toHaveBeenCalledWith("ws_kottke", { readOnly: false });
    expect(mocks.list).not.toHaveBeenCalled();

    mocks.getAuthContext.mockResolvedValue({
      ...CTX,
      authMethod: "api_key",
      apiKeyAccess: "read",
    });
    await get("?scope=pending");
    expect(mocks.queue).toHaveBeenLastCalledWith("ws_kottke", { readOnly: true });
  });

  it("filters the workspace list by conversation when view=list is set", async () => {
    await get(`?view=list&conversationId=${CONV}&operatingCompanyRecordId=33333333-3333-4333-8333-333333333333&limit=10`);
    expect(mocks.one).not.toHaveBeenCalled();
    expect(mocks.list).toHaveBeenCalledWith(
      "ws_kottke",
      expect.objectContaining({
        conversationId: CONV,
        operatingCompanyRecordId: "33333333-3333-4333-8333-333333333333",
        limit: 10,
        status: "pending",
      })
    );
  });

  it("rejects an oversized page before querying", async () => {
    const res = await get("?limit=201");
    expect(res.status).toBe(400);
    expect(mocks.list).not.toHaveBeenCalled();
  });
});

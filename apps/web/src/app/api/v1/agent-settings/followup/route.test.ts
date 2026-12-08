import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  setSalesFollowupEnabled: vi.fn(),
}));

vi.mock("@/lib/api-utils", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-utils")>();
  return { ...actual, getAuthContext: mocks.getAuthContext };
});

vi.mock("@/services/agent/agent-config", () => ({
  setSalesFollowupEnabled: (...args: unknown[]) => mocks.setSalesFollowupEnabled(...args),
}));

import { PATCH } from "./route";

const ADMIN = {
  userId: "usr_dario",
  workspaceId: "ws_kottke",
  workspaceRole: "admin" as const,
  permissions: {},
  authMethod: "api_key" as const,
  apiKeyId: "key_1",
};

function patch(body: unknown) {
  return PATCH(
    new NextRequest("https://crm.test/api/v1/agent-settings/followup", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getAuthContext.mockResolvedValue(ADMIN);
  mocks.setSalesFollowupEnabled.mockResolvedValue({ followupEnabled: false, previous: true });
});

describe("PATCH /api/v1/agent-settings/followup", () => {
  it("requires an admin", async () => {
    mocks.getAuthContext.mockResolvedValue(null);
    expect((await patch({ followupEnabled: false })).status).toBe(401);

    mocks.getAuthContext.mockResolvedValue({ ...ADMIN, workspaceRole: "member" });
    expect((await patch({ followupEnabled: false })).status).toBe(403);
    expect(mocks.setSalesFollowupEnabled).not.toHaveBeenCalled();
  });

  it("writes only followupEnabled for this workspace and records the actor", async () => {
    const res = await patch({ followupEnabled: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: { followupEnabled: false, previous: true },
    });
    expect(mocks.setSalesFollowupEnabled).toHaveBeenCalledTimes(1);
    expect(mocks.setSalesFollowupEnabled).toHaveBeenCalledWith({
      workspaceId: "ws_kottke",
      enabled: false,
      actorUserId: "usr_dario",
      authMethod: "api_key",
      apiKeyId: "key_1",
    });
  });

  it("rejects every other setting and does not write", async () => {
    for (const body of [
      { followupEnabled: false, dryRun: false },
      { followupEnabled: false, enabled: false },
      { followupEnabled: false, channels: ["whatsapp"] },
      { followupEnabled: false, firstContactEnabled: true },
      { followupEnabled: false, signature: "anders" },
      { dryRun: true },
      { followupEnabled: "false" },
      {},
    ]) {
      const res = await patch(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(mocks.setSalesFollowupEnabled).not.toHaveBeenCalled();
  });
});

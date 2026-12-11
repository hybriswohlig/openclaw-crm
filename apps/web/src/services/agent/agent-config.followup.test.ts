import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  getSetting: vi.fn(),
  setSetting: vi.fn(),
  insertValues: vi.fn(),
  emitEvent: vi.fn(),
}));

vi.mock("@/services/workspace-settings", () => ({
  getSetting: (...args: unknown[]) => mocks.getSetting(...args),
  setSetting: (...args: unknown[]) => mocks.setSetting(...args),
}));

vi.mock("@/db", () => ({
  db: {
    insert: () => ({
      values: (row: unknown) => {
        mocks.insertValues(row);
        return Promise.resolve();
      },
    }),
  },
}));

vi.mock("@/services/activity-events", () => ({
  emitEvent: (...args: unknown[]) => mocks.emitEvent(...args),
}));

import { SALES_FOLLOWUP_SETTING_KEY, setSalesFollowupEnabled } from "./agent-config";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSetting.mockResolvedValue("true");
  mocks.setSetting.mockResolvedValue(undefined);
  mocks.emitEvent.mockResolvedValue(undefined);
});

describe("setSalesFollowupEnabled", () => {
  it("writes only the follow-up key and records who changed it", async () => {
    const result = await setSalesFollowupEnabled({
      workspaceId: "ws_kottke",
      enabled: false,
      actorUserId: "usr_dario",
      authMethod: "api_key",
      apiKeyId: "key_1",
    });

    expect(result).toEqual({ followupEnabled: false, previous: true });
    expect(mocks.getSetting).toHaveBeenCalledWith("ws_kottke", SALES_FOLLOWUP_SETTING_KEY);
    expect(mocks.setSetting).toHaveBeenCalledTimes(1);
    expect(mocks.setSetting).toHaveBeenCalledWith("ws_kottke", SALES_FOLLOWUP_SETTING_KEY, "false");
    expect(SALES_FOLLOWUP_SETTING_KEY).toBe("sales_followup_enabled");

    expect(mocks.insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws_kottke",
        engine: "followup",
        eventType: "followup_enabled_changed",
        payload: expect.objectContaining({
          followupEnabled: false,
          previous: true,
          actorUserId: "usr_dario",
          authMethod: "api_key",
          apiKeyId: "key_1",
          key: "sales_followup_enabled",
        }),
      })
    );
    expect(mocks.emitEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceId: "ws_kottke",
        eventType: "agent.followup_enabled",
        actorId: "usr_dario",
        recordId: null,
        payload: { followupEnabled: false, previous: true },
      })
    );
  });
});

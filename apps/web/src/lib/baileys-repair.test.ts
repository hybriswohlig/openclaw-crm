import { describe, expect, it } from "vitest";
import {
  BAILEYS_REPAIR_LIST,
  BAILEYS_STUCK_CONNECTING_MS,
  KANAL_ACCOUNTS_ANCHOR,
  baileysAuthStateKey,
  baileysRepairHref,
  baileysRepairMode,
  handleBaileysRepairClick,
  isInhouseBaileysDown,
  pairingDialogView,
  repairTargetFromHref,
} from "./baileys-repair";

const down = {
  id: "82027c02-f0da-49db-923a-12a1d0f9a552",
  channelType: "whatsapp",
  baileysBridgeProvider: "inhouse" as const,
  isActive: false,
  baileysPairingStatus: "logged_out",
};

describe("baileys re-pair decisions", () => {
  it("keys auth state by the one account id", () => {
    expect(baileysAuthStateKey(down.id)).toBe(`baileys.auth_state.${down.id}`);
    expect(baileysAuthStateKey("595a5e23-aaaa")).not.toContain(down.id);
  });

  it("treats a logged-out inactive in-house row as needing a fresh QR", () => {
    expect(isInhouseBaileysDown(down)).toBe(true);
    expect(baileysRepairMode(down)).toBe("repair");
    expect(baileysRepairMode({ ...down, baileysPairingStatus: "idle", isActive: true })).toBe("repair");
    expect(baileysRepairMode({ ...down, baileysPairingStatus: "error", isActive: true })).toBe("repair");
    expect(baileysRepairMode({ ...down, baileysPairingStatus: null, isActive: false })).toBe("repair");
  });

  it("does not reset a live session or an in-progress scan", () => {
    expect(
      baileysRepairMode({ ...down, isActive: true, baileysPairingStatus: "connected" }),
    ).toBeNull();
    expect(
      baileysRepairMode({ ...down, isActive: true, baileysPairingStatus: "awaiting_qr" }),
    ).toBe("resume");
    expect(
      baileysRepairMode({ ...down, isActive: false, baileysPairingStatus: "connected" }),
    ).toBe("resume");
  });

  it("keeps a fresh connecting attempt, and repairs one that has no QR past the timeout", () => {
    const now = new Date("2026-06-01T12:00:20.000Z");
    const connecting = {
      ...down,
      isActive: true,
      baileysPairingStatus: "connecting" as const,
      baileysQrPayload: null as string | null,
      baileysLastSeenAt: "2026-06-01T12:00:00.000Z",
    };
    expect(baileysRepairMode({ ...connecting, baileysLastSeenAt: "2026-06-01T12:00:05.000Z" }, now)).toBe(
      "resume",
    );
    expect(baileysRepairMode(connecting, now)).toBe("repair");
    expect(
      baileysRepairMode(
        { ...connecting, baileysQrPayload: "qr-still-on-screen", baileysLastSeenAt: "2026-06-01T11:00:00.000Z" },
        now,
      ),
    ).toBe("resume");
  });

  it("does not guess a wipe when the QR column was not loaded", () => {
    const now = new Date("2026-06-01T12:00:20.000Z");
    expect(
      baileysRepairMode(
        {
          ...down,
          isActive: true,
          baileysPairingStatus: "connecting",
          baileysLastSeenAt: "2026-06-01T10:00:00.000Z",
        },
        now,
      ),
    ).toBe("resume");
  });

  it("never repairs a connected account, even when the last seen time is old and there is no QR", () => {
    const now = new Date("2026-06-01T12:00:20.000Z");
    const connected = {
      ...down,
      isActive: true,
      baileysPairingStatus: "connected" as const,
      baileysQrPayload: null,
      baileysLastSeenAt: "2026-06-01T10:00:00.000Z",
    };
    expect(baileysRepairMode(connected, now)).toBeNull();
    expect(
      baileysRepairMode({ ...connected, isActive: false }, now),
    ).toBe("resume");
  });

  it("ignores Cloud API rows and other providers", () => {
    expect(
      baileysRepairMode({ ...down, baileysBridgeProvider: "openclaw" }),
    ).toBeNull();
    expect(
      isInhouseBaileysDown({ ...down, channelType: "email", baileysBridgeProvider: null, baileysPairingStatus: null }),
    ).toBe(false);
  });

  it("points one disconnected account at its re-pair dialog", () => {
    const href = baileysRepairHref([down]);
    expect(href).toBe(`/integrations?baileysRepair=${down.id}`);
    expect(repairTargetFromHref(href)).toBe(down.id);
  });

  it("points several disconnected accounts at the channel list", () => {
    const href = baileysRepairHref([down, { id: "other-account" }]);
    expect(href).toBe(
      `/integrations?baileysRepair=${BAILEYS_REPAIR_LIST}#${KANAL_ACCOUNTS_ANCHOR}`,
    );
    expect(repairTargetFromHref(href)).toBe("list");
  });

  it("shows Neu verbinden for a dialog stuck connecting without a QR, and never for connected", () => {
    const accountId = down.id;
    const otherId = "595a5e23-0000-0000-0000-000000000000";
    const base = {
      accountId,
      starting: false,
      repairing: false,
      startError: null,
      qrPayload: null,
      pairingCode: null,
      terminal: false,
    };
    const fresh = pairingDialogView({
      ...base,
      status: "connecting",
      elapsedMs: BAILEYS_STUCK_CONNECTING_MS - 1,
    });
    expect(fresh.kind).toBe("pending");
    if (fresh.kind === "pending") expect(fresh.stuck).toBeNull();

    const hung = pairingDialogView({
      ...base,
      status: "connecting",
      elapsedMs: BAILEYS_STUCK_CONNECTING_MS,
    });
    expect(hung.kind).toBe("pending");
    if (hung.kind !== "pending" || !hung.stuck) {
      throw new Error("expected the stuck-session hint");
    }
    expect(hung.stuck.title).toBe("Alte Sitzung hängt");
    expect(hung.stuck.button).toBe("Neu verbinden");
    expect(hung.stuck.repair).toEqual({
      url: "/api/v1/integrations/baileys/repair",
      method: "POST",
      body: { accountId },
    });
    expect(JSON.stringify(hung.stuck.repair.body)).not.toContain(otherId);
    expect(Object.keys(hung.stuck.repair.body)).toEqual(["accountId"]);

    const connected = pairingDialogView({
      ...base,
      status: "connected",
      elapsedMs: BAILEYS_STUCK_CONNECTING_MS * 3,
    });
    expect(connected).toEqual({ kind: "connected", offerRepair: false });

    const withQr = pairingDialogView({
      ...base,
      status: "connecting",
      qrPayload: "live-qr",
      elapsedMs: BAILEYS_STUCK_CONNECTING_MS * 2,
    });
    expect(withQr.kind).toBe("pending");
    if (withQr.kind === "pending") expect(withQr.stuck).toBeNull();
  });

  it("handles the banner click on /integrations instead of no-op navigation", () => {
    const href = baileysRepairHref([down]);
    expect(
      handleBaileysRepairClick({ pathname: "/integrations", href, modified: false }),
    ).toEqual({ preventDefault: true, target: down.id });
    expect(
      handleBaileysRepairClick({ pathname: "/inbox", href, modified: false }),
    ).toEqual({ preventDefault: false, target: null });
    expect(
      handleBaileysRepairClick({ pathname: "/integrations", href, modified: true }),
    ).toEqual({ preventDefault: false, target: null });
  });
});

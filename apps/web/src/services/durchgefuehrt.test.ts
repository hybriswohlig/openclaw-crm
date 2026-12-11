import { beforeEach, describe, expect, it, vi } from "vitest";

/** Hook „Durchgeführt“: Lohnlauf vor dem Start der Lohnabrechnung bricht den Stufenwechsel nie und wird nicht geloggt. */
const m = vi.hoisted(() => ({ lauf: vi.fn(), getRecord: vi.fn(), updateRecord: vi.fn(), nachZahlung: vi.fn() }));
vi.mock("@/db", () => {
  const kette = { from: () => kette, where: () => kette, limit: async () => [{ stageCategory: "done_unpaid" }] };
  return { db: { select: () => kette } };
});
vi.mock("./records", () => ({ getRecord: m.getRecord, updateRecord: m.updateRecord }));
vi.mock("./nach-zahlung", () => ({ nachZahlung: m.nachZahlung }));
vi.mock("./lohn", () => ({ lohnFuerAuftragBuchen: m.lauf }));

const { markiereDurchgefuehrt } = await import("./durchgefuehrt");
const { LohnNichtEingerichtet } = await import("@/lib/geldorte");
const eingabe = { workspaceId: "w1", objectId: "o1", objectSlug: "deals", recordId: "d1", toStatusId: "s1", updatedBy: "u1" };

describe("markiereDurchgefuehrt: Lohnlauf", () => {
  beforeEach(() => {
    m.lauf.mockReset();
    m.getRecord.mockReset().mockResolvedValue({ values: { move_completed_at: "2026-12-01T10:00:00Z" } });
    m.updateRecord.mockReset();
    m.nachZahlung.mockReset().mockResolvedValue({});
  });

  it("vor dem Start: Lauf wirft LohnNichtEingerichtet, Hook endet still", async () => {
    const fehler = vi.spyOn(console, "error").mockImplementation(() => {});
    m.lauf.mockRejectedValueOnce(new LohnNichtEingerichtet());
    await expect(markiereDurchgefuehrt(eingabe)).resolves.toBeUndefined();
    expect(m.lauf).toHaveBeenCalledWith("w1", "d1", "u1");
    expect(fehler).not.toHaveBeenCalled();
    fehler.mockRestore();
  });

  it("Altauftrag: Lauf wirft LohnAltauftrag, Hook endet still", async () => {
    const { LohnAltauftrag } = await import("@/lib/lohn");
    const fehler = vi.spyOn(console, "error").mockImplementation(() => {});
    m.lauf.mockRejectedValueOnce(new LohnAltauftrag());
    await expect(markiereDurchgefuehrt(eingabe)).resolves.toBeUndefined();
    expect(fehler).not.toHaveBeenCalled();
    fehler.mockRestore();
  });

  it("anderer Fehler: geloggt, Stufenwechsel bricht trotzdem nicht", async () => {
    const fehler = vi.spyOn(console, "error").mockImplementation(() => {});
    m.lauf.mockRejectedValueOnce(new Error("kaputt"));
    await expect(markiereDurchgefuehrt(eingabe)).resolves.toBeUndefined();
    expect(fehler).toHaveBeenCalledWith("[durchgefuehrt] Lohn fehlgeschlagen:", expect.any(Error));
    fehler.mockRestore();
  });
});

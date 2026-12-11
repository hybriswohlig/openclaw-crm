import { describe, expect, it, vi } from "vitest";

vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/services/einsatz", () => ({ teamLohnLesen: vi.fn() }));

const { stornierteAus } = await import("./team");

describe("stornierteAus", () => {
  it("nur wer eine stornierte und keine aktive Lohnzeile hat", () => {
    const s = stornierteAus([
      { employeeId: "a", storniertVonId: "g1" },
      { employeeId: "b", storniertVonId: "g2" },
      { employeeId: "b", storniertVonId: null },
      { employeeId: "c", storniertVonId: null },
    ]);
    expect([...s]).toEqual(["a"]);
  });

  it("ohne Zeilen leer", () => {
    expect(stornierteAus([]).size).toBe(0);
  });
});

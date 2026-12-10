import { describe, expect, it, vi } from "vitest";

vi.mock("@/db", () => ({ db: {} }));

import { anhangHerkunft } from "./inbox";

describe("anhangHerkunft", () => {
  it("eingehend und Portal-Upload sind vom Kunden", () => {
    expect(anhangHerkunft("inbound", "wamid.1")).toBe("kunde");
    expect(anhangHerkunft("inbound", null)).toBe("kunde");
    expect(anhangHerkunft("outbound", "portal-upload:abc")).toBe("kunde");
  });
  it("ausgehend ist von uns, etwa ein zurückgeschicktes markiertes Bild", () => {
    expect(anhangHerkunft("outbound", "wamid.2")).toBe("wir");
    expect(anhangHerkunft("outbound", null)).toBe("wir");
  });
  it("interner Träger ist intern, egal in welcher Richtung", () => {
    expect(anhangHerkunft("inbound", "internal-photo:x")).toBe("intern");
  });
});

import { describe, expect, it } from "vitest";
import { bestandCents, zahlwegText } from "./geldorte";

const ort = { id: "k", startbestandCents: 10000, startDatum: "2026-12-01" };

describe("bestandCents", () => {
  it("Start plus Zugänge minus Abgänge ab Startdatum", () => {
    expect(bestandCents(ort, [
      { datum: "2026-12-01", betragCents: 5000, vonGeldortId: null, nachGeldortId: "k" },
      { datum: "2026-12-02", betragCents: 2000, vonGeldortId: "k", nachGeldortId: "b" },
      { datum: "2026-11-30", betragCents: 9999, vonGeldortId: null, nachGeldortId: "k" },
      { datum: "2026-12-03", betragCents: 700, vonGeldortId: "b", nachGeldortId: "x" },
    ])).toBe(13000);
  });
  it("kann negativ werden (Inhaber)", () => {
    expect(bestandCents({ ...ort, startbestandCents: 0 }, [{ datum: "2026-12-05", betragCents: 4500, vonGeldortId: "k", nachGeldortId: null }])).toBe(-4500);
  });
});

it("zahlwegText", () => {
  expect(zahlwegText("bank")).toBe("Überweisung");
  expect(zahlwegText("bar")).toBe("bar");
  expect(zahlwegText("person")).toBe("bar");
});

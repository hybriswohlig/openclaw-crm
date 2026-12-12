import { describe, expect, it } from "vitest";
import { KONTO_ART_TEXT, stundenZuMinuten } from "./konto-buchen-logik";

describe("stundenZuMinuten", () => {
  it("Komma, Punkt, Doppelpunkt und ganze Stunden", () => {
    expect(stundenZuMinuten("7,5")).toBe(450);
    expect(stundenZuMinuten("7.25")).toBe(435);
    expect(stundenZuMinuten("7:30")).toBe(450);
    expect(stundenZuMinuten(" 8 ")).toBe(480);
  });
  it("ungültig, 0 oder über 24 Stunden: null", () => {
    for (const x of ["", "abc", "0", "0:00", "25", "24:30", "7:75", "-3", "1,234"]) expect(stundenZuMinuten(x)).toBeNull();
    expect(stundenZuMinuten("24")).toBe(1440);
  });
});

describe("Texte", () => {
  it("deutsch, ohne Gedankenstrich", () => {
    for (const t of Object.values(KONTO_ART_TEXT)) for (const x of Object.values(t)) expect(x).not.toMatch(/[—–]/);
  });
});

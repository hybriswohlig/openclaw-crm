import { describe, expect, it } from "vitest";
import { euroFeldCent, euroFeldText } from "./geld-feld";

describe("euroFeldText", () => {
  it("ohne Tausenderpunkt", () => {
    expect(euroFeldText(150050)).toBe("1500,5");
    expect(euroFeldText(100000)).toBe("1000");
    expect(euroFeldText(1250)).toBe("12,5");
    expect(euroFeldText(2000)).toBe("20");
  });
});

describe("euroFeldCent", () => {
  it("deutsche Eingaben", () => {
    expect(euroFeldCent("1.500,50")).toBe(150050);
    expect(euroFeldCent("1500,5")).toBe(150050);
    expect(euroFeldCent("1.000")).toBe(100000);
    expect(euroFeldCent("1000")).toBe(100000);
    expect(euroFeldCent("12,5")).toBe(1250);
    expect(euroFeldCent("20")).toBe(2000);
    expect(euroFeldCent("0,5")).toBe(50);
    expect(euroFeldCent(" 1.500,50 € ")).toBe(150050);
    expect(euroFeldCent("20€")).toBe(2000);
  });

  it("Punkt mit ein oder zwei Stellen ohne Komma ist Dezimalpunkt", () => {
    expect(euroFeldCent("12.5")).toBe(1250);
    expect(euroFeldCent("12.50")).toBe(1250);
  });

  it("alles andere ist NaN", () => {
    for (const t of ["", "  ", "abc", "12,5,3", "1.5.0", "-5", "12,345", "1.00.000", "€", "1,000.50"]) {
      expect(euroFeldCent(t), t).toBeNaN();
    }
  });

  it("Rundlauf: parse(format(c)) === c", () => {
    for (const c of [100, 150, 1250, 2000, 99999, 100000, 150050, 200000]) {
      expect(euroFeldCent(euroFeldText(c)), String(c)).toBe(c);
    }
  });
});

import { describe, expect, it } from "vitest";
import { istMensch } from "./ist-mensch";

describe("istMensch", () => {
  it("Cookie-Sitzung ohne ueberMcp ist ein Mensch", () => {
    expect(istMensch({ authMethod: "cookie" })).toBe(true);
    expect(istMensch({ authMethod: "cookie", ueberMcp: false })).toBe(true);
  });

  it("Cookie-Sitzung über MCP ist kein Mensch", () => {
    expect(istMensch({ authMethod: "cookie", ueberMcp: true })).toBe(false);
  });

  it("API-Schlüssel ist nie ein Mensch, mit und ohne ueberMcp", () => {
    expect(istMensch({ authMethod: "api_key" })).toBe(false);
    expect(istMensch({ authMethod: "api_key", ueberMcp: true })).toBe(false);
  });

  it("ohne Anmeldeart kein Mensch (getAuthContext setzt sie immer)", () => {
    expect(istMensch({})).toBe(false);
  });
});

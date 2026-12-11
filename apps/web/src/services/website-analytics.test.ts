import { describe, expect, it, vi } from "vitest";
import { extractVisitorRef, sitesForCompanyName } from "./website-analytics";

describe("extractVisitorRef", () => {
  it("findet die Anfrage-Nr. am Ende einer WhatsApp-Nachricht", () => {
    expect(extractVisitorRef("Hallo, Umzug in Calw geplant.\n\nAnfrage-Nr. 4FKV6E")).toBe("4FKV6E");
  });

  it("akzeptiert die ältere 5-stellige Nummer und Kleinschreibung", () => {
    expect(extractVisitorRef("anfrage-nr. qx7y5")).toBe("QX7Y5");
  });

  it("ignoriert Texte ohne Nummer und Zeichen außerhalb des Alphabets", () => {
    expect(extractVisitorRef("Hallo, was kostet ein Keller?")).toBeNull();
    expect(extractVisitorRef("Anfrage-Nr. 0OIL1")).toBeNull();
  });
});

describe("sitesForCompanyName", () => {
  it("ordnet die Betriebe den Websites zu", () => {
    expect(sitesForCompanyName("Kottke-Umzüge")).toEqual(["kottke"]);
    expect(sitesForCompanyName("Rümpel Türken")).toEqual(["ruempeltuerken"]);
    expect(sitesForCompanyName("Ruempel Tuerken")).toEqual(["ruempeltuerken"]);
    // Gleiche WhatsApp-Nummer: Ceylan-Leads können von ruempeltuerken.de kommen.
    expect(sitesForCompanyName("Ceylan Operations")).toEqual(["ceylan", "ruempeltuerken"]);
    expect(sitesForCompanyName("Unbekannt GmbH")).toBeNull();
    expect(sitesForCompanyName(null)).toBeNull();
  });
});

describe("hogql", () => {
  it("reicht ein AbortSignal an fetch weiter", async () => {
    const { hogql } = await import("./website-analytics");
    const alt = process.env.POSTHOG_PERSONAL_API_KEY;
    process.env.POSTHOG_PERSONAL_API_KEY = "test-schluessel";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify({ results: [[1]] }), { status: 200 }));
    try {
      const ctrl = new AbortController();
      await expect(hogql("SELECT 1", {}, { signal: ctrl.signal })).resolves.toEqual([[1]]);
      expect(fetchSpy.mock.calls[0][1]?.signal).toBe(ctrl.signal);
      await hogql("SELECT 1");
      expect(fetchSpy.mock.calls[1][1]?.signal).toBeUndefined();
    } finally {
      fetchSpy.mockRestore();
      if (alt === undefined) delete process.env.POSTHOG_PERSONAL_API_KEY;
      else process.env.POSTHOG_PERSONAL_API_KEY = alt;
    }
  });
});

import { describe, expect, it } from "vitest";
import { KOTTKE_RESTBETRAG_EINSATZ, KOTTKE_RESTBETRAG_UMZUG } from "@openclaw-crm/document-templates/src/restbetrag";
import { portalRestbetragSatz } from "./kottke-restbetrag";

describe("portalRestbetragSatz", () => {
  const echtzeit = (satz: string) => satz.replace("(bar oder Überweisung)", "(bar oder Echtzeitüberweisung)");

  it("Kottke Umzug: am Umzugstag, bar oder Echtzeitüberweisung (AGB § 4 Abs. 4)", () => {
    expect(portalRestbetragSatz("kottke", "move")).toBe(echtzeit(KOTTKE_RESTBETRAG_UMZUG));
    expect(portalRestbetragSatz("kottke", null)).toBe(echtzeit(KOTTKE_RESTBETRAG_UMZUG));
  });

  it("Kottke Küche und Entrümpelung: Einsatztag, ohne das Wort Umzug", () => {
    expect(portalRestbetragSatz("kottke", "kitchen_installation")).toBe(echtzeit(KOTTKE_RESTBETRAG_EINSATZ));
    expect(portalRestbetragSatz("kottke", "clearance")).toBe(echtzeit(KOTTKE_RESTBETRAG_EINSATZ));
    expect(KOTTKE_RESTBETRAG_EINSATZ).not.toContain("Umzug");
  });

  it("Ceylan behält bar oder Überweisung", () => {
    expect(portalRestbetragSatz("ceylan", "move")).toBe(KOTTKE_RESTBETRAG_UMZUG);
    expect(portalRestbetragSatz("ceylan", "kitchen_installation")).toBe(KOTTKE_RESTBETRAG_EINSATZ);
  });
});

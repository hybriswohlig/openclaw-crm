import { describe, expect, it } from "vitest";
import { buildGirocodePayload, buildPayPalUrl } from "@openclaw-crm/customer-portal-core";
import { anzahlungReferenz, rechnungReferenz } from "./zahlungsreferenz";

describe("Verwendungszweck", () => {
  it("die Anzahlung ist nur die Nummer, der Rest bleibt Rechnung", () => {
    expect(anzahlungReferenz("K-1042")).toBe("K-1042");
    expect(anzahlungReferenz("K-1042")).not.toMatch(/Anzahlung/i);
    expect(rechnungReferenz("K-1042")).toBe("Rechnung K-1042");
  });

  it("Girocode und PayPal-Notiz übernehmen dieselbe Nummer", () => {
    const zweck = anzahlungReferenz("K-1042");
    const giro = buildGirocodePayload({
      beneficiaryName: "Kottke",
      iban: "DE81100180000379594802",
      amountCents: 50000,
      remittance: zweck,
    });
    expect(giro.split("\n").at(-1)).toBe("K-1042");
    expect(giro).not.toMatch(/Anzahlung/i);

    const url = buildPayPalUrl({
      handleOrEmail: "zahlung@example.de",
      amountCents: 50000,
      reference: zweck,
    });
    expect(url).toContain("item_name=K-1042");
    expect(url).not.toMatch(/Anzahlung/i);
  });
});

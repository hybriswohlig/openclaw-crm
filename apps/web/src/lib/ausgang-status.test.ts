import { describe, expect, it } from "vitest";
import { EMAIL_GESENDET_TEXT, hakenAus } from "./ausgang-status";

describe("hakenAus", () => {
  it("zeigt ausgehende E-Mail als Mail-Symbol statt als Haken", () => {
    for (const status of ["sent", "delivered", "read"]) {
      expect(hakenAus(status, "email")).toEqual({
        text: EMAIL_GESENDET_TEXT,
        titel: "E-Mail gesendet",
        mail: true,
      });
    }
  });

  it("lässt eine fehlgeschlagene E-Mail bei der Fehleranzeige", () => {
    expect(hakenAus("failed", "email")).toEqual({
      text: "nicht zugestellt",
      titel: "nicht zugestellt",
      mail: false,
    });
  });

  it("lässt WhatsApp und andere Kanäle bei den Haken", () => {
    expect(hakenAus("pending", "whatsapp")).toEqual({ text: "…", titel: "wird gesendet", mail: false });
    expect(hakenAus("sent", "whatsapp")).toEqual({ text: "✓", titel: "gesendet", mail: false });
    expect(hakenAus("delivered", "whatsapp")).toEqual({ text: "✓✓", titel: "zugestellt", mail: false });
    expect(hakenAus("read", "sms")).toEqual({ text: "✓✓", titel: "gelesen", mail: false });
    expect(hakenAus("failed", "whatsapp")).toEqual({
      text: "nicht zugestellt",
      titel: "nicht zugestellt",
      mail: false,
    });
    expect(hakenAus("received", "email")).toBeNull();
    expect(hakenAus("pending", "email")).toEqual({ text: "…", titel: "wird gesendet", mail: false });
  });
});

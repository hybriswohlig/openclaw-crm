import { describe, expect, it } from "vitest";
import { kuerzel, notizQuelle, verfasserName, verlaufAus, verlaufZeile } from "./updates";

const ev = (eventType: string, payload: unknown = {}, createdAt = "2026-12-10T09:00:00.000Z") => ({ id: `e-${eventType}`, eventType, payload, createdAt });

describe("notizQuelle", () => {
  it("nimmt bot und system, wie gespeichert", () => {
    expect(notizQuelle("bot", "u1")).toBe("bot");
    expect(notizQuelle("system", null)).toBe("system");
  });
  it("alte Zeilen: mit Verfasser Mensch, ohne System", () => {
    expect(notizQuelle("mensch", "u1")).toBe("mensch");
    expect(notizQuelle("mensch", null)).toBe("system");
    expect(notizQuelle(undefined, null)).toBe("system");
  });
});

describe("verfasserName und kuerzel", () => {
  it("gespeicherter Name zuerst, sonst nach Quelle", () => {
    expect(verfasserName({ source: "bot", authorName: "Grok Bot" })).toBe("Grok Bot");
    expect(verfasserName({ source: "bot", authorName: null })).toBe("Bot");
    expect(verfasserName({ source: "system", authorName: " " })).toBe("System");
    expect(verfasserName({ source: "mensch", authorName: null })).toBe("Team");
  });
  it("zwei Buchstaben", () => {
    expect(kuerzel("Grok Bot")).toBe("GB");
    expect(kuerzel("Dario")).toBe("DA");
    expect(kuerzel("  ")).toBe("?");
  });
});

describe("verlaufZeile", () => {
  it("Stufenwechsel mit Titel der Stufe", () => {
    expect(verlaufZeile(ev("deal.stage_changed", { toStatusId: "s1", toLabel: "Angebot", reason: "Nachfass Tag 10" }))).toMatchObject({
      art: "stufe",
      titel: "Stufe auf „Angebot“ gesetzt",
      zusatz: "Nachfass Tag 10",
    });
    expect(verlaufZeile(ev("deal.stage_changed", { toStatusId: "s1" }))?.titel).toBe("Stufe geändert");
  });
  it("Nachrichten mit Kanal", () => {
    expect(verlaufZeile(ev("message.sent", { channelType: "whatsapp" }))).toMatchObject({ art: "nachricht", zusatz: "über WhatsApp" });
    expect(verlaufZeile(ev("message.received", { channelType: "email", subject: "Umzug" }))?.zusatz).toBe("über E-Mail · Umzug");
  });
  it("stille, technische und unbekannte Ereignisse fallen weg", () => {
    expect(verlaufZeile(ev("ai.insights_extracted", { silent: true }))).toBeNull();
    expect(verlaufZeile(ev("agent.action", { action: "no_op" }))).toBeNull();
    expect(verlaufZeile(ev("fotos_versuch"))).toBeNull();
    expect(verlaufZeile(ev("irgendwas.neues"))).toBeNull();
  });
  it("feste Texte für Zahlungen", () => {
    expect(verlaufZeile(ev("payment.bar_erhalten"))).toMatchObject({ art: "zahlung", titel: "Barzahlung erhalten", zusatz: null });
  });
});

describe("verlaufAus", () => {
  it("mischt Ereignisse, Notizen und Anlage, neueste zuerst", () => {
    const liste = verlaufAus(
      [ev("message.sent", {}, "2026-12-09T10:00:00.000Z"), ev("fotos_versuch", {}, "2026-12-09T11:00:00.000Z")],
      [{ id: "n1", source: "bot", authorName: "Grok Bot", createdAt: "2026-12-10T08:00:00.000Z" }],
      "2026-12-01T08:00:00.000Z"
    );
    expect(liste.map((e) => e.id)).toEqual(["notiz-n1", "e-message.sent", "angelegt"]);
    expect(liste[0]).toMatchObject({ art: "notiz", titel: "Update geschrieben", zusatz: "Grok Bot" });
  });
});

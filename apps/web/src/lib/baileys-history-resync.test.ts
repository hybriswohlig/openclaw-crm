import { describe, expect, it } from "vitest";
import { historySyncAnchor, verlaufNachladenText } from "./baileys-history-resync";

describe("historySyncAnchor", () => {
  it("anchors on the oldest stored WhatsApp id and never invents a send", () => {
    const anchor = historySyncAnchor({
      externalThreadId: "491511112233@s.whatsapp.net",
      contactPhone: null,
      oldest: {
        externalMessageId: "OLD1",
        direction: "outbound",
        sentAtMs: 1_700_000_000_000,
      },
    });
    expect(anchor).toEqual({
      peerJid: "491511112233@s.whatsapp.net",
      remoteJid: "491511112233@s.whatsapp.net",
      anchorId: "OLD1",
      anchorFromMe: true,
      anchorTimestampMs: 1_700_000_000_000,
    });
  });

  it("refuses a chat with no stored message and a group thread", () => {
    expect(
      historySyncAnchor({
        externalThreadId: "491511112233@s.whatsapp.net",
        contactPhone: null,
        oldest: null,
      }),
    ).toEqual({ error: "no_anchor" });
    expect(
      historySyncAnchor({
        externalThreadId: "120363000000000000@g.us",
        contactPhone: null,
        oldest: {
          externalMessageId: "OLD1",
          direction: "inbound",
          sentAtMs: 1_700_000_000_000,
        },
      }),
    ).toEqual({ error: "no_jid" });
  });
});

describe("verlaufNachladenText", () => {
  it("says when WhatsApp returned nothing", () => {
    expect(verlaufNachladenText({ empty: true, reason: "whatsapp_returned_nothing" })).toMatch(
      /keinen älteren Verlauf/,
    );
    expect(verlaufNachladenText({ reason: "outside_window", posted: 0 })).toMatch(/Importfenster/);
    expect(verlaufNachladenText({ posted: 0, duplicates: 4 })).toMatch(/schon vollständig/);
    expect(verlaufNachladenText({ posted: 3, duplicates: 1 })).toBe(
      "3 Nachrichten nachgeladen. 1 waren schon im Chat.",
    );
  });
});

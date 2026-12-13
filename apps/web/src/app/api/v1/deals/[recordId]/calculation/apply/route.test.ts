/**
 * "In Angebot übernehmen" von Ende zu Ende über den echten Versionen-Dienst:
 * nur Speicher, Lead, Rechner und Nachlauf sind ersetzt (kein @/db).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { VersionsSpeicher, VersionsZeile } from "@/services/kalkulation-versionen";
import type { RechnerErgebnis } from "@/services/rechner/client";

const mocks = vi.hoisted(() => ({
  getAuthContext: vi.fn(),
  hatPaketoptionen: vi.fn(),
  ladeLeadDaten: vi.fn(),
  rufeRechner: vi.fn(),
  meldeKorrektur: vi.fn(),
  pruefeNichtAngenommen: vi.fn(),
  getQuotation: vi.fn(),
  ensureCustomerStatusLink: vi.fn(),
  captureScopeSnapshot: vi.fn(),
  completeAgentPriceTasks: vi.fn(),
  advanceDealToQuotedIfEarlier: vi.fn(),
  nachher: [] as Array<() => Promise<void>>,
  zeilen: [] as VersionsZeile[],
  speicher: null as unknown as VersionsSpeicher,
}));

vi.mock("@/db", () => ({
  db: new Proxy({}, { get(_t, p) { if (p === "then" || typeof p === "symbol") return undefined; throw new Error(`@/db im Test (${String(p)})`); } }),
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: (f: () => Promise<void>) => { mocks.nachher.push(f); },
}));
vi.mock("@/lib/api-utils", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-utils")>()),
  getAuthContext: mocks.getAuthContext,
}));
vi.mock("@/services/rechner/pakete", () => ({ hatPaketoptionen: mocks.hatPaketoptionen }));
// Plan 5b: Firma ohne Schalter (die alte Karte bleibt wie sie ist).
vi.mock("@/services/plan5-schalter", () => ({
  plan5Schalter: async () => ({ angebotAusKalkulation: false, tagespreise: false }),
  einsatzSchalter: async () => ({ buchungImPreis: false }),
}));
vi.mock("@/services/rechner/lead-daten", () => ({ ladeLeadDaten: mocks.ladeLeadDaten }));
vi.mock("@/services/rechner/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/rechner/client")>()),
  rufeRechner: mocks.rufeRechner,
  meldeKorrektur: mocks.meldeKorrektur,
}));
vi.mock("@/services/rechner/speicher", () => ({ dbSpeicher: { lesen: async () => null, speichern: vi.fn() } }));
vi.mock("@/services/kva-annahme", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/services/kva-annahme")>()),
  pruefeNichtAngenommen: mocks.pruefeNichtAngenommen,
}));
vi.mock("@/services/quotations", () => ({ getQuotation: mocks.getQuotation }));
vi.mock("@/services/kalkulation-versionen-speicher", () => ({
  get dbVersionsSpeicher() { return mocks.speicher; },
  ladePaketHebel: async () => null,
  // Plan 16: nichts verschickt, Bots dürfen wie bisher.
  istVerschickt: async () => false,
}));
vi.mock("@/services/customer-portal-data", () => ({ ensureCustomerStatusLink: mocks.ensureCustomerStatusLink }));
vi.mock("@/services/scope-guard", () => ({ captureScopeSnapshot: mocks.captureScopeSnapshot }));
vi.mock("@/services/agent/agent-tasks", () => ({ completeAgentPriceTasks: mocks.completeAgentPriceTasks }));
vi.mock("@/services/deal-attribution", () => ({ advanceDealToQuotedIfEarlier: mocks.advanceDealToQuotedIfEarlier }));

import { POST as APPLY } from "./route";
import { centSumme, entwurfHolenOderAnlegen, sperren, uebersteuern } from "@/services/kalkulation-versionen";
import { AngebotAngenommenError } from "@/services/kva-annahme";

const CTX = { userId: "usr_1", workspaceId: "ws_1", workspaceRole: "admin" as const, authMethod: "cookie" as const };
const params = Promise.resolve({ recordId: "deal_1" });
const req = (body: unknown) =>
  new NextRequest("http://localhost/api/v1/deals/deal_1/calculation/apply", {
    method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" },
  });

/** Rechner: Festpreis bei 40 % Vorschlag, mit marge_prozent der Preis dazu (Selbstkosten 800). */
function rechnerAntwort(anfrage: Record<string, unknown>): { ok: true; ergebnis: RechnerErgebnis } {
  const marge = typeof anfrage.marge_prozent === "string" ? Number(anfrage.marge_prozent) : 40;
  const festpreis = Math.ceil(800 / (1 - marge / 100) / 10) * 10;
  return {
    ok: true,
    ergebnis: {
      preis: {
        festpreis, selbstkosten: 800, rundungEur: 10, margeWirksamProzent: marge, nichtKalkulierbarGrund: null,
        margeVorschlag: { prozent: 40, gruende: [] },
      },
      kosten: { selbstkosten: 800, posten: [{ key: "personal.arbeit", bezeichnung: "Personal Arbeit", menge: 10, einheit: "h", satz: 20, betrag: 200 }] },
      volumen: { nettoCbm: 20 },
      schaetzung: null,
    },
  };
}

function speicherAufbau(): VersionsSpeicher {
  const k = <T,>(x: T): T => structuredClone(x);
  const z = mocks.zeilen;
  const finde = (id: string) => z.find((x) => x.id === id && x.status === "entwurf");
  return {
    liste: async () => k(z),
    lesen: async (_ws, _deal, v) => k(z.find((x) => x.version === v) ?? null),
    entwurf: async () => k(z.find((x) => x.status === "entwurf") ?? null),
    anlegen: async (neu) => { const r = { ...k(neu), id: `id_v${neu.version}`, createdAt: new Date(), updatedAt: new Date() }; z.push(r); return k(r); },
    aktualisieren: async (id, patch) => { const r = finde(id)!; const { overrides: _o, ...f } = k(patch); Object.assign(r, f); return k(r); },
    anhaengen: async (id, u) => { const r = finde(id)!; r.overrides = [...r.overrides, k(u)]; return k(r); },
    sperrenUndAngebot: vi.fn(async (_ws, _deal, id, _angebot, kvItems, von) => {
      const r = finde(id)!;
      Object.assign(r, { status: "gesperrt", kvItems: k(kvItems), priceCents: centSumme(kvItems), lockedBy: von, lockedAt: new Date() });
      return { version: k(r) };
    }),
  };
}

const lead = {
  von: "Böblingen", nach: null, etageVon: 0, etageNach: null, zugangVon: null, zugangNach: null, umzugsdatum: null,
  wohnflaecheQm: null, zimmer: 3, tragestreckeVonM: null, tragestreckeNachM: null, halteverbot: false, packService: false, kartons: null, inventar: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.zeilen.length = 0;
  mocks.nachher.length = 0;
  mocks.speicher = speicherAufbau();
  mocks.getAuthContext.mockResolvedValue(CTX);
  mocks.hatPaketoptionen.mockResolvedValue(false);
  mocks.ladeLeadDaten.mockResolvedValue(lead);
  mocks.rufeRechner.mockImplementation(async (a: Record<string, unknown>) => rechnerAntwort(a));
  mocks.meldeKorrektur.mockResolvedValue({ ok: true });
  mocks.pruefeNichtAngenommen.mockResolvedValue(undefined);
  mocks.ensureCustomerStatusLink.mockRejectedValue(new Error("Portal aus")); // wird geschluckt
  mocks.getQuotation.mockResolvedValue({ id: "q1", notes: "Klavier", isVariable: true, validUntil: null, lineItems: [] });
});

const gesperrtesAngebot = () => vi.mocked(mocks.speicher.sperrenUndAngebot).mock.calls.at(-1)![3];

describe("POST /calculation/apply über Versionen", () => {
  it("Mensch, vorhandener Stunden-KV: Festpreis gesetzt, Notizen weitergegeben, Posten mit genau dieser Summe, Nachlauf wie beim Speichern", async () => {
    const res = await APPLY(req({}), { params });
    expect(res.status).toBe(200);
    const eingabe = gesperrtesAngebot();
    expect(eingabe).toMatchObject({ fixedPrice: "1340", isVariable: false, notes: "Klavier" });
    expect(eingabe.lineItems.reduce((s, li) => s + Number(li.unitRate) * li.quantity, 0)).toBe(1340);
    expect(mocks.zeilen[0]).toMatchObject({ version: 1, status: "gesperrt", priceCents: 134000, lockedBy: "usr_1" });
    expect(mocks.captureScopeSnapshot).toHaveBeenCalledWith("ws_1", "deal_1", "issue");
    expect(mocks.completeAgentPriceTasks).toHaveBeenCalledWith("ws_1", "deal_1");
    expect(mocks.advanceDealToQuotedIfEarlier).toHaveBeenCalledWith({
      workspaceId: "ws_1", dealRecordId: "deal_1", reason: "Kalkulation ins Angebot übernommen",
    });
    expect((await res.json()).data).toMatchObject({ id: "q1", gueltigkeitHinweis: null });
  });

  it("Agent mit vorhandenem Stunden-KV: 400 (STUNDEN), nichts gesperrt", async () => {
    mocks.getAuthContext.mockResolvedValue({ ...CTX, authMethod: "api_key" });
    const res = await APPLY(req({}), { params });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toMatch(/Stunden-KV/);
    expect(mocks.speicher.sperrenUndAngebot).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung über MCP (ueberMcp) wird abgewiesen: Autor agent, 400 (STUNDEN) mit demselben Text wie ein Schlüssel", async () => {
    mocks.getAuthContext.mockResolvedValue({ ...CTX, authMethod: "api_key" });
    const schluessel = await APPLY(req({}), { params });
    const schluesselText = (await schluessel.json()).error.message;
    mocks.getAuthContext.mockResolvedValue({ ...CTX, ueberMcp: true });
    const res = await APPLY(req({}), { params });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe(schluesselText);
    expect(mocks.speicher.sperrenUndAngebot).not.toHaveBeenCalled();
  });

  it("Cookie-Sitzung ohne ueberMcp geht weiter durch: Autor mensch, Stunden-KV wird gesperrt", async () => {
    const res = await APPLY(req({}), { params });
    expect(res.status).toBe(200);
    expect(mocks.speicher.sperrenUndAngebot).toHaveBeenCalledTimes(1);
    expect(mocks.zeilen[0]).toMatchObject({ status: "gesperrt", lockedBy: "usr_1" });
  });

  it("mit Margenwahl: Marge geht an den Rechner, Meldung regel marge; danach ohne Margenwahl gilt wieder der Vorschlag wie auf der Karte", async () => {
    mocks.getQuotation.mockResolvedValue(null);
    expect((await APPLY(req({ margeProzent: 50 }), { params })).status).toBe(200);
    expect(gesperrtesAngebot().fixedPrice).toBe("1600");
    expect(mocks.zeilen[0].overrides.map((u) => u.wert)).toEqual([50]);
    for (const f of mocks.nachher.splice(0)) await f();
    expect(mocks.meldeKorrektur).toHaveBeenCalledWith(expect.objectContaining({ regel: "marge", rechnerwert: 40, inhaberwert: 50 }));

    // v2 erbt die Marge 50; ohne Margenwahl wird sie aufgehoben → Vorschlag 40 % wie angezeigt.
    expect((await APPLY(req({}), { params })).status).toBe(200);
    const v2 = mocks.zeilen.find((z) => z.version === 2)!;
    expect(v2.overrides.map((u) => [u.wert, u.grund])).toEqual([
      [50, "Marge im Regler gewählt"],
      [null, "Kalkulationskarte ohne Margenwahl: Vorschlag des Rechners"],
    ]);
    expect(v2.rechnerRequest?.marge_prozent).toBeUndefined();
    expect(gesperrtesAngebot().fixedPrice).toBe("1340");
  });

  it("mit Margenwahl auf geerbter Marge: keine Aufhebung, die neue Marge gilt", async () => {
    mocks.getQuotation.mockResolvedValue(null);
    await APPLY(req({ margeProzent: 50 }), { params });
    await APPLY(req({ margeProzent: 45 }), { params });
    const v2 = mocks.zeilen.find((z) => z.version === 2)!;
    expect(v2.overrides.map((u) => u.wert)).toEqual([50, 45]);
    expect(gesperrtesAngebot().fixedPrice).toBe("1460");
  });

  it("ohne Margenwahl und ohne geerbte Marge: keine Übersteuerung", async () => {
    mocks.getQuotation.mockResolvedValue(null);
    await APPLY(req({}), { params });
    expect(mocks.zeilen[0].overrides).toEqual([]);
    expect(mocks.nachher).toHaveLength(0);
  });

  const ABWEICHUNG = (v: number) =>
    `Für diesen Deal gibt es Anpassungen in Kalkulation v${v}. Bitte auf der Kalkulationsseite sperren oder die Anpassungen zurücknehmen.`;
  const BOT = { userId: null, quelle: "agent" as const };

  it("Entwurf mit Material vom Bot (Karte zeigt es nicht): 400, kein Override, keine Sperre, keine Meldung (Review 1)", async () => {
    await entwurfHolenOderAnlegen("ws_1", "deal_1", BOT);
    await uebersteuern("ws_1", "deal_1", 1, { art: "material_frei", key: "klavierdecke", wert: { bezeichnung: "Klavierdecke", betrag: 500 }, grund: "Foto" }, BOT);
    const vorher = structuredClone(mocks.zeilen);
    const nachherVorher = mocks.nachher.length;
    vi.mocked(mocks.rufeRechner).mockClear();

    for (const body of [{}, { margeProzent: 50 }]) {
      const res = await APPLY(req(body), { params });
      expect(res.status).toBe(400);
      expect((await res.json()).error.message).toBe(ABWEICHUNG(1));
    }
    expect(mocks.zeilen).toEqual(vorher);
    expect(mocks.speicher.sperrenUndAngebot).not.toHaveBeenCalled();
    expect(mocks.rufeRechner).not.toHaveBeenCalled();
    expect(mocks.nachher).toHaveLength(nachherVorher);
  });

  it("Bot hängt Material an, während die Karte die Marge rechnet: 400, nichts gesperrt (Codex-Re-Review F1)", async () => {
    await entwurfHolenOderAnlegen("ws_1", "deal_1", BOT);
    // Vorprüfung der Route ist durch; im Rechnerlauf der Marge kommt die Anpassung des Bots dazu.
    mocks.rufeRechner.mockImplementationOnce(async (a: Record<string, unknown>) => {
      mocks.zeilen[0].overrides.push({
        id: "u_bot", art: "material_frei", key: "klavierdecke", wert: { bezeichnung: "Klavierdecke", betrag: 500 },
        rechnerwert: null, grund: "Foto", autor: BOT, zeit: "2026-11-06T08:00:00.000Z", fotoRef: null,
      });
      return rechnerAntwort(a);
    });

    const res = await APPLY(req({ margeProzent: 50 }), { params });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe(ABWEICHUNG(1));
    expect(mocks.speicher.sperrenUndAngebot).not.toHaveBeenCalled();
    expect(mocks.zeilen[0].status).toBe("entwurf");
  });

  it("ohne Entwurf, letzte gesperrte Version mit Zeilen-Übersteuerung: 400 mit deren Nummer, kein neuer Entwurf", async () => {
    await entwurfHolenOderAnlegen("ws_1", "deal_1", { userId: "usr_1", quelle: "mensch" });
    await uebersteuern("ws_1", "deal_1", 1, { art: "zeile", key: "personal.arbeit", wert: 150, grund: "eingespieltes Team" }, { userId: "usr_1", quelle: "mensch" });
    // Vorbedingung: v1 gesperrt. Das Angebot ist ein Stunden-KV; seit Plan 5b bestätigt ein Mensch den Wechsel.
    await sperren("ws_1", "deal_1", 1, { userId: "usr_1", quelle: "mensch" }, { modusWechselBestaetigt: true });
    vi.mocked(mocks.speicher.sperrenUndAngebot).mockClear();

    const res = await APPLY(req({}), { params });
    expect(res.status).toBe(400);
    expect((await res.json()).error.message).toBe(ABWEICHUNG(1));
    expect(mocks.zeilen.map((z) => [z.version, z.status])).toEqual([[1, "gesperrt"]]);
    expect(mocks.speicher.sperrenUndAngebot).not.toHaveBeenCalled();
  });

  it("nur Marge und zurückgenommene Anpassungen wirken nicht: Übernahme wie bisher", async () => {
    mocks.getQuotation.mockResolvedValue(null);
    await entwurfHolenOderAnlegen("ws_1", "deal_1", BOT);
    await uebersteuern("ws_1", "deal_1", 1, { art: "material_frei", key: "decke", wert: { bezeichnung: "Decke", betrag: 500 }, grund: "Foto" }, BOT);
    await uebersteuern("ws_1", "deal_1", 1, { art: "material_frei", key: "decke", wert: null, grund: "doch nicht" }, BOT);
    await uebersteuern("ws_1", "deal_1", 1, { art: "marge", key: "marge", wert: 45, grund: "Regler" }, BOT);
    const res = await APPLY(req({}), { params });
    expect(res.status).toBe(200);
    expect(mocks.zeilen[0]).toMatchObject({ version: 1, status: "gesperrt" });
    expect(gesperrtesAngebot().fixedPrice).toBe("1340");
  });

  it("Kundenannahme: 409 KVA_ACCEPTED, Version bleibt Entwurf", async () => {
    mocks.pruefeNichtAngenommen.mockRejectedValue(new AngebotAngenommenError());
    const res = await APPLY(req({}), { params });
    expect(res.status).toBe(409);
    expect((await res.json()).error.code).toBe("KVA_ACCEPTED");
    expect(mocks.zeilen[0].status).toBe("entwurf");
  });
});

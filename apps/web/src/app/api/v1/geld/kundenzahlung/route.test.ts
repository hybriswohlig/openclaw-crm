import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { berlinDateString } from "@/lib/berlin-date";

/**
 * Route samt Werkzeuglogik (`geldWerkzeug` läuft echt); ersetzt sind nur
 * Anmeldung, Datenbank und die Dienste darunter.
 */
const m = vi.hoisted(() => ({
  ctx: null as null | Record<string, unknown>,
  start: null as Date | null,
  dealImWorkspace: vi.fn(),
  inTransaktion: vi.fn(),
  createPayment: vi.fn(),
  firma: vi.fn(),
  offenerRest: vi.fn(),
  bestand: vi.fn(),
  dubletten: vi.fn(),
  sperren: vi.fn(),
  notify: vi.fn(),
  nachZahlung: vi.fn(),
  erinnerungenStoppen: vi.fn(),
  aktualisiereWartet: vi.fn(),
  bezahltBisher: vi.fn(),
  merken: vi.fn(),
  aufheben: vi.fn(),
  meldungen: vi.fn(),
}));
vi.mock("@/db", () => ({ db: {} }));
vi.mock("@/lib/api-utils", async (orig) => ({ ...(await orig<typeof import("@/lib/api-utils")>()), getAuthContext: async () => m.ctx }));
vi.mock("@/lib/kalkulation-versionen-antwort", async (orig) => ({
  ...(await orig<typeof import("@/lib/kalkulation-versionen-antwort")>()),
  dealImWorkspace: m.dealImWorkspace,
}));
vi.mock("@/services/kalkulations-ansicht-db", async (orig) => ({
  ...(await orig<typeof import("@/services/kalkulations-ansicht-db")>()),
  ladeDealKopf: async () => ({ name: "Umzug Jonas", firmaId: "fK" }),
}));
vi.mock("@/services/geldorte", async (orig) => ({
  ...(await orig<typeof import("@/services/geldorte")>()),
  featureStart: async () => m.start,
  ladeFirmen: async () => [
    { id: "fK", name: "Kottke-Umzüge" },
    { id: "fC", name: "Ceylan Operations" },
  ],
  listeGeldorte: async () => [
    { id: "oB", name: "Bankkonto FINOM", art: "bank", operatingCompanyId: "fK", aktiv: true, startbestandCents: 0, startDatum: "2026-11-01" },
    { id: "oC", name: "Barkasse Ceylan", art: "bar", operatingCompanyId: "fC", aktiv: true, startbestandCents: 0, startDatum: "2026-11-01" },
  ],
}));
vi.mock("@/services/probelauf", async (orig) => ({
  ...(await orig<typeof import("@/services/probelauf")>()),
  inTransaktion: m.inTransaktion,
  geschriebeneZeilen: async () => ({}),
}));
vi.mock("@/services/financial", async (orig) => ({
  ...(await orig<typeof import("@/services/financial")>()),
  createPayment: m.createPayment,
  resolveDealOperatingCompany: m.firma,
}));
vi.mock("@/services/dubletten", async (orig) => ({
  ...(await orig<typeof import("@/services/dubletten")>()),
  zahlungDubletten: m.dubletten,
  dublettenSperren: m.sperren,
}));
vi.mock("@/services/geld-bewegungen", async (orig) => ({ ...(await orig<typeof import("@/services/geld-bewegungen")>()), geldortBestandCents: m.bestand }));
vi.mock("@/services/offener-rest", () => ({ offenerRest: m.offenerRest, bezahltBisherCent: m.bezahltBisher }));
vi.mock("@/services/still-gebucht", () => ({ stillGebuchtMerken: m.merken, stilleSperreAufheben: m.aufheben }));
vi.mock("@/services/zahlungsmeldungen", () => ({ ladeZahlungsmeldungen: m.meldungen }));
vi.mock("@/services/customer-portal-notifications", () => ({ maybeNotifyDepositReceived: m.notify }));
vi.mock("@/services/nach-zahlung", () => ({ nachZahlung: m.nachZahlung }));
vi.mock("@/services/rechnungen", async (orig) => ({ ...(await orig<typeof import("@/services/rechnungen")>()), erinnerungenStoppen: m.erinnerungenStoppen }));
vi.mock("@/services/wartet", async (orig) => ({ ...(await orig<typeof import("@/services/wartet")>()), aktualisiereWartet: m.aktualisiereWartet }));

const { POST } = await import("./route");
const { GeldortBuchungFehler } = await import("@/lib/geldorte");

const MENSCH = { userId: "u1", workspaceId: "w1", workspaceRole: "admin", authMethod: "cookie" };
const SCHLUESSEL = { ...MENSCH, authMethod: "api_key", apiKeyAccess: "full", apiKeyGeld: true };
const eingabe = { auftrag: "d1", betragCents: 50000, geldort: "FINOM", datum: "2026-12-10", zahlungsart: "Überweisung", zahler: " Jonas ", referenz: "AB-12" };
const BUCHEN = { ...eingabe, dryRun: false };

async function post(body: unknown) {
  const r = await POST(new NextRequest("http://x/api/v1/geld/kundenzahlung", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) }));
  return { status: r.status, body: (await r.json()) as Record<string, any> };
}
function keineFolgen() {
  for (const f of [m.notify, m.nachZahlung, m.erinnerungenStoppen, m.aktualisiereWartet]) expect(f).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.clearAllMocks();
  m.ctx = { ...SCHLUESSEL };
  m.start = new Date("2026-11-01T00:00:00Z");
  m.dealImWorkspace.mockImplementation(async (ws: string, id: string) => ws === "w1" && id === "d1");
  m.inTransaktion.mockImplementation(async (_probe: boolean, fn: (tx: unknown) => unknown) => fn("TX"));
  m.createPayment.mockResolvedValue({ id: "z1", receiptNumber: "K-E-2026-0007" });
  m.firma.mockResolvedValue("fK");
  m.offenerRest.mockResolvedValue({ gesamtCent: 200000, bezahltCent: 30000, restCent: 170000, quelle: "annahme" });
  m.bestand.mockImplementation(async (ex: unknown) => (ex === "TX" ? 150000 : 100000));
  m.dubletten.mockResolvedValue([]);
  m.bezahltBisher.mockResolvedValue(30000);
  m.merken.mockResolvedValue({ anzahlungStumm: false, umzugStehtAus: false, bewertungGesperrt: true });
  m.aufheben.mockResolvedValue(undefined);
  m.meldungen.mockResolvedValue([]);
  m.nachZahlung.mockResolvedValue({ stufeGesetzt: false, bezahltAm: null });
  m.erinnerungenStoppen.mockResolvedValue(0);
});

describe("POST /api/v1/geld/kundenzahlung: Zugang", () => {
  it("Mensch und voller Schlüssel mit Scope „geld“ buchen", async () => {
    for (const ctx of [MENSCH, SCHLUESSEL]) {
      m.ctx = { ...ctx };
      expect((await post(BUCHEN)).status).toBe(201);
    }
    expect(m.createPayment).toHaveBeenCalledTimes(2);
  });

  it("ohne Anmeldung 401; ohne Scope, nur lesend und Sitzung über MCP 403", async () => {
    m.ctx = null;
    expect((await post(BUCHEN)).status).toBe(401);
    for (const ctx of [
      { ...SCHLUESSEL, apiKeyGeld: false },
      { ...SCHLUESSEL, apiKeyGeld: undefined },
      { ...SCHLUESSEL, apiKeyAccess: "read" },
      { ...MENSCH, ueberMcp: true },
    ]) {
      m.ctx = ctx;
      expect((await post(BUCHEN)).status, JSON.stringify(ctx)).toBe(403);
      expect((await post(eingabe)).status, "auch die Vorschau").toBe(403);
    }
    expect(m.inTransaktion).not.toHaveBeenCalled();
  });

  it("fremder oder unbekannter Auftrag 404, auch aus einem anderen Workspace", async () => {
    const r = await post({ ...BUCHEN, auftrag: "fremd" });
    expect(r.status).toBe(404);
    expect(r.body.error.code).toBe("AUFTRAG_UNBEKANNT");
    m.ctx = { ...SCHLUESSEL, workspaceId: "w2" };
    expect((await post(BUCHEN)).status).toBe(404);
    expect(m.createPayment).not.toHaveBeenCalled();
  });
});

describe("POST /api/v1/geld/kundenzahlung: Vorschau", () => {
  it("ohne dryRun: false wird zurückgerollt, keine Folgen, alle Angaben da", async () => {
    for (const body of [eingabe, { ...eingabe, dryRun: true }, { ...eingabe, dryRun: "false" }]) {
      const r = await post({ ...body, kundeBenachrichtigen: true });
      expect(r.status).toBe(200);
      expect(m.inTransaktion).toHaveBeenLastCalledWith(true, expect.any(Function));
      expect(r.body.data).toMatchObject({
        vorschau: true,
        auftrag: { id: "d1", name: "Umzug Jonas" },
        firma: { id: "fK", name: "Kottke-Umzüge" },
        bisherGezahltCents: 30000,
        summeDanachCents: 80000,
        auftragswert: { betragCents: 200000, quelle: "annahme" },
        offenerRest: { vorherCents: 170000, danachCents: 120000 },
        geldort: { id: "oB", name: "Bankkonto FINOM" },
        geldortBestand: { vorherCents: 100000, danachCents: 150000 },
        warnungen: [],
      });
    }
    keineFolgen();
  });

  it("warnt: über dem Auftragswert, Geldort der anderen Firma, vor dem Startdatum, ohne Firma", async () => {
    const r = await post({ ...eingabe, betragCents: 180000, geldort: "Barkasse Ceylan", datum: "2026-10-05" });
    const text = r.body.data.warnungen.join("\n");
    expect(text).toContain("übersteigen den Auftragswert");
    expect(text).toContain("Ceylan Operations");
    expect(text).toContain("Startdatum des Geldorts (2026-11-01)");
    expect(r.body.data.offenerRest.danachCents).toBe(0);
    m.firma.mockResolvedValue(null);
    expect((await post(eingabe)).body.data.warnungen.join()).toContain("keine Firma");
  });

  it("Kaution zählt nicht auf den Auftragswert; Stunden-Auftrag ohne Betrag bleibt offen", async () => {
    const k = await post({ ...eingabe, betragCents: 900000, steuer: "nicht_steuerbar" });
    expect(k.body.data).toMatchObject({ summeDanachCents: 30000, offenerRest: { danachCents: 170000 } });
    expect(k.body.data.warnungen.join()).not.toContain("übersteigen");
    m.offenerRest.mockResolvedValue({ gesamtCent: null, bezahltCent: 0, restCent: null, quelle: "stunden" });
    expect((await post(eingabe)).body.data).toMatchObject({ auftragswert: { betragCents: null, quelle: "stunden" }, offenerRest: { vorherCents: null, danachCents: null } });
  });

  it("bisher gezahlt kommt aus der Transaktion: eine gleichzeitige andere Zahlung zählt mit und warnt", async () => {
    m.bezahltBisher.mockImplementation(async (_ws: string, _d: string, ex: unknown) => (ex === "TX" ? 160000 : 30000));
    for (const body of [eingabe, BUCHEN]) {
      const r = await post(body);
      expect(r.body.data).toMatchObject({ bisherGezahltCents: 160000, summeDanachCents: 210000, offenerRest: { vorherCents: 40000, danachCents: 0 } });
      expect(r.body.data.warnungen.join()).toContain("übersteigen den Auftragswert");
    }
  });

  it("offene Zahlungsmeldung des Kunden wird genannt, in Vorschau und Buchung", async () => {
    m.meldungen.mockResolvedValue([{ eventId: "e1", gemeldetAm: "2026-12-09T10:00:00.000Z", betragCent: 50000, zahlungsart: null, variante: "deposit" }]);
    for (const body of [eingabe, BUCHEN]) {
      const text = (await post(body)).body.data.warnungen.join();
      expect(text).toContain("als bezahlt gemeldet (Anzahlung, 2026-12-09)");
      expect(text).toContain("Meldung in der Akte verwerfen");
    }
  });
});

describe("POST /api/v1/geld/kundenzahlung: Buchen", () => {
  it("bucht über createPayment mit Firma, Quelle api und Geldort, danach die Folgen", async () => {
    m.nachZahlung.mockResolvedValue({ stufeGesetzt: true, bezahltAm: null });
    const r = await post(BUCHEN);
    expect(m.inTransaktion).toHaveBeenCalledWith(false, expect.any(Function));
    expect(m.createPayment).toHaveBeenCalledWith(
      "w1",
      "d1",
      {
        date: "2026-12-10",
        amount: "500.00",
        payer: "Jonas",
        paymentMethod: "bank_transfer",
        reference: "AB-12",
        notes: undefined,
        operatingCompanyId: "fK",
        taxTreatment: "betriebseinnahme",
        quelle: "api",
        createdBy: "u1",
        geldortId: "oB",
      },
      "TX"
    );
    expect(m.aktualisiereWartet).toHaveBeenCalledWith("w1", "d1");
    expect(m.erinnerungenStoppen).toHaveBeenCalledWith("w1", "d1", "zahlung");
    expect(r.body.data).toMatchObject({ vorschau: false, id: "z1", belegnummer: "K-E-2026-0007", stufeAufBezahlt: true });
  });

  it("Kunde bekommt standardmäßig nichts: keine Meldung, kein Anker für die Bewertungsanfrage", async () => {
    for (const kunde of [undefined, false, "true"]) {
      await post({ ...BUCHEN, kundeBenachrichtigen: kunde });
      expect(m.nachZahlung).toHaveBeenLastCalledWith("w1", "d1", "u1", { ohneBewertungsAnker: true });
    }
    expect(m.notify).not.toHaveBeenCalled();
    expect(m.merken).toHaveBeenCalledTimes(3);
    expect(m.merken).toHaveBeenLastCalledWith("TX", { workspaceId: "w1", dealId: "d1", firmaId: "fK", userId: "u1" });
    expect(m.aufheben).not.toHaveBeenCalled();
  });

  it("Hinweise in Vorschau und Buchung: Anzahlungsmeldung später möglich, außer sie ist abgeschaltet", async () => {
    for (const body of [eingabe, BUCHEN]) {
      m.merken.mockResolvedValue({ anzahlungStumm: false, umzugStehtAus: false, bewertungGesperrt: true });
      const offen = (await post(body)).body.data.hinweise.join("\n");
      expect(offen).toContain("keine automatische Bewertungsanfrage mehr vorgemerkt");
      expect(offen).toContain("„Anzahlung erhalten“ kann später noch rausgehen");
      expect(offen).toContain("Portal-Nachrichten eingeschaltet");
      m.merken.mockResolvedValue({ anzahlungStumm: true, umzugStehtAus: false, bewertungGesperrt: true });
      const stumm = (await post(body)).body.data.hinweise.join("\n");
      expect(stumm).toContain("auch später nicht automatisch raus");
      expect(stumm).not.toContain("kann später noch rausgehen");
      expect(offen + stumm).not.toContain("—");
    }
  });

  it("Bewertungs-Automatik: Feld und Hinweis je Lage, in Vorschau und Buchung", async () => {
    for (const body of [eingabe, BUCHEN]) {
      m.merken.mockResolvedValue({ anzahlungStumm: true, umzugStehtAus: true, bewertungGesperrt: false });
      const offen = (await post(body)).body.data;
      expect(offen.bewertungsAutomatikGesperrt).toBe(false);
      expect(offen.hinweise[0]).toBe(
        "Der Kunde bekommt durch diese Buchung keine Nachricht. Der Umzug steht noch aus, die automatische Bewertungsanfrage nach dem Umzug bleibt möglich."
      );
      expect(offen.hinweise.join()).toContain("„Anzahlung erhalten“ geht für diesen Auftrag auch später nicht automatisch raus");

      m.merken.mockResolvedValue({ anzahlungStumm: true, umzugStehtAus: true, bewertungGesperrt: true });
      const frueher = (await post(body)).body.data;
      expect(frueher.bewertungsAutomatikGesperrt).toBe(true);
      expect(frueher.hinweise[0]).toContain("eine frühere stille Buchung");
      expect(frueher.hinweise[0]).not.toContain("bleibt möglich");

      m.merken.mockResolvedValue({ anzahlungStumm: true, umzugStehtAus: false, bewertungGesperrt: true });
      const zu = (await post(body)).body.data;
      expect(zu.bewertungsAutomatikGesperrt).toBe(true);
      expect(zu.hinweise[0]).toContain("keine automatische Bewertungsanfrage mehr vorgemerkt");

      expect((await post({ ...body, kundeBenachrichtigen: true })).body.data.bewertungsAutomatikGesperrt).toBe(false);
    }
  });

  it("scheitert der Vermerk, ist nichts gebucht und keine Folge läuft", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    m.merken.mockRejectedValue(new Error("vermerk"));
    expect((await post(BUCHEN)).status).toBe(500);
    keineFolgen();
    log.mockRestore();
  });

  it("bucht jemand im selben Moment in der Oberfläche, warnt die Antwort nach dem Buchen", async () => {
    let suchen = 0;
    m.dubletten.mockImplementation(async () => (++suchen < 3 ? [] : [{ id: "z1", datum: "2026-12-10" }, { id: "hand", datum: "2026-12-10" }]));
    const r = await post(BUCHEN);
    expect(r.status).toBe(201);
    const text = r.body.data.warnungen.join();
    expect(text).toContain("kam gleichzeitig dazu (hand vom 2026-12-10)");
  });

  it("kundeBenachrichtigen: true meldet wie die alte Route", async () => {
    await post({ ...BUCHEN, kundeBenachrichtigen: true });
    expect(m.notify).toHaveBeenCalledWith({ workspaceId: "w1", dealRecordId: "d1" });
    expect(m.nachZahlung).toHaveBeenCalledWith("w1", "d1", "u1", { ohneBewertungsAnker: false });
    expect(m.aufheben).toHaveBeenCalledWith("TX", "w1", "d1");
    expect(m.merken).not.toHaveBeenCalled();
  });

  it("Dublette: Vorschau warnt, Buchen 409, mit trotzDublette 201; gesucht wird auch unter der Sperre", async () => {
    m.dubletten.mockResolvedValue([{ id: "alt", datum: "2026-12-08", belegnummer: null }]);
    const v = await post(eingabe);
    expect(v.status).toBe(200);
    expect(v.body.data.warnungen[0]).toContain("mögliche Dublette");
    m.createPayment.mockClear();
    const r = await post(BUCHEN);
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: "DUBLETTE", treffer: ["alt vom 2026-12-08"] });
    // Erst unter der Sperre sichtbar (gleichzeitiger Aufruf).
    m.dubletten.mockImplementation(async (_ws: string, _e: unknown, ex: unknown) => (ex === "TX" ? [{ id: "neu", datum: "2026-12-10" }] : []));
    expect((await post(BUCHEN)).status).toBe(409);
    expect(m.sperren).toHaveBeenLastCalledWith("TX", "w1", "kundenzahlung", ["d1"]);
    expect(m.createPayment).not.toHaveBeenCalled();
    keineFolgen();
    expect((await post({ ...BUCHEN, trotzDublette: true })).status).toBe(201);
  });

  it("scheitert eine Folge, ist die Zahlung trotzdem gebucht: 201 mit Warnung", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    m.nachZahlung.mockRejectedValue(new Error("stufe"));
    const r = await post(BUCHEN);
    expect(r.status).toBe(201);
    expect(r.body.data.warnungen.join()).toContain("Die Zahlung ist gebucht");
    expect(m.erinnerungenStoppen).toHaveBeenCalled();
    log.mockRestore();
  });

  it("Datum fehlt: heute; Steuer nicht_steuerbar geht an den Dienst", async () => {
    await post({ ...BUCHEN, datum: undefined, steuer: "nicht_steuerbar" });
    expect(m.createPayment.mock.calls[0][2]).toMatchObject({ date: berlinDateString(), taxTreatment: "nicht_steuerbar" });
  });

  it("Grenzen: Betrag bis 100.000 €, Datum ab 2020-01-01 bis heute; darüber hinaus 400 mit deutscher Meldung, auch in der Vorschau", async () => {
    const morgen = berlinDateString(new Date(Date.now() + 24 * 3600 * 1000));
    for (const [e, text] of [
      [{ betragCents: 10_000_001 }, "höchstens 100.000"],
      [{ betragCents: 1e15 }, "höchstens 100.000"],
      [{ datum: "2019-12-31" }, "vor dem 2020-01-01"],
      [{ datum: "0020-10-05" }, "vor dem 2020-01-01"],
      [{ datum: morgen }, "in der Zukunft"],
      [{ datum: "9999-12-31" }, "in der Zukunft"],
    ] as const) {
      for (const body of [{ ...eingabe, ...e }, { ...BUCHEN, ...e, trotzDublette: true }]) {
        const r = await post(body);
        expect(r.status, JSON.stringify(e)).toBe(400);
        expect(r.body.error).toMatchObject({ code: "EINGABE" });
        expect(r.body.error.message).toContain(text);
      }
    }
    expect(m.inTransaktion).not.toHaveBeenCalled();
    for (const e of [{ betragCents: 10_000_000 }, { datum: "2020-01-01" }, { datum: berlinDateString() }]) {
      expect((await post({ ...BUCHEN, ...e })).status, JSON.stringify(e)).toBe(201);
    }
  });

  it("falsche Eingaben 400 ohne Buchung", async () => {
    for (const body of [
      "kein json",
      [],
      { ...BUCHEN, betragCents: 0 },
      { ...BUCHEN, betragCents: -5 },
      { ...BUCHEN, betragCents: 12.5 },
      { ...BUCHEN, betragCents: "500" },
      { ...BUCHEN, datum: "10.12.2026" },
      { ...BUCHEN, datum: "2026-02-30" },
      { ...BUCHEN, datum: 20261210 },
      { ...BUCHEN, zahlungsart: "Scheck" },
      { ...BUCHEN, steuer: "voll" },
      { ...BUCHEN, zahler: 5 },
      { ...BUCHEN, notiz: "x".repeat(501) },
      { ...BUCHEN, geldort: undefined },
      { ...BUCHEN, geldort: "Sparbuch" },
      { ...BUCHEN, geldort: "a b c" },
    ]) {
      expect((await post(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(m.createPayment).not.toHaveBeenCalled();
    keineFolgen();
  });

  it("stillgelegter Geldort 400, vor dem Start der Lohnabrechnung 409", async () => {
    m.createPayment.mockRejectedValueOnce(new GeldortBuchungFehler("INAKTIV"));
    const r = await post(BUCHEN);
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe(new GeldortBuchungFehler("INAKTIV").code);
    keineFolgen();
    m.start = null;
    expect((await post(BUCHEN)).status).toBe(409);
  });
});

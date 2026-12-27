import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToolAntwortFehler } from "./tool-antwort-fehler";

const LEER = { mitarbeiterkonto: [], zuordnungen: [], umbuchungen: [], ausgaben: [], anteile: [], zeiten: [], geldorte: [], team: [] };

const m = vi.hoisted(() => ({
  start: new Date("2026-11-01T00:00:00Z") as Date | null,
  firmen: [
    { id: "fK", name: "Kottke-Umzüge" },
    { id: "fC", name: "Ceylan Operations" },
  ],
  orte: [] as Record<string, unknown>[],
  personen: [
    { id: "p1", name: "Mehmet Yılmaz", aktiv: true },
    { id: "p2", name: "Mehmet Kaya", aktiv: true },
    { id: "p3", name: "Yusuf Demir", aktiv: true },
    { id: "p4", name: "Imad", aktiv: true },
  ],
  geschrieben: null as unknown,
  inTransaktion: vi.fn(),
  auszahlungBuchen: vi.fn(),
  sammelAuszahlungBuchen: vi.fn(),
  offeneForderungen: vi.fn(),
  auszahlungDubletten: vi.fn(),
  umbuchungDubletten: vi.fn(),
  ausgabeDubletten: vi.fn(),
  saldoJeFirma: vi.fn(),
  geldortBestandCents: vi.fn(),
  ladeGeldUebersicht: vi.fn(),
  ausgabeBuchen: vi.fn(),
  resolveDealOperatingCompany: vi.fn(),
  umbuchungBuchen: vi.fn(),
  geldortAendern: vi.fn(),
  kontoBuchungKorrigieren: vi.fn(),
  zeitEintragenUndRechnen: vi.fn(),
  zeitenDerPerson: vi.fn(),
  auftragsDatum: vi.fn(),
  teamLohnLesen: vi.fn(),
  teamLohnSetzen: vi.fn(),
  ladeLohnZeilen: vi.fn(),
  lohnErneutBuchen: vi.fn(),
  lohnKorrigieren: vi.fn(),
  lohnFuerAuftragBuchen: vi.fn(),
  istAltauftrag: vi.fn(),
  auftragStufenKategorie: vi.fn(),
  zuordnungenSperren: vi.fn(),
  dublettenSperren: vi.fn(),
  ledgerZeile: null as null | Record<string, unknown>,
}));

const ort = (id: string, name: string, firmaId: string, art = "bar") => ({
  id,
  name,
  art,
  operatingCompanyId: firmaId,
  firmaName: firmaId === "fK" ? "Kottke-Umzüge" : "Ceylan Operations",
  aktiv: true,
  startbestandCents: 0,
  startDatum: "2026-11-01",
});

vi.mock("./geld-aufloesen", async () => {
  const echt = await vi.importActual<typeof import("./geld-aufloesen")>("./geld-aufloesen");
  type T = { id: string; name: string };
  return {
    ...echt,
    geldorteMitFirma: async () => m.orte,
    geldortAufloesen: async (_ws: string, q: string, orte?: T[]) => echt.eindeutig((orte ?? m.orte) as T[], q, "Geldort"),
    firmaAufloesen: async (_ws: string, q: string) => echt.eindeutig(m.firmen, q, "Firma"),
    personenDesWorkspace: async () => m.personen,
    personAufloesen: async (_ws: string, q: string, ps?: typeof m.personen, opts?: { auchInaktive?: boolean }) => echt.personAusListe(ps ?? m.personen, q, opts),
    auftragAufloesen: async (_ws: string, id: string) => {
      if (id !== "d1" && id !== "d2") throw new ToolAntwortFehler({ error: true, code: "AUFTRAG_UNBEKANNT", message: "Diesen Auftrag gibt es nicht." });
      return { id, name: id === "d1" ? "Umzug Jonas" : "Umzug Kaya" };
    },
  };
});
vi.mock("@/services/probelauf", () => ({
  inTransaktion: m.inTransaktion,
  geschriebeneZeilen: async () => m.geschrieben,
}));
vi.mock("@/services/geldorte", async (orig) => ({
  ...(await orig<typeof import("@/services/geldorte")>()),
  featureStart: async () => m.start,
  ladeFirmen: async () => m.firmen,
  geldortAendern: m.geldortAendern,
}));
vi.mock("@/services/auszahlung", async (orig) => ({
  ...(await orig<typeof import("@/services/auszahlung")>()),
  auszahlungBuchen: m.auszahlungBuchen,
  sammelAuszahlungBuchen: m.sammelAuszahlungBuchen,
  offeneForderungen: m.offeneForderungen,
  zuordnungenSperren: m.zuordnungenSperren,
}));
vi.mock("@/services/dubletten", () => ({
  auszahlungDubletten: m.auszahlungDubletten,
  umbuchungDubletten: m.umbuchungDubletten,
  ausgabeDubletten: m.ausgabeDubletten,
  dublettenSperren: m.dublettenSperren,
}));
vi.mock("@/services/mitarbeiter-konto", () => ({ saldoJeFirma: m.saldoJeFirma, ladeKonto: vi.fn(), ladeKontoDetails: vi.fn() }));
vi.mock("@/services/geld-bewegungen", async (orig) => ({
  ...(await orig<typeof import("@/services/geld-bewegungen")>()),
  geldortBestandCents: m.geldortBestandCents,
  ladeGeldUebersicht: m.ladeGeldUebersicht,
}));
vi.mock("@/services/financial", async (orig) => ({
  ...(await orig<typeof import("@/services/financial")>()),
  resolveDealOperatingCompany: m.resolveDealOperatingCompany,
}));
vi.mock("@/services/ausgabe", async (orig) => ({ ...(await orig<typeof import("@/services/ausgabe")>()), ausgabeBuchen: m.ausgabeBuchen }));
vi.mock("@/services/umbuchung", async (orig) => ({ ...(await orig<typeof import("@/services/umbuchung")>()), umbuchungBuchen: m.umbuchungBuchen }));
vi.mock("@/services/konto-korrektur", async (orig) => ({
  ...(await orig<typeof import("@/services/konto-korrektur")>()),
  kontoBuchungKorrigieren: m.kontoBuchungKorrigieren,
}));
vi.mock("@/services/zeiten", async (orig) => ({
  ...(await orig<typeof import("@/services/zeiten")>()),
  zeitEintragenUndRechnen: m.zeitEintragenUndRechnen,
  zeitenDerPerson: m.zeitenDerPerson,
  auftragStufenKategorie: m.auftragStufenKategorie,
}));
vi.mock("@/services/auftrags-datum", () => ({ auftragsDatum: m.auftragsDatum }));
vi.mock("@/services/einsatz", () => ({ teamLohnLesen: m.teamLohnLesen, teamLohnSetzen: m.teamLohnSetzen }));
vi.mock("@/services/lohn", async (orig) => ({
  ...(await orig<typeof import("@/services/lohn")>()),
  ladeLohnZeilen: m.ladeLohnZeilen,
  lohnErneutBuchen: m.lohnErneutBuchen,
  lohnKorrigieren: m.lohnKorrigieren,
  lohnFuerAuftragBuchen: m.lohnFuerAuftragBuchen,
  istAltauftrag: m.istAltauftrag,
}));
vi.mock("@/db", () => {
  const kette = {
    select: () => kette,
    from: () => kette,
    where: () => kette,
    limit: async () => (m.ledgerZeile ? [m.ledgerZeile] : []),
  };
  return { db: kette };
});

const { geldWerkzeug } = await import("./geld-werkzeuge");
const { AuszahlungFehler } = await import("@/services/auszahlung");

const ctx = { workspaceId: "w1", userId: "u1", workspaceRole: "admin" as const };

async function fehlerVon(p: Promise<unknown>): Promise<Record<string, unknown>> {
  try {
    await p;
  } catch (err) {
    if (err instanceof ToolAntwortFehler) return err.antwort;
    throw err;
  }
  throw new Error("kein Fehler");
}

beforeEach(() => {
  vi.clearAllMocks();
  m.start = new Date("2026-11-01T00:00:00Z");
  m.orte = [ort("oK", "Barkasse Kottke", "fK"), ort("oC", "Barkasse Ceylan", "fC"), ort("oB", "Bankkonto FINOM", "fK", "bank")];
  m.geschrieben = LEER;
  m.ledgerZeile = null;
  m.inTransaktion.mockImplementation(async (_probe: boolean, fn: (tx: unknown) => unknown) => fn("TX"));
  m.offeneForderungen.mockResolvedValue([]);
  m.auszahlungDubletten.mockResolvedValue([]);
  m.umbuchungDubletten.mockResolvedValue([]);
  m.ausgabeDubletten.mockResolvedValue([]);
  m.saldoJeFirma.mockResolvedValue(new Map());
  m.geldortBestandCents.mockResolvedValue(50000);
  m.zeitenDerPerson.mockResolvedValue([]);
  m.auftragsDatum.mockResolvedValue("2026-12-03");
  m.ladeLohnZeilen.mockResolvedValue([]);
  m.istAltauftrag.mockResolvedValue(false);
  m.auftragStufenKategorie.mockResolvedValue("done_unpaid");
  m.resolveDealOperatingCompany.mockResolvedValue("fK");
});

describe("Geld-Werkzeuge: lesen", () => {
  it("Übersicht gruppiert die Geldorte je Firma mit Summe", async () => {
    m.ladeGeldUebersicht.mockResolvedValue({
      eingerichtet: true,
      firmen: m.firmen,
      orte: [
        { id: "oK", firmaId: "fK", name: "Barkasse Kottke", art: "bar", liegtBei: "Ceylan", bestandCents: 12000, startbestandCents: 0, startDatum: "2026-11-01" },
        { id: "oB", firmaId: "fK", name: "Bankkonto FINOM", art: "bank", liegtBei: null, bestandCents: 100000, startbestandCents: 0, startDatum: "2026-11-01" },
      ],
      offeneLoehneCents: 30000,
      inhaberSchuldCents: 0,
    });
    const r = (await geldWerkzeug(ctx, "crm_geld_uebersicht", {})) as { firmen: { name: string; summeCents: number; geldorte: unknown[] }[]; offeneLoehneCents: number };
    expect(r.firmen.map((f) => [f.name, f.summeCents, f.geldorte.length])).toEqual([
      ["Kottke-Umzüge", 112000, 2],
      ["Ceylan Operations", 0, 0],
    ]);
    expect(r.offeneLoehneCents).toBe(30000);
  });
});

describe("Geld-Werkzeuge: schreiben", () => {
  it("lehnt jedes schreibende Werkzeug vor dem Start ab, ohne etwas zu buchen", async () => {
    m.start = null;
    for (const name of [
      "crm_zeiten_eintragen",
      "crm_lohn_buchen",
      "crm_auszahlung_buchen",
      "crm_konto_buchung_korrigieren",
      "crm_umbuchung_buchen",
      "crm_ausgabe_buchen",
      "crm_geldort_startbestand",
      "crm_kundenzahlung_buchen",
    ] as const) {
      const f = await fehlerVon(geldWerkzeug(ctx, name, { dryRun: false }));
      expect(f.code, name).toBe("NICHT_EINGERICHTET");
      expect(String(f.message)).toContain("Lohnabrechnung ist noch nicht eingerichtet");
    }
    expect(m.inTransaktion).not.toHaveBeenCalled();
  });

  it("Auszahlung ohne dryRun ist eine Vorschau; Firma ist die des Geldorts; Zuordnung und Saldo danach", async () => {
    m.offeneForderungen.mockImplementation(async (_ws: string, _p: string, firma: string, tx?: unknown) =>
      firma === "fK" && !tx ? [{ id: "f1", datum: "2026-12-01", offenCents: 15000, text: "Lohn Umzug Jonas", dealId: "d1", quelle: "lohn" }] : []
    );
    m.saldoJeFirma.mockImplementation(async (_ws: string, _p: string, tx?: unknown) => new Map([["fK", tx ? -5000 : 15000]]));
    m.auszahlungBuchen.mockResolvedValue({ ledgerId: "l9", vorschussCents: 5000 });
    m.geschrieben = {
      ...LEER,
      mitarbeiterkonto: [{ id: "l9", neu: true, employeeId: "p3", kind: "payment", quelle: "auszahlung", betragCents: 20000 }],
      zuordnungen: [{ id: "z1", neu: true, auszahlungId: "l9", forderungId: "f1", betragCents: 15000 }],
    };
    m.geldortBestandCents.mockImplementation(async (ex: unknown) => (ex === "TX" ? 30000 : 50000));

    const r = (await geldWerkzeug(ctx, "crm_auszahlung_buchen", { person: "Yusuf", betragCents: 20000, geldort: "Barkasse Kottke", datum: "2026-12-03" })) as Record<string, unknown>;
    expect(m.inTransaktion).toHaveBeenCalledWith(true, expect.any(Function));
    expect(m.auszahlungBuchen).toHaveBeenCalledWith(
      "w1",
      { employeeId: "p3", firmaId: "fK", betragCents: 20000, datum: "2026-12-03", geldortId: "oK", notiz: null, zuordnungen: undefined },
      "u1",
      "TX"
    );
    expect(r.vorschau).toBe(true);
    expect(r.personen).toEqual([
      {
        employeeId: "p3",
        name: "Yusuf Demir",
        aktiv: true,
        betragCents: 20000,
        ledgerId: "l9",
        zuordnung: [{ forderungId: "f1", betragCents: 15000, text: "Lohn Umzug Jonas", dealId: "d1" }],
        vorschussCents: 5000,
        vorher: { saldoCents: 15000, offenCents: 15000 },
        danach: { saldoCents: -5000, offenCents: 0, offeneForderungen: [] },
      },
    ]);
    expect(r.geldortBestand).toEqual({ vorherCents: 50000, danachCents: 30000 });
    expect((r.angelegt as Record<string, unknown>).hinweis).toContain("Vorschau");
  });

  it("mehrdeutige Person: Fehler mit Trefferliste, nichts gebucht", async () => {
    const f = await fehlerVon(geldWerkzeug(ctx, "crm_auszahlung_buchen", { person: "Mehmet", betragCents: 20000, geldort: "Barkasse Kottke", dryRun: false }));
    expect(f.code).toBe("MEHRDEUTIG");
    expect((f.treffer as { id: string }[]).map((t) => t.id)).toEqual(["p2", "p1"]);
    expect(m.auszahlungBuchen).not.toHaveBeenCalled();
  });

  it("Dublette: Vorschau warnt, Buchen ohne trotzDublette lehnt ab, mit trotzDublette bucht", async () => {
    m.auszahlungDubletten.mockResolvedValue(["alt1"]);
    m.auszahlungBuchen.mockResolvedValue({ ledgerId: "l1", vorschussCents: 0 });
    const args = { person: "Imad", betragCents: 20000, geldort: "oK", datum: "2026-12-03" };
    const v = (await geldWerkzeug(ctx, "crm_auszahlung_buchen", args)) as { warnungen: string[] };
    expect(v.warnungen[0]).toContain("mögliche Dublette");
    const f = await fehlerVon(geldWerkzeug(ctx, "crm_auszahlung_buchen", { ...args, dryRun: false }));
    expect(f.code).toBe("DUBLETTE");
    expect(f.treffer).toEqual(["alt1"]);
    expect(m.auszahlungBuchen).toHaveBeenCalledTimes(1);
    await geldWerkzeug(ctx, "crm_auszahlung_buchen", { ...args, dryRun: false, trotzDublette: true });
    expect(m.inTransaktion).toHaveBeenLastCalledWith(false, expect.any(Function));
    expect(m.auszahlungBuchen).toHaveBeenCalledTimes(2);
  });

  it("Sammelauszahlung: Teile per Name, Empfänger bekommt das Geld", async () => {
    m.sammelAuszahlungBuchen.mockResolvedValue({ sammelId: "s1", ledgerIds: ["a", "b"] });
    const r = (await geldWerkzeug(ctx, "crm_auszahlung_buchen", {
      empfaenger: "Imad",
      geldort: "Bankkonto FINOM",
      datum: "2026-12-04",
      teile: [
        { person: "Imad", betragCents: 20000 },
        { person: "Yusuf", betragCents: 15000 },
      ],
    })) as Record<string, unknown>;
    expect(m.sammelAuszahlungBuchen).toHaveBeenCalledWith(
      "w1",
      { empfaengerEmployeeId: "p4", firmaId: "fK", datum: "2026-12-04", geldortId: "oB", notiz: null, teile: [{ employeeId: "p4", betragCents: 20000 }, { employeeId: "p3", betragCents: 15000 }] },
      "u1",
      "TX"
    );
    expect(r.sammelId).toBe("s1");
  });

  it("Fehler des Dienstes kommen mit deutschem Text", async () => {
    m.auszahlungBuchen.mockRejectedValue(new AuszahlungFehler("GELDORT_INAKTIV"));
    const f = await fehlerVon(geldWerkzeug(ctx, "crm_auszahlung_buchen", { person: "Imad", betragCents: 100, geldort: "oK" }));
    expect(f).toEqual({ error: true, code: "GELDORT_INAKTIV", message: "Dieser Geldort ist stillgelegt." });
  });

  it("Ungültiger Betrag scheitert an der Eingabeprüfung der Route", async () => {
    const f = await fehlerVon(geldWerkzeug(ctx, "crm_auszahlung_buchen", { person: "Imad", betragCents: 12.5, geldort: "oK" }));
    expect(f.code).toBe("EINGABE");
    expect(m.inTransaktion).not.toHaveBeenCalled();
  });

  it("Startbestand nur für Admins", async () => {
    const f = await fehlerVon(geldWerkzeug({ ...ctx, workspaceRole: "member" }, "crm_geldort_startbestand", { geldort: "oK", startbestandCents: 1000 }));
    expect(f).toEqual({ error: true, code: "NUR_ADMIN", message: "Das dürfen nur Admins." });
    m.geldortAendern.mockResolvedValue({ startbestandCents: 1000, startDatum: "2026-11-01" });
    const r = (await geldWerkzeug(ctx, "crm_geldort_startbestand", { geldort: "oK", startbestandCents: 1000 })) as Record<string, unknown>;
    expect(m.geldortAendern).toHaveBeenCalledWith("w1", "oK", { startbestandCents: 1000 }, "TX");
    expect(r.vorschau).toBe(true);
  });

  it("Ausgabe über den P1b-Dienst: Gemeinkosten mit Kategorie per Name; am Auftrag mit dessen Firma; aufgeteilt gleichmäßig", async () => {
    m.ausgabeBuchen.mockResolvedValue({ id: "x1", belegnummer: "K-A-2026-0100", anteile: [], steuer: "voll" });
    const r = (await geldWerkzeug(ctx, "crm_ausgabe_buchen", { betragCents: 4599, kategorie: "Kraftstoff", geldort: "Barkasse Ceylan", datum: "2026-12-05", beschreibung: "Tanken" })) as Record<string, unknown>;
    expect(m.ausgabeBuchen).toHaveBeenCalledWith(
      "w1",
      { betragCents: 4599, kategorie: "fuel", datum: "2026-12-05", geldortId: "oC", firmaId: "fC", dealId: null, anteile: null, beschreibung: "Tanken", empfaenger: null, steuer: null },
      "u1",
      "TX"
    );
    expect(r).toMatchObject({ id: "x1", belegnummer: "K-A-2026-0100", gehoertZu: "Gemeinkosten", steuer: "voll" });

    m.resolveDealOperatingCompany.mockResolvedValue("fK");
    const g = await fehlerVon(geldWerkzeug(ctx, "crm_ausgabe_buchen", { betragCents: 100, kategorie: "fuel", geldort: "oK", auftrag: "d1", firma: "Ceylan Operations" }));
    expect(g.code).toBe("EINGABE");
    m.ausgabeBuchen.mockResolvedValue({ id: "x2", belegnummer: null, anteile: [], steuer: "teilweise" });
    await geldWerkzeug(ctx, "crm_ausgabe_buchen", { betragCents: 100, kategorie: "toll", geldort: "oK", auftrag: "d1", datum: "2026-12-05", steuer: "teilweise" });
    expect(m.ausgabeBuchen).toHaveBeenLastCalledWith(
      "w1",
      expect.objectContaining({ datum: "2026-12-05", betragCents: 100, kategorie: "toll", geldortId: "oK", firmaId: "fK", dealId: "d1", anteile: null, steuer: "teilweise" }),
      "u1",
      "TX"
    );

    m.ausgabeBuchen.mockResolvedValue({ id: "x3", belegnummer: null, anteile: [{ dealId: "d1", betragCents: 51 }, { dealId: "d2", betragCents: 50 }], steuer: "voll" });
    const t = (await geldWerkzeug(ctx, "crm_ausgabe_buchen", { betragCents: 100, kategorie: "fuel", geldort: "oK", anteile: ["d1", "d2"] })) as Record<string, any>;
    expect(m.ausgabeBuchen).toHaveBeenLastCalledWith(
      "w1",
      expect.objectContaining({ dealId: null, firmaId: "fK", anteile: [{ dealId: "d1", betragCents: 50 }, { dealId: "d2", betragCents: 50 }] }),
      "u1",
      "TX"
    );
    expect(t.gehoertZu).toBe("aufgeteilt");
    expect(t.anteile.map((x: { betragCents: number }) => x.betragCents)).toEqual([51, 50]);
    const f = await fehlerVon(geldWerkzeug(ctx, "crm_ausgabe_buchen", { anteile: [{ auftrag: "d1", betragCents: 100 }], betragCents: 100, kategorie: "fuel", geldort: "oK" }));
    expect(f).toMatchObject({ code: "ZU_WENIG", message: "Zum Aufteilen braucht es mindestens zwei Aufträge." });
  });

  it("Zeiten: Minuten ab 08:00 Berlin am Auftragsdatum; vorhandene Zeiten nur mit Bestätigung dazu", async () => {
    m.zeitEintragenUndRechnen.mockResolvedValue({ zeitId: "t1", stufe: "done_unpaid", lohn: { gebucht: 1, gebuchtFuer: [], uebersprungen: [] }, altauftrag: false });
    const r = (await geldWerkzeug(ctx, "crm_zeiten_eintragen", { auftrag: "d1", person: "Imad", minuten: 360 })) as Record<string, unknown>;
    expect(m.zeitEintragenUndRechnen).toHaveBeenCalledWith(
      "w1",
      {
        dealId: "d1",
        employeeId: "p4",
        datum: "2026-12-03",
        startAt: new Date("2026-12-03T07:00:00.000Z"),
        endAt: new Date("2026-12-03T13:00:00.000Z"),
        pauseMinuten: 0,
        notiz: "über Claude eingetragen",
      },
      "u1",
      { bestaetigt: false },
      "TX"
    );
    expect(r.zeitId).toBe("t1");

    m.zeitenDerPerson.mockResolvedValue([{ id: "t0", minuten: 120 }]);
    const f = await fehlerVon(geldWerkzeug(ctx, "crm_zeiten_eintragen", { auftrag: "d1", person: "Imad", von: "08:00", bis: "12:00", dryRun: false }));
    expect(f.code).toBe("ZEITEN_VORHANDEN");
    expect(m.zeitEintragenUndRechnen).toHaveBeenCalledTimes(1);
    const unbekannt = await fehlerVon(geldWerkzeug(ctx, "crm_zeiten_eintragen", { auftrag: "d9", person: "Imad", minuten: 60 }));
    expect(unbekannt.code).toBe("AUFTRAG_UNBEKANNT");
  });

  it("Konto-Korrektur: Altsaldo stornieren mit Grund, Hinweis ohne Geldfluss", async () => {
    m.ledgerZeile = { employeeId: "p3", firmaId: "fK", basis: null };
    m.kontoBuchungKorrigieren.mockResolvedValue({ art: "altsaldo", neuId: null, storniert: 1 });
    const r = (await geldWerkzeug(ctx, "crm_konto_buchung_korrigieren", { buchungId: "u7", aktion: "stornieren", notiz: "war längst bezahlt", dryRun: false })) as Record<string, unknown>;
    expect(m.kontoBuchungKorrigieren).toHaveBeenCalledWith("w1", "u7", { aktion: "stornieren", gruppe: false }, "u1", "war längst bezahlt", "TX");
    expect(r.art).toBe("altsaldo");
    expect((r.warnungen as string[])[0]).toContain("kein Geld");
  });

  it("Lohn: nicht im Team ist ein Fehler; Stunden ohne Sätze nehmen die Sätze der Person; aktive Zeile wird korrigiert", async () => {
    m.teamLohnLesen.mockResolvedValue([{ employeeId: "p4", name: "Imad", rateWorkCents: 2000, rateDriveCents: 1500 }]);
    expect((await fehlerVon(geldWerkzeug(ctx, "crm_lohn_buchen", { auftrag: "d1", person: "Yusuf", pauschaleCents: 9000 }))).code).toBe("NICHT_IM_TEAM");

    m.lohnErneutBuchen.mockResolvedValue({ gebucht: true, spritgeld: false });
    const r = (await geldWerkzeug(ctx, "crm_lohn_buchen", { auftrag: "d1", person: "Imad", stunden: { arbeitMinuten: 300, fahrtMinuten: 60 } })) as Record<string, unknown>;
    expect(m.lohnErneutBuchen).toHaveBeenCalledWith(
      "w1",
      "d1",
      "p4",
      "u1",
      { bestaetigt: false, basis: { art: "stunden", arbeitMin: 300, fahrtMin: 60, satzArbeitCents: 2000, satzFahrtCents: 1500, herkunft: "manuell" } },
      "TX"
    );
    expect(r.aktion).toBe("gebucht");

    m.ladeLohnZeilen.mockResolvedValue([{ id: "l5", employeeId: "p4", quelle: "lohn" }]);
    const k = (await geldWerkzeug(ctx, "crm_lohn_buchen", { auftrag: "d1", person: "Imad", pauschaleCents: 9000, notiz: "laut Memo" })) as Record<string, unknown>;
    expect(m.lohnKorrigieren).toHaveBeenCalledWith("w1", "l5", { basis: { art: "pauschale", betragCents: 9000 } }, "u1", { notiz: "laut Memo" }, "TX");
    expect(k.aktion).toBe("korrigiert");

    // „ist gefahren“ bei schon gebuchtem Lohn: Lauf für das Spritgeld wie in der Akte.
    await geldWerkzeug(ctx, "crm_lohn_buchen", { auftrag: "d1", person: "Imad", istGefahren: true });
    expect(m.teamLohnSetzen).toHaveBeenCalledWith("w1", "d1", "p4", { istGefahren: true }, "TX");
    expect(m.lohnFuerAuftragBuchen).toHaveBeenCalledWith("w1", "d1", "u1", { bestaetigt: false }, "TX");
  });

  it("W2: nur istGefahren ohne Lohnzeile setzt nur den Schalter; Basis vor „Durchgeführt“ nur mit nachbuchen", async () => {
    m.teamLohnLesen.mockResolvedValue([{ employeeId: "p4", name: "Imad", rateWorkCents: 2000, rateDriveCents: 1500 }]);
    m.auftragStufenKategorie.mockResolvedValue("booked");
    const r = (await geldWerkzeug(ctx, "crm_lohn_buchen", { auftrag: "d1", person: "Imad", istGefahren: true })) as Record<string, unknown>;
    expect(r.aktion).toBe("nur „ist gefahren“ gesetzt");
    expect(m.teamLohnSetzen).toHaveBeenCalledWith("w1", "d1", "p4", { istGefahren: true }, "TX");
    expect(m.lohnErneutBuchen).not.toHaveBeenCalled();
    expect(m.lohnFuerAuftragBuchen).not.toHaveBeenCalled();

    const f = await fehlerVon(geldWerkzeug(ctx, "crm_lohn_buchen", { auftrag: "d1", person: "Imad", pauschaleCents: 9000 }));
    expect(f.code).toBe("NICHT_DURCHGEFUEHRT");
    expect(m.lohnErneutBuchen).not.toHaveBeenCalled();

    m.lohnErneutBuchen.mockResolvedValue({ gebucht: false, spritgeld: false, grund: "KEIN_SATZ" });
    const n = (await geldWerkzeug(ctx, "crm_lohn_buchen", { auftrag: "d1", person: "Imad", nachbuchen: true })) as Record<string, unknown>;
    expect(m.lohnErneutBuchen).toHaveBeenCalledTimes(1);
    expect((n.warnungen as string[]).join(" ")).toContain("noch nicht durchgeführt");
    expect(n.grundText).toBe("weder Satz noch Pauschale hinterlegt, kein Lohn gebucht");
  });

  it("K7: „ist gefahren“ aus bei gebuchtem Spritgeld sagt, dass es bleibt", async () => {
    m.teamLohnLesen.mockResolvedValue([{ employeeId: "p4", name: "Imad", rateWorkCents: 2000, rateDriveCents: 1500 }]);
    m.ladeLohnZeilen.mockResolvedValue([
      { id: "l5", employeeId: "p4", quelle: "lohn" },
      { id: "s5", employeeId: "p4", quelle: "spritgeld" },
    ]);
    const r = (await geldWerkzeug(ctx, "crm_lohn_buchen", { auftrag: "d1", person: "Imad", istGefahren: false })) as { warnungen: string[] };
    expect(r.warnungen.join(" ")).toContain("Spritgeld bleibt gebucht");
  });

  it("Auszahlung ohne firma: Warnung, wenn bei der anderen Firma auch etwas offen ist", async () => {
    m.offeneForderungen.mockImplementation(async (_ws: string, _p: string, firma: string) =>
      firma === "fK"
        ? [{ id: "k1", datum: "2026-12-01", offenCents: 5000, text: "Lohn", dealId: null, quelle: "lohn" }]
        : [{ id: "c1", datum: "2026-12-01", offenCents: 40000, text: "Lohn", dealId: null, quelle: "lohn" }]
    );
    m.auszahlungBuchen.mockResolvedValue({ ledgerId: "l1", vorschussCents: 15000 });
    const r = (await geldWerkzeug(ctx, "crm_auszahlung_buchen", { person: "Imad", betragCents: 20000, geldort: "Barkasse Kottke" })) as { warnungen: string[] };
    const text = r.warnungen.join(" ");
    expect(text).toContain("Achtung");
    expect(text).toContain("Ceylan Operations 40000 Cent");
    expect(text).toContain("gib firma an");
  });

  it("Auszahlung: ledgerId kommt aus der Rückgabe des Dienstes, nicht aus der xmin-Liste", async () => {
    m.auszahlungBuchen.mockResolvedValue({ ledgerId: "l42", vorschussCents: 0 });
    m.geschrieben = { ...LEER, zuordnungen: [{ id: "z", neu: false, auszahlungId: "l42", forderungId: "f1", betragCents: 20000 }] };
    const r = (await geldWerkzeug(ctx, "crm_auszahlung_buchen", { person: "Imad", betragCents: 20000, geldort: "oK" })) as { personen: { ledgerId: string; vorschussCents: number }[] };
    expect(r.personen[0]).toMatchObject({ ledgerId: "l42", vorschussCents: 0 });
    // Die Dubletten-Suche läuft auch in der Transaktion unter der Zuordnungssperre.
    expect(m.zuordnungenSperren).toHaveBeenCalledWith("TX", "w1", ["p4"], "fK");
    expect(m.auszahlungDubletten).toHaveBeenLastCalledWith("w1", expect.objectContaining({ employeeId: "p4" }), "TX");
  });

  it("Unerwarteter Fehler: allgemeine deutsche Meldung, keine Rohdaten", async () => {
    const spion = vi.spyOn(console, "error").mockImplementation(() => {});
    m.auszahlungBuchen.mockRejectedValue(new Error("deadlock detected"));
    const f = await fehlerVon(geldWerkzeug(ctx, "crm_auszahlung_buchen", { person: "Imad", betragCents: 100, geldort: "oK" }));
    expect(f.code).toBe("UNERWARTET");
    expect(String(f.message)).not.toContain("deadlock");
    expect(String(f.message)).toContain("ob etwas gebucht wurde");
    spion.mockRestore();
  });
});

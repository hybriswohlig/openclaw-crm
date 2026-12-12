import { describe, expect, it, vi } from "vitest";

// Kein Zugriff auf die Datenbank: jeder Zugriff auf `db` lässt den Test scheitern.
vi.mock("@/db", () => ({
  db: new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "then" || typeof prop === "symbol") return undefined;
        throw new Error(`@/db im Test benutzt (${String(prop)})`);
      },
    }
  ),
}));

import { quotationLineItems, quotations } from "@/db/schema/quotations";
import { PLAN5_FEHLER_TEXT, type Plan5Schalter } from "@/lib/angebot-wahl";
import { ergebnisMitEinsatz } from "@/lib/einsatz-fest";
import { ADRESSE_RISIKO_TEXT, ORT_STRECKE_TEXT, UNTER_SELBSTKOSTEN_TEXT } from "@/lib/kalkulation-p15";
import { UebersteuerungFehler } from "@/lib/kalkulation-versionen";
import { AngebotAngenommenError } from "./kva-annahme";
import { angebotAusVersionSchreiben, type AngebotsEingabe, type Quotation } from "./quotations";
import type { RechnerAntwort, RechnerErgebnis } from "./rechner/client";
import { rechnerAnfrageAus, type LeadDaten, type RechnerAnfrage } from "./rechner/eingabe";
import type { KalkulationsZeile } from "./rechner/kalkulation";
import {
  centSumme,
  EntwurfExistiertError,
  entwurfHolenOderAnlegen,
  entwurfNeuRechnen,
  sperren,
  uebersteuern,
  VersionsFehler,
  type Autor,
  type PaketOption,
  type VersionsSpeicher,
  type VersionsZeile,
} from "./kalkulation-versionen";

const MENSCH: Autor = { userId: "usr_1", quelle: "mensch" };
const AGENT: Autor = { userId: null, quelle: "agent" };

const lead = (zimmer: number): LeadDaten => ({
  von: "Böblingen", nach: null, etageVon: 0, etageNach: null, zugangVon: null, zugangNach: null,
  umzugsdatum: null, wohnflaecheQm: null, zimmer, tragestreckeVonM: null, tragestreckeNachM: null,
  halteverbot: false, packService: false, kartons: null, inventar: [],
});

const ergebnis = (festpreis = 1490): RechnerErgebnis => ({
  montageJePosition: true,
  preis: {
    festpreis, selbstkosten: 800, rundungEur: 10, margeWirksamProzent: 40, nichtKalkulierbarGrund: null,
    margeVorschlag: { prozent: 40, gruende: [{ text: "Basis", punkte: 40 }] },
  },
  kosten: {
    selbstkosten: 800,
    posten: [
      { key: "personal.arbeit", bezeichnung: "Personal Arbeit", menge: 10, einheit: "h", satz: 20, betrag: 200, formel: "10 Personenstunden × 20,00 €/h" },
      { key: "halteverbot", bezeichnung: "Halteverbotszone", menge: 1, einheit: "Zone", satz: 150, betrag: 150 },
    ],
  },
  volumen: { nettoCbm: 20 },
  tarif: { id: "t1", version: 3, marke: "kottke" },
  schaetzung: null,
});

const angebot = (felder: Partial<Quotation> = {}): Quotation =>
  ({ id: "q1", notes: "Klavier", isVariable: false, validUntil: null, lineItems: [], ...felder }) as Quotation;

function aufbau(start = "2026-11-05T09:00:00Z") {
  const zeilen: VersionsZeile[] = [];
  const kopie = <T>(x: T): T => structuredClone(x);
  let vorAnlegen: (() => void) | null = null;
  let beimAnhaengen: ((z: VersionsZeile) => void) | null = null;
  let jetzt = new Date(start);
  let antwort: RechnerAntwort = { ok: true, ergebnis: ergebnis() };
  let aktuellerLead = lead(3);
  const nachherJobs: Array<() => Promise<void>> = [];

  const speicher: VersionsSpeicher = {
    liste: async (ws, deal) => kopie(zeilen.filter((z) => z.workspaceId === ws && z.dealRecordId === deal).sort((a, b) => a.version - b.version)),
    lesen: async (ws, deal, v) => kopie(zeilen.find((z) => z.workspaceId === ws && z.dealRecordId === deal && z.version === v) ?? null),
    entwurf: async (ws, deal) => kopie(zeilen.find((z) => z.workspaceId === ws && z.dealRecordId === deal && z.status === "entwurf") ?? null),
    anlegen: vi.fn(async (z) => {
      if (vorAnlegen) { const f = vorAnlegen; vorAnlegen = null; f(); }
      if (zeilen.some((x) => x.dealRecordId === z.dealRecordId && x.status === "entwurf")) throw new EntwurfExistiertError();
      const neu: VersionsZeile = { ...kopie(z), id: `id_v${z.version}`, createdAt: jetzt, updatedAt: jetzt };
      zeilen.push(neu);
      return kopie(neu);
    }),
    aktualisieren: vi.fn(async (id, patch) => {
      const z = zeilen.find((x) => x.id === id);
      if (!z || z.status !== "entwurf") throw new VersionsFehler("UNGUELTIG", "Version ist bereits gesperrt.");
      const { overrides: _ignoriert, ...felder } = kopie(patch);
      Object.assign(z, felder, { updatedAt: jetzt });
      return kopie(z);
    }),
    anhaengen: vi.fn(async (id, u) => {
      const z = zeilen.find((x) => x.id === id);
      if (!z || z.status !== "entwurf") throw new VersionsFehler("UNGUELTIG", "Version ist bereits gesperrt.");
      z.overrides = [...z.overrides, kopie(u)];
      if (beimAnhaengen) { const f = beimAnhaengen; beimAnhaengen = null; f(z); }
      return kopie(z);
    }),
    sperrenUndAngebot: vi.fn(async (_ws, _deal, id, _angebot, kvItems, von, stand) => {
      const z = zeilen.find((x) => x.id === id && x.status === "entwurf");
      if (!z) throw new VersionsFehler("UNGUELTIG", "Version ist bereits gesperrt.");
      if (stand && z.overrides.length !== stand.uebersteuerungen) throw new VersionsFehler("UNGUELTIG", "Die Kalkulation wurde gerade geändert. Bitte erneut sperren.");
      if (stand?.schnappschuss) Object.assign(z, kopie(stand.schnappschuss), { error: null });
      Object.assign(z, { status: "gesperrt", kvItems: kopie(kvItems), priceCents: centSumme(kvItems), lockedAt: jetzt, lockedBy: von });
      return { version: kopie(z) };
    }),
  };

  const rechner = vi.fn(async () => antwort);
  const melde = vi.fn(async () => ({ ok: true as const }));
  const deps = {
    speicher,
    rechner,
    melde,
    jetzt: () => jetzt,
    ladeLead: vi.fn(async () => aktuellerLead),
    nachher: (f: () => Promise<void>) => { nachherJobs.push(f); },
    pruefeAnnahme: vi.fn(async () => undefined),
    hatPakete: vi.fn(async () => false),
    ladePaketHebel: vi.fn(async () => null),
    ladeAngebot: vi.fn(async (): Promise<Quotation | null> => null),
    ladeCache: vi.fn(async (): Promise<KalkulationsZeile | null> => null),
    nachSperren: vi.fn(async () => undefined),
    ladeSchalter: vi.fn(async (): Promise<Plan5Schalter> => ({ angebotAusKalkulation: false, tagespreise: false })),
    ladePaketOptionen: vi.fn(async (): Promise<PaketOption[]> => []),
    istKottke: vi.fn(async () => false),
    ladeBelegung: vi.fn(async () => ({ auftraege: [] as { datum: string; dealId: string; name: string }[], kapazitaet: [] })),
    ladeWunschtermine: vi.fn(async (): Promise<string[]> => []),
  };

  /** Gesperrte oder Entwurfs-Version direkt in den Speicher legen. */
  const lege = (version: number, felder: Partial<VersionsZeile> = {}): VersionsZeile => {
    const z: VersionsZeile = {
      id: `id_v${version}`, workspaceId: "ws", dealRecordId: "deal1", version, status: "gesperrt", pricingMode: "fest",
      referenceDate: "2026-11-01", inputs: [], overrides: [], rechnerRequest: rechnerAnfrageAus(lead(3), { heute: "2026-11-01" }),
      rechnerResult: ergebnis(), error: null, costLines: [], margin: null, priceCents: 149000, packagePrices: [], dayPrices: [], kvItems: [],
      tariff: { id: "t1", version: 3, marke: "kottke" }, vehicleBookingId: null, createdBy: null, createdAt: jetzt, updatedAt: jetzt,
      lockedAt: jetzt, lockedBy: "usr_1", sentAt: null, sentVia: null, ...felder,
    };
    zeilen.push(z);
    return kopie(z);
  };

  return {
    zeilen, deps, speicher, rechner, melde, lege, nachherJobs,
    setzeJetzt: (iso: string) => { jetzt = new Date(iso); },
    setzeAntwort: (a: RechnerAntwort) => { antwort = a; },
    setzeLead: (l: LeadDaten) => { aktuellerLead = l; },
    beimAnlegen: (f: () => void) => { vorAnlegen = f; },
    /** Simuliert einen zweiten Bot, der beim Anhängen dazwischenkommt. */
    beimAnhaengen: (f: (z: VersionsZeile) => void) => { beimAnhaengen = f; },
    alleNachher: async () => { for (const f of nachherJobs.splice(0)) await f(); },
  };
}

const ueberHalteverbot = { art: "zeile", key: "halteverbot", wert: 0, grund: "Kunde besorgt Halteverbot selbst" };
const fruehereUebersteuerung = {
  id: "u_alt", art: "marge" as const, key: "marge", rechnerwert: 40, wert: 45, grund: "Stammkunde",
  autor: { userId: "usr_1", quelle: "mensch" as const }, zeit: "2026-11-01T10:00:00.000Z", fotoRef: null,
};

describe("entwurfHolenOderAnlegen", () => {
  it("ohne Versionen: v1 Entwurf mit Bezugsdatum heute, Rechner einmal; zweiter Aufruf gibt denselben Entwurf zurück", async () => {
    const t = aufbau();
    const r = await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    expect(r.neu).toBe(true);
    expect(r.version).toMatchObject({
      version: 1, status: "entwurf", pricingMode: "fest", referenceDate: "2026-11-05", error: null, priceCents: 149000,
      createdBy: "usr_1", tariff: { id: "t1", version: 3, marke: "kottke" },
      margin: { vorschlagProzent: 40, gruende: [{ text: "Basis", punkte: 40 }], gewaehltProzent: null },
    });
    expect(r.version.rechnerRequest?.heute).toBe("2026-11-05");
    expect(r.version.costLines.map((z) => z.key)).toEqual(["personal.arbeit", "halteverbot"]);
    expect(r.version.inputs.length).toBeGreaterThan(0);
    expect(t.rechner).toHaveBeenCalledTimes(1);

    const zweiter = await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    expect(zweiter.neu).toBe(false);
    expect(zweiter.version.id).toBe(r.version.id);
    expect(t.rechner).toHaveBeenCalledTimes(1);
  });

  it("Speicher meldet EntwurfExistiertError (zweiter Bot war schneller): Ergebnis ist der vorhandene Entwurf (Review Focus 2)", async () => {
    const t = aufbau();
    t.beimAnlegen(() => { t.lege(1, { status: "entwurf", id: "id_fremd", lockedAt: null, lockedBy: null }); });
    const r = await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    expect(r).toMatchObject({ neu: false, version: { id: "id_fremd", status: "entwurf" } });
    expect(t.zeilen.filter((z) => z.status === "entwurf")).toHaveLength(1);
  });

  it("Entwurf-Konflikt, der andere Entwurf ist schon gesperrt: einmal mit der nächsten Nummer, sonst sauberer Fehler", async () => {
    const t = aufbau();
    const original = vi.mocked(t.speicher.anlegen).getMockImplementation()!;
    vi.mocked(t.speicher.anlegen).mockImplementationOnce(async () => {
      t.lege(1); // Gewinner hat v1 schon gesperrt
      throw new EntwurfExistiertError();
    });
    const r = await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    expect(r).toMatchObject({ neu: true, version: { version: 2, status: "entwurf" } });

    const t2 = aufbau();
    vi.mocked(t2.speicher.anlegen).mockRejectedValue(new EntwurfExistiertError());
    await expect(entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t2.deps)).rejects.toMatchObject({
      code: "UNGUELTIG", message: "Die Kalkulation wurde gerade geändert. Bitte erneut versuchen.",
    });
    expect(original).toBeDefined();
  });

  it("andere Fehler beim Anlegen werden weitergeworfen", async () => {
    const t = aufbau();
    vi.mocked(t.speicher.anlegen).mockRejectedValueOnce(new Error("DB weg"));
    await expect(entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps)).rejects.toThrow("DB weg");
  });

  it("nach gesperrten Versionen: Nummer max + 1, Übersteuerungen der letzten gesperrten Version", async () => {
    const t = aufbau();
    t.lege(1);
    t.lege(2, { overrides: [fruehereUebersteuerung] });
    const r = await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    expect(r.version.version).toBe(3);
    expect(r.version.overrides).toEqual([fruehereUebersteuerung]);
    expect(r.version.rechnerRequest?.marge_prozent).toBe("45");
    expect(r.version.margin?.gewaehltProzent).toBe(45);
  });

  it("nutzt die Live-Kalkulation, wenn Anfrage (ohne heute) und Tag gleich sind", async () => {
    const t = aufbau();
    const cacheErgebnis = ergebnis(1590);
    const cache = (heute: string, ws = "ws"): KalkulationsZeile => ({
      dealRecordId: "deal1", workspaceId: ws, inputHash: "h", request: rechnerAnfrageAus(lead(3), { heute }),
      result: cacheErgebnis, error: null, computedAt: new Date(),
    });
    t.deps.ladeCache.mockResolvedValueOnce(cache("2026-11-05"));
    const r = await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    expect(t.rechner).not.toHaveBeenCalled();
    expect(r.version.rechnerResult).toEqual(cacheErgebnis);
    expect(r.version.priceCents).toBe(159000);
  });

  it("Live-Kalkulation von gestern oder aus einem anderen Workspace wird nicht genutzt", async () => {
    for (const [heute, ws] of [["2026-11-04", "ws"], ["2026-11-05", "ws_fremd"]] as const) {
      const t = aufbau();
      t.deps.ladeCache.mockResolvedValueOnce({
        dealRecordId: "deal1", workspaceId: ws, inputHash: "h", request: rechnerAnfrageAus(lead(3), { heute }),
        result: ergebnis(1590), error: null, computedAt: new Date(),
      });
      await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
      expect(t.rechner).toHaveBeenCalledTimes(1);
    }
  });

  it("Deal mit Paketoptionen: Anfrage enthält die Hebel der aktiven Pakete", async () => {
    const t = aufbau();
    t.deps.hatPakete.mockResolvedValue(true);
    t.deps.ladePaketHebel.mockResolvedValue({ basis: [], komfort: ["montage", "halteverbot"] } as never);
    const r = await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    expect(t.deps.ladePaketHebel).toHaveBeenCalledWith("ws", "deal1");
    expect(JSON.parse(r.version.rechnerRequest?.paket_hebel as string)).toEqual({ basis: [], komfort: ["montage", "halteverbot"] });
  });

  it("Rechner nicht erreichbar beim Anlegen: Entwurf mit Fehler, ohne Ergebnis", async () => {
    const t = aufbau();
    t.setzeAntwort({ ok: false, fehler: "Rechner nicht erreichbar." });
    const r = await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    expect(r.version).toMatchObject({ version: 1, error: "Rechner nicht erreichbar.", rechnerResult: null, priceCents: null });
  });

  it("unbekannter Deal: NICHT_GEFUNDEN", async () => {
    const t = aufbau();
    t.deps.ladeLead.mockResolvedValueOnce(null as never);
    await expect(entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps)).rejects.toMatchObject({ code: "NICHT_GEFUNDEN", status: 404 });
  });
});

describe("uebersteuern", () => {
  it("an gesperrter v2 ohne Entwurf: v3 Entwurf mit allen Übersteuerungen von v2 plus der neuen, v2 unverändert (Review Focus 1)", async () => {
    const t = aufbau();
    t.lege(1);
    const v2 = t.lege(2, { overrides: [fruehereUebersteuerung] });
    const r = await uebersteuern("ws", "deal1", 2, ueberHalteverbot, MENSCH, t.deps);
    expect(r.neu).toBe(true);
    expect(r.version).toMatchObject({ version: 3, status: "entwurf" });
    expect(r.version.overrides).toHaveLength(v2.overrides.length + 1);
    expect(r.version.overrides[0]).toEqual(fruehereUebersteuerung);
    expect(r.version.overrides[1]).toMatchObject({
      art: "zeile", key: "halteverbot", wert: 0, rechnerwert: 150, grund: "Kunde besorgt Halteverbot selbst",
      autor: MENSCH, zeit: "2026-11-05T09:00:00.000Z", fotoRef: null,
    });
    expect(r.version.overrides[1].id).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.version.rechnerRequest?.zeilen_uebersteuerung).toEqual([{ key: "halteverbot", betrag: 0 }]);
    expect(t.zeilen.find((z) => z.version === 2)).toEqual(v2);

    // Mit vorhandenem Entwurf v3 landet die nächste Übersteuerung dort, keine v4.
    const zweite = await uebersteuern("ws", "deal1", 2, { art: "satz", key: "arbeit", wert: 22, grund: "Wochenende" }, MENSCH, t.deps);
    expect(zweite.neu).toBe(false);
    expect(zweite.version.version).toBe(3);
    expect(zweite.version.overrides).toHaveLength(3);
    expect(t.zeilen.map((z) => z.version)).toEqual([1, 2, 3]);
    expect(t.zeilen.find((z) => z.version === 2)).toEqual(v2);
  });

  it("Übersteuerungen werden nur angehängt, in Reihenfolge, die letzte gilt", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await uebersteuern("ws", "deal1", 1, { art: "marge", key: "marge", wert: 45, grund: "a" }, MENSCH, t.deps);
    const r = await uebersteuern("ws", "deal1", 1, { art: "marge", key: "marge", wert: 50, grund: "b" }, MENSCH, t.deps);
    expect(r.version.overrides.map((u) => u.wert)).toEqual([45, 50]);
    expect(r.version.rechnerRequest?.marge_prozent).toBe("50");
    expect(r.version.margin?.gewaehltProzent).toBe(50);
  });

  it("Rechner nicht erreichbar: error gesetzt, altes Ergebnis bleibt; Sperren → RECHNER_FEHLER ohne Quotation (Review Focus 3)", async () => {
    const t = aufbau();
    const { version: v1 } = await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    t.setzeAntwort({ ok: false, fehler: "Rechner nicht erreichbar." });
    const r = await uebersteuern("ws", "deal1", 1, ueberHalteverbot, MENSCH, t.deps);
    expect(r.version.error).toBe("Rechner nicht erreichbar.");
    expect(r.version.rechnerResult).toEqual(v1.rechnerResult);
    expect(r.version.overrides).toHaveLength(1);

    const fehler = await sperren("ws", "deal1", 1, MENSCH, {}, t.deps).catch((e: unknown) => e);
    expect(fehler).toBeInstanceOf(VersionsFehler);
    expect(fehler).toMatchObject({ code: "RECHNER_FEHLER", status: 409 });
    expect((fehler as Error).message).toMatch(/nicht erreichbar/);
    expect(t.speicher.sperrenUndAngebot).not.toHaveBeenCalled();
    expect(t.zeilen[0].status).toBe("entwurf");
  });

  it("meldet die Korrektur nach der Antwort: Rechnerwert vor der Änderung, neuer Wert; Meldefehler wirft nicht", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    t.melde.mockResolvedValue({ ok: false, fehler: "Rechner-Fehler (HTTP 500)." } as never);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await uebersteuern("ws", "deal1", 1, { ...ueberHalteverbot, fotoRef: "foto_9" }, MENSCH, t.deps);
    expect(t.melde).not.toHaveBeenCalled();
    expect(t.nachherJobs).toHaveLength(1);
    await expect(t.alleNachher()).resolves.toBeUndefined();
    expect(t.melde).toHaveBeenCalledTimes(1);
    expect(t.melde).toHaveBeenCalledWith(
      expect.objectContaining({
        crm_deal_record_id: "deal1", crm_version: 1, tarif_id: "t1", tarif_version: 3, marke: "kottke",
        regel: "zeile", zeile_key: "halteverbot", rechnerwert: 150, inhaberwert: 0,
        grund: "Kunde besorgt Halteverbot selbst", autor: "usr_1", foto_ref: "foto_9",
      })
    );
    const [meldung] = t.melde.mock.calls[0] as unknown as [{ eingaben: Record<string, unknown> }];
    expect(meldung.eingaben.zeilen_uebersteuerung).toBeUndefined();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("Agent ohne Nutzer meldet als autor \"agent\"; ein Wurf beim Melden bleibt im Hintergrund", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", AGENT, t.deps);
    t.melde.mockRejectedValue(new Error("kaputt") as never);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await uebersteuern("ws", "deal1", 1, { art: "marge", key: "marge", wert: 45, grund: "Regler" }, AGENT, t.deps);
    await uebersteuern("ws", "deal1", 1, { art: "satz", key: "arbeit", wert: 22, grund: "Wochenende" }, AGENT, t.deps);
    await sperren("ws", "deal1", 1, AGENT, {}, t.deps);
    await expect(t.alleNachher()).resolves.toBeUndefined();
    expect(t.melde).toHaveBeenCalledWith(expect.objectContaining({ autor: "agent", regel: "satz", inhaberwert: 22 }));
    expect(t.melde).toHaveBeenCalledWith(expect.objectContaining({ autor: "agent", regel: "marge", rechnerwert: 40, inhaberwert: 45 }));
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it("unbekannte Kostenzeile, fehlender Grund und unbekannte Version werden abgelehnt", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await expect(uebersteuern("ws", "deal1", 1, { ...ueberHalteverbot, key: "fahrzeug.sprinter@sixt-muc-ost.miete" }, MENSCH, t.deps)).rejects.toThrow(
      new UebersteuerungFehler("Unbekannte Kostenzeile: fahrzeug.sprinter@sixt-muc-ost.miete")
    );
    await expect(uebersteuern("ws", "deal1", 1, { ...ueberHalteverbot, grund: " " }, MENSCH, t.deps)).rejects.toThrow("Grund fehlt");
    await expect(uebersteuern("ws", "deal1", 9, ueberHalteverbot, MENSCH, t.deps)).rejects.toMatchObject({ code: "NICHT_GEFUNDEN", status: 404 });
    expect(t.zeilen[0].overrides).toEqual([]);
  });

  it("hängt atomar an und rechnet mit der Liste, die der Speicher zurückgibt (auch parallel angehängte)", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    t.beimAnhaengen((z) => {
      z.overrides.push({ ...fruehereUebersteuerung, id: "u_bot2", art: "satz", key: "arbeit", wert: 25, rechnerwert: 20 });
    });
    const r = await uebersteuern("ws", "deal1", 1, ueberHalteverbot, MENSCH, t.deps);
    expect(t.speicher.anhaengen).toHaveBeenCalledWith("id_v1", expect.objectContaining({ art: "zeile", key: "halteverbot" }));
    expect(vi.mocked(t.speicher.aktualisieren).mock.calls.at(-1)?.[1]).not.toHaveProperty("overrides");
    expect(r.version.overrides.map((u) => u.key)).toEqual(["halteverbot", "arbeit"]);
    expect(r.version.rechnerRequest).toMatchObject({ satz_arbeit: "25", zeilen_uebersteuerung: [{ key: "halteverbot", betrag: 0 }] });
  });

  it("Zurücknehmen (wert null) meldet keine Korrektur; die Marge meldet erst das Sperren, einmal, gegen den Vorschlag", async () => {
    const t = aufbau();
    // Ergebnis mit Inhaber-Marge 50 gerechnet, Vorschlag des Rechners 40.
    t.setzeAntwort({ ok: true, ergebnis: { ...ergebnis(1600), preis: { ...ergebnis(1600).preis!, margeWirksamProzent: 50 } } });
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    const r = await uebersteuern("ws", "deal1", 1, { art: "marge", key: "marge", wert: 45, grund: "Stammkunde" }, MENSCH, t.deps);
    expect(r.version.overrides[0].rechnerwert).toBe(40);
    await uebersteuern("ws", "deal1", 1, { art: "marge", key: "marge", wert: null, grund: "zurück" }, MENSCH, t.deps);
    await uebersteuern("ws", "deal1", 1, { art: "marge", key: "marge", wert: 47, grund: "Regler" }, MENSCH, t.deps);
    await uebersteuern("ws", "deal1", 1, { ...ueberHalteverbot, wert: null }, MENSCH, t.deps).catch(() => undefined);
    await t.alleNachher();
    expect(t.melde).not.toHaveBeenCalled();

    await sperren("ws", "deal1", 1, MENSCH, {}, t.deps);
    await t.alleNachher();
    expect(t.melde).toHaveBeenCalledTimes(1);
    expect(t.melde).toHaveBeenCalledWith(
      expect.objectContaining({ regel: "marge", zeile_key: "marge", rechnerwert: 40, inhaberwert: 47, grund: "Regler", crm_version: 1, autor: "usr_1" })
    );
  });

  it("Sperren ohne wirksame Marge-Übersteuerung meldet nichts", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await uebersteuern("ws", "deal1", 1, { art: "marge", key: "marge", wert: 45, grund: "Stammkunde" }, MENSCH, t.deps);
    await uebersteuern("ws", "deal1", 1, { art: "marge", key: "marge", wert: null, grund: "zurück" }, MENSCH, t.deps);
    await sperren("ws", "deal1", 1, MENSCH, {}, t.deps);
    await t.alleNachher();
    expect(t.melde).not.toHaveBeenCalled();
  });

  it("jede Übersteuerung meldet; die zweite derselben Zeile mit dem ursprünglichen Rechnerwert (R→X, dann R→Y)", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await uebersteuern("ws", "deal1", 1, ueberHalteverbot, MENSCH, t.deps);
    // Der Rechner liefert die übersteuerte Zeile jetzt mit dem Inhaberwert 0.
    t.setzeAntwort({ ok: true, ergebnis: { ...ergebnis(), kosten: { selbstkosten: 650, posten: [{ ...ergebnis().kosten!.posten![1], betrag: 0, quelle: "uebersteuert" }] } } });
    await uebersteuern("ws", "deal1", 1, { ...ueberHalteverbot, wert: 50, grund: "Halbe Zone" }, MENSCH, t.deps);
    const r = await uebersteuern("ws", "deal1", 1, { ...ueberHalteverbot, wert: 80, grund: "doch mehr" }, MENSCH, t.deps);
    await t.alleNachher();
    expect(t.melde.mock.calls.map((c) => { const m = (c as unknown[])[0] as { rechnerwert: number; inhaberwert: number }; return [m.rechnerwert, m.inhaberwert]; })).toEqual([
      [150, 0], [150, 50], [150, 80],
    ]);
    expect(r.version.overrides.map((u) => u.rechnerwert)).toEqual([150, 150, 150]);
  });

  it("Rücknahme einer Zeilen-Übersteuerung geht auch am Entwurf ohne Ergebnis", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await uebersteuern("ws", "deal1", 1, ueberHalteverbot, MENSCH, t.deps);
    t.zeilen[0].rechnerResult = null; // z. B. Entwurf neu angelegt, während der Rechner ausfiel
    const r = await uebersteuern("ws", "deal1", 1, { ...ueberHalteverbot, wert: null, grund: "zurück" }, MENSCH, t.deps);
    expect(r.version.overrides.map((u) => u.wert)).toEqual([0, null]);
    expect(r.version.rechnerRequest?.zeilen_uebersteuerung).toBeUndefined();
  });

  it("Zeilen-Übersteuerung ohne Ergebnis im Entwurf: Kalkulation liegt noch nicht vor", async () => {
    const t = aufbau();
    t.setzeAntwort({ ok: false, fehler: "Rechner nicht erreichbar." });
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await expect(uebersteuern("ws", "deal1", 1, ueberHalteverbot, MENSCH, t.deps)).rejects.toMatchObject({
      code: "RECHNER_FEHLER", message: "Die Kalkulation liegt noch nicht vor. Bitte zuerst neu rechnen.",
    });
  });

  it("Entwurf wird zwischen Lesen und Anhängen gesperrt: Übersteuerung landet im neuen Entwurf", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    const original = vi.mocked(t.speicher.anhaengen).getMockImplementation()!;
    vi.mocked(t.speicher.anhaengen).mockImplementationOnce(async (id, u) => {
      t.zeilen[0].status = "gesperrt";
      return original(id, u);
    });
    const r = await uebersteuern("ws", "deal1", 1, ueberHalteverbot, MENSCH, t.deps);
    expect(r).toMatchObject({ neu: true, version: { version: 2, status: "entwurf" } });
    expect(r.version.overrides.map((u) => u.key)).toEqual(["halteverbot"]);
    expect(t.zeilen[0].overrides).toEqual([]);
  });

  it("Entwurf wird nach dem Anhängen gesperrt: Ergebnis ist die gesperrte Version mit der Übersteuerung", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    const original = vi.mocked(t.speicher.aktualisieren).getMockImplementation()!;
    vi.mocked(t.speicher.aktualisieren).mockImplementationOnce(async (id, patch) => {
      t.zeilen[0].status = "gesperrt";
      return original(id, patch);
    });
    const r = await uebersteuern("ws", "deal1", 1, ueberHalteverbot, MENSCH, t.deps);
    expect(r.version).toMatchObject({ version: 1, status: "gesperrt" });
    expect(r.version.overrides.map((u) => u.key)).toEqual(["halteverbot"]);
  });

  it("Aufheben einer Zeilen-Übersteuerung geht auch, wenn der Rechner die Zeile nicht mehr liefert", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await uebersteuern("ws", "deal1", 1, ueberHalteverbot, MENSCH, t.deps);
    t.setzeAntwort({ ok: true, ergebnis: { ...ergebnis(), kosten: { selbstkosten: 800, posten: [] } } });
    await uebersteuern("ws", "deal1", 1, { art: "satz", key: "arbeit", wert: 22, grund: "x" }, MENSCH, t.deps);
    const r = await uebersteuern("ws", "deal1", 1, { ...ueberHalteverbot, wert: null }, MENSCH, t.deps);
    expect(r.version.overrides).toHaveLength(3);
    expect(r.version.rechnerRequest?.zeilen_uebersteuerung).toBeUndefined();
  });

  it("Folie 30 €, Kartons 80 €: Kostenzeile material_frei.0 nicht übersteuerbar, Entfernen der Folie lässt Kartons bei 80 € (Review 5)", async () => {
    const t = aufbau();
    // Der Rechner liefert das freie Material als Kostenzeilen nach Position.
    t.setzeAntwort({
      ok: true,
      ergebnis: {
        ...ergebnis(),
        kosten: {
          selbstkosten: 910,
          posten: [
            ...ergebnis().kosten!.posten!,
            { key: "material_frei.0", bezeichnung: "Folie", menge: 1, einheit: "pauschal", satz: 30, betrag: 30 },
            { key: "material_frei.1", bezeichnung: "Kartons", menge: 1, einheit: "pauschal", satz: 80, betrag: 80 },
          ],
        },
      },
    });
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await uebersteuern("ws", "deal1", 1, { art: "material_frei", key: "folie", wert: { bezeichnung: "Folie", betrag: 30 }, grund: "Foto" }, MENSCH, t.deps);
    await uebersteuern("ws", "deal1", 1, { art: "material_frei", key: "kartons", wert: { bezeichnung: "Kartons", betrag: 80 }, grund: "Foto" }, MENSCH, t.deps);

    await expect(
      uebersteuern("ws", "deal1", 1, { art: "zeile", key: "material_frei.0", wert: 5, grund: "Folie günstiger" }, MENSCH, t.deps)
    ).rejects.toThrow(new UebersteuerungFehler("Freies Material bitte über material_frei ändern, nicht über die Kostenzeile."));
    expect(t.speicher.anhaengen).toHaveBeenCalledTimes(2);

    const r = await uebersteuern("ws", "deal1", 1, { art: "material_frei", key: "folie", wert: null, grund: "doch keine Folie" }, MENSCH, t.deps);
    expect(r.version.rechnerRequest?.material_frei).toEqual([{ bezeichnung: "Kartons", betrag: 80 }]);
    expect(r.version.rechnerRequest?.zeilen_uebersteuerung).toBeUndefined();
    expect(r.version.overrides.some((u) => u.art === "zeile")).toBe(false);
  });

  it("Preis direkt unter den Selbstkosten braucht den Satz und speichert Nutzer, Zeit und Grund", async () => {
    const t = aufbau();
    const basis = ergebnis(1800);
    basis.preis = { ...basis.preis!, festpreis: 1800, selbstkosten: 1395.61 };
    basis.kosten = { ...basis.kosten!, selbstkosten: 1395.61 };
    t.setzeAntwort({ ok: true, ergebnis: basis });
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await expect(
      uebersteuern("ws", "deal1", 1, { art: "festpreis", key: "preis", wert: 980, grund: "Preis direkt eingegeben (980,00 €)" }, MENSCH, t.deps)
    ).rejects.toMatchObject({ code: "UNTER_SELBSTKOSTEN", message: UNTER_SELBSTKOSTEN_TEXT });
    const r = await uebersteuern(
      "ws",
      "deal1",
      1,
      { art: "festpreis", key: "preis", wert: 980, grund: `${UNTER_SELBSTKOSTEN_TEXT}. Preis direkt eingegeben (980,00 €)` },
      MENSCH,
      t.deps
    );
    const u = r.version.overrides.find((x) => x.art === "festpreis" && x.key === "preis");
    expect(u).toMatchObject({ wert: 980, autor: { userId: "usr_1", quelle: "mensch" } });
    expect(u?.grund).toContain(UNTER_SELBSTKOSTEN_TEXT);
    expect(u?.zeit).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(r.version.priceCents).toBe(98000);
  });

  it("Einsatz 3 × 6 h rechnet die Selbstkosten mit dem Satz und der KV nennt 3 Personen", async () => {
    const t = aufbau();
    const basis = ergebnis(1800);
    basis.team = { groesse: 6, quelle: "arbeitstag" };
    basis.preis = { ...basis.preis!, festpreis: 1800, selbstkosten: 1395.61 };
    basis.kosten = {
      selbstkosten: 1395.61,
      posten: [
        { key: "personal.arbeit", bezeichnung: "Personal Arbeit", menge: 35.3, einheit: "Std", satz: 32.5, betrag: 1147.25 },
        { key: "personal.fahrt", bezeichnung: "Personal Fahrt", menge: 11.11, einheit: "Std", satz: 15, betrag: 166.65 },
        { key: "fahrzeug.sprinter.miete", bezeichnung: "Sprinter kurz L2H2: Miete", menge: 2, einheit: "Tag", satz: 80, betrag: 160 },
      ],
    };
    basis.fahrtAufschluesselung = {
      anfahrt: { km: 5, min: 10, quelle: "google" },
      strecke: { km: 12, min: 80.8, quelle: "google" },
      rueckfahrt: { km: 5, min: 10, quelle: "google" },
      fahrten: 1,
      wege: 1,
      fahrtMin: 100.8,
    };
    t.setzeAntwort({ ok: true, ergebnis: basis });
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await expect(
      uebersteuern("ws", "deal1", 1, { art: "einsatz", key: "fest", wert: { personen: 3, stunden: 6, tage: 1, fahrzeuge: ["sprinter"], puffer: false }, grund: "Einsatz" }, AGENT, t.deps)
    ).rejects.toMatchObject({ code: "EINSATZ_NUR_MENSCH" });
    const r = await uebersteuern(
      "ws",
      "deal1",
      1,
      { art: "einsatz", key: "fest", wert: { personen: 3, stunden: 6, tage: 1, fahrzeuge: ["sprinter"], puffer: false }, grund: "Einsatz fest vorgegeben: 3 Personen × 6 h" },
      MENSCH,
      t.deps
    );
    expect(r.version.rechnerResult?.team?.groesse).toBe(6);
    const gezeigt = ergebnisMitEinsatz(r.version.rechnerResult!, { personen: 3, stunden: 6, tage: 1, fahrzeuge: ["sprinter"], puffer: false });
    expect(gezeigt.kosten?.selbstkosten).toBe(585 + 75.6 + 80);
    expect(gezeigt.team?.groesse).toBe(3);
    const gesperrt = await sperren("ws", "deal1", 1, MENSCH, {}, t.deps);
    const kv = vi.mocked(t.speicher.sperrenUndAngebot).mock.calls.at(-1)?.[4] as { description: string }[];
    expect(kv[0]?.description).toContain("3 Personen");
    expect(kv[0]?.description).not.toContain("6 Personen");
    expect(gesperrt.version.kvItems[0]?.description).toContain("3 Personen");
  });
});

describe("sperren", () => {
  it("sperrt den Entwurf: kv_items = Posten der Übernahme, price_cents = Cent-Summe, Nachlauf, Quotation nach dem Commit", async () => {
    const t = aufbau();
    t.deps.ladeAngebot.mockResolvedValue(angebot());
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    const r = await sperren("ws", "deal1", 1, MENSCH, {}, t.deps);

    expect(t.rechner).toHaveBeenCalledTimes(1); // frisch: keine zweite Rechnung
    expect(t.speicher.sperrenUndAngebot).toHaveBeenCalledTimes(1);
    const [ws, deal, id, eingabe, kvItems, von] = vi.mocked(t.speicher.sperrenUndAngebot).mock.calls[0];
    expect([ws, deal, id, von]).toEqual(["ws", "deal1", "id_v1", "usr_1"]);
    expect(eingabe).toMatchObject({ isVariable: false, notes: "Klavier", calculationAssumptions: { uebernommenVon: "mensch" } });
    expect(kvItems).toEqual(eingabe.lineItems.map((li) => ({ description: li.description, quantity: li.quantity, unitRate: Number(li.unitRate) })));
    const summe = kvItems.reduce((s, p) => s + Math.round(p.unitRate * 100) * p.quantity, 0);
    expect(summe).toBe(149000);

    expect(r.version).toMatchObject({ status: "gesperrt", priceCents: summe, lockedBy: "usr_1" });
    expect(r.version.kvItems).toEqual(kvItems);
    expect(r.quotation).toMatchObject({ id: "q1" });
    expect(r).toHaveProperty("gueltigkeitHinweis");
    expect(t.deps.nachSperren).toHaveBeenCalledWith("ws", "deal1", MENSCH);
    expect(vi.mocked(t.deps.nachSperren).mock.invocationCallOrder[0]).toBeGreaterThan(
      vi.mocked(t.speicher.sperrenUndAngebot).mock.invocationCallOrder[0]
    );
  });

  it("ohne Entladeadresse: 409 mit dem Bestätigungssatz, mit Grund sperrt Mensch und Agent und speichert die Bestätigung", async () => {
    const t = aufbau();
    t.setzeLead({ ...lead(3), auftragsart: "umzug" });
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await expect(sperren("ws", "deal1", 1, AGENT, {}, t.deps)).rejects.toMatchObject({
      code: "ADRESSE_FEHLT",
      status: 409,
      message: ADRESSE_RISIKO_TEXT,
    });
    await expect(sperren("ws", "deal1", 1, AGENT, { ohneAdresseBestaetigt: true }, t.deps)).rejects.toMatchObject({
      code: "ADRESSE_FEHLT",
      message: ADRESSE_RISIKO_TEXT,
    });
    await expect(sperren("ws", "deal1", 1, MENSCH, { ohneAdresseBestaetigt: true }, t.deps)).rejects.toMatchObject({
      code: "ADRESSE_FEHLT",
      message: ADRESSE_RISIKO_TEXT,
    });
    expect(t.speicher.sperrenUndAngebot).not.toHaveBeenCalled();

    const mensch = await sperren("ws", "deal1", 1, MENSCH, { ohneAdresseBestaetigt: true, adresseRisikoGrund: ADRESSE_RISIKO_TEXT }, t.deps);
    expect(mensch.version.overrides).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          art: "adresse_risiko",
          key: "kv",
          wert: true,
          grund: ADRESSE_RISIKO_TEXT,
          autor: MENSCH,
        }),
      ])
    );
    const eingabe = vi.mocked(t.speicher.sperrenUndAngebot).mock.calls[0][3];
    expect(eingabe.documentDetails?.adresseRisiko).toMatchObject({
      userId: "usr_1",
      quelle: "mensch",
      grund: ADRESSE_RISIKO_TEXT,
    });
    expect(eingabe.documentDetails?.adresseRisiko?.zeit).toEqual(expect.any(String));

    const t2 = aufbau();
    t2.setzeLead({ ...lead(3), auftragsart: "umzug" });
    await entwurfHolenOderAnlegen("ws", "deal1", AGENT, t2.deps);
    const agent = await sperren(
      "ws",
      "deal1",
      1,
      AGENT,
      { ohneAdresseBestaetigt: true, adresseRisikoGrund: "Beladeadresse kommt vom Kunden nach" },
      t2.deps
    );
    expect(agent.version.overrides).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ art: "adresse_risiko", key: "kv", wert: true, grund: "Beladeadresse kommt vom Kunden nach", autor: AGENT }),
      ])
    );
    expect(vi.mocked(t2.speicher.sperrenUndAngebot).mock.calls[0][3].documentDetails?.adresseRisiko).toMatchObject({
      userId: null,
      quelle: "agent",
      grund: "Beladeadresse kommt vom Kunden nach",
    });
  });

  it("Review I1: Adressen nur aus dem Chat sind unbestätigt: Agent 409, Mensch erst nach Rückfrage", async () => {
    const t = aufbau();
    t.setzeLead({ ...lead(3), von: null, auftragsart: "umzug", chatAdressen: { von: "70372 Stuttgart", nach: "71032 Böblingen", quelleVon: "erkennung", quelleNach: "erkennung" } });
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await expect(sperren("ws", "deal1", 1, AGENT, { ohneAdresseBestaetigt: true }, t.deps)).rejects.toMatchObject({
      code: "ADRESSE_FEHLT",
      message: expect.stringContaining("aus dem Chat"),
    });
    await expect(sperren("ws", "deal1", 1, MENSCH, {}, t.deps)).rejects.toMatchObject({ code: "ADRESSE_FEHLT" });
    await sperren("ws", "deal1", 1, MENSCH, { ohneAdresseBestaetigt: true }, t.deps);
    expect(t.speicher.sperrenUndAngebot).toHaveBeenCalledTimes(1);
  });

  it("Review I1: nach „Ins Lead übernehmen“ (Adresse im Lead) ohne Rückfrage", async () => {
    const t = aufbau();
    t.setzeLead({ ...lead(3), von: "70372 Stuttgart", nach: "71032 Böblingen", auftragsart: "umzug" });
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await sperren("ws", "deal1", 1, AGENT, {}, t.deps);
    expect(t.speicher.sperrenUndAngebot).toHaveBeenCalledTimes(1);
  });

  it("nur Orte: Strecke von Ortsmitte zu Ortsmitte statt 0 km, ein Klick, der KV nennt den Ort", async () => {
    const t = aufbau();
    const orte = vi.fn(async () => ({ km: 18.4, minuten: 22 }));
    t.setzeLead({ ...lead(3), von: "Unterreichenbach", nach: "Unterhaugstett", auftragsart: "umzug" });
    const echo = async (a: RechnerAnfrage): Promise<RechnerAntwort> => ({
      ok: true,
      ergebnis: {
        ...ergebnis(),
        fahrtAufschluesselung: {
          anfahrt: { km: 10, min: 12, quelle: "angenommen" },
          strecke: { km: Number(a.strecke_km), min: Number(a.strecke_min), quelle: "manuell" },
          rueckfahrt: { km: 10, min: 12, quelle: "angenommen" },
          fahrten: 1,
          wege: 1,
          fahrtMin: Number(a.strecke_min),
        },
      },
    });
    t.rechner.mockImplementation(echo as () => Promise<RechnerAntwort>);
    const opts = { ...t.deps, ortsstrecke: orte };
    const entwurf = await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, opts);
    expect(orte).toHaveBeenCalledWith("Unterreichenbach, Deutschland", "Unterhaugstett, Deutschland");
    expect(entwurf.version.rechnerRequest).toMatchObject({ strecke_km: "18.4", strecke_min: "22" });
    expect(entwurf.version.rechnerResult?.fahrtAufschluesselung?.strecke).toMatchObject({ km: 18.4, min: 22 });

    await expect(sperren("ws", "deal1", 1, MENSCH, {}, opts)).rejects.toMatchObject({
      code: "ORT_STRECKE",
      message: ORT_STRECKE_TEXT,
    });
    const gesperrt = await sperren("ws", "deal1", 1, MENSCH, { ortStreckeBestaetigt: true }, opts);
    expect(gesperrt.version.overrides).toEqual(
      expect.arrayContaining([expect.objectContaining({ art: "adresse_risiko", key: "kv", wert: true, grund: ORT_STRECKE_TEXT })])
    );
    expect(vi.mocked(t.speicher.sperrenUndAngebot).mock.calls[0][3].documentDetails?.adresseRisiko).toMatchObject({
      grund: ORT_STRECKE_TEXT,
      quelle: "mensch",
    });

    const agent = aufbau();
    agent.setzeLead({ ...lead(3), von: "Unterreichenbach", nach: "Unterhaugstett", auftragsart: "umzug" });
    agent.rechner.mockImplementation(echo as () => Promise<RechnerAntwort>);
    await entwurfHolenOderAnlegen("ws", "deal1", AGENT, { ...agent.deps, ortsstrecke: async () => ({ km: 18.4, minuten: 22 }) });
    await sperren("ws", "deal1", 1, AGENT, {}, { ...agent.deps, ortsstrecke: async () => ({ km: 18.4, minuten: 22 }) });
    expect(agent.speicher.sperrenUndAngebot).toHaveBeenCalledTimes(1);

    const ohneOrt = aufbau();
    ohneOrt.setzeLead({ ...lead(3), von: null, nach: "Unterhaugstett", auftragsart: "umzug" });
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, ohneOrt.deps);
    await expect(sperren("ws", "deal1", 1, MENSCH, { ortStreckeBestaetigt: true }, ohneOrt.deps)).rejects.toMatchObject({
      code: "ADRESSE_FEHLT",
      message: ADRESSE_RISIKO_TEXT,
    });
  });

  it("Agent: Übernahme als agent vermerkt", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", AGENT, t.deps);
    await sperren("ws", "deal1", 1, AGENT, {}, t.deps);
    const eingabe = vi.mocked(t.speicher.sperrenUndAngebot).mock.calls[0][3];
    expect(eingabe.calculationAssumptions).toMatchObject({ uebernommenVon: "agent" });
  });

  it("veralteter Entwurf (vom 03.11., Lead seither geändert): genau eine neue Rechnung, gesperrt wird das neue Ergebnis vom 05.11.", async () => {
    const t = aufbau("2026-11-03T09:00:00Z");
    const { version: alt } = await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    expect(alt.referenceDate).toBe("2026-11-03");
    t.setzeLead(lead(4));
    t.setzeJetzt("2026-11-05T09:00:00Z");
    t.setzeAntwort({ ok: true, ergebnis: ergebnis(1690) });
    t.rechner.mockClear();

    const r = await sperren("ws", "deal1", 1, MENSCH, {}, t.deps);
    expect(t.rechner).toHaveBeenCalledTimes(1);
    expect(r.version).toMatchObject({ status: "gesperrt", referenceDate: "2026-11-05", priceCents: 169000 });
    expect(r.version.rechnerRequest?.heute).toBe("2026-11-05");
    expect(r.version.rechnerResult?.preis?.festpreis).toBe(1690);
    expect(vi.mocked(t.speicher.sperrenUndAngebot).mock.calls[0][3].fixedPrice).toBe("1690");
  });

  it("parallel angehängte Übersteuerung nach der Neuberechnung: Sperren vergleicht mit der aktuellen Liste und rechnet neu", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await uebersteuern("ws", "deal1", 1, ueberHalteverbot, MENSCH, t.deps);
    // Zweiter Bot hat angehängt, sein Ergebnis ist noch nicht geschrieben: Liste hat eine mehr als das Ergebnis.
    t.zeilen[0].overrides.push({ ...fruehereUebersteuerung, id: "u_bot2", art: "satz", key: "arbeit", wert: 25, rechnerwert: 20 });
    t.rechner.mockClear();

    const r = await sperren("ws", "deal1", 1, MENSCH, {}, t.deps);
    expect(t.rechner).toHaveBeenCalledTimes(1);
    expect(r.version.rechnerRequest).toMatchObject({ satz_arbeit: "25", zeilen_uebersteuerung: [{ key: "halteverbot", betrag: 0 }] });
    expect(vi.mocked(t.speicher.sperrenUndAngebot).mock.calls[0][6]).toMatchObject({ uebersteuerungen: 2 });
  });

  it("Übersteuerung kommt während der Neuberechnung beim Sperren dazu: noch einmal gerechnet, gesperrt mit der aktuellen Liste", async () => {
    const t = aufbau("2026-11-03T09:00:00Z");
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    t.setzeJetzt("2026-11-05T09:00:00Z");
    const original = vi.mocked(t.speicher.aktualisieren).getMockImplementation()!;
    vi.mocked(t.speicher.aktualisieren).mockImplementationOnce(async (id, patch) => {
      t.zeilen[0].overrides.push({ ...fruehereUebersteuerung, id: "u_bot2" });
      return original(id, patch);
    });
    t.rechner.mockClear();
    const r = await sperren("ws", "deal1", 1, MENSCH, {}, t.deps);
    expect(t.rechner).toHaveBeenCalledTimes(2);
    expect(r.version.rechnerRequest?.marge_prozent).toBe("45");
    expect(vi.mocked(t.speicher.sperrenUndAngebot).mock.calls[0][6]).toMatchObject({ uebersteuerungen: 1 });
  });

  it("späte Neuberechnung landet zwischen Frischeprüfung und Sperre: gesperrte Zeile trägt den Stand, aus dem kv_items stammen (I1)", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await uebersteuern("ws", "deal1", 1, ueberHalteverbot, MENSCH, t.deps);
    const gepreist = structuredClone(t.zeilen[0]);
    const original = vi.mocked(t.speicher.sperrenUndAngebot).getMockImplementation()!;
    vi.mocked(t.speicher.sperrenUndAngebot).mockImplementationOnce(async (...args) => {
      // Ein älterer Lauf schreibt sein Ergebnis noch (status ist entwurf, Anzahl gleich).
      Object.assign(t.zeilen[0], {
        rechnerRequest: { alt: "ja" }, rechnerResult: ergebnis(999), costLines: [], margin: null, inputs: [], referenceDate: "2026-11-04", error: "alt",
      });
      return original(...args);
    });
    const r = await sperren("ws", "deal1", 1, MENSCH, {}, t.deps);
    expect(r.version).toMatchObject({
      status: "gesperrt", priceCents: 149000, referenceDate: "2026-11-05", error: null,
      rechnerRequest: gepreist.rechnerRequest, rechnerResult: gepreist.rechnerResult, costLines: gepreist.costLines,
      margin: gepreist.margin, inputs: gepreist.inputs, tariff: gepreist.tariff, packagePrices: gepreist.packagePrices,
    });
    expect(vi.mocked(t.speicher.sperrenUndAngebot).mock.calls[0][6]?.schnappschuss?.rechnerRequest).toEqual(gepreist.rechnerRequest);
  });

  it("Ergebnis ohne Montage-Echo: einmal neu gerechnet; liefert der Rechner weiter kein Echo, wird trotzdem gesperrt", async () => {
    const t = aufbau();
    const { montageJePosition: _echo, ...ohneEcho } = ergebnis();
    t.setzeAntwort({ ok: true, ergebnis: ohneEcho });
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    t.rechner.mockClear();
    const r = await sperren("ws", "deal1", 1, MENSCH, {}, t.deps);
    expect(t.rechner).toHaveBeenCalledTimes(1);
    expect(r.version.status).toBe("gesperrt");
  });

  it("nur das Datum ist alt: neu gerechnet, weil die Eilregel vom Tag abhängt", async () => {
    const t = aufbau("2026-11-03T09:00:00Z");
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    t.setzeJetzt("2026-11-05T09:00:00Z");
    await sperren("ws", "deal1", 1, MENSCH, {}, t.deps);
    expect(t.rechner).toHaveBeenCalledTimes(2);
  });

  it("Kundenannahme: AngebotAngenommenError kommt unverändert heraus, Version bleibt Entwurf (Review Focus 4)", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    const annahme = new AngebotAngenommenError();
    t.deps.pruefeAnnahme.mockRejectedValueOnce(annahme);
    await expect(sperren("ws", "deal1", 1, MENSCH, {}, t.deps)).rejects.toBe(annahme);
    expect(t.speicher.sperrenUndAngebot).not.toHaveBeenCalled();
    expect(t.zeilen[0].status).toBe("entwurf");
  });

  it("Annahme kommt während der Neuberechnung: Vorprüfung bestanden, die Sperr-Transaktion lehnt ab; kein Nachlauf (Review 2)", async () => {
    const t = aufbau("2026-11-03T09:00:00Z");
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    t.setzeJetzt("2026-11-05T09:00:00Z"); // Bezugsdatum alt → Sperren rechnet neu
    const annahme = new AngebotAngenommenError();
    vi.mocked(t.speicher.sperrenUndAngebot).mockRejectedValueOnce(annahme);
    await expect(sperren("ws", "deal1", 1, MENSCH, {}, t.deps)).rejects.toBe(annahme);
    expect(t.deps.pruefeAnnahme).toHaveBeenCalledTimes(1);
    expect(t.rechner).toHaveBeenCalledTimes(2);
    expect(t.deps.nachSperren).not.toHaveBeenCalled();
    expect(t.zeilen[0].status).toBe("entwurf");
  });

  it("ohne Schalter: Paketoptionen → PAKETE; Stunden-KV beim Agenten → STUNDEN_NUR_MENSCH; Stunden-Version → STUNDEN; nichts gesperrt", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    t.deps.hatPakete.mockResolvedValueOnce(true);
    await expect(sperren("ws", "deal1", 1, MENSCH, {}, t.deps)).rejects.toMatchObject({
      code: "PAKETE", status: 409, message: "Sperren mit Paketpreisen kommt später. Bis dahin den Preis über die Paketpreise pflegen.",
    });

    // Ein Agent verwandelt einen Stunden-KV nie in einen Festpreis, auch nicht mit Bestätigung
    // (Plan 5b, Entscheidung 5 und 14: eigener Code statt STUNDEN, Text aus der einen Regel).
    t.deps.ladeAngebot.mockResolvedValueOnce(angebot({ isVariable: true }));
    await expect(sperren("ws", "deal1", 1, AGENT, { modusWechselBestaetigt: true }, t.deps)).rejects.toMatchObject({
      code: "STUNDEN_NUR_MENSCH", status: 409, message: PLAN5_FEHLER_TEXT.STUNDEN_NUR_MENSCH,
    });

    // pricing_mode "stunden" an der Version sperrt ohne Firmen-Schalter niemand, auch kein Mensch.
    t.zeilen[0].pricingMode = "stunden";
    await expect(sperren("ws", "deal1", 1, MENSCH, {}, t.deps)).rejects.toMatchObject({ code: "STUNDEN" });
    expect(t.speicher.sperrenUndAngebot).not.toHaveBeenCalled();
    expect(t.deps.pruefeAnnahme).not.toHaveBeenCalled();
  });

  it("Mensch mit vorhandenem Stunden-KV: ohne Bestätigung MODUSWECHSEL (kein stiller Wechsel), mit Bestätigung Festpreis, Notizen bleiben", async () => {
    const t = aufbau();
    t.deps.ladeAngebot.mockResolvedValue(angebot({ isVariable: true, notes: "Klavier" }));
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await expect(sperren("ws", "deal1", 1, MENSCH, {}, t.deps)).rejects.toMatchObject({
      code: "MODUSWECHSEL", status: 409, message: PLAN5_FEHLER_TEXT.MODUSWECHSEL,
    });
    expect(t.speicher.sperrenUndAngebot).not.toHaveBeenCalled();

    const r = await sperren("ws", "deal1", 1, MENSCH, { modusWechselBestaetigt: true }, t.deps);
    expect(r.version.status).toBe("gesperrt");
    const eingabe = vi.mocked(t.speicher.sperrenUndAngebot).mock.calls[0][3];
    expect(eingabe).toMatchObject({ fixedPrice: "1490", isVariable: false, notes: "Klavier" });
  });

  it("Kalkulationskarte (nurMarge) schreibt bewusst einen Festpreis: gilt für einen Menschen als bestätigt", async () => {
    const t = aufbau();
    t.deps.ladeAngebot.mockResolvedValue(angebot({ isVariable: true }));
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    expect((await sperren("ws", "deal1", 1, MENSCH, { nurMarge: true }, t.deps)).version.status).toBe("gesperrt");
  });

  it("nur Spanne: ohne Bestätigung SPANNE mit dem heutigen Text, mit Bestätigung die Obergrenze", async () => {
    const t = aufbau();
    t.setzeAntwort({ ok: true, ergebnis: { ...ergebnis(), schaetzung: { festpreisVon: 1200, festpreisBis: 1800, annahmen: [] } } });
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await expect(sperren("ws", "deal1", 1, MENSCH, {}, t.deps)).rejects.toMatchObject({
      code: "SPANNE", status: 409, message: "Nur eine Spanne vorhanden. Obergrenze übernehmen? (bestaetigtSpanne)",
    });
    const r = await sperren("ws", "deal1", 1, MENSCH, { bestaetigtSpanne: true }, t.deps);
    expect(r.version.priceCents).toBe(180000);
  });

  it("andere Ablehnung der Übernahme (kein Preis) → UNGUELTIG mit ihrem Text", async () => {
    const t = aufbau();
    t.setzeAntwort({ ok: true, ergebnis: { preis: { festpreis: null, nichtKalkulierbarGrund: "Keine Arbeit erfasst" } } });
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    await expect(sperren("ws", "deal1", 1, MENSCH, {}, t.deps)).rejects.toMatchObject({
      code: "UNGUELTIG", status: 400, message: "Kein Preis kalkulierbar: Keine Arbeit erfasst",
    });
  });

  it("erwarteter Preis weicht nach der Neuberechnung ab: PREIS_GEAENDERT (409), nichts gesperrt", async () => {
    const t = aufbau("2026-11-03T09:00:00Z");
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    t.setzeJetzt("2026-11-05T09:00:00Z");
    t.setzeAntwort({ ok: true, ergebnis: ergebnis(1690) });
    await expect(sperren("ws", "deal1", 1, MENSCH, { erwartetPreisCent: 149000 }, t.deps)).rejects.toMatchObject({
      code: "PREIS_GEAENDERT", status: 409, message: "Der Preis hat sich beim Neurechnen geändert. Bitte prüfen und erneut sperren.",
    });
    expect(t.speicher.sperrenUndAngebot).not.toHaveBeenCalled();
    expect(t.deps.nachSperren).not.toHaveBeenCalled();
    expect(t.zeilen[0]).toMatchObject({ status: "entwurf", priceCents: 169000 });
  });

  it("erwarteter Preis gleich: gesperrt; ohne das Feld wie bisher", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    const r = await sperren("ws", "deal1", 1, MENSCH, { erwartetPreisCent: 149000 }, t.deps);
    expect(r.version).toMatchObject({ status: "gesperrt", priceCents: 149000 });
  });

  it("zwei Sperren gleichzeitig (Doppelklick, zwei Tabs): eine gelingt, die andere UNGUELTIG (400) mit bekanntem Text (Review Focus 5)", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    const ergebnisse = await Promise.allSettled([
      sperren("ws", "deal1", 1, MENSCH, { erwartetPreisCent: 149000 }, t.deps),
      sperren("ws", "deal1", 1, MENSCH, { erwartetPreisCent: 149000 }, t.deps),
    ]);
    const ok = ergebnisse.filter((e) => e.status === "fulfilled");
    const fehler = ergebnisse.filter((e): e is PromiseRejectedResult => e.status === "rejected");
    expect(ok).toHaveLength(1);
    expect(fehler).toHaveLength(1);
    expect(fehler[0].reason).toBeInstanceOf(VersionsFehler);
    expect(fehler[0].reason).toMatchObject({ code: "UNGUELTIG", status: 400 });
    expect([
      "Version v1 ist bereits gesperrt.",
      "Version ist bereits gesperrt.",
      "Die Kalkulation wurde gerade geändert. Bitte erneut sperren.",
    ]).toContain(fehler[0].reason.message);
    expect(t.zeilen.filter((z) => z.status === "gesperrt")).toHaveLength(1);
    expect(t.deps.nachSperren).toHaveBeenCalledTimes(1);
  });

  it("gesperrte Version lässt sich nicht noch einmal sperren", async () => {
    const t = aufbau();
    t.lege(1);
    await expect(sperren("ws", "deal1", 1, MENSCH, {}, t.deps)).rejects.toMatchObject({ code: "UNGUELTIG", message: "Version v1 ist bereits gesperrt." });
  });

  const fahrzeugAlt = "fahrzeug.sprinter@alte-station.miete";
  const fahrzeugNeu = "fahrzeug.sprinter@sixt-muc-ost.miete";
  const zeile = (key: string, wert: number | null, id: string) => ({
    id, art: "zeile" as const, key, rechnerwert: 136.5, wert, grund: "Sonderpreis",
    autor: MENSCH, zeit: "2026-11-05T10:00:00.000Z", fotoRef: null,
  });

  it("verwaiste Fahrzeug-Übersteuerung → UEBERSTEUERUNG_VERWAIST, nach Übertragen auf den Kandidaten erlaubt", async () => {
    const t = aufbau();
    const basis = ergebnis();
    basis.kosten!.posten!.push({
      key: fahrzeugNeu, bezeichnung: "Sprinter: Miete", menge: 1, einheit: "Tag", satz: 136.5, betrag: 136.5,
    });
    t.setzeAntwort({ ok: true, ergebnis: basis });
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    t.zeilen[0].overrides.push(zeile(fahrzeugAlt, 100, "u_fz"));

    await expect(sperren("ws", "deal1", 1, MENSCH, {}, t.deps)).rejects.toMatchObject({
      code: "UEBERSTEUERUNG_VERWAIST",
      status: 409,
      message: PLAN5_FEHLER_TEXT.UEBERSTEUERUNG_VERWAIST,
    });
    expect(t.speicher.sperrenUndAngebot).not.toHaveBeenCalled();
    expect(t.zeilen[0].status).toBe("entwurf");

    t.zeilen[0].overrides = [zeile(fahrzeugNeu, 100, "u_fz")];
    const r = await sperren("ws", "deal1", 1, MENSCH, {}, t.deps);
    expect(r.version.status).toBe("gesperrt");
    expect(r.version.rechnerRequest?.zeilen_uebersteuerung).toEqual([{ key: fahrzeugNeu, betrag: 100 }]);
  });

  it("gelöschte Zeilen-Übersteuerung (wert null) blockiert das Sperren nicht", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    t.zeilen[0].overrides.push(zeile(fahrzeugAlt, 100, "u_fz"), zeile(fahrzeugAlt, null, "u_weg"));
    const r = await sperren("ws", "deal1", 1, MENSCH, {}, t.deps);
    expect(r.version.status).toBe("gesperrt");
    expect(t.speicher.sperrenUndAngebot).toHaveBeenCalledTimes(1);
  });
});

describe("entwurfNeuRechnen", () => {
  it("veralteter Entwurf (Datum von gestern): neu gerechnet mit Bezugsdatum heute", async () => {
    const t = aufbau("2026-11-04T09:00:00Z");
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    t.setzeJetzt("2026-11-05T09:00:00Z");
    t.setzeAntwort({ ok: true, ergebnis: ergebnis(1690) });
    t.rechner.mockClear();
    const r = await entwurfNeuRechnen("ws", "deal1", 1, MENSCH, t.deps);
    expect(r.gerechnet).toBe(true);
    expect(t.rechner).toHaveBeenCalledTimes(1);
    expect(r.version).toMatchObject({ status: "entwurf", referenceDate: "2026-11-05", priceCents: 169000, error: null });
    expect(r.version.rechnerRequest?.heute).toBe("2026-11-05");
  });

  it("Lead geändert oder Ergebnis ohne Echo: neu gerechnet", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    t.setzeLead(lead(4));
    expect((await entwurfNeuRechnen("ws", "deal1", 1, MENSCH, t.deps)).gerechnet).toBe(true);
    const { montageJePosition: _echo, ...ohneEcho } = ergebnis();
    t.zeilen[0].rechnerResult = ohneEcho;
    expect((await entwurfNeuRechnen("ws", "deal1", 1, MENSCH, t.deps)).gerechnet).toBe(true);
  });

  it("aktueller Entwurf ohne Fehler: unverändert, kein Rechner, nichts geschrieben", async () => {
    const t = aufbau();
    const { version: vorher } = await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    t.rechner.mockClear();
    const r = await entwurfNeuRechnen("ws", "deal1", 1, MENSCH, t.deps);
    expect(r).toEqual({ version: vorher, gerechnet: false });
    expect(t.rechner).not.toHaveBeenCalled();
    expect(t.speicher.aktualisieren).not.toHaveBeenCalled();
  });

  it("Entwurf mit Rechnerfehler: neu gerechnet, auch wenn die Anfrage gleich ist", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    t.zeilen[0].error = "Rechner nicht erreichbar.";
    const r = await entwurfNeuRechnen("ws", "deal1", 1, MENSCH, t.deps);
    expect(r).toMatchObject({ gerechnet: true, version: { error: null } });
  });

  it("gesperrte Version: UNGUELTIG (400), unbekannte: NICHT_GEFUNDEN", async () => {
    const t = aufbau();
    t.lege(1);
    await expect(entwurfNeuRechnen("ws", "deal1", 1, MENSCH, t.deps)).rejects.toMatchObject({
      code: "UNGUELTIG", status: 400, message: "Nur ein Entwurf kann neu gerechnet werden.",
    });
    await expect(entwurfNeuRechnen("ws", "deal1", 5, MENSCH, t.deps)).rejects.toMatchObject({ code: "NICHT_GEFUNDEN" });
    expect(t.rechner).not.toHaveBeenCalled();
  });

  it("Paket-Deal: rechnet mit den Hebeln der Pakete und behält die Paketpreise", async () => {
    const t = aufbau();
    const hebel = { basis: [], komfort: ["montage" as const] };
    t.deps.hatPakete.mockResolvedValue(true);
    t.deps.ladePaketHebel.mockResolvedValue(hebel as never);
    const mitPaketen = { ...ergebnis(), paketpreise: [{ slug: "basis", festpreis: 1290, selbstkosten: 700 }, { slug: "komfort", festpreis: 1490, selbstkosten: 800 }] };
    t.setzeAntwort({ ok: true, ergebnis: mitPaketen });
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    t.rechner.mockClear();

    // Mit denselben Hebeln aktuell: nichts zu tun.
    expect((await entwurfNeuRechnen("ws", "deal1", 1, MENSCH, t.deps)).gerechnet).toBe(false);

    t.setzeLead(lead(4));
    const r = await entwurfNeuRechnen("ws", "deal1", 1, MENSCH, t.deps);
    expect(r.gerechnet).toBe(true);
    expect(r.version.rechnerRequest?.paket_hebel).toBe(JSON.stringify(hebel));
    expect(r.version.packagePrices.map((p) => p.slug)).toEqual(["basis", "komfort"]);
  });
});

describe("angebotAusVersionSchreiben", () => {
  const eingabe = (): AngebotsEingabe => ({
    fixedPrice: "1490",
    isVariable: false,
    notes: "Klavier",
    calculationAssumptions: { selbstkosten: 800, uebernommenVon: "mensch" } as AngebotsEingabe["calculationAssumptions"],
    lineItems: [
      { type: "other", description: "Umzug", quantity: 1, unitRate: "1340.00", sortOrder: 0 },
      { type: "other", description: "Halteverbotszone", quantity: 1, unitRate: "150.00", sortOrder: 1 },
      { type: "other", description: "Einpacken (inklusive)", quantity: 1, unitRate: "0.00", sortOrder: 2 },
    ],
    documentDetails: { services: { transport: { owner: "company" } }, validUntil: "2026-11-19" },
    validUntil: "2026-11-19",
  });

  function txMock(vorhanden: Record<string, unknown> | null) {
    const log: { update?: Record<string, unknown>; insertQuotation?: Record<string, unknown>; geloescht: number; posten?: Array<Record<string, unknown>> } = { geloescht: 0 };
    const tx = {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => (vorhanden ? [vorhanden] : []) }) }) }),
      update: () => ({ set: (s: Record<string, unknown>) => { log.update = s; return { where: async () => undefined }; } }),
      insert: (tabelle: unknown) => ({
        values: (v: unknown) => {
          if (tabelle === quotationLineItems) { log.posten = v as Array<Record<string, unknown>>; return Promise.resolve(); }
          expect(tabelle).toBe(quotations);
          log.insertQuotation = v as Record<string, unknown>;
          return { returning: async () => [{ id: "q_neu" }] };
        },
      }),
      delete: () => ({ where: async () => { log.geloescht += 1; } }),
    };
    return { tx: tx as never, log };
  }

  it("vorhandene Quotation: Festpreis = Cent-Summe, 0-€-Zeile bleibt, Notizen und Kundenfelder unberührt, Version verknüpft", async () => {
    const { tx, log } = txMock({
      id: "q1", notes: "Klavier im Keller", calculationAssumptions: { margeGewaehltProzent: 35, anfahrtMinuten: 10 },
      documentDetails: { reference: "KV-1" },
    });
    await angebotAusVersionSchreiben(tx, "deal1", eingabe(), "id_v3");
    expect(log.update).toMatchObject({ fixedPrice: "1490.00", isVariable: false, validUntil: "2026-11-19", calculationVersionId: "id_v3" });
    expect(log.update).not.toHaveProperty("notes");
    expect(log.update).not.toHaveProperty("summary");
    expect(log.update).not.toHaveProperty("depositRequiredCents");
    expect(log.update).not.toHaveProperty("paymentMethodPreference");
    expect(log.update).not.toHaveProperty("selectedPackageSlug");
    expect(log.update).not.toHaveProperty("selectedPackageOptionId");
    expect(log.update?.documentDetails).toEqual({ reference: "KV-1", services: { transport: { owner: "company" } }, validUntil: "2026-11-19" });
    expect(log.update?.calculationAssumptions).toMatchObject({ selbstkosten: 800, margeGewaehltProzent: 35 });
    expect(log.geloescht).toBe(1);
    expect(log.posten).toHaveLength(3);
    expect(log.posten?.[2]).toMatchObject({ quotationId: "q1", description: "Einpacken (inklusive)", quantity: 1, unitRate: "0.00", type: "other" });
  });

  it("ohne Quotation: neu angelegt mit Notizen aus der Eingabe und Version", async () => {
    const { tx, log } = txMock(null);
    await angebotAusVersionSchreiben(tx, "deal1", eingabe(), "id_v1");
    expect(log.insertQuotation).toMatchObject({ dealRecordId: "deal1", fixedPrice: "1490.00", notes: "Klavier", calculationVersionId: "id_v1" });
    expect(log.posten?.every((p) => p.quotationId === "q_neu")).toBe(true);
  });

  it("Plan 5b, Stunden-KV aus der Version: isVariable, kein Festpreis, Posten helper/transporter/other, documentDetails.stunden", async () => {
    const { tx, log } = txMock({ id: "q1", calculationAssumptions: null, documentDetails: { reference: "KV-1" } });
    const angebotStunden = {
      helfer: 2, transporter: 1, stundenGeschaetzt: 5.5, mindestStunden: 3, satzHelferEur: 35, satzTransporterEur: 25,
      summeGeschaetztCent: 52250, mindestbetragCent: 28500, quelle: "version" as const,
    };
    await angebotAusVersionSchreiben(tx, "deal1", eingabe(), "id_v4", {
      stunden: {
        posten: [
          { type: "helper", description: "Helfer", quantity: 2, unitRate: 35 },
          { type: "transporter", description: "Transporter", quantity: 1, unitRate: 25 },
          { type: "other", description: "Halteverbotszone", quantity: 1, unitRate: 150 },
        ],
        angebot: angebotStunden,
      },
    });
    expect(log.update).toMatchObject({ fixedPrice: null, isVariable: true, calculationVersionId: "id_v4" });
    expect(log.update?.documentDetails).toMatchObject({ reference: "KV-1", stunden: angebotStunden });
    expect(log.posten?.map((p) => [p.type, p.quantity, p.unitRate])).toEqual([["helper", 2, "35.00"], ["transporter", 1, "25.00"], ["other", 1, "150.00"]]);
  });

  it("Plan 5b, Festpreis aus einer Wahl: Posten der Wahl, Summe = Preis; alte Stunden-Angaben fallen weg; Summe ≠ Preis wirft", async () => {
    const { tx, log } = txMock({ id: "q1", calculationAssumptions: null, documentDetails: { stunden: { helfer: 2 } } });
    await angebotAusVersionSchreiben(tx, "deal1", eingabe(), "id_v5", {
      fest: { priceCents: 129000, kvItems: [{ description: "Basis", quantity: 1, unitRate: 1140 }, { description: "Halteverbot", quantity: 1, unitRate: 150 }] },
    });
    expect(log.update).toMatchObject({ fixedPrice: "1290.00", isVariable: false });
    expect(log.update?.documentDetails).not.toHaveProperty("stunden");
    expect(log.posten?.every((p) => p.type === "other")).toBe(true);
    const zwei = txMock(null);
    await expect(
      angebotAusVersionSchreiben(zwei.tx, "deal1", eingabe(), "id_v5", { fest: { priceCents: 129000, kvItems: [{ description: "x", quantity: 1, unitRate: 1000 }] } })
    ).rejects.toThrow(/statt 129000 Cent/);
    expect(zwei.log.insertQuotation).toBeUndefined();
  });

  it("Menge nicht ganzzahlig: Fehler vor jedem Schreiben", async () => {
    const { tx, log } = txMock(null);
    const e = eingabe();
    e.lineItems[0].quantity = 1.5;
    await expect(angebotAusVersionSchreiben(tx, "deal1", e, "id_v1")).rejects.toThrow(/ganzzahlig/);
    expect(log.insertQuotation).toBeUndefined();
  });
});

describe("Plan 16: Angebot ändern beim Sperren und Anwenden", () => {
  it("Agent sperrt nicht, sobald ein Angebot verschickt ist (AENDERUNG_NUR_MENSCH); der Mensch schon", async () => {
    const t = aufbau();
    t.lege(1);
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    const deps = { ...t.deps, istVerschickt: vi.fn(async () => true) };
    await expect(sperren("ws", "deal1", 2, AGENT, {}, deps)).rejects.toMatchObject({ code: "AENDERUNG_NUR_MENSCH", status: 409 });
    expect(t.speicher.sperrenUndAngebot).not.toHaveBeenCalled();
    const r = await sperren("ws", "deal1", 2, MENSCH, {}, deps);
    expect(r.version.status).toBe("gesperrt");
  });

  it("Review 1: Agent übersteuert nach dem Versand nicht (auch nicht im Entwurf); Mensch schon", async () => {
    const t = aufbau();
    t.lege(1);
    const deps = { ...t.deps, istVerschickt: vi.fn(async () => true) };
    await expect(uebersteuern("ws", "deal1", 1, ueberHalteverbot, AGENT, deps)).rejects.toMatchObject({ code: "AENDERUNG_NUR_MENSCH" });
    expect(t.speicher.anhaengen).not.toHaveBeenCalled();
    const r = await uebersteuern("ws", "deal1", 1, { art: "marge", key: "marge", wert: 42, grund: "Stammkunde" }, MENSCH, deps);
    expect(r.version.version).toBe(2);
  });

  it("Review 6: aenderungenAnwenden nur am erwarteten Entwurf", async () => {
    const t = aufbau();
    t.lege(1);
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    const { aenderungenAnwenden } = await import("./kalkulation-versionen");
    const e = [{ art: "eingabe", key: "umzugskartons", wert: 5, grund: "Kundenänderung Eingabe", herkunft: "eingabe" as const }];
    await expect(aenderungenAnwenden("ws", "deal1", e, MENSCH, t.deps, 3)).rejects.toMatchObject({ code: "UNGUELTIG" });
    expect(t.speicher.anhaengen).not.toHaveBeenCalled();
    const r = await aenderungenAnwenden("ws", "deal1", e, MENSCH, t.deps, 2);
    expect(r.version.overrides.at(-1)).toMatchObject({ key: "umzugskartons", herkunft: "eingabe" });
  });

  it("margeWieBasis: Marge der alten Version als Übersteuerung, nicht doppelt, außerhalb 30 bis 60 nicht", async () => {
    const t = aufbau();
    t.lege(1);
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    const { margeWieBasis } = await import("./kalkulation-versionen");
    const r = await margeWieBasis("ws", "deal1", 2, { version: 1, prozent: 42 }, MENSCH, t.deps);
    expect(r?.overrides.at(-1)).toMatchObject({ art: "marge", wert: 42, grund: "Marge wie v1 (Angebot ändern)" });
    const zweimal = await margeWieBasis("ws", "deal1", 2, { version: 1, prozent: 45 }, MENSCH, t.deps);
    expect(zweimal?.overrides.filter((u) => u.art === "marge")).toHaveLength(1);
    expect(await margeWieBasis("ws", "deal1", 3, { version: 1, prozent: 42 }, MENSCH, t.deps)).toBeNull();
    await t.alleNachher();
    expect(t.melde).not.toHaveBeenCalled();
  });

  it("Agent sperrt das erste Angebot wie bisher (nichts verschickt)", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", AGENT, t.deps);
    const r = await sperren("ws", "deal1", 1, AGENT, {}, { ...t.deps, istVerschickt: vi.fn(async () => false) });
    expect(r.version.status).toBe("gesperrt");
  });

  it("angenommen: ohne Bestätigung KVA_ACCEPTED; mit Bestätigung keine Vorprüfung, Aufheben in der Transaktion und Ereignis", async () => {
    const t = aufbau();
    t.lege(1);
    await entwurfHolenOderAnlegen("ws", "deal1", MENSCH, t.deps);
    t.deps.pruefeAnnahme.mockRejectedValue(new AngebotAngenommenError());
    await expect(sperren("ws", "deal1", 2, MENSCH, {}, t.deps)).rejects.toBeInstanceOf(AngebotAngenommenError);

    const meldeAufhebung = vi.fn(async () => undefined);
    vi.mocked(t.speicher.sperrenUndAngebot).mockImplementationOnce(async (_ws, _deal, id, _a, kvItems, von, stand) => {
      expect(stand?.annahmeAufheben).toEqual({ userId: "usr_1", grund: "Angebot geändert, neue Version v2" });
      const z = t.zeilen.find((x) => x.id === id)!;
      Object.assign(z, { status: "gesperrt", kvItems, priceCents: centSumme(kvItems), lockedBy: von });
      return { version: structuredClone(z), annahmeAufgehoben: { id: "kva_1", totalCents: 149000 } };
    });
    const r = await sperren("ws", "deal1", 2, MENSCH, { annahmeAufhebenBestaetigt: true }, { ...t.deps, meldeAufhebung });
    expect(r.annahmeAufgehoben).toBe(true);
    expect(t.deps.pruefeAnnahme).toHaveBeenCalledTimes(1); // nur beim ersten Versuch
    expect(meldeAufhebung).toHaveBeenCalledWith(expect.objectContaining({ id: "kva_1", deal: "deal1", grund: "Angebot geändert, neue Version v2" }));
  });

  it("Bestätigung zählt für einen Agenten nicht", async () => {
    const t = aufbau();
    await entwurfHolenOderAnlegen("ws", "deal1", AGENT, t.deps);
    t.deps.pruefeAnnahme.mockRejectedValue(new AngebotAngenommenError());
    await expect(sperren("ws", "deal1", 1, AGENT, { annahmeAufhebenBestaetigt: true }, t.deps)).rejects.toBeInstanceOf(AngebotAngenommenError);
  });

  it("aenderungenAnwenden: legt den Entwurf aus v1 an, hängt alle an (mit Herkunft), rechnet einmal, meldet nichts", async () => {
    const t = aufbau();
    t.lege(1, { overrides: [{ ...fruehereUebersteuerung }] });
    const { aenderungenAnwenden } = await import("./kalkulation-versionen");
    const r = await aenderungenAnwenden(
      "ws",
      "deal1",
      [
        { art: "eingabe", key: "halteverbot.entladen", wert: false, grund: "Kundenänderung aus dem Chat: „Halteverbot weg“", herkunft: "chat" },
        { art: "eingabe", key: "umzugskartons", wert: 12, grund: "Kundenänderung Eingabe", herkunft: "eingabe" },
      ],
      MENSCH,
      t.deps
    );
    expect(r.neu).toBe(true);
    expect(r.version.version).toBe(2);
    expect(r.version.overrides.map((u) => [u.art, u.key, u.herkunft ?? null])).toEqual([
      ["marge", "marge", null],
      ["eingabe", "halteverbot.entladen", "chat"],
      ["eingabe", "umzugskartons", "eingabe"],
    ]);
    expect(t.rechner).toHaveBeenCalledTimes(2); // Anlegen + eine Neuberechnung
    await t.alleNachher();
    expect(t.melde).not.toHaveBeenCalled();
  });

  it("aenderungenAnwenden: Wahl je Möbel wird mit der wirksamen zusammengeführt; Preise und Zeilen sind keine Kundenänderung", async () => {
    const t = aufbau();
    t.lege(1, {
      overrides: [
        { id: "m1", art: "montage", key: "moebel", rechnerwert: null, wert: { positionen: { bett: { abbau: "company", aufbau: "company" } } }, grund: "x", autor: { userId: "usr_1", quelle: "mensch" }, zeit: "2026-11-01T10:00:00.000Z", fotoRef: null },
      ],
    });
    const { aenderungenAnwenden } = await import("./kalkulation-versionen");
    const r = await aenderungenAnwenden(
      "ws",
      "deal1",
      [{ art: "montage", key: "moebel", wert: { positionen: { schrank: { abbau: "company", aufbau: "customer" } } }, grund: "Kundenänderung Eingabe", herkunft: "eingabe" }],
      MENSCH,
      t.deps
    );
    expect(r.version.overrides.at(-1)?.wert).toEqual({ positionen: { bett: { abbau: "company", aufbau: "company" }, schrank: { abbau: "company", aufbau: "customer" } } });
    await expect(
      aenderungenAnwenden("ws", "deal1", [{ art: "zeile", key: "halteverbot", wert: 0, grund: "x", herkunft: "bot" }], MENSCH, t.deps)
    ).rejects.toBeInstanceOf(UebersteuerungFehler);
  });
});


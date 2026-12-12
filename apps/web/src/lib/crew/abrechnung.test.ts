import { describe, expect, it } from "vitest";
import {
  basisAus,
  bewegungsId,
  eintraegeAus,
  kasseAus,
  kategorieAus,
  saldenAus,
  seite,
  seitenAnfrageAus,
  zahlwegAus,
  type AbrKontext,
  type AbrZeile,
  type KasseFluss,
} from "./abrechnung";
import { CrewCashResponse, CrewMoneyEntriesResponse, type CrewMoneyJob } from "./contract";

const ICH = "e-ich";
const K = "f-kottke";
const C = "f-ceylan";
const job: CrewMoneyJob = { date: "2026-12-14", town: "Stuttgart", district: "70173", type: "move" };
const ctx: AbrKontext = {
  ich: ICH,
  marke: new Map([
    [K, "kottke"],
    [C, "ruempeltuerken"],
  ]),
  jobs: new Map([["d1", job]]),
};

let n = 0;
function zeile(p: Partial<AbrZeile>): AbrZeile {
  n += 1;
  return {
    id: p.id ?? `z${n}`,
    datum: "2026-12-14",
    angelegt: `2026-12-14T10:00:${String(n).padStart(2, "0")}.000Z`,
    kind: "earning",
    betragCents: 10000,
    quelle: "lohn",
    beschreibung: null,
    storniertVonId: null,
    ersetztId: null,
    dealId: null,
    firmaId: K,
    geldortArt: null,
    geldortEmployeeId: null,
    paymentMethod: null,
    ueberEmployeeId: null,
    ueberName: null,
    basis: null,
    ausgabeKategorie: null,
    ...p,
  };
}

describe("eintraegeAus", () => {
  it("Lohn mit Rechenbasis, Auftrag nur als Tag und Ort, offener Rest", () => {
    const lohn = zeile({
      id: "l1",
      dealId: "d1",
      betragCents: 17000,
      basis: { art: "stunden", arbeitMin: 360, fahrtMin: 60, satzArbeitCents: 2500, satzFahrtCents: 2000, herkunft: "stempel" },
    });
    const [e] = eintraegeAus([lohn], [], ctx);
    expect(e).toMatchObject({
      id: "l1",
      kind: "wage",
      company: "kottke",
      amountCents: 17000,
      openCents: 17000,
      job,
      basis: { kind: "hours", workMinutes: 360, driveMinutes: 60, rateWorkCents: 2500, rateDriveCents: 2000, source: "clock" },
      legacy: false,
      corrected: false,
      payout: null,
    });
  });

  it("Auszahlung deckt Löhne (älteste zuerst), Rest ist Vorschuss, Zahlweg aus der Art des Geldorts", () => {
    const l1 = zeile({ id: "l1", datum: "2026-12-01", dealId: "d1", betragCents: 10000 });
    const l2 = zeile({ id: "l2", datum: "2026-12-02", betragCents: 5000, quelle: "spritgeld" });
    const a = zeile({ id: "a1", datum: "2026-12-05", kind: "payment", quelle: "auszahlung", betragCents: 20000, geldortArt: "bank" });
    const e = eintraegeAus([l1, l2, a], [
      { auszahlungId: "a1", forderungId: "l2", betragCents: 5000 },
      { auszahlungId: "a1", forderungId: "l1", betragCents: 10000 },
    ], ctx);
    const aus = e.find((x) => x.id === "a1")!;
    expect(aus.amountCents).toBe(-20000);
    expect(aus.kind).toBe("payout");
    expect(aus.payout).toEqual({
      method: "ueberweisung",
      via: null,
      advanceCents: 5000,
      covers: [
        { kind: "wage", date: "2026-12-01", job, amountCents: 10000 },
        { kind: "fuel", date: "2026-12-02", job: null, amountCents: 5000 },
      ],
    });
    expect(e.find((x) => x.id === "l1")!.openCents).toBe(0);
    expect(e.map((x) => x.id)).toEqual(["a1", "l2", "l1"]);
  });

  it("Sammelauszahlung: nur der Vorname dessen, über den es lief; nie der eigene", () => {
    const a = zeile({ kind: "payment", quelle: "auszahlung", geldortArt: "paypal", ueberEmployeeId: "e-ali", ueberName: "Ali Yılmaz" });
    const b = zeile({ kind: "payment", quelle: "auszahlung", geldortArt: "bank", ueberEmployeeId: ICH, ueberName: "Ich Selbst" });
    const [x, y] = eintraegeAus([a, b], [], ctx).sort((p, q) => (p.id < q.id ? -1 : 1));
    expect(x.payout).toMatchObject({ method: "paypal", via: "Ali" });
    expect(y.payout).toMatchObject({ method: "ueberweisung", via: null });
  });

  it("Vorschuss ohne Deckung heißt advance, mit späterer Deckung payout", () => {
    const v = zeile({ id: "v1", kind: "payment", quelle: "vorschuss", betragCents: 5000, geldortArt: "bar" });
    expect(eintraegeAus([v], [], ctx)[0]).toMatchObject({ kind: "advance", payout: { method: "bar", advanceCents: 5000, covers: [] } });
    const l = zeile({ id: "l9", betragCents: 3000 });
    const [e] = eintraegeAus([v, l], [{ auszahlungId: "v1", forderungId: "l9", betragCents: 3000 }], ctx).filter((x) => x.id === "v1");
    expect(e).toMatchObject({ kind: "payout", payout: { advanceCents: 2000 } });
  });

  it("Bargeld aus dem eigenen Firmengeld heißt firmengeld, aus dem eines Kollegen nur bar (ohne Namen)", () => {
    expect(zahlwegAus({ geldortArt: "person", geldortEmployeeId: ICH, paymentMethod: "cash" }, ICH)).toBe("firmengeld");
    expect(zahlwegAus({ geldortArt: "person", geldortEmployeeId: "e-x", paymentMethod: "cash" }, ICH)).toBe("bar");
    expect(zahlwegAus({ geldortArt: "inhaber", geldortEmployeeId: null, paymentMethod: null }, ICH)).toBe("ueberweisung");
    expect(zahlwegAus({ geldortArt: null, geldortEmployeeId: null, paymentMethod: "cash" }, ICH)).toBe("bar");
    expect(zahlwegAus({ geldortArt: null, geldortEmployeeId: null, paymentMethod: "card" }, ICH)).toBeNull();
  });

  it("Korrektur: alte Zeile korrigiert, Gegenzeile mit Art der alten, neue Zeile ersetzt", () => {
    const alt = zeile({ id: "alt", betragCents: 10000, storniertVonId: "gegen" });
    const gegen = zeile({ id: "gegen", quelle: "korrektur", betragCents: -10000, ersetztId: "alt", dealId: "d1" });
    const neu = zeile({ id: "neu", betragCents: 12000, ersetztId: "alt" });
    const e = eintraegeAus([alt, gegen, neu], [], ctx);
    expect(e.find((x) => x.id === "alt")).toMatchObject({ corrected: true, openCents: null, amountCents: 10000 });
    expect(e.find((x) => x.id === "gegen")).toMatchObject({ kind: "correction", correctsKind: "wage", amountCents: -10000 });
    expect(e.find((x) => x.id === "neu")).toMatchObject({ kind: "wage", replaces: true, openCents: 12000 });
    expect(saldenAus(e).totalCents).toBe(12000);
  });

  it("Altsaldo: Übertrag bleibt eine Zeile, Gegenbuchung und Altzeilen davor fallen weg, Summe bleibt", () => {
    const alt1 = zeile({ id: "alt1", quelle: null, betragCents: 30000, angelegt: "2026-10-01T10:00:00.000Z", datum: "2026-10-01" });
    const alt2 = zeile({ id: "alt2", quelle: null, kind: "payment", betragCents: 10000, angelegt: "2026-11-01T10:00:00.000Z", datum: "2026-11-01" });
    const gegen = zeile({ id: "g", quelle: "korrektur", betragCents: -20000, angelegt: "2026-12-12T20:00:00.000Z", datum: "2026-12-12" });
    const ueb = zeile({ id: "u", quelle: "uebertrag", betragCents: 20000, angelegt: "2026-12-12T20:00:00.000Z", datum: "2026-12-12" });
    // Nach dem Start über eine alte Route gebucht (quelle leer): bleibt sichtbar.
    const spaet = zeile({ id: "spaet", quelle: null, kind: "reimbursement", betragCents: 990, angelegt: "2026-12-13T08:00:00.000Z", datum: "2026-12-13" });
    const e = eintraegeAus([alt1, alt2, gegen, ueb, spaet], [], ctx);
    expect(e.map((x) => x.id)).toEqual(["spaet", "u"]);
    expect(e.find((x) => x.id === "u")).toMatchObject({ kind: "carryover", until: "2026-12-12", amountCents: 20000, openCents: 20000 });
    expect(e.find((x) => x.id === "spaet")).toMatchObject({ kind: "expense", legacy: true, openCents: null });
    expect(saldenAus(e).totalCents).toBe(30000 - 10000 + 990);
  });

  it("Altsaldo zu viel gezahlt: Übertrag negativ, keine Forderung", () => {
    const alt = zeile({ quelle: null, kind: "payment", betragCents: 5000, angelegt: "2026-11-01T00:00:00.000Z" });
    const gegen = zeile({ quelle: "korrektur", kind: "payment", betragCents: -5000, angelegt: "2026-12-12T20:00:00.000Z", datum: "2026-12-12" });
    const ueb = zeile({ id: "u", quelle: "uebertrag", kind: "payment", betragCents: 5000, angelegt: "2026-12-12T20:00:00.000Z", datum: "2026-12-12" });
    const e = eintraegeAus([alt, gegen, ueb], [], ctx);
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({ id: "u", kind: "carryover", amountCents: -5000, openCents: null, payout: { covers: [], advanceCents: 5000 } });
  });

  it("K3: negativer Altsaldo verrechnet sich mit späterem Lohn; die Zeile zeigt, womit", () => {
    const gegen = zeile({ quelle: "korrektur", kind: "payment", betragCents: -5000, angelegt: "2026-12-12T20:00:00.000Z", datum: "2026-12-12" });
    const ueb = zeile({ id: "u", quelle: "uebertrag", kind: "payment", betragCents: 5000, angelegt: "2026-12-12T20:00:00.000Z", datum: "2026-12-12" });
    const alt = zeile({ quelle: null, kind: "payment", betragCents: 5000, angelegt: "2026-11-01T00:00:00.000Z" });
    const lohn = zeile({ id: "l", datum: "2026-12-14", dealId: "d1", betragCents: 3000 });
    const e = eintraegeAus([alt, gegen, ueb, lohn], [{ auszahlungId: "u", forderungId: "l", betragCents: 3000 }], ctx);
    expect(e.find((x) => x.id === "u")).toMatchObject({
      kind: "carryover",
      amountCents: -5000,
      payout: { method: null, via: null, advanceCents: 2000, covers: [{ kind: "wage", date: "2026-12-14", job, amountCents: 3000 }] },
    });
    expect(e.find((x) => x.id === "l")!.openCents).toBe(0);
  });

  it("Altsaldo geht nicht ganz auf: eine Zeile „ältere Buchungen“ mit dem Rest", () => {
    const alt = zeile({ quelle: null, betragCents: 30000, angelegt: "2026-11-01T00:00:00.000Z", datum: "2026-11-01" });
    const gegen = zeile({ quelle: "korrektur", betragCents: -25000, angelegt: "2026-12-12T20:00:00.000Z", datum: "2026-12-12" });
    const ueb = zeile({ quelle: "uebertrag", betragCents: 25000, angelegt: "2026-12-12T20:00:00.000Z", datum: "2026-12-12" });
    const e = eintraegeAus([alt, gegen, ueb], [], ctx);
    const aelter = e.find((x) => x.kind === "older")!;
    expect(aelter).toMatchObject({ amountCents: 5000, company: "kottke", legacy: true, until: "2026-12-12" });
    expect(aelter.id).not.toContain(K);
    expect(saldenAus(e).totalCents).toBe(30000);
  });

  it("Ohne Start: Altzeilen erscheinen einzeln als legacy, Auszahlung ohne Deckung und ohne Vorschuss", () => {
    const l = zeile({ quelle: null, betragCents: 8000, dealId: "d1" });
    const a = zeile({ quelle: null, kind: "payment", betragCents: 8000, paymentMethod: "cash" });
    const e = eintraegeAus([l, a], [], ctx);
    expect(e.every((x) => x.legacy)).toBe(true);
    expect(e.find((x) => x.kind === "payout")!.payout).toEqual({ method: "bar", via: null, covers: [], advanceCents: 0 });
    expect(e.find((x) => x.kind === "wage")!.openCents).toBeNull();
  });

  it("Auslage mit Beleg: Kategorie als Gruppe, Sachbezug ohne Zahlweg", () => {
    const aus = zeile({ kind: "reimbursement", quelle: "auslage", betragCents: 2350, ausgabeKategorie: "truck_rental", dealId: "d1" });
    const sb = zeile({ kind: "in_kind", quelle: "sachbezug", betragCents: 5000 });
    const e = eintraegeAus([aus, sb], [], ctx);
    expect(e.find((x) => x.kind === "expense")).toMatchObject({ expenseCategory: "vehicle", openCents: 2350, job });
    expect(e.find((x) => x.kind === "in_kind")).toMatchObject({ amountCents: -5000, payout: { method: null, advanceCents: 5000 } });
  });

  it("Antwort passt zum Vertrag und enthält keine Freitexte oder Namen", () => {
    const z = zeile({ beschreibung: "Lohn Umzug Meier, Kunde zahlt schlecht", quelle: "lohn", dealId: "d1" });
    const e = eintraegeAus([z], [], ctx);
    expect(CrewMoneyEntriesResponse.parse({ entries: e, next: null }).entries).toHaveLength(1);
    expect(JSON.stringify(e)).not.toMatch(/Meier|schlecht/);
  });
});

describe("saldenAus", () => {
  it("je Marke, ohne Firma zuletzt, offene Forderungen summiert", () => {
    const e = eintraegeAus(
      [
        zeile({ firmaId: null, quelle: null, betragCents: 1000 }),
        zeile({ firmaId: C, betragCents: 4000 }),
        zeile({ firmaId: K, betragCents: 6000 }),
        zeile({ firmaId: K, kind: "payment", quelle: "vorschuss", betragCents: 1000, geldortArt: "bar" }),
      ],
      [],
      ctx,
    );
    expect(saldenAus(e)).toEqual({
      balances: [
        { company: "kottke", balanceCents: 5000, openCents: 6000 },
        { company: "ruempeltuerken", balanceCents: 4000, openCents: 4000 },
        { company: null, balanceCents: 1000, openCents: 0 },
      ],
      totalCents: 10000,
      openCents: 10000,
    });
  });
});

describe("basisAus und kategorieAus", () => {
  it("Pauschale, Plan, Unbekanntes", () => {
    expect(basisAus({ art: "pauschale", betragCents: 9000 })).toEqual({ kind: "flat", amountCents: 9000 });
    expect(basisAus({ art: "stunden", arbeitMin: 60, fahrtMin: 0, satzArbeitCents: 2000, satzFahrtCents: 0, herkunft: "plan" })).toMatchObject({ source: "plan" });
    expect(basisAus({ art: "stunden" })).toBeNull();
    expect(basisAus("kaputt")).toBeNull();
    expect(kategorieAus("fuel")).toBe("fuel");
    expect(kategorieAus("fines")).toBe("other");
    expect(kategorieAus(null)).toBeNull();
  });
});

describe("Zeitraum und Seiten", () => {
  it("prüft from, to, cursor, limit", () => {
    expect(seitenAnfrageAus(new URLSearchParams(""))).toEqual({ von: null, bis: null, ab: 0, limit: 50 });
    expect(seitenAnfrageAus(new URLSearchParams("from=2026-12-01&to=2026-12-31&cursor=50&limit=20"))).toEqual({ von: "2026-12-01", bis: "2026-12-31", ab: 50, limit: 20 });
    for (const q of ["from=2026-13-01", "to=gestern", "from=2026-12-31&to=2026-12-01", "cursor=-1", "cursor=x", "limit=0", "limit=101"]) {
      expect(seitenAnfrageAus(new URLSearchParams(q))).toBeNull();
    }
  });

  it("schneidet nach Zeitraum und gibt den nächsten Cursor", () => {
    const liste = ["2026-12-05", "2026-12-04", "2026-12-03", "2026-11-30"].map((date) => ({ date }));
    const a = seite(liste, { von: "2026-12-01", bis: null, ab: 0, limit: 2 });
    expect(a).toEqual({ teil: [{ date: "2026-12-05" }, { date: "2026-12-04" }], next: "2" });
    expect(seite(liste, { von: "2026-12-01", bis: null, ab: 2, limit: 2 })).toEqual({ teil: [{ date: "2026-12-03" }], next: null });
  });
});

describe("kasseAus", () => {
  const ort = { id: "o1", firmaId: K, startbestandCents: 0, startDatum: "2026-12-12" };
  const fluss = (p: Partial<KasseFluss>): KasseFluss => ({
    id: `f${(n += 1)}`,
    datum: "2026-12-14",
    angelegt: `2026-12-14T10:00:${String(n % 60).padStart(2, "0")}.000Z`,
    art: "zahlung",
    betragCents: 80000,
    vonGeldortId: null,
    nachGeldortId: "o1",
    dealId: "d1",
    employeeId: null,
    umbuchungArt: null,
    ...p,
  });

  it("kassiert, eigener Lohn, Kollege ohne Namen, abgegeben; Bestand wie Startbestand plus Flüsse", () => {
    const r = kasseAus(
      [ort],
      [
        fluss({ id: "z", betragCents: 80000 }),
        fluss({ id: "selbst", art: "auszahlung", betragCents: 15000, nachGeldortId: null, vonGeldortId: "o1", employeeId: ICH, dealId: null }),
        fluss({ id: "kollege", art: "auszahlung", betragCents: 12000, nachGeldortId: null, vonGeldortId: "o1", employeeId: "e-y", dealId: null }),
        fluss({ id: "ab", art: "umbuchung", betragCents: 50000, vonGeldortId: "o1", nachGeldortId: "kasse", umbuchungArt: "abgabe", dealId: null }),
        // Vor dem Startdatum des Geldorts: zählt nicht (wie bestandCents).
        fluss({ id: "frueh", datum: "2026-12-01", betragCents: 999 }),
      ],
      ctx,
    );
    expect(r.cashTotalCents).toBe(80000 - 15000 - 12000 - 50000);
    expect(r.cash).toEqual([{ company: "kottke", amountCents: 3000 }]);
    const kinds = Object.fromEntries(r.movements.map((m) => [m.id, [m.kind, m.amountCents]]));
    expect(kinds).toEqual({
      [bewegungsId(ICH, "z")]: ["collected", 80000],
      [bewegungsId(ICH, "selbst")]: ["paid_self", -15000],
      [bewegungsId(ICH, "kollege")]: ["paid_colleague", -12000],
      [bewegungsId(ICH, "ab-von")]: ["handed_in", -50000],
    });
    expect(bewegungsId("e-anders", "z")).not.toBe(bewegungsId(ICH, "z"));
    expect(r.movements.find((m) => m.id === bewegungsId(ICH, "z"))!.job).toEqual(job);
    expect(JSON.stringify(r)).not.toMatch(/e-y|kasse/);
    // K1: Bewegungs-IDs sind nicht rückführbar (kein Zeilen- oder Geldort-Schlüssel).
    for (const m of r.movements) expect(m.id).toMatch(/^b-[0-9a-f]{20}$/);
    expect(r.movements.map((m) => m.id).join(" ")).not.toMatch(/selbst|kollege|ab-von|\bz\b|o1/);
    expect(CrewCashResponse.parse({ ...r, next: null }).movements).toHaveLength(4);
  });

  it("Startbestand, Storno einer Zahlung, Rücknahme einer Abgabe", () => {
    const r = kasseAus(
      [{ ...ort, startbestandCents: 2000 }],
      [
        fluss({ id: "storno", betragCents: -80000 }),
        fluss({ id: "zur", art: "umbuchung", betragCents: 50000, vonGeldortId: "kasse", nachGeldortId: "o1", umbuchungArt: "storno" }),
      ],
      ctx,
    );
    expect(r.movements.map((m) => [m.kind, m.amountCents])).toEqual([
      ["correction", 50000],
      ["correction", -80000],
      ["start", 2000],
    ]);
    expect(r.cashTotalCents).toBe(2000 - 80000 + 50000);
  });
});

/**
 * Posten, Leistungen und Gültigkeit für den Kostenvoranschlag (Owner-Wunsch
 * 2026-09-29, Recherche policy/customer-texting/research-funnel.md §5).
 *
 * Kern + Hebel: ein Kernposten (Team, Fahrzeug, Anfahrt, alle Kilometer,
 * Möbelschutz, Tragewege) und wenige Hebel, die der Kunde sieht und notfalls
 * weglassen kann (Montage, Halteverbot, Einpacken, Küche). Verhandelt wird so
 * über den Umfang, nie über einen Rabatt. Die Summe der Posten ist immer genau
 * der Festpreis. Reine Funktionen, kein I/O.
 *
 * Entrümpelung: Räumung und Abtransport ohne Möbelschutz, die Entsorgung als
 * eigene Position mit ihrem Verkaufsbetrag, Demontage ohne Montage. Weitere
 * Hebel (Sondermüll, Elektro, Bereiche, Trageweg, Endreinigung, Boden) werden
 * nach dem Zusammenklappen aus dem Kern geschnitten. Die Wertanrechnung ist
 * eine negative Zeile und mindert die Summe, nie unter 0. Andere Auftragsarten
 * bleiben bei den Umzugstexten und ignorieren diese Felder.
 */
import { zuschlagPlan, type ZuschlagLinie } from "@/lib/entruempelung-zuschlaege";
import type { KostenPosten, RechnerErgebnis } from "./client";
import type { RechnerAnfrage } from "./eingabe";

export type LeistungsTraeger = "company" | "customer" | "none";
export type KvLeistungen = Record<string, { owner: LeistungsTraeger; note?: string }>;

export interface KvPosten {
  description: string;
  quantity: number;
  /** Einzelpreis in Euro */
  unitRate: number;
}

export type HebelArt = "montage" | "halteverbot" | "einpacken" | "kueche";

export interface KvOptionen {
  /** Demontage/Montage macht der Kunde selbst */
  ohneMontage?: boolean;
  /** Halteverbot besorgt der Kunde selbst */
  ohneHalteverbot?: boolean;
}

export interface KvBausteine {
  posten: KvPosten[];
  /** Summe der Posten = Festpreis im KV */
  summe: number;
  kern: number;
  hebel: Array<{ art: HebelArt; betrag: number }>;
  /** Um so viel ist der Preis durch "ohne …" gesunken (0, wenn der Endpreis vorgegeben war) */
  abzug: number;
  /** Selbstkosten, die durch "ohne …" wegfallen (für die Mindestmarge) */
  entfalleneKosten: number;
  leistungen: KvLeistungen;
  /** Möbel, die laut Kalkulation zerlegt werden */
  montageMoebel: string[];
  /** true: wir bauen sie ab und auf; false: der Kunde ("ohne montage") */
  montageDurchUns: boolean;
}

const ARBEITSSATZ_STANDARD = 35;
const HALTEVERBOT_STANDARD = 150;
/** Der Kern muss mindestens diesen Anteil haben, sonst wirkt der KV zerstückelt: dann ein einziger Posten. */
const KERN_MIN_ANTEIL = 0.5;

const auf10 = (n: number) => Math.ceil(n / 10) * 10;
/** Auf ganze Cent; Posten werden mit zwei Nachkommastellen gespeichert. */
const cent = (n: number) => Math.round(n * 100) / 100;
const inCent = (n: number) => Math.round(n * 100);

export function aufzaehlen(teile: readonly string[]): string {
  if (teile.length <= 1) return teile.join("");
  return `${teile.slice(0, -1).join(", ")} und ${teile[teile.length - 1]}`;
}

/** "Lerchenstraße 78, 70176 Stuttgart" → "Lerchenstraße 78" */
export function strasseAus(adresse: unknown): string | null {
  if (typeof adresse !== "string") return null;
  const teil = adresse.split(",")[0]?.trim();
  // Review I1 (d): ohne Straße („70372 Stuttgart“, Chat-Angabe) keine Adresse im KV-Text,
  // dann steht dort „Auszug“ bzw. „Einzug“.
  if (!teil || /^\d{5}\b/.test(teil)) return null;
  return teil;
}

/**
 * Zeile zuerst per Schlüssel (neuer Rechner, Reihenfolge = Vorrang), sonst per
 * Text (live laufender Rechner ohne `key`).
 */
function zeile(
  posten: readonly KostenPosten[],
  keys: readonly string[],
  text: (bezeichnung: string) => boolean
): KostenPosten | undefined {
  for (const k of keys) {
    const treffer = posten.find((p) => p.key === k);
    if (treffer) return treffer;
  }
  return posten.find((p) => text(p.bezeichnung));
}

function an(anfrage: RechnerAnfrage, feld: string): boolean {
  return anfrage[feld] === "on";
}

type Owner = "company" | "customer" | "none";

interface ExpliziteMontage {
  explicit: boolean;
  /** Alle Zeilen mit Angabe je Position, auch „nicht nötig“ (beides none) */
  alleNamen: string[];
  customerOnly: boolean;
  companyNames: string[];
  dismantleCompany: string[];
  dismantleCustomer: string[];
  assembleCompany: string[];
  assembleCustomer: string[];
}

function istOwner(wert: unknown): wert is Owner {
  return wert === "company" || wert === "customer" || wert === "none";
}

/** Owners carried on positionen_freitext. Missing keys are not explicit. */
function expliziteMontage(anfrage: RechnerAnfrage): ExpliziteMontage {
  const leer: ExpliziteMontage = {
    explicit: false,
    alleNamen: [],
    customerOnly: false,
    companyNames: [],
    dismantleCompany: [],
    dismantleCustomer: [],
    assembleCompany: [],
    assembleCustomer: [],
  };
  const rows = anfrage.positionen_freitext;
  if (!Array.isArray(rows)) return leer;
  const dismantleCompany: string[] = [];
  const dismantleCustomer: string[] = [];
  const assembleCompany: string[] = [];
  const assembleCustomer: string[] = [];
  const companyNames: string[] = [];
  const alleNamen: string[] = [];
  let explicit = false;
  for (const row of rows) {
    const name = typeof row.name === "string" ? row.name.trim() : "";
    if (!name) continue;
    const abbauRaw = row.abbau;
    const aufbauRaw = row.aufbau;
    const sentAbbau = istOwner(abbauRaw);
    const sentAufbau = istOwner(aufbauRaw);
    if (!sentAbbau && !sentAufbau) continue;
    alleNamen.push(name);
    const abbau: Owner = sentAbbau ? abbauRaw : "none";
    const aufbau: Owner = sentAufbau ? aufbauRaw : "none";
    if (abbau === "none" && aufbau === "none") continue;
    explicit = true;
    if (abbau === "company") dismantleCompany.push(name);
    if (abbau === "customer") dismantleCustomer.push(name);
    if (aufbau === "company") assembleCompany.push(name);
    if (aufbau === "customer") assembleCustomer.push(name);
    if (abbau === "company" || aufbau === "company") companyNames.push(name);
  }
  const uniq = (xs: string[]) => [...new Set(xs)];
  const companies = uniq(companyNames);
  return {
    explicit,
    alleNamen: uniq(alleNamen),
    customerOnly: explicit && companies.length === 0,
    companyNames: companies,
    dismantleCompany: uniq(dismantleCompany),
    dismantleCustomer: uniq(dismantleCustomer),
    assembleCompany: uniq(assembleCompany),
    assembleCustomer: uniq(assembleCustomer),
  };
}

function ownerLeistung(
  company: readonly string[],
  customer: readonly string[],
  customerNote: string
): { owner: LeistungsTraeger; note?: string } {
  if (company.length > 0) return { owner: "company", note: `${aufzaehlen(company)}.` };
  if (customer.length > 0) return { owner: "customer", note: customerNote };
  return { owner: "none" };
}

/** true, wenn `hebel_aus` der Anfrage (JSON-Liste, Plan 15) diesen Hebel enthält. */
export function hebelAusEnthaelt(anfrage: RechnerAnfrage, hebel: string): boolean {
  const roh = anfrage.hebel_aus;
  if (typeof roh !== "string") return false;
  try {
    const liste: unknown = JSON.parse(roh);
    return Array.isArray(liste) && liste.includes(hebel);
  } catch {
    return false;
  }
}

const HEBEL_ARTEN: readonly HebelArt[] = ["montage", "halteverbot", "einpacken", "kueche"];

/**
 * Hebel eines Pakets laut Anfrage der Version (`paket_hebel`, JSON wie beim Rechnen).
 * null, wenn die Anfrage das Paket nicht kennt (alte Version, ohne Pakete): dann
 * bleibt alles, wie es ist.
 */
export function paketHebelAus(anfrage: RechnerAnfrage | null | undefined, slug: string | null | undefined): HebelArt[] | null {
  if (!anfrage || !slug) return null;
  const roh = anfrage.paket_hebel;
  if (typeof roh !== "string") return null;
  try {
    const karte: unknown = JSON.parse(roh);
    if (!karte || typeof karte !== "object" || Array.isArray(karte)) return null;
    const liste = (karte as Record<string, unknown>)[slug];
    if (!Array.isArray(liste)) return null;
    return HEBEL_ARTEN.filter((h) => liste.includes(h));
  } catch {
    return null;
  }
}

/**
 * „Unsere Leistungen“ für genau ein Paket (Paket-KV, Review I2): was der Paketpreis
 * nicht enthält, übernimmt nicht die Firma. Der Rechner rechnet ein Paket ohne
 * `montage` ohne jede Montagezeit der Firma (`ohneMontagearbeit`), ohne
 * `halteverbot` ohne Zonen und ohne `einpacken` ohne Einpack-Kartons. Nur Seiten
 * der Firma werden umgestellt, alles andere bleibt; die Eingabe bleibt unverändert.
 */
export function leistungenFuerPaket<T extends Record<string, { owner: LeistungsTraeger; note?: string }>>(
  leistungen: T,
  hebel: readonly HebelArt[],
  anfrage: RechnerAnfrage | null
): T {
  const mit = new Set(hebel);
  const aus: Record<string, { owner: LeistungsTraeger; note?: string }> = { ...leistungen };
  const firma = (key: string) => aus[key]?.owner === "company";
  if (!mit.has("montage")) {
    if (firma("dismantling")) aus.dismantling = { owner: "customer", note: "Den Abbau übernehmen Sie selbst." };
    if (firma("assembly")) aus.assembly = { owner: "customer", note: "Den Aufbau übernehmen Sie selbst." };
  }
  if (!mit.has("halteverbot")) {
    if (firma("parkingPickup")) aus.parkingPickup = parkplatz(true, true, strasseAus(anfrage?.von_adresse));
    if (firma("parkingDestination")) aus.parkingDestination = parkplatz(true, true, strasseAus(anfrage?.nach_adresse));
  }
  if (!mit.has("einpacken")) {
    if (firma("packing")) aus.packing = { owner: "customer", note: "Ihre Umzugskartons packen Sie selbst." };
    if (firma("materials")) aus.materials = { owner: "none" };
  }
  return aus as T;
}

/** Schlüssel eines Möbels wie `positionSchluessel` (lib/kalkulation-versionen, dort Kreisimport). */
const schluessel = (name: string) => name.trim().replace(/\s+/g, " ").toLocaleLowerCase("de-DE");

/** Bis zu acht Möbel stehen mit Namen im KV, sonst die sieben aufwendigsten und „und N weitere Möbel“. */
const MOEBEL_MIT_NAMEN = 8;
function moebelText(namen: readonly string[]): string {
  if (namen.length <= MOEBEL_MIT_NAMEN) return aufzaehlen(namen);
  const n = MOEBEL_MIT_NAMEN - 1;
  return `${namen.slice(0, n).join(", ")} und ${namen.length - n} weitere Möbel`;
}

/**
 * Zerlegte Möbel, aufwendigste zuerst (Demontage + Montage je Stück aus
 * `positionenDetails`, sonst Volumen), damit Betten und Schränke nicht hinter
 * „weitere Möbel“ verschwinden.
 */
function zerlegteMoebel(e: Pick<RechnerErgebnis, "positionen" | "positionenDetails">): string[] {
  const details = new Map((e.positionenDetails ?? []).map((d) => [d.positionId, d]));
  const gewicht = new Map<string, number>();
  for (const p of e.positionen ?? []) {
    if (!p.zerlegt) continue;
    const name = p.name.trim();
    if (!name) continue;
    const d = details.get(p.positionId ?? p.id ?? "");
    const min = d ? (d.demontageMin ?? 0) + (d.montageMin ?? 0) : 0;
    const wert = min * 1000 + (p.volumenCbm ?? 0);
    gewicht.set(name, Math.max(gewicht.get(name) ?? -1, wert));
  }
  return [...gewicht.entries()].sort((a, b) => b[1] - a[1]).map(([name]) => name);
}

/**
 * Posten und Leistungen aus der Kalkulation. `festpreis` enthält alle Hebel.
 * Mit "ohne …" fällt der Hebel weg; ist `festpreisIstEndpreis` gesetzt (der
 * Inhaber hat den Preis vorgegeben), bleibt der Preis, sonst sinkt er um den Hebel.
 */
const METER = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 2 });
const CBM = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 2 });

/**
 * Titel des Küchenpostens: „Küchenmontage: Aufbau (3,2 m Küchenzeile, 1,8 m Oberschränke)“
 * bei Küchenmontage, „Küche: Abbau und Aufbau (…)“ beim Umzug.
 * Entrümpelung: nur Demontage, auch wenn die Küche stehen bleibt. Kein Aufbau.
 */
export function kuechenTitel(anfrage: RechnerAnfrage, meter: number | null, meterOben: number | null, istKueche: boolean): string {
  const abbau = an(anfrage, "kueche_demontage");
  const aufbau = an(anfrage, "kueche_montage");
  const arbeit =
    anfrage.auftragsart === "entruempelung"
      ? "Demontage"
      : abbau && aufbau
        ? "Abbau und Aufbau"
        : abbau
          ? "Abbau"
          : aufbau
            ? "Aufbau"
            : "Abbau und Aufbau";
  const teile = [
    meter ? `${METER.format(meter)} m Küchenzeile` : null,
    meterOben ? `${METER.format(meterOben)} m Oberschränke` : null,
  ].filter(Boolean);
  return `${istKueche ? "Küchenmontage" : "Küche"}: ${arbeit}${teile.length ? ` (${teile.join(", ")})` : ""}`;
}

export function kvBausteine(input: {
  festpreis: number;
  ergebnis: Pick<RechnerErgebnis, "preis" | "kosten" | "zeiten" | "team" | "positionen" | "positionenDetails" | "fahrzeugoptionen" | "empfehlungOptionId">;
  anfrage: RechnerAnfrage;
  optionen?: KvOptionen;
  festpreisIstEndpreis?: boolean;
  /** Nur diese Hebel werden eigene Posten. Alles andere bleibt im Kern. */
  hebelNur?: HebelArt[];
  /**
   * `kern_min` (Standard der Funktion): ein Kern unter der Hälfte wird ein Posten, wie bisher.
   * `nie`: nie zusammenklappen, auch wenn der Kern klein oder nicht positiv ist.
   * `immer`: alles in einen Posten, nur wenn der Aufrufer das ausdrücklich will.
   */
  zusammenklappen?: "nie" | "kern_min" | "immer";
  /**
   * Diese Hebel bleiben Leistung der Firma, ihr Betrag steckt im Hauptposten
   * und sie bekommen keine eigene Zeile.
   */
  einrechnen?: readonly HebelArt[];
}): KvBausteine {
  const { ergebnis: e, anfrage } = input;
  const istKueche = anfrage.auftragsart === "kuechenmontage";
  const istEntruempelung = anfrage.auftragsart === "entruempelung";
  const opt = input.optionen ?? {};
  const listenPosten = e.preis?.posten ?? [];
  const arbeitssatz = zeile(listenPosten, ["verkauf.arbeitsstunden"], (b) => /^Arbeitsstunden/.test(b))?.satz ?? ARBEITSSATZ_STANDARD;
  const zeiten = e.zeiten ?? {};

  // ── Hebel ──
  const kandidaten: Array<{ art: HebelArt; posten: KvPosten }> = [];
  const besitzer = expliziteMontage(anfrage);
  // Mit Schalter montage_je_position rechnet der Rechner die Seite des Kunden schon
  // ohne Minuten: nichts mehr abziehen, nur Positionen nur des Kunden nicht nennen.
  const jePosition = anfrage.montage_je_position === "1";
  const nurKunde = new Set(
    [...besitzer.dismantleCustomer, ...besitzer.assembleCustomer].filter((n) => !besitzer.companyNames.includes(n))
  );
  const zerlegt = zerlegteMoebel(e);
  let montageMoebel = zerlegt;
  // Seiten der Firma je Möbel. Mit Schalter: Angabe je Position, sonst (Katalogregel) beide Seiten;
  // „nicht nötig“ und „nur Kunde“ nennt der KV nie (KV-Meldung 10.11., Punkt 4).
  let abbauFirma = besitzer.dismantleCompany;
  let aufbauFirma = besitzer.assembleCompany;
  if (jePosition) {
    // Namen wie die Übersteuerung und die Umzugsgutliste vergleichen (Schreibweise, Leerzeichen).
    const angegeben = new Set(besitzer.alleNamen.map(schluessel));
    const nurKundeK = new Set([...nurKunde].map(schluessel));
    const regel = zerlegt.filter((n) => !angegeben.has(schluessel(n)) && !nurKundeK.has(schluessel(n)));
    // Reihenfolge: aufwendigste zuerst (wie der Rechner zerlegt), dann übrige Angaben; je Schlüssel einmal.
    const ordnen = (namen: Iterable<string>) => {
      const rest = new Map<string, string>();
      for (const n of namen) if (!rest.has(schluessel(n))) rest.set(schluessel(n), n);
      const vorn: string[] = [];
      for (const z of zerlegt) {
        if (rest.has(schluessel(z))) {
          vorn.push(z);
          rest.delete(schluessel(z));
        }
      }
      return [...vorn, ...rest.values()];
    };
    montageMoebel = ordnen([...besitzer.companyNames, ...regel]);
    abbauFirma = ordnen([...besitzer.dismantleCompany, ...regel]);
    aufbauFirma = ordnen([...besitzer.assembleCompany, ...regel]);
  } else if (besitzer.explicit && besitzer.companyNames.length > 0) {
    montageMoebel = besitzer.companyNames;
  }
  const montagePm = (zeiten.demontage ?? 0) + (zeiten.montage ?? 0);
  // Entscheidung 12: die Zeile nennt nur die Seite(n), die die Firma übernimmt.
  // Ohne ausdrückliche Angaben je Position (alte Anfragen) bleibt es bei beiden Seiten.
  const firmaDemontage = !besitzer.explicit || abbauFirma.length > 0;
  const firmaMontage = !besitzer.explicit || aufbauFirma.length > 0;
  const montageNamen =
    besitzer.explicit && firmaDemontage !== firmaMontage
      ? firmaDemontage ? abbauFirma : aufbauFirma
      : montageMoebel;
  let montageTitel = firmaDemontage && !firmaMontage ? "Demontage" : firmaMontage && !firmaDemontage ? "Montage" : "Demontage & Montage";
  // Beide Seiten bei uns, aber nicht für dieselben Möbel: je Seite getrennt nennen (Review 10.11.).
  let montageText = `${montageTitel} (${moebelText(montageNamen)})`;
  if (istEntruempelung) {
    // Entrümpelung: nur Demontage. Aufbau gibt es nicht, das Gut wird entsorgt.
    const namen = (besitzer.explicit ? abbauFirma : montageMoebel);
    const liste = namen.length > 0 ? namen : montageMoebel;
    montageTitel = "Demontage";
    montageText = liste.length > 0 ? `Demontage (${moebelText(liste)})` : "Demontage";
  } else if (besitzer.explicit && firmaDemontage && firmaMontage) {
    const ab = new Set(abbauFirma.map(schluessel));
    const auf = new Set(aufbauFirma.map(schluessel));
    const beide = montageMoebel.filter((n) => ab.has(schluessel(n)) && auf.has(schluessel(n)));
    const nurAb = abbauFirma.filter((n) => !auf.has(schluessel(n)));
    const nurAuf = aufbauFirma.filter((n) => !ab.has(schluessel(n)));
    if (nurAb.length > 0 || nurAuf.length > 0) {
      montageText = [
        beide.length > 0 ? `Demontage & Montage (${moebelText(beide)})` : null,
        nurAb.length > 0 ? `Demontage (${moebelText(nurAb)})` : null,
        nurAuf.length > 0 ? `Montage (${moebelText(nurAuf)})` : null,
      ]
        .filter(Boolean)
        .join(", ");
    }
  }
  // Montage abgewählt (Review I2): Hebel ✕ in der Kalkulation (hebel_aus, der Rechner rechnet dann
  // „Kunde ohne Minuten“) oder ein Paket ohne den Montage-Hebel. Dann übernimmt der Kunde die Montage.
  const hebelAusMontage = hebelAusEnthaelt(anfrage, "montage");
  const paketOhneMontage = input.hebelNur !== undefined && !input.hebelNur.includes("montage");
  // Küchenmontage: die Minuten sind die der Küche, kein Möbel-Montageposten (Review 19.11.).
  if (!istKueche && montageMoebel.length > 0 && montagePm > 0 && !hebelAusMontage) {
    kandidaten.push({
      art: "montage",
      posten: {
        description: montageText,
        quantity: 1,
        unitRate: Math.max(40, auf10((montagePm / 60) * arbeitssatz)),
      },
    });
  }
  const zonen = [an(anfrage, "von_halteverbot") ? strasseAus(anfrage.von_adresse) ?? "Auszug" : null, an(anfrage, "nach_halteverbot") ? strasseAus(anfrage.nach_adresse) ?? "Einzug" : null].filter(
    (z): z is string => z !== null
  );
  if (zonen.length > 0) {
    const satz = zeile(listenPosten, ["verkauf.halteverbot"], (b) => b === "Halteverbotszone")?.satz ?? HALTEVERBOT_STANDARD;
    kandidaten.push({
      art: "halteverbot",
      posten: {
        description: `Halteverbotszone inkl. Beantragung und Schildern (${aufzaehlen(zonen)})`,
        quantity: zonen.length,
        unitRate: cent(satz),
      },
    });
  }
  const kartons = Number(anfrage.einpack_kartons);
  if (Number.isFinite(kartons) && kartons > 0 && (zeiten.packen ?? 0) > 0) {
    kandidaten.push({
      art: "einpacken",
      posten: { description: `Einpackservice (${kartons} Kartons)`, quantity: 1, unitRate: auf10(((zeiten.packen ?? 0) / 60) * arbeitssatz) },
    });
  }
  // Küche (Inhaber 19.11.): Unterschränke/Zeile und Oberschränke je Meter, ein Posten mit beiden Metern.
  const kueche = zeile(listenPosten, ["verkauf.kueche"], (b) => b === "Küche Demontage/Montage");
  const kuecheOben = zeile(listenPosten, ["verkauf.kueche_oben"], (b) => b === "Küche Oberschränke Demontage/Montage");
  const kuecheBetrag = (kueche?.betrag ?? 0) + (kuecheOben?.betrag ?? 0);
  if (kuecheBetrag > 0) {
    kandidaten.push({
      art: "kueche",
      posten: { description: kuechenTitel(anfrage, kueche?.menge ?? null, kuecheOben?.menge ?? null, istKueche), quantity: 1, unitRate: auf10(kuecheBetrag) },
    });
  }

  // Ein Hebel ohne sinnvollen Satz (0, negativ, kaputt) wird kein eigener Posten:
  // er bleibt im Kern, sonst verschöbe er die Summe im KV.
  for (let i = kandidaten.length - 1; i >= 0; i--) {
    const r = kandidaten[i].posten.unitRate;
    if (!Number.isFinite(r) || r <= 0) kandidaten.splice(i, 1);
  }

  const montageWeg = opt.ohneMontage || (besitzer.customerOnly && !jePosition);
  const weg = (art: HebelArt) => (art === "montage" && montageWeg) || (art === "halteverbot" && opt.ohneHalteverbot);
  // Kosten, die wirklich wegfallen: Zonen zum Kostensatz, Montagezeit zum internen Stundensatz.
  const kostenPosten = e.kosten?.posten ?? [];
  const entfalleneKosten =
    (kandidaten.some((k) => k.art === "halteverbot" && weg(k.art))
      ? zonen.length * (zeile(kostenPosten, ["halteverbot"], (b) => b === "Halteverbotszone")?.satz ?? 0)
      : 0) +
    (kandidaten.some((k) => k.art === "montage" && weg(k.art))
      ? (montagePm / 60) * (zeile(kostenPosten, ["personal.arbeit", "personal"], (b) => /^Personal/.test(b))?.satz ?? 0)
      : 0);
  const betrag = (p: KvPosten) => p.unitRate * p.quantity;
  const abzug = input.festpreisIstEndpreis ? 0 : kandidaten.filter((k) => weg(k.art)).reduce((s, k) => s + betrag(k.posten), 0);
  const summe = cent(input.festpreis - abzug);
  let hebel = kandidaten.filter((k) => !weg(k.art));
  if (input.hebelNur) {
    const nur = new Set(input.hebelNur);
    hebel = hebel.filter((k) => nur.has(k.art));
  }
  // Kern als Rest in ganzen Cent: so ergeben die gespeicherten Posten genau den Festpreis.
  let kern = (inCent(summe) - hebel.reduce((s, k) => s + inCent(k.posten.unitRate) * k.posten.quantity, 0)) / 100;
  const einrechnen = new Set(input.einrechnen ?? []);
  if (einrechnen.size > 0) {
    let extra = 0;
    const bleiben: typeof hebel = [];
    for (const k of hebel) {
      if (einrechnen.has(k.art)) extra += inCent(k.posten.unitRate) * k.posten.quantity;
      else bleiben.push(k);
    }
    if (extra !== 0) {
      kern = (inCent(kern) + extra) / 100;
      hebel = bleiben;
    }
  }
  const klappen = input.zusammenklappen ?? "kern_min";

  // ── Kernposten ──
  const option = e.fahrzeugoptionen?.find((o) => o.id === e.empfehlungOptionId) ?? null;
  // Die gerechnete Teamgröße gewinnt. Eine Fahrzeugoption kann die Vorgabe
  // wiederholen, während der Rechner mit einer anderen Größe (Arbeitstag) rechnet.
  const team = e.team?.groesse ?? option?.teamgroesse ?? null;
  // Einsatz fest vorgeben trägt die gewählten Fahrzeuge unter der Id „einsatz“.
  const fahrzeugUmzug = option?.id === "einsatz" && option.name ? option.name : option && /lkw/i.test(option.name) ? "LKW" : "Transporter";
  const fahrzeug = istEntruempelung ? (option?.name ?? "Fahrzeug") : fahrzeugUmzug;
  const kernText = istKueche
    ? `Montageteam${team ? ` (${team} Monteure)` : ""}, inkl. Anfahrt, Werkzeug und Kleinmaterial${an(anfrage, "kueche_hochtragen") ? ", Tragen zum Einbauort" : ""}`
    : istEntruempelung
      ? `Räumung & Abtransport (${team ? `Team ${team} Personen` : "Team"} & ${fahrzeug}, inkl. Anfahrt und Tragewege)`
      : `Umzugsteam${team ? ` (${team} Personen)` : ""} & ${fahrzeugUmzug}, inkl. Anfahrt, aller Kilometer, Möbelschutz und Tragewege`;
  let kernPosten: KvPosten = { description: kernText, quantity: 1, unitRate: kern };
  if (klappen === "immer" || (klappen === "kern_min" && kern < summe * KERN_MIN_ANTEIL)) {
    // Hebel zu groß im Verhältnis: ein Posten mit allem, damit kein Teil billiger wirkt als der Rest.
    const drin = hebel.map((k) => (k.art === "montage" ? montageTitel : k.art === "halteverbot" ? "Halteverbotszone" : k.art === "einpacken" ? "Einpackservice" : "Küche"));
    kernPosten = { description: `${kernText}${drin.length ? `, ${aufzaehlen(drin)}` : ""}`, quantity: 1, unitRate: summe };
    hebel = [];
    kern = summe;
  }

  // ── Leistungen im KV ──
  const montageBeimKunden = montageWeg || hebelAusMontage || paketOhneMontage;
  const montageDabei = montageMoebel.length > 0 && !montageBeimKunden;
  const leistungen: KvLeistungen = {
    transport: {
      owner: "company",
      note: `Be- und Entladen sowie Transport Ihres Umzugsguts laut Umzugsgutliste${team ? `, mit ${team} Personen` : ""}, inkl. Möbelschutz mit Decken und Folie.`,
    },
    dismantling: montageMoebel.length === 0 ? { owner: "none" } : montageDabei ? { owner: "company", note: `${aufzaehlen(montageMoebel)}.` } : { owner: "customer", note: "Den Abbau übernehmen Sie selbst." },
    assembly: montageMoebel.length === 0 ? { owner: "none" } : montageDabei ? { owner: "company", note: `${aufzaehlen(montageMoebel)}.` } : { owner: "customer", note: "Den Aufbau übernehmen Sie selbst." },
    parkingPickup: parkplatz(an(anfrage, "von_halteverbot"), opt.ohneHalteverbot, strasseAus(anfrage.von_adresse)),
    parkingDestination: parkplatz(an(anfrage, "nach_halteverbot"), opt.ohneHalteverbot, strasseAus(anfrage.nach_adresse)),
    packing: Number.isFinite(kartons) && kartons > 0 ? { owner: "company", note: `Einpacken von ca. ${kartons} Kartons.` } : { owner: "customer", note: "Ihre Umzugskartons packen Sie selbst." },
    unpacking: { owner: "customer" },
    materials: Number.isFinite(kartons) && kartons > 0 ? { owner: "company" } : { owner: "none" },
  };
  if (besitzer.explicit && !montageBeimKunden) {
    // Mit Schalter zählen auch Möbel, die der Rechner nach Regel für uns zerlegt (sonst stünde
    // „Den Abbau übernehmen Sie selbst“, obwohl wir Betten und Schränke abbauen).
    leistungen.dismantling = ownerLeistung(abbauFirma, besitzer.dismantleCustomer, "Den Abbau übernehmen Sie selbst.");
    leistungen.assembly = ownerLeistung(aufbauFirma, besitzer.assembleCustomer, "Den Aufbau übernehmen Sie selbst.");
  }

  if (istKueche) {
    // Küchenmontage: kein Umzugsgut, keine Kartons, kein Ziel. Was wir an der Küche tun, steht im
    // Küchenblock des KV (documentDetails.kitchen, siehe kuechenAngaben in uebernahme.ts).
    leistungen.transport = { owner: "none" };
    leistungen.dismantling = { owner: "none" };
    leistungen.assembly = { owner: "none" };
    leistungen.parkingDestination = { owner: "none" };
    leistungen.packing = { owner: "none" };
    leistungen.unpacking = { owner: "none" };
    leistungen.materials = { owner: "none" };
  }

  if (istEntruempelung) {
    leistungen.transport = {
      owner: "company",
      note: `Räumung und Abtransport${team ? ` mit ${team} Personen` : ""}, inkl. Anfahrt und Tragewege.`,
    };
    leistungen.assembly = { owner: "none" };
    leistungen.unpacking = { owner: "none" };
    if (!(Number.isFinite(kartons) && kartons > 0)) {
      leistungen.packing = { owner: "none" };
      leistungen.materials = { owner: "none" };
    }
  }

  // Entsorgung aus dem Verkaufsposten, nach dem Zusammenklappen, damit der Betrag
  // sichtbar bleibt. Der Kern sinkt um denselben Betrag, die Summe bleibt der Festpreis.
  let entsorgung: KvPosten | null = null;
  if (istEntruempelung) {
    const z = zeile(listenPosten, ["verkauf.entsorgung"], (b) => b === "Entsorgung" || /^Entsorgung\b/.test(b));
    if (z && z.betrag > 0) {
      const menge = typeof z.menge === "number" && z.menge > 0 ? ` ca. ${CBM.format(z.menge)} m³` : "";
      const satzCent = inCent(cent(z.betrag));
      const platz = inCent(kernPosten.unitRate);
      if (platz > satzCent) {
        kern = (platz - satzCent) / 100;
        kernPosten = { ...kernPosten, unitRate: kern };
        entsorgung = { description: `Fachgerechte Entsorgung${menge}`, quantity: 1, unitRate: satzCent / 100 };
      } else if (platz > 0) {
        entsorgung = { description: `Fachgerechte Entsorgung${menge}`, quantity: 1, unitRate: platz / 100 };
        kern = 0;
        kernPosten = { ...kernPosten, unitRate: 0 };
      }
    }
  }

  // Kern ≤ 0 ist kein Posten. Beim bisherigen Zusammenklappen steht er schon als Summe im einen Posten.
  const kernZeile = entsorgung
    ? kern > 0 ? [kernPosten] : []
    : kern > 0 || klappen !== "nie" ? [kernPosten] : [];
  const gebaut = [...kernZeile, ...(entsorgung ? [entsorgung] : []), ...hebel.map((k) => k.posten)];
  const mitZuschlag = istEntruempelung ? zuschlagAnwenden(gebaut, summe, kern, anfrage) : { posten: gebaut, summe, kern };

  return {
    posten: mitZuschlag.posten,
    summe: mitZuschlag.summe,
    kern: mitZuschlag.kern,
    hebel: hebel.map((k) => ({ art: k.art, betrag: betrag(k.posten) })),
    abzug,
    entfalleneKosten: Math.round(entfalleneKosten * 100) / 100,
    // Paket: Leistungen genau wie das Paket (dieselbe Regel wie beim Drucken des Paket-KV).
    leistungen: input.hebelNur ? leistungenFuerPaket(leistungen, input.hebelNur, anfrage) : leistungen,
    montageMoebel,
    montageDurchUns: montageDabei,
  };
}

/**
 * Positive Zuschläge aus der ersten passenden Zeile (der Kern, sonst die erste
 * Zeile mit Menge 1). Was nicht mehr hineinpasst, wird auf den Rest gekürzt
 * und die weiteren Zeilen entfallen. Die Gutschrift kommt danach und mindert
 * die Summe, nie unter 0.
 */
function zuschlagAnwenden(
  posten: KvPosten[],
  summe: number,
  kern: number,
  anfrage: RechnerAnfrage
): { posten: KvPosten[]; summe: number; kern: number } {
  const plan = zuschlagPlan(anfrage);
  if (plan.linien.length === 0 && plan.gutschrift <= 0) return { posten, summe, kern };

  const zeilen = posten.map((p) => ({ ...p }));
  const kernCent = inCent(kern);
  const kernIndex = kernCent > 0 ? zeilen.findIndex((p) => p.quantity === 1 && inCent(p.unitRate) === kernCent) : -1;
  let quelle = kernIndex >= 0 ? kernIndex : zeilen.findIndex((p) => p.quantity === 1 && inCent(p.unitRate) > 0);
  const neu: KvPosten[] = [];

  if (quelle >= 0) {
    for (const linie of plan.linien) {
      const q = zeilen[quelle]!;
      const platz = inCent(q.unitRate);
      if (platz <= 0) break;
      const gebaut = zuschlagZeile(linie, platz);
      if (!gebaut) break;
      const genommen = Math.round(inCent(gebaut.unitRate) * gebaut.quantity);
      q.unitRate = (platz - genommen) / 100;
      neu.push(gebaut);
      if (inCent(q.unitRate) <= 0) break;
    }
    if (inCent(zeilen[quelle]!.unitRate) <= 0) {
      zeilen.splice(quelle, 1);
      if (quelle === kernIndex) kern = 0;
    } else if (quelle === kernIndex) {
      kern = zeilen[quelle]!.unitRate;
    }
  }

  let summeCent = inCent(summe);
  const ab = Math.min(Math.max(Math.round(plan.gutschrift * 100), 0), Math.max(summeCent, 0));
  if (ab > 0) {
    neu.push({ description: "Wertanrechnung für verwertbare Gegenstände", quantity: 1, unitRate: -ab / 100 });
    summeCent -= ab;
  }
  return { posten: [...zeilen, ...neu], summe: summeCent / 100, kern };
}

/** Menge und Satz bleiben, wenn beide Cent-Rechnungen denselben Betrag ergeben und er in den Rest passt. Sonst eine Zeile über den Rest. */
function zuschlagZeile(linie: ZuschlagLinie, maxCent: number): KvPosten | null {
  const a = Math.round(linie.unitRate * 100) * linie.quantity;
  const b = Math.round(linie.quantity * linie.unitRate * 100);
  if (Number.isInteger(a) && a === b && a > 0 && a <= maxCent) {
    return { description: linie.description, quantity: linie.quantity, unitRate: linie.unitRate };
  }
  if (maxCent <= 0) return null;
  return { description: linie.description, quantity: 1, unitRate: maxCent / 100 };
}

function parkplatz(gerechnet: boolean, ohne: boolean | undefined, strasse: string | null): { owner: LeistungsTraeger; note?: string } {
  if (!gerechnet) return { owner: "none" };
  if (ohne) return { owner: "customer", note: `Parkmöglichkeit für den Transporter direkt vor dem Haus${strasse ? ` (${strasse})` : ""} stellen Sie sicher.` };
  return { owner: "company", note: `Halteverbotszone${strasse ? ` ${strasse}` : ""}, inkl. Beantragung bei der Stadt und Aufstellen der Schilder.` };
}

// ─── Gültigkeit und Termin-Hinweise ─────────────────────────────────────────

const TAG_MS = 24 * 60 * 60_000;

function tag(iso: string): number {
  return Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10)));
}
function iso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
function istDatum(s: unknown): s is string {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
}

/** Tage von heute bis zum Umzug (negativ = vorbei), null ohne Datum. */
export function tageBisUmzug(heute: string, umzugsdatum: unknown): number | null {
  if (!istDatum(umzugsdatum)) return null;
  return Math.round((tag(umzugsdatum) - tag(heute)) / TAG_MS);
}

/**
 * Gültig 7 Tage, aber nie über den Tag vor dem Umzug hinaus (ein 7-Tage-KV für
 * einen Umzug in 3 Tagen ergibt keinen Sinn). Umzug heute oder morgen: nur heute.
 */
export function kvGueltigBis(heute: string, umzugsdatum: unknown): { datum: string; hinweis: string | null } {
  const plus7 = iso(tag(heute) + 7 * TAG_MS);
  const tage = tageBisUmzug(heute, umzugsdatum);
  if (tage === null) return { datum: plus7, hinweis: null };
  if (tage < 0) return { datum: plus7, hinweis: "Das Umzugsdatum liegt in der Vergangenheit, bitte prüfen." };
  if (tage <= 1) return { datum: heute, hinweis: `Umzug ${tage === 0 ? "heute" : "morgen"}: Der KV gilt nur heute.` };
  const vorTag = iso(tag(umzugsdatum as string) - TAG_MS);
  return vorTag < plus7
    ? { datum: vorTag, hinweis: `Umzug in ${tage} Tagen: Der KV gilt bis zum Vortag.` }
    : { datum: plus7, hinweis: null };
}

/** Warnung, wenn die Halteverbotszone vermutlich nicht mehr rechtzeitig genehmigt wird. */
export function halteverbotVorlaufHinweis(heute: string, umzugsdatum: unknown, zonen: number): string | null {
  if (zonen <= 0) return null;
  const tage = tageBisUmzug(heute, umzugsdatum);
  if (tage === null || tage < 0 || tage >= 14) return null;
  return `Halteverbot: Umzug in ${tage} Tagen, die Genehmigung dauert in Stuttgart oft rund 2 Wochen. Vor dem Senden klären, ob die Zone rechtzeitig steht.`;
}

/** "2026-10-06" → "06.10.2026" */
export function datumDeutsch(isoDatum: string): string {
  return `${isoDatum.slice(8, 10)}.${isoDatum.slice(5, 7)}.${isoDatum.slice(0, 4)}`;
}

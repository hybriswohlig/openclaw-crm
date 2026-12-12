/**
 * Kalkulationsversionen, reiner Kern: Übersteuerungen prüfen, auf die
 * Rechner-Anfrage abbilden, Grundlage-Zeilen mit Herkunft und Kostenzeilen
 * aus dem Rechner-Ergebnis lesen. Keine Datenbank, kein Rechner-Aufruf;
 * das CRM rechnet nie nach, es schickt nur Eingaben und Übersteuerungen.
 */
import type {
  AngebotsWahl,
  KernBefund,
  NeueUebersteuerungsArt,
  PaketpreisVersion,
  Plan5FehlerCode,
  Plan5Schalter,
  PreisModus,
  RechnerPaketpreisPlan5,
  RechnerTagespreis,
  Tagespreis,
  VersionsPreise,
} from "@/lib/angebot-wahl";
import type { BuchungsAnteil } from "./einsatz";
import { paketOhneHebelSperrt, PLAN5_FEHLER_TEXT, standardWahl, wahlPreis } from "@/lib/angebot-wahl";
import type { LeadDaten, RechnerAnfrage } from "@/services/rechner/eingabe";
import { kuecheBereinigen } from "@/services/rechner/kueche-bereinigen";
import type { KostenPosten, RechnerErgebnis } from "@/services/rechner/client";
import {
  istZuschlagKey,
  istZuschlagSchalter,
  pruefeZuschlagWert,
  ZUSCHLAG_REQUEST,
  type ZuschlagKey,
} from "@/lib/entruempelung-zuschlaege";
import { kvBausteine, type HebelArt, type KvPosten } from "@/services/rechner/kv-posten";
import { normalisiereEinsatz, type EinsatzFest } from "@/lib/einsatz-fest";
import { MARGE_HART_MAX_PROZENT, MARGE_HART_MIN_PROZENT, margeErlaubt } from "@/services/rechner/marge";
import { zugangAusTitel } from "@/services/rechner/zugang";

export type Herkunft = "FOTO" | "CHAT" | "KUNDE" | "GOOGLE" | "REGEL" | "STANDARD" | "MANUELL";

/** Grundlage-Zeile → flaches Feld der Rechner-Anfrage. */
export const GRUNDLAGE_FELDER = {
  volumen: "volumen_cbm_vorgabe",
  "beladen.etage": "von_etage",
  "beladen.aufzug": "von_aufzug",
  "beladen.tragweg": "von_tragestrecke",
  "entladen.etage": "nach_etage",
  "entladen.aufzug": "nach_aufzug",
  "entladen.tragweg": "nach_tragestrecke",
  "halteverbot.beladen": "von_halteverbot",
  "halteverbot.entladen": "nach_halteverbot",
  /** Plan 15 (Bauteil 13): Umzugskartons zum Transport (der Kunde packt). Altschlüssel `kartons` gilt als dieser. */
  umzugskartons: "umzugskartons",
  /** Plan 15 (Bauteil 13): Einpackservice, das Team packt (Hebel „Einpacken“ im KV). */
  einpacken: "einpack_kartons",
  /** Plan 15 (Bauteil 4) */
  zimmer: "zimmer",
  wohnflaeche: "wohnflaeche_qm",
  /** Plan 15 (Bauteil 11): Fahrzeiten je Strecke als Handwerte (gewinnen im Rechner über Google). */
  "fahrt.anfahrt_min": "anfahrt_min",
  "fahrt.anfahrt_km": "anfahrt_km",
  "fahrt.strecke_min": "strecke_min",
  "fahrt.strecke_km": "strecke_km",
  "fahrt.rueckfahrt_min": "rueckfahrt_min",
  "fahrt.rueckfahrt_km": "rueckfahrt_km",
  /** Plan 15 (Bauteil 6): Hebel aus (false) über `hebel_aus`. */
  "hebel.montage": "hebel_aus",
  "hebel.kueche": "hebel_aus",
  team: "teamgroesse",
  termin: "umzugsdatum",
  /** Plan 12a (E7): „Anfahrt Team“ aus dem Einsatz, nur als Übersteuerung mit Grund, Euro. */
  anfahrt_team: "anfahrtsgeld_team",
  /** Plan 12b: feste Mietstation (Rechner-ID aus `GET /api/startorte`), Übersteuerung aus dem Einsatz. */
  station: "mietstation",
  /** Plan 12b: feste Fahrzeugklasse (Rechner-ID aus `GET /api/fahrzeuge`), Übersteuerung aus dem Einsatz. */
  fahrzeugklasse: "fahrzeugklasse",
  /** Küche (Inhaber 19.11.): Leistung der Kalkulation, gewinnt über Angebot und Lead. */
  leistung: "auftragsart",
  /** Küche: laufende Meter Küchenzeile (Unterschränke) und Oberschränke. */
  "kueche.meter": "kueche_meter",
  "kueche.meter_oben": "kueche_meter_oben",
  /** Küche: alte Küche abbauen, neue aufbauen, Teile zum Einbauort hochtragen, beim Umzug mitnehmen. */
  "kueche.abbau": "kueche_demontage",
  "kueche.aufbau": "kueche_montage",
  "kueche.hochtragen": "kueche_hochtragen",
  "kueche.mitnehmen": "kueche_mitnehmen",
  ...ZUSCHLAG_REQUEST,
} as const;

/** Schalter der Küche: true = "on", false = Feld entfernt. */
export const KUECHE_SCHALTER = ["kueche.abbau", "kueche.aufbau", "kueche.hochtragen", "kueche.mitnehmen"] as const;
/** Leistungen, die die Kalkulation kennt (Rechner-Auftragsart). */
export const LEISTUNGEN = ["umzug", "kuechenmontage", "entruempelung"] as const;

export type GrundlageKey = keyof typeof GRUNDLAGE_FELDER;

export interface GrundlageZeile {
  key: GrundlageKey;
  wert: string | number | boolean | null;
  herkunft: Herkunft;
  autor?: string;
}

export type UebersteuerungsArt =
  | "eingabe"
  | "zeile"
  | "marge"
  | "satz"
  | "zeitposten"
  | "material_frei"
  // Plan 15 (Bauteil 3): Größenklasse, Volumen, Gewicht einer Position ohne Katalogtreffer.
  | "position"
  // KV-Meldung 10.11.: wer je Möbel abbaut und aufbaut (Schlüssel `moebel`, eine Liste für alle).
  | "montage"
  // Plan 5b (Entscheidung 4): nur `preismodus` geht an den Rechner.
  | NeueUebersteuerungsArt
  /** Betrag eines Hebel-Postens in den Hauptposten falten. Der Service bleibt bei der Firma. */
  | "kv_einrechnen"
  /** Fester Kundenpreis in Euro. Die Marge ergibt sich daraus und der Preis bleibt stehen. */
  | "festpreis"
  /** KV trotz fehlender Belade- oder Entladeadresse, mit Grund. Geht nicht an den Rechner. */
  | "adresse_risiko"
  /** Personen, Stunden, Fahrzeuge und Tage. Ersetzt die Annahmen des Rechners, geht nicht an ihn. */
  | "einsatz";

/** Wert von Paket- und Tagespreis (Euro); ohne Bezeichnung, damit Leser von Posten-Werten weiter passen. */
export interface PreisWert {
  betrag: number;
  bezeichnung?: undefined;
  minuten?: undefined;
}

/** Wert der Übersteuerung `position` (Plan 15, Bauteil 3), je Stück. */
export interface PositionWert {
  groessenklasse?: "klein" | "mittel" | "gross" | "sperrig";
  volumenCbm?: number;
  gewichtKg?: number;
  bezeichnung?: undefined;
  betrag?: undefined;
  minuten?: undefined;
}

/** Wer eine Seite übernimmt: wir, der Kunde, oder niemand („nicht nötig“). */
export type MontageTraeger = "company" | "customer" | "none";

/**
 * Wert der Übersteuerung `montage` (Schlüssel `moebel`): je Position (Schlüssel
 * `positionSchluessel`) Abbau und Aufbau. Beides „none“ heißt „nicht nötig“: der
 * Rechner zerlegt die Position dann auch gegen seine Regel nicht.
 */
export interface MontageWert {
  positionen: Record<string, { abbau: MontageTraeger; aufbau: MontageTraeger }>;
  bezeichnung?: undefined;
  betrag?: undefined;
  minuten?: undefined;
}

export const MONTAGE_KEY = "moebel";
const MONTAGE_MAX = 300;

/** Schlüssel einer Position: Name klein, Leerzeichen zusammengezogen. */
export function positionSchluessel(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLocaleLowerCase("de-DE");
}

/** Altschlüssel `kartons` (bis Plan 15 Einpackservice) gilt in Entwürfen als Umzugskartons. */
export function eingabeSchluessel(key: string): string {
  return key === "kartons" ? "umzugskartons" : key;
}

/** Wert von Zeitposten und freiem Material. */
export interface PostenWert {
  bezeichnung: string;
  minuten?: number;
  betrag?: number;
}

export interface Uebersteuerung {
  id: string;
  art: UebersteuerungsArt;
  key: string;
  rechnerwert: number | string | boolean | null;
  /** Paket- und Tagespreis: `{ betrag }` in Euro; Darstellung und Preismodus als Text; Position: Korrektur. */
  wert: number | string | boolean | PostenWert | PreisWert | PositionWert | MontageWert | EinsatzFest | null;
  /** Plan 15 (Bauteil 13): Migration 0065 hat den Altschlüssel `kartons` (Einpackservice) zu `umzugskartons` umgedeutet. */
  umgedeutet?: "kartons";
  grund: string;
  autor: { userId: string | null; quelle: "mensch" | "agent" };
  zeit: string;
  fotoRef: string | null;
  /** Plan 16: Herkunft einer Kundenänderung (Chat, Eingabe, Bot); fehlt bei Änderungen von Hand. */
  herkunft?: "chat" | "eingabe" | "bot" | "foto";
}

export interface Kostenzeile {
  key: string;
  bezeichnung: string;
  formel: string | null;
  betrag: number;
  uebersteuert: boolean;
}

/** Ungültige Übersteuerung. Routen antworten darauf mit 400 und dem Text. */
export class UebersteuerungFehler extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UebersteuerungFehler";
  }
}

const ARTEN: readonly UebersteuerungsArt[] = [
  "eingabe",
  "position",
  "montage",
  "zeile",
  "marge",
  "satz",
  "zeitposten",
  "material_frei",
  "paketpreis",
  "tagespreis",
  "kv_darstellung",
  "preismodus",
  "kv_einrechnen",
  "festpreis",
  "adresse_risiko",
  "einsatz",
];
/** Arten aus Plan 5b: nur mit dem Firmen-Schalter, keine außer `preismodus` geht an den Rechner. */
export const PLAN5_ARTEN: ReadonlySet<UebersteuerungsArt> = new Set(["paketpreis", "tagespreis", "kv_darstellung", "preismodus"]);
const SLUG = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const SAETZE = { arbeit: "satz_arbeit", fahrt: "satz_fahrt" } as const;
const AUFZUG = new Set(["keiner", "klein", "gross"]);
const GRUNDLAGE_KEYS = Object.keys(GRUNDLAGE_FELDER) as GrundlageKey[];

function istGrundlageKey(key: string): key is GrundlageKey {
  return Object.prototype.hasOwnProperty.call(GRUNDLAGE_FELDER, key);
}

/** Zahl aus number oder Text ("18,5" wie "18.5"); null, wenn keine endliche Zahl. */
function zahl(wert: unknown): number | null {
  if (typeof wert === "number") return Number.isFinite(wert) ? wert : null;
  if (typeof wert === "string" && wert.trim() !== "") {
    const n = Number(wert.trim().replace(",", "."));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function istDatum(wert: unknown): wert is string {
  if (typeof wert !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(wert)) return false;
  const [j, m, t] = wert.split("-").map(Number);
  const d = new Date(Date.UTC(j, m - 1, t));
  return d.getUTCFullYear() === j && d.getUTCMonth() === m - 1 && d.getUTCDate() === t;
}

function pruefeEingabe(key: GrundlageKey, wert: unknown): number | string | boolean {
  switch (key) {
    case "volumen": {
      const n = zahl(wert);
      if (n === null || n <= 0) throw new UebersteuerungFehler("Volumen muss größer als 0 sein");
      return n;
    }
    case "beladen.etage":
    case "entladen.etage": {
      const n = zahl(wert);
      // Höchstens eine Nachkommastelle: 0,5 = Hochparterre.
      if (n === null || n < -5 || n > 60 || Math.abs(n * 10 - Math.round(n * 10)) > 1e-9) {
        throw new UebersteuerungFehler("Etage muss zwischen -5 und 60 liegen (höchstens eine Nachkommastelle)");
      }
      return n;
    }
    case "beladen.aufzug":
    case "entladen.aufzug": {
      const s = typeof wert === "string" ? wert.trim().toLowerCase().replace(/ß/g, "ss") : "";
      if (!AUFZUG.has(s)) throw new UebersteuerungFehler("Aufzug muss keiner, klein oder gross sein");
      return s;
    }
    case "beladen.tragweg":
    case "entladen.tragweg": {
      const n = zahl(wert);
      if (n === null || n < 0) throw new UebersteuerungFehler("Tragweg darf nicht negativ sein");
      return n;
    }
    case "halteverbot.beladen":
    case "halteverbot.entladen":
      if (typeof wert !== "boolean") throw new UebersteuerungFehler("Halteverbot muss ja oder nein sein");
      return wert;
    case "kueche.abbau":
    case "kueche.aufbau":
    case "kueche.hochtragen":
    case "kueche.mitnehmen":
      if (typeof wert !== "boolean") throw new UebersteuerungFehler("Küche: ja oder nein");
      return wert;
    case "kueche.meter":
    case "kueche.meter_oben": {
      const n = zahl(wert);
      if (n === null || n < 0 || n > 50) throw new UebersteuerungFehler("Küchenmeter zwischen 0 und 50");
      return Math.round(n * 100) / 100;
    }
    case "leistung": {
      const s = typeof wert === "string" ? wert.trim() : "";
      if (!(LEISTUNGEN as readonly string[]).includes(s)) throw new UebersteuerungFehler("Leistung muss Umzug, Küchenmontage oder Entrümpelung sein");
      return s;
    }
    case "umzugskartons":
    case "einpacken": {
      const n = zahl(wert);
      if (n === null || !Number.isInteger(n) || n < 0 || n > 2000) throw new UebersteuerungFehler("Kartons müssen eine ganze Zahl von 0 bis 2.000 sein");
      return n;
    }
    case "zimmer": {
      const n = zahl(wert);
      if (n === null || n < 1 || n > 30 || Math.abs(n * 2 - Math.round(n * 2)) > 1e-9) {
        throw new UebersteuerungFehler("Zimmer zwischen 1 und 30 (halbe Zimmer erlaubt)");
      }
      return n;
    }
    case "wohnflaeche": {
      const n = zahl(wert);
      if (n === null || n < 5 || n > 2000) throw new UebersteuerungFehler("Wohnfläche zwischen 5 und 2.000 m²");
      return n;
    }
    case "fahrt.anfahrt_min":
    case "fahrt.strecke_min":
    case "fahrt.rueckfahrt_min": {
      const n = zahl(wert);
      if (n === null || !Number.isInteger(n) || n < 1 || n > 600) throw new UebersteuerungFehler("Fahrzeit: ganze Minuten von 1 bis 600");
      return n;
    }
    case "fahrt.anfahrt_km":
    case "fahrt.strecke_km":
    case "fahrt.rueckfahrt_km": {
      const n = zahl(wert);
      if (n === null || n <= 0 || n > 2000) throw new UebersteuerungFehler("Strecke: Kilometer größer als 0, höchstens 2.000");
      return Math.round(n * 10) / 10;
    }
    case "hebel.montage":
    case "hebel.kueche":
      if (typeof wert !== "boolean") throw new UebersteuerungFehler("Hebel muss an (true) oder aus (false) sein");
      return wert;
    case "team": {
      const n = zahl(wert);
      if (n === null || !Number.isInteger(n) || n < 1 || n > 20) {
        throw new UebersteuerungFehler("Team muss eine ganze Zahl von 1 bis 20 sein");
      }
      return n;
    }
    case "termin": {
      const s = typeof wert === "string" ? wert.trim() : wert;
      if (!istDatum(s)) throw new UebersteuerungFehler("Termin muss ein Datum JJJJ-MM-TT sein");
      return s;
    }
    case "anfahrt_team": {
      const n = zahl(wert);
      if (n === null || n < 0 || n > 1000) throw new UebersteuerungFehler("Anfahrt Team muss zwischen 0 und 1.000 Euro liegen");
      return Math.round(n * 100) / 100;
    }
    case "station":
    case "fahrzeugklasse": {
      const t = typeof wert === "string" ? wert.trim() : "";
      if (t === "" || t.length > 100 || t === "auto") {
        throw new UebersteuerungFehler(key === "station" ? "Station: Rechner-ID fehlt" : "Fahrzeugklasse: Rechner-ID fehlt");
      }
      return t;
    }
    default: {
      if (!istZuschlagKey(key)) throw new UebersteuerungFehler("Unbekanntes Feld");
      try {
        return pruefeZuschlagWert(key, wert);
      } catch (e) {
        throw new UebersteuerungFehler(e instanceof Error ? e.message : "Ungültiger Wert");
      }
    }
  }
}

function pruefePosten(art: "zeitposten" | "material_frei", wert: unknown): PostenWert {
  if (!wert || typeof wert !== "object" || Array.isArray(wert)) {
    throw new UebersteuerungFehler(art === "zeitposten" ? "Zeitposten: ungültiger Eintrag" : "Material: ungültiger Eintrag");
  }
  const roh = wert as Record<string, unknown>;
  const bezeichnung = typeof roh.bezeichnung === "string" ? roh.bezeichnung.trim() : "";
  if (bezeichnung.length < 1 || bezeichnung.length > 80) {
    throw new UebersteuerungFehler(
      art === "zeitposten" ? "Zeitposten: Bezeichnung muss 1–80 Zeichen haben" : "Material: Bezeichnung muss 1–80 Zeichen haben"
    );
  }
  if (art === "zeitposten") {
    const minuten = zahl(roh.minuten);
    if (minuten === null || !Number.isInteger(minuten) || minuten < 1 || minuten > 600) {
      throw new UebersteuerungFehler("Zeitposten: Minuten müssen eine ganze Zahl von 1 bis 600 sein");
    }
    return { bezeichnung, minuten };
  }
  const betrag = zahl(roh.betrag);
  if (betrag === null || betrag < 0) throw new UebersteuerungFehler("Material: Betrag darf nicht negativ sein");
  return { bezeichnung, betrag };
}

/**
 * Prüft und normalisiert eine Übersteuerung (Art, Schlüssel, Wert, Grund).
 * `wert: null` hebt eine Übersteuerung auf (bei Zeitposten und freiem Material:
 * entfernt den Eintrag mit diesem Schlüssel). `id`, `zeit` und Autor setzt der Dienst.
 */
export function pruefeUebersteuerung(e: { art: string; key: string; wert: unknown; grund: string }): {
  art: UebersteuerungsArt;
  key: string;
  wert: Uebersteuerung["wert"];
  grund: string;
} {
  const grund = typeof e.grund === "string" ? e.grund.trim() : "";
  if (grund === "") throw new UebersteuerungFehler("Grund fehlt");
  if (!(ARTEN as readonly string[]).includes(e.art)) throw new UebersteuerungFehler(`Unbekannte Art: ${e.art}`);
  const art = e.art as UebersteuerungsArt;
  const key = typeof e.key === "string" ? e.key.trim() : "";

  switch (art) {
    case "eingabe": {
      const k = eingabeSchluessel(key);
      if (!istGrundlageKey(k)) throw new UebersteuerungFehler(`Unbekanntes Feld: ${key}`);
      return { art, key: k, wert: e.wert === null ? null : pruefeEingabe(k, e.wert), grund };
    }
    case "position": {
      const k = positionSchluessel(key);
      if (k === "" || k.length > 120) throw new UebersteuerungFehler("Position: Name fehlt");
      return { art, key: k, wert: e.wert === null ? null : pruefePosition(e.wert), grund };
    }
    case "montage": {
      if (key !== MONTAGE_KEY) throw new UebersteuerungFehler(`Montage: Schlüssel muss ${MONTAGE_KEY} sein`);
      return { art, key, wert: e.wert === null ? null : pruefeMontage(e.wert), grund };
    }
    case "zeile": {
      if (key === "") throw new UebersteuerungFehler("Schlüssel fehlt");
      // Der Rechner ersetzt nur Kostenzeilen mit echtem Schlüssel: Ersatzschlüssel des
      // alten Rechners (zeile.N) und Preiszeilen (verkauf.*) hätten keine Wirkung.
      if (key.startsWith("zeile.") || key.startsWith("verkauf.")) {
        throw new UebersteuerungFehler(`Zeile nicht übersteuerbar: ${key}`);
      }
      // Freies Material zählt der Rechner nach Position (material_frei.<n>): nach dem
      // Entfernen eines Eintrags rückt der nächste nach und erbte den Zeilenbetrag.
      if (key.startsWith("material_frei.")) {
        throw new UebersteuerungFehler("Freies Material bitte über material_frei ändern, nicht über die Kostenzeile.");
      }
      if (e.wert === null) return { art, key, wert: null, grund };
      const n = zahl(e.wert);
      if (n === null || n < 0) throw new UebersteuerungFehler("Betrag darf nicht negativ sein");
      return { art, key, wert: n, grund };
    }
    case "marge": {
      if (e.wert === null) return { art, key: "marge", wert: null, grund };
      const n = zahl(e.wert);
      // Außerhalb 30 bis 60 % erlaubt, mit Warnung in der Ansicht (18.11.); hart nur 0 bis 90.
      if (n === null || !margeErlaubt(n)) {
        throw new UebersteuerungFehler(`Marge zwischen ${MARGE_HART_MIN_PROZENT} und ${MARGE_HART_MAX_PROZENT} %`);
      }
      return { art, key: "marge", wert: n, grund };
    }
    case "satz": {
      if (!Object.prototype.hasOwnProperty.call(SAETZE, key)) throw new UebersteuerungFehler(`Unbekannter Satz: ${key}`);
      if (e.wert === null) return { art, key, wert: null, grund };
      const n = zahl(e.wert);
      if (n === null || n <= 0) throw new UebersteuerungFehler("Satz muss größer als 0 sein");
      return { art, key, wert: n, grund };
    }
    case "zeitposten":
    case "material_frei": {
      if (key === "") throw new UebersteuerungFehler("Schlüssel fehlt");
      return { art, key, wert: e.wert === null ? null : pruefePosten(art, e.wert), grund };
    }
    case "paketpreis": {
      if (!SLUG.test(key)) throw new UebersteuerungFehler(`Unbekanntes Paket: ${key}`);
      return { art, key, wert: e.wert === null ? null : { betrag: pruefeBetrag(e.wert, "Paketpreis") }, grund };
    }
    case "tagespreis": {
      const [datum, slug, ...rest] = key.split(":");
      if (!istDatum(datum) || rest.length > 0 || (slug !== undefined && !SLUG.test(slug))) {
        throw new UebersteuerungFehler("Tagespreis: Schlüssel muss JJJJ-MM-TT oder JJJJ-MM-TT:paket sein");
      }
      return { art, key, wert: e.wert === null ? null : { betrag: pruefeBetrag(e.wert, "Tagespreis") }, grund };
    }
    case "kv_darstellung": {
      if (key !== "kv") throw new UebersteuerungFehler("KV-Darstellung: Schlüssel muss kv sein");
      if (e.wert !== null && e.wert !== "ein_posten" && e.wert !== "posten") {
        throw new UebersteuerungFehler("KV-Darstellung muss ein_posten oder posten sein");
      }
      return { art, key, wert: e.wert, grund };
    }
    case "preismodus": {
      if (key !== "modus") throw new UebersteuerungFehler("Preismodus: Schlüssel muss modus sein");
      if (e.wert !== null && e.wert !== "fest" && e.wert !== "stunden") {
        throw new UebersteuerungFehler("Preismodus muss fest oder stunden sein");
      }
      return { art, key, wert: e.wert, grund };
    }
    case "kv_einrechnen": {
      if (!istHebelArt(key)) throw new UebersteuerungFehler("Einrechnen: Schlüssel muss montage, halteverbot, einpacken oder kueche sein");
      if (e.wert !== null && e.wert !== true && e.wert !== false) throw new UebersteuerungFehler("Einrechnen muss wahr oder falsch sein");
      return { art, key, wert: e.wert, grund };
    }
    case "festpreis": {
      if (key !== "preis") throw new UebersteuerungFehler("Festpreis: Schlüssel muss preis sein");
      if (e.wert === null) return { art, key, wert: null, grund };
      const n = zahl(e.wert);
      if (n === null || n <= 0) throw new UebersteuerungFehler("Festpreis muss größer als 0 sein");
      return { art, key, wert: Math.round(n * 100) / 100, grund };
    }
    case "adresse_risiko": {
      if (key !== "kv") throw new UebersteuerungFehler("Adresse: Schlüssel muss kv sein");
      if (e.wert !== null && e.wert !== true) throw new UebersteuerungFehler("Adresse-Risiko muss bestätigt sein");
      if (e.wert === true && grund.length < 3) throw new UebersteuerungFehler("Grund fehlt");
      return { art, key, wert: e.wert, grund };
    }
    case "einsatz": {
      if (key !== "fest") throw new UebersteuerungFehler("Einsatz: Schlüssel muss fest sein");
      if (e.wert === null) return { art, key, wert: null, grund };
      const n = normalisiereEinsatz(e.wert);
      if (!n.ok) throw new UebersteuerungFehler(n.meldung);
      return { art, key, wert: n.wert, grund };
    }
  }
}

const HEBEL_ARTEN = ["montage", "halteverbot", "einpacken", "kueche"] as const;
function istHebelArt(key: string): key is HebelArt {
  return (HEBEL_ARTEN as readonly string[]).includes(key);
}

const GROESSEN = new Set(["klein", "mittel", "gross", "sperrig"]);

function pruefePosition(wert: unknown): PositionWert {
  if (!wert || typeof wert !== "object" || Array.isArray(wert)) throw new UebersteuerungFehler("Position: ungültige Korrektur");
  const roh = wert as Record<string, unknown>;
  const aus: PositionWert = {};
  if (roh.groessenklasse !== undefined && roh.groessenklasse !== null && roh.groessenklasse !== "") {
    const g = typeof roh.groessenklasse === "string" ? roh.groessenklasse.toLowerCase().replace(/ß/g, "ss") : "";
    if (!GROESSEN.has(g)) throw new UebersteuerungFehler("Größenklasse muss klein, mittel, gross oder sperrig sein");
    aus.groessenklasse = g as PositionWert["groessenklasse"];
  }
  if (roh.volumenCbm !== undefined && roh.volumenCbm !== null && roh.volumenCbm !== "") {
    const n = zahl(roh.volumenCbm);
    if (n === null || n <= 0 || n > 30) throw new UebersteuerungFehler("Volumen je Stück: größer als 0, höchstens 30 m³");
    aus.volumenCbm = Math.round(n * 1000) / 1000;
  }
  if (roh.gewichtKg !== undefined && roh.gewichtKg !== null && roh.gewichtKg !== "") {
    const n = zahl(roh.gewichtKg);
    if (n === null || n <= 0 || n > 2000) throw new UebersteuerungFehler("Gewicht je Stück: größer als 0, höchstens 2.000 kg");
    aus.gewichtKg = Math.round(n * 10) / 10;
  }
  if (Object.keys(aus).length === 0) throw new UebersteuerungFehler("Position: Größenklasse, Volumen oder Gewicht angeben");
  return aus;
}

function istMontageTraeger(w: unknown): w is MontageTraeger {
  return w === "company" || w === "customer" || w === "none";
}

/** Wahl je Möbel prüfen: höchstens 300 Positionen, je Abbau und Aufbau company, customer oder none. */
export function pruefeMontage(wert: unknown): MontageWert {
  const roh = wert && typeof wert === "object" && !Array.isArray(wert) ? (wert as Record<string, unknown>).positionen : undefined;
  if (!roh || typeof roh !== "object" || Array.isArray(roh)) throw new UebersteuerungFehler("Montage: positionen fehlt");
  const eintraege = Object.entries(roh as Record<string, unknown>);
  if (eintraege.length === 0) throw new UebersteuerungFehler("Montage: keine Position");
  if (eintraege.length > MONTAGE_MAX) throw new UebersteuerungFehler(`Montage: höchstens ${MONTAGE_MAX} Positionen`);
  const positionen: MontageWert["positionen"] = {};
  for (const [name, w] of eintraege) {
    const k = positionSchluessel(name);
    if (k === "" || k.length > 120) throw new UebersteuerungFehler("Montage: Name fehlt");
    const o = w && typeof w === "object" ? (w as Record<string, unknown>) : {};
    if (!istMontageTraeger(o.abbau) || !istMontageTraeger(o.aufbau)) {
      throw new UebersteuerungFehler(`Montage: Abbau und Aufbau müssen company, customer oder none sein (${name})`);
    }
    positionen[k] = { abbau: o.abbau, aufbau: o.aufbau };
  }
  return { positionen };
}

/** Betrag in Euro aus Zahl, Text oder `{ betrag }`; größer als 0. */
function pruefeBetrag(wert: unknown, was: string): number {
  const roh = wert && typeof wert === "object" && !Array.isArray(wert) ? (wert as Record<string, unknown>).betrag : wert;
  const n = zahl(roh);
  if (n === null || n <= 0) throw new UebersteuerungFehler(`${was} muss größer als 0 sein`);
  return Math.round(n * 100) / 100;
}

/** Wirksame Übersteuerungen: je Art und Schlüssel die letzte der Liste (Reihenfolge der ersten Nennung bleibt). */
function wirksame(liste: Uebersteuerung[]): Map<string, Uebersteuerung> {
  const m = new Map<string, Uebersteuerung>();
  // Review M5: Altschlüssel `kartons` und `umzugskartons` sind dieselbe Eingabe (die letzte wirkt).
  for (const u of liste) m.set(`${u.art}\u0000${u.art === "eingabe" ? eingabeSchluessel(u.key) : u.key}`, u);
  return m;
}

/** Übersteuerungen, die gerade wirken: je Art und Schlüssel die letzte, ohne aufgehobene (wert null). */
export function wirksameUebersteuerungen(liste: Uebersteuerung[]): Uebersteuerung[] {
  return [...wirksame(liste).values()].filter((u) => u.wert !== null);
}

function wirksamFuer(liste: Uebersteuerung[], art: UebersteuerungsArt, key: string): Uebersteuerung | undefined {
  let treffer: Uebersteuerung | undefined;
  for (const u of liste) if (u.art === art && u.key === key) treffer = u;
  return treffer;
}

/**
 * Basis-Anfrage plus Übersteuerungen → Anfrage an den Rechner. Die Basis bleibt
 * unverändert. `heute` wird immer das Bezugsdatum der Version.
 */
/**
 * Stellt eine Rechner-Anfrage auf eine andere Leistung um (Übersteuerung „leistung“).
 * Küchenmontage: ein Ort (Einbauort auf der Von-Seite, sonst die Zielseite dorthin), keine
 * Zielseite, Standard Aufbau und Hochtragen. Zurück zu Umzug: Küchen-Standards weg, Zielseite an.
 */
function feldText(w: RechnerAnfrage[string] | undefined): string | null {
  return typeof w === "string" && w !== "" ? w : null;
}

export function leistungUmstellen(a: RechnerAnfrage, leistung: string): void {
  if (leistung === "kuechenmontage") {
    // Nur Einzugsadresse: sie wird zum Einbauort. Die Zielseite bleibt (ohne nach_vorhanden).
    if (!feldText(a.von_adresse) && feldText(a.nach_adresse)) {
      for (const k of Object.keys(a).filter((k) => k.startsWith("von_"))) delete a[k];
      for (const k of Object.keys(a).filter((k) => k.startsWith("nach_"))) {
        if (k !== "nach_vorhanden") a[`von_${k.slice("nach_".length)}`] = a[k];
      }
    }
    a.kueche_montage = "on";
    a.kueche_hochtragen = "on";
  } else {
    delete a.kueche_montage;
    delete a.kueche_hochtragen;
    if (leistung === "umzug") a.nach_vorhanden = "on";
  }
  a.auftragsart = leistung;
}

export function anfrageMitUebersteuerungen(
  basis: RechnerAnfrage,
  liste: Uebersteuerung[],
  opts: { referenceDate: string; paketHebel?: Record<string, HebelArt[]> }
): RechnerAnfrage {
  const a: RechnerAnfrage = { ...basis };
  const zeilen: Array<{ key: string; betrag: number }> = [];
  const zeitposten: Array<Record<string, unknown>> = [];
  const material: Array<Record<string, unknown>> = [];
  let zeilenArt = false;
  let zeitpostenArt = false;
  let materialArt = false;
  const hebelAus = new Set<string>(
    typeof basis.hebel_aus === "string" ? (JSON.parse(basis.hebel_aus) as string[]) : []
  );
  const positionen = new Map<string, PositionWert>();
  let montage: MontageWert["positionen"] | null = null;

  // Leistung zuerst: sie stellt die Anfrage um, die übrigen Eingaben gelten danach.
  const leistung = wirksamFuer(liste, "eingabe", "leistung");
  if (leistung && typeof leistung.wert === "string" && leistung.wert !== feldText(a.auftragsart)) {
    leistungUmstellen(a, leistung.wert);
  }
  // Entrümpelung: Montage und Küche sind standardmäßig aus. Eine Übersteuerung
  // auf „an“ nimmt sie unten wieder aus der Liste. Umzug und Küchenmontage
  // bleiben ohne diesen Satz. Mit Paketen fällt hebel_aus am Ende weg.
  if (feldText(a.auftragsart) === "entruempelung") {
    hebelAus.add("montage");
    hebelAus.add("kueche");
  }

  for (const u of wirksame(liste).values()) {
    if (u.art === "zeile") zeilenArt = true;
    if (u.art === "zeitposten") zeitpostenArt = true;
    if (u.art === "material_frei") materialArt = true;
    if (u.wert === null) continue; // aufgehoben bzw. Eintrag entfernt

    switch (u.art) {
      case "eingabe": {
        // Altschlüssel `kartons` (Plan 15): Umzugskartons, nicht mehr Einpackservice.
        const key = eingabeSchluessel(u.key);
        if (!istGrundlageKey(key)) break;
        const feld = GRUNDLAGE_FELDER[key];
        if (key === "leistung") break;
        // Küchenmontage hat keine Zielseite: Angaben zum Entladen gelten dort nicht.
        if (feldText(a.auftragsart) === "kuechenmontage" && (key.startsWith("entladen.") || key === "halteverbot.entladen")) break;
        if (key === "halteverbot.beladen" || key === "halteverbot.entladen" || (KUECHE_SCHALTER as readonly string[]).includes(key)) {
          if (u.wert === true) a[feld] = "on";
          else delete a[feld];
        } else if (key === "einpacken") {
          delete a.einpack_ohne_anzahl;
          if (u.wert === 0) delete a[feld];
          else a[feld] = String(u.wert);
        } else if (key === "hebel.montage" || key === "hebel.kueche") {
          const hebel = key === "hebel.montage" ? "montage" : "kueche";
          if (u.wert === false) hebelAus.add(hebel);
          else hebelAus.delete(hebel);
        } else if (istZuschlagSchalter(key)) {
          if (u.wert === true) a[feld] = "on";
          else delete a[feld];
        } else if (typeof u.wert !== "object") {
          a[feld] = String(u.wert);
        }
        // Angaben zum Ziel schalten die Zielseite ein (wie rechnerAnfrageAus).
        if (key.startsWith("entladen.") || (key === "halteverbot.entladen" && u.wert === true)) a.nach_vorhanden = "on";
        break;
      }
      case "position":
        if (u.wert && typeof u.wert === "object" && !("bezeichnung" in u.wert && u.wert.bezeichnung)) {
          positionen.set(u.key, u.wert as PositionWert);
        }
        break;
      case "montage":
        if (u.wert && typeof u.wert === "object" && "positionen" in u.wert) montage = (u.wert as MontageWert).positionen;
        break;
      case "zeile":
        if (typeof u.wert === "number") zeilen.push({ key: u.key, betrag: u.wert });
        break;
      case "marge":
        a.marge_prozent = String(u.wert);
        break;
      case "satz":
        if (u.key === "arbeit" || u.key === "fahrt") a[SAETZE[u.key]] = String(u.wert);
        break;
      case "zeitposten":
        if (istPostenWert(u.wert)) {
          zeitposten.push({ bezeichnung: u.wert.bezeichnung, minuten: u.wert.minuten, ...(u.grund ? { grund: u.grund } : {}) });
        }
        break;
      case "material_frei":
        if (istPostenWert(u.wert)) material.push({ bezeichnung: u.wert.bezeichnung, betrag: u.wert.betrag });
        break;
      // Plan 5b: Paket- und Tagespreis, Darstellung gehen nicht an den Rechner; der
      // Preismodus wirkt über `mitPlan5Feldern` (Dienst), nur mit dem Firmen-Schalter.
      case "paketpreis":
      case "tagespreis":
      case "kv_darstellung":
      case "preismodus":
      case "kv_einrechnen":
      case "festpreis":
      case "adresse_risiko":
        break;
    }
  }

  const setzeListe = (feld: string, art: boolean, werte: Array<Record<string, unknown>>) => {
    if (!art) return;
    if (werte.length > 0) a[feld] = werte;
    else delete a[feld];
  };
  // Plan 15 (Bauteil 6): Hebel aus, sortiert (stabiler Hash); leer = Feld weg. Review I6: mit
  // Paketen nie, denn dort schalten die Pakete die Hebel (eine Paketkarte verspricht sie).
  const mitPaketen = !!opts.paketHebel && Object.keys(opts.paketHebel).length > 0;
  if (hebelAus.size > 0 && !mitPaketen) a.hebel_aus = JSON.stringify([...hebelAus].sort());
  else delete a.hebel_aus;
  // Plan 15 (Bauteil 3): Korrektur je Position ohne Katalogtreffer (Name wie im Inventar).
  if (positionen.size > 0 && Array.isArray(a.positionen_freitext)) {
    a.positionen_freitext = a.positionen_freitext.map((p) => {
      const k = positionen.get(positionSchluessel(String(p.name ?? "")));
      if (!k) return p;
      return {
        ...p,
        ...(k.groessenklasse ? { groessenklasse: k.groessenklasse } : {}),
        ...(k.volumenCbm ? { volumenCbm: k.volumenCbm } : {}),
        ...(k.gewichtKg ? { gewichtKg: k.gewichtKg } : {}),
      };
    });
  }
  // KV-Meldung 10.11.: Wahl je Möbel als abbau/aufbau je Freitextzeile (Schalter montage_je_position).
  // „Nicht nötig“ auf beiden Seiten: demontage nein, dann zerlegt der Rechner auch nach Regel nicht.
  const wahl = montage;
  if (wahl && Array.isArray(a.positionen_freitext)) {
    a.montage_je_position = "1";
    a.positionen_freitext = a.positionen_freitext.map((p) => {
      const w = wahl[positionSchluessel(String(p.name ?? ""))];
      if (!w) return p;
      const { demontage: _alt, ...rest } = p;
      const keiner = w.abbau === "none" && w.aufbau === "none";
      return {
        ...rest,
        abbau: w.abbau,
        aufbau: w.aufbau,
        zerlegt: w.abbau === "company" || w.aufbau === "company",
        ...(keiner ? { demontage: "nein" } : {}),
      };
    });
  }
  setzeListe("zeilen_uebersteuerung", zeilenArt, zeilen);
  setzeListe("zeitposten", zeitpostenArt, zeitposten);
  setzeListe("material_frei", materialArt, material);

  if (opts.paketHebel && Object.keys(opts.paketHebel).length > 0) a.paket_hebel = JSON.stringify(opts.paketHebel);
  a.heute = opts.referenceDate;
  return kuecheBereinigen(a);
}

function zuschlagStandard(): Record<ZuschlagKey, { wert: false | null; herkunft: "STANDARD" }> {
  const aus = {} as Record<ZuschlagKey, { wert: false | null; herkunft: "STANDARD" }>;
  for (const key of Object.keys(ZUSCHLAG_REQUEST) as ZuschlagKey[]) {
    aus[key] = { wert: istZuschlagSchalter(key) ? false : null, herkunft: "STANDARD" };
  }
  return aus;
}

function autorText(u: Uebersteuerung): string {
  return u.autor.userId ?? u.autor.quelle;
}

function volumenHerkunft(lead: LeadDaten): Herkunft {
  const zeilen = lead.inventar.filter((z) => z.mitnehmen && z.menge > 0 && z.name.trim() !== "");
  if (zeilen.length === 0) return "REGEL";
  if (zeilen.some((z) => z.quelle === "foto")) return "FOTO";
  if (zeilen.some((z) => z.quelle === "chat")) return "CHAT";
  if (zeilen.some((z) => z.quelle === "operator")) return "MANUELL";
  return "KUNDE";
}

/**
 * Grundlage-Zeilen (eine je GrundlageKey, feste Reihenfolge) mit Wert und Herkunft.
 * Eine wirksame Eingabe-Übersteuerung gewinnt (Herkunft MANUELL, Autor aus der Übersteuerung).
 */
export function grundlageAus(lead: LeadDaten, ergebnis: RechnerErgebnis | null, liste: Uebersteuerung[]): GrundlageZeile[] {
  const ausLead = (wert: string | number | boolean | null, wennDa: Herkunft = "KUNDE") => ({
    wert,
    herkunft: (wert === null || wert === false ? "STANDARD" : wennDa) as Herkunft,
  });
  const team = ergebnis?.team?.groesse ?? null;
  // Dieselbe Zuordnung wie rechnerAnfrageAus: "Erdgeschoss" ohne Etage ergibt Etage 0.
  const zv = zugangAusTitel(lead.zugangVon);
  const zn = zugangAusTitel(lead.zugangNach);
  // Küche: Standard aus der (ggf. übersteuerten) Leistung, wie rechnerAnfrageAus/leistungUmstellen.
  const leistungU = wirksamFuer(liste, "eingabe", "leistung");
  const leistungWert = typeof leistungU?.wert === "string" ? leistungU.wert : lead.auftragsart;
  const istKueche = leistungWert === "kuechenmontage";
  const istEntruempelung = leistungWert === "entruempelung";

  const basis: Record<GrundlageKey, { wert: string | number | boolean | null; herkunft: Herkunft }> = {
    volumen: { wert: ergebnis?.volumen?.nettoCbm ?? null, herkunft: volumenHerkunft(lead) },
    "beladen.etage": ausLead(lead.etageVon ?? zv.etage ?? null),
    "beladen.aufzug": ausLead(zv.aufzug ?? null),
    "beladen.tragweg": ausLead(lead.tragestreckeVonM),
    "entladen.etage": ausLead(lead.etageNach ?? zn.etage ?? null),
    "entladen.aufzug": ausLead(zn.aufzug ?? null),
    "entladen.tragweg": ausLead(lead.tragestreckeNachM),
    "halteverbot.beladen": ausLead(lead.halteverbot),
    "halteverbot.entladen": ausLead(lead.halteverbotNach ?? false),
    umzugskartons: lead.packService
      ? { wert: null, herkunft: "STANDARD" }
      : lead.kartons
        ? { wert: lead.kartons, herkunft: "KUNDE" }
        : lead.chatKartons
          ? { wert: lead.chatKartons.anzahl, herkunft: "CHAT" }
          : { wert: null, herkunft: "STANDARD" },
    einpacken: ausLead(lead.packService && lead.kartons ? lead.kartons : null),
    zimmer: ausLead(lead.zimmer),
    wohnflaeche: ausLead(lead.wohnflaecheQm),
    "fahrt.anfahrt_min": { wert: null, herkunft: "STANDARD" },
    "fahrt.anfahrt_km": { wert: null, herkunft: "STANDARD" },
    "fahrt.strecke_min": { wert: null, herkunft: "STANDARD" },
    "fahrt.strecke_km": { wert: null, herkunft: "STANDARD" },
    "fahrt.rueckfahrt_min": { wert: null, herkunft: "STANDARD" },
    "fahrt.rueckfahrt_km": { wert: null, herkunft: "STANDARD" },
    "hebel.montage": { wert: !istEntruempelung, herkunft: "STANDARD" },
    "hebel.kueche": { wert: !istEntruempelung, herkunft: "STANDARD" },
    team: { wert: team, herkunft: team === null ? "STANDARD" : "REGEL" },
    termin: ausLead(lead.umzugsdatum),
    anfahrt_team: { wert: null, herkunft: "STANDARD" },
    station: { wert: null, herkunft: "STANDARD" },
    fahrzeugklasse: { wert: null, herkunft: "STANDARD" },
    leistung: { wert: lead.auftragsart ?? "umzug", herkunft: "REGEL" },
    "kueche.meter": { wert: null, herkunft: "STANDARD" },
    "kueche.meter_oben": { wert: null, herkunft: "STANDARD" },
    "kueche.abbau": { wert: false, herkunft: "STANDARD" },
    "kueche.aufbau": { wert: istKueche, herkunft: istKueche ? "REGEL" : "STANDARD" },
    "kueche.hochtragen": { wert: istKueche, herkunft: istKueche ? "REGEL" : "STANDARD" },
    "kueche.mitnehmen": { wert: false, herkunft: "STANDARD" },
    ...zuschlagStandard(),
  };

  return GRUNDLAGE_KEYS.map((key) => {
    const u = wirksamFuer(liste, "eingabe", key) ?? (key === "umzugskartons" ? wirksamFuer(liste, "eingabe", "kartons") : undefined);
    if (u && u.wert !== null && typeof u.wert !== "object") {
      return { key, wert: u.wert, herkunft: "MANUELL" as const, autor: autorText(u) };
    }
    return { key, ...basis[key] };
  });
}

function postenKey(p: KostenPosten, index: number): string {
  return p.key ?? `zeile.${index}`;
}

/** Kostenzeilen aus `kosten.posten`; Zeilen ohne Schlüssel (alter Rechner) heißen "zeile.<Index>". */
export function kostenzeilenAus(ergebnis: RechnerErgebnis | null, liste: Uebersteuerung[]): Kostenzeile[] {
  const posten = ergebnis?.kosten?.posten ?? [];
  return posten.map((p, i) => {
    const key = postenKey(p, i);
    const u = wirksamFuer(liste, "zeile", key);
    return {
      key,
      bezeichnung: p.bezeichnung,
      formel: p.formel ?? null,
      betrag: p.betrag,
      uebersteuert: p.quelle === "uebersteuert" || (u !== undefined && u.wert !== null),
    };
  });
}

/** Kostenzeile mit diesem Schlüssel (nur kosten.posten: nur sie kann zeilen_uebersteuerung ersetzen). */
function kostenPosten(ergebnis: RechnerErgebnis | null, key: string): KostenPosten | undefined {
  const kosten = ergebnis?.kosten?.posten ?? [];
  return kosten.find((p, idx) => postenKey(p, idx) === key);
}

/**
 * Wert, den der Rechner für ein Feld genutzt hat (für `rechnerwert` einer neuen
 * Übersteuerung). Eingaben aus der Anfrage, berechnete Größen aus dem Ergebnis.
 */
export function rechnerwertFuer(
  art: UebersteuerungsArt,
  key: string,
  anfrage: RechnerAnfrage,
  ergebnis: RechnerErgebnis | null
): number | string | boolean | null {
  const text = (feld: string): string | null => {
    const w = anfrage[feld];
    return typeof w === "string" && w !== "" ? w : null;
  };
  switch (art) {
    case "eingabe": {
      key = eingabeSchluessel(key);
      if (!istGrundlageKey(key)) return null;
      const feld = GRUNDLAGE_FELDER[key];
      if (key === "halteverbot.beladen" || key === "halteverbot.entladen" || (KUECHE_SCHALTER as readonly string[]).includes(key)) {
        return text(feld) === "on";
      }
      if (key === "leistung") return text(feld) ?? "umzug";
      if (key === "hebel.montage" || key === "hebel.kueche") {
        const aus = text(feld);
        return !(aus ? (JSON.parse(aus) as string[]).includes(key.slice("hebel.".length)) : false);
      }
      if (key.startsWith("fahrt.")) {
        const f = ergebnis?.fahrtAufschluesselung;
        const [teil, einheit] = key.slice("fahrt.".length).split("_") as ["anfahrt" | "strecke" | "rueckfahrt", "min" | "km"];
        return f ? f[teil][einheit] : zahl(text(feld));
      }
      if (key === "volumen") return ergebnis?.volumen?.nettoCbm ?? zahl(text(feld));
      if (key === "team") return ergebnis?.team?.groesse ?? zahl(text(feld));
      if (key === "termin" || key === "beladen.aufzug" || key === "entladen.aufzug" || key === "station" || key === "fahrzeugklasse") {
        return text(feld);
      }
      return zahl(text(feld));
    }
    case "zeile":
      return kostenPosten(ergebnis, key)?.betrag ?? null;
    case "marge":
      return ergebnis?.preis?.margeWirksamProzent ?? ergebnis?.preis?.margeProzent ?? zahl(text("marge_prozent"));
    case "satz": {
      if (key !== "arbeit" && key !== "fahrt") return null;
      const ausAnfrage = zahl(text(SAETZE[key]));
      if (ausAnfrage !== null) return ausAnfrage;
      return kostenPosten(ergebnis, `personal.${key}`)?.satz ?? null;
    }
    case "zeitposten":
    case "material_frei":
      return null;
    case "position": {
      const p = (ergebnis?.positionen ?? []).find((x) => positionSchluessel(x.name) === key);
      return p ? p.volumenCbm : null;
    }
    case "montage":
      return null;
    case "paketpreis": {
      const p = (ergebnis?.paketpreise ?? []).find((x) => x.slug === key);
      return p?.festpreis ?? null;
    }
    case "tagespreis": {
      const [datum, slug] = key.split(":");
      const t = (ergebnis?.tagespreise ?? []).find((x) => x.datum === datum);
      if (!t) return null;
      return slug ? t.paketpreise?.find((x) => x.slug === slug)?.festpreis ?? null : t.festpreis;
    }
    case "kv_darstellung":
      return "posten";
    case "preismodus":
      return "fest";
    case "kv_einrechnen":
      return false;
    case "festpreis":
      return ergebnis?.preis?.festpreis ?? null;
    case "adresse_risiko":
      return null;
    case "einsatz":
      return ergebnis?.team?.groesse ?? null;
  }
}

function istPostenWert(w: Uebersteuerung["wert"]): w is PostenWert {
  return !!w && typeof w === "object" && "bezeichnung" in w;
}

// ════════════════════════════════════════════════════════════════════════
// Plan 5b: Pakete, Tage, Stunden in der Version (Task K)
// ════════════════════════════════════════════════════════════════════════

function betragAus(w: Uebersteuerung["wert"]): number | null {
  return w && typeof w === "object" && "betrag" in w && typeof w.betrag === "number" && Number.isFinite(w.betrag) ? w.betrag : null;
}

/** Preismodus aus der Anpassung `preismodus` (letzte Nennung, aufgehoben = fest). */
export function preisModusAus(liste: Uebersteuerung[]): PreisModus {
  return wirksamFuer(liste, "preismodus", "modus")?.wert === "stunden" ? "stunden" : "fest";
}

/** KV-Darstellung aus der Anpassung `kv_darstellung`. Wirkt auch ohne den Firmen-Schalter. */
export function kvDarstellungAus(liste: Uebersteuerung[]): "posten" | "ein_posten" {
  return wirksamFuer(liste, "kv_darstellung", "kv")?.wert === "ein_posten" ? "ein_posten" : "posten";
}

/** Fester Kundenpreis in Euro (letzte Nennung, aufgehoben = keiner). Geht nicht an den Rechner. */
export function festpreisAus(liste: Uebersteuerung[]): number | null {
  const w = wirksamFuer(liste, "festpreis", "preis")?.wert;
  return typeof w === "number" && Number.isFinite(w) && w > 0 ? w : null;
}

/** Hebel, deren Betrag im Hauptposten steckt und die keine eigene Zeile bekommen. */
export function einrechnenAus(liste: Uebersteuerung[]): HebelArt[] {
  const aus: HebelArt[] = [];
  for (const art of HEBEL_ARTEN) {
    if (wirksamFuer(liste, "kv_einrechnen", art)?.wert === true) aus.push(art);
  }
  return aus;
}

/** Rechnerpreis mit Paketpreis-Anpassung `paketpreis` (Schlüssel = Slug, Wert `{ betrag }`). */
function paketMitAnpassung(p: RechnerPaketpreisPlan5, u: Uebersteuerung | undefined): PaketpreisVersion {
  const betrag = u ? betragAus(u.wert) : null;
  return {
    ...p,
    festpreis: betrag ?? p.festpreis,
    rechnerFestpreis: p.festpreis,
    uebersteuert: betrag !== null && u ? { betrag, grund: u.grund } : null,
  };
}

/** Paketpreise der Version aus dem Rechner und den wirksamen Paketpreis-Anpassungen. */
export function paketpreiseAus(rechner: readonly RechnerPaketpreisPlan5[] | undefined, liste: Uebersteuerung[]): PaketpreisVersion[] {
  return (rechner ?? []).map((p) => paketMitAnpassung(p, wirksamFuer(liste, "paketpreis", p.slug)));
}

/** Eine Anpassung nur, wenn sie einen Betrag setzt (eine aufgehobene gilt als keine). */
function mitBetrag(u: Uebersteuerung | undefined): Uebersteuerung | undefined {
  return u && betragAus(u.wert) !== null ? u : undefined;
}

/**
 * Eigens gesetzte Tagespreis-Anpassung (`<datum>` bzw. `<datum>:<slug>`), ohne die
 * Paketpreis-Anpassung, die an jedem Tag als Differenz wirkt. Für die Vorbelegung
 * im Termin-Dialog.
 */
export function tagespreisAnpassung(liste: Uebersteuerung[], datum: string, paketSlug: string | null): { betrag: number; grund: string } | null {
  const u = mitBetrag(wirksamFuer(liste, "tagespreis", paketSlug === null ? datum : `${datum}:${paketSlug}`));
  return u ? { betrag: betragAus(u.wert)!, grund: u.grund } : null;
}

/** Was „Tage anbieten“ an einem Tag festlegt (ohne Preise). */
export type TagKonfig = Pick<Tagespreis, "datum" | "slots" | "note" | "empfohlen">;

/** Euro auf den Cent, ohne Gleitkomma-Reste (1480 + 70 = 1550, nicht 1549.9999). */
const aufCent = (eur: number) => Math.round(eur * 100) / 100;

/**
 * Differenz einer wirksamen Paketpreis-Anpassung zum Rechnerpreis des Pakets am
 * Basistag (F2, Regel des Koordinators zu I3): Anpassung minus Rechnerpreis. null
 * ohne Anpassung oder ohne Rechnerpreis am Basistag (dann gibt es keine Differenz,
 * und der Tag braucht einen eigenen Preis `<datum>:<slug>`).
 */
export function paketpreisDifferenz(
  liste: Uebersteuerung[],
  basis: readonly RechnerPaketpreisPlan5[] | null | undefined,
  slug: string
): { differenz: number; betrag: number; grund: string } | null {
  const u = mitBetrag(wirksamFuer(liste, "paketpreis", slug));
  if (!u) return null;
  const rechner = (basis ?? []).find((p) => p.slug === slug)?.festpreis ?? null;
  if (rechner === null) return null;
  const betrag = betragAus(u.wert)!;
  return { differenz: aufCent(betrag - rechner), betrag, grund: u.grund };
}

/**
 * Paketpreis an einem angebotenen Tag (F2, I3). Vorrang: eigene Anpassung
 * `<datum>:<slug>` (fester Betrag); sonst wirkt eine Paketpreis-Anpassung als
 * dieselbe Differenz auf den Rechnerpreis des Pakets an diesem Tag; sonst der
 * Rechnerpreis. Nichts wird gerechnet außer dieser einen Differenz.
 */
function paketAmTag(
  p: RechnerPaketpreisPlan5,
  datum: string,
  liste: Uebersteuerung[],
  basis: readonly RechnerPaketpreisPlan5[] | null | undefined
): PaketpreisVersion {
  const eigen = mitBetrag(wirksamFuer(liste, "tagespreis", `${datum}:${p.slug}`));
  if (eigen) return paketMitAnpassung(p, eigen);
  const d = p.festpreis === null ? null : paketpreisDifferenz(liste, basis, p.slug);
  if (!d || p.festpreis === null) return paketMitAnpassung(p, undefined);
  const festpreis = aufCent(p.festpreis + d.differenz);
  return { ...p, festpreis, rechnerFestpreis: p.festpreis, uebersteuert: { betrag: festpreis, grund: d.grund } };
}

/**
 * Tagespreise der Version: je angebotenem Tag (Reihenfolge nach Datum) der
 * Rechnerpreis des Tages, mit Anpassung `<datum>` bzw. `<datum>:<slug>`. Fehlt der
 * Tag in der Rechner-Antwort, hat er keinen Preis (sperrt nicht still mit altem Wert).
 *
 * `basisPaketpreise` (Paketpreise des Rechners am Basistag, nur mit „Angebot aus
 * Kalkulation“): Eine Paketpreis-Anpassung wirkt an jedem Tag als dieselbe
 * Differenz (Anpassung minus Rechnerpreis des Pakets am Basistag) auf den
 * Rechnerpreis des Pakets an diesem Tag. Eine eigene Anpassung `<datum>:<slug>`
 * geht vor; wird sie aufgehoben, gilt wieder die Differenz. Ohne
 * `basisPaketpreise` wirken Paketpreis-Anpassungen an keinem Tag.
 */
export function tagespreiseAus(
  rechner: readonly RechnerTagespreis[] | undefined,
  konfig: readonly TagKonfig[],
  liste: Uebersteuerung[],
  basisPaketpreise: readonly RechnerPaketpreisPlan5[] | null = null,
  anteil: BuchungsAnteil | null = null
): Tagespreis[] {
  return [...konfig]
    .sort((a, b) => a.datum.localeCompare(b.datum))
    .map((k) => {
      const r = (rechner ?? []).find((t) => t.datum === k.datum) ?? null;
      const u = wirksamFuer(liste, "tagespreis", k.datum);
      const betrag = u ? betragAus(u.wert) : null;
      return {
        datum: k.datum,
        wochentag: r?.wochentag ?? wochentagAus(k.datum),
        feiertag: r?.feiertag ?? false,
        festpreis: r ? betrag ?? r.festpreis : null,
        rechnerFestpreis: r?.festpreis ?? null,
        selbstkosten: r?.selbstkosten ?? 0,
        margeProzent: r?.margeProzent ?? null,
        gruende: r?.gruende ?? [],
        uebersteuert: r && betrag !== null && u ? { betrag, grund: u.grund } : null,
        paketpreise: r?.paketpreise ? r.paketpreise.map((p) => paketAmTag(p, k.datum, liste, basisPaketpreise)) : null,
        slots: k.slots,
        note: k.note,
        empfohlen: k.empfohlen,
        // Plan 12b (E6): Buchung und Anteil des Tages einfrieren; ohne Buchung bleibt das Objekt wie vorher.
        vehicleBookingId: r?.buchungId ?? null,
        ...(r?.buchungId ? { buchungsanteil: anteil && anteil.buchungId === r.buchungId ? anteil : null } : {}),
      };
    });
}

/**
 * Paket an einem Tag unter der Untergrenze (seit 18.11. die Selbstkosten), nur durch eine
 * Paketpreis-Anpassung als Differenz (F2, I3: die Untergrenze gilt je Tag; eigene
 * Tagesanpassungen prüft schon `pruefeUntergrenze`). `grenzeFuer` liefert die
 * Untergrenze aus Selbstkosten und Rundung des Pakets an diesem Tag.
 */
export function paketpreisUnterGrenzeAmTag(
  tage: readonly Tagespreis[],
  liste: Uebersteuerung[],
  grenzeFuer: (p: PaketpreisVersion) => number | null
): { datum: string; slug: string; grenze: number } | null {
  for (const t of tage) {
    for (const p of t.paketpreise ?? []) {
      if (p.festpreis === null || !p.uebersteuert) continue;
      if (mitBetrag(wirksamFuer(liste, "tagespreis", `${t.datum}:${p.slug}`))) continue;
      const grenze = grenzeFuer(p);
      if (grenze !== null && p.festpreis < grenze) return { datum: t.datum, slug: p.slug, grenze };
    }
  }
  return null;
}

const WOCHENTAGE = ["so", "mo", "di", "mi", "do", "fr", "sa"] as const;
function wochentagAus(datum: string): Tagespreis["wochentag"] {
  const [j, m, t] = datum.split("-").map(Number);
  return WOCHENTAGE[new Date(Date.UTC(j, m - 1, t)).getUTCDay()];
}

/** Kundenpreise einer gespeicherten (gesperrten) Version, wie `wahlPreis` sie braucht. */
export function versionsPreiseAusZeile(v: {
  pricingMode: PreisModus | string;
  priceCents: number | null;
  kvItems: KvPosten[] | null;
  packagePrices: PaketpreisVersion[] | null;
  dayPrices: Tagespreis[] | null;
}): VersionsPreise {
  return {
    pricingMode: v.pricingMode === "stunden" ? "stunden" : "fest",
    priceCents: v.priceCents,
    kvItems: v.kvItems ?? [],
    packagePrices: v.packagePrices ?? [],
    dayPrices: v.dayPrices ?? [],
  };
}

/**
 * Kundenpreise, wie das Sperren sie festschreibt: `priceCents` und `kvItems` sind
 * die der Standardwahl (empfohlenes Paket am empfohlenen Tag, Entscheidung 5), im
 * Stundenmodus die Schätzung ohne Pakete und Tage. Grundlage für `preisHash` auf
 * der Seite und beim Sperren (ein Weg, damit der Hash in beiden gleich ist).
 */
export function kundenPreiseAus(
  p: {
    pricingMode: PreisModus;
    hauptCent: number | null;
    hauptPosten: KvPosten[];
    packagePrices: PaketpreisVersion[];
    dayPrices: Tagespreis[];
    stundenCent?: number | null;
  },
  empfohlenesPaket: string | null
): VersionsPreise {
  if (p.pricingMode === "stunden") {
    return { pricingMode: "stunden", priceCents: p.stundenCent ?? null, kvItems: p.hauptPosten, packagePrices: [], dayPrices: [] };
  }
  const roh: VersionsPreise = {
    pricingMode: "fest",
    priceCents: p.hauptCent,
    kvItems: p.hauptPosten,
    packagePrices: p.packagePrices,
    dayPrices: p.dayPrices,
  };
  const w = wahlPreis(roh, standardWahl(roh, p.packagePrices.length > 0 ? empfohlenesPaket : null));
  return { ...roh, priceCents: w?.priceCents ?? null, kvItems: w?.kvItems ?? [] };
}

/**
 * Kundenpreise einer gerechneten Version ohne Posten je Wahl: Grundlage von
 * `preisHash` auf der Kalkulationsseite und beim Sperren (derselbe Weg in beiden).
 * Pakete nur mit „Angebot aus Kalkulation“, Tage nur mit „Tagespreise“.
 */
export function kundenPreiseOhnePosten(p: {
  schalter: Plan5Schalter;
  pricingMode: PreisModus;
  hauptCent: number | null;
  packagePrices: PaketpreisVersion[] | null | undefined;
  dayPrices: Tagespreis[] | null | undefined;
  stundenCent: number | null;
  empfohlenesPaket: string | null;
}): VersionsPreise {
  return kundenPreiseAus(
    {
      pricingMode: p.pricingMode,
      hauptCent: p.hauptCent,
      hauptPosten: [],
      packagePrices: p.schalter.angebotAusKalkulation ? p.packagePrices ?? [] : [],
      dayPrices: p.schalter.tagespreise ? p.dayPrices ?? [] : [],
      stundenCent: p.stundenCent,
    },
    p.empfohlenesPaket
  );
}

/** „Halteverbotszone inkl. … (Auszug)“ → „Halteverbotszone inkl. …“ */
const kurzText = (t: string) => t.split(" (")[0].trim();

/**
 * Posten des Hauptpreises bei Firmen mit Schalter (F13): Kern + Hebel, nie
 * automatisch zu einem Posten zusammengeklappt; Summe = Preis auf den Cent.
 * Mit `kv_darstellung = ein_posten` ein Posten mit allen Leistungen im Text.
 */
export function hauptPostenAus(
  e: RechnerErgebnis,
  anfrage: RechnerAnfrage,
  festpreisEur: number,
  einPosten: boolean,
  einrechnen: readonly HebelArt[] = []
): KvPosten[] {
  const kv = kvBausteine({
    festpreis: festpreisEur,
    ergebnis: e,
    anfrage,
    festpreisIstEndpreis: true,
    zusammenklappen: "nie",
    einrechnen,
  });
  if (!einPosten || kv.posten.length <= 1) return kv.posten;
  const [kern, ...hebel] = kv.posten;
  return [
    {
      description: `${kern.description}, ${hebel.map((h) => kurzText(h.description)).join(", ")}`,
      quantity: 1,
      unitRate: Math.round(kv.posten.reduce((s, x) => s + Math.round(x.unitRate * 100) * x.quantity, 0)) / 100,
    },
  ];
}

/**
 * Welche Wahl die Quotation beim Sperren bekommt, nach derselben Regel wie
 * `kundenwahlAnwenden` (F2, Review M3): das Paket des Kunden (`kunde.paketSlug`,
 * schon nach `wahlPaketSlug` aus den gebundenen Optionen bestimmt), solange es
 * Paketpreise hat, sonst das Standardpaket; der Tag des Kunden, solange er
 * angeboten ist, sonst der Standardtag. Kein weiterer Rückfall: hat genau diese
 * Wahl keinen Preis, null (das Sperren lehnt dann mit Hinweis ab, statt einen
 * Preis zu schreiben, den das Portal nicht zeigt und die Annahme mit
 * `zero_price` ablehnt).
 */
export function sperrWahl(
  preise: VersionsPreise,
  standard: AngebotsWahl,
  kunde: AngebotsWahl
): { wahl: AngebotsWahl; preis: { priceCents: number; kvItems: KvPosten[] } } | null {
  const paketSlug =
    kunde.paketSlug !== null && preise.packagePrices.some((p) => p.slug === kunde.paketSlug) ? kunde.paketSlug : standard.paketSlug;
  const datum = kunde.datum !== null && preise.dayPrices.some((t) => t.datum === kunde.datum) ? kunde.datum : standard.datum;
  const wahl = { paketSlug, datum };
  const preis = wahlPreis(preise, wahl);
  return preis ? { wahl, preis } : null;
}

// ─── Eine Sperr-Regel für Dienst und Seite (Entscheidungen 5, 14, 15) ─────────

export const PAKETE_TEXT = "Sperren mit Paketpreisen kommt später. Bis dahin den Preis über die Paketpreise pflegen.";
export const STUNDEN_TEXT = "Das Angebot ist ein Stunden-KV: bitte weiter über das Angebotsformular bearbeiten.";
export const STUNDEN_OHNE_TAGE_TEXT = "Im Stundenmodus gibt es keine Tagespreise. Bitte die Tage entfernen oder Festpreis wählen.";
export const STUNDEN_OHNE_PAKETE_TEXT = "Ein Stunden-KV hat keine Paketoptionen. Bitte die Paketoptionen entfernen oder Festpreis wählen.";

export type SperrCode = Plan5FehlerCode | "PAKETE" | "STUNDEN" | "RECHNER_FEHLER" | "UNGUELTIG";

export interface SperrRegel {
  schalter: Plan5Schalter;
  autor: "mensch" | "agent";
  /** Deal hat Paketoptionen (`quotation_package_options`). */
  hatPakete: boolean;
  /** Die vorhandene Quotation ist ein Stunden-KV (`is_variable`). */
  angebotIstStunden: boolean;
  pricingMode: PreisModus;
  modusWechselBestaetigt: boolean;
  /** Zahl der angebotenen Tage der Version. */
  tage: number;
  /** Nach dem Rechnen; fehlt es, prüft die Regel nur die Punkte davor. */
  preise?: {
    /** Je Paketoption des Deals: Slug (null = frei angelegt), wirksamer Preis, Hebel aus dem Katalog. */
    pakete: { slug: string | null; preis: number | null; hebel: readonly HebelArt[] | null; uebersteuert: boolean }[];
    /** Nur im Stundenmodus. */
    stunden: {
      kalkulierbar: boolean;
      hinweis: string | null;
      zusatzposten: number;
      /** Zahl der Transporter der Schätzung; der Kottke-VPS rechnet genau einen (K1). */
      transporter?: number;
    } | null;
    istKottke: boolean;
    /** Kern-Befund je Wahl. */
    kerne: KernBefund[];
    anzahlungPasst: boolean;
  };
}

/**
 * Warum sich eine Version nicht sperren lässt, oder null. Dieselbe Regel (Code und
 * Text) für `sperren` im Dienst und für den Sperrgrund der Kalkulationsseite.
 */
export function sperrBefund(r: SperrRegel): { code: SperrCode; text: string } | null {
  const f = (code: Plan5FehlerCode) => ({ code, text: PLAN5_FEHLER_TEXT[code] });
  const mitSchalter = r.schalter.angebotAusKalkulation;
  if (!mitSchalter && r.hatPakete) return { code: "PAKETE", text: PAKETE_TEXT };
  if (!mitSchalter && r.pricingMode === "stunden") return { code: "STUNDEN", text: STUNDEN_TEXT };
  if (r.autor === "agent" && r.tage > 0) return f("TAGESPREIS_NUR_MENSCH");
  if (r.pricingMode === "stunden" && r.autor === "agent") return f("STUNDEN_NUR_MENSCH");
  // Kein stiller Wechsel vom Stunden-KV zum Festpreis: ein Mensch bestätigt, ein Agent nie.
  if (r.pricingMode === "fest" && r.angebotIstStunden) {
    if (r.autor === "agent") return f("STUNDEN_NUR_MENSCH");
    if (!r.modusWechselBestaetigt) return f("MODUSWECHSEL");
  }
  if (r.pricingMode === "stunden" && r.tage > 0) return { code: "UNGUELTIG", text: STUNDEN_OHNE_TAGE_TEXT };
  if (r.pricingMode === "stunden" && r.hatPakete) return { code: "UNGUELTIG", text: STUNDEN_OHNE_PAKETE_TEXT };
  const p = r.preise;
  if (!p || !mitSchalter) return null;
  for (const x of p.pakete) {
    if (x.slug === null || x.preis === null) return f("PAKET_OHNE_PREIS");
    // Ein Paket ohne Hebel im Katalog (außer Basis) sperrt, solange sein Preis nicht begründet gesetzt ist (F7).
    if (!x.uebersteuert && x.hebel !== null && paketOhneHebelSperrt({ slug: x.slug, hebel: x.hebel })) return f("PAKET_OHNE_HEBEL");
  }
  if (p.stunden) {
    if (!p.stunden.kalkulierbar) {
      return { code: "RECHNER_FEHLER", text: `Stunden nicht kalkulierbar: ${p.stunden.hinweis ?? "keine Stundensätze für diese Firma."}` };
    }
    if (p.istKottke && p.stunden.zusatzposten > 0) return f("STUNDEN_ZUSATZ_VPS");
    // Der VPS-Renderer kennt keine Zahl der Fahrzeuge und rechnet mit einem Transporter.
    if (p.istKottke && p.stunden.transporter !== undefined && p.stunden.transporter !== 1) return f("STUNDEN_TRANSPORTER_VPS");
  }
  if (p.kerne.some((k) => k.art === "negativ")) return f("KERN_NEGATIV");
  if (!p.anzahlungPasst) return f("ANZAHLUNG_UEBER_PREIS");
  return null;
}

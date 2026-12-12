/**
 * Belade- und Entladeort, von denen nur der Ort oder die PLZ bekannt ist.
 * Die Strecke rechnet von Ortsmitte zu Ortsmitte. Eine fehlende Ortsangabe
 * bleibt der starke Hinweis „Adressen fehlen“.
 */
import { ADRESSE_FOLGT, ORT_OHNE_STRASSE, ORT_STRECKE_TEXT } from "@/lib/kalkulation-p15";
import { adresseFuerRoute, istAdresseGenau } from "@/lib/adresse-regel";
import { brauchtEntladeadresse } from "@/lib/kalkulation-annahmen";
import type { RechnerAnfrage } from "@/services/rechner/eingabe";

export { ORT_OHNE_STRASSE, ORT_STRECKE_TEXT };

export type Ortslage = "genau" | "ort" | "keine";

export interface AdressLage {
  lage: Ortslage;
  /** Text für die Geokodierung, null ohne verwertbaren Ort. */
  route: string | null;
  /** Ortsname für den KV, ohne Straße und ohne PLZ. */
  ort: string | null;
}

const FOLGT = /adresse\s+folgt/i;

/** „75389 Unterreichenbach“ und „Unterreichenbach, Baden-Württemberg“ → „Unterreichenbach“. */
export function ortName(text: string): string {
  const t = text.replace(/\s+/g, " ").trim();
  const plzVorn = /^(\d{4,5})\s+(.+)$/.exec(t);
  if (plzVorn) return plzVorn[2].split(",")[0].trim();
  const kopf = t.split(",")[0].trim();
  if (/\d/.test(kopf)) {
    const nachPlz = t.match(/\b\d{5}\s+([^,]+)/);
    if (nachPlz) return nachPlz[1].trim();
  }
  return kopf;
}

/** Genau (Straße), nur Ort/PLZ, oder keine verwertbare Angabe. „Adresse folgt“ ist keine Angabe. */
export function lageDerAdresse(text: unknown): AdressLage {
  if (typeof text !== "string" || FOLGT.test(text)) return { lage: "keine", route: null, ort: null };
  const route = adresseFuerRoute(text);
  if (!route) return { lage: "keine", route: null, ort: null };
  if (istAdresseGenau(text)) return { lage: "genau", route, ort: ortName(route) };
  return { lage: "ort", route, ort: ortName(route) };
}

export interface OrtsPaar {
  von: string;
  nach: string;
  vonOrt: string;
  nachOrt: string;
}

/**
 * Beide Seiten sind Orte, mindestens eine ohne Straße, keine Seite fehlt.
 * Ohne Entladeort (Entrümpelung, Küche) gibt es keine Strecke von Ort zu Ort.
 */
export function ortsPaar(anfrage: RechnerAnfrage | null | undefined): OrtsPaar | null {
  const a = anfrage ?? {};
  if (!brauchtEntladeadresse(a)) return null;
  const von = lageDerAdresse(a.von_adresse);
  const nach = lageDerAdresse(a.nach_adresse);
  if (von.lage === "keine" || nach.lage === "keine") return null;
  if (von.lage === "genau" && nach.lage === "genau") return null;
  if (!von.route || !nach.route || !von.ort || !nach.ort) return null;
  return { von: von.route, nach: nach.route, vonOrt: von.ort, nachOrt: nach.ort };
}

/** Abfrage an die Geokodierung: der Ort, und Deutschland, damit die Ortsmitte hier liegt. */
export function ortFuerGeocode(text: string): string {
  return /deutschland|germany/i.test(text) ? text : `${text}, Deutschland`;
}

export interface OrtsKm {
  km: number;
  minuten: number;
}

/**
 * Setzt `strecke_km` und `strecke_min` (bestehende Rechner-Felder, sie gewinnen
 * über eine Strecke von 0 km). Eine gesetzte Vorgabe und eine genaue Adresse
 * bleiben unverändert. Ohne Entfernung bleibt die Anfrage, wie sie ist.
 */
export async function mitOrtsstrecke(
  anfrage: RechnerAnfrage,
  strecke: (von: string, nach: string) => Promise<OrtsKm | null>,
  vorgegeben: boolean
): Promise<RechnerAnfrage> {
  if (vorgegeben) return anfrage;
  const paar = ortsPaar(anfrage);
  if (!paar) return anfrage;
  const s = await strecke(ortFuerGeocode(paar.von), ortFuerGeocode(paar.nach));
  if (!s || !(s.km > 0) || s.km > 2000) return anfrage;
  const km = Math.round(s.km * 10) / 10;
  const min = Math.round(s.minuten);
  if (!(km > 0) || !Number.isInteger(min) || min < 1 || min > 600) return anfrage;
  return { ...anfrage, strecke_km: String(km), strecke_min: String(min) };
}

/**
 * Was der KV als Auszug oder Einzug druckt. Nur ein Ort: der Ortsname.
 * Eine Straße bleibt die ganze Zeile. Eine fehlende Adresse bleibt „Adresse folgt“.
 */
export function kvDruckAdresse(adresse: string | null | undefined): string | null {
  if (typeof adresse !== "string") return null;
  const t = adresse.trim();
  if (!t) return null;
  if (t === ADRESSE_FOLGT || FOLGT.test(t)) return ADRESSE_FOLGT;
  const lage = lageDerAdresse(t);
  if (lage.lage === "ort" && lage.ort) return lage.ort;
  return t;
}

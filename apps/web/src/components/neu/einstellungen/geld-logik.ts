/**
 * Reine Hilfen des Abschnitts „Geld“ der Seite Einstellungen (P1a, Task 13):
 * Geldorte anlegen und ändern, Spritgeld je Firma. Prüft wie die Routen
 * `/api/v1/geld/orte` und `/api/v1/geld/einstellungen`; kein Netz.
 */
import { SPRITGELD_FEHLER, spritgeldGueltig, type SpritgeldZeile } from "@/app/api/v1/geld/einstellungen/eingabe";
import { euroFeldCent, euroFeldText } from "@/components/neu/mitarbeiter/geld-feld";
import { GELDORT_ARTEN, type GeldortArt } from "@/lib/geldorte";

/** Art, die hier angelegt werden darf (`person` entsteht von selbst). */
export type GeldortWahlArt = Exclude<GeldortArt, "person">;

export const GELDORT_WAHL_ARTEN: readonly GeldortWahlArt[] = GELDORT_ARTEN.filter(
  (a): a is GeldortWahlArt => a !== "person",
);

/** Obergrenze des Startbestands wie `orte/eingabe.ts` (Betrag, Vorzeichen frei). */
export const STARTBESTAND_MAX_CENTS = 1_000_000_000;

/** Zeile aus `GET /api/v1/geld/orte`, soweit diese Seite sie braucht. */
export interface GeldortEinstellung {
  id: string;
  operatingCompanyId: string;
  art: GeldortArt;
  name: string;
  liegtBeiText: string | null;
  startbestandCents: number;
  startDatum: string;
  aktiv: boolean;
}

// ─── Beträge mit Vorzeichen ─────────────────────────────────────────────────

/** Eingabetext → Cent, auch negativ („-250,50“). Sonst wie `euroFeldCent`; Unsinn: NaN. */
export function centMitVorzeichen(text: string): number {
  const t = text.trim();
  const minus = /^[-−]/.test(t);
  const n = euroFeldCent(minus ? t.slice(1) : t);
  if (Number.isNaN(n)) return Number.NaN;
  return minus && n !== 0 ? -n : n;
}

/** Cent → Eingabetext ohne Tausenderpunkt, negativ mit „-“ davor. */
export function textMitVorzeichen(cents: number): string {
  return cents < 0 ? `-${euroFeldText(-cents)}` : euroFeldText(cents);
}

/** Gültiges Datum `JJJJ-MM-TT` (wie die Route). */
export function datumGueltig(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

// ─── Geldort-Formular ───────────────────────────────────────────────────────

export interface GeldortEntwurf {
  name: string;
  art: GeldortWahlArt;
  liegtBei: string;
  start: string;
  datum: string;
}

export function geldortEntwurfNeu(heute: string): GeldortEntwurf {
  return { name: "", art: "bank", liegtBei: "", start: "0", datum: heute };
}

export function geldortEntwurfAus(o: GeldortEinstellung): GeldortEntwurf {
  return {
    name: o.name,
    art: o.art === "person" ? "bar" : o.art,
    liegtBei: o.liegtBeiText ?? "",
    start: textMitVorzeichen(o.startbestandCents),
    datum: o.startDatum,
  };
}

export const GELDORT_FEHLER = {
  name: "Der Name muss 1 bis 80 Zeichen haben.",
  liegtBei: "„Liegt bei“ darf höchstens 80 Zeichen haben.",
  start: "Startbestand als Betrag in Euro, zum Beispiel 1500 oder -250,50.",
  datum: "Wähl ein gültiges Startdatum.",
  art: "Wähl eine Art.",
} as const satisfies Record<keyof GeldortEntwurf, string>;

export interface GeldortFelder {
  name: string;
  liegtBeiText: string | null;
  startbestandCents: number;
  startDatum: string;
}

type Pruefung<T> = { ok: true; wert: T } | { ok: false; feld: keyof GeldortEntwurf; fehler: string };

/** Felder geprüft wie `orte/eingabe.ts`, oder das erste falsche Feld. */
export function geldortFelderAus(e: GeldortEntwurf): Pruefung<GeldortFelder> {
  const name = e.name.trim();
  if (name.length < 1 || name.length > 80) return { ok: false, feld: "name", fehler: GELDORT_FEHLER.name };
  const liegtBei = e.liegtBei.trim();
  if (liegtBei.length > 80) return { ok: false, feld: "liegtBei", fehler: GELDORT_FEHLER.liegtBei };
  const cents = centMitVorzeichen(e.start);
  if (!Number.isInteger(cents) || Math.abs(cents) > STARTBESTAND_MAX_CENTS) {
    return { ok: false, feld: "start", fehler: GELDORT_FEHLER.start };
  }
  if (!datumGueltig(e.datum)) return { ok: false, feld: "datum", fehler: GELDORT_FEHLER.datum };
  return { ok: true, wert: { name, liegtBeiText: liegtBei === "" ? null : liegtBei, startbestandCents: cents, startDatum: e.datum } };
}

/** Körper für `POST /api/v1/geld/orte`. */
export function geldortNeuKoerper(
  firmaId: string,
  e: GeldortEntwurf,
): Pruefung<GeldortFelder & { firmaId: string; art: GeldortWahlArt }> {
  if (!GELDORT_WAHL_ARTEN.includes(e.art)) return { ok: false, feld: "art", fehler: GELDORT_FEHLER.art };
  const f = geldortFelderAus(e);
  if (!f.ok) return f;
  return { ok: true, wert: { firmaId, art: e.art, ...f.wert } };
}

/** Körper für `PATCH /api/v1/geld/orte/[id]`: nur geänderte Felder (leer = nichts geändert). */
export function geldortAenderung(o: GeldortEinstellung, e: GeldortEntwurf): Pruefung<Partial<GeldortFelder>> {
  const f = geldortFelderAus(e);
  if (!f.ok) return f;
  const aus: Partial<GeldortFelder> = {};
  if (f.wert.name !== o.name) aus.name = f.wert.name;
  if (f.wert.liegtBeiText !== (o.liegtBeiText?.trim() || null)) aus.liegtBeiText = f.wert.liegtBeiText;
  if (f.wert.startbestandCents !== o.startbestandCents) aus.startbestandCents = f.wert.startbestandCents;
  if (f.wert.startDatum !== o.startDatum) aus.startDatum = f.wert.startDatum;
  return { ok: true, wert: aus };
}

/** Geldorte je Firma in Firmenreihenfolge, ohne Art `person`; aktive zuerst, sonst wie geliefert. */
export function orteJeFirma(
  orte: readonly GeldortEinstellung[],
  firmen: readonly { id: string; name: string }[],
): { firma: { id: string; name: string }; orte: GeldortEinstellung[] }[] {
  return firmen.map((firma) => {
    const eigene = orte.filter((o) => o.operatingCompanyId === firma.id && o.art !== "person");
    return { firma, orte: [...eigene.filter((o) => o.aktiv), ...eigene.filter((o) => !o.aktiv)] };
  });
}

// ─── Spritgeld ──────────────────────────────────────────────────────────────

/** Eingabetext je Firma. */
export function spritgeldEntwurfAus(liste: readonly SpritgeldZeile[]): Record<string, string> {
  return Object.fromEntries(liste.map((z) => [z.firmaId, euroFeldText(z.cents)]));
}

/** Betrag in Cent oder der Fehlertext der Route. */
export function spritgeldAusText(text: string): { ok: true; cents: number } | { ok: false; fehler: string } {
  const cents = euroFeldCent(text);
  return spritgeldGueltig(cents) ? { ok: true, cents } : { ok: false, fehler: SPRITGELD_FEHLER };
}

/** Nur geänderte Firmen als PATCH-Körper, oder die erste Firma mit falscher Eingabe. */
export function spritgeldAenderungen(
  liste: readonly SpritgeldZeile[],
  entwurf: Readonly<Record<string, string>>,
): { ok: true; aenderungen: { firmaId: string; spritgeldCents: number }[] } | { ok: false; firmaId: string; fehler: string } {
  const aenderungen: { firmaId: string; spritgeldCents: number }[] = [];
  for (const z of liste) {
    const text = entwurf[z.firmaId];
    if (text === undefined) continue;
    const r = spritgeldAusText(text);
    if (!r.ok) return { ok: false, firmaId: z.firmaId, fehler: r.fehler };
    if (r.cents !== z.cents) aenderungen.push({ firmaId: z.firmaId, spritgeldCents: r.cents });
  }
  return { ok: true, aenderungen };
}

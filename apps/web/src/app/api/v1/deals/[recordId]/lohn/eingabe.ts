/**
 * Eingaben für `POST /api/v1/deals/[recordId]/lohn`, rein geprüft. Ob Zeile
 * und Person zum Auftrag gehören, prüft die Route danach.
 */
import type { LohnBasis } from "@/lib/lohn";
import { LOHN_GEAENDERT_TEXT, type LohnFehlerCode } from "@/services/lohn";

export const MINUTEN_MAX = 1440;
export const SATZ_MIN_CENTS = 100;
export const SATZ_MAX_CENTS = 20_000;
export const PAUSCHALE_MIN_CENTS = 100;
export const PAUSCHALE_MAX_CENTS = 200_000;

export type LohnAktion =
  | { aktion: "buchen"; bestaetigt?: boolean }
  | { aktion: "korrigieren"; ledgerId: string; basis: LohnBasis }
  | { aktion: "stornieren"; ledgerId: string }
  | { aktion: "erneut"; employeeId: string; bestaetigt?: boolean }
  | { aktion: "geprueft"; ledgerId: string }
  | {
      aktion: "team";
      employeeId: string;
      istGefahren?: boolean;
      lohnartOverride?: "stunden" | "pauschale" | null;
      pauschaleOverrideCents?: number | null;
    };

type Ergebnis<T> = { ok: true; wert: T } | { ok: false; fehler: string };

/** Texte zu den Fehlern der Lohnkorrektur (Route und MCP-Werkzeug). */
export const LOHN_FEHLER_TEXT: Record<LohnFehlerCode, string> = {
  NICHT_GEFUNDEN: "Lohnzeile nicht gefunden.",
  SCHON_STORNIERT: "Die Buchung wurde schon storniert.",
  NICHT_KORRIGIERBAR: "Diese Zeile kannst du so nicht korrigieren. Spritgeld geht nur als Pauschale.",
  BETRAG_UNGUELTIG: "Der neue Betrag muss über 0 liegen. Zum Streichen nimm Stornieren.",
  GEAENDERT: LOHN_GEAENDERT_TEXT,
};

const ganzImBereich = (n: unknown, min: number, max: number): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= min && n <= max;

const id = (x: unknown): x is string => typeof x === "string" && x.trim() !== "" && x.length <= 200;

export function pruefeBasis(b: unknown): Ergebnis<LohnBasis> {
  if (!b || typeof b !== "object") return { ok: false, fehler: "Die Rechenbasis fehlt." };
  const o = b as Record<string, unknown>;
  if (o.art === "pauschale") {
    if (!ganzImBereich(o.betragCents, PAUSCHALE_MIN_CENTS, PAUSCHALE_MAX_CENTS)) {
      return { ok: false, fehler: "Die Pauschale muss zwischen 1 und 2000 Euro liegen (ganze Cent)." };
    }
    return { ok: true, wert: { art: "pauschale", betragCents: o.betragCents } };
  }
  if (o.art === "stunden") {
    if (!ganzImBereich(o.arbeitMin, 0, MINUTEN_MAX) || !ganzImBereich(o.fahrtMin, 0, MINUTEN_MAX)) {
      return { ok: false, fehler: "Arbeits- und Fahrtminuten müssen ganze Zahlen von 0 bis 1440 sein." };
    }
    if (!ganzImBereich(o.satzArbeitCents, SATZ_MIN_CENTS, SATZ_MAX_CENTS) || !ganzImBereich(o.satzFahrtCents, SATZ_MIN_CENTS, SATZ_MAX_CENTS)) {
      return { ok: false, fehler: "Die Stundensätze müssen zwischen 1 und 200 Euro liegen (ganze Cent)." };
    }
    return {
      ok: true,
      wert: {
        art: "stunden",
        arbeitMin: o.arbeitMin,
        fahrtMin: o.fahrtMin,
        satzArbeitCents: o.satzArbeitCents,
        satzFahrtCents: o.satzFahrtCents,
        herkunft: "manuell",
      },
    };
  }
  return { ok: false, fehler: "Die Rechenbasis muss „stunden“ oder „pauschale“ sein." };
}

/** Optionales `bestaetigt` (Altauftrag trotzdem buchen): fehlt → nichts, sonst ja oder nein. */
function bestaetigtAus(b: Record<string, unknown>): Ergebnis<{ bestaetigt?: boolean }> {
  if (b.bestaetigt === undefined) return { ok: true, wert: {} };
  if (typeof b.bestaetigt !== "boolean") return { ok: false, fehler: "„bestaetigt“ muss ja oder nein sein." };
  return { ok: true, wert: { bestaetigt: b.bestaetigt } };
}

export function pruefeLohnAktion(body: unknown): Ergebnis<LohnAktion> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, fehler: "Ungültiger Inhalt." };
  const b = body as Record<string, unknown>;
  switch (b.aktion) {
    case "buchen": {
      const b2 = bestaetigtAus(b);
      if (!b2.ok) return b2;
      return { ok: true, wert: { aktion: "buchen", ...b2.wert } };
    }
    case "korrigieren": {
      if (!id(b.ledgerId)) return { ok: false, fehler: "Die Lohnzeile fehlt." };
      const basis = pruefeBasis(b.basis);
      if (!basis.ok) return basis;
      return { ok: true, wert: { aktion: "korrigieren", ledgerId: b.ledgerId, basis: basis.wert } };
    }
    case "stornieren":
      if (!id(b.ledgerId)) return { ok: false, fehler: "Die Lohnzeile fehlt." };
      return { ok: true, wert: { aktion: "stornieren", ledgerId: b.ledgerId } };
    case "erneut": {
      if (!id(b.employeeId)) return { ok: false, fehler: "Die Person fehlt." };
      const b2 = bestaetigtAus(b);
      if (!b2.ok) return b2;
      return { ok: true, wert: { aktion: "erneut", employeeId: b.employeeId, ...b2.wert } };
    }
    case "geprueft":
      if (!id(b.ledgerId)) return { ok: false, fehler: "Die Lohnzeile fehlt." };
      return { ok: true, wert: { aktion: "geprueft", ledgerId: b.ledgerId } };
    case "team": {
      if (!id(b.employeeId)) return { ok: false, fehler: "Die Person fehlt." };
      const wert: Extract<LohnAktion, { aktion: "team" }> = { aktion: "team", employeeId: b.employeeId };
      if ("istGefahren" in b) {
        if (typeof b.istGefahren !== "boolean") return { ok: false, fehler: "„Ist gefahren“ muss ja oder nein sein." };
        wert.istGefahren = b.istGefahren;
      }
      if ("lohnartOverride" in b) {
        if (b.lohnartOverride !== null && b.lohnartOverride !== "stunden" && b.lohnartOverride !== "pauschale") {
          return { ok: false, fehler: "Die Lohnart muss „stunden“, „pauschale“ oder leer sein." };
        }
        wert.lohnartOverride = b.lohnartOverride;
      }
      if ("pauschaleOverrideCents" in b) {
        if (b.pauschaleOverrideCents !== null && !ganzImBereich(b.pauschaleOverrideCents, PAUSCHALE_MIN_CENTS, PAUSCHALE_MAX_CENTS)) {
          return { ok: false, fehler: "Die Pauschale muss zwischen 1 und 2000 Euro liegen (ganze Cent) oder leer sein." };
        }
        wert.pauschaleOverrideCents = b.pauschaleOverrideCents;
      }
      if (wert.istGefahren === undefined && wert.lohnartOverride === undefined && wert.pauschaleOverrideCents === undefined) {
        return { ok: false, fehler: "Nichts zu ändern." };
      }
      return { ok: true, wert };
    }
    default:
      return { ok: false, fehler: "Unbekannte Aktion. Erlaubt: buchen, korrigieren, stornieren, erneut, geprueft, team." };
  }
}

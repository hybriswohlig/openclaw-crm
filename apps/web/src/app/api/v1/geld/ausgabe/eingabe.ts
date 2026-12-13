/**
 * Eingaben für `POST /api/v1/geld/ausgabe`, rein geprüft (Form). Regeln wie
 * Summe der Anteile, Aufträge, Firma und Geldort prüft der Dienst
 * (`services/ausgabe.ts`).
 */
import type { AusgabeBuchenEingabe } from "@/services/ausgabe";

export const TEXT_MAX = 500;
/** Beleg als data-URL, höchstens etwa 3 MB (wie die Firmenbuchungen). */
export const BELEG_MAX = 3 * 1024 * 1024;
export const ANTEILE_MAX = 60;

export type AusgabeAktion =
  | ({ aktion: "buchen" } & AusgabeBuchenEingabe)
  | { aktion: "stornieren"; id: string; grund: string | null };

type Ergebnis<T> = { ok: true; wert: T } | { ok: false; fehler: string };

const istId = (x: unknown): x is string => typeof x === "string" && x.trim() !== "" && x.length <= 200;
const leerZuNull = (x: unknown) => (x === undefined || x === null || x === "" ? null : x);

function text(x: unknown, name: string): Ergebnis<string | null> {
  const v = leerZuNull(x);
  if (v === null) return { ok: true, wert: null };
  if (typeof v !== "string") return { ok: false, fehler: `${name} muss Text sein.` };
  if (v.trim().length > TEXT_MAX) return { ok: false, fehler: `${name} darf höchstens ${TEXT_MAX} Zeichen haben.` };
  return { ok: true, wert: v.trim() || null };
}

function id(x: unknown, fehler: string): Ergebnis<string | null> {
  const v = leerZuNull(x);
  if (v === null) return { ok: true, wert: null };
  return istId(v) ? { ok: true, wert: v } : { ok: false, fehler };
}

export function pruefeAusgabeAktion(b: unknown): Ergebnis<AusgabeAktion> {
  if (!b || typeof b !== "object" || Array.isArray(b)) return { ok: false, fehler: "Ungültige Eingabe." };
  const e = b as Record<string, unknown>;

  if (e.aktion === "stornieren") {
    if (!istId(e.id)) return { ok: false, fehler: "Welche Ausgabe soll storniert werden?" };
    const grund = text(e.grund, "Der Grund");
    if (!grund.ok) return grund;
    return { ok: true, wert: { aktion: "stornieren", id: e.id, grund: grund.wert } };
  }
  if (e.aktion !== "buchen") return { ok: false, fehler: "aktion muss buchen oder stornieren sein." };

  if (typeof e.betragCents !== "number" || !Number.isInteger(e.betragCents) || e.betragCents <= 0) {
    return { ok: false, fehler: "Der Betrag muss eine ganze Zahl in Cent über 0 sein." };
  }
  if (typeof e.kategorie !== "string" || e.kategorie.length > 50) return { ok: false, fehler: "Bitte eine Kategorie wählen." };
  if (typeof e.datum !== "string") return { ok: false, fehler: "Das Datum muss JJJJ-MM-TT sein." };
  const geldort = id(e.geldortId, "Der Geldort ist ungültig.");
  if (!geldort.ok) return geldort;
  const firma = id(e.firmaId, "Die Firma ist ungültig.");
  if (!firma.ok) return firma;
  const deal = id(e.dealId, "Der Auftrag ist ungültig.");
  if (!deal.ok) return deal;
  const beschreibung = text(e.beschreibung, "Die Beschreibung");
  if (!beschreibung.ok) return beschreibung;
  const empfaenger = text(e.empfaenger, "Der Empfänger");
  if (!empfaenger.ok) return empfaenger;

  let anteile: AusgabeBuchenEingabe["anteile"] = null;
  if (e.anteile !== undefined && e.anteile !== null) {
    if (!Array.isArray(e.anteile) || e.anteile.length > ANTEILE_MAX) return { ok: false, fehler: "Die Aufteilung ist ungültig." };
    anteile = [];
    for (const a of e.anteile as unknown[]) {
      const x = a as Record<string, unknown> | null;
      if (!x || typeof x !== "object" || !istId(x.dealId) || typeof x.betragCents !== "number") {
        return { ok: false, fehler: "Die Aufteilung ist ungültig." };
      }
      anteile.push({ dealId: x.dealId, betragCents: x.betragCents });
    }
    if (anteile.length === 0) anteile = null;
  }

  let steuer: AusgabeBuchenEingabe["steuer"] = null;
  if (leerZuNull(e.steuer) !== null) {
    if (e.steuer !== "voll" && e.steuer !== "teilweise" && e.steuer !== "nicht") return { ok: false, fehler: "Diese steuerliche Behandlung gibt es nicht." };
    steuer = e.steuer;
  }

  // Abo (P4): beide Felder zusammen oder keins.
  let vorlage: AusgabeBuchenEingabe["vorlage"] = null;
  const vorlageId = leerZuNull(e.vorlageId);
  const vorlageZeitraum = leerZuNull(e.vorlageZeitraum);
  if (vorlageId !== null || vorlageZeitraum !== null) {
    if (!istId(vorlageId) || typeof vorlageZeitraum !== "string" || !/^\d{4}(-\d{2})?$/.test(vorlageZeitraum)) {
      return { ok: false, fehler: "Das Abo ist ungültig: Abo und Zeitraum (JJJJ-MM oder JJJJ) gehören zusammen." };
    }
    vorlage = { id: vorlageId, zeitraum: vorlageZeitraum };
  }

  if (e.trotzDublette !== undefined && e.trotzDublette !== null && typeof e.trotzDublette !== "boolean") {
    return { ok: false, fehler: "trotzDublette muss ja oder nein sein." };
  }

  let beleg: string | null = null;
  if (leerZuNull(e.beleg) !== null) {
    if (typeof e.beleg !== "string" || !e.beleg.startsWith("data:")) return { ok: false, fehler: "Der Beleg muss ein Foto oder PDF sein." };
    if (e.beleg.length > BELEG_MAX) return { ok: false, fehler: "Der Beleg ist zu groß (höchstens 3 MB)." };
    beleg = e.beleg;
  }

  return {
    ok: true,
    wert: {
      aktion: "buchen",
      betragCents: e.betragCents,
      kategorie: e.kategorie,
      datum: e.datum,
      geldortId: geldort.wert,
      firmaId: firma.wert,
      dealId: deal.wert,
      anteile,
      beschreibung: beschreibung.wert,
      empfaenger: empfaenger.wert,
      beleg,
      ...(steuer ? { steuer } : {}),
      ...(vorlage ? { vorlage } : {}),
      ...(e.trotzDublette === true ? { trotzDublette: true } : {}),
    },
  };
}

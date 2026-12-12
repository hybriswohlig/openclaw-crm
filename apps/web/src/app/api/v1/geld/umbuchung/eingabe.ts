/**
 * Eingaben für `POST /api/v1/geld/umbuchung`, rein geprüft. Betrag, Orte und
 * Art prüft danach der Dienst gegen die Geldorte des Workspace
 * (`pruefeUmbuchung`).
 */
import { UMBUCHUNG_ARTEN, UMBUCHUNG_MAX_CENTS } from "@/lib/geldorte";
import type { UmbuchungAbgelehnt, UmbuchungEingabe } from "@/services/umbuchung";

export const NOTIZ_MAX = 500;

/** Texte zu den Fehlern des Umbuchungsdienstes (Route und MCP-Werkzeug). */
export const UMBUCHUNG_FEHLER_TEXT: Record<UmbuchungAbgelehnt["code"], string> = {
  BETRAG_UNGUELTIG: "Der Betrag muss eine ganze Zahl in Cent über 0 sein.",
  ORT_FEHLT: "Es fehlt ein Geldort.",
  ORTE_GLEICH: "Von und nach müssen verschiedene Geldorte sein.",
  ORT_UNBEKANNT: "Diesen Geldort gibt es nicht.",
  ORT_INAKTIV: "Dieser Geldort ist stillgelegt.",
  AUSGLEICH_GLEICHE_FIRMA: "Ein Ausgleich zwischen den Firmen geht nur zwischen Geldorten verschiedener Firmen.",
  ART_UNGUELTIG: "Diese Art von Umbuchung gibt es nicht.",
  NICHT_GEFUNDEN: "Diese Umbuchung gibt es nicht.",
  SCHON_STORNIERT: "Diese Umbuchung ist schon storniert.",
  IST_STORNO: "Ein Storno lässt sich nicht stornieren.",
};

export type UmbuchungAktion = ({ aktion: "buchen" } & Omit<UmbuchungEingabe, "paymentId">) | { aktion: "stornieren"; id: string };

type Ergebnis<T> = { ok: true; wert: T } | { ok: false; fehler: string };

const istId = (x: unknown): x is string => typeof x === "string" && x.trim() !== "" && x.length <= 200;

function istDatum(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

/** Geldort-Feld: fehlt oder null heißt „außen“ (Einlage, Entnahme). */
function ort(x: unknown): Ergebnis<string | null> {
  if (x === undefined || x === null || x === "") return { ok: true, wert: null };
  if (!istId(x)) return { ok: false, fehler: "Der Geldort ist ungültig." };
  return { ok: true, wert: x };
}

export function pruefeUmbuchungEingabe(b: unknown): Ergebnis<UmbuchungAktion> {
  if (!b || typeof b !== "object" || Array.isArray(b)) return { ok: false, fehler: "Ungültige Eingabe." };
  const e = b as Record<string, unknown>;

  if (e.aktion === "stornieren") {
    if (!istId(e.id)) return { ok: false, fehler: "Welche Umbuchung soll storniert werden?" };
    return { ok: true, wert: { aktion: "stornieren", id: e.id } };
  }
  if (e.aktion !== "buchen") return { ok: false, fehler: "aktion muss buchen oder stornieren sein." };

  if (!istDatum(e.datum)) return { ok: false, fehler: "Das Datum muss JJJJ-MM-TT sein." };
  if (typeof e.betragCents !== "number" || !Number.isInteger(e.betragCents) || e.betragCents <= 0 || e.betragCents > UMBUCHUNG_MAX_CENTS) {
    return { ok: false, fehler: "Der Betrag muss eine ganze Zahl in Cent über 0 sein." };
  }
  if (typeof e.art !== "string" || e.art === "storno" || !(UMBUCHUNG_ARTEN as readonly string[]).includes(e.art)) {
    return { ok: false, fehler: "Diese Art von Umbuchung gibt es nicht." };
  }
  const von = ort(e.vonGeldortId);
  if (!von.ok) return von;
  const nach = ort(e.nachGeldortId);
  if (!nach.ok) return nach;
  let notiz: string | null = null;
  if (e.notiz !== undefined && e.notiz !== null) {
    if (typeof e.notiz !== "string") return { ok: false, fehler: "Die Notiz muss Text sein." };
    if (e.notiz.trim().length > NOTIZ_MAX) return { ok: false, fehler: `Die Notiz darf höchstens ${NOTIZ_MAX} Zeichen haben.` };
    notiz = e.notiz.trim() || null;
  }
  return {
    ok: true,
    wert: {
      aktion: "buchen",
      datum: e.datum,
      betragCents: e.betragCents,
      vonGeldortId: von.wert,
      nachGeldortId: nach.wert,
      art: e.art as UmbuchungEingabe["art"],
      notiz,
    },
  };
}

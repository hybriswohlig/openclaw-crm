/**
 * Eingaben für `POST /api/v1/geld/auszahlung` und
 * `GET /api/v1/geld/auszahlung/vorschlag`, rein geprüft. Firma, Personen und
 * Geldort im Workspace prüfen Route und Dienst danach.
 */
import type { Zuordnung } from "@/lib/zuordnung";
import { AUSZAHLUNG_MAX_CENTS, type AuszahlungEingabe, type AuszahlungFehlerCode, type SammelEingabe } from "@/services/auszahlung";

export const NOTIZ_MAX = 500;
export const TEILE_MAX = 50;
export const ZUORDNUNGEN_MAX = 200;

export const TEXT_BETRAG = "Der Betrag muss eine ganze Zahl in Cent über 0 sein.";
export const TEXT_TEILE = "Die Aufteilung ist unvollständig.";

/** Texte zu den Fehlern des Auszahlungsdienstes (Route und MCP-Werkzeug). */
export const AUSZAHLUNG_FEHLER_TEXT: Record<AuszahlungFehlerCode, string> = {
  UEBER_OFFEN: "Zuordnung ist höher als der offene Betrag.",
  SUMME_UEBER_BETRAG: "Die Zuordnungen sind zusammen höher als die Auszahlung.",
  FORDERUNG_UNBEKANNT: "Eine Zuordnung passt zu keiner offenen Forderung dieser Person und Firma. Lad den Vorschlag neu.",
  DOPPELT: "Eine Forderung ist doppelt zugeordnet.",
  BETRAG_UNGUELTIG: TEXT_BETRAG,
  GELDORT_UNBEKANNT: "Den Geldort gibt es nicht.",
  GELDORT_INAKTIV: "Dieser Geldort ist stillgelegt.",
  TEILE_UNGUELTIG: TEXT_TEILE,
  NICHT_GEFUNDEN: "Diese Auszahlung gibt es nicht.",
  SCHON_STORNIERT: "Diese Auszahlung ist schon storniert.",
  NICHT_STORNIERBAR: "Diese Buchung lässt sich hier nicht stornieren.",
};

export type AuszahlungAktion =
  | ({ art: "einzeln" } & AuszahlungEingabe)
  | ({ art: "sammel" } & SammelEingabe)
  | { art: "stornieren"; ledgerId: string; gruppe?: boolean };

type Ergebnis<T> = { ok: true; wert: T } | { ok: false; fehler: string };

const id = (x: unknown): x is string => typeof x === "string" && x.trim() !== "" && x.length <= 200;
const betrag = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= AUSZAHLUNG_MAX_CENTS;

function istDatum(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function istObjekt(b: unknown): b is Record<string, unknown> {
  return !!b && typeof b === "object" && !Array.isArray(b);
}

/** Gemeinsame Felder: Firma, Datum, Geldort, Notiz. */
function kopf(b: Record<string, unknown>): Ergebnis<{ firmaId: string; datum: string; geldortId: string; notiz: string | null }> {
  if (!id(b.firmaId)) return { ok: false, fehler: "Bitte wähle eine Firma." };
  if (!istDatum(b.datum)) return { ok: false, fehler: "Das Datum muss JJJJ-MM-TT sein." };
  if (!id(b.geldortId)) return { ok: false, fehler: "Bitte wähle einen Geldort." };
  let notiz: string | null = null;
  if (b.notiz !== undefined && b.notiz !== null) {
    if (typeof b.notiz !== "string") return { ok: false, fehler: "Die Notiz muss Text sein." };
    if (b.notiz.trim().length > NOTIZ_MAX) return { ok: false, fehler: `Die Notiz darf höchstens ${NOTIZ_MAX} Zeichen haben.` };
    notiz = b.notiz.trim() || null;
  }
  return { ok: true, wert: { firmaId: b.firmaId, datum: b.datum, geldortId: b.geldortId, notiz } };
}

function zuordnungen(x: unknown): Ergebnis<Zuordnung[] | undefined> {
  if (x === undefined || x === null) return { ok: true, wert: undefined };
  if (!Array.isArray(x) || x.length > ZUORDNUNGEN_MAX) return { ok: false, fehler: "Die Zuordnung ist ungültig." };
  const out: Zuordnung[] = [];
  for (const z of x) {
    if (!istObjekt(z) || !id(z.forderungId)) return { ok: false, fehler: "Die Zuordnung ist ungültig." };
    if (!betrag(z.betragCents)) return { ok: false, fehler: "Jede Zuordnung braucht einen Betrag in ganzen Cent über 0." };
    out.push({ forderungId: z.forderungId, betragCents: z.betragCents });
  }
  return { ok: true, wert: out };
}

export function pruefeAuszahlung(b: unknown): Ergebnis<AuszahlungAktion> {
  if (!istObjekt(b)) return { ok: false, fehler: "Ungültige Eingabe." };
  if (b.art === "stornieren") {
    if (!id(b.ledgerId)) return { ok: false, fehler: "Welche Auszahlung? Die Buchung fehlt." };
    if (b.gruppe !== undefined && typeof b.gruppe !== "boolean") return { ok: false, fehler: "„gruppe“ muss ja oder nein sein." };
    return { ok: true, wert: { art: "stornieren", ledgerId: b.ledgerId, ...(b.gruppe !== undefined ? { gruppe: b.gruppe } : {}) } };
  }
  const k = kopf(b);
  if (!k.ok) return k;

  if (b.art === "einzeln") {
    if (!id(b.employeeId)) return { ok: false, fehler: "Bitte wähle eine Person." };
    if (!betrag(b.betragCents)) return { ok: false, fehler: TEXT_BETRAG };
    const z = zuordnungen(b.zuordnungen);
    if (!z.ok) return z;
    return {
      ok: true,
      wert: { art: "einzeln", employeeId: b.employeeId, betragCents: b.betragCents, ...k.wert, ...(z.wert !== undefined ? { zuordnungen: z.wert } : {}) },
    };
  }

  if (b.art === "sammel") {
    if (!id(b.empfaengerEmployeeId)) return { ok: false, fehler: "Bitte wähle, wer das Geld bekommt." };
    if (!Array.isArray(b.teile) || b.teile.length === 0 || b.teile.length > TEILE_MAX) return { ok: false, fehler: TEXT_TEILE };
    const teile: SammelEingabe["teile"] = [];
    for (const t of b.teile) {
      if (!istObjekt(t) || !id(t.employeeId) || !betrag(t.betragCents)) return { ok: false, fehler: TEXT_TEILE };
      teile.push({ employeeId: t.employeeId, betragCents: t.betragCents });
    }
    if (new Set(teile.map((t) => t.employeeId)).size !== teile.length) return { ok: false, fehler: TEXT_TEILE };
    return { ok: true, wert: { art: "sammel", empfaengerEmployeeId: b.empfaengerEmployeeId, teile, ...k.wert } };
  }

  return { ok: false, fehler: "Die Art muss „einzeln“, „sammel“ oder „stornieren“ sein." };
}

/** `?person=&firma=&betrag=`; ohne `betrag` gibt es nur die offenen Forderungen. */
export function pruefeVorschlag(q: URLSearchParams): Ergebnis<{ employeeId: string; firmaId: string; betragCents: number | null }> {
  const person = q.get("person");
  const firma = q.get("firma");
  if (!id(person)) return { ok: false, fehler: "Bitte wähle eine Person." };
  if (!id(firma)) return { ok: false, fehler: "Bitte wähle eine Firma." };
  const roh = q.get("betrag");
  if (roh === null || roh === "") return { ok: true, wert: { employeeId: person, firmaId: firma, betragCents: null } };
  const n = /^\d+$/.test(roh) ? Number(roh) : Number.NaN;
  if (!betrag(n)) return { ok: false, fehler: TEXT_BETRAG };
  return { ok: true, wert: { employeeId: person, firmaId: firma, betragCents: n } };
}

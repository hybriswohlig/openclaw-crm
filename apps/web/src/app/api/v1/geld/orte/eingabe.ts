/**
 * Eingaben für `POST /api/v1/geld/orte` und `PATCH /api/v1/geld/orte/[id]`,
 * rein geprüft. Firma und Person im Workspace prüft die Route danach.
 */
import { GELDORT_ARTEN, type GeldortArt } from "@/lib/geldorte";

/** Obergrenze für den Startbestand, passt sicher in integer. */
const MAX_CENTS = 1_000_000_000;

export interface GeldortFelder {
  name?: string;
  liegtBeiText?: string | null;
  liegtBeiEmployeeId?: string | null;
  startbestandCents?: number;
  startDatum?: string;
  aktiv?: boolean;
}

export interface GeldortNeu extends GeldortFelder {
  firmaId: string;
  art: Exclude<GeldortArt, "person">;
  name: string;
}

type Ergebnis<T> = { ok: true; wert: T } | { ok: false; fehler: string };

function istDatum(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

function felder(b: Record<string, unknown>): Ergebnis<GeldortFelder> {
  const out: GeldortFelder = {};
  if ("name" in b) {
    const name = typeof b.name === "string" ? b.name.trim() : "";
    if (name.length < 1 || name.length > 80) return { ok: false, fehler: "Der Name muss 1 bis 80 Zeichen haben." };
    out.name = name;
  }
  if ("liegtBeiText" in b) {
    if (b.liegtBeiText !== null && typeof b.liegtBeiText !== "string") return { ok: false, fehler: "„Liegt bei“ muss Text sein." };
    const text = typeof b.liegtBeiText === "string" ? b.liegtBeiText.trim() : "";
    if (text.length > 80) return { ok: false, fehler: "„Liegt bei“ darf höchstens 80 Zeichen haben." };
    out.liegtBeiText = text === "" ? null : text;
  }
  if ("liegtBeiEmployeeId" in b) {
    if (b.liegtBeiEmployeeId !== null && (typeof b.liegtBeiEmployeeId !== "string" || b.liegtBeiEmployeeId === "")) {
      return { ok: false, fehler: "Die Person ist ungültig." };
    }
    out.liegtBeiEmployeeId = b.liegtBeiEmployeeId as string | null;
  }
  if ("startbestandCents" in b) {
    const n = b.startbestandCents;
    if (typeof n !== "number" || !Number.isInteger(n) || Math.abs(n) > MAX_CENTS) {
      return { ok: false, fehler: "Der Startbestand muss eine ganze Zahl in Cent sein." };
    }
    out.startbestandCents = n;
  }
  if ("startDatum" in b) {
    if (typeof b.startDatum !== "string" || !istDatum(b.startDatum)) return { ok: false, fehler: "Das Startdatum muss JJJJ-MM-TT sein." };
    out.startDatum = b.startDatum;
  }
  if ("aktiv" in b) {
    if (typeof b.aktiv !== "boolean") return { ok: false, fehler: "„aktiv“ muss true oder false sein." };
    out.aktiv = b.aktiv;
  }
  return { ok: true, wert: out };
}

function istObjekt(b: unknown): b is Record<string, unknown> {
  return !!b && typeof b === "object" && !Array.isArray(b);
}

export function pruefeGeldortNeu(b: unknown): Ergebnis<GeldortNeu> {
  if (!istObjekt(b)) return { ok: false, fehler: "Ungültige Eingabe." };
  if (typeof b.firmaId !== "string" || b.firmaId === "") return { ok: false, fehler: "Bitte wähle eine Firma." };
  const art = b.art;
  if (typeof art !== "string" || art === "person" || !(GELDORT_ARTEN as readonly string[]).includes(art)) {
    return { ok: false, fehler: "Die Art ist ungültig." };
  }
  if (!("name" in b)) return { ok: false, fehler: "Der Name muss 1 bis 80 Zeichen haben." };
  if ("aktiv" in b) return { ok: false, fehler: "Ein neuer Geldort ist immer aktiv." };
  const f = felder(b);
  if (!f.ok) return f;
  return {
    ok: true,
    wert: { ...f.wert, firmaId: b.firmaId, art: art as Exclude<GeldortArt, "person">, name: f.wert.name as string },
  };
}

export function pruefeGeldortPatch(b: unknown): Ergebnis<GeldortFelder> {
  if (!istObjekt(b)) return { ok: false, fehler: "Ungültige Eingabe." };
  if ("art" in b || "firmaId" in b) return { ok: false, fehler: "Art und Firma eines Geldorts kannst du nicht ändern." };
  return felder(b);
}

/**
 * Reine Hilfen für die Abo-Vorlagen in den Einstellungen (P4): Entwurf des
 * Formulars, Körper für `POST /api/v1/geld/abos` und nur die geänderten
 * Felder beim Ändern. Prüft mit derselben Regel wie Route und Dienst
 * (`pruefeAboVorlage`); kein Netz.
 */
import { euroFeldCent, euroFeldText } from "@/components/neu/mitarbeiter/geld-feld";
import { pruefeAboVorlage, type AboRhythmus, type AboVorlageEingabe, type AboVorlageKern } from "@/lib/abo-vorlagen";
import type { GeldortEinstellung } from "./geld-logik";

export interface AboEntwurf {
  name: string;
  /** Euro als Text („49,90“). */
  betrag: string;
  kategorie: string;
  geldortId: string;
  firmaId: string;
  rhythmus: AboRhythmus;
  tag: string;
  /** Nur jährlich, „1“ bis „12“. */
  monat: string;
  notiz: string;
  /** „Fällig ab“: erste Fälligkeit frühestens an diesem Tag (JJJJ-MM-TT). */
  giltAb: string;
}

export type AboFeld = keyof AboEntwurf;

const BETRAG_UNLESBAR = "Den Betrag kann ich nicht lesen. Bitte mit Komma schreiben, etwa 49,90.";

/** Welches Feld eine Meldung von `pruefeAboVorlage` meint (für die Markierung im Formular). */
const FELD_ZU_TEXT: [RegExp, AboFeld][] = [
  [/Fällig ab/, "giltAb"],
  [/Namen|Name/, "name"],
  [/Betrag/, "betrag"],
  [/Kategorie/, "kategorie"],
  [/Geldort/, "geldortId"],
  [/Firma/, "firmaId"],
  [/Rhythmus/, "rhythmus"],
  [/Monat/, "monat"],
  [/Tag/, "tag"],
  [/Notiz/, "notiz"],
];

function feldAus(fehler: string): AboFeld {
  return FELD_ZU_TEXT.find(([re]) => re.test(fehler))?.[1] ?? "name";
}

/** Neues Abo: Geldort zuerst „Inhaber privat“ (Abos zahlt oft der Inhaber), sonst der erste aktive. */
export function aboEntwurfNeu(orte: readonly GeldortEinstellung[], heute: string): AboEntwurf {
  const aktiv = orte.filter((o) => o.aktiv && o.art !== "person");
  const ort = aktiv.find((o) => o.art === "inhaber") ?? aktiv[0];
  return { name: "", betrag: "", kategorie: "office", geldortId: ort?.id ?? "", firmaId: ort?.operatingCompanyId ?? "", rhythmus: "monatlich", tag: "1", monat: "", notiz: "", giltAb: heute };
}

export function aboEntwurfAus(v: AboVorlageKern): AboEntwurf {
  return {
    name: v.name,
    betrag: euroFeldText(v.betragCents),
    kategorie: v.kategorie,
    geldortId: v.geldortId,
    firmaId: v.firmaId,
    rhythmus: v.rhythmus,
    tag: String(v.tag),
    monat: v.monat ? String(v.monat) : "",
    notiz: v.notiz ?? "",
    giltAb: v.giltAb,
  };
}

const ganzeZahl = (s: string): number | string => (/^\s*\d+\s*$/.test(s) ? Number(s) : s);

/** Entwurf → Körper zum Anlegen, oder das Feld mit dem Fehler. */
export function aboKoerper(e: AboEntwurf): { ok: true; wert: AboVorlageEingabe } | { ok: false; feld: AboFeld; fehler: string } {
  const cents = euroFeldCent(e.betrag);
  if (Number.isNaN(cents)) return { ok: false, feld: "betrag", fehler: BETRAG_UNLESBAR };
  const g = pruefeAboVorlage({
    name: e.name,
    betragCents: cents,
    kategorie: e.kategorie,
    geldortId: e.geldortId,
    firmaId: e.firmaId,
    rhythmus: e.rhythmus,
    tag: ganzeZahl(e.tag),
    monat: e.rhythmus === "jaehrlich" ? (e.monat ? ganzeZahl(e.monat) : null) : null,
    notiz: e.notiz,
    aktiv: true,
    giltAb: e.giltAb,
  });
  return g.ok ? g : { ok: false, feld: feldAus(g.fehler), fehler: g.fehler };
}

/** Nur die geänderten Felder (leer: nichts geändert), oder das Feld mit dem Fehler. Ein- und Ausschalten läuft getrennt. */
export function aboAenderung(v: AboVorlageKern, e: AboEntwurf): { ok: true; wert: Partial<AboVorlageEingabe> } | { ok: false; feld: AboFeld; fehler: string } {
  const g = aboKoerper(e);
  if (!g.ok) return g;
  const neu = g.wert;
  const out: Partial<AboVorlageEingabe> = {};
  const schluessel = ["name", "betragCents", "kategorie", "geldortId", "firmaId", "rhythmus", "tag", "monat", "notiz", "giltAb"] as const;
  for (const k of schluessel) {
    if (neu[k] !== v[k]) (out as Record<string, unknown>)[k] = neu[k];
  }
  // Wechsel auf jährlich braucht den Monat im selben Aufruf.
  if (out.rhythmus === "jaehrlich" && out.monat === undefined) out.monat = neu.monat;
  return { ok: true, wert: out };
}

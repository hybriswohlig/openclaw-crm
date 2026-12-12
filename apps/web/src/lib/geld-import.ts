/**
 * Import von Geldbewegungen aus CSV (Lohn P1b, Entwurf 5.3), reine Planung
 * ohne Datenbank: Vorlage, Lesen jeder Zeile gegen die Stammdaten
 * (Firmen, Geldorte, Personen, Aufträge, Kategorien), Fehler je Zeile und
 * eine Prüfsumme je Zeile gegen doppelte Buchungen. Gebucht wird im Dienst
 * (`services/geld-import.ts`) erst nach Bestätigung und nur, wenn keine
 * Zeile einen Fehler hat.
 *
 * Spalten: Datum, Art (Einnahme, Ausgabe, Auszahlung, Umbuchung), Betrag,
 * Firma, Geldort, Nach-Geldort, Person, Auftrag (Nummer oder Name, bei einer
 * Ausgabe auch mehrere mit Komma: dann gleichmäßig verteilt), Kategorie, Notiz.
 */
import { createHash } from "node:crypto";
import { anteileGleichmaessig, type Anteil } from "./ausgabe-anteile";
import { EXPENSE_CATEGORIES } from "./expense-categories";
import type { GeldortArt, UmbuchungArt } from "./geldorte";
import { csvLesen, csvNorm, csvZelle } from "./mitarbeiter-csv";
import { eurosToCents } from "./work-ui";

export const IMPORT_SPALTEN = ["Datum", "Art", "Betrag", "Firma", "Geldort", "Nach-Geldort", "Person", "Auftrag", "Kategorie", "Notiz"] as const;
type Feld = "datum" | "art" | "betrag" | "firma" | "geldort" | "nach" | "person" | "auftrag" | "kategorie" | "notiz";
const FELDER: Feld[] = ["datum", "art", "betrag", "firma", "geldort", "nach", "person", "auftrag", "kategorie", "notiz"];

export const IMPORT_MAX_ZEILEN = 500;

export type ImportArt = "einnahme" | "ausgabe" | "auszahlung" | "umbuchung";

/** Leere Vorlage (nur Kopfzeile), Excel-tauglich. */
export function importVorlageCsv(): string {
  return `﻿${IMPORT_SPALTEN.map(csvZelle).join(";")}\r\n`;
}

export interface ImportStamm {
  firmen: { id: string; name: string }[];
  orte: { id: string; firmaId: string; name: string; art: GeldortArt; aktiv: boolean }[];
  personen: { id: string; name: string }[];
  /** Aufträge mit Nummer (z. B. „2026-031“) und Name. */
  auftraege: { id: string; nummer: string | null; name: string | null; firmaId: string | null }[];
}

export type ImportBuchung =
  | { art: "einnahme"; datum: string; betragCents: number; firmaId: string | null; geldortId: string | null; dealId: string | null; notiz: string | null }
  | {
      art: "ausgabe";
      datum: string;
      betragCents: number;
      firmaId: string | null;
      geldortId: string | null;
      dealId: string | null;
      anteile: Anteil[] | null;
      kategorie: string;
      notiz: string | null;
    }
  | { art: "auszahlung"; datum: string; betragCents: number; firmaId: string; geldortId: string; employeeId: string; notiz: string | null }
  | {
      art: "umbuchung";
      datum: string;
      betragCents: number;
      vonGeldortId: string | null;
      nachGeldortId: string | null;
      umbuchungArt: Exclude<UmbuchungArt, "storno">;
      notiz: string | null;
    };

export interface ImportZeile {
  /** Zeilennummer in der Datei (Kopf = 1). */
  nr: number;
  pruefsumme: string;
  /** Kurztext für die Vorschau. */
  text: string;
  art: ImportArt | null;
  datum: string | null;
  betragCents: number | null;
  fehler: string[];
  /** Schon früher importiert (gleiche Prüfsumme): wird übersprungen. */
  schonImportiert: boolean;
  buchung: ImportBuchung | null;
  /**
   * Hinweise ohne Sperre (nur die Vorschau setzt sie, nicht Teil des Prüfcodes):
   * etwa eine gleiche Buchung, die es schon von Hand oder per Claude gibt.
   */
  warnungen?: string[];
}

export interface ImportPlan {
  zeilen: ImportZeile[];
  /** Fehler der ganzen Datei (Kopf, zu viele Zeilen). */
  dateiFehler: string[];
  /** Darf gebucht werden: keine Fehler und mindestens eine neue Zeile. */
  ok: boolean;
  neu: number;
  uebersprungen: number;
}

const ARTEN: Record<string, ImportArt> = { einnahme: "einnahme", ausgabe: "ausgabe", auszahlung: "auszahlung", umbuchung: "umbuchung" };

function feldAusKopf(kopf: string): Feld | null {
  const k = csvNorm(kopf);
  if (k.startsWith("datum")) return "datum";
  if (k === "art") return "art";
  if (k.startsWith("betrag")) return "betrag";
  if (k.startsWith("firma")) return "firma";
  if (k.startsWith("nach")) return "nach";
  if (k.startsWith("geldort") || k === "von" || k.startsWith("vongeldort")) return "geldort";
  if (k.startsWith("person") || k.startsWith("mitarbeiter")) return "person";
  if (k.startsWith("auftrag")) return "auftrag";
  if (k.startsWith("kategorie")) return "kategorie";
  if (k.startsWith("notiz") || k.startsWith("text") || k.startsWith("beschreibung")) return "notiz";
  return null;
}

/** „26.11.2026“, „26.11.26“ oder „2026-11-26“ → „2026-11-26“; sonst null. */
export function datumLesen(roh: string): string | null {
  const s = roh.trim();
  let j: number, m: number, d: number;
  let t = /^(\d{1,2})\.(\d{1,2})\.(\d{2}|\d{4})$/.exec(s);
  if (t) {
    d = Number(t[1]);
    m = Number(t[2]);
    j = t[3].length === 2 ? 2000 + Number(t[3]) : Number(t[3]);
  } else if ((t = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s))) {
    j = Number(t[1]);
    m = Number(t[2]);
    d = Number(t[3]);
  } else return null;
  const iso = `${j}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  const dt = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(dt.getTime()) && dt.toISOString().slice(0, 10) === iso ? iso : null;
}

/** „1.234,56“, „1234,56“, „12.50“ (Punkt nur mit 1 oder 2 Nachkommastellen), „890 €“ → Cent; nur über 0. */
export function betragLesen(roh: string): number | null {
  const s = roh.trim().replace(/\s/g, "");
  const c = /^\d+\.\d{1,2}$/.test(s) ? Math.round(Number(s) * 100) : eurosToCents(s);
  return c !== null && Number.isInteger(c) && c > 0 && c <= 1_000_000_000 ? c : null;
}

/** Eindeutiger Treffer nach Name: erst gleich (normalisiert), sonst Anfang oder Teil. */
function finde<T>(liste: readonly T[], name: (x: T) => string | null, roh: string): { treffer: T | null; mehrdeutig: boolean } {
  const q = csvNorm(roh);
  if (!q) return { treffer: null, mehrdeutig: false };
  const gleich = liste.filter((x) => csvNorm(name(x) ?? "") === q);
  if (gleich.length === 1) return { treffer: gleich[0], mehrdeutig: false };
  if (gleich.length > 1) return { treffer: null, mehrdeutig: true };
  const teil = liste.filter((x) => {
    const n = csvNorm(name(x) ?? "");
    return n !== "" && (n.startsWith(q) || n.includes(q));
  });
  if (teil.length === 1) return { treffer: teil[0], mehrdeutig: false };
  return { treffer: null, mehrdeutig: teil.length > 1 };
}

/** Art einer Umbuchung aus den Geldorten. */
export function umbuchungArtAus(
  von: { firmaId: string; art: GeldortArt } | null,
  nach: { firmaId: string; art: GeldortArt } | null,
): Exclude<UmbuchungArt, "storno"> {
  if (von && nach && von.firmaId !== nach.firmaId) return "firmenausgleich";
  if (von?.art === "person" && nach?.art === "bar") return "abgabe";
  if (von?.art === "bank" && (nach?.art === "bar" || nach?.art === "inhaber")) return "abhebung";
  if ((von?.art === "bar" || von?.art === "person") && nach?.art === "bank") return "einzahlung";
  if (von?.art === "inhaber" || nach?.art === "inhaber") return "inhaber";
  return "sonstiges";
}

/** Prüfsumme einer Zeile: normalisierte Zellen, so dass Leerzeichen und Groß/klein nichts ändern. */
export function zeilenPruefsumme(werte: Record<Feld, string>): string {
  const norm = FELDER.map((f) => (f === "betrag" ? String(betragLesen(werte[f]) ?? werte[f].trim()) : f === "datum" ? (datumLesen(werte[f]) ?? werte[f].trim()) : csvNorm(werte[f])));
  return createHash("sha256").update(norm.join("|"), "utf8").digest("hex").slice(0, 32);
}

const KATEGORIEN = EXPENSE_CATEGORIES.map((k) => ({ value: k.value, label: k.label }));

/**
 * Plan aus der Datei. `schonImportiert`: Prüfsummen früherer Importe dieses
 * Workspace. Jede Zeile wird ganz geprüft, Fehler stehen je Zeile; gleiche
 * Zeilen innerhalb der Datei sind ein Fehler (bitte über die Notiz
 * unterscheiden), schon importierte werden übersprungen.
 */
export function importPlanen(text: string, stamm: ImportStamm, schonImportiert: ReadonlySet<string>): ImportPlan {
  const tabelle = csvLesen(text);
  const dateiFehler: string[] = [];
  if (tabelle.length === 0) return { zeilen: [], dateiFehler: ["Die Datei ist leer."], ok: false, neu: 0, uebersprungen: 0 };
  const kopf = tabelle[0].map(feldAusKopf);
  for (const f of ["datum", "art", "betrag"] as Feld[]) {
    if (!kopf.includes(f)) dateiFehler.push(`Spalte „${IMPORT_SPALTEN[FELDER.indexOf(f)]}“ fehlt. Bitte die Vorlage nehmen.`);
  }
  if (tabelle.length - 1 > IMPORT_MAX_ZEILEN) dateiFehler.push(`Höchstens ${IMPORT_MAX_ZEILEN} Zeilen je Datei.`);
  if (dateiFehler.length > 0) return { zeilen: [], dateiFehler, ok: false, neu: 0, uebersprungen: 0 };

  const ortName = new Map(stamm.orte.map((o) => [o.id, o.name]));
  const gesehen = new Map<string, number>();
  const zeilen: ImportZeile[] = [];

  for (let i = 1; i < tabelle.length; i++) {
    const roh = tabelle[i];
    const werte = Object.fromEntries(FELDER.map((f) => [f, ""])) as Record<Feld, string>;
    kopf.forEach((f, idx) => {
      if (f) werte[f] = (roh[idx] ?? "").trim().replace(/^'(?=[=+\-@])/, "");
    });
    const nr = i + 1;
    const fehler: string[] = [];
    const rohPruefsumme = zeilenPruefsumme(werte);

    const datum = datumLesen(werte.datum);
    if (!datum) fehler.push("Datum fehlt oder ist ungültig (TT.MM.JJJJ).");
    const art = ARTEN[csvNorm(werte.art)] ?? null;
    if (!art) fehler.push("Art muss Einnahme, Ausgabe, Auszahlung oder Umbuchung sein.");
    const betragCents = betragLesen(werte.betrag);
    if (betragCents === null) fehler.push("Betrag fehlt oder ist ungültig (über 0, etwa 45,90).");

    // Firma
    let firmaId: string | null = null;
    if (werte.firma) {
      const f = finde(stamm.firmen, (x) => x.name, werte.firma);
      if (f.treffer) firmaId = f.treffer.id;
      else fehler.push(f.mehrdeutig ? `Firma „${werte.firma}“ ist nicht eindeutig.` : `Firma „${werte.firma}“ gibt es nicht.`);
    }
    // Geldorte (nur aktive), erst in der Firma, sonst überall
    const ortSuchen = (rohOrt: string, spalte: string): (typeof stamm.orte)[number] | null => {
      if (!rohOrt) return null;
      const aktive = stamm.orte.filter((o) => o.aktiv);
      const inFirma = firmaId ? finde(aktive.filter((o) => o.firmaId === firmaId), (x) => x.name, rohOrt) : { treffer: null, mehrdeutig: false };
      const t = inFirma.treffer ? inFirma : finde(aktive, (x) => x.name, rohOrt);
      if (t.treffer) return t.treffer;
      const still = stamm.orte.some((o) => !o.aktiv && csvNorm(o.name) === csvNorm(rohOrt));
      fehler.push(t.mehrdeutig ? `${spalte} „${rohOrt}“ ist nicht eindeutig.` : still ? `${spalte} „${rohOrt}“ ist stillgelegt.` : `${spalte} „${rohOrt}“ gibt es nicht.`);
      return null;
    };
    const ort = ortSuchen(werte.geldort, "Geldort");
    const nach = ortSuchen(werte.nach, "Nach-Geldort");
    // Person
    let employeeId: string | null = null;
    if (werte.person) {
      const p = finde(stamm.personen, (x) => x.name, werte.person);
      if (p.treffer) employeeId = p.treffer.id;
      else fehler.push(p.mehrdeutig ? `Person „${werte.person}“ ist nicht eindeutig.` : `Person „${werte.person}“ gibt es nicht.`);
    }
    // Aufträge (mehrere nur bei einer Ausgabe)
    const auftragTeile = werte.auftrag ? werte.auftrag.split(",").map((x) => x.trim()).filter(Boolean) : [];
    const dealIds: string[] = [];
    for (const a of auftragTeile) {
      const nummer = stamm.auftraege.filter((x) => x.nummer && csvNorm(x.nummer) === csvNorm(a));
      const t = nummer.length === 1 ? { treffer: nummer[0], mehrdeutig: false } : finde(stamm.auftraege, (x) => x.name, a);
      if (t.treffer) {
        if (dealIds.includes(t.treffer.id)) fehler.push(`Auftrag „${a}“ steht zweimal da.`);
        else dealIds.push(t.treffer.id);
      } else fehler.push(t.mehrdeutig ? `Auftrag „${a}“ ist nicht eindeutig, bitte die Auftragsnummer nehmen.` : `Auftrag „${a}“ gibt es nicht.`);
    }
    const notiz = werte.notiz.trim() || null;
    const firmaName = (id: string | null) => (id ? stamm.firmen.find((f) => f.id === id)?.name ?? "einer anderen Firma" : "");
    const auftragName = (id: string) => stamm.auftraege.find((a) => a.id === id)?.name ?? stamm.auftraege.find((a) => a.id === id)?.nummer ?? "Auftrag";
    // Bei genau einem Auftrag gilt seine Firma; eine andere Firma in der Spalte ist ein Fehler (Fixwelle 1, W3).
    const einAuftrag = dealIds.length === 1 ? stamm.auftraege.find((a) => a.id === dealIds[0]) ?? null : null;
    if ((art === "einnahme" || art === "ausgabe") && einAuftrag?.firmaId && firmaId && firmaId !== einAuftrag.firmaId) {
      fehler.push(`Die Firma „${werte.firma}“ passt nicht zum Auftrag „${auftragName(einAuftrag.id)}“. Der Auftrag gehört zu ${firmaName(einAuftrag.firmaId)}.`);
    }
    const firmaMitAuftrag = einAuftrag?.firmaId ?? firmaId;

    let buchung: ImportBuchung | null = null;
    if (art === "einnahme") {
      if (dealIds.length > 1) fehler.push("Eine Einnahme gehört zu höchstens einem Auftrag.");
      if (dealIds.length === 0 && !firmaId) fehler.push("Ohne Auftrag braucht eine Einnahme eine Firma.");
      if (werte.nach || werte.person || werte.kategorie) fehler.push("Bei einer Einnahme bleiben Nach-Geldort, Person und Kategorie leer.");
      if (fehler.length === 0) buchung = { art, datum: datum!, betragCents: betragCents!, firmaId: firmaMitAuftrag, geldortId: ort?.id ?? null, dealId: dealIds[0] ?? null, notiz };
    } else if (art === "ausgabe") {
      const kat = werte.kategorie ? KATEGORIEN.find((k) => csvNorm(k.label) === csvNorm(werte.kategorie) || k.value === werte.kategorie.trim()) : null;
      if (!werte.kategorie) fehler.push("Bei einer Ausgabe fehlt die Kategorie.");
      else if (!kat) fehler.push(`Kategorie „${werte.kategorie}“ gibt es nicht.`);
      if (dealIds.length !== 1 && !firmaId) fehler.push("Ohne genau einen Auftrag braucht eine Ausgabe die Firma, zu der die Kosten gehören.");
      if (werte.nach || werte.person) fehler.push("Bei einer Ausgabe bleiben Nach-Geldort und Person leer.");
      if (fehler.length === 0) {
        const anteile = dealIds.length > 1 ? anteileGleichmaessig(betragCents!, dealIds) : null;
        buchung = {
          art,
          datum: datum!,
          betragCents: betragCents!,
          firmaId: firmaMitAuftrag,
          geldortId: ort?.id ?? null,
          dealId: dealIds.length === 1 ? dealIds[0] : null,
          anteile,
          kategorie: kat!.value,
          notiz,
        };
      }
    } else if (art === "auszahlung") {
      if (!employeeId && !werte.person) fehler.push("Bei einer Auszahlung fehlt die Person.");
      if (!firmaId && !werte.firma) fehler.push("Bei einer Auszahlung fehlt die Firma (für wessen Lohn).");
      if (!ort && !werte.geldort) fehler.push("Bei einer Auszahlung fehlt der Geldort.");
      if (werte.nach || werte.auftrag || werte.kategorie) fehler.push("Bei einer Auszahlung bleiben Nach-Geldort, Auftrag und Kategorie leer.");
      if (fehler.length === 0) buchung = { art, datum: datum!, betragCents: betragCents!, firmaId: firmaId!, geldortId: ort!.id, employeeId: employeeId!, notiz };
    } else if (art === "umbuchung") {
      if (!ort && !nach && !werte.geldort && !werte.nach) fehler.push("Bei einer Umbuchung fehlen Geldort und Nach-Geldort.");
      if (ort && nach && ort.id === nach.id) fehler.push("Geldort und Nach-Geldort müssen verschieden sein.");
      if (werte.person || werte.auftrag || werte.kategorie) fehler.push("Bei einer Umbuchung bleiben Person, Auftrag und Kategorie leer.");
      if (fehler.length === 0) {
        buchung = {
          art,
          datum: datum!,
          betragCents: betragCents!,
          vonGeldortId: ort?.id ?? null,
          nachGeldortId: nach?.id ?? null,
          umbuchungArt: umbuchungArtAus(ort, nach),
          notiz,
        };
      }
    }

    // Prüfsumme aus der aufgelösten Buchung (Fixwelle 1, K5); nur Zeilen mit Fehler nehmen die rohen Zellen.
    const pruefsumme = fehler.length === 0 && buchung ? buchungPruefsumme(buchung) : rohPruefsumme;
    const frueher = gesehen.get(pruefsumme);
    if (frueher !== undefined) fehler.push(`Gleich wie Zeile ${frueher}. Bitte über die Notiz unterscheiden oder eine streichen.`);
    else gesehen.set(pruefsumme, nr);
    const schon = schonImportiert.has(pruefsumme);

    const textTeile = [
      werte.notiz || null,
      buchung && "dealId" in buchung && buchung.dealId ? stamm.auftraege.find((a) => a.id === buchung!.dealId!)?.name ?? null : null,
      buchung?.art === "ausgabe" && buchung.anteile ? `aufgeteilt auf ${buchung.anteile.map((a) => auftragName(a.dealId)).join(", ")}` : null,
      buchung?.art === "auszahlung" ? `an ${stamm.personen.find((p) => p.id === buchung!.employeeId)?.name ?? "Mitarbeiter"}` : null,
      buchung?.art === "umbuchung" ? `${buchung.vonGeldortId ? ortName.get(buchung.vonGeldortId) : "außerhalb"} → ${buchung.nachGeldortId ? ortName.get(buchung.nachGeldortId) : "außerhalb"}` : null,
    ].filter(Boolean);
    zeilen.push({
      nr,
      pruefsumme,
      text: textTeile.join(" · ") || "",
      art,
      datum,
      betragCents,
      fehler,
      schonImportiert: schon && fehler.length === 0,
      buchung: fehler.length === 0 ? buchung : null,
    });
  }

  const mitFehler = zeilen.filter((z) => z.fehler.length > 0).length;
  const uebersprungen = zeilen.filter((z) => z.schonImportiert).length;
  const neu = zeilen.length - mitFehler - uebersprungen;
  if (zeilen.length === 0) dateiFehler.push("In der Datei steht keine Buchung.");
  return { zeilen, dateiFehler, ok: dateiFehler.length === 0 && mitFehler === 0 && neu > 0, neu, uebersprungen };
}

/** Prüfsumme einer aufgelösten Buchung: ids, Cent, Datum, Art, Kategorie und normalisierte Notiz. */
export function buchungPruefsumme(b: ImportBuchung): string {
  const norm = { ...b, notiz: b.notiz ? csvNorm(b.notiz) : null };
  const schluessel = Object.keys(norm).sort();
  return createHash("sha256").update(JSON.stringify(norm, schluessel), "utf8").digest("hex").slice(0, 32);
}

/**
 * Prüfcode der Vorschau (Fixwelle 1, K6): Dateitext und die Auflösung jeder
 * Zeile (Buchung, Fehler, schon importiert). Ändern sich Stammdaten so, dass
 * eine Zeile anders aufgelöst würde, passt der Code beim Buchen nicht mehr.
 */
export function planPruefcode(text: string, plan: ImportPlan): string {
  const aufloesung = plan.zeilen.map((z) => [z.nr, z.pruefsumme, z.fehler.length, z.schonImportiert]);
  return createHash("sha256")
    .update(dateiPruefcode(text) + JSON.stringify(aufloesung) + JSON.stringify(plan.dateiFehler), "utf8")
    .digest("hex")
    .slice(0, 16);
}

/** Prüfcode nur des Dateitexts (Teil von `planPruefcode`). */
export function dateiPruefcode(text: string): string {
  return createHash("sha256").update(text.replace(/^﻿/, "").replace(/\r\n/g, "\n"), "utf8").digest("hex").slice(0, 16);
}

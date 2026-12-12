/**
 * Export und Import der Bewegungen als CSV (Lohn P1b, Entwurf 5.3), rein und
 * ohne Datenbank. Excel-tauglich: Semikolon, UTF-8 mit BOM, Dezimalkomma,
 * Zeilenende CRLF. Zellen, die Excel als Formel lesen würde, bekommen ein
 * Hochkomma (wie die Mitarbeiter-Tabelle); Beträge bleiben Zahlen.
 */
import type { Bewegung, BewegungArt } from "./geldorte";
import { csvZelle } from "./mitarbeiter-csv";

export const ART_CSV_TEXT: Record<BewegungArt, string> = {
  einnahme: "Einnahme",
  ausgabe: "Ausgabe",
  auszahlung: "Auszahlung",
  umbuchung: "Umbuchung",
};

export const EXPORT_SPALTEN = ["Datum", "Art", "Text", "Betrag", "Von Geldort", "Nach Geldort", "Firma", "Auftrag", "Person", "Beleg", "Storniert", "ID"] as const;

/** 89000 → „890,00“, −1250 → „-12,50“ (Excel liest das als Zahl). */
export function centZuKomma(cent: number): string {
  const vz = cent < 0 ? "-" : "";
  const a = Math.abs(Math.round(cent));
  return `${vz}${Math.floor(a / 100)},${String(a % 100).padStart(2, "0")}`;
}

/** „2026-11-26“ → „26.11.2026“. */
export function datumDeutsch(tag: string): string {
  const [j, m, d] = tag.slice(0, 10).split("-");
  return `${d}.${m}.${j}`;
}

/**
 * Vorzeichen aus Sicht des Geldort-Filters wie in der Liste: Einnahme plus,
 * Ausgabe und Auszahlung minus, Gegenzeilen umgekehrt; Umbuchung mit Filter
 * hinein plus, hinaus minus, ohne Filter zwischen zwei Orten ohne Vorzeichen.
 */
export function vorzeichenCents(b: Bewegung, geldortFilter: string | null): number {
  if (b.art !== "umbuchung") {
    const rein = b.art === "einnahme" ? !b.umkehr : !!b.umkehr;
    return rein ? b.betragCents : -b.betragCents;
  }
  if (geldortFilter && b.nachGeldortId === geldortFilter) return b.betragCents;
  if (geldortFilter && b.vonGeldortId === geldortFilter) return -b.betragCents;
  if (b.vonGeldortId && b.nachGeldortId) return b.betragCents;
  return b.nachGeldortId ? b.betragCents : -b.betragCents;
}

export interface CsvNamen {
  orte: ReadonlyMap<string, string>;
  firmen: ReadonlyMap<string, string>;
}

/** Gefilterte Bewegungen als CSV (eine Zeile je Bewegung, Sammelauszahlungen je Person). */
export function bewegungenCsv(liste: readonly Bewegung[], namen: CsvNamen, geldortFilter: string | null): string {
  const ort = (id: string | null) => (id ? namen.orte.get(id) ?? id : "");
  const zeilen = [EXPORT_SPALTEN.map(csvZelle).join(";")];
  for (const b of liste) {
    const auftrag = b.dealName ?? (b.anteile ? `aufgeteilt auf ${b.anteile} Aufträge` : "");
    zeilen.push(
      [
        csvZelle(datumDeutsch(b.datum)),
        csvZelle(ART_CSV_TEXT[b.art]),
        csvZelle(b.text.replace(/\s*\(Geldort unbekannt\)$/, "")),
        centZuKomma(vorzeichenCents(b, geldortFilter)),
        csvZelle(ort(b.vonGeldortId)),
        csvZelle(ort(b.nachGeldortId)),
        csvZelle(b.firmaId ? namen.firmen.get(b.firmaId) ?? "" : ""),
        csvZelle(auftrag),
        csvZelle(b.employeeName ?? ""),
        csvZelle(b.beleg ?? ""),
        b.storniert ? "ja" : "nein",
        csvZelle(b.id),
      ].join(";"),
    );
  }
  return `﻿${zeilen.join("\r\n")}\r\n`;
}

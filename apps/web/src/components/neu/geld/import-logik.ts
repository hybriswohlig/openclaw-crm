/**
 * Import-Dialog (Lohn P1b), reine Logik: Datei als Text (UTF-8, sonst
 * Windows-1252, wie Excel „CSV (Trennzeichen-getrennt)“ speichert) und die
 * Zusammenfassung der Vorschau. Kein Gedankenstrich.
 */
import type { ImportArt } from "@/lib/geld-import";

export const ART_IMPORT_TEXT: Record<ImportArt, string> = {
  einnahme: "Einnahme",
  ausgabe: "Ausgabe",
  auszahlung: "Auszahlung",
  umbuchung: "Umbuchung",
};

/** Bytes als Text: gültiges UTF-8 (mit oder ohne BOM), sonst Windows-1252. */
export function textAusBytes(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("windows-1252").decode(bytes);
  }
}

export async function dateiAlsText(datei: Blob): Promise<string> {
  return textAusBytes(new Uint8Array(await datei.arrayBuffer()));
}

/** „3 neu, 1 schon importiert, 2 mit Fehler, 1 vielleicht schon gebucht“. */
export function importZusammenfassung(v: {
  zeilen: { fehler: string[]; schonImportiert: boolean; warnungen?: string[] }[];
  neu: number;
  uebersprungen: number;
}): string {
  const fehler = v.zeilen.filter((z) => z.fehler.length > 0).length;
  const vielleicht = v.zeilen.filter((z) => (z.warnungen?.length ?? 0) > 0).length;
  return [
    `${v.neu} neu`,
    v.uebersprungen > 0 ? `${v.uebersprungen} schon importiert` : null,
    fehler > 0 ? `${fehler} mit Fehler` : null,
    vielleicht > 0 ? `${vielleicht} vielleicht schon gebucht` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

/** Satz unter der Vorschau, wenn nicht gebucht werden kann (Fixwelle 1, K3); null, wenn es gebucht werden kann. */
export function importHinweis(v: { zeilen: { fehler: string[]; schonImportiert: boolean }[]; neu: number; uebersprungen: number; dateiFehler: string[] }): string | null {
  if (v.zeilen.some((z) => z.fehler.length > 0)) {
    return "Bitte die Zeilen mit Fehler in der Datei korrigieren, speichern und hier neu wählen. Gebucht wird nur, wenn alle Zeilen stimmen.";
  }
  if (v.neu === 0 && v.uebersprungen > 0) return "Alles in dieser Datei ist schon gebucht. Es gibt nichts Neues.";
  return null;
}

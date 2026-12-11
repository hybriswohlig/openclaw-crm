/**
 * Eurofelder der Seite Mitarbeiter (Satz, Pauschale): Cent als Text für das
 * Eingabefeld und zurück. Rein: keine Datenbank, kein Netz.
 *
 * Das Feld zeigt nie einen Tausenderpunkt („1000“, nicht „1.000“), sonst
 * würde ein unveränderter Wert beim Speichern falsch gelesen. Eingaben dürfen
 * ihn trotzdem enthalten.
 */

/** Cent → Eingabetext, deutsch, ohne Tausendertrennung: 150050 → „1500,5“. */
export function euroFeldText(cent: number): string {
  return (cent / 100).toLocaleString("de-DE", { maximumFractionDigits: 2, useGrouping: false });
}

/**
 * Eingabetext → Cent. Erlaubt: Tausenderpunkte, Komma als Dezimalzeichen,
 * „€“ und Leerzeichen. Ohne Komma gilt ein Punkt mit ein oder zwei Stellen
 * dahinter als Dezimalpunkt („12.5“), mit genau drei Stellen als Tausenderpunkt
 * („1.000“). Alles andere, auch leer und negativ: NaN.
 */
export function euroFeldCent(text: string): number {
  const t = text.replace(/€/g, "").replace(/\s+/g, "");
  let zahl: string;
  if (t.includes(",")) {
    if (!/^(\d{1,3}(\.\d{3})+|\d+),\d{1,2}$/.test(t)) return Number.NaN;
    zahl = t.replace(/\./g, "").replace(",", ".");
  } else if (t.includes(".")) {
    if (/^\d+\.\d{1,2}$/.test(t)) zahl = t;
    else if (/^\d{1,3}(\.\d{3})+$/.test(t)) zahl = t.replace(/\./g, "");
    else return Number.NaN;
  } else {
    if (!/^\d+$/.test(t)) return Number.NaN;
    zahl = t;
  }
  const n = Number(zahl);
  return Number.isFinite(n) ? Math.round(n * 100) : Number.NaN;
}

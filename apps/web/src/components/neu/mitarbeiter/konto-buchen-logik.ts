/**
 * Dialog „Buchen“ im Konto einer Person (Lohn P1b), reine Logik: Stunden aus
 * der Eingabe („7,5“, „7:30“, „7“) in Minuten, Texte je Art. Kein Gedankenstrich.
 */
export type KontoArt = "lohn" | "sachbezug" | "erstattung";

export const KONTO_ART_TEXT: Record<KontoArt, { titel: string; hilfe: string; erfolg: string }> = {
  lohn: {
    titel: "Lohn ohne Auftrag",
    hilfe: "Lohn ohne Auftrag, etwa für einen Bürotag. Nach Stunden mit dem Satz der Person oder als fester Betrag.",
    erfolg: "Lohn gebucht.",
  },
  sachbezug: {
    titel: "Sachbezug",
    hilfe: "Die Person bekommt etwas statt Geld, etwa ein Handy. Das begleicht offenen Lohn wie eine Auszahlung und zählt nicht als Kosten.",
    erfolg: "Sachbezug gebucht.",
  },
  erstattung: {
    titel: "Erstattung",
    hilfe: "Die Person hat etwas für die Firma bezahlt. Die Firma schuldet ihr den Betrag, bis er ausgezahlt ist.",
    erfolg: "Erstattung gebucht.",
  },
};

/** „7,5“ oder „7.5“ (Stunden), „7:30“ (Stunden:Minuten) → Minuten; null bei ungültiger Eingabe oder über 24 Stunden. */
export function stundenZuMinuten(eingabe: string): number | null {
  const s = eingabe.trim();
  let min: number | null = null;
  const uhr = /^(\d{1,2}):([0-5]\d)$/.exec(s);
  if (uhr) min = Number(uhr[1]) * 60 + Number(uhr[2]);
  else if (/^\d{1,2}([.,]\d{1,2})?$/.test(s)) min = Math.round(Number(s.replace(",", ".")) * 60);
  if (min === null || min <= 0 || min > 24 * 60) return null;
  return min;
}

/** Rückfrage vor dem Storno einer freien Kontobuchung (Fixwelle 1). */
export function kontoStornoText(
  z: { text: string; betragCents: number; datum: string; mitAusgabe?: boolean },
  euro: (cent: number) => string,
): string {
  const [j, m, d] = z.datum.slice(0, 10).split("-");
  const ausgabe = z.mitAusgabe ? " Die Ausgabe am Auftrag wird mit zurückgenommen." : "";
  return `${z.text} über ${euro(Math.abs(z.betragCents))} vom ${d}.${m}.${j} wird mit einer Gegenbuchung zurückgenommen.${ausgabe} Beide Zeilen bleiben im Konto sichtbar, Zuordnungen zu Auszahlungen werden neu verteilt.`;
}

/** „7,5 h × 20,00 € = 150,00 €“ beim Lohn nach Stunden (Fixwelle 1, K8); null bei leeren oder ungültigen Stunden. */
export function lohnVorschau(stundenEingabe: string, satzCent: number, euro: (cent: number) => string): string | null {
  if (!(satzCent > 0)) return "Für diese Person ist kein Stundensatz hinterlegt. Bitte einen festen Betrag buchen.";
  const min = stundenZuMinuten(stundenEingabe);
  if (min === null) return null;
  const stunden = String(Math.round((min / 60) * 100) / 100).replace(".", ",");
  return `${stunden} h × ${euro(satzCent)} = ${euro(Math.round((min * satzCent) / 60))}`;
}

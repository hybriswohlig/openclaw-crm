/**
 * Ausgabe-Dialog und Ausgaben in Bewegungen und Akte (Lohn P1b), reine
 * Logik: Aufteilung auf mehrere Aufträge (gleichmäßig, Stand der Summe),
 * Zeitraum um ein Datum, Storno erlaubt, Hinweis bei einem Anteil. Beträge in
 * Cent, Eingaben als Text mit Komma. Kein Gedankenstrich.
 */
import { anteileGleichmaessig, type Anteil } from "@/lib/ausgabe-anteile";
import { euroText } from "@/lib/anzeige";
import type { Bewegung } from "@/lib/geldorte";
import { centsToEuroInputValue, eurosToCents } from "@/lib/work-ui";

export type GehoertZu = "auftrag" | "keiner" | "mehrere";

export interface AufteilZeile {
  dealId: string;
  titel: string;
  /** Zusatz unter dem Titel (Tag, Firma). */
  info?: string;
  gewaehlt: boolean;
  /** Eingabe in Euro mit Komma. */
  betrag: string;
}

/** Gewählte Zeilen gleichmäßig füllen (Rest auf die erste), nicht gewählte leeren. */
export function gleichVerteilt(betragCents: number | null, zeilen: readonly AufteilZeile[]): AufteilZeile[] {
  if (betragCents === null || betragCents <= 0) return zeilen.map((z) => ({ ...z, betrag: "" }));
  const anteile = new Map(anteileGleichmaessig(betragCents, zeilen.filter((z) => z.gewaehlt).map((z) => z.dealId)).map((a) => [a.dealId, a.betragCents]));
  return zeilen.map((z) => ({ ...z, betrag: z.gewaehlt && anteile.has(z.dealId) ? centsToEuroInputValue(anteile.get(z.dealId)!) : "" }));
}

export type AufteilStand =
  | { ok: true; anteile: Anteil[]; verteiltCents: number; restCents: 0; fehler: null }
  | { ok: false; anteile: Anteil[]; verteiltCents: number; restCents: number; fehler: string };

/** Stand der Aufteilung: nur wenn sie genau aufgeht, darf gespeichert werden. */
export function aufteilungStand(betragCents: number | null, zeilen: readonly AufteilZeile[]): AufteilStand {
  const gewaehlt = zeilen.filter((z) => z.gewaehlt);
  const anteile: Anteil[] = [];
  let verteilt = 0;
  let ungueltig = false;
  for (const z of gewaehlt) {
    const c = eurosToCents(z.betrag);
    if (c === null || c <= 0) {
      ungueltig = true;
      continue;
    }
    anteile.push({ dealId: z.dealId, betragCents: c });
    verteilt += c;
  }
  const rest = (betragCents ?? 0) - verteilt;
  const nein = (fehler: string): AufteilStand => ({ ok: false, anteile, verteiltCents: verteilt, restCents: rest, fehler });
  if (betragCents === null || betragCents <= 0) return nein("Trag oben zuerst den Betrag ein.");
  if (gewaehlt.length < 2) return nein("Wähl mindestens zwei Aufträge.");
  if (ungueltig) return nein("Bitte bei jedem gewählten Auftrag einen Betrag über 0 eintragen.");
  if (rest > 0) return nein(`Es fehlen noch ${euroText(rest)} bis zum Betrag.`);
  if (rest < 0) return nein(`Die Anteile sind ${euroText(-rest)} zu hoch.`);
  return { ok: true, anteile, verteiltCents: verteilt, restCents: 0, fehler: null };
}

/** Montag bis Sonntag der Woche, in der `tag` liegt (JJJJ-MM-TT). */
export function wocheUm(tag: string): { von: string; bis: string } {
  const [j, m, d] = tag.split("-").map(Number) as [number, number, number];
  const t = new Date(Date.UTC(j, m - 1, d));
  const abMontag = (t.getUTCDay() + 6) % 7;
  const von = new Date(Date.UTC(j, m - 1, d - abMontag));
  const bis = new Date(Date.UTC(j, m - 1, d - abMontag + 6));
  return { von: von.toISOString().slice(0, 10), bis: bis.toISOString().slice(0, 10) };
}

/** „Ausgabe stornieren“: eine Ausgabe, kein Storno, nicht schon storniert, nicht privat ausgelegt. */
export function ausgabeStornierbar(b: Pick<Bewegung, "art" | "umkehr" | "storniert" | "privat">): boolean {
  return b.art === "ausgabe" && !b.umkehr && !b.storniert && !b.privat;
}

/** Ausgaben in Bewegungen klappen auf (Anteile, Storno), außer einer Gegenzeile. */
export function ausgabeAufklappbar(b: Pick<Bewegung, "art" | "umkehr">): boolean {
  return b.art === "ausgabe" && !b.umkehr;
}

/** Zeile in der Akte: „Anteil von 890 € auf 7 Aufträge“. */
export function anteilHinweis(a: { gesamtCents: number; auftraege: number }): string {
  const betrag = a.gesamtCents < 0 ? `−${euroText(-a.gesamtCents)}` : euroText(a.gesamtCents);
  return `Anteil von ${betrag} auf ${a.auftraege} Aufträge`;
}

/** Rückfrage vor dem Storno einer Ausgabe: Datum mit Jahr, Geldort, Anteile (Fixwelle 1, K10). */
export function ausgabeStornoText(betragCents: number, datum: string, anteile: number, ortName: string | null): string {
  const [j, m, d] = datum.slice(0, 10).split("-");
  const ort = ortName ? ` Der Betrag zählt wieder zum Bestand von ${ortName}.` : "";
  const teil = anteile > 0 ? ` Die ${anteile} Anteile an den Aufträgen gehen mit.` : "";
  return `Die Ausgabe über ${euroText(betragCents)} vom ${d}.${m}.${j} wird mit einer Gegenbuchung zurückgenommen. Beide Zeilen bleiben sichtbar.${ort}${teil}`;
}

/**
 * Neuer Vorschlag für „Mehrere“ (Fixwelle 1, W1): vorhandene Zeilen bleiben,
 * wie sie sind (Wahl und Betrag), wenn sie gewählt sind oder wieder im
 * Vorschlag stehen; abgewählte außerhalb des neuen Zeitraums fallen weg. Neue
 * Aufträge kommen gewählt dazu, außer sie wurden früher schon abgewählt.
 */
export function vorschlagZusammenfuehren(
  alt: readonly AufteilZeile[],
  vorschlag: readonly { dealId: string; titel: string; info?: string }[],
  abgewaehlt: ReadonlySet<string>,
): AufteilZeile[] {
  const imVorschlag = new Set(vorschlag.map((v) => v.dealId));
  const behalten = alt.filter((z) => z.gewaehlt || imVorschlag.has(z.dealId));
  const da = new Set(behalten.map((z) => z.dealId));
  const neu = vorschlag
    .filter((v) => !da.has(v.dealId))
    .map((v) => ({ dealId: v.dealId, titel: v.titel, info: v.info, gewaehlt: !abgewaehlt.has(v.dealId), betrag: "" }));
  return [...behalten, ...neu];
}

/** Betrag aus dem Feld: deutsch mit Komma, höchstens zwei Nachkommastellen, über 0 (Fixwelle 1, K9). */
export function betragLesenUi(eingabe: string): number | null {
  const s = eingabe.trim();
  if (/,\d{3,}$/.test(s)) return null;
  const c = eurosToCents(s);
  return c !== null && c > 0 ? c : null;
}

/** Warum Speichern bei „Mehrere“ gesperrt ist; null, wenn es aufgeht (Fixwelle 1, W5). */
export function sperrGrund(betragEingabe: string, stand: AufteilStand): string | null {
  if (betragEingabe.trim() !== "" && betragLesenUi(betragEingabe) === null) {
    return "Den Betrag kann ich nicht lesen. Bitte mit Komma schreiben, etwa 1.250,50.";
  }
  return stand.ok ? null : stand.fehler;
}

/**
 * Hinweis, wenn das Datum vor dem Startdatum des Geldorts liegt (P4): Bestand
 * und Verrechnung zählen nur ab dem Startdatum, der Startbestand enthält das
 * Frühere schon. Sonst null.
 */
export function vorStartHinweis(datum: string, ort: { name: string; startDatum: string } | null): string | null {
  if (!ort || !/^\d{4}-\d{2}-\d{2}$/.test(datum) || datum >= ort.startDatum) return null;
  const [j, m, d] = ort.startDatum.split("-");
  return `Das Datum liegt vor dem Startdatum von ${ort.name} (${d}.${m}.${j}). Die Ausgabe zählt dann nicht im Bestand und nicht in der Verrechnung zwischen den Firmen, weil der Startbestand sie schon enthalten sollte.`;
}

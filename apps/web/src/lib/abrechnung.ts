/**
 * Abrechnung einer Person für einen frei wählbaren Zeitraum (Lohn P1b,
 * Entwurf 5.4), rein: aus den Kontozeilen (`MitarbeiterKonto.zeilen`) je
 * Firma Saldo am Anfang, die Buchungen im Zeitraum (älteste zuerst),
 * Summen je Art und Saldo am Ende. Beträge in Cent mit Wirkung auf den
 * Saldo (plus: die Firma schuldet der Person).
 */
import type { KontoZeile } from "./mitarbeiter-konto";

export interface AbrechnungSummen {
  /** Lohn und Spritgeld (`earning`), Korrekturen eingerechnet. */
  lohnCents: number;
  /** Erstattungen und Auslagen (`reimbursement`). */
  erstattungCents: number;
  /** Auszahlungen und Vorschüsse (`payment`), negativ. */
  auszahlungCents: number;
  /** Sachbezüge (`in_kind`), negativ. */
  sachbezugCents: number;
}

export interface AbrechnungFirma {
  firmaId: string | null;
  firmaName: string;
  anfangCents: number;
  zeilen: KontoZeile[];
  summen: AbrechnungSummen;
  endeCents: number;
}

export interface Abrechnung {
  von: string;
  bis: string;
  firmen: AbrechnungFirma[];
  anfangCents: number;
  endeCents: number;
}

const leer = (): AbrechnungSummen => ({ lohnCents: 0, erstattungCents: 0, auszahlungCents: 0, sachbezugCents: 0 });

/** Zeitraum gültig: beide JJJJ-MM-TT, von nicht nach bis. */
export function zeitraumGueltig(von: string, bis: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(von) && /^\d{4}-\d{2}-\d{2}$/.test(bis) && von <= bis;
}

/** Erster und letzter Tag des Monats von `tag`. */
export function monatUm(tag: string): { von: string; bis: string } {
  const [j, m] = tag.split("-").map(Number) as [number, number];
  const letzter = new Date(Date.UTC(j, m, 0)).getUTCDate();
  const mm = String(m).padStart(2, "0");
  return { von: `${j}-${mm}-01`, bis: `${j}-${mm}-${String(letzter).padStart(2, "0")}` };
}

/**
 * Je Firma (Firmen ohne Buchung im Zeitraum und mit Saldo 0 am Anfang fallen
 * weg): Anfang = Summe aller Zeilen vor `von`, Zeilen von `von` bis `bis`,
 * Ende = Anfang plus Zeilen im Zeitraum. Stornierte Zeilen und ihre
 * Gegenzeilen bleiben sichtbar und heben sich in den Summen auf.
 */
export function abrechnungAus(zeilen: readonly KontoZeile[], von: string, bis: string): Abrechnung {
  const je = new Map<string, AbrechnungFirma>();
  for (const z of zeilen) {
    if (z.datum > bis) continue;
    const key = z.firmaId ?? "";
    let f = je.get(key);
    if (!f) {
      f = { firmaId: z.firmaId, firmaName: z.firmaId === null ? "Nicht zugewiesen" : z.firmaName, anfangCents: 0, zeilen: [], summen: leer(), endeCents: 0 };
      je.set(key, f);
    }
    if (z.datum < von) {
      f.anfangCents += z.betragCents;
      continue;
    }
    f.zeilen.push(z);
    if (z.kind === "earning") f.summen.lohnCents += z.betragCents;
    else if (z.kind === "reimbursement") f.summen.erstattungCents += z.betragCents;
    else if (z.kind === "payment") f.summen.auszahlungCents += z.betragCents;
    else f.summen.sachbezugCents += z.betragCents;
  }
  const firmen = [...je.values()]
    .map((f) => {
      const zeilenSortiert = [...f.zeilen].sort((a, b) => (a.datum < b.datum ? -1 : a.datum > b.datum ? 1 : 0));
      const s = f.summen;
      return { ...f, zeilen: zeilenSortiert, endeCents: f.anfangCents + s.lohnCents + s.erstattungCents + s.auszahlungCents + s.sachbezugCents };
    })
    .filter((f) => f.zeilen.length > 0 || f.anfangCents !== 0)
    .sort((a, b) => Number(a.firmaId === null) - Number(b.firmaId === null) || a.firmaName.localeCompare(b.firmaName, "de"));
  return {
    von,
    bis,
    firmen,
    anfangCents: firmen.reduce((s, f) => s + f.anfangCents, 0),
    endeCents: firmen.reduce((s, f) => s + f.endeCents, 0),
  };
}

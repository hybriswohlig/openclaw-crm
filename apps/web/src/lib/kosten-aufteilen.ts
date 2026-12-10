/**
 * Gemeinsame Kosten (etwa eine Wochenmiete für den LKW) auf mehrere Aufträge
 * verteilen. Rein, ohne Datenbank: wird vom Skript `scripts/ausgaben-sixt.ts`
 * benutzt und später von der Oberfläche für geteilte Kosten.
 *
 * Gerechnet wird in Cent. Jeder Anteil ist der gerundete Bruchteil nach
 * Gewicht (z. B. Einsatztage); die Rundungsdifferenz landet auf dem größten
 * Anteil (bei Gleichstand auf dem ersten), damit die Summe genau stimmt.
 */

export interface KostenTeil<Id extends string = string> {
  id: Id;
  /** Gewicht, z. B. Anzahl Einsatztage. Muss > 0 und endlich sein. */
  gewicht: number;
}

export interface KostenAnteil<Id extends string = string> {
  id: Id;
  gewicht: number;
  cent: number;
}

export class KostenAufteilenFehler extends Error {}

export function kostenAufteilen<Id extends string>(
  gesamtCent: number,
  teile: readonly KostenTeil<Id>[],
): KostenAnteil<Id>[] {
  if (!Number.isInteger(gesamtCent) || gesamtCent < 0) {
    throw new KostenAufteilenFehler("Gesamtbetrag muss ganze Cent ≥ 0 sein");
  }
  if (teile.length === 0) throw new KostenAufteilenFehler("Keine Teile zum Aufteilen");
  const ids = new Set<string>();
  for (const t of teile) {
    if (!Number.isFinite(t.gewicht) || t.gewicht <= 0) {
      throw new KostenAufteilenFehler(`Gewicht für ${t.id} muss größer 0 sein`);
    }
    if (ids.has(t.id)) throw new KostenAufteilenFehler(`Doppelte ID ${t.id}`);
    ids.add(t.id);
  }
  const summeGewicht = teile.reduce((s, t) => s + t.gewicht, 0);
  const anteile = teile.map((t) => ({
    id: t.id,
    gewicht: t.gewicht,
    cent: Math.round((gesamtCent * t.gewicht) / summeGewicht),
  }));
  const rest = gesamtCent - anteile.reduce((s, a) => s + a.cent, 0);
  if (rest !== 0) {
    let groesster = 0;
    for (let i = 1; i < anteile.length; i++) {
      if (anteile[i].cent > anteile[groesster].cent) groesster = i;
    }
    anteile[groesster].cent += rest;
  }
  return anteile;
}

/** „890.00“, „890,00“, „890“ oder 890 in Cent; null bei ungültiger Eingabe. */
export function euroZuCent(wert: string | number): number | null {
  const s = typeof wert === "number" ? String(wert) : wert.trim().replace(",", ".");
  if (!/^\d+(\.\d{1,2})?$/.test(s)) return null;
  const [ganz, nach = ""] = s.split(".");
  return Number(ganz) * 100 + Number(nach.padEnd(2, "0"));
}

/** 89000 → „890.00“ (für numeric-Spalten). */
export function centZuDezimal(cent: number): string {
  const vz = cent < 0 ? "-" : "";
  const a = Math.abs(cent);
  return `${vz}${Math.floor(a / 100)}.${String(a % 100).padStart(2, "0")}`;
}

/** 89000 → „890,00 €“. */
export function centZuEuroText(cent: number): string {
  const vz = cent < 0 ? "-" : "";
  const a = Math.abs(cent);
  const euro = String(Math.floor(a / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `${vz}${euro},${String(a % 100).padStart(2, "0")} €`;
}

/**
 * Reine Anzeige-Logik der Verrechnung zwischen den Firmen (P4): Stand als
 * Satz, Karte der Übersicht, Richtung je Posten und die Vorbelegung von
 * „Ausgleich buchen“. Deutsch, Du, keine Gedankenstriche.
 */
import { euroText } from "@/lib/anzeige";
import { saldoSatz, type FirmenSaldo, type VerrechnungPosten } from "@/lib/firmenverrechnung";
import type { GeldortAnsicht, GeldortArt } from "@/lib/geldorte";
import { firmaKurz } from "./geld-logik";

type Firmen = readonly { id: string; name: string }[];

function namen(firmen: Firmen): (id: string) => string {
  const m = new Map(firmen.map((f) => [f.id, firmaKurz(f.name)]));
  return (id) => m.get(id) ?? "Unbekannte Firma";
}

/** „Ceylan schuldet Kottke-Umzüge 340 €“ oder „Ceylan und Kottke-Umzüge sind quitt.“ (Kurznamen). */
export function standText(s: FirmenSaldo, firmen: Firmen): string {
  return saldoSatz(s, namen(firmen), euroText);
}

/**
 * Karte „Stand zwischen den Firmen“ in der Übersicht. null bei weniger als
 * zwei Firmen. Mehrere Paare (heute nicht der Fall): Summe und je Paar ein Satz.
 */
export function standKarte(stand: readonly FirmenSaldo[], firmen: Firmen): { wertCents: number; satz: string; offen: boolean } | null {
  if (firmen.length < 2) return null;
  if (stand.length === 0) return { wertCents: 0, satz: "Noch nichts zu verrechnen.", offen: false };
  const wertCents = stand.reduce((s, x) => s + x.betragCents, 0);
  const offene = stand.filter((x) => x.betragCents > 0);
  const satz = (offene.length > 0 ? offene : stand).map((x) => standText(x, firmen)).join(". ");
  return { wertCents, satz, offen: wertCents > 0 };
}

/** Sicht für das Vorzeichen der Liste: der Schuldner des ersten Paars, sonst dessen erste Firma. */
export function sichtAus(stand: readonly FirmenSaldo[]): string | null {
  const s = stand[0];
  if (!s) return null;
  return s.schuldnerFirmaId ?? s.firmen[0];
}

/**
 * Richtung eines Postens in Worten. Bei einem Storno steht die Richtung des
 * Originals da, mit „Storno: “ davor.
 */
export function postenRichtungText(p: Pick<VerrechnungPosten, "art" | "schuldnerFirmaId" | "glaeubigerFirmaId" | "umkehr">, firmen: Firmen): string {
  const n = namen(firmen);
  // Beim Storno sind Schuldner und Gläubiger getauscht: für den Satz zurücktauschen.
  const s = n(p.umkehr ? p.glaeubigerFirmaId : p.schuldnerFirmaId);
  const g = n(p.umkehr ? p.schuldnerFirmaId : p.glaeubigerFirmaId);
  const satz = p.art === "einnahme" ? `Kundengeld für ${g} liegt bei ${s}` : p.art === "ausgleich" || p.art === "umbuchung" ? `${g} zahlte an ${s}` : `${g} zahlte für ${s}`;
  return p.umkehr ? `Storno: ${satz}` : satz;
}

const AUSGLEICH_ARTEN: readonly GeldortArt[] = ["bank", "bar", "paypal", "fremdkonto"];

function ausgleichOrt(orte: readonly Pick<GeldortAnsicht, "id" | "firmaId" | "art" | "aktiv">[], firmaId: string): string {
  for (const art of AUSGLEICH_ARTEN) {
    const o = orte.find((x) => x.aktiv && x.firmaId === firmaId && x.art === art);
    if (o) return o.id;
  }
  return "";
}

/**
 * „Ausgleich buchen“: Umbuchung Art Ausgleich zwischen den Firmen, vom Konto
 * des Schuldners (Bank, sonst Barkasse, PayPal, Fremdkonto) auf das des
 * Gläubigers, Betrag = Stand. Nie Inhaber oder Bargeld bei Mitarbeitern.
 */
export function ausgleichVorbelegung(
  s: FirmenSaldo,
  orte: readonly Pick<GeldortAnsicht, "id" | "firmaId" | "art" | "aktiv">[],
): { art: "firmenausgleich"; vonId: string; nachId: string; betragCents: number | null } {
  if (!s.schuldnerFirmaId || !s.glaeubigerFirmaId || s.betragCents <= 0) return { art: "firmenausgleich", vonId: "", nachId: "", betragCents: null };
  return { art: "firmenausgleich", vonId: ausgleichOrt(orte, s.schuldnerFirmaId), nachId: ausgleichOrt(orte, s.glaeubigerFirmaId), betragCents: s.betragCents };
}

/**
 * Hinweis unter „Kosten gehören zu“ (Fixwelle 1 W2): gehört der Geldort einer
 * anderen Firma, wird die Ausgabe zwischen den Firmen verrechnet. Sonst null.
 */
export function verrechnungHinweis(
  kostenFirma: { id: string; name: string } | null,
  geldortFirma: { id: string; name: string } | null,
): string | null {
  if (!kostenFirma || !geldortFirma || kostenFirma.id === geldortFirma.id) return null;
  return `Bezahlt aus einem Geldort von ${geldortFirma.name}. Das wird zwischen den Firmen verrechnet: ${kostenFirma.name} schuldet ${geldortFirma.name} diesen Betrag.`;
}

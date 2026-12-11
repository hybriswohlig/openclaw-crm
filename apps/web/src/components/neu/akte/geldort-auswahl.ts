/**
 * Auswahl „Wohin ging das Geld?“ im Zahlungsdialog (rein, getestet).
 */
import type { GeldortArt } from "@/lib/geldorte";
import type { Zahlungsart } from "@/lib/zahlungsart";

/** Ausschnitt einer Zeile aus `GET /api/v1/geld/orte`. */
export interface GeldortZeile {
  id: string;
  operatingCompanyId: string;
  art: GeldortArt;
  name: string;
  aktiv: boolean;
}

/** Art des vorgewählten Geldorts je Zahlungsart; Karte bleibt leer. */
const ORT_FUER_ART: Partial<Record<Zahlungsart, GeldortArt>> = { cash: "bar", bank_transfer: "bank", paypal: "paypal" };

/** Aktive Geldorte der Firma ohne Personen-Geldorte (die entstehen beim Kassieren im Portal). */
export function geldorteFuerZahlung(orte: readonly GeldortZeile[], firmaId: string | null | undefined): GeldortZeile[] {
  if (!firmaId) return [];
  return orte.filter((o) => o.aktiv && o.operatingCompanyId === firmaId && o.art !== "person");
}

/** Erster Geldort passend zur Zahlungsart, sonst leer. */
export function geldortVorauswahl(orte: readonly GeldortZeile[], art: Zahlungsart): string {
  const ziel = ORT_FUER_ART[art];
  return (ziel && orte.find((o) => o.art === ziel)?.id) || "";
}

/**
 * Beispieldaten für „Umsatz & Quellen“ (Entwicklung und Tests): zwölf Herkünfte,
 * eine einzige Herkunft, leer, und Website-Statistik nicht erreichbar.
 * Namen sind ausgedacht.
 */
import type { HerkunftSchluessel, Kanal, Sicherheit, UmsatzQuellenAntwort, UqAuftrag, UqAuftragBasis } from "@/lib/umsatz-quellen";

interface Vorgabe {
  herkunft: HerkunftSchluessel;
  anfragen: number;
  qualifiziert: number;
  angebote: number;
  auftraege: number;
  durchgefuehrt: number;
  /** Auftragswert je gewonnenem Auftrag in Cent. */
  wertCent: number;
  vermutet?: number;
  ohneLohn?: number;
  ohneBetrag?: number;
  kanal?: Kanal | null;
}

const NAMEN = ["Müller", "Schulz", "Becker", "Wagner", "Hoffmann", "Koch", "Richter", "Klein", "Wolf", "Neumann", "Braun", "Krüger", "Hartmann", "Lange", "Werner"];
const STUFE = { anfrage: "Neue Anfrage", qualifiziert: "Besichtigung", angebot: "Angebot verschickt", gewonnen: "Gebucht", durch: "Durchgeführt" };

function bauen(vorgaben: Vorgabe[], startTag: number, mitName: boolean): UqAuftrag[] {
  const out: UqAuftrag[] = [];
  let lauf = 0;
  for (const v of vorgaben) {
    for (let i = 0; i < v.anfragen; i++) {
      lauf++;
      const gewonnen = i < v.auftraege;
      const durchgefuehrt = i < v.durchgefuehrt;
      const angebot = i < v.angebote;
      const qualifiziert = i < v.qualifiziert;
      const ohneBetrag = gewonnen && i >= v.auftraege - (v.ohneBetrag ?? 0);
      const auftragCent = gewonnen && !ohneBetrag ? v.wertCent + ((lauf * 3700) % 60000) : angebot ? v.wertCent : null;
      const kostenUnvollstaendig = durchgefuehrt && i < (v.ohneLohn ?? 0);
      const sicherheit: Sicherheit =
        v.herkunft === "direkt" || v.herkunft === "unbekannt" ? "offen" : i < (v.vermutet ?? 0) ? "vermutet" : "belegt";
      const tag = new Date(Date.UTC(2026, 11, 11) - ((startTag + lauf * 7) % 88) * 86_400_000).toISOString().slice(0, 10);
      out.push({
        id: `d_${v.herkunft}_${i}`,
        name: mitName ? `${NAMEN[lauf % NAMEN.length]} ${String.fromCharCode(65 + (i % 26))}.` : null,
        stufe: durchgefuehrt ? STUFE.durch : gewonnen ? STUFE.gewonnen : angebot ? STUFE.angebot : qualifiziert ? STUFE.qualifiziert : STUFE.anfrage,
        angelegtTag: tag,
        firmaId: lauf % 3 === 0 ? "oc_ceylan" : "oc_kottke",
        herkunft: v.herkunft,
        sicherheit,
        kanal: v.kanal === undefined ? "whatsapp" : v.kanal,
        qualifiziert,
        angebot,
        gewonnen,
        durchgefuehrt,
        auftragCent,
        kostenCent: durchgefuehrt && auftragCent != null ? Math.round(auftragCent * (kostenUnvollstaendig ? 0.18 : 0.62)) : null,
        kostenUnvollstaendig,
      });
    }
  }
  return out.sort((a, b) => (a.angelegtTag < b.angelegtTag ? 1 : -1));
}

const basis = (liste: UqAuftrag[]): UqAuftragBasis[] =>
  liste.map(({ name: _name, stufe: _stufe, ...rest }) => rest);

const VIELE: Vorgabe[] = [
  { herkunft: "google_suche", anfragen: 41, qualifiziert: 30, angebote: 24, auftraege: 11, durchgefuehrt: 8, wertCent: 98000 },
  { herkunft: "google_maps", anfragen: 63, qualifiziert: 48, angebote: 37, auftraege: 19, durchgefuehrt: 15, wertCent: 112000, ohneLohn: 2 },
  { herkunft: "google_ads", anfragen: 18, qualifiziert: 11, angebote: 8, auftraege: 3, durchgefuehrt: 2, wertCent: 87000 },
  { herkunft: "website", anfragen: 22, qualifiziert: 15, angebote: 12, auftraege: 6, durchgefuehrt: 4, wertCent: 105000, vermutet: 3, kanal: "formular" },
  { herkunft: "kleinanzeigen", anfragen: 34, qualifiziert: 19, angebote: 14, auftraege: 5, durchgefuehrt: 4, wertCent: 64000, vermutet: 9, kanal: "mail" },
  { herkunft: "immoscout24", anfragen: 15, qualifiziert: 10, angebote: 8, auftraege: 3, durchgefuehrt: 2, wertCent: 121000, kanal: "mail" },
  { herkunft: "check24", anfragen: 9, qualifiziert: 5, angebote: 3, auftraege: 1, durchgefuehrt: 1, wertCent: 89000, vermutet: 9, kanal: "mail" },
  { herkunft: "elf880", anfragen: 3, qualifiziert: 1, angebote: 1, auftraege: 0, durchgefuehrt: 0, wertCent: 70000, vermutet: 3, kanal: "mail" },
  { herkunft: "empfehlung", anfragen: 12, qualifiziert: 11, angebote: 10, auftraege: 8, durchgefuehrt: 7, wertCent: 134000, ohneLohn: 1 },
  { herkunft: "instagram", anfragen: 4, qualifiziert: 2, angebote: 1, auftraege: 1, durchgefuehrt: 0, wertCent: 56000 },
  { herkunft: "direkt", anfragen: 27, qualifiziert: 16, angebote: 12, auftraege: 6, durchgefuehrt: 5, wertCent: 93000, ohneBetrag: 1 },
  { herkunft: "unbekannt", anfragen: 8, qualifiziert: 3, angebote: 2, auftraege: 1, durchgefuehrt: 1, wertCent: 72000, kanal: null },
];

const VIELE_VORHER: Vorgabe[] = [
  { herkunft: "google_suche", anfragen: 35, qualifiziert: 24, angebote: 18, auftraege: 9, durchgefuehrt: 9, wertCent: 95000 },
  { herkunft: "google_maps", anfragen: 51, qualifiziert: 38, angebote: 29, auftraege: 17, durchgefuehrt: 17, wertCent: 108000 },
  { herkunft: "kleinanzeigen", anfragen: 40, qualifiziert: 22, angebote: 16, auftraege: 7, durchgefuehrt: 7, wertCent: 61000 },
  { herkunft: "empfehlung", anfragen: 10, qualifiziert: 9, angebote: 8, auftraege: 7, durchgefuehrt: 7, wertCent: 126000 },
  { herkunft: "direkt", anfragen: 31, qualifiziert: 17, angebote: 13, auftraege: 6, durchgefuehrt: 6, wertCent: 90000 },
  { herkunft: "website", anfragen: 18, qualifiziert: 12, angebote: 10, auftraege: 5, durchgefuehrt: 5, wertCent: 99000 },
];

const FIRMEN = [
  { id: "oc_kottke", name: "Kottke Umzüge" },
  { id: "oc_ceylan", name: "Ceylan Transporte" },
];

const GRENZEN = { von: "2026-09-13", bis: "2026-12-11", vorVon: "2026-06-15", vorBis: "2026-09-12", tage: 90 };

export const FIXTURE_VIELE: UmsatzQuellenAntwort = {
  zeitraum: "90t",
  firma: null,
  firmen: FIRMEN,
  grenzen: GRENZEN,
  auftraege: bauen(VIELE, 0, true),
  vorher: basis(bauen(VIELE_VORHER, 3, false)),
  werbekostenCent: 184000,
  vorherWerbekostenCent: 152000,
  webDatenStand: "ok",
  stand: "2026-12-11T10:42:00.000Z",
};

export const FIXTURE_OHNE_WEB: UmsatzQuellenAntwort = { ...FIXTURE_VIELE, webDatenStand: "nicht_verfuegbar" };

export const FIXTURE_EINE: UmsatzQuellenAntwort = {
  ...FIXTURE_VIELE,
  auftraege: bauen([{ herkunft: "empfehlung", anfragen: 7, qualifiziert: 6, angebote: 5, auftraege: 4, durchgefuehrt: 3, wertCent: 128000 }], 0, true),
  vorher: basis(bauen([{ herkunft: "empfehlung", anfragen: 5, qualifiziert: 4, angebote: 4, auftraege: 4, durchgefuehrt: 4, wertCent: 120000 }], 2, false)),
  werbekostenCent: 0,
  vorherWerbekostenCent: 0,
};

export const FIXTURE_LEER: UmsatzQuellenAntwort = {
  ...FIXTURE_VIELE,
  auftraege: [],
  vorher: [],
  werbekostenCent: 0,
  vorherWerbekostenCent: 0,
};

/**
 * Preis direkt eingeben: der getippte Euro-Betrag wird als Festpreis gespeichert.
 * Die Marge ergibt sich aus Preis und Selbstkosten und wird nur angezeigt.
 * Der Preis bleibt stehen, wenn Team oder Kosten sich ändern.
 * Rein, ohne React.
 */
import type { MargeAnsicht } from "@/lib/kalkulations-ansicht";
import { UNTER_SELBSTKOSTEN_TEXT } from "@/lib/kalkulation-p15";
import { MARGE_HART_MAX_PROZENT, MARGE_HART_MIN_PROZENT, MARGE_MAX_PROZENT, MARGE_MIN_PROZENT, margeAusPreisUndKosten, margeWarnung, preisBeiMarge } from "@/services/rechner/marge";
import { zahlAus } from "./preis-logik";

type M = Pick<MargeAnsicht, "selbstkostenEur" | "rundungEur"> & { mindestpreisEur?: number | null };

const cent = (eur: number) => Math.round(Number((eur * 100).toPrecision(15)));
const zwei = (x: number) => Math.round(x * 100) / 100;

/**
 * Preise in Cent: Normalbereich 30 bis 60 % (`minCent`, `maxCent`, ohne Warnung) und
 * harte Grenzen 0 bis 90 % (`hartMinCent` = Selbstkosten, `hartMaxCent`). Seit 18.11.
 * geht ein Preis zwischen den harten Grenzen, außerhalb des Normalbereichs mit Warnung.
 */
export function preisGrenzen(m: M): { minCent: number; maxCent: number; hartMinCent: number; hartMaxCent: number } {
  return {
    minCent: cent(preisBeiMarge(m.selbstkostenEur, MARGE_MIN_PROZENT, m.rundungEur)),
    maxCent: cent(preisBeiMarge(m.selbstkostenEur, MARGE_MAX_PROZENT, m.rundungEur)),
    hartMinCent: cent(preisBeiMarge(m.selbstkostenEur, MARGE_HART_MIN_PROZENT, m.rundungEur)),
    hartMaxCent: cent(preisBeiMarge(m.selbstkostenEur, MARGE_HART_MAX_PROZENT, m.rundungEur)),
  };
}

export type PreisEingabeErgebnis =
  | {
      ok: true;
      prozent: number;
      preisCent: number;
      /** Euro, die als Festpreis gespeichert werden. */
      preisEur: number;
      gewinnCent: number;
      aufgerundet: boolean;
      abweichend: boolean;
      /** Außerhalb 30 bis 60 %: Hinweis, übernehmen geht trotzdem. */
      warnung: string | null;
      /** Unter den Selbstkosten: ein Klick mit `UNTER_SELBSTKOSTEN_TEXT`, dann gespeichert. */
      unterSelbstkosten: boolean;
    }
  | { ok: false; meldung: string };

const EURO = new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR", maximumFractionDigits: 0 });
const euroText = (c: number) => EURO.format(c / 100);

/**
 * Festpreis und abgeleitete Marge zu einem eingegebenen Kundenpreis. Der Betrag
 * bleibt auf den Cent genau stehen. Außerhalb 30 bis 60 % und unter dem
 * Mindestpreis des Rechners eine Warnung. Unter den Selbstkosten eine starke
 * Warnung und ein Klick (`unterSelbstkosten`). Über 90 % eine Meldung mit Grenze.
 */
export function margeAusPreis(m: M, eingabe: string): PreisEingabeErgebnis {
  const eur = zahlAus(eingabe);
  if (eur === null || eur <= 0) return { ok: false, meldung: "Bitte einen Preis in Euro eingeben, z. B. 2.450." };
  const s = m.selbstkostenEur;
  if (!(s > 0)) return { ok: false, meldung: "Noch keine Selbstkosten, erst rechnen lassen." };
  const zielCent = cent(zwei(eur));
  const ziel = zielCent / 100;
  const prozent = margeAusPreisUndKosten(ziel, s);
  if (prozent === null) return { ok: false, meldung: "Bitte einen Preis in Euro eingeben, z. B. 2.450." };
  if (prozent > MARGE_HART_MAX_PROZENT) {
    const max = zwei(s / (1 - MARGE_HART_MAX_PROZENT / 100));
    return { ok: false, meldung: `Über ${MARGE_HART_MAX_PROZENT} % Marge. Höchstens ${euroText(cent(max))}.` };
  }
  const unterSelbstkosten = prozent < 0;
  const teile = [
    unterSelbstkosten ? UNTER_SELBSTKOSTEN_TEXT : margeWarnung(prozent),
    m.mindestpreisEur != null && ziel < m.mindestpreisEur ? `Unter dem Mindestpreis des Rechners (${euroText(cent(m.mindestpreisEur))}).` : null,
  ].filter((t): t is string => !!t);
  return {
    ok: true,
    prozent,
    preisCent: zielCent,
    preisEur: ziel,
    gewinnCent: zielCent - cent(s),
    aufgerundet: false,
    abweichend: false,
    warnung: teile.length > 0 ? teile.join(" ") : null,
    unterSelbstkosten,
  };
}

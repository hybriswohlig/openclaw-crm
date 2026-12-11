import type { UmsatzQuellenAnsicht, VergleichWert, Zeitraum } from "@/lib/umsatz-quellen";
import {
  VERGLEICH_HINWEIS,
  euro,
  prozentText,
  vergleichAnzeige,
  vergleichBezug,
  zahl,
} from "./umsatz-logik";

function Vergleich({ v, davor, zeitraum }: { v: VergleichWert; davor: string; zeitraum: Zeitraum }) {
  const a = vergleichAnzeige(v, zeitraum);
  return (
    <span className="uq-kachel-vergleich">
      <span className="uq-trend" data-richtung={a.richtung ?? undefined}>
        {a.pfeil ? <span aria-hidden="true">{a.pfeil} </span> : null}
        <span aria-hidden="true">{a.text}</span>
        <span className="uq-nur-vorlesen">{a.vorlesen}</span>
      </span>
      <span className="uq-kachel-davor">
        {zeitraum === "jahr" ? "Vorjahr" : "davor"} {davor}
      </span>
    </span>
  );
}

function Kachel({
  titel,
  wert,
  negativ,
  children,
  zeilen = [],
}: {
  titel: string;
  wert: string;
  negativ?: boolean;
  children: React.ReactNode;
  zeilen?: (string | null)[];
}) {
  return (
    <li className="uq-kachel">
      <span className="uq-kachel-titel">{titel}</span>
      <b className="uq-kachel-wert" data-negativ={negativ || undefined}>
        {wert}
      </b>
      {children}
      {zeilen.filter(Boolean).map((z) => (
        <span key={z} className="uq-kachel-zeile">
          {z}
        </span>
      ))}
    </li>
  );
}

/**
 * Kennzahlen oben: Anfragen, Angebote, Aufträge, Abschlussquote, Umsatz, Gewinn mit
 * Marge, je mit Pfeil gegen den Vergleichszeitraum. Darunter die Werbekosten (nie nach
 * Herkunft geteilt) und der Hinweis, dass der Vergleich bei späten Stufen nur ein
 * Anhaltspunkt ist.
 */
export function UmsatzKacheln({ ansicht, zeitraum }: { ansicht: UmsatzQuellenAnsicht; zeitraum: Zeitraum }) {
  const k = ansicht.kennzahlen;
  const v = ansicht.vorher;
  const c = ansicht.vergleich;
  const gefiltert = ansicht.herkunft != null;
  const bezug = vergleichBezug(zeitraum);
  return (
    <section className="uq-kacheln-bereich" aria-label="Kennzahlen">
      <ul className="uq-kacheln">
        <Kachel titel="Anfragen" wert={zahl(k.anfragen)}>
          <Vergleich v={c.anfragen} davor={zahl(v.anfragen)} zeitraum={zeitraum} />
        </Kachel>
        <Kachel titel="Angebote" wert={zahl(k.angebote)}>
          <Vergleich v={c.angebote} davor={zahl(v.angebote)} zeitraum={zeitraum} />
        </Kachel>
        <Kachel titel="Aufträge" wert={zahl(k.auftraege)}>
          <Vergleich v={c.auftraege} davor={zahl(v.auftraege)} zeitraum={zeitraum} />
        </Kachel>
        <Kachel titel="Abschlussquote" wert={prozentText(k.abschlussquoteProzent)}>
          <Vergleich v={c.abschlussquoteProzent} davor={prozentText(v.abschlussquoteProzent)} zeitraum={zeitraum} />
        </Kachel>
        <Kachel titel="Umsatz" wert={euro(k.umsatzCent)} zeilen={[k.ohneBetrag > 0 ? `+${zahl(k.ohneBetrag)} ohne Betrag` : null]}>
          <Vergleich v={c.umsatzCent} davor={euro(v.umsatzCent)} zeitraum={zeitraum} />
        </Kachel>
        <Kachel
          titel="Gewinn"
          wert={k.gewinnCent == null ? "–" : euro(k.gewinnCent)}
          negativ={k.gewinnCent != null && k.gewinnCent < 0}
          zeilen={[
            k.margeProzent == null ? "noch kein Auftrag durchgeführt" : `Marge ${prozentText(k.margeProzent)}, ${vergleichAnzeige(c.margeProzent, zeitraum).text}`,
          ]}
        >
          <Vergleich v={c.gewinnCent} davor={v.gewinnCent == null ? "–" : euro(v.gewinnCent)} zeitraum={zeitraum} />
        </Kachel>
      </ul>
      <p className="uq-unterzeile">
        <span>
          Werbekosten im Zeitraum: <b>{euro(ansicht.werbekostenCent)}</b> ({bezug.im} {euro(ansicht.vorherWerbekostenCent)})
          {gefiltert ? ", für alle Quellen zusammen" : null}. Nicht in Gewinn und Marge eingerechnet.
        </span>
        <span>{VERGLEICH_HINWEIS}</span>
      </p>
    </section>
  );
}

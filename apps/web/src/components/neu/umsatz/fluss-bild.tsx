"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { HerkunftSchluessel, HerkunftZeile, Kennzahlen } from "@/lib/umsatz-quellen";
import {
  FLUSS,
  HERKUNFT_FARBE,
  anfragenText,
  euro,
  flussGeometrie,
  prozentText,
  trichterSchritte,
  zahl,
  type FlussKasten,
  type TrichterSchritt,
} from "./umsatz-logik";

const BREIT = "(min-width: 760px)";

function useBreitesFenster(): boolean {
  return useSyncExternalStore(
    (melden) => {
      const m = window.matchMedia(BREIT);
      m.addEventListener("change", melden);
      return () => m.removeEventListener("change", melden);
    },
    () => window.matchMedia(BREIT).matches,
    () => true,
  );
}

/** Breite des Elements in Pixeln, 0 bis zur ersten Messung. */
function useBreite<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T | null>(null);
  const [breite, setBreite] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const messen = () => setBreite(Math.floor(el.getBoundingClientRect().width));
    messen();
    const ro = new ResizeObserver(messen);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, breite];
}

function Punkt({ herkunft }: { herkunft: HerkunftSchluessel }) {
  return <span className="uq-punkt" style={{ background: HERKUNFT_FARBE[herkunft] }} aria-hidden="true" />;
}

/** Umsatz mit Schnitt, Gewinn und Marge; im letzten Kasten und in der Liste. */
function UmsatzWerte({ k }: { k: Kennzahlen }) {
  const schnitt = k.schnittJeAuftragCent;
  return (
    <>
      <b className="uq-kasten-zahl">{euro(k.umsatzCent)}</b>
      <span className="uq-kasten-zeile">{schnitt == null ? "noch kein Auftragswert" : `Ø ${euro(schnitt)} je Auftrag`}</span>
      <span className="uq-kasten-trenner" aria-hidden="true" />
      <span className="uq-kasten-paar">
        <span>Gewinn</span>
        <b data-negativ={(k.gewinnCent ?? 0) < 0 || undefined}>{k.gewinnCent == null ? "–" : euro(k.gewinnCent)}</b>
      </span>
      <span className="uq-kasten-paar">
        <span>Marge</span>
        <b>{prozentText(k.margeProzent)}</b>
      </span>
    </>
  );
}

function Kasten({ kasten, schritt, k }: { kasten: FlussKasten; schritt: TrichterSchritt | null; k: Kennzahlen }) {
  return (
    <div
      className="uq-kasten"
      data-schritt={kasten.schritt}
      style={{ left: kasten.x, top: kasten.y, width: kasten.breite, height: kasten.hoehe }}
    >
      <span className="uq-kasten-titel">{schritt ? schritt.label : "Umsatz"}</span>
      {schritt ? (
        <>
          <b className="uq-kasten-zahl">{zahl(schritt.zahl)}</b>
          {schritt.anteilProzent != null ? (
            <span className="uq-kasten-zeile">
              {prozentText(schritt.anteilProzent)} {schritt.bezug}
            </span>
          ) : null}
        </>
      ) : (
        <UmsatzWerte k={k} />
      )}
    </div>
  );
}

interface Props {
  /** Alle Herkünfte ohne Filter (`ansichtBauen(daten, null).fluss`), damit die übrigen sichtbar bleiben. */
  zeilen: readonly HerkunftZeile[];
  /** Zahlen der Kästen: gefiltert, wenn eine Herkunft gewählt ist. */
  kennzahlen: Kennzahlen;
  quelle: HerkunftSchluessel | null;
  onQuelle: (h: HerkunftSchluessel) => void;
}

/**
 * Umsatztrichter nach Quelle: eigenes SVG ohne Bibliothek. Die Lage aller Teile
 * rechnet `flussGeometrie`; hier wird nur gezeichnet. Pillen und Kästen sind HTML
 * über dem SVG (Text bleibt scharf und lesbar), die Bänder darunter sind stumm.
 * Unter 760 px Fensterbreite oder zu wenig Platz: gestapelte Liste.
 */
export function FlussBild({ zeilen, kennzahlen, quelle, onQuelle }: Props) {
  const [ref, breite] = useBreite<HTMLDivElement>();
  const breitesFenster = useBreitesFenster();
  const [zeige, setZeige] = useState<HerkunftSchluessel | null>(null);
  const bild = breitesFenster && breite >= FLUSS.minBreite;
  const g = useMemo(() => (bild ? flussGeometrie(zeilen, breite) : null), [bild, zeilen, breite]);
  const schritte = trichterSchritte(kennzahlen);
  const zeileVon = new Map(zeilen.map((z) => [z.herkunft, z]));
  const betont = quelle ?? zeige;

  return (
    <div ref={ref} className="uq-fluss-huelle">
      {g ? (
        <div className="uq-fluss" style={{ height: g.hoehe }}>
          <svg className="uq-fluss-svg" width={g.breite} height={g.hoehe} viewBox={`0 0 ${g.breite} ${g.hoehe}`} aria-hidden="true">
            {g.baender.map((b) => (
              <path
                key={`${b.herkunft}-${b.nach}`}
                d={b.d}
                className="uq-band"
                style={{ fill: HERKUNFT_FARBE[b.herkunft] }}
                data-zustand={betont == null ? undefined : b.herkunft === betont ? "betont" : quelle ? "gedimmt" : "leise"}
              />
            ))}
          </svg>
          {g.quellen.map((q) => {
            const z = zeileVon.get(q.herkunft);
            if (!z) return null;
            return (
              <button
                key={q.herkunft}
                type="button"
                className="uq-pille"
                style={{ top: q.y, height: q.hoehe, width: g.pilleBreite }}
                aria-pressed={quelle === q.herkunft}
                data-gedimmt={(quelle != null && quelle !== q.herkunft) || undefined}
                title={z.label}
                onClick={() => onQuelle(q.herkunft)}
                onMouseEnter={() => setZeige(q.herkunft)}
                onMouseLeave={() => setZeige(null)}
                onFocus={() => setZeige(q.herkunft)}
                onBlur={() => setZeige(null)}
              >
                <Punkt herkunft={q.herkunft} />
                <span className="uq-pille-text">
                  <span className="uq-pille-name">{z.label}</span>
                  <span className="uq-pille-zahl">
                    {anfragenText(z.anfragen)} ({prozentText(z.anteilProzent)})
                  </span>
                </span>
              </button>
            );
          })}
          {g.kaesten.map((k) => (
            <Kasten key={k.schritt} kasten={k} schritt={schritte.find((s) => s.schritt === k.schritt) ?? null} k={kennzahlen} />
          ))}
        </div>
      ) : breite > 0 || !breitesFenster ? (
        <div className="uq-liste">
          <div className="uq-chips" role="group" aria-label="Nach Quelle filtern">
            {zeilen.map((z) => (
              <button
                key={z.herkunft}
                type="button"
                className="uq-chip"
                aria-pressed={quelle === z.herkunft}
                data-gedimmt={(quelle != null && quelle !== z.herkunft) || undefined}
                onClick={() => onQuelle(z.herkunft)}
              >
                <Punkt herkunft={z.herkunft} />
                {z.label}
                <span className="uq-chip-zahl">{zahl(z.anfragen)}</span>
              </button>
            ))}
          </div>
          <ol className="uq-stufen">
            {schritte.map((s) => (
              <li key={s.schritt} className="uq-stufe">
                <span className="uq-stufe-kopf">
                  <span className="uq-stufe-label">{s.label}</span>
                  <b className="uq-stufe-zahl">{zahl(s.zahl)}</b>
                </span>
                <span className="uq-stufe-balken" aria-hidden="true">
                  <span style={{ width: `${s.breiteProzent}%` }} />
                </span>
                {s.anteilProzent != null ? (
                  <span className="uq-stufe-anteil">
                    {prozentText(s.anteilProzent)} {s.bezug}
                  </span>
                ) : null}
              </li>
            ))}
            <li className="uq-stufe uq-stufe-umsatz">
              <span className="uq-kasten-titel">Umsatz</span>
              <UmsatzWerte k={kennzahlen} />
            </li>
          </ol>
        </div>
      ) : (
        <div className="uq-fluss-platz" />
      )}
    </div>
  );
}

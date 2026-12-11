"use client";

import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { GlassPanel } from "@/components/glassyui/glass-panel";
import { GlassSegmentedControl, GlassSegmentedControlItem } from "@/components/glassyui/glass-segmented-control";
import {
  KANAL_LABEL,
  SICHERHEIT_LABEL,
  auftraegeDerHerkunft,
  ohneLohn,
  type HerkunftSchluessel,
  type HerkunftZeile,
  type Kennzahlen,
  type Sortierung,
  type UqAuftrag,
} from "@/lib/umsatz-quellen";
import {
  HERKUNFT_FARBE,
  anteilBalken,
  euro,
  marken,
  prozentText,
  quoteTon,
  tagKurzText,
  zahl,
  type Marke,
} from "./umsatz-logik";

interface Tipp {
  text: string;
  x: number;
  y: number;
}

/**
 * Marke in der Zeilenüberschrift. Die Erklärung steht nicht im `<th>` (sonst würde sie
 * Teil des Zeilennamens), sondern versteckt unter der Tabelle; `beschreibungId` zeigt
 * dorthin. Escape schließt den schwebenden Hinweis (siehe `QuellenTabelle`).
 */
function MarkeChip({ m, beschreibungId, onTipp }: { m: Marke; beschreibungId: string; onTipp: (t: Tipp | null) => void }) {
  const zeigen = (el: HTMLElement) => {
    const r = el.getBoundingClientRect();
    onTipp({ text: m.erklaerung, x: r.left + r.width / 2, y: r.bottom + 6 });
  };
  return (
    <span
      className="uq-marke"
      data-art={m.art}
      role="note"
      tabIndex={0}
      aria-describedby={beschreibungId}
      onMouseEnter={(e) => zeigen(e.currentTarget)}
      onMouseLeave={() => onTipp(null)}
      onFocus={(e) => zeigen(e.currentTarget)}
      onBlur={() => onTipp(null)}
    >
      {m.kurz}
    </span>
  );
}

/** Stufen, Quote, Umsatz, Gewinn, Marge; die Quote gegen die aller Quellen eingefärbt, wenn `quoteAlle` da ist. */
function Zahlen({ k, quoteAlle = null }: { k: Kennzahlen; quoteAlle?: number | null }) {
  return (
    <>
      <td>{zahl(k.qualifiziert)}</td>
      <td>{zahl(k.angebote)}</td>
      <td>{zahl(k.auftraege)}</td>
      <td className="uq-t-quote">
        <span className="uq-quote" data-ton={quoteTon(k.abschlussquoteProzent, quoteAlle) ?? undefined}>
          {prozentText(k.abschlussquoteProzent)}
        </span>
      </td>
      <td>{euro(k.umsatzCent)}</td>
      <td data-negativ={(k.gewinnCent ?? 0) < 0 || undefined}>{k.gewinnCent == null ? "–" : euro(k.gewinnCent)}</td>
      <td>{prozentText(k.margeProzent)}</td>
    </>
  );
}

function Auftraege({ liste, zeileMarken }: { liste: UqAuftrag[]; zeileMarken: Marke[] }) {
  return (
    <div className="uq-auftraege">
      {zeileMarken.length > 0 ? (
        <ul className="uq-erklaerungen">
          {zeileMarken.map((m) => (
            <li key={m.art} data-art={m.art}>
              {m.erklaerung}
            </li>
          ))}
        </ul>
      ) : null}
      <ul className="uq-auftrag-liste">
        {liste.map((a) => (
          <li key={a.id} className="uq-auftrag">
            <Link href={`/app/leads/${encodeURIComponent(a.id)}`} className="uq-auftrag-name">
              {a.name?.trim() || "Ohne Namen"}
            </Link>
            <span className="uq-auftrag-meta">
              {a.stufe ?? "Ohne Stufe"} · angelegt {tagKurzText(a.angelegtTag)}
              {a.kanal ? ` · ${KANAL_LABEL[a.kanal]}` : ""}
            </span>
            <span className="uq-auftrag-betrag">{a.auftragCent == null ? "ohne Betrag" : euro(a.auftragCent)}</span>
            <span className="uq-sicherheit" data-sicherheit={a.sicherheit}>
              {SICHERHEIT_LABEL[a.sicherheit]}
            </span>
            {ohneLohn(a) ? (
              <span className="uq-marke" data-art="kosten">
                ohne Lohn
              </span>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

interface Props {
  zeilen: readonly HerkunftZeile[];
  summe: Kennzahlen;
  /** Abschlussquote aller Quellen, auch wenn gefiltert ist (Farbe der Quote je Zeile). */
  quoteAlle: number | null;
  auftraege: readonly UqAuftrag[];
  quelle: HerkunftSchluessel | null;
  onQuelle: (h: HerkunftSchluessel) => void;
  sortierung: Sortierung;
  onSortierung: (s: Sortierung) => void;
}

/**
 * „Quellen im Detail“: je Herkunft Anfragen (Balken und Anteil), Stufen, Abschlussquote,
 * Umsatz, Gewinn, Marge. Klick auf den Namen filtert die ganze Seite; der Pfeil rechts
 * klappt die Aufträge dieser Herkunft auf (jeder führt in die Akte). Keine Pfeile je
 * Zeile: der Vergleich steht nur oben in den Kacheln.
 */
export function QuellenTabelle({ zeilen, summe, quoteAlle, auftraege, quelle, onQuelle, sortierung, onSortierung }: Props) {
  const basisId = useId();
  const [offen, setOffen] = useState<ReadonlySet<HerkunftSchluessel>>(new Set());
  const [tipp, setTipp] = useState<Tipp | null>(null);
  const balken = anteilBalken(zeilen);

  // Eine gewählte Herkunft zeigt gleich ihre Aufträge.
  useEffect(() => {
    if (quelle) setOffen((s) => (s.has(quelle) ? s : new Set(s).add(quelle)));
  }, [quelle]);

  // Der Hinweis steht fest im Fenster; beim Scrollen passt seine Lage nicht mehr.
  // Escape schließt ihn, auch wenn er nur über der Maus steht.
  useEffect(() => {
    if (!tipp) return;
    const weg = () => setTipp(null);
    const taste = (e: KeyboardEvent) => {
      if (e.key === "Escape") setTipp(null);
    };
    window.addEventListener("scroll", weg, true);
    window.addEventListener("keydown", taste);
    return () => {
      window.removeEventListener("scroll", weg, true);
      window.removeEventListener("keydown", taste);
    };
  }, [tipp]);

  const markeId = (h: HerkunftSchluessel, m: Marke) => `${basisId}-${h}-${m.art}`;

  function umschalten(h: HerkunftSchluessel) {
    setOffen((s) => {
      const neu = new Set(s);
      if (neu.has(h)) neu.delete(h);
      else neu.add(h);
      return neu;
    });
  }

  return (
    <>
      <GlassPanel variant="panel" className="uq-block">
        <div className="uq-block-kopf">
          <h2>Quellen im Detail</h2>
          <div className="uq-sortierung">
            <span className="uq-sortierung-label" aria-hidden="true">
              Sortieren nach
            </span>
            <GlassSegmentedControl value={sortierung} onValueChange={(v) => onSortierung(v as Sortierung)} aria-label="Sortieren nach">
              <GlassSegmentedControlItem value="anfragen">Anfragen</GlassSegmentedControlItem>
              <GlassSegmentedControlItem value="umsatz">Umsatz</GlassSegmentedControlItem>
            </GlassSegmentedControl>
          </div>
        </div>
        <div className="uq-tabelle-huelle">
          <table className="uq-tabelle">
            <thead>
              <tr>
                <th scope="col">Quelle</th>
                <th scope="col" className="uq-t-anfragen">
                  Anfragen
                </th>
                <th scope="col">Qualifiziert</th>
                <th scope="col">Angebote</th>
                <th scope="col">Aufträge</th>
                <th scope="col">Abschlussquote</th>
                <th scope="col">Umsatz</th>
                <th scope="col">Gewinn</th>
                <th scope="col">Marge</th>
                <th scope="col">
                  <span className="uq-nur-vorlesen">Aufträge zeigen</span>
                </th>
              </tr>
            </thead>
            {zeilen.map((z) => {
              const auf = offen.has(z.herkunft);
              const detailId = `${basisId}-${z.herkunft}`;
              const zm = marken(z);
              return (
                <tbody key={z.herkunft} data-gewaehlt={quelle === z.herkunft || undefined}>
                  <tr className="uq-zeile">
                    <th scope="row">
                      <span className="uq-t-quelle">
                        <button
                          type="button"
                          className="uq-quelle-knopf"
                          aria-pressed={quelle === z.herkunft}
                          onClick={() => onQuelle(z.herkunft)}
                          title={quelle === z.herkunft ? "Filter aufheben" : `Nur ${z.label} zeigen`}
                        >
                          <span className="uq-punkt" style={{ background: HERKUNFT_FARBE[z.herkunft] }} aria-hidden="true" />
                          <span className="uq-quelle-name">{z.label}</span>
                        </button>
                        {zm.map((m) => (
                          <MarkeChip key={m.art} m={m} beschreibungId={markeId(z.herkunft, m)} onTipp={setTipp} />
                        ))}
                      </span>
                    </th>
                    <td className="uq-t-anfragen">
                      <span className="uq-anteil">
                        <span className="uq-anteil-balken" aria-hidden="true">
                          <span style={{ width: `${balken.get(z.herkunft) ?? 0}%`, background: HERKUNFT_FARBE[z.herkunft] }} />
                        </span>
                        <span className="uq-anteil-zahl">{zahl(z.anfragen)}</span>
                        <span className="uq-anteil-prozent">{prozentText(z.anteilProzent)}</span>
                      </span>
                    </td>
                    <Zahlen k={z} quoteAlle={quoteAlle} />
                    <td className="uq-t-auf">
                      <button
                        type="button"
                        className="uq-auf"
                        aria-expanded={auf}
                        aria-controls={auf ? detailId : undefined}
                        aria-label={`${auf ? "Aufträge zuklappen" : "Aufträge zeigen"}: ${z.label}`}
                        onClick={() => umschalten(z.herkunft)}
                      >
                        <svg viewBox="0 0 16 16" aria-hidden="true">
                          <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </button>
                    </td>
                  </tr>
                  {auf ? (
                    <tr className="uq-detail" id={detailId}>
                      <td colSpan={10}>
                        <Auftraege liste={auftraegeDerHerkunft([...auftraege], z.herkunft)} zeileMarken={zm} />
                      </td>
                    </tr>
                  ) : null}
                </tbody>
              );
            })}
            {quelle == null ? (
              <tfoot>
                <tr className="uq-summe">
                  <th scope="row">Alle Quellen</th>
                  <td className="uq-t-anfragen">
                    <span className="uq-anteil">
                      <span className="uq-anteil-zahl">{zahl(summe.anfragen)}</span>
                    </span>
                  </td>
                  <Zahlen k={summe} />
                  <td />
                </tr>
              </tfoot>
            ) : null}
          </table>
        </div>
        <div hidden>
          {zeilen.flatMap((z) =>
            marken(z).map((m) => (
              <span key={markeId(z.herkunft, m)} id={markeId(z.herkunft, m)}>
                {m.erklaerung}
              </span>
            )),
          )}
        </div>
      </GlassPanel>
      {tipp ? (
        <div className="uq-tipp" aria-hidden="true" style={{ left: tipp.x, top: tipp.y }}>
          {tipp.text}
        </div>
      ) : null}
    </>
  );
}

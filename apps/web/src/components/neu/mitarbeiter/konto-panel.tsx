"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { GlassButton } from "@/components/glassyui/glass-button";
import { AuszahlungStornoFrage } from "@/components/neu/geld/auszahlung-storno";
import { BezahlenDialog } from "@/components/neu/geld/bezahlen-dialog";
import { kontoAuszahlungStornierbar } from "@/components/neu/geld/geld-logik";
import { usePortalZiel } from "@/components/neu/portal-ziel";
import { datumKurz, euroText } from "@/lib/anzeige";
import { berlinDateString } from "@/lib/berlin-date";
import { kontoMeta, type KontoZeile, type MitarbeiterKonto } from "@/lib/mitarbeiter-konto";
import { KontoBuchenDialog } from "./konto-buchen-dialog";
import { KontoStornoFrage } from "./konto-storno";
import { kontoLaden } from "./mitarbeiter-api";

type Zustand = { art: "laden" } | { art: "fehler"; meldung: string } | { art: "fertig"; konto: MitarbeiterKonto };

/** So viele Zeilen sofort, der Rest auf Knopfdruck. */
const ERSTE_ZEILEN = 25;

/** „01.12.“, aus einem anderen Jahr „01.12.25“. */
function datumText(tag: string): string {
  const jahr = tag.slice(0, 4);
  return jahr === berlinDateString().slice(0, 4) ? datumKurz(tag) : `${datumKurz(tag)}${jahr.slice(2)}`;
}

/** Betrag mit Vorzeichen: „+120 €“, „−80,50 €“. */
function betragText(cent: number): string {
  if (cent === 0) return euroText(0);
  return `${cent > 0 ? "+" : "−"}${euroText(Math.abs(cent))}`;
}

function saldoZusatz(cent: number): string {
  if (cent > 0) return "offen";
  if (cent < 0) return "im Vorschuss";
  return "ausgeglichen";
}

/**
 * Konto einer Person (Lohn P1a, Task 11): Saldo gesamt und je Firma, darunter
 * alle Buchungen, neueste zuerst. Stornierte Zeilen sind durchgestrichen,
 * Gegenzeilen grau. „Bezahlen“ öffnet den Dialog der Seite Geld mit der
 * Person (und der Firma, wenn nur bei einer etwas offen ist). Auszahlungen des
 * neuen Ablaufs, die noch nicht storniert sind, lassen sich stornieren (nur
 * diese Person); danach laden Konto und Saldo der Liste neu.
 */
export function KontoPanel({ personId, personName, onGeaendert }: { personId: string; personName: string; onGeaendert?: () => void }) {
  const portalZiel = usePortalZiel();
  const [zustand, setZustand] = useState<Zustand>({ art: "laden" });
  const [neuLaden, setNeuLaden] = useState(false);
  const [alle, setAlle] = useState(false);
  const [bezahlen, setBezahlen] = useState(false);
  const [buchen, setBuchen] = useState(false);
  const [storno, setStorno] = useState<KontoZeile | null>(null);
  const [freiStorno, setFreiStorno] = useState<KontoZeile | null>(null);
  // Antworten zu einer vorher gewählten Person verwerfen.
  const aktuelleId = useRef(personId);
  useEffect(() => {
    aktuelleId.current = personId;
  }, [personId]);

  const laden = useCallback(
    async (still: boolean, aktiv: () => boolean = () => true) => {
      if (!still) setZustand({ art: "laden" });
      setNeuLaden(true);
      const r = await kontoLaden(personId);
      if (!aktiv() || aktuelleId.current !== personId) return;
      setNeuLaden(false);
      setZustand(r.ok ? { art: "fertig", konto: r.data } : { art: "fehler", meldung: r.message });
    },
    [personId],
  );

  useEffect(() => {
    let aktiv = true;
    setAlle(false);
    setBezahlen(false);
    setBuchen(false);
    setStorno(null);
    setFreiStorno(null);
    void laden(false, () => aktiv);
    return () => {
      aktiv = false;
    };
  }, [laden]);

  function nachBezahlen() {
    setBezahlen(false);
    void laden(true);
    onGeaendert?.();
  }

  function nachBuchen() {
    setBuchen(false);
    void laden(true);
    onGeaendert?.();
  }

  function nachStorno() {
    setStorno(null);
    void laden(true);
    onGeaendert?.();
  }

  const konto = zustand.art === "fertig" ? zustand.konto : null;
  const offeneFirmen = konto ? konto.salden.filter((s) => s.firmaId !== null && s.saldoCents > 0) : [];
  const firmaVorbelegt = offeneFirmen.length === 1 ? offeneFirmen[0]!.firmaId! : undefined;
  const mehrereFirmen = !!konto && new Set(konto.zeilen.map((z) => z.firmaId)).size > 1;
  const zeilen = konto ? (alle ? konto.zeilen : konto.zeilen.slice(0, ERSTE_ZEILEN)) : [];

  return (
    <section className="ma-abschnitt ma-konto" aria-labelledby={`konto-${personId}`}>
      <div className="ma-abschnitt-kopf">
        <h3 id={`konto-${personId}`}>Konto</h3>
        <span className="ma-konto-knoepfe">
          <Link className="ez-link ma-konto-abrechnung" href={`/app/mitarbeiter/${encodeURIComponent(personId)}/abrechnung`}>
            Abrechnung
          </Link>
          <GlassButton type="button" size="sm" variant="ghost" onClick={() => setBuchen(true)} disabled={zustand.art === "laden"}>
            Buchen
          </GlassButton>
          <GlassButton type="button" size="sm" onClick={() => setBezahlen(true)} disabled={zustand.art === "laden"}>
            Bezahlen
          </GlassButton>
        </span>
      </div>

      {zustand.art === "laden" ? (
        <div className="ma-konto-skelett" aria-busy="true" aria-label="Konto wird geladen">
          <span className="lg-skeleton ma-konto-skelett-saldo" />
          {Array.from({ length: 4 }, (_, i) => (
            <span key={i} className="lg-skeleton ma-konto-skelett-zeile" />
          ))}
        </div>
      ) : null}

      {zustand.art === "fehler" ? (
        <div className="ma-konto-hinweis" role="alert">
          <p className="ma-fehler">Konto konnte nicht geladen werden. {zustand.meldung}</p>
          <GlassButton type="button" size="sm" variant="ghost" onClick={() => void laden(false)} disabled={neuLaden} aria-busy={neuLaden || undefined}>
            {neuLaden ? "Wird geladen …" : "Erneut versuchen"}
          </GlassButton>
        </div>
      ) : null}

      {konto ? (
        <>
          <div className="ma-konto-salden" aria-live="polite">
            <div className="ma-konto-saldo" data-gesamt="" data-vorzeichen={Math.sign(konto.gesamtCents)}>
              <small>{konto.salden.length === 1 ? (konto.salden[0]!.firmaId === null ? "Saldo" : `Saldo ${konto.salden[0]!.firmaName}`) : "Saldo gesamt"}</small>
              <b>{euroText(konto.gesamtCents)}</b>
              <span>{saldoZusatz(konto.gesamtCents)}</span>
            </div>
            {konto.salden.length > 1
              ? konto.salden.map((s) => (
                  <div key={s.firmaId ?? "ohne"} className="ma-konto-saldo" data-vorzeichen={Math.sign(s.saldoCents)}>
                    <small>{s.firmaName}</small>
                    <b>{euroText(s.saldoCents)}</b>
                    <span>{saldoZusatz(s.saldoCents)}</span>
                  </div>
                ))
              : null}
          </div>

          {konto.zeilen.length === 0 ? (
            <p className="ma-leer ma-konto-leer">Noch keine Buchungen. Lohn wird gebucht, sobald ein Auftrag durchgeführt ist.</p>
          ) : (
            <>
              <ul className="ma-konto-liste" aria-label={`Buchungen von ${personName}`} aria-busy={neuLaden || undefined}>
                {zeilen.map((z) => (
                  <KontoZeileAnsicht
                    key={z.id}
                    z={z}
                    mitFirma={mehrereFirmen}
                    onStornieren={kontoAuszahlungStornierbar(z) ? () => setStorno(z) : z.freiStornierbar ? () => setFreiStorno(z) : undefined}
                  />
                ))}
              </ul>
              {konto.zeilen.length > ERSTE_ZEILEN ? (
                <button type="button" className="ez-link ma-konto-mehr" aria-expanded={alle} onClick={() => setAlle((a) => !a)}>
                  {alle ? "Weniger zeigen" : `Alle ${konto.zeilen.length} Buchungen zeigen`}
                </button>
              ) : null}
            </>
          )}
        </>
      ) : null}

      {bezahlen ? (
        <BezahlenDialog
          person={personId}
          firma={firmaVorbelegt}
          portalZiel={portalZiel}
          onFertig={nachBezahlen}
          onSchliessen={() => setBezahlen(false)}
        />
      ) : null}
      {buchen ? (
        <KontoBuchenDialog
          personId={personId}
          personName={personName}
          firma={firmaVorbelegt}
          portalZiel={portalZiel}
          onFertig={nachBuchen}
          onSchliessen={() => setBuchen(false)}
        />
      ) : null}
      {freiStorno ? (
        <KontoStornoFrage
          zeile={freiStorno}
          portalZiel={portalZiel}
          onSchliessen={() => setFreiStorno(null)}
          onFertig={() => {
            setFreiStorno(null);
            nachStorno();
          }}
        />
      ) : null}
      {storno ? (
        <AuszahlungStornoFrage
          ledgerId={storno.id}
          name={personName}
          betragCents={Math.abs(storno.betragCents)}
          sammel={null}
          portalZiel={portalZiel}
          onSchliessen={() => setStorno(null)}
          onFertig={nachStorno}
        />
      ) : null}
    </section>
  );
}

function KontoZeileAnsicht({ z, mitFirma, onStornieren }: { z: KontoZeile; mitFirma: boolean; onStornieren?: () => void }) {
  const meta = kontoMeta(z, mitFirma);
  const richtung = z.betragCents > 0 ? "plus" : z.betragCents < 0 ? "minus" : undefined;
  const offen =
    z.offenCents === null
      ? null
      : z.offenCents === 0
        ? "bezahlt"
        : z.offenCents >= z.betragCents
          ? "offen"
          : `offen ${euroText(z.offenCents)}`;
  return (
    <li className="ma-konto-zeile" data-storniert={z.storniert || undefined} data-gegen={z.gegenzeile || undefined}>
      <span className="ma-konto-tag">{datumText(z.datum)}</span>
      <span className="ma-konto-text">
        <span className="ma-konto-haupt">
          <span className="ma-konto-art">{z.text}</span>
          {z.dealId ? (
            <>
              {" · "}
              <Link href={`/app/leads/${z.dealId}`}>{z.dealName ?? "Auftrag"}</Link>
            </>
          ) : null}
          {z.storniert ? <span className="ma-konto-marke">storniert</span> : null}
        </span>
        {meta.length > 0 ? <small>{meta.join(" · ")}</small> : null}
      </span>
      <span className="ma-konto-rechts">
        <span className="ma-konto-betrag" data-richtung={richtung}>
          {betragText(z.betragCents)}
        </span>
        {offen ? (
          <small className="ma-konto-offen" data-offen={z.offenCents! > 0 || undefined}>
            {offen}
          </small>
        ) : null}
        {onStornieren ? (
          <button
            type="button"
            className="ez-link ma-konto-storno"
            aria-label={`${z.kind === "payment" ? "Auszahlung" : z.text} über ${euroText(Math.abs(z.betragCents))} vom ${datumText(z.datum)} stornieren`}
            onClick={onStornieren}
          >
            Stornieren
          </button>
        ) : null}
      </span>
    </li>
  );
}

"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { GlassButton } from "@/components/glassyui/glass-button";
import { GlassPanel } from "@/components/glassyui/glass-panel";
import { euroText, tagKurz } from "@/lib/anzeige";
import { wirkungCents, type FirmenSaldo, type VerrechnungArt, type VerrechnungPosten } from "@/lib/firmenverrechnung";
import type { FirmenverrechnungAnsicht } from "@/services/firmenverrechnung";
import { verrechnungLaden } from "./geld-api";
import { firmaKurz } from "./geld-logik";
import { postenRichtungText, sichtAus, standText } from "./verrechnung-logik";

type Zustand = { art: "laden" } | { art: "fehler"; meldung: string } | { art: "fertig"; daten: FirmenverrechnungAnsicht };

const ART: Record<VerrechnungArt, string> = {
  auszahlung: "Auszahlung",
  ausgabe: "Ausgabe",
  einnahme: "Kundengeld",
  ausgleich: "Ausgleich",
};

function datumLang(tag: string): string {
  const [j, m, d] = tag.split("-");
  return `${d}.${m}.${j}`;
}

function wirkungText(cents: number): string {
  return cents > 0 ? `+${euroText(cents)}` : cents < 0 ? `−${euroText(-cents)}` : euroText(0);
}

/**
 * Reiter „Verrechnung“ (P4, Entwurf 4.7): Stand zwischen den Firmen als Satz
 * („Ceylan schuldet Kottke-Umzüge 340 €“), Knopf „Ausgleich buchen“ (öffnet
 * die Umbuchung, Art Ausgleich, vorbelegt), Zeitraumfilter und die Posten mit
 * Datum, Art, Text, Auftrag oder Person, Geldort, Richtung und Wirkung auf den
 * Stand. Umbuchungen über Kreuz mit anderer Art stehen als Hinweis darunter.
 * Alles abgeleitet aus den Buchungen, nichts wird hier gebucht.
 */
export function GeldVerrechnung({
  stand,
  onAusgleich,
}: {
  /** Zählt hoch, wenn auf der Seite gebucht wurde: dann still neu laden. */
  stand: number;
  onAusgleich: (s: FirmenSaldo) => void;
}) {
  const [von, setVon] = useState("");
  const [bis, setBis] = useState("");
  const [z, setZ] = useState<Zustand>({ art: "laden" });
  const lauf = useRef(0);
  const zeitraumFehler = von && bis && von > bis ? "„Von“ liegt nach „bis“." : null;

  const laden = useCallback(
    async (still: boolean) => {
      if (zeitraumFehler) return;
      const dieser = ++lauf.current;
      if (!still) setZ({ art: "laden" });
      const r = await verrechnungLaden(von, bis);
      if (dieser !== lauf.current) return;
      setZ(r.ok ? { art: "fertig", daten: r.data } : { art: "fehler", meldung: r.message });
    },
    [von, bis, zeitraumFehler],
  );

  useEffect(() => {
    void laden(false);
  }, [laden]);

  const letzterStand = useRef(stand);
  useEffect(() => {
    if (stand === letzterStand.current) return;
    letzterStand.current = stand;
    void laden(true);
  }, [stand, laden]);

  const gefiltert = !!(von || bis);

  return (
    <GlassPanel variant="panel" className="gs-panel" aria-busy={z.art === "laden" || undefined}>
      {z.art === "fehler" ? (
        <div className="gs-hinweis" role="alert">
          <p>Die Verrechnung konnte nicht geladen werden. {z.meldung}</p>
          <GlassButton size="sm" onClick={() => void laden(false)}>
            Erneut versuchen
          </GlassButton>
        </div>
      ) : null}

      {z.art === "laden" ? (
        <div aria-label="Verrechnung wird geladen">
          <span className="lg-skeleton gs-skelett-zahl" />
        </div>
      ) : null}

      {z.art === "fertig" ? <Stand daten={z.daten} onAusgleich={onAusgleich} /> : null}

      {z.art !== "fertig" || (z.daten.startTag && z.daten.firmen.length > 1) ? (
        <div className="gs-filter" role="group" aria-label="Zeitraum">
          <label className="gs-filter-feld" data-schmal="">
            Von
            <input className="lg-input" type="date" value={von} max={bis || undefined} onChange={(e) => setVon(e.target.value)} />
          </label>
          <label className="gs-filter-feld" data-schmal="">
            Bis
            <input className="lg-input" type="date" value={bis} min={von || undefined} onChange={(e) => setBis(e.target.value)} />
          </label>
          {gefiltert ? (
            <GlassButton
              size="sm"
              variant="ghost"
              onClick={() => {
                setVon("");
                setBis("");
              }}
            >
              Zurücksetzen
            </GlassButton>
          ) : null}
        </div>
      ) : null}

      {zeitraumFehler ? (
        <p className="akte-dialog-fehler" role="alert">
          {zeitraumFehler}
        </p>
      ) : null}

      {z.art === "fertig" && z.daten.startTag && z.daten.firmen.length > 1 ? <Liste daten={z.daten} gefiltert={gefiltert} /> : null}
    </GlassPanel>
  );
}

function Stand({ daten, onAusgleich }: { daten: FirmenverrechnungAnsicht; onAusgleich: (s: FirmenSaldo) => void }) {
  if (daten.firmen.length < 2) {
    return <p className="gs-leer">Es gibt nur eine Firma. Zwischen Firmen ist nichts zu verrechnen.</p>;
  }
  if (!daten.startTag) {
    return (
      <p className="gs-leer">
        Die Verrechnung beginnt mit dem Start der Lohnabrechnung. Geldorte legt ein Admin unter{" "}
        <Link href="/app/einstellungen#geld">Einstellungen › Geld</Link> an.
      </p>
    );
  }
  const [a, b] = daten.firmen;
  const paare: FirmenSaldo[] = daten.stand.length > 0 ? daten.stand : [{ firmen: [a.id, b.id], schuldnerFirmaId: null, glaeubigerFirmaId: null, betragCents: 0 }];
  const offen = paare.some((s) => s.betragCents > 0);
  return (
    <div className="gs-stand" data-ton={offen ? "gold" : undefined}>
      <span className="gs-kennzahl-titel">{daten.bis ? `Stand am ${tagKurz(daten.bis)}` : "Stand heute"}</span>
      {paare.map((s) => (
        <div key={s.firmen.join("|")} className="gs-stand-zeile">
          {/* Betrag und € bleiben zusammen (kein Umbruch vor dem Zeichen). */}
          <b className="gs-stand-satz">{standText(s, daten.firmen).replace(/ €$/, "\u00a0€")}</b>
          {s.betragCents > 0 ? (
            <GlassButton size="sm" onClick={() => onAusgleich(s)}>
              Ausgleich buchen
            </GlassButton>
          ) : null}
        </div>
      ))}
      <span className="gs-kennzahl-hinweis">
        Gezählt ab dem Start der Lohnabrechnung am {datumLang(daten.startTag!)}: Auszahlungen, Ausgaben und Kundengeld, bei denen der Geldort einer
        anderen Firma gehört, abzüglich Ausgleich zwischen den Firmen. Buchungen ohne Geldort zählen nicht.
      </span>
    </div>
  );
}

function Liste({ daten, gefiltert }: { daten: FirmenverrechnungAnsicht; gefiltert: boolean }) {
  const sicht = sichtAus(daten.stand) ?? daten.firmen[0].id;
  const sichtName = firmaKurz(daten.firmen.find((f) => f.id === sicht)?.name ?? "");
  const summe = daten.posten.reduce((s, p) => s + wirkungCents(p, sicht), 0);
  return (
    <>
      {daten.posten.length === 0 ? (
        <p className="gs-leer">
          {gefiltert ? "In diesem Zeitraum gibt es keinen Posten. Wähl einen längeren Zeitraum." : "Bisher hat keine Firma für die andere gezahlt oder kassiert."}
        </p>
      ) : (
        <>
          <p className="gs-summen" aria-live="polite">
            <span>{daten.posten.length === 1 ? "1 Posten" : `${daten.posten.length} Posten`}</span>
            <span>
              {gefiltert ? "im Zeitraum" : "zusammen"} <b>{wirkungText(summe)}</b>
            </span>
            <span>Plus heißt: {sichtName} schuldet mehr. Minus: weniger.</span>
          </p>
          <div className="gs-zeilen-kopf" aria-hidden="true">
            <span>Datum</span>
            <span>Art</span>
            <span>Text</span>
            <span>Geldort</span>
            <span>Wirkung</span>
            <span />
          </div>
          <ul className="gs-zeilen" aria-label="Posten der Verrechnung">
            {daten.posten.map((p) => (
              <Zeile key={p.id} p={p} firmen={daten.firmen} sicht={sicht} />
            ))}
          </ul>
        </>
      )}
      {daten.nichtGezaehlt.length > 0 ? (
        <div className="gs-hinweis" role="note">
          <p>
            {daten.nichtGezaehlt.length === 1
              ? "Eine Umbuchung zwischen den Firmen hat nicht die Art „Ausgleich zwischen den Firmen“ und zählt hier nicht:"
              : `${daten.nichtGezaehlt.length} Umbuchungen zwischen den Firmen haben nicht die Art „Ausgleich zwischen den Firmen“ und zählen hier nicht:`}
          </p>
          <ul className="gs-hinweis-liste">
            {daten.nichtGezaehlt.map((u) => (
              <li key={u.id}>
                {tagKurz(u.datum)}: {euroText(u.betragCents)} von {u.von} nach {u.nach}
                {u.notiz ? ` (${u.notiz})` : ""}
              </li>
            ))}
          </ul>
          <p>War das ein Ausgleich, storniere die Umbuchung unter Bewegungen und buch sie mit der richtigen Art neu.</p>
        </div>
      ) : null}
    </>
  );
}

function Zeile({ p, firmen, sicht }: { p: VerrechnungPosten; firmen: FirmenverrechnungAnsicht["firmen"]; sicht: string }) {
  const w = wirkungCents(p, sicht);
  const wer = p.employeeName ?? null;
  return (
    <li className="gs-zeile">
      <span className="gs-zeile-tag">{tagKurz(p.datum)}</span>
      <span className="gs-zeile-art">{ART[p.art]}</span>
      <span className="gs-zeile-text">
        <span className="gs-zeile-haupt">
          {p.umkehr && !/^storno\b/i.test(p.text) ? `Storno: ${p.text}` : p.text}
          {p.storniert ? <span className="gs-marke">storniert</span> : null}
        </span>
        <span className="gs-zeile-meta">
          {postenRichtungText(p, firmen)}
          {p.dealId ? (
            <>
              {" · "}
              <Link href={`/app/leads/${p.dealId}`}>{p.dealName ?? "Auftrag"}</Link>
            </>
          ) : null}
          {wer && p.art !== "auszahlung" ? ` · ${wer}` : null}
          {p.anteil ? ` · Anteil von ${euroText(p.anteil.gesamtCents)} auf ${p.anteil.auftraege} Aufträge` : null}
        </span>
      </span>
      <span className="gs-zeile-ort">{p.geldortName}</span>
      <span className="gs-zeile-betrag" data-richtung={w < 0 ? "rein" : undefined}>
        {wirkungText(w)}
      </span>
      <span className="gs-auf-platz" />
    </li>
  );
}

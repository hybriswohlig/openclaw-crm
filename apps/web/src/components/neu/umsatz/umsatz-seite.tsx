"use client";

import "@/styles/neu-umsatz.css";

import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GlassButton } from "@/components/glassyui/glass-button";
import { GlassPanel } from "@/components/glassyui/glass-panel";
import { GlassSegmentedControl, GlassSegmentedControlItem } from "@/components/glassyui/glass-segmented-control";
import { apiAufruf } from "@/components/neu/akte/api";
import {
  HERKUNFT_LABEL,
  ZEITRAEUME,
  ZEITRAUM_LABEL,
  ansichtBauen,
  zeitraumPruefen,
  type HerkunftSchluessel,
  type Sortierung,
  type UmsatzQuellenAntwort,
  type Zeitraum,
} from "@/lib/umsatz-quellen";
import { FlussBild } from "./fluss-bild";
import { QuellenTabelle } from "./quellen-tabelle";
import { UmsatzKacheln } from "./umsatz-kacheln";
import {
  HERKUNFT_FARBE,
  REGEL_TEXT,
  WEB_HINWEIS,
  adresseBauen,
  adresseLesen,
  apiAdresse,
  quelleUmschalten,
  tagText,
  type UqAdresse,
} from "./umsatz-logik";

const TITEL = "Umsatz & Quellen";

// ── Kopf ────────────────────────────────────────────────────────────────────

export function UmsatzKopf({
  zeitraum,
  firma,
  firmen,
  antwort,
  onZeitraum,
  onFirma,
}: {
  zeitraum: Zeitraum;
  firma: string | null;
  firmen: readonly { id: string; name: string }[];
  antwort: UmsatzQuellenAntwort | null;
  onZeitraum: (z: Zeitraum) => void;
  onFirma: (f: string | null) => void;
}) {
  const stand = antwort
    ? new Date(antwort.stand).toLocaleTimeString("de-DE", { timeZone: "Europe/Berlin", hour: "2-digit", minute: "2-digit" })
    : null;
  return (
    <header className="neu-kopf uq-kopf">
      <div>
        <h1>{TITEL}</h1>
        <p className="uq-kopf-zeile">
          {antwort
            ? `Anfragen vom ${tagText(antwort.grenzen.von)} bis ${tagText(antwort.grenzen.bis)} · Stand ${stand}`
            : "Woher Anfragen, Aufträge und Umsatz kommen"}
        </p>
      </div>
      <div className="uq-steuerung">
        <GlassSegmentedControl
          value={zeitraum}
          onValueChange={(v) => {
            const z = zeitraumPruefen(v);
            if (z) onZeitraum(z);
          }}
          aria-label="Zeitraum"
          className="uq-zeitraum"
        >
          {ZEITRAEUME.map((z) => (
            <GlassSegmentedControlItem key={z} value={z}>
              {ZEITRAUM_LABEL[z]}
            </GlassSegmentedControlItem>
          ))}
        </GlassSegmentedControl>
        {firmen.length > 1 ? (
          <GlassSegmentedControl value={firma ?? "alle"} onValueChange={(v) => onFirma(v === "alle" ? null : v)} aria-label="Firma">
            <GlassSegmentedControlItem value="alle">Alle</GlassSegmentedControlItem>
            {firmen.map((f) => (
              <GlassSegmentedControlItem key={f.id} value={f.id}>
                {f.name.trim().split(/\s+/)[0]}
              </GlassSegmentedControlItem>
            ))}
          </GlassSegmentedControl>
        ) : null}
      </div>
    </header>
  );
}

// ── Inhalt ──────────────────────────────────────────────────────────────────

/**
 * Alles unter dem Kopf für eine fertige Antwort: Filterzeile, Kacheln, Fluss-Bild,
 * Tabelle. Rechnet nichts selbst; alle Zahlen aus `ansichtBauen`.
 */
export function UmsatzInhalt({
  antwort,
  quelle,
  onQuelle,
  sortierung,
  onSortierung,
}: {
  antwort: UmsatzQuellenAntwort;
  quelle: HerkunftSchluessel | null;
  onQuelle: (h: HerkunftSchluessel | null) => void;
  sortierung: Sortierung;
  onSortierung: (s: Sortierung) => void;
}) {
  const ansicht = useMemo(() => ansichtBauen(antwort, quelle, sortierung), [antwort, quelle, sortierung]);
  const alle = useMemo(() => ansichtBauen(antwort, null), [antwort]);
  const leer = alle.fluss.length === 0;
  const quelleFehlt = quelle != null && ansicht.fluss.length === 0;
  const waehlen = (h: HerkunftSchluessel) => onQuelle(quelleUmschalten(quelle, h));

  return (
    <>
      {quelle ? (
        <div className="uq-filter" role="status">
          <span className="uq-filter-text">
            <span className="uq-punkt" style={{ background: HERKUNFT_FARBE[quelle] }} aria-hidden="true" />
            Nur {HERKUNFT_LABEL[quelle]}
          </span>
          <GlassButton size="sm" onClick={() => onQuelle(null)}>
            Alle Quellen
          </GlassButton>
        </div>
      ) : null}

      {antwort.webDatenStand === "nicht_verfuegbar" ? <p className="uq-leise">{WEB_HINWEIS}</p> : null}

      <UmsatzKacheln ansicht={ansicht} zeitraum={antwort.zeitraum} />

      <GlassPanel variant="panel" className="uq-block">
        <div className="uq-block-kopf">
          <h2>Umsatztrichter nach Quelle</h2>
          {quelle ? (
            <GlassButton size="sm" onClick={() => onQuelle(null)}>
              Alle Quellen
            </GlassButton>
          ) : !leer ? (
            <span className="uq-block-hilfe">Klick auf eine Quelle filtert die Seite</span>
          ) : null}
        </div>
        {leer ? (
          <p className="uq-leer">Im Zeitraum wurde keine Anfrage angelegt.</p>
        ) : (
          <>
            {quelleFehlt ? <p className="uq-leer">Aus {HERKUNFT_LABEL[quelle]} gab es im Zeitraum keine Anfrage.</p> : null}
            <FlussBild zeilen={alle.fluss} kennzahlen={ansicht.kennzahlen} quelle={quelle} onQuelle={waehlen} />
          </>
        )}
        <p className="uq-regel">{REGEL_TEXT}</p>
      </GlassPanel>

      {!leer ? (
        <QuellenTabelle
          zeilen={ansicht.zeilen}
          summe={ansicht.summe}
          quoteAlle={alle.kennzahlen.abschlussquoteProzent}
          auftraege={antwort.auftraege}
          quelle={quelle}
          onQuelle={waehlen}
          sortierung={sortierung}
          onSortierung={onSortierung}
        />
      ) : null}
    </>
  );
}

// ── Seite ───────────────────────────────────────────────────────────────────

type Zustand =
  | { art: "laden" }
  | { art: "fehler"; meldung: string }
  | { art: "fertig"; antwort: UmsatzQuellenAntwort; laedt: boolean };

/**
 * /app/umsatz: Zeitraum, Firma und Quelle stehen in der Adresse
 * (`?zeitraum=&firma=&quelle=`), damit Neuladen und geteilte Links den Stand behalten.
 * Daten aus `GET /api/v1/umsatz-quellen`; der Filter auf eine Herkunft läuft im Browser.
 * Nur Admins (die API antwortet sonst mit 403, wie die Übersicht).
 */
export function UmsatzSeite() {
  const params = useSearchParams();
  const [adresse, setAdresse] = useState<UqAdresse>(() => adresseLesen(params));
  const [sortierung, setSortierung] = useState<Sortierung>("anfragen");
  const [zustand, setZustand] = useState<Zustand>({ art: "laden" });
  const [firmen, setFirmen] = useState<{ id: string; name: string }[]>([]);
  const lauf = useRef(0);

  const laden = useCallback(async (a: Pick<UqAdresse, "zeitraum" | "firma">) => {
    const dieser = ++lauf.current;
    setZustand((z) => (z.art === "fertig" ? { ...z, laedt: true } : { art: "laden" }));
    const r = await apiAufruf<UmsatzQuellenAntwort>(apiAdresse(a));
    if (dieser !== lauf.current) return;
    if (r.ok) {
      setZustand({ art: "fertig", antwort: r.data, laedt: false });
      setFirmen(r.data.firmen);
    } else if (r.status === 404 && a.firma) {
      // Firma aus einem alten Link gibt es nicht (mehr): alle Firmen.
      setAdresse((x) => ({ ...x, firma: null }));
    } else {
      setZustand({ art: "fehler", meldung: r.status === 403 ? "Diese Seite sehen nur Admins." : r.message });
    }
  }, []);

  useEffect(() => {
    void laden({ zeitraum: adresse.zeitraum, firma: adresse.firma });
  }, [adresse.zeitraum, adresse.firma, laden]);

  useEffect(() => {
    const url = adresseBauen(adresse);
    if (`${window.location.pathname}${window.location.search}` !== url) window.history.replaceState(null, "", url);
  }, [adresse]);

  const antwort = zustand.art === "fertig" ? zustand.antwort : null;

  return (
    <div className="uq">
      <UmsatzKopf
        zeitraum={adresse.zeitraum}
        firma={adresse.firma}
        firmen={firmen}
        antwort={antwort}
        onZeitraum={(zeitraum) => setAdresse((x) => ({ ...x, zeitraum }))}
        onFirma={(firma) => setAdresse((x) => ({ ...x, firma }))}
      />

      {zustand.art === "laden" ? (
        <div className="uq-laden" aria-busy="true" aria-label="Umsatz und Quellen werden geladen">
          <span className="lg-skeleton uq-skelett-kacheln" />
          <span className="lg-skeleton uq-skelett" />
        </div>
      ) : null}

      {zustand.art === "fehler" ? (
        <div className="uq-hinweis" role="alert">
          <p>Umsatz und Quellen konnten nicht geladen werden. {zustand.meldung}</p>
          <GlassButton size="sm" onClick={() => void laden(adresse)}>
            Erneut versuchen
          </GlassButton>
        </div>
      ) : null}

      {zustand.art === "fertig" ? (
        <div className="uq-inhalt" aria-busy={zustand.laedt || undefined} data-laedt={zustand.laedt || undefined}>
          <UmsatzInhalt
            antwort={zustand.antwort}
            quelle={adresse.quelle}
            onQuelle={(quelle) => setAdresse((x) => ({ ...x, quelle }))}
            sortierung={sortierung}
            onSortierung={setSortierung}
          />
        </div>
      ) : null}
    </div>
  );
}

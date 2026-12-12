"use client";

import "@/styles/neu-geld.css";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { GlassButton } from "@/components/glassyui/glass-button";
import { GlassSegmentedControl, GlassSegmentedControlItem } from "@/components/glassyui/glass-segmented-control";
import { seitentitel } from "@/components/neu/nav-config";
import { usePortalZiel } from "@/components/neu/portal-ziel";
import { useNavZaehler } from "@/hooks/use-nav-zaehler";
import type { GeldUebersicht } from "@/lib/geldorte";
import { AusgabeDialog, type AboVorbelegung } from "./ausgabe-dialog";
import { FaelligeAbos } from "./faellige-abos";
import { BezahlenDialog } from "./bezahlen-dialog";
import { abosLaden, personenLaden, uebersichtLaden, type AbosAntwort, type GeldStamm, type PersonKurz } from "./geld-api";
import { GeldBewegungen } from "./geld-bewegungen";
import { GeldKontext } from "./geld-kontext";
import { firmaKurz, GELD_REITER, REITER_TITEL, reiterAus, type GeldReiter } from "./geld-logik";
import { GeldUebersichtAnsicht } from "./geld-uebersicht";
import { GeldVerrechnung } from "./geld-verrechnung";
import { UmbuchungDialog, type UmbuchungVorbelegt } from "./umbuchung-dialog";
import { ausgleichVorbelegung } from "./verrechnung-logik";

type Zustand = { art: "laden" } | { art: "fehler"; meldung: string } | { art: "fertig"; daten: GeldUebersicht };
type DialogArt = "bezahlen" | "umbuchung" | "ausgabe";
type Personen = { art: "laden" } | { art: "fehler"; meldung: string } | { art: "fertig"; liste: PersonKurz[] };

const ZWEITE: Record<GeldReiter, string> = {
  uebersicht: "Wo euer Geld gerade liegt",
  bewegungen: "Was rein- und rausging",
  verrechnung: "Was sich die Firmen gegenseitig schulden",
  kundengeld: "Was Kunden noch zahlen",
};

/** `/app/kasse` mit Reiter und Geldortfilter in der Suche; Übersicht ohne Zusatz. */
function seitenUrl(reiter: GeldReiter, geldort: string | null): string {
  const q = new URLSearchParams();
  if (reiter !== "uebersicht") q.set("reiter", reiter);
  if (reiter === "bewegungen" && geldort) q.set("geldort", geldort);
  const s = q.toString();
  return `/app/kasse${s ? `?${s}` : ""}`;
}

/**
 * /app/kasse, Titel „Geld“ (P1a, Task 10): Kopf mit Firmenfilter, Reiter
 * „Übersicht“ (Geldorte je Firma mit Bestand, offene Löhne, Schuld an den
 * Inhaber, Stand zwischen den Firmen, fällige Abos), „Bewegungen“ (gefilterte
 * Liste, Auszahlungen aufklappbar), „Verrechnung“ (P4: Stand und Posten
 * zwischen den Firmen, „Ausgleich buchen“ öffnet die Umbuchung vorbelegt) und
 * „Kundengeld“ (die übergebene Kasse, Firma aus diesem Kopf; am Reiter die
 * Zahl der wartenden Einträge wie in der Leiste). Reiter und
 * Geldortfilter stehen in der Adresse (`?reiter=`, `?geldort=`). Ausgabe,
 * Mitarbeiter bezahlen und Umbuchung öffnen ihre Dialoge; danach laden
 * Bestände und Bewegungen neu.
 */
export function GeldSeite({ kundengeld }: { kundengeld: React.ReactNode }) {
  const params = useSearchParams();
  const portalZiel = usePortalZiel();
  const id = useId();
  const [reiter, setReiter] = useState<GeldReiter>(() => reiterAus(params.get("reiter")));
  const [geldort, setGeldort] = useState<string | null>(() => params.get("geldort") || null);
  const [firma, setFirma] = useState<string>("alle");
  const [zustand, setZustand] = useState<Zustand>({ art: "laden" });
  const [personenZustand, setPersonenZustand] = useState<Personen>({ art: "laden" });
  const [dialog, setDialog] = useState<DialogArt | null>(null);
  const [umbuchungVorbelegt, setUmbuchungVorbelegt] = useState<UmbuchungVorbelegt | undefined>(undefined);
  const [aboVorbelegt, setAboVorbelegt] = useState<AboVorbelegung | undefined>(undefined);
  const [abos, setAbos] = useState<AbosAntwort | null>(null);
  const abosLauf = useRef(0);
  const [einnahmeHinweis, setEinnahmeHinweis] = useState(false);
  const [stand, setStand] = useState(0);
  const lauf = useRef(0);
  const reiterKnoepfe = useRef<(HTMLButtonElement | null)[]>([]);
  // Derselbe Zähler wie „Geld“ in der Leiste (Kundengeld, das auf euch wartet): steht am Reiter, damit man die Einträge findet.
  const kundengeldZahl = useNavZaehler()?.kasse ?? 0;

  const laden = useCallback(async (still = false) => {
    const dieser = ++lauf.current;
    if (!still) setZustand({ art: "laden" });
    const r = await uebersichtLaden();
    if (dieser !== lauf.current) return;
    if (r.ok) setZustand({ art: "fertig", daten: r.data });
    else if (still) toast.error("Bestände konnten nicht neu geladen werden.", { description: r.message });
    else setZustand({ art: "fehler", meldung: r.message });
  }, []);

  useEffect(() => {
    void laden();
  }, [laden]);

  // Fällige Abos (P4): ein Fehler blendet nur die Liste aus, die Übersicht bleibt.
  const abosHolen = useCallback(async () => {
    const dieser = ++abosLauf.current;
    const r = await abosLaden();
    if (dieser !== abosLauf.current) return;
    if (r.ok) setAbos(r.data);
    else toast.error("Fällige Abos konnten nicht geladen werden.", { description: r.message });
  }, []);

  useEffect(() => {
    void abosHolen();
  }, [abosHolen]);

  // Personen für Filter und Dialoge. Schlägt das fehl, zeigt die Seite den
  // Fehler mit „Erneut versuchen“; die Dialoge laden dann selbst und bekommen
  // nie eine still leere Liste.
  const personenLauf = useRef(0);
  const personenHolen = useCallback(async () => {
    const dieser = ++personenLauf.current;
    setPersonenZustand({ art: "laden" });
    const r = await personenLaden();
    if (dieser !== personenLauf.current) return;
    setPersonenZustand(r.ok ? { art: "fertig", liste: r.data } : { art: "fehler", meldung: r.message });
  }, []);

  useEffect(() => {
    void personenHolen();
    return () => {
      personenLauf.current++;
    };
  }, [personenHolen]);

  useEffect(() => {
    const url = seitenUrl(reiter, geldort);
    if (`${window.location.pathname}${window.location.search}` !== url) window.history.replaceState(null, "", url);
  }, [reiter, geldort]);

  const daten = zustand.art === "fertig" ? zustand.daten : null;
  const personen = personenZustand.art === "fertig" ? personenZustand.liste : null;
  const firmen = daten?.firmen ?? [];
  const firmaFilter = firma === "alle" ? null : firma;
  const stamm = useMemo<GeldStamm | undefined>(
    () => (daten && personen ? { firmen: daten.firmen, orte: daten.orte, personen, eingerichtet: daten.eingerichtet } : undefined),
    [daten, personen],
  );
  const kontext = useMemo(() => ({ firma }), [firma]);

  function reiterWaehlen(r: GeldReiter) {
    setReiter(r);
    setEinnahmeHinweis(false);
  }

  function zumGeldort(ortId: string) {
    setGeldort(ortId);
    reiterWaehlen("bewegungen");
  }

  function reiterTaste(e: React.KeyboardEvent, i: number) {
    const n = GELD_REITER.length;
    const ziel = e.key === "ArrowRight" ? (i + 1) % n : e.key === "ArrowLeft" ? (i - 1 + n) % n : e.key === "Home" ? 0 : e.key === "End" ? n - 1 : null;
    if (ziel === null) return;
    e.preventDefault();
    reiterWaehlen(GELD_REITER[ziel]);
    reiterKnoepfe.current[ziel]?.focus();
  }

  const nachBuchung = useCallback(() => {
    setDialog(null);
    setUmbuchungVorbelegt(undefined);
    setAboVorbelegt(undefined);
    void laden(true);
    void abosHolen();
    setStand((s) => s + 1);
  }, [laden, abosHolen]);

  const firmaVorbelegt = firmaFilter ?? undefined;

  return (
    <div className="gs">
      <header className="neu-kopf gs-kopf">
        <div>
          <h1>{seitentitel("/app/kasse")}</h1>
          <p className="neu-kopf-zweite">{ZWEITE[reiter]}</p>
        </div>
        {firmen.length > 1 ? (
          <div className="gs-firmen">
            <GlassSegmentedControl value={firma} onValueChange={(v) => setFirma(v)} aria-label="Firma">
              <GlassSegmentedControlItem value="alle">Alle</GlassSegmentedControlItem>
              {firmen.map((f) => (
                <GlassSegmentedControlItem key={f.id} value={f.id}>
                  {firmaKurz(f.name)}
                </GlassSegmentedControlItem>
              ))}
            </GlassSegmentedControl>
          </div>
        ) : null}
      </header>

      <div className="gs-leiste">
        <div className="gs-reiter" role="tablist" aria-label="Bereich">
          {GELD_REITER.map((r, i) => (
            <button
              key={r}
              ref={(el) => {
                reiterKnoepfe.current[i] = el;
              }}
              type="button"
              role="tab"
              id={`${id}-tab-${r}`}
              aria-selected={reiter === r}
              aria-controls={`${id}-panel`}
              tabIndex={reiter === r ? 0 : -1}
              onClick={() => reiterWaehlen(r)}
              onKeyDown={(e) => reiterTaste(e, i)}
            >
              {REITER_TITEL[r]}
              {r === "kundengeld" && kundengeldZahl > 0 ? (
                <span className="gs-reiter-zahl">
                  <span className="sr-only">, wartet: </span>
                  {kundengeldZahl}
                </span>
              ) : null}
            </button>
          ))}
        </div>
        {reiter !== "kundengeld" ? (
          <div className="gs-aktionen">
            <GlassButton
              size="sm"
              variant="ghost"
              aria-expanded={einnahmeHinweis}
              aria-controls={einnahmeHinweis ? `${id}-einnahme` : undefined}
              onClick={() => setEinnahmeHinweis((x) => !x)}
            >
              Einnahme
            </GlassButton>
            <GlassButton
              size="sm"
              variant="ghost"
              onClick={() => {
                setAboVorbelegt(undefined);
                setDialog("ausgabe");
              }}
            >
              Ausgabe
            </GlassButton>
            <GlassButton
              size="sm"
              variant="ghost"
              onClick={() => {
                setUmbuchungVorbelegt(undefined);
                setDialog("umbuchung");
              }}
            >
              Umbuchung
            </GlassButton>
            <GlassButton size="sm" onClick={() => setDialog("bezahlen")}>
              Mitarbeiter bezahlen
            </GlassButton>
          </div>
        ) : null}
      </div>

      {einnahmeHinweis && reiter !== "kundengeld" ? (
        <div className="gs-hinweis" role="status" id={`${id}-einnahme`}>
          <p>
            Einnahmen buchst du im Auftrag: Akte öffnen, dann „Zahlung erfassen“. Was Kunden noch zahlen, steht unter{" "}
            <button type="button" className="gs-link-knopf" onClick={() => reiterWaehlen("kundengeld")}>
              Kundengeld
            </button>
            . <Link href="/app/leads">Auftrag suchen</Link>
          </p>
        </div>
      ) : null}

      {personenZustand.art === "fehler" && reiter !== "kundengeld" ? (
        <div className="gs-hinweis" role="alert">
          <p>Mitarbeiter konnten nicht geladen werden. {personenZustand.meldung}</p>
          <GlassButton size="sm" onClick={() => void personenHolen()}>
            Erneut versuchen
          </GlassButton>
        </div>
      ) : null}

      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-tab-${reiter}`} className="gs">
        {reiter === "uebersicht" ? (
          zustand.art === "fehler" ? (
            <div className="gs-hinweis" role="alert">
              <p>Bestände konnten nicht geladen werden. {zustand.meldung}</p>
              <GlassButton size="sm" onClick={() => void laden()}>
                Erneut versuchen
              </GlassButton>
            </div>
          ) : (
            <GeldUebersichtAnsicht
              daten={daten}
              firma={firmaFilter}
              onGeldort={zumGeldort}
              onBezahlen={() => setDialog("bezahlen")}
              onVerrechnung={() => reiterWaehlen("verrechnung")}
            />
          )
        ) : null}

        {reiter === "uebersicht" && zustand.art !== "fehler" ? (
          <FaelligeAbos
            abos={abos}
            firma={firmaFilter}
            onGeaendert={() => void abosHolen()}
            onBuchen={(f) => {
              setAboVorbelegt({
                vorlageId: f.vorlageId,
                zeitraum: f.zeitraum,
                zeitraumText: f.zeitraumText,
                name: f.name,
                betragCents: f.betragCents,
                kategorie: f.kategorie,
                geldortId: f.geldortId,
                firmaId: f.firmaId,
                datum: f.datumVorschlag,
              });
              setDialog("ausgabe");
            }}
          />
        ) : null}

        {reiter === "bewegungen" ? (
          <GeldBewegungen
            firma={firmaFilter}
            geldort={geldort}
            onGeldort={setGeldort}
            personen={personen ?? []}
            stand={stand}
            portalZiel={portalZiel}
            onGeaendert={() => void laden(true)}
          />
        ) : null}

        {reiter === "verrechnung" ? (
          <GeldVerrechnung
            stand={stand}
            onAusgleich={(s) => {
              setUmbuchungVorbelegt(ausgleichVorbelegung(s, daten?.orte ?? []));
              setDialog("umbuchung");
            }}
          />
        ) : null}

        {reiter === "kundengeld" ? <GeldKontext.Provider value={kontext}>{kundengeld}</GeldKontext.Provider> : null}
      </div>

      {dialog === "bezahlen" ? (
        <BezahlenDialog firma={firmaVorbelegt} stamm={stamm} portalZiel={portalZiel} onFertig={nachBuchung} onSchliessen={() => setDialog(null)} />
      ) : null}
      {dialog === "umbuchung" ? (
        <UmbuchungDialog
          firma={firmaVorbelegt}
          stamm={stamm}
          vorbelegt={umbuchungVorbelegt}
          portalZiel={portalZiel}
          onFertig={nachBuchung}
          onSchliessen={() => {
            setDialog(null);
            setUmbuchungVorbelegt(undefined);
          }}
        />
      ) : null}
      {dialog === "ausgabe" ? (
        <AusgabeDialog
          firma={firmaVorbelegt}
          stamm={stamm}
          abo={aboVorbelegt}
          portalZiel={portalZiel}
          onFertig={nachBuchung}
          onSchliessen={() => {
            setDialog(null);
            setAboVorbelegt(undefined);
          }}
        />
      ) : null}
    </div>
  );
}

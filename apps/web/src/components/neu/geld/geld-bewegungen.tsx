"use client";

import Link from "next/link";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { GlassButton } from "@/components/glassyui/glass-button";
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/glassyui/glass-dialog";
import { GlassPanel } from "@/components/glassyui/glass-panel";
import { euroText, tagKurz } from "@/lib/anzeige";
import { berlinDateString } from "@/lib/berlin-date";
import type { Bewegung } from "@/lib/geldorte";
import { ausgabeAufklappbar, ausgabeStornierbar } from "./ausgabe-logik";
import { AusgabeStornoFrage } from "./ausgabe-storno";
import { AuszahlungStornoFrage } from "./auszahlung-storno";
import { ImportDialog } from "./import-dialog";
import {
  alleOrteLaden,
  ausgabeLaden,
  bewegungenLaden,
  gruppeLaden,
  umbuchungStornieren,
  type AuszahlungGruppe,
  type AuszahlungTeil,
  type GeldortRoh,
  type PersonKurz,
} from "./geld-api";
import type { AusgabeAnsicht } from "@/services/ausgabe";
import {
  ART_FILTER,
  dateinameAus,
  exportAdresse,
  ART_TEXT,
  betragText,
  bewegungText,
  gruppiereSammel,
  istAufklappbar,
  istStornierbar,
  ortText,
  richtung,
  summen,
  tageZurueck,
  teilStornierbar,
  teilZuordnung,
  textOhneOrtHinweis,
  umbuchungStornoText,
  type StornoZuordnung,
} from "./geld-logik";

type Liste = { art: "laden" } | { art: "fehler"; meldung: string } | { art: "fertig"; bewegungen: Bewegung[] };
type Auf = { art: "laden" } | { art: "fehler"; meldung: string } | { art: "fertig"; gruppe: AuszahlungGruppe };
type AusgabeAuf = { art: "laden" } | { art: "fehler"; meldung: string } | { art: "fertig"; ausgabe: AusgabeAnsicht };
/** Offene Rückfrage „Auszahlung stornieren“. */
type AuszahlungStorno = {
  ledgerId: string;
  name: string;
  betragCents: number;
  sammel: { anzahl: number; summeCents: number } | null;
  zuordnung: StornoZuordnung;
};

const STANDARD_TAGE = 30;

/**
 * Reiter „Bewegungen“: Filterzeile (Geldort, Art, Zeitraum, Person; Firma aus
 * dem Kopf), Summen rein und raus, darunter die Liste mit Datum, Art, Text,
 * Geldort (Umbuchung „von → nach“) und Betrag mit Vorzeichen aus Sicht des
 * gefilterten Geldorts. Sammelauszahlungen stehen als eine Zeile; Auszahlungen
 * klappen auf und laden ihre Zuordnung, Umbuchungen bieten „Stornieren“,
 * Auszahlungen des neuen Ablaufs (keine Altbuchung, nicht storniert)
 * „Auszahlung stornieren“. Gegenzeilen beginnen mit „Storno: “, stornierte
 * Zeilen tragen die Marke „storniert“.
 * Zeitraum anfangs die letzten 30 Tage. `stand` zählt hoch, wenn auf der Seite
 * gebucht wurde: dann lädt die Liste still neu.
 */
export function GeldBewegungen({
  firma,
  geldort,
  onGeldort,
  personen,
  stand,
  portalZiel,
  onGeaendert,
}: {
  firma: string | null;
  geldort: string | null;
  onGeldort: (id: string | null) => void;
  personen: PersonKurz[];
  stand: number;
  portalZiel: HTMLElement | undefined;
  /** Nach einem Storno: Bestände neu laden. */
  onGeaendert: () => void;
}) {
  const id = useId();
  const startVon = useMemo(() => tageZurueck(berlinDateString(), STANDARD_TAGE), []);
  const [art, setArt] = useState("");
  const [von, setVon] = useState(startVon);
  const [bis, setBis] = useState("");
  const [person, setPerson] = useState("");
  const [liste, setListe] = useState<Liste>({ art: "laden" });
  const [orte, setOrte] = useState<GeldortRoh[]>([]);
  const [auf, setAuf] = useState<Record<string, Auf>>({});
  const [storno, setStorno] = useState<Bewegung | null>(null);
  const [auszahlungStorno, setAuszahlungStorno] = useState<AuszahlungStorno | null>(null);
  const [ausgabeAuf, setAusgabeAuf] = useState<Record<string, AusgabeAuf>>({});
  const [ausgabeStorno, setAusgabeStorno] = useState<Bewegung | null>(null);
  const [importOffen, setImportOffen] = useState(false);
  const [exportLaeuft, setExportLaeuft] = useState(false);

  /** Export als Datei holen; Fehler (abgelaufene Anmeldung, Server) als deutscher Toast statt rohem JSON (Fixwelle 1, K2). */
  async function exportieren() {
    setExportLaeuft(true);
    try {
      const r = await fetch(exportAdresse({ firma, geldort, art, von, bis, person: person || null }), { credentials: "same-origin" });
      if (!r.ok) {
        toast.error(r.status === 401 ? "Du bist nicht mehr angemeldet. Bitte neu anmelden und noch einmal exportieren." : "Export hat nicht geklappt. Bitte noch einmal versuchen.");
        return;
      }
      const url = URL.createObjectURL(await r.blob());
      const a = document.createElement("a");
      a.href = url;
      a.download = dateinameAus(r.headers.get("content-disposition"));
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      toast.error("Export hat nicht geklappt. Bitte die Verbindung prüfen.");
    } finally {
      setExportLaeuft(false);
    }
  }
  const lauf = useRef(0);

  // Alle Geldorte (auch stillgelegte) für Namen und Filter; ein Fehler lässt nur die Namen weg.
  useEffect(() => {
    let aktiv = true;
    void alleOrteLaden().then((r) => {
      if (aktiv && r.ok && Array.isArray(r.data)) setOrte(r.data);
    });
    return () => {
      aktiv = false;
    };
  }, [stand]);

  const datumOk = (!von || /^\d{4}-\d{2}-\d{2}$/.test(von)) && (!bis || /^\d{4}-\d{2}-\d{2}$/.test(bis));
  const zeitraumFehler = datumOk && von && bis && von > bis ? "„Von“ liegt nach „bis“." : null;

  const laden = useCallback(
    async (still: boolean) => {
      if (!datumOk || zeitraumFehler) return;
      const dieser = ++lauf.current;
      if (!still) setListe({ art: "laden" });
      const r = await bewegungenLaden({ firma, geldort, art, von, bis, person: person || null });
      if (dieser !== lauf.current) return;
      if (r.ok) {
        setListe({ art: "fertig", bewegungen: r.data });
        setAuf({});
        setAusgabeAuf({});
      } else if (still) toast.error("Bewegungen konnten nicht neu geladen werden.", { description: r.message });
      else setListe({ art: "fehler", meldung: r.message });
    },
    [firma, geldort, art, von, bis, person, datumOk, zeitraumFehler],
  );

  useEffect(() => {
    void laden(false);
  }, [laden]);

  // Nach einer Buchung auf der Seite still nachladen (der erste Lauf kommt aus dem Effekt oben).
  const letzterStand = useRef(stand);
  useEffect(() => {
    if (stand === letzterStand.current) return;
    letzterStand.current = stand;
    void laden(true);
  }, [stand, laden]);

  const zeilen = useMemo(() => (liste.art === "fertig" ? gruppiereSammel(liste.bewegungen) : []), [liste]);
  const s = useMemo(() => summen(zeilen, geldort), [zeilen, geldort]);
  const ortNamen = useMemo(() => orte.map((o) => ({ id: o.id, name: o.name })), [orte]);
  const filterOrte = useMemo(
    () => [...orte].filter((o) => !firma || o.operatingCompanyId === firma || o.id === geldort).sort((a, b) => Number(b.aktiv) - Number(a.aktiv) || a.name.localeCompare(b.name, "de")),
    [orte, firma, geldort],
  );
  const gefiltert = !!(geldort || art || person || bis || von !== startVon);

  function zuruecksetzen() {
    onGeldort(null);
    setArt("");
    setPerson("");
    setVon(startVon);
    setBis("");
  }

  async function zuordnungLaden(b: Bewegung) {
    setAuf((a) => ({ ...a, [b.id]: { art: "laden" } }));
    const r = await gruppeLaden(b.id);
    // Inzwischen zugeklappt oder neu geladen: nichts setzen.
    setAuf((a) => (a[b.id] ? { ...a, [b.id]: r.ok ? { art: "fertig", gruppe: r.data } : { art: "fehler", meldung: r.message } } : a));
  }

  async function ausgabeDetailsLaden(b: Bewegung) {
    setAusgabeAuf((a) => ({ ...a, [b.id]: { art: "laden" } }));
    const r = await ausgabeLaden(b.id);
    setAusgabeAuf((a) => (a[b.id] ? { ...a, [b.id]: r.ok ? { art: "fertig", ausgabe: r.data } : { art: "fehler", meldung: r.message } } : a));
  }

  function aufklappen(b: Bewegung) {
    if (b.art === "ausgabe") {
      if (ausgabeAuf[b.id]) setAusgabeAuf(({ [b.id]: _weg, ...rest }) => rest);
      else void ausgabeDetailsLaden(b);
      return;
    }
    if (auf[b.id]) {
      setAuf(({ [b.id]: _weg, ...rest }) => rest);
      return;
    }
    // Umbuchung: nichts zu laden, nur „Stornieren“ zeigen.
    if (!istAufklappbar(b)) {
      setAuf((a) => ({ ...a, [b.id]: { art: "fertig", gruppe: { sammelId: null, empfaenger: null, teile: [] } } }));
      return;
    }
    void zuordnungLaden(b);
  }

  const hatPersonen = personen.length > 0;

  return (
    <GlassPanel variant="panel" className="gs-panel" aria-busy={liste.art === "laden" || undefined}>
      <div className="gs-filter" role="group" aria-label="Filter">
        <label className="gs-filter-feld">
          Geldort
          <select className="lg-input" value={geldort ?? ""} onChange={(e) => onGeldort(e.target.value || null)}>
            <option value="">Alle Geldorte</option>
            {filterOrte.map((o) => (
              <option key={o.id} value={o.id}>
                {o.aktiv ? o.name : `${o.name} (stillgelegt)`}
              </option>
            ))}
          </select>
        </label>
        <label className="gs-filter-feld" data-schmal="">
          Art
          <select className="lg-input" value={art} onChange={(e) => setArt(e.target.value)}>
            <option value="">Alle Arten</option>
            {ART_FILTER.map((a) => (
              <option key={a.wert} value={a.wert}>
                {a.text}
              </option>
            ))}
          </select>
        </label>
        <label className="gs-filter-feld" data-schmal="">
          Von
          <input className="lg-input" type="date" value={von} max={bis || undefined} onChange={(e) => setVon(e.target.value)} />
        </label>
        <label className="gs-filter-feld" data-schmal="">
          Bis
          <input className="lg-input" type="date" value={bis} min={von || undefined} onChange={(e) => setBis(e.target.value)} />
        </label>
        {hatPersonen ? (
          <label className="gs-filter-feld">
            Person
            <select className="lg-input" value={person} onChange={(e) => setPerson(e.target.value)}>
              <option value="">Alle Personen</option>
              {personen.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.aktiv ? p.name : `${p.name} (nicht aktiv)`}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        {gefiltert ? (
          <GlassButton size="sm" variant="ghost" onClick={zuruecksetzen}>
            Zurücksetzen
          </GlassButton>
        ) : null}
        <span className="gs-aktionen gs-filter-aktionen">
          <GlassButton
            size="sm"
            variant="ghost"
            disabled={!datumOk || !!zeitraumFehler || exportLaeuft}
            aria-busy={exportLaeuft || undefined}
            onClick={() => void exportieren()}
          >
            {exportLaeuft ? "Wird erstellt …" : "Export"}
          </GlassButton>
          <GlassButton size="sm" variant="ghost" onClick={() => setImportOffen(true)}>
            Import
          </GlassButton>
        </span>
      </div>

      {zeitraumFehler ? (
        <p className="akte-dialog-fehler" role="alert">
          {zeitraumFehler}
        </p>
      ) : null}

      {liste.art === "laden" ? (
        <div className="gs-zeilen" aria-label="Bewegungen werden geladen">
          {Array.from({ length: 6 }, (_, i) => (
            <span key={i} className="lg-skeleton gs-skelett-zeile" />
          ))}
        </div>
      ) : null}

      {liste.art === "fehler" ? (
        <div className="gs-hinweis" role="alert">
          <p>Bewegungen konnten nicht geladen werden. {liste.meldung}</p>
          <GlassButton size="sm" onClick={() => void laden(false)}>
            Erneut versuchen
          </GlassButton>
        </div>
      ) : null}

      {liste.art === "fertig" ? (
        zeilen.length === 0 ? (
          <p className="gs-leer">
            {gefiltert
              ? "Keine Bewegungen für diesen Filter. Wähl einen längeren Zeitraum oder setz den Filter zurück."
              : "In den letzten 30 Tagen gab es keine Bewegung. Buch oben eine Ausgabe, Umbuchung oder Auszahlung."}
          </p>
        ) : (
          <>
            <p className="gs-summen" aria-live="polite">
              <span>
                {zeilen.length === 1 ? "1 Bewegung" : `${zeilen.length} Bewegungen`}
              </span>
              <span>
                rein <b>{euroText(s.reinCents)}</b>
              </span>
              <span>
                raus <b>{euroText(s.rausCents)}</b>
              </span>
            </p>
            <div className="gs-zeilen-kopf" aria-hidden="true">
              <span>Datum</span>
              <span>Art</span>
              <span>Text</span>
              <span>Geldort</span>
              <span>Betrag</span>
              <span />
            </div>
            <ul className="gs-zeilen" aria-label="Bewegungen">
              {zeilen.map((b) => {
                const ort = ortText(b, ortNamen);
                const ausgabeZustand = b.art === "ausgabe" ? ausgabeAuf[b.id] : undefined;
                const zustand = b.art === "ausgabe" ? ausgabeZustand : auf[b.id];
                const kannAuf = istAufklappbar(b) || istStornierbar(b) || ausgabeAufklappbar(b);
                const detailsId = `${id}-details-${b.id}`;
                return (
                  <li key={b.id} className="gs-zeile">
                    <span className="gs-zeile-tag">{tagKurz(b.datum)}</span>
                    <span className="gs-zeile-art">{ART_TEXT[b.art]}</span>
                    <span className="gs-zeile-text">
                      <span className="gs-zeile-haupt">
                        {bewegungText(b)}
                        {b.storniert ? <span className="gs-marke">storniert</span> : null}
                      </span>
                      {b.dealId || b.beleg || b.anteile ? (
                        <span className="gs-zeile-meta">
                          {b.dealId ? <Link href={`/app/leads/${b.dealId}`}>{b.dealName ?? "Auftrag"}</Link> : null}
                          {b.anteile ? `aufgeteilt auf ${b.anteile} Aufträge` : null}
                          {(b.dealId || b.anteile) && b.beleg ? " · " : null}
                          {b.beleg ? <span className="gs-belegnr">Belegnr. {b.beleg}</span> : null}
                        </span>
                      ) : null}
                    </span>
                    <span className="gs-zeile-ort" data-unbekannt={ort === "Geldort unbekannt" || undefined}>
                      {ort}
                    </span>
                    <span className="gs-zeile-betrag" data-richtung={richtung(b, geldort)}>
                      {betragText(b, geldort)}
                    </span>
                    {kannAuf ? (
                      <button
                        type="button"
                        className="gs-auf"
                        aria-expanded={!!zustand}
                        aria-controls={zustand ? detailsId : undefined}
                        aria-label={`${zustand ? "Zuklappen" : b.art === "umbuchung" ? "Mehr zur Umbuchung" : b.art === "ausgabe" ? "Mehr zur Ausgabe" : "Zuordnung zeigen"}: ${textOhneOrtHinweis(b.text)}, ${tagKurz(b.datum)}`}
                        onClick={() => aufklappen(b)}
                      >
                        <svg viewBox="0 0 16 16" aria-hidden="true">
                          <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                        </svg>
                      </button>
                    ) : (
                      <span className="gs-auf-platz" />
                    )}
                    {zustand ? (
                      <div className="gs-details" id={detailsId}>
                        {b.art === "umbuchung" ? (
                          <UmbuchungDetails b={b} onStornieren={() => setStorno(b)} />
                        ) : b.art === "ausgabe" && ausgabeZustand ? (
                          <AusgabeDetails
                            b={b}
                            zustand={ausgabeZustand}
                            onNochmal={() => void ausgabeDetailsLaden(b)}
                            onStornieren={() => setAusgabeStorno(b)}
                          />
                        ) : (
                          <AuszahlungDetails
                            zustand={zustand as Auf}
                            zeileStorniert={!!b.storniert}
                            onNochmal={() => void zuordnungLaden(b)}
                            onStornieren={setAuszahlungStorno}
                          />
                        )}
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </>
        )
      ) : null}

      {storno ? (
        <StornoFrage
          b={storno}
          ortText={ortText(storno, ortNamen)}
          portalZiel={portalZiel}
          onSchliessen={() => setStorno(null)}
          onFertig={() => {
            setStorno(null);
            onGeaendert();
            void laden(true);
          }}
        />
      ) : null}
      {importOffen ? (
        <ImportDialog
          portalZiel={portalZiel}
          onSchliessen={() => setImportOffen(false)}
          onFertig={() => {
            setImportOffen(false);
            onGeaendert();
            void laden(true);
          }}
        />
      ) : null}
      {ausgabeStorno ? (
        <AusgabeStornoFrage
          expenseId={ausgabeStorno.id}
          betragCents={ausgabeStorno.betragCents}
          datum={ausgabeStorno.datum}
          anteile={ausgabeStorno.anteile ?? 0}
          ortName={ausgabeStorno.vonGeldortId ? (ortNamen.find((o) => o.id === ausgabeStorno.vonGeldortId)?.name ?? null) : null}
          portalZiel={portalZiel}
          onSchliessen={() => setAusgabeStorno(null)}
          onFertig={() => {
            setAusgabeStorno(null);
            onGeaendert();
            void laden(true);
          }}
        />
      ) : null}
      {auszahlungStorno ? (
        <AuszahlungStornoFrage
          {...auszahlungStorno}
          portalZiel={portalZiel}
          onSchliessen={() => setAuszahlungStorno(null)}
          onFertig={() => {
            setAuszahlungStorno(null);
            onGeaendert();
            void laden(true);
          }}
        />
      ) : null}
    </GlassPanel>
  );
}

function AusgabeDetails({
  b,
  zustand,
  onNochmal,
  onStornieren,
}: {
  b: Bewegung;
  zustand: AusgabeAuf;
  onNochmal: () => void;
  onStornieren: () => void;
}) {
  if (zustand.art === "laden") return <span className="lg-skeleton gs-skelett-zeile" aria-label="Ausgabe wird geladen" />;
  if (zustand.art === "fehler") {
    return (
      <p role="alert">
        Ausgabe konnte nicht geladen werden. {zustand.meldung}{" "}
        <button type="button" className="gs-link-knopf" onClick={onNochmal}>
          Erneut versuchen
        </button>
      </p>
    );
  }
  const a = zustand.ausgabe;
  const stornierbar = ausgabeStornierbar({ ...b, storniert: b.storniert || a.storniert });
  return (
    <>
      {a.anteile.length > 0 ? (
        <div className="gs-teil">
          <div className="gs-teil-kopf">
            <span>Aufgeteilt auf {a.anteile.length} Aufträge</span>
            <span>{euroText(Math.abs(a.betragCents))}</span>
          </div>
          {a.anteile.map((t) => (
            <div key={t.dealId} className="gs-teil-zeile">
              <span>
                <Link href={`/app/leads/${t.dealId}`}>{t.dealName ?? "Auftrag"}</Link>
              </span>
              <span>{euroText(Math.abs(t.betragCents))}</span>
            </div>
          ))}
        </div>
      ) : (
        <p>{a.dealId ? "Gehört zu einem Auftrag." : "Gemeinkosten, ohne Auftrag."}</p>
      )}
      {a.storniert ? <p>Diese Ausgabe ist storniert.</p> : null}
      {b.privat ? <p>Privat ausgelegt. Korrigieren geht über das Konto der Person.</p> : null}
      {stornierbar ? (
        <div className="gs-details-zeile">
          <span>Falsch gebucht? Ein Storno nimmt die Ausgabe zurück{a.anteile.length > 0 ? ", auch an den Aufträgen" : ""}.</span>
          <GlassButton type="button" size="sm" variant="ghost" onClick={onStornieren}>
            Ausgabe stornieren
          </GlassButton>
        </div>
      ) : null}
    </>
  );
}

function UmbuchungDetails({ b, onStornieren }: { b: Bewegung; onStornieren: () => void }) {
  if (!istStornierbar(b)) {
    return <p>{b.storniert ? "Diese Umbuchung ist schon storniert." : "Diese Zeile ist ein Storno und lässt sich nicht stornieren."}</p>;
  }
  return (
    <div className="gs-details-zeile">
      <span>Falsch gebucht? Ein Storno bucht den Betrag zurück.</span>
      <GlassButton type="button" size="sm" variant="ghost" onClick={onStornieren}>
        Stornieren
      </GlassButton>
    </div>
  );
}

function AuszahlungDetails({
  zustand,
  zeileStorniert,
  onNochmal,
  onStornieren,
}: {
  zustand: Auf;
  /** Die Zeile der Liste ist schon storniert: dann nichts mehr anbieten. */
  zeileStorniert: boolean;
  onNochmal: () => void;
  onStornieren: (s: AuszahlungStorno) => void;
}) {
  if (zustand.art === "laden") return <span className="lg-skeleton gs-skelett-zeile" aria-label="Zuordnung wird geladen" />;
  if (zustand.art === "fehler") {
    return (
      <p role="alert">
        Zuordnung konnte nicht geladen werden. {zustand.meldung}{" "}
        <button type="button" className="gs-link-knopf" onClick={onNochmal}>
          Erneut versuchen
        </button>
      </p>
    );
  }
  const g = zustand.gruppe;
  // Noch nicht stornierte Teile einer Sammelauszahlung: nur mit mehreren gibt es „Ganze Sammelauszahlung“.
  const aktiv = g.teile.filter((t) => teilStornierbar(t, zeileStorniert));
  const sammel = g.sammelId && aktiv.length > 1 ? { anzahl: aktiv.length, summeCents: aktiv.reduce((s, t) => s + t.betragCents, 0) } : null;
  const stornieren = (t: AuszahlungTeil) => {
    // Mit „Ganze Sammelauszahlung“ zählen alle offenen Teile; sind sie gemischt, bleibt der Text neutral.
    const eigene = teilZuordnung(t);
    const zuordnung = sammel && !aktiv.every((x) => teilZuordnung(x) === eigene) ? null : eigene;
    onStornieren({ ledgerId: t.ledgerId, name: t.employeeName ?? "Mitarbeiter", betragCents: t.betragCents, sammel, zuordnung });
  };
  return (
    <>
      {g.empfaenger ? <p>Entgegengenommen von {g.empfaenger.name ?? "einem Mitarbeiter"}.</p> : null}
      {zeileStorniert && g.teile.length <= 1 && !g.teile[0]?.storniert ? <p>Diese Auszahlung ist storniert.</p> : null}
      {g.teile.map((t) => (
        <div key={t.ledgerId} className="gs-teil">
          <div className="gs-teil-kopf">
            <span>
              {t.employeeName ?? "Mitarbeiter"}
              {t.storniert ? <span className="gs-marke">storniert</span> : null}
            </span>
            <span>{euroText(t.betragCents)}</span>
          </div>
          {t.zuordnungen.map((z) => (
            <div key={z.forderungId} className="gs-teil-zeile">
              <span>
                {z.text}
                {z.dealId ? (
                  <>
                    {" · "}
                    <Link href={`/app/leads/${z.dealId}`}>Auftrag</Link>
                  </>
                ) : null}
              </span>
              <span>{euroText(z.betragCents)}</span>
            </div>
          ))}
          {t.vorschussCents > 0 && !t.altbuchung ? (
            <div className="gs-teil-zeile" data-vorschuss="">
              <span>Vorschuss, wird mit dem nächsten Lohn verrechnet</span>
              <span>{euroText(t.vorschussCents)}</span>
            </div>
          ) : null}
          {t.altbuchung ? (
            <div className="gs-teil-zeile">
              <span>Altbuchung, keine Zuordnung</span>
              <span />
            </div>
          ) : t.betragCents < 0 ? (
            <div className="gs-teil-zeile">
              <span>Gegenbuchung</span>
              <span />
            </div>
          ) : null}
          {teilStornierbar(t, zeileStorniert) ? (
            <div className="gs-details-zeile">
              <span>Falsch ausgezahlt? Ein Storno nimmt die Auszahlung zurück.</span>
              <GlassButton type="button" size="sm" variant="ghost" aria-label={`Auszahlung stornieren: ${t.employeeName ?? "Mitarbeiter"}`} onClick={() => stornieren(t)}>
                Auszahlung stornieren
              </GlassButton>
            </div>
          ) : null}
        </div>
      ))}
    </>
  );
}

/** Rückfrage vor dem Storno einer Umbuchung; Fehler bleiben im Dialog. */
function StornoFrage({
  b,
  ortText: ort,
  portalZiel,
  onSchliessen,
  onFertig,
}: {
  b: Bewegung;
  ortText: string;
  portalZiel: HTMLElement | undefined;
  onSchliessen: () => void;
  onFertig: () => void;
}) {
  const [laeuft, setLaeuft] = useState(false);
  const [fehler, setFehler] = useState<string | null>(null);
  // Gegen Doppelklick: der Zustand kommt erst mit dem nächsten Rendern an.
  const sperre = useRef(false);

  async function bestaetigen() {
    if (sperre.current) return;
    sperre.current = true;
    setLaeuft(true);
    setFehler(null);
    const r = await umbuchungStornieren(b.id);
    sperre.current = false;
    setLaeuft(false);
    if (!r.ok) return setFehler(r.message);
    toast.success("Umbuchung storniert.");
    onFertig();
  }

  return (
    <GlassDialog open onOpenChange={(o) => !o && !laeuft && onSchliessen()}>
      <GlassDialogContent container={portalZiel} closeLabel="Schließen" className="gs-dialog">
        <GlassDialogTitle className="akte-dialog-titel">Umbuchung stornieren?</GlassDialogTitle>
        <GlassDialogDescription className="akte-dialog-text">
          {umbuchungStornoText(b.betragCents, ort, b.datum)}
        </GlassDialogDescription>
        {fehler ? (
          <p className="akte-dialog-fehler" role="alert">
            {fehler}
          </p>
        ) : null}
        <div className="akte-dialog-knoepfe">
          <GlassButton type="button" variant="ghost" onClick={onSchliessen} disabled={laeuft}>
            Abbrechen
          </GlassButton>
          <GlassButton type="button" onClick={() => void bestaetigen()} disabled={laeuft} aria-busy={laeuft || undefined}>
            {laeuft ? "Wird storniert …" : "Stornieren"}
          </GlassButton>
        </div>
      </GlassDialogContent>
    </GlassDialog>
  );
}

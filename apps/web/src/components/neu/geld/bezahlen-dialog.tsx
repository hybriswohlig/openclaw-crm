"use client";

import "@/styles/neu-akte-dock.css";
import "@/styles/neu-geld.css";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { GlassButton } from "@/components/glassyui/glass-button";
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/glassyui/glass-dialog";
import { GlassSegmentedControl, GlassSegmentedControlItem } from "@/components/glassyui/glass-segmented-control";
import { euroText, tagKurz } from "@/lib/anzeige";
import { berlinDateString } from "@/lib/berlin-date";
import { NICHT_EINGERICHTET_TEXT } from "@/lib/geldorte";
import { centsToEuroInputValue, eurosToCents } from "@/lib/work-ui";
import { einzelnBezahlen, sammelBezahlen, useGeldStamm, vorschlagLaden, type GeldStamm, type Vorschlag } from "./geld-api";
import { FirmaAuswahl, OrtAuswahl, PersonAuswahl, StammHinweis } from "./geld-felder";
import {
  bearbeitungNachVorschlag,
  BEZAHLEN_GRUND,
  eingabenAusVorschlag,
  einzelnEntscheid,
  NEU_GELADEN_TEXT,
  offeneGeaendert,
  OHNE_BEARBEITUNG,
  ortVorauswahl,
  sammelSumme,
  teileAusEingabe,
  VORRANG_BEZAHLT_TEXT,
  vorrangOffen,
  vorrangVerteilung,
  vorschussHinweis,
  zuordnungAusEingabe,
  type Bearbeitung,
} from "./geld-logik";

type Modus = "einzeln" | "sammel";
/** Wofür der Vorschlag geladen wurde; passt er nicht mehr zum Formular, ist er veraltet. */
type VorschlagFuer = { personId: string; firmaId: string; betragCents: number | null };
type VorschlagZustand =
  | { art: "aus" }
  | { art: "laden" }
  | { art: "fehler"; meldung: string; fuer: VorschlagFuer }
  | ({ art: "fertig"; fuer: VorschlagFuer } & Vorschlag);
/**
 * Nach einer abgelehnten Auszahlung (400/409): `wartet` bis der Vorschlag neu
 * geladen ist (so lange kein Auszahlen), `vorher` sind die offenen Beträge, auf
 * denen die abgelehnte Auszahlung beruhte (null ohne fertigen Vorschlag).
 * `neu`: die neu geladenen offenen Beträge sind anders, die Liste trägt „neu geladen“.
 */
type NachAblehnung = { art: "wartet"; vorher: { id: string; offenCents: number }[] | null } | { art: "neu" };

const TEILE_MAX = 50;
/** Geldort-Vorauswahl beim Bezahlen: Barkasse, dann Bank. */
const ORT_ARTEN = ["bar", "bank"] as const;

/**
 * Mitarbeiter bezahlen (P1a, Task 10; auch von der Seite Mitarbeiter, Task 11).
 * „Eine Person“: Person, Firma, Betrag, Datum, Geldort; lädt die offenen
 * Forderungen samt Vorschlag (älteste zuerst) und zeigt die Zuordnung mit
 * änderbaren Beträgen, darunter „davon Vorschuss“. „Einer erhält für
 * mehrere“: Empfänger, Firma, Geldort, Datum und Zeilen Person plus Betrag
 * mit Summe; jede Person bekommt ihre eigene, automatisch verteilte
 * Auszahlung. „Eine Person“ bucht nur mit fertigem Vorschlag für genau diese
 * Person, Firma und diesen Betrag (`einzelnEntscheid`) und schickt die
 * angezeigte Verteilung ausdrücklich mit; scheitert das Laden, nur nach
 * ausdrücklichem Häkchen „Ohne Zuordnung als Vorschuss buchen“ (zurückgesetzt
 * bei neuem Betrag und nach jedem geladenen Vorschlag). Lehnt der Server ab
 * (400/409), bleibt der Dialog offen, zeigt den Text und lädt den Vorschlag
 * einmal neu. Schreibt über `POST /api/v1/geld/auszahlung`. `stamm` fehlt,
 * wenn der Dialog von woanders kommt: dann lädt er Firmen, Geldorte und
 * Personen selbst. Vor dem Start von Lohn und Geld (`stamm.eingerichtet`
 * falsch, kein Geldort außer Art person) zeigt er statt des Formulars den
 * Text, mit dem der Server ablehnen würde.
 *
 * Aus der Akte kommen zusätzlich `betragCents` (Betrag vorbelegt) und
 * `forderungIds` (Lohn und Spritgeld dieses Auftrags): solange Person und
 * Firma die vorgegebenen sind, geht der Vorschlag zuerst auf diese
 * Forderungen und nur der Rest älteste zuerst (`vorrangVerteilung`). Er gilt
 * als angezeigter Vorschlag, geht also ausdrücklich mit und bleibt änderbar.
 * Ist keine davon mehr offen, gilt der normale Vorschlag mit Hinweis.
 */
export function BezahlenDialog({
  person,
  firma,
  stamm,
  portalZiel,
  betragCents,
  forderungIds,
  onFertig,
  onSchliessen,
}: {
  person?: string;
  firma?: string;
  stamm?: GeldStamm;
  portalZiel?: HTMLElement;
  /** Betrag vorbelegen (Cent), etwa der offene Rest der Person an einem Auftrag. */
  betragCents?: number;
  /** Diese Forderungen zuerst bedienen, in dieser Reihenfolge (Akte: Lohn und Spritgeld des Auftrags). */
  forderungIds?: string[];
  onFertig: () => void;
  onSchliessen: () => void;
}) {
  const zustand = useGeldStamm(stamm);
  const [beschaeftigt, setBeschaeftigt] = useState(false);
  return (
    <GlassDialog open onOpenChange={(o) => !o && !beschaeftigt && onSchliessen()}>
      <GlassDialogContent container={portalZiel} closeLabel="Schließen" className="gs-dialog gs-dialog-breit">
        <GlassDialogTitle className="akte-dialog-titel">Mitarbeiter bezahlen</GlassDialogTitle>
        {zustand.art === "fertig" && !zustand.stamm.eingerichtet ? (
          <>
            <GlassDialogDescription className="akte-dialog-text">Lohn, Spritgeld und Auslagen auszahlen.</GlassDialogDescription>
            <p className="akte-dialog-fehler" role="alert">
              {NICHT_EINGERICHTET_TEXT}
            </p>
          </>
        ) : zustand.art === "fertig" ? (
          <Formular
            stamm={zustand.stamm}
            person={person}
            firma={firma}
            betragVorgabe={betragCents}
            vorrangIds={forderungIds}
            beschaeftigt={beschaeftigt}
            setBeschaeftigt={setBeschaeftigt}
            onFertig={onFertig}
            onSchliessen={onSchliessen}
          />
        ) : (
          <>
            <GlassDialogDescription className="akte-dialog-text">Lohn, Spritgeld und Auslagen auszahlen.</GlassDialogDescription>
            <StammHinweis zustand={zustand} />
          </>
        )}
      </GlassDialogContent>
    </GlassDialog>
  );
}

function Formular({
  stamm,
  person,
  firma,
  betragVorgabe,
  vorrangIds,
  beschaeftigt,
  setBeschaeftigt,
  onFertig,
  onSchliessen,
}: {
  stamm: GeldStamm;
  person?: string;
  firma?: string;
  betragVorgabe?: number;
  vorrangIds?: string[];
  beschaeftigt: boolean;
  setBeschaeftigt: (b: boolean) => void;
  onFertig: () => void;
  onSchliessen: () => void;
}) {
  const id = useId();
  const [modus, setModus] = useState<Modus>("einzeln");
  const [datum, setDatum] = useState(() => berlinDateString());
  const [firmaId, setFirmaId] = useState(() => firma ?? (stamm.firmen.length === 1 ? stamm.firmen[0].id : ""));
  const [geldortId, setGeldortId] = useState("");
  const [ortBearbeitet, setOrtBearbeitet] = useState(false);
  const [notiz, setNotiz] = useState("");
  const [fehler, setFehler] = useState<string | null>(null);

  // Eine Person
  const [personId, setPersonId] = useState(person ?? "");
  const [betrag, setBetrag] = useState(() =>
    betragVorgabe !== undefined && Number.isInteger(betragVorgabe) && betragVorgabe > 0 ? centsToEuroInputValue(betragVorgabe) : "",
  );
  /** Aus der Akte: die Forderungen des Auftrags sind nicht mehr offen, es gilt der normale Vorschlag. */
  const [vorrangBezahlt, setVorrangBezahlt] = useState(false);
  const [vorschlag, setVorschlag] = useState<VorschlagZustand>({ art: "aus" });
  const [bearbeitung, setBearbeitung] = useState<Bearbeitung>(OHNE_BEARBEITUNG);
  const [ohneZuordnung, setOhneZuordnung] = useState(false);
  const [neuVersuch, setNeuVersuch] = useState(0);
  const [nachAblehnung, setNachAblehnung] = useState<NachAblehnung | null>(null);
  const eingaben = bearbeitung.werte;
  const bearbeitet = bearbeitung.bearbeitet;

  // Mehrere
  const [empfaengerId, setEmpfaengerId] = useState(person ?? "");
  const naechsterKey = useRef(2);
  const [zeilen, setZeilen] = useState(() => [
    { key: 0, personId: person ?? "", betrag: "" },
    { key: 1, personId: "", betrag: "" },
  ]);

  const firmaName = stamm.firmen.find((f) => f.id === firmaId)?.name ?? "der Firma";
  const betragCents = useMemo(() => {
    const c = eurosToCents(betrag);
    return c !== null && c > 0 ? c : null;
  }, [betrag]);

  // Geldort folgt der Firma, bis er von Hand gewählt wurde.
  useEffect(() => {
    if (!ortBearbeitet) setGeldortId(ortVorauswahl(stamm.orte, firmaId || null, ORT_ARTEN));
  }, [stamm.orte, firmaId, ortBearbeitet]);

  // Offene Forderungen und Vorschlag laden (verzögert, damit nicht jede Ziffer fragt).
  // Ein fertiger Vorschlag bleibt sichtbar, bis der neue da ist; auszahlen geht
  // erst wieder, wenn er zu Person, Firma und Betrag passt.
  useEffect(() => {
    if (modus !== "einzeln" || !personId || !firmaId) {
      setVorschlag({ art: "aus" });
      return;
    }
    setVorschlag((v) => (v.art === "fertig" ? v : { art: "laden" }));
    const fuer: VorschlagFuer = { personId, firmaId, betragCents };
    const abbruch = new AbortController();
    const t = window.setTimeout(async () => {
      const r = await vorschlagLaden(personId, firmaId, betragCents, abbruch.signal);
      if (abbruch.signal.aborted) return;
      if (r.ok) {
        // Aus der Akte: zuerst die Forderungen dieses Auftrags, nur der Rest älteste zuerst.
        const ids = vorrangIds ?? [];
        const vorrangGilt = ids.length > 0 && personId === person && firmaId === firma;
        const offen = vorrangGilt && vorrangOffen(r.data.forderungen, ids);
        const vorrang = offen && betragCents !== null ? vorrangVerteilung(betragCents, r.data.forderungen, ids) : null;
        const daten = vorrang ? { ...r.data, verteilung: vorrang } : r.data;
        setVorrangBezahlt(vorrangGilt && !offen);
        setVorschlag({ art: "fertig", fuer, ...daten });
        // Das Häkchen gilt nur für einen gescheiterten Ladeversuch.
        setOhneZuordnung(false);
        setNachAblehnung((n) =>
          n?.art === "wartet" ? (n.vorher && offeneGeaendert(n.vorher, r.data.forderungen) ? { art: "neu" } : null) : n,
        );
        // Nur der Betrag kann sich seit der letzten Bearbeitung geändert haben
        // (Person, Firma und Modus setzen sie zurück): passende Eingaben bleiben.
        setBearbeitung((alt) => bearbeitungNachVorschlag(alt, betragCents, daten));
      } else {
        setVorschlag({ art: "fehler", meldung: r.message, fuer });
        setNachAblehnung((n) => (n?.art === "wartet" ? null : n));
      }
    }, 300);
    return () => {
      window.clearTimeout(t);
      abbruch.abort();
    };
    // `person`, `firma` und `vorrangIds` sind Vorgaben beim Öffnen und ändern sich im offenen Dialog nicht.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modus, personId, firmaId, betragCents, neuVersuch]);

  const forderungen = vorschlag.art === "fertig" ? vorschlag.forderungen : [];
  // Der Vorrang der Akte gilt gerade (Person und Firma wie vorgegeben, eine Forderung davon offen).
  const mitVorrang =
    modus === "einzeln" && !!vorrangIds?.length && personId === person && firmaId === firma && vorrangOffen(forderungen, vorrangIds);
  const offenSumme = forderungen.reduce((s, f) => s + f.offenCents, 0);
  const zuordnung =
    betragCents !== null
      ? zuordnungAusEingabe(
          betragCents,
          forderungen.map((f) => ({ forderungId: f.id, offenCents: f.offenCents, eingabe: eingaben[f.id] ?? "" })),
        )
      : null;
  const summeMehrere = sammelSumme(zeilen.map((z) => z.betrag));
  const knopfBetrag = modus === "einzeln" ? (betragCents ?? 0) : summeMehrere;

  const aktuell =
    (vorschlag.art === "fertig" || vorschlag.art === "fehler") &&
    vorschlag.fuer.personId === personId &&
    vorschlag.fuer.firmaId === firmaId &&
    vorschlag.fuer.betragCents === betragCents &&
    // Nach einer Ablehnung erst wieder, wenn der neue Vorschlag da ist.
    nachAblehnung?.art !== "wartet";
  const entscheid = einzelnEntscheid({
    stand: vorschlag.art,
    aktuell,
    betragCents,
    forderungen: forderungen.map((f) => ({ id: f.id, offenCents: f.offenCents })),
    bearbeitung,
    ohneZuordnung,
    verteilung: vorschlag.art === "fertig" ? (vorschlag.verteilung?.zuordnungen ?? null) : null,
  });
  const gesperrt = modus === "einzeln" && !entscheid.darf;
  // Im Stand „fehler“ sagt die Meldung über dem Häkchen schon, was fehlt.
  const grundZeigen = gesperrt && !entscheid.darf && !(vorschlag.art === "fehler" && entscheid.grund === BEZAHLEN_GRUND.fehler);

  /** Neue Person, Firma oder neuer Modus: eigene Eingaben und Häkchen gelten nicht mehr. */
  function neuePersonOderFirma() {
    setBearbeitung(OHNE_BEARBEITUNG);
    setVorrangBezahlt(false);
    setOhneZuordnung(false);
    setNachAblehnung(null);
    setVorschlag({ art: "aus" });
  }

  /** Neuer Betrag: das Häkchen „Ohne Zuordnung“ galt dem alten. */
  function betragSetzen(wert: string) {
    setBetrag(wert);
    setOhneZuordnung(false);
  }

  function eingabeAendern(forderungId: string, wert: string) {
    setBearbeitung((b) => ({ werte: { ...b.werte, [forderungId]: wert }, bearbeitet: true }));
  }

  function vorschlagUebernehmen() {
    if (vorschlag.art === "fertig") setBearbeitung({ werte: eingabenAusVorschlag(vorschlag), bearbeitet: false });
  }

  // Gegen Doppelklick: der Zustand kommt erst mit dem nächsten Rendern an.
  const laeuft = useRef(false);

  async function speichern(e: React.FormEvent) {
    e.preventDefault();
    if (laeuft.current) return;
    if (!firmaId) return setFehler("Bitte wähle eine Firma.");
    if (!geldortId) return setFehler("Bitte wähle, woher das Geld kommt.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(datum)) return setFehler("Bitte ein Datum wählen.");
    const notizText = notiz.trim() || null;

    if (modus === "einzeln") {
      if (!personId) return setFehler("Bitte wähle eine Person.");
      if (betragCents === null) return setFehler("Bitte einen Betrag größer 0 eingeben, etwa 250,00.");
      if (!entscheid.darf) return setFehler(entscheid.grund);
      setFehler(null);
      laeuft.current = true;
      setBeschaeftigt(true);
      const r = await einzelnBezahlen({
        employeeId: personId,
        firmaId,
        betragCents,
        datum,
        geldortId,
        notiz: notizText,
        // Die angezeigte (oder von Hand geänderte) Verteilung. null nur ohne offene
        // Forderungen (alles Vorschuss). Leer ausdrücklich (alles auf 0 oder Häkchen).
        ...(entscheid.zuordnungen ? { zuordnungen: entscheid.zuordnungen } : {}),
      });
      laeuft.current = false;
      setBeschaeftigt(false);
      if (!r.ok) {
        setFehler(r.message);
        if (r.status === 400 || r.status === 409) {
          // Die offenen Beträge können sich geändert haben: einmal neu laden, bis dahin nicht auszahlen.
          setNachAblehnung({
            art: "wartet",
            vorher: vorschlag.art === "fertig" ? forderungen.map((f) => ({ id: f.id, offenCents: f.offenCents })) : null,
          });
          setNeuVersuch((n) => n + 1);
        }
        return;
      }
      toast.success(
        r.data.vorschussCents > 0 ? `Auszahlung gebucht, ${euroText(r.data.vorschussCents)} stehen als Vorschuss.` : "Auszahlung gebucht.",
      );
      onFertig();
      return;
    }

    if (!empfaengerId) return setFehler("Bitte wähle, wer das Geld entgegennimmt.");
    const t = teileAusEingabe(zeilen);
    if (!t.ok) return setFehler(t.fehler);
    setFehler(null);
    laeuft.current = true;
    setBeschaeftigt(true);
    const r = await sammelBezahlen({ empfaengerEmployeeId: empfaengerId, firmaId, datum, geldortId, notiz: notizText, teile: t.teile });
    laeuft.current = false;
    setBeschaeftigt(false);
    if (!r.ok) return setFehler(r.message);
    toast.success(t.teile.length === 1 ? "Auszahlung gebucht." : `Sammelauszahlung für ${t.teile.length} Personen gebucht.`);
    onFertig();
  }

  const kopfFelder = (
    <>
      <div className="akte-dialog-zeile">
        <label className="akte-dialog-feld">
          Firma
          <FirmaAuswahl
            firmen={stamm.firmen}
            wert={firmaId}
            onWert={(v) => {
              setFirmaId(v);
              neuePersonOderFirma();
            }}
            disabled={beschaeftigt}
          />
        </label>
        <label className="akte-dialog-feld">
          Datum
          <input className="lg-input" type="date" value={datum} onChange={(e) => setDatum(e.target.value)} disabled={beschaeftigt} required />
        </label>
      </div>
      <label className="akte-dialog-feld">
        Woher kommt das Geld?
        <OrtAuswahl
          orte={stamm.orte}
          firmen={stamm.firmen}
          wert={geldortId}
          onWert={(v) => {
            setOrtBearbeitet(true);
            setGeldortId(v);
          }}
          leer="Bitte wählen"
          disabled={beschaeftigt}
        />
      </label>
    </>
  );

  return (
    <>
      <GlassDialogDescription className="akte-dialog-text">
        {modus !== "einzeln"
          ? "Einer nimmt das Geld für mehrere entgegen. Jede Person bekommt ihre eigene Auszahlung."
          : mitVorrang
            ? "Die Auszahlung geht zuerst auf Lohn und Spritgeld dieses Auftrags, der Rest auf andere offene Beträge, älteste zuerst."
            : "Die Auszahlung wird auf offene Löhne, Spritgeld und Auslagen verteilt, älteste zuerst."}
      </GlassDialogDescription>

      <div className="gs-modus">
        <GlassSegmentedControl
          value={modus}
          onValueChange={(v) => {
            setModus(v as Modus);
            neuePersonOderFirma();
            setFehler(null);
          }}
          disabled={beschaeftigt}
          aria-label="Wer bekommt das Geld"
        >
          <GlassSegmentedControlItem value="einzeln">Eine Person</GlassSegmentedControlItem>
          <GlassSegmentedControlItem value="sammel">Einer erhält für mehrere</GlassSegmentedControlItem>
        </GlassSegmentedControl>
      </div>

      <form onSubmit={(e) => void speichern(e)} noValidate>
        {modus === "einzeln" ? (
          <>
            <div className="akte-dialog-zeile">
              <label className="akte-dialog-feld">
                Person
                <PersonAuswahl
                  personen={stamm.personen}
                  wert={personId}
                  onWert={(v) => {
                    setPersonId(v);
                    neuePersonOderFirma();
                  }}
                  disabled={beschaeftigt}
                />
              </label>
              <label className="akte-dialog-feld">
                Betrag in Euro
                <input
                  className="lg-input"
                  type="text"
                  inputMode="decimal"
                  value={betrag}
                  onChange={(e) => betragSetzen(e.target.value)}
                  placeholder="0,00"
                  autoComplete="off"
                  disabled={beschaeftigt}
                />
              </label>
            </div>
            {kopfFelder}

            {vorschlag.art === "laden" ? (
              <div aria-busy="true" aria-label="Offene Beträge werden geladen">
                <span className="lg-skeleton gs-skelett-dialog" />
                <span className="lg-skeleton gs-skelett-dialog" />
              </div>
            ) : null}
            {vorschlag.art === "fehler" ? (
              <>
                <div className="gs-summe-zeile">
                  <p className="akte-dialog-fehler" role="alert" id={`${id}-ladefehler`}>
                    Offene Beträge konnten nicht geladen werden. {vorschlag.meldung}
                  </p>
                  <GlassButton type="button" size="sm" variant="ghost" onClick={() => setNeuVersuch((n) => n + 1)} disabled={beschaeftigt}>
                    Erneut versuchen
                  </GlassButton>
                </div>
                <label className="akte-dialog-schalter">
                  <input type="checkbox" checked={ohneZuordnung} onChange={(e) => setOhneZuordnung(e.target.checked)} disabled={beschaeftigt} />
                  Ohne Zuordnung als Vorschuss buchen
                </label>
                {ohneZuordnung && betragCents !== null ? (
                  <p className="gs-vorschuss" role="status">
                    {vorschussHinweis(betragCents)}
                  </p>
                ) : null}
              </>
            ) : null}
            {vorschlag.art === "fertig" && vorrangBezahlt ? (
              <p className="akte-dialog-info" role="status">
                {VORRANG_BEZAHLT_TEXT}
              </p>
            ) : null}
            {vorschlag.art === "fertig" && nachAblehnung?.art === "neu" ? (
              <p className="akte-dialog-info" role="status">
                {NEU_GELADEN_TEXT}
              </p>
            ) : null}
            {vorschlag.art === "fertig" ? (
              forderungen.length === 0 ? (
                <p className="akte-dialog-info">
                  Bei {firmaName} ist für diese Person nichts offen. Der ganze Betrag wird ein Vorschuss und mit dem nächsten Lohn verrechnet.
                </p>
              ) : (
                <section aria-labelledby={`${id}-offen`}>
                  <h3 className="gs-liste-titel" id={`${id}-offen`}>
                    Offen bei {firmaName}
                    {nachAblehnung?.art === "neu" ? ", neu geladen" : null}
                    <span>{euroText(offenSumme)}</span>
                  </h3>
                  <ul className="gs-forderungen">
                    {forderungen.map((f) => (
                      <li key={f.id} className="gs-forderung">
                        <label className="gs-forderung-text" htmlFor={`${id}-f-${f.id}`}>
                          {f.text}
                          <span>
                            {tagKurz(f.datum)} · offen {euroText(f.offenCents)}
                          </span>
                        </label>
                        <input
                          id={`${id}-f-${f.id}`}
                          className="lg-input"
                          type="text"
                          inputMode="decimal"
                          placeholder="0,00"
                          autoComplete="off"
                          value={eingaben[f.id] ?? ""}
                          onChange={(e) => eingabeAendern(f.id, e.target.value)}
                          disabled={beschaeftigt}
                        />
                      </li>
                    ))}
                  </ul>
                  <div className="gs-summe-zeile">
                    <span>
                      {zuordnung?.ok ? (
                        <>
                          davon Vorschuss: <b>{euroText(zuordnung.vorschussCents)}</b>
                        </>
                      ) : betragCents === null ? (
                        "Trag oben den Betrag ein, dann verteilt sich die Auszahlung."
                      ) : null}
                    </span>
                    <span className="gs-aktionen">
                      {betragCents === null && offenSumme > 0 ? (
                        <GlassButton type="button" size="sm" variant="ghost" onClick={() => betragSetzen(centsToEuroInputValue(offenSumme))} disabled={beschaeftigt}>
                          Alles Offene bezahlen
                        </GlassButton>
                      ) : null}
                      {bearbeitet ? (
                        <GlassButton type="button" size="sm" variant="ghost" onClick={vorschlagUebernehmen} disabled={beschaeftigt}>
                          Vorschlag übernehmen
                        </GlassButton>
                      ) : null}
                    </span>
                  </div>
                  {bearbeitet && zuordnung && !zuordnung.ok ? (
                    <p className="akte-dialog-fehler" role="alert">
                      {zuordnung.fehler}
                    </p>
                  ) : null}
                  {zuordnung?.ok && zuordnung.vorschussCents > 0 ? (
                    <p className="gs-vorschuss" role="status">
                      {vorschussHinweis(zuordnung.vorschussCents)}
                    </p>
                  ) : null}
                </section>
              )
            ) : null}
          </>
        ) : (
          <>
            <label className="akte-dialog-feld">
              Wer nimmt das Geld entgegen?
              <PersonAuswahl personen={stamm.personen} wert={empfaengerId} onWert={setEmpfaengerId} disabled={beschaeftigt} />
            </label>
            {kopfFelder}
            <h3 className="gs-liste-titel" id={`${id}-fuer`}>
              Für wen
              <span>zusammen {euroText(summeMehrere)}</span>
            </h3>
            <ul className="gs-teile gs-eng" aria-labelledby={`${id}-fuer`}>
              {zeilen.map((z, i) => (
                <li key={z.key} className="gs-teil-eingabe">
                  <PersonAuswahl
                    personen={stamm.personen}
                    wert={z.personId}
                    onWert={(v) => setZeilen((alle) => alle.map((x) => (x.key === z.key ? { ...x, personId: v } : x)))}
                    ohne={zeilen.filter((x) => x.key !== z.key).map((x) => x.personId)}
                    ariaLabel={`Person ${i + 1}`}
                    disabled={beschaeftigt}
                  />
                  <input
                    className="lg-input"
                    type="text"
                    inputMode="decimal"
                    placeholder="0,00"
                    autoComplete="off"
                    aria-label={`Betrag ${i + 1} in Euro`}
                    value={z.betrag}
                    onChange={(e) => setZeilen((alle) => alle.map((x) => (x.key === z.key ? { ...x, betrag: e.target.value } : x)))}
                    disabled={beschaeftigt}
                  />
                  <button
                    type="button"
                    className="gs-weg"
                    aria-label={`Zeile ${i + 1} entfernen`}
                    disabled={beschaeftigt || zeilen.length < 2}
                    onClick={() => setZeilen((alle) => alle.filter((x) => x.key !== z.key))}
                  >
                    <svg viewBox="0 0 16 16" aria-hidden="true">
                      <path d="M4 4l8 8m0-8l-8 8" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                    </svg>
                  </button>
                </li>
              ))}
            </ul>
            <div className="gs-summe-zeile">
              <span>Verteilt wird je Person auf ihre offenen Beträge, der Rest wird Vorschuss.</span>
              <GlassButton
                type="button"
                size="sm"
                variant="ghost"
                disabled={beschaeftigt || zeilen.length >= TEILE_MAX}
                onClick={() => setZeilen((alle) => [...alle, { key: naechsterKey.current++, personId: "", betrag: "" }])}
              >
                Person hinzufügen
              </GlassButton>
            </div>
          </>
        )}

        <label className="akte-dialog-feld">
          Notiz
          <textarea
            className="lg-input lg-textarea"
            rows={2}
            maxLength={500}
            value={notiz}
            onChange={(e) => setNotiz(e.target.value)}
            placeholder="Optional"
            disabled={beschaeftigt}
          />
        </label>

        {fehler ? (
          <p className="akte-dialog-fehler" role="alert">
            {fehler}
          </p>
        ) : null}
        {grundZeigen && !entscheid.darf ? (
          <p className="akte-dialog-hilfe" id={`${id}-grund`} aria-live="polite">
            {entscheid.grund}
          </p>
        ) : null}
        <div className="akte-dialog-knoepfe">
          <GlassButton type="button" variant="ghost" onClick={onSchliessen} disabled={beschaeftigt}>
            Abbrechen
          </GlassButton>
          <GlassButton
            type="submit"
            disabled={beschaeftigt || gesperrt}
            aria-busy={beschaeftigt || undefined}
            aria-describedby={grundZeigen ? `${id}-grund` : gesperrt && vorschlag.art === "fehler" ? `${id}-ladefehler` : undefined}
          >
            {beschaeftigt ? "Wird gebucht …" : knopfBetrag > 0 ? `${euroText(knopfBetrag)} auszahlen` : "Auszahlen"}
          </GlassButton>
        </div>
      </form>
    </>
  );
}

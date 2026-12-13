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
import { useDealSuche } from "@/components/neu/lead-suche";
import { euroText, tagKurz } from "@/lib/anzeige";
import { berlinDateString } from "@/lib/berlin-date";
import { EXPENSE_CATEGORIES } from "@/lib/expense-categories";
import { prepareReceiptDataUrl } from "@/lib/receipt-image";
import { EXPENSE_TAX_TREATMENT_LABELS, type ExpenseTaxTreatment } from "@/lib/expense-categories";
import {
  aufteilungStand,
  betragLesenUi,
  gleichVerteilt,
  sperrGrund,
  vorStartHinweis,
  vorschlagZusammenfuehren,
  wocheUm,
  type AufteilZeile,
  type GehoertZu,
} from "./ausgabe-logik";
import { centsToEuroInputValue } from "@/lib/work-ui";
import { auftraegeImZeitraumLaden, ausgabeBuchen, useGeldStamm, type GeldStamm } from "./geld-api";
import { verrechnungHinweis } from "./verrechnung-logik";
import { FirmaAuswahl, OrtAuswahl, StammHinweis } from "./geld-felder";

/**
 * Ausgabe buchen (P1a Task 10, Aufteilung P1b): Betrag, Kategorie, Datum,
 * Geldort, Beleg und „Gehört zu“: ein Auftrag (Suche wie auf /app/leads),
 * kein Auftrag (Gemeinkosten, Firma wählen) oder mehrere Aufträge. Bei
 * mehreren: Zeitraum (anfangs die Woche des Datums), die Aufträge dieser Tage
 * werden vorgeschlagen und gleichmäßig verteilt; Auswahl und Anteile sind
 * änderbar, weitere Aufträge über die Suche. Gespeichert wird nur, wenn die
 * Anteile genau den Betrag ergeben. Aus der Akte steht der Auftrag schon da.
 * Aus einem fälligen Abo (P4) ist alles vorbelegt (Gemeinkosten der Firma des
 * Abos), der Betrag bleibt änderbar; die Ausgabe merkt sich Abo und Zeitraum.
 */
export function AusgabeDialog({
  dealId,
  dealName,
  firma,
  stamm,
  abo,
  portalZiel,
  onFertig,
  onSchliessen,
}: {
  dealId?: string;
  dealName?: string;
  firma?: string;
  stamm?: GeldStamm;
  abo?: AboVorbelegung;
  portalZiel?: HTMLElement;
  onFertig: () => void;
  onSchliessen: () => void;
}) {
  const zustand = useGeldStamm(stamm);
  const [beschaeftigt, setBeschaeftigt] = useState(false);
  return (
    <GlassDialog open onOpenChange={(o) => !o && !beschaeftigt && onSchliessen()}>
      <GlassDialogContent container={portalZiel} closeLabel="Schließen" className="gs-dialog gs-dialog-breit">
        <GlassDialogTitle className="akte-dialog-titel">{abo ? `Abo buchen: ${abo.name}` : "Ausgabe"}</GlassDialogTitle>
        <GlassDialogDescription className="akte-dialog-text">
          {abo ? `Für ${abo.zeitraumText}. Stimmt der Betrag nicht, änder ihn vor dem Speichern.` : "Was ging raus, wofür und woher kam das Geld?"}
        </GlassDialogDescription>
        {zustand.art === "fertig" ? (
          <Formular
            stamm={zustand.stamm}
            deal={dealId ? { id: dealId, name: dealName ?? "Auftrag" } : null}
            firma={firma ?? null}
            abo={abo ?? null}
            beschaeftigt={beschaeftigt}
            setBeschaeftigt={setBeschaeftigt}
            onFertig={onFertig}
            onSchliessen={onSchliessen}
          />
        ) : (
          <StammHinweis zustand={zustand} />
        )}
      </GlassDialogContent>
    </GlassDialog>
  );
}

/** Vorbelegung aus einem fälligen Abo (P4). */
export interface AboVorbelegung {
  vorlageId: string;
  zeitraum: string;
  zeitraumText: string;
  name: string;
  betragCents: number;
  kategorie: string;
  geldortId: string;
  firmaId: string;
  datum: string;
}

type Vorschlag = { art: "ruhe" } | { art: "laden" } | { art: "fehler"; meldung: string } | { art: "fertig"; anzahl: number };

/** Suche nach einem Auftrag mit Trefferliste (ein Auftrag und „Auftrag hinzufügen“). */
function AuftragSuche({
  labelId,
  platzhalter,
  ohne,
  disabled,
  onWahl,
}: {
  labelId: string;
  platzhalter: string;
  ohne: readonly string[];
  disabled: boolean;
  onWahl: (d: { id: string; name: string; info: string | null }) => void;
}) {
  const [frage, setFrage] = useState("");
  const suche = useDealSuche(frage);
  const treffer = suche.treffer?.filter((t) => !ohne.includes(t.id)) ?? null;
  return (
    <>
      <input
        className="lg-input"
        type="search"
        aria-labelledby={labelId}
        placeholder={platzhalter}
        autoComplete="off"
        value={frage}
        onChange={(e) => setFrage(e.target.value)}
        // Enter sucht nur, er schickt das Formular nicht ab (Fixwelle 1, W2).
        onKeyDown={(e) => {
          if (e.key === "Enter") e.preventDefault();
        }}
        disabled={disabled}
      />
      {suche.laedt ? <span className="akte-dialog-hilfe">Sucht …</span> : null}
      {suche.fehler ? <span className="akte-dialog-hilfe">{suche.fehler}</span> : null}
      {!suche.laedt && !suche.fehler && treffer && treffer.length === 0 ? <span className="akte-dialog-hilfe">Kein Auftrag gefunden.</span> : null}
      {treffer && treffer.length > 0 ? (
        <ul className="gs-treffer-liste" aria-label="Aufträge">
          {treffer.map((t) => (
            <li key={t.id}>
              <button
                type="button"
                className="gs-treffer"
                onClick={() => {
                  onWahl({ id: t.id, name: t.title, info: t.subtitle ?? null });
                  setFrage("");
                }}
              >
                <b>{t.title}</b>
                {t.subtitle ? <span>{t.subtitle}</span> : null}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </>
  );
}

function Formular({
  stamm,
  deal: dealStart,
  firma,
  abo,
  beschaeftigt,
  setBeschaeftigt,
  onFertig,
  onSchliessen,
}: {
  stamm: GeldStamm;
  deal: { id: string; name: string } | null;
  firma: string | null;
  abo: AboVorbelegung | null;
  beschaeftigt: boolean;
  setBeschaeftigt: (b: boolean) => void;
  onFertig: () => void;
  onSchliessen: () => void;
}) {
  const id = useId();
  const [gehoertZu, setGehoertZu] = useState<GehoertZu>(dealStart ? "auftrag" : "keiner");
  const [betrag, setBetrag] = useState(() => (abo ? centsToEuroInputValue(abo.betragCents) : ""));
  const [kategorie, setKategorie] = useState(abo?.kategorie ?? "");
  const [datum, setDatum] = useState(() => abo?.datum ?? berlinDateString());
  // Ein stillgelegter Geldort des Abos steht nicht zur Wahl: dann leer, bitte neu wählen.
  const [geldortId, setGeldortId] = useState(() => (abo && stamm.orte.some((o) => o.id === abo.geldortId) ? abo.geldortId : ""));
  const [firmaId, setFirmaId] = useState(() => abo?.firmaId ?? firma ?? (stamm.firmen.length === 1 ? stamm.firmen[0].id : ""));
  const [firmaBearbeitet, setFirmaBearbeitet] = useState(!!firma || !!abo);
  const [deal, setDeal] = useState(dealStart);
  const [beschreibung, setBeschreibung] = useState(() => (abo ? `${abo.name}, ${abo.zeitraumText}` : ""));
  const [beleg, setBeleg] = useState<{ datei: string; name: string } | null>(null);
  const [belegLaeuft, setBelegLaeuft] = useState(false);
  const [fehler, setFehler] = useState<string | null>(null);
  /** Abo (K5): Warnung des Servers vor einer gleichen Ausgabe; der nächste Klick bucht trotzdem. */
  const [dublette, setDublette] = useState<string | null>(null);
  const laeuft = useRef(false);
  const dateiFeld = useRef<HTMLInputElement | null>(null);

  // Mehrere Aufträge
  const [zeitraum, setZeitraum] = useState(() => wocheUm(berlinDateString()));
  const [zeitraumBearbeitet, setZeitraumBearbeitet] = useState(false);
  const [zeilen, setZeilen] = useState<AufteilZeile[]>(() =>
    dealStart ? [{ dealId: dealStart.id, titel: dealStart.name, info: "dieser Auftrag", gewaehlt: true, betrag: "" }] : [],
  );
  const [anteileBearbeitet, setAnteileBearbeitet] = useState(false);
  const [vorschlag, setVorschlag] = useState<Vorschlag>({ art: "ruhe" });
  /** Von Hand abgewählte Aufträge: kommen beim Neuladen des Vorschlags nicht gewählt zurück (W1). */
  const abgewaehlt = useRef<Set<string>>(new Set());
  const [steuer, setSteuer] = useState<ExpenseTaxTreatment | "">("");

  const betragCents = useMemo(() => betragLesenUi(betrag), [betrag]);
  const stand = useMemo(() => aufteilungStand(betragCents, zeilen), [betragCents, zeilen]);
  const mitFirma = gehoertZu !== "auftrag" || !deal;

  // Neue Angaben: eine alte Dublettenwarnung gilt nicht mehr.
  useEffect(() => setDublette(null), [betrag, datum, geldortId, firmaId]);

  // Ohne Auftrag folgt die Firma dem Geldort, bis sie von Hand gewählt wurde.
  useEffect(() => {
    if (firmaBearbeitet || !geldortId) return;
    const o = stamm.orte.find((x) => x.id === geldortId);
    if (o) setFirmaId(o.firmaId);
  }, [geldortId, firmaBearbeitet, stamm.orte]);

  // Zeitraum folgt dem Datum, bis er von Hand geändert wurde.
  useEffect(() => {
    if (!zeitraumBearbeitet && /^\d{4}-\d{2}-\d{2}$/.test(datum)) setZeitraum(wocheUm(datum));
  }, [datum, zeitraumBearbeitet]);

  // Vorschlag laden, nur wenn sich „von“ oder „bis“ wirklich ändern: Aufträge im Zeitraum,
  // neu dazukommende gewählt, von Hand abgewählte bleiben abgewählt (W1).
  const { von, bis } = zeitraum;
  useEffect(() => {
    if (gehoertZu !== "mehrere") return;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(von) || !/^\d{4}-\d{2}-\d{2}$/.test(bis) || von > bis) {
      setVorschlag({ art: "fehler", meldung: "„Von“ liegt nach „bis“." });
      return;
    }
    const abbruch = new AbortController();
    const timer = window.setTimeout(async () => {
      setVorschlag({ art: "laden" });
      const r = await auftraegeImZeitraumLaden(von, bis, abbruch.signal);
      if (abbruch.signal.aborted) return;
      if (!r.ok) return setVorschlag({ art: "fehler", meldung: r.message });
      setVorschlag({ art: "fertig", anzahl: r.data.length });
      const vorschlaege = r.data.map((a) => ({
        dealId: a.dealId,
        titel: a.titel,
        info: [a.von === a.bis ? tagKurz(a.von) : `${tagKurz(a.von)} bis ${tagKurz(a.bis)}`, a.firmaName, a.geschaetzt ? "Termin geschätzt" : null]
          .filter(Boolean)
          .join(" · "),
      }));
      setZeilen((alt) => vorschlagZusammenfuehren(alt, vorschlaege, abgewaehlt.current));
    }, 250);
    return () => {
      abbruch.abort();
      window.clearTimeout(timer);
    };
  }, [gehoertZu, von, bis]);

  // Solange keine Anteile von Hand geändert sind: gleichmäßig verteilen.
  const auswahlSchluessel = zeilen.map((z) => `${z.dealId}:${z.gewaehlt ? 1 : 0}`).join(",");
  useEffect(() => {
    if (anteileBearbeitet) return;
    setZeilen((alt) => {
      const neu = gleichVerteilt(betragCents, alt);
      return neu.every((z, i) => z.betrag === alt[i]?.betrag) ? alt : neu;
    });
  }, [betragCents, anteileBearbeitet, auswahlSchluessel]);

  async function belegWaehlen(datei: File | undefined) {
    if (!datei) return;
    setBelegLaeuft(true);
    try {
      setBeleg({ datei: await prepareReceiptDataUrl(datei), name: datei.name });
    } catch (err) {
      setBeleg(null);
      if (dateiFeld.current) dateiFeld.current.value = "";
      toast.error((err as Error).message);
    } finally {
      setBelegLaeuft(false);
    }
  }

  function wahlAendern(dealId: string, gewaehlt: boolean) {
    if (gewaehlt) abgewaehlt.current.delete(dealId);
    else abgewaehlt.current.add(dealId);
    setZeilen((alle) => alle.map((z) => (z.dealId === dealId ? { ...z, gewaehlt, betrag: gewaehlt ? z.betrag : "" } : z)));
  }

  function anteilAendern(dealId: string, wert: string) {
    setAnteileBearbeitet(true);
    setZeilen((alle) => alle.map((z) => (z.dealId === dealId ? { ...z, betrag: wert } : z)));
  }

  function gleichmaessig() {
    setAnteileBearbeitet(false);
    setZeilen((alle) => gleichVerteilt(betragCents, alle));
  }

  // W2: Geldort einer anderen Firma als „Kosten gehören zu“: wird zwischen den Firmen verrechnet.
  const ortFirmaId = stamm.orte.find((o) => o.id === geldortId)?.firmaId ?? null;
  const firmaVon = (fid: string | null) => (fid ? (stamm.firmen.find((f) => f.id === fid) ?? null) : null);
  const verrechnungsHinweis = verrechnungHinweis(firmaVon(firmaId || null), firmaVon(ortFirmaId));

  const grund = gehoertZu === "mehrere" ? sperrGrund(betrag, stand) : null;
  const gesperrt = grund !== null;

  async function speichern(e: React.FormEvent) {
    e.preventDefault();
    if (laeuft.current || belegLaeuft) return;
    if (betragCents === null) {
      return setFehler(betrag.trim() ? "Den Betrag kann ich nicht lesen. Bitte mit Komma schreiben, etwa 1.250,50." : "Bitte einen Betrag größer 0 eingeben, etwa 45,90.");
    }
    if (!kategorie) return setFehler("Bitte wähle eine Kategorie.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(datum)) return setFehler("Bitte ein Datum wählen.");
    if (gehoertZu === "auftrag" && !deal) return setFehler("Bitte wähle den Auftrag oder stell auf „Kein Auftrag“.");
    if (mitFirma && !firmaId) return setFehler(gehoertZu === "mehrere" ? "Bitte wähle die Firma der Ausgabe." : "Bitte wähle die Firma, zu der die Kosten gehören.");
    if (gehoertZu === "mehrere" && !stand.ok) return setFehler(stand.fehler);
    setFehler(null);
    laeuft.current = true;
    setBeschaeftigt(true);
    const r = await ausgabeBuchen({
      betragCents,
      kategorie,
      datum,
      geldortId: geldortId || null,
      firmaId: mitFirma ? firmaId : null,
      dealId: gehoertZu === "auftrag" ? (deal?.id ?? null) : null,
      anteile: gehoertZu === "mehrere" && stand.ok ? stand.anteile : null,
      beschreibung: beschreibung.trim() || null,
      beleg,
      steuer: steuer || null,
      ...(abo ? { vorlageId: abo.vorlageId, vorlageZeitraum: abo.zeitraum, ...(dublette ? { trotzDublette: true } : {}) } : {}),
    });
    laeuft.current = false;
    setBeschaeftigt(false);
    if (!r.ok && r.code === "MOEGLICHE_DUBLETTE" && abo) return setDublette(r.message);
    if (!r.ok) return setFehler(r.message);
    toast.success(abo ? `Abo ${abo.name} für ${abo.zeitraumText} gebucht.` : gehoertZu === "mehrere" ? `Ausgabe auf ${stand.anteile.length} Aufträge verteilt.` : "Ausgabe gespeichert.");
    onFertig();
  }

  const gewaehlt = zeilen.filter((z) => z.gewaehlt).length;

  return (
    <form onSubmit={(e) => void speichern(e)} noValidate>
      <div className="akte-dialog-zeile">
        <label className="akte-dialog-feld">
          Betrag in Euro
          <input
            className="lg-input"
            type="text"
            inputMode="decimal"
            value={betrag}
            onChange={(e) => setBetrag(e.target.value)}
            placeholder="0,00"
            autoComplete="off"
            disabled={beschaeftigt}
          />
        </label>
        <label className="akte-dialog-feld">
          Datum
          <input className="lg-input" type="date" value={datum} onChange={(e) => setDatum(e.target.value)} disabled={beschaeftigt} required />
        </label>
      </div>
      <label className="akte-dialog-feld">
        Kategorie
        <select className="lg-input" value={kategorie} onChange={(e) => setKategorie(e.target.value)} disabled={beschaeftigt}>
          <option value="">Bitte wählen</option>
          {EXPENSE_CATEGORIES.map((k) => (
            <option key={k.value} value={k.value}>
              {k.label}
            </option>
          ))}
        </select>
        {EXPENSE_CATEGORIES.find((k) => k.value === kategorie)?.hint ? (
          <span className="akte-dialog-hilfe">{EXPENSE_CATEGORIES.find((k) => k.value === kategorie)?.hint}.</span>
        ) : null}
      </label>
      <label className="akte-dialog-feld">
        Steuerlich
        <select
          className="lg-input"
          value={steuer}
          onChange={(e) => setSteuer(e.target.value as ExpenseTaxTreatment | "")}
          disabled={beschaeftigt || !!EXPENSE_CATEGORIES.find((k) => k.value === kategorie)?.locked}
        >
          <option value="">Wie die Kategorie{kategorie ? ` (${EXPENSE_TAX_TREATMENT_LABELS[EXPENSE_CATEGORIES.find((k) => k.value === kategorie)?.defaultTreatment ?? "voll"]})` : ""}</option>
          {(Object.keys(EXPENSE_TAX_TREATMENT_LABELS) as ExpenseTaxTreatment[]).map((t) => (
            <option key={t} value={t}>
              {EXPENSE_TAX_TREATMENT_LABELS[t]}
            </option>
          ))}
        </select>
      </label>
      <label className="akte-dialog-feld">
        Woher kam das Geld?
        <OrtAuswahl orte={stamm.orte} firmen={stamm.firmen} wert={geldortId} onWert={setGeldortId} leer="Nicht angeben" disabled={beschaeftigt} />
      </label>
      {vorStartHinweis(datum, stamm.orte.find((o) => o.id === geldortId) ?? null) ? (
        <p className="akte-dialog-info">{vorStartHinweis(datum, stamm.orte.find((o) => o.id === geldortId) ?? null)}</p>
      ) : null}

      <div className="akte-dialog-feld">
        <span id={`${id}-gehoert`}>Gehört zu</span>
        <div className="gs-modus">
          <GlassSegmentedControl
            value={gehoertZu}
            onValueChange={(v) => {
              setGehoertZu(v as GehoertZu);
              setFehler(null);
            }}
            disabled={beschaeftigt}
            aria-labelledby={`${id}-gehoert`}
          >
            <GlassSegmentedControlItem value="auftrag">Ein Auftrag</GlassSegmentedControlItem>
            <GlassSegmentedControlItem value="keiner">Kein Auftrag</GlassSegmentedControlItem>
            <GlassSegmentedControlItem value="mehrere">Mehrere</GlassSegmentedControlItem>
          </GlassSegmentedControl>
        </div>
      </div>

      {gehoertZu === "auftrag" ? (
        <div className="akte-dialog-feld">
          <span id={`${id}-auftrag`}>Auftrag</span>
          {deal ? (
            <div className="gs-auftrag">
              <span>{deal.name}</span>
              <button type="button" className="gs-link-knopf" onClick={() => setDeal(null)} disabled={beschaeftigt}>
                Ändern
              </button>
            </div>
          ) : (
            <AuftragSuche
              labelId={`${id}-auftrag`}
              platzhalter="Name, Ort oder Telefonnummer"
              ohne={[]}
              disabled={beschaeftigt}
              onWahl={(d) => setDeal({ id: d.id, name: d.name })}
            />
          )}
          {deal ? <p className="akte-dialog-hilfe gs-absatz">Die Firma kommt aus dem Auftrag.</p> : null}
        </div>
      ) : null}

      {gehoertZu === "keiner" ? <p className="akte-dialog-hilfe gs-absatz">Gemeinkosten: zählt bei der Firma, aber bei keinem Auftrag.</p> : null}

      {gehoertZu === "mehrere" ? (
        <section aria-labelledby={`${id}-aufteilung`}>
          <div className="akte-dialog-zeile">
            <label className="akte-dialog-feld">
              Aufträge von
              <input
                className="lg-input"
                type="date"
                value={zeitraum.von}
                max={zeitraum.bis || undefined}
                onChange={(e) => {
                  setZeitraumBearbeitet(true);
                  setZeitraum((z) => ({ ...z, von: e.target.value }));
                }}
                disabled={beschaeftigt}
              />
            </label>
            <label className="akte-dialog-feld">
              bis
              <input
                className="lg-input"
                type="date"
                value={zeitraum.bis}
                min={zeitraum.von || undefined}
                onChange={(e) => {
                  setZeitraumBearbeitet(true);
                  setZeitraum((z) => ({ ...z, bis: e.target.value }));
                }}
                disabled={beschaeftigt}
              />
            </label>
          </div>
          <h3 className="gs-liste-titel" id={`${id}-aufteilung`}>
            Aufteilung
            <span>{gewaehlt === 1 ? "1 Auftrag gewählt" : `${gewaehlt} Aufträge gewählt`}</span>
          </h3>
          {vorschlag.art === "laden" && zeilen.length === 0 ? (
            <div aria-busy="true" aria-label="Aufträge werden geladen">
              <span className="lg-skeleton gs-skelett-dialog" />
              <span className="lg-skeleton gs-skelett-dialog" />
            </div>
          ) : null}
          {vorschlag.art === "fehler" ? (
            <p className="akte-dialog-fehler" role="alert">
              Aufträge konnten nicht geladen werden. {vorschlag.meldung}
            </p>
          ) : null}
          {vorschlag.art === "fertig" && zeilen.length === 0 ? (
            <p className="akte-dialog-info">In diesem Zeitraum gibt es keinen Auftrag. Wähl einen anderen Zeitraum oder füg Aufträge über die Suche hinzu.</p>
          ) : null}
          {zeilen.length > 0 ? (
            <ul className="gs-forderungen" aria-busy={vorschlag.art === "laden" || undefined}>
              {zeilen.map((z) => (
                <li key={z.dealId} className="gs-forderung" data-aus={!z.gewaehlt || undefined}>
                  <label className="gs-anteil-wahl">
                    <input type="checkbox" checked={z.gewaehlt} onChange={(e) => wahlAendern(z.dealId, e.target.checked)} disabled={beschaeftigt} />
                    <span>
                      {z.titel}
                      {z.info ? <small>{z.info}</small> : null}
                    </span>
                  </label>
                  <input
                    className="lg-input"
                    type="text"
                    inputMode="decimal"
                    placeholder="0,00"
                    autoComplete="off"
                    aria-label={`Anteil ${z.titel} in Euro`}
                    value={z.betrag}
                    onChange={(e) => anteilAendern(z.dealId, e.target.value)}
                    disabled={beschaeftigt || !z.gewaehlt}
                  />
                </li>
              ))}
            </ul>
          ) : null}
          <div className="gs-summe-zeile" data-fehler={(!stand.ok && betragCents !== null && gewaehlt >= 2) || undefined}>
            <span>
              Verteilt <b>{euroText(stand.verteiltCents)}</b>
              {betragCents !== null ? ` von ${euroText(betragCents)}` : null}
            </span>
            {anteileBearbeitet ? (
              <GlassButton type="button" size="sm" variant="ghost" onClick={gleichmaessig} disabled={beschaeftigt}>
                Gleichmäßig verteilen
              </GlassButton>
            ) : null}
          </div>
          {/* Immer eingehängt, damit Vorleseprogramme den Wechsel ansagen (K7); Text nur, wenn gesperrt (W5). */}
          <p className="akte-dialog-hilfe gs-sperr-hinweis" id={`${id}-sperre`} aria-live="polite">
            {grund ?? ""}
          </p>
          <div className="akte-dialog-feld">
            <span id={`${id}-dazu`}>Weiteren Auftrag hinzufügen</span>
            <AuftragSuche
              labelId={`${id}-dazu`}
              platzhalter="Name, Ort oder Telefonnummer"
              ohne={zeilen.map((z) => z.dealId)}
              disabled={beschaeftigt}
              onWahl={(d) =>
                setZeilen((alle) => [...alle, { dealId: d.id, titel: d.name, info: d.info ?? "von Hand hinzugefügt", gewaehlt: true, betrag: "" }])
              }
            />
          </div>
        </section>
      ) : null}

      {mitFirma ? (
        <label className="akte-dialog-feld">
          {gehoertZu === "mehrere" ? "Firma der Ausgabe (Beleg)" : "Kosten gehören zu"}
          <FirmaAuswahl
            firmen={stamm.firmen}
            wert={firmaId}
            onWert={(v) => {
              setFirmaBearbeitet(true);
              setFirmaId(v);
            }}
            disabled={beschaeftigt}
          />
          {gehoertZu === "mehrere" ? (
            <span className="akte-dialog-hilfe">Die Anteile zählen bei den Firmen ihrer Aufträge.</span>
          ) : null}
        </label>
      ) : null}
      {gehoertZu === "keiner" && verrechnungsHinweis ? <p className="akte-dialog-info">{verrechnungsHinweis}</p> : null}

      <label className="akte-dialog-feld">
        Beschreibung
        <textarea
          className="lg-input lg-textarea"
          rows={2}
          value={beschreibung}
          onChange={(e) => setBeschreibung(e.target.value)}
          placeholder={gehoertZu === "mehrere" ? "Zum Beispiel: Sixt 7,5 t, Woche 48" : "Zum Beispiel: Tanken Sprinter"}
          maxLength={500}
          disabled={beschaeftigt}
        />
      </label>

      <div className="akte-dialog-feld">
        <span id={`${id}-beleg`}>Beleg (Foto oder PDF, optional)</span>
        <div className="gs-beleg">
          <input
            ref={dateiFeld}
            type="file"
            accept="image/*,application/pdf"
            aria-labelledby={`${id}-beleg`}
            onChange={(e) => void belegWaehlen(e.target.files?.[0])}
            disabled={beschaeftigt || belegLaeuft}
          />
          {belegLaeuft ? <span>Wird vorbereitet …</span> : null}
          {beleg && !belegLaeuft ? (
            <button
              type="button"
              className="gs-link-knopf"
              onClick={() => {
                setBeleg(null);
                if (dateiFeld.current) dateiFeld.current.value = "";
              }}
              disabled={beschaeftigt}
            >
              Entfernen
            </button>
          ) : null}
        </div>
      </div>

      {dublette ? (
        <p className="akte-dialog-info" role="alert">
          {dublette}
        </p>
      ) : null}
      {fehler ? (
        <p className="akte-dialog-fehler" role="alert">
          {fehler}
        </p>
      ) : null}
      <div className="akte-dialog-knoepfe">
        <GlassButton type="button" variant="ghost" onClick={onSchliessen} disabled={beschaeftigt}>
          Abbrechen
        </GlassButton>
        <GlassButton
          type="submit"
          disabled={beschaeftigt || belegLaeuft || gesperrt}
          aria-busy={beschaeftigt || undefined}
          aria-describedby={gesperrt ? `${id}-sperre` : undefined}
        >
          {beschaeftigt ? "Wird gespeichert …" : dublette ? "Trotzdem buchen" : "Speichern"}
        </GlassButton>
      </div>
    </form>
  );
}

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
import { eurosToCents } from "@/lib/work-ui";
import { aufteilungStand, gleichVerteilt, wocheUm, type AufteilZeile, type GehoertZu } from "./ausgabe-logik";
import { auftraegeImZeitraumLaden, ausgabeBuchen, useGeldStamm, type GeldStamm } from "./geld-api";
import { FirmaAuswahl, OrtAuswahl, StammHinweis } from "./geld-felder";

/**
 * Ausgabe buchen (P1a Task 10, Aufteilung P1b): Betrag, Kategorie, Datum,
 * Geldort, Beleg und „Gehört zu“: ein Auftrag (Suche wie auf /app/leads),
 * kein Auftrag (Gemeinkosten, Firma wählen) oder mehrere Aufträge. Bei
 * mehreren: Zeitraum (anfangs die Woche des Datums), die Aufträge dieser Tage
 * werden vorgeschlagen und gleichmäßig verteilt; Auswahl und Anteile sind
 * änderbar, weitere Aufträge über die Suche. Gespeichert wird nur, wenn die
 * Anteile genau den Betrag ergeben. Aus der Akte steht der Auftrag schon da.
 */
export function AusgabeDialog({
  dealId,
  dealName,
  firma,
  stamm,
  portalZiel,
  onFertig,
  onSchliessen,
}: {
  dealId?: string;
  dealName?: string;
  firma?: string;
  stamm?: GeldStamm;
  portalZiel?: HTMLElement;
  onFertig: () => void;
  onSchliessen: () => void;
}) {
  const zustand = useGeldStamm(stamm);
  const [beschaeftigt, setBeschaeftigt] = useState(false);
  return (
    <GlassDialog open onOpenChange={(o) => !o && !beschaeftigt && onSchliessen()}>
      <GlassDialogContent container={portalZiel} closeLabel="Schließen" className="gs-dialog gs-dialog-breit">
        <GlassDialogTitle className="akte-dialog-titel">Ausgabe</GlassDialogTitle>
        <GlassDialogDescription className="akte-dialog-text">Was ging raus, wofür und woher kam das Geld?</GlassDialogDescription>
        {zustand.art === "fertig" ? (
          <Formular
            stamm={zustand.stamm}
            deal={dealId ? { id: dealId, name: dealName ?? "Auftrag" } : null}
            firma={firma ?? null}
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
  beschaeftigt,
  setBeschaeftigt,
  onFertig,
  onSchliessen,
}: {
  stamm: GeldStamm;
  deal: { id: string; name: string } | null;
  firma: string | null;
  beschaeftigt: boolean;
  setBeschaeftigt: (b: boolean) => void;
  onFertig: () => void;
  onSchliessen: () => void;
}) {
  const id = useId();
  const [gehoertZu, setGehoertZu] = useState<GehoertZu>(dealStart ? "auftrag" : "keiner");
  const [betrag, setBetrag] = useState("");
  const [kategorie, setKategorie] = useState("");
  const [datum, setDatum] = useState(() => berlinDateString());
  const [geldortId, setGeldortId] = useState("");
  const [firmaId, setFirmaId] = useState(() => firma ?? (stamm.firmen.length === 1 ? stamm.firmen[0].id : ""));
  const [firmaBearbeitet, setFirmaBearbeitet] = useState(!!firma);
  const [deal, setDeal] = useState(dealStart);
  const [beschreibung, setBeschreibung] = useState("");
  const [beleg, setBeleg] = useState<{ datei: string; name: string } | null>(null);
  const [belegLaeuft, setBelegLaeuft] = useState(false);
  const [fehler, setFehler] = useState<string | null>(null);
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

  const betragCents = useMemo(() => {
    const c = eurosToCents(betrag);
    return c !== null && c > 0 ? c : null;
  }, [betrag]);
  const stand = useMemo(() => aufteilungStand(betragCents, zeilen), [betragCents, zeilen]);
  const mitFirma = gehoertZu !== "auftrag" || !deal;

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

  // Vorschlag laden: Aufträge im Zeitraum, neu dazukommende sind gewählt.
  useEffect(() => {
    if (gehoertZu !== "mehrere") return;
    const { von, bis } = zeitraum;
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
      setZeilen((alt) => {
        // Von Hand hinzugefügte oder gewählte Aufträge bleiben, auch außerhalb des Zeitraums.
        const behalten = alt.filter((z) => z.gewaehlt);
        const neu = r.data
          .filter((a) => !behalten.some((z) => z.dealId === a.dealId))
          .map((a) => ({
            dealId: a.dealId,
            titel: a.titel,
            info: [a.von === a.bis ? tagKurz(a.von) : `${tagKurz(a.von)} bis ${tagKurz(a.bis)}`, a.firmaName, a.geschaetzt ? "Termin geschätzt" : null]
              .filter(Boolean)
              .join(" · "),
            gewaehlt: true,
            betrag: "",
          }));
        return [...behalten, ...neu];
      });
    }, 250);
    return () => {
      abbruch.abort();
      window.clearTimeout(timer);
    };
  }, [gehoertZu, zeitraum]);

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

  const gesperrt = gehoertZu === "mehrere" && !stand.ok;

  async function speichern(e: React.FormEvent) {
    e.preventDefault();
    if (laeuft.current || belegLaeuft) return;
    if (betragCents === null) return setFehler("Bitte einen Betrag größer 0 eingeben, etwa 45,90.");
    if (!kategorie) return setFehler("Bitte wähle eine Kategorie.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(datum)) return setFehler("Bitte ein Datum wählen.");
    if (gehoertZu === "auftrag" && !deal) return setFehler("Bitte wähle den Auftrag oder stell auf „Kein Auftrag“.");
    if (mitFirma && !firmaId) return setFehler("Bitte wähle die Firma, die bezahlt hat.");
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
    });
    laeuft.current = false;
    setBeschaeftigt(false);
    if (!r.ok) return setFehler(r.message);
    toast.success(gehoertZu === "mehrere" ? `Ausgabe auf ${stand.anteile.length} Aufträge verteilt.` : "Ausgabe gespeichert.");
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
        Woher kam das Geld?
        <OrtAuswahl orte={stamm.orte} firmen={stamm.firmen} wert={geldortId} onWert={setGeldortId} leer="Nicht angeben" disabled={beschaeftigt} />
      </label>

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
          {!stand.ok && betragCents !== null && gewaehlt > 0 ? (
            <p className="akte-dialog-hilfe" id={`${id}-sperre`} aria-live="polite">
              {stand.fehler}
            </p>
          ) : null}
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
          Firma, die bezahlt hat
          <FirmaAuswahl
            firmen={stamm.firmen}
            wert={firmaId}
            onWert={(v) => {
              setFirmaBearbeitet(true);
              setFirmaId(v);
            }}
            disabled={beschaeftigt}
          />
        </label>
      ) : null}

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
          aria-describedby={gesperrt && betragCents !== null ? `${id}-sperre` : undefined}
        >
          {beschaeftigt ? "Wird gespeichert …" : "Speichern"}
        </GlassButton>
      </div>
    </form>
  );
}

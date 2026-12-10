"use client";

import "@/styles/neu-akte-dock.css";
import "@/styles/neu-geld.css";

import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { GlassButton } from "@/components/glassyui/glass-button";
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/glassyui/glass-dialog";
import { useDealSuche } from "@/components/neu/lead-suche";
import { berlinDateString } from "@/lib/berlin-date";
import { EXPENSE_CATEGORIES } from "@/lib/expense-categories";
import { prepareReceiptDataUrl } from "@/lib/receipt-image";
import { eurosToCents } from "@/lib/work-ui";
import { ausgabeBuchen, FIRMENBUCHUNG_MIT_GELDORT, useGeldStamm, type GeldStamm } from "./geld-api";
import { FirmaAuswahl, OrtAuswahl, StammHinweis } from "./geld-felder";

/**
 * Ausgabe buchen (P1a, Task 10, ohne Aufteilung; auch aus dem Auftrag, Task
 * 12): Betrag, Kategorie, Datum, Geldort, Firma, optional Auftrag (Suche wie
 * auf /app/leads), Beschreibung, Beleg. Mit Auftrag über die Ausgaben des
 * Auftrags (Firma kommt aus dem Auftrag, Geldort geht mit), ohne Auftrag als
 * Firmenbuchung. Die Firmenbuchung nimmt noch keinen Geldort an
 * (`FIRMENBUCHUNG_MIT_GELDORT`); der Dialog sagt das unter dem Feld.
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
      <GlassDialogContent container={portalZiel} closeLabel="Schließen" className="gs-dialog">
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
  const [betrag, setBetrag] = useState("");
  const [kategorie, setKategorie] = useState("");
  const [datum, setDatum] = useState(() => berlinDateString());
  const [geldortId, setGeldortId] = useState("");
  const [firmaId, setFirmaId] = useState(() => firma ?? (stamm.firmen.length === 1 ? stamm.firmen[0].id : ""));
  const [firmaBearbeitet, setFirmaBearbeitet] = useState(!!firma);
  const [deal, setDeal] = useState(dealStart);
  const [frage, setFrage] = useState("");
  const [beschreibung, setBeschreibung] = useState("");
  const [beleg, setBeleg] = useState<{ datei: string; name: string } | null>(null);
  const [belegLaeuft, setBelegLaeuft] = useState(false);
  const [fehler, setFehler] = useState<string | null>(null);
  const laeuft = useRef(false);
  const dateiFeld = useRef<HTMLInputElement | null>(null);
  const suche = useDealSuche(deal ? "" : frage);

  // Ohne Auftrag folgt die Firma dem Geldort, bis sie von Hand gewählt wurde.
  useEffect(() => {
    if (firmaBearbeitet || !geldortId) return;
    const o = stamm.orte.find((x) => x.id === geldortId);
    if (o) setFirmaId(o.firmaId);
  }, [geldortId, firmaBearbeitet, stamm.orte]);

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

  async function speichern(e: React.FormEvent) {
    e.preventDefault();
    if (laeuft.current || belegLaeuft) return;
    const cent = eurosToCents(betrag);
    if (cent === null || cent <= 0) return setFehler("Bitte einen Betrag größer 0 eingeben, etwa 45,90.");
    if (!kategorie) return setFehler("Bitte wähle eine Kategorie.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(datum)) return setFehler("Bitte ein Datum wählen.");
    if (!deal && !firmaId) return setFehler("Bitte wähle eine Firma.");
    setFehler(null);
    laeuft.current = true;
    setBeschaeftigt(true);
    const r = await ausgabeBuchen({
      betragCents: cent,
      kategorie,
      datum,
      geldortId: geldortId || null,
      firmaId: deal ? null : firmaId,
      dealId: deal?.id ?? null,
      beschreibung: beschreibung.trim() || null,
      beleg,
    });
    laeuft.current = false;
    setBeschaeftigt(false);
    if (!r.ok) return setFehler(r.message);
    toast.success("Ausgabe gespeichert.");
    onFertig();
  }

  const ortOhneWirkung = !FIRMENBUCHUNG_MIT_GELDORT && !deal && !!geldortId;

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
        {ortOhneWirkung ? (
          <span className="akte-dialog-hilfe">
            Ohne Auftrag wird der Geldort noch nicht gespeichert. Die Ausgabe steht dann unter „Geldort unbekannt“.
          </span>
        ) : null}
      </label>

      <div className="akte-dialog-feld">
        <span id={`${id}-auftrag`}>Auftrag (optional)</span>
        {deal ? (
          <div className="gs-auftrag">
            <span>{deal.name}</span>
            <button type="button" className="gs-link-knopf" onClick={() => setDeal(null)} disabled={beschaeftigt}>
              Entfernen
            </button>
          </div>
        ) : (
          <>
            <input
              className="lg-input"
              type="search"
              aria-labelledby={`${id}-auftrag`}
              placeholder="Name, Ort oder Telefonnummer"
              autoComplete="off"
              value={frage}
              onChange={(e) => setFrage(e.target.value)}
              disabled={beschaeftigt}
            />
            {suche.laedt ? <span className="akte-dialog-hilfe">Sucht …</span> : null}
            {suche.fehler ? <span className="akte-dialog-hilfe">{suche.fehler}</span> : null}
            {!suche.laedt && !suche.fehler && suche.treffer && suche.treffer.length === 0 ? (
              <span className="akte-dialog-hilfe">Kein Auftrag gefunden.</span>
            ) : null}
            {suche.treffer && suche.treffer.length > 0 ? (
              <ul className="gs-treffer-liste" aria-label="Aufträge">
                {suche.treffer.map((t) => (
                  <li key={t.id}>
                    <button
                      type="button"
                      className="gs-treffer"
                      onClick={() => {
                        setDeal({ id: t.id, name: t.title });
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
        )}
      </div>

      {deal ? (
        <p className="akte-dialog-hilfe gs-absatz">Die Firma kommt aus dem Auftrag.</p>
      ) : (
        <label className="akte-dialog-feld">
          Firma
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
      )}

      <label className="akte-dialog-feld">
        Beschreibung
        <textarea
          className="lg-input lg-textarea"
          rows={2}
          value={beschreibung}
          onChange={(e) => setBeschreibung(e.target.value)}
          placeholder="Zum Beispiel: Tanken Sprinter"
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
        <GlassButton type="submit" disabled={beschaeftigt || belegLaeuft} aria-busy={beschaeftigt || undefined}>
          {beschaeftigt ? "Speichert …" : "Speichern"}
        </GlassButton>
      </div>
    </form>
  );
}

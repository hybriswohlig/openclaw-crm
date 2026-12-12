"use client";

import "@/styles/neu-akte-dock.css";
import "@/styles/neu-geld.css";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { GlassButton } from "@/components/glassyui/glass-button";
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/glassyui/glass-dialog";
import { GlassSegmentedControl, GlassSegmentedControlItem } from "@/components/glassyui/glass-segmented-control";
import { apiAufruf, jsonAufruf } from "@/components/neu/akte/api";
import { useGeldStamm } from "@/components/neu/geld/geld-api";
import { FirmaAuswahl, StammHinweis } from "@/components/neu/geld/geld-felder";
import { euroText } from "@/lib/anzeige";
import { berlinDateString } from "@/lib/berlin-date";
import { eurosToCents } from "@/lib/work-ui";
import { KONTO_ART_TEXT, lohnVorschau, stundenZuMinuten, type KontoArt } from "./konto-buchen-logik";
import { personenLaden as einsatzPersonenLaden } from "./mitarbeiter-api";

/**
 * „Buchen“ im Konto einer Person (Lohn P1b): Lohn ohne Auftrag (nach Stunden
 * oder als Betrag), Sachbezug oder Erstattung, je mit Firma, Datum und Notiz.
 * Bucht über `POST /api/v1/geld/konto` (nur Menschen).
 */
export function KontoBuchenDialog({
  personId,
  personName,
  firma,
  portalZiel,
  onFertig,
  onSchliessen,
}: {
  personId: string;
  personName: string;
  firma?: string;
  portalZiel?: HTMLElement;
  onFertig: () => void;
  onSchliessen: () => void;
}) {
  const zustand = useGeldStamm(undefined);
  const [art, setArt] = useState<KontoArt>("lohn");
  const [nachStunden, setNachStunden] = useState(true);
  const [firmaId, setFirmaId] = useState(firma ?? "");
  const [datum, setDatum] = useState(() => berlinDateString());
  const [stunden, setStunden] = useState("");
  const [betrag, setBetrag] = useState("");
  const [notiz, setNotiz] = useState("");
  const [fehler, setFehler] = useState<string | null>(null);
  const [beschaeftigt, setBeschaeftigt] = useState(false);
  const sperre = useRef(false);
  /** Satz Arbeit der Person für die Vorschau (null: noch nicht geladen). */
  const [satzCent, setSatzCent] = useState<number | null>(null);

  useEffect(() => {
    let aktiv = true;
    void einsatzPersonenLaden().then((r) => {
      if (!aktiv || !r.ok) return;
      const satz = r.data.find((p) => p.id === personId)?.satzArbeitCent ?? 0;
      setSatzCent(satz);
      // Ohne Satz geht Lohn nur als fester Betrag.
      if (!(satz > 0)) setNachStunden(false);
    });
    return () => {
      aktiv = false;
    };
  }, [personId]);

  const firmen = zustand.art === "fertig" ? zustand.stamm.firmen : [];
  const gewaehlteFirma = firmaId || (firmen.length === 1 ? firmen[0].id : "");
  const mitStunden = art === "lohn" && nachStunden;

  async function speichern(e: React.FormEvent) {
    e.preventDefault();
    if (sperre.current) return;
    if (!gewaehlteFirma) return setFehler("Bitte wähle die Firma.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(datum)) return setFehler("Bitte ein Datum wählen.");
    let arbeitMin: number | null = null;
    let betragCents: number | null = null;
    if (mitStunden) {
      arbeitMin = stundenZuMinuten(stunden);
      if (arbeitMin === null) return setFehler("Bitte die Stunden eintragen, etwa 7,5 oder 7:30.");
    } else {
      betragCents = eurosToCents(betrag);
      if (betragCents === null || betragCents <= 0) return setFehler("Bitte einen Betrag größer 0 eingeben, etwa 45,90.");
    }
    setFehler(null);
    sperre.current = true;
    setBeschaeftigt(true);
    const r = await apiAufruf<{ ledgerId: string; betragCents: number; zugeordnetCents: number }>(
      "/api/v1/geld/konto",
      jsonAufruf("POST", { art, employeeId: personId, firmaId: gewaehlteFirma, datum, arbeitMin, betragCents, notiz: notiz.trim() || null }),
    );
    sperre.current = false;
    setBeschaeftigt(false);
    if (!r.ok) return setFehler(r.message);
    toast.success(`${KONTO_ART_TEXT[art].erfolg} ${euroText(r.data.betragCents)}`);
    onFertig();
  }

  return (
    <GlassDialog open onOpenChange={(o) => !o && !beschaeftigt && onSchliessen()}>
      <GlassDialogContent container={portalZiel} closeLabel="Schließen" className="gs-dialog">
        <GlassDialogTitle className="akte-dialog-titel">Buchen für {personName}</GlassDialogTitle>
        <GlassDialogDescription className="akte-dialog-text">{KONTO_ART_TEXT[art].hilfe}</GlassDialogDescription>
        {zustand.art !== "fertig" ? (
          <StammHinweis zustand={zustand} />
        ) : (
          <form onSubmit={(e) => void speichern(e)} noValidate>
            <div className="gs-modus">
              <GlassSegmentedControl
                value={art}
                onValueChange={(v) => {
                  setArt(v as KontoArt);
                  setFehler(null);
                }}
                disabled={beschaeftigt}
                aria-label="Was buchen"
              >
                <GlassSegmentedControlItem value="lohn">Lohn</GlassSegmentedControlItem>
                <GlassSegmentedControlItem value="sachbezug">Sachbezug</GlassSegmentedControlItem>
                <GlassSegmentedControlItem value="erstattung">Erstattung</GlassSegmentedControlItem>
              </GlassSegmentedControl>
            </div>
            <div className="akte-dialog-zeile">
              <label className="akte-dialog-feld">
                Firma
                <FirmaAuswahl firmen={firmen} wert={gewaehlteFirma} onWert={setFirmaId} disabled={beschaeftigt} />
              </label>
              <label className="akte-dialog-feld">
                Datum
                <input className="lg-input" type="date" value={datum} onChange={(e) => setDatum(e.target.value)} disabled={beschaeftigt} required />
              </label>
            </div>
            {art === "lohn" ? (
              <label className="akte-dialog-schalter">
                <input type="checkbox" checked={!nachStunden} onChange={(e) => setNachStunden(!e.target.checked)} disabled={beschaeftigt} />
                Festen Betrag statt Stunden buchen
              </label>
            ) : null}
            {mitStunden ? (
              <label className="akte-dialog-feld">
                Stunden
                <input
                  className="lg-input"
                  type="text"
                  inputMode="decimal"
                  value={stunden}
                  onChange={(e) => setStunden(e.target.value)}
                  placeholder="7,5"
                  autoComplete="off"
                  disabled={beschaeftigt}
                />
                <span className="akte-dialog-hilfe" aria-live="polite">
                  {satzCent === null ? "Gerechnet wird mit dem Stundensatz der Person." : (lohnVorschau(stunden, satzCent, euroText) ?? `Satz ${euroText(satzCent)} je Stunde.`)}
                </span>
              </label>
            ) : (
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
            )}
            <label className="akte-dialog-feld">
              Notiz
              <textarea
                className="lg-input lg-textarea"
                rows={2}
                maxLength={500}
                value={notiz}
                onChange={(e) => setNotiz(e.target.value)}
                placeholder={art === "lohn" ? "Zum Beispiel: Bürotag, Lager aufgeräumt" : art === "sachbezug" ? "Zum Beispiel: Handy" : "Zum Beispiel: Parkticket"}
                disabled={beschaeftigt}
              />
            </label>
            {fehler ? (
              <p className="akte-dialog-fehler" role="alert">
                {fehler}
              </p>
            ) : null}
            <div className="akte-dialog-knoepfe">
              <GlassButton type="button" variant="ghost" onClick={onSchliessen} disabled={beschaeftigt}>
                Abbrechen
              </GlassButton>
              <GlassButton type="submit" disabled={beschaeftigt} aria-busy={beschaeftigt || undefined}>
                {beschaeftigt ? "Wird gebucht …" : "Buchen"}
              </GlassButton>
            </div>
          </form>
        )}
      </GlassDialogContent>
    </GlassDialog>
  );
}

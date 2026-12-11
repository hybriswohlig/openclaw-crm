"use client";

import "@/styles/neu-akte-dock.css";
import "@/styles/neu-akte-kosten.css";

import { useId, useRef, useState } from "react";
import { toast } from "sonner";
import { GlassButton } from "@/components/glassyui/glass-button";
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/glassyui/glass-dialog";
import { GlassSegmentedControl, GlassSegmentedControlItem } from "@/components/glassyui/glass-segmented-control";
import { PAUSCHALE_MAX_CENTS, PAUSCHALE_MIN_CENTS } from "@/app/api/v1/deals/[recordId]/lohn/eingabe";
import { euroText } from "@/lib/anzeige";
import { stundenBetragCents, type LohnBasis } from "@/lib/lohn";
import { centsToEuroInputValue, eurosToCents } from "@/lib/work-ui";
import type { LohnZeile } from "@/services/lohn";
import { apiAufruf, jsonAufruf } from "./api";
import { basisText, minutenAus, stundenFelder } from "./kosten-logik";

type Modus = "stunden" | "pauschale";
type Stunden = Extract<LohnBasis, { art: "stunden" }>;

/**
 * Lohn oder Spritgeld einer Person ändern (P1a, Task 12). Stundenlohn: Arbeit
 * und Fahrt in Stunden und Minuten, die Sätze stehen fest, darunter der neue
 * Betrag. Oder „Pauschale“ mit Betrag. Spritgeld geht nur als Pauschale.
 * Speichern storniert die alte Zeile und bucht eine neue (`korrigieren`);
 * „Stornieren“ fragt einmal nach. Bei 404 und 409 (Zeile inzwischen
 * storniert oder geändert) schließt der Dialog, das Panel lädt neu und ein
 * Toast nennt den Grund.
 */
export function LohnKorrekturDialog({
  dealId,
  zeile: z,
  name,
  portalZiel,
  onSchliessen,
  onNeuLaden,
}: {
  dealId: string;
  zeile: LohnZeile;
  name: string;
  portalZiel: HTMLElement | undefined;
  onSchliessen: () => void;
  onNeuLaden: () => Promise<void> | void;
}) {
  const id = useId();
  const sprit = z.quelle === "spritgeld";
  const alt: Stunden | null = !sprit && z.basis?.art === "stunden" ? z.basis : null;
  const [modus, setModus] = useState<Modus>(alt ? "stunden" : "pauschale");
  const [arbeit, setArbeit] = useState(() => stundenFelder(alt?.arbeitMin ?? 0));
  const [fahrt, setFahrt] = useState(() => stundenFelder(alt?.fahrtMin ?? 0));
  const [pauschale, setPauschale] = useState(() =>
    centsToEuroInputValue(z.basis?.art === "pauschale" ? z.basis.betragCents : z.betragCents)
  );
  const [stornoFrage, setStornoFrage] = useState(false);
  const [fehler, setFehler] = useState<string | null>(null);
  const [laeuft, setLaeuft] = useState(false);
  const laeuftRef = useRef(false);

  const arbeitMin = minutenAus(arbeit.h, arbeit.m);
  const fahrtMin = minutenAus(fahrt.h, fahrt.m);
  const neuStunden: Stunden | null =
    alt && arbeitMin !== null && fahrtMin !== null ? { ...alt, arbeitMin, fahrtMin, herkunft: "manuell" } : null;
  const vorschau = modus === "stunden" && neuStunden ? stundenBetragCents(neuStunden) : null;
  const was = sprit ? "Spritgeld" : "Lohn";

  async function senden(body: unknown, erfolg: string): Promise<void> {
    if (laeuftRef.current) return;
    laeuftRef.current = true;
    setLaeuft(true);
    setFehler(null);
    const r = await apiAufruf(`/api/v1/deals/${dealId}/lohn`, jsonAufruf("POST", body));
    laeuftRef.current = false;
    setLaeuft(false);
    if (!r.ok) {
      // Zeile gibt es so nicht mehr: ein neuer Versuch auf dieser Zeile schlüge wieder fehl.
      if (r.status === 409 || r.status === 404) {
        toast.error(`${r.message} Die Zeile wurde neu geladen.`);
        onSchliessen();
        await onNeuLaden();
        return;
      }
      setFehler(r.message);
      return;
    }
    toast.success(erfolg);
    onSchliessen();
    await onNeuLaden();
  }

  function speichern(e: React.FormEvent) {
    e.preventDefault();
    if (laeuftRef.current) return;
    let basis: LohnBasis;
    if (modus === "stunden") {
      if (!alt) return setFehler("Für diese Zeile fehlen die Stundensätze. Nimm die Pauschale.");
      if (arbeitMin === null || fahrtMin === null) {
        return setFehler("Bitte ganze Stunden (bis 24) und Minuten von 0 bis 59 eingeben.");
      }
      basis = { ...alt, arbeitMin, fahrtMin, herkunft: "manuell" };
      if (stundenBetragCents(basis) <= 0) return setFehler("Der neue Betrag muss über 0 liegen. Zum Streichen nimm Stornieren.");
      if (arbeitMin === alt.arbeitMin && fahrtMin === alt.fahrtMin) return setFehler("Die Zeiten sind unverändert.");
    } else {
      const cent = eurosToCents(pauschale);
      if (cent === null || !Number.isInteger(cent) || cent < PAUSCHALE_MIN_CENTS || cent > PAUSCHALE_MAX_CENTS) {
        return setFehler(`Bitte einen Betrag von ${euroText(PAUSCHALE_MIN_CENTS)} bis ${euroText(PAUSCHALE_MAX_CENTS)} eingeben, etwa 120,00.`);
      }
      if (z.basis?.art === "pauschale" && z.basis.betragCents === cent) return setFehler("Der Betrag ist unverändert.");
      basis = { art: "pauschale", betragCents: cent };
    }
    void senden({ aktion: "korrigieren", ledgerId: z.id, basis }, `${was} geändert.`);
  }

  return (
    <GlassDialog open onOpenChange={(o) => !o && !laeuft && onSchliessen()}>
      <GlassDialogContent container={portalZiel} closeLabel="Schließen">
        <GlassDialogTitle className="akte-dialog-titel">
          {was} von {name} ändern
        </GlassDialogTitle>
        <GlassDialogDescription className="akte-dialog-text">
          Bisher {euroText(z.betragCents)}: {basisText(z.basis)}. Die alte Buchung wird storniert und neu angelegt. Im Konto der Person bleiben beide sichtbar.
        </GlassDialogDescription>

        {stornoFrage ? (
          <div className="kosten-storno-frage">
            <p className="akte-dialog-sperre" role="alert">
              {was} über {euroText(z.betragCents)} wirklich stornieren? Schon gezahltes Geld wird zum Vorschuss.
            </p>
            {fehler ? (
              <p className="akte-dialog-fehler" role="alert">
                {fehler}
              </p>
            ) : null}
            <div className="akte-dialog-knoepfe">
              <GlassButton type="button" variant="ghost" onClick={() => setStornoFrage(false)} disabled={laeuft}>
                Zurück
              </GlassButton>
              <GlassButton
                type="button"
                disabled={laeuft}
                onClick={() => void senden({ aktion: "stornieren", ledgerId: z.id }, `${was} storniert.`)}
              >
                {laeuft ? "Wird storniert …" : "Ja, stornieren"}
              </GlassButton>
            </div>
          </div>
        ) : (
          <form onSubmit={speichern} noValidate>
            {alt ? (
              <div className="akte-dialog-feld">
                <span id={`${id}-art`}>Berechnung</span>
                <GlassSegmentedControl
                  value={modus}
                  onValueChange={(v) => {
                    setModus(v as Modus);
                    setFehler(null);
                  }}
                  aria-labelledby={`${id}-art`}
                >
                  <GlassSegmentedControlItem value="stunden">Stunden</GlassSegmentedControlItem>
                  <GlassSegmentedControlItem value="pauschale">Pauschale</GlassSegmentedControlItem>
                </GlassSegmentedControl>
              </div>
            ) : null}

            {modus === "stunden" && alt ? (
              <>
                <ZeitFeld
                  id={`${id}-arbeit`}
                  titel="Arbeit"
                  satzCents={alt.satzArbeitCents}
                  wert={arbeit}
                  onWert={setArbeit}
                  autoFocus
                />
                <ZeitFeld id={`${id}-fahrt`} titel="Fahrt" satzCents={alt.satzFahrtCents} wert={fahrt} onWert={setFahrt} />
                <p className="kosten-vorschau" aria-live="polite">
                  {vorschau === null ? "Neuer Betrag: bitte Zeiten prüfen" : `Neuer Betrag: ${euroText(vorschau)}`}
                </p>
              </>
            ) : (
              <label className="akte-dialog-feld">
                {sprit ? "Spritgeld in Euro" : "Pauschale in Euro"}
                <input
                  className="lg-input"
                  type="text"
                  inputMode="decimal"
                  value={pauschale}
                  onChange={(e) => setPauschale(e.target.value)}
                  autoComplete="off"
                  autoFocus
                />
              </label>
            )}

            {fehler ? (
              <p className="akte-dialog-fehler" role="alert">
                {fehler}
              </p>
            ) : null}
            <div className="akte-dialog-knoepfe kosten-dialog-knoepfe">
              <GlassButton
                type="button"
                variant="ghost"
                className="kosten-storno-knopf"
                onClick={() => {
                  setFehler(null);
                  setStornoFrage(true);
                }}
                disabled={laeuft}
              >
                Stornieren
              </GlassButton>
              <GlassButton type="button" variant="ghost" onClick={onSchliessen} disabled={laeuft}>
                Abbrechen
              </GlassButton>
              <GlassButton type="submit" disabled={laeuft}>
                {laeuft ? "Wird gespeichert …" : "Speichern"}
              </GlassButton>
            </div>
          </form>
        )}
      </GlassDialogContent>
    </GlassDialog>
  );
}

function ZeitFeld({
  id,
  titel,
  satzCents,
  wert,
  onWert,
  autoFocus,
}: {
  id: string;
  titel: string;
  satzCents: number;
  wert: { h: string; m: string };
  onWert: (w: { h: string; m: string }) => void;
  autoFocus?: boolean;
}) {
  return (
    <fieldset className="kosten-zeit" aria-describedby={`${id}-satz`}>
      <legend className="kosten-zeit-titel">{titel}</legend>
      <label className="kosten-zeit-feld">
        <input
          className="lg-input"
          type="text"
          inputMode="numeric"
          value={wert.h}
          onChange={(e) => onWert({ ...wert, h: e.target.value })}
          aria-label={`${titel}, Stunden`}
          autoComplete="off"
          autoFocus={autoFocus}
        />
        <span>h</span>
      </label>
      <label className="kosten-zeit-feld">
        <input
          className="lg-input"
          type="text"
          inputMode="numeric"
          value={wert.m}
          onChange={(e) => onWert({ ...wert, m: e.target.value })}
          aria-label={`${titel}, Minuten`}
          autoComplete="off"
        />
        <span>min</span>
      </label>
      <span id={`${id}-satz`} className="kosten-zeit-satz">
        × {euroText(satzCents)} je Stunde
      </span>
    </fieldset>
  );
}

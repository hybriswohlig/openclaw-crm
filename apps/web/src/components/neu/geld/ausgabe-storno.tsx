"use client";

import "@/styles/neu-akte-dock.css";
import "@/styles/neu-geld.css";

import { useRef, useState } from "react";
import { toast } from "sonner";
import { GlassButton } from "@/components/glassyui/glass-button";
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/glassyui/glass-dialog";
import { ausgabeStornoText } from "./ausgabe-logik";
import { ausgabeStornieren } from "./geld-api";

/**
 * Rückfrage „Ausgabe stornieren“ (Geld › Bewegungen, Lohn P1b): optionaler
 * Grund, dann Gegenbuchung; Anteile gehen mit. Gegen Doppelklick per Ref
 * gesperrt. 404 und 409 (schon storniert, privat ausgelegt): Text des Servers
 * als Toast, Dialog zu, Liste neu laden. Andere Fehler bleiben im Dialog.
 */
export function AusgabeStornoFrage({
  expenseId,
  betragCents,
  datum,
  anteile,
  ortName,
  portalZiel,
  onSchliessen,
  onFertig,
}: {
  expenseId: string;
  betragCents: number;
  datum: string;
  anteile: number;
  /** Name des Geldorts, aus dem bezahlt wurde; null, wenn unbekannt. */
  ortName: string | null;
  portalZiel: HTMLElement | undefined;
  onSchliessen: () => void;
  onFertig: () => void;
}) {
  const [laeuft, setLaeuft] = useState(false);
  const [fehler, setFehler] = useState<string | null>(null);
  const [grund, setGrund] = useState("");
  const sperre = useRef(false);

  async function stornieren() {
    if (sperre.current) return;
    sperre.current = true;
    setLaeuft(true);
    setFehler(null);
    const r = await ausgabeStornieren(expenseId, grund.trim() || null);
    if (r.ok) {
      toast.success("Ausgabe storniert.");
      onFertig();
      return;
    }
    if (r.status === 404 || r.status === 409) {
      toast.error(r.message);
      onFertig();
      return;
    }
    sperre.current = false;
    setLaeuft(false);
    setFehler(r.message);
  }

  return (
    <GlassDialog open onOpenChange={(o) => !o && !laeuft && onSchliessen()}>
      <GlassDialogContent container={portalZiel} closeLabel="Schließen" className="gs-dialog">
        <GlassDialogTitle className="akte-dialog-titel">Ausgabe stornieren?</GlassDialogTitle>
        <GlassDialogDescription className="akte-dialog-text">{ausgabeStornoText(betragCents, datum, anteile, ortName)}</GlassDialogDescription>
        <label className="akte-dialog-feld">
          Grund (optional)
          <input
            className="lg-input"
            type="text"
            value={grund}
            maxLength={200}
            onChange={(e) => setGrund(e.target.value)}
            placeholder="Zum Beispiel: doppelt erfasst"
            autoComplete="off"
            disabled={laeuft}
          />
        </label>
        {fehler ? (
          <p className="akte-dialog-fehler" role="alert">
            {fehler}
          </p>
        ) : null}
        <div className="akte-dialog-knoepfe">
          <GlassButton type="button" variant="ghost" onClick={onSchliessen} disabled={laeuft}>
            Abbrechen
          </GlassButton>
          <GlassButton type="button" onClick={() => void stornieren()} disabled={laeuft} aria-busy={laeuft || undefined}>
            {laeuft ? "Wird storniert …" : "Stornieren"}
          </GlassButton>
        </div>
      </GlassDialogContent>
    </GlassDialog>
  );
}

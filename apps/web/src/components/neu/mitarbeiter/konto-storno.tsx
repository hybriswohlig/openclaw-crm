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
import { apiAufruf, jsonAufruf } from "@/components/neu/akte/api";
import { euroText } from "@/lib/anzeige";
import type { KontoZeile } from "@/lib/mitarbeiter-konto";
import { kontoStornoText } from "./konto-buchen-logik";

/**
 * Rückfrage „Stornieren“ für Sachbezug, Erstattung (Auslage mit Beleg samt
 * Ausgabe, Lohn P2) und Lohn ohne Auftrag im Konto (Fixwelle 1), wie die Storno-Rückfragen von P1a: optionaler Grund,
 * Sperre gegen Doppelklick, 404 und 409 als Toast mit Neuladen, andere Fehler
 * bleiben im Dialog.
 */
export function KontoStornoFrage({
  zeile,
  portalZiel,
  onSchliessen,
  onFertig,
}: {
  zeile: KontoZeile;
  portalZiel?: HTMLElement;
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
    const r = await apiAufruf<{ art: string }>("/api/v1/geld/konto", jsonAufruf("POST", { aktion: "stornieren", ledgerId: zeile.id, grund: grund.trim() || null }));
    if (r.ok) {
      toast.success(`${zeile.text} storniert.`);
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
        <GlassDialogTitle className="akte-dialog-titel">{zeile.text} stornieren?</GlassDialogTitle>
        <GlassDialogDescription className="akte-dialog-text">{kontoStornoText(zeile, euroText)}</GlassDialogDescription>
        <label className="akte-dialog-feld">
          Grund (optional)
          <input
            className="lg-input"
            type="text"
            value={grund}
            maxLength={200}
            onChange={(e) => setGrund(e.target.value)}
            placeholder="Zum Beispiel: Betrag falsch getippt"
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

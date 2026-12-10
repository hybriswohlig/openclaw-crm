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
import { auszahlungStornieren } from "./geld-api";
import { auszahlungStornoText, type StornoZuordnung } from "./geld-logik";

type Laeuft = "einzeln" | "gruppe" | null;

/**
 * Rückfrage „Auszahlung stornieren“ (Geld › Bewegungen und Mitarbeiter ›
 * Konto). Einzeln ein Knopf „Stornieren“; gehört die Auszahlung zu einer
 * Sammelauszahlung (`sammel`), „Nur diese Person“ oder „Ganze
 * Sammelauszahlung“ (`gruppe: true`). Gegen Doppelklick per Ref gesperrt.
 * Erfolg: Toast „Auszahlung storniert.“ und `onFertig` (die Aufrufer laden
 * neu). 404 und 409 (schon storniert, nicht stornierbar): der Text des
 * Servers als Toast, Dialog zu und ebenfalls neu laden. Andere Fehler bleiben
 * im Dialog stehen.
 */
export function AuszahlungStornoFrage({
  ledgerId,
  name,
  betragCents,
  sammel,
  zuordnung = null,
  portalZiel,
  onSchliessen,
  onFertig,
}: {
  ledgerId: string;
  name: string;
  betragCents: number;
  /** Teil einer Sammelauszahlung: Anzahl Personen und Summe; sonst null. */
  sammel: { anzahl: number; summeCents: number } | null;
  /** Lohn oder reiner Vorschuss; ohne Angabe (Konto) ein neutraler Satz. */
  zuordnung?: StornoZuordnung;
  portalZiel: HTMLElement | undefined;
  onSchliessen: () => void;
  onFertig: () => void;
}) {
  const [laeuft, setLaeuft] = useState<Laeuft>(null);
  const [fehler, setFehler] = useState<string | null>(null);
  // Gegen Doppelklick: der Zustand kommt erst mit dem nächsten Rendern an.
  const sperre = useRef(false);
  const mitGruppe = !!sammel && sammel.anzahl > 1;

  async function stornieren(gruppe: boolean) {
    if (sperre.current) return;
    sperre.current = true;
    setLaeuft(gruppe ? "gruppe" : "einzeln");
    setFehler(null);
    const r = await auszahlungStornieren(ledgerId, gruppe);
    if (r.ok) {
      toast.success("Auszahlung storniert.");
      onFertig();
      return;
    }
    if (r.status === 404 || r.status === 409) {
      // Inzwischen storniert oder nicht stornierbar: sagen, warum, und den Stand neu zeigen.
      toast.error(r.message);
      onFertig();
      return;
    }
    sperre.current = false;
    setLaeuft(null);
    setFehler(r.message);
  }

  const beschaeftigt = laeuft !== null;
  const busy = (art: Exclude<Laeuft, null>, text: string) => (laeuft === art ? "Wird storniert …" : text);

  return (
    <GlassDialog open onOpenChange={(o) => !o && !beschaeftigt && onSchliessen()}>
      <GlassDialogContent container={portalZiel} closeLabel="Schließen" className="gs-dialog">
        <GlassDialogTitle className="akte-dialog-titel">Auszahlung stornieren?</GlassDialogTitle>
        <GlassDialogDescription className="akte-dialog-text">{auszahlungStornoText(name, betragCents, mitGruppe ? sammel : null, zuordnung)}</GlassDialogDescription>
        {fehler ? (
          <p className="akte-dialog-fehler" role="alert">
            {fehler}
          </p>
        ) : null}
        <div className="akte-dialog-knoepfe">
          <GlassButton type="button" variant="ghost" onClick={onSchliessen} disabled={beschaeftigt}>
            Abbrechen
          </GlassButton>
          {mitGruppe ? (
            <>
              <GlassButton
                type="button"
                variant="ghost"
                onClick={() => void stornieren(false)}
                disabled={beschaeftigt}
                aria-busy={laeuft === "einzeln" || undefined}
              >
                {busy("einzeln", "Nur diese Person")}
              </GlassButton>
              <GlassButton type="button" onClick={() => void stornieren(true)} disabled={beschaeftigt} aria-busy={laeuft === "gruppe" || undefined}>
                {busy("gruppe", "Ganze Sammelauszahlung")}
              </GlassButton>
            </>
          ) : (
            <GlassButton type="button" onClick={() => void stornieren(false)} disabled={beschaeftigt} aria-busy={laeuft === "einzeln" || undefined}>
              {busy("einzeln", "Stornieren")}
            </GlassButton>
          )}
        </div>
      </GlassDialogContent>
    </GlassDialog>
  );
}

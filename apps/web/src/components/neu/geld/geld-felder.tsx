"use client";

import { euroText } from "@/lib/anzeige";
import type { GeldortAnsicht } from "@/lib/geldorte";
import type { PersonKurz, StammZustand } from "./geld-api";
import { orteNachFirma } from "./geld-logik";

/**
 * Gemeinsame Felder der Geld-Dialoge: Geldort (gruppiert nach Firma, mit
 * Bestand), Person und Firma als native Auswahl im Stil `lg-input`, dazu das
 * Lade- und Fehlerbild, solange die Stammdaten fehlen.
 */

export function OrtAuswahl({
  orte,
  firmen,
  wert,
  onWert,
  leer,
  id,
  disabled,
  required,
}: {
  orte: readonly GeldortAnsicht[];
  firmen: readonly { id: string; name: string }[];
  wert: string;
  onWert: (id: string) => void;
  /** Text der leeren Wahl („Bitte wählen“, „außerhalb …“). */
  leer: string;
  id?: string;
  disabled?: boolean;
  required?: boolean;
}) {
  const gruppen = orteNachFirma(orte, firmen, null);
  return (
    <select id={id} className="lg-input" value={wert} onChange={(e) => onWert(e.target.value)} disabled={disabled} required={required}>
      <option value="">{leer}</option>
      {gruppen.map((g) => (
        <optgroup key={g.firmaId} label={g.firmaName}>
          {g.orte.map((o) => (
            <option key={o.id} value={o.id}>
              {o.name} ({euroText(o.bestandCents)})
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}

export function PersonAuswahl({
  personen,
  wert,
  onWert,
  leer = "Bitte wählen",
  ohne = [],
  id,
  disabled,
  ariaLabel,
}: {
  personen: readonly PersonKurz[];
  wert: string;
  onWert: (id: string) => void;
  leer?: string;
  /** Schon gewählte Personen (andere Zeilen), außer dem eigenen Wert. */
  ohne?: readonly string[];
  id?: string;
  disabled?: boolean;
  ariaLabel?: string;
}) {
  return (
    <select id={id} className="lg-input" value={wert} onChange={(e) => onWert(e.target.value)} disabled={disabled} aria-label={ariaLabel}>
      <option value="">{leer}</option>
      {personen
        .filter((p) => p.id === wert || !ohne.includes(p.id))
        .map((p) => (
          <option key={p.id} value={p.id}>
            {p.aktiv ? p.name : `${p.name} (nicht aktiv)`}
          </option>
        ))}
    </select>
  );
}

export function FirmaAuswahl({
  firmen,
  wert,
  onWert,
  id,
  disabled,
}: {
  firmen: readonly { id: string; name: string }[];
  wert: string;
  onWert: (id: string) => void;
  id?: string;
  disabled?: boolean;
}) {
  return (
    <select id={id} className="lg-input" value={wert} onChange={(e) => onWert(e.target.value)} disabled={disabled}>
      {firmen.length !== 1 ? <option value="">Bitte wählen</option> : null}
      {firmen.map((f) => (
        <option key={f.id} value={f.id}>
          {f.name}
        </option>
      ))}
    </select>
  );
}

/** Solange die Stammdaten laden oder fehlen: Ladebild bzw. Fehler statt Formular. */
export function StammHinweis({ zustand }: { zustand: Exclude<StammZustand, { art: "fertig" }> }) {
  if (zustand.art === "laden") {
    return (
      <div aria-busy="true" aria-label="Wird geladen">
        {Array.from({ length: 4 }, (_, i) => (
          <span key={i} className="lg-skeleton gs-skelett-dialog" />
        ))}
      </div>
    );
  }
  return (
    <p className="akte-dialog-fehler" role="alert">
      Geldorte und Personen konnten nicht geladen werden. {zustand.meldung}
    </p>
  );
}

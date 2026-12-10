"use client";

import Link from "next/link";
import { useState } from "react";
import { GlassPanel } from "@/components/glassyui/glass-panel";
import type { LohnPruefung } from "@/services/lohn";

export const PRUEF_GRUND_TEXT: Record<LohnPruefung["grund"], string> = {
  KEINE_ZEITEN: "Keine Zeiten",
  KEIN_SATZ: "Kein Satz hinterlegt",
  ABWEICHUNG: "Zeiten weichen stark vom Plan ab",
  NEUE_ZEITEN: "Neue Zeiten nach der Buchung",
  STORNIERT: "Lohn wurde storniert",
  NICHT_GEBUCHT: "Lohn noch nicht gebucht",
};

/** So viele Einträge sofort, der Rest auf Knopfdruck. */
const ERSTE = 5;

/**
 * „Zu prüfen“ (Lohn P1a, Task 11): Löhne, die Aufmerksamkeit brauchen, je
 * Auftrag und Person mit Grund. Der Auftrag führt in die Akte, dort wird
 * geprüft, korrigiert oder gebucht. Ohne Einträge nicht sichtbar.
 */
export function PruefListe({ eintraege }: { eintraege: LohnPruefung[] }) {
  const [alle, setAlle] = useState(false);
  if (eintraege.length === 0) return null;
  const sichtbar = alle ? eintraege : eintraege.slice(0, ERSTE);
  return (
    <GlassPanel variant="panel" className="ma-pruef" role="region" aria-labelledby="ma-pruef-titel">
      <div className="ma-abschnitt-kopf">
        <h2 className="ma-panel-titel" id="ma-pruef-titel">
          Zu prüfen <span className="ma-pruef-zahl">{eintraege.length}</span>
        </h2>
        <span className="ma-hinweis">In der Akte prüfen, korrigieren oder buchen.</span>
      </div>
      <ul className="ma-pruef-liste">
        {sichtbar.map((e) => (
          <li key={`${e.dealId}-${e.employeeId}-${e.grund}-${e.ledgerId ?? ""}`} className="ma-pruef-zeile" data-grund={e.grund}>
            <span className="ma-pruef-person">{e.employeeName}</span>
            <Link href={`/app/leads/${e.dealId}`} className="ma-pruef-auftrag">
              {e.dealName}
            </Link>
            <span className="ma-pruef-grund">{PRUEF_GRUND_TEXT[e.grund]}</span>
          </li>
        ))}
      </ul>
      {eintraege.length > ERSTE ? (
        <button type="button" className="ez-link ma-konto-mehr" aria-expanded={alle} onClick={() => setAlle((a) => !a)}>
          {alle ? "Weniger zeigen" : `Alle ${eintraege.length} zeigen`}
        </button>
      ) : null}
    </GlassPanel>
  );
}

"use client";

import { useEffect, useState, type ReactNode } from "react";
import { GlassPanel } from "@/components/glassyui/glass-panel";
import { apiAufruf } from "@/components/neu/akte/api";
import { DEAL_REITER, DealReiterInhalt, ReiterLeiste, type DealReiter } from "@/components/neu/updates/deal-reiter";

export type InboxReiter = "deal" | DealReiter;
type Reiter = InboxReiter;

const REITER: { wert: Reiter; label: string }[] = [{ wert: "deal", label: "Deal" }, ...DEAL_REITER];

/**
 * Rechte Spalte der Inbox mit Reitern: „Deal“ zeigt wie bisher die
 * Kurzfassung der Akte (`deal`), daneben Updates, Verlauf und Dateien des
 * Deals. Der gewählte Reiter bleibt beim Wechsel des Gesprächs stehen, damit
 * man mehrere Leads nacheinander auf ihre Updates durchsehen kann.
 */
export function RechteSpalte({
  dealId,
  deal,
  reiter,
  onReiter,
}: {
  dealId: string;
  deal: ReactNode;
  /** Liegt in der Inbox-Seite: die Spalte wird bei jedem Gesprächswechsel neu aufgebaut. */
  reiter: Reiter;
  onReiter: (reiter: Reiter) => void;
}) {
  const [anzahl, setAnzahl] = useState<number | null>(null);

  // Zähler am Reiter „Updates“, auch solange ein anderer Reiter offen ist.
  useEffect(() => {
    let aktiv = true;
    setAnzahl(null);
    void apiAufruf<unknown[]>(`/api/v1/objects/deals/records/${encodeURIComponent(dealId)}/notes`).then((r) => {
      if (aktiv && r.ok) setAnzahl((r.data ?? []).length);
    });
    return () => {
      aktiv = false;
    };
  }, [dealId]);

  return (
    <div className="inbox-rechts-stapel">
      <ReiterLeiste reiter={REITER} aktiv={reiter} onWaehlen={onReiter} anzahl={anzahl} label="Rechte Spalte" />
      {reiter === "deal" ? (
        deal
      ) : (
        <GlassPanel variant="panel" className="akte-panel inbox-rechts-panel upd-inbox-panel">
          <DealReiterInhalt key={dealId} dealId={dealId} reiter={reiter} onAnzahl={setAnzahl} />
        </GlassPanel>
      )}
    </div>
  );
}

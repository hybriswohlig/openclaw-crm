"use client";

import "@/styles/neu-updates.css";

import { DateienAnsicht } from "./dateien-ansicht";
import { UpdatesAnsicht } from "./updates-ansicht";
import { VerlaufAnsicht } from "./verlauf-ansicht";

export type DealReiter = "updates" | "verlauf" | "dateien";

export const DEAL_REITER: { wert: DealReiter; label: string }[] = [
  { wert: "updates", label: "Updates" },
  { wert: "verlauf", label: "Verlauf" },
  { wert: "dateien", label: "Dateien" },
];

/**
 * Reiterleiste als Pillen. `vorne` setzt weitere Reiter davor (die Inbox ihr
 * „Deal“); `anzahl` steht als Zähler am Reiter „Updates“.
 */
export function ReiterLeiste<T extends string>({
  reiter,
  aktiv,
  onWaehlen,
  anzahl,
  label,
}: {
  reiter: { wert: T; label: string }[];
  aktiv: T;
  onWaehlen: (wert: T) => void;
  anzahl?: number | null;
  label: string;
}) {
  return (
    <div className="upd-reiter" role="tablist" aria-label={label}>
      {reiter.map((r) => (
        <button key={r.wert} type="button" role="tab" aria-selected={aktiv === r.wert} className="upd-reiter-knopf" onClick={() => onWaehlen(r.wert)}>
          {r.label}
          {r.wert === "updates" && anzahl ? <span className="upd-zahl">{anzahl}</span> : null}
        </button>
      ))}
    </div>
  );
}

/** Der Inhalt eines Reiters; alle drei Stellen (Inbox, Leads, Akte) zeigen genau das. */
export function DealReiterInhalt({
  dealId,
  reiter,
  onAnzahl,
  kvVersionAktuell = null,
}: {
  dealId: string;
  reiter: DealReiter;
  onAnzahl?: (anzahl: number) => void;
  kvVersionAktuell?: number | null;
}) {
  if (reiter === "updates") return <UpdatesAnsicht dealId={dealId} onAnzahl={onAnzahl} />;
  if (reiter === "verlauf") return <VerlaufAnsicht dealId={dealId} />;
  return <DateienAnsicht dealId={dealId} kvVersionAktuell={kvVersionAktuell} />;
}

"use client";

import "@/styles/neu-updates.css";

import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { apiAufruf } from "@/components/neu/akte/api";
import { usePortalZiel } from "@/components/neu/portal-ziel";
import { DEAL_REITER, DealReiterInhalt, ReiterLeiste, type DealReiter } from "@/components/neu/updates/deal-reiter";
import { tagKurz } from "@/lib/anzeige";
import type { LeadKarte } from "@/lib/leads-board";

interface Kontext {
  anzahl: Record<string, number>;
  offenId: string | null;
  umschalten: (karte: LeadKarte) => void;
}

const UpdatesKontext = createContext<Kontext | null>(null);

/**
 * Sprechblase mit Zähler auf Karte und Zeile: öffnet das Seitenpanel mit den
 * Updates, ohne die Akte zu öffnen. Stoppt den Zeiger, damit kein Zug beginnt.
 * Außerhalb von `LeadsUpdates` erscheint nichts.
 */
export function UpdatesBlase({ karte }: { karte: LeadKarte }) {
  const k = useContext(UpdatesKontext);
  if (!k) return null;
  const zahl = k.anzahl[karte.id] ?? 0;
  return (
    <button
      type="button"
      className="upd-blase"
      data-updates={karte.id}
      data-zahl={zahl > 0 || undefined}
      aria-pressed={k.offenId === karte.id}
      aria-label={zahl > 0 ? `${karte.name}: ${zahl} ${zahl === 1 ? "Update" : "Updates"} anzeigen` : `${karte.name}: Updates anzeigen`}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        k.umschalten(karte);
      }}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d="M4 5h16v11H9l-5 4z" />
      </svg>
      {zahl > 0 ? zahl : null}
    </button>
  );
}

/** Hält die Zähler je Deal und das offene Seitenpanel für Board, Liste und Handy. */
export function LeadsUpdates({ children }: { children: ReactNode }) {
  const [anzahl, setAnzahl] = useState<Record<string, number>>({});
  const [offen, setOffen] = useState<LeadKarte | null>(null);

  useEffect(() => {
    let aktiv = true;
    void apiAufruf<Record<string, number>>("/api/v1/deals/updates-anzahl").then((r) => {
      // Ohne Zähler bleibt die Sprechblase leer, öffnet aber trotzdem.
      if (aktiv && r.ok) setAnzahl(r.data ?? {});
    });
    return () => {
      aktiv = false;
    };
  }, []);

  const umschalten = useCallback((karte: LeadKarte) => setOffen((alt) => (alt?.id === karte.id ? null : karte)), []);
  const wert = useMemo(() => ({ anzahl, offenId: offen?.id ?? null, umschalten }), [anzahl, offen, umschalten]);

  return (
    <UpdatesKontext.Provider value={wert}>
      {children}
      {offen ? (
        <LeadSeitenpanel
          key={offen.id}
          karte={offen}
          anzahl={anzahl[offen.id] ?? null}
          onAnzahl={(n) => setAnzahl((alt) => (alt[offen.id] === n ? alt : { ...alt, [offen.id]: n }))}
          onSchliessen={() => setOffen(null)}
        />
      ) : null}
    </UpdatesKontext.Provider>
  );
}

/**
 * Seitenpanel rechts über dem Board: Name, Stufe, drei Eckwerte und die
 * Reiter Updates, Verlauf, Dateien. Nicht modal, das Board dahinter bleibt
 * bedienbar; Escape oder das Kreuz schließt und gibt den Fokus an die Sprechblase zurück.
 */
function LeadSeitenpanel({
  karte,
  anzahl,
  onAnzahl,
  onSchliessen,
}: {
  karte: LeadKarte;
  anzahl: number | null;
  onAnzahl: (anzahl: number) => void;
  onSchliessen: () => void;
}) {
  const ziel = usePortalZiel();
  const [reiter, setReiter] = useState<DealReiter>("updates");
  const zuRef = useRef<HTMLButtonElement | null>(null);

  const schliessen = useCallback(() => {
    onSchliessen();
    window.setTimeout(() => document.querySelector<HTMLElement>(`[data-updates="${CSS.escape(karte.id)}"]`)?.focus(), 0);
  }, [karte.id, onSchliessen]);

  useEffect(() => {
    const taste = (e: KeyboardEvent) => {
      // Ein offener Dialog (Foto im Vollbild) nimmt Escape für sich.
      if (e.key === "Escape" && !document.querySelector('[role="dialog"][data-state="open"]')) schliessen();
    };
    document.addEventListener("keydown", taste);
    return () => document.removeEventListener("keydown", taste);
  }, [schliessen]);

  useEffect(() => {
    if (ziel) zuRef.current?.focus();
  }, [ziel]);

  if (!ziel) return null;
  return createPortal(
    <aside className="upd-seite" aria-label={`Updates zu ${karte.name}`}>
      <div className="upd-seite-kopf">
        <button ref={zuRef} type="button" className="upd-seite-zu" aria-label="Panel schließen" onClick={schliessen}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
        <h2>{karte.name}</h2>
        <span className="upd-seite-stufe">{karte.stufe.label}</span>
        <Link href={`/app/leads/${encodeURIComponent(karte.id)}`} className="upd-link">
          Akte öffnen
        </Link>
      </div>
      <dl className="upd-seite-kacheln">
        <div className="upd-seite-kachel">
          <dt>Betrag</dt>
          <dd>{karte.betragText}</dd>
        </div>
        <div className="upd-seite-kachel">
          <dt>Termin</dt>
          <dd>{karte.termin ? tagKurz(karte.termin) : "offen"}</dd>
        </div>
        <div className="upd-seite-kachel">
          <dt>Wartet</dt>
          <dd title={karte.wartet.text || undefined}>{karte.wartet.text || "–"}</dd>
        </div>
      </dl>
      <ReiterLeiste reiter={DEAL_REITER} aktiv={reiter} onWaehlen={setReiter} anzahl={anzahl} label="Ansicht" />
      <DealReiterInhalt dealId={karte.id} reiter={reiter} onAnzahl={onAnzahl} />
    </aside>,
    ziel
  );
}

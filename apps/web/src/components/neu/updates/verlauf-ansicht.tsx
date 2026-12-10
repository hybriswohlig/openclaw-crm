"use client";

import "@/styles/neu-updates.css";

import { useEffect, useMemo, useState } from "react";
import { apiAufruf } from "@/components/neu/akte/api";
import { berlinTag, tagKurz, uhrzeitKurz } from "@/lib/anzeige";
import { VERLAUF_FILTER, type VerlaufArt, type VerlaufEintrag } from "@/lib/updates";

type Zustand = { art: "laden" } | { art: "fehler"; meldung: string } | { art: "fertig"; eintraege: VerlaufEintrag[] };

/** Einträge nach Berliner Tag, in der gegebenen Reihenfolge (neueste zuerst). */
export function nachTagen(eintraege: VerlaufEintrag[]): { tag: string; eintraege: VerlaufEintrag[] }[] {
  const gruppen: { tag: string; eintraege: VerlaufEintrag[] }[] = [];
  for (const e of eintraege) {
    const tag = berlinTag(e.am);
    const letzte = gruppen[gruppen.length - 1];
    if (letzte && letzte.tag === tag) letzte.eintraege.push(e);
    else gruppen.push({ tag, eintraege: [e] });
  }
  return gruppen;
}

/** Protokoll eines Deals: wer hat wann was geändert. Nur lesen, mit Filter. */
export function VerlaufAnsicht({ dealId }: { dealId: string }) {
  const [zustand, setZustand] = useState<Zustand>({ art: "laden" });
  const [filter, setFilter] = useState<VerlaufArt | "alle">("alle");

  useEffect(() => {
    let aktiv = true;
    setZustand({ art: "laden" });
    void apiAufruf<VerlaufEintrag[]>(`/api/v1/deals/${encodeURIComponent(dealId)}/verlauf`).then((r) => {
      if (!aktiv) return;
      setZustand(r.ok ? { art: "fertig", eintraege: r.data ?? [] } : { art: "fehler", meldung: r.message });
    });
    return () => {
      aktiv = false;
    };
  }, [dealId]);

  const gruppen = useMemo(
    () => (zustand.art === "fertig" ? nachTagen(zustand.eintraege.filter((e) => filter === "alle" || e.art === filter)) : []),
    [zustand, filter]
  );

  return (
    <div className="upd-ansicht" aria-label="Verlauf">
      <div className="upd-filter" role="group" aria-label="Verlauf filtern">
        {VERLAUF_FILTER.map((f) => (
          <button key={f.wert} type="button" className="upd-filter-chip" aria-pressed={filter === f.wert} onClick={() => setFilter(f.wert)}>
            {f.label}
          </button>
        ))}
      </div>
      {zustand.art === "laden" ? <p className="upd-leer">Verlauf wird geladen…</p> : null}
      {zustand.art === "fehler" ? (
        <p className="upd-leer" role="alert">
          Verlauf konnte nicht geladen werden. {zustand.meldung}
        </p>
      ) : null}
      {zustand.art === "fertig" && gruppen.length === 0 ? <p className="upd-leer">Keine Einträge in dieser Auswahl.</p> : null}
      {gruppen.map((g) => (
        <section key={g.tag} className="upd-tag" aria-label={tagKurz(g.tag)}>
          <h3 className="upd-tag-titel">{tagKurz(g.tag)}</h3>
          <ul className="upd-verlauf">
            {g.eintraege.map((e) => (
              <li key={e.id} className="upd-verlauf-zeile">
                <i className="upd-punkt" data-art={e.art} aria-hidden="true" />
                <span className="upd-verlauf-text">
                  <span className="upd-verlauf-titel">{e.titel}</span>
                  {e.zusatz ? <span className="upd-verlauf-zusatz">{e.zusatz}</span> : null}
                </span>
                <time dateTime={e.am}>{uhrzeitKurz(e.am)}</time>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

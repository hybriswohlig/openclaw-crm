"use client";

import "@/styles/neu-updates.css";

import { useEffect, useState } from "react";
import { GlassButton } from "@/components/glassyui/glass-button";
import { apiAufruf, jsonAufruf } from "@/components/neu/akte/api";
import { notizDokument, notizText } from "@/components/neu/akte/notiz-text";
import { tagKurz, uhrzeitKurz } from "@/lib/anzeige";
import { kuerzel, verfasserName, type UpdateNotiz } from "@/lib/updates";

type Zustand = { art: "laden" } | { art: "fehler"; meldung: string } | { art: "fertig"; notizen: UpdateNotiz[] };

function sortiert(notizen: UpdateNotiz[]): UpdateNotiz[] {
  return [...notizen].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
}

/**
 * Updates eines Deals: oben das Feld für eine interne Notiz, darunter alle
 * Notizen, neueste zuerst, mit Verfasser, Zeit und Kennzeichen für Bot und
 * System. Dieselbe Ansicht in Inbox, Leads-Panel und Akte. `onAnzahl` meldet
 * die Zahl der Updates nach dem Laden und nach jedem Speichern.
 */
export function UpdatesAnsicht({ dealId, onAnzahl }: { dealId: string; onAnzahl?: (anzahl: number) => void }) {
  const [zustand, setZustand] = useState<Zustand>({ art: "laden" });
  const [text, setText] = useState("");
  const [speichert, setSpeichert] = useState(false);
  const [fehler, setFehler] = useState<string | null>(null);
  const url = `/api/v1/objects/deals/records/${encodeURIComponent(dealId)}/notes`;

  useEffect(() => {
    let aktiv = true;
    setZustand({ art: "laden" });
    setText("");
    setFehler(null);
    void apiAufruf<UpdateNotiz[]>(url).then((r) => {
      if (!aktiv) return;
      if (!r.ok) {
        setZustand({ art: "fehler", meldung: r.message });
        return;
      }
      const notizen = sortiert(r.data ?? []);
      setZustand({ art: "fertig", notizen });
      onAnzahl?.(notizen.length);
    });
    return () => {
      aktiv = false;
    };
    // `onAnzahl` darf sich je Render ändern, ohne neu zu laden.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  async function speichern() {
    const inhalt = text.trim();
    if (inhalt === "" || speichert) return;
    setSpeichert(true);
    setFehler(null);
    const r = await apiAufruf<UpdateNotiz>(url, jsonAufruf("POST", { title: "", content: notizDokument(inhalt) }));
    setSpeichert(false);
    if (!r.ok) {
      setFehler(`Update konnte nicht gespeichert werden. ${r.message}`);
      return;
    }
    setText("");
    // Die Antwort des Speicherns kennt den Namen noch nicht; die Liste lädt ihn beim nächsten Öffnen.
    const neu: UpdateNotiz = { ...r.data, source: r.data.source ?? "mensch", authorName: r.data.authorName ?? "Du" };
    setZustand((z) => {
      const notizen = sortiert([neu, ...(z.art === "fertig" ? z.notizen : [])]);
      onAnzahl?.(notizen.length);
      return { art: "fertig", notizen };
    });
  }

  return (
    <div className="upd-ansicht" aria-label="Updates">
      <div className="upd-neu">
        <label className="upd-neu-label" htmlFor={`update-${dealId}`}>
          Interne Notiz
        </label>
        <textarea
          id={`update-${dealId}`}
          className="upd-feld"
          placeholder="Update schreiben…"
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void speichern();
          }}
          disabled={speichert}
        />
        {fehler ? (
          <p className="upd-fehler" role="alert">
            {fehler}
          </p>
        ) : null}
        <div className="upd-neu-fuss">
          <span className="upd-hinweis">Nur fürs Team sichtbar</span>
          <GlassButton size="sm" onClick={() => void speichern()} disabled={speichert || text.trim() === ""}>
            {speichert ? "Speichert…" : "Speichern"}
          </GlassButton>
        </div>
      </div>

      {zustand.art === "laden" ? <p className="upd-leer">Updates werden geladen…</p> : null}
      {zustand.art === "fehler" ? (
        <p className="upd-leer" role="alert">
          Updates konnten nicht geladen werden. {zustand.meldung}
        </p>
      ) : null}
      {zustand.art === "fertig" && zustand.notizen.length === 0 ? <p className="upd-leer">Noch keine Updates zu diesem Lead.</p> : null}
      {zustand.art === "fertig" && zustand.notizen.length > 0 ? (
        <ul className="upd-liste">
          {zustand.notizen.map((n) => {
            const inhalt = notizText(n.content).trim();
            const name = verfasserName(n);
            return (
              <li key={n.id} className="upd-eintrag">
                <div className="upd-wer">
                  <span className="upd-kreis" data-quelle={n.source} aria-hidden="true">
                    {kuerzel(name)}
                  </span>
                  <b>{name}</b>
                  {n.source !== "mensch" ? (
                    <span className="upd-marke" data-quelle={n.source}>
                      {n.source === "bot" ? "Bot" : "System"}
                    </span>
                  ) : null}
                  <time dateTime={n.createdAt}>
                    {tagKurz(n.createdAt)} · {uhrzeitKurz(n.createdAt)}
                  </time>
                </div>
                {n.title.trim() !== "" ? <p className="upd-titel">{n.title}</p> : null}
                {inhalt !== "" ? <p className="upd-text">{inhalt}</p> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </div>
  );
}

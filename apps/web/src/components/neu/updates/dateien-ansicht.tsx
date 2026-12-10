"use client";

import "@/styles/neu-updates.css";

import { useEffect, useState } from "react";
import { apiAufruf } from "@/components/neu/akte/api";
import { dokumentTyp, kvErsetzt, kvMeta } from "@/components/neu/akte/dokumente-ansicht";
import { anhangUrl, FotoVollbild, istBild, type Foto } from "@/components/neu/akte/fotos-ansicht";
import { tagKurz } from "@/lib/anzeige";
import type { FotoHerkunft } from "@/lib/updates";

interface Dokument {
  id: string;
  documentType: string;
  fileName: string;
  uploadedAt: string;
  kvVersion?: number | null;
}

interface Anhang {
  id: string;
  fileName: string;
  mimeType: string;
  createdAt: string;
  herkunft?: FotoHerkunft;
}

type Zustand =
  | { art: "laden" }
  | { art: "fehler"; meldung: string }
  | { art: "fertig"; dokumente: Dokument[]; fotos: (Foto & { herkunft: FotoHerkunft })[] };

/** Überschrift und Zusatz je Herkunft, in der Reihenfolge der Anzeige. */
export const FOTO_GRUPPEN: { herkunft: FotoHerkunft; titel: string; zusatz: string }[] = [
  { herkunft: "kunde", titel: "Vom Kunden", zusatz: "WhatsApp, E-Mail, Upload fürs Portal" },
  { herkunft: "wir", titel: "Von uns gesendet", zusatz: "zählt nicht fürs Inventar" },
  { herkunft: "intern", titel: "Intern hochgeladen", zusatz: "nur fürs Team" },
];

/**
 * Dateien eines Deals: Dokumente als Liste, Fotos getrennt nach Herkunft.
 * Bilder, die wir zurückgeschickt haben (etwa mit Markierung), stehen für
 * sich; Fotoanalyse und Inventar lesen nur die Kundenfotos.
 */
export function DateienAnsicht({ dealId, kvVersionAktuell = null }: { dealId: string; kvVersionAktuell?: number | null }) {
  const [zustand, setZustand] = useState<Zustand>({ art: "laden" });
  const [offen, setOffen] = useState<Foto | null>(null);

  useEffect(() => {
    let aktiv = true;
    setZustand({ art: "laden" });
    const id = encodeURIComponent(dealId);
    void Promise.all([apiAufruf<Dokument[]>(`/api/v1/deals/${id}/documents`), apiAufruf<Anhang[]>(`/api/v1/deals/${id}/attachments`)]).then(
      ([d, a]) => {
        if (!aktiv) return;
        if (!d.ok || !a.ok) {
          setZustand({ art: "fehler", meldung: !d.ok ? d.message : !a.ok ? a.message : "" });
          return;
        }
        setZustand({
          art: "fertig",
          dokumente: [...(d.data ?? [])].sort((x, y) => Date.parse(y.uploadedAt) - Date.parse(x.uploadedAt)),
          fotos: (a.data ?? [])
            .filter((x) => istBild(x.mimeType))
            .map((x) => ({ id: x.id, name: x.fileName, am: x.createdAt, herkunft: x.herkunft ?? "kunde" })),
        });
      }
    );
    return () => {
      aktiv = false;
    };
  }, [dealId]);

  if (zustand.art === "laden") {
    return (
      <div className="upd-ansicht" aria-label="Dateien">
        <p className="upd-leer">Dateien werden geladen…</p>
      </div>
    );
  }
  if (zustand.art === "fehler") {
    return (
      <div className="upd-ansicht" aria-label="Dateien">
        <p className="upd-leer" role="alert">
          Dateien konnten nicht geladen werden. {zustand.meldung}
        </p>
      </div>
    );
  }

  const { dokumente, fotos } = zustand;
  const neuesterKv = dokumente.find((x) => x.documentType === "quotation")?.id ?? null;

  return (
    <div className="upd-ansicht" aria-label="Dateien">
      <section aria-label="Dokumente">
        <h3 className="upd-abschnitt">Dokumente · {dokumente.length}</h3>
        {dokumente.length === 0 ? (
          <p className="upd-leer">Noch keine Dokumente.</p>
        ) : (
          <ul className="upd-dokumente">
            {dokumente.map((d) => {
              const typ = dokumentTyp(d.documentType);
              return (
                <li key={d.id} className="upd-dokument">
                  <span className="upd-dokument-typ" title={typ.lang}>
                    {typ.kurz}
                  </span>
                  <span className="upd-dokument-text">
                    <span className="upd-dokument-name">{d.fileName}</span>
                    <span className="upd-dokument-meta">
                      {d.documentType === "quotation" ? kvMeta(d) : ""}
                      {tagKurz(d.uploadedAt)}
                      {kvErsetzt(d, neuesterKv, kvVersionAktuell) ? " · ersetzt" : ""}
                    </span>
                  </span>
                  <a
                    className="upd-link"
                    href={`/api/v1/deals/${encodeURIComponent(dealId)}/documents/${d.id}`}
                    target="_blank"
                    rel="noreferrer"
                    aria-label={`${typ.lang} ${d.fileName} öffnen`}
                  >
                    Öffnen
                  </a>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {fotos.length === 0 ? (
        <section aria-label="Fotos">
          <h3 className="upd-abschnitt">Fotos · 0</h3>
          <p className="upd-leer">Noch keine Fotos.</p>
        </section>
      ) : (
        FOTO_GRUPPEN.map((g) => {
          const liste = fotos.filter((f) => f.herkunft === g.herkunft);
          if (liste.length === 0) return null;
          return (
            <section key={g.herkunft} aria-label={g.titel}>
              <h3 className="upd-abschnitt">
                {g.titel} · {liste.length} <span>{g.zusatz}</span>
              </h3>
              <div className="upd-fotos">
                {liste.map((f, i) => (
                  <button
                    key={f.id}
                    type="button"
                    className="upd-foto"
                    onClick={() => setOffen(f)}
                    aria-label={`${g.titel}, Foto ${i + 1} von ${liste.length} öffnen: ${f.name}`}
                  >
                    <img src={anhangUrl(f.id)} alt="" loading="lazy" />
                  </button>
                ))}
              </div>
            </section>
          );
        })
      )}
      {fotos.some((f) => f.herkunft === "wir") ? (
        <p className="upd-hinweis">Zurückgeschickte Bilder bleiben getrennt. Fotoanalyse und Inventar lesen nur die Kundenfotos.</p>
      ) : null}
      <FotoVollbild foto={offen} onClose={() => setOffen(null)} />
    </div>
  );
}

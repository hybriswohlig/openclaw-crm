"use client";

import Link from "next/link";
import { GlassPanel } from "@/components/glassyui/glass-panel";
import { euroText } from "@/lib/anzeige";
import { GELDORT_ART_TEXT, type GeldUebersicht } from "@/lib/geldorte";
import { bestandAnzeige, orteNachFirma } from "./geld-logik";

/**
 * Reiter „Übersicht“: je Firma ein Panel mit einer Karte je Geldort (Name,
 * Art, „liegt bei …“, Bestand groß; Inhaber im Minus als „Firma schuldet
 * <Geldort> X“). Klick auf eine Karte zeigt die Bewegungen dieses Orts.
 * Darunter die Kennzahlen „Offen an Mitarbeiter“ und „Schuld an Inhaber“
 * (immer über alle Firmen, so liefert sie die Route). Texte neutral, das Büro
 * liest mit. `daten` null: Ladebild.
 */
export function GeldUebersichtAnsicht({
  daten,
  firma,
  onGeldort,
  onBezahlen,
}: {
  daten: GeldUebersicht | null;
  firma: string | null;
  onGeldort: (id: string) => void;
  onBezahlen: () => void;
}) {
  if (!daten) {
    return (
      <div className="gs-firmen-liste" aria-busy="true" aria-label="Bestände werden geladen">
        <GlassPanel variant="panel" className="gs-panel">
          <span className="lg-skeleton gs-skelett-titel" />
          <div className="gs-karten">
            {Array.from({ length: 4 }, (_, i) => (
              <span key={i} className="lg-skeleton gs-skelett-karte" />
            ))}
          </div>
        </GlassPanel>
        <div className="gs-kennzahlen">
          <span className="lg-skeleton gs-skelett-zahl" />
          <span className="lg-skeleton gs-skelett-zahl" />
        </div>
      </div>
    );
  }

  const gruppen = orteNachFirma(daten.orte, daten.firmen, firma);
  const schuld = daten.inhaberSchuldCents;

  return (
    <div className="gs-firmen-liste">
      {gruppen.length === 0 ? (
        <GlassPanel variant="panel" className="gs-panel">
          <p className="gs-leer">
            {firma
              ? "Für diese Firma gibt es noch keinen Geldort. "
              : "Noch keine Geldorte angelegt. "}
            Geldorte legt ein Admin unter <Link href="/app/einstellungen#geld">Einstellungen › Geld</Link> an.
          </p>
        </GlassPanel>
      ) : (
        gruppen.map((g) => (
          <GlassPanel key={g.firmaId} variant="panel" className="gs-panel" role="region" aria-labelledby={`gs-firma-${g.firmaId}`}>
            <header className="gs-panel-kopf">
              <h2 id={`gs-firma-${g.firmaId}`}>{g.firmaName}</h2>
              <span className="gs-panel-wert">zusammen {euroText(g.summeCents)}</span>
            </header>
            <ul className="gs-karten">
              {g.orte.map((o) => {
                const b = bestandAnzeige(o);
                const meta = [GELDORT_ART_TEXT[o.art], o.liegtBei ? `liegt bei ${o.liegtBei}` : null].filter(Boolean).join(" · ");
                return (
                  <li key={o.id}>
                    <button
                      type="button"
                      className="gs-karte"
                      data-ton={b.ton ?? undefined}
                      onClick={() => onGeldort(o.id)}
                      aria-label={`${o.name}, ${meta}, ${b.text}. Bewegungen zeigen`}
                    >
                      <span className="gs-karte-name">{o.name}</span>
                      <span className="gs-karte-meta">{meta}</span>
                      <span className="gs-karte-bestand">{b.text}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          </GlassPanel>
        ))
      )}

      <ul className="gs-kennzahlen" aria-label="Kennzahlen">
        <li className="gs-kennzahl">
          <span className="gs-kennzahl-titel">Offen an Mitarbeiter</span>
          <b className="gs-kennzahl-wert">{euroText(daten.offeneLoehneCents)}</b>
          <span className="gs-kennzahl-hinweis">
            Lohn, Spritgeld, Auslagen und Altsaldo, je Person und Firma.
            {firma ? " Über alle Firmen." : null}{" "}
            {daten.offeneLoehneCents > 0 ? (
              <button type="button" className="gs-link-knopf" onClick={onBezahlen}>
                Jetzt bezahlen
              </button>
            ) : (
              "Alles bezahlt."
            )}
          </span>
        </li>
        <li className="gs-kennzahl" data-ton={schuld > 0 ? "gold" : undefined}>
          <span className="gs-kennzahl-titel">Schuld an Inhaber</span>
          <b className="gs-kennzahl-wert">{euroText(schuld)}</b>
          <span className="gs-kennzahl-hinweis">
            {schuld > 0 ? "Privat ausgelegt. Zurück geht es per Umbuchung „Rückzahlung an Inhaber“." : "Nichts privat ausgelegt."}
            {firma ? " Über alle Firmen." : null}
          </span>
        </li>
      </ul>
    </div>
  );
}

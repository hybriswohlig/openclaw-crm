"use client";

import "@/styles/neu-akte-dock.css";
import "@/styles/neu-geld.css";

import { useId, useRef, useState } from "react";
import { toast } from "sonner";
import { GlassButton } from "@/components/glassyui/glass-button";
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/glassyui/glass-dialog";
import { apiAufruf, jsonAufruf } from "@/components/neu/akte/api";
import { euroText } from "@/lib/anzeige";
import type { ImportVorschau } from "@/services/geld-import";
import { ART_IMPORT_TEXT, dateiAlsText, importHinweis, importZusammenfassung } from "./import-logik";

type Stand = { art: "leer" } | { art: "pruefen" } | { art: "vorschau"; csv: string; vorschau: ImportVorschau } | { art: "buchen"; csv: string; vorschau: ImportVorschau };

/**
 * Import der Geldbewegungen (Lohn P1b, Entwurf 5.3): Vorlage herunterladen,
 * ausgefüllte CSV wählen, Vorschau mit Fehlern je Zeile. Gebucht wird erst
 * nach Bestätigung, alles oder nichts; schon importierte Zeilen werden
 * übersprungen.
 */
export function ImportDialog({ portalZiel, onFertig, onSchliessen }: { portalZiel?: HTMLElement; onFertig: () => void; onSchliessen: () => void }) {
  const id = useId();
  const [stand, setStand] = useState<Stand>({ art: "leer" });
  const [fehler, setFehler] = useState<string | null>(null);
  const [dateiName, setDateiName] = useState<string | null>(null);
  const feld = useRef<HTMLInputElement | null>(null);
  const beschaeftigt = stand.art === "pruefen" || stand.art === "buchen";

  async function dateiWaehlen(datei: File | undefined) {
    if (!datei) return;
    setFehler(null);
    setDateiName(datei.name);
    setStand({ art: "pruefen" });
    let csv: string;
    try {
      csv = await dateiAlsText(datei);
    } catch {
      setStand({ art: "leer" });
      return setFehler("Die Datei ließ sich nicht lesen.");
    } finally {
      // Feld leeren: dieselbe, korrigierte Datei unter gleichem Namen löst sonst kein „change“ aus (W4).
      if (feld.current) feld.current.value = "";
    }
    const r = await apiAufruf<ImportVorschau>("/api/v1/geld/import", jsonAufruf("POST", { aktion: "pruefen", csv }));
    if (!r.ok) {
      setStand({ art: "leer" });
      return setFehler(r.message);
    }
    setStand({ art: "vorschau", csv, vorschau: r.data });
  }

  async function buchen() {
    if (stand.art !== "vorschau" || !stand.vorschau.ok) return;
    const { csv, vorschau } = stand;
    setStand({ art: "buchen", csv, vorschau });
    setFehler(null);
    const r = await apiAufruf<{ gebucht: number; uebersprungen: number }>(
      "/api/v1/geld/import",
      jsonAufruf("POST", { aktion: "buchen", csv, pruefcode: vorschau.pruefcode }),
    );
    if (!r.ok) {
      setStand({ art: "vorschau", csv, vorschau });
      return setFehler(r.message);
    }
    toast.success(r.data.gebucht === 1 ? "1 Buchung importiert." : `${r.data.gebucht} Buchungen importiert.`);
    onFertig();
  }

  const vorschau = stand.art === "vorschau" || stand.art === "buchen" ? stand.vorschau : null;

  return (
    <GlassDialog open onOpenChange={(o) => !o && !beschaeftigt && onSchliessen()}>
      <GlassDialogContent container={portalZiel} closeLabel="Schließen" className="gs-dialog gs-dialog-breit">
        <GlassDialogTitle className="akte-dialog-titel">Import</GlassDialogTitle>
        <GlassDialogDescription className="akte-dialog-text">
          Vorlage herunterladen, in Excel ausfüllen und als CSV speichern. Eine Zeile je Buchung: Einnahme, Ausgabe, Auszahlung oder Umbuchung. Bei einer
          Ausgabe auf mehrere Aufträge die Aufträge mit Komma trennen, der Betrag wird gleichmäßig verteilt.
        </GlassDialogDescription>

        <div className="gs-summe-zeile">
          <a className="gs-link-knopf" href="/api/v1/geld/import/vorlage" download>
            Vorlage herunterladen
          </a>
        </div>

        <div className="akte-dialog-feld">
          <span id={`${id}-datei`}>Ausgefüllte Datei (CSV)</span>
          <div className="gs-beleg">
            {/* Eigener Knopf statt des Browsertexts („Choose File“), das Feld selbst ist versteckt (K11). */}
            <input
              ref={feld}
              id={`${id}-feld`}
              className="gs-datei-versteckt"
              type="file"
              accept=".csv,text/csv"
              aria-labelledby={`${id}-datei`}
              onChange={(e) => void dateiWaehlen(e.target.files?.[0])}
              disabled={beschaeftigt}
            />
            <GlassButton type="button" size="sm" variant="ghost" onClick={() => feld.current?.click()} disabled={beschaeftigt} aria-describedby={`${id}-datei`}>
              {dateiName ? "Andere Datei wählen" : "Datei wählen"}
            </GlassButton>
            {stand.art === "pruefen" ? <span>Wird geprüft …</span> : dateiName ? <span>{dateiName}</span> : null}
          </div>
        </div>

        {vorschau ? (
          <section aria-labelledby={`${id}-vorschau`}>
            <h3 className="gs-liste-titel" id={`${id}-vorschau`}>
              Vorschau{dateiName ? `: ${dateiName}` : ""}
              <span>{importZusammenfassung(vorschau)}</span>
            </h3>
            {vorschau.dateiFehler.map((f) => (
              <p key={f} className="akte-dialog-fehler" role="alert">
                {f}
              </p>
            ))}
            {vorschau.zeilen.length > 0 ? (
              <ul className="gs-import-liste">
                {vorschau.zeilen.map((z) => (
                  <li key={z.nr} className="gs-import-zeile" data-fehler={z.fehler.length > 0 || undefined} data-alt={z.schonImportiert || undefined}>
                    <span className="gs-import-nr">Zeile {z.nr}</span>
                    <span className="gs-import-text">
                      <b>
                        {z.art ? ART_IMPORT_TEXT[z.art] : "Unbekannt"}
                        {z.datum ? ` · ${z.datum.slice(8, 10)}.${z.datum.slice(5, 7)}.${z.datum.slice(0, 4)}` : ""}
                      </b>
                      {z.text ? <span>{z.text}</span> : null}
                      {z.fehler.map((f) => (
                        <span key={f} className="gs-import-fehler">
                          {f}
                        </span>
                      ))}
                      {(z.warnungen ?? []).map((w) => (
                        <span key={w} className="gs-import-warnung">
                          {w}
                        </span>
                      ))}
                      {z.schonImportiert ? <span className="gs-marke">schon importiert, wird übersprungen</span> : null}
                    </span>
                    <span className="gs-import-betrag">{z.betragCents !== null ? euroText(z.betragCents) : ""}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            {importHinweis(vorschau) ? (
              <p className="akte-dialog-hilfe" id={`${id}-sperre`}>
                {importHinweis(vorschau)}
              </p>
            ) : null}
          </section>
        ) : null}

        {fehler ? (
          <p className="akte-dialog-fehler" role="alert">
            {fehler}
          </p>
        ) : null}
        <div className="akte-dialog-knoepfe">
          <GlassButton type="button" variant="ghost" onClick={onSchliessen} disabled={beschaeftigt}>
            Abbrechen
          </GlassButton>
          <GlassButton
            type="button"
            onClick={() => void buchen()}
            disabled={!vorschau?.ok || beschaeftigt}
            aria-busy={stand.art === "buchen" || undefined}
            aria-describedby={vorschau && !vorschau.ok ? `${id}-sperre` : undefined}
          >
            {stand.art === "buchen" ? "Wird gebucht …" : vorschau?.ok ? `${vorschau.neu} ${vorschau.neu === 1 ? "Zeile" : "Zeilen"} buchen` : "Buchen"}
          </GlassButton>
        </div>
      </GlassDialogContent>
    </GlassDialog>
  );
}

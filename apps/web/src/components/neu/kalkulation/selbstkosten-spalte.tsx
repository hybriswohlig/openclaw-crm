"use client";

import "@/styles/neu-kalk-kosten.css";

import { useState } from "react";
import { GlassPanel } from "@/components/glassyui/glass-panel";
import { usePortalZiel } from "@/components/neu/portal-ziel";
import type {
  AnpassungAnsicht,
  GrundlageAnsichtZeile,
  GrundlageFeld,
  KalkulationsAnsicht,
  SelbstkostenAnsicht,
  SelbstkostenGruppe,
} from "@/lib/kalkulations-ansicht";
import { euro } from "@/components/neu/akte/format";
import { EinsatzForm } from "./einsatz-form";
import { AnpassungDialog, type AnpassungStart } from "./anpassung-dialog";
import { EingabeDialog } from "./eingabe-dialog";
import { FahrtDialog } from "./fahrt-dialog";
import type { KalkKontext } from "./kalk-seite";
import { KostenGruppeZeile, KostenUnterzeile, postenKeyFuer, unterzeileUebersteuerbar } from "./kostenzeile";
import { MaterialChip, ZeitpostenChips } from "./zeitposten-chips";

/** Übersteuerbare Kostenzeilen (Gruppen und echte Unterzeilen) für die Auswahl im Dialog. */
export function uebersteuerbareZeilen(s: SelbstkostenAnsicht): { key: string; label: string }[] {
  const liste: { key: string; label: string }[] = [];
  for (const g of s.gruppen) {
    const k = postenKeyFuer(g);
    if (k) liste.push({ key: k, label: g.label });
    for (const u of g.unterzeilen) if (unterzeileUebersteuerbar(u)) liste.push({ key: u.key, label: `${g.label} · ${u.label}` });
  }
  return liste;
}

/**
 * Mittlere Spalte „Selbstkosten“ (Spec 3.6): Gruppen mit Formel, Unterzeilen
 * eingerückt, Zeitposten-Chips unter Arbeit, Materialposten unter Material,
 * Zwischensumme, Gemeinkosten und Risiko, Versicherung, Selbstkosten. Klick
 * auf eine Zeile öffnet den Anpassungs-Dialog.
 */
export function SelbstkostenSpalte({
  selbstkosten,
  vorlagen,
  anpassungen,
  felder,
  kontext,
  fahrtZeile,
}: {
  /** Plan 15: Grundlage-Zeile „Fahrzeiten“ für „Fahrzeiten ändern“ aus dem Popup */
  fahrtZeile?: GrundlageAnsichtZeile;
  selbstkosten: SelbstkostenAnsicht;
  vorlagen: KalkulationsAnsicht["zeitpostenVorlagen"];
  anpassungen: AnpassungAnsicht[];
  felder: GrundlageFeld[];
  kontext: KalkKontext;
}) {
  const [dialog, setDialog] = useState<AnpassungStart | null>(null);
  /** Plan 15 (Bauteil 12): Routen-Popup der Fahrt, `start` = hervorgehobene Strecke */
  const [fahrtPopup, setFahrtPopup] = useState<{ start: string | null } | null>(null);
  const [fahrzeitenDialog, setFahrzeitenDialog] = useState(false);
  const portalZiel = usePortalZiel();
  const beschaeftigt = kontext.laeuft !== null;
  const zeilen = uebersteuerbareZeilen(selbstkosten);
  const hatMaterial = selbstkosten.gruppen.some((g) => g.key === "material");

  // Übersteuert wird nur die Hauptzeile der Gruppe: der Dialog zeigt deren Betrag und Namen, nicht die Gruppensumme (I3).
  const gruppeKlick = (g: SelbstkostenGruppe) => {
    const k = postenKeyFuer(g);
    if (!k) return;
    const betragCent = g.postenBetragCent ?? g.betragCent;
    setDialog({ art: "zeile", key: k, label: g.postenLabel ?? g.label, aktuell: `${euro(betragCent)}${g.formel ? ` (${g.formel})` : ""}` });
  };

  return (
    <GlassPanel variant="panel" className="kalk-panel" aria-label="Selbstkosten">
      <div className="kalk-panel-kopf">
        <div>
          <h2 className="kalk-panel-titel">Selbstkosten</h2>
          <p className="kalk-panel-unter">Was uns der Auftrag kostet, Zeile für Zeile.</p>
        </div>
        {selbstkosten.tarifText ? <span className="kalk-panel-rechts">{selbstkosten.tarifText}</span> : null}
      </div>

      {selbstkosten.gruppen.length === 0 ? (
        <p className="kalk-kette-leer">Noch keine Kostenzeilen. Sobald der Rechner geantwortet hat, steht hier die Kette.</p>
      ) : (
        <div className="kalk-kette">
          {selbstkosten.gruppen.map((g) => (
            <div key={g.key} role="group" aria-label={g.label}>
              <KostenGruppeZeile
                gruppe={g}
                beschaeftigt={beschaeftigt}
                onKlick={g.key === "fahrt" && selbstkosten.fahrt ? () => setFahrtPopup({ start: null }) : postenKeyFuer(g) ? gruppeKlick : undefined}
              />
              {g.unterzeilen.map((u) => (
                <KostenUnterzeile
                  key={u.key}
                  zeile={u}
                  beschaeftigt={beschaeftigt}
                  onKlick={
                    u.key.startsWith("fahrt.") && selbstkosten.fahrt
                      ? () => setFahrtPopup({ start: u.key === "fahrt.rechnung" ? null : u.key.slice("fahrt.".length) })
                      : u.key.startsWith("zeitposten.")
                      ? () => setDialog({ art: "zeitposten", key: u.key.slice("zeitposten.".length), bezeichnung: u.label.split(" · ")[0] })
                      : unterzeileUebersteuerbar(u)
                        ? () => setDialog({ art: "zeile", key: u.key, label: `${g.label} · ${u.label}`, aktuell: u.wert })
                        : undefined
                  }
                />
              ))}
              {g.key === "arbeit" || g.key === "personal.arbeit" ? (
                <ZeitpostenChips
                  vorlagen={vorlagen}
                  beschaeftigt={beschaeftigt}
                  onVorlage={(v) => setDialog({ art: "zeitposten", bezeichnung: v.bezeichnung, minuten: v.minuten })}
                  onEigener={() => setDialog({ art: "zeitposten" })}
                />
              ) : null}
              {g.key === "arbeit" && selbstkosten.einsatz ? (
                <EinsatzForm
                  key={`${selbstkosten.einsatz.personen}-${selbstkosten.einsatz.stunden}-${selbstkosten.einsatz.aktiv}`}
                  einsatz={selbstkosten.einsatz}
                  kontext={kontext}
                  beschaeftigt={beschaeftigt}
                />
              ) : null}
              {g.key === "material" ? <MaterialChip beschaeftigt={beschaeftigt} onKlick={() => setDialog({ art: "material_frei" })} /> : null}
            </div>
          ))}
          {!hatMaterial ? <MaterialChip beschaeftigt={beschaeftigt} onKlick={() => setDialog({ art: "material_frei" })} /> : null}
          {!selbstkosten.gruppen.some((g) => g.key === "arbeit") && selbstkosten.einsatz ? (
            <EinsatzForm einsatz={selbstkosten.einsatz} kontext={kontext} beschaeftigt={beschaeftigt} />
          ) : null}

          <div className="kalk-summe">
            <span>Zwischensumme</span>
            <span>{euro(selbstkosten.zwischensummeCent)}</span>
          </div>
          {selbstkosten.gemeinkosten ? (
            <div className="kalk-ku">
              <span>Gemeinkosten und Risiko {selbstkosten.gemeinkosten.prozent} % · Büro, Ausfall, Schäden</span>
              <span className="kalk-ku-a">{euro(selbstkosten.gemeinkosten.betragCent)}</span>
            </div>
          ) : null}
          {selbstkosten.versicherungCent !== null ? (
            <div className="kalk-ku">
              <span>Transportversicherung pauschal</span>
              <span className="kalk-ku-a">{euro(selbstkosten.versicherungCent)}</span>
            </div>
          ) : null}
          <div className="kalk-summe" data-gross="">
            <span>Selbstkosten</span>
            <span>{euro(selbstkosten.selbstkostenCent)}</span>
          </div>
          <p className="kalk-kette-hinweis">
            Jede Zeile lässt sich überschreiben. Überschriebene Zeilen bleiben gold markiert und tragen Name, Zeit und Grund.
          </p>
        </div>
      )}

      {fahrtPopup && selbstkosten.fahrt ? (
        <FahrtDialog
          dealId={kontext.dealId}
          versionNr={kontext.versionNr}
          fahrt={selbstkosten.fahrt}
          start={fahrtPopup.start}
          portalZiel={portalZiel}
          onSchliessen={() => setFahrtPopup(null)}
          onFahrzeitenAendern={
            fahrtZeile && !beschaeftigt
              ? () => {
                  setFahrtPopup(null);
                  setFahrzeitenDialog(true);
                }
              : undefined
          }
          onFahrtzeileAendern={
            !beschaeftigt
              ? () => {
                  const g = selbstkosten.gruppen.find((x) => x.key === "fahrt");
                  setFahrtPopup(null);
                  if (g) gruppeKlick(g);
                }
              : undefined
          }
        />
      ) : null}
      {fahrzeitenDialog && fahrtZeile ? (
        <EingabeDialog zeile={fahrtZeile} kontext={kontext} portalZiel={portalZiel} onSchliessen={() => setFahrzeitenDialog(false)} />
      ) : null}
      {dialog ? (
        <AnpassungDialog
          start={dialog}
          zeilen={zeilen}
          felder={felder}
          anpassungen={anpassungen}
          kontext={kontext}
          portalZiel={portalZiel}
          onSchliessen={() => setDialog(null)}
        />
      ) : null}
    </GlassPanel>
  );
}

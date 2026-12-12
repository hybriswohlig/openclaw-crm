"use client";

import "@/styles/neu-akte-dock.css";
import "@/styles/neu-geld.css";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { GlassButton } from "@/components/glassyui/glass-button";
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/glassyui/glass-dialog";
import { euroText } from "@/lib/anzeige";
import { berlinDateString } from "@/lib/berlin-date";
import { centsToEuroInputValue, eurosToCents } from "@/lib/work-ui";
import { alleOrteLaden, umbuchungBuchen, useGeldStamm, type GeldStamm } from "./geld-api";
import { OrtAuswahl, StammHinweis } from "./geld-felder";
import { umbuchungHilfe, UMBUCHUNG_WAHL, umbuchungVorbelegung, type UmbuchungWahl } from "./geld-logik";

const AUSSEN = "außerhalb (Einlage oder Entnahme)";

/**
 * Umbuchung zwischen Geldorten (P1a, Task 10): Art, von, nach, Betrag,
 * Datum, Notiz. Die Art belegt von und nach vor (Abhebung: Bank → Barkasse
 * der Firma im Filter). Eine leere Seite heißt „außerhalb“ (Einlage,
 * Entnahme). Bei der Bargeldabgabe bietet „Von“ auch stillgelegte Orte der
 * Art `person` an (der Server erlaubt dort eine stillgelegte Quelle). Schreibt
 * über `POST /api/v1/geld/umbuchung`; Fehler der Route bleiben im Dialog.
 */
/** Vorbelegung von außen, etwa „Ausgleich buchen“ aus der Verrechnung (P4). */
export interface UmbuchungVorbelegt {
  art: UmbuchungWahl;
  vonId: string;
  nachId: string;
  betragCents: number | null;
  notiz?: string;
}

export function UmbuchungDialog({
  firma,
  stamm,
  vorbelegt,
  portalZiel,
  onFertig,
  onSchliessen,
}: {
  firma?: string;
  stamm?: GeldStamm;
  vorbelegt?: UmbuchungVorbelegt;
  portalZiel?: HTMLElement;
  onFertig: () => void;
  onSchliessen: () => void;
}) {
  const zustand = useGeldStamm(stamm);
  const [beschaeftigt, setBeschaeftigt] = useState(false);
  return (
    <GlassDialog open onOpenChange={(o) => !o && !beschaeftigt && onSchliessen()}>
      <GlassDialogContent container={portalZiel} closeLabel="Schließen" className="gs-dialog">
        <GlassDialogTitle className="akte-dialog-titel">Umbuchung</GlassDialogTitle>
        <GlassDialogDescription className="akte-dialog-text">Geld wandert von einem Geldort zum anderen.</GlassDialogDescription>
        {zustand.art === "fertig" ? (
          <Formular
            stamm={zustand.stamm}
            firma={firma ?? null}
            vorbelegt={vorbelegt ?? null}
            beschaeftigt={beschaeftigt}
            setBeschaeftigt={setBeschaeftigt}
            onFertig={onFertig}
            onSchliessen={onSchliessen}
          />
        ) : (
          <StammHinweis zustand={zustand} />
        )}
      </GlassDialogContent>
    </GlassDialog>
  );
}

function Formular({
  stamm,
  firma,
  vorbelegt,
  beschaeftigt,
  setBeschaeftigt,
  onFertig,
  onSchliessen,
}: {
  stamm: GeldStamm;
  firma: string | null;
  vorbelegt: UmbuchungVorbelegt | null;
  beschaeftigt: boolean;
  setBeschaeftigt: (b: boolean) => void;
  onFertig: () => void;
  onSchliessen: () => void;
}) {
  const [art, setArt] = useState<UmbuchungWahl>(vorbelegt?.art ?? "abhebung");
  const start = vorbelegt ?? umbuchungVorbelegung("abhebung", stamm.orte, firma);
  const [vonId, setVonId] = useState(start.vonId);
  const [nachId, setNachId] = useState(start.nachId);
  const [betrag, setBetrag] = useState(() => (vorbelegt?.betragCents ? centsToEuroInputValue(vorbelegt.betragCents) : ""));
  const [datum, setDatum] = useState(() => berlinDateString());
  const [notiz, setNotiz] = useState(vorbelegt?.notiz ?? "");
  const [fehler, setFehler] = useState<string | null>(null);
  const laeuft = useRef(false);
  // Stillgelegte Personen-Orte für die Bargeldabgabe, einmal nachgeladen; ein Fehler lässt sie nur weg.
  const [stillePersonen, setStillePersonen] = useState<{ id: string; firmaId: string; name: string }[] | null>(null);

  useEffect(() => {
    if (art !== "abgabe" || stillePersonen !== null) return;
    let aktiv = true;
    void alleOrteLaden().then((r) => {
      if (!aktiv) return;
      const liste = r.ok && Array.isArray(r.data) ? r.data : [];
      setStillePersonen(
        liste.filter((o) => !o.aktiv && o.art === "person").map((o) => ({ id: o.id, firmaId: o.operatingCompanyId, name: o.name })),
      );
    });
    return () => {
      aktiv = false;
    };
  }, [art, stillePersonen]);

  const stillgelegt = art === "abgabe" ? (stillePersonen ?? []) : [];
  const ort = (id: string) => stamm.orte.find((o) => o.id === id) ?? null;
  const ortName = (id: string) => ort(id)?.name ?? stillgelegt.find((o) => o.id === id)?.name ?? null;
  const betragCents = eurosToCents(betrag);

  function artWaehlen(a: UmbuchungWahl) {
    setArt(a);
    const v = umbuchungVorbelegung(a, stamm.orte, firma);
    setVonId(v.vonId);
    setNachId(v.nachId);
    setFehler(null);
  }

  async function speichern(e: React.FormEvent) {
    e.preventDefault();
    if (laeuft.current) return;
    if (betragCents === null || betragCents <= 0) return setFehler("Bitte einen Betrag größer 0 eingeben, etwa 500,00.");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(datum)) return setFehler("Bitte ein Datum wählen.");
    if (!vonId && !nachId) return setFehler("Wähl mindestens einen Geldort, von oder nach.");
    if (vonId && vonId === nachId) return setFehler("Von und nach müssen verschiedene Geldorte sein.");
    if (art === "firmenausgleich") {
      const a = ort(vonId);
      const b = ort(nachId);
      if (!a || !b) return setFehler("Für den Ausgleich brauchst du beide Geldorte.");
      if (a.firmaId === b.firmaId) return setFehler("Ein Ausgleich geht nur zwischen Geldorten verschiedener Firmen.");
    }
    setFehler(null);
    laeuft.current = true;
    setBeschaeftigt(true);
    const r = await umbuchungBuchen({
      art,
      datum,
      betragCents,
      vonGeldortId: vonId || null,
      nachGeldortId: nachId || null,
      notiz: notiz.trim() || null,
    });
    laeuft.current = false;
    setBeschaeftigt(false);
    if (!r.ok) return setFehler(r.message);
    toast.success("Umbuchung gebucht.");
    onFertig();
  }

  const von = vonId ? ortName(vonId) : null;
  const nach = nachId ? ortName(nachId) : null;
  const vorschau =
    betragCents !== null && betragCents > 0 && (von || nach)
      ? `${euroText(betragCents)} von ${von ?? "außerhalb"} nach ${nach ?? "außerhalb"}`
      : null;

  return (
    <form onSubmit={(e) => void speichern(e)} noValidate>
      <label className="akte-dialog-feld">
        Art
        <select className="lg-input" value={art} onChange={(e) => artWaehlen(e.target.value as UmbuchungWahl)} disabled={beschaeftigt}>
          {UMBUCHUNG_WAHL.map((a) => (
            <option key={a.art} value={a.art}>
              {a.text}
            </option>
          ))}
        </select>
        <span className="akte-dialog-hilfe">{umbuchungHilfe(art, nach)}</span>
      </label>
      <div className="akte-dialog-zeile">
        <label className="akte-dialog-feld">
          Von
          <OrtAuswahl
            orte={stamm.orte}
            firmen={stamm.firmen}
            wert={vonId}
            onWert={setVonId}
            leer={AUSSEN}
            stillgelegt={stillgelegt}
            disabled={beschaeftigt}
          />
        </label>
        <label className="akte-dialog-feld">
          Nach
          <OrtAuswahl orte={stamm.orte} firmen={stamm.firmen} wert={nachId} onWert={setNachId} leer={AUSSEN} disabled={beschaeftigt} />
        </label>
      </div>
      <div className="akte-dialog-zeile">
        <label className="akte-dialog-feld">
          Betrag in Euro
          <input
            className="lg-input"
            type="text"
            inputMode="decimal"
            value={betrag}
            onChange={(e) => setBetrag(e.target.value)}
            placeholder="0,00"
            autoComplete="off"
            disabled={beschaeftigt}
          />
        </label>
        <label className="akte-dialog-feld">
          Datum
          <input className="lg-input" type="date" value={datum} onChange={(e) => setDatum(e.target.value)} disabled={beschaeftigt} required />
        </label>
      </div>
      <label className="akte-dialog-feld">
        Notiz
        <textarea
          className="lg-input lg-textarea"
          rows={2}
          maxLength={500}
          value={notiz}
          onChange={(e) => setNotiz(e.target.value)}
          placeholder={art === "sonstiges" ? "Worum geht es?" : "Optional"}
          disabled={beschaeftigt}
        />
      </label>
      {vorschau ? <p className="akte-dialog-info">{vorschau}</p> : null}
      {fehler ? (
        <p className="akte-dialog-fehler" role="alert">
          {fehler}
        </p>
      ) : null}
      <div className="akte-dialog-knoepfe">
        <GlassButton type="button" variant="ghost" onClick={onSchliessen} disabled={beschaeftigt}>
          Abbrechen
        </GlassButton>
        <GlassButton type="submit" disabled={beschaeftigt} aria-busy={beschaeftigt || undefined}>
          {beschaeftigt ? "Wird gebucht …" : "Buchen"}
        </GlassButton>
      </div>
    </form>
  );
}

"use client";

import { useState } from "react";
import { toast } from "sonner";
import { GlassButton } from "@/components/glassyui/glass-button";
import { einsatzGrund, type EinsatzFest } from "@/lib/einsatz-fest";
import type { EinsatzFormular } from "@/lib/kalkulations-ansicht";
import type { KalkKontext } from "./kalk-seite";

const ZAHL = new Intl.NumberFormat("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * Einsatz fest vorgeben: Personen, Stunden je Person, Fahrzeuge, Tage.
 * Ein Klick speichert die Vorgabe. Der Rechnerwert bleibt nur ein Hinweis.
 */
export function EinsatzForm({
  einsatz,
  kontext,
  beschaeftigt,
}: {
  einsatz: EinsatzFormular;
  kontext: KalkKontext;
  beschaeftigt: boolean;
}) {
  const [personen, setPersonen] = useState(String(einsatz.personen));
  const [stunden, setStunden] = useState(String(einsatz.stunden).replace(".", ","));
  const [tage, setTage] = useState(String(einsatz.tage));
  const [puffer, setPuffer] = useState(einsatz.puffer);
  const [fahrzeuge, setFahrzeuge] = useState<string[]>(einsatz.fahrzeuge);
  const [laeuft, setLaeuft] = useState(false);
  const aus = beschaeftigt || laeuft;

  function umschalten(key: string) {
    setFahrzeuge((aktuell) => (aktuell.includes(key) ? aktuell.filter((k) => k !== key) : [...aktuell, key]));
  }

  async function speichern() {
    const wert: EinsatzFest = {
      personen: Number(personen.replace(",", ".")),
      stunden: Number(stunden.replace(",", ".")),
      tage: Number(tage.replace(",", ".")),
      puffer,
      fahrzeuge,
    };
    const namen = einsatz.wahl.filter((g) => fahrzeuge.includes(g.key)).map((g) => g.name);
    setLaeuft(true);
    const r = await kontext.uebersteuern([{ art: "einsatz", key: "fest", wert, grund: einsatzGrund(wert, namen) }]);
    setLaeuft(false);
    if (!r.ok) toast.error("Einsatz konnte nicht gespeichert werden.", { description: r.message });
  }

  async function aufheben() {
    setLaeuft(true);
    await kontext.uebersteuern([{ art: "einsatz", key: "fest", wert: null, grund: "Einsatz-Vorgabe aufgehoben" }]);
    setLaeuft(false);
  }

  return (
    <form
      className="kalk-preis-eingabe"
      onSubmit={(e) => {
        e.preventDefault();
        void speichern();
      }}
    >
      <p className="kalk-preis-eingabe-titel">Einsatz fest vorgeben</p>
      {einsatz.schaetzung ? (
        <p className="kalk-marge-warnung" role="status">
          {einsatz.schaetzung} Die Arbeitsstunden des Rechners sind eine Schätzung.
        </p>
      ) : null}
      {einsatz.hinweis ? (
        <p className="kalk-marge-warnung" role="status">
          {einsatz.hinweis}
        </p>
      ) : null}
      <div className="kalk-preis-eingabe-zeile">
        <label>
          Personen
          <input className="lg-input" inputMode="numeric" value={personen} disabled={aus} onChange={(e) => setPersonen(e.target.value)} />
        </label>
        <label>
          Stunden je Person
          <input className="lg-input" inputMode="decimal" value={stunden} disabled={aus} onChange={(e) => setStunden(e.target.value)} />
        </label>
        <label>
          Tage
          <input className="lg-input" inputMode="numeric" value={tage} disabled={aus} onChange={(e) => setTage(e.target.value)} />
        </label>
      </div>
      {einsatz.wahl.length > 0 ? (
        <div className="kalk-preis-eingabe-zeile">
          {einsatz.wahl.map((g) => (
            <label key={g.key}>
              <input type="checkbox" checked={fahrzeuge.includes(g.key)} disabled={aus} onChange={() => umschalten(g.key)} /> {g.name}
            </label>
          ))}
        </div>
      ) : null}
      <label>
        <input type="checkbox" checked={puffer} disabled={aus} onChange={(e) => setPuffer(e.target.checked)} /> Puffer des Rechners auf Arbeit und Fahrt
      </label>
      <p className="kalk-preis-eingabe-info">
        {einsatz.satzArbeit != null
          ? `Arbeit = Personen × Stunden × ${ZAHL.format(einsatz.satzArbeit)} €/h. Die Fahrt rechnet mit diesem Team. Von Hand, der Rechner wird nicht still übernommen.`
          : "Von Hand. Der Rechner wird nicht still übernommen."}
      </p>
      <div className="kalk-preis-eingabe-zeile">
        <GlassButton type="submit" size="sm" disabled={aus}>
          {laeuft ? "Speichert …" : einsatz.aktiv ? "Vorgabe ändern" : "Einsatz fest vorgeben"}
        </GlassButton>
        {einsatz.aktiv ? (
          <GlassButton type="button" size="sm" disabled={aus} onClick={() => void aufheben()}>
            Aufheben
          </GlassButton>
        ) : null}
      </div>
    </form>
  );
}

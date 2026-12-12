"use client";

import Link from "next/link";
import { useState } from "react";
import { toast } from "sonner";
import { GlassButton } from "@/components/glassyui/glass-button";
import { GlassPanel } from "@/components/glassyui/glass-panel";
import { euroText, tagKurz } from "@/lib/anzeige";
import type { FaelligesAboAnsicht } from "@/services/abo-vorlagen";
import { aboUeberspringen, aboZuruecknehmen, type AbosAntwort } from "./geld-api";

/**
 * „Fällige Abos“ in der Übersicht (P4): Vorlagen, für die im laufenden Monat
 * oder Jahr noch keine Ausgabe gebucht ist. „Buchen“ öffnet den
 * Ausgabe-Dialog vorbelegt (Betrag änderbar), „Diesmal überspringen“ nimmt
 * das Abo für diesen Zeitraum aus der Liste (rückgängig im Hinweis). Nichts
 * bucht sich von selbst. Mit Firmenfilter nur die Abos dieser Firma.
 */
export function FaelligeAbos({
  abos,
  firma,
  onBuchen,
  onGeaendert,
}: {
  abos: AbosAntwort | null;
  firma: string | null;
  onBuchen: (f: FaelligesAboAnsicht) => void;
  onGeaendert: () => void;
}) {
  const [laeuft, setLaeuft] = useState<string | null>(null);
  if (!abos) return null;
  const aktive = abos.vorlagen.filter((v) => v.aktiv && (!firma || v.firmaId === firma));
  if (aktive.length === 0) return null;
  const liste = abos.faellig.filter((f) => !firma || f.firmaId === firma);

  async function ueberspringen(f: FaelligesAboAnsicht) {
    if (laeuft) return;
    setLaeuft(f.vorlageId);
    const r = await aboUeberspringen(f.vorlageId, f.zeitraum);
    setLaeuft(null);
    if (!r.ok) {
      toast.error("Das ließ sich nicht überspringen.", { description: r.message });
      return;
    }
    onGeaendert();
    toast.success(`${f.name} für ${f.zeitraumText} übersprungen.`, {
      action: {
        label: "Rückgängig",
        onClick: () => {
          void aboZuruecknehmen(f.vorlageId, f.zeitraum).then((z) => {
            if (!z.ok) toast.error("Rückgängig hat nicht geklappt.", { description: z.message });
            onGeaendert();
          });
        },
      },
    });
  }

  return (
    <GlassPanel variant="panel" className="gs-panel" role="region" aria-labelledby="gs-abos-titel">
      <header className="gs-panel-kopf">
        <h2 id="gs-abos-titel">Fällige Abos</h2>
        {liste.length > 0 ? <span className="gs-panel-wert">zusammen {euroText(liste.reduce((s, f) => s + f.betragCents, 0))}</span> : null}
      </header>
      {liste.length === 0 ? (
        <p className="gs-leer">
          Alle Abos sind für diesen Zeitraum gebucht oder übersprungen. Abos verwaltest du unter <Link href="/app/einstellungen#geld">Einstellungen › Geld</Link>.
        </p>
      ) : (
        <ul className="gs-abos" aria-label="Fällige Abos">
          {liste.map((f) => (
            <li key={`${f.vorlageId}|${f.zeitraum}`} className="gs-abo" data-ueberfaellig={f.ueberfaellig || undefined}>
              <span className="gs-abo-text">
                <span className="gs-abo-name">{f.name}</span>
                <span className="gs-abo-meta">
                  {f.zeitraumText} · {f.ueberfaellig ? <b>fällig seit {tagKurz(f.faelligAm)}</b> : `fällig am ${tagKurz(f.faelligAm)}`} · aus {f.geldortName}
                  {f.geldortAktiv ? "" : " (stillgelegt)"} · {f.kategorieText}
                </span>
              </span>
              <span className="gs-abo-betrag">{euroText(f.betragCents)}</span>
              <span className="gs-abo-knoepfe">
                <GlassButton size="sm" variant="ghost" disabled={laeuft === f.vorlageId} aria-busy={laeuft === f.vorlageId || undefined} onClick={() => void ueberspringen(f)}>
                  Diesmal überspringen
                </GlassButton>
                <GlassButton size="sm" onClick={() => onBuchen(f)}>
                  Buchen
                </GlassButton>
              </span>
            </li>
          ))}
        </ul>
      )}
    </GlassPanel>
  );
}

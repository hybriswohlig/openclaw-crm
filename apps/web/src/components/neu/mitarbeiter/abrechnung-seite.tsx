"use client";

import "@/styles/neu-abrechnung.css";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { GlassButton } from "@/components/glassyui/glass-button";
import { GlassPanel } from "@/components/glassyui/glass-panel";
import { basisText } from "@/components/neu/akte/kosten-logik";
import { abrechnungAus, monatUm, zeitraumGueltig, type AbrechnungFirma } from "@/lib/abrechnung";
import { euroText } from "@/lib/anzeige";
import { berlinDateString } from "@/lib/berlin-date";
import { datumDeutsch } from "@/lib/geld-csv";
import type { KontoZeile, MitarbeiterKonto } from "@/lib/mitarbeiter-konto";
import { kontoLaden, personenLaden } from "./mitarbeiter-api";

type Zustand = { art: "laden" } | { art: "fehler"; meldung: string } | { art: "fertig"; konto: MitarbeiterKonto; name: string };

/** „+120,00 €“, „−80,50 €“, „0 €“. */
function betrag(cent: number): string {
  if (cent === 0) return euroText(0);
  return `${cent > 0 ? "+" : "−"}${euroText(Math.abs(cent))}`;
}

/** Zweite Zeile: Rechenbasis bei Lohn, sonst Zahlweg, Geldort, „über …“ und Hinweis. */
function zusatz(z: KontoZeile): string | null {
  const teile = [z.basis && z.betragCents > 0 && !z.gegenzeile ? basisText(z.basis) : null, z.zahlweg, z.geldortName, z.ueberName ? `über ${z.ueberName}` : null, z.hinweis];
  const t = teile.filter(Boolean).join(" · ");
  return t || null;
}

/**
 * Abrechnung einer Person (Lohn P1b, Entwurf 5.4): Zeitraum frei wählbar
 * (anfangs der laufende Monat, sonst aus der Adresse), je Firma Saldo am
 * Anfang, alle Buchungen mit Auftrag und Rechenbasis, Summen und Saldo am
 * Ende. „Drucken“ öffnet den Druckdialog des Browsers (dort „Als PDF
 * sichern“); gedruckt wird nur das Blatt, schwarz auf weiß.
 */
export function AbrechnungSeite({ personId, von: vonStart, bis: bisStart }: { personId: string; von: string | null; bis: string | null }) {
  const router = useRouter();
  const start = useMemo(() => {
    if (vonStart && bisStart && zeitraumGueltig(vonStart, bisStart)) return { von: vonStart, bis: bisStart };
    return monatUm(berlinDateString());
  }, [vonStart, bisStart]);
  const [von, setVon] = useState(start.von);
  const [bis, setBis] = useState(start.bis);
  const [zustand, setZustand] = useState<Zustand>({ art: "laden" });
  const [nochmal, setNochmal] = useState(0);

  useEffect(() => {
    let aktiv = true;
    setZustand({ art: "laden" });
    void Promise.all([kontoLaden(personId), personenLaden()]).then(([k, p]) => {
      if (!aktiv) return;
      if (!k.ok) return setZustand({ art: "fehler", meldung: k.message });
      const name = p.ok ? (p.data.find((x) => x.id === personId)?.name ?? "Mitarbeiter") : "Mitarbeiter";
      setZustand({ art: "fertig", konto: k.data, name });
    });
    return () => {
      aktiv = false;
    };
  }, [personId, nochmal]);

  const gueltig = zeitraumGueltig(von, bis);
  const abrechnung = useMemo(() => (zustand.art === "fertig" && gueltig ? abrechnungAus(zustand.konto.zeilen, von, bis) : null), [zustand, von, bis, gueltig]);

  function zeitraumSetzen(v: string, b: string) {
    setVon(v);
    setBis(b);
    if (zeitraumGueltig(v, b)) router.replace(`/app/mitarbeiter/${encodeURIComponent(personId)}/abrechnung?von=${v}&bis=${b}`, { scroll: false });
  }

  return (
    <div className="ab-seite">
      <header className="neu-kopf ab-nicht-drucken">
        <div>
          <h1>Abrechnung</h1>
          <p className="neu-kopf-zweite">
            <Link href="/app/mitarbeiter">Mitarbeiter</Link>
            {zustand.art === "fertig" ? ` · ${zustand.name}` : null}
          </p>
        </div>
      </header>

      <div className="ab-steuerung" role="group" aria-label="Zeitraum">
        <label>
          Von
          <input className="lg-input" type="date" value={von} max={bis || undefined} onChange={(e) => zeitraumSetzen(e.target.value, bis)} />
        </label>
        <label>
          Bis
          <input className="lg-input" type="date" value={bis} min={von || undefined} onChange={(e) => zeitraumSetzen(von, e.target.value)} />
        </label>
        <GlassButton
          size="sm"
          variant="ghost"
          onClick={() => {
            const m = monatUm(berlinDateString());
            zeitraumSetzen(m.von, m.bis);
          }}
        >
          Dieser Monat
        </GlassButton>
        <GlassButton size="sm" onClick={() => window.print()} disabled={!abrechnung}>
          Drucken oder als PDF sichern
        </GlassButton>
      </div>
      {!gueltig ? (
        <p className="akte-dialog-fehler" role="alert">
          Bitte einen gültigen Zeitraum wählen („von“ nicht nach „bis“).
        </p>
      ) : null}

      {zustand.art === "laden" ? (
        <GlassPanel variant="panel" className="ab-blatt" aria-busy="true" aria-label="Abrechnung wird geladen">
          {Array.from({ length: 5 }, (_, i) => (
            <span key={i} className="lg-skeleton gs-skelett-zeile" />
          ))}
        </GlassPanel>
      ) : null}
      {zustand.art === "fehler" ? (
        <div className="gs-hinweis" role="alert">
          <p>Abrechnung konnte nicht geladen werden. {zustand.meldung}</p>
          <GlassButton size="sm" onClick={() => setNochmal((n) => n + 1)}>
            Erneut versuchen
          </GlassButton>
        </div>
      ) : null}

      {zustand.art === "fertig" && abrechnung ? (
        <GlassPanel variant="panel" className="ab-blatt">
          <div className="ab-kopf">
            <div>
              <h2>Abrechnung {zustand.name}</h2>
              <p>
                Zeitraum {datumDeutsch(abrechnung.von)} bis {datumDeutsch(abrechnung.bis)}
              </p>
            </div>
            <div>
              <p>Saldo am Ende: {betrag(abrechnung.endeCents)}</p>
              <p>Plus: Die Firma schuldet der Person den Betrag.</p>
            </div>
          </div>
          {abrechnung.firmen.length === 0 ? <p className="ma-leer">In diesem Zeitraum gibt es keine Buchungen und keinen offenen Saldo.</p> : null}
          {abrechnung.firmen.map((f) => (
            <FirmaAbschnitt key={f.firmaId ?? "ohne"} f={f} />
          ))}
          <p className="ab-fuss">Erstellt am {datumDeutsch(berlinDateString())}. Keine Lohnabrechnung im Sinne des Steuerrechts, nur eine Übersicht des Mitarbeiterkontos.</p>
        </GlassPanel>
      ) : null}
    </div>
  );
}

function FirmaAbschnitt({ f }: { f: AbrechnungFirma }) {
  return (
    <section className="ab-firma" aria-label={f.firmaName}>
      <h3>{f.firmaName}</h3>
      <table className="ab-tabelle">
        <thead>
          <tr>
            <th scope="col">Datum</th>
            <th scope="col">Buchung</th>
            <th scope="col" className="ab-schmal-weg">
              Auftrag
            </th>
            <th scope="col" className="ab-betrag">
              Betrag
            </th>
          </tr>
        </thead>
        <tbody>
          <tr className="ab-saldo">
            <td colSpan={3}>Saldo am Anfang</td>
            <td className="ab-betrag">{betrag(f.anfangCents)}</td>
          </tr>
          {f.zeilen.map((z) => {
            const extra = zusatz(z);
            return (
              <tr key={z.id} data-storniert={z.storniert || undefined} data-gegen={z.gegenzeile || undefined}>
                <td>{datumDeutsch(z.datum)}</td>
                <td>
                  {z.text}
                  {z.storniert ? " (storniert)" : null}
                  {extra ? <small>{extra}</small> : null}
                </td>
                <td className="ab-schmal-weg">{z.dealName ?? ""}</td>
                <td className="ab-betrag">{betrag(z.betragCents)}</td>
              </tr>
            );
          })}
          <tr className="ab-saldo">
            <td colSpan={3}>Saldo am Ende</td>
            <td className="ab-betrag">{betrag(f.endeCents)}</td>
          </tr>
        </tbody>
      </table>
      <dl className="ab-summen">
        <div>
          <dt>Lohn und Spritgeld</dt>
          <dd>{betrag(f.summen.lohnCents)}</dd>
        </div>
        <div>
          <dt>Erstattungen</dt>
          <dd>{betrag(f.summen.erstattungCents)}</dd>
        </div>
        <div>
          <dt>Ausgezahlt</dt>
          <dd>{betrag(f.summen.auszahlungCents)}</dd>
        </div>
        {f.summen.sachbezugCents !== 0 ? (
          <div>
            <dt>Sachbezug</dt>
            <dd>{betrag(f.summen.sachbezugCents)}</dd>
          </div>
        ) : null}
      </dl>
    </section>
  );
}

"use client";

import "@/styles/neu-kasse.css";
import "@/styles/neu-akte-kosten.css";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { GlassPanel } from "@/components/glassyui/glass-panel";
import { GlassSwitch } from "@/components/glassyui/glass-switch";
import { AusgabeDialog } from "@/components/neu/geld/ausgabe-dialog";
import { BezahlenDialog } from "@/components/neu/geld/bezahlen-dialog";
import { euroText, tagKurz } from "@/lib/anzeige";
import { EXPENSE_CATEGORIES } from "@/lib/expense-categories";
import type { LohnPruefung, LohnZeile } from "@/services/lohn";
import { apiAufruf, jsonAufruf } from "./api";
import {
  basisText,
  buchenKnopfZeigen,
  fussAus,
  personenAus,
  pruefGrundText,
  standText,
  type KostenPerson,
  type LohnDaten,
  type ProfitKurz,
} from "./kosten-logik";
import { LohnKorrekturDialog } from "./lohn-korrektur-dialog";

/** Zeile aus `GET /api/v1/deals/[id]/expenses` (`listExpenses`), nur was die Akte zeigt. */
interface AusgabeZeile {
  id: string;
  date: string;
  amount: string;
  category: string | null;
  description: string | null;
  recipient: string | null;
  hasReceipt: boolean;
}

type Daten = {
  lohn: LohnDaten;
  ausgaben: AusgabeZeile[];
  profit: ProfitKurz | null;
  pruefliste: LohnPruefung[];
};

type Zustand = { art: "laden" } | { art: "fehler"; meldung: string } | ({ art: "fertig" } & Daten);

type Offen =
  | { art: "korrektur"; zeile: LohnZeile; name: string }
  | { art: "ausgabe" }
  | { art: "bezahlen"; employeeId: string };

const KATEGORIE = new Map(EXPENSE_CATEGORIES.map((k) => [k.value, k.label]));
const ausgabeCent = (betrag: string) => Math.round(Number(betrag) * 100) || 0;

const GRUND_ERNEUT: Record<string, string> = {
  KEINE_ZEITEN: "Nicht gebucht: keine Zeiten.",
  KEIN_SATZ: "Nicht gebucht: kein Satz hinterlegt.",
  SCHON_GEBUCHT: "Lohn ist schon gebucht.",
};

/**
 * Abschnitt „Kosten“ der Akte (P1a, Task 12), unter „Zahlungen“: Lohn je
 * bestätigter Person mit Rechenbasis, Stand und Markierung „zu prüfen“,
 * Schalter „ist gefahren“, „Stunden ändern“ (Korrekturdialog), „Lohn jetzt
 * buchen“ ohne jede Zeile, „Erneut buchen“ nach Storno, „Geprüft, passt“,
 * „Bezahlen“ bei offenem Rest. Darunter die Ausgaben des Auftrags mit Knopf
 * „Ausgabe“ und im Fuß Erlös, Kosten, Marge (`getProfitSummary`).
 *
 * Lädt selbst (Lohn mit Team, Ausgaben, Gewinn, Prüfliste) und neu, wenn sich
 * `stand` ändert (Stufe oder Zahlungen der Akte) oder nach jeder Aktion.
 * Ohne Team, Lohn und Ausgaben bleibt der Abschnitt weg; während des ersten
 * Ladens zeigt er nur dann ein Skelett, wenn `erwartet` (Team in der Akte).
 */
export function KostenPanel({
  dealId,
  dealName,
  firmaId,
  stand,
  erwartet,
  portalZiel,
  onNeuLaden,
}: {
  dealId: string;
  dealName: string;
  firmaId: string | null;
  stand: string;
  erwartet: boolean;
  portalZiel: HTMLElement | undefined;
  onNeuLaden: () => Promise<void> | void;
}) {
  const [zustand, setZustand] = useState<Zustand>({ art: "laden" });
  const [offen, setOffen] = useState<Offen | null>(null);
  /** Gründe aus dem letzten Buchungslauf dieser Sitzung (gelten für jede Stufe). */
  const [lauf, setLauf] = useState<LohnPruefung[]>([]);
  /** Schlüssel des Knopfs, der gerade läuft. */
  const [beschaeftigt, setBeschaeftigt] = useState<string | null>(null);
  const laeuft = useRef(false);
  const ladeLauf = useRef(0);
  const hatDaten = useRef(false);
  hatDaten.current = zustand.art === "fertig";

  const laden = useCallback(async () => {
    const dieser = ++ladeLauf.current;
    const [l, a, p, q] = await Promise.all([
      apiAufruf<LohnDaten>(`/api/v1/deals/${dealId}/lohn?mit=team`),
      apiAufruf<AusgabeZeile[]>(`/api/v1/deals/${dealId}/expenses`),
      apiAufruf<ProfitKurz>(`/api/v1/deals/${dealId}/profit`),
      apiAufruf<LohnPruefung[]>(`/api/v1/geld/pruefen`),
    ]);
    if (dieser !== ladeLauf.current) return;
    if (!l.ok || !a.ok) {
      const f = !l.ok ? l : !a.ok ? a : null;
      if (hatDaten.current) toast.error("Kosten konnten nicht neu geladen werden.", { description: f?.message });
      else setZustand({ art: "fehler", meldung: f?.message ?? "Unbekannter Fehler." });
      return;
    }
    setZustand({
      art: "fertig",
      lohn: l.data,
      ausgaben: a.data,
      profit: p.ok ? p.data : null,
      pruefliste: q.ok ? q.data.filter((x) => x.dealId === dealId) : [],
    });
  }, [dealId]);

  useEffect(() => {
    setLauf([]);
    setOffen(null);
  }, [dealId]);

  useEffect(() => {
    void laden();
    return () => {
      ladeLauf.current++;
    };
  }, [laden, stand]);

  /** Nach einer Änderung: Abschnitt und Akte (Marge in der Zahlenreihe) frisch. */
  const nachAenderung = useCallback(async () => {
    await Promise.all([laden(), onNeuLaden()]);
  }, [laden, onNeuLaden]);

  /**
   * Ein Ablauf (Aktion und Neuladen) unter einem Knopf: gegen Doppelklick per
   * Ref gesperrt, alle Knöpfe des Abschnitts sind bis zum Ende aus.
   */
  async function ablauf(schluessel: string, fn: () => Promise<void>): Promise<void> {
    if (laeuft.current) return;
    laeuft.current = true;
    setBeschaeftigt(schluessel);
    try {
      await fn();
    } finally {
      laeuft.current = false;
      setBeschaeftigt(null);
    }
  }

  /** `POST …/lohn`; Fehler als Toast, bei 409 und 404 lädt der Abschnitt neu. Liefert die Daten oder null. */
  async function lohnPost<T>(body: unknown): Promise<T | null> {
    const r = await apiAufruf<T>(`/api/v1/deals/${dealId}/lohn`, jsonAufruf("POST", body));
    if (r.ok) return r.data;
    toast.error(r.message);
    if (r.status === 409 || r.status === 404) await laden();
    return null;
  }

  type Lauf = { gebucht: number; uebersprungen: LohnPruefung[] };

  const lohnJetztBuchen = () =>
    ablauf("buchen", async () => {
      const d = await lohnPost<Lauf>({ aktion: "buchen" });
      if (!d) return;
      setLauf(d.uebersprungen);
      if (d.gebucht > 0) toast.success(d.gebucht === 1 ? "Eine Zeile gebucht." : `${d.gebucht} Zeilen gebucht.`);
      else toast.message("Nichts gebucht.", { description: "Die Gründe stehen bei den Personen." });
      await nachAenderung();
    });

  const gefahren = (p: KostenPerson, wert: boolean, hatZeilen: boolean) =>
    ablauf(`gefahren:${p.employeeId}`, async () => {
      const ok = await lohnPost({ aktion: "team", employeeId: p.employeeId, istGefahren: wert });
      if (!ok) return;
      // Spritgeld bucht nur ein Buchungslauf. Vor dem ersten Lauf (noch keine Zeile) kommt es mit dem Lohn.
      if (wert && hatZeilen) {
        const d = await lohnPost<Lauf>({ aktion: "buchen" });
        if (d) setLauf(d.uebersprungen);
      }
      if (!wert && p.sprit) toast.message("Spritgeld bleibt gebucht.", { description: "Zum Streichen: Betrag ändern und dort stornieren." });
      await nachAenderung();
    });

  const erneut = (p: KostenPerson) =>
    ablauf(`erneut:${p.employeeId}`, async () => {
      const d = await lohnPost<{ gebucht: boolean; grund?: string }>({ aktion: "erneut", employeeId: p.employeeId });
      if (!d) return;
      if (d.gebucht) toast.success(`Lohn für ${p.name} neu gebucht.`);
      else toast.message(GRUND_ERNEUT[d.grund ?? ""] ?? "Nichts gebucht.");
      await nachAenderung();
    });

  const geprueft = (z: LohnZeile) =>
    ablauf(`geprueft:${z.id}`, async () => {
      if (!(await lohnPost({ aktion: "geprueft", ledgerId: z.id }))) return;
      toast.success("Als geprüft markiert.");
      await nachAenderung();
    });

  if (zustand.art === "laden") {
    if (!erwartet) return null;
    return (
      <GlassPanel variant="panel" className="geld-panel" aria-label="Kosten" aria-busy="true">
        <header className="geld-panel-kopf">
          <h2>Kosten</h2>
        </header>
        <span className="lg-skeleton kosten-skelett-zeile" />
        <span className="lg-skeleton kosten-skelett-zeile" />
        <span className="lg-skeleton kosten-skelett-fuss" />
      </GlassPanel>
    );
  }

  if (zustand.art === "fehler") {
    if (!erwartet) return null;
    return (
      <GlassPanel variant="panel" className="geld-panel" aria-label="Kosten">
        <header className="geld-panel-kopf">
          <h2>Kosten</h2>
        </header>
        <p className="geld-leer" role="alert">
          Kosten konnten nicht geladen werden. {zustand.meldung}
        </p>
        <div>
          <button type="button" className="akte-ablauf-knopf geld-knopf-klein" onClick={() => void laden()}>
            Erneut laden
          </button>
        </div>
      </GlassPanel>
    );
  }

  const { lohn, ausgaben, profit, pruefliste } = zustand;
  if (lohn.team.length === 0 && lohn.zeilen.length === 0 && ausgaben.length === 0) return null;

  const personen = personenAus(dealId, lohn.zeilen, lohn.team, pruefliste, lauf);
  const hatZeilen = lohn.zeilen.length > 0;
  const lohnSumme = lohn.zeilen.reduce((s, z) => s + z.betragCents, 0);
  const ausgabenSumme = ausgaben.reduce((s, a) => s + ausgabeCent(a.amount), 0);
  const fuss = profit ? fussAus(profit) : null;
  const gesperrt = beschaeftigt !== null;
  const offenePerson = offen?.art === "bezahlen" ? offen.employeeId : undefined;

  return (
    <GlassPanel variant="panel" className="geld-panel kosten-panel" aria-label="Kosten">
      <header className="geld-panel-kopf">
        <h2>Kosten</h2>
      </header>

      <section className="kosten-abschnitt" aria-label="Lohn">
        <div className="kosten-abschnitt-kopf">
          <h3>Lohn</h3>
          <span className="kosten-abschnitt-summe">{hatZeilen ? euroText(lohnSumme) : null}</span>
          {buchenKnopfZeigen(lohn.team, lohn.zeilen) ? (
            <button type="button" className="akte-ablauf-knopf geld-knopf-klein" disabled={gesperrt} onClick={() => void lohnJetztBuchen()}>
              {beschaeftigt === "buchen" ? "Bucht" : "Lohn jetzt buchen"}
            </button>
          ) : null}
        </div>
        {personen.length === 0 ? (
          <p className="geld-leer">Kein bestätigtes Team.</p>
        ) : (
          <ul className="kosten-personen">
            {personen.map((p) => (
              <li key={p.employeeId} className="kosten-person">
                <div className="kosten-person-kopf">
                  <span className="kosten-person-name">{p.name}</span>
                  {!p.imTeam ? <span className="kosten-marke">nicht mehr im Team</span> : null}
                  {p.imTeam ? (
                    <label className="kosten-gefahren">
                      <GlassSwitch
                        size="sm"
                        checked={p.istGefahren}
                        disabled={gesperrt}
                        onCheckedChange={(v) => void gefahren(p, v, hatZeilen)}
                      />
                      {beschaeftigt === `gefahren:${p.employeeId}` ? "Speichert" : "ist gefahren"}
                    </label>
                  ) : null}
                </div>

                {p.lohn ? (
                  <LohnZeileAnsicht
                    titel="Lohn"
                    zeile={p.lohn}
                    aendernText="Stunden ändern"
                    gesperrt={gesperrt}
                    prueftGerade={beschaeftigt === `geprueft:${p.lohn.id}`}
                    onAendern={() => p.lohn && setOffen({ art: "korrektur", zeile: p.lohn, name: p.name })}
                    onGeprueft={() => p.lohn && void geprueft(p.lohn)}
                  />
                ) : (
                  <div className="kosten-ohne">
                    <span className="kosten-ohne-text">
                      {p.grund ? <span className="kosten-marke" data-ton="gold">{p.grund}</span> : "Noch kein Lohn gebucht"}
                    </span>
                    {p.erneutBuchen ? (
                      <button type="button" className="akte-ablauf-knopf geld-knopf-klein" disabled={gesperrt} onClick={() => void erneut(p)}>
                        {beschaeftigt === `erneut:${p.employeeId}` ? "Bucht" : "Erneut buchen"}
                      </button>
                    ) : null}
                  </div>
                )}

                {p.sprit ? (
                  <LohnZeileAnsicht
                    titel="Spritgeld"
                    zeile={p.sprit}
                    aendernText="Betrag ändern"
                    gesperrt={gesperrt}
                    prueftGerade={beschaeftigt === `geprueft:${p.sprit.id}`}
                    onAendern={() => p.sprit && setOffen({ art: "korrektur", zeile: p.sprit, name: p.name })}
                    onGeprueft={() => p.sprit && void geprueft(p.sprit)}
                  />
                ) : null}

                {p.offenCents > 0 ? (
                  <div className="kosten-person-fuss">
                    <button
                      type="button"
                      className="akte-ablauf-knopf geld-knopf-klein"
                      disabled={gesperrt}
                      onClick={() => setOffen({ art: "bezahlen", employeeId: p.employeeId })}
                    >
                      {euroText(p.offenCents)} bezahlen
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="kosten-abschnitt" aria-label="Ausgaben">
        <div className="kosten-abschnitt-kopf">
          <h3>Ausgaben</h3>
          <span className="kosten-abschnitt-summe">{ausgaben.length > 0 ? euroText(ausgabenSumme) : null}</span>
          <button type="button" className="akte-ablauf-knopf geld-knopf-klein" disabled={gesperrt} onClick={() => setOffen({ art: "ausgabe" })}>
            Ausgabe
          </button>
        </div>
        {ausgaben.length > 0 ? (
          <ul className="geld-zeilen">
            {ausgaben.map((a) => {
              const kategorie = (a.category && KATEGORIE.get(a.category)) || "Ausgabe";
              const zusatz = [a.description?.trim(), a.recipient?.trim()].filter(Boolean).join(" · ");
              return (
                <li key={a.id} className="geld-zeile kosten-ausgabe">
                  <span className="geld-zeile-tag">{tagKurz(a.date)}</span>
                  <span className="geld-zeile-text">
                    <span className="geld-zeile-details">{kategorie}</span>
                    {zusatz || !a.hasReceipt ? (
                      <span className="geld-zeile-notiz">{[zusatz, a.hasReceipt ? null : "ohne Beleg"].filter(Boolean).join(" · ")}</span>
                    ) : null}
                  </span>
                  <span className="geld-zeile-betrag">{euroText(ausgabeCent(a.amount))}</span>
                </li>
              );
            })}
          </ul>
        ) : (
          <p className="geld-leer">Noch keine Ausgabe erfasst.</p>
        )}
      </section>

      {fuss ? (
        <dl className="kosten-fuss">
          <div>
            <dt>Erlös</dt>
            <dd>{euroText(fuss.erloesCents)}</dd>
          </div>
          <div>
            <dt>Kosten</dt>
            <dd>{euroText(fuss.kostenCents)}</dd>
          </div>
          <div data-ton={fuss.negativ ? "rose" : undefined}>
            <dt>Marge</dt>
            <dd>{fuss.margeText}</dd>
          </div>
        </dl>
      ) : (
        <p className="geld-leer">Marge gerade nicht verfügbar.</p>
      )}

      {offen?.art === "korrektur" ? (
        <LohnKorrekturDialog
          dealId={dealId}
          zeile={offen.zeile}
          name={offen.name}
          portalZiel={portalZiel}
          onSchliessen={() => setOffen(null)}
          onNeuLaden={nachAenderung}
        />
      ) : null}
      {offen?.art === "ausgabe" ? (
        <AusgabeDialog
          dealId={dealId}
          dealName={dealName}
          firma={firmaId ?? undefined}
          portalZiel={portalZiel}
          onSchliessen={() => setOffen(null)}
          onFertig={() => {
            setOffen(null);
            void nachAenderung();
          }}
        />
      ) : null}
      {offen?.art === "bezahlen" ? (
        <BezahlenDialog
          person={offenePerson}
          firma={firmaId ?? undefined}
          portalZiel={portalZiel}
          onSchliessen={() => setOffen(null)}
          onFertig={() => {
            setOffen(null);
            void nachAenderung();
          }}
        />
      ) : null}
    </GlassPanel>
  );
}

function LohnZeileAnsicht({
  titel,
  zeile: z,
  aendernText,
  gesperrt,
  prueftGerade,
  onAendern,
  onGeprueft,
}: {
  titel: string;
  zeile: LohnZeile;
  aendernText: string;
  gesperrt: boolean;
  prueftGerade: boolean;
  onAendern: () => void;
  onGeprueft: () => void;
}) {
  const grund = pruefGrundText(z.pruefen);
  const bezahlt = z.offenCents <= 0 && z.bezahlt.length > 0;
  return (
    <div className="kosten-zeile" data-pruefen={grund ? true : undefined}>
      <span className="kosten-zeile-text">
        <span className="kosten-zeile-titel">
          {titel} <span className="kosten-zeile-basis">{basisText(z.basis)}</span>
        </span>
        <span className="kosten-zeile-stand" data-ton={bezahlt ? "jade" : z.offenCents > 0 ? "gold" : undefined}>
          {standText(z)}
        </span>
        {grund ? (
          <span className="kosten-marke" data-ton="gold">
            Zu prüfen: {grund}
          </span>
        ) : null}
      </span>
      <span className="geld-zeile-betrag">{euroText(z.betragCents)}</span>
      <span className="kosten-zeile-knoepfe">
        {grund ? (
          <button type="button" className="akte-ablauf-knopf geld-knopf-klein" disabled={gesperrt} onClick={onGeprueft}>
            {prueftGerade ? "Speichert" : "Geprüft, passt"}
          </button>
        ) : null}
        <button type="button" className="akte-ablauf-knopf geld-knopf-klein" data-ton="grau" disabled={gesperrt} onClick={onAendern}>
          {aendernText}
        </button>
      </span>
    </div>
  );
}

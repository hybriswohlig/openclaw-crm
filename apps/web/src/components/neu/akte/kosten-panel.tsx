"use client";

import "@/styles/neu-kasse.css";
import "@/styles/neu-akte-kosten.css";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { GlassButton } from "@/components/glassyui/glass-button";
import {
  GlassDialog,
  GlassDialogContent,
  GlassDialogDescription,
  GlassDialogTitle,
} from "@/components/glassyui/glass-dialog";
import { GlassPanel } from "@/components/glassyui/glass-panel";
import { GlassSwitch } from "@/components/glassyui/glass-switch";
import { AusgabeDialog } from "@/components/neu/geld/ausgabe-dialog";
import { BezahlenDialog } from "@/components/neu/geld/bezahlen-dialog";
import { euroText, tagKurz } from "@/lib/anzeige";
import { EXPENSE_CATEGORIES } from "@/lib/expense-categories";
import type { LohnPruefung, LohnZeile } from "@/services/lohn";
import { apiAufruf, jsonAufruf } from "./api";
import {
  ALTAUFTRAG_FRAGE,
  ALTAUFTRAG_HINWEIS,
  basisText,
  buchenFehlerWeg,
  buchenKnopfZeigen,
  buchenWeg,
  ERNEUT_GRUND_TEXT,
  erneutGrund,
  fussAus,
  GEFAHREN_ALTAUFTRAG_TEXT,
  gefahrenFehlerWeg,
  gefahrenLaufStarten,
  gefahrenText,
  KEINE_FIRMA_HINWEIS,
  kostenAbweichungHinweis,
  LOHN_KNOPF_TEXT,
  lohnSummeCents,
  ohneLohnAnzeige,
  personenAus,
  personGebuchtText,
  pruefGrundText,
  SPRIT_OHNE_FAHRER_TEXT,
  standText,
  type GebuchtFuer,
  type KostenPerson,
  type LohnDaten,
  type ProfitKurz,
  type PruefEintrag,
} from "./kosten-logik";
import { LohnKorrekturDialog } from "./lohn-korrektur-dialog";
import { anteilHinweis } from "@/components/neu/geld/ausgabe-logik";
import type { AuftragsAusgabeZeile } from "@/services/ausgabe";

/** Zeile aus `GET /api/v1/geld/ausgabe?dealId=` (direkte Ausgaben und Anteile geteilter Ausgaben). */
type AusgabeZeile = AuftragsAusgabeZeile;

type Daten = {
  lohn: LohnDaten;
  ausgaben: AusgabeZeile[];
  profit: ProfitKurz | null;
  pruefliste: LohnPruefung[];
};

type Zustand = { art: "laden" } | { art: "fehler"; meldung: string } | ({ art: "fertig" } & Daten);

/** Was nach „Trotzdem buchen“ an einem alten Auftrag gesendet wird. */
type Buchen = { art: "auftrag" } | { art: "person"; person: KostenPerson };

type Offen =
  | { art: "korrektur"; zeile: LohnZeile; name: string }
  | { art: "ausgabe" }
  /** Betrag und Forderungen dieses Auftrags, damit die Auszahlung hier landet und nicht beim ältesten Auftrag. */
  | { art: "bezahlen"; employeeId: string; betragCents: number; forderungIds: string[] }
  /** Rückfrage vor dem Buchen an einem alten Auftrag (oder nach 409 ALTAUFTRAG). */
  | { art: "altauftrag"; buchen: Buchen };

const KATEGORIE = new Map(EXPENSE_CATEGORIES.map((k) => [k.value, k.label]));
/** Betrag mit Vorzeichen: Storno „−45,90 €“. */
const ausgabeBetragText = (cent: number) => (cent < 0 ? `−${euroText(-cent)}` : euroText(cent));

const LEER_TEXT = "Noch keine Kosten. Lohn kommt mit „Durchgeführt“, Ausgaben kannst du hier eintragen.";

/**
 * Abschnitt „Kosten“ der Akte (P1a, Task 12), unter „Zahlungen“: Lohn je
 * bestätigter Person mit Rechenbasis, Stand und Markierung „zu prüfen“,
 * Schalter „ist gefahren“, „Stunden ändern“ (Korrekturdialog), „Lohn jetzt
 * buchen“ ohne jede Zeile, je Person ohne Lohnzeile „Lohn buchen“ bzw. nach
 * Storno „Erneut buchen“, „Geprüft, passt“, „Bezahlen“ bei offenem Rest
 * (Betrag und Forderungen dieses Auftrags vorbelegt). Lohn, der vor den
 * Geldorten auf die alte Art gebucht wurde, steht als eigene Zeile
 * „Altbuchung“ da; diese Personen bekommen keinen Buchen-Knopf.
 * Darunter die Ausgaben des Auftrags mit Knopf „Ausgabe“ und im Fuß Erlös,
 * Kosten, Marge (`getProfitSummary`).
 *
 * Lädt selbst (Lohn mit Team, Ausgaben, Gewinn, Prüfliste dieses Auftrags) und
 * neu, wenn sich `stand` ändert (Stufe oder Zahlungen der Akte) oder nach jeder
 * Aktion. Ab `auftrag` (Geplant, Durchgeführt, Bezahlt) immer sichtbar, leer
 * mit Hinweis und Knopf „Ausgabe“. Davor nur mit Team, Lohn oder Ausgaben; das
 * Skelett beim ersten Laden nur, wenn `erwartet` (Team in der Akte) oder `auftrag`.
 */
export function KostenPanel({
  dealId,
  dealName,
  firmaId,
  stand,
  erwartet,
  auftrag,
  portalZiel,
  onNeuLaden,
}: {
  dealId: string;
  dealName: string;
  firmaId: string | null;
  stand: string;
  erwartet: boolean;
  /** Stufe mindestens „Geplant“: dann zeigt der Abschnitt sich auch leer. */
  auftrag: boolean;
  portalZiel: HTMLElement | undefined;
  onNeuLaden: () => Promise<void> | void;
}) {
  const [zustand, setZustand] = useState<Zustand>({ art: "laden" });
  const [offen, setOffen] = useState<Offen | null>(null);
  /** Gründe aus dem letzten Buchungslauf oder Knopf je Person dieser Sitzung (gelten für jede Stufe). */
  const [lauf, setLauf] = useState<PruefEintrag[]>([]);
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
      apiAufruf<AusgabeZeile[]>(`/api/v1/geld/ausgabe?dealId=${encodeURIComponent(dealId)}`),
      apiAufruf<ProfitKurz>(`/api/v1/deals/${dealId}/profit`),
      apiAufruf<LohnPruefung[]>(`/api/v1/geld/pruefen?dealId=${encodeURIComponent(dealId)}`),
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
      pruefliste: q.ok ? q.data : [],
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

  /**
   * `POST …/lohn`; Fehler mit dem Text des Servers als Toast (auch „Die
   * Lohnabrechnung ist noch nicht eingerichtet …“), bei 409 und 404 lädt der
   * Abschnitt neu. Mit `buchen`: 409 ALTAUFTRAG ohne Bestätigung öffnet die
   * Rückfrage statt eines Fehlers (die Daten wussten es noch nicht).
   * Liefert die Daten oder null.
   */
  async function lohnPost<T>(
    body: Record<string, unknown>,
    buchen?: { was: Buchen; bestaetigt: boolean } | { schalter: true }
  ): Promise<T | null> {
    const r = await apiAufruf<T>(`/api/v1/deals/${dealId}/lohn`, jsonAufruf("POST", body));
    if (r.ok) return r.data;
    if (buchen && "schalter" in buchen) {
      // Lauf nach „ist gefahren“ an einem Auftrag, der inzwischen als alt gilt: nie nachfragen.
      if (gefahrenFehlerWeg(r) === "altauftrag") {
        toast.message(GEFAHREN_ALTAUFTRAG_TEXT);
        await laden();
        return null;
      }
    } else if (buchen && buchenFehlerWeg(r, buchen.bestaetigt) === "frage") {
      setOffen({ art: "altauftrag", buchen: buchen.was });
      await laden();
      return null;
    }
    toast.error(r.message);
    if (r.status === 409 || r.status === 404) await laden();
    return null;
  }

  /** Bei `bestaetigt` geht `bestaetigt: true` mit (nur nach „Trotzdem buchen“). */
  const mitBestaetigung = (body: Record<string, unknown>, bestaetigt: boolean) => (bestaetigt ? { ...body, bestaetigt: true } : body);

  /** Klick auf einen Buchen-Knopf: alter Auftrag ohne Bestätigung fragt erst. */
  function buchenKlick(was: Buchen, altauftrag: boolean) {
    if (buchenWeg(altauftrag, false) === "frage") {
      setOffen({ art: "altauftrag", buchen: was });
      return;
    }
    void (was.art === "auftrag" ? lohnJetztBuchen(false) : personBuchen(was.person, false));
  }

  function trotzdemBuchen(was: Buchen) {
    setOffen(null);
    void (was.art === "auftrag" ? lohnJetztBuchen(true) : personBuchen(was.person, true));
  }

  type Lauf = { gebucht: number; uebersprungen: PruefEintrag[]; gebuchtFuer?: GebuchtFuer[] };

  const lohnJetztBuchen = (bestaetigt: boolean) =>
    ablauf("buchen", async () => {
      const d = await lohnPost<Lauf>(mitBestaetigung({ aktion: "buchen" }, bestaetigt), { was: { art: "auftrag" }, bestaetigt });
      if (!d) return;
      setLauf(d.uebersprungen);
      if (d.gebucht > 0) toast.success(d.gebucht === 1 ? "Eine Zeile gebucht." : `${d.gebucht} Zeilen gebucht.`);
      else toast.message("Nichts gebucht.", { description: "Die Gründe stehen bei den Personen." });
      await nachAenderung();
    });

  const gefahren = (p: KostenPerson, wert: boolean, hatZeilen: boolean, altauftrag: boolean) =>
    ablauf(`gefahren:${p.employeeId}`, async () => {
      const ok = await lohnPost({ aktion: "team", employeeId: p.employeeId, istGefahren: wert });
      if (!ok) return;
      // Spritgeld bucht nur ein Buchungslauf. Vor dem ersten Lauf (noch keine Zeile) kommt es mit dem Lohn;
      // an einem alten Auftrag nie (sonst würde dort ohne Rückfrage gebucht).
      if (gefahrenLaufStarten(wert, hatZeilen, altauftrag)) {
        const d = await lohnPost<Lauf>({ aktion: "buchen" }, { schalter: true });
        if (d) {
          setLauf(d.uebersprungen);
          // Der Lauf gilt dem ganzen Auftrag: sagen, für wen er gebucht hat (ältere Antwort ohne Liste: still wie bisher).
          const text = gefahrenText(p.employeeId, p.name, d.gebuchtFuer, { hatteLohn: !!p.lohn, uebersprungen: d.uebersprungen });
          if (text) toast.success(text);
        }
      } else if (wert && altauftrag) {
        toast.message(GEFAHREN_ALTAUFTRAG_TEXT);
      }
      if (!wert && p.sprit) toast.message("Spritgeld bleibt gebucht.", { description: "Zum Streichen: Betrag ändern und dort stornieren." });
      await nachAenderung();
    });

  /** „Lohn buchen“ und „Erneut buchen“ je Person, beide über `erneut`. Grund ohne Buchung steht danach bei der Person. */
  const personBuchen = (p: KostenPerson, bestaetigt: boolean) =>
    ablauf(`erneut:${p.employeeId}`, async () => {
      type Antwort = { gebucht: boolean; spritgeld?: boolean; grund?: string };
      const d = await lohnPost<Antwort>(mitBestaetigung({ aktion: "erneut", employeeId: p.employeeId }, bestaetigt), {
        was: { art: "person", person: p },
        bestaetigt,
      });
      if (!d) return;
      const ohne = (liste: PruefEintrag[]) => liste.filter((x) => x.employeeId !== p.employeeId);
      const grund = d.gebucht ? null : erneutGrund(d.grund);
      if (d.gebucht) {
        setLauf(ohne);
        toast.success(personGebuchtText(p.name, p.knopf === "erneut", d.spritgeld === true));
      } else if (grund) {
        // Auch ALTBUCHUNG: dann verschwindet der Knopf, der Lohn steht schon im Konto.
        setLauf((l) => [...ohne(l), { dealId, dealName, employeeId: p.employeeId, employeeName: p.name, grund, ledgerId: null }]);
        toast.message(`${p.name}: ${ERNEUT_GRUND_TEXT[grund]}.`);
      } else {
        setLauf(ohne);
        toast.message(`${ERNEUT_GRUND_TEXT.SCHON_GEBUCHT}.`);
      }
      await nachAenderung();
    });

  const geprueft = (z: LohnZeile) =>
    ablauf(`geprueft:${z.id}`, async () => {
      if (!(await lohnPost({ aktion: "geprueft", ledgerId: z.id }))) return;
      toast.success("Als geprüft markiert.");
      await nachAenderung();
    });

  const zeigen = erwartet || auftrag;

  if (zustand.art === "laden") {
    if (!zeigen) return null;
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
    if (!zeigen) return null;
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
  // Altbuchungen (vor den Geldorten gebucht); ältere Antworten ohne Feld: keine.
  const alt = Array.isArray(lohn.alt) ? lohn.alt : [];
  const leer = lohn.team.length === 0 && lohn.zeilen.length === 0 && alt.length === 0 && ausgaben.length === 0;
  if (leer && !auftrag) return null;

  const altauftrag = lohn.altauftrag === true;
  const personen = personenAus(dealId, lohn.zeilen, lohn.team, pruefliste, lauf, { ohneFirma: !firmaId });
  const keineFirma = personen.filter((p) => p.keineFirma);
  const kopfKnopf = buchenKnopfZeigen(lohn.team, lohn.zeilen, new Set(keineFirma.map((p) => p.employeeId)));
  // Nur neue Zeilen: erst nach dem ersten Lauf bucht „ist gefahren“ das Spritgeld per Lauf nach.
  const hatZeilen = lohn.zeilen.length > 0;
  const lohnSumme = lohnSummeCents(lohn.zeilen, alt);
  const ausgabenSumme = ausgaben.reduce((s, a) => s + a.betragCents, 0);
  const fuss = profit ? fussAus(profit) : null;
  const kostenZusatz = fuss ? kostenAbweichungHinweis(lohnSumme, ausgabenSumme, fuss.kostenCents) : null;
  const gesperrt = beschaeftigt !== null;

  const dialoge = (
    <>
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
          person={offen.employeeId}
          firma={firmaId ?? undefined}
          betragCents={offen.betragCents}
          forderungIds={offen.forderungIds}
          portalZiel={portalZiel}
          onSchliessen={() => setOffen(null)}
          onFertig={() => {
            setOffen(null);
            void nachAenderung();
          }}
        />
      ) : null}
      {offen?.art === "altauftrag" ? (
        <GlassDialog open onOpenChange={(o) => !o && setOffen(null)}>
          <GlassDialogContent container={portalZiel} closeLabel="Schließen">
            <GlassDialogTitle className="akte-dialog-titel">{ALTAUFTRAG_FRAGE.titel}</GlassDialogTitle>
            <GlassDialogDescription className="akte-dialog-text">{ALTAUFTRAG_FRAGE.text}</GlassDialogDescription>
            <div className="akte-dialog-knoepfe">
              <GlassButton type="button" variant="ghost" onClick={() => setOffen(null)}>
                {ALTAUFTRAG_FRAGE.abbrechen}
              </GlassButton>
              <GlassButton type="button" disabled={gesperrt} onClick={() => trotzdemBuchen(offen.buchen)}>
                {ALTAUFTRAG_FRAGE.knopf}
              </GlassButton>
            </div>
          </GlassDialogContent>
        </GlassDialog>
      ) : null}
    </>
  );

  if (leer) {
    return (
      <GlassPanel variant="panel" className="geld-panel kosten-panel" aria-label="Kosten">
        <header className="geld-panel-kopf">
          <h2>Kosten</h2>
        </header>
        <div className="kosten-ohne">
          <p className="geld-leer">{LEER_TEXT}</p>
          <button type="button" className="akte-ablauf-knopf geld-knopf-klein" disabled={gesperrt} onClick={() => setOffen({ art: "ausgabe" })}>
            Ausgabe
          </button>
        </div>
        {dialoge}
      </GlassPanel>
    );
  }

  return (
    <GlassPanel variant="panel" className="geld-panel kosten-panel" aria-label="Kosten">
      <header className="geld-panel-kopf">
        <h2>Kosten</h2>
      </header>

      <section className="kosten-abschnitt" aria-label="Lohn">
        <div className="kosten-abschnitt-kopf">
          <h3>Lohn</h3>
          <span className="kosten-abschnitt-summe">{hatZeilen || alt.length > 0 ? euroText(lohnSumme) : null}</span>
          {kopfKnopf ? (
            <button
              type="button"
              className="akte-ablauf-knopf geld-knopf-klein"
              disabled={gesperrt}
              aria-busy={beschaeftigt === "buchen" || undefined}
              onClick={() => buchenKlick({ art: "auftrag" }, altauftrag)}
            >
              {beschaeftigt === "buchen" ? "Wird gebucht …" : "Lohn jetzt buchen"}
            </button>
          ) : null}
        </div>
        {altauftrag ? <p className="geld-leer">{ALTAUFTRAG_HINWEIS}</p> : null}
        {keineFirma.length > 0 ? <p className="geld-leer">{KEINE_FIRMA_HINWEIS}</p> : null}
        {personen.length === 0 ? (
          alt.length === 0 ? <p className="geld-leer">Kein bestätigtes Team.</p> : null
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
                        aria-label={`${p.name} ist gefahren`}
                        aria-busy={beschaeftigt === `gefahren:${p.employeeId}` || undefined}
                        onCheckedChange={(v) => void gefahren(p, v, hatZeilen, altauftrag)}
                      />
                      {beschaeftigt === `gefahren:${p.employeeId}` ? "Wird gespeichert …" : "ist gefahren"}
                    </label>
                  ) : null}
                </div>

                {p.lohn ? (
                  <LohnZeileAnsicht
                    titel="Lohn"
                    zeile={p.lohn}
                    aendernText={p.lohn.basis?.art === "pauschale" ? "Pauschale ändern" : "Stunden ändern"}
                    gesperrt={gesperrt}
                    prueftGerade={beschaeftigt === `geprueft:${p.lohn.id}`}
                    onAendern={() => p.lohn && setOffen({ art: "korrektur", zeile: p.lohn, name: p.name })}
                    onGeprueft={() => p.lohn && void geprueft(p.lohn)}
                  />
                ) : (
                  <div className="kosten-ohne">
                    <OhneLohnText p={p} />
                    {p.knopf ? (
                      <button
                        type="button"
                        className="akte-ablauf-knopf geld-knopf-klein"
                        disabled={gesperrt}
                        aria-label={`${LOHN_KNOPF_TEXT[p.knopf]} für ${p.name}`}
                        aria-busy={beschaeftigt === `erneut:${p.employeeId}` || undefined}
                        onClick={() => buchenKlick({ art: "person", person: p }, altauftrag)}
                      >
                        {beschaeftigt === `erneut:${p.employeeId}` ? "Wird gebucht …" : LOHN_KNOPF_TEXT[p.knopf]}
                      </button>
                    ) : null}
                  </div>
                )}

                {p.sprit ? (
                  <LohnZeileAnsicht
                    titel="Spritgeld"
                    zeile={p.sprit}
                    aendernText="Betrag ändern"
                    hinweis={p.spritHinweis === SPRIT_OHNE_FAHRER_TEXT ? p.spritHinweis : null}
                    gesperrt={gesperrt}
                    prueftGerade={beschaeftigt === `geprueft:${p.sprit.id}`}
                    onAendern={() => p.sprit && setOffen({ art: "korrektur", zeile: p.sprit, name: p.name })}
                    onGeprueft={() => p.sprit && void geprueft(p.sprit)}
                  />
                ) : p.spritHinweis ? (
                  <span className="kosten-marke">{p.spritHinweis}</span>
                ) : null}

                {p.offenCents > 0 ? (
                  <div className="kosten-person-fuss">
                    <button
                      type="button"
                      className="akte-ablauf-knopf geld-knopf-klein"
                      disabled={gesperrt}
                      aria-label={`${euroText(p.offenCents)} bezahlen an ${p.name}`}
                      onClick={() =>
                        setOffen({
                          art: "bezahlen",
                          employeeId: p.employeeId,
                          betragCents: p.offenCents,
                          // Lohn und Spritgeld dieses Auftrags mit offenem Rest, Lohn zuerst.
                          forderungIds: [p.lohn, p.sprit].filter((z): z is LohnZeile => !!z && z.offenCents > 0).map((z) => z.id),
                        })
                      }
                    >
                      {euroText(p.offenCents)} bezahlen
                    </button>
                  </div>
                ) : null}
              </li>
            ))}
          </ul>
        )}
        {alt.length > 0 ? (
          <ul className="geld-zeilen" aria-label="Altbuchungen">
            {alt.map((a) => (
              <li key={a.id} className="geld-zeile kosten-ausgabe">
                <span className="geld-zeile-tag">{tagKurz(a.datum)}</span>
                <span className="geld-zeile-text">
                  <span className="geld-zeile-details">{a.employeeName || "Ohne Namen"}</span>
                  <span className="geld-zeile-notiz">{["Altbuchung", a.text?.trim()].filter(Boolean).join(" · ")}</span>
                </span>
                <span className="geld-zeile-betrag">{euroText(a.betragCents)}</span>
              </li>
            ))}
          </ul>
        ) : null}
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
              const kategorie = (a.kategorie && KATEGORIE.get(a.kategorie)) || "Ausgabe";
              const zusatz = [
                a.beschreibung?.trim(),
                a.empfaenger?.trim(),
                a.anteil ? anteilHinweis(a.anteil) : null,
                a.storniert ? "storniert" : null,
                a.hatBeleg || a.stornoVonId ? null : "ohne Belegfoto",
              ]
                .filter(Boolean)
                .join(" · ");
              return (
                <li key={`${a.id}-${a.betragCents}`} className="geld-zeile kosten-ausgabe">
                  <span className="geld-zeile-tag">{tagKurz(a.datum)}</span>
                  <span className="geld-zeile-text">
                    <span className="geld-zeile-details">{a.anteil ? `${kategorie} (Anteil)` : kategorie}</span>
                    {zusatz ? <span className="geld-zeile-notiz">{zusatz}</span> : null}
                  </span>
                  <span className="geld-zeile-betrag">{ausgabeBetragText(a.betragCents)}</span>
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
            {kostenZusatz ? <dd className="kosten-fuss-zusatz">{kostenZusatz}</dd> : null}
          </div>
          <div data-ton={fuss.negativ ? "rose" : undefined}>
            <dt>Marge</dt>
            <dd>{fuss.margeText}</dd>
          </div>
        </dl>
      ) : (
        <p className="geld-leer">Marge gerade nicht verfügbar.</p>
      )}

      {dialoge}
    </GlassPanel>
  );
}

function LohnZeileAnsicht({
  titel,
  zeile: z,
  aendernText,
  hinweis,
  gesperrt,
  prueftGerade,
  onAendern,
  onGeprueft,
}: {
  titel: string;
  zeile: LohnZeile;
  aendernText: string;
  /** Dauerhafte Marke an der Zeile (Spritgeld ohne Fahrer); Stornieren geht über „Betrag ändern“. */
  hinweis?: string | null;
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
        {hinweis ? (
          <span className="kosten-marke" data-ton="gold">
            {hinweis}
          </span>
        ) : null}
      </span>
      <span className="geld-zeile-betrag">{euroText(z.betragCents)}</span>
      <span className="kosten-zeile-knoepfe">
        {grund ? (
          <button type="button" className="akte-ablauf-knopf geld-knopf-klein" disabled={gesperrt} aria-busy={prueftGerade || undefined} onClick={onGeprueft}>
            {prueftGerade ? "Wird gespeichert …" : "Geprüft, passt"}
          </button>
        ) : null}
        <button type="button" className="akte-ablauf-knopf geld-knopf-klein" data-ton="grau" disabled={gesperrt} onClick={onAendern}>
          {aendernText}
        </button>
      </span>
    </div>
  );
}

/** Text bei einer Person ohne aktive Lohnzeile: Grund in Gold, Altbuchung gedämpft, sonst „Noch kein Lohn gebucht“. */
function OhneLohnText({ p }: { p: KostenPerson }) {
  const a = ohneLohnAnzeige(p);
  return (
    <span className="kosten-ohne-text">
      {a.ton ? (
        <span className="kosten-marke" data-ton={a.ton}>
          {a.text}
        </span>
      ) : (
        a.text
      )}
    </span>
  );
}

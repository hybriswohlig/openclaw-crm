"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { GlassButton } from "@/components/glassyui/glass-button";
import { GlassInput } from "@/components/glassyui/glass-input";
import { GlassPanel } from "@/components/glassyui/glass-panel";
import { apiAufruf, jsonAufruf } from "@/components/neu/akte/api";
import type { SpritgeldAntwort, SpritgeldZeile } from "@/app/api/v1/geld/einstellungen/eingabe";
import { berlinDateString } from "@/lib/berlin-date";
import { GELDORT_ART_TEXT } from "@/lib/geldorte";
import { AboEinstellungen } from "./abo-vorlagen";
import { Abschnitt, useSpeichern } from "./abschnitt";
import { datumText, euroText } from "./einstellungen-logik";
import {
  GELDORT_WAHL_ARTEN,
  geldortAenderung,
  geldortEntwurfAus,
  geldortEntwurfNeu,
  geldortNeuKoerper,
  orteJeFirma,
  spritgeldAenderungen,
  spritgeldEntwurfAus,
  type GeldortEinstellung,
  type GeldortEntwurf,
  type GeldortWahlArt,
} from "./geld-logik";
import { Rueckfrage } from "./rueckfrage";
import { TEXT } from "./texte";

type Zustand =
  | { art: "laden" }
  | { art: "fehler"; meldung: string }
  | { art: "fertig"; orte: GeldortEinstellung[]; spritgeld: SpritgeldZeile[] };

/** Ein Lauf zur Zeit: ein zweiter Klick vor dem nächsten Bild läuft ins Leere. */
function useEinmal() {
  const sperre = useRef(false);
  return useCallback(async (f: () => Promise<unknown>) => {
    if (sperre.current) return;
    sperre.current = true;
    try {
      await f();
    } finally {
      sperre.current = false;
    }
  }, []);
}

/**
 * Abschnitt „Geld“ (P1a, Task 13, nur Admin): Geldorte je Firma anlegen,
 * Startbestand und Startdatum ändern, stilllegen; darunter Spritgeld je Firma
 * und die Abo-Vorlagen (P4).
 * Geldorte der Art `person` entstehen von selbst und stehen hier nicht.
 * Liest `GET /api/v1/geld/orte` und `GET /api/v1/geld/einstellungen`, nach
 * jedem Speichern beide neu.
 */
export function GeldEinstellungen({ portalZiel }: { portalZiel: HTMLElement | undefined }) {
  const [z, setZ] = useState<Zustand>({ art: "laden" });
  const [offen, setOffen] = useState<string | null>(null);
  const lauf = useRef(0);

  const laden = useCallback(async (still = false) => {
    const dieser = ++lauf.current;
    if (!still) setZ({ art: "laden" });
    const [o, s] = await Promise.all([
      apiAufruf<GeldortEinstellung[]>("/api/v1/geld/orte"),
      apiAufruf<SpritgeldAntwort>("/api/v1/geld/einstellungen"),
    ]);
    if (dieser !== lauf.current) return;
    if (o.ok && s.ok) {
      setZ({ art: "fertig", orte: o.data, spritgeld: s.data.spritgeld });
      return;
    }
    const meldung = !o.ok ? o.message : !s.ok ? s.message : "";
    if (still) toast.error(TEXT.geldLadeFehler, { description: meldung });
    else setZ({ art: "fehler", meldung });
  }, []);

  useEffect(() => {
    void laden();
  }, [laden]);

  const neuLaden = useCallback(() => laden(true), [laden]);

  return (
    <section className="einst-bereich" id="geld" aria-labelledby="einst-geld" aria-busy={z.art === "laden" || undefined}>
      <div className="einst-bereich-kopf">
        <h2 className="einst-bereich-titel" id="einst-geld">
          {TEXT.abschnittGeld}
        </h2>
        <p className="einst-satz">{TEXT.geldSatz}</p>
      </div>

      {z.art === "laden" ? <span className="lg-skeleton einst-skelett" role="status" aria-label={TEXT.geldLaden} /> : null}

      {z.art === "fehler" ? (
        <div className="einst-hinweis" role="alert">
          <p>
            {TEXT.geldLadeFehler} {z.meldung}
          </p>
          <GlassButton size="sm" onClick={() => void laden()}>
            {TEXT.erneut}
          </GlassButton>
        </div>
      ) : null}

      {z.art === "fertig" ? (
        <GlassPanel variant="panel" className="einst-firma">
          {z.spritgeld.length === 0 ? <p className="einst-leer">{TEXT.geldKeineFirma}</p> : null}
          {orteJeFirma(
            z.orte,
            z.spritgeld.map((f) => ({ id: f.firmaId, name: f.firmaName })),
          ).map((g) => (
            <Abschnitt
              key={g.firma.id}
              titel={g.firma.name}
              satz={TEXT.geldOrte}
              aktiv={false}
              laeuft={false}
              fehler={null}
              ohneKnopf
              kinder={
                <>
                  {g.orte.length === 0 ? <p className="einst-leer">{TEXT.geldOrteLeer}</p> : null}
                  {g.orte.length > 0 ? (
                    <ul className="einst-orte">
                      {g.orte.map((o) => (
                        <GeldortZeile
                          key={o.id}
                          ort={o}
                          offen={offen === o.id}
                          onOeffnen={() => setOffen(o.id)}
                          onSchliessen={() => setOffen(null)}
                          portalZiel={portalZiel}
                          onGespeichert={neuLaden}
                        />
                      ))}
                    </ul>
                  ) : null}
                  {offen === `neu:${g.firma.id}` ? (
                    <NeuerGeldort firmaId={g.firma.id} onSchliessen={() => setOffen(null)} onGespeichert={neuLaden} />
                  ) : (
                    <div>
                      <GlassButton type="button" size="sm" variant="ghost" onClick={() => setOffen(`neu:${g.firma.id}`)}>
                        {TEXT.geldOrtNeu}
                      </GlassButton>
                    </div>
                  )}
                </>
              }
            />
          ))}
          <Spritgeld liste={z.spritgeld} onGespeichert={neuLaden} />
          <AboEinstellungen orte={z.orte} firmen={z.spritgeld.map((f) => ({ id: f.firmaId, name: f.firmaName }))} />
        </GlassPanel>
      ) : null}
    </section>
  );
}

function startText(o: GeldortEinstellung): string {
  return TEXT.geldStartText.replace("{betrag}", euroText(o.startbestandCents / 100)).replace("{datum}", datumText(o.startDatum));
}

function GeldortZeile({
  ort,
  offen,
  onOeffnen,
  onSchliessen,
  portalZiel,
  onGespeichert,
}: {
  ort: GeldortEinstellung;
  offen: boolean;
  onOeffnen: () => void;
  onSchliessen: () => void;
  portalZiel: HTMLElement | undefined;
  onGespeichert: () => Promise<void>;
}) {
  const s = useSpeichern(onGespeichert);
  const einmal = useEinmal();
  const [frage, setFrage] = useState(false);
  const url = `/api/v1/geld/orte/${encodeURIComponent(ort.id)}`;

  function aktivSetzen(aktiv: boolean) {
    void einmal(() =>
      s.speichern(() => apiAufruf(url, jsonAufruf("PATCH", { aktiv })), aktiv ? TEXT.geldOrtAktiviert : TEXT.geldOrtStillgelegt),
    );
  }

  const zusatz = [GELDORT_ART_TEXT[ort.art], ort.liegtBeiText ? `${TEXT.geldLiegtBei} ${ort.liegtBeiText}` : null, startText(ort)]
    .filter(Boolean)
    .join(" · ");

  return (
    <li className="einst-ort" data-aus={!ort.aktiv || undefined} aria-busy={s.laeuft || undefined}>
      <div className="einst-ort-kopf">
        <div className="einst-ort-text">
          <span className="einst-ort-name">
            {ort.name}
            {ort.aktiv ? null : <span className="einst-marke">{TEXT.geldStillgelegt}</span>}
          </span>
          <span className="einst-satz">{zusatz}</span>
        </div>
        {offen ? null : (
          <div className="einst-knoepfe">
            {ort.aktiv ? (
              <>
                <GlassButton type="button" size="sm" variant="ghost" disabled={s.laeuft} onClick={onOeffnen}>
                  {TEXT.geldAendern}
                </GlassButton>
                <GlassButton type="button" size="sm" variant="ghost" disabled={s.laeuft} onClick={() => setFrage(true)}>
                  {TEXT.geldStilllegen}
                </GlassButton>
              </>
            ) : (
              <GlassButton
                type="button"
                size="sm"
                variant="ghost"
                disabled={s.laeuft}
                aria-busy={s.laeuft || undefined}
                onClick={() => aktivSetzen(true)}
              >
                {s.laeuft ? "Wird gespeichert …" : TEXT.geldAktivieren}
              </GlassButton>
            )}
          </div>
        )}
      </div>
      {!offen && s.fehler ? (
        <p className="einst-fehler" role="alert">
          {s.fehler}
        </p>
      ) : null}
      {offen ? <GeldortAendern ort={ort} onSchliessen={onSchliessen} onGespeichert={onGespeichert} /> : null}
      <Rueckfrage
        arten={frage ? ["geldortStilllegen"] : null}
        portalZiel={portalZiel}
        onNein={() => setFrage(false)}
        onJa={() => {
          setFrage(false);
          aktivSetzen(false);
        }}
      />
    </li>
  );
}

function GeldortAendern({
  ort,
  onSchliessen,
  onGespeichert,
}: {
  ort: GeldortEinstellung;
  onSchliessen: () => void;
  onGespeichert: () => Promise<void>;
}) {
  const [e, setE] = useState<GeldortEntwurf>(() => geldortEntwurfAus(ort));
  const [versucht, setVersucht] = useState(false);
  const s = useSpeichern(onGespeichert);
  const einmal = useEinmal();
  const geprueft = geldortAenderung(ort, e);
  const unveraendert = geprueft.ok && Object.keys(geprueft.wert).length === 0;

  function senden() {
    setVersucht(true);
    if (!geprueft.ok || unveraendert) return;
    const koerper = geprueft.wert;
    void einmal(async () => {
      const ok = await s.speichern(() => apiAufruf(`/api/v1/geld/orte/${encodeURIComponent(ort.id)}`, jsonAufruf("PATCH", koerper)));
      if (ok) onSchliessen();
    });
  }

  return (
    <GeldortFormular
      idBasis={`ort-${ort.id}`}
      e={e}
      setE={setE}
      mitArt={false}
      geprueft={geprueft}
      versucht={versucht}
      laeuft={s.laeuft}
      fehler={s.fehler}
      knopf={TEXT.speichern}
      knopfAus={unveraendert}
      onSenden={senden}
      onAbbrechen={onSchliessen}
    />
  );
}

function NeuerGeldort({
  firmaId,
  onSchliessen,
  onGespeichert,
}: {
  firmaId: string;
  onSchliessen: () => void;
  onGespeichert: () => Promise<void>;
}) {
  const [e, setE] = useState<GeldortEntwurf>(() => geldortEntwurfNeu(berlinDateString()));
  const [versucht, setVersucht] = useState(false);
  const s = useSpeichern(onGespeichert);
  const einmal = useEinmal();
  const geprueft = geldortNeuKoerper(firmaId, e);

  function senden() {
    setVersucht(true);
    if (!geprueft.ok) return;
    const { liegtBeiText, ...rest } = geprueft.wert;
    const koerper = liegtBeiText ? { ...rest, liegtBeiText } : rest;
    void einmal(async () => {
      const ok = await s.speichern(() => apiAufruf("/api/v1/geld/orte", jsonAufruf("POST", koerper)), TEXT.geldOrtAngelegt);
      if (ok) onSchliessen();
    });
  }

  return (
    <GeldortFormular
      idBasis={`neu-${firmaId}`}
      e={e}
      setE={setE}
      mitArt
      geprueft={geprueft}
      versucht={versucht}
      laeuft={s.laeuft}
      fehler={s.fehler}
      knopf={TEXT.geldOrtAnlegen}
      knopfAus={false}
      onSenden={senden}
      onAbbrechen={onSchliessen}
    />
  );
}

function GeldortFormular({
  idBasis,
  e,
  setE,
  mitArt,
  geprueft,
  versucht,
  laeuft,
  fehler,
  knopf,
  knopfAus,
  onSenden,
  onAbbrechen,
}: {
  idBasis: string;
  e: GeldortEntwurf;
  setE: (e: GeldortEntwurf) => void;
  mitArt: boolean;
  geprueft: { ok: true } | { ok: false; feld: keyof GeldortEntwurf; fehler: string };
  versucht: boolean;
  laeuft: boolean;
  fehler: string | null;
  knopf: string;
  knopfAus: boolean;
  onSenden: () => void;
  onAbbrechen: () => void;
}) {
  const falsch = !geprueft.ok && versucht ? geprueft.feld : null;
  const hinweisId = `${idBasis}-start-hinweis`;
  const artId = `${idBasis}-art`;
  const setz = (k: "name" | "liegtBei" | "start" | "datum") => (ev: React.ChangeEvent<HTMLInputElement>) =>
    setE({ ...e, [k]: ev.target.value });

  return (
    <form
      className="einst-ort-form"
      aria-busy={laeuft || undefined}
      noValidate
      onSubmit={(ev) => {
        ev.preventDefault();
        if (!laeuft) onSenden();
      }}
    >
      <div className="einst-ort-raster">
        <div className="einst-feld">
          <GlassInput
            label={TEXT.geldName}
            maxLength={80}
            value={e.name}
            onChange={setz("name")}
            disabled={laeuft}
            aria-invalid={falsch === "name" || undefined}
            autoFocus
          />
        </div>
        {mitArt ? (
          <div className="einst-feld">
            <label className="einst-label" htmlFor={artId}>
              {TEXT.geldArt}
            </label>
            <select
              id={artId}
              className="lg-input einst-auswahl"
              value={e.art}
              disabled={laeuft}
              aria-invalid={falsch === "art" || undefined}
              onChange={(ev) => setE({ ...e, art: ev.target.value as GeldortWahlArt })}
            >
              {GELDORT_WAHL_ARTEN.map((a) => (
                <option key={a} value={a}>
                  {GELDORT_ART_TEXT[a]}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        <div className="einst-feld">
          <GlassInput
            label={TEXT.geldLiegtBei}
            placeholder={TEXT.geldLiegtBeiPlatzhalter}
            maxLength={80}
            value={e.liegtBei}
            onChange={setz("liegtBei")}
            disabled={laeuft}
            aria-invalid={falsch === "liegtBei" || undefined}
          />
        </div>
        <div className="einst-feld">
          <GlassInput
            label={TEXT.geldStart}
            inputMode="decimal"
            value={e.start}
            onChange={setz("start")}
            disabled={laeuft}
            aria-invalid={falsch === "start" || undefined}
            aria-describedby={hinweisId}
          />
        </div>
        <div className="einst-feld">
          <GlassInput
            label={TEXT.geldStartDatum}
            type="date"
            required
            value={e.datum}
            onChange={setz("datum")}
            disabled={laeuft}
            aria-invalid={falsch === "datum" || undefined}
            aria-describedby={hinweisId}
          />
        </div>
      </div>
      <p className="einst-satz" id={hinweisId}>
        {TEXT.geldStartHinweis}
      </p>
      {!geprueft.ok && versucht ? (
        <p className="einst-fehler" role="alert">
          {geprueft.fehler}
        </p>
      ) : null}
      {fehler ? (
        <p className="einst-fehler" role="alert">
          {fehler}
        </p>
      ) : null}
      <div className="einst-knoepfe einst-ort-fuss">
        <GlassButton type="button" size="sm" variant="ghost" disabled={laeuft} onClick={onAbbrechen}>
          {TEXT.geldAbbrechen}
        </GlassButton>
        <GlassButton type="submit" size="sm" disabled={laeuft || knopfAus} aria-busy={laeuft || undefined}>
          {laeuft ? "Wird gespeichert …" : knopf}
        </GlassButton>
      </div>
    </form>
  );
}

function Spritgeld({ liste, onGespeichert }: { liste: SpritgeldZeile[]; onGespeichert: () => Promise<void> }) {
  const schluessel = JSON.stringify(liste);
  const [e, setE] = useState<Record<string, string>>(() => spritgeldEntwurfAus(liste));
  useEffect(() => setE(spritgeldEntwurfAus(JSON.parse(schluessel))), [schluessel]);
  const s = useSpeichern(onGespeichert);
  const einmal = useEinmal();

  const geprueft = spritgeldAenderungen(liste, e);
  const falscheFirma = geprueft.ok ? null : liste.find((z) => z.firmaId === geprueft.firmaId);
  const hinweis = geprueft.ok ? null : `${falscheFirma?.firmaName ?? ""}: ${geprueft.fehler}`;
  const aktiv = !s.laeuft && geprueft.ok && geprueft.aenderungen.length > 0;

  function senden() {
    if (!geprueft.ok || geprueft.aenderungen.length === 0) return;
    const aenderungen = geprueft.aenderungen;
    void einmal(() =>
      s.speichern(() =>
        Promise.all(aenderungen.map((a) => apiAufruf("/api/v1/geld/einstellungen", jsonAufruf("PATCH", a)))),
      ),
    );
  }

  return (
    <Abschnitt
      titel={TEXT.spritgeld}
      satz={TEXT.spritgeldSatz}
      aktiv={aktiv}
      laeuft={s.laeuft}
      fehler={s.fehler}
      hinweis={hinweis}
      onSpeichern={senden}
      kinder={
        liste.length === 0 ? (
          <p className="einst-leer">{TEXT.geldKeineFirma}</p>
        ) : (
          <div className="einst-raster">
            {liste.map((z) => (
              <div key={z.firmaId} className="einst-feld">
                <GlassInput
                  label={`${z.firmaName} (€)`}
                  aria-label={`${TEXT.spritgeldFeld}, ${z.firmaName}`}
                  inputMode="decimal"
                  value={e[z.firmaId] ?? ""}
                  disabled={s.laeuft}
                  onChange={(ev) => setE({ ...e, [z.firmaId]: ev.target.value })}
                  aria-invalid={(!geprueft.ok && geprueft.firmaId === z.firmaId) || undefined}
                />
              </div>
            ))}
          </div>
        )
      }
    />
  );
}

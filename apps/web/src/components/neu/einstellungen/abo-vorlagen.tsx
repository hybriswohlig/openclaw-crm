"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { GlassButton } from "@/components/glassyui/glass-button";
import { GlassInput } from "@/components/glassyui/glass-input";
import { apiAufruf, jsonAufruf } from "@/components/neu/akte/api";
import { euroText } from "@/lib/anzeige";
import { berlinDateString } from "@/lib/berlin-date";
import { ABO_RHYTHMUS_TEXT, ABO_RHYTHMEN, type AboRhythmus } from "@/lib/abo-vorlagen";
import { EXPENSE_CATEGORIES } from "@/lib/expense-categories";
import type { AboVorlageAnsicht, FaelligesAboAnsicht } from "@/services/abo-vorlagen";
import { Abschnitt, useSpeichern } from "./abschnitt";
import { aboAenderung, aboEntwurfAus, aboEntwurfNeu, aboKoerper, type AboEntwurf, type AboFeld } from "./abo-logik";
import type { GeldortEinstellung } from "./geld-logik";
import { verrechnungHinweis } from "@/components/neu/geld/verrechnung-logik";

const MONATE = ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"];

type Zustand = { art: "laden" } | { art: "fehler"; meldung: string } | { art: "fertig"; vorlagen: AboVorlageAnsicht[] };

/**
 * Abschnitt „Abos“ unter den Geldorten (P4, nur Admin): wiederkehrende
 * Ausgaben als Vorlage anlegen, ändern, aus- und einschalten. Gebucht wird
 * nie von selbst; fällige Abos stehen unter Geld › Übersicht. Liest und
 * schreibt `/api/v1/geld/abos`.
 */
export function AboEinstellungen({ orte, firmen }: { orte: GeldortEinstellung[]; firmen: { id: string; name: string }[] }) {
  const [z, setZ] = useState<Zustand>({ art: "laden" });
  const [offen, setOffen] = useState<string | null>(null);
  const lauf = useRef(0);

  const laden = useCallback(async () => {
    const dieser = ++lauf.current;
    const r = await apiAufruf<{ vorlagen: AboVorlageAnsicht[]; faellig: FaelligesAboAnsicht[] }>("/api/v1/geld/abos");
    if (dieser !== lauf.current) return;
    setZ(r.ok ? { art: "fertig", vorlagen: r.data.vorlagen } : { art: "fehler", meldung: r.message });
  }, []);

  useEffect(() => {
    void laden();
  }, [laden]);

  return (
    <Abschnitt
      titel="Abos"
      satz="Wiederkehrende Ausgaben wie Software oder Versicherung. Gebucht wird nie von selbst: Fällige Abos stehen unter Geld › Übersicht zum Buchen bereit."
      aktiv={false}
      laeuft={false}
      fehler={null}
      ohneKnopf
      kinder={
        <>
          {z.art === "laden" ? <span className="lg-skeleton einst-skelett" role="status" aria-label="Abos werden geladen" /> : null}
          {z.art === "fehler" ? (
            <div className="einst-hinweis" role="alert">
              <p>Abos konnten nicht geladen werden. {z.meldung}</p>
              <GlassButton size="sm" onClick={() => void laden()}>
                Erneut versuchen
              </GlassButton>
            </div>
          ) : null}
          {z.art === "fertig" ? (
            <>
              {z.vorlagen.length === 0 ? <p className="einst-leer">Noch keine Abos.</p> : null}
              {z.vorlagen.length > 0 ? (
                <ul className="einst-orte">
                  {z.vorlagen.map((v) => (
                    <AboZeile
                      key={v.id}
                      v={v}
                      orte={orte}
                      firmen={firmen}
                      offen={offen === v.id}
                      onOeffnen={() => setOffen(v.id)}
                      onSchliessen={() => setOffen(null)}
                      onGespeichert={laden}
                    />
                  ))}
                </ul>
              ) : null}
              {offen === "neu" ? (
                <AboFormular
                  idBasis="abo-neu"
                  start={aboEntwurfNeu(orte, berlinDateString())}
                  orte={orte}
                  firmen={firmen}
                  knopf="Abo anlegen"
                  onSenden={(e) => {
                    const g = aboKoerper(e);
                    if (!g.ok) return g;
                    return { ok: true, aufruf: () => apiAufruf("/api/v1/geld/abos", jsonAufruf("POST", { aktion: "anlegen", ...g.wert })), erfolg: "Abo angelegt." };
                  }}
                  onSchliessen={() => setOffen(null)}
                  onGespeichert={laden}
                />
              ) : (
                <div>
                  <GlassButton type="button" size="sm" variant="ghost" onClick={() => setOffen("neu")} disabled={orte.every((o) => !o.aktiv || o.art === "person")}>
                    Abo anlegen
                  </GlassButton>
                </div>
              )}
            </>
          ) : null}
        </>
      }
    />
  );
}

function AboZeile({
  v,
  orte,
  firmen,
  offen,
  onOeffnen,
  onSchliessen,
  onGespeichert,
}: {
  v: AboVorlageAnsicht;
  orte: GeldortEinstellung[];
  firmen: { id: string; name: string }[];
  offen: boolean;
  onOeffnen: () => void;
  onSchliessen: () => void;
  onGespeichert: () => Promise<void>;
}) {
  const s = useSpeichern(onGespeichert);
  const [j, m, d] = v.giltAb.split("-");
  const zusatz = [
    v.kategorieText,
    `${v.rhythmusText}, fällig ab ${d}.${m}.${j}`,
    `aus ${v.geldortName}${v.geldortAktiv ? "" : " (stillgelegt)"}`,
    `Kosten bei ${v.firmaName}`,
    v.notiz,
  ]
    .filter(Boolean)
    .join(" · ");

  function schalten(aktiv: boolean) {
    void s.speichern(() => apiAufruf("/api/v1/geld/abos", jsonAufruf("POST", { aktion: "aendern", id: v.id, aktiv })), aktiv ? "Abo eingeschaltet." : "Abo ausgeschaltet.");
  }

  return (
    <li className="einst-ort" data-aus={!v.aktiv || undefined} aria-busy={s.laeuft || undefined}>
      <div className="einst-ort-kopf">
        <div className="einst-ort-text">
          <span className="einst-ort-name">
            {v.name} {euroText(v.betragCents)}
            {v.aktiv ? null : <span className="einst-marke">ausgeschaltet</span>}
          </span>
          <span className="einst-satz">{zusatz}</span>
        </div>
        {offen ? null : (
          <div className="einst-knoepfe">
            <GlassButton type="button" size="sm" variant="ghost" disabled={s.laeuft} onClick={onOeffnen}>
              Ändern
            </GlassButton>
            <GlassButton type="button" size="sm" variant="ghost" disabled={s.laeuft} aria-busy={s.laeuft || undefined} onClick={() => schalten(!v.aktiv)}>
              {v.aktiv ? "Ausschalten" : "Einschalten"}
            </GlassButton>
          </div>
        )}
      </div>
      {!offen && s.fehler ? (
        <p className="einst-fehler" role="alert">
          {s.fehler}
        </p>
      ) : null}
      {offen ? (
        <AboFormular
          idBasis={`abo-${v.id}`}
          start={aboEntwurfAus(v)}
          orte={orte}
          firmen={firmen}
          knopf="Speichern"
          altGeldort={v.geldortAktiv ? null : { id: v.geldortId, name: v.geldortName }}
          onSenden={(e) => {
            const g = aboAenderung(v, e);
            if (!g.ok) return g;
            if (Object.keys(g.wert).length === 0) return { ok: false, feld: null, fehler: "Du hast nichts geändert." };
            return { ok: true, aufruf: () => apiAufruf("/api/v1/geld/abos", jsonAufruf("POST", { aktion: "aendern", id: v.id, ...g.wert })), erfolg: "Abo gespeichert." };
          }}
          onSchliessen={onSchliessen}
          onGespeichert={onGespeichert}
        />
      ) : null}
    </li>
  );
}

type Senden =
  | { ok: true; aufruf: () => ReturnType<typeof apiAufruf>; erfolg: string }
  | { ok: false; feld: AboFeld | null; fehler: string };

function AboFormular({
  idBasis,
  start,
  orte,
  firmen,
  knopf,
  altGeldort = null,
  onSenden,
  onSchliessen,
  onGespeichert,
}: {
  idBasis: string;
  start: AboEntwurf;
  orte: GeldortEinstellung[];
  firmen: { id: string; name: string }[];
  knopf: string;
  /** Stillgelegter Geldort, der schon an der Vorlage hängt: bleibt wählbar. */
  altGeldort?: { id: string; name: string } | null;
  onSenden: (e: AboEntwurf) => Senden;
  onSchliessen: () => void;
  onGespeichert: () => Promise<void>;
}) {
  const [e, setE] = useState<AboEntwurf>(start);
  const [falsch, setFalsch] = useState<{ feld: AboFeld | null; fehler: string } | null>(null);
  const s = useSpeichern(onGespeichert);
  const sperre = useRef(false);
  const wahlOrte = orte.filter((o) => o.aktiv && o.art !== "person");
  const firmaVon = (id: string | null | undefined) => (id ? (firmen.find((f) => f.id === id) ?? null) : null);
  const verrechnung = verrechnungHinweis(firmaVon(e.firmaId), firmaVon(orte.find((o) => o.id === e.geldortId)?.operatingCompanyId));
  const setz = (k: AboFeld) => (ev: React.ChangeEvent<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>) => setE({ ...e, [k]: ev.target.value });

  function geldortWaehlen(id: string) {
    const o = orte.find((x) => x.id === id);
    // Die Firma folgt dem Geldort, solange sie dazu passte (wie im Ausgabe-Dialog).
    const folgt = !e.firmaId || orte.find((x) => x.id === e.geldortId)?.operatingCompanyId === e.firmaId;
    setE({ ...e, geldortId: id, firmaId: folgt && o ? o.operatingCompanyId : e.firmaId });
  }

  async function senden(ev: React.FormEvent) {
    ev.preventDefault();
    if (sperre.current || s.laeuft) return;
    const r = onSenden(e);
    if (!r.ok) {
      setFalsch({ feld: r.feld, fehler: r.fehler });
      return;
    }
    setFalsch(null);
    sperre.current = true;
    try {
      const ok = await s.speichern(r.aufruf, r.erfolg);
      if (ok) onSchliessen();
    } finally {
      sperre.current = false;
    }
  }

  const id = (k: string) => `${idBasis}-${k}`;
  const ungueltig = (k: AboFeld) => falsch?.feld === k || undefined;

  return (
    <form className="einst-ort-form" aria-busy={s.laeuft || undefined} noValidate onSubmit={(ev) => void senden(ev)}>
      <div className="einst-ort-raster">
        <div className="einst-feld">
          <GlassInput label="Name" maxLength={80} value={e.name} onChange={setz("name")} disabled={s.laeuft} aria-invalid={ungueltig("name")} autoFocus placeholder="zum Beispiel Software" />
        </div>
        <div className="einst-feld">
          <GlassInput label="Betrag in Euro" inputMode="decimal" value={e.betrag} onChange={setz("betrag")} disabled={s.laeuft} aria-invalid={ungueltig("betrag")} placeholder="49,90" />
        </div>
        <div className="einst-feld">
          <label className="einst-label" htmlFor={id("kategorie")}>
            Kategorie
          </label>
          <select id={id("kategorie")} className="lg-input einst-auswahl" value={e.kategorie} onChange={setz("kategorie")} disabled={s.laeuft} aria-invalid={ungueltig("kategorie")}>
            {EXPENSE_CATEGORIES.map((k) => (
              <option key={k.value} value={k.value}>
                {k.label}
              </option>
            ))}
          </select>
        </div>
        <div className="einst-feld">
          <label className="einst-label" htmlFor={id("geldort")}>
            Woher kommt das Geld?
          </label>
          <select id={id("geldort")} className="lg-input einst-auswahl" value={e.geldortId} onChange={(ev) => geldortWaehlen(ev.target.value)} disabled={s.laeuft} aria-invalid={ungueltig("geldortId")}>
            <option value="">Bitte wählen</option>
            {firmen.map((f) => {
              const eigene = wahlOrte.filter((o) => o.operatingCompanyId === f.id);
              return eigene.length > 0 ? (
                <optgroup key={f.id} label={f.name}>
                  {eigene.map((o) => (
                    <option key={o.id} value={o.id}>
                      {o.name}
                    </option>
                  ))}
                </optgroup>
              ) : null;
            })}
            {altGeldort ? <option value={altGeldort.id}>{altGeldort.name} (stillgelegt)</option> : null}
          </select>
        </div>
        <div className="einst-feld">
          <label className="einst-label" htmlFor={id("firma")}>
            Kosten gehören zu
          </label>
          <select id={id("firma")} className="lg-input einst-auswahl" value={e.firmaId} onChange={setz("firmaId")} disabled={s.laeuft} aria-invalid={ungueltig("firmaId")}>
            <option value="">Bitte wählen</option>
            {firmen.map((f) => (
              <option key={f.id} value={f.id}>
                {f.name}
              </option>
            ))}
          </select>
        </div>
        <div className="einst-feld">
          <label className="einst-label" htmlFor={id("rhythmus")}>
            Rhythmus
          </label>
          <select
            id={id("rhythmus")}
            className="lg-input einst-auswahl"
            value={e.rhythmus}
            onChange={(ev) => {
              const r = ev.target.value as AboRhythmus;
              // Neuer Rhythmus gilt ab heute (wie im Dienst); „Fällig ab“ bleibt änderbar.
              setE({ ...e, rhythmus: r, monat: r === "jaehrlich" ? e.monat || "1" : "", giltAb: r !== start.rhythmus ? berlinDateString() : start.giltAb });
            }}
            disabled={s.laeuft}
          >
            {ABO_RHYTHMEN.map((r) => (
              <option key={r} value={r}>
                {ABO_RHYTHMUS_TEXT[r]}
              </option>
            ))}
          </select>
        </div>
        <div className="einst-feld">
          <GlassInput label="Tag im Monat" inputMode="numeric" value={e.tag} onChange={setz("tag")} disabled={s.laeuft} aria-invalid={ungueltig("tag")} />
        </div>
        {e.rhythmus === "jaehrlich" ? (
          <div className="einst-feld">
            <label className="einst-label" htmlFor={id("monat")}>
              Monat
            </label>
            <select id={id("monat")} className="lg-input einst-auswahl" value={e.monat} onChange={setz("monat")} disabled={s.laeuft} aria-invalid={ungueltig("monat")}>
              {MONATE.map((m, i) => (
                <option key={m} value={String(i + 1)}>
                  {m}
                </option>
              ))}
            </select>
          </div>
        ) : null}
        <div className="einst-feld">
          <GlassInput
            label="Fällig ab"
            type="date"
            value={e.giltAb}
            onChange={setz("giltAb")}
            disabled={s.laeuft}
            aria-invalid={ungueltig("giltAb")}
            aria-describedby={id("giltab-hilfe")}
          />
          <span className="einst-satz" id={id("giltab-hilfe")}>
            Erste Rechnung, die hier gebucht werden soll. Frühere Zeiträume stehen nie in „Fällige Abos“.
          </span>
        </div>
        <div className="einst-feld">
          <GlassInput label="Notiz (optional)" maxLength={500} value={e.notiz} onChange={setz("notiz")} disabled={s.laeuft} aria-invalid={ungueltig("notiz")} />
        </div>
      </div>
      {verrechnung ? <p className="einst-satz">{verrechnung}</p> : null}
      {falsch ? (
        <p className="einst-fehler" role="alert">
          {falsch.fehler}
        </p>
      ) : null}
      {s.fehler ? (
        <p className="einst-fehler" role="alert">
          {s.fehler}
        </p>
      ) : null}
      <div className="einst-knoepfe einst-ort-fuss">
        <GlassButton type="button" size="sm" variant="ghost" disabled={s.laeuft} onClick={onSchliessen}>
          Abbrechen
        </GlassButton>
        <GlassButton type="submit" size="sm" disabled={s.laeuft} aria-busy={s.laeuft || undefined}>
          {s.laeuft ? "Wird gespeichert …" : knopf}
        </GlassButton>
      </div>
    </form>
  );
}


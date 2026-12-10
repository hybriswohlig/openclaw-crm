"use client";

import Link from "next/link";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { GlassButton } from "@/components/glassyui/glass-button";
import { GlassSegmentedControl, GlassSegmentedControlItem } from "@/components/glassyui/glass-segmented-control";
import { GlassSwitch } from "@/components/glassyui/glass-switch";
import { tagKurz } from "@/lib/anzeige";
import {
  ABWESENHEIT_TEXT,
  FUEHRERSCHEINE,
  pruefeStammdaten,
  SATZ_ARBEIT_CENT_VORGABE,
  SATZ_FAHRT_CENT_VORGABE,
  type Abwesenheit,
  type EinsatzPerson,
  type Fuehrerschein,
  type KapazitaetTag,
  type Lohnart,
  type StammdatenEingabe,
  type StammdatenFehler,
} from "@/lib/einsatz";
import { mitAlt } from "@/lib/handy-links";
import { CREW_LOCALES, type CrewLocale } from "@/lib/crew/contract";
import { CREW_LOCALE_TEXT } from "@/lib/crew/telefon";
import { AbwesenheitListe } from "./abwesenheit-liste";
import { CrewLinkKarte } from "./crew-link-karte";
import { KontoPanel } from "./konto-panel";
import { abwesenheitenLaden, personAendern, personAnlegen } from "./mitarbeiter-api";

const FEHLER_TEXT: Record<StammdatenFehler, string> = {
  NAME_LEER: "Name fehlt.",
  NAME_LANG: "Name ist zu lang (höchstens 80 Zeichen).",
  WOHNORT_LANG: "Ort ist zu lang (höchstens 80 Zeichen).",
  PLZ_UNGUELTIG: "PLZ: fünf Ziffern, z. B. 70176.",
  SATZ_UNGUELTIG: "Sätze zwischen 1 und 200 Euro je Stunde.",
  TELEFON_UNGUELTIG: "Telefon: z. B. 0151 1234567 oder +49 151 1234567.",
  SPRACHE_UNGUELTIG: "Diese Sprache gibt es nicht.",
  STRASSE_LANG: "Straße ist zu lang (höchstens 120 Zeichen).",
  FUEHRERSCHEIN_UNGUELTIG: "Diese Führerscheinklasse gibt es nicht.",
  LOHNART_UNGUELTIG: "Lohn: nach Stunden oder Pauschale.",
  PAUSCHALE_UNGUELTIG: "Pauschale zwischen 1 und 2000 Euro je Auftrag.",
};

const FUEHRERSCHEIN_TEXT: Record<Fuehrerschein, string> = {
  keiner: "keiner",
  B: "B (Auto, Sprinter bis 3,5 t)",
  BE: "BE (Auto mit Anhänger)",
  C1: "C1 (bis 7,5 t)",
  C1E: "C1E (bis 7,5 t mit Anhänger)",
  C: "C (LKW)",
  CE: "CE (LKW mit Anhänger)",
};

interface Form {
  name: string;
  plz: string;
  wohnort: string;
  strasse: string;
  fuehrerschein: Fuehrerschein | "";
  kannSprinter: boolean;
  eigenerPkw: boolean;
  satzFahrt: string;
  satzArbeit: string;
  lohnart: Lohnart;
  pauschale: string;
  telefon: string;
  sprache: CrewLocale;
  fotoEinwilligung: boolean;
}

const euroFeld = (cent: number) => (cent / 100).toLocaleString("de-DE", { maximumFractionDigits: 2 });
const centAus = (t: string): number => {
  const n = Number(t.trim().replace(",", "."));
  return Number.isFinite(n) ? Math.round(n * 100) : Number.NaN;
};

function formAus(p: EinsatzPerson | null): Form {
  return {
    name: p?.name ?? "",
    plz: p?.plz ?? "",
    wohnort: p?.wohnort ?? "",
    strasse: p?.strasse ?? "",
    fuehrerschein: p?.fuehrerschein ?? "",
    kannSprinter: p?.kannSprinter ?? false,
    eigenerPkw: p?.eigenerPkw ?? false,
    satzFahrt: euroFeld(p?.satzFahrtCent ?? SATZ_FAHRT_CENT_VORGABE),
    satzArbeit: euroFeld(p?.satzArbeitCent ?? SATZ_ARBEIT_CENT_VORGABE),
    lohnart: p?.lohnart ?? "stunden",
    pauschale: p?.pauschaleCent ? euroFeld(p.pauschaleCent) : "",
    telefon: p?.telefon ?? "",
    sprache: p?.sprache ?? "de",
    fotoEinwilligung: !!p?.fotoEinwilligungAm,
  };
}

function eingabeAus(f: Form): StammdatenEingabe {
  return {
    name: f.name.trim(),
    plz: f.plz.trim() === "" ? null : f.plz.trim(),
    wohnort: f.wohnort.trim() === "" ? null : f.wohnort.trim(),
    strasse: f.strasse.trim() === "" ? null : f.strasse.trim(),
    fuehrerschein: f.fuehrerschein === "" ? null : f.fuehrerschein,
    kannSprinter: f.kannSprinter,
    eigenerPkw: f.eigenerPkw,
    satzFahrtCent: centAus(f.satzFahrt),
    satzArbeitCent: centAus(f.satzArbeit),
    lohnart: f.lohnart,
    // Nach Stunden bleibt die gemerkte Pauschale in der Datenbank stehen.
    ...(f.lohnart === "pauschale" ? { pauschaleCent: f.pauschale.trim() === "" ? null : centAus(f.pauschale) } : {}),
    telefon: f.telefon.trim() === "" ? null : f.telefon.trim(),
    sprache: f.sprache,
    fotoEinwilligung: f.fotoEinwilligung,
  };
}

/**
 * Panel einer Person (Plan 12a Task E): Name, PLZ und Ort, Sprinter, eigener
 * PKW, zwei Sätze; Deaktivieren und Reaktivieren mit Rückfrage; Ausnahmen;
 * nächste 14 Tage als Streifen. `person` null = neue Person anlegen.
 */
export function PersonPanel({
  person,
  kapazitaet,
  onGespeichert,
  onAbbrechen,
  onKontoGeaendert,
}: {
  person: EinsatzPerson | null;
  kapazitaet: KapazitaetTag[];
  onGespeichert: (p: EinsatzPerson) => void;
  onAbbrechen?: () => void;
  /** Nach einer Auszahlung aus dem Konto: Saldo in der Liste neu laden. */
  onKontoGeaendert?: () => void;
}) {
  const id = useId();
  const [form, setForm] = useState<Form>(() => formAus(person));
  const [speichert, setSpeichert] = useState(false);
  const [rueckfrage, setRueckfrage] = useState(false);
  const [abwesenheiten, setAbwesenheiten] = useState<Abwesenheit[] | null>(null);

  useEffect(() => {
    setForm(formAus(person));
    setRueckfrage(false);
    setAbwesenheiten(null);
    if (!person) return;
    let aktiv = true;
    void abwesenheitenLaden(person.id).then((r) => {
      if (aktiv) setAbwesenheiten(r.ok ? r.data : []);
    });
    return () => {
      aktiv = false;
    };
  }, [person]);

  const eingabe = eingabeAus(form);
  const fehler = pruefeStammdaten(eingabe, person === null);
  const neu = person === null;

  async function speichern() {
    if (fehler) return;
    setSpeichert(true);
    const r = neu ? await personAnlegen(eingabe) : await personAendern(person.id, eingabe);
    setSpeichert(false);
    if (!r.ok) {
      toast.error(neu ? "Person nicht angelegt." : "Änderung nicht gespeichert.", { description: r.message });
      return;
    }
    toast.success(neu ? `${r.data.name} angelegt.` : "Gespeichert.");
    onGespeichert(r.data);
  }

  async function aktivSetzen(aktiv: boolean) {
    if (!person) return;
    setSpeichert(true);
    const r = await personAendern(person.id, { aktiv });
    setSpeichert(false);
    setRueckfrage(false);
    if (!r.ok) {
      toast.error("Nicht umgestellt.", { description: r.message });
      return;
    }
    toast.success(aktiv ? `${r.data.name} ist wieder aktiv.` : `${r.data.name} ist deaktiviert.`);
    onGespeichert(r.data);
  }

  async function abwesenheitenNeu() {
    if (!person) return;
    const r = await abwesenheitenLaden(person.id);
    setAbwesenheiten(r.ok ? r.data : []);
  }

  const feld = (key: keyof Form) => ({
    value: form[key] as string,
    onChange: (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [key]: e.target.value })),
  });

  return (
    <div className="ma-panel">
      <div className="ma-abschnitt-kopf">
        <h2 className="ma-panel-titel">{neu ? "Neue Person" : person.name}</h2>
        {!neu && !person.aktiv ? <span className="ez-marke">deaktiviert</span> : null}
      </div>

      <div className="ma-felder">
        <label className="ma-feld ma-feld-breit">
          <span>Name</span>
          <input type="text" maxLength={80} autoComplete="off" {...feld("name")} />
        </label>
        <label className="ma-feld ma-feld-plz">
          <span>PLZ</span>
          <input type="text" inputMode="numeric" maxLength={5} autoComplete="off" {...feld("plz")} />
        </label>
        <label className="ma-feld">
          <span>Ort</span>
          <input type="text" maxLength={80} autoComplete="off" {...feld("wohnort")} />
        </label>
        <label className="ma-feld ma-feld-breit">
          <span>Straße (optional)</span>
          <input type="text" maxLength={120} autoComplete="off" {...feld("strasse")} />
        </label>
        <p className="ma-hinweis ma-feld-breit">Adresse nur für euch, nie für Bots, das Crew-Portal oder die Mitarbeiter-App. Ort reicht, wenn die Straße fehlt.</p>
        <label className="ma-feld ma-feld-breit">
          <span>Führerschein</span>
          <select value={form.fuehrerschein} onChange={(e) => setForm((f) => ({ ...f, fuehrerschein: e.target.value as Fuehrerschein | "" }))}>
            <option value="">unbekannt</option>
            {FUEHRERSCHEINE.map((k) => (
              <option key={k} value={k}>
                {FUEHRERSCHEIN_TEXT[k]}
              </option>
            ))}
          </select>
        </label>
        <div className="ma-schalter ma-feld-breit">
          <span className="ma-schalter-zeile">
            <GlassSwitch
              size="sm"
              checked={form.kannSprinter}
              onCheckedChange={(v) => setForm((f) => ({ ...f, kannSprinter: v }))}
              aria-labelledby={`${id}-sprinter`}
            />
            <span id={`${id}-sprinter`}>darf Sprinter fahren</span>
          </span>
          <span className="ma-schalter-zeile">
            <GlassSwitch
              size="sm"
              checked={form.eigenerPkw}
              onCheckedChange={(v) => setForm((f) => ({ ...f, eigenerPkw: v }))}
              aria-labelledby={`${id}-pkw`}
            />
            <span id={`${id}-pkw`}>kommt mit eigenem PKW</span>
          </span>
        </div>
        <label className="ma-feld">
          <span>Telefon</span>
          <input type="tel" inputMode="tel" maxLength={40} autoComplete="off" placeholder="0151 1234567" {...feld("telefon")} />
        </label>
        <label className="ma-feld">
          <span>Sprache</span>
          <select value={form.sprache} onChange={(e) => setForm((f) => ({ ...f, sprache: e.target.value as CrewLocale }))}>
            {CREW_LOCALES.map((l) => (
              <option key={l} value={l}>
                {CREW_LOCALE_TEXT[l]}
              </option>
            ))}
          </select>
        </label>
        <p className="ma-hinweis ma-feld-breit">Nummer für den Crew-Link per WhatsApp. Die Sprache gilt im Portal und in den Nachrichten.</p>
        <div className="ma-schalter ma-feld-breit">
          <span className="ma-schalter-zeile">
            <GlassSwitch
              size="sm"
              checked={form.fotoEinwilligung}
              onCheckedChange={(v) => setForm((f) => ({ ...f, fotoEinwilligung: v }))}
              aria-labelledby={`${id}-foto`}
            />
            <span id={`${id}-foto`}>Foto im Portal erlaubt (schriftlich)</span>
          </span>
        </div>
        <div className="ma-feld ma-feld-breit">
          <span id={`${id}-lohnart`}>Lohn</span>
          <GlassSegmentedControl
            className="ma-lohnart"
            value={form.lohnart}
            onValueChange={(v) => setForm((f) => ({ ...f, lohnart: v === "pauschale" ? "pauschale" : "stunden" }))}
            aria-labelledby={`${id}-lohnart`}
          >
            <GlassSegmentedControlItem value="stunden">nach Stunden</GlassSegmentedControlItem>
            <GlassSegmentedControlItem value="pauschale">Pauschale</GlassSegmentedControlItem>
          </GlassSegmentedControl>
        </div>
        {form.lohnart === "pauschale" ? (
          <>
            <label className="ma-feld">
              <span>Pauschale, € je Auftrag</span>
              <input type="text" inputMode="decimal" autoComplete="off" placeholder="z. B. 120" {...feld("pauschale")} />
            </label>
            <p className="ma-hinweis ma-feld-pauschale">Gilt je Auftrag, egal wie lange. Die Sätze bleiben für Aufträge mit Stundenlohn.</p>
          </>
        ) : null}
        <label className="ma-feld">
          <span>Satz Arbeit, € je Stunde</span>
          <input type="text" inputMode="decimal" {...feld("satzArbeit")} />
        </label>
        <label className="ma-feld">
          <span>Satz Fahrt, € je Stunde</span>
          <input type="text" inputMode="decimal" {...feld("satzFahrt")} />
        </label>
      </div>
      {fehler && (form.name.trim() !== "" || !neu) ? <p className="ma-fehler">{FEHLER_TEXT[fehler]}</p> : null}

      <div className="ma-knoepfe">
        {neu && onAbbrechen ? (
          <GlassButton type="button" variant="ghost" onClick={onAbbrechen} disabled={speichert}>
            Abbrechen
          </GlassButton>
        ) : null}
        <GlassButton type="button" onClick={() => void speichern()} disabled={!!fehler || speichert} aria-busy={speichert || undefined}>
          {speichert ? "Speichert …" : neu ? "Anlegen" : "Speichern"}
        </GlassButton>
      </div>

      {!neu ? (
        <>
          <KontoPanel personId={person.id} personName={person.name} onGeaendert={onKontoGeaendert} />
          <CrewLinkKarte person={person} />
          <Streifen personId={person.id} kapazitaet={kapazitaet} />
          {abwesenheiten === null ? (
            <p className="ma-leer">Abwesenheiten werden geladen …</p>
          ) : (
            <AbwesenheitListe employeeId={person.id} liste={abwesenheiten} onGeaendert={abwesenheitenNeu} />
          )}
          <div className="ma-abschnitt">
            <div className="ma-abschnitt-kopf">
              <h3>{person.aktiv ? "Deaktivieren" : "Reaktivieren"}</h3>
            </div>
            <p className="ma-hinweis">
              {person.aktiv
                ? "Deaktivierte Personen zählen nicht mehr in Kapazität und Vorschlag. Login, Zeiten und Saldo bleiben."
                : "Wieder aktiv: zählt in Kapazität und Vorschlag."}
            </p>
            {rueckfrage ? (
              <div className="ez-rueckfrage" role="alertdialog" aria-label="Rückfrage">
                <i aria-hidden="true" />
                <p>
                  {person.aktiv
                    ? `${person.name} deaktivieren? Bestehende Einsätze bleiben, neu einteilen geht nicht mehr.`
                    : `${person.name} wieder aktivieren?`}
                </p>
                <div className="ez-rueckfrage-knoepfe">
                  <GlassButton type="button" size="sm" variant="ghost" onClick={() => setRueckfrage(false)}>
                    Abbrechen
                  </GlassButton>
                  <GlassButton type="button" size="sm" onClick={() => void aktivSetzen(!person.aktiv)} disabled={speichert}>
                    {person.aktiv ? "Deaktivieren" : "Reaktivieren"}
                  </GlassButton>
                </div>
              </div>
            ) : (
              <GlassButton type="button" size="sm" variant="ghost" onClick={() => setRueckfrage(true)}>
                {person.aktiv ? "Deaktivieren …" : "Reaktivieren …"}
              </GlassButton>
            )}
          </div>
          <p className="ma-hinweis ma-alt">
            Login: <Link href={mitAlt("/employees")}>in der alten Oberfläche</Link>.
          </p>
        </>
      ) : null}
    </div>
  );
}

/** Nächste 14 Tage: frei, abwesend mit Art, belegt mit Link auf den Auftrag. */
function Streifen({ personId, kapazitaet }: { personId: string; kapazitaet: KapazitaetTag[] }) {
  if (kapazitaet.length === 0) return null;
  return (
    <div className="ma-abschnitt">
      <div className="ma-abschnitt-kopf">
        <h3>Nächste 14 Tage</h3>
      </div>
      <ol className="ma-streifen">
        {kapazitaet.map((k) => {
          const ab = k.abwesend.find((a) => a.person.id === personId);
          const belegt = k.belegt.find((b) => b.person.id === personId);
          const lage = ab ? "abwesend" : belegt ? "belegt" : k.frei.some((f) => f.id === personId) ? "frei" : "keine";
          return (
            <li key={k.tag} className="ma-tag" data-lage={lage}>
              <span className="ma-tag-datum">{tagKurz(k.tag)}</span>
              {ab ? <span className="ma-tag-text">{ABWESENHEIT_TEXT[ab.art]}</span> : null}
              {belegt
                ? belegt.deals.map((d) => (
                    <Link key={d.dealId} href={`/app/leads/${d.dealId}`} className="ma-tag-text ma-tag-link">
                      {d.titel}
                    </Link>
                  ))
                : null}
              {lage === "frei" ? <span className="ma-tag-text">frei</span> : null}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

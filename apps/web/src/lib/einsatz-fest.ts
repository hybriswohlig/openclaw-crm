/**
 * Einsatz fest vorgeben: Personen, Stunden, Fahrzeuge und Tage ersetzen die
 * Annahmen des Rechners in den Selbstkosten. Der Rechner wird nicht erneut gefragt.
 * Arbeit = Personen × Stunden × Satz, Puffer nur wenn gesetzt.
 * Fahrt = Fahrzeit je Person × Personen × Satz, derselbe Puffer.
 */
import type { KostenPosten, RechnerErgebnis } from "@/services/rechner/client";

export interface EinsatzFest {
  /** Personen im Team, ganzzahlig. */
  personen: number;
  /** Stunden je Person, nicht Personenstunden. */
  stunden: number;
  /** Tage, an denen die gewählten Fahrzeuge gemietet sind. */
  tage: number;
  /** Gruppenschlüssel (`sprinter@station`) oder Anzeigename. */
  fahrzeuge: string[];
  /** Puffer des Rechners auf Arbeit und Fahrt legen. */
  puffer: boolean;
  /** Nicht gesetzt. Hält die Union der Übersteuerungswerte lesbar. */
  bezeichnung?: undefined;
  betrag?: undefined;
  minuten?: undefined;
}

export interface FahrzeugWahl {
  key: string;
  name: string;
  tagessatz: number | null;
}

const KOMMA = new Intl.NumberFormat("de-DE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const KOMMA1 = new Intl.NumberFormat("de-DE", { maximumFractionDigits: 1 });

function zahl(wert: unknown): number | null {
  if (typeof wert === "number") return Number.isFinite(wert) ? wert : null;
  if (typeof wert === "string" && wert.trim() !== "") {
    const n = Number(wert.trim().replace(",", "."));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function ganz(wert: unknown, min: number, max: number): number | null {
  const n = zahl(wert);
  if (n === null || !Number.isInteger(n) || n < min || n > max) return null;
  return n;
}

/** Prüft die Eingabe. `null` hebt die Vorgabe auf; das prüft der Aufrufer. */
export function normalisiereEinsatz(wert: unknown): { ok: true; wert: EinsatzFest } | { ok: false; meldung: string } {
  if (!wert || typeof wert !== "object" || Array.isArray(wert)) return { ok: false, meldung: "Einsatz: Angaben fehlen" };
  const r = wert as Record<string, unknown>;
  const personen = ganz(r.personen, 1, 30);
  if (personen === null) return { ok: false, meldung: "Personen: ganze Zahl von 1 bis 30" };
  const stunden = zahl(r.stunden);
  if (stunden === null || stunden <= 0 || stunden > 24) return { ok: false, meldung: "Stunden je Person: größer als 0, höchstens 24" };
  const tage = ganz(r.tage, 1, 14);
  if (tage === null) return { ok: false, meldung: "Tage: ganze Zahl von 1 bis 14" };
  const roh = Array.isArray(r.fahrzeuge) ? r.fahrzeuge : [];
  if (roh.length > 6) return { ok: false, meldung: "Höchstens 6 Fahrzeuge" };
  const fahrzeuge: string[] = [];
  for (const f of roh) {
    if (typeof f !== "string" || f.trim() === "" || f.trim().length > 80) return { ok: false, meldung: "Fahrzeugname fehlt" };
    fahrzeuge.push(f.trim());
  }
  return { ok: true, wert: { personen, stunden: Math.round(stunden * 100) / 100, tage, fahrzeuge, puffer: r.puffer === true } };
}

/** Wirksame Vorgabe (letzte Nennung, aufgehoben = keine). */
export function einsatzAus(liste: readonly { art: string; key: string; wert: unknown }[]): EinsatzFest | null {
  let wert: unknown = null;
  let gesehen = false;
  for (const u of liste) {
    if (u.art === "einsatz" && u.key === "fest") {
      gesehen = true;
      wert = u.wert;
    }
  }
  if (!gesehen || wert === null) return null;
  const n = normalisiereEinsatz(wert);
  return n.ok ? n.wert : null;
}

export function einsatzGrund(e: EinsatzFest, namen: readonly string[]): string {
  const tage = e.tage === 1 ? "1 Tag" : `${e.tage} Tage`;
  const fz = namen.length > 0 ? `, ${namen.join(" + ")}` : "";
  const puffer = e.puffer ? ", mit Puffer" : "";
  return `Einsatz fest vorgegeben: ${e.personen} Personen × ${KOMMA1.format(e.stunden)} h, ${tage}${fz}${puffer}`;
}

/** Fahrzeuggruppen aus den Kostenzeilen, mit Tagessatz der Miete. */
export function fahrzeugWahl(e: RechnerErgebnis | null): FahrzeugWahl[] {
  const map = new Map<string, KostenPosten[]>();
  for (const p of e?.kosten?.posten ?? []) {
    if (!p.key?.startsWith("fahrzeug.")) continue;
    const key = p.key.split(".")[1];
    if (!key) continue;
    map.set(key, [...(map.get(key) ?? []), p]);
  }
  return [...map.entries()].map(([key, zeilen]) => {
    const miete = zeilen.find((z) => z.key != null && /\.(miete|tagespauschale)$/.test(z.key));
    const name = (miete ?? zeilen[0]).bezeichnung.split(":")[0].split(" · ")[0].trim() || key;
    const tagessatz = miete?.satz ?? (miete && miete.menge ? miete.betrag / miete.menge : null);
    return { key, name, tagessatz: tagessatz != null && Number.isFinite(tagessatz) ? tagessatz : null };
  });
}

function gewaehlt(g: FahrzeugWahl, keys: readonly string[]): boolean {
  const want = new Set(keys.map((s) => s.trim().toLocaleLowerCase("de-DE")));
  return want.has(g.key.toLocaleLowerCase("de-DE")) || want.has(g.name.toLocaleLowerCase("de-DE"));
}

function cent(eur: number): number {
  return Math.round(eur * 100);
}

function ausCent(c: number): number {
  return Math.round(c) / 100;
}

/**
 * Arbeitsstunden des Rechners beruhen nur auf dem Volumen (wenige bekannte Teile,
 * Tragezeit pauschal). Sonst null.
 */
export function arbeitsstundenSchaetzung(e: RechnerErgebnis | null): string | null {
  if (!e) return null;
  const positionen = e.positionen ?? [];
  const mitTreffer = positionen.some((p) => p.katalogTreffer === true || p.katalogTreffer === false);
  const bekannt = mitTreffer ? positionen.filter((p) => p.katalogTreffer === true).length : null;
  const quote = typeof e.volumen?.katalogquote === "number" ? e.volumen.katalogquote : null;
  const volumen =
    e.zeiten?.methode === "volumen" ||
    (quote !== null && quote < 0.8) ||
    (bekannt !== null && positionen.length >= 5 && bekannt / positionen.length < 0.5);
  if (!volumen) return null;
  const cbm = e.volumen?.ladeCbm ?? e.volumen?.nettoCbm ?? null;
  const teile = bekannt !== null && positionen.length > 0 ? `${bekannt} von ${positionen.length} Teilen bekannt` : null;
  const pauschal = e.zeiten?.methode === "volumen" || (quote !== null && quote < 0.8) ? "Tragezeit pauschal" : null;
  const kern = [cbm !== null ? `${KOMMA1.format(cbm)} m³` : null, teile, pauschal].filter((t): t is string => !!t);
  return kern.length > 0 ? `Arbeitsstunden sind geschätzt: ${kern.join(", ")}.` : "Arbeitsstunden sind geschätzt.";
}

function satzVon(posten: KostenPosten[] | undefined, key: string): number | null {
  const p = posten?.find((z) => z.key === key);
  return p?.satz != null && p.satz > 0 ? p.satz : null;
}

function fahrtMinJePerson(e: RechnerErgebnis, pufferProzent: number): number {
  const direkt = e.fahrtAufschluesselung?.fahrtMin;
  if (typeof direkt === "number" && direkt > 0) return direkt;
  const zeile = e.kosten?.posten?.find((p) => p.key === "personal.fahrt");
  const team = e.team?.groesse ?? null;
  if (zeile?.menge != null && zeile.menge > 0 && team != null && team > 0) {
    return (zeile.menge / team / (1 + pufferProzent / 100)) * 60;
  }
  return 0;
}

/**
 * Kopie des Ergebnisses: Arbeit, Fahrt und Fahrzeugmiete nach der Vorgabe,
 * Gemeinkosten im selben Satz auf die neue Zwischensumme. Teamgröße ist die
 * vorgegebene. Das Original bleibt für den Hinweis, was der Rechner gerechnet hat.
 */
export function ergebnisMitEinsatz(e: RechnerErgebnis, einsatz: EinsatzFest): RechnerErgebnis {
  const posten = (e.kosten?.posten ?? []).map((p) => ({ ...p }));
  const pufferProzent = einsatz.puffer ? e.kosten?.personalStunden?.pufferProzent ?? 0 : 0;
  const faktor = 1 + pufferProzent / 100;
  const satzArbeit = satzVon(posten, "personal.arbeit") ?? 0;
  const satzFahrt = satzVon(posten, "personal.fahrt") ?? satzArbeit;
  const arbeitH = einsatz.personen * einsatz.stunden * faktor;
  const fahrtMin = fahrtMinJePerson(e, e.kosten?.personalStunden?.pufferProzent ?? 0);
  const fahrtH = (fahrtMin / 60) * einsatz.personen * faktor;
  const arbeitCent = cent(arbeitH * satzArbeit);
  const fahrtCent = cent(fahrtH * satzFahrt);

  const ersetze = (key: string, menge: number, satz: number, betragCent: number, formel: string) => {
    const p = posten.find((z) => z.key === key);
    const betrag = ausCent(betragCent);
    const felder = { menge, einheit: "Std", satz, betrag, formel, quelle: "uebersteuert" as const };
    if (p) Object.assign(p, felder);
    else posten.push({ key, bezeichnung: key === "personal.arbeit" ? "Personal Arbeit" : "Personal Fahrt", ...felder });
  };
  const pufferText = pufferProzent > 0 ? ` + ${KOMMA1.format(pufferProzent)} % Puffer` : "";
  ersetze(
    "personal.arbeit",
    ausCent(cent(arbeitH)),
    satzArbeit,
    arbeitCent,
    `${einsatz.personen} Personen × ${KOMMA1.format(einsatz.stunden)} h × ${KOMMA.format(satzArbeit)} €/h${pufferText}`
  );
  ersetze(
    "personal.fahrt",
    ausCent(cent(fahrtH)),
    satzFahrt,
    fahrtCent,
    `${KOMMA1.format(fahrtMin / 60)} h je Person × ${einsatz.personen} Personen × ${KOMMA.format(satzFahrt)} €/h${pufferText}`
  );

  const gruppen = fahrzeugWahl({ ...e, kosten: { ...e.kosten, selbstkosten: e.kosten?.selbstkosten ?? 0, posten } });
  const behalten = new Set(gruppen.filter((g) => gewaehlt(g, einsatz.fahrzeuge)).map((g) => g.key));
  const ohneFremde = posten.filter((p) => {
    if (!p.key?.startsWith("fahrzeug.")) return true;
    return behalten.has(p.key.split(".")[1] ?? "");
  });
  for (const p of ohneFremde) {
    if (!p.key || !/\.(miete|tagespauschale)$/.test(p.key)) continue;
    const tagessatz = p.satz ?? (p.menge ? p.betrag / p.menge : 0);
    const betragCent = cent(einsatz.tage * tagessatz);
    p.menge = einsatz.tage;
    p.einheit = "Tag";
    p.satz = tagessatz;
    p.betrag = ausCent(betragCent);
    p.formel = `${einsatz.tage} ${einsatz.tage === 1 ? "Tag" : "Tage"} × ${KOMMA.format(tagessatz)} €`;
    p.quelle = "uebersteuert";
  }

  const istGk = (key: string | undefined) => key === "gemeinkosten" || !!key?.startsWith("gemeinkosten");
  const istVers = (key: string | undefined) => key === "versicherung" || !!key?.startsWith("versicherung");
  const altPosten = e.kosten?.posten ?? [];
  const summe = (zs: KostenPosten[], ohne: (key: string | undefined) => boolean) =>
    zs.filter((p) => !ohne(p.key)).reduce((s, p) => s + cent(p.betrag), 0);
  const altBasis = summe(altPosten, (k) => istGk(k) || istVers(k));
  const altGk = altPosten.filter((p) => istGk(p.key)).reduce((s, p) => s + cent(p.betrag), 0);
  const neuBasis = summe(ohneFremde, (k) => istGk(k) || istVers(k));
  if (altGk > 0 && altBasis > 0) {
    const gkCent = Math.round((altGk / altBasis) * neuBasis);
    const gk = ohneFremde.find((p) => istGk(p.key));
    if (gk) {
      gk.betrag = ausCent(gkCent);
      gk.formel = `${KOMMA1.format((altGk / altBasis) * 100)} % von ${KOMMA.format(ausCent(neuBasis))} €`;
      gk.quelle = "uebersteuert";
    }
  }
  const selbstCent = ohneFremde.reduce((s, p) => s + cent(p.betrag), 0);
  const selbst = ausCent(selbstCent);
  const namen = gruppen.filter((g) => behalten.has(g.key)).map((g) => g.name);
  return {
    ...e,
    team: { groesse: einsatz.personen, quelle: "vorgabe" },
    fahrzeugoptionen: namen.length > 0 ? [{ id: "einsatz", name: namen.join(" + "), fahrten: 1, km: 0, fahrtMin, teamgroesse: einsatz.personen }] : e.fahrzeugoptionen,
    empfehlungOptionId: namen.length > 0 ? "einsatz" : e.empfehlungOptionId,
    kosten: {
      ...e.kosten,
      selbstkosten: selbst,
      posten: ohneFremde,
      personenH: ausCent(cent(arbeitH)),
      personalStunden: {
        arbeitPm: Math.round(einsatz.personen * einsatz.stunden * 60),
        fahrerPm: 0,
        fahrzeitPm: Math.round(fahrtMin * einsatz.personen),
        pufferProzent,
        personenH: ausCent(cent(arbeitH)),
      },
    },
    preis: e.preis ? { ...e.preis, selbstkosten: selbst } : e.preis,
  };
}

/** Selbstkosten nach der Vorgabe, sonst die des Rechners. */
export function selbstkostenNachEinsatz(e: RechnerErgebnis | null, einsatz: EinsatzFest | null): number | null {
  if (!e) return null;
  const gezeigt = einsatz ? ergebnisMitEinsatz(e, einsatz) : e;
  const n = gezeigt.preis?.selbstkosten ?? gezeigt.kosten?.selbstkosten ?? null;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

/**
 * Abschnitt „Kosten“ der Akte (P1a, Task 12), reine Logik: Rechenbasis und
 * Stand einer Lohnzeile als Text, Personen aus Team, Lohnzeilen und
 * Prüfliste, Eingaben des Korrekturdialogs und der Fuß mit Erlös, Kosten,
 * Marge. Beträge in Cent, Zeiten in Minuten. Kein Gedankenstrich.
 */
import { datumKurz, euroText } from "@/lib/anzeige";
import { zahlwegText } from "@/lib/geldorte";
import type { LohnBasis } from "@/lib/lohn";
import type { LohnPruefung, LohnZeile } from "@/services/lohn";

/** Team-Eintrag aus `GET /api/v1/deals/[id]/lohn?mit=team` (bestätigte Personen). */
export interface TeamPerson {
  employeeId: string;
  name: string;
  istGefahren: boolean;
  /** Hat eine stornierte und keine aktive Lohnzeile an diesem Auftrag. */
  lohnStorniert: boolean;
  /** Hat eine stornierte und keine aktive Spritgeldzeile (ältere Antworten ohne Feld: false). */
  spritgeldStorniert?: boolean;
}

/** Antwort von `GET /api/v1/deals/[id]/lohn?mit=team`. */
export interface LohnDaten {
  zeilen: LohnZeile[];
  team: TeamPerson[];
}

/** Was der Fuß aus `GET /api/v1/deals/[id]/profit` braucht (Euro als Zahl). */
export interface ProfitKurz {
  revenue: number;
  costs: { total: number };
  profit: number;
  margin: number | null;
}

/** „5 h 30 min“, „1 h“, „45 min“, „0 min“. */
export function dauerText(min: number): string {
  const sicher = Math.max(0, Math.round(min));
  const h = Math.floor(sicher / 60);
  const m = sicher % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

const HERKUNFT: Record<"stempel" | "plan" | "manuell", string> = {
  stempel: "laut Stempel",
  plan: "laut Plan",
  manuell: "von Hand",
};

/** „5 h 30 min Arbeit × 20 €, 1 h Fahrt × 15 €, laut Stempel“, „Pauschale 120 €“, null → „ohne Angabe“. */
export function basisText(basis: LohnBasis | null): string {
  if (!basis) return "ohne Angabe";
  if (basis.art === "pauschale") return `Pauschale ${euroText(basis.betragCents)}`;
  const teile: string[] = [];
  if (basis.arbeitMin > 0 || basis.fahrtMin === 0) teile.push(`${dauerText(basis.arbeitMin)} Arbeit × ${euroText(basis.satzArbeitCents)}`);
  if (basis.fahrtMin > 0) teile.push(`${dauerText(basis.fahrtMin)} Fahrt × ${euroText(basis.satzFahrtCents)}`);
  teile.push(HERKUNFT[basis.herkunft] ?? "von Hand");
  return teile.join(", ");
}

/**
 * „offen 80 €“, „80 € offen, 40 € bezahlt“, „bezahlt am 03.12. bar aus Barkasse Kottke“
 * (Zahlweg aus der Art des Geldorts der letzten Zahlung; ohne Art nur „aus …“, ohne Geldort nur das Datum).
 */
export function standText(z: Pick<LohnZeile, "offenCents" | "bezahlt">): string {
  const bezahltCents = z.bezahlt.reduce((s, b) => s + b.betragCents, 0);
  if (z.offenCents > 0) {
    return bezahltCents > 0 ? `${euroText(z.offenCents)} offen, ${euroText(bezahltCents)} bezahlt` : `offen ${euroText(z.offenCents)}`;
  }
  const letzte = z.bezahlt[z.bezahlt.length - 1];
  if (!letzte) return "nichts offen";
  const tag = `bezahlt am ${datumKurz(letzte.datum)}`;
  if (!letzte.geldortName) return tag;
  const weg = letzte.geldortArt ? `${zahlwegText(letzte.geldortArt)} ` : "";
  return `${tag} ${weg}aus ${letzte.geldortName}`;
}

const GRUND_TEXT: Record<LohnPruefung["grund"], string> = {
  KEINE_ZEITEN: "Keine Zeiten",
  KEIN_SATZ: "Kein Satz hinterlegt",
  ABWEICHUNG: "Zeiten weichen stark vom Plan ab",
  NEUE_ZEITEN: "Neue Zeiten nach der Buchung",
  STORNIERT: "Lohn wurde storniert",
  NICHT_GEBUCHT: "Lohn noch nicht gebucht",
};

/** Grund aus `pruefen` oder der Prüfliste als Text; null ohne Grund. */
export function pruefGrundText(grund: string | null): string | null {
  if (!grund) return null;
  return GRUND_TEXT[grund as LohnPruefung["grund"]] ?? "Bitte prüfen";
}

export interface KostenPerson {
  employeeId: string;
  name: string;
  /** Bestätigt im Team; nur dann gibt es „ist gefahren“ und einen Buchen-Knopf. */
  imTeam: boolean;
  istGefahren: boolean;
  lohn: LohnZeile | null;
  sprit: LohnZeile | null;
  /** Grund ohne aktive Lohnzeile (letzter Lauf oder Knopf, Prüfliste, Storno); null ohne. */
  grund: string | null;
  /** Knopf je Person ohne aktive Lohnzeile, beide rufen `erneut`; null ohne Knopf. */
  knopf: LohnKnopf;
  /** Dauerhafter Hinweis zum Spritgeld (gebucht ohne Fahrer, oder storniert trotz Fahrer); null ohne. */
  spritHinweis: string | null;
  offenCents: number;
}

/** „Erneut buchen“ nach Storno, sonst „Lohn buchen“. */
export type LohnKnopf = "erneut" | "buchen" | null;

export const LOHN_KNOPF_TEXT: Record<Exclude<LohnKnopf, null>, string> = {
  erneut: "Erneut buchen",
  buchen: "Lohn buchen",
};

/**
 * Welcher Knopf je Person: nur bestätigt im Team und ohne aktive Lohnzeile.
 * Nach Storno „Erneut buchen“. Sonst „Lohn buchen“ (Grund egal: kein Satz,
 * keine Zeiten, nicht gebucht oder neu im Team), außer der Kopfknopf „Lohn
 * jetzt buchen“ steht da: dann gibt es noch gar keine Zeile, und der bucht alle.
 */
export function lohnKnopfAus(p: { imTeam: boolean; hatLohn: boolean; storniert: boolean }, kopfKnopf: boolean): LohnKnopf {
  if (!p.imTeam || p.hatLohn) return null;
  if (p.storniert) return "erneut";
  return kopfKnopf ? null : "buchen";
}

export const SPRIT_OHNE_FAHRER_TEXT = "Spritgeld gebucht, obwohl nicht als Fahrer markiert";
export const SPRIT_STORNIERT_TEXT = "Spritgeld wurde storniert und wird nicht automatisch neu gebucht.";

/** Antwort `gebucht: false` von `erneut` als Text; SCHON_GEBUCHT lädt nur neu. */
export const ERNEUT_GRUND_TEXT: Record<"KEINE_ZEITEN" | "KEIN_SATZ" | "SCHON_GEBUCHT", string> = {
  KEINE_ZEITEN: "Keine Zeiten",
  KEIN_SATZ: "Kein Satz hinterlegt",
  SCHON_GEBUCHT: "Lohn ist schon gebucht",
};

/**
 * Toast nach `erneut` mit `gebucht: true`: „Lohn für Ben gebucht.“, mit
 * Spritgeld aus demselben Aufruf „Lohn und Spritgeld für Ben gebucht.“; nach
 * Storno („Erneut buchen“) jeweils „neu gebucht“.
 */
export function personGebuchtText(name: string, erneut: boolean, spritgeld: boolean): string {
  const was = spritgeld ? "Lohn und Spritgeld" : "Lohn";
  return `${was} für ${name} ${erneut ? "neu gebucht" : "gebucht"}.`;
}

/**
 * Personen des Abschnitts: das bestätigte Team in seiner Reihenfolge, danach
 * Personen mit Zeilen, die nicht mehr im Team sind. Gründe ohne Lohnzeile
 * kommen aus dem letzten Buchungslauf oder Knopf (`lauf`), sonst aus der
 * Prüfliste dieses Auftrags, sonst „storniert“.
 */
export function personenAus(
  dealId: string,
  zeilen: LohnZeile[],
  team: TeamPerson[],
  pruefliste: LohnPruefung[],
  lauf: LohnPruefung[] = []
): KostenPerson[] {
  const ids = [...team.map((t) => t.employeeId)];
  for (const z of zeilen) if (!ids.includes(z.employeeId)) ids.push(z.employeeId);

  const kopfKnopf = buchenKnopfZeigen(team, zeilen);
  const grundAus = (liste: LohnPruefung[], employeeId: string) =>
    liste.find((p) => p.dealId === dealId && p.employeeId === employeeId && p.ledgerId === null)?.grund ?? null;

  return ids.map((employeeId) => {
    const t = team.find((x) => x.employeeId === employeeId) ?? null;
    const eigene = zeilen.filter((z) => z.employeeId === employeeId);
    const lohn = eigene.find((z) => z.quelle === "lohn") ?? null;
    const sprit = eigene.find((z) => z.quelle === "spritgeld") ?? null;
    const storniert = !lohn && !!t?.lohnStorniert;
    const grund = lohn ? null : (grundAus(lauf, employeeId) ?? grundAus(pruefliste, employeeId) ?? (storniert ? "STORNIERT" : null));
    const istGefahren = t?.istGefahren ?? false;
    const spritHinweis = !t
      ? null
      : sprit && !istGefahren
        ? SPRIT_OHNE_FAHRER_TEXT
        : !sprit && istGefahren && t.spritgeldStorniert
          ? SPRIT_STORNIERT_TEXT
          : null;
    return {
      employeeId,
      name: t?.name ?? eigene[0]?.employeeName ?? "Ohne Namen",
      imTeam: !!t,
      istGefahren,
      lohn,
      sprit,
      grund: pruefGrundText(grund),
      knopf: lohnKnopfAus({ imTeam: !!t, hatLohn: !!lohn, storniert }, kopfKnopf),
      spritHinweis,
      offenCents: eigene.reduce((s, z) => s + Math.max(0, z.offenCents), 0),
    };
  });
}

/** „Lohn jetzt buchen“: Team da, noch keine Zeile, und nicht alle bewusst storniert. */
export function buchenKnopfZeigen(team: TeamPerson[], zeilen: LohnZeile[]): boolean {
  return team.length > 0 && zeilen.length === 0 && team.some((t) => !t.lohnStorniert);
}

const GANZ = /^\d{1,4}$/;

/** Stunden- und Minutenfeld → Minuten (0 bis 1440); leer zählt als 0, sonst null. */
export function minutenAus(stunden: string, minuten: string): number | null {
  const h = stunden.trim() === "" ? "0" : stunden.trim();
  const m = minuten.trim() === "" ? "0" : minuten.trim();
  if (!GANZ.test(h) || !GANZ.test(m)) return null;
  const mm = Number(m);
  if (mm > 59) return null;
  const summe = Number(h) * 60 + mm;
  return summe <= 1440 ? summe : null;
}

/** Minuten → Felder des Dialogs. */
export function stundenFelder(min: number): { h: string; m: string } {
  const sicher = Math.max(0, Math.round(min));
  return { h: String(Math.floor(sicher / 60)), m: String(sicher % 60) };
}

const cent = (euro: number) => Math.round((Number.isFinite(euro) ? euro : 0) * 100);

/** Fuß: Erlös, Kosten, Marge in Cent, Marge als Text mit Prozent, falls es Erlös gibt. */
export function fussAus(p: ProfitKurz): { erloesCents: number; kostenCents: number; margeCents: number; margeText: string; negativ: boolean } {
  const margeCents = cent(p.profit);
  return {
    erloesCents: cent(p.revenue),
    kostenCents: cent(p.costs.total),
    margeCents,
    margeText: p.margin == null ? euroText(margeCents) : `${euroText(margeCents)} (${p.margin} %)`,
    negativ: margeCents < 0,
  };
}

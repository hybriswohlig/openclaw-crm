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
  /** Lohn dieses Auftrags steht als Altbuchung (vor den Geldorten) im Konto (fehlt: false). */
  altbuchung?: boolean;
}

/** Lohnzeile dieses Auftrags, auf die alte Art gebucht (vor den Geldorten); nur Anzeige. */
export interface AltLohn {
  id: string;
  employeeId: string;
  employeeName: string;
  betragCents: number;
  datum: string;
  text: string;
}

/** Antwort von `GET /api/v1/deals/[id]/lohn?mit=team` (`alt` fehlt bei älteren Antworten: leer). */
export interface LohnDaten {
  zeilen: LohnZeile[];
  team: TeamPerson[];
  alt?: AltLohn[];
  /** Termin des Auftrags liegt vor dem Start der neuen Lohnabrechnung (fehlt: false). Buchen nur nach Rückfrage. */
  altauftrag?: boolean;
}

// ─── Alte Aufträge (vor der neuen Lohnabrechnung) ─────────────────────────────

/** Rückfrage vor jedem Buchen an einem alten Auftrag; nur „Trotzdem buchen“ schickt `bestaetigt: true`. */
export const ALTAUFTRAG_FRAGE = {
  titel: "Lohn für einen alten Auftrag buchen?",
  text: "Dieser Auftrag liegt vor dem Start der neuen Lohnabrechnung. Wurde der Lohn schon auf dem alten Weg gebucht oder bezahlt (zum Beispiel auf der alten Mitarbeiter-Seite), dann bitte nicht noch einmal buchen.",
  abbrechen: "Abbrechen",
  knopf: "Trotzdem buchen",
} as const;

/** Dauerhafter Hinweis oben im Abschnitt Lohn eines alten Auftrags. */
export const ALTAUFTRAG_HINWEIS = "Auftrag aus der Zeit vor der neuen Lohnabrechnung. Löhne von damals stehen eventuell nur im Mitarbeiterkonto.";

/** Toast, wenn „ist gefahren“ an einem alten Auftrag eingeschaltet wird (kein Buchungslauf). */
export const GEFAHREN_ALTAUFTRAG_TEXT = "Gespeichert. Spritgeld wird bei alten Aufträgen nicht automatisch gebucht.";

/** Dauerhafter Hinweis oben im Abschnitt Lohn, wenn dem Auftrag die Firma fehlt. */
export const KEINE_FIRMA_HINWEIS = "Auftrag hat keine Firma. Bitte zuerst die Firma am Auftrag eintragen.";

/** Unterzeile unter „Kosten“ im Fuß, wenn Lohn plus Ausgaben nicht die Kosten ergeben. */
export const KOSTEN_ALT_HINWEIS = "enthält auch Sachbezüge und Erstattungen aus der alten Erfassung";

/** Klick auf „Lohn jetzt buchen“, „Lohn buchen“ oder „Erneut buchen“: erst fragen (alter Auftrag, noch nicht bestätigt) oder senden. */
export function buchenWeg(altauftrag: boolean, bestaetigt: boolean): "frage" | "senden" {
  return altauftrag && !bestaetigt ? "frage" : "senden";
}

/**
 * Abgelehnte Buchung: 409 mit Code ALTAUFTRAG, obwohl die Oberfläche das
 * nicht wusste (veraltete Daten), öffnet dieselbe Rückfrage. Nach einer
 * Bestätigung oder bei jedem anderen Fehler steht der Text des Servers da.
 */
export function buchenFehlerWeg(f: { status: number; code: string | null }, bestaetigt: boolean): "frage" | "fehler" {
  return f.status === 409 && f.code === "ALTAUFTRAG" && !bestaetigt ? "frage" : "fehler";
}

/**
 * „ist gefahren“ eingeschaltet: startet den Buchungslauf (Spritgeld) nur,
 * wenn es schon neue Zeilen gibt und der Auftrag kein alter ist. Ein alter
 * Auftrag speichert nur den Schalter.
 */
export function gefahrenLaufStarten(wert: boolean, hatZeilen: boolean, altauftrag: boolean): boolean {
  return wert && hatZeilen && !altauftrag;
}

/**
 * Abgelehnter Buchungslauf nach „ist gefahren“: 409 ALTAUFTRAG heißt, die
 * Daten wussten noch nicht, dass der Auftrag alt ist. Der Schalter fragt nie
 * nach (er bucht an alten Aufträgen gar nicht): gespeichert-Hinweis und neu
 * laden. Jeder andere Fehler zeigt den Text des Servers.
 */
export function gefahrenFehlerWeg(f: { status: number; code: string | null }): "altauftrag" | "fehler" {
  return f.status === 409 && f.code === "ALTAUFTRAG" ? "altauftrag" : "fehler";
}

/** Fuß: Hinweis, wenn die Kosten mehr enthalten als Lohn und Ausgaben des Abschnitts (Altbuchungen anderer Art); sonst null. */
export function kostenAbweichungHinweis(lohnCents: number, ausgabenCents: number, fussKostenCents: number): string | null {
  return lohnCents + ausgabenCents === fussKostenCents ? null : KOSTEN_ALT_HINWEIS;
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

/** Gründe der Prüfliste und des Buchungslaufs; KEINE_FIRMA und ALTBUCHUNG kommen mit der Fixwelle 2 dazu. */
export type PruefGrund = LohnPruefung["grund"] | "KEINE_FIRMA" | "ALTBUCHUNG";

/** Eintrag der Prüfliste oder eines Buchungslaufs, mit den neuen Gründen. */
export type PruefEintrag = Omit<LohnPruefung, "grund"> & { grund: PruefGrund };

export const ALTBUCHUNG_TEXT = "Lohn als Altbuchung erfasst";

/** Die eine Quelle der Grundtexte (Akte und Liste „Zu prüfen“). */
export const PRUEF_GRUND_TEXT: Record<PruefGrund, string> = {
  KEINE_ZEITEN: "Keine Zeiten",
  KEIN_SATZ: "Kein Satz hinterlegt",
  ABWEICHUNG: "Zeiten weichen stark vom Plan ab",
  NEUE_ZEITEN: "Neue Zeiten nach der Buchung",
  STORNIERT: "Lohn wurde storniert",
  NICHT_GEBUCHT: "Lohn noch nicht gebucht",
  KEINE_FIRMA: "Auftrag hat keine Firma",
  ALTBUCHUNG: ALTBUCHUNG_TEXT,
};

/** Grund aus `pruefen` oder der Prüfliste als Text; null ohne Grund. */
export function pruefGrundText(grund: string | null): string | null {
  if (!grund) return null;
  return PRUEF_GRUND_TEXT[grund as PruefGrund] ?? "Bitte prüfen";
}

export interface KostenPerson {
  employeeId: string;
  name: string;
  /** Bestätigt im Team; nur dann gibt es „ist gefahren“ und einen Buchen-Knopf. */
  imTeam: boolean;
  istGefahren: boolean;
  lohn: LohnZeile | null;
  sprit: LohnZeile | null;
  /** Grund ohne aktive Lohnzeile (letzter Lauf oder Knopf, Prüfliste, Storno); null ohne oder bei Altbuchung. */
  grund: string | null;
  /** Ohne aktive Lohnzeile, aber der Lohn steht als Altbuchung im Konto: kein Knopf, nie ein zweites Mal buchen. */
  altbuchung: boolean;
  /** Ohne aktive Lohnzeile und der Auftrag hat keine Firma (Grund KEINE_FIRMA oder Akte ohne Firma): kein Knopf. */
  keineFirma: boolean;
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
 * Welcher Knopf je Person: nur bestätigt im Team, ohne aktive Lohnzeile und
 * ohne Altbuchung (die würde sonst doppelt gebucht). Nach Storno „Erneut
 * buchen“. Sonst „Lohn buchen“ (Grund egal: kein Satz, keine Zeiten, nicht
 * gebucht oder neu im Team), außer der Kopfknopf „Lohn jetzt buchen“ steht
 * da: dann gibt es noch gar keine Zeile, und der bucht alle.
 */
export function lohnKnopfAus(
  p: { imTeam: boolean; hatLohn: boolean; storniert: boolean; altbuchung?: boolean; keineFirma?: boolean },
  kopfKnopf: boolean
): LohnKnopf {
  // Ohne Firma bucht der Server nichts (KEINE_FIRMA): kein Knopf, der Hinweis oben sagt, was zu tun ist.
  if (!p.imTeam || p.hatLohn || p.altbuchung || p.keineFirma) return null;
  if (p.storniert) return "erneut";
  return kopfKnopf ? null : "buchen";
}

export const SPRIT_OHNE_FAHRER_TEXT = "Spritgeld gebucht, obwohl nicht als Fahrer markiert";
export const SPRIT_STORNIERT_TEXT = "Spritgeld wurde storniert und wird nicht automatisch neu gebucht.";

/** Gründe von `erneut` mit `gebucht: false`, die danach bei der Person stehen. */
export type ErneutGrund = "KEINE_ZEITEN" | "KEIN_SATZ" | "KEINE_FIRMA" | "ALTBUCHUNG";

/** Antwort `gebucht: false` von `erneut` als Text; SCHON_GEBUCHT lädt nur neu. */
export const ERNEUT_GRUND_TEXT: Record<ErneutGrund | "SCHON_GEBUCHT", string> = {
  KEINE_ZEITEN: "Keine Zeiten",
  KEIN_SATZ: "Kein Satz hinterlegt",
  KEINE_FIRMA: PRUEF_GRUND_TEXT.KEINE_FIRMA,
  ALTBUCHUNG: ALTBUCHUNG_TEXT,
  SCHON_GEBUCHT: "Lohn ist schon gebucht",
};

/** Grund aus `erneut`, der bei der Person stehen bleibt; null für SCHON_GEBUCHT und Unbekanntes. */
export function erneutGrund(grund: string | undefined): ErneutGrund | null {
  return grund === "KEINE_ZEITEN" || grund === "KEIN_SATZ" || grund === "KEINE_FIRMA" || grund === "ALTBUCHUNG" ? grund : null;
}

/**
 * Toast nach `erneut` mit `gebucht: true`: „Lohn für Ben gebucht.“, mit
 * Spritgeld aus demselben Aufruf „Lohn und Spritgeld für Ben gebucht.“; nach
 * Storno („Erneut buchen“) jeweils „neu gebucht“.
 */
export function personGebuchtText(name: string, erneut: boolean, spritgeld: boolean): string {
  const was = spritgeld ? "Lohn und Spritgeld" : "Lohn";
  return `${was} für ${name} ${erneut ? "neu gebucht" : "gebucht"}.`;
}

/** Eintrag aus `gebuchtFuer` der Antwort von `buchen` (fehlt bei älteren Antworten). */
export interface GebuchtFuer {
  employeeId: string;
  employeeName: string;
  spritgeld: boolean;
  /** Lohn in diesem Lauf gebucht; fehlt das Feld, wird es aus dem Stand davor erschlossen. */
  lohn?: boolean;
}

/**
 * Toast nach „ist gefahren“ an, wenn der Buchungslauf lief: was für diese
 * Person gebucht wurde („Lohn und Spritgeld für Ben gebucht.“, „Spritgeld für
 * Ben gebucht.“, „Lohn für Ben gebucht.“) und, wenn der Lauf nebenbei andere
 * gebucht hat, „Außerdem Lohn gebucht für: Ali, Cem.“. Ob der Lohn dabei war:
 * `lohn` aus der Antwort, sonst ja, wenn die Person vorher keine Lohnzeile
 * hatte und der Lauf sie nicht ohne Zeile übersprungen hat. null ohne
 * `gebuchtFuer` (ältere Antwort) oder wenn nichts gebucht wurde.
 */
export function gefahrenText(
  employeeId: string,
  name: string,
  gebuchtFuer: readonly GebuchtFuer[] | undefined,
  vorher: { hatteLohn: boolean; uebersprungen: readonly PruefEintrag[] } = { hatteLohn: true, uebersprungen: [] }
): string | null {
  if (!gebuchtFuer) return null;
  const eigen = gebuchtFuer.find((g) => g.employeeId === employeeId);
  const andere = [...new Set(gebuchtFuer.filter((g) => g.employeeId !== employeeId).map((g) => g.employeeName.trim() || "Ohne Namen"))];
  const teile: string[] = [];
  if (eigen) {
    const lohn =
      eigen.lohn ??
      (!eigen.spritgeld || (!vorher.hatteLohn && !vorher.uebersprungen.some((u) => u.employeeId === employeeId && u.ledgerId === null)));
    const was = lohn && eigen.spritgeld ? "Lohn und Spritgeld" : eigen.spritgeld ? "Spritgeld" : "Lohn";
    teile.push(`${was} für ${name} gebucht.`);
  }
  if (andere.length > 0) teile.push(`Außerdem Lohn gebucht für: ${andere.join(", ")}.`);
  return teile.length > 0 ? teile.join(" ") : null;
}

/** Was bei einer Person ohne aktive Lohnzeile steht: Grund (gold), Altbuchung oder „Noch kein Lohn gebucht“. */
export function ohneLohnAnzeige(p: Pick<KostenPerson, "grund" | "altbuchung">): { text: string; ton: "gold" | null } {
  if (p.altbuchung) return { text: ALTBUCHUNG_TEXT, ton: null };
  if (p.grund) return { text: p.grund, ton: "gold" };
  return { text: "Noch kein Lohn gebucht", ton: null };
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
  pruefliste: readonly PruefEintrag[],
  lauf: readonly PruefEintrag[] = [],
  optionen: { ohneFirma?: boolean } = {}
): KostenPerson[] {
  const ids = [...team.map((t) => t.employeeId)];
  for (const z of zeilen) if (!ids.includes(z.employeeId)) ids.push(z.employeeId);

  const grundAus = (liste: readonly PruefEintrag[], employeeId: string): string | null =>
    liste.find((p) => p.dealId === dealId && p.employeeId === employeeId && p.ledgerId === null)?.grund ?? null;

  const basis = ids.map((employeeId) => {
    const t = team.find((x) => x.employeeId === employeeId) ?? null;
    const eigene = zeilen.filter((z) => z.employeeId === employeeId);
    const lohn = eigene.find((z) => z.quelle === "lohn") ?? null;
    const storniert = !lohn && !!t?.lohnStorniert;
    const grund = lohn ? null : (grundAus(lauf, employeeId) ?? grundAus(pruefliste, employeeId) ?? (storniert ? "STORNIERT" : null));
    // Altbuchung aus dem Team oder als Grund aus Lauf und Prüfliste: nie ein zweites Mal buchen.
    const altbuchung = !lohn && (!!t?.altbuchung || grund === "ALTBUCHUNG");
    // Ohne Firma (Grund vom Server oder Akte ohne Firma) bucht der Server nichts.
    const keineFirma = !lohn && !altbuchung && (grund === "KEINE_FIRMA" || (!!optionen.ohneFirma && !!t));
    return { employeeId, t, eigene, lohn, storniert, grund, altbuchung, keineFirma };
  });

  const kopfKnopf = buchenKnopfZeigen(team, zeilen, new Set(basis.filter((b) => b.keineFirma).map((b) => b.employeeId)));

  return basis.map(({ employeeId, t, eigene, lohn, storniert, grund, altbuchung, keineFirma }) => {
    const sprit = eigene.find((z) => z.quelle === "spritgeld") ?? null;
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
      grund: altbuchung ? null : pruefGrundText(grund),
      altbuchung,
      keineFirma,
      knopf: lohnKnopfAus({ imTeam: !!t, hatLohn: !!lohn, storniert, altbuchung, keineFirma }, kopfKnopf),
      spritHinweis,
      offenCents: eigene.reduce((s, z) => s + Math.max(0, z.offenCents), 0),
    };
  });
}

/** Lohn der Person an diesem Auftrag ist erfasst: aktive Lohnzeile, Altbuchung oder bewusst storniert. */
export function lohnGedeckt(t: TeamPerson, zeilen: readonly LohnZeile[]): boolean {
  return t.lohnStorniert || !!t.altbuchung || zeilen.some((z) => z.employeeId === t.employeeId && z.quelle === "lohn");
}

/**
 * „Lohn jetzt buchen“ (der Lauf über den ganzen Auftrag): nur solange es noch
 * gar keine neue Zeile gibt (danach hat jede Person ihren eigenen Knopf) und
 * mindestens eine Person im Team weder Lohnzeile noch Altbuchung noch Storno
 * hat und nicht an der fehlenden Firma hängt (`keineFirma`, Ids). Sind alle
 * so erfasst oder blockiert, fehlt der Knopf.
 */
export function buchenKnopfZeigen(
  team: readonly TeamPerson[],
  zeilen: readonly LohnZeile[],
  keineFirma: ReadonlySet<string> = new Set()
): boolean {
  return zeilen.length === 0 && team.some((t) => !lohnGedeckt(t, zeilen) && !keineFirma.has(t.employeeId));
}

/** Summe der Lohnzeilen und Altbuchungen des Auftrags (so zählt auch der Fuß die Kosten). */
export function lohnSummeCents(zeilen: readonly LohnZeile[], alt: readonly AltLohn[]): number {
  return zeilen.reduce((s, z) => s + z.betragCents, 0) + alt.reduce((s, a) => s + a.betragCents, 0);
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

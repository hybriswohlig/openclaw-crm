/**
 * Livegang Lohn und Geld (Task 14): Übertrag der Altsalden. Rein, ohne
 * Datenbank; das Startskript `scripts/geld-start.ts` liest die Zeilen, löst die
 * Firma auf und schreibt, was dieser Plan sagt.
 *
 * Altzeilen (`quelle` leer) nehmen nie an der Zuordnung von Auszahlungen zu
 * Forderungen teil. Ihr Saldo je Person und Firma kommt einmal als Paar ins
 * System, beide Zeilen mit demselben Datum und derselben Firma, ohne Auftrag:
 *
 *   Saldo B > 0 (Firma schuldet): `earning` −B `korrektur` (Gegenbuchung) und
 *                                 `earning` +B `uebertrag` (Forderung „Altsaldo“).
 *   Saldo B < 0 (zu viel gezahlt): `payment` −|B| `korrektur` (Gegenbuchung) und
 *                                 `payment` +|B| `uebertrag` (wird mit dem nächsten
 *                                 Lohn verrechnet).
 *   Saldo 0: nichts.
 *
 * Das Paar ändert keinen Saldo, in keinem Zeitraum und bei keiner Firma.
 * Gerechnet wird in ganzen Cent.
 *
 * Wer schon einen aktiven Übertrag hat (bei irgendeiner Firma), bekommt nie
 * einen zweiten. Stimmt sein heutiger Altsaldo nicht mehr mit dem Übertrag
 * überein, ist das eine Abweichung, die von Hand geklärt werden muss.
 */
import { createHash } from "node:crypto";
import { ledgerDelta, type EmployeeLedgerKind } from "./employee-ledger";
import { centZuEuroText, euroZuCent } from "./kosten-aufteilen";

export class UebertragFehler extends Error {}

/** Ledgerzeile, Firma vom Aufrufer schon aufgelöst. */
export interface AltZeile {
  employeeId: string;
  /** Gespeicherte Firma, sonst die heutige Firma des Auftrags; null: ohne Firma. */
  firmaId: string | null;
  kind: EmployeeLedgerKind;
  /** Betrag wie gespeichert (numeric als Text), Vorzeichen erlaubt. */
  betrag: string;
  quelle: string | null;
}

export interface UebertragPosten {
  employeeId: string;
  firmaId: string;
  /** Altsaldo in Cent: plus, was die Firma schuldet; minus, was zu viel gezahlt ist. */
  saldoCents: number;
}

export interface OhneFirmaPosten {
  employeeId: string;
  saldoCents: number;
  anzahl: number;
}

export interface FirmenSumme {
  firmaId: string;
  /** Summe der positiven Altsalden: was die Firma den Leuten schuldet. */
  schuldCents: number;
  /** Summe der negativen Altsalden als positive Zahl: zu viel gezahlt (Vorschuss). */
  vorschussCents: number;
}

/** Eine Firma einer Person mit Abweichung seit dem Übertrag. */
export interface AbweichungFirma {
  firmaId: string;
  /** Übertragen (aktive `uebertrag`-Zeilen, earning plus, payment minus). */
  uebertragenCents: number;
  /** Altsaldo heute (Zeilen ohne `quelle`, Firma wie im Plan). */
  altCents: number;
  /** altCents − uebertragenCents. */
  differenzCents: number;
}

export const GRUND_GEAENDERT = "Übertrag wurde nachträglich geändert oder storniert";

export interface Abweichung {
  employeeId: string;
  /**
   * betrag: Altsaldo heute ≠ übertragen. geaendert: kein sauberes aktives Paar
   * mehr (Übertrag storniert, gelöscht oder Gegenbuchung ohne Übertrag).
   */
  grund: "betrag" | "geaendert";
  /** Alle Firmen der Person mit Übertrag oder Altsaldo, nach firmaId. */
  firmen: AbweichungFirma[];
  gesamtUebertragenCents: number;
  gesamtAltCents: number;
}

export interface UebertragPlan {
  /** Saldo ≠ 0, Person ohne jeden aktiven Übertrag: wird geschrieben. */
  zuSchreiben: UebertragPosten[];
  /** Schon übertragen, Altsaldo gleich dem Übertrag: wird still übersprungen. */
  schonUebertragen: UebertragPosten[];
  /** Person mit Übertrag, deren Altsaldo heute davon abweicht: nichts schreiben, von Hand klären. */
  abweichungen: Abweichung[];
  /** Saldo genau 0: nichts zu tun. */
  ausgeglichen: UebertragPosten[];
  /** Altzeilen ohne Firma je Person: werden nicht geschrieben. */
  ohneFirma: OhneFirmaPosten[];
  /** Nur über `zuSchreiben`. */
  summenJeFirma: FirmenSumme[];
}

export interface UebertragZeile {
  kind: "earning" | "payment";
  /** Gespeicherter Betrag in Cent mit Vorzeichen (Gegenbuchung negativ). */
  betragCents: number;
  quelle: "korrektur" | "uebertrag";
  beschreibung: string;
}

export const GEGENBUCHUNG_TEXT = "Übertrag Altsaldo (Gegenbuchung)";

/** Schlüssel Person und Firma (leer = ohne Firma). */
export function schluessel(employeeId: string, firmaId: string | null): string {
  return `${employeeId}|${firmaId ?? ""}`;
}

/** Betrag als Text („-12.50“, „0.10“) in Cent; wirft bei ungültigem Wert. */
export function betragCents(betrag: string): number {
  const s = betrag.trim();
  const negativ = s.startsWith("-");
  const cent = euroZuCent(negativ ? s.slice(1) : s);
  if (cent === null) throw new UebertragFehler(`Ungültiger Betrag: ${betrag}`);
  return negativ ? -cent : cent;
}

/** Wirkung einer Zeile auf den Saldo in Cent (Art und Vorzeichen des Betrags). */
export function deltaCents(kind: EmployeeLedgerKind, betrag: string): number {
  const d = ledgerDelta(kind, betragCents(betrag));
  return d === 0 ? 0 : d;
}

/** 2026-12-10 → 10.12.2026 */
export function deDatum(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) throw new UebertragFehler(`Ungültiges Datum: ${iso}`);
  return `${m[3]}.${m[2]}.${m[1]}`;
}

/**
 * STICHTAG prüfen: leer → heute; sonst JJJJ-MM-TT, ein echtes Datum, nicht nach heute.
 * `heute` ist der Kalendertag in Berlin (JJJJ-MM-TT).
 */
export function stichtagPruefen(roh: string | undefined | null, heute: string): { stichtag: string } | { fehler: string } {
  const s = (roh ?? "").trim();
  if (s === "") return { stichtag: heute };
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return { fehler: `STICHTAG „${s}“ hat nicht die Form JJJJ-MM-TT.` };
  const [j, mo, t] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const d = new Date(Date.UTC(j, mo - 1, t));
  if (d.getUTCFullYear() !== j || d.getUTCMonth() !== mo - 1 || d.getUTCDate() !== t) {
    return { fehler: `STICHTAG „${s}“ ist kein gültiges Datum.` };
  }
  if (s > heute) return { fehler: `STICHTAG ${deDatum(s)} liegt in der Zukunft (heute ist ${deDatum(heute)}).` };
  return { stichtag: s };
}

/**
 * Prüft den Stichtag gegen die jüngste Altbuchung: liegt er davor, stimmt der
 * Text „Altsaldo bis …“ nicht. Gibt die Fehlermeldung zurück, sonst null.
 * `gesetzt`: STICHTAG kam aus der Umgebung (sonst ist er heute).
 */
export function stichtagGegenAltbuchungen(stichtag: string, altDaten: Iterable<string>, gesetzt = true): string | null {
  let juengste: string | null = null;
  for (const d of altDaten) if (juengste === null || d > juengste) juengste = d;
  if (juengste === null || stichtag >= juengste) return null;
  return gesetzt
    ? `Der Stichtag liegt vor der jüngsten Altbuchung (${deDatum(juengste)}). Bitte ohne STICHTAG starten oder ein späteres Datum wählen.`
    : `Der Stichtag (heute) liegt vor der jüngsten Altbuchung (${deDatum(juengste)}). Diese Altbuchung mit Datum in der Zukunft bitte zuerst prüfen.`;
}

/** Vergleich ohne Sprachregeln (fest, unabhängig von der Umgebung). */
const vgl = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Zeile mit `quelle` uebertrag oder korrektur (aktiv oder storniert), Firma wie
 * gespeichert. Andere Herkünfte werden ignoriert.
 */
export interface UebertragVorhanden {
  employeeId: string;
  firmaId: string | null;
  kind: EmployeeLedgerKind;
  betrag: string;
  quelle: string | null;
  /** `storniert_von_id` leer. */
  aktiv: boolean;
  dealId: string | null;
  beschreibung: string | null;
}

/** Gegenbuchung eines Übertrags: aktive `korrektur` mit genau dem Gegenbuchungstext, ohne Auftrag. */
export function istGegenbuchung(z: UebertragVorhanden): boolean {
  return z.quelle === "korrektur" && z.aktiv && z.dealId === null && z.beschreibung === GEGENBUCHUNG_TEXT;
}

/**
 * Plan aus allen Zeilen des Workspace. Nur Zeilen ohne `quelle` zählen zum
 * Altsaldo. `schon`: Zeilen mit `quelle` uebertrag oder korrektur.
 *
 * Eine Person „hatte einen Übertrag“, wenn sie irgendeine `uebertrag`-Zeile hat
 * (aktiv oder storniert) oder eine aktive Gegenbuchung (`istGegenbuchung`).
 * Sie bekommt nie ein neues Paar. Sauber ist ihr Übertrag nur, wenn keine
 * `uebertrag`-Zeile storniert ist und die aktiven `uebertrag`-Zeilen und die
 * Gegenbuchungen genau paarweise zusammenpassen (Firma, Art, Betrag mit
 * umgekehrtem Vorzeichen). Sonst: Abweichung „geändert oder storniert“.
 * Bei sauberem Übertrag muss je Firma (aus Altsaldo und Übertrag) der heutige
 * Altsaldo gleich dem übertragenen Betrag sein; eine Firma mit Altsaldo ≠ 0
 * ohne Übertrag zählt als 0 übertragen. Weicht eine Firma ab: Abweichung
 * „betrag“, sonst still unter `schonUebertragen`. Personen ohne Übertrag: je
 * Firma ein Paar (Saldo ≠ 0).
 */
export function uebertragPlanen(zeilen: readonly AltZeile[], schon: Iterable<UebertragVorhanden>): UebertragPlan {
  const uebertragen = new Map<string, number>();
  const mitUebertrag = new Set<string>();
  const storniert = new Set<string>();
  const aktivU = new Map<string, number>();
  /** Je Person: Zähler „Firma|Art|Cent“ (+1 je aktiver uebertrag-Zeile, −1 je passender Gegenbuchung). */
  const paarung = new Map<string, Map<string, number>>();
  const firmenAusUebertrag = new Map<string, Set<string>>();
  const zaehle = (emp: string, k: string, d: number) => {
    const m = paarung.get(emp) ?? new Map<string, number>();
    m.set(k, (m.get(k) ?? 0) + d);
    paarung.set(emp, m);
  };
  for (const s of schon) {
    const gegen = istGegenbuchung(s);
    if (s.quelle !== "uebertrag" && !gegen) continue;
    mitUebertrag.add(s.employeeId);
    const f = firmenAusUebertrag.get(s.employeeId) ?? new Set<string>();
    f.add(s.firmaId ?? "");
    firmenAusUebertrag.set(s.employeeId, f);
    if (s.quelle === "uebertrag" && !s.aktiv) {
      storniert.add(s.employeeId);
      continue;
    }
    const cents = betragCents(s.betrag);
    if (s.quelle === "uebertrag") {
      const k = schluessel(s.employeeId, s.firmaId);
      uebertragen.set(k, (uebertragen.get(k) ?? 0) + deltaCents(s.kind, s.betrag));
      zaehle(s.employeeId, `${s.firmaId ?? ""}|${s.kind}|${cents}`, 1);
      aktivU.set(s.employeeId, (aktivU.get(s.employeeId) ?? 0) + 1);
    } else {
      zaehle(s.employeeId, `${s.firmaId ?? ""}|${s.kind}|${-cents}`, -1);
    }
  }
  const sauber = (emp: string) =>
    !storniert.has(emp) && (aktivU.get(emp) ?? 0) > 0 && [...(paarung.get(emp)?.values() ?? [])].every((n) => n === 0);

  const mitFirma = new Map<string, UebertragPosten>();
  const ohne = new Map<string, OhneFirmaPosten>();
  for (const z of zeilen) {
    if (z.quelle !== null) continue;
    const d = deltaCents(z.kind, z.betrag);
    if (z.firmaId === null) {
      const p = ohne.get(z.employeeId) ?? { employeeId: z.employeeId, saldoCents: 0, anzahl: 0 };
      p.saldoCents += d;
      p.anzahl += 1;
      ohne.set(z.employeeId, p);
      continue;
    }
    const k = schluessel(z.employeeId, z.firmaId);
    const p = mitFirma.get(k) ?? { employeeId: z.employeeId, firmaId: z.firmaId, saldoCents: 0 };
    p.saldoCents += d;
    mitFirma.set(k, p);
  }

  const ordnung = (a: UebertragPosten, b: UebertragPosten) => vgl(a.firmaId, b.firmaId) || vgl(a.employeeId, b.employeeId);
  const alle = [...mitFirma.values()].sort(ordnung);
  const zuSchreiben: UebertragPosten[] = [];
  const schonUebertragen: UebertragPosten[] = [];
  const ausgeglichen: UebertragPosten[] = [];
  for (const p of alle) {
    if (mitUebertrag.has(p.employeeId)) continue;
    if (p.saldoCents === 0) ausgeglichen.push(p);
    else zuSchreiben.push(p);
  }

  // Personen mit Übertrag: je Firma vergleichen.
  const abweichungen: Abweichung[] = [];
  for (const emp of [...mitUebertrag].sort()) {
    const firmen = new Set<string>(firmenAusUebertrag.get(emp) ?? []);
    for (const k of mitFirma.keys()) {
      const [e, f] = [k.slice(0, k.indexOf("|")), k.slice(k.indexOf("|") + 1)];
      if (e === emp) firmen.add(f);
    }
    const liste: AbweichungFirma[] = [...firmen].sort(vgl).map((f) => {
      const k = schluessel(emp, f === "" ? null : f);
      const altCents = mitFirma.get(k)?.saldoCents ?? 0;
      const uebertragenCents = uebertragen.get(k) ?? 0;
      return { firmaId: f, uebertragenCents, altCents, differenzCents: altCents - uebertragenCents };
    });
    const istSauber = sauber(emp);
    if (!istSauber || liste.some((f) => f.differenzCents !== 0)) {
      abweichungen.push({
        employeeId: emp,
        grund: istSauber ? "betrag" : "geaendert",
        firmen: liste,
        gesamtUebertragenCents: liste.reduce((s, f) => s + f.uebertragenCents, 0),
        gesamtAltCents: liste.reduce((s, f) => s + f.altCents, 0),
      });
    } else {
      for (const f of liste) {
        if (f.uebertragenCents !== 0) schonUebertragen.push({ employeeId: emp, firmaId: f.firmaId, saldoCents: f.altCents });
      }
    }
  }
  schonUebertragen.sort(ordnung);

  const summen = new Map<string, FirmenSumme>();
  for (const p of zuSchreiben) {
    const s = summen.get(p.firmaId) ?? { firmaId: p.firmaId, schuldCents: 0, vorschussCents: 0 };
    if (p.saldoCents > 0) s.schuldCents += p.saldoCents;
    else s.vorschussCents += -p.saldoCents;
    summen.set(p.firmaId, s);
  }

  return {
    zuSchreiben,
    schonUebertragen,
    abweichungen,
    ausgeglichen,
    ohneFirma: [...ohne.values()].sort((a, b) => vgl(a.employeeId, b.employeeId)),
    summenJeFirma: [...summen.values()].sort((a, b) => vgl(a.firmaId, b.firmaId)),
  };
}

/** Die zwei Zeilen eines Übertrags: erst die Gegenbuchung, dann Forderung bzw. Auszahlung. */
export function uebertragsZeilen(p: Pick<UebertragPosten, "saldoCents">, stichtag: string): [UebertragZeile, UebertragZeile] {
  if (!Number.isInteger(p.saldoCents) || p.saldoCents === 0) {
    throw new UebertragFehler("Übertrag braucht einen Saldo in ganzen Cent ungleich 0.");
  }
  const bis = deDatum(stichtag);
  const betrag = Math.abs(p.saldoCents);
  if (p.saldoCents > 0) {
    return [
      { kind: "earning", betragCents: -betrag, quelle: "korrektur", beschreibung: GEGENBUCHUNG_TEXT },
      { kind: "earning", betragCents: betrag, quelle: "uebertrag", beschreibung: `Altsaldo bis ${bis}` },
    ];
  }
  return [
    { kind: "payment", betragCents: -betrag, quelle: "korrektur", beschreibung: GEGENBUCHUNG_TEXT },
    { kind: "payment", betragCents: betrag, quelle: "uebertrag", beschreibung: `Altsaldo bis ${bis} (zu viel gezahlt)` },
  ];
}

/** Saldo je Person und Firma in Cent über die gegebenen Zeilen (alle Herkünfte). */
export function saldenJe(
  zeilen: readonly { employeeId: string; firmaId: string | null; kind: EmployeeLedgerKind; betrag: string }[],
): Map<string, number> {
  const out = new Map<string, number>();
  for (const z of zeilen) {
    const k = schluessel(z.employeeId, z.firmaId);
    out.set(k, (out.get(k) ?? 0) + deltaCents(z.kind, z.betrag));
  }
  return out;
}

/** Abweichungen zwischen zwei Saldo-Karten (fehlender Schlüssel zählt als 0). */
export function saldenVergleichen(
  vorher: ReadonlyMap<string, number>,
  nachher: ReadonlyMap<string, number>,
): { schluessel: string; vorherCents: number; nachherCents: number }[] {
  const keys = new Set([...vorher.keys(), ...nachher.keys()]);
  const out: { schluessel: string; vorherCents: number; nachherCents: number }[] = [];
  for (const k of [...keys].sort()) {
    const a = vorher.get(k) ?? 0;
    const b = nachher.get(k) ?? 0;
    if (a !== b) out.push({ schluessel: k, vorherCents: a, nachherCents: b });
  }
  return out;
}

// ─── Hindernisse vor dem Schreiben ────────────────────────────────────────────

export const FIRMA_ABWEICHUNG_TEXT = "Gespeicherte Firma weicht von der Firma des Auftrags ab";
/** Hindernis ohne Schalter: der ganze Lauf schreibt nichts. */
export const NICHTS_BIS_GEKLAERT = "Es wird nichts geschrieben, bis das geklärt ist.";
/** Mit Schalter (ABWEICHUNG_OK, FIRMA_ABWEICHUNG_OK): nur diese Person bleibt außen vor. */
export const NUR_PERSON_NICHTS = "Für diese Person wird nichts geschrieben.";

/**
 * Altzeilen (`quelle` leer), deren gespeicherte Firma nicht die heutige Firma
 * ihres Auftrags ist. Der Übertrag nimmt die gespeicherte Firma, das
 * Mitarbeiterkonto zeigt die Zeile bei der Firma des Auftrags.
 */
export function firmaAbweichend<T extends { firmaId: string | null; dealId: string | null; quelle: string | null }>(
  zeilen: readonly T[],
  dealFirma: ReadonlyMap<string, string>,
): { zeile: T; dealFirma: string }[] {
  const out: { zeile: T; dealFirma: string }[] = [];
  for (const z of zeilen) {
    if (z.quelle !== null || z.firmaId === null || z.dealId === null) continue;
    const f = dealFirma.get(z.dealId);
    if (f !== undefined && f !== z.firmaId) out.push({ zeile: z, dealFirma: f });
  }
  return out;
}

/**
 * Je Person mit abweichender Firma (siehe `firmaAbweichend`), für die dieser
 * Lauf ein Übertragspaar schreiben würde, ein Hindernis. `ok`
 * (FIRMA_ABWEICHUNG_OK=j): keine Hindernisse, der Übertrag landet bei der
 * gespeicherten Firma. Personen mit schon geschriebenem Übertrag bekommen
 * nichts Neues und blockieren daher nicht.
 */
export function firmaAbweichungHindernisse(
  abweichend: readonly { zeile: { employeeId: string } }[],
  zuSchreiben: readonly Pick<UebertragPosten, "employeeId">[],
  ok: boolean,
  person: (id: string) => string,
): string[] {
  if (ok) return [];
  const geschrieben = new Set(zuSchreiben.map((p) => p.employeeId));
  const anzahl = new Map<string, number>();
  for (const a of abweichend) {
    if (geschrieben.has(a.zeile.employeeId)) anzahl.set(a.zeile.employeeId, (anzahl.get(a.zeile.employeeId) ?? 0) + 1);
  }
  return [...anzahl]
    .sort(([a], [b]) => person(a).localeCompare(person(b), "de") || vgl(a, b))
    .map(([emp, n]) => `${FIRMA_ABWEICHUNG_TEXT}: ${person(emp)} (${n} ${n === 1 ? "Buchung" : "Buchungen"}, Liste in Abschnitt 5). ${NICHTS_BIS_GEKLAERT}`);
}

/** Stand einer Firma im Workspace. */
export type FirmaStand = "da" | "geloescht" | "unbekannt";

/**
 * Altsaldo, der bei einer gelöschten (oder im Workspace unbekannten) Firma
 * landen würde: je Paar ein Hindernis, nie überspringbar.
 */
export function geloeschteFirmaHindernisse(
  zuSchreiben: readonly UebertragPosten[],
  stand: (firmaId: string) => FirmaStand,
  person: (id: string) => string,
  firmaName: (id: string) => string,
): string[] {
  const out: string[] = [];
  for (const p of zuSchreiben) {
    const st = stand(p.firmaId);
    if (st === "da") continue;
    const wo = st === "geloescht" ? `gelöschter Firma ${firmaName(p.firmaId)}` : `unbekannter Firma (${p.firmaId})`;
    out.push(`Altsaldo bei ${wo}: ${person(p.employeeId)} · ${centZuEuroText(p.saldoCents)}. ${NICHTS_BIS_GEKLAERT}`);
  }
  return out.sort(vgl);
}

export const LOHN_DOPPELT_TEXT = "Lohn doppelt erfasst (alt und neu)";

/** Person und Auftrag mit aktivem neuem Lohn (`quelle` lohn) und altem Lohn (`quelle` leer, earning). */
export interface LohnDoppelt {
  employeeId: string;
  dealId: string;
  /** Summe der aktiven Lohnzeilen (nicht storniert). */
  neuCents: number;
  /** Summe der alten Lohnzeilen. */
  altCents: number;
}

/**
 * Findet Lohn, der für dieselbe Person und denselben Auftrag alt und neu
 * erfasst ist. Der Übertrag nähme den alten Lohn in den Altsaldo, der neue
 * bliebe Forderung: die Person stünde doppelt im Plus.
 */
export function lohnDoppelt(
  zeilen: readonly { employeeId: string; dealId: string | null; kind: EmployeeLedgerKind; betrag: string; quelle: string | null; storniertVonId: string | null }[],
): LohnDoppelt[] {
  const je = new Map<string, LohnDoppelt & { hatNeu: boolean; hatAlt: boolean }>();
  for (const z of zeilen) {
    if (z.dealId === null) continue;
    const neu = z.quelle === "lohn" && z.storniertVonId === null;
    const alt = z.quelle === null && z.kind === "earning";
    if (!neu && !alt) continue;
    const k = `${z.employeeId}|${z.dealId}`;
    const e = je.get(k) ?? { employeeId: z.employeeId, dealId: z.dealId, neuCents: 0, altCents: 0, hatNeu: false, hatAlt: false };
    if (neu) {
      e.neuCents += betragCents(z.betrag);
      e.hatNeu = true;
    } else {
      e.altCents += betragCents(z.betrag);
      e.hatAlt = true;
    }
    je.set(k, e);
  }
  return [...je.values()]
    .filter((e) => e.hatNeu && e.hatAlt)
    .map(({ employeeId, dealId, neuCents, altCents }) => ({ employeeId, dealId, neuCents, altCents }))
    .sort((a, b) => vgl(a.employeeId, b.employeeId) || vgl(a.dealId, b.dealId));
}

/**
 * Zeile für die Ausgabe: Person, Auftrag, beide Beträge. `ok` (ABWEICHUNG_OK=j):
 * nur für diese Person nichts; sonst schreibt der ganze Lauf nichts.
 */
export function lohnDoppeltText(d: LohnDoppelt, person: (id: string) => string, ok: boolean): string {
  return `${LOHN_DOPPELT_TEXT}: ${person(d.employeeId)} · Auftrag ${d.dealId} · neu ${centZuEuroText(d.neuCents)} · alt ${centZuEuroText(d.altCents)}. ${ok ? NUR_PERSON_NICHTS : NICHTS_BIS_GEKLAERT}`;
}

/** Plan ohne diese Personen: ihre Paare fallen aus `zuSchreiben` und aus den Summen. */
export function planOhnePersonen(plan: UebertragPlan, personen: ReadonlySet<string>): UebertragPlan {
  if (personen.size === 0) return plan;
  const zuSchreiben = plan.zuSchreiben.filter((p) => !personen.has(p.employeeId));
  const summen = new Map<string, FirmenSumme>();
  for (const p of zuSchreiben) {
    const s = summen.get(p.firmaId) ?? { firmaId: p.firmaId, schuldCents: 0, vorschussCents: 0 };
    if (p.saldoCents > 0) s.schuldCents += p.saldoCents;
    else s.vorschussCents += -p.saldoCents;
    summen.set(p.firmaId, s);
  }
  return { ...plan, zuSchreiben, summenJeFirma: [...summen.values()].sort((a, b) => vgl(a.firmaId, b.firmaId)) };
}

/** Name für den Vergleich von Geldorten: ohne Rand, klein. */
export function geldortNameKey(name: string): string {
  return name.trim().toLocaleLowerCase("de");
}

/** Soll-Geldorte, die es bei ihrer Firma (Name ohne Rand und Groß/klein) noch nicht gibt. */
export function fehlendeGeldorte<T extends { firmaId: string; name: string }>(
  soll: readonly T[],
  vorhanden: readonly { firmaId: string; name: string }[],
): { fehlt: T[]; da: T[] } {
  const da = new Set(vorhanden.map((v) => `${v.firmaId}|${geldortNameKey(v.name)}`));
  const out = { fehlt: [] as T[], da: [] as T[] };
  for (const s of soll) (da.has(`${s.firmaId}|${geldortNameKey(s.name)}`) ? out.da : out.fehlt).push(s);
  return out;
}

/** Alles, was ein Schreiblauf schreiben würde; daraus wird der Plan-Code. */
export interface PlanInhalt {
  ws: string;
  stichtag: string;
  ohneUebertrag: boolean;
  /** FIRMA_ABWEICHUNG_OK=j: Übertrag trotz abweichender Firma (bei der gespeicherten Firma). */
  firmaAbweichungOk: boolean;
  geldorte: { firmaId: string; name: string; art: string; liegtBeiText: string | null; startDatum: string }[];
  einstellungen: { firmaId: string; cents: number }[];
  /** Geplante Paare (bei OHNE_UEBERTRAG werden sie nicht geschrieben und zählen nicht). */
  paare: UebertragPosten[];
}

/** Kanonische Form (sortiert, feste Reihenfolge der Felder), ohne Zufall. */
export function planKanonisch(p: PlanInhalt): string {
  const geldorte = p.geldorte
    .map((g) => [g.firmaId, g.name, g.art, g.liegtBeiText, g.startDatum] as const)
    .sort((a, b) => vgl(`${a[0]}|${a[1]}`, `${b[0]}|${b[1]}`));
  const einstellungen = p.einstellungen.map((e) => [e.firmaId, e.cents] as const).sort((a, b) => vgl(a[0], b[0]));
  const paare = (p.ohneUebertrag ? [] : p.paare)
    .map((x) => [x.employeeId, x.firmaId, x.saldoCents, uebertragsZeilen(x, p.stichtag).map((z) => [z.kind, z.betragCents, z.quelle, z.beschreibung])] as const)
    .sort((a, b) => vgl(`${a[0]}|${a[1]}`, `${b[0]}|${b[1]}`));
  return JSON.stringify({
    v: 1,
    ws: p.ws,
    stichtag: p.stichtag,
    ohneUebertrag: p.ohneUebertrag,
    firmaAbweichungOk: p.firmaAbweichungOk,
    geldorte,
    einstellungen,
    paare,
  });
}

/** Plan-Code: die ersten 10 Hex-Zeichen von SHA-256 über die kanonische Form. */
export function planCode(p: PlanInhalt): string {
  return createHash("sha256").update(planKanonisch(p), "utf8").digest("hex").slice(0, 10);
}

/**
 * Host einer Postgres-Adresse (postgres:// oder postgresql://), Teil nach dem
 * letzten „@“ vor Pfad, Abfrage und Port, klein geschrieben. null, wenn die
 * Form nicht eindeutig ist. Gibt nie etwas anderes aus der Adresse zurück.
 */
export function hostAusUrl(url: string | null | undefined): string | null {
  const u = (url ?? "").trim();
  const m = /^postgres(?:ql)?:\/\/(.*)$/i.exec(u);
  if (!m) return null;
  const rest = m[1];
  const vorne = rest.split("?")[0].split("#")[0];
  if (rest.includes("@") && !vorne.includes("@")) return null;
  const host = vorne.slice(vorne.lastIndexOf("@") + 1).split("/")[0].split(":")[0].toLowerCase();
  return /^[a-z0-9.-]+$/.test(host) ? host : null;
}

/** Gepoolte Adresse (PgBouncer, Host mit „-pooler“): darauf schreibt das Startskript nicht. */
export function istGepoolt(url: string | null | undefined): boolean {
  return (hostAusUrl(url) ?? "").includes("-pooler");
}

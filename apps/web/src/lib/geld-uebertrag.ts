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
 */
import { ledgerDelta, type EmployeeLedgerKind } from "./employee-ledger";
import { euroZuCent } from "./kosten-aufteilen";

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

export interface UebertragPlan {
  /** Saldo ≠ 0 und noch nicht übertragen: wird geschrieben. */
  zuSchreiben: UebertragPosten[];
  /** Schon übertragen (aktive `uebertrag`-Zeile vorhanden): wird übersprungen. */
  schonUebertragen: UebertragPosten[];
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
 * Plan aus allen Zeilen des Workspace. Nur Zeilen ohne `quelle` zählen zum
 * Altsaldo. `schon`: Person und Firma mit aktiver `uebertrag`-Zeile.
 */
export function uebertragPlanen(
  zeilen: readonly AltZeile[],
  schon: Iterable<{ employeeId: string; firmaId: string }>,
): UebertragPlan {
  const erledigt = new Set<string>();
  for (const s of schon) erledigt.add(schluessel(s.employeeId, s.firmaId));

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

  const ordnung = (a: UebertragPosten, b: UebertragPosten) =>
    a.firmaId.localeCompare(b.firmaId) || a.employeeId.localeCompare(b.employeeId);
  const alle = [...mitFirma.values()].sort(ordnung);
  const zuSchreiben: UebertragPosten[] = [];
  const schonUebertragen: UebertragPosten[] = [];
  const ausgeglichen: UebertragPosten[] = [];
  for (const p of alle) {
    if (erledigt.has(schluessel(p.employeeId, p.firmaId))) schonUebertragen.push(p);
    else if (p.saldoCents === 0) ausgeglichen.push(p);
    else zuSchreiben.push(p);
  }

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
    ausgeglichen,
    ohneFirma: [...ohne.values()].sort((a, b) => a.employeeId.localeCompare(b.employeeId)),
    summenJeFirma: [...summen.values()].sort((a, b) => a.firmaId.localeCompare(b.firmaId)),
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

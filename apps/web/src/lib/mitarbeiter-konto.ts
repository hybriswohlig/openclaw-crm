/**
 * Konto einer Person auf der Seite Mitarbeiter (Lohn P1a, Task 11): Vertrag
 * von `GET /api/v1/einsatz/mitarbeiter/[employeeId]/konto` und die reine
 * Aufbereitung der Ledgerzeilen. Rein: keine Datenbank, kein Netz.
 *
 * Beträge in Cent. `betragCents` ist die Wirkung auf den Saldo: plus, was wir
 * der Person schulden (Lohn, Spritgeld, Auslage, Altsaldo), minus, was beglichen
 * ist (Auszahlung, Vorschuss, Sachbezug) oder eine Gegenzeile zurücknimmt.
 */
import type { EmployeeLedgerKind } from "./employee-ledger";
import type { LohnBasis } from "./lohn";
import { ledgerDelta } from "./employee-ledger";
import { zahlungsartText } from "./zahlungsart";

export type KontoQuelle = "lohn" | "spritgeld" | "auslage" | "auszahlung" | "vorschuss" | "korrektur" | "uebertrag" | "sachbezug";

export interface KontoZeile {
  id: string;
  datum: string;
  quelle: KontoQuelle | null;
  kind: EmployeeLedgerKind;
  /** Wirkung auf den Saldo in Cent (siehe Kopf). */
  betragCents: number;
  /** Kurzer Text: „Lohn“, „Auszahlung“, „Altsaldo“, „Storno“ … */
  text: string;
  /** Beschreibung oder Notiz, wenn sie mehr sagt als `text` und der Auftrag. */
  hinweis: string | null;
  dealId: string | null;
  dealName: string | null;
  firmaId: string | null;
  firmaName: string;
  /** Zahlweg einer Auszahlung („Bar“, „Überweisung“), sonst null. */
  zahlweg: string | null;
  geldortName: string | null;
  /** Sammelauszahlung: das Geld hat diese Person für alle entgegengenommen. */
  ueberName: string | null;
  /** Offener Rest einer Forderung (Lohn, Spritgeld, Auslage, Altsaldo); sonst null. */
  offenCents: number | null;
  /** Diese Zeile wurde durch eine Gegenzeile zurückgenommen. */
  storniert: boolean;
  /** Gegenzeile einer Korrektur oder eines Stornos. */
  gegenzeile: boolean;
  /** Sachbezug, Erstattung oder Auslage oder Lohn ohne Auftrag, noch nicht storniert: „Stornieren“ im Konto (Fixwelle 1, Lohn P2). */
  freiStornierbar?: boolean;
  /** Rechenbasis einer Lohnzeile (Stunden und Satz oder Pauschale), sonst null (P1b, für die Abrechnung). */
  basis?: LohnBasis | null;
  /** Auslage mit Beleg aus dem Portal: das Storno nimmt die Ausgabe am Auftrag mit zurück (Lohn P2). */
  mitAusgabe?: boolean;
}

export interface KontoSaldo {
  firmaId: string | null;
  firmaName: string;
  saldoCents: number;
}

export interface MitarbeiterKonto {
  salden: KontoSaldo[];
  gesamtCents: number;
  zeilen: KontoZeile[];
}

const QUELLEN: readonly KontoQuelle[] = ["lohn", "spritgeld", "auslage", "auszahlung", "vorschuss", "korrektur", "uebertrag", "sachbezug"];

const QUELLE_TEXT: Record<KontoQuelle, string> = {
  lohn: "Lohn",
  spritgeld: "Spritgeld",
  auslage: "Auslage",
  auszahlung: "Auszahlung",
  vorschuss: "Vorschuss",
  korrektur: "Korrektur",
  uebertrag: "Altsaldo",
  sachbezug: "Sachbezug",
};

/** Altzeilen ohne Herkunft: Text nach Art. */
const KIND_TEXT: Record<EmployeeLedgerKind, string> = {
  earning: "Lohn",
  reimbursement: "Erstattung",
  payment: "Auszahlung",
  in_kind: "Sachbezug",
};

/** Herkunft, die als offene Forderung zählt (wie `offeneForderungen`). */
const FORDERUNG: ReadonlySet<string> = new Set(["lohn", "spritgeld", "auslage", "uebertrag"]);

export function istKontoQuelle(x: unknown): x is KontoQuelle {
  return typeof x === "string" && (QUELLEN as readonly string[]).includes(x);
}

/** Rohzeile aus Ledger plus Namen, wie der Dienst sie zusammenträgt. */
export interface KontoRoh {
  id: string;
  datum: string;
  kind: EmployeeLedgerKind;
  /** Betrag wie gespeichert in Euro (Gegenzeilen negativ). */
  betrag: number;
  quelle: string | null;
  beschreibung: string | null;
  notiz: string | null;
  dealId: string | null;
  dealName: string | null;
  firmaId: string | null;
  firmaName: string;
  zahlungsart: string | null;
  geldortName: string | null;
  ueberName: string | null;
  storniertVonId: string | null;
  /** Rechenbasis (nur Lohn und Spritgeld der neuen Logik). */
  basis?: LohnBasis | null;
  /** Erstattung mit verknüpfter Ausgabe (Auslage aus dem Portal). */
  hatAusgabe?: boolean;
  /**
   * Offener Rest aus `offeneForderungen`; fehlt die Zeile dort, ist sie beglichen.
   * `null`: nicht zu ermitteln (Zeile ohne gespeicherte Firma, dort wird nicht gesucht).
   */
  offenCents: number | null | undefined;
}

function leer(x: string | null | undefined): string | null {
  const t = x?.trim() ?? "";
  return t === "" ? null : t;
}

/** Kurztext einer Zeile. Gegenzeilen heißen „Storno“ oder „Korrektur“ nach ihrer Beschreibung. */
export function kontoText(quelle: string | null, kind: EmployeeLedgerKind, beschreibung: string | null): string {
  if (quelle === "korrektur") return beschreibung?.trim().startsWith("Storno") ? "Storno" : "Korrektur";
  if (istKontoQuelle(quelle)) return QUELLE_TEXT[quelle];
  return KIND_TEXT[kind];
}

/**
 * Beschreibung und Notiz, ohne was Text und Auftrag schon sagen: „Lohn Umzug
 * Meier“ am Auftrag Meier und „Auszahlung“ bei einer Auszahlung fallen weg.
 */
export function kontoHinweis(text: string, beschreibung: string | null, notiz: string | null, dealName: string | null): string | null {
  const teile: string[] = [];
  const b = leer(beschreibung);
  if (b) {
    const ohnePrefix = b.replace(/^(Storno|Korrektur):\s*/, "");
    const redundant =
      b === text ||
      ohnePrefix === "" ||
      ohnePrefix === text ||
      (dealName !== null && (ohnePrefix.endsWith(dealName) || ohnePrefix === dealName));
    if (!redundant) teile.push(b);
  }
  const n = leer(notiz);
  if (n && !teile.includes(n)) teile.push(n);
  return teile.length > 0 ? teile.join(" · ") : null;
}

/** Ledgerzeile → Kontozeile. Cent einmal aus dem Eurobetrag, Vorzeichen aus Art und Betrag. */
export function kontoZeileAus(r: KontoRoh): KontoZeile {
  const gespeichertCents = Math.round(r.betrag * 100);
  const betragCents = ledgerDelta(r.kind, gespeichertCents);
  const quelle = istKontoQuelle(r.quelle) ? r.quelle : null;
  const text = kontoText(r.quelle, r.kind, r.beschreibung);
  const storniert = r.storniertVonId !== null;
  const istForderung =
    (r.kind === "earning" || r.kind === "reimbursement") && quelle !== null && FORDERUNG.has(quelle) && !storniert && gespeichertCents > 0;
  const istZahlung = r.kind === "payment";
  return {
    id: r.id,
    datum: r.datum,
    quelle,
    kind: r.kind,
    // -0 vermeiden (Gegenzeile über 0 €).
    betragCents: betragCents === 0 ? 0 : betragCents,
    text,
    hinweis: kontoHinweis(text, r.beschreibung, r.notiz, r.dealName),
    dealId: r.dealId,
    dealName: r.dealName,
    firmaId: r.firmaId,
    firmaName: r.firmaName,
    zahlweg: istZahlung && leer(r.zahlungsart) ? zahlungsartText(r.zahlungsart) : null,
    geldortName: leer(r.geldortName),
    ueberName: leer(r.ueberName),
    offenCents: istForderung && r.offenCents !== null ? Math.max(0, r.offenCents ?? 0) : null,
    storniert,
    gegenzeile: quelle === "korrektur" || gespeichertCents < 0,
    basis: r.basis ?? null,
    mitAusgabe: quelle === "auslage" && !!r.hatAusgabe,
    freiStornierbar: kontoZeileStornierbar({
      quelle: r.quelle,
      kind: r.kind,
      dealId: r.dealId,
      hatAusgabe: !!r.hatAusgabe,
      storniert,
      gespeichertCents,
    }),
  };
}

/**
 * Welche Kontozeilen `kontoBuchungStornieren` storniert: Sachbezug, Erstattung
 * (auch die Auslage mit Beleg aus dem Portal, dann mit ihrer Ausgabe, Lohn P2)
 * und Lohn ohne Auftrag (Fixwelle 1).
 */
export function kontoZeileStornierbar(z: {
  quelle: string | null;
  kind: string;
  dealId: string | null;
  hatAusgabe: boolean;
  storniert: boolean;
  gespeichertCents: number;
}): boolean {
  if (z.storniert || z.gespeichertCents <= 0) return false;
  if (z.quelle === "sachbezug" && z.kind === "in_kind") return true;
  if (z.quelle === "auslage" && z.kind === "reimbursement") return true;
  return z.quelle === "lohn" && z.kind === "earning" && z.dealId === null;
}

/**
 * Saldo je Firma und gesamt aus den Kontozeilen, in ganzen Cent. Stornierte
 * Zeilen zählen mit: ihre Gegenzeile hebt sie auf. Größter Saldo zuerst,
 * „Nicht zugewiesen“ zuletzt.
 */
export function kontoSalden(zeilen: readonly Pick<KontoZeile, "firmaId" | "firmaName" | "betragCents">[]): { salden: KontoSaldo[]; gesamtCents: number } {
  const je = new Map<string, KontoSaldo>();
  let gesamtCents = 0;
  for (const z of zeilen) {
    const key = z.firmaId ?? "";
    const s = je.get(key) ?? { firmaId: z.firmaId, firmaName: z.firmaId === null ? "Nicht zugewiesen" : z.firmaName, saldoCents: 0 };
    s.saldoCents += z.betragCents;
    je.set(key, s);
    gesamtCents += z.betragCents;
  }
  const salden = [...je.values()].sort(
    (a, b) => Number(a.firmaId === null) - Number(b.firmaId === null) || b.saldoCents - a.saldoCents || a.firmaName.localeCompare(b.firmaName, "de"),
  );
  return { salden, gesamtCents };
}

/** Zweite Zeile einer Kontozeile: Firma (bei mehreren), Zahlweg, Geldort, „über …“, Hinweis. */
export function kontoMeta(z: Pick<KontoZeile, "firmaName" | "zahlweg" | "geldortName" | "ueberName" | "hinweis">, mitFirma: boolean): string[] {
  return [
    mitFirma ? z.firmaName : null,
    z.zahlweg,
    z.geldortName,
    z.ueberName ? `über ${z.ueberName}` : null,
    z.hinweis,
  ].filter((t): t is string => !!t);
}

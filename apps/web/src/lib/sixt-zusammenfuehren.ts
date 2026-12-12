/**
 * Sieben Sixt-Zeilen zu einer aufgeteilten Ausgabe (Lohn P1b, Entwurf 8),
 * reine Planung ohne Datenbank. Das Skript `scripts/sixt-zusammenfuehren.ts`
 * liest die Zeilen, plant hier und schreibt den Plan.
 *
 * Am 29.11. wurde die Sixt-Miete (7,5 t Iveco, 26.11. bis 03.12., 890 €) als
 * sieben Auftragsausgaben gebucht (Belege K-A-2026-0057 bis 0063). Jetzt wird
 * daraus EINE Ausgabe mit sieben Anteilen. Nichts wird gelöscht oder
 * überschrieben: jede alte Zeile bekommt eine Gegenbuchung (Storno), dann
 * entsteht die neue Ausgabe mit denselben Beträgen je Auftrag. Kosten je
 * Auftrag und Bestand des Geldorts bleiben gleich.
 */
import { createHash } from "node:crypto";
import { centZuEuroText } from "./kosten-aufteilen";

export const SIXT_BELEGE: readonly string[] = [
  "K-A-2026-0057",
  "K-A-2026-0058",
  "K-A-2026-0059",
  "K-A-2026-0060",
  "K-A-2026-0061",
  "K-A-2026-0062",
  "K-A-2026-0063",
];
export const SIXT_SUMME_CENTS = 89000;
export const SIXT_STORNO_GRUND = "Zusammengeführt zu einer aufgeteilten Ausgabe (Sixt Iveco)";

/** Eine der alten Zeilen, wie das Skript sie liest. */
export interface SixtAltZeile {
  id: string;
  beleg: string;
  dealId: string | null;
  betragCents: number;
  datum: string;
  firmaId: string | null;
  zahlendeFirmaId: string | null;
  geldortId: string | null;
  kategorie: string;
  steuer: string;
  beschreibung: string | null;
  empfaenger: string | null;
  /** Hat schon eine Stornozeile. */
  storniert: boolean;
  /** Ist selbst eine Stornozeile. */
  istStorno: boolean;
  /** Hat Anteile (ist schon aufgeteilt). */
  anteile: number;
  /** Privat ausgelegt (bezahlt_von_employee_id gesetzt). */
  privat: boolean;
}

export interface SixtPlan {
  /** Alte Zeilen in Belegreihenfolge, jede bekommt ein Storno. */
  storno: { id: string; beleg: string; dealId: string; betragCents: number }[];
  /** Die neue Ausgabe. */
  neu: {
    betragCents: number;
    datum: string;
    firmaId: string;
    geldortId: string | null;
    kategorie: string;
    steuer: string;
    empfaenger: string | null;
    beschreibung: string;
    /** Je Auftrag die Summe der alten Zeilen (ein Auftrag höchstens einmal). */
    anteile: { dealId: string; betragCents: number }[];
  };
}

export type SixtErgebnis =
  | { art: "plan"; plan: SixtPlan; hinweise: string[] }
  | { art: "erledigt"; neuId: string }
  | { art: "hindernis"; hindernisse: string[] };

/** „Alte Belege: K-A-2026-0057, …“ steht in der neuen Ausgabe; daran erkennt ein zweiter Lauf, dass es erledigt ist. */
export function alteBelegeText(belege: readonly string[]): string {
  return `Alte Belege: ${belege.join(", ")}`;
}

export function neueBeschreibung(belege: readonly string[], anzahlAuftraege: number): string {
  return `Sixt 7,5 t Iveco 26.11. bis 03.12.2026, aufgeteilt auf ${anzahlAuftraege} Aufträge. ${alteBelegeText(belege)}`;
}

/**
 * Plan aus den gelesenen Zeilen. `erledigt`: eine neue Ausgabe mit dem
 * Belegtext gibt es schon und alle alten Zeilen sind storniert. Jede
 * Unklarheit ist ein Hindernis (dann schreibt das Skript nichts).
 */
export function sixtPlanen(
  alt: readonly SixtAltZeile[],
  opt: { belege: readonly string[]; summeCents: number; zahlendeFirmaId?: string | null; vorhandeneNeuId?: string | null },
): SixtErgebnis {
  const hindernisse: string[] = [];
  const hinweise: string[] = [];
  const jeBeleg = new Map<string, SixtAltZeile[]>();
  for (const z of alt) jeBeleg.set(z.beleg, [...(jeBeleg.get(z.beleg) ?? []), z]);

  for (const b of opt.belege) {
    const n = jeBeleg.get(b)?.length ?? 0;
    if (n === 0) hindernisse.push(`Beleg ${b} nicht gefunden.`);
    if (n > 1) hindernisse.push(`Beleg ${b} gibt es ${n}-mal.`);
  }
  const fremd = alt.filter((z) => !opt.belege.includes(z.beleg));
  if (fremd.length > 0) hindernisse.push(`Unerwartete Zeilen: ${fremd.map((z) => z.beleg).join(", ")}.`);
  if (hindernisse.length > 0) return { art: "hindernis", hindernisse };

  const zeilen = opt.belege.map((b) => jeBeleg.get(b)![0]);

  if (opt.vorhandeneNeuId) {
    if (zeilen.every((z) => z.storniert)) return { art: "erledigt", neuId: opt.vorhandeneNeuId };
    return {
      art: "hindernis",
      hindernisse: [`Eine zusammengeführte Ausgabe (${opt.vorhandeneNeuId}) gibt es schon, aber nicht alle alten Zeilen sind storniert. Bitte von Hand prüfen.`],
    };
  }

  for (const z of zeilen) {
    if (z.storniert) hindernisse.push(`${z.beleg} ist schon storniert.`);
    if (z.istStorno) hindernisse.push(`${z.beleg} ist selbst ein Storno.`);
    if (z.anteile > 0) hindernisse.push(`${z.beleg} ist schon aufgeteilt.`);
    if (z.privat) hindernisse.push(`${z.beleg} ist privat ausgelegt.`);
    if (!z.dealId) hindernisse.push(`${z.beleg} hat keinen Auftrag.`);
    if (!Number.isInteger(z.betragCents) || z.betragCents <= 0) hindernisse.push(`${z.beleg} hat keinen Betrag über 0.`);
  }
  const summe = zeilen.reduce((s, z) => s + z.betragCents, 0);
  if (summe !== opt.summeCents) hindernisse.push(`Summe ${centZuEuroText(summe)} statt ${centZuEuroText(opt.summeCents)}.`);

  const orte = new Set(zeilen.map((z) => z.geldortId ?? ""));
  if (orte.size > 1) hindernisse.push("Die Zeilen haben verschiedene Geldorte.");
  const kategorien = new Set(zeilen.map((z) => z.kategorie));
  if (kategorien.size > 1) hindernisse.push(`Verschiedene Kategorien: ${[...kategorien].join(", ")}.`);
  const steuern = new Set(zeilen.map((z) => z.steuer));
  if (steuern.size > 1) hindernisse.push(`Verschiedene Steuer-Arten: ${[...steuern].join(", ")}.`);

  // Wer hat Sixt bezahlt? Je Zeile die zahlende Firma, sonst die Firma der Zeile.
  const zahler = new Set(zeilen.map((z) => z.zahlendeFirmaId ?? z.firmaId ?? ""));
  let firmaId: string | null = opt.zahlendeFirmaId ?? null;
  if (!firmaId) {
    if (zahler.size === 1 && !zahler.has("")) firmaId = [...zahler][0];
    else hindernisse.push("Unklar, welche Firma Sixt bezahlt hat. Bitte ZAHLENDE_FIRMA setzen.");
  }
  if (hindernisse.length > 0) return { art: "hindernis", hindernisse };

  const jeAuftrag = new Map<string, number>();
  for (const z of zeilen) jeAuftrag.set(z.dealId!, (jeAuftrag.get(z.dealId!) ?? 0) + z.betragCents);
  if (jeAuftrag.size < zeilen.length) hinweise.push(`${zeilen.length - jeAuftrag.size} Auftrag(e) haben mehrere alte Zeilen, ihre Beträge werden zusammengezählt.`);
  if (jeAuftrag.size < 2) return { art: "hindernis", hindernisse: ["Zum Aufteilen braucht es mindestens zwei Aufträge."] };

  const datum = zeilen.map((z) => z.datum).sort()[0];
  if (new Set(zeilen.map((z) => z.datum)).size > 1) hinweise.push(`Die alten Zeilen haben verschiedene Daten, die neue Ausgabe nimmt das früheste (${datum}).`);

  return {
    art: "plan",
    hinweise,
    plan: {
      storno: zeilen.map((z) => ({ id: z.id, beleg: z.beleg, dealId: z.dealId!, betragCents: z.betragCents })),
      neu: {
        betragCents: summe,
        datum,
        firmaId: firmaId!,
        geldortId: zeilen[0].geldortId,
        kategorie: zeilen[0].kategorie,
        steuer: zeilen[0].steuer,
        empfaenger: zeilen.find((z) => z.empfaenger?.trim())?.empfaenger?.trim() ?? "Sixt",
        beschreibung: neueBeschreibung(opt.belege, jeAuftrag.size),
        anteile: [...jeAuftrag].map(([dealId, betragCents]) => ({ dealId, betragCents })),
      },
    },
  };
}

/** Plan-Code: SHA-256 über den kanonischen Plan, 10 Zeichen (wie geld-start). */
export function sixtPlanCode(ws: string, p: SixtPlan): string {
  const kanonisch = JSON.stringify({
    ws,
    storno: p.storno.map((s) => [s.id, s.beleg, s.dealId, s.betragCents]),
    neu: [p.neu.betragCents, p.neu.datum, p.neu.firmaId, p.neu.geldortId, p.neu.kategorie, p.neu.steuer, p.neu.empfaenger, p.neu.beschreibung],
    anteile: p.neu.anteile.map((a) => [a.dealId, a.betragCents]),
  });
  return createHash("sha256").update(kanonisch, "utf8").digest("hex").slice(0, 10);
}

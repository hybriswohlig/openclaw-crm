/**
 * Firma, Geldort, Person und Auftrag für die Geld-Werkzeuge (P3) auflösen:
 * per ID oder eindeutigem Namen. Mehrdeutig oder unbekannt ist ein Fehler mit
 * Trefferliste (`ToolAntwortFehler`), es wird nie geraten.
 */
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { employees } from "@/db/schema";
import { dealImWorkspace } from "@/lib/kalkulation-versionen-antwort";
import { ladeFirmen, listeGeldorte, type GeldortZeile } from "@/services/geldorte";
import { ladeDealKopf } from "@/services/kalkulations-ansicht-db";
import { ToolAntwortFehler } from "./tool-antwort-fehler";

/** Vergleichsform eines Namens: klein, ohne Akzente, ß als ss, einfache Leerzeichen. */
export function nameNorm(s: string): string {
  return s
    .replace(/ß/g, "ss")
    .replace(/ı/g, "i")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLocaleLowerCase("de")
    .replace(/\s+/g, " ")
    .trim();
}

const MAX_TREFFER = 40;

/**
 * Genau ein Eintrag zu `eingabe`: gleiche ID, sonst jedes Wort der Eingabe ist
 * Anfang eines Wortes im Namen. Standard (Personen): ein genau gleicher Name
 * gewinnt nicht still; passt die Eingabe auch auf andere Namen („Mehmet“ und
 * „Mehmet Kaya“), ist sie mehrdeutig (dann die ID nehmen). Mit `genauGewinnt`
 * (Geldorte, Firmen) gewinnt ein einziger genau gleicher Name. `zusatz`
 * ergänzt die Trefferliste.
 */
export function eindeutig<T extends { id: string; name: string }>(
  liste: readonly T[],
  eingabe: string,
  was: string,
  zusatz: (t: T) => Record<string, unknown> = () => ({}),
  opts: { genauGewinnt?: boolean } = {}
): T {
  const q = eingabe.trim();
  const zeige = (ts: readonly T[]) =>
    [...ts]
      .sort((a, b) => a.name.localeCompare(b.name, "de"))
      .slice(0, MAX_TREFFER)
      .map((t) => ({ id: t.id, name: t.name, ...zusatz(t) }));
  if (!q) throw new ToolAntwortFehler({ error: true, code: "FEHLT", message: `Es fehlt die Angabe (${was}).`, treffer: zeige(liste) });

  const perId = liste.find((t) => t.id === q);
  if (perId) return perId;

  const woerter = nameNorm(q).split(" ");
  // Ein genau gleicher Name ist hier immer dabei (jedes Wort ist Anfang von sich selbst).
  const kandidaten = liste.filter((t) => {
    const teile = nameNorm(t.name).split(" ");
    return woerter.every((w) => teile.some((x) => x.startsWith(w)));
  });
  if (kandidaten.length === 1) return kandidaten[0];
  if (kandidaten.length > 1 && opts.genauGewinnt) {
    const genau = kandidaten.filter((t) => nameNorm(t.name) === nameNorm(q));
    if (genau.length === 1) return genau[0];
  }
  if (kandidaten.length > 1) {
    throw new ToolAntwortFehler({
      error: true,
      code: "MEHRDEUTIG",
      message: `„${q}“ passt zu mehreren Einträgen (${was}). Nimm die ID aus der Liste.`,
      treffer: zeige(kandidaten),
    });
  }
  throw new ToolAntwortFehler({
    error: true,
    code: "UNBEKANNT",
    message: `„${q}“ gibt es nicht (${was}). Wähl aus der Liste.`,
    treffer: zeige(liste),
  });
}

export interface Firma {
  id: string;
  name: string;
}

/** Firma aus der Liste: der genaue Name gewinnt (anders als bei Personen). */
export function firmaAusListe(firmen: readonly Firma[], eingabe: string): Firma {
  return eindeutig(firmen, eingabe, "Firma", () => ({}), { genauGewinnt: true });
}

export async function firmaAufloesen(ws: string, eingabe: string): Promise<Firma> {
  return firmaAusListe(await ladeFirmen(ws), eingabe);
}

export type Geldort = GeldortZeile & { firmaName: string };

/** Alle Geldorte mit Firmennamen (auch stillgelegte; die Dienste lehnen die ab). */
export async function geldorteMitFirma(ws: string): Promise<Geldort[]> {
  const [orte, firmen] = await Promise.all([listeGeldorte(ws), ladeFirmen(ws)]);
  const name = new Map(firmen.map((f) => [f.id, f.name]));
  return orte.map((o) => ({ ...o, firmaName: name.get(o.operatingCompanyId) ?? "Unbekannte Firma" }));
}

export async function geldortAufloesen(ws: string, eingabe: string, orte?: Geldort[]): Promise<Geldort> {
  // Der genaue Name gewinnt („Barkasse Kottke“ neben „Barkasse Kottke Lager“); die Antworten nennen ID und vollen Namen.
  return eindeutig(orte ?? (await geldorteMitFirma(ws)), eingabe, "Geldort", (o) => ({ firma: o.firmaName, art: o.art, aktiv: o.aktiv }), {
    genauGewinnt: true,
  });
}

export interface Person {
  id: string;
  name: string;
  aktiv: boolean;
}

export async function personenDesWorkspace(ws: string): Promise<Person[]> {
  const rows = await db.select({ id: employees.id, name: employees.name, aktiv: employees.active }).from(employees).where(eq(employees.workspaceId, ws));
  return rows;
}

/**
 * Person aus der Liste: per ID jede (auch ausgeschiedene), per Name nur aktive,
 * außer mit `auchInaktive`. Passt ein Name nur auf Ausgeschiedene, sagt der
 * Fehler, wie es trotzdem geht.
 */
export function personAusListe(personen: readonly Person[], eingabe: string, opts: { auchInaktive?: boolean } = {}): Person {
  const perId = personen.find((p) => p.id === eingabe.trim());
  if (perId) return perId;
  const auswahl = opts.auchInaktive ? personen : personen.filter((p) => p.aktiv);
  try {
    return eindeutig(auswahl, eingabe, "Person", (p) => ({ aktiv: p.aktiv }));
  } catch (err) {
    const inaktiv = !opts.auchInaktive && err instanceof ToolAntwortFehler && err.antwort.code === "UNBEKANNT";
    if (inaktiv) {
      const nurAlt = personen.filter((p) => !p.aktiv);
      try {
        eindeutig(nurAlt, eingabe, "Person");
      } catch {
        throw err;
      }
      throw new ToolAntwortFehler({
        ...err.antwort,
        message: `„${eingabe.trim()}“ passt nur auf eine ausgeschiedene Person. Nimm ihre ID oder ruf mit auchInaktive: true auf.`,
      });
    }
    throw err;
  }
}

export async function personAufloesen(ws: string, eingabe: string, personen?: Person[], opts: { auchInaktive?: boolean } = {}): Promise<Person> {
  return personAusListe(personen ?? (await personenDesWorkspace(ws)), eingabe, opts);
}

/** Auftrag nur per ID (Suche über crm_search); fremd oder gelöscht: Fehler. */
export async function auftragAufloesen(ws: string, id: string): Promise<{ id: string; name: string }> {
  const q = id.trim();
  if (!q || !(await dealImWorkspace(ws, q))) {
    throw new ToolAntwortFehler({
      error: true,
      code: "AUFTRAG_UNBEKANNT",
      message: "Diesen Auftrag gibt es nicht. Such die ID mit crm_search oder crm_query_records (slug deals).",
    });
  }
  const kopf = await ladeDealKopf(ws, q);
  return { id: q, name: kopf.name?.trim() || "Ohne Namen" };
}

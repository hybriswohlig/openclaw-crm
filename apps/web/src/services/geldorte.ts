/**
 * Geldorte (P1a): Orte, an denen Geld einer Firma liegt. Lesen, anlegen,
 * ändern und den Geldort einer Person bei Bedarf anlegen. Jede Abfrage ist
 * auf den Workspace beschränkt. Die Routen prüfen die Eingaben vorher.
 */
import { and, asc, eq, isNull, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import { attributes, employees, geldorte, objects, recordValues, records } from "@/db/schema";
import { berlinDateString } from "@/lib/berlin-date";
import { GeldortBuchungFehler, LohnNichtEingerichtet, type GeldortArt } from "@/lib/geldorte";
import type { DbExecutor } from "@/services/einsatz-personen";

export type GeldortZeile = typeof geldorte.$inferSelect;

/** Alle Geldorte des Workspace, auch inaktive. */
export async function listeGeldorte(ws: string): Promise<GeldortZeile[]> {
  return db
    .select()
    .from(geldorte)
    .where(eq(geldorte.workspaceId, ws))
    .orderBy(asc(geldorte.operatingCompanyId), asc(geldorte.art), asc(geldorte.name), asc(geldorte.id));
}

export async function geldortImWorkspace(ws: string, id: string): Promise<GeldortZeile | null> {
  const [row] = await db
    .select()
    .from(geldorte)
    .where(and(eq(geldorte.id, id), eq(geldorte.workspaceId, ws)))
    .limit(1);
  return row ?? null;
}

/**
 * Geldort für eine Zahlung oder Ausgabe: muss in diesem Workspace liegen und
 * aktiv sein, sonst `GeldortBuchungFehler` (UNBEKANNT, INAKTIV).
 */
export async function geldortFuerBuchung(
  ws: string,
  id: string,
  ex: DbExecutor = db
): Promise<{ id: string; firmaId: string; art: GeldortArt }> {
  const [row] = await ex
    .select({ id: geldorte.id, firmaId: geldorte.operatingCompanyId, art: geldorte.art, aktiv: geldorte.aktiv })
    .from(geldorte)
    .where(and(eq(geldorte.id, id), eq(geldorte.workspaceId, ws)))
    .limit(1);
  if (!row) throw new GeldortBuchungFehler("UNBEKANNT");
  if (!row.aktiv) throw new GeldortBuchungFehler("INAKTIV");
  return { id: row.id, firmaId: row.firmaId, art: row.art };
}

/** Firma, Art und Name hat die Route geprüft (Art nie `person`, die legt `personGeldort` an). */
export async function geldortAnlegen(
  ws: string,
  e: {
    firmaId: string;
    art: Exclude<GeldortArt, "person">;
    name: string;
    liegtBeiText?: string | null;
    liegtBeiEmployeeId?: string | null;
    startbestandCents?: number;
    startDatum?: string;
  }
): Promise<GeldortZeile> {
  const [row] = await db
    .insert(geldorte)
    .values({
      workspaceId: ws,
      operatingCompanyId: e.firmaId,
      art: e.art,
      name: e.name,
      liegtBeiText: e.liegtBeiText ?? null,
      liegtBeiEmployeeId: e.liegtBeiEmployeeId ?? null,
      startbestandCents: e.startbestandCents ?? 0,
      startDatum: e.startDatum ?? berlinDateString(),
    })
    .returning();
  return row;
}

/**
 * Firma und Art bleiben fest. `null`, wenn der Geldort nicht in diesem
 * Workspace liegt. Mit `ex` in der Transaktion des Aufrufers.
 */
export async function geldortAendern(
  ws: string,
  id: string,
  patch: {
    name?: string;
    liegtBeiText?: string | null;
    liegtBeiEmployeeId?: string | null;
    startbestandCents?: number;
    startDatum?: string;
    aktiv?: boolean;
  },
  ex: DbExecutor = db
): Promise<GeldortZeile | null> {
  const werte: Partial<typeof geldorte.$inferInsert> = { updatedAt: new Date() };
  if (patch.name !== undefined) werte.name = patch.name;
  if (patch.liegtBeiText !== undefined) werte.liegtBeiText = patch.liegtBeiText;
  if (patch.liegtBeiEmployeeId !== undefined) werte.liegtBeiEmployeeId = patch.liegtBeiEmployeeId;
  if (patch.startbestandCents !== undefined) werte.startbestandCents = patch.startbestandCents;
  if (patch.startDatum !== undefined) werte.startDatum = patch.startDatum;
  if (patch.aktiv !== undefined) werte.aktiv = patch.aktiv;
  const [row] = await ex
    .update(geldorte)
    .set(werte)
    .where(and(eq(geldorte.id, id), eq(geldorte.workspaceId, ws)))
    .returning();
  return row ?? null;
}

/**
 * Geldort `person` dieser Person bei dieser Firma. Legt ihn an, wenn er fehlt
 * (`ON CONFLICT DO NOTHING` auf `geldorte_person_uq`, dann lesen), und gibt die
 * id zurück. Wirft, wenn die Person nicht in diesem Workspace liegt.
 */
export async function personGeldort(ws: string, firmaId: string, employeeId: string, ex: DbExecutor = db): Promise<string> {
  const [person] = await ex
    .select({ name: employees.name })
    .from(employees)
    .where(and(eq(employees.id, employeeId), eq(employees.workspaceId, ws)))
    .limit(1);
  if (!person) throw new Error("Person nicht gefunden");

  await ex
    .insert(geldorte)
    .values({
      workspaceId: ws,
      operatingCompanyId: firmaId,
      art: "person",
      employeeId,
      name: `Bargeld bei ${person.name}`,
      startbestandCents: 0,
      startDatum: berlinDateString(),
    })
    .onConflictDoNothing({
      target: [geldorte.operatingCompanyId, geldorte.employeeId],
      where: sql.raw(`art = 'person'`),
    });

  const [row] = await ex
    .select({ id: geldorte.id })
    .from(geldorte)
    .where(
      and(
        eq(geldorte.workspaceId, ws),
        eq(geldorte.operatingCompanyId, firmaId),
        eq(geldorte.employeeId, employeeId),
        eq(geldorte.art, "person")
      )
    )
    .limit(1);
  if (!row) throw new Error("Geldort der Person nicht gefunden");
  return row.id;
}

/**
 * Start der neuen Lohn- und Geldlogik in diesem Workspace: der früheste
 * `created_at` der Geldorte, die nicht Art `person` sind (auch stillgelegter).
 * Personen-Geldorte entstehen automatisch beim Kassieren (`personGeldort`) und
 * schalten nichts ein; die echten Geldorte legt das Startskript oder ein Admin
 * an. null, solange es keinen solchen Geldort gibt. Ab dann gelten
 * Altbuchungen als abgeschlossen (Prüfliste, alte Lohnerfassung gesperrt).
 */
export async function featureStart(ws: string, ex: DbExecutor = db): Promise<Date | null> {
  const [row] = await ex
    .select({ start: sql<Date | string | null>`min(${geldorte.createdAt})` })
    .from(geldorte)
    .where(and(eq(geldorte.workspaceId, ws), ne(geldorte.art, "person")));
  if (!row?.start) return null;
  const d = row.start instanceof Date ? row.start : new Date(row.start);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Wirft `LohnNichtEingerichtet`, solange `featureStart(ws)` null ist. */
export async function startPruefen(ws: string, ex: DbExecutor = db): Promise<void> {
  if (!(await featureStart(ws, ex))) throw new LohnNichtEingerichtet();
}

/** Lebende Betriebsfirmen des Workspace mit Namen, nach Namen sortiert. */
export async function ladeFirmen(ws: string): Promise<{ id: string; name: string }[]> {
  const [obj] = await db
    .select({ id: objects.id })
    .from(objects)
    .where(and(eq(objects.workspaceId, ws), eq(objects.slug, "operating_companies")))
    .limit(1);
  if (!obj) return [];
  const [nameAttr] = await db
    .select({ id: attributes.id })
    .from(attributes)
    .where(and(eq(attributes.objectId, obj.id), eq(attributes.slug, "name")))
    .limit(1);
  const recs = await db
    .select({ id: records.id })
    .from(records)
    .where(and(eq(records.objectId, obj.id), isNull(records.deletedAt)));
  if (recs.length === 0) return [];
  const namen = new Map<string, string>();
  if (nameAttr) {
    const werte = await db
      .select({ recordId: recordValues.recordId, text: recordValues.textValue })
      .from(recordValues)
      .innerJoin(records, eq(records.id, recordValues.recordId))
      .where(and(eq(recordValues.attributeId, nameAttr.id), eq(records.objectId, obj.id)));
    for (const w of werte) if (w.text?.trim()) namen.set(w.recordId, w.text.trim());
  }
  return recs
    .map((r) => ({ id: r.id, name: namen.get(r.id) ?? "Ohne Namen" }))
    .sort((a, b) => a.name.localeCompare(b.name, "de"));
}

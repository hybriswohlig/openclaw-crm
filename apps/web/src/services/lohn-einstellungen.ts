/**
 * Lohn-Einstellungen je Firma (P1a, Task 13): Spritgeld lesen und setzen.
 * Ohne Zeile gilt der Standard wie in `spritgeldDerFirma` (services/lohn.ts).
 * Jede Abfrage ist auf den Workspace beschränkt; die Route prüft die Firma.
 */
import { eq } from "drizzle-orm";
import type { SpritgeldZeile } from "@/app/api/v1/geld/einstellungen/eingabe";
import { db } from "@/db";
import { lohnEinstellungen } from "@/db/schema";
import { ladeFirmen } from "@/services/geldorte";
import { SPRITGELD_STANDARD_CENTS } from "@/services/lohn";

export type { SpritgeldZeile };

/** Spritgeld je lebender Firma, nach Firmennamen; fehlt die Zeile, der Standard. */
export async function ladeSpritgeld(ws: string): Promise<SpritgeldZeile[]> {
  const [firmen, zeilen] = await Promise.all([
    ladeFirmen(ws),
    db
      .select({ firmaId: lohnEinstellungen.operatingCompanyId, cents: lohnEinstellungen.spritgeldCents })
      .from(lohnEinstellungen)
      .where(eq(lohnEinstellungen.workspaceId, ws)),
  ]);
  const je = new Map(zeilen.map((z) => [z.firmaId, z.cents]));
  return firmen.map((f) => ({ firmaId: f.id, firmaName: f.name, cents: je.get(f.id) ?? SPRITGELD_STANDARD_CENTS }));
}

/** Upsert; eine Zeile eines fremden Workspace bleibt unberührt. */
export async function spritgeldSetzen(ws: string, firmaId: string, cents: number): Promise<void> {
  await db
    .insert(lohnEinstellungen)
    .values({ operatingCompanyId: firmaId, workspaceId: ws, spritgeldCents: cents })
    .onConflictDoUpdate({
      target: lohnEinstellungen.operatingCompanyId,
      set: { spritgeldCents: cents, updatedAt: new Date() },
      setWhere: eq(lohnEinstellungen.workspaceId, ws),
    });
}

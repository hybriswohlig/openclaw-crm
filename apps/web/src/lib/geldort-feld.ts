/**
 * Optionales Feld `geldortId` (oder eine Personen-id) aus einem Request-Körper:
 * fehlt → undefined (nichts ändern), null oder "" → null, sonst eine id.
 * Ob der Geldort im Workspace liegt und aktiv ist, prüft der Dienst.
 */
import { GeldortBuchungFehler } from "@/lib/geldorte";

export function idFeld(x: unknown): { ok: true; wert: string | null | undefined } | { ok: false } {
  if (x === undefined) return { ok: true, wert: undefined };
  if (x === null || x === "") return { ok: true, wert: null };
  if (typeof x === "string" && x.trim() !== "" && x.length <= 200) return { ok: true, wert: x };
  return { ok: false };
}

export const GELDORT_FELD_FEHLER = "geldortId muss eine Geldort-id oder null sein.";

/** `GeldortBuchungFehler` als `{ error: { code, message } }` mit Status, sonst null. */
export function geldortFehlerAntwort(err: unknown): Response | null {
  if (err instanceof GeldortBuchungFehler) {
    return Response.json({ error: { code: err.code, message: err.message } }, { status: err.status });
  }
  return null;
}

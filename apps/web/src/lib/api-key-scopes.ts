/**
 * Scope semantics for `oc_sk_` API keys.
 *
 * Stored in `api_keys.scopes`. Production rows are double-encoded: the jsonb
 * value is a string whose content is the array (`"[\"*\"]"`), not an array.
 * The driver therefore returns a JavaScript string such as `'["*"]'`. New
 * keys are inserted as a real array. Enforcement accepts both shapes.
 *
 * Fail-open for anything that is not an explicit non-write scope list, because
 * live keys (MCP connector, OpenClaw agents, WhatsApp bridge) were created
 * before scopes were checked.
 *
 * A key is read-only only when its scopes parse to a non-empty string array
 * and none of those strings is write-capable. Everything else keeps full
 * access, exactly as before this check existed:
 *
 * - missing, null, blank, or unparseable scopes
 * - a JSON value that is not an array (including a bare string)
 * - an array that contains a non-string
 * - an empty array `[]`
 * - any array that includes at least one write-capable scope
 *
 * Write-capable (case-insensitive, trimmed):
 * - `*`, or any scope that contains `*`
 * - any scope that contains the substring `write`
 *   (`write`, `readwrite`, `read-write`, `read_write`, `crm:write`, …)
 * - a scope equal to, or segmented by `: . _ -` or whitespace into,
 *   `admin`, `full`, or `all`
 *
 * Values this repo actually writes when creating a key (a real array; the
 * column encoder serializes it once):
 * - UI “Voller Zugriff” and the server default when `scopes` is omitted: `["*"]`
 * - UI “Nur lesen”: `["read"]`
 * - UI Haken „Lohn und Geld“ (P3) hängt `"geld"` an: `["*","geld"]` oder `["read","geld"]`;
 *   an bestehenden Schlüsseln setzt und entfernt ihn `PATCH /api/v1/api-keys/[id]` (nur Menschen,
 *   Admin) über `scopesMitGeld`, der Typ bleibt
 * - DB column default, if a row is inserted without the column: `["*"]`
 * - `POST /api/v1/api-keys` may store any string array the caller sends
 *
 * Existing rows are not rewritten. A stored string `'["*"]'` stays full
 * access; a stored string `'["read"]'` is read-only.
 */

export const API_KEY_FULL_SCOPES = ["*"] as const;
export const API_KEY_READ_SCOPES = ["read"] as const;

/**
 * Lohn und Geld über MCP (P3): nur Schlüssel, die diesen Scope ausdrücklich
 * tragen. `*` schließt ihn nicht ein, bestehende Schlüssel haben ihn nicht.
 * Er ist nicht schreibfähig: `["read", "geld"]` liest Lohn und Geld,
 * `["*", "geld"]` darf auch buchen.
 */
export const API_KEY_GELD_SCOPE = "geld";

const HAKEN_SETZEN = "Setze am Schlüssel den Haken „Lohn und Geld“ (Einstellungen › API-Schlüssel).";
/** Ablehnung ohne Scope „geld“ in den MCP-Werkzeugen (lesen und buchen). */
export const KEIN_GELD_ZUGRIFF_TEXT = `Dieser API-Schlüssel hat keinen Zugriff auf Lohn und Geld. ${HAKEN_SETZEN}`;
/** Ablehnung ohne Scope „geld“ beim Lesen einer Geld-Route. */
export const KEIN_GELD_LESEN_TEXT = `Dieser API-Schlüssel darf Lohn und Geld nicht lesen. ${HAKEN_SETZEN}`;
/** Ablehnung ohne Scope „geld“ beim Buchen oder Ändern an einer Geld-Route. */
export const KEIN_GELD_BUCHEN_TEXT = `Dieser API-Schlüssel darf in Lohn und Geld nicht buchen. ${HAKEN_SETZEN}`;
/** Lohnsätze, Lohnart und Pauschale einer Person per Schlüssel ohne Scope ändern. */
export const KEIN_LOHNSATZ_TEXT = `Lohnsätze, Lohnart und Pauschale ändert ein API-Schlüssel nur mit „Lohn und Geld“. ${HAKEN_SETZEN}`;
/** Cookie-Sitzung über ein MCP-Werkzeug (Kopf `x-crm-mcp-tool`) auf einem Geld-Pfad. */
export const MCP_SITZUNG_GELD_TEXT = "Lohn und Geld gehen über MCP nur mit einem API-Schlüssel mit dem Haken „Lohn und Geld“.";
/** Ablehnung für Nur-Lese-Schlüssel mit Scope „geld“, wenn sie buchen wollen. */
export const NUR_LESEN_GELD_TEXT = "Dieser API-Schlüssel darf Lohn und Geld nur lesen, nicht buchen.";

/*
 * Pfade, die nur Schlüssel mit Scope „geld“ erreichen (Abschlussreview W2):
 * alles unter /api/v1/geld und die alten Routen in `ALTE_GELD_ROUTEN`;
 * beides prüft `geldScopeNoetig`.
 */

/** `geld`: nur mit Scope „geld“; `frei`: wie jeder andere Pfad. */
export type GeldRegel = "geld" | "frei";

export interface AlteGeldRoute {
  /** Pfad mit `[id]` für jedes dynamische Segment. */
  pfad: string;
  /** GET, HEAD, OPTIONS. */
  lesen: GeldRegel;
  /** Jede andere Methode. */
  schreiben: GeldRegel;
  /**
   * Regel gilt nur, wenn dieser Query-Parameter (irgendein Wert, getrimmt, ohne
   * Groß/klein) einen der Werte trägt, z. B. `financial/receipt?type=ledger`.
   */
  query?: { name: string; werte: readonly string[] };
}

/**
 * Sperre W2 (Rest): alte Geld-Routen außerhalb von /api/v1/geld. Schreiben
 * nur mit Scope „geld“; Lesen nur dort mit Scope, wo Lohn oder Konto einzelner
 * Mitarbeiter oder Privates zu sehen ist. Die allgemeinen Finanz-Lesewege
 * (Übersicht, Firmenbuchungen, Firmendetails, Zahlungen, Gewinn, Ausgaben,
 * Belegbilder) bleiben frei, sie tragen die lesenden MCP-Werkzeuge.
 *
 * Bewusst nicht in der Liste:
 * - `PATCH /deals/[id]/quotation/anzahlung`: Feld im Angebot, kein Geldfluss,
 *   im Angebotsablauf von Agenten gesetzt (`crm_set_deal_anzahlung`).
 * - Zahlungen, Rechnungsstorno und -betrag, `POST …/payment-reports/[id]`,
 *   `/einsatz/**`: lassen schon heute keinen API-Schlüssel zu (nur Menschen).
 * - `/portal/**` und `/api/crew/**`: eigene Anmeldung, keine API-Schlüssel.
 *
 * `api-key-alte-geld-routen.test.ts` hält die Liste gegen die `route.ts`-Dateien.
 */
export const ALTE_GELD_ROUTEN: readonly AlteGeldRoute[] = [
  { pfad: "/api/v1/deals/[id]/expenses", lesen: "frei", schreiben: "geld" },
  { pfad: "/api/v1/deals/[id]/expenses/[id]", lesen: "frei", schreiben: "geld" },
  { pfad: "/api/v1/financial/bookings", lesen: "frei", schreiben: "geld" },
  { pfad: "/api/v1/financial/bookings/[id]", lesen: "frei", schreiben: "geld" },
  { pfad: "/api/v1/deals/[id]/employee-costs", lesen: "geld", schreiben: "geld" },
  { pfad: "/api/v1/deals/[id]/employee-costs/[id]", lesen: "geld", schreiben: "geld" },
  { pfad: "/api/v1/deals/[id]/lohn", lesen: "geld", schreiben: "geld" },
  { pfad: "/api/v1/employees/[id]/ledger", lesen: "geld", schreiben: "geld" },
  { pfad: "/api/v1/employees/liabilities", lesen: "geld", schreiben: "geld" },
  // Mitarbeiter-Akte: GET liefert alle Kontozeilen der Person. Stammdaten ändern bleibt frei.
  { pfad: "/api/v1/employees/[id]", lesen: "geld", schreiben: "frei" },
  { pfad: "/api/v1/employee-ledger/[id]", lesen: "geld", schreiben: "geld" },
  { pfad: "/api/v1/employee-ledger/[id]/receipt", lesen: "geld", schreiben: "geld" },
  { pfad: "/api/v1/private-transactions", lesen: "geld", schreiben: "geld" },
  { pfad: "/api/v1/private-transactions/[id]", lesen: "geld", schreiben: "geld" },
  // Fixwelle W1: derselbe Lohn- und Kontobeleg wie /employee-ledger/[id]/receipt, nur per Query.
  { pfad: "/api/v1/financial/receipt", lesen: "geld", schreiben: "frei", query: { name: "type", werte: ["ledger"] } },
];

/** Rohsegmente: an `/` zerlegt, leere (doppelte oder abschließende Schrägstriche) weg. */
function rohSegmente(pathname: string): string[] {
  return pathname.split("/").filter(Boolean);
}

/**
 * Die Zerlegungen, gegen die geprüft wird (Fixwelle W4). Erst zerlegen, dann je
 * Segment dekodieren: so routet Next, `%2F` bleibt im dynamischen Segment. Dazu
 * die alte Form (ganz dekodieren, dann zerlegen), falls ein Zwischenstück `%2F`
 * anders auflöst. Klein geschrieben. `null`: kaputte Kodierung, dann sperren.
 */
function zerlegungen(pathname: string): string[][] | null {
  const roh = rohSegmente(pathname);
  const jeSegment: string[] = [];
  for (const teil of roh) {
    try {
      jeSegment.push(decodeURIComponent(teil).toLowerCase());
    } catch {
      return null;
    }
  }
  let ganz: string[];
  try {
    ganz = rohSegmente(decodeURIComponent(pathname)).map((s) => s.toLowerCase());
  } catch {
    return null;
  }
  return [jeSegment, ganz];
}

const ALTE_GELD_MUSTER = ALTE_GELD_ROUTEN.map((r) => ({ ...r, teile: rohSegmente(r.pfad.toLowerCase()) }));

function passt(muster: string[], teile: string[]): boolean {
  return muster.length === teile.length && muster.every((m, i) => (m === "[id]" ? teile[i] !== "" : m === teile[i]));
}

function queryPasst(regel: AlteGeldRoute["query"], query: URLSearchParams | undefined): boolean {
  if (!regel) return true;
  if (!query) return false;
  const werte = regel.werte.map((w) => w.toLowerCase());
  return query.getAll(regel.name).some((v) => werte.includes(v.trim().toLowerCase()));
}

/**
 * Braucht ein API-Schlüssel für diesen Aufruf den Scope „geld“? Cookie-Sitzungen
 * fragen das nicht. `query` für Regeln, die an einem Query-Parameter hängen.
 */
export function geldScopeNoetig(
  pathname: string,
  method: string | null | undefined,
  query?: URLSearchParams
): boolean {
  const formen = zerlegungen(pathname);
  if (!formen) return true;
  const lesen = isSafeHttpMethod(method ?? "GET");
  return formen.some(
    (teile) =>
      (teile[0] === "api" && teile[1] === "v1" && teile[2] === "geld") ||
      ALTE_GELD_MUSTER.some(
        (r) => (lesen ? r.lesen : r.schreiben) === "geld" && passt(r.teile, teile) && queryPasst(r.query, query)
      )
  );
}

/** Ausgaben-Pfade (am Auftrag und Firmenbuchungen), für den Hinweis auf `crm_ausgabe_buchen`. */
export function istAusgabenPfad(pathname: string): boolean {
  const formen = zerlegungen(pathname.split("?")[0]);
  if (!formen) return false;
  const muster = ["/api/v1/deals/[id]/expenses", "/api/v1/deals/[id]/expenses/[id]", "/api/v1/financial/bookings", "/api/v1/financial/bookings/[id]"].map(rohSegmente);
  return formen.some((teile) => muster.some((m) => passt(m, teile)));
}

const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

export function isSafeHttpMethod(method: string | null | undefined): boolean {
  return SAFE_HTTP_METHODS.has((method ?? "").trim().toUpperCase());
}

export function isWriteCapableScope(scope: string): boolean {
  const normalized = scope.trim().toLowerCase();
  if (!normalized) return false;
  if (normalized.includes("*") || normalized.includes("write")) return true;
  const parts = normalized.split(/[:._\-\s]+/).filter(Boolean);
  return parts.some((part) => part === "admin" || part === "full" || part === "all");
}

/**
 * Parse a stored scopes value.
 * `null` means “not an explicit scope list” — the caller must treat that as
 * full access.
 *
 * Strings are JSON-parsed (production stores a jsonb string such as
 * `'["*"]'`). If that parse yields another string, it is parsed once more,
 * so a double-encoded value still becomes the array. A bare string, or
 * anything that is not a string array after that, stays full access.
 */
export function parseApiKeyScopes(raw: unknown): string[] | null {
  let value = raw;
  for (let depth = 0; depth < 2 && typeof value === "string"; depth++) {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      value = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(value)) return null;
  const scopes: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string") return null;
    scopes.push(entry);
  }
  return scopes;
}

/** True only for an explicit scope list that contains no write-capable scope. */
export function isReadOnlyApiKeyScopes(raw: unknown): boolean {
  const scopes = parseApiKeyScopes(raw);
  if (!scopes || scopes.length === 0) return false;
  return !scopes.some(isWriteCapableScope);
}

/** Steht `scope` ausdrücklich in der Liste (ohne Groß/klein, getrimmt)? Kein Platzhalter, `*` zählt nicht. */
export function hasApiKeyScope(raw: unknown, scope: string): boolean {
  const scopes = parseApiKeyScopes(raw);
  if (!scopes) return false;
  const gesucht = scope.trim().toLowerCase();
  return scopes.some((s) => s.trim().toLowerCase() === gesucht);
}

/**
 * Haken „Lohn und Geld“ an einem bestehenden Schlüssel setzen oder entfernen.
 * Alle anderen Scopes bleiben, der Typ (voll oder nur lesen) auch:
 * unlesbar, fehlend oder `[]` gilt als voll und wird `["*", …]`; `["geld"]`
 * allein ist heute nur lesen und wird ohne Haken `["read"]`. Ergebnis ist ein
 * echtes Array (der jsonb-Encoder serialisiert einmal).
 */
export function scopesMitGeld(raw: unknown, geld: boolean): string[] {
  const vorherNurLesen = isReadOnlyApiKeyScopes(raw);
  const basis = parseApiKeyScopes(raw) ?? [];
  let neu = basis.filter((s) => s.trim().toLowerCase() !== API_KEY_GELD_SCOPE);
  if (geld) neu.push(API_KEY_GELD_SCOPE);
  if (vorherNurLesen && !isReadOnlyApiKeyScopes(neu)) neu = [...API_KEY_READ_SCOPES, ...neu];
  if (!vorherNurLesen && isReadOnlyApiKeyScopes(neu)) neu = [...API_KEY_FULL_SCOPES, ...neu];
  return neu;
}

/**
 * Scopes to show in API responses. Unparseable values become `[]`, which
 * `isReadOnlyApiKeyScopes` treats as full access — the same fail-open rule
 * as enforcement. Never throws on a driver-returned array or JSON string.
 */
export function readApiKeyScopes(raw: unknown): string[] {
  return parseApiKeyScopes(raw) ?? [];
}

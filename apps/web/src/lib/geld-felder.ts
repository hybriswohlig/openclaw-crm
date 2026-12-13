/**
 * Fixwelle W2 und W3 der Sperre „Lohn und Geld“: In allgemeinen Finanz- und
 * Mitarbeiter-Antworten fehlen für API-Schlüssel ohne Scope „geld“ die Felder
 * mit Lohn oder Konto je Person und mit Privatem. Summen bleiben. Cookie-
 * Sitzungen und Schlüssel mit Scope sehen alles wie bisher.
 */

/** Darf der Aufrufer Lohn je Person, Konto und Privates sehen? Oberfläche ja, Schlüssel nur mit Scope, Sitzung über MCP nie. */
export function darfLohnJePersonSehen(ctx: {
  authMethod?: "cookie" | "api_key";
  apiKeyGeld?: boolean;
  ueberMcp?: boolean;
}): boolean {
  if (ctx.authMethod === "api_key") return ctx.apiKeyGeld === true;
  // Cookie-Sitzung über MCP: wie ein Schlüssel ohne Scope (Nachtrag).
  return ctx.ueberMcp !== true;
}

function ohne<T extends object>(obj: T, felder: readonly string[]): T {
  const kopie = { ...obj } as Record<string, unknown>;
  for (const f of felder) delete kopie[f];
  return kopie as T;
}

/** `GET /financial/overview`: Personalkosten je Name und Privatbewegungen weg. */
export function uebersichtOhneLohnJePerson<T extends object>(o: T): T {
  return ohne(o, ["employeeBalances", "privateTransactions"]);
}

/** `GET /financial/companies/[id]/details`: Personalkosten je Person, Kontozeilen, Privates; Quersubvention nur Ausgaben. */
export function firmenDetailsOhneLohnJePerson<T extends object>(d: T): T {
  const kurz = ohne(d, ["employeeCostsByPerson", "employeeEntries", "privateEntries"]) as Record<string, unknown>;
  const quer = kurz.crossSubsidyInEntries;
  if (Array.isArray(quer)) {
    kurz.crossSubsidyInEntries = quer.filter((e) => !(e && typeof e === "object" && (e as { kind?: unknown }).kind === "employee"));
  }
  return kurz as T;
}

/** `GET /deals/[id]/profit`: Personalkosten nur als Summe. */
export function gewinnOhneLohnJePerson<T extends object>(g: T): T {
  const costs = (g as { costs?: unknown }).costs;
  if (!costs || typeof costs !== "object") return g;
  const employees = (costs as { employees?: unknown }).employees;
  if (!employees || typeof employees !== "object") return g;
  return { ...g, costs: { ...costs, employees: ohne(employees as object, ["byPerson"]) } };
}

/** Lohnfelder einer Person (Sätze, Lohnart, Pauschale, Saldo). */
export const LOHNFELDER = ["hourlyRate", "rateWorkCents", "rateDriveCents", "lohnart", "pauschaleCents", "saldoTotal"] as const;

/** Antwort von `POST`/`PATCH /employees…` für Schlüssel ohne Scope: nur Stammdaten. */
export function mitarbeiterOhneLohnfelder<T extends object>(m: T): T {
  return ohne(m, LOHNFELDER);
}

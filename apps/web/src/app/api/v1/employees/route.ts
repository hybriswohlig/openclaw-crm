import { NextRequest } from "next/server";
import { getAuthContext, unauthorized, badRequest, success } from "@/lib/api-utils";
import { centAusHourlyRate, SATZ_CENT_MAX, SATZ_CENT_MIN } from "@/lib/einsatz";
import { listEmployees, createEmployee } from "@/services/employees";
import { darfLohnJePersonSehen, mitarbeiterOhneLohnfelder } from "@/lib/geld-felder";

export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);

  const data = await listEmployees(ctx.workspaceId);
  // Sperre W2: der Saldo je Person ist Konto einzelner Mitarbeiter. Die Liste selbst
  // braucht `crm_list_employees` für jeden Schlüssel, den Saldo gibt es nur mit „Lohn und Geld“.
  // Den Stundensatz (`hourlyRate`) lesen bleibt frei (Einsatzplanung), siehe Bericht Fixwelle 1, C6.
  if (!darfLohnJePersonSehen(ctx)) {
    return success(data.map(({ saldoTotal: _saldo, ...rest }) => rest));
  }
  return success(data);
}

export async function POST(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);

  const body = await req.json();
  const { name, experience, hourlyRate, photoBase64 } = body;

  if (!name || typeof name !== "string") {
    return badRequest("name is required");
  }
  if (hourlyRate === undefined || hourlyRate === null || hourlyRate === "") {
    return badRequest("hourlyRate is required and must be a number");
  }
  const cent = centAusHourlyRate(hourlyRate);
  // Review M7: dieselben Grenzen wie die neue Oberfläche (1 € bis 200 € je Stunde).
  if (cent === null || cent < SATZ_CENT_MIN || cent > SATZ_CENT_MAX) {
    return badRequest("hourlyRate ungültig (1 bis 200 € je Stunde)");
  }

  try {
    const employee = await createEmployee(ctx.workspaceId, {
      name,
      experience,
      hourlyRate: String(hourlyRate),
      photoBase64: typeof photoBase64 === "string" ? photoBase64 : null,
    });
    // Fixwelle W3: Anlegen braucht einen Satz und bleibt deshalb frei; die Antwort zeigt
    // einem Schlüssel ohne „Lohn und Geld“ aber keine Lohnfelder.
    return success(darfLohnJePersonSehen(ctx) ? employee : mitarbeiterOhneLohnfelder(employee), 201);
  } catch (e) {
    if (e instanceof Error && e.message === "hourlyRate ungültig") return badRequest("hourlyRate ungültig");
    throw e;
  }
}

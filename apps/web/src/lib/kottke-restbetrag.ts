import { kottkeRestbetragSatz } from "@openclaw-crm/document-templates/src/restbetrag";
import { restzahlungSatz, type Restzahlung } from "@/lib/restzahlung";

/**
 * Customer-portal sentence for every company. The portal text is shared.
 * A move (or an unknown service) uses the Umzugstag wording. Kitchen and
 * clearance use Einsatztag. Eine im KV vereinbarte Restzahlung (bar, Echtzeit,
 * Teil bar) ersetzt den Satz. Kottke nennt im Standard die Echtzeitüberweisung
 * wie AGB § 4 Abs. 4 und die KV-Vorlage.
 */
export function portalRestbetragSatz(
  firmaSlug: string | null | undefined,
  serviceType: string | null | undefined,
  restzahlung?: Restzahlung | null,
): string | null {
  const umzug = serviceType == null || serviceType === "move";
  const vereinbart = restzahlungSatz(restzahlung ?? null, umzug);
  if (vereinbart) return vereinbart;
  if (firmaSlug !== "kottke") return kottkeRestbetragSatz(umzug);
  // Kottke: Zug um Zug bei Ablieferung und Echtzeitüberweisung (AGB § 4 Abs. 3 und 4).
  return umzug
    ? "Der Restbetrag ist am Umzugstag bei Ablieferung fällig, auf Verlangen vor dem Entladen der letzten Teile (bar oder Echtzeitüberweisung)."
    : "Der Restbetrag ist am Einsatztag direkt nach dem Einsatz fällig (bar oder Echtzeitüberweisung).";
}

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
  const satz = kottkeRestbetragSatz(umzug);
  return firmaSlug === "kottke" ? satz.replace("(bar oder Überweisung)", "(bar oder Echtzeitüberweisung)") : satz;
}

/**
 * Zustellmarke einer ausgehenden Nachricht nach `inbox_messages.status`.
 * E-Mail bleibt auf "sent", weil es keinen Zustellrückkanal gibt. Statt der
 * Haken zeigt die Oberfläche ein Mail-Symbol mit „E-Mail gesendet“.
 * `failed` bleibt die Fehleranzeige. WhatsApp und andere Kanäle unverändert.
 */

export const EMAIL_GESENDET_TEXT = "E-Mail gesendet";

export type HakenAnzeige = {
  text: string;
  titel: string;
  /** Mail-Symbol statt Zustellhaken. Nur Kanal E-Mail, und nie bei `failed`. */
  mail: boolean;
};

export function hakenAus(status: string, kanal: string): HakenAnzeige | null {
  if (kanal === "email" && (status === "sent" || status === "delivered" || status === "read")) {
    return { text: EMAIL_GESENDET_TEXT, titel: EMAIL_GESENDET_TEXT, mail: true };
  }
  switch (status) {
    case "pending":
      return { text: "…", titel: "wird gesendet", mail: false };
    case "sent":
      return { text: "✓", titel: "gesendet", mail: false };
    case "delivered":
      return { text: "✓✓", titel: "zugestellt", mail: false };
    case "read":
      return { text: "✓✓", titel: "gelesen", mail: false };
    case "failed":
      return { text: "nicht zugestellt", titel: "nicht zugestellt", mail: false };
    default:
      return null;
  }
}

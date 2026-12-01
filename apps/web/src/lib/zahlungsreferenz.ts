/**
 * Verwendungszweck für Überweisung, Girocode und PayPal.
 * Die Anzahlung trägt nur die Auftragsnummer. Der Restbetrag bleibt „Rechnung …“.
 */

/** Anzahlung: nur die Nummer, ohne das Wort „Anzahlung“. */
export function anzahlungReferenz(dealNumber: string): string {
  return dealNumber;
}

/** Restbetrag nach der Anzahlung. */
export function rechnungReferenz(dealNumber: string): string {
  return `Rechnung ${dealNumber}`;
}

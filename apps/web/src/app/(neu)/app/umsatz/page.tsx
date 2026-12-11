import type { Metadata } from "next";
import { Suspense } from "react";
import { seitentitel } from "@/components/neu/nav-config";
import { UmsatzSeite } from "@/components/neu/umsatz/umsatz-seite";

export const metadata: Metadata = { title: seitentitel("/app/umsatz") };

/**
 * Umsatz & Quellen: Trichter je Herkunft mit Umsatz, Gewinn und Marge. Nur Admins
 * (wie die Übersicht: die API antwortet sonst mit 403). Zeitraum, Firma und Quelle
 * stehen in der Adresse.
 */
export default function UmsatzPage() {
  return (
    <Suspense fallback={null}>
      <UmsatzSeite />
    </Suspense>
  );
}

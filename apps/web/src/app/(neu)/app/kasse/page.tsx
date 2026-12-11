import type { Metadata } from "next";
import { Suspense } from "react";
import { GeldSeite } from "@/components/neu/geld/geld-seite";
import { KasseSeite } from "@/components/neu/kasse/kasse-seite";
import { seitentitel } from "@/components/neu/nav-config";

export const metadata: Metadata = { title: seitentitel("/app/kasse") };

/**
 * Geld (P1a): Übersicht der Geldorte, Bewegungen und als Reiter „Kundengeld“
 * die Kasse (Plan 9). Reiter und Geldortfilter stehen in der Adresse.
 */
export default function KassePage() {
  return (
    <Suspense fallback={null}>
      <GeldSeite kundengeld={<KasseSeite />} />
    </Suspense>
  );
}

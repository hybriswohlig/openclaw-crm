import type { Metadata } from "next";
import { AbrechnungSeite } from "@/components/neu/mitarbeiter/abrechnung-seite";

export const metadata: Metadata = { title: "Abrechnung" };

/** Abrechnung einer Person für einen Zeitraum, druckbar (Lohn P1b, Entwurf 5.4). */
export default async function AbrechnungPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ von?: string; bis?: string }>;
}) {
  const { id } = await params;
  const { von, bis } = await searchParams;
  return <AbrechnungSeite personId={id} von={von ?? null} bis={bis ?? null} />;
}

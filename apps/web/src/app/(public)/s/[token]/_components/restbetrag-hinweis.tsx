import { portalRestbetragSatz } from "@/lib/kottke-restbetrag";
import type { Restzahlung } from "@/lib/restzahlung";

export function RestbetragHinweis({
  firmaSlug,
  serviceType,
  restzahlung,
  className,
}: {
  firmaSlug: string;
  serviceType?: string | null;
  /** Im KV vereinbarte Restzahlung; ohne gilt der Standardsatz. */
  restzahlung?: Restzahlung | null;
  className?: string;
}) {
  const satz = portalRestbetragSatz(firmaSlug, serviceType, restzahlung);
  if (!satz) return null;
  return <p className={className ?? "text-sm"}>{satz}</p>;
}

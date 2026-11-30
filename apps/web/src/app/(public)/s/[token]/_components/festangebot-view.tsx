"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Info } from "lucide-react";
import {
  angezeigterPreis,
  annahmeKvSperre,
  festangebotStatusStep,
  kundenText,
  kvVeraltetText,
  kvVeraltetTitel,
  offerAcceptanceBlockReason,
  type CustomerPortalContext,
  type KvaLineItem,
  type OfferAcceptanceBlockReason,
} from "@openclaw-crm/customer-portal-core";
import { ConfirmKvaDialog } from "./confirm-kva-dialog";
import { KvVeraltetHinweis } from "./kv-veraltet-hinweis";
import { ContactPanel } from "./portal-ui";
import { AnnahmeZeile, BriefAnrede, BriefGruss, Strecke } from "./brief-teile";
import { briefAnrede, briefEinleitung, briefZustand, stempel, terminVorbeiHinweis, terminVorbeiNachricht } from "./brief";
import { adressZeilen, worte } from "./leistung-worte";
import { QuotationPreview } from "./quotation-preview";
import { formatPortalDate, formatPortalMoney, postenBetraegeZeigen } from "./portal-presentation";
import { PaymentSection } from "./payment-section";
import { WhatsAppContactLink } from "./whatsapp-contact-link";
import { EmailCaptureBanner } from "./email-capture-banner";
import { DateOfferPicker } from "./date-offer-picker";
import { CustomerPhotosSection } from "./customer-photos-section";
import { FurnitureListSection } from "./furniture-list-section";
import { RestbetragHinweis } from "./restbetrag-hinweis";
import { portalRestbetragSatz } from "@/lib/kottke-restbetrag";
import { PreisZusatz } from "./preis-zusatz";

/**
 * "termin_offen": Umzug ohne festen Termin und ohne Terminangebot.
 * "kv_veraltet": KV-PDF passt noch nicht zur aktuellen Version (annahmeKvSperre, wie der Server).
 */
type AnnahmeBlock = OfferAcceptanceBlockReason | "termin_offen" | "kv_veraltet";

/**
 * Stage 1 for a finished fixed price without deal-specific package options.
 * Company catalogue packages are not offered here, and accepting does not
 * store a package slug.
 */
export function FestangebotView({
  token,
  ctx,
  onConfirmed,
}: {
  token: string;
  ctx: CustomerPortalContext;
  onConfirmed: () => void | Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  // Die Leiste unten erscheint erst, wenn der Preis im Brief aus dem Blick ist: so steht er nie doppelt da.
  const preisRef = useRef<HTMLParagraphElement>(null);
  const [preisImBlick, setPreisImBlick] = useState(true);
  useEffect(() => {
    const el = preisRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(([e]) => setPreisImBlick(e.isIntersecting || e.boundingClientRect.top > 0));
    io.observe(el);
    return () => io.disconnect();
  }, []);
  const kva = ctx.kva!;
  const alreadyAccepted = !!ctx.acceptance;

  const expired = useMemo(() => {
    if (!kva.validUntil) return false;
    const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    return startOfDay(new Date(`${kva.validUntil}T12:00:00`)) < startOfDay(new Date(ctx.meta.serverTime));
  }, [kva.validUntil, ctx.meta.serverTime]);

  const gueltigkeitAbgelaufen = expired && !alreadyAccepted;
  // Nach dem Termin nimmt der Server nicht mehr an (termin_vorbei).
  const offerExpired = (expired || ctx.annahmeRecht.terminVorbei) && !alreadyAccepted;
  const hasOpenDateChoice = ctx.dateOffers.options.length > 0 && !ctx.dateOffers.selection;
  const terminOffen = !alreadyAccepted && ctx.annahmeRecht.terminFehlt && !hasOpenDateChoice;
  // Nach der Annahme der angenommene Betrag, sonst wie der Server (mit Tagespreisen der Preis am Tag).
  const preis = angezeigterPreis(ctx);
  const displayTotalCents = preis.cents;
  const acceptBlock: AnnahmeBlock | null = alreadyAccepted
    ? null
    : terminOffen
      ? "termin_offen"
      : offerAcceptanceBlockReason({
          dealOptions: [],
          selectedOptionId: null,
          totalCents: displayTotalCents,
          isVariable: false,
          hasOpenDateChoice,
        }) ?? annahmeKvSperre(ctx.annahmeRecht.kvStand);
  const showBar = !alreadyAccepted;
  const priceInBar = showBar && !offerExpired;
  const deposit = kva.depositRequiredCents ?? 0;
  const positions = kva.lineItems.filter((item) => item.description.trim());
  const showLineAmounts = postenBetraegeZeigen(positions, displayTotalCents);
  const standards = kva.showStandardInclusions ? ctx.inclusions : { included: [], optional: [] };
  const showStandards = standards.included.length + standards.optional.length > 0;
  const schedule = scheduleContent(ctx);
  const t = (sie: string, du: string) => kundenText(ctx.branding.firmaSlug, sie, du);
  const steps = nextSteps(ctx.branding.firmaSlug, {
    alreadyAccepted,
    offerExpired,
    terminVorbei: ctx.annahmeRecht.terminVorbei,
    acceptBlock,
    depositCents: deposit,
    hasDate: schedule.showDate,
    hasAddress: schedule.showFrom || schedule.showTo,
    hasServices: positions.length > 0 || showStandards,
  });
  const restbetrag = portalRestbetragSatz(ctx.branding.firmaSlug, ctx.annahmeRecht.serviceType);
  if (restbetrag) steps.push(restbetrag);
  const status = festangebotStatusStep({ accepted: alreadyAccepted, stage: ctx.stage });
  const customerNote = kva.summary?.trim() || null;

  const zustand = briefZustand({
    angenommen: alreadyAccepted,
    unterschrieben: !!ctx.acceptance?.unterschrift,
    abgelaufen: offerExpired,
    terminVorbei: ctx.annahmeRecht.terminVorbei,
  });
  const stempelListe = stempel({ signedAt: ctx.acceptance?.signedAt ?? null, unterschriftAt: ctx.acceptance?.unterschrift?.at ?? null });
  const angenommenAm = ctx.acceptance ? langesDatum(ctx.acceptance.signedAt) : null;
  const adressen = adressZeilen(ctx);

  function accept() {
    if (acceptBlock === "termin_offen" || acceptBlock === "kv_veraltet") return;
    if (acceptBlock === "date") {
      document.querySelector("[data-portal-section='date-picker']")?.scrollIntoView({ behavior: "smooth", block: "center" });
      return;
    }
    if (!acceptBlock) setOpen(true);
  }

  return (
    <div data-portal-view="festangebot">
      <div className="portal-festangebot">
        {ctx.fruehereAnnahmeAufgehoben && !alreadyAccepted && (
          <section className="portal-panel portal-note">
            <h2 className="portal-fest-title">{t("Ihr Angebot wurde aktualisiert", "Dein Angebot wurde aktualisiert")}</h2>
            <p>{t("Wir haben Ihr Angebot angepasst. Bitte prüfen Sie es und nehmen Sie es erneut an.", "Wir haben dein Angebot angepasst. Bitte prüfe es und nimm es erneut an.")}</p>
          </section>
        )}
        {ctx.dateOffers.options.length > 0 && (
          <DateOfferPicker token={token} ctx={ctx} onPicked={onConfirmed} locked={alreadyAccepted} />
        )}

        <article className="portal-panel portal-brief portal-fest-offer" aria-label={t("Ihr Angebot", "Dein Angebot")}>
          <BriefAnrede
            branding={ctx.branding}
            anrede={briefAnrede(ctx.customerDisplayName)}
            einleitung={briefEinleitung(zustand, schedule.showDate ? schedule.dateLabel : null, angenommenAm, ctx.leistung, ctx.branding.firmaSlug)}
          />

          <div className="portal-brief-preis">
            <p className="portal-fest-kicker">Festpreis</p>
            <p ref={preisRef} className="portal-price portal-fest-price">{formatPortalMoney(displayTotalCents)}</p>
            <PreisZusatz preis={preis} stunden={null} className="mt-2 text-sm text-muted-foreground" />
            <div className="portal-fest-facts">
              {deposit > 0 && (
                <p>
                  <strong>Anzahlung</strong> {formatPortalMoney(deposit)}
                </p>
              )}
              <RestbetragHinweis firmaSlug={ctx.branding.firmaSlug} serviceType={ctx.annahmeRecht.serviceType} restzahlung={ctx.annahmeRecht.restzahlung} />
              {kva.validUntil && (
                <p className={gueltigkeitAbgelaufen ? "portal-fest-expired" : undefined}>
                  Gültig bis {formatLongDate(kva.validUntil)}
                  {gueltigkeitAbgelaufen ? " (abgelaufen)" : ""}
                </p>
              )}
            </div>
          </div>

          {customerNote && <p className="portal-fest-summary">{customerNote}</p>}

          <Strecke
            zeilen={adressen}
            zusatz={(z) => zugang(z.etage, z.zugang)}
            termin={schedule.showDate && schedule.dateLabel ? { datum: schedule.dateLabel, zeit: schedule.timeLabel } : null}
          />
          {(schedule.anfahrtLabel || schedule.note) && (
            <dl className="portal-brief-zeilen">
              {schedule.anfahrtLabel && (
                <div>
                  <dt>Anfahrt</dt>
                  <dd>{schedule.anfahrtLabel}</dd>
                </div>
              )}
              {schedule.note && (
                <div>
                  <dt>Hinweis zum Auftrag</dt>
                  <dd>{schedule.note}</dd>
                </div>
              )}
            </dl>
          )}

          {positions.length > 0 && (
            <div className="portal-fest-services">
              <h3>Leistungen</h3>
              <ul>
                {positions.map((item, i) => (
                  <li key={`${item.description}-${i}`}>
                    <span>
                      {item.description}
                      {item.quantity !== 1 && <span className="portal-fest-qty">Menge {formatQuantity(item.quantity)}</span>}
                    </span>
                    {showLineAmounts && <span className="portal-fest-line-amount">{formatPortalMoney(lineAmountCents(item))}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {showStandards && (
            <details className="portal-fest-standards">
              <summary>Standardleistungen</summary>
              {standards.included.length > 0 && (
                <ul>
                  {standards.included.map((item) => (
                    <li key={item.key}>
                      {item.label}
                      {item.detail ? ` (${item.detail})` : ""}
                    </li>
                  ))}
                </ul>
              )}
              {standards.optional.length > 0 && (
                <div className="portal-fest-optional">
                  <p>Auf Wunsch zubuchbar</p>
                  <ul>
                    {standards.optional.map((item) => (
                      <li key={item.key}>{item.label}</li>
                    ))}
                  </ul>
                </div>
              )}
            </details>
          )}

          {status === "annahme" && ctx.acceptance?.widerrufModus === "belehrung" && (
            <p className="portal-fest-summary">
              <a href={`/legal/widerruf/${ctx.branding.firmaSlug}`} target="_blank" rel="noopener noreferrer">
                Widerrufsbelehrung und Muster-Widerrufsformular
              </a>
            </p>
          )}

          <BriefGruss branding={ctx.branding} />
          <AnnahmeZeile firma={ctx.branding.firmaSlug} stempel={stempelListe} vertragUrl={ctx.documents.signedContractUrl}>
            {showBar && (offerExpired ? <ExpiredNotice ctx={ctx} /> : acceptBlock === "kv_veraltet" ? <div className="portal-fest-accept"><KvVeraltetHinweis firma={ctx.branding.firmaSlug} /></div> : <AcceptButton ctx={ctx} acceptBlock={acceptBlock} onAccept={accept} />)}
          </AnnahmeZeile>
          <EmailCaptureBanner token={token} status={ctx.customerEmailStatus} branding={ctx.branding} variant="zeile" onSaved={() => void onConfirmed()} />
        </article>

        <section className="portal-panel">
          <h2 className="portal-fest-title">Nächste Schritte</h2>
          <ol className="portal-next-steps">
            {steps.map((step) => (
              <li key={step}>{step}</li>
            ))}
          </ol>
        </section>

        {alreadyAccepted && ctx.features?.payments === true && ctx.payment && ctx.payment.amountCents > 0 && (
          <PaymentSection
            token={token}
            payment={ctx.payment}
            branding={ctx.branding}
            variant="deposit"
            markedPaidAt={ctx.customerSignals.markedPaidDepositAt}
          />
        )}

        <QuotationPreview ctx={ctx} token={token} variant="file" emailImBrief />
        <ContactPanel ctx={ctx} token={token} title="Fragen zum Angebot?" />
        <CustomerPhotosSection token={token} photos={ctx.customerPhotos} primaryColor={ctx.branding.primaryColor} firmaSlug={ctx.branding.firmaSlug} leistung={ctx.leistung} />
        <FurnitureListSection items={ctx.furnitureList ?? []} primaryColor={ctx.branding.primaryColor} titel={worte(ctx).inventarTitel} />
      </div>

      {priceInBar && !preisImBlick && (
        <div
          className="portal-fest-bar fixed inset-x-0 bottom-0 z-30 border-t bg-card/95 backdrop-blur"
          style={{ paddingBottom: "max(env(safe-area-inset-bottom), 0.625rem)" }}
        >
          <div className="mx-auto flex max-w-2xl items-center justify-between gap-3 px-4 py-3">
            <div className="leading-tight">
              <div className="portal-fest-kicker">Festpreis</div>
              <div className="portal-fest-bar-price display text-lg font-medium tabular-nums">{formatPortalMoney(displayTotalCents)}</div>
              {preis.tag && <div className="text-[10px] text-muted-foreground">{preis.tagGewaehlt ? "an diesem Tag" : "am empfohlenen Termin"}</div>}
            </div>
            {acceptBlock === "kv_veraltet" ? (
              <p className="max-w-[60%] flex-1 text-right text-xs font-medium leading-snug">{kvVeraltetTitel(ctx.branding.firmaSlug)}</p>
            ) : (
              <button
                type="button"
                disabled={acceptBlock === "termin_offen"}
                onClick={accept}
                className="inline-flex h-11 max-w-[60%] flex-1 items-center justify-center rounded-xl text-sm font-medium text-white disabled:opacity-60"
                style={{ background: `#${ctx.branding.primaryColor}` }}
              >
                {acceptBlock === "termin_offen" ? "Termin wird abgestimmt" : acceptBlock === "date" ? "Termin wählen" : "Angebot annehmen"}
              </button>
            )}
          </div>
        </div>
      )}
      {/* Abgelaufen: der Hinweis steht im Brief an der Annahme-Zeile, keine zweite Leiste. */}
      {priceInBar && <div className={acceptBlock === "termin_offen" ? "h-28" : "h-20"} aria-hidden />}

      <ConfirmKvaDialog
        token={token}
        open={open && !offerExpired && !acceptBlock}
        onOpenChange={setOpen}
        ctx={ctx}
        displayTotalCents={displayTotalCents}
        selectedOptionName={null}
        onAccepted={onConfirmed}
        preis={preis}
      />
    </div>
  );
}

function AcceptButton({
  ctx,
  acceptBlock,
  onAccept,
}: {
  ctx: CustomerPortalContext;
  acceptBlock: AnnahmeBlock | null;
  onAccept: () => void;
}) {
  const label =
    acceptBlock === "termin_offen"
      ? "Termin wird noch abgestimmt"
      : acceptBlock === "date"
        ? "Zuerst Termin wählen"
        : acceptBlock === "zero_price"
          ? "Kein Preis hinterlegt"
          : "Angebot verbindlich annehmen";
  return (
    <div className="portal-fest-accept">
      <button type="button" className="portal-button" disabled={acceptBlock === "termin_offen" || acceptBlock === "zero_price"} onClick={onAccept}>
        {label}
        {!acceptBlock && <ArrowRight size={17} aria-hidden />}
      </button>
      {acceptBlock === "termin_offen" && (
        <p>{kundenText(ctx.branding.firmaSlug, "Der Termin wird noch mit Ihnen abgestimmt. Danach können Sie das Angebot hier annehmen.", "Der Termin wird noch mit dir abgestimmt. Danach kannst du das Angebot hier annehmen.")}</p>
      )}
      {acceptBlock === "date" && <p>{kundenText(ctx.branding.firmaSlug, "Bitte wählen Sie oben einen Termin.", "Bitte wähle oben einen Termin.")}</p>}
      {!acceptBlock && <p>{kundenText(ctx.branding.firmaSlug, "Im nächsten Schritt bestätigen Sie Ihr Angebot. Anschließend erhalten Sie Ihre Bestätigung.", "Im nächsten Schritt bestätigst du dein Angebot. Anschließend erhältst du deine Bestätigung.")}</p>}
    </div>
  );
}

function ExpiredNotice({ ctx }: { ctx: CustomerPortalContext }) {
  // Termin vorbei geht vor „abgelaufen“: Der Kunde braucht einen neuen Termin.
  const terminVorbei = ctx.annahmeRecht.terminVorbei;
  return (
    <div className="portal-fest-expired-note">
      <p>
        <Info size={16} aria-hidden /> {terminVorbei ? terminVorbeiHinweis(ctx.branding.firmaSlug) : "Dieses Angebot ist abgelaufen."}
      </p>
      <WhatsAppContactLink
        phoneE164={ctx.branding.whatsappNumberE164}
        label="Kurz nachfragen"
        message={
          terminVorbei
            ? terminVorbeiNachricht(ctx.branding.displayName, ctx.dealNumber)
            : kundenText(
                ctx.branding.firmaSlug,
                `Guten Tag ${ctx.branding.displayName}, das Angebot zu meinem Auftrag ${ctx.dealNumber} ist abgelaufen. Können Sie mir bitte ein aktualisiertes Angebot senden?`,
                `Guten Tag ${ctx.branding.displayName}, das Angebot zu meinem Auftrag ${ctx.dealNumber} ist abgelaufen. Kannst du mir bitte ein aktualisiertes Angebot senden?`,
              )
        }
        fallback={<p>{kundenText(ctx.branding.firmaSlug, "Antworten Sie auf die Nachricht, mit der Sie diesen Link erhalten haben.", "Antworte auf die Nachricht, mit der du diesen Link erhalten hast.")}</p>}
      />
    </div>
  );
}

function zugang(floor: number | null, access: string | null): string | null {
  return [floorLabel(floor), access].filter(Boolean).join(" · ") || null;
}

function langesDatum(iso: string): string {
  return new Date(iso).toLocaleDateString("de-DE", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Berlin" });
}

function floorLabel(floor: number | null): string | null {
  if (floor == null) return null;
  if (floor === 0) return "Erdgeschoss";
  if (floor < 0) return `${Math.abs(floor)}. Untergeschoss`;
  return `${floor}. OG`;
}

function formatLongDate(isoDate: string): string {
  return new Date(`${isoDate}T12:00:00`).toLocaleDateString("de-DE", {
    day: "numeric",
    month: "long",
    year: "numeric",
  });
}

function formatQuantity(quantity: number): string {
  return Number.isInteger(quantity) ? String(quantity) : quantity.toLocaleString("de-DE");
}

function lineAmountCents(item: KvaLineItem): number {
  return Math.round(item.lineTotal * 100);
}

function scheduleContent(ctx: CustomerPortalContext) {
  const { scope } = ctx;
  const showDate = ctx.dateOffers.options.length === 0 && (!!scope.moveDate || !!scope.timeStart);
  const dateLabel = scope.moveDate ? formatPortalDate(scope.moveDate) : null;
  const timeLabel = scope.timeStart
    ? scope.timeEnd
      ? `${scope.timeStart} bis ${scope.timeEnd} Uhr`
      : `ab ${scope.timeStart} Uhr`
    : null;
  const anfahrt = ctx.kva?.calculationAssumptions?.anfahrtMinuten;
  const anfahrtLabel = anfahrt != null ? `ca. ${anfahrt} Min.` : null;
  const note = [scope.specialRequests, scope.inventoryNotes].map((part) => part?.trim()).filter(Boolean).join("\n") || null;
  const showFrom = !!scope.fromAddress;
  const showTo = !!scope.toAddress;
  return {
    visible: showDate || showFrom || showTo || !!anfahrtLabel || !!note,
    showDate: showDate && !!dateLabel,
    dateLabel,
    timeLabel,
    showFrom,
    showTo,
    anfahrtLabel,
    note,
  };
}

function nextSteps(firma: string, input: {
  alreadyAccepted: boolean;
  offerExpired: boolean;
  terminVorbei: boolean;
  acceptBlock: AnnahmeBlock | null;
  depositCents: number;
  hasDate: boolean;
  hasAddress: boolean;
  hasServices: boolean;
}): string[] {
  const t = (sie: string, du: string) => kundenText(firma, sie, du);
  if (input.offerExpired) {
    if (input.terminVorbei) return [terminVorbeiHinweis(firma)];
    return [t("Dieses Angebot ist abgelaufen. Schreiben Sie uns, dann senden wir Ihnen ein aktualisiertes Angebot.", "Dieses Angebot ist abgelaufen. Schreib uns, dann senden wir dir ein aktualisiertes Angebot.")];
  }
  if (input.alreadyAccepted) {
    const lines = [t("Ihre Annahme ist eingegangen. Die Auftragsbestätigung erscheint hier, sobald sie bereitsteht.", "Deine Annahme ist eingegangen. Die Auftragsbestätigung erscheint hier, sobald sie bereitsteht.")];
    if (input.depositCents > 0) lines.push(`Die Anzahlung von ${formatPortalMoney(input.depositCents)} wird mit der Bestätigung fällig.`);
    return lines;
  }
  if (input.acceptBlock === "kv_veraltet") return [kvVeraltetText(firma)];
  if (input.acceptBlock === "termin_offen") {
    return [t("Der Termin wird noch mit Ihnen abgestimmt. Danach können Sie das Angebot hier annehmen.", "Der Termin wird noch mit dir abgestimmt. Danach kannst du das Angebot hier annehmen.")];
  }
  if (input.acceptBlock === "date") {
    return [t("Bitte wählen Sie einen der vorgeschlagenen Termine. Danach können Sie das Angebot annehmen.", "Bitte wähle einen der vorgeschlagenen Termine. Danach kannst du das Angebot annehmen.")];
  }
  const subjects = [
    input.hasServices ? "Leistungen" : null,
    input.hasDate ? "Termin" : null,
    input.hasAddress ? "Adressen" : null,
  ].filter((part): part is string => !!part);
  const lines = subjects.length > 0 ? [t(`Prüfen Sie ${undListe(subjects)}.`, `Prüfe ${undListe(subjects)}.`)] : [];
  lines.push(t("Nehmen Sie das Angebot an, wenn alles passt.", "Nimm das Angebot an, wenn alles passt."));
  if (input.depositCents > 0) {
    lines.push(t(
      `Danach wird die Anzahlung von ${formatPortalMoney(input.depositCents)} fällig. Anschließend erhalten Sie die Auftragsbestätigung.`,
      `Danach wird die Anzahlung von ${formatPortalMoney(input.depositCents)} fällig. Anschließend erhältst du die Auftragsbestätigung.`,
    ));
  } else {
    lines.push(t("Anschließend erhalten Sie die Auftragsbestätigung.", "Anschließend erhältst du die Auftragsbestätigung."));
  }
  return lines;
}

function undListe(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? "";
  return `${parts.slice(0, -1).join(", ")} und ${parts[parts.length - 1]}`;
}

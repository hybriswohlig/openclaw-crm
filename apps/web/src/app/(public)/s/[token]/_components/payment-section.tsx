"use client";

import { useState } from "react";
import { Copy, Check, ExternalLink, Wallet, CreditCard } from "lucide-react";
import {
  kundenText,
  type FirmaBranding,
  type PaymentInstructions,
} from "@openclaw-crm/customer-portal-core";
import { PanelHeading } from "./portal-ui";
import { RestbetragHinweis } from "./restbetrag-hinweis";
import type { Restzahlung } from "@/lib/restzahlung";
import { GirocodeQr } from "./girocode-qr";

/**
 * Renders the right payment widget for the deal's preferred method. Falls back
 * gracefully when the operator hasn't configured a destination yet — shows a
 * "Bitte beim Ansprechpartner melden" hint.
 *
 * After the customer says they paid, POSTs to /api/public/[token]/marked-paid
 * which writes a `customer.marked_paid` activity event for the operator. We
 * intentionally do NOT auto-mark the deal as paid — the operator does that
 * after reconciling the bank statement.
 */
export function PaymentSection({
  token,
  payment,
  branding,
  variant,
  markedPaidAt,
  serviceType,
  restzahlung,
}: {
  token: string;
  payment: PaymentInstructions;
  branding: FirmaBranding;
  /** "deposit" for the Anzahlung at Stage 1, "final" for Stage 4. */
  variant: "deposit" | "final";
  /** ISO timestamp of a previously reported payment, survives reloads. */
  markedPaidAt?: string | null;
  /** Used only for the final balance: Kottke states when that balance is due. */
  serviceType?: string | null;
  /** Im KV vereinbarte Restzahlung (bar, Echtzeit, Teil bar). */
  restzahlung?: Restzahlung | null;
}) {
  const [marking, setMarking] = useState(false);
  const [marked, setMarked] = useState(() => !!markedPaidAt);
  const [markError, setMarkError] = useState(false);

  async function markPaid() {
    setMarking(true);
    setMarkError(false);
    try {
      const res = await fetch(`/api/public/${token}/marked-paid`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          method: payment.method,
          amountCents: payment.amountCents,
          variant,
        }),
      });
      if (res.ok) {
        setMarked(true);
      } else {
        setMarkError(true);
      }
    } catch {
      setMarkError(true);
    } finally {
      setMarking(false);
    }
  }

  const amountStr = new Intl.NumberFormat("de-DE", {
    style: "currency",
    currency: "EUR",
  }).format(payment.amountCents / 100);

  return (
    <section className="portal-panel">
      <PanelHeading icon={CreditCard} title={variant === "deposit" ? "Anzahlung" : "Zahlung"} />
      <div className="space-y-4">
        {variant === "final" && (
          <RestbetragHinweis firmaSlug={branding.firmaSlug} serviceType={serviceType} restzahlung={restzahlung} />
        )}
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <div className="text-sm text-muted-foreground">Offener Betrag</div>
          <div className="text-2xl font-medium tabular-nums">{amountStr}</div>
        </div>
        <CopyField label="Verwendungszweck" value={payment.reference} />

        {payment.method === "bank_transfer" && payment.bank?.iban ? (
          <BankTransferBlock payment={payment} branding={branding} />
        ) : payment.method === "paypal" && payment.paypalUrl ? (
          <PayPalBlock url={payment.paypalUrl} branding={branding} />
        ) : payment.method === "cash" ? (
          <CashBlock firma={branding.firmaSlug} />
        ) : payment.method === "card" ? (
          <CardComingSoonBlock firma={branding.firmaSlug} />
        ) : (
          <UnconfiguredHint firma={branding.firmaSlug} />
        )}

        {marked ? (
          <div className="rounded-lg border border-border bg-[var(--portal-brand-tint)] px-4 py-3 text-xs text-foreground">
            ✓ Danke! Wir prüfen den Zahlungseingang und melden uns sobald er bei
            uns angekommen ist.
            {markedPaidAt && (
              <p className="mt-1">
                Gemeldet am{" "}
                {new Intl.DateTimeFormat("de-DE", { dateStyle: "long" }).format(
                  new Date(markedPaidAt),
                )}
              </p>
            )}
          </div>
        ) : (
          <>
            <button
              type="button"
              onClick={markPaid}
              disabled={marking}
              className="h-10 w-full rounded-xl border border-border bg-background text-sm font-medium hover:bg-accent disabled:opacity-50"
            >
              {marking ? "Wird gesendet…" : "Ich habe bezahlt"}
            </button>
            {markError && (
              <p className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive">
                {kundenText(branding.firmaSlug, "Konnte nicht gesendet werden. Bitte versuchen Sie es erneut.", "Konnte nicht gesendet werden. Bitte versuche es erneut.")}
              </p>
            )}
          </>
        )}
      </div>
    </section>
  );
}

function BankTransferBlock({
  payment,
  branding,
}: {
  payment: PaymentInstructions;
  branding: FirmaBranding;
}) {
  const bank = payment.bank!;
  return (
    <div className="space-y-4">
      <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
        {payment.girocodePayload && (
          <GirocodeQr
            payload={payment.girocodePayload}
            primaryColor={branding.primaryColor}
            size={200}
          />
        )}
        <div className="min-w-0 flex-1 space-y-2 text-sm">
          <p className="text-xs text-muted-foreground">
            Banking-App öffnen und QR-Code scannen: IBAN, Betrag und
            Verwendungszweck sind vorausgefüllt.
          </p>
          <p className="text-xs text-muted-foreground">
            {kundenText(
              branding.firmaSlug,
              "Sie lesen das auf dem Handy? Machen Sie einen Screenshot und scannen Sie den Code in Ihrer Banking-App aus der Galerie. Oder kopieren Sie einfach die Felder unten.",
              "Liest du das auf dem Handy? Mach einen Screenshot und scanne den Code in deiner Banking-App aus der Galerie. Oder kopiere einfach die Felder unten.",
            )}
          </p>
          <CopyField label="Kontoinhaber" value={bank.holder} />
          <CopyField label="IBAN" value={formatIban(bank.iban)} copyValue={bank.iban.replace(/\s/g, "")} />
          {bank.bic && <CopyField label="BIC" value={bank.bic} />}
          <CopyField label="Betrag" value={new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" }).format(payment.amountCents / 100)} copyValue={(payment.amountCents / 100).toFixed(2).replace(".", ",")} />
        </div>
      </div>
    </div>
  );
}

function PayPalBlock({ url, branding }: { url: string; branding: FirmaBranding }) {
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        {kundenText(branding.firmaSlug, "Tippen Sie auf den Button, um die Zahlung in der PayPal-App zu öffnen.", "Tippe auf den Button, um die Zahlung in der PayPal-App zu öffnen.")}
        Betrag und Empfänger sind vorausgefüllt.
      </p>
      <a
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl text-sm font-medium text-white transition-opacity hover:opacity-90"
        style={{ background: `#${branding.primaryColor}` }}
      >
        <Wallet className="h-4 w-4" />
        Mit PayPal bezahlen
        <ExternalLink className="h-3.5 w-3.5 opacity-70" />
      </a>
    </div>
  );
}

function CashBlock({ firma }: { firma: string }) {
  return (
    <div className="rounded-md bg-muted/50 px-4 py-3 text-sm">
      <strong className="block">Zahlung bar bei Übergabe</strong>
      <p className="mt-1 text-xs text-muted-foreground">
        {kundenText(firma, "Bitte halten Sie den passenden Betrag bereit. Eine Quittung erhalten Sie direkt nach Abschluss des Auftrags.", "Bitte halte den passenden Betrag bereit. Eine Quittung erhältst du direkt nach Abschluss des Auftrags.")}
      </p>
    </div>
  );
}

function CardComingSoonBlock({ firma }: { firma: string }) {
  return (
    <div className="rounded-md border border-dashed border-border bg-muted/30 p-4 text-xs">
      <strong className="block">Kartenzahlung</strong>
      <p className="mt-1 text-muted-foreground">
        {kundenText(
          firma,
          "Wir nehmen Visa, Mastercard und Girocard vor Ort entgegen. Eine Online-Kartenzahlung bauen wir gerade. Bei Fragen melden Sie sich bitte kurz bei Ihrem Ansprechpartner.",
          "Wir nehmen Visa, Mastercard und Girocard vor Ort entgegen. Eine Online-Kartenzahlung bauen wir gerade. Bei Fragen melde dich bitte kurz bei deinem Ansprechpartner.",
        )}
      </p>
    </div>
  );
}

function UnconfiguredHint({ firma }: { firma: string }) {
  return (
    <div className="rounded-md border border-border bg-[var(--portal-brand-tint)] px-4 py-3 text-xs text-foreground">
      {kundenText(firma, "Für diesen Auftrag sind noch keine Zahldaten hinterlegt. Bitte melden Sie sich kurz beim Ansprechpartner.", "Für diesen Auftrag sind noch keine Zahldaten hinterlegt. Bitte melde dich kurz beim Ansprechpartner.")}
    </div>
  );
}

function CopyField({
  label,
  value,
  copyValue,
}: {
  label: string;
  value: string;
  copyValue?: string;
}) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(copyValue ?? value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1200);
    } catch {
      // ignore
    }
  }
  return (
    <div className="flex items-center justify-between gap-2 rounded-md border border-border/50 px-3 py-1.5 text-sm">
      <div className="min-w-0">
        <div className="text-[10px] uppercase tracking-wide text-muted-foreground">
          {label}
        </div>
        <div className="truncate font-mono text-xs">{value}</div>
      </div>
      <button
        type="button"
        onClick={copy}
        className="-my-2 -mr-2 flex min-h-11 min-w-11 shrink-0 items-center justify-center text-muted-foreground hover:text-foreground"
        aria-label={`${label} kopieren`}
      >
        {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
      </button>
      <span aria-live="polite" className="sr-only">
        {copied ? `${label} kopiert` : ""}
      </span>
    </div>
  );
}

function formatIban(iban: string): string {
  return iban.replace(/\s/g, "").replace(/(.{4})/g, "$1 ").trim();
}

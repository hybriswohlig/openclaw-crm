"use client";

import { AlertCircle, Check, CheckCheck, Mail } from "lucide-react";
import { hakenAus } from "@/lib/ausgang-status";
import { cn } from "@/lib/utils";

/**
 * Zustellmarke in der klassischen Inbox (Blase und Personen-Zeitleiste).
 * E-Mail: Mail-Symbol und „E-Mail gesendet“. `failed` bleibt das Fehlerzeichen.
 * WhatsApp und andere Kanäle behalten die bisherigen Haken.
 */
export function OutboundStatusMark({
  channel,
  status,
  variant = "bubble",
}: {
  channel: string;
  status: string;
  variant?: "bubble" | "timeline";
}) {
  const marke = hakenAus(status, channel);
  if (marke?.mail) {
    return (
      <span
        className={cn("inline-flex items-center gap-0.5", variant === "timeline" && "text-[9px] opacity-80")}
        title={marke.titel}
      >
        <Mail className="h-3 w-3 shrink-0" aria-hidden="true" />
        <span>{marke.text}</span>
      </span>
    );
  }
  if (status === "sent") return <Check className={cn("h-3 w-3", variant === "timeline" && "opacity-70")} />;
  if (status === "delivered") return <CheckCheck className={cn("h-3 w-3", variant === "timeline" && "opacity-70")} />;
  if (status === "read") {
    return (
      <CheckCheck
        className={cn("h-3 w-3", variant === "timeline" ? "text-sky-300 dark:text-sky-600" : "text-sky-300")}
      />
    );
  }
  if (status === "failed") {
    return (
      <AlertCircle
        className={cn("h-3 w-3", variant === "timeline" ? "text-red-300 dark:text-red-600" : "text-red-300")}
      />
    );
  }
  return null;
}

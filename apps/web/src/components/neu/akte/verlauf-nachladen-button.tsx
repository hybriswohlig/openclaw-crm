"use client";

import { useState } from "react";
import { toast } from "sonner";
import { verlaufNachladenText } from "@/lib/baileys-history-resync";

/**
 * Asks the CRM to pull older WhatsApp messages for this chat.
 * The server talks to the bridge. This button does not send a message.
 * Lives under the new UI so the Gespräch panel does not import the old inbox.
 */
export function VerlaufNachladenButton({
  conversationId,
  onDone,
  className,
}: {
  conversationId: string;
  onDone?: () => void;
  className?: string;
}) {
  const [busy, setBusy] = useState(false);

  async function run() {
    if (busy) return;
    setBusy(true);
    try {
      const res = await fetch(
        `/api/v1/inbox/conversations/${encodeURIComponent(conversationId)}/history-resync`,
        { method: "POST" },
      );
      const json = (await res.json().catch(() => ({}))) as {
        empty?: boolean;
        reason?: string | null;
        posted?: number;
        duplicates?: number;
        error?: { message?: string };
      };
      if (!res.ok) {
        toast.error(json.error?.message || "Verlauf konnte nicht nachgeladen werden.");
        return;
      }
      const text = verlaufNachladenText(json);
      if (json.empty || json.reason) toast.message(text);
      else toast.success(text);
      onDone?.();
    } catch {
      toast.error("Verlauf konnte nicht nachgeladen werden.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <button
      type="button"
      onClick={() => void run()}
      disabled={busy}
      className={className}
    >
      {busy ? "Verlauf wird geladen…" : "Verlauf nachladen"}
    </button>
  );
}

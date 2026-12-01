/**
 * Pull older WhatsApp messages for one in-house Baileys chat.
 *
 * Looks up the oldest stored message and asks the bridge to call
 * `fetchMessageHistory` with that anchor. The bridge ingests the result
 * through the history path (dedupe on conversation + externalMessageId,
 * no agent, no send). This route never calls a send helper.
 *
 * An empty reply from WhatsApp is 200 with `empty: true`, not an error.
 */
import { NextRequest, NextResponse } from "next/server";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { db } from "@/db";
import { channelAccounts, inboxContacts, inboxConversations, inboxMessages } from "@/db/schema/inbox";
import {
  forbidden,
  getAuthContext,
  isReadOnlyApiKey,
  notFound,
  unauthorized,
} from "@/lib/api-utils";
import { historySyncAnchor } from "@/lib/baileys-history-resync";
import { isHistorySyncExcludedAccount } from "@/services/baileys-history-sync";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

function bridgeMissing() {
  return NextResponse.json(
    {
      error: {
        code: "BAILEYS_BRIDGE_NOT_CONFIGURED",
        message: "WhatsApp ist für diese Nummer nicht verbunden.",
      },
    },
    { status: 503 },
  );
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  if (isReadOnlyApiKey(ctx)) return forbidden("A read-only key cannot reload history.");

  const { id } = await params;
  const [row] = await db
    .select({
      conversationId: inboxConversations.id,
      accountId: channelAccounts.id,
      provider: channelAccounts.baileysBridgeProvider,
      waPhoneNumberId: channelAccounts.waPhoneNumberId,
      channelType: channelAccounts.channelType,
      externalThreadId: inboxConversations.externalThreadId,
      phone: inboxContacts.phoneCanonical,
      phoneRaw: inboxContacts.phone,
    })
    .from(inboxConversations)
    .innerJoin(channelAccounts, eq(inboxConversations.channelAccountId, channelAccounts.id))
    .innerJoin(inboxContacts, eq(inboxConversations.contactId, inboxContacts.id))
    .where(and(eq(inboxConversations.id, id), eq(inboxConversations.workspaceId, ctx.workspaceId)))
    .limit(1);

  if (!row) return notFound("Conversation not found");
  if (isHistorySyncExcludedAccount(row.accountId)) {
    return NextResponse.json(
      { error: { code: "HISTORY_EXCLUDED", message: "Für dieses Konto wird kein Verlauf importiert." } },
      { status: 403 },
    );
  }
  const inhouse =
    row.channelType === "whatsapp" &&
    !row.waPhoneNumberId &&
    row.provider === "inhouse";
  if (!inhouse) {
    return NextResponse.json(
      {
        error: {
          code: "NOT_INHOUSE_WHATSAPP",
          message: "Verlauf nachladen gibt es nur für persönliches WhatsApp.",
        },
      },
      { status: 400 },
    );
  }

  const [oldest] = await db
    .select({
      externalMessageId: inboxMessages.externalMessageId,
      direction: inboxMessages.direction,
      sentAt: inboxMessages.sentAt,
    })
    .from(inboxMessages)
    .where(
      and(
        eq(inboxMessages.conversationId, row.conversationId),
        eq(inboxMessages.workspaceId, ctx.workspaceId),
        isNotNull(inboxMessages.externalMessageId),
        isNotNull(inboxMessages.sentAt),
      ),
    )
    .orderBy(asc(inboxMessages.sentAt))
    .limit(1);

  const anchor = historySyncAnchor({
    externalThreadId: row.externalThreadId,
    contactPhone: row.phone ?? row.phoneRaw,
    oldest:
      oldest?.externalMessageId && oldest.sentAt
        ? {
            externalMessageId: oldest.externalMessageId,
            direction: oldest.direction,
            sentAtMs: oldest.sentAt.getTime(),
          }
        : null,
  });
  if ("error" in anchor) {
    const message =
      anchor.error === "no_jid"
        ? "Für diesen Chat ist keine WhatsApp-Adresse gespeichert."
        : "In diesem Chat liegt noch keine WhatsApp-Nachricht, an der älterer Verlauf angehängt werden kann.";
    return NextResponse.json({ error: { code: "NO_ANCHOR", message } }, { status: 409 });
  }

  const url = process.env.BAILEYS_BRIDGE_URL;
  const secret = process.env.BAILEYS_BRIDGE_SECRET;
  if (!url || !secret) return bridgeMissing();

  let res: Response;
  try {
    res = await fetch(`${url.replace(/\/$/, "")}/accounts/${row.accountId}/history-sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Bridge-Secret": secret,
      },
      body: JSON.stringify({
        peerJid: anchor.peerJid,
        anchor: {
          remoteJid: anchor.remoteJid,
          id: anchor.anchorId,
          fromMe: anchor.anchorFromMe,
          timestampMs: anchor.anchorTimestampMs,
        },
      }),
    });
  } catch {
    return NextResponse.json(
      { error: { code: "BRIDGE_UNREACHABLE", message: "Die WhatsApp-Bridge ist nicht erreichbar." } },
      { status: 502 },
    );
  }

  const json = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    empty?: boolean;
    reason?: string | null;
    message?: string;
    error?: string;
    received?: number;
    inWindow?: number;
    posted?: number;
    duplicates?: number;
    mediaDownloaded?: number;
  };
  if (!res.ok || json.ok === false) {
    return NextResponse.json(
      {
        error: {
          code: "BRIDGE_REJECTED",
          message: json.message || "WhatsApp hat den Verlauf nicht geliefert.",
        },
      },
      { status: res.status === 409 ? 409 : 502 },
    );
  }
  return NextResponse.json({
    ok: true,
    empty: json.empty === true,
    reason: json.reason ?? null,
    received: json.received ?? 0,
    inWindow: json.inWindow ?? 0,
    posted: json.posted ?? 0,
    duplicates: json.duplicates ?? 0,
    mediaDownloaded: json.mediaDownloaded ?? 0,
  });
}

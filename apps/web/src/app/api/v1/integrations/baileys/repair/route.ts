/**
 * Re-pair one existing in-house Baileys account.
 *
 * Start reloads auth from the CRM. A dead session is flushed back by the
 * bridge's debounced persist, often after this route has deleted it, so
 * the next socket resumes and sits in `connecting` with no QR.
 *
 * Preferred path, this account id only: POST /accounts/:id/reset on the
 * bridge. That stops the socket without writing the old creds, drops the
 * in-memory and CRM auth, and starts a fresh socket that can emit a QR.
 *
 * A 404 on that path means the bridge process is older than the route
 * (the VPS has not been deployed yet). Fall back to stop, a wait long
 * enough for a late PUT, delete, and a second delete immediately before
 * start. No other account is selected, stopped, or cleared. Nothing is
 * sent on WhatsApp.
 */
import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { channelAccounts } from "@/db/schema/inbox";
import { and, eq, isNull } from "drizzle-orm";
import {
  getAuthContext,
  unauthorized,
  badRequest,
  notFound,
  requireChannelManager,
} from "@/lib/api-utils";
import { BAILEYS_REPAIR_FLUSH_WAIT_MS, baileysAuthStateKey } from "@/lib/baileys-repair";
import { deleteSetting } from "@/services/workspace-settings";

export const dynamic = "force-dynamic";

function bridgeHeaders(secret: string): HeadersInit {
  return { "X-Bridge-Secret": secret };
}

function bridgeRejected(message: string, status?: number) {
  return NextResponse.json(
    {
      error: {
        code: "BRIDGE_REJECTED",
        ...(status !== undefined ? { status } : {}),
        message,
      },
    },
    { status: 502 },
  );
}

function bridgeUnreachable(message: string) {
  return NextResponse.json(
    { error: { code: "BRIDGE_UNREACHABLE", message } },
    { status: 502 },
  );
}

export async function POST(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const deny = requireChannelManager(ctx);
  if (deny) return deny;

  let body: { accountId?: string } = {};
  try {
    body = (await req.json()) as { accountId?: string };
  } catch {
    return badRequest("invalid_json");
  }
  if (!body.accountId || typeof body.accountId !== "string") {
    return badRequest("accountId required");
  }

  const [account] = await db
    .select({
      id: channelAccounts.id,
      isActive: channelAccounts.isActive,
      baileysPairingStatus: channelAccounts.baileysPairingStatus,
    })
    .from(channelAccounts)
    .where(
      and(
        eq(channelAccounts.id, body.accountId),
        eq(channelAccounts.workspaceId, ctx.workspaceId),
        eq(channelAccounts.channelType, "whatsapp"),
        eq(channelAccounts.baileysBridgeProvider, "inhouse"),
        isNull(channelAccounts.waPhoneNumberId),
      ),
    )
    .limit(1);
  if (!account) return notFound("Baileys (in-house) account not found");

  if (account.isActive && account.baileysPairingStatus === "connected") {
    return NextResponse.json(
      {
        error: {
          code: "ALREADY_CONNECTED",
          message: "Dieses WhatsApp-Konto ist bereits verbunden.",
        },
      },
      { status: 409 },
    );
  }

  const url = process.env.BAILEYS_BRIDGE_URL;
  const secret = process.env.BAILEYS_BRIDGE_SECRET;
  if (!url || !secret) {
    return NextResponse.json(
      {
        error: {
          code: "BAILEYS_BRIDGE_NOT_CONFIGURED",
          message:
            "BAILEYS_BRIDGE_URL / BAILEYS_BRIDGE_SECRET not set on the CRM. Configure these env vars to enable the in-house bridge.",
        },
      },
      { status: 503 },
    );
  }

  const authKey = baileysAuthStateKey(account.id);
  const clearAuth = async (): Promise<NextResponse | null> => {
    try {
      await deleteSetting(ctx.workspaceId, authKey);
      return null;
    } catch (err) {
      console.error("[baileys-repair] failed to clear auth state", err);
      return NextResponse.json(
        {
          error: {
            code: "AUTH_CLEAR_FAILED",
            message: "Die alte WhatsApp-Sitzung konnte nicht gelöscht werden.",
          },
        },
        { status: 500 },
      );
    }
  };

  const markAwaitingQr = async () => {
    const now = new Date();
    await db
      .update(channelAccounts)
      .set({
        isActive: true,
        baileysPairingStatus: "awaiting_qr",
        baileysQrPayload: null,
        baileysQrUpdatedAt: null,
        baileysPairingCode: null,
        baileysLastDisconnectReason: null,
        baileysLastSeenAt: now,
        updatedAt: now,
      })
      .where(
        and(
          eq(channelAccounts.id, account.id),
          eq(channelAccounts.workspaceId, ctx.workspaceId),
        ),
      );
  };

  let reset: Response;
  try {
    reset = await fetch(`${url}/accounts/${account.id}/reset`, {
      method: "POST",
      headers: bridgeHeaders(secret),
    });
  } catch (err) {
    console.error("[baileys-repair] bridge reset failed", err);
    return bridgeUnreachable("Die WhatsApp-Bridge ist nicht erreichbar.");
  }
  if (reset.status === 401) {
    return bridgeRejected("Die WhatsApp-Bridge hat die Anmeldung abgelehnt.");
  }

  // 404 = this bridge build has no /reset yet. Anything else is the new
  // endpoint: it already cleared this account and started it.
  if (reset.status !== 404) {
    if (!reset.ok) {
      const json = (await reset.json().catch(() => ({}))) as { error?: string };
      return bridgeRejected(json.error ?? `bridge returned ${reset.status}`, reset.status);
    }
    // /reset only constructs the socket. The QR webhook arrives afterwards,
    // so dropping a stale QR here does not throw away a new one.
    await markAwaitingQr();
    return NextResponse.json({ ok: true, accountId: account.id });
  }

  let health: Response;
  try {
    health = await fetch(`${url}/accounts/${account.id}/health`, {
      headers: bridgeHeaders(secret),
    });
  } catch (err) {
    console.error("[baileys-repair] bridge health failed", err);
    return bridgeUnreachable("Die WhatsApp-Bridge ist nicht erreichbar.");
  }
  if (health.status === 401) {
    return bridgeRejected("Die WhatsApp-Bridge hat die Anmeldung abgelehnt.");
  }

  // 404 = this account has no socket. Any other status means a socket may
  // still flush dead creds, so stop it and wait out the debounce first.
  if (health.status !== 404) {
    const stop = await fetch(`${url}/accounts/${account.id}/stop`, {
      method: "POST",
      headers: bridgeHeaders(secret),
    });
    if (stop.status === 401) {
      return bridgeRejected("Die WhatsApp-Bridge hat die Anmeldung abgelehnt.");
    }
    await new Promise((resolve) => setTimeout(resolve, BAILEYS_REPAIR_FLUSH_WAIT_MS));
  }

  const cleared = await clearAuth();
  if (cleared) return cleared;
  await markAwaitingQr();
  // A PUT that was already on the wire can land after the first delete.
  // Remove the blob again with nothing in between this and /start.
  const clearedAgain = await clearAuth();
  if (clearedAgain) return clearedAgain;

  let start: Response;
  try {
    start = await fetch(`${url}/accounts/${account.id}/start`, {
      method: "POST",
      headers: bridgeHeaders(secret),
    });
  } catch (err) {
    console.error("[baileys-repair] bridge start failed", err);
    return bridgeUnreachable(
      "Die Sitzung wurde zurückgesetzt, aber die Bridge hat den Start nicht angenommen. Bitte erneut versuchen.",
    );
  }
  if (!start.ok) {
    const json = (await start.json().catch(() => ({}))) as { error?: string };
    return bridgeRejected(json.error ?? `bridge returned ${start.status}`, start.status);
  }

  return NextResponse.json({ ok: true, accountId: account.id });
}

import { NextRequest, NextResponse } from "next/server";
import { getAuthContext, isReadOnlyApiKey, unauthorized, success, badRequest } from "@/lib/api-utils";
import { createAgentDraft } from "@/services/agent/agent-drafts";
import {
  listWorkspaceAgentDrafts,
  loadConversationDraft,
  loadPendingReviewQueue,
  parseDraftListQuery,
  wantsWorkspaceList,
} from "@/services/agent/agent-draft-list";

/**
 * Draft reads.
 *
 * `?conversationId=` alone still returns `{ draft }` (or `{ draft: null }`)
 * for the inbox banner. `?scope=pending` alone still returns the review chip.
 * Every other call, including no query, lists drafts in the caller's
 * workspace. `view=list` keeps that list when conversationId is also set.
 */
export async function GET(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const params = req.nextUrl.searchParams;
  if (!wantsWorkspaceList(params)) {
    const conversationId = params.get("conversationId")?.trim() ?? "";
    if (!conversationId && params.get("scope") === "pending") {
      return success(
        await loadPendingReviewQueue(ctx.workspaceId, { readOnly: isReadOnlyApiKey(ctx) })
      );
    }
    if (conversationId) {
      return success({ draft: await loadConversationDraft(ctx.workspaceId, conversationId) });
    }
  }
  const parsed = parseDraftListQuery(params);
  if (!parsed.ok) return badRequest(parsed.error);
  return success(await listWorkspaceAgentDrafts(ctx.workspaceId, parsed.filters));
}

/**
 * Create a pending draft from an external agent runner (Grok Bot / VPS
 * grok-inbox-agent). Draft-only: this endpoint can never send — the existing
 * PATCH /:id approve_and_send flow re-gates and re-filters the final text
 * inside the send transaction. One live pending draft per (deal, class);
 * pass the same idempotencyKey on retries.
 */
export async function POST(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") return badRequest("Invalid JSON body");

  const opt = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);
  const result = await createAgentDraft({
    workspaceId: ctx.workspaceId,
    conversationId: opt(body.conversationId),
    dealRecordId: opt(body.dealRecordId),
    messageClass: typeof body.messageClass === "string" ? body.messageClass : "",
    draftText: typeof body.draftText === "string" ? body.draftText : "",
    reasoning: opt(body.reasoning),
    mode: opt(body.mode),
    source: opt(body.source),
    modelTag: opt(body.modelTag),
    idempotencyKey: opt(body.idempotencyKey),
    expiresInHours:
      typeof body.expiresInHours === "number" && Number.isFinite(body.expiresInHours)
        ? body.expiresInHours
        : undefined,
  });

  if (!result.ok) {
    return NextResponse.json(
      {
        error: { code: result.error, message: result.message },
        ...(result.existingDraftId ? { existingDraftId: result.existingDraftId } : {}),
      },
      { status: result.status }
    );
  }
  return success({ draft: result.draft, created: result.created }, result.created ? 201 : 200);
}

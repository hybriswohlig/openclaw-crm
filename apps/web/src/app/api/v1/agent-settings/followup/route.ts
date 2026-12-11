import { NextRequest } from "next/server";
import {
  badRequest,
  getAuthContext,
  requireAdmin,
  success,
  unauthorized,
} from "@/lib/api-utils";
import { setSalesFollowupEnabled } from "@/services/agent/agent-config";

/**
 * Narrow write for the daily KI follow-up switch. The body may contain only
 * `followupEnabled`. dryRun, enabled, channels, firstContact and every other
 * field are rejected, and nothing is written. Does not send.
 */
export async function PATCH(req: NextRequest) {
  const ctx = await getAuthContext(req);
  if (!ctx) return unauthorized(req);
  const gate = requireAdmin(ctx);
  if (gate) return gate;

  const body = (await req.json().catch(() => null)) as unknown;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return badRequest("Invalid JSON body");
  }
  const record = body as Record<string, unknown>;
  const extra = Object.keys(record).filter((key) => key !== "followupEnabled");
  if (extra.length > 0) {
    return badRequest("Only followupEnabled can be changed");
  }
  if (typeof record.followupEnabled !== "boolean") {
    return badRequest("followupEnabled must be boolean");
  }

  const result = await setSalesFollowupEnabled({
    workspaceId: ctx.workspaceId,
    enabled: record.followupEnabled,
    actorUserId: ctx.userId,
    authMethod: ctx.authMethod ?? null,
    apiKeyId: ctx.apiKeyId ?? null,
  });
  return success(result);
}

/**
 * Reads of the agent approval queue.
 *
 * Two older shapes stay intact:
 *  - GET ?conversationId=… returns the latest live draft for that thread
 *    (`{ draft }` or `{ draft: null }`). The inbox banner depends on it.
 *  - GET ?scope=pending returns the short review queue the inbox chip uses.
 *
 * Anything else, including a call with no query at all, is the workspace-wide
 * list. `view=list` forces that list even when conversationId is also set, so
 * the id is a filter and not the single-draft lookup. The list never writes
 * and never sends.
 */

import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { agentDrafts } from "@/db/schema/agent";
import { channelAccounts, inboxConversations } from "@/db/schema/inbox";
import { attributes, objects } from "@/db/schema/objects";
import { recordValues, records } from "@/db/schema/records";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[a-z][a-z0-9_]{0,40}$/;
const SOURCE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const LIMIT_RE = /^[1-9][0-9]*$/;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const SOURCE_PREFIX = "grok-agent:";

const LIST_FILTER_KEYS = [
  "status",
  "source",
  "messageClass",
  "dealRecordId",
  "operatingCompanyRecordId",
  "createdAfter",
  "limit",
  "cursor",
] as const;

export interface DraftCursor {
  createdAt: Date;
  id: string;
}

export interface DraftListFilters {
  /** `pending` (live only), `all`, or one status slug. */
  status: string;
  source?: string;
  messageClass?: string;
  dealRecordId?: string;
  conversationId?: string;
  operatingCompanyRecordId?: string;
  createdAfter?: Date;
  limit: number;
  cursor?: DraftCursor;
}

export type DraftListQuery =
  | { ok: true; filters: DraftListFilters }
  | { ok: false; error: string };

export interface DraftListItem {
  id: string;
  status: string;
  source: string | null;
  messageClass: string;
  sequenceId: string | null;
  sequenceStep: number | null;
  dealRecordId: string;
  dealName: string | null;
  conversationId: string | null;
  channelType: string | null;
  operatingCompanyRecordId: string | null;
  operatingCompanyName: string | null;
  draftText: string;
  reasoning: string | null;
  createdAt: string;
  meta: { nachfass: { regel: string | null } };
}

export function wantsWorkspaceList(params: URLSearchParams): boolean {
  if (params.get("view") === "list") return true;
  for (const key of LIST_FILTER_KEYS) {
    const value = params.get(key);
    if (value && value.trim()) return true;
  }
  if (params.get("conversationId")?.trim()) return false;
  if (params.get("scope") === "pending") return false;
  return true;
}

function uuidParam(raw: string | null, label: string): { ok: true; id?: string } | { ok: false; error: string } {
  const value = raw?.trim() ?? "";
  if (!value) return { ok: true };
  if (!UUID_RE.test(value)) return { ok: false, error: `${label} must be a uuid` };
  return { ok: true, id: value.toLowerCase() };
}

export function encodeDraftCursor(createdAt: Date, id: string): string {
  return Buffer.from(`${createdAt.toISOString()}\n${id}`, "utf8").toString("base64url");
}

export function decodeDraftCursor(raw: string): { ok: true; cursor: DraftCursor } | { ok: false; error: string } {
  let text: string;
  try {
    text = Buffer.from(raw, "base64url").toString("utf8");
  } catch {
    return { ok: false, error: "cursor is invalid" };
  }
  const split = text.indexOf("\n");
  if (split <= 0) return { ok: false, error: "cursor is invalid" };
  const iso = text.slice(0, split);
  const id = text.slice(split + 1);
  if (!UUID_RE.test(id)) return { ok: false, error: "cursor is invalid" };
  const createdAt = new Date(iso);
  if (Number.isNaN(createdAt.getTime()) || createdAt.toISOString() !== iso) {
    return { ok: false, error: "cursor is invalid" };
  }
  return { ok: true, cursor: { createdAt, id: id.toLowerCase() } };
}

export function parseDraftListQuery(params: URLSearchParams): DraftListQuery {
  const statusRaw = params.get("status")?.trim().toLowerCase() ?? "";
  let status = "pending";
  if (statusRaw) {
    if (statusRaw !== "all" && !SLUG_RE.test(statusRaw)) {
      return { ok: false, error: "status must be a slug or all" };
    }
    status = statusRaw;
  }

  const sourceRaw = params.get("source")?.trim().toLowerCase() ?? "";
  if (sourceRaw && !SOURCE_RE.test(sourceRaw)) {
    return { ok: false, error: "source must be a short lowercase slug" };
  }

  const classRaw = params.get("messageClass")?.trim().toLowerCase() ?? "";
  if (classRaw && !SLUG_RE.test(classRaw)) {
    return { ok: false, error: "messageClass must be a slug" };
  }

  const deal = uuidParam(params.get("dealRecordId"), "dealRecordId");
  if (!deal.ok) return deal;
  const conversation = uuidParam(params.get("conversationId"), "conversationId");
  if (!conversation.ok) return conversation;
  const company = uuidParam(params.get("operatingCompanyRecordId"), "operatingCompanyRecordId");
  if (!company.ok) return company;

  let createdAfter: Date | undefined;
  const createdRaw = params.get("createdAfter")?.trim() ?? "";
  if (createdRaw) {
    const parsed = new Date(createdRaw);
    if (Number.isNaN(parsed.getTime())) {
      return { ok: false, error: "createdAfter must be an ISO-8601 timestamp" };
    }
    createdAfter = parsed;
  }

  let limit = DEFAULT_LIMIT;
  const limitRaw = params.get("limit")?.trim() ?? "";
  if (limitRaw) {
    if (!LIMIT_RE.test(limitRaw)) {
      return { ok: false, error: "limit must be an integer from 1 to 200" };
    }
    limit = Number.parseInt(limitRaw, 10);
    if (limit > MAX_LIMIT) {
      return { ok: false, error: "limit must be an integer from 1 to 200" };
    }
  }

  let cursor: DraftCursor | undefined;
  const cursorRaw = params.get("cursor")?.trim() ?? "";
  if (cursorRaw) {
    const decoded = decodeDraftCursor(cursorRaw);
    if (!decoded.ok) return decoded;
    cursor = decoded.cursor;
  }

  return {
    ok: true,
    filters: {
      status,
      ...(sourceRaw ? { source: sourceRaw } : {}),
      ...(classRaw ? { messageClass: classRaw } : {}),
      ...(deal.id ? { dealRecordId: deal.id } : {}),
      ...(conversation.id ? { conversationId: conversation.id } : {}),
      ...(company.id ? { operatingCompanyRecordId: company.id } : {}),
      ...(createdAfter ? { createdAfter } : {}),
      limit,
      ...(cursor ? { cursor } : {}),
    },
  };
}

function textOrNull(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

export function toDraftListItem(row: {
  id: string;
  status: string;
  messageClass: string;
  sequenceId: string | null;
  sequenceStep: number | null;
  dealRecordId: string;
  dealName: string | null;
  conversationId: string | null;
  channelType: string | null;
  operatingCompanyRecordId: string | null;
  operatingCompanyName: string | null;
  draftText: string;
  filterVerdicts: unknown;
  promptVersion: string | null;
  createdAt: Date;
}): DraftListItem {
  const verdicts =
    row.filterVerdicts && typeof row.filterVerdicts === "object"
      ? (row.filterVerdicts as { reasoning?: unknown; nachfass?: unknown })
      : null;
  const nachfass =
    verdicts?.nachfass && typeof verdicts.nachfass === "object"
      ? (verdicts.nachfass as { regel?: unknown })
      : null;
  const prompt = row.promptVersion ?? "";
  const source = prompt.startsWith(SOURCE_PREFIX) ? prompt.slice(SOURCE_PREFIX.length) : "";
  return {
    id: row.id,
    status: row.status,
    source: SOURCE_RE.test(source) ? source : null,
    messageClass: row.messageClass,
    sequenceId: row.sequenceId,
    sequenceStep: row.sequenceStep,
    dealRecordId: row.dealRecordId,
    dealName: row.dealName,
    conversationId: row.conversationId,
    channelType: row.channelType,
    operatingCompanyRecordId: row.operatingCompanyRecordId,
    operatingCompanyName: row.operatingCompanyName,
    draftText: row.draftText,
    reasoning: textOrNull(verdicts?.reasoning),
    createdAt: row.createdAt.toISOString(),
    meta: { nachfass: { regel: textOrNull(nachfass?.regel) } },
  };
}

export async function listWorkspaceAgentDrafts(
  workspaceId: string,
  filters: DraftListFilters
): Promise<{ drafts: DraftListItem[]; nextCursor: string | null }> {
  // workspaceId is the caller's workspace from auth. It is never taken from
  // the query string. Deal names and company names are resolved only through
  // objects that belong to the same workspace.
  const rows = await db
    .select({
      id: agentDrafts.id,
      status: agentDrafts.status,
      messageClass: agentDrafts.messageClass,
      sequenceId: agentDrafts.sequenceId,
      sequenceStep: agentDrafts.sequenceStep,
      dealRecordId: agentDrafts.dealRecordId,
      conversationId: agentDrafts.conversationId,
      draftText: agentDrafts.draftText,
      filterVerdicts: agentDrafts.filterVerdicts,
      promptVersion: agentDrafts.promptVersion,
      createdAt: agentDrafts.createdAt,
      channelType: channelAccounts.channelType,
    })
    .from(agentDrafts)
    .leftJoin(
      inboxConversations,
      and(
        eq(inboxConversations.id, agentDrafts.conversationId),
        eq(inboxConversations.workspaceId, workspaceId)
      )
    )
    .leftJoin(
      channelAccounts,
      and(
        eq(channelAccounts.workspaceId, workspaceId),
        or(
          eq(channelAccounts.id, agentDrafts.channelAccountId),
          and(
            isNull(agentDrafts.channelAccountId),
            eq(channelAccounts.id, inboxConversations.channelAccountId)
          )
        )
      )
    )
    .where(
      and(
        eq(agentDrafts.workspaceId, workspaceId),
        filters.status === "pending" ? eq(agentDrafts.status, "pending") : undefined,
        filters.status === "pending"
          ? or(isNull(agentDrafts.expiresAt), gt(agentDrafts.expiresAt, new Date()))
          : undefined,
        filters.status !== "pending" && filters.status !== "all"
          ? eq(agentDrafts.status, filters.status)
          : undefined,
        filters.source
          ? eq(agentDrafts.promptVersion, `${SOURCE_PREFIX}${filters.source}`)
          : undefined,
        filters.messageClass ? eq(agentDrafts.messageClass, filters.messageClass) : undefined,
        filters.dealRecordId ? eq(agentDrafts.dealRecordId, filters.dealRecordId) : undefined,
        filters.conversationId
          ? eq(agentDrafts.conversationId, filters.conversationId)
          : undefined,
        filters.createdAfter ? gt(agentDrafts.createdAt, filters.createdAfter) : undefined,
        filters.cursor
          ? or(
              lt(agentDrafts.createdAt, filters.cursor.createdAt),
              and(
                eq(agentDrafts.createdAt, filters.cursor.createdAt),
                lt(agentDrafts.id, filters.cursor.id)
              )
            )
          : undefined,
        filters.operatingCompanyRecordId
          ? sql`exists (
              select 1
              from record_values rv
              inner join attributes a on a.id = rv.attribute_id and a.slug = 'operating_company'
              inner join objects deal_obj on deal_obj.id = a.object_id and deal_obj.workspace_id = ${workspaceId}
              inner join records oc on oc.id = rv.referenced_record_id and oc.deleted_at is null
              inner join objects oc_obj on oc_obj.id = oc.object_id and oc_obj.workspace_id = ${workspaceId}
              where rv.record_id = ${agentDrafts.dealRecordId}
                and rv.referenced_record_id = ${filters.operatingCompanyRecordId}
            )`
          : undefined
      )
    )
    .orderBy(desc(agentDrafts.createdAt), desc(agentDrafts.id))
    .limit(filters.limit + 1);

  const page = rows.slice(0, filters.limit);
  const dealIds = [...new Set(page.map((row) => row.dealRecordId))];
  const names = new Map<string, string | null>();
  const companies = new Map<string, string | null>();
  if (dealIds.length > 0) {
    const values = await db
      .select({
        recordId: recordValues.recordId,
        slug: attributes.slug,
        text: recordValues.textValue,
        ref: recordValues.referencedRecordId,
      })
      .from(recordValues)
      .innerJoin(attributes, eq(attributes.id, recordValues.attributeId))
      .innerJoin(
        objects,
        and(eq(objects.id, attributes.objectId), eq(objects.workspaceId, workspaceId))
      )
      .innerJoin(records, and(eq(records.id, recordValues.recordId), isNull(records.deletedAt)))
      .where(
        and(
          inArray(recordValues.recordId, dealIds),
          inArray(attributes.slug, ["name", "operating_company"])
        )
      )
      .orderBy(asc(recordValues.sortOrder));
    for (const value of values) {
      if (value.slug === "name") {
        const name = textOrNull(value.text);
        if (!names.has(value.recordId) || (names.get(value.recordId) == null && name)) {
          names.set(value.recordId, name);
        }
      }
      if (value.slug === "operating_company" && value.ref && !companies.has(value.recordId)) {
        companies.set(value.recordId, value.ref);
      }
    }
  }

  const companyIds = [...new Set([...companies.values()].filter((id): id is string => Boolean(id)))];
  const companyNames = new Map<string, string | null>();
  if (companyIds.length > 0) {
    const companyRows = await db
      .select({
        id: records.id,
        name: recordValues.textValue,
      })
      .from(records)
      .innerJoin(
        objects,
        and(eq(objects.id, records.objectId), eq(objects.workspaceId, workspaceId))
      )
      .leftJoin(
        attributes,
        and(eq(attributes.objectId, objects.id), eq(attributes.slug, "name"))
      )
      .leftJoin(
        recordValues,
        and(eq(recordValues.recordId, records.id), eq(recordValues.attributeId, attributes.id))
      )
      .where(and(inArray(records.id, companyIds), isNull(records.deletedAt)))
      .orderBy(asc(recordValues.sortOrder));
    for (const company of companyRows) {
      const name = textOrNull(company.name);
      if (!companyNames.has(company.id) || (companyNames.get(company.id) == null && name)) {
        companyNames.set(company.id, name);
      }
    }
  }

  const drafts = page.map((row) => {
    const companyId = companies.get(row.dealRecordId) ?? null;
    const companyKnown = companyId != null && companyNames.has(companyId);
    return toDraftListItem({
      ...row,
      channelType: row.channelType ?? null,
      dealName: names.get(row.dealRecordId) ?? null,
      operatingCompanyRecordId: companyKnown ? companyId : null,
      operatingCompanyName: companyKnown ? (companyNames.get(companyId) ?? null) : null,
    });
  });
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > filters.limit && last ? encodeDraftCursor(last.createdAt, last.id) : null;
  return { drafts, nextCursor };
}

/** Latest pending (unexpired) or send_uncertain draft for one conversation. */
export async function loadConversationDraft(
  workspaceId: string,
  conversationId: string
): Promise<{
  id: string;
  messageClass: string;
  text: string;
  priceFlag: boolean;
  uncertain: boolean;
  createdAt: string;
} | null> {
  const [row] = await db
    .select({
      id: agentDrafts.id,
      messageClass: agentDrafts.messageClass,
      status: agentDrafts.status,
      draftText: agentDrafts.draftText,
      finalText: agentDrafts.finalText,
      filterVerdicts: agentDrafts.filterVerdicts,
      createdAt: agentDrafts.createdAt,
    })
    .from(agentDrafts)
    .where(
      and(
        eq(agentDrafts.workspaceId, workspaceId),
        eq(agentDrafts.conversationId, conversationId),
        or(
          and(
            eq(agentDrafts.status, "pending"),
            or(isNull(agentDrafts.expiresAt), gt(agentDrafts.expiresAt, new Date()))
          ),
          eq(agentDrafts.status, "send_uncertain")
        )
      )
    )
    .orderBy(desc(agentDrafts.createdAt))
    .limit(1);
  if (!row) return null;
  const verdicts = (row.filterVerdicts ?? null) as { priceOrCommitmentLeak?: boolean } | null;
  return {
    id: row.id,
    messageClass: row.messageClass,
    text: row.finalText?.trim() || row.draftText,
    priceFlag: verdicts?.priceOrCommitmentLeak === true,
    uncertain: row.status === "send_uncertain",
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Inbox review chip. Same rows as before: pending drafts that have a
 * conversation, plus stranded approved / send_uncertain rows. A read-only
 * key does not run the expiry sweep.
 */
export async function loadPendingReviewQueue(
  workspaceId: string,
  opts: { readOnly: boolean }
): Promise<{
  drafts: Array<{
    id: string;
    conversationId: string | null;
    dealRecordId: string;
    messageClass: string;
    status: string;
    needsReview: boolean;
    createdAt: string;
    preview: string;
  }>;
}> {
  if (!opts.readOnly) {
    try {
      await db
        .update(agentDrafts)
        .set({ status: "expired", updatedAt: new Date() })
        .where(
          and(
            eq(agentDrafts.workspaceId, workspaceId),
            eq(agentDrafts.status, "pending"),
            lt(agentDrafts.expiresAt, new Date())
          )
        );
    } catch (err) {
      console.error("[agent-drafts] expiry sweep failed (non-blocking):", err);
    }
  }
  const rows = await db
    .select({
      id: agentDrafts.id,
      conversationId: agentDrafts.conversationId,
      dealRecordId: agentDrafts.dealRecordId,
      messageClass: agentDrafts.messageClass,
      status: agentDrafts.status,
      draftText: agentDrafts.draftText,
      finalText: agentDrafts.finalText,
      createdAt: agentDrafts.createdAt,
      updatedAt: agentDrafts.updatedAt,
    })
    .from(agentDrafts)
    .where(
      and(
        eq(agentDrafts.workspaceId, workspaceId),
        isNotNull(agentDrafts.conversationId),
        or(
          eq(agentDrafts.status, "pending"),
          and(
            inArray(agentDrafts.status, ["approved", "send_uncertain"]),
            lt(agentDrafts.updatedAt, sql`now() - interval '2 minutes'`)
          )
        )
      )
    )
    .orderBy(desc(agentDrafts.createdAt))
    .limit(50);
  return {
    drafts: rows.map((row) => ({
      id: row.id,
      conversationId: row.conversationId,
      dealRecordId: row.dealRecordId,
      messageClass: row.messageClass,
      status: row.status,
      needsReview: row.status !== "pending",
      createdAt: row.createdAt.toISOString(),
      preview: (row.finalText?.trim() || row.draftText).slice(0, 120),
    })),
  };
}

import type { CrmClient } from "./client";
import { CrmApiError, formatToolError, formatToolResult } from "./client";
import { readOnlyMcpToolError } from "./read-only-tools";
import {
  base64ByteLength,
  isRenderableImage,
  MAX_MCP_INLINE_BYTES_LIMIT,
  normaliseBase64,
  normaliseImageMime,
  resolveMaxBytes,
  type AttachmentPayload,
} from "@/lib/attachment-content";
import {
  inlineWhatsAppDocumentTooLargeMessage,
  MAX_INLINE_WHATSAPP_DOCUMENT_BYTES,
} from "@/services/whatsapp-document";
import {
  jsonUploadDecodedBytes,
  oversizedJsonDealDocumentError,
} from "@/lib/deal-document-upload";
import { oversizedJsonDealPhotoError } from "@/lib/deal-photo-upload";
import {
  KOTTKE_CRM_RENDERER_MESSAGE,
  isKottkeFirma,
} from "@/lib/kottke-crm-renderer";
import { dealBlocksInRepoCrmRenderer } from "@/lib/kottke-crm-renderer-deal";
import { MCP_WERKZEUG_HEADER, QUOTATION_GESPERRT } from "@/lib/dunkel-abschaltung";

type Args = Record<string, unknown>;

function str(v: unknown): string {
  return String(v ?? "");
}

/** Forward a caller-supplied due date. Absent stays absent so the server uses the upload day. */
function dueDateBody(value: unknown): { dueDate: string } | Record<string, never> {
  if (typeof value !== "string" || !value.trim()) return {};
  return { dueDate: value.trim() };
}

/**
 * The Baileys bridge routes hand out and replace the WhatsApp device session.
 * Agents reading customer messages must never reach them through crm_api,
 * however the path is spelled (dot segments, double slashes, %-escapes).
 */
function isBridgeOnlyPath(path: string): boolean {
  let normalized: string;
  try {
    normalized = decodeURIComponent(new URL(path, "http://x.invalid").pathname);
  } catch {
    return true;
  }
  return normalized
    .toLowerCase()
    .replace(/\/{2,}/g, "/")
    .startsWith("/api/v1/inbox/whatsapp/baileys-");
}

function num(v: unknown): number | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

function bool(v: unknown): boolean | undefined {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v === "boolean") return v;
  if (v === "true") return true;
  if (v === "false") return false;
  return undefined;
}

/**
 * Coerce a request body that may have arrived as a JSON string.
 *
 * Body-ish params are typed `z.unknown()`, which serializes to an empty JSON
 * Schema, so MCP clients have nothing to validate against and commonly send
 * the value as a JSON string. Forwarding that verbatim makes the route's
 * `req.json()` yield a string, and every field read off it comes back
 * undefined ("skill is required" on an otherwise well-formed call).
 */
function asBody(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const trimmed = v.trim();
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return v;
  try {
    return JSON.parse(trimmed);
  } catch {
    return v;
  }
}

const DATA_URL_PREFIX = /^data:[^,]*,/i;

/** Stop a multi-megabyte inline PDF before it is posted to a Vercel function. */
function rejectOversizedInlineDocuments(attachments: unknown): void {
  if (!Array.isArray(attachments)) return;
  for (const item of attachments) {
    if (!item || typeof item !== "object") continue;
    const data = (item as { dataBase64?: unknown }).dataBase64;
    if (typeof data !== "string" || !data.trim()) continue;
    const decoded = base64ByteLength(normaliseBase64(data.trim().replace(DATA_URL_PREFIX, "")));
    if (decoded > MAX_INLINE_WHATSAPP_DOCUMENT_BYTES) {
      throw new Error(inlineWhatsAppDocumentTooLargeMessage());
    }
  }
}

function asQuery(
  obj: unknown
): Record<string, string | number | boolean | undefined> | undefined {
  if (!obj || typeof obj !== "object") return undefined;
  const out: Record<string, string | number | boolean | undefined> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out[k] = v;
    } else {
      out[k] = String(v);
    }
  }
  return out;
}

/**
 * Kottke has no in-repo KV/AB/RE renderer. An explicit firma slug rejects
 * before the deal lookup. Otherwise the deal's operating company decides.
 */
async function refuseKottkeInRepoRenderer(
  client: CrmClient,
  recordId: string,
  ...firmas: unknown[]
): Promise<void> {
  if (firmas.some(isKottkeFirma)) {
    throw new Error(KOTTKE_CRM_RENDERER_MESSAGE);
  }
  if (await dealBlocksInRepoCrmRenderer(client.context.workspaceId, recordId)) {
    throw new Error(KOTTKE_CRM_RENDERER_MESSAGE);
  }
}

/** Fertige Fehlerantwort eines Werkzeugs: wird so ausgegeben, wie sie ist, mit isError. */
class ToolAntwortFehler extends Error {
  constructor(readonly antwort: Record<string, unknown>) {
    super(String(antwort.message ?? antwort.error ?? "Tool error"));
    this.name = "ToolAntwortFehler";
  }
}

export type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

export async function handleTool(
  client: CrmClient,
  name: string,
  args: Args
): Promise<{ content: ToolContent[]; isError?: boolean }> {
  if (client.context.readOnly) {
    const message = readOnlyMcpToolError(name, args);
    if (message) {
      return { content: [{ type: "text", text: message }], isError: true };
    }
  }
  try {
    const data = await dispatch(client, name, args);
    if (name === "crm_get_attachment") {
      return { content: attachmentContent(data as AttachmentPayload, args) };
    }
    return { content: [{ type: "text", text: formatToolResult(data) }] };
  } catch (err) {
    if (err instanceof ToolAntwortFehler) {
      return { content: [{ type: "text", text: formatToolResult(err.antwort) }], isError: true };
    }
    return {
      content: [{ type: "text", text: formatToolError(err) }],
      isError: true,
    };
  }
}

/**
 * Turn one attachment into content an agent can actually use.
 *
 * A base64 blob inside a text block is unreadable to a vision model — it sees
 * 300 KB of characters, not a kitchen. MCP's image content block is the only
 * form that reaches the model as pixels, so that is the default; the metadata
 * rides alongside as text. `format` lets a client that cannot render image
 * blocks ask for the raw base64 instead, and the text block always says so,
 * because a silent "no image" is what sent agents back to crm_api last time.
 */
function attachmentContent(payload: AttachmentPayload, args: Args): ToolContent[] {
  if (payload.pages && payload.pages.length > 0) return pdfSeitenInhalt(payload, args);
  const format = str(args.format || "image").toLowerCase();
  const maxBytes = resolveMaxBytes(num(args.maxBytes));
  const byteLength = base64ByteLength(payload.contentBase64);
  const renderable = isRenderableImage(payload.mimeType);
  const withinBudget = byteLength <= maxBytes;

  // One budget, one meaning: the most bytes this tool result may carry, in
  // either form. Gating only the image block would have let a 9 MB inbox video
  // through as base64 and blown up the JSON-RPC response — the largest
  // attachment in production is exactly that.
  const wantImage =
    format !== "base64" && renderable && withinBudget && byteLength > 0;
  const wantBase64 =
    withinBudget && (format === "base64" || format === "both" || !wantImage);

  const meta: Record<string, unknown> = {
    id: payload.id,
    fileName: payload.fileName,
    mimeType: payload.mimeType,
    fileSize: payload.fileSize,
    byteLength,
    isImage: renderable,
    conversationId: payload.conversationId,
    messageId: payload.messageId,
    dealRecordId: payload.dealRecordId,
    createdAt: payload.createdAt,
  };
  if (payload.transcript) meta.transcript = payload.transcript;

  if (wantImage && !wantBase64) {
    meta.contentDelivery = "image_block";
    meta.hint =
      "The pixels are in the image content block of this result. If your " +
      "client did not render it, call crm_get_attachment again with " +
      "format: 'base64' and decode contentBase64 yourself.";
  } else if (wantImage && wantBase64) {
    meta.contentDelivery = "image_block+base64";
    meta.contentBase64 = payload.contentBase64;
    meta.hint =
      "The pixels are in the image content block of this result; the same " +
      "bytes are also in contentBase64 here. Nothing further to fetch.";
  } else if (wantBase64) {
    meta.contentDelivery = "base64";
    meta.contentBase64 = payload.contentBase64;
    if (!renderable) {
      meta.hint =
        `${payload.mimeType} is not a renderable image type, so no image block ` +
        "was attached. Decode contentBase64 to get the original file.";
    } else if (byteLength === 0) {
      meta.hint =
        "This attachment is stored with empty content — there are no bytes to " +
        "show. Treat it as missing rather than as an empty photo.";
    }
  }
  if (!withinBudget) {
    // Say so instead of silently truncating, and name both ways out. The bytes
    // stay reachable: GET /api/v1/inbox/attachments/{id} has no size ceiling.
    meta.contentDelivery = "omitted_too_large";
    // Only offer "raise maxBytes" when raising it could actually work — past
    // the hard ceiling that advice would send the caller in a circle.
    const raisable = byteLength <= MAX_MCP_INLINE_BYTES_LIMIT;
    meta.hint =
      `${byteLength} bytes exceeds the ${maxBytes}-byte budget for one tool ` +
      "result, so no bytes were inlined. " +
      (raisable
        ? `Re-call with maxBytes above ${byteLength} (hard ceiling ` +
          `${MAX_MCP_INLINE_BYTES_LIMIT}), or fetch `
        : `This is past the ${MAX_MCP_INLINE_BYTES_LIMIT}-byte hard ceiling, so ` +
          "no maxBytes will inline it — fetch ") +
      `GET /api/v1/inbox/attachments/${payload.id} directly, which is uncapped.`;
  }

  const content: ToolContent[] = [{ type: "text", text: formatToolResult(meta) }];
  if (wantImage) {
    content.push({
      type: "image",
      data: payload.contentBase64,
      mimeType: normaliseImageMime(payload.mimeType),
    });
  }
  return content;
}

/**
 * PDF-Seiten als JPEG-Blöcke. Das Roh-PDF wird nie ein Bildblock: ein
 * `application/pdf` darin lässt den ganzen Tool-Aufruf beim Client scheitern.
 */
function pdfSeitenInhalt(payload: AttachmentPayload, args: Args): ToolContent[] {
  const format = str(args.format || "image").toLowerCase();
  const maxBytes = resolveMaxBytes(num(args.maxBytes));
  const wantImage = format !== "base64";
  const wantBase64 = format === "base64" || format === "both";
  const pages = payload.pages ?? [];
  let used = 0;
  const kept = [];
  for (const page of pages) {
    if (!isRenderableImage(page.mimeType)) continue;
    const n = base64ByteLength(page.contentBase64);
    if (n <= 0 || used + n > maxBytes) continue;
    used += n;
    kept.push(page);
  }
  const meta: Record<string, unknown> = {
    id: payload.id,
    fileName: payload.fileName,
    mimeType: payload.mimeType,
    fileSize: payload.fileSize,
    isImage: false,
    pageCount: pages.length,
    pages: kept.map((p) => ({
      page: p.page,
      fileName: p.fileName,
      mimeType: normaliseImageMime(p.mimeType),
      fileSize: p.fileSize,
      ...(wantBase64 ? { contentBase64: p.contentBase64 } : {}),
    })),
    conversationId: payload.conversationId,
    messageId: payload.messageId,
    dealRecordId: payload.dealRecordId,
    createdAt: payload.createdAt,
  };
  if (payload.rawOmitted) meta.rawOmitted = payload.rawOmitted;
  const dropped = pages.length - kept.length + (payload.pagesOmitted ?? 0);
  if (dropped > 0) meta.pagesOmitted = dropped;
  if (kept.length === 0) {
    meta.contentDelivery = "omitted_too_large";
    meta.hint =
      `No rendered PDF page fit the ${maxBytes}-byte budget. Fetch one page with ` +
      `GET /api/v1/inbox/attachments/${payload.id}/content?page=1`;
  } else if (wantImage && wantBase64) {
    meta.contentDelivery = "image_block+base64";
    meta.hint =
      "Each image content block is one rasterized PDF page, in order. The same " +
      "JPEG bytes are in pages[].contentBase64. The raw PDF is not an image.";
  } else if (wantImage) {
    meta.contentDelivery = "image_block";
    meta.hint =
      "Each image content block is one rasterized PDF page, in order. The raw " +
      "PDF is not an image. For one page as a file, GET " +
      `/api/v1/inbox/attachments/${payload.id}/content?page=N`;
  } else {
    meta.contentDelivery = "base64";
    meta.hint =
      "pages[].contentBase64 are JPEG renders of the PDF pages. The raw PDF was " +
      "not attached as an image block.";
  }
  const content: ToolContent[] = [{ type: "text", text: formatToolResult(meta) }];
  if (wantImage) {
    for (const page of kept) {
      content.push({
        type: "image",
        data: page.contentBase64,
        mimeType: normaliseImageMime(page.mimeType),
      });
    }
  }
  return content;
}

async function dispatch(client: CrmClient, name: string, args: Args): Promise<unknown> {
  switch (name) {
    case "crm_status": {
      const a = client.context;
      return {
        baseUrl: a.baseUrl,
        authMode: a.bearerToken?.includes("oc_sk_")
          ? "api_key"
          : a.cookie
            ? "session"
            : "bearer",
        userId: a.userId,
        workspaceId: a.workspaceId,
        workspaceRole: a.workspaceRole,
        transport: "http",
        deployment: process.env.VERCEL ? "vercel" : "local",
      };
    }
    case "crm_whoami":
      return client.request("/api/v1/workspace");

    case "crm_search":
      return client.request("/api/v1/search", {
        query: { q: str(args.q), limit: num(args.limit) },
      });
    case "crm_browse_records":
      return client.request("/api/v1/records/browse", {
        query: { limit: num(args.limit) },
      });

    case "crm_list_objects":
      return client.request("/api/v1/objects");
    case "crm_get_object":
      return client.request(`/api/v1/objects/${encodeURIComponent(str(args.slug))}`);
    case "crm_list_attributes":
      return client.request(
        `/api/v1/objects/${encodeURIComponent(str(args.slug))}/attributes`
      );

    case "crm_list_records":
      return client.request(
        `/api/v1/objects/${encodeURIComponent(str(args.slug))}/records`,
        { query: { limit: num(args.limit), offset: num(args.offset) } }
      );
    case "crm_get_record":
      return client.request(
        `/api/v1/objects/${encodeURIComponent(str(args.slug))}/records/${encodeURIComponent(str(args.recordId))}`
      );
    case "crm_create_record":
      return client.request(
        `/api/v1/objects/${encodeURIComponent(str(args.slug))}/records`,
        { method: "POST", body: { values: args.values } }
      );
    case "crm_update_record":
      return client.request(
        `/api/v1/objects/${encodeURIComponent(str(args.slug))}/records/${encodeURIComponent(str(args.recordId))}`,
        { method: "PATCH", body: { values: args.values } }
      );
    case "crm_delete_record":
      return client.request(
        `/api/v1/objects/${encodeURIComponent(str(args.slug))}/records/${encodeURIComponent(str(args.recordId))}`,
        { method: "DELETE" }
      );
    case "crm_query_records": {
      const body: Record<string, unknown> = {};
      if (args.filter !== undefined) body.filter = args.filter;
      if (args.sorts !== undefined) body.sorts = args.sorts;
      if (args.limit !== undefined) body.limit = num(args.limit);
      if (args.offset !== undefined) body.offset = num(args.offset);
      if (args.mode !== undefined) body.mode = args.mode;
      if (args.matchAttribute !== undefined) body.matchAttribute = args.matchAttribute;
      if (args.matchValue !== undefined) body.matchValue = args.matchValue;
      if (args.values !== undefined) body.values = args.values;
      return client.request(
        `/api/v1/objects/${encodeURIComponent(str(args.slug))}/records/query`,
        { method: "POST", body }
      );
    }
    case "crm_get_record_related":
      return client.request(
        `/api/v1/objects/${encodeURIComponent(str(args.slug))}/records/${encodeURIComponent(str(args.recordId))}/related`
      );
    case "crm_get_record_activity":
      return client.request(
        `/api/v1/objects/${encodeURIComponent(str(args.slug))}/records/${encodeURIComponent(str(args.recordId))}/activity`
      );

    case "crm_list_tasks":
      return client.request("/api/v1/tasks", {
        query: {
          showCompleted: bool(args.showCompleted),
          kind: args.kind as string | undefined,
          projectId: args.projectId as string | undefined,
          phaseId: args.phaseId as string | undefined,
          area: args.area as string | undefined,
          status: args.status as string | undefined,
          sprintId: args.sprintId as string | undefined,
          overdue: bool(args.overdue),
          dueWithinDays: num(args.dueWithinDays),
          includeSubtasks: bool(args.includeSubtasks),
          limit: num(args.limit),
          offset: num(args.offset),
        },
      });
    case "crm_get_task":
      return client.request(`/api/v1/tasks/${encodeURIComponent(str(args.taskId))}`);
    case "crm_create_task": {
      const body: Record<string, unknown> = { content: args.content };
      for (const key of [
        "description",
        "deadline",
        "startDate",
        "priority",
        "status",
        "kind",
        "projectId",
        "phaseId",
        "area",
        "sprintId",
        "parentTaskId",
      ]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      if (args.recordIds !== undefined) body.recordIds = asBody(args.recordIds);
      if (args.assigneeIds !== undefined) {
        body.assigneeIds = asBody(args.assigneeIds);
      }
      return client.request("/api/v1/tasks", { method: "POST", body });
    }
    case "crm_update_task": {
      const body: Record<string, unknown> = {};
      for (const key of [
        "content",
        "description",
        "deadline",
        "startDate",
        "priority",
        "status",
        "kind",
        "projectId",
        "phaseId",
        "area",
        "sprintId",
        "parentTaskId",
      ]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      // isCompleted used to be forwarded raw — the one boolean in this file
      // that skipped bool(). Clients send "false", which is truthy, so the
      // tool completed tasks it was asked to reopen.
      if (args.isCompleted !== undefined) {
        body.isCompleted = bool(args.isCompleted);
      }
      if (args.recordIds !== undefined) body.recordIds = asBody(args.recordIds);
      if (args.assigneeIds !== undefined) {
        body.assigneeIds = asBody(args.assigneeIds);
      }
      return client.request(`/api/v1/tasks/${encodeURIComponent(str(args.taskId))}`, {
        method: "PATCH",
        body,
      });
    }
    case "crm_delete_task":
      return client.request(`/api/v1/tasks/${encodeURIComponent(str(args.taskId))}`, {
        method: "DELETE",
      });

    case "crm_list_notes":
      return client.request("/api/v1/notes", {
        query: { limit: num(args.limit), offset: num(args.offset) },
      });
    case "crm_create_note":
      return client.request(
        `/api/v1/objects/${encodeURIComponent(str(args.slug))}/records/${encodeURIComponent(str(args.recordId))}/notes`,
        { method: "POST", body: { title: args.title, content: args.content } }
      );
    case "crm_update_note":
      return client.request(`/api/v1/notes/${encodeURIComponent(str(args.noteId))}`, {
        method: "PATCH",
        body: { title: args.title, content: args.content },
      });
    case "crm_delete_note":
      return client.request(`/api/v1/notes/${encodeURIComponent(str(args.noteId))}`, {
        method: "DELETE",
      });

    case "crm_list_lists":
      return client.request("/api/v1/lists");
    case "crm_get_list":
      return client.request(`/api/v1/lists/${encodeURIComponent(str(args.listId))}`);
    case "crm_list_entries":
      return client.request(
        `/api/v1/lists/${encodeURIComponent(str(args.listId))}/entries`,
        { query: { limit: num(args.limit), offset: num(args.offset) } }
      );
    case "crm_add_list_entry":
      return client.request(
        `/api/v1/lists/${encodeURIComponent(str(args.listId))}/entries`,
        { method: "POST", body: { recordId: args.recordId, values: args.values } }
      );

    case "crm_list_conversations":
      return client.request("/api/v1/inbox/conversations", {
        query: {
          status: args.status as string | undefined,
          lane: args.lane as string | undefined,
          kontaktart: args.kontaktart as string | undefined,
          channelType: args.channelType as string | undefined,
          channelAccountId: args.channelAccountId as string | undefined,
          operatingCompanyRecordId: args.operatingCompanyRecordId as string | undefined,
          q: args.q as string | undefined,
          limit: num(args.limit),
          excludeLane: args.excludeLane as string | undefined,
        },
      });
    case "crm_get_conversation":
      return client.request(
        `/api/v1/inbox/conversations/${encodeURIComponent(str(args.conversationId))}`
      );
    case "crm_list_messages":
      return client.request(
        `/api/v1/inbox/conversations/${encodeURIComponent(str(args.conversationId))}/messages`,
        { query: { limit: num(args.limit) } }
      );
    case "crm_update_conversation_status": {
      const conversationId = encodeURIComponent(str(args.conversationId));
      return client.request(`/api/v1/inbox/conversations/${conversationId}`, {
        method: "PATCH",
        body: {
          status: args.status,
          kontaktart: args.kontaktart,
          lane: args.lane,
        },
      });
    }
    case "crm_link_conversation_deal":
      return client.request(
        `/api/v1/inbox/conversations/${encodeURIComponent(str(args.conversationId))}/link-deal`,
        { method: "PATCH", body: { dealRecordId: args.dealRecordId } }
      );
    case "crm_suggest_reply":
      return client.request(
        `/api/v1/inbox/conversations/${encodeURIComponent(str(args.conversationId))}/suggest-reply`,
        { method: "POST", body: {} }
      );
    case "crm_inbox_unread_count":
      return client.request("/api/v1/inbox/unread-count");
    case "crm_list_channel_accounts":
      return client.request("/api/v1/inbox/channel-accounts");

    case "crm_get_deal_insights":
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/insights`
      );
    case "crm_get_deal_lifecycle":
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/lifecycle`
      );
    case "crm_get_deal_profit":
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/profit`
      );
    case "crm_list_deal_documents":
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/documents`
      );
    case "crm_upload_deal_document": {
      const contentBase64 = str(args.contentBase64);
      const tooBig = oversizedJsonDealDocumentError(jsonUploadDecodedBytes(contentBase64));
      if (tooBig) throw new Error(tooBig);
      const mimeType = str(args.mimeType).trim();
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/documents`,
        {
          method: "POST",
          body: {
            fileName: str(args.fileName),
            documentType: str(args.documentType),
            mimeType: mimeType || "application/pdf",
            contentBase64,
            notifyCustomer: bool(args.notifyCustomer) === true,
            ...dueDateBody(args.dueDate ?? args.rechnungFaelligAm),
          },
        }
      );
    }
    case "crm_upload_deal_photo": {
      const dataBase64 = str(args.dataBase64);
      const tooBig = oversizedJsonDealPhotoError(jsonUploadDecodedBytes(dataBase64));
      if (tooBig) throw new Error(tooBig);
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.dealId))}/photos`,
        {
          method: "POST",
          body: {
            filename: str(args.filename),
            contentType: str(args.contentType),
            dataBase64,
          },
        }
      );
    }
    case "crm_get_deal_quotation": {
      // Entrümpelung + Umzug liegt als move plus documentDetails.mitEntruempelung;
      // nach außen als clearance_move, damit Lesen und Zurückschreiben nichts verliert.
      const q = await client.request<unknown>(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/quotation`
      );
      return leistungNachAussen(q);
    }
    case "crm_get_calculation": {
      // Version suffix stays outside the path literal so casePaths reads
      // /api/v1/deals/{}/calculation/versions in both servers.
      const base = `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/calculation/versions`;
      const version = args.version;
      const path =
        version === undefined || version === null || version === ""
          ? base
          : base + "/" + encodeURIComponent(str(version));
      return client.request(path);
    }
    case "crm_list_deal_payments":
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/payments`
      );
    case "crm_get_customer_link":
      return client.request(
        `/api/v1/customer-link/${encodeURIComponent(str(args.dealRecordId))}`
      );

    // ── Deal context: what the documents are built from ─────────────────
    case "crm_get_deal_auftrag":
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/auftrag`
      );
    case "crm_list_deal_attachments":
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/attachments`
      );
    case "crm_get_attachment":
      // Bytes, not metadata: the JSON twin of the /content stream. recordId is
      // optional extra scoping — the workspace filter is applied server-side
      // either way, so a foreign id is a 404 whether or not it is passed.
      return client.request(
        `/api/v1/inbox/attachments/${encodeURIComponent(str(args.id))}`,
        {
          query: {
            dealRecordId: args.recordId === undefined ? undefined : str(args.recordId),
          },
        }
      );
    case "crm_get_deal_inventory":
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/inventory`
      );
    case "crm_update_deal_inventory_item": {
      const body: Record<string, unknown> = {};
      if (args.moveFlag !== undefined) body.moveFlag = bool(args.moveFlag);
      if (args.needsPhoto !== undefined) body.needsPhoto = bool(args.needsPhoto);
      if (args.quantity !== undefined) body.quantity = num(args.quantity);
      if (args.name !== undefined) body.name = args.name;
      if (args.dismantlingOwner !== undefined) body.dismantlingOwner = args.dismantlingOwner;
      if (args.assemblyOwner !== undefined) body.assemblyOwner = args.assemblyOwner;
      if (args.abbau !== undefined) body.abbau = args.abbau;
      if (args.aufbau !== undefined) body.aufbau = args.aufbau;
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/inventory/${encodeURIComponent(str(args.itemId))}`,
        { method: "PATCH", body }
      );
    }
    case "crm_get_deal_package_options":
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/package-options`
      );
    case "crm_get_deal_offer_packages":
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/offer-packages`
      );
    case "crm_get_deal_date_offers":
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/date-offers`
      );

    // ── Quotation writes ────────────────────────────────────────────────
    case "crm_update_deal_package_options": {
      const body: Record<string, unknown> = {
        options: asBody(args.options) ?? [],
      };
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/package-options`,
        { method: "PUT", body }
      );
    }
    case "crm_update_deal_quotation": {
      // PUT replaces the quotation: omitted fields are reset, not preserved.
      // Read crm_get_deal_quotation first and merge, or fields silently drop.
      const body: Record<string, unknown> = {
        isVariable: bool(args.isVariable) ?? false,
      };
      for (const key of [
        "fixedPrice",
        "notes",
        "depositRequiredCents",
        "paymentMethodPreference",
        "validUntil",
        "summary",
        "showStandardInclusions",
        "selectedPackageSlug",
        "calculationAssumptions",
        "lineItems",
        "discount",
        "serviceType",
      ]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      // Plan 14: Die Route entscheidet über die Stufe und zählt jeden Aufruf, auch den
      // abgelehnten (quelle mcp_werkzeug, abgelehnt true). In Stufe „sperren“ schreibt sie
      // nichts und antwortet 410; daraus wird die Verweis-Antwort des Werkzeugs.
      let data: unknown;
      try {
        data = await client.request(
          `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/quotation`,
          { method: "PUT", body, headers: { [MCP_WERKZEUG_HEADER]: "crm_update_deal_quotation" } }
        );
      } catch (err) {
        if (err instanceof CrmApiError && err.status === QUOTATION_GESPERRT.status && err.code === QUOTATION_GESPERRT.code) {
          console.warn("[mcp] crm_update_deal_quotation gesperrt", { recordId: str(args.recordId) });
          throw new ToolAntwortFehler({
            error: QUOTATION_GESPERRT.code,
            message: QUOTATION_GESPERRT.message,
            ersatz: QUOTATION_GESPERRT.ersatz,
          });
        }
        throw err;
      }
      console.warn("[mcp] crm_update_deal_quotation", {
        recordId: str(args.recordId),
      });
      const warning =
        "crm_update_deal_quotation ist veraltet: Angebot ohne Kalkulationsversion geschrieben.";
      if (data && typeof data === "object" && !Array.isArray(data)) {
        return { warning, ...(data as Record<string, unknown>) };
      }
      return { warning, data };
    }
    case "crm_override_calculation": {
      const body: Record<string, unknown> = {
        art: args.art,
        key: str(args.key),
        wert: asBody(args.wert),
        grund: str(args.grund),
      };
      if (args.fotoRef !== undefined && args.fotoRef !== null && args.fotoRef !== "") {
        body.fotoRef = str(args.fotoRef);
      }
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/calculation/versions/${encodeURIComponent(str(args.version))}/overrides`,
        { method: "POST", body }
      );
    }
    case "crm_lock_calculation_version": {
      const body: Record<string, unknown> = {};
      if (args.bestaetigtSpanne !== undefined) {
        body.bestaetigtSpanne = bool(args.bestaetigtSpanne);
      }
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/calculation/versions/${encodeURIComponent(str(args.version))}/lock`,
        { method: "POST", body }
      );
    }
    case "crm_get_offer_change":
      return client.request(`/api/v1/deals/${encodeURIComponent(str(args.recordId))}/angebot-aenderung`);
    case "crm_propose_offer_change": {
      const body: Record<string, unknown> = { aenderungen: asBody(args.aenderungen) };
      if (args.zitat !== undefined && args.zitat !== null && args.zitat !== "") body.zitat = str(args.zitat);
      return client.request(`/api/v1/deals/${encodeURIComponent(str(args.recordId))}/angebot-aenderung/vorschlag`, { method: "POST", body });
    }
    case "crm_render_kv_from_version": {
      const body: Record<string, unknown> = {};
      if (args.copy !== undefined) body.copy = asBody(args.copy);
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/calculation/versions/${encodeURIComponent(str(args.version))}/kv`,
        { method: "POST", body }
      );
    }
    case "crm_update_quotation_details": {
      const body: Record<string, unknown> = {};
      for (const key of [
        "validUntil",
        "notes",
        "summary",
        "serviceType",
        "paymentMethodPreference",
        "showStandardInclusions",
      ]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/quotation/details`,
        { method: "PATCH", body }
      );
    }
    case "crm_set_deal_anzahlung": {
      const body: Record<string, unknown> = {};
      if (args.depositRequiredCents !== undefined) {
        body.depositRequiredCents = args.depositRequiredCents;
      }
      if (args.paymentMethodPreference !== undefined) {
        body.paymentMethodPreference = args.paymentMethodPreference;
      }
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/quotation/anzahlung`,
        { method: "PATCH", body }
      );
    }

    // ── Documents (PDFs rendered by crm-tools on the VPS) ────────────────
    case "crm_get_deal_document":
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/documents/${encodeURIComponent(str(args.documentId))}`
      );
    case "crm_generate_document": {
      const params = asBody(args.params);
      const paramObj =
        params && typeof params === "object" && !Array.isArray(params)
          ? (params as Record<string, unknown>)
          : {};
      const renderer = str(args.renderer || paramObj.renderer || "vps");
      // Either slot opts into the CRM template. Kottke is refused there;
      // omitted renderer and renderer "vps" still start the VPS job.
      if (args.renderer === "crm" || paramObj.renderer === "crm") {
        await refuseKottkeInRepoRenderer(
          client,
          str(args.recordId),
          paramObj.firma,
          args.firma
        );
      }
      if (renderer === "crm") {
        const copy = asBody(args.copy ?? paramObj.copy ?? paramObj.document_copy);
        return client.request(
          `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/documents/render`,
          {
            method: "POST",
            body: {
              renderer: "crm",
              documentType: str(
                args.documentType || paramObj.document_type || paramObj.documentType
              ),
              ...(copy && typeof copy === "object" ? { copy } : {}),
              notifyCustomer: bool(args.notifyCustomer) === true,
              ...dueDateBody(args.dueDate ?? paramObj.dueDate ?? args.rechnungFaelligAm),
            },
          }
        );
      }
      return client.request("/api/tools/run", {
        method: "POST",
        body: {
          skill: str(args.skill || "rechnungen-und-auftragsbestaetigungen"),
          params: {
            ...paramObj,
            _deal_record_id: str(args.recordId),
            ...(args.imageAttachmentIds !== undefined
              ? { _image_attachment_ids: args.imageAttachmentIds }
              : {}),
          },
        },
      });
    }
    case "crm_render_document": {
      await refuseKottkeInRepoRenderer(client, str(args.recordId));
      const copy = asBody(args.copy ?? args.document_copy);
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/documents/render`,
        {
          method: "POST",
          body: {
            renderer: "crm",
            documentType: str(args.documentType),
            ...(copy && typeof copy === "object" ? { copy } : {}),
            notifyCustomer: bool(args.notifyCustomer) === true,
            ...dueDateBody(args.dueDate ?? args.rechnungFaelligAm),
          },
        }
      );
    }
    case "crm_preview_document": {
      await refuseKottkeInRepoRenderer(client, str(args.recordId));
      const copy = asBody(args.copy ?? args.document_copy);
      return client.request(
        `/api/v1/deals/${encodeURIComponent(str(args.recordId))}/documents/preview`,
        {
          method: "POST",
          body: {
            documentType: str(args.documentType),
            format: "json",
            ...(copy && typeof copy === "object" ? { copy } : {}),
          },
        }
      );
    }
    case "crm_get_document_job":
      return client.request(
        `/api/tools/jobs/${encodeURIComponent(str(args.jobId))}`
      );
    case "crm_store_document_job":
      return client.request(
        `/api/tools/jobs/${encodeURIComponent(str(args.jobId))}/store-as-document`,
        {
          method: "POST",
          body: {
            dealRecordId: str(args.recordId),
            ...(args.documentType !== undefined
              ? { documentType: args.documentType }
              : {}),
            ...dueDateBody(args.dueDate ?? args.rechnungFaelligAm),
          },
        }
      );

    case "crm_list_employees":
      return client.request("/api/v1/employees");
    case "crm_get_financial_overview":
      return client.request("/api/v1/financial/overview");
    case "crm_list_financial_bookings":
      return client.request("/api/v1/financial/bookings", {
        query: { limit: num(args.limit), offset: num(args.offset) },
      });

    case "crm_stats_overview":
      return client.request("/api/v1/statistics/overview");
    case "crm_stats_pipeline":
      return client.request("/api/v1/statistics/pipeline");
    case "crm_stats_operations":
      return client.request("/api/v1/statistics/operations");
    case "crm_stats_team":
      return client.request("/api/v1/statistics/team");
    case "crm_operations_board":
      return client.request("/api/v1/operations");
    case "crm_list_calendar_events": {
      const company = Array.isArray(args.companyIds)
        ? args.companyIds.map((id) => String(id)).filter(Boolean).join(",")
        : args.companyIds;
      const stage = Array.isArray(args.stageIds)
        ? args.stageIds.map((id) => String(id)).filter(Boolean).join(",")
        : args.stageIds;
      return client.request("/api/v1/calendar/events", {
        query: {
          from: str(args.from),
          to: str(args.to),
          company: company ? String(company) : undefined,
          stage: stage ? String(stage) : undefined,
          includeClosed: bool(args.includeClosed),
        },
      });
    }

    case "crm_list_members":
      return client.request("/api/v1/workspace-members");
    case "crm_list_notifications":
      return client.request("/api/v1/notifications", {
        query: {
          unreadOnly: bool(args.unreadOnly),
          limit: num(args.limit),
        },
      });
    case "crm_list_operating_companies":
      return client.request("/api/v1/operating-companies");

    case "crm_list_agent_drafts":
      return client.request("/api/v1/agent-drafts");
    case "crm_get_agent_settings":
      return client.request("/api/v1/agent-settings");
    case "crm_create_agent_draft":
      return client.request("/api/v1/agent-drafts", {
        method: "POST",
        body: {
          conversationId: args.conversationId,
          dealRecordId: args.dealRecordId,
          messageClass: args.messageClass,
          draftText: args.draftText,
          reasoning: args.reasoning,
          mode: args.mode,
          source: args.source,
          modelTag: args.modelTag,
          idempotencyKey: args.idempotencyKey,
          expiresInHours: num(args.expiresInHours),
        },
      });
    case "crm_update_agent_draft": {
      const attachments = asBody(args.attachments);
      rejectOversizedInlineDocuments(attachments);
      const body: Record<string, unknown> = {
        action: args.action,
        finalText: args.finalText,
        humanApproved: bool(args.humanApproved),
        approvedBy: args.approvedBy,
        note: args.note,
        overrideConsent: bool(args.overrideConsent),
      };
      if (attachments !== undefined) body.attachments = attachments;
      if (args.bodyDelivery !== undefined) body.bodyDelivery = args.bodyDelivery;
      if (args.idempotencyKey !== undefined) body.idempotencyKey = args.idempotencyKey;
      return client.request(
        `/api/v1/agent-drafts/${encodeURIComponent(str(args.draftId))}`,
        { method: "PATCH", body }
      );
    }
    case "crm_send_conversation_message": {
      const attachments = asBody(args.attachments);
      rejectOversizedInlineDocuments(attachments);
      const body: Record<string, unknown> = {};
      if (args.body !== undefined) body.body = args.body;
      if (attachments !== undefined) body.attachments = attachments;
      if (args.bodyDelivery !== undefined) body.bodyDelivery = args.bodyDelivery;
      if (args.idempotencyKey !== undefined) body.idempotencyKey = args.idempotencyKey;
      return client.request(
        `/api/v1/inbox/conversations/${encodeURIComponent(str(args.conversationId))}/messages`,
        { method: "POST", body }
      );
    }
    case "crm_send_baileys_message": {
      const attachments = asBody(args.attachments);
      rejectOversizedInlineDocuments(attachments);
      const body: Record<string, unknown> = {
        channelAccountId: str(args.channelAccountId),
        toPhone: str(args.toPhone),
      };
      if (args.body !== undefined) body.body = args.body;
      if (args.customerName !== undefined) body.customerName = args.customerName;
      if (args.dealRecordId !== undefined) body.dealRecordId = args.dealRecordId;
      if (attachments !== undefined) body.attachments = attachments;
      if (args.bodyDelivery !== undefined) body.bodyDelivery = args.bodyDelivery;
      if (args.idempotencyKey !== undefined) body.idempotencyKey = args.idempotencyKey;
      return client.request("/api/v1/inbox/whatsapp/send-baileys", {
        method: "POST",
        body,
      });
    }

    // ── Projekte ────────────────────────────────────────────────────────
    case "crm_list_projects":
      return client.request("/api/v1/projects", {
        query: {
          status: args.status as string | undefined,
          category: args.category as string | undefined,
          sprintId: args.sprintId as string | undefined,
          favoritesOnly: bool(args.favoritesOnly),
          includeArchived: bool(args.includeArchived),
          limit: num(args.limit),
          offset: num(args.offset),
        },
      });
    case "crm_get_project":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}`
      );
    case "crm_create_project": {
      // Only forward what the caller actually sent. An explicit `undefined`
      // survives JSON.stringify as a missing key, but building the body by
      // hand keeps the create and update paths reading identically.
      const body: Record<string, unknown> = { name: args.name };
      for (const key of [
        "shortDescription",
        "category",
        "priority",
        "status",
        "icon",
        "color",
        "startDate",
        "endDate",
        "ownerUserId",
        "problemStatement",
        "goalStatement",
        "successCriteria",
      ]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      if (args.scopeIn !== undefined) body.scopeIn = asBody(args.scopeIn);
      if (args.scopeOut !== undefined) body.scopeOut = asBody(args.scopeOut);
      if (args.memberUserIds !== undefined) {
        // POST /api/v1/projects reads `members: Array<{ userId, role? }>`,
        // never a flat id list — `parseProjectInput` silently drops any
        // other key, including `memberUserIds`, so the mapping happens here
        // rather than trusting the route to do it. Omitting `role` lets the
        // service default it to 'mitglied'.
        const ids = asBody(args.memberUserIds);
        if (Array.isArray(ids)) {
          body.members = ids.map((userId) => ({ userId }));
        }
      }
      if (args.budgetPlannedCents !== undefined) {
        body.budgetPlannedCents =
          args.budgetPlannedCents === null ? null : num(args.budgetPlannedCents);
      }
      return client.request("/api/v1/projects", { method: "POST", body });
    }
    case "crm_update_project": {
      const body: Record<string, unknown> = {};
      for (const key of [
        "name",
        "shortDescription",
        "category",
        "priority",
        "status",
        "icon",
        "color",
        "startDate",
        "endDate",
        "ownerUserId",
        "problemStatement",
        "goalStatement",
        "successCriteria",
        "archivedAt",
      ]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      if (args.scopeIn !== undefined) body.scopeIn = asBody(args.scopeIn);
      if (args.scopeOut !== undefined) body.scopeOut = asBody(args.scopeOut);
      if (args.notesContent !== undefined) {
        body.notesContent = asBody(args.notesContent);
      }
      if (args.budgetPlannedCents !== undefined) {
        body.budgetPlannedCents =
          args.budgetPlannedCents === null ? null : num(args.budgetPlannedCents);
      }
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}`,
        { method: "PATCH", body }
      );
    }
    case "crm_delete_project":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}`,
        { method: "DELETE" }
      );
    case "crm_project_overview":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/overview`
      );
    case "crm_set_project_favorite": {
      // One route, two verbs: PUT pins, DELETE unpins. Defaulting to pin
      // matches the tool name reading as an imperative.
      const favorite = bool(args.favorite) ?? true;
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/favorite`,
        { method: favorite ? "PUT" : "DELETE" }
      );
    }

    // ── Phasen ──────────────────────────────────────────────────────────
    case "crm_list_project_phases":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/phases`
      );
    case "crm_create_project_phase": {
      const body: Record<string, unknown> = { name: args.name };
      for (const key of ["description", "startDate", "dueDate", "status"]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/phases`,
        { method: "POST", body }
      );
    }
    case "crm_update_project_phase": {
      const body: Record<string, unknown> = {};
      for (const key of [
        "name",
        "description",
        "startDate",
        "dueDate",
        "status",
      ]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/phases/${encodeURIComponent(str(args.phaseId))}`,
        { method: "PATCH", body }
      );
    }
    case "crm_delete_project_phase":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/phases/${encodeURIComponent(str(args.phaseId))}`,
        { method: "DELETE" }
      );
    case "crm_reorder_project_phases":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/phases/reorder`,
        {
          method: "POST",
          body: { orderedPhaseIds: asBody(args.orderedPhaseIds) ?? [] },
        }
      );

    // ── Meilensteine ────────────────────────────────────────────────────
    case "crm_list_project_milestones":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/milestones`
      );
    case "crm_create_project_milestone": {
      const body: Record<string, unknown> = { name: args.name };
      for (const key of ["dueDate", "phaseId", "status"]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/milestones`,
        { method: "POST", body }
      );
    }
    case "crm_update_project_milestone": {
      const body: Record<string, unknown> = {};
      for (const key of ["name", "dueDate", "phaseId", "status"]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/milestones/${encodeURIComponent(str(args.milestoneId))}`,
        { method: "PATCH", body }
      );
    }
    case "crm_delete_project_milestone":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/milestones/${encodeURIComponent(str(args.milestoneId))}`,
        { method: "DELETE" }
      );

    // ── Mitglieder ──────────────────────────────────────────────────────
    case "crm_list_project_members":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/members`
      );
    case "crm_add_project_member": {
      const body: Record<string, unknown> = { userId: args.userId };
      if (args.role !== undefined) body.role = args.role;
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/members`,
        { method: "POST", body }
      );
    }
    case "crm_update_project_member":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/members/${encodeURIComponent(str(args.userId))}`,
        { method: "PATCH", body: { role: args.role } }
      );
    case "crm_remove_project_member":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/members/${encodeURIComponent(str(args.userId))}`,
        { method: "DELETE" }
      );

    // ── Risiken ─────────────────────────────────────────────────────────
    case "crm_list_project_risks":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/risks`
      );
    case "crm_create_project_risk": {
      const body: Record<string, unknown> = { title: args.title };
      for (const key of [
        "description",
        "severity",
        "likelihood",
        "mitigation",
        "ownerUserId",
      ]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/risks`,
        { method: "POST", body }
      );
    }
    case "crm_update_project_risk": {
      const body: Record<string, unknown> = {};
      for (const key of [
        "title",
        "description",
        "severity",
        "likelihood",
        "status",
        "mitigation",
        "ownerUserId",
      ]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/risks/${encodeURIComponent(str(args.riskId))}`,
        { method: "PATCH", body }
      );
    }
    case "crm_delete_project_risk":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/risks/${encodeURIComponent(str(args.riskId))}`,
        { method: "DELETE" }
      );

    // ── Budget ──────────────────────────────────────────────────────────
    case "crm_get_project_budget":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/budget`
      );
    case "crm_create_project_budget_entry": {
      const body: Record<string, unknown> = {
        label: args.label,
        amountCents: num(args.amountCents),
        kind: args.kind,
      };
      for (const key of ["bookedAt", "note"]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/budget`,
        { method: "POST", body }
      );
    }
    case "crm_update_project_budget_entry": {
      const body: Record<string, unknown> = {};
      for (const key of ["label", "kind", "bookedAt", "note"]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      if (args.amountCents !== undefined) {
        body.amountCents = num(args.amountCents);
      }
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/budget/${encodeURIComponent(str(args.entryId))}`,
        { method: "PATCH", body }
      );
    }
    case "crm_delete_project_budget_entry":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/budget/${encodeURIComponent(str(args.entryId))}`,
        { method: "DELETE" }
      );

    // ── Projektdokumente ────────────────────────────────────────────────
    case "crm_list_project_documents":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/documents`
      );
    case "crm_get_project_document":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/documents/${encodeURIComponent(str(args.documentId))}`
      );
    case "crm_delete_project_document":
      return client.request(
        `/api/v1/projects/${encodeURIComponent(str(args.projectId))}/documents/${encodeURIComponent(str(args.documentId))}`,
        { method: "DELETE" }
      );

    // ── Abhängigkeiten ──────────────────────────────────────────────────
    case "crm_list_task_dependencies":
      return client.request(
        `/api/v1/tasks/${encodeURIComponent(str(args.taskId))}/dependencies`
      );
    case "crm_add_task_dependency":
      // The route hangs off the successor: the task that waits owns the edge.
      return client.request(
        `/api/v1/tasks/${encodeURIComponent(str(args.successorTaskId))}/dependencies`,
        {
          method: "POST",
          body: { predecessorTaskId: str(args.predecessorTaskId) },
        }
      );
    case "crm_remove_task_dependency":
      return client.request(
        `/api/v1/tasks/${encodeURIComponent(str(args.taskId))}/dependencies/${encodeURIComponent(str(args.dependencyId))}`,
        { method: "DELETE" }
      );

    // ── Sprints ─────────────────────────────────────────────────────────
    case "crm_list_sprints":
      return client.request("/api/v1/sprints");
    case "crm_get_sprint":
      return client.request(
        `/api/v1/sprints/${encodeURIComponent(str(args.sprintId))}`
      );
    case "crm_create_sprint": {
      const body: Record<string, unknown> = { name: args.name };
      for (const key of ["goal", "startDate", "endDate"]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      if (args.capacityPoints !== undefined) {
        body.capacityPoints =
          args.capacityPoints === null ? null : num(args.capacityPoints);
      }
      return client.request("/api/v1/sprints", { method: "POST", body });
    }
    case "crm_update_sprint": {
      // Deliberately never carries an `action` key: the route treats an
      // unknown action as a plain edit, so a stray one would blank fields.
      const body: Record<string, unknown> = {};
      for (const key of ["name", "goal", "startDate", "endDate"]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      if (args.capacityPoints !== undefined) {
        body.capacityPoints =
          args.capacityPoints === null ? null : num(args.capacityPoints);
      }
      return client.request(
        `/api/v1/sprints/${encodeURIComponent(str(args.sprintId))}`,
        { method: "PATCH", body }
      );
    }
    case "crm_activate_sprint":
      return client.request(
        `/api/v1/sprints/${encodeURIComponent(str(args.sprintId))}`,
        { method: "PATCH", body: { action: "aktivieren" } }
      );
    case "crm_close_sprint":
      return client.request(
        `/api/v1/sprints/${encodeURIComponent(str(args.sprintId))}`,
        { method: "PATCH", body: { action: "abschliessen" } }
      );
    case "crm_delete_sprint":
      return client.request(
        `/api/v1/sprints/${encodeURIComponent(str(args.sprintId))}`,
        { method: "DELETE" }
      );

    // ── Aufgabe verschieben ─────────────────────────────────────────────
    case "crm_move_task": {
      // projectId and phaseId are always sent, null included: an omitted
      // projectId would make this a no-op PATCH instead of a move.
      const body: Record<string, unknown> = {
        projectId: args.projectId ?? null,
        phaseId: args.phaseId ?? null,
      };
      if (args.area !== undefined) body.area = args.area;
      return client.request(`/api/v1/tasks/${encodeURIComponent(str(args.taskId))}`, {
        method: "PATCH",
        body,
      });
    }

    // ── Unteraufgaben und Kommentare ────────────────────────────────────
    case "crm_list_subtasks":
      return client.request(
        `/api/v1/tasks/${encodeURIComponent(str(args.taskId))}/subtasks`
      );
    case "crm_create_subtask": {
      const body: Record<string, unknown> = { content: args.content };
      if (args.deadline !== undefined) body.deadline = args.deadline;
      if (args.assigneeIds !== undefined) {
        body.assigneeIds = asBody(args.assigneeIds);
      }
      return client.request(
        `/api/v1/tasks/${encodeURIComponent(str(args.taskId))}/subtasks`,
        { method: "POST", body }
      );
    }
    case "crm_list_task_comments":
      return client.request(
        `/api/v1/tasks/${encodeURIComponent(str(args.taskId))}/comments`
      );
    case "crm_create_task_comment":
      // The route reads body.body — keep the key, it is not a typo.
      return client.request(
        `/api/v1/tasks/${encodeURIComponent(str(args.taskId))}/comments`,
        { method: "POST", body: { body: str(args.body) } }
      );

    // ── Übergreifend ────────────────────────────────────────────────────
    case "crm_work_dashboard":
      return client.request("/api/v1/work/dashboard", {
        query: { sprintId: args.sprintId as string | undefined },
      });
    case "crm_sprint_timeline":
      return client.request("/api/v1/work/timeline", {
        query: {
          sprintId: args.sprintId as string | undefined,
          projectId: args.projectId as string | undefined,
          maxBarsPerRow: num(args.maxBarsPerRow),
        },
      });
    case "crm_generate_project_plan": {
      const body: Record<string, unknown> = { name: args.name };
      for (const key of [
        "shortDescription",
        "category",
        "priority",
        "startDate",
        "endDate",
        "problemStatement",
        "goalStatement",
        "successCriteria",
      ]) {
        if (args[key] !== undefined) body[key] = args[key];
      }
      // The scope lists are the arguments most often built from a text
      // template, so they are the ones that arrive as '["…"]'.
      if (args.scopeIn !== undefined) body.scopeIn = asBody(args.scopeIn);
      if (args.scopeOut !== undefined) body.scopeOut = asBody(args.scopeOut);
      return client.request("/api/v1/projects/plan-generate", {
        method: "POST",
        body,
      });
    }

    case "crm_api": {
      const path = str(args.path);
      if (!path.startsWith("/api/")) {
        throw new Error("path must start with /api/");
      }
      if (isBridgeOnlyPath(path)) {
        throw new Error("This path is reserved for the WhatsApp bridge");
      }
      return client.request(path, {
        method: str(args.method || "GET").toUpperCase(),
        query: asQuery(args.query),
        body: asBody(args.body),
        // Plan 14: PUT /quotation erkennt crm_api als eigene Quelle.
        headers: { [MCP_WERKZEUG_HEADER]: "crm_api" },
      });
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/** Quotation-Antwort: serviceType "clearance_move" statt move + Zusatz. */
export function leistungNachAussen(q: unknown): unknown {
  if (!q || typeof q !== "object") return q;
  // Die API antwortet mit { data: … }; je nach Client kommt die Hülle mit.
  if ("data" in q && !("serviceType" in q)) return { ...q, data: leistungNachAussen((q as { data: unknown }).data) };
  const o = q as { serviceType?: unknown; documentDetails?: { mitEntruempelung?: unknown } | null };
  return o.serviceType === "move" && o.documentDetails?.mitEntruempelung === true ? { ...o, serviceType: "clearance_move" } : q;
}

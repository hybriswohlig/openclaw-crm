import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { CrmClient, type McpAuthContext, resolveBaseUrl } from "./client";
import { handleTool } from "./dispatch";
import { OPERATIVE_AREAS } from "@/lib/project-constants";
import { SERVICE_TYPES } from "@/lib/dunkel-abschaltung";
import { geldWerkzeugErlaubt, type GeldWerkzeug, type GeldZugriff } from "./geld-werkzeuge";

type Extra = { authInfo?: AuthInfo };

// I1: every sibling filter in these tools is a real z.enum; `area` used to
// be a bare z.string(). A misspelling (or the German UI's capitalisation,
// e.g. "Buchhaltung") normalises to null on write (silently clearing the
// tag) and to null on read (silently dropping the filter, so
// `area: "Buchhaltung"` on crm_list_tasks returns every operative task
// instead of erroring). Derived from OPERATIVE_AREAS so it can never drift
// from the values normalizeOperativeArea actually accepts.
const OPERATIVE_AREA_VALUES = OPERATIVE_AREAS.map((a) => a.value) as [string, ...string[]];

function clientFromExtra(extra: Extra, req?: Request): CrmClient {
  const info = extra.authInfo;
  const bag = (info?.extra ?? {}) as Partial<McpAuthContext> & {
    authorizationHeader?: string | null;
    readOnly?: boolean;
    geld?: boolean;
  };

  if (!info?.extra || !bag.userId || !bag.workspaceId) {
    throw new Error("Not authenticated. Send Authorization: Bearer oc_sk_…");
  }

  const bearer =
    bag.bearerToken ||
    (typeof bag.authorizationHeader === "string" &&
    bag.authorizationHeader.startsWith("Bearer ")
      ? bag.authorizationHeader.slice(7)
      : undefined) ||
    (info.token && info.token !== "session" ? info.token : undefined);

  return new CrmClient({
    bearerToken: bearer,
    cookie: bag.cookie,
    userId: bag.userId,
    workspaceId: bag.workspaceId,
    workspaceRole: bag.workspaceRole ?? "member",
    baseUrl: bag.baseUrl || resolveBaseUrl(req),
    readOnly: bag.readOnly === true,
    geld: bag.geld === true,
  });
}

function tool(
  server: McpServer,
  name: string,
  description: string,
  shape: z.ZodRawShape,
  req?: Request
) {
  server.tool(name, description, shape, async (args, extra) => {
    const client = clientFromExtra(extra as Extra, req);
    return handleTool(client, name, args as Record<string, unknown>);
  });
}

const empty = {};

/**
 * Register all CRM MCP tools on an McpServer instance.
 * `req` is used only to resolve base URL fallbacks.
 */
export function registerCrmTools(server: McpServer, req?: Request, zugriff: GeldZugriff = { geld: false, readOnly: true }): void {
  tool(server, "crm_status", "Connection/auth status for this MCP request (no secrets).", empty, req);
  tool(server, "crm_whoami", "Current workspace context.", empty, req);

  tool(
    server,
    "crm_search",
    "Global full-text search across CRM records.",
    { q: z.string(), limit: z.number().optional() },
    req
  );
  tool(
    server,
    "crm_browse_records",
    "Browse recent records.",
    { limit: z.number().optional() },
    req
  );

  tool(server, "crm_list_objects", "List all object types (people, companies, deals, …).", empty, req);
  tool(
    server,
    "crm_get_object",
    "Get one object type with attributes.",
    { slug: z.string() },
    req
  );
  tool(
    server,
    "crm_list_attributes",
    "List attributes for an object type.",
    { slug: z.string() },
    req
  );

  tool(
    server,
    "crm_list_records",
    "List records for an object type (paginated).",
    {
      slug: z.string(),
      limit: z.number().optional(),
      offset: z.number().optional(),
    },
    req
  );
  tool(
    server,
    "crm_get_record",
    "Get a single record by ID. Deal records include source_channel (Quelle / Kanal), source_detail (Anzeige / Detail), source_received_at, first_reply_at, loss_reason (Verlustgrund) and loss_reason_note. People include kontaktart (Kontaktart). Select values come back as option ids.",
    { slug: z.string(), recordId: z.string() },
    req
  );
  tool(
    server,
    "crm_create_record",
    "Create a record. values = map of attribute slug → value. For deals, source_channel is optional for API and bots (the operator form requires it). Titles or option ids: Website-Formular, WhatsApp, Telefon, Google-Profil (GBP), ImmoScout24 / umzugsfirmen-check, Kleinanzeigen, Empfehlung, Sonstiges. loss_reason titles: zu teuer, anderer Anbieter, Selbstumzug, Termin passt nicht, keine Rückmeldung, Umzug abgesagt, Sonstiges. Sonstiges requires loss_reason_note. Moving stage to lost requires loss_reason only when the request sends header X-CRM-Client: ui; bots may omit it. People kontaktart accepts lead_kunde, bewerber, team_helfer, partner_vermittler, privat, spam_werbung or the German labels (Lead/Kunde, Bewerber, Team/Helfer, Partner/Vermittler, Privat, Spam/Werbung). A non-lead value moves that person's conversations to lane kein_lead and their open or lost deals to stage Kein Lead.",
    { slug: z.string(), values: z.record(z.unknown()) },
    req
  );
  tool(
    server,
    "crm_update_record",
    "Update record attribute values. Deal source_channel and loss_reason accept an option title or id. Sonstiges requires loss_reason_note. A stage change to lost returns LOSS_REASON_REQUIRED only when header X-CRM-Client: ui is set and loss_reason is missing; API and bots may omit the reason. first_reply_at is stamped by the first outbound message and should not be backfilled. People kontaktart accepts lead_kunde, bewerber, team_helfer, partner_vermittler, privat, spam_werbung (or the German label Lead/Kunde, Bewerber, Team/Helfer, Partner/Vermittler, Privat, Spam/Werbung, or the option id). A non-lead value moves that person's conversations to lane kein_lead and their open or lost deals to stage Kein Lead. Deals accept dokument_empfaenger: { anrede?: 'sie'|'du'|null, auftraggeber?: { anrede?: 'frau'|'herr'|'neutral'|null, name?: string|null, adresse?: string|null }|null, vertretenDurch?: { name?: string|null, rolle?: 'gesetzliche_betreuerin'|'gesetzlicher_betreuer'|'bevollmaechtigte'|'bevollmaechtigter'|'angehoerige'|'angehoeriger'|null }|null }. When auftraggeber.name is set, KV, AB, invoice, the status page and the signature page use that name and salutation, plus a line 'vertreten durch …'. The WhatsApp contact stays the linked person. anrede overrides the company default (Kottke du, otherwise Sie) for portal templates and confirmations. Omit a field or pass null to clear it.",
    {
      slug: z.string(),
      recordId: z.string(),
      values: z.record(z.unknown()),
    },
    req
  );
  tool(
    server,
    "crm_delete_record",
    "Delete a record permanently.",
    { slug: z.string(), recordId: z.string() },
    req
  );
  tool(
    server,
    "crm_query_records",
    "Filter/sort records or assert (find-or-create). Deal filters can use source_channel and loss_reason option ids.",
    {
      slug: z.string(),
      filter: z.record(z.unknown()).optional(),
      sorts: z.array(z.record(z.unknown())).optional(),
      limit: z.number().optional(),
      offset: z.number().optional(),
      mode: z.enum(["query", "assert"]).optional(),
      matchAttribute: z.string().optional(),
      matchValue: z.unknown().optional(),
      values: z.record(z.unknown()).optional(),
    },
    req
  );
  tool(
    server,
    "crm_get_record_related",
    "Related records for a record.",
    { slug: z.string(), recordId: z.string() },
    req
  );
  tool(
    server,
    "crm_get_record_activity",
    "Activity feed for a record.",
    { slug: z.string(), recordId: z.string() },
    req
  );

  tool(
    server,
    "crm_list_tasks",
    "List tasks. With no filters this returns the open, top-level tasks of the workspace. kind splits the two halves of the work model: 'projekt' tasks belong to a project, 'operativ' tasks are day-to-day work tagged with an area. Narrow further with projectId, phaseId, area ('angebot','auftrag','nachsorge','schaden','personal','fahrzeuge','beschaffung','buchhaltung','kunde','sonstiges'), status ('geplant','in_arbeit','erledigt'), overdue, dueWithinDays, or sprintId — 'active' for the running sprint, 'none' for the backlog, or a concrete sprint id. Subtasks are hidden by default; pass includeSubtasks true when you need every row, for example to count a project's real progress.",
    {
      showCompleted: z.boolean().optional(),
      kind: z.enum(["projekt", "operativ"]).optional(),
      projectId: z.string().optional(),
      phaseId: z.string().optional(),
      area: z.enum(OPERATIVE_AREA_VALUES).optional(),
      status: z.enum(["geplant", "in_arbeit", "erledigt"]).optional(),
      sprintId: z.string().optional(),
      overdue: z.boolean().optional(),
      dueWithinDays: z.number().optional(),
      includeSubtasks: z.boolean().optional(),
      limit: z.number().optional(),
      offset: z.number().optional(),
    },
    req
  );
  tool(
    server,
    "crm_get_task",
    "Get one task by id, enriched the same way crm_update_task's response is: assignees, linked records, projectId/phaseId, area, status, priority, dates and parentTaskId. crm_list_tasks caps at 200 rows and hides completed tasks and subtasks by default, so this is the way to read a task that list would filter out. Read it before an assigneeIds or recordIds update — both REPLACE the whole set on crm_update_task, and this is where you get the current list to merge.",
    { taskId: z.string() },
    req
  );
  tool(
    server,
    "crm_create_task",
    "Create a task. content is the title. Passing projectId makes it a project task — kind is forced to 'projekt' server-side, so you never need to send both. Leaving projectId out makes it operative work, and then area should be one of 'angebot','auftrag','nachsorge','schaden','personal','fahrzeuge','beschaffung','buchhaltung','kunde','sonstiges' or the task lands untagged in the operative list. phaseId must belong to projectId or the call is rejected. status is 'geplant','in_arbeit' or 'erledigt' and is kept in sync with the completion flag. priority is 'sehr_hoch','hoch','mittel' or 'niedrig'. recordIds links the task to CRM records, assigneeIds to workspace users. For a child of an existing task prefer crm_create_subtask, which inherits the parent's project and phase.",
    {
      content: z.string(),
      description: z.string().nullable().optional(),
      deadline: z.string().nullable().optional(),
      startDate: z.string().nullable().optional(),
      priority: z.enum(["sehr_hoch", "hoch", "mittel", "niedrig"]).optional(),
      status: z.enum(["geplant", "in_arbeit", "erledigt"]).optional(),
      kind: z.enum(["projekt", "operativ"]).optional(),
      projectId: z.string().nullable().optional(),
      phaseId: z.string().nullable().optional(),
      area: z.enum(OPERATIVE_AREA_VALUES).nullable().optional(),
      sprintId: z.string().nullable().optional(),
      parentTaskId: z.string().nullable().optional(),
      recordIds: z.array(z.string()).optional(),
      assigneeIds: z.array(z.string()).optional(),
    },
    req
  );
  tool(
    server,
    "crm_update_task",
    "Update a task. PATCH semantics — only the fields you pass change. status and isCompleted are two views of one thing and are always written together: status 'erledigt' completes the task and stamps completedAt, isCompleted false reopens it as 'in_arbeit'. Setting projectId switches the task to kind 'projekt'; clearing it with null makes it operative and drops phaseId, so pass an area in the same call. A phaseId must belong to the task's project. Subtasks follow their parent automatically. assigneeIds and recordIds REPLACE the whole set — call crm_get_task first and send the merged list, or you will silently unassign people.",
    {
      taskId: z.string(),
      content: z.string().optional(),
      description: z.string().nullable().optional(),
      isCompleted: z.boolean().optional(),
      deadline: z.string().nullable().optional(),
      startDate: z.string().nullable().optional(),
      priority: z.enum(["sehr_hoch", "hoch", "mittel", "niedrig"]).optional(),
      status: z.enum(["geplant", "in_arbeit", "erledigt"]).optional(),
      kind: z.enum(["projekt", "operativ"]).optional(),
      projectId: z.string().nullable().optional(),
      phaseId: z.string().nullable().optional(),
      area: z.enum(OPERATIVE_AREA_VALUES).nullable().optional(),
      sprintId: z.string().nullable().optional(),
      parentTaskId: z.string().nullable().optional(),
      recordIds: z.array(z.string()).optional(),
      assigneeIds: z.array(z.string()).optional(),
    },
    req
  );
  tool(server, "crm_delete_task", "Delete a task.", { taskId: z.string() }, req);

  tool(
    server,
    "crm_list_notes",
    "List notes. With recordId (and slug, default deals): the updates of that one record, newest first, each with source (mensch, bot, system) and authorName. Without recordId: all notes of the workspace, paginated.",
    { recordId: z.string().optional(), slug: z.string().optional(), limit: z.number().optional(), offset: z.number().optional() },
    req
  );
  tool(
    server,
    "crm_create_note",
    "Create a note on a record. It shows up as an update in the lead's Updates panel, marked as written by a bot. authorName is the name shown there (e.g. \"Grok Bot\"); without it the name of the API key is used.",
    {
      slug: z.string(),
      recordId: z.string(),
      title: z.string().optional(),
      content: z.string(),
      authorName: z.string().max(80).optional(),
    },
    req
  );
  tool(
    server,
    "crm_update_note",
    "Update a note.",
    {
      noteId: z.string(),
      title: z.string().optional(),
      content: z.string().optional(),
    },
    req
  );
  tool(server, "crm_delete_note", "Delete a note.", { noteId: z.string() }, req);

  tool(server, "crm_list_lists", "List curated lists.", empty, req);
  tool(server, "crm_get_list", "Get list metadata.", { listId: z.string() }, req);
  tool(
    server,
    "crm_list_entries",
    "List entries in a list.",
    {
      listId: z.string(),
      limit: z.number().optional(),
      offset: z.number().optional(),
    },
    req
  );
  tool(
    server,
    "crm_add_list_entry",
    "Add a record to a list.",
    {
      listId: z.string(),
      recordId: z.string(),
      values: z.record(z.unknown()).optional(),
    },
    req
  );

  tool(
    server,
    "crm_list_conversations",
    "List inbox conversations (default status=open, lane=lead). Each row includes kontaktart (lead_kunde, bewerber, team_helfer, partner_vermittler, privat, spam_werbung). lane=kein_lead is the non-lead inbox. kontaktart filters to one of those slugs.",
    {
      status: z.enum(["open", "resolved", "spam"]).optional(),
      lane: z.enum(["lead", "info", "spam", "review", "kein_lead", "all"]).optional(),
      kontaktart: z
        .enum(["lead_kunde", "bewerber", "team_helfer", "partner_vermittler", "privat", "spam_werbung"])
        .optional(),
      channelType: z.enum(["email", "whatsapp"]).optional(),
      channelAccountId: z.string().optional(),
      operatingCompanyRecordId: z.string().optional(),
      q: z.string().optional(),
      limit: z.number().optional(),
      excludeLane: z.string().optional(),
    },
    req
  );
  tool(
    server,
    "crm_get_conversation",
    "Get one conversation.",
    { conversationId: z.string() },
    req
  );
  tool(
    server,
    "crm_list_messages",
    "List messages in a conversation.",
    { conversationId: z.string(), limit: z.number().optional() },
    req
  );
  tool(
    server,
    "crm_update_conversation_status",
    "Set conversation status, Kontaktart, and/or lane. status stays optional when kontaktart or lane is sent. kontaktart: lead_kunde | bewerber | team_helfer | partner_vermittler | privat | spam_werbung (German labels work too). A non-lead Kontaktart sets lane to kein_lead and the linked deal stage to Kein Lead. lane: lead | info | spam | review | kein_lead.",
    {
      conversationId: z.string(),
      status: z.enum(["open", "resolved", "spam"]).optional(),
      kontaktart: z
        .enum(["lead_kunde", "bewerber", "team_helfer", "partner_vermittler", "privat", "spam_werbung"])
        .optional(),
      lane: z.enum(["lead", "info", "spam", "review", "kein_lead"]).optional(),
    },
    req
  );
  tool(
    server,
    "crm_link_conversation_deal",
    "Link conversation to a deal.",
    { conversationId: z.string(), dealRecordId: z.string() },
    req
  );
  tool(
    server,
    "crm_suggest_reply",
    "AI suggested reply for a conversation.",
    { conversationId: z.string() },
    req
  );
  tool(server, "crm_inbox_unread_count", "Unread inbox count.", empty, req);
  tool(server, "crm_list_channel_accounts", "Connected channel accounts.", empty, req);

  tool(
    server,
    "crm_get_deal_insights",
    "Deal insights.",
    { recordId: z.string() },
    req
  );
  tool(
    server,
    "crm_get_deal_lifecycle",
    "Deal lifecycle state.",
    { recordId: z.string() },
    req
  );
  tool(server, "crm_get_deal_profit", "Deal profit breakdown. Without a key that has „Lohn und Geld“, employee costs come only as a total (no byPerson).", { recordId: z.string() }, req);
  tool(
    server,
    "crm_list_deal_documents",
    "Deal documents.",
    { recordId: z.string() },
    req
  );
  tool(
    server,
    "crm_get_deal_quotation",
    "Deal quotation data.",
    { recordId: z.string() },
    req
  );
  tool(
    server,
    "crm_get_calculation",
    "Calculation versions of a deal (drafts and locked). Without version: list; with version: inputs with source, overrides with reason, cost lines with formula, margin, price, package prices, KV items.",
    { recordId: z.string(), version: z.number().int().min(1).optional() },
    req
  );
  tool(
    server,
    "crm_list_deal_payments",
    "Deal payments.",
    { recordId: z.string() },
    req
  );
  tool(
    server,
    "crm_get_customer_link",
    "Customer portal link for a deal.",
    { dealRecordId: z.string() },
    req
  );

  // ── Deal context ────────────────────────────────────────────────────────
  tool(
    server,
    "crm_get_deal_auftrag",
    "Auftrag / lead context for a deal: customer name, both addresses, move date, floors, elevator, inventory notes, operating company, plus open customer questions. This is the source of truth for document fields — read it before generating an AB or invoice.",
    { recordId: z.string() },
    req
  );
  tool(
    server,
    "crm_list_deal_attachments",
    "METADATA ONLY for the attachments on a deal (customer-sent apartment photos etc.): id, fileName, mimeType, fileSize, createdAt, conversationId, messageId. It never returns file bytes. To actually SEE a photo call crm_get_attachment({ id }) — do NOT try crm_api on /api/v1/inbox/attachments/{id}/content, that route streams raw binary. Pass image ids to crm_generate_document as imageAttachmentIds to put them in a PDF.",
    { recordId: z.string() },
    req
  );
  tool(
    server,
    "crm_get_attachment",
    "Fetch ONE inbox attachment WITH its bytes — this is how you look at a customer photo. Kottke quotes a fixed price from photos, so read the kitchen, the volume and anything needing dismantling here rather than guessing from the file name. By default (format 'image') the pixels come back as an MCP image content block a vision model renders directly, with metadata as text alongside. format 'base64' returns contentBase64 in the JSON instead (use it if your client cannot render image blocks), 'both' returns both. Non-image types (PDF, audio) always come back as base64 with an explanatory hint, never as HTML. maxBytes caps how many bytes one result may carry in any form (default and hard ceiling 3 MB — a buffered JSON body cannot hold more); over it no bytes are inlined and the result says so. Every customer photo in production fits: the largest is 2.4 MB, the median ~250 KB. Bigger files (mail PDFs, videos) must be streamed from /api/v1/inbox/attachments/{id}/content in a browser session. Pass recordId to assert the attachment belongs to that deal. Auth required; another workspace's id is a 404.",
    {
      id: z.string(),
      recordId: z.string().optional(),
      format: z.enum(["image", "base64", "both"]).optional(),
      maxBytes: z.number().optional(),
    },
    req
  );
  tool(
    server,
    "crm_get_deal_inventory",
    "Inventory / furniture list captured for a deal.",
    { recordId: z.string() },
    req
  );
  tool(
    server,
    "crm_update_deal_inventory_item",
    "Update one inventory row on a deal. recordId and itemId are required. Only the fields you pass change. moveFlag and needsPhoto are booleans. quantity is an integer of at least 1. name is a non-empty string. dismantlingOwner and assemblyOwner, or the German aliases abbau and aufbau, are company, customer or none. company means we dismantle or assemble that piece, customer means the customer does it, none means it is not part of the job. Pass the English field or the German alias, not both with different values. An invalid value rejects the whole update and writes nothing. Setting either owner to company also marks the row as needing disassembly. Every accepted change stamps source operator and recalculates the deal, so Abbau and Aufbau flow into the quotation. Once a quotation of this deal was sent, a bot gets 409 AENDERUNG_NUR_MENSCH: propose the change with crm_propose_offer_change instead.",
    {
      recordId: z.string(),
      itemId: z.string(),
      moveFlag: z.boolean().optional(),
      needsPhoto: z.boolean().optional(),
      quantity: z.number().optional(),
      name: z.string().optional(),
      dismantlingOwner: z.enum(["company", "customer", "none"]).optional(),
      assemblyOwner: z.enum(["company", "customer", "none"]).optional(),
      abbau: z.enum(["company", "customer", "none"]).optional(),
      aufbau: z.enum(["company", "customer", "none"]).optional(),
    },
    req
  );
  tool(
    server,
    "crm_get_deal_package_options",
    "Offer package options configured for this deal.",
    { recordId: z.string() },
    req
  );
  tool(
    server,
    "crm_get_deal_offer_packages",
    "Offer packages available to this deal's operating company.",
    { recordId: z.string() },
    req
  );
  tool(
    server,
    "crm_get_deal_date_offers",
    "Alternative move-date offers for a deal.",
    { recordId: z.string() },
    req
  );

  // ── Quotation writes ────────────────────────────────────────────────────
  tool(
    server,
    "crm_update_deal_package_options",
    "Replace the per-deal package options (Basis/Komfort/Premium etc. with deal-specific price) shown to the customer on Stage 1 of the portal. PUT semantics — replaces the full set for this deal; pass an empty options array to clear. At most 6 options. Each option needs a non-empty displayName and a non-negative integer priceCents; catalogueSlug (e.g. 'basic'/'komfort'/'premium' from crm_get_deal_offer_packages) is optional and only used to link back to the company catalogue. When at least one option exists for the deal, the customer portal renders these instead of the operating company's generic offer-packages catalogue.",
    {
      recordId: z.string(),
      options: z.array(
        z.object({
          catalogueSlug: z.string().nullable().optional(),
          displayName: z.string(),
          shortDescription: z.string().nullable().optional(),
          priceCents: z.number(),
          includedItems: z.array(z.string()).optional(),
          excludedItems: z.array(z.string()).optional(),
          addableItems: z.array(z.string()).optional(),
          note: z.string().nullable().optional(),
          isRecommended: z.boolean().optional(),
        })
      ),
    },
    req
  );
  tool(
    server,
    "crm_update_deal_quotation",
    "Deprecated: writes the quotation without a calculation version; the KV loses its link to the calculation. Prefer crm_override_calculation + crm_lock_calculation_version. Refused for bots once a quotation from a calculation version was sent (409 ANGEBOT_VERSCHICKT; use crm_propose_offer_change). Being switched off: every call is counted, and once writing is locked (QUOTATION_PUT_STUFE=sperren) this tool writes nothing and answers QUOTATION_PUT_GONE; use crm_update_quotation_details for validity, notes, summary, payment method and service type. Replace a deal's quotation (PUT semantics — omitted fields are cleared, so read crm_get_deal_quotation first and merge). Saving also mints the customer portal link and anchors the scope baseline. ALWAYS pass serviceType: 'move' (Umzug), 'kitchen_installation' (Küchenmontage), 'clearance' (Entrümpelung) or 'clearance_move' (Entrümpelung + Umzug). It drives the customer portal wording, the logo and the Widerruf rules. Omitted, a stored service stays; a new quotation is guessed from its text and otherwise becomes 'move'.",
    {
      recordId: z.string(),
      isVariable: z.boolean().optional(),
      fixedPrice: z.string().nullable().optional(),
      notes: z.string().nullable().optional(),
      depositRequiredCents: z.number().nullable().optional(),
      paymentMethodPreference: z
        .enum(["bank_transfer", "paypal", "cash", "card"])
        .nullable()
        .optional(),
      validUntil: z.string().nullable().optional(),
      summary: z.string().nullable().optional(),
      showStandardInclusions: z.boolean().optional(),
      selectedPackageSlug: z.string().nullable().optional(),
      calculationAssumptions: z.record(z.unknown()).nullable().optional(),
      lineItems: z.array(z.record(z.unknown())).optional(),
      discount: z
        .object({
          label: z.string().nullable().optional(),
          amount: z.union([z.string(), z.number()]).nullable().optional(),
        })
        .nullable()
        .optional(),
      serviceType: z.enum(["move", "kitchen_installation", "clearance", "clearance_move"]).optional(),
    },
    req
  );
  tool(
    server,
    "crm_override_calculation",
    "Override one value of a calculation version and recalculate it in the Rechner. grund (reason) is required and must not be empty. wert null takes an earlier override back. By art: eingabe — key volumen (m³ > 0), beladen.etage / entladen.etage (−5..60, one decimal), beladen.aufzug / entladen.aufzug (keiner|klein|gross), beladen.tragweg / entladen.tragweg (metres), halteverbot.beladen / halteverbot.entladen (true|false), umzugskartons (moving boxes the customer packs, count; volume and carrying time only), einpacken (boxes our team packs = packing service, count; also counted as moving volume), zimmer (1..30), wohnflaeche (m²), fahrt.anfahrt_min / fahrt.strecke_min / fahrt.rueckfahrt_min (minutes, override Google), fahrt.*_km, hebel.montage / hebel.kueche (false switches the service off; not with packages), for auftragsart entruempelung only (ignored for a move and for kitchen assembly): hebel.sondermuell, hebel.sondermuell_pauschale, hebel.elektro, hebel.keller, hebel.dachboden, hebel.garage, hebel.trageweg, hebel.besenrein, hebel.boden, hebel.wertanrechnung (true or false, default off), sondermuell.stueck and elektro.stueck (count 0 to 500), trageweg.stockwerke (floors without a lift, 0 to 60; empty uses the loading floor when there is no lift), besenrein.qm and boden.qm (square metres, 0 to 5000; 0 keeps the lump sum for the final clean, floor covering needs square metres), wertanrechnung.betrag (euro credit, reduces the total, the total never goes below 0), preis.sondermuell, preis.sondermuell_pauschale, preis.elektro, preis.bereich, preis.trageweg, preis.besenrein, preis.besenrein_qm, preis.boden (euro unit price for this deal; empty keeps the central default), team (1..20), termin (YYYY-MM-DD); the old key kartons means umzugskartons; zeile — key is a cost line key from crm_get_calculation (e.g. halteverbot, personal.arbeit, gemeinkosten), wert the amount in € ≥ 0; marge — key marge, wert percent 0..90 (normal 30..60; outside only when the owner explicitly agreed a price); satz — key arbeit or fahrt, wert €/h; zeitposten — key your own id, wert {bezeichnung, minuten}; material_frei — key your own id, wert {bezeichnung, betrag}; position — key the inventory item name, wert {groessenklasse?, volumenCbm?, gewichtKg?} per piece for items without catalogue match. Overriding a locked version writes into the current draft (created if needed). Once a quotation of this deal was sent (KV PDF stored or sent), a bot gets 409 AENDERUNG_NUR_MENSCH: propose the change with crm_propose_offer_change instead. The author comes from the signed-in user and is never an argument.",
    {
      recordId: z.string(),
      version: z.number().int().min(1),
      art: z.enum(["eingabe", "zeile", "marge", "satz", "zeitposten", "material_frei", "position"]),
      key: z.string(),
      wert: z.unknown(),
      grund: z.string(),
      fotoRef: z.string().optional(),
    },
    req
  );
  tool(
    server,
    "crm_lock_calculation_version",
    "Lock a calculation version and write the deal quotation and its line items from that version. Refused after customer acceptance (409 KVA_ACCEPTED), for deals with package options, for hourly quotations when called by a bot, and while the Rechner result is missing. Once a quotation of this deal was sent (KV PDF stored or sent), a bot may not lock a new version (409 AENDERUNG_NUR_MENSCH): propose the change with crm_propose_offer_change instead. Set bestaetigtSpanne to true to confirm locking when the calculation is a price range (for example unknown floor).",
    {
      recordId: z.string(),
      version: z.number().int().min(1),
      bestaetigtSpanne: z.boolean().optional(),
    },
    req
  );
  tool(
    server,
    "crm_get_offer_change",
    "Read the state of changing an already sent quotation (Plan 16): the binding locked version (sent, accepted), the running change draft, the proposal list (source chat, eingabe, bot, foto; status offen, uebernommen, verworfen), the comparison old to new (parts, assembly, inputs, volume, team, hours, price, margin, origin per line) and the draft message to the customer. Read only.",
    { recordId: z.string() },
    req
  );
  tool(
    server,
    "crm_propose_offer_change",
    "Propose changes to an already sent quotation (Plan 16). Writes ONLY proposals into the change list of the deal (creating the next draft version from the binding locked version if needed); a human ticks them, applies them and locks the new version. Never changes the sent quotation, never locks, never messages the customer. Use this instead of crm_update_deal_quotation or crm_lock_calculation_version once a quotation was sent. aenderungen is a list of objects with art and fields: teil_hinzu {name, menge?, groesse? klein|mittel|gross|sperrig}; teil_weg {name}; teil_menge {name, menge}; montage {name, abbau?, aufbau?: wir|kunde|nicht_noetig}; halteverbot {seite: beladen|entladen, an: boolean}; etage {seite, etage}; aufzug {seite, aufzug: keiner|klein|gross}; tragweg {seite, meter}; termin {datum? YYYY-MM-DD, text} (note only, nothing is rebooked); kartons {anzahl} (boxes the customer packs); einpacken {anzahl} (our packing service, 0 = off); posten_hinzu {bezeichnung, minuten | betrag}; posten_weg {hebel: montage|halteverbot|einpacken|kueche}; hinweis {text} (for the customer message); each may carry zitat (the customer's sentence). Names of existing parts must match the inventory (crm_get_deal_inventory). Anything that does not fit becomes 'unklar' with the original text. Prices, discounts and margins cannot be proposed.",
    {
      recordId: z.string(),
      aenderungen: z.array(z.record(z.unknown())).min(1).max(40),
      zitat: z.string().max(300).optional(),
    },
    req
  );
  tool(
    server,
    "crm_render_kv_from_version",
    "Render the Kostenvoranschlag from a calculation version. copy may replace intro, closing and remarks.",
    {
      recordId: z.string(),
      version: z.number().int().min(1),
      copy: z
        .object({
          intro: z.string().optional(),
          closing: z.string().optional(),
          remarks: z.string().optional(),
        })
        .optional(),
    },
    req
  );
  tool(
    server,
    "crm_update_quotation_details",
    "Change only the non-price details of a deal's existing quotation: validUntil (YYYY-MM-DD or null), notes (internal), summary (customer-facing description), paymentMethodPreference, showStandardInclusions and serviceType ('move', 'kitchen_installation', 'clearance', 'clearance_move'). Price, line items and the link to the calculation version stay untouched; prices change only through crm_override_calculation + crm_lock_calculation_version. Needs a quotation (404 otherwise: lock a calculation version first). After customer acceptance only notes may change (409 KVA_ACCEPTED). Texts up to 4000 characters; unknown fields are refused.",
    {
      recordId: z.string(),
      validUntil: z.string().nullable().optional(),
      notes: z.string().nullable().optional(),
      summary: z.string().nullable().optional(),
      serviceType: z.enum(SERVICE_TYPES).optional(),
      paymentMethodPreference: z
        .enum(["bank_transfer", "paypal", "cash", "card"])
        .nullable()
        .optional(),
      showStandardInclusions: z.boolean().optional(),
    },
    req
  );
  tool(
    server,
    "crm_set_deal_anzahlung",
    "Set only the Anzahlung (deposit in cents) and payment method on a deal's quotation, leaving the rest of the quotation untouched.",
    {
      recordId: z.string(),
      depositRequiredCents: z.number().nullable().optional(),
      paymentMethodPreference: z
        .enum(["bank_transfer", "paypal", "cash", "card"])
        .nullable()
        .optional(),
    },
    req
  );

  // ── Documents ───────────────────────────────────────────────────────────
  tool(
    server,
    "crm_get_deal_document",
    "Fetch one stored deal document (a rendered KV/AB/RE PDF). Returns { _binary: true, mimeType, byteLength, fileName, contentBase64 } — decode contentBase64 to get the file. For customer photos from the inbox use crm_get_attachment instead.",
    { recordId: z.string(), documentId: z.string() },
    req
  );
  tool(
    server,
    "crm_generate_document",
    "Start a PDF render on the crm-tools VPS and return { job_id }. Async: poll crm_get_document_job until status=done, then crm_store_document_job to attach it to the deal. For a Kostenvoranschlag set params.document_type to 'KV' (store type quotation). Also supports AB and RE. params: { firma: 'kottke'|'ceylan', document_type: 'KV'|'AB'|'RE', service_type?: 'move'|'kitchen_installation'|'clearance'|'clearance_move' (clearance = Entrümpelung, mit Widerrufsrecht im Portal, eigenes PDF-Layout mit einem Einsatzort = auftrag.strecke_von, kein strecke_nach nötig; bei Entrümpelung service_type immer mitsenden; clearance_move = Entrümpelung + Umzug, rechtlich ein Umzug, PDF im Umzugs-Layout), kunde: {vorname,nachname,adresse,email}, auftrag: {strecke_von,strecke_nach,datum,volumen,besonderheiten}, preise: {...}, document_details?: {serviceType, kitchen, services, inventory, cardAgreed, restzahlung}, anweisung? }. Prices and paid amounts are rebuilt server-side from the deal quotation and payments. The kunde name is re-derived from the linked person. renderer defaults to vps. Pass renderer \"crm\" (or params.renderer) to render with the CRM template instead and store the PDF immediately. That template picks the KV/AB/RE wording from the quotation service type and the deal (Umzug, Fernumzug, Entrümpelung, Küchenmontage, Transport, Klaviertransport, Beiladung, Einlagerung or sonstige Leistung) and from the Sie/du register on the conversation and the deal. optional copy or params.document_copy is { intro, closing, remarks } plain text: those three replace the matching default and do not change prices. The remaining balance is due on the moving day, right after the move (on the job day for any other service). Do not write a term of N days, zahlbar binnen, or auf Rechnung in the copy. How the remaining balance is paid on site is set by document_details.restzahlung (Kottke VPS template, KV and AB): {art:'bar'} all cash to the crew, {art:'echtzeit'} instant transfer while the crew is on site, {art:'bar_echtzeit', barEur} that amount cash and the rest by instant transfer; null for the default (cash or instant transfer); omit to keep the value stored on the quotation. A value passed here only affects this PDF; the stored value (portal, later AB) is set in the CRM document dialog. There is no later payment term. The VPS PDF template itself is not in this repository. notifyCustomer defaults to false on that path. For Kottke (firma kottke or operating company 5af07382-33b5-4538-a6d5-017132543ac4), renderer crm at the top level or params.renderer is rejected with: Für Kottke nur VPS-Template: crm_generate_document ohne renderer. Omit renderer, or pass renderer vps, and the VPS job starts unchanged. Ceylan may still pass renderer crm.",
    {
      recordId: z.string(),
      params: z.record(z.unknown()),
      skill: z
        .enum(["rechnungen-und-auftragsbestaetigungen", "auftragsanweisung"])
        .optional(),
      imageAttachmentIds: z.array(z.string()).optional(),
      renderer: z.enum(["vps", "crm"]).optional(),
      documentType: z.enum(["KV", "AB", "RE"]).optional(),
      copy: z.record(z.unknown()).optional(),
      notifyCustomer: z.boolean().optional(),
      dueDate: z
        .string()
        .optional()
        .describe("CRM renderer RE only. ISO YYYY-MM-DD. Omitted means the move date, or the invoice date when the invoice is issued on or after the move day. A later day is not used."),
    },
    req
  );
  tool(
    server,
    "crm_get_document_job",
    "Poll a document render job started by crm_generate_document.",
    { jobId: z.string() },
    req
  );
  tool(
    server,
    "crm_upload_deal_document",
    "Upload an existing file onto a deal as a deal document, for example a hand-corrected invoice PDF. Posts JSON to POST /api/v1/deals/{recordId}/documents with fileName, documentType, contentBase64, optional mimeType (default application/pdf) and optional notifyCustomer (default false). documentType is one of quotation, order_confirmation, invoice, payment_confirmation, worker_instructions. contentBase64 is standard base64; a data-URL prefix is stripped. Decoded size must be at most 3 MB (3145728 bytes) so the base64 body stays under Vercel's ~4.5 MB request limit; above that the call errors and stores nothing. The 10 MB application cap is also enforced. Customer-facing effects of the stored row, which this tool cannot turn off: quotation is shown in the customer portal as the Kostenvoranschlag when it is the current or accepted PDF, and it does not unlock stage 2. order_confirmation is published on the portal and unlocks stage 2 only when the customer would otherwise still be on stage 1 and no Anzahlung is required or the Anzahlung is already paid. invoice is published on the portal and forces stage 4. payment_confirmation and worker_instructions are internal: they are not published on the customer portal and do not change the stage. Messages: this tool sends no WhatsApp and no email unless notifyCustomer is true. That opt-in runs the existing portal notifier only for order_confirmation (ab_ready) and invoice (invoice_ready): WhatsApp into an existing thread, otherwise a transactional email, and only when workspace setting portal_notifications_enabled is on. quotation, payment_confirmation and worker_instructions never notify. Storing an invoice sets rechnung_faellig_am to the move date, or to the invoice date when the invoice is issued on or after the move day, for every company. A later dueDate is not used. The remaining balance is due on the moving day, right after the move.",
    {
      recordId: z.string().describe("Deal record UUID"),
      fileName: z.string().describe("Stored file name, e.g. RE-korrigiert.pdf"),
      documentType: z
        .enum([
          "quotation",
          "order_confirmation",
          "invoice",
          "payment_confirmation",
          "worker_instructions",
        ])
        .describe(
          "quotation, order_confirmation, invoice, payment_confirmation, or worker_instructions"
        ),
      mimeType: z
        .string()
        .optional()
        .describe("Defaults to application/pdf when omitted or blank"),
      contentBase64: z
        .string()
        .describe("Standard base64 of the file. A data-URL prefix is stripped."),
      notifyCustomer: z
        .boolean()
        .optional()
        .describe(
          "Default false. true opts in to the portal WhatsApp/email notifier for order_confirmation and invoice only."
        ),
      dueDate: z
        .string()
        .optional()
        .describe(
          "Invoice only. ISO YYYY-MM-DD. Omitted means the move date, or the invoice date when the invoice is issued on or after the move day. A later day is not used."
        ),
    },
    req
  );
  tool(
    server,
    "crm_upload_deal_photo",
    "Upload one image onto a deal without sending it to the customer. Posts JSON to POST /api/v1/deals/{dealId}/photos with filename, contentType and dataBase64. contentType must be image/jpeg, image/png, image/webp, image/gif, image/heic or image/heif (image/jpg is accepted as jpeg); the decoded bytes must match that image type, and a non-image is rejected and not stored. dataBase64 is standard base64; a data-URL prefix is stripped. Decoded size must be at most 3 MB (3145728 bytes) so the base64 body stays under Vercel's ~4.5 MB request limit; above that the call errors and stores nothing. The photo is stored on the deal itself, including when the deal has no chat, and appears on the deal (Medien tab and the deal photo step) marked internal and customerVisible false. It is not a portal upload, so it does not appear in the customer status portal under Ihre Fotos, and the public attachment URL does not serve it. A SHA-256 match of an image already on the deal is skipped and nothing new is stored. This tool sends no WhatsApp, no email and creates no inbox message, and nothing is sent to the bridge. A later customer chat leaves the photo on the deal.",
    {
      dealId: z.string().describe("Deal record UUID"),
      filename: z.string().describe("Stored file name, e.g. kuche.jpg"),
      contentType: z
        .string()
        .describe("Image mime type: image/jpeg, image/png, image/webp, image/gif, image/heic or image/heif"),
      dataBase64: z
        .string()
        .describe("Standard base64 of the image. A data-URL prefix is stripped."),
    },
    req
  );
  tool(
    server,
    "crm_render_document",
    "Render a KV, AB or RE PDF with the CRM template and store it on the deal. This opts into the new renderer; crm_generate_document without renderer still starts the VPS job. documentType is KV, AB or RE. Prices, positions, deposit, validity and payment method come only from the stored quotation; an AB uses the accepted snapshot when one exists. Customer, addresses and the service date come from the deal. The default intro, closing and payment-due sentence follow the service (quotation service type, lead type, one-off transport, piano or storage) and the Sie/du register from the conversation and the deal. The remaining balance is due on the moving day, right after the move (on the job day for any other service). There is no term of N days and no auf Rechnung. Quotation notes are never printed. Optional copy or document_copy is { intro, closing, remarks } as plain text, at most 4000 characters each: those replace the matching default and do not change prices. notifyCustomer defaults to false, so this sends no WhatsApp and no email. Returns the stored deal document and templateVersion. Kottke (firma kottke, operating company 5af07382-33b5-4538-a6d5-017132543ac4) is rejected for every documentType with: Für Kottke nur VPS-Template: crm_generate_document ohne renderer. Use crm_generate_document without a renderer so the VPS template runs. Ceylan and every other company are unchanged.",
    {
      recordId: z.string(),
      documentType: z.enum(["KV", "AB", "RE"]),
      copy: z.record(z.unknown()).optional(),
      document_copy: z.record(z.unknown()).optional(),
      notifyCustomer: z.boolean().optional(),
      dueDate: z
        .string()
        .optional()
        .describe("RE only. ISO YYYY-MM-DD. Omitted means the move date, or the invoice date when the invoice is issued on or after the move day. A later day is not used."),
    },
    req
  );
  tool(
    server,
    "crm_preview_document",
    "HTML preview of the CRM template for a KV, AB or RE. Does not store a file and does not message the customer. documentType is KV, AB or RE. The preview shows the service-specific default text (Umzug, Entrümpelung, Küchenmontage, Transport, Klaviertransport, Beiladung, Einlagerung or sonstige Leistung), the Sie/du greeting, and the payment-due sentence. The remaining balance is due on the moving day, right after the move (on the job day for any other service). Optional copy or document_copy is { intro, closing, remarks } as plain text and replaces that default. Prices come from the stored quotation and quotation notes are never included. Returns { html, templateVersion, fileName, documentType }. Kottke (firma kottke, operating company 5af07382-33b5-4538-a6d5-017132543ac4) is rejected with: Für Kottke nur VPS-Template: crm_generate_document ohne renderer. This preview uses the CRM template. Ceylan and every other company are unchanged.",
    {
      recordId: z.string(),
      documentType: z.enum(["KV", "AB", "RE"]),
      copy: z.record(z.unknown()).optional(),
      document_copy: z.record(z.unknown()).optional(),
    },
    req
  );
  tool(
    server,
    "crm_store_document_job",
    "Attach a finished render job's PDF to a deal as a document. Sends only jobId + recordId — the server pulls the PDF from the render VPS and writes it in-process (do not upload PDF bytes). Application cap 10 MB; larger jobs stay on the VPS download URL. documentType is deduced from the filename (KV- → quotation, AB- → order_confirmation, RE- → invoice, AW- → worker_instructions) when omitted. Storing an order_confirmation or invoice notifies the customer portal. Kostenvoranschlag stores as quotation and does not unlock portal Stage 2. Storing an invoice sets rechnung_faellig_am to the move date, or to the invoice date when the invoice is issued on or after the move day, for every company. A later dueDate is not used. The remaining balance is due on the moving day, right after the move.",
    {
      jobId: z.string(),
      recordId: z.string(),
      documentType: z
        .enum([
          "quotation",
          "order_confirmation",
          "invoice",
          "payment_confirmation",
          "worker_instructions",
        ])
        .optional(),
      dueDate: z
        .string()
        .optional()
        .describe("Invoice only. ISO YYYY-MM-DD. Omitted means the move date, or the invoice date when the invoice is issued on or after the move day. A later day is not used."),
    },
    req
  );

  tool(server, "crm_list_employees", "List employees. saldoTotal (Kontostand je Person) only with a key that has „Lohn und Geld“.", empty, req);
  tool(server, "crm_get_financial_overview", "Financial overview. Without a key that has „Lohn und Geld“, wages per person (employeeBalances) and private transactions are left out; totals stay.", empty, req);
  tool(
    server,
    "crm_list_financial_bookings",
    "Financial bookings.",
    { limit: z.number().optional(), offset: z.number().optional() },
    req
  );

  tool(
    server,
    "crm_stats_overview",
    "CRM statistics overview. Lead counts, win rate and moves include only Kontaktart lead_kunde. nonLeadsByMonth counts the other Kontaktarten per month. Revenue is unchanged.",
    empty,
    req
  );
  tool(
    server,
    "crm_stats_pipeline",
    "Pipeline statistics for lead_kunde deals. Stage Kein Lead is omitted and does not count as lost.",
    empty,
    req
  );
  tool(
    server,
    "crm_stats_operations",
    "Operations statistics. Move counts exclude deals whose Kontaktart is not lead_kunde and deals in stage Kein Lead.",
    empty,
    req
  );
  tool(
    server,
    "crm_stats_team",
    "Team statistics. Deal and new-lead counts per owner include only lead_kunde.",
    empty,
    req
  );
  tool(server, "crm_operations_board", "Operations board data.", empty, req);
  tool(
    server,
    "crm_list_calendar_events",
    "List move and appointment calendar events for a date range. from and to are YYYY-MM-DD in Europe/Berlin. Excludes lost and cancelled stages unless includeClosed is true. companyIds and stageIds are optional comma-separated ids.",
    {
      from: z.string(),
      to: z.string(),
      companyIds: z.string().optional(),
      stageIds: z.string().optional(),
      includeClosed: z.boolean().optional(),
    },
    req
  );

  tool(server, "crm_list_members", "Workspace members.", empty, req);
  tool(
    server,
    "crm_list_notifications",
    "Notifications.",
    { unreadOnly: z.boolean().optional(), limit: z.number().optional() },
    req
  );
  tool(server, "crm_list_operating_companies", "Operating companies.", empty, req);

  tool(server, "crm_list_agent_drafts", "AI agent drafts.", empty, req);
  tool(server, "crm_get_agent_settings", "AI agent settings.", empty, req);
  tool(
    server,
    "crm_create_agent_draft",
    "Create a PENDING agent draft for human approval (never sends). Pass conversationId for replies; dealRecordId suffices for first_contact. One live pending draft per (deal, messageClass) — a 409 'draft_exists' returns the existingDraftId. Drafts expire after 72h. source: 'grok-bot' (hosted) or 'grok-vps'. To approve, dismiss, or mark a draft taken, use crm_update_agent_draft.",
    {
      conversationId: z.string().optional(),
      dealRecordId: z.string().optional(),
      messageClass: z.enum([
        "reply",
        "slot_question",
        "ack",
        "followup",
        "first_contact",
        "handoff_ack",
      ]),
      draftText: z.string(),
      reasoning: z.string().optional(),
      mode: z.string().optional(),
      source: z.string().optional(),
      modelTag: z.string().optional(),
      idempotencyKey: z.string().optional(),
      expiresInHours: z.number().optional(),
    },
    req
  );
  tool(
    server,
    "crm_update_agent_draft",
    "Update one AI agent draft. draftId is required. action approve_and_send claims a pending draft, re-checks the send-time gate and the price filter, then sends. Pass humanApproved true when a human explicitly approved (optional approvedBy and note are stored on the draft and in the audit log). humanApproved lifts only the auto-send gates human_owned and ai_paused; it does not clear ai_paused or human_owned on the conversation or deal. price_leak, expired, not_pending, stale (the customer wrote again after the draft was made; the draft is then closed and the next agent run drafts a new answer. A finalText passed with this approval skips the check and sends that text; after stale, a retry returns not_pending, so send your own reply with crm_send_conversation_message), and session or send errors still block. no_proactive_consent stays blocking unless overrideConsent true is also set together with humanApproved; that consent override is stored and logged, and overrideConsent alone does nothing. action dismiss closes a pending draft, or a send_uncertain one, without sending. action mark_taken and mark_sent_manually close a pending draft as superseded without sending (use after a human already replied). dismiss and mark_taken are idempotent: an already closed draft returns updated true. approve_and_send also accepts optional attachments, each either inline {filename, contentType, dataBase64} (decoded at most 3 MB) or {dealDocumentId} read from deal storage, plus bodyDelivery caption or separate and idempotencyKey. Attachments go out as WhatsApp documents on the in-house Baileys bridge only. They do not lift price_leak, consent, humanApproved or any other gate; the text is still price-filtered before anything is sent.",
    {
      draftId: z.string(),
      action: z.enum([
        "approve_and_send",
        "dismiss",
        "dismissed",
        "mark_taken",
        "mark_sent_manually",
        "taken",
      ]),
      finalText: z.string().optional(),
      humanApproved: z.boolean().optional(),
      approvedBy: z.string().optional(),
      note: z.string().optional(),
      overrideConsent: z.boolean().optional(),
      attachments: z.unknown().optional(),
      bodyDelivery: z.enum(["caption", "separate"]).optional(),
      idempotencyKey: z.string().optional(),
    },
    req
  );
  tool(
    server,
    "crm_send_conversation_message",
    "Send a message on an existing inbox conversation. conversationId is required. body is the text and may be empty when attachments are present. Optional attachments are WhatsApp documents through the in-house Baileys bridge only. Each attachment is either inline {filename, contentType, dataBase64} or {dealDocumentId}. dataBase64 is standard base64, a data-URL prefix is stripped, and the decoded file must be at most 3 MB (3145728 bytes). A larger PDF must already be stored on the deal and passed as dealDocumentId so the server reads it from storage. bodyDelivery is caption (text on the first document, at most 1024 characters) or separate (its own text message). When bodyDelivery is omitted, a short or empty body is the caption and a longer body is sent as a separate text. idempotencyKey is 1 to 200 characters of letters, digits, dot, colon, underscore or hyphen and returns the earlier send instead of delivering again. The same document bytes to the same conversation are also skipped for 10 minutes. WABA, email and OpenClaw reject attachments with BAILEYS_DOCUMENTS_ONLY. A successful send pauses the AI on that thread, supersedes pending drafts, and marks the deal human-owned, the same as a text reply.",
    {
      conversationId: z.string(),
      body: z.string().optional(),
      attachments: z.unknown().optional(),
      bodyDelivery: z.enum(["caption", "separate"]).optional(),
      idempotencyKey: z.string().optional(),
    },
    req
  );
  tool(
    server,
    "crm_send_baileys_message",
    "Open or reuse a personal WhatsApp conversation on an in-house Baileys channel and send a first message. channelAccountId and toPhone are required. body is optional when attachments are present. customerName and dealRecordId are optional. Attachments are WhatsApp documents: inline {filename, contentType, dataBase64} or {dealDocumentId}. dealDocumentId is read from that deal, so dealRecordId is required for it. Inline dataBase64 must decode to at most 3 MB; larger PDFs are stored on the deal first. bodyDelivery caption or separate matches crm_send_conversation_message, and a caption longer than 1024 characters is rejected. idempotencyKey and a 10-minute identical-document dedupe stop a double send. A successful send supersedes pending drafts on the new conversation and on dealRecordId.",
    {
      channelAccountId: z.string(),
      toPhone: z.string(),
      body: z.string().optional(),
      customerName: z.string().optional(),
      dealRecordId: z.string().optional(),
      attachments: z.unknown().optional(),
      bodyDelivery: z.enum(["caption", "separate"]).optional(),
      idempotencyKey: z.string().optional(),
    },
    req
  );

  // ── Projekte ────────────────────────────────────────────────────────────
  tool(
    server,
    "crm_list_projects",
    "List projects with their aggregated stats block (task counts, progress percentage, budget planned vs spent, open risks by severity). Filter with status ('geplant'|'aktiv'|'pausiert'|'abgeschlossen'|'abgebrochen'), category (a PROJECT_CATEGORIES value such as 'vertrieb', 'fuhrpark' or 'software'), sprintId, or favoritesOnly to get just the caller's pinned projects. Archived projects are hidden unless includeArchived is true. This is the entry point for every project question — read it before guessing a project id.",
    {
      status: z
        .enum(["geplant", "aktiv", "pausiert", "abgeschlossen", "abgebrochen"])
        .optional(),
      category: z.string().optional(),
      sprintId: z.string().optional(),
      favoritesOnly: z.boolean().optional(),
      includeArchived: z.boolean().optional(),
      limit: z.number().optional(),
      offset: z.number().optional(),
    },
    req
  );
  tool(
    server,
    "crm_get_project",
    "Get one project in full: scope in/out, problem statement, goal statement, success criteria, owner, members with their roles, planned budget and the same stats block crm_list_projects returns. Use crm_project_overview when you only need the KPI numbers, and crm_list_project_phases / crm_list_project_milestones for the plan itself — they are not inlined here.",
    { projectId: z.string() },
    req
  );
  tool(
    server,
    "crm_create_project",
    "Create a project. name and category are required; everything else can be filled in later with crm_update_project. category must be one of 'leistung','vertrieb','marketing','personal','fuhrpark','standorte','gruendung','prozesse','partner','preise','qualitaet','software','finanzen' — an unknown value is rejected. priority is 'sehr_hoch','hoch','mittel' or 'niedrig'. status defaults to 'geplant'. budgetPlannedCents is integer euro cents (12.500,00 EUR is 1250000), never a float and never a formatted string. startDate and endDate are ISO 'YYYY-MM-DD'. icon and color default from the category when omitted. memberUserIds are workspace user ids from crm_list_members; each is added as a project member with role 'mitglied' — call crm_update_project_member afterwards to give one of them a different role. To draft a whole plan first, call crm_generate_project_plan and create its phases and milestones afterwards.",
    {
      name: z.string(),
      shortDescription: z.string().nullable().optional(),
      category: z.string(),
      priority: z.enum(["sehr_hoch", "hoch", "mittel", "niedrig"]).optional(),
      status: z
        .enum(["geplant", "aktiv", "pausiert", "abgeschlossen", "abgebrochen"])
        .optional(),
      icon: z.string().nullable().optional(),
      color: z.string().nullable().optional(),
      startDate: z.string().nullable().optional(),
      endDate: z.string().nullable().optional(),
      ownerUserId: z.string().nullable().optional(),
      problemStatement: z.string().nullable().optional(),
      goalStatement: z.string().nullable().optional(),
      successCriteria: z.string().nullable().optional(),
      scopeIn: z.array(z.string()).optional(),
      scopeOut: z.array(z.string()).optional(),
      budgetPlannedCents: z.number().nullable().optional(),
      memberUserIds: z.array(z.string()).optional(),
    },
    req
  );
  tool(
    server,
    "crm_update_project",
    "Update a project. PATCH semantics — only the fields you pass change, everything else keeps its value; pass null to clear a nullable field. Setting status to 'abgeschlossen' or 'abgebrochen' emits a status-changed activity event and notifies every workspace member, so it is not a scratch value. scopeIn and scopeOut replace the whole list, they do not append. notesContent is the TipTap JSON document behind the project's Notizen tab and replaces the stored document wholesale — read crm_get_project first if you mean to extend it.",
    {
      projectId: z.string(),
      name: z.string().optional(),
      shortDescription: z.string().nullable().optional(),
      category: z.string().optional(),
      priority: z.enum(["sehr_hoch", "hoch", "mittel", "niedrig"]).optional(),
      status: z
        .enum(["geplant", "aktiv", "pausiert", "abgeschlossen", "abgebrochen"])
        .optional(),
      icon: z.string().nullable().optional(),
      color: z.string().nullable().optional(),
      startDate: z.string().nullable().optional(),
      endDate: z.string().nullable().optional(),
      ownerUserId: z.string().nullable().optional(),
      problemStatement: z.string().nullable().optional(),
      goalStatement: z.string().nullable().optional(),
      successCriteria: z.string().nullable().optional(),
      scopeIn: z.array(z.string()).optional(),
      scopeOut: z.array(z.string()).optional(),
      budgetPlannedCents: z.number().nullable().optional(),
      notesContent: z.unknown().optional(),
      archivedAt: z.string().nullable().optional(),
    },
    req
  );
  tool(
    server,
    "crm_delete_project",
    "Delete a project permanently. Its phases, milestones, members, risks, budget entries and documents cascade away with it. Tasks that belonged to the project survive: they fall back to kind 'operativ' with no project and no phase. There is no undo and no trash — when a project merely stopped, prefer crm_update_project with status 'abgebrochen'.",
    { projectId: z.string() },
    req
  );
  tool(
    server,
    "crm_project_overview",
    "KPI bundle for one project: progress percentage, task and phase counts, overdue tasks, the next milestone, budget planned vs spent with its percentage, and open risks grouped by severity. Cheaper than crm_get_project when all you need are the numbers for a status report.",
    { projectId: z.string() },
    req
  );
  tool(
    server,
    "crm_set_project_favorite",
    "Pin or unpin a project for the calling user. favorite true pins it, false unpins it. Favourites are per user, not per workspace, and are what the favoritesOnly filter of crm_list_projects reads — pinning does not change the project itself and notifies nobody.",
    { projectId: z.string(), favorite: z.boolean() },
    req
  );

  // ── Phasen ──────────────────────────────────────────────────────────────
  tool(
    server,
    "crm_list_project_phases",
    "List a project's phases ('Arbeitsbereiche') in board order, each with its own task count, done count, progress percentage and the users assigned to its tasks. Phases are the second level of the plan: a task may hang directly off the project or off one of its phases, never off a phase of a different project.",
    { projectId: z.string() },
    req
  );
  tool(
    server,
    "crm_create_project_phase",
    "Add a phase to a project. It is appended at the end of the current order — use crm_reorder_project_phases to move it. status is 'geplant', 'in_arbeit' or 'abgeschlossen' and defaults to 'geplant'. startDate and dueDate are ISO 'YYYY-MM-DD'; they drive the timeline display and are not validated against the project's own dates, so a phase may legitimately run past its project's end.",
    {
      projectId: z.string(),
      name: z.string(),
      description: z.string().nullable().optional(),
      startDate: z.string().nullable().optional(),
      dueDate: z.string().nullable().optional(),
      status: z.enum(["geplant", "in_arbeit", "abgeschlossen"]).optional(),
    },
    req
  );
  tool(
    server,
    "crm_update_project_phase",
    "Update one phase. PATCH semantics — omitted fields keep their value, null clears a nullable one. Setting status to 'abgeschlossen' emits a phase-completed activity event but does NOT complete the phase's tasks; close those with crm_update_task, or the project's progress percentage and the phase badge will disagree.",
    {
      projectId: z.string(),
      phaseId: z.string(),
      name: z.string().optional(),
      description: z.string().nullable().optional(),
      startDate: z.string().nullable().optional(),
      dueDate: z.string().nullable().optional(),
      status: z.enum(["geplant", "in_arbeit", "abgeschlossen"]).optional(),
    },
    req
  );
  tool(
    server,
    "crm_delete_project_phase",
    "Delete a phase. Its tasks are deliberately NOT deleted: they keep their project and their phaseId becomes null, so nothing disappears from the project's progress count. Move the tasks first with crm_move_task if they belong somewhere else.",
    { projectId: z.string(), phaseId: z.string() },
    req
  );
  tool(
    server,
    "crm_reorder_project_phases",
    "Rewrite the display order of a project's phases in one call. orderedPhaseIds must contain every phase id of the project exactly once, in the new order — a partial or padded list is rejected rather than partially applied. Read crm_list_project_phases first and reorder the ids it returns.",
    { projectId: z.string(), orderedPhaseIds: z.array(z.string()) },
    req
  );

  // ── Meilensteine ────────────────────────────────────────────────────────
  tool(
    server,
    "crm_list_project_milestones",
    "List a project's milestones with due date, status ('geplant'|'erreicht'|'verfehlt'), the phase they are anchored to and the timestamp they were reached. Milestones are dates to hit, not work items — the work itself lives in tasks, so never model a deliverable as a milestone alone.",
    { projectId: z.string() },
    req
  );
  tool(
    server,
    "crm_create_project_milestone",
    "Add a milestone to a project. name and dueDate (ISO 'YYYY-MM-DD') are what makes it useful. phaseId optionally anchors it to one phase and must belong to this project. Leave status at its default 'geplant': flipping a milestone to 'erreicht' notifies every workspace member, which is not what you want while seeding a plan.",
    {
      projectId: z.string(),
      name: z.string(),
      dueDate: z.string().nullable().optional(),
      phaseId: z.string().nullable().optional(),
      status: z.enum(["geplant", "erreicht", "verfehlt"]).optional(),
    },
    req
  );
  tool(
    server,
    "crm_update_project_milestone",
    "Update one milestone. PATCH semantics — omitted fields keep their value, null clears a nullable one. Setting status to 'erreicht' stamps reachedAt and notifies every workspace member. Use 'verfehlt' for a date that passed without the milestone being hit; silently moving dueDate instead destroys the record of what was originally promised.",
    {
      projectId: z.string(),
      milestoneId: z.string(),
      name: z.string().optional(),
      dueDate: z.string().nullable().optional(),
      phaseId: z.string().nullable().optional(),
      status: z.enum(["geplant", "erreicht", "verfehlt"]).optional(),
    },
    req
  );
  tool(
    server,
    "crm_delete_project_milestone",
    "Delete a milestone permanently. Nothing else references it, so this is safe — but when the milestone happened and was missed, prefer crm_update_project_milestone with status 'verfehlt' so the project history stays readable.",
    { projectId: z.string(), milestoneId: z.string() },
    req
  );

  // ── Mitglieder ──────────────────────────────────────────────────────────
  tool(
    server,
    "crm_list_project_members",
    "List the people on a project with their role ('leiter'|'mitglied'|'beobachter'), name, email and avatar. The role documents who does what — it is NOT access control: every non-employee workspace member can read and change every project regardless of membership.",
    { projectId: z.string() },
    req
  );
  tool(
    server,
    "crm_add_project_member",
    "Put a workspace user on a project. userId is a workspace user id from crm_list_members, not an email and not a CRM record id. role is 'leiter', 'mitglied' or 'beobachter' and defaults to 'mitglied'. The user is notified. Adding someone who is already a member updates their role instead of creating a duplicate row.",
    {
      projectId: z.string(),
      userId: z.string(),
      role: z.enum(["leiter", "mitglied", "beobachter"]).optional(),
    },
    req
  );
  tool(
    server,
    "crm_update_project_member",
    "Change one member's role on a project to 'leiter', 'mitglied' or 'beobachter'. This is display and responsibility information only and grants no extra permissions — do not use it to try to restrict someone's access.",
    {
      projectId: z.string(),
      userId: z.string(),
      role: z.enum(["leiter", "mitglied", "beobachter"]),
    },
    req
  );
  tool(
    server,
    "crm_remove_project_member",
    "Take a user off a project. Their tasks stay assigned to them — assignment and membership are separate things, so removing a member never orphans work. Removing the last 'leiter' is allowed; the project's ownerUserId is a separate field you set with crm_update_project.",
    { projectId: z.string(), userId: z.string() },
    req
  );

  // ── Risiken ─────────────────────────────────────────────────────────────
  tool(
    server,
    "crm_list_project_risks",
    "List a project's risks with severity ('niedrig'|'mittel'|'hoch'), likelihood on the same scale, status ('offen'|'beobachtet'|'geschlossen'), the planned mitigation and the owner. The count of open risks by severity also appears in the project's stats block, so this is the detail view behind that number.",
    { projectId: z.string() },
    req
  );
  tool(
    server,
    "crm_create_project_risk",
    "Log a risk on a project. title is required. severity and likelihood are 'niedrig', 'mittel' or 'hoch'. severity defaults to 'mittel' when omitted; likelihood does NOT — an omitted or unrecognised likelihood is left unset (null), never coerced to 'mittel', because an unassessed likelihood is not a medium one. A new risk with severity 'hoch' notifies every workspace member, so reserve it for things that genuinely threaten the project. Put the countermeasure in mitigation rather than burying it in description — the risk board reads that field.",
    {
      projectId: z.string(),
      title: z.string(),
      description: z.string().nullable().optional(),
      severity: z.enum(["niedrig", "mittel", "hoch"]).optional(),
      likelihood: z.enum(["niedrig", "mittel", "hoch"]).nullable().optional(),
      mitigation: z.string().nullable().optional(),
      ownerUserId: z.string().nullable().optional(),
    },
    req
  );
  tool(
    server,
    "crm_update_project_risk",
    "Update one risk. PATCH semantics — omitted fields keep their value, null clears a nullable one. Set status to 'geschlossen' once the risk no longer applies: that drops it out of the project's open-risk count and emits a risk-closed event. 'beobachtet' keeps it visible but no longer urgent.",
    {
      projectId: z.string(),
      riskId: z.string(),
      title: z.string().optional(),
      description: z.string().nullable().optional(),
      severity: z.enum(["niedrig", "mittel", "hoch"]).optional(),
      likelihood: z.enum(["niedrig", "mittel", "hoch"]).nullable().optional(),
      status: z.enum(["offen", "beobachtet", "geschlossen"]).optional(),
      mitigation: z.string().nullable().optional(),
      ownerUserId: z.string().nullable().optional(),
    },
    req
  );
  tool(
    server,
    "crm_delete_project_risk",
    "Delete a risk permanently. Prefer crm_update_project_risk with status 'geschlossen' so the project keeps the record of what was considered and why it stopped mattering — a deleted risk looks like a risk nobody ever thought about.",
    { projectId: z.string(), riskId: z.string() },
    req
  );

  // ── Budget ──────────────────────────────────────────────────────────────
  tool(
    server,
    "crm_get_project_budget",
    "Budget of one project: the planned total, the sum of the 'plan' entries, the actual spend, the resulting percentage and every entry. All amounts are integer euro cents. plannedCents is the single number set on the project itself; plannedBreakdownCents is the sum of the individual plan lines and may legitimately differ from it — do not treat a mismatch as an error.",
    { projectId: z.string() },
    req
  );
  tool(
    server,
    "crm_create_project_budget_entry",
    "Add one budget line to a project. kind 'plan' is a budgeted item, kind 'ist' is money actually spent — only 'ist' entries move the spend figure and the budget percentage. amountCents is integer euro cents (2.500,00 EUR is 250000): never a float, never a string with a comma, never euros. bookedAt is the ISO 'YYYY-MM-DD' the amount applies to, not the day you enter it.",
    {
      projectId: z.string(),
      label: z.string(),
      amountCents: z.number(),
      kind: z.enum(["plan", "ist"]),
      bookedAt: z.string().nullable().optional(),
      note: z.string().nullable().optional(),
    },
    req
  );
  tool(
    server,
    "crm_update_project_budget_entry",
    "Update one budget entry. PATCH semantics — omitted fields keep their value, null clears a nullable one. Switching kind between 'plan' and 'ist' immediately changes the project's spend figure and its budget percentage, so do it deliberately rather than to tidy up a label.",
    {
      projectId: z.string(),
      entryId: z.string(),
      label: z.string().optional(),
      amountCents: z.number().optional(),
      kind: z.enum(["plan", "ist"]).optional(),
      bookedAt: z.string().nullable().optional(),
      note: z.string().nullable().optional(),
    },
    req
  );
  tool(
    server,
    "crm_delete_project_budget_entry",
    "Delete one budget entry permanently. The project's own planned total (budgetPlannedCents, set with crm_update_project) is a separate field and is not touched — deleting every plan line does not zero the budget.",
    { projectId: z.string(), entryId: z.string() },
    req
  );

  // ── Projektdokumente ────────────────────────────────────────────────────
  tool(
    server,
    "crm_list_project_documents",
    "METADATA ONLY for the files attached to a project: id, fileName, fileSize, mimeType, uploader and upload time. It never returns bytes. Call crm_get_project_document with one of the ids to get the content. For customer photos from the inbox use crm_get_attachment instead — these are project files, not deal attachments.",
    { projectId: z.string() },
    req
  );
  tool(
    server,
    "crm_get_project_document",
    "Fetch one project document including its base64 content. Files are capped at 10 MB on upload, so anything stored here can be inlined. Uploading is deliberately not an MCP tool: the upload route takes multipart/form-data, which this client cannot build — use crm_api if an agent truly has to create one.",
    { projectId: z.string(), documentId: z.string() },
    req
  );
  tool(
    server,
    "crm_delete_project_document",
    "Delete one project document permanently, bytes and all. There is no trash and no undo, and the file is not recoverable from anywhere else — confirm with the user before calling this.",
    { projectId: z.string(), documentId: z.string() },
    req
  );

  // ── Abhängigkeiten ──────────────────────────────────────────────────────
  tool(
    server,
    "crm_list_task_dependencies",
    "List the dependency edges attached to one task — both the tasks it waits for and the tasks waiting on it. Each edge carries its own id, which is what crm_remove_task_dependency needs. For the whole dependency graph of a sprint in one call use crm_sprint_timeline instead of walking task by task.",
    { taskId: z.string() },
    req
  );
  tool(
    server,
    "crm_add_task_dependency",
    "Make one task wait for another: predecessorTaskId must be finished before successorTaskId can start. Read the direction carefully — swapping the two inverts every arrow on the sprint timeline. Both tasks must be in this workspace. A self-link, a duplicate edge, or an edge that would close a cycle is rejected with a German error message rather than created; read the message instead of retrying.",
    { predecessorTaskId: z.string(), successorTaskId: z.string() },
    req
  );
  tool(
    server,
    "crm_remove_task_dependency",
    "Remove one dependency edge. dependencyId comes from crm_list_task_dependencies or crm_sprint_timeline; taskId is the task the edge is listed under (either end works). Neither task is otherwise changed — no dates move, no status changes.",
    { taskId: z.string(), dependencyId: z.string() },
    req
  );

  // ── Sprints ─────────────────────────────────────────────────────────────
  tool(
    server,
    "crm_list_sprints",
    "List every sprint of the workspace, newest first, with state ('planung'|'aktiv'|'abgeschlossen'), start and end date, the day counters and live metrics. Check metricsBasis before quoting totalTasks/doneTasks/openTasks/progressPct: 'tasks' means they are real task counts, but a sprint closed before this module's rewrite carries metricsBasis 'points', where the same fields are a frozen Fibonacci story-point sum and must not be reported as a task count. At most one sprint is 'aktiv' at a time — that is the one the work dashboard and the timeline default to.",
    empty,
    req
  );
  tool(
    server,
    "crm_get_sprint",
    "Get one sprint with its live metrics and day counters (daysTotal, daysElapsed, daysRemaining). A closed sprint returns the counts frozen at close time rather than recomputing them, so historical sprints stay stable. Check metricsBasis before quoting totalTasks/doneTasks/openTasks/progressPct: 'tasks' means they are real task counts, but a sprint closed before this module's rewrite carries metricsBasis 'points', where the same fields hold a legacy Fibonacci story-point sum and must not be presented as a task count.",
    { sprintId: z.string() },
    req
  );
  tool(
    server,
    "crm_create_sprint",
    "Create a sprint. It starts in state 'planung' — creating it does not start it, call crm_activate_sprint for that. name is required; startDate and endDate are ISO 'YYYY-MM-DD'. capacityPoints is the planned number of TASKS for the sprint (the column kept its old points name after the switch to count-based sprints); leave it out when you do not have a number.",
    {
      name: z.string(),
      goal: z.string().nullable().optional(),
      startDate: z.string().nullable().optional(),
      endDate: z.string().nullable().optional(),
      capacityPoints: z.number().nullable().optional(),
    },
    req
  );
  tool(
    server,
    "crm_update_sprint",
    "Edit a sprint's name, goal, dates or planned task count. PATCH semantics — omitted fields keep their value. This tool never starts or closes a sprint: use crm_activate_sprint and crm_close_sprint, which are separate on purpose so a typo cannot fall through to a plain edit.",
    {
      sprintId: z.string(),
      name: z.string().optional(),
      goal: z.string().nullable().optional(),
      startDate: z.string().nullable().optional(),
      endDate: z.string().nullable().optional(),
      capacityPoints: z.number().nullable().optional(),
    },
    req
  );
  tool(
    server,
    "crm_activate_sprint",
    "Start a sprint. Only one sprint can be 'aktiv' at a time: if another one is still running the call is rejected with a German message telling you to close it first — do not retry, close the running sprint or pick a different one. An active sprint is what crm_work_dashboard and crm_sprint_timeline default to.",
    { sprintId: z.string() },
    req
  );
  tool(
    server,
    "crm_close_sprint",
    "Close a sprint and carry its unfinished tasks over. The sprint's committed and completed task counts are frozen at this moment and its metrics stop moving, so this is not reversible by reactivating it. Returns the sprint plus a summary of what was carried. Ask the user before closing — this ends a planning period for the whole team.",
    { sprintId: z.string() },
    req
  );
  tool(
    server,
    "crm_delete_sprint",
    "Delete a sprint. Only sprints still in state 'planung' can be deleted; a running or closed sprint is refused with a German message telling you to close it instead. Tasks assigned to a deleted sprint fall back to the backlog, they are not deleted.",
    { sprintId: z.string() },
    req
  );

  // ── Aufgabe verschieben ─────────────────────────────────────────────────
  tool(
    server,
    "crm_move_task",
    "Move a task between projects, phases and the operative list in one call. projectId null takes it out of every project: it becomes kind 'operativ' and its phaseId is cleared, so pass an area in the same call or it lands untagged. A phaseId must belong to the target project or the move is rejected. Subtasks are moved along with their parent. Use crm_update_task when you want to change content or dates as well — this tool only moves.",
    {
      taskId: z.string(),
      projectId: z.string().nullable(),
      phaseId: z.string().nullable().optional(),
      area: z.enum(OPERATIVE_AREA_VALUES).nullable().optional(),
    },
    req
  );

  // ── Unteraufgaben und Kommentare ────────────────────────────────────────
  tool(
    server,
    "crm_list_subtasks",
    "List the children of a task, enriched like full tasks (assignees, deadline, status, priority). Subtasks are hidden from crm_list_tasks unless includeSubtasks is set, so this is the direct way to see them. They inherit kind, projectId and phaseId from their parent and always live in the same project.",
    { taskId: z.string() },
    req
  );
  tool(
    server,
    "crm_create_subtask",
    "Add a subtask under a parent task. It inherits the parent's kind, project and phase automatically — do not try to set those here; if the child belongs elsewhere it is not a subtask, create it with crm_create_task instead. Without a deadline it inherits the parent's, so an overdue parent does not hide fresh-looking children.",
    {
      taskId: z.string(),
      content: z.string(),
      deadline: z.string().nullable().optional(),
      assigneeIds: z.array(z.string()).optional(),
    },
    req
  );
  tool(
    server,
    "crm_list_task_comments",
    "List the comments on a task, oldest first, with author and timestamp. Comments are the discussion thread; the task's own description field is the brief. Read this before answering 'what is the status of X' — the last comment is usually the answer.",
    { taskId: z.string() },
    req
  );
  tool(
    server,
    "crm_create_task_comment",
    "Add a comment to a task. body is plain text. Posting is not silent: the task's audience (assignees plus creator, minus you) gets a push notification, and an @-mention of a workspace member pushes them separately. Do not use comments as a scratchpad or a progress log for yourself — put durable information in the task description instead.",
    { taskId: z.string(), body: z.string() },
    req
  );

  // ── Übergreifend ────────────────────────────────────────────────────────
  tool(
    server,
    "crm_work_dashboard",
    "The whole work dashboard in one call: KPIs (overall progress, project counts, open and due-today operative tasks, overdue count, team utilisation), the running sprint, project cards with their stats, the operative task list, the overdue list, recent activity, upcoming dates and the per-member team overview. team is null whenever no sprint is running — that means 'no sprint', not 'nobody has work'; never read a null team as everyone being at zero. Pass sprintId to look at a specific sprint instead of the active one. Prefer this over five separate list calls whenever you are asked how work is going — it is one query and it is what the UI itself renders.",
    { sprintId: z.string().optional() },
    req
  );
  tool(
    server,
    "crm_sprint_timeline",
    "Gantt-style timeline: the day window, one row per project plus a row for operative work, one bar per dated task with its state ('geplant'|'in_arbeit'|'erledigt'|'ueberfaellig'), and every dependency edge between the visible tasks. The two scopes answer different questions — sprintId returns that sprint's tasks across all projects and defaults to the active sprint, while projectId returns that project's tasks regardless of sprint membership; pass both to intersect them. maxBarsPerRow caps how many bars one row renders and reports the remainder as a count, which is what keeps a project with hundreds of dated tasks from producing an unusable response. This is the only tool that returns the dependency graph as a whole — do not walk crm_list_task_dependencies task by task to rebuild it.",
    {
      sprintId: z.string().optional(),
      projectId: z.string().optional(),
      maxBarsPerRow: z.number().optional(),
    },
    req
  );
  tool(
    server,
    "crm_generate_project_plan",
    "Ask the AI planner for a DRAFT project plan: scope in/out, phases with their tasks, milestones and risks. name and category are required — category must be one of 'leistung','vertrieb','marketing','personal','fuhrpark','standorte','gruendung','prozesse','partner','preise','qualitaet','software','finanzen', the same PROJECT_CATEGORIES value crm_create_project takes, and an unknown or missing value is rejected. Every date comes back as an offset in days from the project start, never as an absolute date, so the plan does not depend on the model's idea of today. Nothing is written to the CRM — this returns a proposal you then create with crm_create_project, crm_create_project_phase, crm_create_project_milestone and crm_create_task. The call runs on the crm-tools runner and can take several minutes; a failure or a missing configuration is not fatal, fall back to planning manually rather than retrying in a loop.",
    {
      name: z.string(),
      shortDescription: z.string().nullable().optional(),
      category: z.string(),
      priority: z.enum(["sehr_hoch", "hoch", "mittel", "niedrig"]).optional(),
      startDate: z.string().nullable().optional(),
      endDate: z.string().nullable().optional(),
      problemStatement: z.string().nullable().optional(),
      goalStatement: z.string().nullable().optional(),
      successCriteria: z.string().nullable().optional(),
      scopeIn: z.array(z.string()).optional(),
      scopeOut: z.array(z.string()).optional(),
    },
    req
  );

  // ── Lohn und Geld (P3) ─────────────────────────────────────────────
  // Rufen die Dienste direkt auf (geld-werkzeuge.ts); die HTTP-Routen bleiben „nur Menschen“.
  // Nur für Schlüssel mit Scope „geld“ in der Liste; schreibende nur mit Schreibrecht.
  const geldTool = (name: GeldWerkzeug, description: string, shape: z.ZodRawShape) => {
    if (geldWerkzeugErlaubt(name, zugriff)) tool(server, name, description, shape, req);
  };
  const dryRun = z
    .boolean()
    .optional()
    .describe("Standard true: Vorschau, schreibt nichts. Erst dryRun: false bucht wirklich.");
  const PERSON =
    "Person per ID oder Name; per Name nur aktive (Ausgeschiedene per ID oder mit auchInaktive: true). Passt der Name auf mehrere, auch „Mehmet“ neben „Mehmet Kaya“, kommt eine Liste zurück: dann die ID nehmen";
  const auchInaktive = z.boolean().optional().describe("true: auch ausgeschiedene Personen per Name finden.");
  const GELDORT = "Geldort per ID oder eindeutigem Namen, etwa „Barkasse Kottke“ (Liste in crm_geld_uebersicht)";
  const FIRMA = "Firma per ID oder eindeutigem Namen";

  geldTool(
    "crm_geld_uebersicht",
    "Geldübersicht: je Firma die Geldorte (Bank, PayPal, Barkasse, Bargeld bei Mitarbeitern, Inhaber, Fremdkonto) mit Bestand, dazu offene Löhne gesamt, die Schuld gegenüber dem Inhaber (inhaberSchulden je Inhaber-Geldort: welche Firma wie viel schuldet) und den Stand zwischen den Firmen (firmenverrechnung, Einzelheiten in crm_firmenverrechnung). Alle Beträge in Cent. eingerichtet false heißt: die Lohnabrechnung ist noch nicht gestartet, dann buchen die Geld-Werkzeuge nichts.",
    empty
  );
  geldTool(
    "crm_geld_bewegungen",
    "Bewegungen lesen: Kundenzahlungen (einnahme), Ausgaben, Auszahlungen an Mitarbeiter und Umbuchungen, neueste zuerst, Beträge in Cent. Filter optional: firma und geldort (ID oder Name), art (einnahme, ausgabe, auszahlung, umbuchung), von und bis (JJJJ-MM-TT), person (ID oder Name, per Name nur aktive). limit Standard 50, höchstens 500; anzahl nennt alle Treffer. Der Übertrag des Altsaldos und seine Korrekturen sind keine Bewegung. storniert true: zu dieser Zeile gibt es eine Gegenbuchung; umkehr true: die Zeile ist selbst die Gegenbuchung (Storno). Ausgaben nennen anteile: bei einer auf mehrere Aufträge aufgeteilten Ausgabe je Auftrag der Anteil in Cent, sonst leer.",
    {
      firma: z.string().optional(),
      geldort: z.string().optional(),
      art: z.enum(["einnahme", "ausgabe", "auszahlung", "umbuchung"]).optional(),
      von: z.string().optional(),
      bis: z.string().optional(),
      person: z.string().optional(),
      auchInaktive,
      limit: z.number().optional(),
    }
  );
  geldTool(
    "crm_mitarbeiter_konto",
    `Mitarbeiterkonto einer Person (${PERSON}): Saldo je Firma und gesamt (plus heißt, die Firma schuldet der Person), offene Forderungen je Firma (Lohn, Spritgeld, Auslage, Altsaldo, älteste zuerst) und die Buchungen, neueste zuerst, mit Herkunft (quelle: lohn, spritgeld, auslage, sachbezug, auszahlung, vorschuss, korrektur, uebertrag), Rechenbasis (Stunden und Sätze oder Pauschale) und bei Auszahlungen der Zuordnung auf die Forderungen. freiStornierbar true: Sachbezug, Erstattung oder Lohn ohne Auftrag, stornierbar mit crm_konto_buchung_korrigieren. Beträge in Cent. Die IDs der Buchungen brauchst du für crm_konto_buchung_korrigieren. limit Standard 100.`,
    { person: z.string(), auchInaktive, limit: z.number().optional() }
  );
  geldTool(
    "crm_auftrag_kosten",
    "Kosten eines Auftrags (auftrag = Deal-ID, finden mit crm_search): Lohn je Person mit Rechenbasis und Stand (offen, teilweise bezahlt, bezahlt mit Datum und Geldort), Spritgeld, Team mit „ist gefahren“, alte Lohnbuchungen, Ausgaben (direkte und Anteile aufgeteilter Ausgaben; anteil nennt dann Gesamtbetrag und Zahl der Aufträge, storniert true heißt: es gibt eine Gegenbuchung), Marge (Erlös, Kosten, Gewinn, Prozent) und die Liste „Zu prüfen“ für diesen Auftrag. Beträge in Cent. altauftrag true: Auftragsdatum vor dem Start der Lohnabrechnung.",
    { auftrag: z.string() }
  );
  geldTool(
    "crm_zeiten_eintragen",
    `Arbeitszeit einer Person an einem Auftrag eintragen (auftrag = Deal-ID, person: ${PERSON}). Entweder von und bis (HH:MM, Ortszeit Berlin) oder minuten (Arbeitszeit ohne Pause; Beginn von, sonst 08:00). datum JJJJ-MM-TT, Standard das Auftragsdatum; pauseMinuten Standard 0. Die Person muss im Team des Auftrags sein. Ist der Auftrag durchgeführt oder bezahlt, rechnet der Lohnlauf danach neu: ohne Lohnzeile wird gebucht (Fahrt = geplante Fahrtminuten, Rest Arbeit), eine vorhandene Lohnzeile wird nur als „neue Zeiten, bitte prüfen“ markiert, nie still geändert. Altauftrag: Lohn nur mit altauftragBestaetigt: true. Gibt es schon Zeiten der Person am Auftrag, bucht dryRun: false nur mit trotzVorhandenerZeiten: true. dryRun Standard true (Vorschau mit Lohn danach).`,
    {
      auftrag: z.string(),
      person: z.string(),
      datum: z.string().optional(),
      von: z.string().optional(),
      bis: z.string().optional(),
      minuten: z.number().optional(),
      pauseMinuten: z.number().optional(),
      notiz: z.string().optional(),
      altauftragBestaetigt: z.boolean().optional(),
      trotzVorhandenerZeiten: z.boolean().optional(),
      auchInaktive,
      dryRun,
    }
  );
  geldTool(
    "crm_lohn_buchen",
    `Lohn einer Person an einem Auftrag nachbuchen oder korrigieren (auftrag = Deal-ID, person: ${PERSON}, muss im bestätigten Team sein). stunden {arbeitMinuten, fahrtMinuten, satzArbeitCents?, satzFahrtCents?} (Sätze fehlen: die der Person) oder pauschaleCents (ganze Cent; Grenzen: Pauschale 1 bis 2000 Euro, Minuten 0 bis 1440, Sätze 1 bis 200 Euro je Stunde). Gibt es schon Lohn, wird er per Gegenbuchung korrigiert (notiz = Grund). Gibt es noch keinen, wird nur gebucht, wenn der Auftrag durchgeführt oder bezahlt ist, sonst nur mit nachbuchen: true (dann mit Warnung); nachbuchen: true ohne Basis rechnet aus Stempel oder Plan. istGefahren allein setzt nur den Schalter wie in der Akte; steht der Lohn schon, bucht der Lauf des Auftrags dann das Spritgeld (er gilt dem ganzen Auftrag, Warnung und angelegt zeigen alles). Altauftrag (Auftragsdatum vor dem Start, Lohn vielleicht schon alt bezahlt): nur mit altauftragBestaetigt: true. dryRun Standard true.`,
    {
      auftrag: z.string(),
      person: z.string(),
      stunden: z
        .object({
          arbeitMinuten: z.number(),
          fahrtMinuten: z.number().optional(),
          satzArbeitCents: z.number().optional(),
          satzFahrtCents: z.number().optional(),
        })
        .optional(),
      pauschaleCents: z.number().optional(),
      istGefahren: z.boolean().optional(),
      nachbuchen: z.boolean().optional(),
      altauftragBestaetigt: z.boolean().optional(),
      notiz: z.string().optional(),
      auchInaktive,
      dryRun,
    }
  );
  geldTool(
    "crm_auszahlung_buchen",
    `Auszahlung an eine Person buchen. person (${PERSON}), betragCents (ganze Cent, 200 € = 20000), geldort (${GELDORT}; bar aus der Kasse, Überweisung von Bank, PayPal oder Inhaber), datum JJJJ-MM-TT (Standard heute), notiz. firma (${FIRMA}) ist die Firma des Lohns, Standard die Firma des Geldorts; ein Geldort der anderen Firma läuft als Verrechnung zwischen den Firmen. Ohne zuordnungen wird auf die offenen Forderungen verteilt, älteste zuerst; zuordnungen [{forderungId, betragCents}] legt sie fest, [] heißt alles Vorschuss; der Rest ist immer Vorschuss. Sammelauszahlung: empfaenger (Person, die das Geld für alle bekommt) und teile [{person, betragCents}] statt person und betragCents. Die Vorschau zeigt je Person Zuordnung, Vorschuss, Saldo und offene Beträge vorher und danach und den Bestand des Geldorts. Gleiche Auszahlung am selben Tag (Person, Firma, Betrag, Geldort): Warnung, gebucht wird dann nur mit trotzDublette: true. dryRun Standard true.`,
    {
      person: z.string().optional(),
      betragCents: z.number().optional(),
      geldort: z.string(),
      firma: z.string().optional(),
      datum: z.string().optional(),
      notiz: z.string().optional(),
      zuordnungen: z.array(z.object({ forderungId: z.string(), betragCents: z.number() })).optional(),
      empfaenger: z.string().optional(),
      teile: z.array(z.object({ person: z.string(), betragCents: z.number() })).optional(),
      trotzDublette: z.boolean().optional(),
      auchInaktive,
      dryRun,
    }
  );
  geldTool(
    "crm_konto_buchung_korrigieren",
    "Buchung im Mitarbeiterkonto stornieren oder korrigieren, immer als Gegenbuchung, nichts wird gelöscht. buchungId aus crm_mitarbeiter_konto, aktion stornieren oder korrigieren, notiz = Grund (steht an der Gegenzeile). Lohn: korrigieren mit stunden {arbeitMinuten, fahrtMinuten, satzArbeitCents?, satzFahrtCents?} oder pauschaleCents. Spritgeld: korrigieren mit betragCents (1 bis 2000 Euro). Grenzen der Lohnbasis: Pauschale 1 bis 2000 Euro, Minuten 0 bis 1440, Sätze 1 bis 200 Euro je Stunde. Altsaldo („Altsaldo bis …“, etwa wenn die Person längst bezahlt war): stornieren nimmt ihn ganz weg, korrigieren mit betragCents setzt einen kleineren Betrag (nur verringern, nie erhöhen); dabei fließt kein Geld aus einem Geldort, und es erscheint nicht in den Bewegungen. Auszahlung: nur stornieren (gruppe: true storniert die ganze Sammelauszahlung), danach neu buchen. Sachbezug und Erstattung (Auslage ohne Beleg-Ausgabe): nur stornieren, danach neu buchen mit crm_konto_buchen. Lohn ohne Auftrag: stornieren oder korrigieren wie Lohn. Zuordnungen wandern mit oder werden wieder offen. Die Vorschau zeigt Saldo und offene Beträge vorher und danach. dryRun Standard true.",
    {
      buchungId: z.string(),
      aktion: z.enum(["stornieren", "korrigieren"]),
      stunden: z
        .object({
          arbeitMinuten: z.number(),
          fahrtMinuten: z.number().optional(),
          satzArbeitCents: z.number().optional(),
          satzFahrtCents: z.number().optional(),
        })
        .optional(),
      pauschaleCents: z.number().optional(),
      betragCents: z.number().optional(),
      gruppe: z.boolean().optional(),
      notiz: z.string().optional(),
      dryRun,
    }
  );
  geldTool(
    "crm_umbuchung_buchen",
    `Umbuchung: Geld wechselt nur den Ort. art abhebung (Bank → Kasse), einzahlung (Kasse → Bank), abgabe (Bargeld eines Mitarbeiters → Kasse), inhaber (Rückzahlung an oder Einlage vom Inhaber), firmenausgleich (zwischen Geldorten verschiedener Firmen), sonstiges. von und nach: ${GELDORT}; eins davon darf fehlen (Einlage oder Entnahme von außen). betragCents ganze Cent, datum JJJJ-MM-TT (Standard heute), notiz. Die Vorschau zeigt den Bestand beider Geldorte vorher und danach. Gleiche Umbuchung am selben Tag: Warnung, gebucht wird dann nur mit trotzDublette: true. dryRun Standard true.`,
    {
      art: z.enum(["abhebung", "einzahlung", "abgabe", "inhaber", "firmenausgleich", "sonstiges"]),
      betragCents: z.number(),
      von: z.string().optional(),
      nach: z.string().optional(),
      datum: z.string().optional(),
      notiz: z.string().optional(),
      trotzDublette: z.boolean().optional(),
      dryRun,
    }
  );
  geldTool(
    "crm_ausgabe_buchen",
    `Ausgabe buchen: an einem Auftrag (auftrag = Deal-ID; Firma ist die des Auftrags), als Gemeinkosten (ohne auftrag) oder aufgeteilt auf mehrere Aufträge (anteile). Bei Gemeinkosten ist firma (${FIRMA}) die Firma, zu der die Kosten gehören, bei einer Aufteilung die Firma des Belegs; Standard die Firma des Geldorts. Gehört der Geldort einer anderen Firma, wird das zwischen den Firmen verrechnet. anteile: entweder eine Liste von Deal-IDs (gleichmäßig verteilt, ein Restcent landet bei einem der Aufträge) oder eine Liste von {auftrag, betragCents} mit ausdrücklichen Beträgen; mindestens zwei Aufträge, jeder einmal, die Summe muss genau betragCents ergeben; nicht zusammen mit auftrag. betragCents ganze Cent, kategorie als Wert oder Name (etwa fuel oder Kraftstoff, toll oder Maut, truck_rental oder LKW-Miete; eine falsche nennt alle), geldort (${GELDORT}), datum JJJJ-MM-TT (Standard heute), beschreibung, empfaenger, steuer (voll, teilweise, nicht; Standard wie die Kategorie, Bußgelder sind immer nicht abziehbar). zahlendeFirma optional, muss zur Firma des Geldorts passen. Gleiche Ausgabe am selben Tag (auch gleiche Aufteilung): Warnung, gebucht wird dann nur mit trotzDublette: true. Die Vorschau zeigt Anteile je Auftrag, Steuer, Belegnummer und Bestand des Geldorts. dryRun Standard true. Für jede Ausgabe dieses Werkzeug nehmen, nicht crm_api auf /expenses oder /financial/bookings (dort ohne Vorschau, ohne Dublettenwarnung, ohne Anteile).`,
    {
      betragCents: z.number(),
      kategorie: z.string(),
      geldort: z.string(),
      auftrag: z.string().optional(),
      anteile: z.array(z.union([z.string(), z.object({ auftrag: z.string(), betragCents: z.number() })])).optional(),
      firma: z.string().optional(),
      zahlendeFirma: z.string().optional(),
      datum: z.string().optional(),
      beschreibung: z.string().optional(),
      empfaenger: z.string().optional(),
      steuer: z.enum(["voll", "teilweise", "nicht"]).optional(),
      trotzDublette: z.boolean().optional(),
      dryRun,
    }
  );
  geldTool(
    "crm_ausgabe_stornieren",
    "Ausgabe stornieren, als Gegenbuchung: neue Zeile mit negativem Betrag, gleichem Datum, Geldort, Firma und Kategorie, Anteile einer aufgeteilten Ausgabe gespiegelt, eigene Belegnummer; nichts wird gelöscht. ausgabeId aus crm_geld_bewegungen oder crm_auftrag_kosten, grund optional (steht an der Gegenbuchung). Nicht möglich: eine schon stornierte Ausgabe, eine Gegenbuchung selbst, eine privat ausgelegte Ausgabe (die über das Konto der Person). Eine falsche Ausgabe wird storniert und danach neu gebucht. Die Vorschau zeigt Ausgabe, Gegenbuchung mit Anteilen und den Bestand des Geldorts vorher und danach. dryRun Standard true.",
    { ausgabeId: z.string(), grund: z.string().optional(), dryRun }
  );
  geldTool(
    "crm_konto_buchen",
    `Freie Buchung im Mitarbeiterkonto. art lohn: Lohn ohne Auftrag (Bürotag, Schulung), entweder betragCents oder arbeitMinuten (mit dem Satz Arbeit der Person); danach wird offener Vorschuss verrechnet. art sachbezug: Lohn in Waren (betragCents), senkt den Saldo wie eine Auszahlung ohne Geldort, wird auf offene Forderungen verteilt (älteste zuerst) und zählt nicht als Kosten. art erstattung: Auslage ohne Beleg-Ausgabe (betragCents), optional an einem auftrag (Deal-ID), ist eine offene Forderung und zählt als Kosten. person (${PERSON}), firma (${FIRMA}; mit Auftrag die des Auftrags, sonst Pflicht, wenn es mehr als eine Firma gibt), datum JJJJ-MM-TT (Standard heute), notiz. Beträge in ganzen Cent (200 € = 20000). Gleiche Buchung derselben Person am selben Tag: Warnung, gebucht wird dann nur mit trotzDublette: true. Stornieren: crm_konto_buchung_korrigieren. Die Vorschau zeigt Zuordnung, Saldo und offene Beträge vorher und danach. dryRun Standard true.`,
    {
      art: z.enum(["lohn", "sachbezug", "erstattung"]),
      person: z.string(),
      betragCents: z.number().optional(),
      arbeitMinuten: z.number().optional(),
      auftrag: z.string().optional(),
      firma: z.string().optional(),
      datum: z.string().optional(),
      notiz: z.string().optional(),
      trotzDublette: z.boolean().optional(),
      auchInaktive,
      dryRun,
    }
  );
  geldTool(
    "crm_firmenverrechnung",
    "Verrechnung zwischen den Firmen lesen (Kottke und Ceylan). Abgeleitet, keine eigene Buchung: jede Auszahlung, Ausgabe (bei aufgeteilten Ausgaben je Anteil) oder Kundenzahlung, bei der die Firma des Geldorts nicht die Firma des Lohns oder Auftrags ist, ergibt einen Posten mit Richtung (schuldner, glaeubiger); jede Umbuchung zwischen Geldorten verschiedener Firmen gleicht aus (art ausgleich bei firmenausgleich, sonst umbuchung mit der Art im text), Stornos heben sich auf und folgen ihrem Original. Gezählt wird nur mit Geldort und wie im Bestand ab dem Startdatum des Geldorts. stand: je Firmenpaar der Saldo bis bis (ohne bis: alles) mit satz, etwa „Ceylan Operations schuldet Kottke-Umzüge 340 €“; standHeute immer ohne bis. von und bis (JJJJ-MM-TT, optional) begrenzen die Posten; imZeitraum ist deren Saldo. limit Standard 100, höchstens 500. Beträge in Cent. Ausgleich buchen: crm_umbuchung_buchen mit art firmenausgleich.",
    { von: z.string().optional(), bis: z.string().optional(), limit: z.number().optional() }
  );
  geldTool(
    "crm_abos_faellig",
    "Fällige Abos lesen: Vorlagen wiederkehrender Ausgaben (Software, Versicherung), je offenem Zeitraum eine Zeile, auch verpasste ältere: ab „fällig ab“ der Vorlage und dem Start der Lohnabrechnung, bis der Fälligkeitstag höchstens 7 Tage (monatlich) oder 14 Tage (jährlich) in der Zukunft liegt, solange weder gebucht noch übersprungen. Je Abo Name, Betrag in Cent, Kategorie, Geldort, Firma, Zeitraum (JJJJ-MM oder JJJJ), fällig am und ob überfällig. Abos buchen sich nie von selbst; buchen mit crm_abo_buchen. alle: true listet zusätzlich alle Vorlagen, auch ausgeschaltete.",
    { alle: z.boolean().optional() }
  );
  geldTool(
    "crm_abo_buchen",
    `Ein Abo aus den Vorlagen als Ausgabe buchen (Gemeinkosten der Firma des Abos, Kategorie des Abos). vorlage: ID oder eindeutiger Name (Liste in crm_abos_faellig). Optional: betragCents (ganze Cent, Standard der Betrag des Abos, eine Abweichung steht als Warnung da), datum JJJJ-MM-TT (Standard der Fälligkeitstag, wenn er schon war, sonst heute), geldort (${GELDORT}; Standard der des Abos), zeitraum (JJJJ-MM bei monatlich, JJJJ bei jährlich; Standard der älteste offene aus crm_abos_faellig, sonst der laufende), beschreibung (Standard „Name, Zeitraum“), steuer (voll, teilweise, nicht). Die Ausgabe merkt sich Abo und Zeitraum; ist der Zeitraum schon gebucht, wird abgelehnt (eine zweite Zahlung als normale Ausgabe mit crm_ausgabe_buchen). Gleiche Ausgabe ohne dieses Abo (gleicher Betrag, gleiche Firma, gleicher Geldort) im Fenster ±7 Tage, etwa aus dem Import: Warnung, gebucht wird dann nur mit trotzDublette: true. Die Vorschau zeigt Betrag, Datum, Belegnummer und den Bestand des Geldorts vorher und danach. dryRun Standard true.`,
    {
      vorlage: z.string(),
      betragCents: z.number().optional(),
      datum: z.string().optional(),
      geldort: z.string().optional(),
      zeitraum: z.string().optional(),
      beschreibung: z.string().optional(),
      steuer: z.enum(["voll", "teilweise", "nicht"]).optional(),
      trotzDublette: z.boolean().optional(),
      dryRun,
    }
  );
  geldTool(
    "crm_kundenzahlung_buchen",
    `Zahlung eines Kunden an einem Auftrag buchen, Anzahlung oder Zahlung, auch zum Nachbuchen alter Zahlungen. auftrag (Deal-ID, finden mit crm_search), betragCents (ganze Cent, 200 € = 20000), geldort (${GELDORT}; wo das Geld eingegangen ist), datum JJJJ-MM-TT (Tag des Eingangs, Standard heute), zahlungsart (Überweisung, PayPal, Bar, Karte oder Sonstiges), zahler, referenz (Verwendungszweck), notiz, steuer (betriebseinnahme, Standard, oder nicht_steuerbar für Kaution und durchlaufende Posten; das zählt nicht auf den Auftragswert). Die Firma ist die des Auftrags. Höchstens 100.000 € je Zahlung, Datum ab 2020-01-01 und nicht in der Zukunft. Der Kunde bekommt durch die Buchung keine Nachricht. Liegt der Umzugstermin nach heute, bleibt die automatische Bewertungsanfrage nach dem Umzug möglich; ist er heute, vorbei oder unbekannt, wird für den Auftrag auch später keine mehr vorgemerkt (von Hand geht sie weiter). Das Feld bewertungsAutomatikGesperrt in der Antwort sagt, was gilt, auch in der Vorschau. Nur mit kundeBenachrichtigen: true können die Meldung „Anzahlung erhalten“ und nach voller Zahlung die automatische Bewertungsanfrage rausgehen. Ist der Auftrag durchgeführt, die Rechnung gestellt und nichts mehr offen, wechselt er auf Bezahlt; offene Entwürfe für Zahlungserinnerungen werden gestoppt. Gleicher Betrag am selben Auftrag im Fenster ±3 Tage: Warnung, gebucht wird dann nur mit trotzDublette: true. Warnung auch, wenn die Zahlungen den Auftragswert übersteigen. Die Vorschau zeigt Auftrag, bisher gezahlt, Summe danach, offenen Rest und den Bestand des Geldorts vorher und danach. dryRun Standard true.`,
    {
      auftrag: z.string(),
      betragCents: z.number(),
      geldort: z.string(),
      datum: z.string().optional(),
      zahlungsart: z.string().optional(),
      zahler: z.string().optional(),
      referenz: z.string().optional(),
      notiz: z.string().optional(),
      steuer: z.enum(["betriebseinnahme", "nicht_steuerbar"]).optional(),
      kundeBenachrichtigen: z.boolean().optional().describe("Standard false: keine Nachricht an den Kunden."),
      trotzDublette: z.boolean().optional(),
      dryRun,
    }
  );
  geldTool(
    "crm_geldort_startbestand",
    `Startbestand eines Geldorts setzen (nur Admins): geldort (${GELDORT}), startbestandCents (ganze Cent, auch negativ, etwa beim Inhaber), startDatum JJJJ-MM-TT optional (ab dann zählen Zu- und Abgänge). Die Vorschau zeigt Startbestand und Bestand vorher und danach. dryRun Standard true.`,
    { geldort: z.string(), startbestandCents: z.number(), startDatum: z.string().optional(), dryRun }
  );

  tool(
    server,
    "crm_api",
    "Raw authenticated request to any /api/… path (escape hatch). A binary response (image, PDF) is wrapped as { _binary: true, mimeType, byteLength, contentBase64 } rather than being parsed as JSON, and a path with no route handler reports NOT_JSON_HTML instead of dumping the Next.js app shell. For inbox attachment bytes prefer crm_get_attachment — it returns a renderable image block; crm_api only ever gives you base64. Deal-field KI suggestions: GET /api/v1/deals/enrichment-suggestions and POST /api/v1/deals/{recordId}/enrichment-suggestions/{suggestionId} with {action:accept|reject}. Money: do NOT book expenses through crm_api. Use crm_ausgabe_buchen (preview with dryRun, duplicate warning, splits across deals), crm_ausgabe_stornieren and crm_konto_buchen. Customer payments: use crm_kundenzahlung_buchen (POST /api/v1/deals/{id}/payments is for humans only). Writing to /api/v1/deals/{id}/expenses, /api/v1/financial/bookings, employee-costs, employee ledger, /lohn and private-transactions, and reading wages, employee accounts or private transactions, needs a key with the scope „Lohn und Geld“ (otherwise 403). Without it, finance reads leave out wages per person, employee accounts and private transactions.",
    {
      method: z.enum(["GET", "POST", "PATCH", "PUT", "DELETE"]).optional(),
      path: z.string(),
      query: z.record(z.unknown()).optional(),
      body: z.unknown().optional(),
    },
    req
  );
}

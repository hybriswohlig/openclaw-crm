import { db } from "@/db";
import {
  channelAccounts,
  inboxConversations,
  inboxContacts,
  inboxMessages,
  inboxMessageAttachments,
  type AgentConversationState,
} from "@/db/schema/inbox";
import { objects, attributes, statuses } from "@/db/schema/objects";
import { records, recordValues } from "@/db/schema/records";
import { quotations } from "@/db/schema/quotations";
import { eq, ne, and, or, desc, lt, isNotNull, isNull, inArray, notInArray, ilike, exists, sql } from "drizzle-orm";
import { getEmailAccountConfigs } from "@/lib/email-accounts";
import {
  isKleinanzeigenEmail,
  parseKleinanzeigenBody,
  stripKleinanzeigenSuffix,
} from "./inbox-kleinanzeigen";
import { createRecord, updateRecord } from "./records";
import { classifyAndStampFromConversation, stampDealSourceIfEmpty } from "./deal-attribution";
import { neueAnfrageStufeId } from "./stufen-wahl";
import { extractDealInsights } from "./deal-insights";
import { applyDealInsights } from "./deal-insights-apply";
import { excludeInternalPhotoMessages, findDealInternalPhoto, listDealInternalPhotos } from "./deal-photos";
import { isInternalPhotoCarrier, PORTAL_UPLOAD_PREFIX } from "@/lib/deal-photo-upload";
import type { FotoHerkunft } from "@/lib/updates";
import { isKontaktart } from "@/lib/kontaktart";

// ─── Channel account management ───────────────────────────────────────────────

export async function getChannelAccounts(workspaceId: string) {
  return db
    .select()
    .from(channelAccounts)
    .where(eq(channelAccounts.workspaceId, workspaceId))
    .orderBy(channelAccounts.createdAt);
}

export async function createChannelAccount(
  workspaceId: string,
  input: {
    name: string;
    channelType: "email" | "whatsapp";
    address: string;
    credential?: string;
    operatingCompanyRecordId?: string;
    imapHost?: string;
    smtpHost?: string;
    wabaId?: string;
    waPhoneNumberId?: string;
    waDisplayPhoneNumber?: string;
    /**
     * Only meaningful for WhatsApp/Baileys rows (waPhoneNumberId IS NULL).
     * 'openclaw' = legacy external bridge, 'inhouse' = our new in-house bridge.
     */
    baileysBridgeProvider?: "openclaw" | "inhouse";
  }
) {
  const [row] = await db
    .insert(channelAccounts)
    .values({ workspaceId, ...input })
    .returning();
  return row;
}

export async function updateChannelAccount(
  workspaceId: string,
  id: string,
  input: Partial<{
    name: string;
    credential: string | null;
    operatingCompanyRecordId: string | null;
    isActive: boolean;
    imapHost: string | null;
    smtpHost: string | null;
    wabaId: string | null;
    waPhoneNumberId: string | null;
    waDisplayPhoneNumber: string | null;
    baileysBridgeProvider: "openclaw" | "inhouse";
  }>
) {
  const [row] = await db
    .update(channelAccounts)
    .set({ ...input, updatedAt: new Date() })
    .where(and(eq(channelAccounts.workspaceId, workspaceId), eq(channelAccounts.id, id)))
    .returning();
  return row ?? null;
}

export async function deleteChannelAccount(workspaceId: string, id: string) {
  const [row] = await db
    .delete(channelAccounts)
    .where(and(eq(channelAccounts.workspaceId, workspaceId), eq(channelAccounts.id, id)))
    .returning({ id: channelAccounts.id });
  return row ?? null;
}

/** Ensure env-defined email accounts exist as channel accounts in the DB. */
export async function seedEmailAccountsFromEnv(workspaceId: string) {
  const configs = getEmailAccountConfigs();
  for (const cfg of configs) {
    const existing = await db
      .select({ id: channelAccounts.id })
      .from(channelAccounts)
      .where(
        and(
          eq(channelAccounts.workspaceId, workspaceId),
          eq(channelAccounts.address, cfg.address)
        )
      )
      .limit(1);

    if (existing.length === 0) {
      await db.insert(channelAccounts).values({
        workspaceId,
        channelType: "email",
        name: cfg.address,
        address: cfg.address,
        credential: cfg.password,
        imapHost: cfg.imapHost,
        smtpHost: cfg.smtpHost,
        isActive: true,
      });
    } else {
      // Always keep credential in sync with env
      await db
        .update(channelAccounts)
        .set({ credential: cfg.password, updatedAt: new Date() })
        .where(
          and(
            eq(channelAccounts.workspaceId, workspaceId),
            eq(channelAccounts.address, cfg.address)
          )
        );
    }
  }
}

// ─── Conversation list ────────────────────────────────────────────────────────

export interface ConversationListItem {
  id: string;
  channelAccountId: string;
  channelType: "email" | "whatsapp";
  channelName: string;
  channelAddress: string;
  operatingCompanyRecordId: string | null;
  contactId: string;
  crmRecordId: string | null;
  contactName: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  multiCompanyFlag: boolean;
  subject: string | null;
  status: "open" | "resolved" | "spam";
  lane: "lead" | "info" | "spam" | "review" | "kein_lead";
  kontaktart: string;
  lastMessageAt: Date | null;
  lastMessagePreview: string | null;
  unreadCount: number;
  dealRecordId: string | null;
  aiPaused: boolean;
  /** True while the last customer message is still unanswered. */
  aiNeedsReply: boolean;
  /** Cached agent classification (stage/priority/missing) for inbox badges. */
  agentState: AgentConversationState | null;
  /** True for Kleinanzeigen relay threads — lets the email area keep them separate. */
  isKleinanzeigen: boolean;
}

export async function listConversations(
  workspaceId: string,
  opts: {
    channelAccountId?: string;
    operatingCompanyRecordId?: string;
    /** Filter to a single channel medium. Used by the dedicated /email area. */
    channelType?: "email" | "whatsapp";
    status?: "open" | "resolved" | "spam";
    /** Triage lane (KOT-IDENTITY Phase 6). 'all' = no lane filter. */
    lane?: "lead" | "info" | "spam" | "review" | "kein_lead" | "all";
    /** Kontaktart slug. Only applied when it is one of the six known values. */
    kontaktart?: string;
    /**
     * Lanes to EXCLUDE. The dedicated /email area passes ['lead'] so the lead
     * pipeline (owned by the main Inbox) never duplicates into the mail client.
     */
    excludeLanes?: ("lead" | "info" | "spam" | "review" | "kein_lead")[];
    /**
     * Free-text search over contact name, subject, peer identifier and message
     * bodies. When set, the status/lane filters are IGNORED — the operator is
     * looking for "the thread where someone mentioned Klavier", regardless of
     * which lane or status it ended up in.
     */
    q?: string;
    /** Restrict to a single conversation id (deep-link restore, Paket 4). */
    id?: string;
    limit?: number;
    cursor?: string; // lastMessageAt ISO
  } = {}
): Promise<ConversationListItem[]> {
  // Raised from 50 → 500. The inbox UI has no pagination; with 215+ open
  // conversations the default cap silently hid the older ones. 500 covers
  // the current dataset (≈263 total) with headroom; safe given indexes on
  // workspace_id + last_message_at and the tiny per-row payload.
  const { limit = 500 } = opts;

  // ILIKE pattern for the free-text search; % and _ in user input are escaped
  // so they match literally (Postgres default escape char is backslash).
  const q = opts.q?.trim() || undefined;
  const qPattern = q ? `%${q.replace(/[\\%_]/g, "\\$&")}%` : undefined;

  const rows = await db
    .select({
      id: inboxConversations.id,
      channelAccountId: inboxConversations.channelAccountId,
      channelType: channelAccounts.channelType,
      channelName: channelAccounts.name,
      channelAddress: channelAccounts.address,
      operatingCompanyRecordId: channelAccounts.operatingCompanyRecordId,
      contactId: inboxConversations.contactId,
      crmRecordId: inboxContacts.crmRecordId,
      contactName: inboxContacts.displayName,
      contactEmail: inboxContacts.email,
      contactPhone: inboxContacts.phone,
      multiCompanyFlag: inboxContacts.multiCompanyFlag,
      subject: inboxConversations.subject,
      status: inboxConversations.status,
      lane: inboxConversations.lane,
      kontaktart: inboxConversations.kontaktart,
      externalThreadId: inboxConversations.externalThreadId,
      lastMessageAt: inboxConversations.lastMessageAt,
      lastMessagePreview: inboxConversations.lastMessagePreview,
      unreadCount: inboxConversations.unreadCount,
      dealRecordId: inboxConversations.dealRecordId,
      aiPaused: inboxConversations.aiPaused,
      aiNeedsReply: inboxConversations.aiNeedsReply,
      agentState: inboxConversations.agentState,
    })
    .from(inboxConversations)
    .innerJoin(channelAccounts, eq(inboxConversations.channelAccountId, channelAccounts.id))
    .innerJoin(inboxContacts, eq(inboxConversations.contactId, inboxContacts.id))
    .where(
      and(
        eq(inboxConversations.workspaceId, workspaceId),
        opts.id ? eq(inboxConversations.id, opts.id) : undefined,
        !qPattern && opts.status ? eq(inboxConversations.status, opts.status) : undefined,
        opts.channelAccountId
          ? eq(inboxConversations.channelAccountId, opts.channelAccountId)
          : undefined,
        opts.operatingCompanyRecordId
          ? eq(channelAccounts.operatingCompanyRecordId, opts.operatingCompanyRecordId)
          : undefined,
        !qPattern && opts.lane && opts.lane !== "all"
          ? eq(inboxConversations.lane, opts.lane)
          : undefined,
        !qPattern && opts.kontaktart && isKontaktart(opts.kontaktart)
          ? eq(inboxConversations.kontaktart, opts.kontaktart)
          : undefined,
        !qPattern && opts.excludeLanes && opts.excludeLanes.length > 0
          ? notInArray(inboxConversations.lane, opts.excludeLanes)
          : undefined,
        opts.channelType
          ? eq(channelAccounts.channelType, opts.channelType)
          : undefined,
        qPattern
          ? or(
              ilike(inboxContacts.displayName, qPattern),
              ilike(inboxConversations.subject, qPattern),
              ilike(inboxContacts.email, qPattern),
              ilike(inboxContacts.phone, qPattern),
              ilike(inboxConversations.externalThreadId, qPattern),
              exists(
                db
                  .select({ one: sql`1` })
                  .from(inboxMessages)
                  .where(
                    and(
                      eq(inboxMessages.conversationId, inboxConversations.id),
                      ilike(inboxMessages.body, qPattern)
                    )
                  )
              )
            )
          : undefined,
      )
    )
    .orderBy(desc(inboxConversations.lastMessageAt))
    .limit(limit);

  // Retroactively clean Kleinanzeigen contact names for already-stored rows, and
  // tag each row as Kleinanzeigen or not so the email area can split them out.
  return rows.map((r) => {
    const { externalThreadId, ...rest } = r;
    const isKleinanzeigen = istKleinanzeigenGespraech({
      externalThreadId,
      contactEmail: rest.contactEmail,
      subject: rest.subject,
    });
    return {
      ...rest,
      contactName: rest.contactName ? stripKleinanzeigenSuffix(rest.contactName) : rest.contactName,
      lastMessagePreview: rest.lastMessagePreview
        ? cleanPreview(rest.lastMessagePreview)
        : rest.lastMessagePreview,
      isKleinanzeigen,
    };
  }) as ConversationListItem[];
}

/**
 * Single conversation in exactly the list-item shape (Paket 4: ?conv= deep
 * link). Reuses listConversations so the client can drop the row straight into
 * the same state as the list. Deliberately ignores status/lane — the link must
 * also resolve resolved threads and other lanes.
 */
export async function getConversationForClient(
  workspaceId: string,
  id: string
): Promise<ConversationListItem | null> {
  const [row] = await listConversations(workspaceId, { id, limit: 1 });
  return row ?? null;
}

/**
 * Kleinanzeigen relay thread? Same rule as the list (`isKleinanzeigen`):
 * relay address as thread key, or relay sender / subject. Shared with the new
 * inbox list (`services/inbox-neu.ts`).
 */
export function istKleinanzeigenGespraech(g: {
  externalThreadId: string | null;
  contactEmail: string | null;
  subject: string | null;
}): boolean {
  return (
    /@mail\.kleinanzeigen\.de$/i.test(g.externalThreadId ?? "") ||
    isKleinanzeigenEmail(g.contactEmail ?? "", g.subject ?? "")
  );
}

/** Strip obvious Kleinanzeigen boilerplate from a stored preview string. */
export function cleanPreview(preview: string): string {
  return preview
    .replace(/^.*?(?:Nachricht|Antwort)\s+von[^:]*?(?:\(Tel\.?:[^)]*\))?\s*/i, "")
    .replace(/Beantworte diese Nachricht.*/i, "")
    .replace(/Schütze dich vor Betrug.*/i, "")
    .replace(/Ein Interessent hat eine Anfrage.*?gesendet\.?/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

// ─── Messages ─────────────────────────────────────────────────────────────────

export interface MessageAttachmentListItem {
  id: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
}

export async function getMessages(conversationId: string, workspaceId: string) {
  const rows = await db
    .select()
    .from(inboxMessages)
    .where(
      and(
        eq(inboxMessages.conversationId, conversationId),
        eq(inboxMessages.workspaceId, workspaceId),
        excludeInternalPhotoMessages()
      )
    )
    .orderBy(inboxMessages.sentAt, inboxMessages.createdAt);

  // Attachments are fetched in a single round-trip and then grouped by
  // message id. We exclude file_content here — the inbox only needs the
  // metadata to render <img src="/api/.../content" /> tags; bytes are
  // streamed on demand by the content route.
  const attachmentRows = rows.length
    ? await db
        .select({
          id: inboxMessageAttachments.id,
          messageId: inboxMessageAttachments.messageId,
          fileName: inboxMessageAttachments.fileName,
          mimeType: inboxMessageAttachments.mimeType,
          fileSize: inboxMessageAttachments.fileSize,
        })
        .from(inboxMessageAttachments)
        .where(
          and(
            eq(inboxMessageAttachments.conversationId, conversationId),
            eq(inboxMessageAttachments.workspaceId, workspaceId)
          )
        )
    : [];

  const byMessage = new Map<string, MessageAttachmentListItem[]>();
  for (const a of attachmentRows) {
    const list = byMessage.get(a.messageId) ?? [];
    list.push({ id: a.id, fileName: a.fileName, mimeType: a.mimeType, fileSize: a.fileSize });
    byMessage.set(a.messageId, list);
  }

  return rows.map((m) => {
    const attachments = byMessage.get(m.id) ?? [];
    const from = m.fromAddress ?? "";
    const subject = m.subject ?? "";
    if (!isKleinanzeigenEmail(from, subject)) return { ...m, attachments };
    const cleaned = parseKleinanzeigenBody(m.body ?? "", m.bodyHtml);
    return cleaned && cleaned !== m.body
      ? { ...m, body: cleaned, attachments }
      : { ...m, attachments };
  });
}

// ─── Person timeline (KOT-IDENTITY Phase 5b, merged view) ─────────────────────
// Merge all messages of a person's conversations into one chronological stream,
// each tagged with its channel, so the operator sees everything at a glance.
export interface PersonTimelineMessage {
  id: string;
  conversationId: string;
  direction: "inbound" | "outbound";
  body: string;
  sentAt: Date | null;
  /** Eingang im CRM; Ersatzzeit, wenn sentAt fehlt. */
  createdAt: Date;
  channelType: "email" | "whatsapp" | "sms";
  isKleinanzeigen: boolean;
  status: string;
  attachments: MessageAttachmentListItem[];
}

export async function getPersonMessages(workspaceId: string, conversationIds: string[]): Promise<PersonTimelineMessage[]> {
  if (conversationIds.length === 0) return [];
  const rows = await db
    .select({
      id: inboxMessages.id,
      conversationId: inboxMessages.conversationId,
      direction: inboxMessages.direction,
      body: inboxMessages.body,
      bodyHtml: inboxMessages.bodyHtml,
      fromAddress: inboxMessages.fromAddress,
      subject: inboxMessages.subject,
      sentAt: inboxMessages.sentAt,
      createdAt: inboxMessages.createdAt,
      status: inboxMessages.status,
      channelType: channelAccounts.channelType,
      externalThreadId: inboxConversations.externalThreadId,
    })
    .from(inboxMessages)
    .innerJoin(inboxConversations, eq(inboxMessages.conversationId, inboxConversations.id))
    .innerJoin(channelAccounts, eq(inboxConversations.channelAccountId, channelAccounts.id))
    .where(
      and(
        eq(inboxMessages.workspaceId, workspaceId),
        inArray(inboxMessages.conversationId, conversationIds),
        excludeInternalPhotoMessages()
      )
    )
    .orderBy(inboxMessages.sentAt, inboxMessages.createdAt);

  const attRows = await db
    .select({ id: inboxMessageAttachments.id, messageId: inboxMessageAttachments.messageId, fileName: inboxMessageAttachments.fileName, mimeType: inboxMessageAttachments.mimeType, fileSize: inboxMessageAttachments.fileSize })
    .from(inboxMessageAttachments)
    .where(and(eq(inboxMessageAttachments.workspaceId, workspaceId), inArray(inboxMessageAttachments.conversationId, conversationIds)));
  const byMsg = new Map<string, MessageAttachmentListItem[]>();
  for (const a of attRows) {
    const list = byMsg.get(a.messageId) ?? [];
    list.push({ id: a.id, fileName: a.fileName, mimeType: a.mimeType, fileSize: a.fileSize });
    byMsg.set(a.messageId, list);
  }

  return rows.map((m) => {
    const isKa = /@mail\.kleinanzeigen\.de$/i.test(m.externalThreadId ?? "") || isKleinanzeigenEmail(m.fromAddress ?? "", m.subject ?? "");
    let body = m.body ?? "";
    if (isKa) {
      const cleaned = parseKleinanzeigenBody(body, m.bodyHtml);
      if (cleaned) body = cleaned;
    }
    return {
      id: m.id,
      conversationId: m.conversationId,
      direction: m.direction as "inbound" | "outbound",
      body,
      sentAt: m.sentAt,
      createdAt: m.createdAt,
      channelType: m.channelType as "email" | "whatsapp" | "sms",
      isKleinanzeigen: isKa,
      status: m.status,
      attachments: byMsg.get(m.id) ?? [],
    };
  });
}

/** List attachments (metadata only) linked to a CRM deal via its conversation. */
/**
 * Herkunft eines Anhangs: eingehend oder im Portal hochgeladen = vom Kunden,
 * interner Träger = intern, sonst von uns gesendet. Fotoanalyse und Inventar
 * lesen nur eingehende Bilder; ein zurückgeschicktes, markiertes Bild zählt nie doppelt.
 */
export function anhangHerkunft(direction: string, externalMessageId: string | null): FotoHerkunft {
  if (isInternalPhotoCarrier(externalMessageId)) return "intern";
  if (direction === "inbound" || (externalMessageId ?? "").startsWith(PORTAL_UPLOAD_PREFIX)) return "kunde";
  return "wir";
}

export async function getAttachmentsForDeal(
  dealRecordId: string,
  workspaceId: string
) {
  const rows = await db
    .select({
      id: inboxMessageAttachments.id,
      fileName: inboxMessageAttachments.fileName,
      mimeType: inboxMessageAttachments.mimeType,
      fileSize: inboxMessageAttachments.fileSize,
      createdAt: inboxMessageAttachments.createdAt,
      conversationId: inboxMessageAttachments.conversationId,
      messageId: inboxMessageAttachments.messageId,
      externalMessageId: inboxMessages.externalMessageId,
      direction: inboxMessages.direction,
      crewFreigegebenAt: inboxMessageAttachments.crewFreigegebenAt,
      crewGesperrtAt: inboxMessageAttachments.crewGesperrtAt,
    })
    .from(inboxMessageAttachments)
    .innerJoin(inboxMessages, eq(inboxMessages.id, inboxMessageAttachments.messageId))
    .where(
      and(
        eq(inboxMessageAttachments.workspaceId, workspaceId),
        eq(inboxMessageAttachments.dealRecordId, dealRecordId)
      )
    )
    .orderBy(desc(inboxMessageAttachments.createdAt));

  const internal = await listDealInternalPhotos(workspaceId, dealRecordId);

  const mapped = [
    ...rows.map(({ externalMessageId, direction, ...row }) => ({
      ...row,
      // Updates-Panel: Bilder vom Kunden getrennt von dem, was wir geschickt haben.
      herkunft: anhangHerkunft(direction, externalMessageId),
      // Agent JSON uploads stay on the deal and are not shown in the customer portal.
      customerVisible: !isInternalPhotoCarrier(externalMessageId),
      // Crew-Briefing: nur Chat-Anhänge lassen sich dort zeigen oder ausblenden.
      briefingMoeglich: true as const,
    })),
    ...internal.map((row) => ({
      id: row.id,
      fileName: row.fileName,
      mimeType: row.mimeType,
      fileSize: row.fileSize,
      createdAt: row.createdAt,
      conversationId: "",
      messageId: "",
      customerVisible: false as const,
      herkunft: "intern" as FotoHerkunft,
      crewFreigegebenAt: row.crewFreigegebenAt ?? null,
      crewGesperrtAt: null,
      briefingMoeglich: false as const,
    })),
  ];
  mapped.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  return mapped;
}

/**
 * Load ONE attachment including its bytes, scoped to the workspace.
 *
 * `fileContent` is stored base64 already, so this is the same payload the
 * `/content` route decodes for `<img>` — handed back verbatim so a JSON API
 * (and through it an MCP agent) can carry the pixels without a binary body.
 *
 * Pass `dealRecordId` to additionally require the attachment to belong to that
 * deal; a mismatch is indistinguishable from "does not exist" on purpose.
 */
export async function getAttachmentWithContent(
  attachmentId: string,
  workspaceId: string,
  opts: { dealRecordId?: string } = {}
) {
  const [row] = await db
    .select({
      id: inboxMessageAttachments.id,
      fileName: inboxMessageAttachments.fileName,
      mimeType: inboxMessageAttachments.mimeType,
      fileSize: inboxMessageAttachments.fileSize,
      fileContent: inboxMessageAttachments.fileContent,
      transcript: inboxMessageAttachments.transcript,
      createdAt: inboxMessageAttachments.createdAt,
      conversationId: inboxMessageAttachments.conversationId,
      messageId: inboxMessageAttachments.messageId,
      dealRecordId: inboxMessageAttachments.dealRecordId,
    })
    .from(inboxMessageAttachments)
    .where(
      and(
        eq(inboxMessageAttachments.id, attachmentId),
        eq(inboxMessageAttachments.workspaceId, workspaceId),
        ...(opts.dealRecordId
          ? [eq(inboxMessageAttachments.dealRecordId, opts.dealRecordId)]
          : [])
      )
    )
    .limit(1);

  if (row) return row;

  const internal = await findDealInternalPhoto(workspaceId, attachmentId, opts);
  if (!internal) return null;
  return {
    id: internal.id,
    fileName: internal.fileName,
    mimeType: internal.mimeType,
    fileSize: internal.fileSize,
    fileContent: internal.fileContent,
    transcript: null,
    createdAt: internal.createdAt,
    conversationId: "",
    messageId: "",
    dealRecordId: internal.dealRecordId,
  };
}

export async function markConversationRead(conversationId: string, workspaceId: string) {
  await db
    .update(inboxMessages)
    .set({ isRead: true })
    .where(
      and(
        eq(inboxMessages.conversationId, conversationId),
        eq(inboxMessages.workspaceId, workspaceId)
      )
    );
  await db
    .update(inboxConversations)
    .set({ unreadCount: 0, updatedAt: new Date() })
    .where(
      and(
        eq(inboxConversations.id, conversationId),
        eq(inboxConversations.workspaceId, workspaceId)
      )
    );
}

export async function updateConversationStatus(
  conversationId: string,
  workspaceId: string,
  status: "open" | "resolved" | "spam"
) {
  const [current] = await db
    .select({ lane: inboxConversations.lane, kontaktart: inboxConversations.kontaktart })
    .from(inboxConversations)
    .where(
      and(
        eq(inboxConversations.id, conversationId),
        eq(inboxConversations.workspaceId, workspaceId)
      )
    )
    .limit(1);
  if (!current) return null;

  // Spam-markieren ist DIE manuelle Triage-Aktion des Operators: Lane folgt
  // dem Status (classifiedBy=manual, wird von Ingest/Skripten nie überstimmt).
  // Wieder-Öffnen einer manuell gespamten Konversation hebt die Lane zurück.
  const laneUpdate =
    status === "spam"
      ? {
          lane: "spam" as const,
          classifiedBy: "manual" as const,
          classificationReason: "vom Operator als Spam markiert",
          aiNeedsReply: false,
        }
      : status === "open" && current.lane === "spam"
        ? {
            lane: (current.kontaktart && current.kontaktart !== "lead_kunde" ? "kein_lead" : "lead") as
              | "lead"
              | "kein_lead",
            classifiedBy: "manual" as const,
            classificationReason: "vom Operator wieder geöffnet",
          }
        : {};

  const [row] = await db
    .update(inboxConversations)
    .set({ status, ...laneUpdate, updatedAt: new Date() })
    .where(
      and(
        eq(inboxConversations.id, conversationId),
        eq(inboxConversations.workspaceId, workspaceId)
      )
    )
    .returning();
  if (!row) return null;

  if (status === "spam") {
    // Aufgeräumt wird nur ein nachweislich unberührter Auto-Deal — siehe Guards
    // in cleanupNoiseDeal. Fehler blockieren die Statusänderung nicht.
    try {
      await cleanupNoiseDeal({ workspaceId, conversationId });
    } catch (err) {
      console.error("[inbox] noise-deal cleanup failed (non-blocking):", err);
    }
  }
  return row;
}

/**
 * Manually link a conversation to a CRM deal (Inbox-Triage). Verifies the deal
 * record is live and belongs to this workspace, writes the link on the
 * conversation and back-fills the duplicated dealRecordId on the conversation's
 * attachments (see schema comment on inbox_message_attachments) so the lead's
 * file list stays complete.
 */
export async function linkConversationToDeal(
  conversationId: string,
  workspaceId: string,
  dealRecordId: string
) {
  const [deal] = await db
    .select({ id: records.id })
    .from(records)
    .innerJoin(objects, eq(records.objectId, objects.id))
    .where(
      and(
        eq(records.id, dealRecordId),
        eq(objects.workspaceId, workspaceId),
        isNull(records.deletedAt)
      )
    )
    .limit(1);
  if (!deal) return { error: "deal_not_found" as const };

  const [row] = await db
    .update(inboxConversations)
    .set({ dealRecordId, updatedAt: new Date() })
    .where(
      and(
        eq(inboxConversations.id, conversationId),
        eq(inboxConversations.workspaceId, workspaceId)
      )
    )
    .returning();
  if (!row) return { error: "conversation_not_found" as const };

  await db
    .update(inboxMessageAttachments)
    .set({ dealRecordId })
    .where(
      and(
        eq(inboxMessageAttachments.conversationId, conversationId),
        eq(inboxMessageAttachments.workspaceId, workspaceId)
      )
    );

  await classifyAndStampFromConversation(conversationId, dealRecordId);

  return { conversation: row };
}

/**
 * Per-conversation sales-agent kill switch. paused=true stops the agent on this
 * thread; paused=false hands it back. When handing back to the agent we also
 * re-arm aiNeedsReply if the last message is an unanswered customer message, so
 * the worker picks it up on the next tick.
 */
export async function setConversationAiPaused(
  conversationId: string,
  workspaceId: string,
  paused: boolean
) {
  const set: Record<string, unknown> = { aiPaused: paused, updatedAt: new Date() };

  if (!paused) {
    const [last] = await db
      .select({ direction: inboxMessages.direction })
      .from(inboxMessages)
      .where(eq(inboxMessages.conversationId, conversationId))
      .orderBy(desc(inboxMessages.sentAt), desc(inboxMessages.createdAt))
      .limit(1);
    if (last?.direction === "inbound") set.aiNeedsReply = true;
  }

  const [row] = await db
    .update(inboxConversations)
    .set(set)
    .where(
      and(
        eq(inboxConversations.id, conversationId),
        eq(inboxConversations.workspaceId, workspaceId)
      )
    )
    .returning();
  return row ?? null;
}

/**
 * Operator override of the agent funnel stage shown as the inbox badge. The
 * classify cron derives the stage automatically, but the badge is sometimes
 * stale — this lets whoever works the inbox correct it by hand. We merge the
 * new stage into the existing agentState (seeding a minimal one if the
 * conversation was never classified) and stamp classifiedAt so the manual
 * value is treated as the latest classification.
 */
export async function setConversationAgentStage(
  conversationId: string,
  workspaceId: string,
  stage: AgentConversationState["stage"]
) {
  const [conv] = await db
    .select({ agentState: inboxConversations.agentState })
    .from(inboxConversations)
    .where(
      and(
        eq(inboxConversations.id, conversationId),
        eq(inboxConversations.workspaceId, workspaceId)
      )
    )
    .limit(1);
  if (!conv) return null;

  const prev = conv.agentState;
  const nowIso = new Date().toISOString();
  const nextState: AgentConversationState = prev
    ? { ...prev, stage, classifiedAt: nowIso }
    : {
        stage,
        priority: "mittel",
        missing: [],
        eligible: false,
        ineligibleReason: "manuell gesetzt",
        classifiedAt: nowIso,
      };

  const [row] = await db
    .update(inboxConversations)
    .set({ agentState: nextState, updatedAt: new Date() })
    .where(
      and(
        eq(inboxConversations.id, conversationId),
        eq(inboxConversations.workspaceId, workspaceId)
      )
    )
    .returning();
  return row ?? null;
}

// ─── Auto-deal creation ───────────────────────────────────────────────────────
// Invoked from channel ingest paths (inbox-email.ts for Kleinanzeigen today,
// future: WhatsApp, CloudTalk, etc.) when a brand-new inbound conversation is
// created. Sets `inboxConversations.dealRecordId` so the chat is linked to the
// new deal. To link a second channel (e.g. same customer moves from
// Kleinanzeigen to WhatsApp) to the SAME deal, just write that existing
// dealRecordId onto the new conversation — no helper call needed.

/**
 * Create a "Neue Anfrage"-stage deal for a newly created conversation and link
 * the two via `inboxConversations.dealRecordId`. Failures are logged but
 * never thrown — deal creation must never block message ingest.
 *
 * Returns the new deal record ID, or null if creation was skipped/failed.
 */
// Deal stages that count as "closed" — a closed deal is NOT reused, a fresh
// inquiry on the same person+company opens a new lead. Muss die REALE
// Stage-Taxonomie abdecken: "Durchgeführt"/"Done"/"Paid" fehlten, wodurch
// Wiederholungskunden an ihren abgeschlossenen Alt-Deal angehängt wurden.
const CLOSED_STAGE_RE = /gewonnen|won|verloren|lost|abgeschlossen|closed|abgesagt|storniert|abgelehnt|kein\s*interesse|durchgef(?:ü|ue)hrt|erledigt|bezahlt|\bdone\b|\bpaid\b/i;

/**
 * KOT-IDENTITY deal-reuse: find an OPEN deal that already belongs to this person
 * AND this operating company, so a second channel (or a re-contact) does not mint
 * a duplicate lead. Returns null if none — the caller then creates a new deal.
 * Conservative: when the stage taxonomy is unknown, treats a deal as open
 * (false-split of a deal is cheap; merging two real jobs is destructive).
 */
async function findReusableOpenDeal(
  dealObjectId: string,
  personRecordId: string,
  operatingCompanyRecordId: string | null
): Promise<string | null> {
  if (!operatingCompanyRecordId) return null;
  const attrRows = await db
    .select({ id: attributes.id, slug: attributes.slug })
    .from(attributes)
    .where(eq(attributes.objectId, dealObjectId));
  const aBySlug = new Map(attrRows.map((a) => [a.slug, a.id]));
  const assocAttr = aBySlug.get("associated_people");
  const ocAttr = aBySlug.get("operating_company");
  const stageAttr = aBySlug.get("stage");
  if (!assocAttr || !ocAttr) return null;

  const personDeals = await db
    .select({ rid: recordValues.recordId })
    .from(recordValues)
    .where(and(eq(recordValues.attributeId, assocAttr), eq(recordValues.referencedRecordId, personRecordId)));
  const personDealIds = [...new Set(personDeals.map((r) => r.rid))];
  if (personDealIds.length === 0) return null;

  const ocDeals = await db
    .select({ rid: recordValues.recordId })
    .from(recordValues)
    .where(and(eq(recordValues.attributeId, ocAttr), eq(recordValues.referencedRecordId, operatingCompanyRecordId), inArray(recordValues.recordId, personDealIds)));
  const candidateIds = [...new Set(ocDeals.map((r) => r.rid))];
  if (candidateIds.length === 0) return null;

  const dealRows = await db
    .select({ id: records.id })
    .from(records)
    .where(and(inArray(records.id, candidateIds), isNull(records.deletedAt)))
    .orderBy(desc(records.createdAt));
  if (dealRows.length === 0) return null;

  let closedStatusIds = new Set<string>();
  if (stageAttr) {
    const statusRows = await db.select({ id: statuses.id, title: statuses.title }).from(statuses).where(eq(statuses.attributeId, stageAttr));
    closedStatusIds = new Set(statusRows.filter((s) => CLOSED_STAGE_RE.test(s.title)).map((s) => s.id));
  }
  for (const d of dealRows) {
    if (stageAttr && closedStatusIds.size > 0) {
      const [stageVal] = await db
        .select({ v: recordValues.textValue })
        .from(recordValues)
        .where(and(eq(recordValues.recordId, d.id), eq(recordValues.attributeId, stageAttr)))
        .limit(1);
      if (stageVal?.v && closedStatusIds.has(stageVal.v)) continue; // closed -> skip
    }
    return d.id; // open (or no closed taxonomy) -> reuse
  }
  return null;
}

export async function createDealForNewConversation(params: {
  workspaceId: string;
  conversationId: string;
  dealName: string;
  contactId?: string;
  channelAccountId?: string;
  /** Quelle title, e.g. "Kleinanzeigen". Empty stays empty rather than failing. */
  sourceChannel?: string | null;
  /** Ad title / id or `[variant|stadtteil|brand]` tag. */
  sourceDetail?: string | null;
  /** Inbound capture time. Not overwritten when Quelle is already set. */
  sourceReceivedAt?: Date | null;
  /** History import must not start the insights model. */
  skipAutoInsights?: boolean;
}): Promise<string | null> {
  const { workspaceId, conversationId, dealName, contactId, channelAccountId } = params;
  try {
    // 1. Resolve the workspace's `deals` object.
    const [dealObj] = await db
      .select({ id: objects.id })
      .from(objects)
      .where(and(eq(objects.workspaceId, workspaceId), eq(objects.slug, "deals")))
      .limit(1);
    if (!dealObj) {
      console.warn(`[inbox] no deals object for workspace ${workspaceId}`);
      return null;
    }

    // 1a. KOT-IDENTITY deal-reuse: if the resolved person already has an open
    // deal for this operating company, link the conversation to it instead of
    // minting a duplicate lead.
    if (contactId && channelAccountId) {
      const [contact] = await db.select({ crm: inboxContacts.crmRecordId }).from(inboxContacts).where(eq(inboxContacts.id, contactId)).limit(1);
      const [account] = await db.select({ opId: channelAccounts.operatingCompanyRecordId }).from(channelAccounts).where(eq(channelAccounts.id, channelAccountId)).limit(1);
      if (!contact?.crm || !account?.opId) {
        // Not an error, but the reuse gate is silently disabled in this state —
        // every new conversation mints a fresh deal. Surface it so config
        // drift (unassigned channel account) or a missed person link is
        // discovered here and not via duplicate leads.
        console.warn(
          `[inbox] deal-reuse skipped for conversation ${conversationId}: ` +
            `${!contact?.crm ? "contact has no CRM person link" : ""}` +
            `${!contact?.crm && !account?.opId ? "; " : ""}` +
            `${!account?.opId ? "channel account has no operating company" : ""}`
        );
      }
      if (contact?.crm && account?.opId) {
        const reuse = await findReusableOpenDeal(dealObj.id, contact.crm, account.opId);
        if (reuse) {
          await db
            .update(inboxConversations)
            .set({ dealRecordId: reuse, updatedAt: new Date() })
            .where(and(eq(inboxConversations.id, conversationId), eq(inboxConversations.workspaceId, workspaceId)));
          await db
            .update(inboxMessageAttachments)
            .set({ dealRecordId: reuse })
            .where(and(eq(inboxMessageAttachments.conversationId, conversationId), eq(inboxMessageAttachments.workspaceId, workspaceId)));
          await stampSourceForConversationDeal(params, reuse);
          return reuse;
        }
      }
    }

    // 2. Startstufe „Neue Anfrage“ (dieselbe Auswahl wie im ImmoScout-Abgleich).
    const inquiryId = await neueAnfrageStufeId(dealObj.id);
    if (!inquiryId) {
      console.warn(`[inbox] no deal stage available in workspace ${workspaceId}`);
      return null;
    }

    // 3. Create the deal record.
    const deal = await createRecord(
      dealObj.id,
      { name: dealName, stage: inquiryId },
      null
    );
    if (!deal) return null;

    // 4. Link Person + operating company to the deal (best-effort).
    const linkUpdates: Record<string, unknown> = {};

    if (contactId) {
      const [contact] = await db
        .select({ crmRecordId: inboxContacts.crmRecordId })
        .from(inboxContacts)
        .where(eq(inboxContacts.id, contactId))
        .limit(1);

      if (contact?.crmRecordId) {
        linkUpdates.associated_people = [contact.crmRecordId];
      }
    }

    if (channelAccountId) {
      const [account] = await db
        .select({ opId: channelAccounts.operatingCompanyRecordId })
        .from(channelAccounts)
        .where(eq(channelAccounts.id, channelAccountId))
        .limit(1);

      if (account?.opId) {
        linkUpdates.operating_company = account.opId;
      }
    }

    if (Object.keys(linkUpdates).length > 0) {
      await updateRecord(dealObj.id, deal.id, linkUpdates, null);
    }

    // 5. Link the conversation to the new deal.
    await db
      .update(inboxConversations)
      .set({ dealRecordId: deal.id, updatedAt: new Date() })
      .where(
        and(
          eq(inboxConversations.id, conversationId),
          eq(inboxConversations.workspaceId, workspaceId)
        )
      );

    // 6a. Back-fill any attachments that already landed on this conversation
    // before the deal existed. Ingest sometimes beats deal creation (e.g. the
    // message insert + media download finish before createDealForNewConversation
    // returns), so we sweep here to keep the lead's file list complete.
    await db
      .update(inboxMessageAttachments)
      .set({ dealRecordId: deal.id })
      .where(
        and(
          eq(inboxMessageAttachments.conversationId, conversationId),
          eq(inboxMessageAttachments.workspaceId, workspaceId)
        )
      );

    await stampSourceForConversationDeal(params, deal.id);

    // 7. Fire-and-forget: extract AI insights from the first message and
    // post an initial activity note. Only the note is auto-applied — field
    // updates are left for the user to review via the KI-Analyse panel.
    // History import skips this: the model must not run on a catch-up burst.
    if (params.skipAutoInsights) return deal.id;

    extractDealInsights(workspaceId, deal.id)
      .then((result) => {
        if (result.insights) {
          return applyDealInsights({
            workspaceId,
            dealRecordId: deal.id,
            insights: result.insights,
            appliedBy: null,
            selectedFields: [],   // Don't auto-write data fields
            applyStage: false,    // Don't auto-change stage
            applyNote: true,      // Post the initial activity note
          });
        }
      })
      .catch((err) => {
        console.error("[inbox] auto-insights extraction failed (non-blocking):", err);
      });

    return deal.id;
  } catch (err) {
    console.error("[inbox] createDealForNewConversation failed:", err);
    return null;
  }
}

/** Quelle is written only while empty. WhatsApp is inferred from the channel account. */
async function stampSourceForConversationDeal(
  params: {
    channelAccountId?: string;
    sourceChannel?: string | null;
    sourceDetail?: string | null;
    sourceReceivedAt?: Date | null;
  },
  dealRecordId: string
) {
  let title = params.sourceChannel ?? null;
  let receivedAt = params.sourceReceivedAt ?? null;
  if (!title && params.channelAccountId) {
    const [account] = await db
      .select({ channelType: channelAccounts.channelType })
      .from(channelAccounts)
      .where(eq(channelAccounts.id, params.channelAccountId))
      .limit(1);
    if (account?.channelType === "whatsapp") {
      title = "WhatsApp";
      if (!receivedAt) receivedAt = new Date();
    }
  }
  if (!title) return;
  await stampDealSourceIfEmpty({
    dealRecordId,
    sourceTitle: title,
    sourceDetail: params.sourceDetail,
    receivedAt,
  });
}

// ─── Noise-deal cleanup ───────────────────────────────────────────────────────

/**
 * Inverse of createDealForNewConversation for conversations that turn out to be
 * noise (Operator markiert Spam, Lane-Reklassifizierung auf info/spam): soft-
 * delete the auto-minted deal — but ONLY when it is provably untouched:
 *   - no other conversation references it,
 *   - its stage is still the initial "Neue Anfrage"/"Inquiry" status,
 *   - it has no quotations.
 * Uses the same reversible mechanism as person merge / repair-lid-splits
 * (records.deleted_at). Never throws business errors — returns what happened.
 */
export async function cleanupNoiseDeal(params: {
  workspaceId: string;
  conversationId: string;
  /** true = only report what would happen, mutate nothing. */
  dryRun?: boolean;
}): Promise<{
  action: "deleted" | "would-delete" | "kept" | "none";
  reason: string;
  dealRecordId?: string;
}> {
  const { workspaceId, conversationId, dryRun } = params;

  const [conv] = await db
    .select({ dealRecordId: inboxConversations.dealRecordId })
    .from(inboxConversations)
    .where(
      and(
        eq(inboxConversations.id, conversationId),
        eq(inboxConversations.workspaceId, workspaceId)
      )
    )
    .limit(1);
  if (!conv?.dealRecordId) return { action: "none", reason: "kein Deal verknüpft" };
  const dealId = conv.dealRecordId;

  const siblings = await db
    .select({ id: inboxConversations.id })
    .from(inboxConversations)
    .where(
      and(
        eq(inboxConversations.dealRecordId, dealId),
        ne(inboxConversations.id, conversationId)
      )
    );
  if (siblings.length > 0) {
    return {
      action: "kept",
      reason: `Deal hat ${siblings.length} weitere Konversation(en)`,
      dealRecordId: dealId,
    };
  }

  const [deal] = await db
    .select({ objectId: records.objectId, deletedAt: records.deletedAt })
    .from(records)
    .where(eq(records.id, dealId))
    .limit(1);
  if (!deal || deal.deletedAt) return { action: "none", reason: "Deal existiert nicht mehr" };

  const [stageAttr] = await db
    .select({ id: attributes.id })
    .from(attributes)
    .where(and(eq(attributes.objectId, deal.objectId), eq(attributes.slug, "stage")))
    .limit(1);
  if (!stageAttr) {
    return { action: "kept", reason: "Stage-Attribut nicht auflösbar (konservativ behalten)", dealRecordId: dealId };
  }
  const stageRows = await db
    .select({ id: statuses.id, title: statuses.title })
    .from(statuses)
    .where(eq(statuses.attributeId, stageAttr.id));
  const initialIds = new Set(
    stageRows.filter((s) => /^(neue anfrage|inquiry)$/i.test(s.title)).map((s) => s.id)
  );
  const [stageVal] = await db
    .select({ v: recordValues.textValue })
    .from(recordValues)
    .where(and(eq(recordValues.recordId, dealId), eq(recordValues.attributeId, stageAttr.id)))
    .limit(1);
  if (!stageVal?.v || !initialIds.has(stageVal.v)) {
    return { action: "kept", reason: "Deal wurde bearbeitet (Stage nicht mehr 'Neue Anfrage')", dealRecordId: dealId };
  }

  const [quote] = await db
    .select({ id: quotations.id })
    .from(quotations)
    .where(eq(quotations.dealRecordId, dealId))
    .limit(1);
  if (quote) return { action: "kept", reason: "Deal hat Angebote", dealRecordId: dealId };

  if (dryRun) return { action: "would-delete", reason: "unberührter Noise-Deal", dealRecordId: dealId };

  await db.update(records).set({ deletedAt: new Date() }).where(eq(records.id, dealId));
  await db
    .update(inboxConversations)
    .set({ dealRecordId: null, updatedAt: new Date() })
    .where(eq(inboxConversations.id, conversationId));
  await db
    .update(inboxMessageAttachments)
    .set({ dealRecordId: null })
    .where(
      and(
        eq(inboxMessageAttachments.conversationId, conversationId),
        eq(inboxMessageAttachments.workspaceId, workspaceId)
      )
    );
  console.log(`[inbox] Noise-Deal ${dealId} soft-gelöscht (Konversation ${conversationId})`);
  return { action: "deleted", reason: "unberührter Noise-Deal", dealRecordId: dealId };
}

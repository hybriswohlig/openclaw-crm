import { describe, expect, it } from "vitest";
import {
  decodeDraftCursor,
  encodeDraftCursor,
  parseDraftListQuery,
  toDraftListItem,
  wantsWorkspaceList,
} from "./agent-draft-list";

const DEAL = "11111111-1111-4111-8111-111111111111";
const CONV = "22222222-2222-4222-8222-222222222222";
const OC = "33333333-3333-4333-8333-333333333333";
const DRAFT = "44444444-4444-4444-8444-444444444444";

function params(query: string): URLSearchParams {
  return new URL(`https://crm.test/api/v1/agent-drafts${query}`).searchParams;
}

describe("wantsWorkspaceList", () => {
  it("lists when nothing is passed, and keeps the two old reads", () => {
    expect(wantsWorkspaceList(params(""))).toBe(true);
    expect(wantsWorkspaceList(params(`?conversationId=${CONV}`))).toBe(false);
    expect(wantsWorkspaceList(params("?scope=pending"))).toBe(false);
    expect(wantsWorkspaceList(params(`?scope=pending&conversationId=${CONV}`))).toBe(false);
  });

  it("treats conversationId as a list filter once any list parameter is present", () => {
    expect(wantsWorkspaceList(params("?view=list"))).toBe(true);
    expect(wantsWorkspaceList(params(`?view=list&conversationId=${CONV}`))).toBe(true);
    expect(wantsWorkspaceList(params(`?conversationId=${CONV}&source=nachfass-bot`))).toBe(true);
    expect(wantsWorkspaceList(params("?source=nachfass-bot"))).toBe(true);
  });
});

describe("parseDraftListQuery", () => {
  it("defaults to live pending and a page of 50", () => {
    const parsed = parseDraftListQuery(params("?workspaceId=other-workspace"));
    expect(parsed).toEqual({ ok: true, filters: { status: "pending", limit: 50 } });
  });

  it("accepts the follow-up filters and ignores a workspace id in the query", () => {
    const parsed = parseDraftListQuery(
      params(
        `?status=pending&source=Nachfass-Bot&messageClass=followup&dealRecordId=${DEAL.toUpperCase()}&conversationId=${CONV}&operatingCompanyRecordId=${OC}&createdAfter=2026-12-01T00:00:00.000Z&limit=10&workspaceId=ws_other`
      )
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.filters).toMatchObject({
      status: "pending",
      source: "nachfass-bot",
      messageClass: "followup",
      dealRecordId: DEAL,
      conversationId: CONV,
      operatingCompanyRecordId: OC,
      limit: 10,
    });
    expect(parsed.filters.createdAfter?.toISOString()).toBe("2026-12-01T00:00:00.000Z");
    expect(parsed.filters).not.toHaveProperty("workspaceId");
  });

  it("rejects a limit above 200, a bad status, and a bad timestamp", () => {
    expect(parseDraftListQuery(params("?limit=201")).ok).toBe(false);
    expect(parseDraftListQuery(params("?limit=0")).ok).toBe(false);
    expect(parseDraftListQuery(params("?status=Pending!")).ok).toBe(false);
    expect(parseDraftListQuery(params("?createdAfter=gestern")).ok).toBe(false);
    expect(parseDraftListQuery(params("?dealRecordId=not-a-uuid")).ok).toBe(false);
    const all = parseDraftListQuery(params("?status=all"));
    expect(all).toEqual({ ok: true, filters: { status: "all", limit: 50 } });
  });

  it("round-trips a cursor", () => {
    const createdAt = new Date("2026-12-08T07:30:00.000Z");
    const cursor = encodeDraftCursor(createdAt, DRAFT);
    const parsed = parseDraftListQuery(params(`?cursor=${encodeURIComponent(cursor)}`));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.filters.cursor).toEqual({ createdAt, id: DRAFT });
    expect(decodeDraftCursor("%%%").ok).toBe(false);
  });
});

describe("toDraftListItem", () => {
  it("exposes nachfass source, rule and text without a send flag", () => {
    const item = toDraftListItem({
      id: DRAFT,
      status: "pending",
      messageClass: "followup",
      sequenceId: "nachfass",
      sequenceStep: 2,
      dealRecordId: DEAL,
      dealName: "Familie Sommer",
      conversationId: CONV,
      channelType: "whatsapp",
      operatingCompanyRecordId: OC,
      operatingCompanyName: "Kottke",
      draftText: "Kurze Nachfrage zum Termin.",
      filterVerdicts: {
        priceOrCommitmentLeak: true,
        reasoning: "Nachfass a1: keine Antwort",
        nachfass: { regel: "a1", nurEntwurf: true },
      },
      promptVersion: "grok-agent:nachfass-bot",
      createdAt: new Date("2026-12-08T07:30:00.000Z"),
    });
    expect(item).toEqual({
      id: DRAFT,
      status: "pending",
      source: "nachfass-bot",
      messageClass: "followup",
      sequenceId: "nachfass",
      sequenceStep: 2,
      dealRecordId: DEAL,
      dealName: "Familie Sommer",
      conversationId: CONV,
      channelType: "whatsapp",
      operatingCompanyRecordId: OC,
      operatingCompanyName: "Kottke",
      draftText: "Kurze Nachfrage zum Termin.",
      reasoning: "Nachfass a1: keine Antwort",
      createdAt: "2026-12-08T07:30:00.000Z",
      meta: { nachfass: { regel: "a1" } },
    });
    expect(item).not.toHaveProperty("notifyCustomer");
    expect(JSON.stringify(item)).not.toContain("priceOrCommitmentLeak");
  });

  it("leaves source empty when the draft was not written by an external runner", () => {
    const item = toDraftListItem({
      id: DRAFT,
      status: "pending",
      messageClass: "reply",
      sequenceId: null,
      sequenceStep: null,
      dealRecordId: DEAL,
      dealName: null,
      conversationId: null,
      channelType: null,
      operatingCompanyRecordId: null,
      operatingCompanyName: null,
      draftText: "Hallo",
      filterVerdicts: null,
      promptVersion: "shadow-v1",
      createdAt: new Date("2026-12-08T07:30:00.000Z"),
    });
    expect(item.source).toBeNull();
    expect(item.reasoning).toBeNull();
    expect(item.meta.nachfass.regel).toBeNull();
    expect(item.conversationId).toBeNull();
  });
});

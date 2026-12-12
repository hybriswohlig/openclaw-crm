/**
 * Crew API v1 contract (crew-portal <-> openclaw-crm).
 * Keep byte-identical with openclaw-crm `apps/web/src/lib/crew/contract.ts`.
 * Spec and rules: docs/API-CONTRACT.md
 */
import { z } from "zod";

export const CREW_LOCALES = ["de", "en", "tr", "ar", "pl", "uk", "ru"] as const;
export const CrewLocale = z.enum(CREW_LOCALES);
export type CrewLocale = z.infer<typeof CrewLocale>;

export const CREW_TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;

export const CrewMe = z.object({
  employee: z.object({
    id: z.string(),
    firstName: z.string(),
    initials: z.string().max(3),
    locale: CrewLocale,
    canDriveSprinter: z.boolean(),
    /** Stable avatar colour, hex without '#'. */
    color: z.string().regex(/^[0-9a-f]{6}$/i),
  }),
});
export type CrewMe = z.infer<typeof CrewMe>;

export const CrewMemberRole = z.enum(["lead", "helper"]);
export const CrewMember = z.object({
  firstName: z.string(),
  initials: z.string().max(3),
  role: CrewMemberRole,
  isMe: z.boolean(),
  color: z.string().regex(/^[0-9a-f]{6}$/i),
});
export type CrewMember = z.infer<typeof CrewMember>;

/** Standard task keys the portal can translate; label is always the German original. */
export const CREW_TASK_KEYS = [
  "floor_from", // value: floor number (0 = EG)
  "floor_to",
  "no_lift",
  "lift",
  "volume", // value: m³
  "piano",
  "dismantling",
  "packing",
  "disposal",
  "storage",
  "halteverbot",
  "long_walk", // value: metres
  "clearance_household",
  "clearance_cellar_attic",
  "kitchen_dismantle",
  "kitchen_assemble",
] as const;
export const CrewTask = z.object({
  key: z.enum(CREW_TASK_KEYS).nullable(),
  value: z.number().nullable(),
  label: z.string(),
});
export type CrewTask = z.infer<typeof CrewTask>;

export const CrewMyStatus = z.enum(["offen", "ja", "vielleicht", "nein", "warteliste", "bestaetigt"]);
export type CrewMyStatus = z.infer<typeof CrewMyStatus>;

export const CrewJob = z.object({
  id: z.string(),
  company: z.enum(["kottke", "ruempeltuerken"]),
  type: z.enum(["move", "clearance", "kitchen", "other"]),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dateEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  start: z.string().regex(/^\d{2}:\d{2}$/).nullable(),
  end: z.string().regex(/^\d{2}:\d{2}$/).nullable(),
  town: z.string(),
  district: z.string().nullable(),
  need: z.number().int().min(1),
  crew: z.array(CrewMember),
  /** Unconfirmed 'ja' requests of other people. */
  openRequests: z.number().int().min(0),
  tasks: z.array(CrewTask),
  sprinterNeeded: z.boolean(),
  note: z.string().nullable(),
  pay: z
    .object({
      workMinutes: z.number().int(),
      driveMinutes: z.number().int(),
      rateWorkCents: z.number().int(),
      rateDriveCents: z.number().int(),
      lowCents: z.number().int(),
      highCents: z.number().int(),
    })
    .nullable(),
  photos: z.array(z.object({ id: z.string(), w: z.number().int().nullable(), h: z.number().int().nullable() })),
  my: z.object({ status: CrewMyStatus, answeredAt: z.string().nullable() }),
  isLead: z.boolean(),
  full: z.boolean(),
  conflictSameDay: z.boolean(),
  /** Only when my.status === 'bestaetigt'. */
  address: z.string().nullable(),
  /**
   * false: deal not booked yet (quoted / in contact). Shown so we can see who would have time;
   * no seat counter, never full, "ja" means "would have time" and becomes a request once booked.
   */
  fix: z.boolean().default(true),
  /**
   * Only for confirmed team members once we released the briefing: "neu" until they tapped
   * "Gelesen", then "gelesen". null: no briefing (yet) for me.
   */
  briefing: z.enum(["neu", "gelesen"]).nullable().default(null),
  /** Only for confirmed team members: whom to call with questions (one per job). */
  contact: z.object({ firstName: z.string(), phone: z.string() }).nullable().default(null),
});
export type CrewJob = z.infer<typeof CrewJob>;

export const CrewJobsResponse = z.object({ jobs: z.array(CrewJob), serverTime: z.string() });
export type CrewJobsResponse = z.infer<typeof CrewJobsResponse>;

/** One address of the job, with what the team needs on site. Option texts are the German originals. */
export const CrewBriefingStop = z.object({
  kind: z.enum(["from", "to"]),
  address: z.string(),
  /** 0 = ground floor. */
  floor: z.number().int().nullable(),
  /** German option title of the access ("Aufzug", "Treppe", "Erdgeschoss", ...). */
  access: z.string().nullable(),
  /** German option title of the stairwell ("Wendeltreppe", "Eng", "Normal"). */
  stairwell: z.string().nullable(),
  walkM: z.number().int().nullable(),
  halteverbot: z.boolean(),
  contact: z.object({ name: z.string().nullable(), phone: z.string().nullable() }).nullable(),
});
export type CrewBriefingStop = z.infer<typeof CrewBriefingStop>;

/** One piece from the inventory list ("Das kommt mit"). Name is the German original. */
export const CrewBriefingItem = z.object({
  name: z.string(),
  quantity: z.number().int().min(1),
  /** Size as estimated, e.g. "ca. 60 × 100 cm". */
  size: z.string().nullable(),
  heavy: z.boolean(),
  fragile: z.boolean(),
  dismantle: z.boolean(),
});
export type CrewBriefingItem = z.infer<typeof CrewBriefingItem>;

export const CrewBriefingMember = z.object({
  firstName: z.string(),
  initials: z.string(),
  color: z.string(),
  role: CrewMemberRole,
  /** E.164, so the team can call each other. */
  phone: z.string().nullable(),
  me: z.boolean(),
});
export type CrewBriefingMember = z.infer<typeof CrewBriefingMember>;

/**
 * Briefing for one job, only for confirmed team members after we released it.
 * Never contains prices, line items or internal notes. `payment` only for the lead
 * (or for everyone when the team has no lead).
 */
export const CrewBriefing = z.object({
  job: CrewJob,
  releasedAt: z.string(),
  readAt: z.string().nullable(),
  stops: z.array(CrewBriefingStop),
  team: z.array(CrewBriefingMember),
  /** German option title, e.g. "Mercedes Sprinter lang". */
  vehicle: z.string().nullable(),
  /** Where the vehicle is picked up (rental depot). */
  vehiclePickup: z.object({ name: z.string(), address: z.string().nullable() }).nullable(),
  /** German option titles ("Sackkarre", "Decken", ...). */
  equipment: z.array(z.string()),
  boxes: z.number().int().nullable(),
  /** Customer wishes, German original. */
  wishes: z.string().nullable(),
  /** Customer photos from the chat that are not hidden for the team; served via `/fotos/:id`. */
  photos: z.array(z.object({ id: z.string(), w: z.number().int().nullable(), h: z.number().int().nullable() })).default([]),
  /** Inventory list: what goes along. */
  items: z.array(CrewBriefingItem).default([]),
  payment: z
    .object({
      kind: z.enum(["bar", "ueberweisung", "bezahlt"]),
      /** Cash to collect on site; only with kind "bar". */
      amountCents: z.number().int().nullable(),
    })
    .nullable(),
});
export type CrewBriefing = z.infer<typeof CrewBriefing>;

export const CrewBriefingResponse = z.object({ briefing: CrewBriefing });
export type CrewBriefingResponse = z.infer<typeof CrewBriefingResponse>;

/** "Gelesen" names the release the person saw, so a stale page never acknowledges a newer one. */
export const CrewBriefingReadBody = z.object({ releasedAt: z.string() });
export type CrewBriefingReadBody = z.infer<typeof CrewBriefingReadBody>;

// ─── Meine Abrechnungen (pay account, P2) ────────────────────────────────────
// Only the logged-in person's own data. Never margins, customer prices, other people's balances,
// cash box names or company balances. The only other name: the colleague who received a group payout for you.

const IsoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

/** Company as a brand (logo); null = no company or one the portal does not show. */
export const CrewCompany = z.enum(["kottke", "ruempeltuerken"]);
export type CrewCompany = z.infer<typeof CrewCompany>;

/** A job as the pay pages show it: day, place, kind. Never the customer. */
export const CrewMoneyJob = z.object({
  date: IsoDay.nullable(),
  town: z.string(),
  district: z.string().nullable(),
  type: z.enum(["move", "clearance", "kitchen", "other"]),
});
export type CrewMoneyJob = z.infer<typeof CrewMoneyJob>;

/** How a wage was calculated: hours times rates, or a flat amount. */
export const CrewMoneyBasis = z.union([
  z.object({
    kind: z.literal("hours"),
    workMinutes: z.number().int(),
    driveMinutes: z.number().int(),
    rateWorkCents: z.number().int(),
    rateDriveCents: z.number().int(),
    /** clock = from your clock-in times, plan = planned minutes, manual = entered by the office. */
    source: z.enum(["clock", "plan", "manual"]),
  }),
  z.object({ kind: z.literal("flat"), amountCents: z.number().int() }),
]);
export type CrewMoneyBasis = z.infer<typeof CrewMoneyBasis>;

/**
 * wage, fuel (Spritgeld), expense (you paid something for us), carryover (old balance taken over),
 * payout, advance (payout before there was pay to cover), in_kind (paid in goods), correction (takes an entry back),
 * older (several old entries before the carryover, summed up).
 */
export const CREW_ENTRY_KINDS = ["wage", "fuel", "expense", "carryover", "payout", "advance", "in_kind", "correction", "older"] as const;
export const CrewEntryKind = z.enum(CREW_ENTRY_KINDS);
export type CrewEntryKind = z.infer<typeof CrewEntryKind>;

export const CrewExpenseCategory = z.enum(["fuel", "toll", "vehicle", "material", "other"]);
export type CrewExpenseCategory = z.infer<typeof CrewExpenseCategory>;

/** One claim a payout covers ("deckt"). */
export const CrewMoneyCover = z.object({
  kind: z.enum(["wage", "fuel", "expense", "carryover"]),
  date: IsoDay,
  job: CrewMoneyJob.nullable(),
  amountCents: z.number().int(),
});
export type CrewMoneyCover = z.infer<typeof CrewMoneyCover>;

export const CrewMoneyEntry = z.object({
  id: z.string(),
  date: IsoDay,
  company: CrewCompany.nullable(),
  kind: CrewEntryKind,
  /** Effect on your balance: plus = we owe you more, minus = paid out or taken back. */
  amountCents: z.number().int(),
  /** Booked before the new pay accounting started (no details, no covers). */
  legacy: z.boolean(),
  /** A correction took this entry back later. */
  corrected: z.boolean(),
  /** This entry replaces a corrected one (new calculation). */
  replaces: z.boolean(),
  /** Only for kind "correction": the kind of the entry it takes back. */
  correctsKind: CrewEntryKind.nullable(),
  job: CrewMoneyJob.nullable(),
  basis: CrewMoneyBasis.nullable(),
  /** Claims only (wage, fuel, expense, carryover): what is still open. */
  openCents: z.number().int().nullable(),
  /** Only for kind "expense" with a receipt. */
  expenseCategory: CrewExpenseCategory.nullable(),
  /** Only for kind "carryover": the old balance up to this day. */
  until: IsoDay.nullable(),
  /** For payout, advance and in_kind; also for a negative carryover (what it was set off against). */
  payout: z
    .object({
      /** firmengeld = you took it from company cash you held. null = unknown (old entries, in_kind). */
      method: z.enum(["bar", "ueberweisung", "paypal", "firmengeld"]).nullable(),
      /** Group payout: first name of the colleague who received the money for you. */
      via: z.string().nullable(),
      covers: z.array(CrewMoneyCover),
      /** Part that covers nothing yet (advance). */
      advanceCents: z.number().int(),
    })
    .nullable(),
});
export type CrewMoneyEntry = z.infer<typeof CrewMoneyEntry>;

export const CrewCash = z.object({ company: CrewCompany.nullable(), amountCents: z.number().int() });
export type CrewCash = z.infer<typeof CrewCash>;

/** `GET /abrechnung`: balances per company and in total, open claims, company cash you hold. */
export const CrewMoneySummary = z.object({
  /** false until the office started the new pay accounting (then entries are legacy only). */
  started: z.boolean(),
  balances: z.array(z.object({ company: CrewCompany.nullable(), balanceCents: z.number().int(), openCents: z.number().int() })),
  /** Plus = we owe you, minus = you got more than you earned so far. */
  totalCents: z.number().int(),
  openCents: z.number().int(),
  /** Company cash you hold (customer payments you collected, not handed in yet). */
  cash: z.array(CrewCash),
  cashTotalCents: z.number().int(),
});
export type CrewMoneySummary = z.infer<typeof CrewMoneySummary>;
export const CrewMoneySummaryResponse = z.object({ summary: CrewMoneySummary });
export type CrewMoneySummaryResponse = z.infer<typeof CrewMoneySummaryResponse>;

/** `GET /abrechnung/buchungen?from&to&cursor&limit`: newest first. `next` is the cursor of the next page. */
export const CrewMoneyEntriesResponse = z.object({ entries: z.array(CrewMoneyEntry), next: z.string().nullable() });
export type CrewMoneyEntriesResponse = z.infer<typeof CrewMoneyEntriesResponse>;

/**
 * Company cash in your hands: collected (from a customer), handed_in (to the office or bank), received
 * (company cash given to you), paid_self (your own pay from it), paid_colleague (pay to a colleague, no name),
 * expense (something you paid from it), start (cash you held at the start), correction (taken back).
 */
export const CrewCashMovement = z.object({
  id: z.string(),
  date: IsoDay,
  company: CrewCompany.nullable(),
  kind: z.enum(["collected", "handed_in", "received", "paid_self", "paid_colleague", "expense", "start", "correction"]),
  /** Plus = more cash in your hands, minus = less. */
  amountCents: z.number().int(),
  job: CrewMoneyJob.nullable(),
});
export type CrewCashMovement = z.infer<typeof CrewCashMovement>;

/** `GET /abrechnung/firmengeld?from&to&cursor&limit`. */
export const CrewCashResponse = z.object({
  cash: z.array(CrewCash),
  cashTotalCents: z.number().int(),
  movements: z.array(CrewCashMovement),
  next: z.string().nullable(),
});
export type CrewCashResponse = z.infer<typeof CrewCashResponse>;

export const CrewAnswerBody = z.object({ answer: z.enum(["ja", "vielleicht", "nein"]).nullable() });
export type CrewAnswerBody = z.infer<typeof CrewAnswerBody>;

export const CrewError = z.object({
  error: z.enum(["UNAUTHORIZED", "LINK_UNGUELTIG", "JOB_NICHT_SICHTBAR", "BEREITS_BESTAETIGT", "UNGUELTIG", "BRIEFING_NICHT_FREI", "BRIEFING_VERALTET"]),
  message: z.string().optional(),
});
export type CrewError = z.infer<typeof CrewError>;

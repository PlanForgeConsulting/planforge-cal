import { getPublicEvent } from "@calcom/features/eventtypes/lib/getPublicEvent";
import { eventHandler } from "@calcom/trpc/server/routers/publicViewer/event.handler";
import type { GetServerSidePropsContext } from "next";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getServerSideProps as getHashedLinkServerSideProps } from "../../../../lib/d/[link]/[slug]/getServerSideProps";
import { getServerSideProps as getTeamEventServerSideProps } from "../../../../lib/team/[slug]/[type]/getServerSideProps";
import { getServerSideProps as getUserEventServerSideProps } from "./getServerSideProps";

/**
 * Placeholders stand in for billing identifiers and an unconfirmed email.
 * They are not real secrets.
 */
const HOST_STRIPE_CUSTOMER_ID = "cus_placeholder_host";
const HOST_PENDING_EMAIL = "pending-change-placeholder@example.com";
const TEAM_PAYMENT_ID = "pay_placeholder_team";
const TEAM_SUBSCRIPTION_ID = "sub_placeholder_team";
const TEAM_SUBSCRIPTION_ITEM_ID = "si_placeholder_team";
const ORG_PAYMENT_ID = "pay_placeholder_org";
const ORG_SUBSCRIPTION_ID = "sub_placeholder_org";
const ORG_SUBSCRIPTION_ITEM_ID = "si_placeholder_org";

const SENSITIVE_MARKERS = [
  HOST_STRIPE_CUSTOMER_ID,
  HOST_PENDING_EMAIL,
  TEAM_PAYMENT_ID,
  TEAM_SUBSCRIPTION_ID,
  TEAM_SUBSCRIPTION_ITEM_ID,
  ORG_PAYMENT_ID,
  ORG_SUBSCRIPTION_ID,
  ORG_SUBSCRIPTION_ITEM_ID,
];

const SENSITIVE_KEYS = [
  "stripeCustomerId",
  "emailChangeWaitingForVerification",
  "paymentId",
  "subscriptionId",
  "subscriptionItemId",
];

const hostMetadata = {
  stripeCustomerId: HOST_STRIPE_CUSTOMER_ID,
  emailChangeWaitingForVerification: HOST_PENDING_EMAIL,
  defaultBookerLayouts: null,
};

const teamMetadata = {
  paymentId: TEAM_PAYMENT_ID,
  subscriptionId: TEAM_SUBSCRIPTION_ID,
  subscriptionItemId: TEAM_SUBSCRIPTION_ITEM_ID,
  requestedSlug: "design-team",
};

const orgMetadata = {
  paymentId: ORG_PAYMENT_ID,
  subscriptionId: ORG_SUBSCRIPTION_ID,
  subscriptionItemId: ORG_SUBSCRIPTION_ITEM_ID,
  requestedSlug: "acme",
};

type JsonRecord = Record<string, unknown>;

const { db, prismaMock } = vi.hoisted(() => {
  const db = {
    personalEvent: null as JsonRecord | null,
    teamEvent: null as JsonRecord | null,
    hostUser: null as JsonRecord | null,
    teammate: null as JsonRecord | null,
    team: null as JsonRecord | null,
    profiles: [] as JsonRecord[],
    hashedLink: null as JsonRecord | null,
  };

  function project(value: unknown, spec: unknown): unknown {
    if (spec === true || spec === undefined) return value;
    if (value == null || !spec || typeof spec !== "object") return value;

    const specRecord = spec as JsonRecord;

    if (Array.isArray(value)) {
      let items = value as JsonRecord[];
      if (specRecord.where && typeof specRecord.where === "object") {
        items = items.filter((item) => matchesWhere(item, specRecord.where as JsonRecord));
      }
      if (typeof specRecord.take === "number") {
        items = items.slice(0, specRecord.take);
      }
      if (specRecord.select) {
        return items.map((item) => project(item, { select: specRecord.select }));
      }
      return items;
    }

    if (specRecord.select && typeof specRecord.select === "object") {
      const selected: JsonRecord = {};
      const record = value as JsonRecord;
      for (const [key, childSpec] of Object.entries(specRecord.select as JsonRecord)) {
        if (!childSpec) continue;
        selected[key] = project(record[key], childSpec);
      }
      return selected;
    }

    return value;
  }

  function matchesWhere(record: JsonRecord, where: JsonRecord): boolean {
    return Object.entries(where).every(([key, expected]) => {
      if (expected && typeof expected === "object" && !Array.isArray(expected)) {
        const nested = expected as JsonRecord;
        if ("in" in nested && Array.isArray(nested.in)) {
          return nested.in.includes(record[key]);
        }
        if (record[key] && typeof record[key] === "object") {
          return matchesWhere(record[key] as JsonRecord, nested);
        }
      }
      return record[key] === expected;
    });
  }

  function model(handlers: Record<string, (...args: unknown[]) => unknown>) {
    return new Proxy(handlers, {
      get(target, prop) {
        if (typeof prop === "symbol") return undefined;
        if (prop in target) return target[prop];
        return () => {
          throw new Error(`Unexpected prisma call: ${String(prop)}`);
        };
      },
    });
  }

  const prismaMock = {
    eventType: model({
      findFirst: async (args: { where?: JsonRecord; select?: JsonRecord }) => {
        const where = args?.where ?? {};
        const teamWhere = where.team as JsonRecord | null | undefined;
        if (teamWhere && typeof teamWhere === "object") {
          const teamSlug = teamWhere.slug;
          if (db.teamEvent && db.team?.slug === teamSlug && db.teamEvent.slug === where.slug) {
            return project(db.teamEvent, { select: args.select });
          }
          return null;
        }
        const usersWhere = where.users as JsonRecord | undefined;
        const username = (usersWhere?.some as JsonRecord | undefined)?.username;
        if (username && db.personalEvent?.slug === where.slug) {
          const ownerUsername = (db.personalEvent.owner as JsonRecord | null)?.username;
          const listed = ((db.personalEvent.users as JsonRecord[] | undefined) ?? []).some(
            (user) => user.username === username
          );
          if (ownerUsername === username || listed) {
            return project(db.personalEvent, { select: args.select });
          }
        }
        return null;
      },
      findUniqueOrThrow: async () => {
        throw new Error("eventType.findUniqueOrThrow was not expected");
      },
    }),
    user: model({
      findMany: async (args: { where?: JsonRecord; select?: JsonRecord }) => {
        const where = args?.where ?? {};
        const usernameIn = ((where.username as JsonRecord | undefined)?.in as string[] | undefined) ?? [];
        const ids = ((where.id as JsonRecord | undefined)?.in as number[] | undefined) ?? [];
        const people = [db.hostUser, db.teammate].filter((user): user is JsonRecord => user !== null);
        const matched = people.filter((user) => {
          if (usernameIn.length > 0) return usernameIn.includes(String(user.username));
          if (ids.length > 0) return ids.includes(Number(user.id));
          return false;
        });
        return matched.map((user) => project(user, { select: args.select }));
      },
    }),
    profile: model({
      findMany: async (args: { where?: JsonRecord; select?: JsonRecord; include?: JsonRecord }) => {
        const where = args?.where ?? {};
        const userId = where.userId;
        let profiles = db.profiles;
        if (typeof userId === "number") {
          profiles = profiles.filter((profile) => profile.userId === userId);
        } else if (userId && typeof userId === "object" && Array.isArray((userId as JsonRecord).in)) {
          const ids = (userId as JsonRecord).in as number[];
          profiles = profiles.filter((profile) => ids.includes(Number(profile.userId)));
        }
        if (args.include) {
          return profiles.map((profile) => {
            const copy: JsonRecord = { ...profile };
            for (const [key, spec] of Object.entries(args.include ?? {})) {
              if (spec && typeof spec === "object") {
                copy[key] = project(profile[key], spec);
              }
            }
            return copy;
          });
        }
        return profiles.map((profile) => project(profile, { select: args.select }));
      },
    }),
    tempOrgRedirect: model({
      findMany: async () => [],
    }),
    hashedLink: model({
      findUnique: async (args: { where?: JsonRecord; select?: JsonRecord }) => {
        if (!db.hashedLink || db.hashedLink.link !== args?.where?.link) return null;
        return project(db.hashedLink, { select: args.select });
      },
    }),
    team: model({
      findFirst: async (args: { where?: JsonRecord; select?: JsonRecord }) => {
        const slug = args?.where?.slug;
        if (!db.team || db.team.slug !== slug) return null;
        return project(db.team, { select: args.select });
      },
    }),
    schedule: model({
      findUnique: async () => null,
    }),
  };

  return { db, prismaMock };
});

vi.mock("@calcom/prisma", () => ({
  default: prismaMock,
  prisma: prismaMock,
}));

vi.mock("@calcom/features/auth/lib/getServerSession", () => ({
  getServerSession: async () => null,
}));

function browserPayload(props: unknown) {
  return JSON.parse(JSON.stringify(props)) as unknown;
}

function expectNoBillingDisclosure(payload: unknown) {
  const serialized = JSON.stringify(browserPayload(payload));
  for (const marker of SENSITIVE_MARKERS) {
    expect(serialized).not.toContain(marker);
  }
  for (const key of SENSITIVE_KEYS) {
    expect(serialized).not.toContain(`"${key}"`);
  }
}

function baseEvent(overrides: JsonRecord): JsonRecord {
  return {
    id: 10,
    title: "Intro",
    description: "A short intro",
    interfaceLanguage: null,
    eventName: null,
    slug: "intro",
    isInstantEvent: false,
    instantMeetingParameters: [],
    schedulingType: null,
    length: 30,
    locations: [],
    enablePerHostLocations: false,
    customInputs: [],
    disableGuests: false,
    metadata: {},
    lockTimeZoneToggleOnBookingPage: false,
    lockedTimeZone: null,
    requiresConfirmation: false,
    autoTranslateDescriptionEnabled: false,
    fieldTranslations: [],
    requiresBookerEmailVerification: false,
    recurringEvent: null,
    price: 0,
    currency: "usd",
    seatsPerTimeSlot: null,
    disableCancelling: false,
    disableRescheduling: false,
    minimumRescheduleNotice: null,
    allowReschedulingCancelledBookings: false,
    seatsShowAvailabilityCount: true,
    bookingFields: [],
    teamId: null,
    team: null,
    successRedirectUrl: null,
    forwardParamsSuccessRedirect: false,
    hosts: [],
    owner: null,
    users: [],
    schedule: { id: 1, timeZone: "UTC" },
    instantMeetingSchedule: null,
    periodType: "UNLIMITED",
    periodDays: null,
    periodEndDate: null,
    periodStartDate: null,
    periodCountCalendarDays: true,
    hidden: false,
    assignAllTeamMembers: false,
    rescheduleWithSameRoundRobinHost: false,
    parent: null,
    ...overrides,
  };
}

function userRecord(overrides: JsonRecord): JsonRecord {
  return {
    id: 1,
    avatarUrl: null,
    username: "ada",
    name: "Ada",
    weekStart: "Monday",
    brandColor: null,
    darkBrandColor: null,
    theme: null,
    metadata: hostMetadata,
    email: "ada@example.com",
    hideBranding: false,
    allowSEOIndexing: true,
    bio: null,
    verified: true,
    organization: null,
    defaultScheduleId: null,
    isPlatformManaged: false,
    profiles: [],
    ...overrides,
  };
}

beforeEach(() => {
  const host = userRecord({});
  const teammate = userRecord({
    id: 2,
    username: "grace",
    name: "Grace",
    email: "grace@example.com",
  });
  const organization = {
    id: 50,
    slug: "acme",
    name: "Acme",
    metadata: orgMetadata,
    logoUrl: null,
    bannerUrl: null,
    isPlatform: false,
    hideBranding: false,
    brandColor: null,
    darkBrandColor: null,
    theme: null,
    organizationSettings: { disableAutofillOnBookingPage: false },
  };
  const team = {
    id: 7,
    parentId: null,
    metadata: teamMetadata,
    brandColor: null,
    darkBrandColor: null,
    slug: "design",
    name: "Design",
    logoUrl: null,
    theme: null,
    hideTeamProfileLink: false,
    hideBranding: false,
    isPrivate: false,
    isOrganization: false,
    parent: null,
    organizationSettings: { allowSEOIndexing: false, disableAutofillOnBookingPage: false },
    eventTypes: [] as JsonRecord[],
  };

  const personalEvent = baseEvent({
    id: 10,
    userId: host.id,
    owner: host,
    users: [{ username: host.username, profiles: [] }],
    hosts: [],
    team: null,
    teamId: null,
  });

  const teamEvent = baseEvent({
    id: 11,
    slug: "standup",
    title: "Standup",
    teamId: team.id,
    team,
    owner: null,
    users: [],
    hosts: [{ user: teammate }],
  });

  team.eventTypes = [teamEvent];

  db.hostUser = host;
  db.teammate = teammate;
  db.team = team;
  db.personalEvent = personalEvent;
  db.teamEvent = teamEvent;
  db.profiles = [
    {
      id: 90,
      uid: "prof-grace",
      userId: teammate.id,
      organizationId: organization.id,
      username: "grace",
      organization,
    },
  ];
  db.hashedLink = {
    id: 3,
    link: "private-link-placeholder",
    eventTypeId: teamEvent.id,
    expiresAt: null,
    maxUsageCount: null,
    usageCount: 0,
    eventType: teamEvent,
  };
});

function ssrContext(
  params: Record<string, string>,
  query: Record<string, string> = {}
): GetServerSidePropsContext {
  return {
    params,
    query,
    req: { headers: {}, cookies: {} },
    res: {},
    resolvedUrl: "/",
  } as unknown as GetServerSidePropsContext;
}

describe("public booking responses hide host and team billing metadata", () => {
  it("does not put the host stripe customer id or pending email into a personal booking page payload", async () => {
    const result = await getUserEventServerSideProps(ssrContext({ user: "ada", type: "intro" }));
    expect(result).toHaveProperty("props");
    if (!("props" in result)) throw new Error("expected props");
    expectNoBillingDisclosure(result.props);
  });

  it("does not return host billing metadata from getPublicEvent for a personal event", async () => {
    const event = await getPublicEvent("ada", "intro", false, null, prismaMock as never, false);
    expect(event).not.toBeNull();
    expectNoBillingDisclosure(event);
  });

  it("does not return host or team billing metadata from the anonymous public event query", async () => {
    const personal = await eventHandler({
      input: {
        username: "ada",
        eventSlug: "intro",
        isTeamEvent: false,
        org: null,
        fromRedirectOfNonOrgLink: false,
      },
    });
    expect(personal).not.toBeNull();
    expectNoBillingDisclosure(personal);

    const team = await eventHandler({
      input: {
        username: "design",
        eventSlug: "standup",
        isTeamEvent: true,
        org: null,
        fromRedirectOfNonOrgLink: false,
      },
    });
    expect(team).not.toBeNull();
    expectNoBillingDisclosure(team);
  });

  it("does not return team payment identifiers or host billing metadata for a team event", async () => {
    const event = await getPublicEvent("design", "standup", true, null, prismaMock as never, false);
    expect(event).not.toBeNull();
    expectNoBillingDisclosure(event);
  });

  it("does not put team or host billing metadata into a private team booking link payload", async () => {
    const result = await getHashedLinkServerSideProps(
      ssrContext({ link: "private-link-placeholder", slug: "standup" })
    );
    expect(result).toHaveProperty("props");
    if (!("props" in result)) throw new Error("expected props");
    expectNoBillingDisclosure(result.props);
  });

  it("does not put team billing metadata into a public team booking page payload", async () => {
    const result = await getTeamEventServerSideProps(ssrContext({ slug: "design", type: "standup" }));
    expect(result).toHaveProperty("props");
    if (!("props" in result)) throw new Error("expected props");
    expectNoBillingDisclosure(result.props);
  });

  it("does not return billing metadata for a dynamic group booking", async () => {
    const event = await getPublicEvent("ada+grace", "30", false, null, prismaMock as never, false);
    expect(event).not.toBeNull();
    expectNoBillingDisclosure(event);
  });
});

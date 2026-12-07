/**
 * @vitest-environment node
 */
import type { GetServerSidePropsContext } from "next";
import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Account identifiers used only inside this test. They are not credentials.
 * The private-link response must not contain them: each one is enough to open
 * another event that was not on the link.
 */
const HOST_USERNAME = "plh-9f0e-username";
const HOST_DISPLAY_NAME = "Casey Organizer";
const HOST_ID = 4242;
const PERSONAL_LINK = "plh-9f0e-token";
const PRIVATE_SLUG = "private-intro";
const PRIVATE_TITLE = "Private intro";
const PUBLIC_CONSULT_SLUG = "public-consult";
const PUBLIC_WORKSHOP_SLUG = "public-workshop";
const TEAM_SLUG = "plh-9f0e-team";
const TEAM_NAME = "Northwind Team";
const TEAM_LINK = "plh-9f0e-team-token";
const TEAM_PRIVATE_SLUG = "team-private-intake";
const TEAM_PRIVATE_TITLE = "Team private intake";
const TEAM_PUBLIC_SLUG = "team-public-sync";

vi.mock("@calcom/prisma", () => {
  const HOST_USERNAME = "plh-9f0e-username";
  const HOST_DISPLAY_NAME = "Casey Organizer";
  const HOST_ID = 4242;
  const PERSONAL_LINK = "plh-9f0e-token";
  const PRIVATE_SLUG = "private-intro";
  const PUBLIC_CONSULT_SLUG = "public-consult";
  const PUBLIC_WORKSHOP_SLUG = "public-workshop";
  const TEAM_SLUG = "plh-9f0e-team";
  const TEAM_NAME = "Northwind Team";
  const TEAM_LINK = "plh-9f0e-team-token";
  const TEAM_PRIVATE_SLUG = "team-private-intake";
  const TEAM_PUBLIC_SLUG = "team-public-sync";

  const hostUser = {
    id: HOST_ID,
    uuid: "user-uuid",
    username: HOST_USERNAME,
    name: HOST_DISPLAY_NAME,
    email: "organizer@example.com",
    emailVerified: null,
    bio: "",
    avatarUrl: null,
    timeZone: "UTC",
    weekStart: "Monday",
    bufferTime: 0,
    hideBranding: false,
    theme: null,
    createdDate: new Date("2024-01-01T00:00:00.000Z"),
    trialEndsAt: null,
    completedOnboarding: true,
    locale: "en",
    timeFormat: 12,
    twoFactorSecret: null,
    twoFactorEnabled: false,
    backupCodes: null,
    identityProviderId: null,
    invitedTo: null,
    brandColor: null,
    darkBrandColor: null,
    allowDynamicBooking: true,
    allowSEOIndexing: true,
    receiveMonthlyDigestEmail: false,
    requiresBookerEmailVerification: false,
    verified: true,
    locked: false,
    movedToProfileId: null,
    metadata: {},
    isPlatformManaged: false,
    lastActiveAt: null,
    identityProvider: "CAL",
    teams: [],
    profiles: [],
    organization: null,
    defaultScheduleId: null,
  };

  const listedEvents = [
    rawEvent(100, PRIVATE_SLUG, "Private intro", true),
    rawEvent(101, PUBLIC_CONSULT_SLUG, "Public consult", false),
    rawEvent(102, PUBLIC_WORKSHOP_SLUG, "Public workshop", false),
  ];

  function rawEvent(id: number, slug: string, title: string, hidden: boolean) {
    return {
      id,
      title,
      description: "",
      length: 30,
      schedulingType: null,
      recurringEvent: null,
      slug,
      hidden,
      price: 0,
      currency: "usd",
      lockTimeZoneToggleOnBookingPage: false,
      lockedTimeZone: null,
      requiresConfirmation: false,
      requiresBookerEmailVerification: false,
      metadata: {},
      canSendCalVideoTranscriptionEmails: false,
      seatsPerTimeSlot: null,
    };
  }

  function publicEventShape(slug: string, title: string, hidden: boolean, id: number) {
    return {
      id,
      title,
      description: "",
      interfaceLanguage: null,
      eventName: null,
      slug,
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
      seatsShowAvailabilityCount: false,
      bookingFields: [],
      teamId: null,
      team: null,
      successRedirectUrl: null,
      forwardParamsSuccessRedirect: false,
      hosts: [],
      owner: { ...hostUser },
      schedule: null,
      instantMeetingSchedule: null,
      periodType: "UNLIMITED",
      periodDays: null,
      periodEndDate: null,
      periodStartDate: null,
      periodCountCalendarDays: false,
      hidden,
      assignAllTeamMembers: false,
      rescheduleWithSameRoundRobinHost: false,
      parent: null,
    };
  }

  const teamRecord = {
    id: 7,
    parentId: null,
    metadata: {},
    brandColor: null,
    darkBrandColor: null,
    slug: TEAM_SLUG,
    name: TEAM_NAME,
    logoUrl: null,
    theme: null,
    hideTeamProfileLink: false,
    hideBranding: false,
    parent: null,
    isPrivate: false,
    isOrganization: false,
    organizationSettings: null,
    members: [{ user: { timeZone: "UTC" } }],
  };

  function teamEventShape(slug: string, title: string, id: number) {
    return {
      ...publicEventShape(slug, title, slug === TEAM_PRIVATE_SLUG, id),
      teamId: teamRecord.id,
      team: teamRecord,
      owner: null,
      hosts: [{ user: { ...hostUser } }],
    };
  }

  function hashedLinkRow(link: string) {
    const personal = link === PERSONAL_LINK;
    return {
      id: personal ? 1 : 2,
      link,
      eventTypeId: personal ? 100 : 200,
      expiresAt: null,
      maxUsageCount: null,
      usageCount: 0,
      eventType: personal
        ? {
            userId: HOST_ID,
            teamId: null,
            users: [{ username: HOST_USERNAME, profiles: [] }],
            team: null,
            hosts: [{ user: { timeZone: "UTC" } }],
            profile: null,
            owner: { timeZone: "UTC" },
          }
        : {
            userId: null,
            teamId: teamRecord.id,
            users: [],
            team: teamRecord,
            hosts: [{ user: { timeZone: "UTC" } }],
            profile: null,
            owner: { timeZone: "UTC" },
          },
    };
  }

  const client = {
    hashedLink: {
      async findUnique(args: {
        where: { link?: string };
        select?: { eventType?: { select?: { users?: unknown } } };
      }) {
        const link = args.where.link;
        if (link !== PERSONAL_LINK && link !== TEAM_LINK) return null;
        const row = hashedLinkRow(link);
        if (args.select?.eventType?.select?.users) return row;
        return {
          id: row.id,
          expiresAt: row.expiresAt,
          maxUsageCount: row.maxUsageCount,
          usageCount: row.usageCount,
          eventType: {
            userId: row.eventType.userId,
            teamId: row.eventType.teamId,
            hosts: row.eventType.hosts,
            profile: row.eventType.profile,
            owner: row.eventType.owner,
          },
        };
      },
    },
    tempOrgRedirect: {
      async findMany() {
        return [];
      },
    },
    user: {
      async findMany(args: { where?: { username?: { in?: string[] } } }) {
        const names = args.where?.username?.in ?? [];
        if (names.includes(HOST_USERNAME)) return [{ ...hostUser }];
        return [];
      },
      async findUnique() {
        return null;
      },
    },
    profile: {
      async findMany() {
        return [];
      },
    },
    eventType: {
      async findFirst(args: {
        where?: {
          slug?: string;
          users?: { some?: { username?: string } };
          team?: { slug?: string } | null;
        };
      }) {
        const slug = args.where?.slug;
        const username = args.where?.users?.some?.username;
        const teamSlug = args.where?.team && "slug" in args.where.team ? args.where.team.slug : undefined;
        if (teamSlug === TEAM_SLUG && slug === TEAM_PRIVATE_SLUG) {
          return teamEventShape(TEAM_PRIVATE_SLUG, "Team private intake", 200);
        }
        if (teamSlug === TEAM_SLUG && slug === TEAM_PUBLIC_SLUG) {
          return teamEventShape(TEAM_PUBLIC_SLUG, "Team public sync", 201);
        }
        if (username !== HOST_USERNAME) return null;
        if (slug === PRIVATE_SLUG) return publicEventShape(PRIVATE_SLUG, "Private intro", true, 100);
        if (slug === PUBLIC_CONSULT_SLUG)
          return publicEventShape(PUBLIC_CONSULT_SLUG, "Public consult", false, 101);
        if (slug === PUBLIC_WORKSHOP_SLUG) {
          return publicEventShape(PUBLIC_WORKSHOP_SLUG, "Public workshop", false, 102);
        }
        return null;
      },
    },
    team: {
      async findFirst(args: {
        where?: { slug?: string };
        select?: { eventTypes?: { where?: { slug?: string } } };
      }) {
        if (args.where?.slug !== TEAM_SLUG) return null;
        const meetingSlug = args.select?.eventTypes?.where?.slug;
        let match = null;
        if (meetingSlug === TEAM_PRIVATE_SLUG) {
          match = teamPageEvent(200, TEAM_PRIVATE_SLUG, "Team private intake", true);
        } else if (meetingSlug === TEAM_PUBLIC_SLUG) {
          match = teamPageEvent(201, TEAM_PUBLIC_SLUG, "Team public sync", false);
        }
        return {
          id: teamRecord.id,
          isPrivate: false,
          hideBranding: false,
          parent: null,
          logoUrl: null,
          name: TEAM_NAME,
          slug: TEAM_SLUG,
          brandColor: null,
          darkBrandColor: null,
          theme: null,
          isOrganization: false,
          organizationSettings: null,
          eventTypes: match ? [match] : [],
        };
      },
    },
    async $queryRaw() {
      return listedEvents;
    },
  };

  function teamPageEvent(id: number, slug: string, title: string, hidden: boolean) {
    return {
      id,
      title,
      isInstantEvent: false,
      schedulingType: null,
      metadata: {},
      length: 30,
      hidden,
      disableCancelling: false,
      disableRescheduling: false,
      allowReschedulingCancelledBookings: false,
      interfaceLanguage: null,
      hosts: [{ user: { name: HOST_DISPLAY_NAME, username: HOST_USERNAME, email: "organizer@example.com" } }],
    };
  }

  return { default: client, prisma: client };
});

import process from "node:process";
import { EventRepository } from "@calcom/features/eventtypes/repositories/EventRepository";
import {
  getServerSideProps as getUserProfileProps,
  getUsersInOrgContext,
} from "../../../../server/lib/[user]/getServerSideProps";
import { getServerSideProps as getTeamEventPageProps } from "../../../team/[slug]/[type]/getServerSideProps";
import { getServerSideProps as getPrivateLinkPageProps } from "./getServerSideProps";

const ACCOUNT_IDENTIFIERS = [HOST_USERNAME, TEAM_SLUG];

function bookingContext(params: Record<string, string>, query: Record<string, string> = {}) {
  return {
    params,
    query,
    req: {
      headers: {},
      cookies: {},
    },
    res: {
      setHeader: () => undefined,
      getHeader: () => undefined,
    },
  } as unknown as GetServerSidePropsContext;
}

function serializedProps(result: Awaited<ReturnType<typeof getPrivateLinkPageProps>>) {
  if (!("props" in result)) {
    throw new Error(`Private link page did not return props: ${JSON.stringify(result)}`);
  }
  return JSON.parse(JSON.stringify(result.props)) as Record<string, unknown>;
}

function identifiersIn(value: unknown): string[] {
  const found = new Set<string>();
  const serialized = JSON.stringify(value);
  for (const identifier of ACCOUNT_IDENTIFIERS) {
    if (serialized.includes(identifier)) found.add(identifier);
  }
  return [...found];
}

describe("private link booking page", () => {
  beforeEach(() => {
    process.env.NEXTAUTH_SECRET = "test-only-placeholder";
    process.env.NEXT_PUBLIC_WEBAPP_URL = "http://localhost:3000";
  });

  it("serves a personal private link without the host username that opens other events", async () => {
    const page = await getPrivateLinkPageProps(bookingContext({ link: PERSONAL_LINK, slug: PRIVATE_SLUG }));
    const props = serializedProps(page);

    expect(props).toMatchObject({
      hashedLink: PERSONAL_LINK,
      slug: PRIVATE_SLUG,
      eventData: {
        title: PRIVATE_TITLE,
        slug: PRIVATE_SLUG,
      },
    });

    const leaked = identifiersIn(props);
    const openedProfiles: string[] = [];
    const openedEvents: string[] = [];

    for (const identifier of leaked) {
      const profile = await getUserProfileProps(
        bookingContext({ user: identifier }, { user: identifier, redirect: "false" })
      );
      if ("props" in profile) {
        const slugs = profile.props.eventTypes.map((eventType) => eventType.slug);
        if (slugs.includes(PUBLIC_CONSULT_SLUG) || slugs.includes(PUBLIC_WORKSHOP_SLUG)) {
          openedProfiles.push(identifier);
        }
        expect(slugs).not.toContain(PRIVATE_SLUG);
      }

      // Same lookup the public /[user]/[type] page uses before loading the event.
      const users = await getUsersInOrgContext([identifier], null);
      if (users.length) {
        const event = await EventRepository.getPublicEvent({
          username: identifier,
          eventSlug: PUBLIC_CONSULT_SLUG,
          org: null,
          fromRedirectOfNonOrgLink: false,
        });
        if (event?.slug === PUBLIC_CONSULT_SLUG) openedEvents.push(identifier);
      }
    }

    expect(openedProfiles).toEqual([]);
    expect(openedEvents).toEqual([]);
    expect(leaked).toEqual([]);
  });

  it("serves a team private link without the team slug or host username", async () => {
    const page = await getPrivateLinkPageProps(bookingContext({ link: TEAM_LINK, slug: TEAM_PRIVATE_SLUG }));
    const props = serializedProps(page);

    expect(props).toMatchObject({
      hashedLink: TEAM_LINK,
      slug: TEAM_PRIVATE_SLUG,
      isTeamEvent: true,
      eventData: {
        title: TEAM_PRIVATE_TITLE,
        slug: TEAM_PRIVATE_SLUG,
      },
    });

    const leaked = identifiersIn(props);
    const openedHostProfiles: string[] = [];
    const openedTeamEvents: string[] = [];

    for (const identifier of leaked) {
      const profile = await getUserProfileProps(
        bookingContext({ user: identifier }, { user: identifier, redirect: "false" })
      );
      if ("props" in profile) {
        const slugs = profile.props.eventTypes.map((eventType) => eventType.slug);
        if (slugs.includes(PUBLIC_CONSULT_SLUG)) openedHostProfiles.push(identifier);
      }

      const teamEvent = await getTeamEventPageProps(
        bookingContext({ slug: identifier, type: TEAM_PUBLIC_SLUG })
      );
      if ("props" in teamEvent && teamEvent.props.slug === TEAM_PUBLIC_SLUG) {
        openedTeamEvents.push(identifier);
      }
    }

    expect(openedHostProfiles).toEqual([]);
    expect(openedTeamEvents).toEqual([]);
    expect(leaked).toEqual([]);
  });
});

import prismock from "@calcom/testing/lib/__mocks__/prisma";
import process from "node:process";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next-auth/jwt", () => ({
  getToken: vi.fn(async () => {
    const userId = process.env.TEST_SESSION_USER_ID;
    const email = process.env.TEST_SESSION_EMAIL;
    if (!userId || !email) return null;
    return {
      email,
      sub: userId,
      exp: Math.floor(Date.now() / 1000) + 60 * 60,
    };
  }),
}));

vi.mock("next/headers", () => ({
  headers: vi.fn(async () => new Headers()),
  cookies: vi.fn(async () => ({
    getAll: () => [],
    get: () => undefined,
  })),
}));

import { getUsersCredentials } from "@calcom/app-store/delegationCredential";
import { getBusyCalendarTimes } from "@calcom/features/calendars/lib/CalendarManager";
import { MembershipRole } from "@calcom/prisma/enums";
import { GET as runCalendarSubscriptionCron } from "../../../cron/calendar-subscriptions/route";
import { POST } from "../route";

const VICTIM_ACCESS_TOKEN = "victim-oauth-access-token-placeholder";
const ATTACKER_ACCESS_TOKEN = "attacker-oauth-access-token-placeholder";
const FOREIGN_TEAM_ACCESS_TOKEN = "foreign-team-oauth-access-token-placeholder";
const VICTIM_CALENDAR_ID = "victim@example.test";
const ATTACKER_CALENDAR_ID = "attacker@example.test";
const FOREIGN_TEAM_CALENDAR_ID = "foreign-team-calendar@example.test";
const VICTIM_SUMMARY = "Victim private title";
const VICTIM_DESCRIPTION = "Victim private description";
const VICTIM_LOCATION = "Victim private location";
const ATTACKER_SUMMARY = "Attacker own title";
const FOREIGN_TEAM_SUMMARY = "Foreign team private title";
const CACHE_FEATURE = "calendar-subscription-cache";
const VICTIM_START = new Date("2026-12-22T15:00:00.000Z");
const VICTIM_END = new Date("2026-12-22T16:00:00.000Z");
const ATTACKER_START = new Date("2026-12-23T15:00:00.000Z");
const ATTACKER_END = new Date("2026-12-23T16:00:00.000Z");
const FOREIGN_TEAM_START = new Date("2026-12-24T15:00:00.000Z");
const FOREIGN_TEAM_END = new Date("2026-12-24T16:00:00.000Z");

type RecordedRequest = {
  url: string;
  method: string;
  authorization: string | null;
};

const recordedRequests: RecordedRequest[] = [];

function oauthKey(accessToken: string) {
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expiry_date: Date.now() + 60 * 60 * 1000,
  };
}

function googleEvent(input: {
  id: string;
  summary: string;
  description: string;
  location: string;
  start: Date;
  end: Date;
}) {
  return {
    id: input.id,
    status: "confirmed",
    summary: input.summary,
    description: input.description,
    location: input.location,
    start: { dateTime: input.start.toISOString(), timeZone: "UTC" },
    end: { dateTime: input.end.toISOString(), timeZone: "UTC" },
    etag: `${input.id}-etag`,
    kind: "calendar#event",
    created: input.start.toISOString(),
    updated: input.start.toISOString(),
  };
}

const eventsByCalendarId: Record<string, ReturnType<typeof googleEvent>> = {
  [VICTIM_CALENDAR_ID]: googleEvent({
    id: "victim-event",
    summary: VICTIM_SUMMARY,
    description: VICTIM_DESCRIPTION,
    location: VICTIM_LOCATION,
    start: VICTIM_START,
    end: VICTIM_END,
  }),
  [ATTACKER_CALENDAR_ID]: googleEvent({
    id: "attacker-event",
    summary: ATTACKER_SUMMARY,
    description: "Attacker own description",
    location: "Attacker own location",
    start: ATTACKER_START,
    end: ATTACKER_END,
  }),
  [FOREIGN_TEAM_CALENDAR_ID]: googleEvent({
    id: "foreign-team-event",
    summary: FOREIGN_TEAM_SUMMARY,
    description: "Foreign team private description",
    location: "Foreign team private location",
    start: FOREIGN_TEAM_START,
    end: FOREIGN_TEAM_END,
  }),
};

const tokenByCalendarId: Record<string, string> = {
  [VICTIM_CALENDAR_ID]: VICTIM_ACCESS_TOKEN,
  [ATTACKER_CALENDAR_ID]: ATTACKER_ACCESS_TOKEN,
  [FOREIGN_TEAM_CALENDAR_ID]: FOREIGN_TEAM_ACCESS_TOKEN,
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function installCalendarTransport() {
  recordedRequests.length = 0;
  const fetchMock = globalThis.fetchMock;
  fetchMock.mockResponse(async (request: Request) => {
    const url = request.url;
    const authorization = request.headers.get("authorization");
    recordedRequests.push({ url, method: request.method, authorization });

    const calendarMatch = new URL(url).pathname.match(/\/calendars\/([^/]+)\/events(\/watch)?$/);
    if (!calendarMatch) {
      return jsonResponse({ error: "unhandled test transport" }, 404);
    }

    const calendarId = decodeURIComponent(calendarMatch[1]);
    const expectedToken = tokenByCalendarId[calendarId];
    const presentedToken = authorization?.replace(/^Bearer\s+/i, "") ?? "";
    if (!expectedToken || presentedToken !== expectedToken) {
      return jsonResponse({ error: "forbidden" }, 403);
    }

    if (calendarMatch[2] === "/watch") {
      return jsonResponse({
        id: `channel-${calendarId}`,
        resourceId: `resource-${calendarId}`,
        resourceUri: url,
        expiration: String(Date.now() + 24 * 60 * 60 * 1000),
      });
    }

    return jsonResponse({
      items: eventsByCalendarId[calendarId] ? [eventsByCalendarId[calendarId]] : [],
      nextSyncToken: `sync-token-${calendarId}`,
    });
  });
}

async function seedWorld() {
  const victim = await prismock.user.create({
    data: { email: VICTIM_CALENDAR_ID, name: "Victim", username: "victim" },
  });
  const attacker = await prismock.user.create({
    data: { email: ATTACKER_CALENDAR_ID, name: "Attacker", username: "attacker" },
  });
  const outsider = await prismock.user.create({
    data: { email: "outsider@example.test", name: "Outsider", username: "outsider" },
  });

  const attackerTeam = await prismock.team.create({
    data: { name: "Attacker team", slug: "attacker-team" },
  });
  const foreignTeam = await prismock.team.create({
    data: { name: "Foreign team", slug: "foreign-team" },
  });

  await prismock.membership.create({
    data: {
      teamId: attackerTeam.id,
      userId: attacker.id,
      accepted: true,
      role: MembershipRole.MEMBER,
    },
  });
  await prismock.membership.create({
    data: {
      teamId: foreignTeam.id,
      userId: outsider.id,
      accepted: true,
      role: MembershipRole.ADMIN,
    },
  });

  await prismock.app.create({
    data: {
      slug: "google-calendar",
      dirName: "googlecalendar",
      keys: {
        client_id: "google-client-id-placeholder",
        client_secret: "google-client-secret-placeholder",
        redirect_uris: ["https://example.test/callback"],
      },
    },
  });

  await prismock.feature.create({
    data: {
      slug: CACHE_FEATURE,
      enabled: true,
      description: "Calendar subscription cache",
    },
  });
  await prismock.teamFeatures.create({
    data: {
      teamId: attackerTeam.id,
      featureId: CACHE_FEATURE,
      enabled: true,
      assignedBy: "test",
    },
  });
  await prismock.userFeatures.create({
    data: {
      userId: attacker.id,
      featureId: CACHE_FEATURE,
      enabled: true,
      assignedBy: "test",
    },
  });

  const victimCredential = await prismock.credential.create({
    data: {
      type: "google_calendar",
      key: oauthKey(VICTIM_ACCESS_TOKEN),
      userId: victim.id,
      appId: "google-calendar",
      invalid: false,
    },
  });
  const attackerCredential = await prismock.credential.create({
    data: {
      type: "google_calendar",
      key: oauthKey(ATTACKER_ACCESS_TOKEN),
      userId: attacker.id,
      appId: "google-calendar",
      invalid: false,
    },
  });
  const foreignTeamCredential = await prismock.credential.create({
    data: {
      type: "google_calendar",
      key: oauthKey(FOREIGN_TEAM_ACCESS_TOKEN),
      teamId: foreignTeam.id,
      appId: "google-calendar",
      invalid: false,
    },
  });

  return { victim, attacker, attackerCredential, victimCredential, foreignTeamCredential };
}

function signInAs(user: { id: number; email: string }) {
  process.env.TEST_SESSION_USER_ID = String(user.id);
  process.env.TEST_SESSION_EMAIL = user.email;
}

async function postCalendarSelection(input: {
  integration: string;
  externalId: string;
  credentialId: number;
}) {
  const request = new NextRequest("http://localhost/api/availability/calendar", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return POST(request, { params: Promise.resolve({}) });
}

async function runSubscriptionCron() {
  const request = new NextRequest("http://localhost/api/cron/calendar-subscriptions", {
    headers: { authorization: process.env.CRON_API_KEY ?? "" },
  });
  return runCalendarSubscriptionCron(request, { params: Promise.resolve({}) });
}

function requestsWithToken(accessToken: string) {
  const header = `Bearer ${accessToken}`;
  return recordedRequests.filter((request) => request.authorization === header);
}

function intervalMatches(value: { start: Date | string; end: Date | string }, start: Date, end: Date) {
  return (
    new Date(value.start).getTime() === start.getTime() && new Date(value.end).getTime() === end.getTime()
  );
}

describe("calendar selection credential ownership", () => {
  beforeEach(() => {
    process.env.CRON_API_KEY = "cron-api-key-placeholder";
    process.env.CRON_SECRET = "cron-secret-placeholder";
    process.env.NEXT_PUBLIC_WEBAPP_URL = "https://example.test";
    installCalendarTransport();
  });

  afterEach(() => {
    delete process.env.TEST_SESSION_USER_ID;
    delete process.env.TEST_SESSION_EMAIL;
  });

  it("lets a signed-in user select their own calendar and read its busy time from the subscription cache", async () => {
    const { attacker, attackerCredential } = await seedWorld();
    signInAs(attacker);

    const response = await postCalendarSelection({
      integration: "google_calendar",
      externalId: ATTACKER_CALENDAR_ID,
      credentialId: attackerCredential.id,
    });
    expect(response.status).toBeLessThan(400);

    const cronResponse = await runSubscriptionCron();
    expect(cronResponse.status).toBe(200);

    const cached = await prismock.calendarCacheEvent.findMany();
    expect(cached.some((event) => event.summary === ATTACKER_SUMMARY)).toBe(true);
    expect(requestsWithToken(ATTACKER_ACCESS_TOKEN).length).toBeGreaterThan(0);

    const credentials = await getUsersCredentials({ id: attacker.id, email: attacker.email });
    const selectedCalendars = await prismock.selectedCalendar.findMany({
      where: { userId: attacker.id },
    });
    const busy = await getBusyCalendarTimes(
      credentials,
      "2026-12-22T00:00:00.000Z",
      "2026-12-25T00:00:00.000Z",
      selectedCalendars
    );
    expect(busy.success).toBe(true);
    expect(busy.data.some((interval) => intervalMatches(interval, ATTACKER_START, ATTACKER_END))).toBe(true);
  });

  it("does not let a signed-in user read another person's calendar by supplying that person's credential id", async () => {
    const { attacker, victimCredential } = await seedWorld();
    signInAs(attacker);

    await postCalendarSelection({
      integration: "google_calendar",
      externalId: VICTIM_CALENDAR_ID,
      credentialId: victimCredential.id,
    });

    await runSubscriptionCron();

    const selected = await prismock.selectedCalendar.findMany({ where: { userId: attacker.id } });
    const cached = await prismock.calendarCacheEvent.findMany();
    const credentials = await getUsersCredentials({ id: attacker.id, email: attacker.email });
    const busy = await getBusyCalendarTimes(
      credentials,
      "2026-12-22T00:00:00.000Z",
      "2026-12-25T00:00:00.000Z",
      selected
    );

    const violations: string[] = [];
    if (selected.some((calendar) => calendar.credentialId === victimCredential.id)) {
      violations.push("selected calendar stored another user's credential id");
    }
    if (requestsWithToken(VICTIM_ACCESS_TOKEN).length > 0) {
      violations.push("calendar provider was called with another user's access token");
    }
    if (
      cached.some(
        (event) =>
          event.summary === VICTIM_SUMMARY ||
          event.description === VICTIM_DESCRIPTION ||
          event.location === VICTIM_LOCATION
      )
    ) {
      violations.push("cache stored another user's event title, description, or location");
    }
    if (busy.success && busy.data.some((interval) => intervalMatches(interval, VICTIM_START, VICTIM_END))) {
      violations.push("availability included another user's busy interval");
    }

    expect(violations).toEqual([]);
  });

  it("does not let a signed-in user read a team calendar credential they do not administer", async () => {
    const { attacker, foreignTeamCredential } = await seedWorld();
    signInAs(attacker);

    await postCalendarSelection({
      integration: "google_calendar",
      externalId: FOREIGN_TEAM_CALENDAR_ID,
      credentialId: foreignTeamCredential.id,
    });

    await runSubscriptionCron();

    const selected = await prismock.selectedCalendar.findMany({ where: { userId: attacker.id } });
    const cached = await prismock.calendarCacheEvent.findMany();
    const credentials = await getUsersCredentials({ id: attacker.id, email: attacker.email });
    const busy = await getBusyCalendarTimes(
      credentials,
      "2026-12-22T00:00:00.000Z",
      "2026-12-25T00:00:00.000Z",
      selected
    );

    const violations: string[] = [];
    if (selected.some((calendar) => calendar.credentialId === foreignTeamCredential.id)) {
      violations.push("selected calendar stored a team credential the caller does not administer");
    }
    if (requestsWithToken(FOREIGN_TEAM_ACCESS_TOKEN).length > 0) {
      violations.push("calendar provider was called with a team access token the caller does not administer");
    }
    if (cached.some((event) => event.summary === FOREIGN_TEAM_SUMMARY)) {
      violations.push("cache stored a team calendar event the caller does not administer");
    }
    if (
      busy.success &&
      busy.data.some((interval) => intervalMatches(interval, FOREIGN_TEAM_START, FOREIGN_TEAM_END))
    ) {
      violations.push("availability included a team calendar busy interval the caller does not administer");
    }

    expect(violations).toEqual([]);
  });
});

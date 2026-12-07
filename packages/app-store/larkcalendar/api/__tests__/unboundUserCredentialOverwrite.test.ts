/**
 * @vitest-environment node
 */
import { randomUUID } from "node:crypto";
import process from "node:process";
import buildFeishuCalendarService from "@calcom/app-store/feishucalendar/lib/CalendarService";
import buildLarkCalendarService from "@calcom/app-store/larkcalendar/lib/CalendarService";
import prisma from "@calcom/prisma";
import type { DestinationCalendar } from "@calcom/prisma/client";
import type { CalendarServiceEvent } from "@calcom/types/Calendar";
import type { CredentialForCalendarService } from "@calcom/types/Credential";
import type { TFunction } from "i18next";
import type { NextApiRequest, NextApiResponse } from "next";
import { encode } from "next-auth/jwt";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import integrationHandler from "../../../../../apps/web/pages/api/integrations/[...args]";

const VICTIM_ACCESS_TOKEN = "placeholder-victim-access-token";
const VICTIM_REFRESH_TOKEN = "placeholder-victim-refresh-token";
const EXCHANGED_ACCESS_TOKEN = "placeholder-exchanged-access-token";
const EXCHANGED_REFRESH_TOKEN = "placeholder-exchanged-refresh-token";
const VICTIM_CALENDAR_ID = "placeholder-victim-calendar-id";
const BOOKER_EMAIL = "booker@example.test";
const EVENT_TITLE = "Planning session";
const EVENT_DESCRIPTION = "Discuss the agenda and attendees";
const NEXTAUTH_SECRET = "placeholder-nextauth-secret";

type ProviderName = "lark" | "feishu";

type Provider = {
  name: ProviderName;
  routeName: "larkcalendar" | "feishucalendar";
  slug: string;
  dirName: string;
  credentialType: string;
  host: string;
  buildService: (credential: CredentialForCalendarService) => {
    createEvent: (event: CalendarServiceEvent, credentialId: number) => Promise<unknown>;
    getAvailability: (params: {
      dateFrom: string;
      dateTo: string;
      selectedCalendars: { externalId: string; integration: string }[];
      mode: "booking";
    }) => Promise<unknown>;
  };
};

const providers: Provider[] = [
  {
    name: "lark",
    routeName: "larkcalendar",
    slug: "lark-calendar",
    dirName: "larkcalendar",
    credentialType: "lark_calendar",
    host: "open.larksuite.com",
    buildService: buildLarkCalendarService,
  },
  {
    name: "feishu",
    routeName: "feishucalendar",
    slug: "feishu-calendar",
    dirName: "feishucalendar",
    credentialType: "feishu_calendar",
    host: "open.feishu.cn",
    buildService: buildFeishuCalendarService,
  },
];

type RecordedCall = {
  url: string;
  authorization: string | null;
  body: string | null;
};

const recordedCalls: RecordedCall[] = [];

type FetchMock = {
  resetMocks: () => void;
  mockImplementation: (implementation: typeof fetch) => void;
};

function fetchMock(): FetchMock {
  return (globalThis as typeof globalThis & { fetchMock: FetchMock }).fetchMock;
}

function tokenRecord(accessToken: string, refreshToken: string) {
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    expiry_date: 4_000_000_000,
    refresh_expires_date: 4_000_000_000,
  };
}

function readAccessToken(key: unknown): string | undefined {
  if (!key || typeof key !== "object" || !("access_token" in key)) return undefined;
  const accessToken = key.access_token;
  if (typeof accessToken === "string") return accessToken;
  return undefined;
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function requestHeaders(input: Parameters<typeof fetch>[0], init: RequestInit | undefined): Headers {
  if (init?.headers) return new Headers(init.headers);
  if (input instanceof Request) return new Headers(input.headers);
  return new Headers();
}

function installTokenExchangeMock() {
  recordedCalls.length = 0;
  fetchMock().mockImplementation(async (input, init) => {
    const url = requestUrl(input);
    const headers = requestHeaders(input, init);
    const body = typeof init?.body === "string" ? init.body : null;
    recordedCalls.push({
      url,
      authorization: headers.get("authorization"),
      body,
    });

    if (url.includes("/authen/v1/access_token")) {
      return new Response(
        JSON.stringify({
          code: 0,
          msg: "ok",
          data: {
            access_token: EXCHANGED_ACCESS_TOKEN,
            refresh_token: EXCHANGED_REFRESH_TOKEN,
            expires_in: 7200,
            refresh_expires_in: 2_592_000,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (url.includes("/events/create_event")) {
      return new Response(
        JSON.stringify({
          code: 0,
          msg: "ok",
          data: { event: { event_id: "placeholder-event-id" } },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }

    if (url.includes("/attendees/create_attendees")) {
      return new Response(JSON.stringify({ code: 0, msg: "ok", data: {} }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response(JSON.stringify({ code: 1, msg: "unused" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  });
}

function createResponse() {
  const state: { statusCode: number; redirectUrl?: string; writableEnded: boolean } = {
    statusCode: 200,
    writableEnded: false,
  };
  const response = {
    get statusCode() {
      return state.statusCode;
    },
    set statusCode(code: number) {
      state.statusCode = code;
    },
    get writableEnded() {
      return state.writableEnded;
    },
    setHeader() {
      return response;
    },
    getHeader() {
      return undefined;
    },
    status(code: number) {
      state.statusCode = code;
      return response;
    },
    json() {
      state.writableEnded = true;
      return response;
    },
    redirect(statusOrUrl: string | number, url?: string) {
      if (typeof statusOrUrl === "number") {
        state.statusCode = statusOrUrl;
        state.redirectUrl = url;
      } else {
        state.redirectUrl = statusOrUrl;
      }
      state.writableEnded = true;
      return response;
    },
    end() {
      state.writableEnded = true;
      return response;
    },
  };
  return { response: response as unknown as NextApiResponse, state };
}

function createRequest(routeName: Provider["routeName"], sessionCookie?: string): NextApiRequest {
  const code = "placeholder-authorization-code";
  return {
    method: "GET",
    url: `/api/integrations/${routeName}/callback?code=${code}`,
    query: {
      args: [routeName, "callback"],
      code,
    },
    cookies: sessionCookie ? { "next-auth.session-token": sessionCookie } : {},
    headers: {},
  } as unknown as NextApiRequest;
}

async function invokeCallback(routeName: Provider["routeName"], sessionCookie?: string) {
  const { response, state } = createResponse();
  await integrationHandler(createRequest(routeName, sessionCookie), response);
  return state;
}

async function sessionCookieFor(user: { id: number; email: string }) {
  process.env.NEXTAUTH_URL = "http://localhost:3000";
  process.env.NEXTAUTH_SECRET = NEXTAUTH_SECRET;
  return encode({
    token: {
      sub: String(user.id),
      email: user.email,
      name: "Signed in user",
    },
    secret: NEXTAUTH_SECRET,
  });
}

const createdUserIds: number[] = [];

async function createUser(label: string) {
  const user = await prisma.user.create({
    data: {
      email: `${label}-${randomUUID()}@example.test`,
      name: label,
    },
    select: { id: true, email: true },
  });
  createdUserIds.push(user.id);
  return user;
}

async function createCredential(
  userId: number,
  provider: Provider,
  accessToken: string,
  refreshToken: string
) {
  return prisma.credential.create({
    data: {
      type: provider.credentialType,
      key: tokenRecord(accessToken, refreshToken),
      userId,
      appId: provider.slug,
    },
    select: { id: true, userId: true, key: true },
  });
}

async function upsertApp(provider: Provider) {
  const keys = {
    app_id: `placeholder-${provider.name}-app-id`,
    app_secret: `placeholder-${provider.name}-app-secret`,
    open_verification_token: `placeholder-${provider.name}-verification-token`,
    app_access_token: `placeholder-${provider.name}-app-access-token`,
    expire_date: 4_000_000_000,
  };
  await prisma.app.upsert({
    where: { slug: provider.slug },
    update: { keys },
    create: {
      slug: provider.slug,
      dirName: provider.dirName,
      categories: ["calendar"],
      keys,
      enabled: true,
    },
  });
}

function calendarEvent(credentialId: number, integration: string): CalendarServiceEvent {
  const language = {
    translate: ((key: string) => key) as TFunction,
    locale: "en",
  };
  const destinationCalendar = [
    {
      id: 1,
      integration,
      externalId: VICTIM_CALENDAR_ID,
      credentialId,
      userId: null,
      primaryEmail: null,
      eventTypeId: null,
      delegationCredentialId: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
  ] as DestinationCalendar[];

  return {
    type: integration,
    title: EVENT_TITLE,
    calendarDescription: EVENT_DESCRIPTION,
    startTime: "2026-06-01T15:00:00.000Z",
    endTime: "2026-06-01T15:30:00.000Z",
    organizer: {
      name: "Owner",
      email: "owner@example.test",
      timeZone: "UTC",
      language,
    },
    attendees: [
      {
        name: "Booker",
        email: BOOKER_EMAIL,
        timeZone: "UTC",
        language,
      },
    ],
    destinationCalendar,
  };
}

describe.each(providers)("$name calendar callback credential binding", (provider) => {
  beforeEach(async () => {
    process.env.NEXTAUTH_URL = "http://localhost:3000";
    process.env.NEXTAUTH_SECRET = NEXTAUTH_SECRET;
    installTokenExchangeMock();
    await upsertApp(provider);
    await prisma.credential.deleteMany({ where: { type: provider.credentialType } });
  });

  afterEach(async () => {
    await prisma.selectedCalendar.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.credential.deleteMany({
      where: {
        OR: [{ userId: { in: createdUserIds } }, { type: provider.credentialType, userId: null }],
      },
    });
    if (createdUserIds.length > 0) {
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
      createdUserIds.length = 0;
    }
    fetchMock().resetMocks();
  });

  it("does not write the exchanged tokens onto an existing credential when the caller has no session", async () => {
    const victim = await createUser("victim");
    const otherVictim = await createUser("other-victim");
    const victimCredential = await createCredential(
      victim.id,
      provider,
      VICTIM_ACCESS_TOKEN,
      VICTIM_REFRESH_TOKEN
    );
    const otherCredential = await createCredential(
      otherVictim.id,
      provider,
      VICTIM_ACCESS_TOKEN,
      VICTIM_REFRESH_TOKEN
    );

    await invokeCallback(provider.routeName);

    const stored = await prisma.credential.findMany({
      where: { id: { in: [victimCredential.id, otherCredential.id] } },
      select: { id: true, userId: true, key: true },
    });
    const storedById = new Map(stored.map((credential) => [credential.id, credential]));
    expect(storedById.get(victimCredential.id)?.userId).toBe(victim.id);
    expect(readAccessToken(storedById.get(victimCredential.id)?.key)).toBe(VICTIM_ACCESS_TOKEN);
    expect(storedById.get(otherCredential.id)?.userId).toBe(otherVictim.id);
    expect(readAccessToken(storedById.get(otherCredential.id)?.key)).toBe(VICTIM_ACCESS_TOKEN);

    const createdWithExchangedToken = await prisma.credential.findMany({
      where: { type: provider.credentialType },
      select: { id: true, key: true, userId: true },
    });
    expect(createdWithExchangedToken.map((credential) => readAccessToken(credential.key))).not.toContain(
      EXCHANGED_ACCESS_TOKEN
    );
  });

  it("does not create a credential when the caller has no session and none exists", async () => {
    await invokeCallback(provider.routeName);

    const credentials = await prisma.credential.findMany({
      where: { type: provider.credentialType },
      select: { id: true, userId: true, key: true },
    });
    expect(credentials).toEqual([]);
  });

  it("stores the exchanged tokens only on the signed-in user's credential", async () => {
    const owner = await createUser("owner");
    const otherUser = await createUser("other-user");
    const otherCredential = await createCredential(
      otherUser.id,
      provider,
      VICTIM_ACCESS_TOKEN,
      VICTIM_REFRESH_TOKEN
    );
    const cookie = await sessionCookieFor(owner);

    await invokeCallback(provider.routeName, cookie);

    const otherStored = await prisma.credential.findUnique({
      where: { id: otherCredential.id },
      select: { userId: true, key: true },
    });
    expect(otherStored?.userId).toBe(otherUser.id);
    expect(readAccessToken(otherStored?.key)).toBe(VICTIM_ACCESS_TOKEN);

    const ownerCredentials = await prisma.credential.findMany({
      where: { userId: owner.id, type: provider.credentialType },
      select: { id: true, key: true },
    });
    expect(ownerCredentials).toHaveLength(1);
    expect(ownerCredentials[0]?.id).not.toBe(otherCredential.id);
    expect(readAccessToken(ownerCredentials[0]?.key)).toBe(EXCHANGED_ACCESS_TOKEN);
  });

  it("keeps later availability checks and event creation on the owner's stored tokens", async () => {
    const victim = await createUser("victim");
    const credential = await createCredential(victim.id, provider, VICTIM_ACCESS_TOKEN, VICTIM_REFRESH_TOKEN);

    await invokeCallback(provider.routeName);

    const stored = await prisma.credential.findUnique({
      where: { id: credential.id },
      select: {
        id: true,
        type: true,
        key: true,
        userId: true,
        teamId: true,
        appId: true,
        invalid: true,
        encryptedKey: true,
        delegationCredentialId: true,
        user: { select: { email: true } },
      },
    });
    expect(stored?.userId).toBe(victim.id);
    expect(readAccessToken(stored?.key)).toBe(VICTIM_ACCESS_TOKEN);

    const service = provider.buildService(stored as CredentialForCalendarService);
    const event = calendarEvent(credential.id, provider.credentialType);

    await service.createEvent(event, credential.id);
    await service.getAvailability({
      dateFrom: "2026-06-01T00:00:00.000Z",
      dateTo: "2026-06-02T00:00:00.000Z",
      selectedCalendars: [{ externalId: VICTIM_CALENDAR_ID, integration: provider.credentialType }],
      mode: "booking",
    });

    const createCall = recordedCalls.find((call) => call.url.includes("/events/create_event"));
    const attendeeCall = recordedCalls.find((call) => call.url.includes("/attendees/create_attendees"));
    const busyCall = recordedCalls.find((call) => call.url.includes("/freebusy/batch_get"));

    expect(createCall?.url).toContain(`https://${provider.host}/`);
    expect(createCall?.url).toContain(`/calendars/${VICTIM_CALENDAR_ID}/events/create_event`);
    expect(createCall?.authorization).toBe(`Bearer ${VICTIM_ACCESS_TOKEN}`);
    expect(createCall?.body).toContain(EVENT_TITLE);
    expect(createCall?.body).toContain(EVENT_DESCRIPTION);

    expect(attendeeCall?.authorization).toBe(`Bearer ${VICTIM_ACCESS_TOKEN}`);
    expect(attendeeCall?.body).toContain(BOOKER_EMAIL);

    expect(busyCall?.authorization).toBe(`Bearer ${VICTIM_ACCESS_TOKEN}`);
    expect(busyCall?.body).toContain(VICTIM_CALENDAR_ID);
  });
});

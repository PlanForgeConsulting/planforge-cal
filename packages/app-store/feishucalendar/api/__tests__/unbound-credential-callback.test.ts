import type { Calendar, CalendarServiceEvent } from "@calcom/types/Calendar";
import type { NextApiRequest, NextApiResponse } from "next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "vitest-fetch-mock";

import integrationsHandler from "@calcom/web/pages/api/integrations/[...args]";
import larkCallback from "../../../larkcalendar/api/callback";
import buildLarkCalendar from "../../../larkcalendar/lib/CalendarService";
import buildFeishuCalendar from "../../lib/CalendarService";
import feishuCallback from "../callback";

/**
 * Prisma Client 6.16.1 drops object fields whose value is `undefined` while
 * serializing query arguments, unless the `strictUndefinedChecks` preview
 * feature is on. This product's generator enables only `views`.
 *
 * The stand-in below applies that same rule, taken from
 * `@prisma/client@6.16.1` `runtime/client.js` function `Aa`:
 * a key is copied only when its value is not `undefined`.
 * `findFirst` then returns the lowest id among rows that match the
 * remaining fields. `update` applies the same omission to `data`, so an
 * omitted user id leaves the stored owner in place.
 * `disallowUndefinedDeleteUpdateManyExtension` does not wrap `findFirst`
 * or `update`.
 */

type CredentialKey = {
  access_token: string;
  refresh_token: string;
  expiry_date: number;
  refresh_expires_date: number;
};

type CredentialRow = {
  id: number;
  type: string;
  key: CredentialKey;
  userId: number | null;
  appId: string | null;
};

type AppRow = {
  slug: string;
  keys: Record<string, unknown>;
};

const FUTURE_EXPIRY = Math.floor(Date.now() / 1000) + 86_400;
const ATTACKER_ACCESS = "attacker-access-placeholder";
const VICTIM_ACCESS = "victim-access-placeholder";
const CALLER_ACCESS = "caller-access-placeholder";

const harness = vi.hoisted(() => {
  const credentials: CredentialRow[] = [];
  const apps = new Map<string, AppRow>();
  let nextId = 1;

  function omitUndefinedFields(value: unknown): unknown {
    if (value === null || typeof value !== "object") {
      return value;
    }
    if (value instanceof Date) {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map((item) => omitUndefinedFields(item));
    }
    const result: Record<string, unknown> = {};
    for (const key in value as Record<string, unknown>) {
      const child = (value as Record<string, unknown>)[key];
      if (child !== undefined) {
        result[key] = omitUndefinedFields(child);
      }
    }
    return result;
  }

  function matches(row: CredentialRow, where: Record<string, unknown>) {
    return Object.entries(where).every(([key, expected]) => row[key as keyof CredentialRow] === expected);
  }

  const prisma = {
    app: {
      async findUnique({ where }: { where: { slug: string } }) {
        return apps.get(where.slug) ?? null;
      },
      async update({ where, data }: { where: { slug: string }; data: { keys: Record<string, unknown> } }) {
        const current = apps.get(where.slug);
        if (!current) {
          throw new Error(`Missing app ${where.slug}`);
        }
        current.keys = data.keys;
        return current;
      },
    },
    credential: {
      async findFirst({ where }: { where: Record<string, unknown> }) {
        const filter = omitUndefinedFields(where) as Record<string, unknown>;
        const found = credentials
          .filter((row) => matches(row, filter))
          .sort((left, right) => left.id - right.id)[0];
        return found ? structuredClone(found) : null;
      },
      async create({ data }: { data: Omit<CredentialRow, "id"> & { userId?: number | null } }) {
        const stored = omitUndefinedFields(data) as Partial<CredentialRow>;
        const row: CredentialRow = {
          id: nextId++,
          type: String(stored.type),
          key: stored.key as CredentialKey,
          userId: stored.userId ?? null,
          appId: stored.appId ?? null,
        };
        credentials.push(row);
        return structuredClone(row);
      },
      async update({ where, data }: { where: { id: number }; data: Partial<CredentialRow> }) {
        const row = credentials.find((item) => item.id === where.id);
        if (!row) {
          throw new Error(`Missing credential ${where.id}`);
        }
        const patch = omitUndefinedFields(data) as Partial<CredentialRow>;
        if (patch.key !== undefined) row.key = patch.key;
        if (patch.type !== undefined) row.type = patch.type;
        if (patch.userId !== undefined) row.userId = patch.userId;
        if (patch.appId !== undefined) row.appId = patch.appId;
        return structuredClone(row);
      },
    },
    selectedCalendar: {
      async create() {
        return { id: 1 };
      },
    },
  };

  return {
    credentials,
    apps,
    prisma,
    insert(input: { type: string; userId: number; appId: string; key: CredentialRow["key"] }) {
      const row: CredentialRow = {
        id: nextId++,
        type: input.type,
        key: input.key,
        userId: input.userId,
        appId: input.appId,
      };
      credentials.push(row);
      return row;
    },
    reset() {
      credentials.splice(0, credentials.length);
      apps.clear();
      nextId = 1;
    },
  };
});

vi.mock("@calcom/prisma", () => ({
  default: harness.prisma,
  prisma: harness.prisma,
}));

vi.mock("@calcom/app-store/apps.server.generated", async () => {
  const feishu = await import("@calcom/app-store/feishucalendar/api");
  const lark = await import("@calcom/app-store/larkcalendar/api");
  return {
    apiHandlers: {
      feishucalendar: Promise.resolve(feishu),
      larkcalendar: Promise.resolve(lark),
    },
  };
});

type CallbackHandler = (req: NextApiRequest, res: NextApiResponse) => Promise<void>;

type ProviderCase = {
  name: string;
  type: string;
  appSlug: string;
  callback: CallbackHandler;
  buildCalendar: (credential: CredentialRow) => Calendar;
};

const providers: ProviderCase[] = [
  {
    name: "Feishu",
    type: "feishu_calendar",
    appSlug: "feishu-calendar",
    callback: feishuCallback as unknown as CallbackHandler,
    buildCalendar: (credential) => buildFeishuCalendar(credentialForService(credential)),
  },
  {
    name: "Lark",
    type: "lark_calendar",
    appSlug: "lark-calendar",
    callback: larkCallback as unknown as CallbackHandler,
    buildCalendar: (credential) => buildLarkCalendar(credentialForService(credential)),
  },
];

function credentialForService(credential: CredentialRow) {
  return {
    id: credential.id,
    type: credential.type,
    key: credential.key,
    userId: credential.userId,
    teamId: null,
    appId: credential.appId,
    invalid: false,
    encryptedKey: null,
    delegationCredentialId: null,
    user: { email: "victim@example.com" },
  };
}

function appKeys() {
  return {
    app_id: "app-id-placeholder",
    app_secret: "app-secret-placeholder",
    open_verification_token: "verification-token-placeholder",
    app_access_token: "app-access-placeholder",
    expire_date: FUTURE_EXPIRY,
  };
}

function storedKey(accessToken: string): CredentialKey {
  return {
    access_token: accessToken,
    refresh_token: "victim-refresh-placeholder",
    expiry_date: FUTURE_EXPIRY,
    refresh_expires_date: FUTURE_EXPIRY,
  };
}

function seedCredential(input: { type: string; userId: number; appId: string; accessToken: string }) {
  return harness.insert({
    type: input.type,
    userId: input.userId,
    appId: input.appId,
    key: storedKey(input.accessToken),
  });
}

function createResponse() {
  return {
    statusCode: 200,
    writableEnded: false,
    payload: undefined as unknown,
    location: undefined as string | undefined,
    setHeader: vi.fn(),
    getHeader: vi.fn(),
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.payload = body;
      this.writableEnded = true;
      return this;
    },
    redirect(url: string) {
      this.statusCode = 302;
      this.location = url;
      this.writableEnded = true;
      return this;
    },
    end() {
      this.writableEnded = true;
      return this;
    },
  };
}

function callbackRequest(sessionUserId?: number): NextApiRequest {
  const request = {
    method: "GET",
    query: { code: "oauth-code-placeholder" },
    cookies: {},
    headers: {},
    url: "/api/integrations/feishucalendar/callback?code=oauth-code-placeholder",
    session: sessionUserId ? { user: { id: sessionUserId } } : undefined,
  };
  return request as unknown as NextApiRequest;
}

function mockCompletedProviderLogin() {
  fetchMock.mockResponse(async (request: Request) => {
    if (request.url.includes("/authen/v1/access_token")) {
      return {
        status: 200,
        body: JSON.stringify({
          code: 0,
          data: {
            expires_in: 7200,
            access_token: ATTACKER_ACCESS,
            refresh_token: "attacker-refresh-placeholder",
            refresh_expires_in: 2_592_000,
          },
        }),
      };
    }
    if (request.url.includes("/events/create_event") || request.url.includes("/attendees/create_attendees")) {
      return {
        status: 200,
        body: JSON.stringify({
          code: 0,
          msg: "ok",
          data: { event: { event_id: "event-placeholder" } },
        }),
      };
    }
    return { status: 500, body: JSON.stringify({ code: 1, msg: "unused" }) };
  });
}

function fetchInitFor(urlPart: string) {
  for (const call of fetchMock.mock.calls) {
    const url = String(call[0]);
    if (!url.includes(urlPart)) continue;
    return call[1] as RequestInit | undefined;
  }
  return undefined;
}

function authorizationFor(urlPart: string) {
  const headers = new Headers(fetchInitFor(urlPart)?.headers);
  return headers.get("authorization");
}

function requestBodyFor(urlPart: string) {
  const body = fetchInitFor(urlPart)?.body;
  return typeof body === "string" ? body : "";
}

function bookingEvent(credentialId: number): CalendarServiceEvent {
  const person = {
    name: "Victim",
    email: "victim@example.com",
    timeZone: "UTC",
    language: { translate: (key: string) => key, locale: "en" },
  };
  return {
    type: "booking",
    title: "Planning review",
    calendarDescription: "Discuss the roadmap",
    startTime: "2026-12-08T15:00:00.000Z",
    endTime: "2026-12-08T15:30:00.000Z",
    organizer: person,
    attendees: [{ ...person, name: "Guest", email: "guest@example.com" }],
    destinationCalendar: [
      {
        id: 1,
        integration: "feishu_calendar",
        externalId: "victim-calendar-id",
        credentialId,
        userId: null,
        eventTypeId: null,
        primaryEmail: null,
        createdAt: null,
        updatedAt: null,
        delegationCredentialId: null,
        customCalendarReminder: null,
      },
    ],
  };
}

async function invokeCallback(callback: CallbackHandler, sessionUserId?: number) {
  const response = createResponse();
  await callback(callbackRequest(sessionUserId), response as unknown as NextApiResponse);
  return response;
}

describe("calendar OAuth callbacks bind credential writes to the signed-in user", () => {
  beforeEach(() => {
    harness.reset();
    fetchMock.resetMocks();
    for (const provider of providers) {
      harness.apps.set(provider.appSlug, { slug: provider.appSlug, keys: appKeys() });
    }
    mockCompletedProviderLogin();
  });

  afterEach(() => {
    fetchMock.resetMocks();
  });

  describe.each(providers)("$name", (provider) => {
    it("does not replace another user's stored calendar credential when the caller has no session", async () => {
      const victim = seedCredential({
        type: provider.type,
        userId: 11,
        appId: provider.appSlug,
        accessToken: VICTIM_ACCESS,
      });

      await invokeCallback(provider.callback);

      const calendar = provider.buildCalendar(victim);
      await calendar.createEvent(bookingEvent(victim.id), victim.id);

      expect(victim.userId).toBe(11);
      expect(harness.credentials).toHaveLength(1);
      expect(requestBodyFor("create_event")).toContain("Planning review");
      expect(requestBodyFor("create_attendees")).toContain("guest@example.com");
      expect(victim.key.access_token).toBe(VICTIM_ACCESS);
      expect(authorizationFor("create_event")).toBe(`Bearer ${VICTIM_ACCESS}`);
      expect(authorizationFor("create_attendees")).toBe(`Bearer ${VICTIM_ACCESS}`);
    });

    it("does not create a credential when the caller has no session and none is stored", async () => {
      await invokeCallback(provider.callback);

      expect(harness.credentials).toHaveLength(0);
    });

    it("updates only the signed-in user's credential when another user's credential has a lower id", async () => {
      const otherUser = seedCredential({
        type: provider.type,
        userId: 11,
        appId: provider.appSlug,
        accessToken: VICTIM_ACCESS,
      });
      const caller = seedCredential({
        type: provider.type,
        userId: 22,
        appId: provider.appSlug,
        accessToken: CALLER_ACCESS,
      });

      await invokeCallback(provider.callback, 22);

      expect(otherUser.key.access_token).toBe(VICTIM_ACCESS);
      expect(otherUser.userId).toBe(11);
      expect(caller.userId).toBe(22);
      expect(caller.key.access_token).toBe(ATTACKER_ACCESS);
    });

    it("creates the signed-in user's credential instead of reusing another user's row", async () => {
      const otherUser = seedCredential({
        type: provider.type,
        userId: 11,
        appId: provider.appSlug,
        accessToken: VICTIM_ACCESS,
      });

      await invokeCallback(provider.callback, 22);

      expect(otherUser.key.access_token).toBe(VICTIM_ACCESS);
      expect(otherUser.userId).toBe(11);
      const created = harness.credentials.find((row) => row.userId === 22);
      expect(created?.type).toBe(provider.type);
      expect(created?.key.access_token).toBe(ATTACKER_ACCESS);
    });
  });

  it("reaches the Feishu callback from the public integration route without a session and still leaves the stored credential unchanged", async () => {
    const victim = seedCredential({
      type: "feishu_calendar",
      userId: 11,
      appId: "feishu-calendar",
      accessToken: VICTIM_ACCESS,
    });
    const response = createResponse();
    const request = {
      method: "GET",
      query: {
        args: ["feishucalendar", "callback"],
        code: "oauth-code-placeholder",
      },
      cookies: {},
      headers: {},
      url: "/api/integrations/feishucalendar/callback?code=oauth-code-placeholder",
    };

    await integrationsHandler(request as unknown as NextApiRequest, response as unknown as NextApiResponse);

    expect(victim.key.access_token).toBe(VICTIM_ACCESS);
    expect(victim.userId).toBe(11);
    expect(harness.credentials).toHaveLength(1);
  });

  it("reaches the Lark callback from the public integration route without a session and still leaves the stored credential unchanged", async () => {
    const victim = seedCredential({
      type: "lark_calendar",
      userId: 11,
      appId: "lark-calendar",
      accessToken: VICTIM_ACCESS,
    });
    const response = createResponse();
    const request = {
      method: "GET",
      query: {
        args: ["larkcalendar", "callback"],
        code: "oauth-code-placeholder",
      },
      cookies: {},
      headers: {},
      url: "/api/integrations/larkcalendar/callback?code=oauth-code-placeholder",
    };

    await integrationsHandler(request as unknown as NextApiRequest, response as unknown as NextApiResponse);

    expect(victim.key.access_token).toBe(VICTIM_ACCESS);
    expect(victim.userId).toBe(11);
    expect(harness.credentials).toHaveLength(1);
  });
});

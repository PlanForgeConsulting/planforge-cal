import "reflect-metadata";

import {
  API_VERSIONS,
  CAL_API_VERSION_HEADER,
  VERSION_2024_04_15,
  VERSION_2024_08_13,
} from "@calcom/platform-constants";
import type { ExecutionContext, INestApplication } from "@nestjs/common";
import { CanActivate, Injectable, ValidationPipe, VersioningType } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import type { Request } from "express";
import { OAuth2Client } from "googleapis-common";
import request from "supertest";
import { ApiAuthGuard } from "@/modules/auth/guards/api-auth/api-auth.guard";
import { PermissionsGuard } from "@/modules/auth/guards/permissions/permissions.guard";
import { CalUnifiedCalendarsController } from "@/modules/cal-unified-calendars/controllers/cal-unified-calendars.controller";
import { GoogleCalendarService } from "@/modules/cal-unified-calendars/services/google-calendar.service";
import { UnifiedCalendarService } from "@/modules/cal-unified-calendars/services/unified-calendar.service";
import { UnifiedCalendarsFreebusyService } from "@/modules/cal-unified-calendars/services/unified-calendars-freebusy.service";
import { CredentialsRepository } from "@/modules/credentials/credentials.repository";
import { PrismaReadService } from "@/modules/prisma/prisma-read.service";
import { BookingReferencesRepository_2024_08_13 } from "@/platform/bookings/2024-08-13/repositories/booking-references.repository";
import { CalendarsService } from "@/platform/calendars/services/calendars.service";
import { GoogleCalendarService as GCalService } from "@/platform/calendars/services/gcal.service";

/**
 * GoogleCalendarService imports the app-store barrel. Loading that barrel also loads
 * the database client, so the test substitutes the barrel with the two exports this
 * path uses: the real OAuth2UniversalSchema parser, and DelegationCredentialRepository
 * copied from packages/platform/libraries/app-store.ts where findByIdIncludeSensitiveServiceAccountKey
 * always resolves null.
 */
jest.mock(
  "@calcom/platform-libraries/app-store",
  () => {
    const path = require("node:path") as typeof import("node:path");
    const schemaPath = path.join(
      __dirname,
      "../../../../../../../packages/app-store/_utils/oauth/universalSchema.ts"
    );
    const { OAuth2UniversalSchema } = jest.requireActual(schemaPath) as {
      OAuth2UniversalSchema: {
        parse: (value: unknown) => { access_token: string; token_type?: string; expiry_date?: number };
      };
    };
    const DelegationCredentialRepository = {
      findByIdIncludeSensitiveServiceAccountKey(_args: {
        id: string;
      }): Promise<{ serviceAccountKey: { client_email: string; private_key: string } | null } | null> {
        return Promise.resolve(null);
      },
    };
    return { OAuth2UniversalSchema, DelegationCredentialRepository };
  },
  { virtual: true }
);

jest.mock("@/platform/calendars/services/gcal.service", () => ({
  GoogleCalendarService: class GoogleCalendarService {},
}));

jest.mock("@/platform/calendars/services/calendars.service", () => ({
  CalendarsService: class CalendarsService {},
}));

jest.mock("@/modules/credentials/credentials.repository", () => ({
  CredentialsRepository: class CredentialsRepository {},
}));

jest.mock("@/modules/prisma/prisma-read.service", () => ({
  PrismaReadService: class PrismaReadService {},
}));

jest.mock("@/modules/prisma/prisma-write.service", () => ({
  PrismaWriteService: class PrismaWriteService {},
}));

jest.mock(
  "next-auth/jwt",
  () => ({
    getToken: jest.fn(),
  }),
  { virtual: true }
);

jest.mock(
  "@calcom/platform-utils",
  () => ({
    hasPermissions: jest.fn(() => false),
  }),
  { virtual: true }
);

jest.mock("@/modules/tokens/tokens.repository", () => ({
  TokensRepository: class TokensRepository {},
}));

jest.mock("@/modules/tokens/tokens.service", () => ({
  TokensService: class TokensService {},
}));

jest.mock("@/modules/oauth-clients/oauth-client.repository", () => ({
  OAuthClientRepository: class OAuthClientRepository {},
}));

const HOST_USER_ID = 10;
const ATTACKER_USER_ID = 77;
const OTHER_USER_ID = 99;
const HOST_EVENT_UID = "host-google-event-id";
const HOST_CALENDAR_ID = "host-primary";
const OTHER_CALENDAR_ID = "other-primary";
const HOST_ACCESS_TOKEN = "placeholder-host-calendar-access-token";
const OTHER_ACCESS_TOKEN = "placeholder-other-calendar-access-token";
const HOST_EVENT_URL = `https://www.googleapis.com/calendar/v3/calendars/${HOST_CALENDAR_ID}/events/${HOST_EVENT_UID}`;
const GUEST_EMAIL = "guest@example.com";
const CONFERENCE_URL = "https://meet.example/host-meeting";
const EVENT_DESCRIPTION = "Confidential agenda";
const ORIGINAL_SUMMARY = "Quarterly planning";

type OAuthKey = {
  access_token: string;
  token_type: string;
  expiry_date: number;
};

type CalendarUser = { id: number; email: string };

type StoredReference = {
  id: number;
  type: string;
  uid: string;
  externalCalendarId: string | null;
  deleted: boolean | null;
  credentialId: number | null;
  bookingId: number | null;
  delegationCredentialId: string | null;
  credential: { id: number; key: OAuthKey; userId: number } | null;
  delegationCredential: { id: string } | null;
  booking: { id: number; user: CalendarUser | null } | null;
};

type GoogleEvent = {
  id: string;
  status: string;
  summary: string;
  description: string;
  location: string;
  organizer: { email: string; displayName: string };
  start: { dateTime: string; timeZone: string };
  end: { dateTime: string; timeZone: string };
  attendees: Array<{ email: string; displayName: string; responseStatus: string }>;
  conferenceData: { conferenceId: string; entryPoints: Array<{ entryPointType: string; uri: string }> };
};

type CapturedGoogleRequest = {
  url: string;
  method: string;
  authorization: string | undefined;
  data: unknown;
};

type QueryArgs = {
  where?: Record<string, unknown>;
  include?: Record<string, unknown>;
  select?: Record<string, unknown>;
};

const referenceRows: StoredReference[] = [];
const googleRequests: CapturedGoogleRequest[] = [];
const googleEvents = new Map<string, GoogleEvent>();
let afterRead: (() => void) | null = null;

function oauthKey(accessToken: string): OAuthKey {
  return {
    access_token: accessToken,
    token_type: "Bearer",
    expiry_date: Date.now() + 24 * 60 * 60 * 1000,
  };
}

function hostGoogleEvent(): GoogleEvent {
  return {
    id: HOST_EVENT_UID,
    status: "confirmed",
    summary: ORIGINAL_SUMMARY,
    description: EVENT_DESCRIPTION,
    location: "Board room",
    organizer: { email: "host@example.com", displayName: "Host" },
    start: { dateTime: "2026-12-01T15:00:00.000Z", timeZone: "UTC" },
    end: { dateTime: "2026-12-01T15:30:00.000Z", timeZone: "UTC" },
    attendees: [
      { email: "host@example.com", displayName: "Host", responseStatus: "accepted" },
      { email: GUEST_EMAIL, displayName: "Guest", responseStatus: "accepted" },
      { email: "attacker@example.com", displayName: "Attacker", responseStatus: "needsAction" },
    ],
    conferenceData: {
      conferenceId: "placeholder-conference",
      entryPoints: [{ entryPointType: "video", uri: CONFERENCE_URL }],
    },
  };
}

function matches(row: unknown, where: unknown): boolean {
  if (!where || typeof where !== "object") return true;
  const predicate = where as Record<string, unknown>;
  if (Array.isArray(predicate.AND)) {
    return predicate.AND.every((entry) => matches(row, entry));
  }
  if (Array.isArray(predicate.OR)) {
    return predicate.OR.some((entry) => matches(row, entry));
  }
  if (predicate.NOT) {
    const negated = Array.isArray(predicate.NOT) ? { AND: predicate.NOT } : predicate.NOT;
    return !matches(row, negated);
  }
  const record = (row ?? {}) as Record<string, unknown>;
  for (const [key, expected] of Object.entries(predicate)) {
    if (key === "AND" || key === "OR" || key === "NOT") continue;
    if (expected === null) {
      if (record[key] != null) return false;
      continue;
    }
    if (typeof expected === "object") {
      if (!matches(record[key], expected)) return false;
      continue;
    }
    if (record[key] !== expected) return false;
  }
  return true;
}

function applySelect(source: unknown, select: Record<string, unknown>): Record<string, unknown> {
  const record = (source ?? {}) as Record<string, unknown>;
  const projected: Record<string, unknown> = {};
  for (const [key, spec] of Object.entries(select)) {
    if (!spec) continue;
    if (spec === true) {
      projected[key] = record[key];
      continue;
    }
    if (
      typeof spec === "object" &&
      spec &&
      "select" in spec &&
      spec.select &&
      typeof spec.select === "object"
    ) {
      projected[key] = applySelect(record[key], spec.select as Record<string, unknown>);
      continue;
    }
    projected[key] = record[key];
  }
  return projected;
}

function project(row: StoredReference, args: QueryArgs): Record<string, unknown> {
  if (args.select) return applySelect(row, args.select);
  const scalar: Record<string, unknown> = {
    id: row.id,
    type: row.type,
    uid: row.uid,
    externalCalendarId: row.externalCalendarId,
    deleted: row.deleted,
    credentialId: row.credentialId,
    bookingId: row.bookingId,
    delegationCredentialId: row.delegationCredentialId,
  };
  if (!args.include) return scalar;
  for (const [key, spec] of Object.entries(args.include)) {
    if (!spec) continue;
    const value = (row as unknown as Record<string, unknown>)[key];
    if (spec === true) {
      scalar[key] = value;
      continue;
    }
    if (
      typeof spec === "object" &&
      spec &&
      "select" in spec &&
      spec.select &&
      typeof spec.select === "object"
    ) {
      scalar[key] = applySelect(value, spec.select as Record<string, unknown>);
    }
  }
  return scalar;
}

async function findBookingReference(args: QueryArgs): Promise<Record<string, unknown> | null> {
  const match = referenceRows.find((row) => matches(row, args.where));
  const projected = match ? structuredClone(project(match, args)) : null;
  const swap = afterRead;
  afterRead = null;
  swap?.();
  return projected;
}

async function captureGoogleRequest(opts: {
  url?: string;
  method?: string;
  headers?: { Authorization?: string; authorization?: string };
  data?: unknown;
}): Promise<{ data: GoogleEvent; status: number; statusText: string; headers: Record<string, string> }> {
  const url = opts.url ?? "";
  const method = (opts.method ?? "").toUpperCase();
  googleRequests.push({
    url,
    method,
    authorization: opts.headers?.Authorization ?? opts.headers?.authorization,
    data: opts.data,
  });
  if (method === "GET") {
    const data = googleEvents.get(url);
    if (!data) {
      throw Object.assign(new Error("Calendar event missing"), { code: 404 });
    }
    return { data: structuredClone(data), status: 200, statusText: "OK", headers: {} };
  }
  if (method === "PATCH") {
    const current = googleEvents.get(url);
    if (!current) {
      throw Object.assign(new Error("Calendar event missing"), { code: 404 });
    }
    const patch = (opts.data ?? {}) as Partial<GoogleEvent>;
    const updated = { ...current, ...patch, id: current.id };
    googleEvents.set(url, updated);
    return { data: structuredClone(updated), status: 200, statusText: "OK", headers: {} };
  }
  throw new Error(`Unexpected Google Calendar method ${method}`);
}

function seedHostReference(): StoredReference {
  const row: StoredReference = {
    id: 1,
    type: "google_calendar",
    uid: HOST_EVENT_UID,
    externalCalendarId: HOST_CALENDAR_ID,
    deleted: null,
    credentialId: 501,
    bookingId: 900,
    delegationCredentialId: "placeholder-delegation-id",
    credential: {
      id: 501,
      userId: HOST_USER_ID,
      key: oauthKey(HOST_ACCESS_TOKEN),
    },
    delegationCredential: { id: "placeholder-delegation-id" },
    booking: {
      id: 900,
      user: { id: HOST_USER_ID, email: "host@example.com" },
    },
  };
  referenceRows.push(row);
  googleEvents.set(HOST_EVENT_URL, hostGoogleEvent());
  return row;
}

/**
 * ApiAuthStrategy assigns request.user from the API key or access token and never
 * receives the calendar event id. This guard only reproduces that assignment so the
 * handler can see the caller the strategy would have authenticated.
 */
@Injectable()
class AuthenticatedCallerGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request & { user?: CalendarUser }>();
    const headerUserId = request.header("x-test-user-id");
    const headerEmail = request.header("x-test-user-email");
    if (!headerUserId || !headerEmail) {
      return false;
    }
    request.user = { id: Number(headerUserId), email: headerEmail };
    return true;
  }
}

@Injectable()
class ProductPermissionsGuard extends PermissionsGuard {
  constructor(reflector: Reflector) {
    super(reflector, unused(), unused(), unused(), unused(), unused());
  }
}

function unused<T>(): T {
  return undefined as T;
}

const readRoutes = [
  `/v2/calendars/google/events/${HOST_EVENT_UID}`,
  `/v2/calendars/google/event/${HOST_EVENT_UID}`,
] as const;

const patchRoutes = [
  `/v2/calendars/google/events/${HOST_EVENT_UID}`,
  `/v2/calendars/google/event/${HOST_EVENT_UID}`,
] as const;

const patchBody = {
  title: "Taken over",
  description: "Replaced by an outsider",
  start: { time: "2026-12-02T16:00:00.000Z", timeZone: "UTC" },
  end: { time: "2026-12-02T16:30:00.000Z", timeZone: "UTC" },
  attendees: [{ email: "intruder@example.com", name: "Intruder" }],
  status: "cancelled",
};

describe("calendar event read and update authorization", () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [CalUnifiedCalendarsController],
      providers: [
        UnifiedCalendarService,
        GoogleCalendarService,
        UnifiedCalendarsFreebusyService,
        BookingReferencesRepository_2024_08_13,
        {
          provide: PrismaReadService,
          useValue: {
            prisma: {
              bookingReference: {
                findFirst: findBookingReference,
              },
            },
          },
        },
        {
          provide: GCalService,
          useValue: {
            redirectUri: "https://example.invalid/gcal/oauth/save",
            getOAuthClient: async () => {
              const client = new OAuth2Client(
                "placeholder-oauth-client-id",
                "placeholder-oauth-client-secret"
              );
              client.transporter = {
                request: captureGoogleRequest,
              } as OAuth2Client["transporter"];
              return client;
            },
          },
        },
        { provide: CredentialsRepository, useValue: {} },
        { provide: CalendarsService, useValue: {} },
      ],
    })
      .overrideGuard(ApiAuthGuard)
      .useClass(AuthenticatedCallerGuard)
      .overrideGuard(PermissionsGuard)
      .useClass(ProductPermissionsGuard)
      .compile();

    app = moduleRef.createNestApplication();
    app.enableVersioning({
      type: VersioningType.CUSTOM,
      extractor: (incoming: unknown) => {
        const headerVersion = (incoming as Request).headers[CAL_API_VERSION_HEADER] as string | undefined;
        if (headerVersion && (API_VERSIONS as readonly string[]).includes(headerVersion)) {
          return headerVersion;
        }
        return VERSION_2024_04_15;
      },
      defaultVersion: VERSION_2024_04_15,
    });
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        transform: true,
      })
    );
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    referenceRows.length = 0;
    googleRequests.length = 0;
    googleEvents.clear();
    afterRead = null;
    seedHostReference();
  });

  function asUser(userId: number, email: string, method: "get" | "patch", path: string) {
    return request(app.getHttpServer())
      [method](path)
      .set(CAL_API_VERSION_HEADER, VERSION_2024_08_13)
      .set("x-test-user-id", String(userId))
      .set("x-test-user-email", email);
  }

  function expectRefused(response: { status: number; body: unknown }): void {
    expect(googleRequests).toEqual([]);
    expect(googleEvents.get(HOST_EVENT_URL)?.summary).toBe(ORIGINAL_SUMMARY);
    expect(googleEvents.get(HOST_EVENT_URL)?.attendees.map((attendee) => attendee.email)).toEqual([
      "host@example.com",
      GUEST_EMAIL,
      "attacker@example.com",
    ]);
    expect([400, 403, 404]).toContain(response.status);
    const serialized = JSON.stringify(response.body);
    expect(serialized).not.toContain("Cannot GET");
    expect(serialized).not.toContain("Cannot PATCH");
    expect(serialized).not.toContain(GUEST_EMAIL);
    expect(serialized).not.toContain(EVENT_DESCRIPTION);
    expect(serialized).not.toContain(CONFERENCE_URL);
  }

  it.each(readRoutes)("refuses a signed-in stranger reading %s", async (path) => {
    const response = await asUser(ATTACKER_USER_ID, "attacker@example.com", "get", path);
    expectRefused(response);
  });

  it.each(patchRoutes)("refuses a signed-in stranger updating %s", async (path) => {
    const response = await asUser(ATTACKER_USER_ID, "attacker@example.com", "patch", path).send(patchBody);
    expectRefused(response);
  });

  it.each(readRoutes)("returns the host event to the booking organizer at %s", async (path) => {
    const response = await asUser(HOST_USER_ID, "host@example.com", "get", path);
    expect(response.status).toBe(200);
    expect(response.body.status).toBe("success");
    expect(response.body.data.description).toBe(EVENT_DESCRIPTION);
    expect(response.body.data.attendees.map((attendee: { email: string }) => attendee.email)).toContain(
      GUEST_EMAIL
    );
    expect(response.body.data.locations.map((location: { url: string }) => location.url)).toContain(
      CONFERENCE_URL
    );
    expect(googleRequests).toEqual([
      expect.objectContaining({
        url: HOST_EVENT_URL,
        method: "GET",
        authorization: `Bearer ${HOST_ACCESS_TOKEN}`,
      }),
    ]);
  });

  it.each(patchRoutes)("updates the host event for the booking organizer at %s", async (path) => {
    const response = await asUser(HOST_USER_ID, "host@example.com", "patch", path).send(patchBody);
    expect(response.status).toBe(200);
    expect(response.body.data.title).toBe("Taken over");
    expect(googleRequests).toHaveLength(1);
    expect(googleRequests[0]).toEqual(
      expect.objectContaining({
        url: HOST_EVENT_URL,
        method: "PATCH",
        authorization: `Bearer ${HOST_ACCESS_TOKEN}`,
      })
    );
    expect(googleRequests[0]?.data).toEqual(
      expect.objectContaining({
        summary: "Taken over",
        description: "Replaced by an outsider",
        start: { dateTime: "2026-12-02T16:00:00.000Z", timeZone: "UTC" },
        attendees: [expect.objectContaining({ email: "intruder@example.com" })],
        status: "cancelled",
      })
    );
    expect(googleEvents.get(HOST_EVENT_URL)?.summary).toBe("Taken over");
  });

  it("does not read a booking reference that was deleted", async () => {
    const hostReference = referenceRows[0];
    if (!hostReference) throw new Error("missing host reference");
    hostReference.deleted = true;
    const response = await asUser(HOST_USER_ID, "host@example.com", "get", readRoutes[0]);
    expect(response.status).toBe(404);
    expect(googleRequests).toEqual([]);
  });

  it.each([
    ["get", readRoutes[0]],
    ["patch", patchRoutes[0]],
  ] as const)("acts on the authorized booking reference when %s looks the event up again", async (method, path) => {
    afterRead = () => {
      const row = referenceRows[0];
      if (!row?.credential) return;
      row.credential = {
        ...row.credential,
        key: oauthKey(OTHER_ACCESS_TOKEN),
        userId: OTHER_USER_ID,
      };
      row.externalCalendarId = OTHER_CALENDAR_ID;
      row.booking = { id: 901, user: { id: OTHER_USER_ID, email: "other@example.com" } };
    };

    let response: { status: number };
    if (method === "get") {
      response = await asUser(HOST_USER_ID, "host@example.com", "get", path);
    } else {
      response = await asUser(HOST_USER_ID, "host@example.com", "patch", path).send({
        title: "Organizer edit",
      });
    }

    expect(response.status).toBe(200);
    expect(googleRequests.length).toBeGreaterThan(0);
    for (const call of googleRequests) {
      expect(call.authorization).toBe(`Bearer ${HOST_ACCESS_TOKEN}`);
      expect(call.url).toBe(HOST_EVENT_URL);
      expect(call.authorization).not.toContain(OTHER_ACCESS_TOKEN);
      expect(call.url).not.toContain(OTHER_CALENDAR_ID);
    }
  });
});

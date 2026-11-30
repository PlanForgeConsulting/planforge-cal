import { buildLegacyCtx } from "@lib/buildLegacyCtx";
import { getServerSideProps } from "@lib/video/[uid]/getServerSideProps";
import { withAppDirSsr } from "app/WithAppDirSsr";
import { cookies, headers } from "next/headers";
import type { NextRequest } from "next/server";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { POST } from "../route";

/**
 * Daily's create-meeting-token API (POST /meeting-tokens) returns a token that is valid for
 * `properties.room_name`. With the default `knocking: false`, a token joins a knocking-enabled
 * room directly. A public room URL is itself enough to join. This stand-in follows that contract
 * for the requests the real Daily fetcher makes to https://api.daily.co/v1.
 */
type IssuedToken = {
  url: string;
  token: string;
  properties: Record<string, unknown>;
};

type TokenRecord = {
  room_name: string;
  exp: number;
  enable_recording_ui: boolean;
  user_id: number | null;
  is_owner: boolean;
};

const DAILY_API = "https://api.daily.co/v1";
const HOST_ID = 7;
const ATTENDEE_USER_ID = 50;
const STRANGER_USER_ID = 99;
const HOST_EMAIL = "host@example.com";
const ATTENDEE_EMAIL = "attendee@example.com";
const STRANGER_EMAIL = "stranger@example.com";
const BOOKING_UID = "booking-alpha";
const ROOM_ALPHA = "room-alpha";
const ROOM_BETA = "room-beta";
const URL_ALPHA = "https://example.daily.co/room-alpha";
const URL_BETA = "https://example.daily.co/room-beta";
const OWNER_ALPHA = "stored-owner-token-room-alpha";
const OWNER_BETA = "stored-owner-token-room-beta";
const OWNER_UNKNOWN = "stored-owner-token-unknown";
const TOKEN_EXP = 2_000_000_000;
const CSRF_PLACEHOLDER = "c".repeat(64);

const h = vi.hoisted(() => ({
  issuedPosts: [] as IssuedToken[],
  tokenDirectory: new Map<string, TokenRecord>(),
  state: {
    bookingReads: 0,
    csrfCookie: "c".repeat(64) as string | undefined,
    session: null as null | { user: { id: number; email: string; name: string } },
  },
  findBooking: vi.fn(),
  findEventType: vi.fn(),
  bookingReferenceUpdate: vi.fn(async () => ({})),
  videoCallGuestUpsert: vi.fn(
    async (args: { create: { email: string; name: string; bookingUid: string } }) => ({
      id: 42,
      email: args.create.email,
      name: args.create.name,
      bookingUid: args.create.bookingUid,
    })
  ),
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      name === "calcom.csrf_token" && h.state.csrfCookie ? { value: h.state.csrfCookie } : undefined,
    getAll: () => [],
    delete: () => {
      h.state.csrfCookie = undefined;
    },
  }),
  headers: async () => new Headers(),
}));

vi.mock("@calcom/features/auth/lib/getServerSession", () => ({
  getServerSession: async () => h.state.session,
}));

vi.mock("@calcom/prisma", () => {
  const client = {
    app: {
      findUnique: async () => ({
        keys: { api_key: "daily-api-key-placeholder", scale_plan: "false" },
      }),
    },
    booking: { findUnique: (...args: unknown[]) => h.findBooking(...args) },
    membership: { findFirst: async () => null },
    profile: { findMany: async () => [] },
    eventType: { findUnique: (...args: unknown[]) => h.findEventType(...args) },
    bookingReference: { update: (...args: unknown[]) => h.bookingReferenceUpdate(...args) },
    videoCallGuest: { upsert: (...args: unknown[]) => h.videoCallGuestUpsert(...args) },
  };
  return { default: client, prisma: client };
});

type VideoReference = {
  id: number;
  uid: string;
  type: string;
  meetingUrl: string;
  meetingPassword: string;
};

type StoredBooking = ReturnType<typeof makeBooking>;

let storedBooking: StoredBooking;

function videoReference(room: string, url: string, ownerToken: string, id: number): VideoReference {
  return {
    id,
    uid: room,
    type: "daily_video",
    meetingUrl: url,
    meetingPassword: ownerToken,
  };
}

function makeBooking(requireEmailForGuests: boolean, ownerToken = OWNER_ALPHA) {
  return {
    id: 1,
    uid: BOOKING_UID,
    title: "Planning review",
    description: null as string | null,
    startTime: new Date(Date.now() + 30 * 60 * 1000),
    endTime: new Date(Date.now() + 90 * 60 * 1000),
    userPrimaryEmail: HOST_EMAIL,
    customInputs: [],
    attendees: [{ id: 1, email: ATTENDEE_EMAIL, name: "Attendee" }],
    metadata: {},
    createdAt: new Date(),
    isRecorded: false,
    eventType: {
      id: 5,
      hideOrganizerEmail: false,
      hosts: [] as { userId: number; user: { email: string } }[],
      users: [] as { id: number; email: string }[],
      calVideoSettings: {
        disableRecordingForGuests: false,
        disableRecordingForOrganizer: false,
        enableAutomaticTranscription: false,
        enableAutomaticRecordingForOrganizer: false,
        disableTranscriptionForGuests: false,
        disableTranscriptionForOrganizer: false,
        redirectUrlOnExit: null,
        requireEmailForGuests,
      },
    },
    user: {
      id: HOST_ID,
      timeZone: "UTC",
      name: "Host",
      email: HOST_EMAIL,
      username: "host",
    },
    references: [videoReference(ROOM_ALPHA, URL_ALPHA, ownerToken, 11)],
  };
}

function registerToken(token: string, room: string, isOwner: boolean) {
  h.tokenDirectory.set(token, {
    room_name: room,
    exp: TOKEN_EXP,
    enable_recording_ui: false,
    user_id: null,
    is_owner: isOwner,
  });
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

async function readBody(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  if (typeof input !== "string" && !(input instanceof URL)) {
    return input.clone().text();
  }
  return typeof init?.body === "string" ? init.body : "";
}

/**
 * Second lookup returns a different Daily room for the same booking uid. A check against the
 * first row must not mint a token for the second row.
 */
function installBookingLookup() {
  h.findBooking.mockImplementation(async (args: { where?: { uid?: string } }) => {
    if (args.where?.uid !== BOOKING_UID) return null;
    h.state.bookingReads += 1;
    const booking = structuredClone(storedBooking);
    if (h.state.bookingReads > 1) {
      booking.references = [videoReference(ROOM_BETA, URL_BETA, OWNER_BETA, 22)];
    }
    return booking;
  });
}

async function dailyStandIn(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<string | { body: string; init: { status: number; statusText: string } }> {
  const url = requestUrl(input);
  const method = (typeof input === "string" || input instanceof URL ? init?.method : input.method) ?? "GET";
  if (!url.startsWith(`${DAILY_API}/`)) {
    return { body: JSON.stringify({ error: "unexpected-host" }), init: { status: 500, statusText: "Error" } };
  }

  if (method === "GET" && url.startsWith(`${DAILY_API}/meeting-tokens/`)) {
    const token = decodeURIComponent(url.slice(`${DAILY_API}/meeting-tokens/`.length));
    const record = h.tokenDirectory.get(token);
    if (!record) {
      return { body: JSON.stringify({ error: "not-found" }), init: { status: 404, statusText: "Not Found" } };
    }
    return JSON.stringify(record);
  }

  if (method === "POST" && url === `${DAILY_API}/meeting-tokens`) {
    const body = JSON.parse(await readBody(input, init)) as { properties: Record<string, unknown> };
    const roomName = String(body.properties.room_name);
    const token = `issued-daily-token-${roomName}-${h.issuedPosts.length + 1}`;
    h.issuedPosts.push({ url, token, properties: body.properties });
    // Daily stores the posted properties and returns them from GET /meeting-tokens/:token.
    h.tokenDirectory.set(token, {
      room_name: roomName,
      exp: typeof body.properties.exp === "number" ? body.properties.exp : TOKEN_EXP,
      enable_recording_ui: body.properties.enable_recording_ui === true,
      user_id: typeof body.properties.user_id === "number" ? body.properties.user_id : null,
      is_owner: body.properties.is_owner === true,
    });
    return JSON.stringify({ token });
  }

  return {
    body: JSON.stringify({ error: "unexpected-request" }),
    init: { status: 500, statusText: "Error" },
  };
}

function useBooking(requireEmailForGuests: boolean, ownerToken = OWNER_ALPHA) {
  storedBooking = makeBooking(requireEmailForGuests, ownerToken);
  h.state.bookingReads = 0;
  h.state.session = null;
  h.state.csrfCookie = CSRF_PLACEHOLDER;
  h.issuedPosts.length = 0;
  h.tokenDirectory.clear();
  registerToken(OWNER_ALPHA, ROOM_ALPHA, true);
  registerToken(OWNER_BETA, ROOM_BETA, true);
  h.bookingReferenceUpdate.mockClear();
  h.videoCallGuestUpsert.mockClear();
  fetchMock.resetMocks();
  fetchMock.mockResponse(dailyStandIn);
}

function signInAs(user: { id: number; email: string; name: string }) {
  h.state.session = { user };
}

const loadVideoPageData = withAppDirSsr(getServerSideProps);

async function loadVideoPage(searchParams: Record<string, string | string[] | undefined> = {}) {
  // Same loader the video page uses: buildLegacyCtx then withAppDirSsr(getServerSideProps).
  // page.tsx passes that object through to the client view without removing join material.
  const context = buildLegacyCtx(await headers(), await cookies(), { uid: BOOKING_UID }, searchParams);
  return loadVideoPageData(context);
}

function serializedJoinMaterial(payload: unknown): string[] {
  const serialized = JSON.stringify(payload);
  const needles = [
    URL_ALPHA,
    URL_BETA,
    OWNER_ALPHA,
    OWNER_BETA,
    OWNER_UNKNOWN,
    ...h.issuedPosts.map((post) => post.token),
  ];
  return needles.filter((value) => serialized.includes(value));
}

function expectNoDailyJoinMaterial(payload: unknown) {
  // The product creates public Daily rooms, so the room URL joins the call. A meeting token for that room does too.
  expect(h.issuedPosts).toEqual([]);
  expect(h.bookingReferenceUpdate).not.toHaveBeenCalled();
  expect(serializedJoinMaterial(payload)).toEqual([]);
}

function expectTokenForFirstReadRoom(payload: { meetingPassword?: string; meetingUrl?: string }) {
  const otherRooms = h.issuedPosts.filter((post) => post.properties.room_name !== ROOM_ALPHA);
  expect(otherRooms).toEqual([]);
  expect(h.issuedPosts.length).toBeGreaterThan(0);
  const issuedForAlpha = h.issuedPosts.filter((post) => post.properties.room_name === ROOM_ALPHA);
  expect(issuedForAlpha.map((post) => post.token)).toContain(payload.meetingPassword);
  expect(payload.meetingUrl).toBe(URL_ALPHA);
  for (const post of issuedForAlpha) {
    expect(post.properties.knocking).not.toBe(true);
    expect(post.url).toBe(`${DAILY_API}/meeting-tokens`);
  }
  const serialized = JSON.stringify(payload);
  expect(serialized).not.toContain(URL_BETA);
  expect(serialized).not.toContain(OWNER_BETA);
}

beforeEach(() => {
  installBookingLookup();
  h.findEventType.mockImplementation(
    async (args: { where?: { id?: number; OR?: { userId?: number }[] } }) => {
      const userId = args.where?.OR?.[0]?.userId;
      if (args.where?.id === 5 && userId === HOST_ID) return { id: 5 };
      return null;
    }
  );
});

describe.sequential("video meeting join material", () => {
  test("does not mint or return a Daily token when guest email is required and the visitor is anonymous", async () => {
    useBooking(true);
    const props = await loadVideoPage();

    expect(props.requireEmailForGuests).toBe(true);
    expectNoDailyJoinMaterial(props);
  });

  test("does not treat an attendee email in the query string as authorization", async () => {
    useBooking(true);
    const props = await loadVideoPage({ name: "Attendee", email: ATTENDEE_EMAIL });

    expect(props.requireEmailForGuests).toBe(true);
    expectNoDailyJoinMaterial(props);
  });

  test("does not mint or return a Daily token to a signed-in user who is not the host or an attendee", async () => {
    useBooking(true);
    signInAs({ id: STRANGER_USER_ID, email: STRANGER_EMAIL, name: "Stranger" });
    const props = await loadVideoPage();

    expect(props.requireEmailForGuests).toBe(true);
    expectNoDailyJoinMaterial(props);
  });

  test("does not refresh the stored owner token before refusing an anonymous visitor", async () => {
    useBooking(true, OWNER_UNKNOWN);
    const props = await loadVideoPage();

    expectNoDailyJoinMaterial(props);
  });

  test("returns a guest token for the booking room when guest email is not required", async () => {
    useBooking(false);
    const props = await loadVideoPage();

    expect(props.requireEmailForGuests).toBe(false);
    expectTokenForFirstReadRoom(props);
  });

  test("returns a token for the host's room when the signed-in user is the host", async () => {
    useBooking(true);
    signInAs({ id: HOST_ID, email: HOST_EMAIL, name: "Host" });
    const props = await loadVideoPage();

    expectTokenForFirstReadRoom(props);
    expect(h.issuedPosts.some((post) => post.properties.is_owner === true)).toBe(true);
  });

  test("returns a token for the attendee's room when the session email is that attendee", async () => {
    useBooking(true);
    signInAs({ id: ATTENDEE_USER_ID, email: ATTENDEE_EMAIL, name: "Attendee" });
    const props = await loadVideoPage();

    expectTokenForFirstReadRoom(props);
    expect(h.issuedPosts.every((post) => post.properties.is_owner !== true)).toBe(true);
  });

  test("guest session refuses an email that is not an attendee and does not mint a token", async () => {
    useBooking(true);
    const response = await postGuestSession(STRANGER_EMAIL);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "invalid_guest_email" });
    expect(h.videoCallGuestUpsert).not.toHaveBeenCalled();
    expect(h.issuedPosts).toEqual([]);
    expect(h.bookingReferenceUpdate).not.toHaveBeenCalled();
  });

  test("guest session refuses the host email and does not mint a token", async () => {
    useBooking(true);
    const response = await postGuestSession(HOST_EMAIL);

    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "hosts_must_use_login" });
    expect(h.videoCallGuestUpsert).not.toHaveBeenCalled();
    expect(h.issuedPosts).toEqual([]);
  });

  test("guest session does not mint a token when the csrf cookie does not match", async () => {
    useBooking(true);
    h.state.csrfCookie = "d".repeat(64);
    const response = await postGuestSession(ATTENDEE_EMAIL);

    expect(response.status).toBe(403);
    expect(h.videoCallGuestUpsert).not.toHaveBeenCalled();
    expect(h.issuedPosts).toEqual([]);
    expect(h.bookingReferenceUpdate).not.toHaveBeenCalled();
  });

  test("guest session mints a token only for the booking whose attendee list matched", async () => {
    useBooking(true);
    const response = await postGuestSession(ATTENDEE_EMAIL);
    const body = (await response.json()) as { meetingPassword?: string; meetingUrl?: string };

    expect(response.status).toBe(200);
    expectTokenForFirstReadRoom(body);
    expect(h.videoCallGuestUpsert).toHaveBeenCalledTimes(1);
  });
});

function postGuestSession(email: string) {
  const request = new Request("http://localhost/api/video/guest-session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      bookingUid: BOOKING_UID,
      email,
      name: "Guest",
      csrfToken: CSRF_PLACEHOLDER,
    }),
  });
  return POST(request as NextRequest, { params: Promise.resolve({}) });
}

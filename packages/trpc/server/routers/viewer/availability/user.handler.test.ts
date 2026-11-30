import { BookingStatus } from "@calcom/prisma/enums";
import { createContextInner } from "@calcom/trpc/server/createContext";
import { appRouter } from "@calcom/trpc/server/routers/_app";
import { createCallerFactory } from "@calcom/trpc/server/trpc";
import { TRPCError } from "@trpc/server";
import type { Session } from "next-auth";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * In-memory stand-in for the Prisma client the availability lookup actually queries.
 * It applies the same `where` / `select` objects the handlers build, including the
 * locked-user filter from packages/prisma/extensions/exclude-locked-users.ts, which
 * the real client adds before the query runs. Rows are returned only when that
 * filter matches, and only the fields the select asks for.
 */
const memory = vi.hoisted(() => {
  type Row = Record<string, unknown>;

  const state: {
    users: Row[];
    bookings: Row[];
    rebindUsernameAfterFirstLookup: boolean;
    usernameLookups: number;
  } = {
    users: [],
    bookings: [],
    rebindUsernameAfterFirstLookup: false,
    usernameLookups: 0,
  };

  const OPERATOR_KEYS = new Set([
    "in",
    "equals",
    "not",
    "lt",
    "lte",
    "gt",
    "gte",
    "contains",
    "some",
    "every",
    "none",
  ]);

  function asTime(value: unknown): number | null {
    if (value instanceof Date) return value.getTime();
    if (typeof value === "string" || typeof value === "number") {
      const time = new Date(value).getTime();
      return Number.isNaN(time) ? null : time;
    }
    return null;
  }

  function isOperatorObject(value: object): boolean {
    const keys = Object.keys(value);
    return keys.length > 0 && keys.every((key) => OPERATOR_KEYS.has(key));
  }

  function matches(value: unknown, condition: unknown): boolean {
    if (condition === undefined) return true;
    if (condition === null || typeof condition !== "object" || condition instanceof Date) {
      const leftTime = asTime(value);
      const rightTime = asTime(condition);
      if (leftTime !== null && rightTime !== null) return leftTime === rightTime;
      return value === condition;
    }

    if (Array.isArray(condition)) return false;

    if (!isOperatorObject(condition)) {
      return matchesWhere(value as Row, condition as Row);
    }

    const operator = condition as Record<string, unknown>;
    if ("equals" in operator && !matches(value, operator.equals)) return false;
    if ("not" in operator && matches(value, operator.not)) return false;
    if ("in" in operator) {
      const accepted = operator.in as unknown[];
      const found = accepted.some((candidate) => matches(value, candidate));
      if (!found) return false;
    }
    if ("contains" in operator) {
      if (typeof value !== "string" || typeof operator.contains !== "string") return false;
      if (!value.includes(operator.contains)) return false;
    }
    const valueTime = asTime(value);
    if ("lte" in operator) {
      const limit = asTime(operator.lte);
      if (valueTime === null || limit === null || valueTime > limit) return false;
    }
    if ("gte" in operator) {
      const limit = asTime(operator.gte);
      if (valueTime === null || limit === null || valueTime < limit) return false;
    }
    if ("lt" in operator) {
      const limit = asTime(operator.lt);
      if (valueTime === null || limit === null || valueTime >= limit) return false;
    }
    if ("gt" in operator) {
      const limit = asTime(operator.gt);
      if (valueTime === null || limit === null || valueTime <= limit) return false;
    }
    if ("some" in operator) {
      if (!Array.isArray(value)) return false;
      if (!value.some((item) => matches(item, operator.some))) return false;
    }
    if ("every" in operator) {
      if (!Array.isArray(value)) return false;
      if (!value.every((item) => matches(item, operator.every))) return false;
    }
    if ("none" in operator) {
      if (!Array.isArray(value)) return false;
      if (value.some((item) => matches(item, operator.none))) return false;
    }
    return true;
  }

  function matchesWhere(row: Row | null, where: Row | undefined): boolean {
    if (!row) return false;
    if (!where) return true;
    if (Array.isArray(where.AND) && !where.AND.every((part) => matchesWhere(row, part as Row))) return false;
    if (Array.isArray(where.OR) && !where.OR.some((part) => matchesWhere(row, part as Row))) return false;
    if (where.NOT && matchesWhere(row, where.NOT as Row)) return false;

    for (const [key, condition] of Object.entries(where)) {
      if (key === "AND" || key === "OR" || key === "NOT") continue;
      if (!matches(row[key], condition)) return false;
    }
    return true;
  }

  function applySelect(row: Row, select: Record<string, unknown> | undefined): Row {
    if (!select) return structuredClone(row);
    const selected: Row = {};
    for (const [key, spec] of Object.entries(select)) {
      if (!spec) continue;
      const value = row[key];
      if (spec === true) {
        selected[key] = value === undefined ? null : structuredClone(value);
        continue;
      }
      if (typeof spec === "object" && spec && "select" in spec) {
        const nestedSelect = (spec as { select: Record<string, unknown> }).select;
        if (Array.isArray(value)) {
          selected[key] = value.map((item) => applySelect(item as Row, nestedSelect));
        } else if (value && typeof value === "object") {
          selected[key] = applySelect(value as Row, nestedSelect);
        } else {
          selected[key] = null;
        }
      }
    }
    return selected;
  }

  // Mirrors excludeLockedUsersExtension: user reads exclude locked rows unless the
  // caller already named `locked` in the where clause.
  function whereForUser(where: Row | undefined): Row {
    const next = { ...(where ?? {}) };
    if (!JSON.stringify(where ?? {}).includes('"locked":')) {
      next.locked = false;
    }
    return next;
  }

  function rebindUsername(found: Row) {
    const other = state.users.find((user) => user.rebindTarget === true && user.id !== found.id);
    if (!other) return;
    const foundName = found.username;
    found.username = other.username;
    other.username = foundName;
  }

  function readUsers(where: Row | undefined, select: Record<string, unknown> | undefined): Row[] {
    const effectiveWhere = whereForUser(where);
    const matched = state.users.filter((user) => matchesWhere(user, effectiveWhere));
    if (typeof effectiveWhere.username === "string") {
      state.usernameLookups += 1;
      if (state.rebindUsernameAfterFirstLookup && state.usernameLookups === 1 && matched[0]) {
        rebindUsername(matched[0]);
      }
    }
    return matched.map((user) => applySelect(user, select));
  }

  function readBookings(where: Row | undefined, select: Record<string, unknown> | undefined): Row[] {
    return state.bookings
      .filter((booking) => matchesWhere(booking, where))
      .map((booking) => applySelect(booking, select));
  }

  function createPrisma() {
    return {
      user: {
        findFirst: async ({ where, select }: { where?: Row; select?: Record<string, unknown> }) =>
          readUsers(where, select)[0] ?? null,
        findUnique: async ({ where, select }: { where?: Row; select?: Record<string, unknown> }) =>
          readUsers(where, select)[0] ?? null,
        findMany: async ({ where, select }: { where?: Row; select?: Record<string, unknown> }) =>
          readUsers(where, select),
      },
      booking: {
        findMany: async ({ where, select }: { where?: Row; select?: Record<string, unknown> }) =>
          readBookings(where, select),
      },
      outOfOfficeEntry: {
        findMany: async () => [],
      },
      userHolidaySettings: {
        findUnique: async () => null,
      },
    };
  }

  return { state, createPrisma };
});

vi.mock("@calcom/prisma", async () => {
  const selects = await import("@calcom/prisma/selects");
  const client = memory.createPrisma();
  return {
    ...selects,
    prisma: client,
    default: client,
    readonlyPrisma: client,
  };
});

const ATTACKER_ID = 11;
const VICTIM_ID = 22;
const REBOUND_ID = 33;
const OTHER_HOST_ID = 44;
const EVENT_TYPE_ID = 77;
const ORGANIZER_BOOKING_ID = 501;
const ATTENDEE_BOOKING_ID = 502;
const REBOUND_BOOKING_ID = 503;
const ORGANIZER_TITLE = "Meeting between Host Victim and Guest Casey";
const ATTENDEE_TITLE = "Meeting between Other Host and Victim";
const REBOUND_TITLE = "Rebound secret meeting with Dana";
const DATE_FROM = "2026-11-30T00:00:00.000Z";
const DATE_TO = "2026-12-06T23:59:59.000Z";
const BOOKING_START = new Date("2026-12-01T15:00:00.000Z");
const BOOKING_END = new Date("2026-12-01T15:30:00.000Z");

const createCaller = createCallerFactory(appRouter);

function scheduleFor(userId: number) {
  const window = {
    days: [0, 1, 2, 3, 4, 5, 6],
    startTime: new Date("1970-01-01T00:00:00.000Z"),
    endTime: new Date("1970-01-01T23:59:00.000Z"),
    date: null,
    userId,
    eventTypeId: null,
    scheduleId: userId,
    id: userId,
  };
  return {
    availability: [window],
    schedules: [
      {
        id: userId,
        timeZone: "UTC",
        availability: [
          {
            days: window.days,
            startTime: window.startTime,
            endTime: window.endTime,
            date: null,
          },
        ],
      },
    ],
    defaultScheduleId: userId,
  };
}

function userRow(input: { id: number; username: string; email: string; rebindTarget?: boolean }) {
  return {
    id: input.id,
    uuid: `uuid-${input.id}`,
    username: input.username,
    name: input.username,
    email: input.email,
    emailVerified: new Date("2026-01-01T00:00:00.000Z"),
    bio: null,
    avatarUrl: null,
    timeZone: "UTC",
    weekStart: "Sunday",
    bufferTime: 0,
    theme: null,
    appTheme: null,
    createdDate: new Date("2026-01-01T00:00:00.000Z"),
    hideBranding: false,
    twoFactorEnabled: false,
    identityProvider: "CAL",
    identityProviderId: null,
    brandColor: null,
    darkBrandColor: null,
    movedToProfileId: null,
    completedOnboarding: true,
    destinationCalendar: null,
    locale: "en",
    timeFormat: 12,
    trialEndsAt: null,
    metadata: null,
    role: "USER",
    allowDynamicBooking: true,
    allowSEOIndexing: true,
    receiveMonthlyDigestEmail: false,
    requiresBookerEmailVerification: false,
    locked: false,
    isPlatformManaged: false,
    selectedCalendars: [],
    credentials: [],
    travelSchedules: [],
    profiles: [],
    rebindTarget: input.rebindTarget === true,
    ...scheduleFor(input.id),
  };
}

function bookingRow(input: { id: number; userId: number; title: string; attendeeEmails: string[] }) {
  return {
    id: input.id,
    uid: `uid-${input.id}`,
    userId: input.userId,
    startTime: BOOKING_START,
    endTime: BOOKING_END,
    title: input.title,
    status: BookingStatus.ACCEPTED,
    attendees: input.attendeeEmails.map((email) => ({ email, name: email })),
    eventType: {
      id: EVENT_TYPE_ID,
      onlyShowFirstAvailableSlot: false,
      afterEventBuffer: 0,
      beforeEventBuffer: 0,
      seatsPerTimeSlot: null,
      requiresConfirmationWillBlockSlot: false,
      requiresConfirmation: false,
      allowReschedulingPastBookings: false,
      hideOrganizerEmail: false,
    },
  };
}

function attackerSession(): Session {
  return {
    hasValidLicense: true,
    upId: `usr-${ATTACKER_ID}`,
    expires: "2099-01-01T00:00:00.000Z",
    user: {
      id: ATTACKER_ID,
      uuid: `uuid-${ATTACKER_ID}`,
      email: "attacker@example.com",
      name: "Attacker",
    },
  };
}

async function availabilityCaller(session: Session | null) {
  return createCaller(
    await createContextInner({
      locale: "en",
      session,
    })
  );
}

function resetStore() {
  memory.state.users = [
    userRow({ id: ATTACKER_ID, username: "attacker-public", email: "attacker@example.com" }),
    userRow({ id: VICTIM_ID, username: "victim-public", email: "victim@example.com" }),
    userRow({
      id: REBOUND_ID,
      username: "rebound-public",
      email: "rebound@example.com",
      rebindTarget: true,
    }),
  ];
  memory.state.bookings = [
    bookingRow({
      id: ORGANIZER_BOOKING_ID,
      userId: VICTIM_ID,
      title: ORGANIZER_TITLE,
      attendeeEmails: ["casey@example.com"],
    }),
    bookingRow({
      id: ATTENDEE_BOOKING_ID,
      userId: OTHER_HOST_ID,
      title: ATTENDEE_TITLE,
      attendeeEmails: ["victim@example.com"],
    }),
    bookingRow({
      id: REBOUND_BOOKING_ID,
      userId: REBOUND_ID,
      title: REBOUND_TITLE,
      attendeeEmails: ["dana@example.com"],
    }),
  ];
  memory.state.rebindUsernameAfterFirstLookup = false;
  memory.state.usernameLookups = 0;
}

const DENIAL_CODES = new Set(["FORBIDDEN", "UNAUTHORIZED", "NOT_FOUND"]);

async function expectNoForeignBookingDetails(withSource: boolean) {
  const caller = await availabilityCaller(attackerSession());
  try {
    const result = await caller.viewer.availability.user({
      username: "victim-public",
      dateFrom: DATE_FROM,
      dateTo: DATE_TO,
      withSource,
    });
    const body = JSON.stringify(result);
    expect(body).not.toContain(ORGANIZER_TITLE);
    expect(body).not.toContain(ATTENDEE_TITLE);
    expect(body).not.toContain(REBOUND_TITLE);
    expect(body).not.toContain(`booking-${ORGANIZER_BOOKING_ID}`);
    expect(body).not.toContain(`booking-${ATTENDEE_BOOKING_ID}`);
    expect(body).not.toContain(`booking-${REBOUND_BOOKING_ID}`);
  } catch (error) {
    if (error instanceof TRPCError && DENIAL_CODES.has(error.code)) return;
    throw error;
  }
}

describe("viewer.availability.user booking detail disclosure", () => {
  afterEach(() => {
    memory.state.rebindUsernameAfterFirstLookup = false;
    memory.state.usernameLookups = 0;
  });

  it("does not return another user's booking titles to a signed-in caller", async () => {
    resetStore();
    await expectNoForeignBookingDetails(false);
  });

  it("does not return booking ids in busy sources when withSource is set", async () => {
    resetStore();
    await expectNoForeignBookingDetails(true);
  });

  it("does not return booking details when the username row changes between the authorization read and the read that loads bookings", async () => {
    resetStore();
    memory.state.rebindUsernameAfterFirstLookup = true;
    await expectNoForeignBookingDetails(true);
  });

  it("rejects a caller with no session before returning availability", async () => {
    resetStore();
    const caller = await availabilityCaller(null);
    await expect(
      caller.viewer.availability.user({
        username: "victim-public",
        dateFrom: DATE_FROM,
        dateTo: DATE_TO,
        withSource: true,
      })
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  });
});

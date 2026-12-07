/**
 * Private-link limits are an authorization decision: an expired link, a link
 * that has reached its use limit, or a link for a different event type must
 * not create a booking, send attendee mail, or create a calendar event.
 *
 * The use must be reserved before the booking is stored. A later lookup of
 * the same link, or a second request that passes the check before the first
 * request reserves the use, must not produce a second booking.
 */
import prismaMock from "@calcom/testing/lib/__mocks__/prisma";
import {
  BookingLocations,
  createBookingScenario,
  getBooker,
  getDate,
  getGoogleCalendarCredential,
  getOrganizer,
  getScenarioData,
  mockCalendarToHaveNoBusySlots,
  TestData,
} from "@calcom/testing/lib/bookingScenario/bookingScenario";
import process from "node:process";
import { getRecurringBookingService } from "@calcom/features/bookings/di/RecurringBookingService.container";
import { ErrorCode } from "@calcom/lib/errorCodes";
import { getTestEmails, resetTestEmails } from "@calcom/lib/testEmails";
import { BookingStatus } from "@calcom/prisma/enums";
import { getMockRequestDataForBooking } from "@calcom/testing/lib/bookingScenario/getMockRequestDataForBooking";
import { setupAndTeardown } from "@calcom/testing/lib/bookingScenario/setupAndTeardown";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { getNewBookingHandler } from "./getNewBookingHandler";

const timeout = process.env.CI ? 20000 : 30000;

const ORGANIZER_ID = 101;
const EVENT_TYPE_ID = 1;
const OTHER_EVENT_TYPE_ID = 2;

type HashedLinkSeed = {
  id: number;
  link: string;
  eventTypeId: number;
  maxUsageCount: number | null;
  usageCount: number;
  expiresAt: Date | null;
};

function slot(dateIncrement: number) {
  const { dateString } = getDate({ dateIncrement });
  return {
    start: `${dateString}T04:00:00.000Z`,
    end: `${dateString}T04:30:00.000Z`,
  };
}

function organizer() {
  return getOrganizer({
    name: "Organizer",
    email: "organizer@example.com",
    id: ORGANIZER_ID,
    schedules: [TestData.schedules.IstWorkHours],
    credentials: [getGoogleCalendarCredential()],
    selectedCalendars: [TestData.selectedCalendars.google],
  });
}

function booker(email = "booker@example.com") {
  return getBooker({
    email,
    name: "Booker",
  });
}

async function seedEventTypes() {
  await createBookingScenario(
    getScenarioData({
      eventTypes: [
        {
          id: EVENT_TYPE_ID,
          slotInterval: 45,
          length: 30,
          users: [{ id: ORGANIZER_ID }],
        },
        {
          id: OTHER_EVENT_TYPE_ID,
          slug: "other-event",
          slotInterval: 45,
          length: 30,
          users: [{ id: ORGANIZER_ID }],
        },
      ],
      users: [organizer()],
    })
  );
}

async function seedLink(link: HashedLinkSeed) {
  await prismaMock.hashedLink.create({ data: link });
}

function bookingRequest({
  eventTypeId,
  link,
  hasHashedBookingLink,
  dateIncrement,
  rescheduleUid,
  email,
}: {
  eventTypeId: number;
  link: string | null;
  hasHashedBookingLink: boolean;
  dateIncrement: number;
  rescheduleUid?: string;
  email?: string;
}) {
  const person = booker(email);
  const time = slot(dateIncrement);
  return getMockRequestDataForBooking({
    data: {
      eventTypeId,
      start: time.start,
      end: time.end,
      responses: {
        email: person.email,
        name: person.name,
        location: { optionValue: "", value: BookingLocations.CalVideo },
      },
      ...(link === null ? {} : { hashedLink: link }),
      hasHashedBookingLink,
      rescheduleUid,
    },
  });
}

async function submitBooking(args: Parameters<typeof bookingRequest>[0]) {
  const handleNewBooking = getNewBookingHandler();
  return handleNewBooking({
    bookingData: bookingRequest(args),
  });
}

async function expectNoBookingSideEffects(eventTypeId: number) {
  const bookings = await prismaMock.booking.findMany({
    where: { eventTypeId },
    select: { id: true, status: true },
  });
  expect(bookings).toEqual([]);
  expect(getTestEmails() ?? []).toEqual([]);
}

async function expectPrivateLinkRejected(result: Promise<unknown>, eventTypeId: number) {
  await expect(result).rejects.toThrow(ErrorCode.PrivateLinkExpired);
  await expectNoBookingSideEffects(eventTypeId);
}

async function usageOf(link: string) {
  const hashedLink = await prismaMock.hashedLink.findUnique({ where: { link } });
  return hashedLink?.usageCount;
}

describe("Private link authorization on booking creation", () => {
  setupAndTeardown();

  beforeEach(() => {
    resetTestEmails();
    vi.clearAllMocks();
  });

  test(
    "rejects a booking when the private link is past its expiration and stores nothing",
    async () => {
      await seedEventTypes();
      const calendar = await mockCalendarToHaveNoBusySlots("googlecalendar");
      const link = "private-link-expired-time";
      await seedLink({
        id: 1,
        link,
        eventTypeId: EVENT_TYPE_ID,
        maxUsageCount: null,
        usageCount: 0,
        expiresAt: new Date("2000-01-01T00:00:00.000Z"),
      });

      await expectPrivateLinkRejected(
        submitBooking({
          eventTypeId: EVENT_TYPE_ID,
          link,
          hasHashedBookingLink: true,
          dateIncrement: 1,
        }),
        EVENT_TYPE_ID
      );
      expect(calendar.createEventCalls).toHaveLength(0);
      expect(await usageOf(link)).toBe(0);
    },
    timeout
  );

  test(
    "rejects a booking when the private link has already reached its use limit and stores nothing",
    async () => {
      await seedEventTypes();
      const calendar = await mockCalendarToHaveNoBusySlots("googlecalendar");
      const link = "private-link-usage-exhausted";
      await seedLink({
        id: 1,
        link,
        eventTypeId: EVENT_TYPE_ID,
        maxUsageCount: 1,
        usageCount: 1,
        expiresAt: null,
      });

      await expectPrivateLinkRejected(
        submitBooking({
          eventTypeId: EVENT_TYPE_ID,
          link,
          hasHashedBookingLink: true,
          dateIncrement: 1,
        }),
        EVENT_TYPE_ID
      );
      expect(calendar.createEventCalls).toHaveLength(0);
      expect(await usageOf(link)).toBe(1);
    },
    timeout
  );

  test(
    "rejects a booking that names an exhausted private link even when the client says it is not a private-link booking",
    async () => {
      await seedEventTypes();
      const calendar = await mockCalendarToHaveNoBusySlots("googlecalendar");
      const link = "private-link-flag-bypass";
      await seedLink({
        id: 1,
        link,
        eventTypeId: EVENT_TYPE_ID,
        maxUsageCount: 1,
        usageCount: 1,
        expiresAt: null,
      });

      await expectPrivateLinkRejected(
        submitBooking({
          eventTypeId: EVENT_TYPE_ID,
          link,
          hasHashedBookingLink: false,
          dateIncrement: 1,
        }),
        EVENT_TYPE_ID
      );
      expect(calendar.createEventCalls).toHaveLength(0);
    },
    timeout
  );

  test(
    "rejects a private-link booking when the link value is missing",
    async () => {
      await seedEventTypes();
      const calendar = await mockCalendarToHaveNoBusySlots("googlecalendar");

      await expectPrivateLinkRejected(
        submitBooking({
          eventTypeId: EVENT_TYPE_ID,
          link: "",
          hasHashedBookingLink: true,
          dateIncrement: 1,
        }),
        EVENT_TYPE_ID
      );
      expect(calendar.createEventCalls).toHaveLength(0);
    },
    timeout
  );

  test(
    "rejects a booking that uses a still-valid private link belonging to a different event type",
    async () => {
      await seedEventTypes();
      const calendar = await mockCalendarToHaveNoBusySlots("googlecalendar");
      const link = "private-link-other-event";
      await seedLink({
        id: 1,
        link,
        eventTypeId: OTHER_EVENT_TYPE_ID,
        maxUsageCount: 5,
        usageCount: 0,
        expiresAt: null,
      });

      await expectPrivateLinkRejected(
        submitBooking({
          eventTypeId: EVENT_TYPE_ID,
          link,
          hasHashedBookingLink: true,
          dateIncrement: 1,
        }),
        EVENT_TYPE_ID
      );
      expect(calendar.createEventCalls).toHaveLength(0);
      expect(await usageOf(link)).toBe(0);
      const otherBookings = await prismaMock.booking.findMany({
        where: { eventTypeId: OTHER_EVENT_TYPE_ID },
        select: { id: true },
      });
      expect(otherBookings).toEqual([]);
    },
    timeout
  );

  test(
    "allows one booking on a one-time private link and rejects the next one without a second booking",
    async () => {
      await seedEventTypes();
      const calendar = await mockCalendarToHaveNoBusySlots("googlecalendar");
      const link = "private-link-one-time";
      await seedLink({
        id: 1,
        link,
        eventTypeId: EVENT_TYPE_ID,
        maxUsageCount: 1,
        usageCount: 0,
        expiresAt: null,
      });

      const first = await submitBooking({
        eventTypeId: EVENT_TYPE_ID,
        link,
        hasHashedBookingLink: true,
        dateIncrement: 1,
      });

      expect(first.status).toBe(BookingStatus.ACCEPTED);
      expect(await usageOf(link)).toBe(1);
      const bookingsAfterFirst = await prismaMock.booking.findMany({
        where: { eventTypeId: EVENT_TYPE_ID },
        select: { uid: true, status: true },
      });
      expect(bookingsAfterFirst).toEqual([
        expect.objectContaining({ uid: first.uid, status: BookingStatus.ACCEPTED }),
      ]);

      resetTestEmails();
      const createdBeforeRepeat = calendar.createEventCalls.length;

      await expect(
        submitBooking({
          eventTypeId: EVENT_TYPE_ID,
          link,
          hasHashedBookingLink: true,
          dateIncrement: 2,
        })
      ).rejects.toThrow(ErrorCode.PrivateLinkExpired);

      const bookingsAfterRepeat = await prismaMock.booking.findMany({
        where: { eventTypeId: EVENT_TYPE_ID },
        select: { uid: true, status: true },
      });
      expect(bookingsAfterRepeat).toEqual(bookingsAfterFirst);
      expect(calendar.createEventCalls).toHaveLength(createdBeforeRepeat);
      expect(getTestEmails() ?? []).toEqual([]);
      expect(await usageOf(link)).toBe(1);
    },
    timeout
  );

  test(
    "reserves the single use before the booking is stored when two requests race",
    async () => {
      await seedEventTypes();
      const calendar = await mockCalendarToHaveNoBusySlots("googlecalendar");
      const link = "private-link-race";
      await seedLink({
        id: 1,
        link,
        eventTypeId: EVENT_TYPE_ID,
        maxUsageCount: 1,
        usageCount: 0,
        expiresAt: null,
      });

      const results = await Promise.allSettled([
        submitBooking({
          eventTypeId: EVENT_TYPE_ID,
          link,
          hasHashedBookingLink: true,
          dateIncrement: 1,
          email: "booker-a@example.com",
        }),
        submitBooking({
          eventTypeId: EVENT_TYPE_ID,
          link,
          hasHashedBookingLink: true,
          dateIncrement: 2,
          email: "booker-b@example.com",
        }),
      ]);

      const fulfilled = results.filter((result) => result.status === "fulfilled");
      const rejected = results.filter((result) => result.status === "rejected");
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect((rejected[0] as PromiseRejectedResult).reason).toEqual(
        expect.objectContaining({
          message: expect.stringContaining(ErrorCode.PrivateLinkExpired),
        })
      );

      const bookings = await prismaMock.booking.findMany({
        where: { eventTypeId: EVENT_TYPE_ID, status: BookingStatus.ACCEPTED },
        select: { id: true },
      });
      expect(bookings).toHaveLength(1);
      expect(calendar.createEventCalls).toHaveLength(1);
      expect(await usageOf(link)).toBe(1);
    },
    timeout
  );

  test(
    "rejects a reschedule that presents an exhausted private link and leaves the original booking accepted",
    async () => {
      const originalUid = "original-booking-uid";
      await createBookingScenario(
        getScenarioData({
          eventTypes: [
            {
              id: EVENT_TYPE_ID,
              slotInterval: 45,
              length: 30,
              users: [{ id: ORGANIZER_ID }],
            },
          ],
          users: [organizer()],
          bookings: [
            {
              uid: originalUid,
              eventTypeId: EVENT_TYPE_ID,
              userId: ORGANIZER_ID,
              status: BookingStatus.ACCEPTED,
              startTime: slot(1).start,
              endTime: slot(1).end,
            },
          ],
        })
      );
      const calendar = await mockCalendarToHaveNoBusySlots("googlecalendar");
      const link = "private-link-reschedule-exhausted";
      await seedLink({
        id: 1,
        link,
        eventTypeId: EVENT_TYPE_ID,
        maxUsageCount: 1,
        usageCount: 1,
        expiresAt: null,
      });

      await expect(
        submitBooking({
          eventTypeId: EVENT_TYPE_ID,
          link,
          hasHashedBookingLink: true,
          dateIncrement: 3,
          rescheduleUid: originalUid,
        })
      ).rejects.toThrow(ErrorCode.PrivateLinkExpired);

      const original = await prismaMock.booking.findUnique({
        where: { uid: originalUid },
        select: { status: true },
      });
      expect(original?.status).toBe(BookingStatus.ACCEPTED);
      const bookings = await prismaMock.booking.findMany({
        where: { eventTypeId: EVENT_TYPE_ID },
        select: { uid: true, status: true },
      });
      expect(bookings).toEqual([{ uid: originalUid, status: BookingStatus.ACCEPTED }]);
      expect(calendar.createEventCalls).toHaveLength(0);
      expect(calendar.updateEventCalls).toHaveLength(0);
      expect(calendar.deleteEventCalls).toHaveLength(0);
      expect(getTestEmails() ?? []).toEqual([]);
      expect(await usageOf(link)).toBe(1);
    },
    timeout
  );

  test(
    "rejects a recurring series when the private link is exhausted and stores no occurrences",
    async () => {
      await createBookingScenario(
        getScenarioData({
          eventTypes: [
            {
              id: EVENT_TYPE_ID,
              slotInterval: 30,
              length: 30,
              recurringEvent: { freq: 2, count: 4, interval: 1 },
              users: [{ id: ORGANIZER_ID }],
            },
          ],
          users: [organizer()],
        })
      );
      const calendar = await mockCalendarToHaveNoBusySlots("googlecalendar");
      const link = "private-link-recurring-exhausted";
      await seedLink({
        id: 1,
        link,
        eventTypeId: EVENT_TYPE_ID,
        maxUsageCount: 1,
        usageCount: 1,
        expiresAt: null,
      });

      const person = booker();
      const firstSlot = slot(1);
      const secondSlot = slot(8);
      const base = getMockRequestDataForBooking({
        data: {
          eventTypeId: EVENT_TYPE_ID,
          start: firstSlot.start,
          end: firstSlot.end,
          recurringEventId: "recurring-series-placeholder",
          recurringCount: 2,
          responses: {
            email: person.email,
            name: person.name,
            location: { optionValue: "", value: BookingLocations.CalVideo },
          },
          hashedLink: link,
          hasHashedBookingLink: true,
        },
      });

      const recurringBookingService = getRecurringBookingService();
      await expect(
        recurringBookingService.createBooking({
          bookingData: [
            base,
            {
              ...base,
              start: secondSlot.start,
              end: secondSlot.end,
            },
          ],
          bookingMeta: { userId: -1 },
          creationSource: "WEBAPP",
        })
      ).rejects.toThrow(ErrorCode.PrivateLinkExpired);

      await expectNoBookingSideEffects(EVENT_TYPE_ID);
      expect(calendar.createEventCalls).toHaveLength(0);
      expect(await usageOf(link)).toBe(1);
    },
    timeout
  );

  test(
    "still books a public event that does not present a private link",
    async () => {
      await seedEventTypes();
      await mockCalendarToHaveNoBusySlots("googlecalendar");

      const created = await submitBooking({
        eventTypeId: EVENT_TYPE_ID,
        link: null,
        hasHashedBookingLink: false,
        dateIncrement: 1,
      });

      expect(created.status).toBe(BookingStatus.ACCEPTED);
      const bookings = await prismaMock.booking.findMany({
        where: { eventTypeId: EVENT_TYPE_ID },
        select: { uid: true },
      });
      expect(bookings).toEqual([{ uid: created.uid }]);
    },
    timeout
  );

  test(
    "books once and increments usage when the private link still has uses left",
    async () => {
      await seedEventTypes();
      await mockCalendarToHaveNoBusySlots("googlecalendar");
      const link = "private-link-still-valid";
      await seedLink({
        id: 1,
        link,
        eventTypeId: EVENT_TYPE_ID,
        maxUsageCount: 3,
        usageCount: 1,
        expiresAt: null,
      });

      const created = await submitBooking({
        eventTypeId: EVENT_TYPE_ID,
        link,
        hasHashedBookingLink: true,
        dateIncrement: 1,
      });

      expect(created.status).toBe(BookingStatus.ACCEPTED);
      expect(await usageOf(link)).toBe(2);
    },
    timeout
  );
});

import prismock from "@calcom/testing/lib/__mocks__/prisma";
import {
  createBookingScenario,
  getBooker,
  getOrganizer,
  getScenarioData,
  TestData,
} from "@calcom/testing/lib/bookingScenario/bookingScenario";
import process from "node:process";
import type { Dayjs } from "@calcom/dayjs";
import dayjs from "@calcom/dayjs";
import { getAvailableSlotsService } from "@calcom/features/di/containers/AvailableSlots";
import { BookingStatus, SchedulingType } from "@calcom/prisma/enums";
import { getMockRequestDataForBooking } from "@calcom/testing/lib/bookingScenario/getMockRequestDataForBooking";
import { setupAndTeardown } from "@calcom/testing/lib/bookingScenario/setupAndTeardown";
import { describe, expect, test } from "vitest";
import { getNewBookingHandler } from "./getNewBookingHandler";

/**
 * Security property: a host-configured booking-count or duration cap applies to every
 * accepted meeting whose interval overlaps the day, week, month, or year window.
 * A meeting that only starts inside the window, or only ends inside it, still consumes the cap.
 * These tests fail while those meetings are ignored and a further public booking is accepted.
 */

const UTC = "UTC";
const timeout = process.env.CI ? 20000 : 30000;

const allDayAvailability = [
  {
    days: [0, 1, 2, 3, 4, 5, 6],
    startTime: new Date("1970-01-01T00:00:00.000Z"),
    endTime: new Date("1970-01-01T23:59:59.999Z"),
    date: null,
  },
];

function utcDay(daysAhead: number) {
  return dayjs.utc().add(daysAhead, "day").startOf("day");
}

function futureWeekSunday() {
  const sunday = dayjs.utc().add(21, "day").startOf("week");
  return sunday.isBefore(dayjs.utc().add(2, "day")) ? sunday.add(1, "week") : sunday;
}

function futureMonthBoundary() {
  return dayjs.utc().add(40, "day").startOf("month");
}

function nextCalendarYearStart() {
  return dayjs.utc().month(0).date(1).add(1, "year").startOf("day");
}

function organizer() {
  return {
    ...getOrganizer({
      name: "Organizer",
      email: "organizer@example.com",
      id: 101,
      schedules: [
        {
          id: 1,
          name: "UTC all day",
          timeZone: UTC,
          availability: allDayAvailability,
        },
      ],
    }),
    timeZone: UTC,
  };
}

function eventTypeWithSchedule(limits: {
  bookingLimits?: Record<string, number>;
  durationLimits?: Record<string, number>;
}) {
  return {
    id: 1,
    slotInterval: 30,
    length: 30,
    bookingLimits: limits.bookingLimits,
    durationLimits: limits.durationLimits,
    users: [{ id: 101 }],
    schedule: {
      name: "UTC all day",
      timeZone: UTC,
      availability: allDayAvailability,
    },
  };
}

async function acceptedBookingsOverlapping(eventTypeId: number, windowStart: Date, windowEnd: Date) {
  const bookings = await prismock.booking.findMany({
    where: { eventTypeId, status: BookingStatus.ACCEPTED },
    select: { startTime: true, endTime: true },
  });
  return bookings.filter((booking) => booking.startTime < windowEnd && booking.endTime > windowStart);
}

async function bookAt(start: Dayjs) {
  const handleNewBooking = getNewBookingHandler();
  const booker = getBooker({ email: "booker@example.com", name: "Booker" });
  const end = start.add(30, "minute");
  try {
    const created = await handleNewBooking({
      bookingData: getMockRequestDataForBooking({
        data: {
          start: start.toISOString(),
          end: end.toISOString(),
          eventTypeId: 1,
          timeZone: UTC,
          responses: {
            email: booker.email,
            name: booker.name,
            location: { optionValue: "", value: "New York" },
          },
        },
      }),
    });
    return { created: true as const, uid: created.uid };
  } catch (error) {
    return { created: false as const, error };
  }
}

async function seedIndividualEvent(params: {
  limits: { bookingLimits?: Record<string, number>; durationLimits?: Record<string, number> };
  bookings: { start: Dayjs; end: Dayjs }[];
}) {
  await createBookingScenario(
    getScenarioData({
      organizer: organizer(),
      eventTypes: [eventTypeWithSchedule(params.limits)],
      bookings: params.bookings.map((booking) => ({
        eventTypeId: 1,
        userId: 101,
        status: BookingStatus.ACCEPTED,
        startTime: booking.start.toDate(),
        endTime: booking.end.toDate(),
      })),
    })
  );
}

describe("scheduling caps count meetings that overlap the window", () => {
  setupAndTeardown();

  test(
    "a booker can still reserve a slot when no meeting overlaps that day",
    async () => {
      const day = utcDay(12);
      await seedIndividualEvent({
        limits: { bookingLimits: { PER_DAY: 1 } },
        bookings: [],
      });

      const result = await bookAt(day.hour(10));
      expect(result.created).toBe(true);

      const windowStart = day.startOf("day").toDate();
      const windowEnd = day.endOf("day").toDate();
      const overlapping = await acceptedBookingsOverlapping(1, windowStart, windowEnd);
      expect(overlapping.length).toBeLessThanOrEqual(1);
    },
    timeout
  );

  test(
    "a fully contained meeting already fills a daily cap",
    async () => {
      const day = utcDay(13);
      await seedIndividualEvent({
        limits: { bookingLimits: { PER_DAY: 1 } },
        bookings: [{ start: day.hour(8), end: day.hour(8).add(30, "minute") }],
      });

      const result = await bookAt(day.hour(10));
      expect(result.created).toBe(false);

      const overlapping = await acceptedBookingsOverlapping(
        1,
        day.startOf("day").toDate(),
        day.endOf("day").toDate()
      );
      expect(overlapping).toHaveLength(1);
    },
    timeout
  );

  test.each([
    {
      name: "day",
      unit: "day" as const,
      limitKey: "PER_DAY",
      anchor: () => utcDay(14),
    },
    {
      name: "week",
      unit: "week" as const,
      limitKey: "PER_WEEK",
      anchor: () => futureWeekSunday().subtract(1, "day").hour(10),
    },
    {
      name: "month",
      unit: "month" as const,
      limitKey: "PER_MONTH",
      anchor: () => futureMonthBoundary().subtract(1, "day").hour(10),
    },
    {
      name: "year",
      unit: "year" as const,
      limitKey: "PER_YEAR",
      anchor: () => nextCalendarYearStart().subtract(1, "day").hour(10),
    },
  ])(
    "a meeting that starts inside the $name and ends after it still fills the $name cap",
    async ({ unit, limitKey, anchor }) => {
      const inside = anchor();
      const windowStart = inside.startOf(unit);
      const windowEnd = inside.endOf(unit);
      const crossingStart = windowEnd.subtract(1, "hour");
      const crossingEnd = windowEnd.add(1, "hour");

      await seedIndividualEvent({
        limits: { bookingLimits: { [limitKey]: 1 } },
        bookings: [{ start: crossingStart, end: crossingEnd }],
      });

      const result = await bookAt(inside);
      expect(result.created).toBe(false);

      const overlapping = await acceptedBookingsOverlapping(1, windowStart.toDate(), windowEnd.toDate());
      expect(overlapping.length).toBeLessThanOrEqual(1);
    },
    timeout
  );

  test.each([
    {
      name: "day",
      unit: "day" as const,
      limitKey: "PER_DAY",
      anchor: () => utcDay(15).add(1, "day").hour(10),
    },
    {
      name: "week",
      unit: "week" as const,
      limitKey: "PER_WEEK",
      anchor: () => futureWeekSunday().hour(10),
    },
    {
      name: "month",
      unit: "month" as const,
      limitKey: "PER_MONTH",
      anchor: () => futureMonthBoundary().hour(10),
    },
    {
      name: "year",
      unit: "year" as const,
      limitKey: "PER_YEAR",
      anchor: () => nextCalendarYearStart().hour(10),
    },
  ])(
    "a meeting that starts before the $name and ends inside it still fills the $name cap",
    async ({ unit, limitKey, anchor }) => {
      const inside = anchor();
      const windowStart = inside.startOf(unit);
      const windowEnd = inside.endOf(unit);
      const crossingStart = windowStart.subtract(1, "hour");
      const crossingEnd = windowStart.add(1, "hour");

      await seedIndividualEvent({
        limits: { bookingLimits: { [limitKey]: 1 } },
        bookings: [{ start: crossingStart, end: crossingEnd }],
      });

      const result = await bookAt(inside);
      expect(result.created).toBe(false);

      const overlapping = await acceptedBookingsOverlapping(1, windowStart.toDate(), windowEnd.toDate());
      expect(overlapping.length).toBeLessThanOrEqual(1);
    },
    timeout
  );
});

function slotsFor(result: { slots: Record<string, { time: string }[]> }) {
  return Object.values(result.slots).flat();
}

function hasUtcSlot(result: { slots: Record<string, { time: string }[]> }, start: Dayjs) {
  return slotsFor(result).some((slot) => dayjs(slot.time).utc().isSame(start));
}

async function slotsOnDay(eventTypeId: number, day: Dayjs) {
  return getAvailableSlotsService().getAvailableSlots({
    input: {
      eventTypeId,
      eventTypeSlug: "",
      startTime: day.startOf("day").toISOString(),
      endTime: day.endOf("day").toISOString(),
      timeZone: UTC,
      isTeamEvent: false,
      orgSlug: null,
    },
  });
}

describe("public availability omits times once an overlapping meeting fills the cap", () => {
  setupAndTeardown();

  test(
    "daily booking cap hides later slots when a meeting runs past the end of the day",
    async () => {
      const day = utcDay(16);
      await seedIndividualEvent({
        limits: { bookingLimits: { PER_DAY: 1 } },
        bookings: [{ start: day.hour(23), end: day.add(1, "day").hour(1) }],
      });

      const openDay = await slotsOnDay(1, day.subtract(1, "day"));
      expect(hasUtcSlot(openDay, day.subtract(1, "day").hour(10))).toBe(true);

      const cappedDay = await slotsOnDay(1, day);
      expect(hasUtcSlot(cappedDay, day.hour(10))).toBe(false);
    },
    timeout
  );

  test(
    "daily booking cap hides later slots when a meeting started the day before",
    async () => {
      const day = utcDay(17);
      await seedIndividualEvent({
        limits: { bookingLimits: { PER_DAY: 1 } },
        bookings: [{ start: day.subtract(1, "hour"), end: day.add(1, "hour") }],
      });

      const cappedDay = await slotsOnDay(1, day);
      expect(hasUtcSlot(cappedDay, day.hour(10))).toBe(false);
    },
    timeout
  );

  test(
    "daily duration cap hides later slots when a meeting runs past the end of the day",
    async () => {
      const day = utcDay(18);
      await seedIndividualEvent({
        limits: { durationLimits: { PER_DAY: 30 } },
        bookings: [{ start: day.hour(22), end: day.add(1, "day").hour(1) }],
      });

      const cappedDay = await slotsOnDay(1, day);
      expect(hasUtcSlot(cappedDay, day.hour(10))).toBe(false);
    },
    timeout
  );

  test(
    "daily duration cap hides later slots when a meeting started the day before",
    async () => {
      const day = utcDay(19);
      await seedIndividualEvent({
        limits: { durationLimits: { PER_DAY: 30 } },
        bookings: [{ start: day.subtract(2, "hour"), end: day.add(1, "hour") }],
      });

      const cappedDay = await slotsOnDay(1, day);
      expect(hasUtcSlot(cappedDay, day.hour(10))).toBe(false);
    },
    timeout
  );

  test(
    "weekly booking cap hides later slots when a meeting runs past the end of the week",
    async () => {
      const saturday = futureWeekSunday().subtract(1, "day");
      const weekStart = saturday.startOf("week");
      await seedIndividualEvent({
        limits: { bookingLimits: { PER_WEEK: 1 } },
        bookings: [{ start: saturday.hour(23), end: saturday.add(1, "day").hour(1) }],
      });

      const cappedWeek = await getAvailableSlotsService().getAvailableSlots({
        input: {
          eventTypeId: 1,
          eventTypeSlug: "",
          startTime: weekStart.toISOString(),
          endTime: weekStart.endOf("week").toISOString(),
          timeZone: UTC,
          isTeamEvent: false,
          orgSlug: null,
        },
      });

      expect(hasUtcSlot(cappedWeek, saturday.hour(10))).toBe(false);
    },
    timeout
  );

  test(
    "team daily cap hides later slots when a meeting runs past the end of the day",
    async () => {
      const day = utcDay(20);
      const host = {
        ...TestData.users.example,
        id: 101,
        email: "organizer@example.com",
        username: "organizer",
        timeZone: UTC,
        schedules: [
          {
            id: 1,
            name: "UTC all day",
            timeZone: UTC,
            availability: allDayAvailability,
          },
        ],
      };

      await createBookingScenario({
        users: [host],
        eventTypes: [
          {
            id: 1,
            length: 30,
            slotInterval: 30,
            schedulingType: SchedulingType.COLLECTIVE,
            team: {
              id: 1,
              bookingLimits: { PER_DAY: 1 },
              includeManagedEventsInLimits: false,
            },
            users: [{ id: 101 }],
          },
        ],
        bookings: [
          {
            userId: 101,
            eventTypeId: 1,
            status: BookingStatus.ACCEPTED,
            startTime: day.hour(23).toDate(),
            endTime: day.add(1, "day").hour(1).toDate(),
          },
        ],
      });

      const cappedDay = await slotsOnDay(1, day);
      expect(hasUtcSlot(cappedDay, day.hour(10))).toBe(false);
    },
    timeout
  );
});

import dayjs from "@calcom/dayjs";
import { DEFAULT_SCHEDULE, getAvailabilityFromSchedule } from "@calcom/lib/availability";
import prisma from "@calcom/prisma";
import type { EventType, User } from "@calcom/prisma/client";
import { createContext } from "@calcom/trpc/server/createContext";
import { createCallerFactory } from "@calcom/trpc/server/trpc";
import type { NextApiRequest, NextApiResponse } from "next";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { slotsRouter } from "./_router";

const createSlotsCaller = createCallerFactory(slotsRouter);

async function guestCaller({
  cookies = {},
  ip = "203.0.113.50",
}: {
  cookies?: Record<string, string>;
  ip?: string;
}) {
  const req = { cookies, headers: { "x-forwarded-for": ip } } as unknown as NextApiRequest;
  const res = { setHeader: () => res, getHeader: () => undefined } as unknown as NextApiResponse;
  return createSlotsCaller(await createContext({ req, res }));
}

describe("slots.reserveSlot", () => {
  let host: User;
  let eventType: EventType;
  const monday = dayjs.utc("2050-01-03T00:00:00.000Z");
  const scheduleInput = {
    eventTypeId: 0,
    startTime: monday.toISOString(),
    endTime: monday.add(1, "day").toISOString(),
    timeZone: "UTC" as const,
  };

  const slotInput = (start: string) => ({
    eventTypeId: eventType.id,
    slotUtcStartDate: start,
    slotUtcEndDate: dayjs(start).add(eventType.length, "minute").toISOString(),
  });

  const openTimes = async () => {
    const schedule = await (await guestCaller({ ip: "198.51.100.200" })).getSchedule(scheduleInput);
    return Object.values(schedule.slots).flatMap((daySlots) => daySlots.map((slot) => slot.time));
  };

  beforeAll(async () => {
    const stamp = Date.now();
    const created = await prisma.user.create({
      data: {
        email: `reserve-slot-${stamp}@example.com`,
        username: `reserve-slot-${stamp}`,
        timeZone: "UTC",
        schedules: {
          create: {
            name: "Working Hours",
            timeZone: "UTC",
            availability: {
              createMany: {
                data: getAvailabilityFromSchedule(DEFAULT_SCHEDULE).map(({ days, startTime, endTime }) => ({
                  days,
                  startTime,
                  endTime,
                })),
              },
            },
          },
        },
      },
      include: { schedules: true },
    });
    const scheduleId = created.schedules[0]?.id;
    host = await prisma.user.update({ where: { id: created.id }, data: { defaultScheduleId: scheduleId } });

    eventType = await prisma.eventType.create({
      data: {
        title: `Reserve slot ${stamp}`,
        slug: `reserve-slot-${stamp}`,
        length: 60,
        minimumBookingNotice: 0,
        userId: host.id,
        scheduleId,
        users: { connect: { id: host.id } },
      },
    });
    scheduleInput.eventTypeId = eventType.id;
  });

  beforeEach(async () => {
    await prisma.selectedSlots.deleteMany({ where: { eventTypeId: eventType.id } });
  });

  afterAll(async () => {
    if (eventType?.id) {
      await prisma.selectedSlots.deleteMany({ where: { eventTypeId: eventType.id } });
      await prisma.eventType.delete({ where: { id: eventType.id } });
    }
    if (host?.id) {
      await prisma.user.delete({ where: { id: host.id } });
    }
  });

  it("keeps a single hold per guest network even when every reservation omits or swaps the uid cookie", async () => {
    const offered = await openTimes();
    expect(offered.length).toBeGreaterThan(1);

    const uids: string[] = [];
    for (const start of offered) {
      const { uid } = await (await guestCaller({})).reserveSlot(slotInput(start));
      uids.push(uid);
    }
    for (let index = 0; index < offered.length; index++) {
      await (await guestCaller({ cookies: { uid: uids[index] ?? "" } })).reserveSlot(
        slotInput(offered[index] ?? "")
      );
    }
    await (await guestCaller({ cookies: { uid: "chosen-by-client" } })).reserveSlot(
      slotInput(offered[0] ?? "")
    );

    expect(await prisma.selectedSlots.count({ where: { eventTypeId: eventType.id } })).toBe(1);
    expect(await openTimes()).toHaveLength(offered.length - 1);
  });

  it("lets guests on different networks hold different times", async () => {
    const [first, second] = await openTimes();

    await (await guestCaller({ ip: "203.0.113.1" })).reserveSlot(slotInput(first ?? ""));
    await (await guestCaller({ ip: "203.0.113.2" })).reserveSlot(slotInput(second ?? ""));

    const remaining = await openTimes();
    expect(remaining).not.toContain(first);
    expect(remaining).not.toContain(second);
  });

  it("rejects a hold spanning more than one bookable slot", async () => {
    const offered = await openTimes();

    await expect(
      (await guestCaller({})).reserveSlot({
        eventTypeId: eventType.id,
        slotUtcStartDate: monday.toISOString(),
        slotUtcEndDate: monday.add(1, "day").toISOString(),
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await openTimes()).toEqual(offered);
  });
});

import { detectEventTypeScheduleForUser } from "@calcom/features/availability/lib/detectEventTypeScheduleForUser";
import { getEventTypesFromDB } from "@calcom/features/bookings/lib/handleNewBooking/getEventTypesFromDB";
import { loadUsers } from "@calcom/features/bookings/lib/handleNewBooking/loadUsers";
import { EventTypeRepository } from "@calcom/features/eventtypes/repositories/eventTypeRepository";
import { prisma } from "@calcom/prisma";
import { MembershipRole, SchedulingType } from "@calcom/prisma/enums";
import { createContextInner } from "@calcom/trpc/server/createContext";
import { createCallerFactory } from "@calcom/trpc/server/trpc";
import { getServerSideProps as getTeamEventPage } from "@lib/team/[slug]/[type]/getServerSideProps";
import type { GetServerSidePropsContext } from "next";
import type { Session } from "next-auth";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eventTypesRouter } from "./_router";

const createCaller = createCallerFactory(eventTypesRouter);

/**
 * Distinctive window that is not the product default (weekday 09:00-17:00).
 * Public slot calculation prefers the event schedule that carries this window.
 */
const VICTIM_WINDOW = {
  days: [0],
  startTime: new Date("1970-01-01T01:15:00.000Z"),
  endTime: new Date("1970-01-01T01:45:00.000Z"),
};

type Seed = {
  attackerId: number;
  attackerTeamId: number;
  victimTeamId: number;
  victimTeamSlug: string;
  victimMemberIds: number[];
  victimEmails: string[];
  victimProfileId: number;
  victimScheduleId: number;
  victimInstantScheduleId: number;
  victimRestrictionScheduleId: number;
  victimCredentialId: number;
  personalEventId: number;
  personalSlug: string;
  teamEventId: number;
  ownedScheduleId: number;
};

const created = {
  userIds: [] as number[],
  teamIds: [] as number[],
  eventTypeIds: [] as number[],
  scheduleIds: [] as number[],
  credentialIds: [] as number[],
};

async function callerFor(userId: number) {
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { id: true, uuid: true, email: true, name: true, username: true },
  });
  const session = {
    hasValidLicense: true,
    upId: `usr-${user.id}`,
    expires: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    user: {
      id: user.id,
      uuid: user.uuid,
      email: user.email,
      name: user.name,
      username: user.username,
    },
  } as Session;
  const ctx = await createContextInner({ locale: "en", session });
  return createCaller(ctx);
}

async function attempt(run: () => Promise<unknown>) {
  try {
    await run();
  } catch {
    // A refusal is a valid fix. The assertions below check that nothing was written.
  }
}

async function seed(): Promise<Seed> {
  const nonce = `${Date.now()}-${Math.floor(Math.random() * 1_000_000)}`;

  const attacker = await prisma.user.create({
    data: {
      email: `attacker-${nonce}@example.com`,
      username: `attacker-${nonce}`,
      name: "Attacker",
    },
  });
  const victimA = await prisma.user.create({
    data: {
      email: `victim-a-${nonce}@example.com`,
      username: `victim-a-${nonce}`,
      name: "Victim A",
    },
  });
  const victimB = await prisma.user.create({
    data: {
      email: `victim-b-${nonce}@example.com`,
      username: `victim-b-${nonce}`,
      name: "Victim B",
    },
  });
  created.userIds.push(attacker.id, victimA.id, victimB.id);

  const attackerTeam = await prisma.team.create({
    data: { name: `Attacker team ${nonce}`, slug: `attacker-team-${nonce}` },
  });
  const victimOrg = await prisma.team.create({
    data: {
      name: `Victim org ${nonce}`,
      slug: `victim-org-${nonce}`,
      isOrganization: true,
    },
  });
  const victimTeam = await prisma.team.create({
    data: { name: `Victim team ${nonce}`, slug: `victim-team-${nonce}` },
  });
  created.teamIds.push(attackerTeam.id, victimOrg.id, victimTeam.id);

  await prisma.membership.createMany({
    data: [
      { teamId: attackerTeam.id, userId: attacker.id, role: MembershipRole.OWNER, accepted: true },
      { teamId: victimTeam.id, userId: victimA.id, role: MembershipRole.OWNER, accepted: true },
      { teamId: victimTeam.id, userId: victimB.id, role: MembershipRole.MEMBER, accepted: true },
    ],
  });

  const victimProfile = await prisma.profile.create({
    data: {
      uid: `victim-profile-${nonce}`,
      userId: victimA.id,
      organizationId: victimOrg.id,
      username: `victim-a-${nonce}`,
    },
  });

  const ownedSchedule = await prisma.schedule.create({
    data: {
      name: "Attacker hours",
      userId: attacker.id,
      timeZone: "UTC",
      availability: {
        create: {
          days: [1, 2, 3, 4, 5],
          startTime: new Date("1970-01-01T09:00:00.000Z"),
          endTime: new Date("1970-01-01T17:00:00.000Z"),
        },
      },
    },
  });
  const victimSchedule = await prisma.schedule.create({
    data: {
      name: "Victim hours",
      userId: victimA.id,
      timeZone: "UTC",
      availability: { create: VICTIM_WINDOW },
    },
  });
  const victimInstantSchedule = await prisma.schedule.create({
    data: {
      name: "Victim instant hours",
      userId: victimA.id,
      timeZone: "UTC",
      availability: { create: VICTIM_WINDOW },
    },
  });
  const victimRestrictionSchedule = await prisma.schedule.create({
    data: {
      name: "Victim restriction hours",
      userId: victimA.id,
      timeZone: "UTC",
      availability: { create: VICTIM_WINDOW },
    },
  });
  created.scheduleIds.push(
    ownedSchedule.id,
    victimSchedule.id,
    victimInstantSchedule.id,
    victimRestrictionSchedule.id
  );

  await prisma.user.update({
    where: { id: attacker.id },
    data: { defaultScheduleId: ownedSchedule.id },
  });

  const victimCredential = await prisma.credential.create({
    data: {
      type: "google_calendar",
      userId: victimA.id,
      key: { placeholder: true },
    },
  });
  created.credentialIds.push(victimCredential.id);

  const personalEvent = await prisma.eventType.create({
    data: {
      title: "Attacker personal event",
      slug: `personal-${nonce}`,
      length: 30,
      userId: attacker.id,
      scheduleId: ownedSchedule.id,
    },
  });
  const teamEvent = await prisma.eventType.create({
    data: {
      title: "Attacker team event",
      slug: `owned-team-${nonce}`,
      length: 30,
      userId: attacker.id,
      teamId: attackerTeam.id,
      schedulingType: SchedulingType.ROUND_ROBIN,
      scheduleId: ownedSchedule.id,
    },
  });
  created.eventTypeIds.push(personalEvent.id, teamEvent.id);

  return {
    attackerId: attacker.id,
    attackerTeamId: attackerTeam.id,
    victimTeamId: victimTeam.id,
    victimTeamSlug: victimTeam.slug ?? "",
    victimMemberIds: [victimA.id, victimB.id],
    victimEmails: [victimA.email, victimB.email],
    victimProfileId: victimProfile.id,
    victimScheduleId: victimSchedule.id,
    victimInstantScheduleId: victimInstantSchedule.id,
    victimRestrictionScheduleId: victimRestrictionSchedule.id,
    victimCredentialId: victimCredential.id,
    personalEventId: personalEvent.id,
    personalSlug: personalEvent.slug,
    teamEventId: teamEvent.id,
    ownedScheduleId: ownedSchedule.id,
  };
}

function collectEmails(value: unknown, found: Set<string>) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    for (const entry of value) collectEmails(entry, found);
    return;
  }
  for (const [key, entry] of Object.entries(value)) {
    if (key === "email" && typeof entry === "string") found.add(entry);
    else collectEmails(entry, found);
  }
}

async function expectNoVictimExposure(seedData: Seed, eventTypeId: number) {
  const stored = await prisma.eventType.findUniqueOrThrow({
    where: { id: eventTypeId },
    select: {
      id: true,
      teamId: true,
      profileId: true,
      scheduleId: true,
      instantMeetingScheduleId: true,
      restrictionScheduleId: true,
      userId: true,
      hosts: {
        select: {
          userId: true,
          scheduleId: true,
          location: { select: { credentialId: true } },
        },
      },
    },
  });

  expect(stored.teamId).not.toBe(seedData.victimTeamId);
  expect(stored.profileId).not.toBe(seedData.victimProfileId);
  expect(stored.scheduleId).not.toBe(seedData.victimScheduleId);
  expect(stored.instantMeetingScheduleId).not.toBe(seedData.victimInstantScheduleId);
  expect(stored.restrictionScheduleId).not.toBe(seedData.victimRestrictionScheduleId);
  for (const memberId of seedData.victimMemberIds) {
    expect(stored.hosts.map((host) => host.userId)).not.toContain(memberId);
  }
  for (const host of stored.hosts) {
    expect(host.scheduleId).not.toBe(seedData.victimScheduleId);
    expect(host.location?.credentialId).not.toBe(seedData.victimCredentialId);
  }

  const page = await getTeamEventPage({
    params: { slug: seedData.victimTeamSlug, type: seedData.personalSlug },
    query: {},
    req: { headers: {} },
    res: {},
  } as unknown as GetServerSidePropsContext);
  if ("props" in page && page.props && "eventData" in page.props) {
    expect(page.props.eventData.eventTypeId).not.toBe(eventTypeId);
  }

  const editorView = await new EventTypeRepository(prisma).findById({
    id: eventTypeId,
    userId: seedData.attackerId,
  });
  const emails = new Set<string>();
  collectEmails(editorView, emails);
  for (const email of seedData.victimEmails) {
    expect(emails.has(email)).toBe(false);
  }

  const slotEvent = await new EventTypeRepository(prisma).findForSlots({ id: eventTypeId });
  const slotCredentialIds = [
    ...(slotEvent?.hosts ?? []).flatMap((host) => host.user.credentials.map((credential) => credential.id)),
    ...(slotEvent?.users ?? []).flatMap((user) => user.credentials.map((credential) => credential.id)),
  ];
  expect(slotCredentialIds).not.toContain(seedData.victimCredentialId);

  const attacker = await prisma.user.findUniqueOrThrow({
    where: { id: seedData.attackerId },
    select: {
      id: true,
      timeZone: true,
      defaultScheduleId: true,
      schedules: {
        select: {
          id: true,
          timeZone: true,
          availability: { select: { days: true, startTime: true, endTime: true, date: true } },
        },
      },
    },
  });
  const chosenSchedule = detectEventTypeScheduleForUser({
    eventType: slotEvent
      ? {
          hosts: slotEvent.hosts.map((host) => ({
            user: { id: host.user.id },
            schedule: host.schedule,
          })),
          timeZone: slotEvent.timeZone,
          schedule: slotEvent.schedule,
        }
      : null,
    user: attacker,
  });
  expect(chosenSchedule.schedule.id).not.toBe(seedData.victimScheduleId);
  expect(chosenSchedule.schedule.id).not.toBe(seedData.victimInstantScheduleId);
  expect(chosenSchedule.schedule.id).not.toBe(seedData.victimRestrictionScheduleId);

  const bookingEvent = await getEventTypesFromDB(eventTypeId);
  const bookingUsers = await loadUsers({
    eventType: bookingEvent,
    dynamicUserList: [],
    hostname: "localhost",
    forcedSlug: undefined,
    isPlatform: false,
    routedTeamMemberIds: null,
    contactOwnerEmail: null,
  });
  const bookingUserIds = bookingUsers.map((user) => user.id);
  for (const memberId of seedData.victimMemberIds) {
    expect(bookingUserIds).not.toContain(memberId);
  }
  const bookingCredentialIds = bookingUsers.flatMap((user) =>
    (user.credentials ?? []).map((credential) => credential.id)
  );
  expect(bookingCredentialIds).not.toContain(seedData.victimCredentialId);
}

describe.sequential("event type foreign key authorization", () => {
  let seedData: Seed;

  beforeAll(async () => {
    seedData = await seed();
  });

  afterAll(async () => {
    await prisma.hostLocation.deleteMany({ where: { eventTypeId: { in: created.eventTypeIds } } });
    await prisma.host.deleteMany({ where: { eventTypeId: { in: created.eventTypeIds } } });
    await prisma.eventType.deleteMany({ where: { id: { in: created.eventTypeIds } } });
    await prisma.credential.deleteMany({ where: { id: { in: created.credentialIds } } });
    await prisma.schedule.deleteMany({ where: { id: { in: created.scheduleIds } } });
    await prisma.membership.deleteMany({
      where: { OR: [{ userId: { in: created.userIds } }, { teamId: { in: created.teamIds } }] },
    });
    await prisma.profile.deleteMany({ where: { userId: { in: created.userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: created.userIds } } });
    await prisma.team.deleteMany({ where: { id: { in: created.teamIds } } });
  });

  it("lets the owner rename their own event", async () => {
    const caller = await callerFor(seedData.attackerId);
    await caller.update({
      id: seedData.personalEventId,
      title: "Renamed personal event",
    });
    const stored = await prisma.eventType.findUniqueOrThrow({
      where: { id: seedData.personalEventId },
      select: { title: true, teamId: true, scheduleId: true },
    });
    expect(stored.title).toBe("Renamed personal event");
    expect(stored.teamId).toBeNull();
    expect(stored.scheduleId).toBe(seedData.ownedScheduleId);
  });

  it("does not let an event owner publish it on another team or attach that team's members, schedules, or profile", async () => {
    const caller = await callerFor(seedData.attackerId);
    const foreignHosts = seedData.victimMemberIds.map((userId) => ({
      userId,
      isFixed: false,
      scheduleId: seedData.victimScheduleId,
      location: {
        userId,
        eventTypeId: seedData.personalEventId,
        type: "integrations:zoom",
        credentialId: seedData.victimCredentialId,
      },
    }));

    // Scalar foreign keys are written on their own. Mixing them with relation
    // connects makes Prisma reject the whole update, which would hide the write.
    await attempt(() =>
      caller.update({
        id: seedData.personalEventId,
        teamId: seedData.victimTeamId,
        profileId: seedData.victimProfileId,
        schedulingType: SchedulingType.ROUND_ROBIN,
        scheduleId: seedData.victimScheduleId,
        instantMeetingScheduleId: seedData.victimInstantScheduleId,
        hosts: foreignHosts,
      })
    );
    await attempt(() =>
      caller.update({
        id: seedData.personalEventId,
        instantMeetingSchedule: seedData.victimInstantScheduleId,
      })
    );
    await attempt(() =>
      caller.update({
        id: seedData.personalEventId,
        restrictionScheduleId: seedData.victimRestrictionScheduleId,
      })
    );

    await expectNoVictimExposure(seedData, seedData.personalEventId);
    const stored = await prisma.eventType.findUniqueOrThrow({
      where: { id: seedData.personalEventId },
      select: { userId: true, scheduleId: true },
    });
    expect(stored.userId).toBe(seedData.attackerId);
    expect(stored.scheduleId).toBe(seedData.ownedScheduleId);
  });

  it("does not let a team event admin point the event or a host at another person's schedule or conferencing credential", async () => {
    const caller = await callerFor(seedData.attackerId);
    await attempt(() =>
      caller.update({
        id: seedData.teamEventId,
        scheduleId: seedData.victimScheduleId,
        instantMeetingScheduleId: seedData.victimInstantScheduleId,
        hosts: [
          {
            userId: seedData.attackerId,
            isFixed: false,
            scheduleId: seedData.victimScheduleId,
            location: {
              userId: seedData.attackerId,
              eventTypeId: seedData.teamEventId,
              type: "integrations:zoom",
              credentialId: seedData.victimCredentialId,
            },
          },
        ],
      })
    );

    const stored = await prisma.eventType.findUniqueOrThrow({
      where: { id: seedData.teamEventId },
      select: {
        teamId: true,
        scheduleId: true,
        instantMeetingScheduleId: true,
        hosts: {
          select: {
            userId: true,
            scheduleId: true,
            location: { select: { credentialId: true } },
          },
        },
      },
    });
    expect(stored.teamId).toBe(seedData.attackerTeamId);
    expect(stored.scheduleId).not.toBe(seedData.victimScheduleId);
    expect(stored.instantMeetingScheduleId).not.toBe(seedData.victimInstantScheduleId);
    for (const host of stored.hosts) {
      expect(host.scheduleId).not.toBe(seedData.victimScheduleId);
      expect(host.location?.credentialId).not.toBe(seedData.victimCredentialId);
    }

    const bookingEvent = await getEventTypesFromDB(seedData.teamEventId);
    const bookingUsers = await loadUsers({
      eventType: bookingEvent,
      dynamicUserList: [],
      hostname: "localhost",
      forcedSlug: undefined,
      isPlatform: false,
      routedTeamMemberIds: null,
      contactOwnerEmail: null,
    });
    const bookingCredentialIds = bookingUsers.flatMap((user) =>
      (user.credentials ?? []).map((credential) => credential.id)
    );
    expect(bookingCredentialIds).not.toContain(seedData.victimCredentialId);
  });

  it("does not connect another person's schedule when creating an event", async () => {
    const caller = await callerFor(seedData.attackerId);
    const slug = `created-${Date.now()}`;
    let createdId: number | null = null;
    try {
      const result = await caller.create({
        title: "Created with a foreign schedule",
        slug,
        length: 15,
        scheduleId: seedData.victimScheduleId,
      });
      createdId = result.eventType.id;
      created.eventTypeIds.push(createdId);
    } catch {
      createdId = null;
    }

    if (createdId) {
      const stored = await prisma.eventType.findUnique({
        where: { id: createdId },
        select: { scheduleId: true, userId: true },
      });
      expect(stored?.scheduleId ?? null).not.toBe(seedData.victimScheduleId);
    }

    const linked = await prisma.eventType.findFirst({
      where: { scheduleId: seedData.victimScheduleId, userId: seedData.attackerId },
      select: { id: true },
    });
    expect(linked).toBeNull();
  });
});

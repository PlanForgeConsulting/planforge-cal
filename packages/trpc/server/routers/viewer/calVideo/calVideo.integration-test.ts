import { randomUUID } from "node:crypto";
import { prisma } from "@calcom/prisma";
import { AppCategories, MembershipRole } from "@calcom/prisma/enums";
import type { Session } from "next-auth";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { FetchMock } from "vitest-fetch-mock";
import { getCalVideoRecordingsHandler } from "./getCalVideoRecordings.handler";
import { getDownloadLinkOfCalVideoRecordingsHandler } from "./getDownloadLinkOfCalVideoRecordings.handler";
import { getMeetingInformationHandler } from "./getMeetingInformation.handler";

const { fetchMock } = globalThis as unknown as { fetchMock: FetchMock };

type Room = { name: string; recordingId: string; downloadLink: string };
type TestUser = { id: number; email: string; uuid: string };

const stamp = `${Date.now()}-${randomUUID().slice(0, 8)}`;

function createRoom(prefix: string): Room {
  return {
    name: `${prefix}-room-${stamp}`,
    recordingId: `${prefix}-recording-${stamp}`,
    downloadLink: `https://files.example.test/${prefix}-${stamp}`,
  };
}

const personalRoom = createRoom("personal");
const teamRoom = createRoom("team");
const unlinkedRoom = createRoom("unlinked");
const rooms = [personalRoom, teamRoom, unlinkedRoom];

function recordingPayload(room: Room) {
  return {
    id: room.recordingId,
    room_name: room.name,
    start_ts: 1_700_000_000,
    status: "finished",
    duration: 600,
    share_token: `share-${room.recordingId}`,
  };
}

function dailyResponse(url: URL) {
  const path = url.pathname.replace(/^\/v1/, "");
  if (path === "/recordings") {
    const room = rooms.find((r) => r.name === url.searchParams.get("room_name"));
    return room ? { total_count: 1, data: [recordingPayload(room)] } : { total_count: 0, data: [] };
  }
  if (path === "/meetings") {
    const room = rooms.find((r) => r.name === url.searchParams.get("room"));
    return {
      data: room
        ? [
            {
              id: `session-${room.name}`,
              room: room.name,
              start_time: 0,
              duration: 600,
              ongoing: false,
              max_participants: 1,
              participants: [],
            },
          ]
        : [],
    };
  }
  const accessLink = path.match(/^\/recordings\/([^/]+)\/access-link$/);
  if (accessLink) {
    const room = rooms.find((r) => r.recordingId === decodeURIComponent(accessLink[1]));
    return { download_link: room?.downloadLink ?? "https://files.example.test/unknown" };
  }
  const recording = path.match(/^\/recordings\/([^/]+)$/);
  if (recording) {
    const room = rooms.find((r) => r.recordingId === decodeURIComponent(recording[1]));
    return room ? recordingPayload(room) : {};
  }
  return {};
}

describe("calVideo router authorization", () => {
  const dailyRequests: URL[] = [];
  const users = {} as Record<
    | "organizer"
    | "bookingHost"
    | "attendee"
    | "stranger"
    | "otherTeamAdmin"
    | "teamOrganizer"
    | "teamAdmin"
    | "teamMember",
    TestUser
  >;
  const teamIds: number[] = [];
  const eventTypeIds: number[] = [];
  const bookingIds: number[] = [];
  let previousDailyApp: { enabled: boolean; keys: unknown } | null = null;

  const listRecordings = (user: TestUser, room: Room) =>
    getCalVideoRecordingsHandler({
      ctx: { user: { id: user.id } } as Parameters<typeof getCalVideoRecordingsHandler>[0]["ctx"],
      input: { roomName: room.name },
    });
  const getMeetingInformation = (user: TestUser, room: Room) =>
    getMeetingInformationHandler({
      ctx: { user: { id: user.id } } as Parameters<typeof getMeetingInformationHandler>[0]["ctx"],
      input: { roomName: room.name },
    });
  const getDownloadLink = (user: TestUser, recordingId: string) =>
    getDownloadLinkOfCalVideoRecordingsHandler({
      ctx: {
        session: { user: { id: user.id, uuid: user.uuid, email: user.email, belongsToActiveTeam: false } },
      } as unknown as { session: Session },
      input: { recordingId },
    });

  const roomRequests = (room: Room) =>
    dailyRequests.filter(
      (url) =>
        url.searchParams.get("room_name") === room.name ||
        url.searchParams.get("room") === room.name ||
        url.pathname.includes("/access-link")
    );

  async function expectAllowed(user: TestUser, room: Room) {
    await expect(listRecordings(user, room)).resolves.toMatchObject({ data: [{ room_name: room.name }] });
    await expect(getMeetingInformation(user, room)).resolves.toMatchObject({ data: [{ room: room.name }] });
    await expect(getDownloadLink(user, room.recordingId)).resolves.toEqual({
      download_link: room.downloadLink,
    });
  }

  async function expectForbidden(user: TestUser, room: Room) {
    await expect(listRecordings(user, room)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(getMeetingInformation(user, room)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(getDownloadLink(user, room.recordingId)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(roomRequests(room)).toEqual([]);
  }

  beforeAll(async () => {
    for (const role of Object.keys({
      organizer: 0,
      bookingHost: 0,
      attendee: 0,
      stranger: 0,
      otherTeamAdmin: 0,
      teamOrganizer: 0,
      teamAdmin: 0,
      teamMember: 0,
    }) as (keyof typeof users)[]) {
      users[role] = await prisma.user.create({
        data: { email: `${role}-${stamp}@example.test`, username: `${role}-${stamp}`, name: role },
        select: { id: true, email: true, uuid: true },
      });
    }

    const [otherTeam, bookingTeam] = await Promise.all(
      ["other", "booking"].map((name) =>
        prisma.team.create({
          data: { name: `${name} ${stamp}`, slug: `${name}-${stamp}` },
          select: { id: true },
        })
      )
    );
    teamIds.push(otherTeam.id, bookingTeam.id);
    await prisma.membership.createMany({
      data: [
        { teamId: otherTeam.id, userId: users.otherTeamAdmin.id, role: MembershipRole.ADMIN, accepted: true },
        {
          teamId: bookingTeam.id,
          userId: users.teamOrganizer.id,
          role: MembershipRole.MEMBER,
          accepted: true,
        },
        { teamId: bookingTeam.id, userId: users.teamAdmin.id, role: MembershipRole.ADMIN, accepted: true },
        { teamId: bookingTeam.id, userId: users.teamMember.id, role: MembershipRole.MEMBER, accepted: true },
      ],
    });

    const personalEvent = await prisma.eventType.create({
      data: {
        title: "Personal",
        slug: `personal-${stamp}`,
        length: 30,
        userId: users.organizer.id,
        users: { connect: [{ id: users.organizer.id }, { id: users.bookingHost.id }] },
        hosts: { create: [{ userId: users.bookingHost.id, isFixed: true }] },
      },
      select: { id: true },
    });
    const teamEvent = await prisma.eventType.create({
      data: { title: "Team", slug: `team-${stamp}`, length: 30, teamId: bookingTeam.id },
      select: { id: true },
    });
    eventTypeIds.push(personalEvent.id, teamEvent.id);

    const startTime = new Date();
    const endTime = new Date(startTime.getTime() + 30 * 60 * 1000);
    const dailyReference = (room: Room) => ({
      create: {
        type: "daily_video",
        uid: room.name,
        meetingId: room.name,
        meetingUrl: `https://cal.daily.co/${room.name}`,
      },
    });
    const personalBooking = await prisma.booking.create({
      data: {
        uid: `personal-${stamp}`,
        title: "Personal",
        startTime,
        endTime,
        userId: users.organizer.id,
        eventTypeId: personalEvent.id,
        attendees: {
          create: [
            { email: users.attendee.email, name: "Attendee", timeZone: "UTC" },
            { email: users.bookingHost.email, name: "Host", timeZone: "UTC" },
          ],
        },
        references: dailyReference(personalRoom),
      },
      select: { id: true },
    });
    const teamBooking = await prisma.booking.create({
      data: {
        uid: `team-${stamp}`,
        title: "Team",
        startTime,
        endTime,
        userId: users.teamOrganizer.id,
        eventTypeId: teamEvent.id,
        references: dailyReference(teamRoom),
      },
      select: { id: true },
    });
    bookingIds.push(personalBooking.id, teamBooking.id);

    previousDailyApp = await prisma.app.findUnique({
      where: { slug: "daily-video" },
      select: { enabled: true, keys: true },
    });
    const keys = { api_key: "daily-api-key-placeholder", scale_plan: "false" };
    await prisma.app.upsert({
      where: { slug: "daily-video" },
      update: { enabled: true, keys },
      create: {
        slug: "daily-video",
        dirName: "dailyvideo",
        categories: [AppCategories.conferencing],
        enabled: true,
        keys,
      },
    });
  });

  beforeEach(() => {
    dailyRequests.length = 0;
    fetchMock.resetMocks();
    fetchMock.mockResponse(async (request) => {
      const url = new URL(request.url);
      dailyRequests.push(url);
      return {
        status: 200,
        body: JSON.stringify(dailyResponse(url)),
        headers: { "Content-Type": "application/json" },
      };
    });
  });

  afterAll(async () => {
    await prisma.bookingReference.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await prisma.attendee.deleteMany({ where: { bookingId: { in: bookingIds } } });
    await prisma.booking.deleteMany({ where: { id: { in: bookingIds } } });
    await prisma.host.deleteMany({ where: { eventTypeId: { in: eventTypeIds } } });
    await prisma.eventType.deleteMany({ where: { id: { in: eventTypeIds } } });
    await prisma.membership.deleteMany({ where: { teamId: { in: teamIds } } });
    await prisma.team.deleteMany({ where: { id: { in: teamIds } } });
    await prisma.user.deleteMany({ where: { id: { in: Object.values(users).map((user) => user.id) } } });
    if (previousDailyApp) {
      await prisma.app.update({
        where: { slug: "daily-video" },
        data: { enabled: previousDailyApp.enabled, keys: previousDailyApp.keys ?? undefined },
      });
    } else {
      await prisma.app.delete({ where: { slug: "daily-video" } });
    }
  });

  it("allows the booking organizer without an active team", async () => {
    await expectAllowed(users.organizer, personalRoom);
  });

  it("allows a host assigned to the booking", async () => {
    await expectAllowed(users.bookingHost, personalRoom);
  });

  it("allows the organizer and admins of the event type's team", async () => {
    await expectAllowed(users.teamOrganizer, teamRoom);
    await expectAllowed(users.teamAdmin, teamRoom);
  });

  it.each(["attendee", "stranger", "otherTeamAdmin"] as const)("forbids %s", async (role) => {
    await expectForbidden(users[role], personalRoom);
  });

  it("forbids a member of the event type's team who is not on the booking", async () => {
    await expectForbidden(users.teamMember, teamRoom);
  });

  it("forbids the organizer of a different booking", async () => {
    await expectForbidden(users.organizer, teamRoom);
  });

  it("forbids rooms that are not linked to a booking", async () => {
    await expectForbidden(users.organizer, unlinkedRoom);
  });

  it("does not request a download link when the recording id does not match the fetched recording", async () => {
    await expect(
      getDownloadLink(users.organizer, `${personalRoom.recordingId}/../${teamRoom.recordingId}`)
    ).rejects.toBeDefined();
    expect(dailyRequests.filter((url) => url.pathname.includes("/access-link"))).toEqual([]);
  });
});

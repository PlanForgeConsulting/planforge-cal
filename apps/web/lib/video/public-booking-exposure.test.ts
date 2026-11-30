import prismock from "@calcom/testing/lib/__mocks__/prisma";
import { updateMeetingTokenIfExpired } from "@calcom/app-store/dailyvideo/lib/VideoApiAdapter";
import { getServerSideProps as getVideoMeetingProps } from "@lib/video/[uid]/getServerSideProps";
import { getServerSideProps as getMeetingNotStartedProps } from "@lib/video/meeting-not-started/[uid]/getServerSideProps";
import { withAppDirSsr } from "app/WithAppDirSsr";
import type { GetServerSidePropsContext } from "next";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next-auth/jwt", () => ({
  // getToken returns null when the session cookie is missing, and the decoded claims when it is present.
  getToken: async ({ req }: { req: { cookies?: Record<string, string> } }) => {
    const cookies = req.cookies ?? {};
    const raw = cookies["next-auth.session-token"] ?? cookies["__Secure-next-auth.session-token"];
    if (!raw) return null;
    return JSON.parse(raw) as { sub: string; email: string; name: string | null };
  },
}));

vi.mock("@calcom/app-store/dailyvideo/lib/VideoApiAdapter", () => ({
  // Success path of updateMeetingTokenIfExpired returns the existing token unchanged
  // when Daily already accepts it, and does not alter booking fields.
  updateMeetingTokenIfExpired: vi.fn(
    async ({ meetingToken }: { meetingToken: string | null }) => meetingToken
  ),
  generateGuestMeetingTokenFromOwnerMeetingToken: vi.fn(
    async ({ meetingToken }: { meetingToken: string | null }) => (meetingToken ? "guest-meeting-token" : null)
  ),
  setEnableRecordingUIAndUserIdForOrganizer: vi.fn(async () => null),
}));

const MEETING_TITLE = "Quarterly planning";
const BOOKING_UID = "video-booking-uid";
const HOST_EMAIL = "host-organizer@example.test";
const COHOST_EMAIL = "cohost-organizer@example.test";
const USER_PRIMARY_EMAIL = "host-at-booking-time@example.test";
const GUEST_ONE_EMAIL = "guest-one@example.test";
const GUEST_ONE_NAME = "Guest One Example";
const GUEST_ONE_PHONE = "+1-202-555-0148";
const GUEST_TWO_EMAIL = "guest-two@example.test";
const GUEST_TWO_NAME = "Guest Two Example";
const GUEST_TWO_PHONE = "+1-202-555-0177";
const BOOKING_ANSWER = "booking-answer-secret-value";
const BOOKING_METADATA = "booking-metadata-secret-value";
const SWAPPED_HOST_EMAIL = "swapped-host@example.test";
const SWAPPED_GUEST_EMAIL = "swapped-guest@example.test";
const SWAPPED_GUEST_PHONE = "+1-202-555-0199";
const SWAPPED_ANSWER = "swapped-booking-answer-secret";
const STRANGER_EMAIL = "stranger@example.test";

const CONTACT_MARKERS = [
  HOST_EMAIL,
  COHOST_EMAIL,
  USER_PRIMARY_EMAIL,
  GUEST_ONE_EMAIL,
  GUEST_ONE_NAME,
  GUEST_ONE_PHONE,
  GUEST_TWO_EMAIL,
  GUEST_TWO_NAME,
  GUEST_TWO_PHONE,
  BOOKING_ANSWER,
  BOOKING_METADATA,
  SWAPPED_HOST_EMAIL,
  SWAPPED_GUEST_EMAIL,
  SWAPPED_GUEST_PHONE,
  SWAPPED_ANSWER,
];

type BookingDelegate = {
  findUnique: (args: { where: { uid?: string; id?: number }; select?: unknown }) => Promise<unknown>;
};

let restoreFindUnique: (() => void) | undefined;

afterEach(() => {
  restoreFindUnique?.();
  restoreFindUnique = undefined;
});

function anonymousContext(uid: string): GetServerSidePropsContext {
  return {
    query: { uid },
    params: { uid },
    req: {
      headers: {},
      cookies: {},
    },
    res: {},
  } as unknown as GetServerSidePropsContext;
}

async function contextForSessionUser(uid: string, user: { id: number; email: string; name: string | null }) {
  const sessionToken = JSON.stringify({
    sub: String(user.id),
    email: user.email,
    name: user.name,
  });
  return {
    query: { uid },
    params: { uid },
    req: {
      headers: {},
      cookies: {
        "next-auth.session-token": sessionToken,
      },
    },
    res: {},
  } as unknown as GetServerSidePropsContext;
}

async function seedVideoBooking({ hideOrganizerEmail }: { hideOrganizerEmail: boolean }) {
  const host = await prismock.user.create({
    data: {
      email: HOST_EMAIL,
      name: "Host Organizer",
      username: "host-organizer",
      metadata: {},
    },
  });
  const cohost = await prismock.user.create({
    data: {
      email: COHOST_EMAIL,
      name: "Cohost Organizer",
      username: "cohost-organizer",
      metadata: {},
    },
  });
  const eventType = await prismock.eventType.create({
    data: {
      title: "Video meeting",
      slug: `video-meeting-${hideOrganizerEmail ? "hidden" : "shown"}-${host.id}`,
      length: 30,
      userId: host.id,
      hideOrganizerEmail,
      hosts: {
        create: [{ userId: cohost.id, isFixed: true }],
      },
    },
  });
  const startTime = new Date(Date.now() + 60 * 60 * 1000);
  const endTime = new Date(Date.now() + 2 * 60 * 60 * 1000);
  const booking = await prismock.booking.create({
    data: {
      uid: BOOKING_UID,
      title: MEETING_TITLE,
      description: "Discuss the project",
      startTime,
      endTime,
      userId: host.id,
      eventTypeId: eventType.id,
      userPrimaryEmail: USER_PRIMARY_EMAIL,
      customInputs: { notes: BOOKING_ANSWER },
      metadata: { note: BOOKING_METADATA },
      attendees: {
        create: [
          {
            email: GUEST_ONE_EMAIL,
            name: GUEST_ONE_NAME,
            timeZone: "UTC",
            phoneNumber: GUEST_ONE_PHONE,
          },
          {
            email: GUEST_TWO_EMAIL,
            name: GUEST_TWO_NAME,
            timeZone: "UTC",
            phoneNumber: GUEST_TWO_PHONE,
          },
        ],
      },
      references: {
        create: [
          {
            type: "daily_video",
            uid: "daily-room-uid",
            meetingUrl: "https://example.test/meeting-room",
            meetingPassword: "owner-meeting-token",
            deleted: null,
          },
        ],
      },
    },
  });

  return { host, cohost, eventType, booking };
}

function swapBookingOnNextLookup(bookingId: number, hostId: number) {
  const bookingDelegate = prismock.booking as unknown as BookingDelegate;
  const originalFindUnique = bookingDelegate.findUnique.bind(bookingDelegate);
  let lookups = 0;
  bookingDelegate.findUnique = async (args) => {
    lookups += 1;
    if (lookups > 1) {
      await prismock.attendee.deleteMany({ where: { bookingId } });
      await prismock.attendee.create({
        data: {
          bookingId,
          email: SWAPPED_GUEST_EMAIL,
          name: "Swapped Guest",
          timeZone: "UTC",
          phoneNumber: SWAPPED_GUEST_PHONE,
        },
      });
      await prismock.booking.update({
        where: { id: bookingId },
        data: {
          userPrimaryEmail: SWAPPED_HOST_EMAIL,
          customInputs: { notes: SWAPPED_ANSWER },
        },
      });
      await prismock.user.update({
        where: { id: hostId },
        data: { email: SWAPPED_HOST_EMAIL },
      });
    }
    return originalFindUnique(args);
  };
  restoreFindUnique = () => {
    bookingDelegate.findUnique = originalFindUnique;
  };
}

function expectPayloadWithout(serialized: string, markers: string[]) {
  for (const marker of markers) {
    expect(serialized, `serialized video page data contains ${marker}`).not.toContain(marker);
  }
}

describe("public video booking lookup", () => {
  it("does not send participant contact details or booking answers to an anonymous visitor", async () => {
    const { booking, host } = await seedVideoBooking({ hideOrganizerEmail: true });
    swapBookingOnNextLookup(booking.id, host.id);

    const props = await withAppDirSsr(getVideoMeetingProps)(anonymousContext(BOOKING_UID));

    expect(props.booking.title).toBe(MEETING_TITLE);
    expect(updateMeetingTokenIfExpired).toHaveBeenCalled();
    const serialized = JSON.stringify(props);
    expectPayloadWithout(serialized, CONTACT_MARKERS);
  });

  it("does not send the host email to an anonymous visitor when the event shows the organizer email", async () => {
    await seedVideoBooking({ hideOrganizerEmail: false });

    const props = await withAppDirSsr(getVideoMeetingProps)(anonymousContext(BOOKING_UID));

    expect(props.booking.title).toBe(MEETING_TITLE);
    const serialized = JSON.stringify(props);
    expectPayloadWithout(serialized, [
      HOST_EMAIL,
      USER_PRIMARY_EMAIL,
      COHOST_EMAIL,
      GUEST_ONE_PHONE,
      BOOKING_ANSWER,
    ]);
  });

  it("does not send phone numbers, booking answers, or the host email to a signed-in user when the event hides the organizer email", async () => {
    await seedVideoBooking({ hideOrganizerEmail: true });
    const stranger = await prismock.user.create({
      data: {
        email: STRANGER_EMAIL,
        name: "Signed In Stranger",
        username: "signed-in-stranger",
        metadata: {},
      },
    });

    const props = await withAppDirSsr(getVideoMeetingProps)(
      await contextForSessionUser(BOOKING_UID, stranger)
    );

    expect(props.booking.title).toBe(MEETING_TITLE);
    expect(props.loggedInUserName).toBe("Signed In Stranger");
    const serialized = JSON.stringify(props);
    expectPayloadWithout(serialized, [
      HOST_EMAIL,
      COHOST_EMAIL,
      USER_PRIMARY_EMAIL,
      GUEST_ONE_PHONE,
      GUEST_TWO_PHONE,
      BOOKING_ANSWER,
      BOOKING_METADATA,
    ]);
  });

  it("does not send phone numbers, booking answers, or a hidden host email to a confirmed attendee", async () => {
    const { booking, host } = await seedVideoBooking({ hideOrganizerEmail: true });
    swapBookingOnNextLookup(booking.id, host.id);
    const attendee = await prismock.user.create({
      data: {
        email: GUEST_ONE_EMAIL,
        name: GUEST_ONE_NAME,
        username: "guest-one",
        metadata: {},
      },
    });

    const props = await withAppDirSsr(getVideoMeetingProps)(
      await contextForSessionUser(BOOKING_UID, attendee)
    );

    expect(props.booking.title).toBe(MEETING_TITLE);
    expect(props.loggedInUserName).toBe(GUEST_ONE_NAME);
    expect(props.isLoggedInUserPartOfMeeting).toBe(true);
    const serialized = JSON.stringify(props);
    expectPayloadWithout(serialized, [
      HOST_EMAIL,
      COHOST_EMAIL,
      USER_PRIMARY_EMAIL,
      GUEST_ONE_PHONE,
      GUEST_TWO_PHONE,
      BOOKING_ANSWER,
      BOOKING_METADATA,
      SWAPPED_HOST_EMAIL,
      SWAPPED_GUEST_EMAIL,
      SWAPPED_GUEST_PHONE,
      SWAPPED_ANSWER,
    ]);
  });

  it("does not send the full booking row from the meeting-not-started page", async () => {
    await seedVideoBooking({ hideOrganizerEmail: true });

    const props = await withAppDirSsr(getMeetingNotStartedProps)(anonymousContext(BOOKING_UID));

    expect(props.booking.title).toBe(MEETING_TITLE);
    const serialized = JSON.stringify(props);
    expectPayloadWithout(serialized, [
      HOST_EMAIL,
      USER_PRIMARY_EMAIL,
      GUEST_ONE_EMAIL,
      GUEST_ONE_NAME,
      GUEST_ONE_PHONE,
      GUEST_TWO_EMAIL,
      GUEST_TWO_PHONE,
      BOOKING_ANSWER,
      BOOKING_METADATA,
    ]);
  });
});

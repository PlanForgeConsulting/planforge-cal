import prismock from "@calcom/testing/lib/__mocks__/prisma";
import {
  createBookingScenario,
  getGoogleCalendarCredential,
  getOrganizer,
  getScenarioData,
  mockCalendar,
  TestData,
} from "@calcom/testing/lib/bookingScenario/bookingScenario";
import { sendOrganizerRequestEmail, sendOrganizerRequestReminderEmail } from "@calcom/emails/email-manager";
import { getTestEmails, resetTestEmails } from "@calcom/lib/testEmails";
import { TimeFormat } from "@calcom/lib/timeFormat";
import { distributedTracing } from "@calcom/lib/tracing/factory";
import { BookingStatus } from "@calcom/prisma/enums";
import { setupAndTeardown } from "@calcom/testing/lib/bookingScenario/setupAndTeardown";
import { confirmHandler } from "@calcom/trpc/server/routers/viewer/bookings/confirm.handler";
import type { CalendarEvent, Person } from "@calcom/types/Calendar";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import * as verifyRoute from "../../verify-booking-token/route";
import * as linkRoute from "../route";

/**
 * Mail clients and security gateways request every link in a message.
 * Those requests carry no host session. Confirmation has to stay pending,
 * and a booking the host already turned down has to stay turned down even if
 * the status changes again between the read and the write.
 */

setupAndTeardown();

type RouteHandler = (req: NextRequest, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;

const LINK_PATH = "/api/link";
const VERIFY_PATH = "/api/verify-booking-token";

let restoreQueryRaw: (() => void) | undefined;
let restoreBookingUpdate: (() => void) | undefined;

describe("booking request approval links", () => {
  let calendar: Awaited<ReturnType<typeof mockCalendar>>;

  beforeEach(async () => {
    calendar = await mockCalendar("googlecalendar");
    // Prismock does not run the team-feature SQL. That query returns no rows when the
    // user has no team feature, which is how an unassigned host is treated.
    const originalQueryRaw = prismock.$queryRaw.bind(prismock);
    prismock.$queryRaw = async (...args: unknown[]) => {
      const serialized = JSON.stringify(args);
      if (serialized.includes("TeamFeatures") || serialized.includes("featureId")) {
        return [];
      }
      return originalQueryRaw(...args);
    };
    restoreQueryRaw = () => {
      prismock.$queryRaw = originalQueryRaw;
    };
  });

  afterEach(() => {
    restoreQueryRaw?.();
    restoreBookingUpdate?.();
    restoreQueryRaw = undefined;
    restoreBookingUpdate = undefined;
  });

  test("a fetched default request email does not accept or reject the booking", async () => {
    const pending = await seedPendingRequest();
    const messages = await renderOrganizerRequest(pending.calEvent);

    expect(messages.length).toBeGreaterThan(0);
    const actions = actionTargets(messages[0].html);
    expect(actions.accept.length + actions.reject.length).toBeGreaterThan(0);

    await followGets(actions);

    await expectUnchanged(pending.bookingId, BookingStatus.PENDING, calendar);
  });

  test("a fetched request reminder does not accept or reject, including when the v2 flag is on", async () => {
    const pending = await seedPendingRequest();
    await enableOrganizerRequestEmailV2(pending.organizerId);
    const messages = await renderOrganizerReminder(pending.calEvent);

    expect(messages.length).toBeGreaterThan(0);
    const actions = actionTargets(messages[0].html);
    expect(actions.accept.length + actions.reject.length).toBeGreaterThan(0);

    await followGets(actions);

    await expectUnchanged(pending.bookingId, BookingStatus.PENDING, calendar);
  });

  test("fetching the v2 accept link does not confirm a pending booking", async () => {
    const pending = await seedPendingRequest();
    await enableOrganizerRequestEmailV2(pending.organizerId);
    const messages = await renderOrganizerRequest(pending.calEvent);

    expect(messages.length).toBeGreaterThan(0);
    const actions = actionTargets(messages[0].html);
    expect(actions.accept.length).toBeGreaterThan(0);

    await followGets({ accept: actions.accept, reject: [] });

    await expectUnchanged(pending.bookingId, BookingStatus.PENDING, calendar);
  });

  test("an accept link from the request email cannot accept a booking the host rejected", async () => {
    const pending = await seedPendingRequest();
    const messages = await renderOrganizerRequest(pending.calEvent);
    const actions = actionTargets(messages[0].html);

    await rejectAsHost(pending);
    await expectStatus(pending.bookingId, BookingStatus.REJECTED);

    await followGets({ accept: actions.accept, reject: [] });
    await postAcceptTargets(actions.accept);

    await expectUnchanged(pending.bookingId, BookingStatus.REJECTED, calendar);
  });

  test("the v2 token cannot accept a booking the host rejected", async () => {
    const pending = await seedPendingRequest();
    await enableOrganizerRequestEmailV2(pending.organizerId);
    const messages = await renderOrganizerRequest(pending.calEvent);
    const actions = actionTargets(messages[0].html);

    await rejectAsHost(pending);
    await expectStatus(pending.bookingId, BookingStatus.REJECTED);

    await followGets({ accept: actions.accept, reject: [] });
    await postAcceptTargets(actions.accept);

    await expectUnchanged(pending.bookingId, BookingStatus.REJECTED, calendar);
  });

  test("confirmation does not accept when the booking is rejected before the write", async () => {
    const pending = await seedPendingRequest();
    const messages = await renderOrganizerRequest(pending.calEvent);
    const actions = actionTargets(messages[0].html);
    armRejectionBeforeAcceptWrite(pending.bookingId);

    await followGets({ accept: actions.accept, reject: [] });
    await postAcceptTargets(actions.accept);

    const booking = await prismock.booking.findUniqueOrThrow({
      where: { id: pending.bookingId },
      select: { status: true, references: { select: { id: true } } },
    });
    expect(isAcceptedStatus(booking.status)).toBe(false);
    expect(booking.references).toHaveLength(0);
    expect(calendar.createEventCalls).toHaveLength(0);
  });
});

function armRejectionBeforeAcceptWrite(bookingId: number) {
  const originalUpdate = prismock.booking.update.bind(prismock.booking);
  let armed = true;
  prismock.booking.update = async (args: Parameters<typeof originalUpdate>[0]) => {
    const data = args.data;
    let nextStatus: unknown;
    if (data && typeof data === "object" && "status" in data) {
      nextStatus = data.status;
    }
    if (armed && nextStatus === BookingStatus.ACCEPTED && args.where.id === bookingId) {
      armed = false;
      await originalUpdate({
        where: { id: bookingId },
        data: { status: BookingStatus.REJECTED },
      });
    }
    return originalUpdate(args);
  };
  restoreBookingUpdate = () => {
    prismock.booking.update = originalUpdate;
  };
}

async function seedPendingRequest() {
  const organizerId = 501;
  const bookingId = 801;
  const uid = "pending-request-booking";
  const oneTimePassword = "booking-approval-test-otp";
  const organizer = getOrganizer({
    name: "Host",
    email: "host@example.com",
    id: organizerId,
    username: "host",
    schedules: [TestData.schedules.IstWorkHours],
    credentials: [getGoogleCalendarCredential()],
  });

  await createBookingScenario(
    getScenarioData({
      organizer,
      apps: [TestData.apps["google-calendar"]],
      eventTypes: [
        {
          id: 1,
          slotInterval: 15,
          length: 30,
          requiresConfirmation: true,
          locations: [],
          users: [{ id: organizerId }],
        },
      ],
      bookings: [
        {
          id: bookingId,
          uid,
          eventTypeId: 1,
          userId: organizerId,
          status: BookingStatus.PENDING,
          startTime: "2030-01-02T15:00:00.000Z",
          endTime: "2030-01-02T15:30:00.000Z",
          title: "Intro",
          location: "Office",
          oneTimePassword,
          responses: {
            name: "Booker",
            email: "booker@example.com",
          },
          attendees: [
            {
              email: "booker@example.com",
              name: "Booker",
              timeZone: "Europe/London",
              locale: "en",
            },
          ],
        },
      ],
    })
  );

  const credential = await prismock.credential.findFirstOrThrow({
    where: { userId: organizerId },
    select: { id: true },
  });
  await prismock.destinationCalendar.create({
    data: {
      integration: "google_calendar",
      externalId: "host@example.com",
      primaryEmail: "host@example.com",
      userId: organizerId,
      credentialId: credential.id,
    },
  });
  await prismock.user.update({
    where: { id: organizerId },
    data: {
      uuid: "11111111-1111-4111-8111-111111111111",
      locale: "en",
    },
  });

  const stored = await prismock.booking.findUniqueOrThrow({
    where: { id: bookingId },
    select: { id: true, uid: true, oneTimePassword: true, userId: true },
  });

  return {
    bookingId: stored.id,
    organizerId,
    calEvent: buildCalEvent({
      uid: stored.uid,
      organizerId,
      oneTimePassword: stored.oneTimePassword,
    }),
  };
}

function buildCalEvent(args: {
  uid: string;
  organizerId: number;
  oneTimePassword: string | null;
}): CalendarEvent {
  const translate = ((key: string) => key) as Person["language"]["translate"];
  const language = { translate, locale: "en" };
  return {
    type: "intro",
    title: "Intro",
    startTime: "2030-01-02T15:00:00.000Z",
    endTime: "2030-01-02T15:30:00.000Z",
    uid: args.uid,
    location: "Office",
    requiresConfirmation: true,
    oneTimePassword: args.oneTimePassword,
    organizer: {
      id: args.organizerId,
      name: "Host",
      email: "host@example.com",
      username: "host",
      timeZone: "Europe/London",
      timeFormat: TimeFormat.TWELVE_HOUR,
      language,
    },
    attendees: [
      {
        name: "Booker",
        email: "booker@example.com",
        timeZone: "Europe/London",
        language,
      },
    ],
  };
}

async function enableOrganizerRequestEmailV2(userId: number) {
  await prismock.feature.create({
    data: {
      slug: "organizer-request-email-v2",
      enabled: false,
      description: "v2 organizer request email",
    },
  });
  await prismock.userFeatures.create({
    data: {
      userId,
      featureId: "organizer-request-email-v2",
      enabled: true,
      assignedBy: "test",
    },
  });
}

async function renderOrganizerRequest(calEvent: CalendarEvent) {
  resetTestEmails();
  await sendOrganizerRequestEmail(calEvent);
  return await waitForRenderedEmail();
}

async function renderOrganizerReminder(calEvent: CalendarEvent) {
  resetTestEmails();
  const pendingSend = sendOrganizerRequestReminderEmail(calEvent);
  await pendingSend;
  return await waitForRenderedEmail();
}

async function waitForRenderedEmail() {
  for (let attempt = 0; attempt < 50; attempt++) {
    const emails = getTestEmails();
    if (emails?.length) return emails;
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  }
  throw new Error("Organizer request email was not rendered");
}

type ActionTarget = { url: string; method: "GET" | "POST" };

function actionTargets(html: string): { accept: ActionTarget[]; reject: ActionTarget[] } {
  const accept: ActionTarget[] = [];
  const reject: ActionTarget[] = [];
  const decoded = html.replace(/&amp;/g, "&").replace(/&quot;/g, '"');

  for (const match of decoded.matchAll(/href="([^"]+)"/g)) {
    const url = match[1];
    if (!isApprovalUrl(url)) continue;
    const action = new URL(url).searchParams.get("action");
    const target = { url, method: "GET" as const };
    if (action === "reject") reject.push(target);
    else accept.push(target);
  }

  for (const match of decoded.matchAll(/<form[^>]*action="([^"]+)"[^>]*>/g)) {
    const url = match[1];
    if (!isApprovalUrl(url)) continue;
    const action = new URL(url).searchParams.get("action");
    const target = { url, method: "POST" as const };
    if (action === "accept") accept.push(target);
    else reject.push(target);
  }

  return { accept, reject };
}

function isApprovalUrl(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.pathname.includes(LINK_PATH) || parsed.pathname.includes(VERIFY_PATH);
  } catch {
    return false;
  }
}

async function followGets(actions: { accept: ActionTarget[]; reject: ActionTarget[] }) {
  for (const target of [...actions.accept, ...actions.reject]) {
    await submitApproval(target.url, "GET");
  }
}

async function postAcceptTargets(targets: ActionTarget[]) {
  for (const target of targets) {
    await submitApproval(target.url, "POST");
  }
}

async function submitApproval(url: string, method: "GET" | "POST") {
  const parsed = new URL(url);
  const init: { method: "GET" | "POST"; headers?: { "content-type": string }; body?: string } = { method };
  if (method === "POST") {
    init.headers = { "content-type": "application/x-www-form-urlencoded" };
    init.body = "";
  }
  const request = new NextRequest(parsed, init);
  const ctx = { params: Promise.resolve({}) };
  const handler = handlerFor(parsed.pathname, method);
  if (!handler) return;
  await handler(request, ctx);
}

function handlerFor(pathname: string, method: "GET" | "POST"): RouteHandler | undefined {
  let routeModule: typeof linkRoute | typeof verifyRoute | undefined;
  if (pathname.includes(LINK_PATH)) routeModule = linkRoute;
  else if (pathname.includes(VERIFY_PATH)) routeModule = verifyRoute;
  if (!routeModule) return undefined;

  if (method === "GET") return routeModule.GET;
  if ("POST" in routeModule && typeof routeModule.POST === "function") return routeModule.POST;
  return undefined;
}

async function rejectAsHost(pending: { bookingId: number; organizerId: number }) {
  const user = await prismock.user.findUniqueOrThrow({
    where: { id: pending.organizerId },
    select: {
      id: true,
      uuid: true,
      email: true,
      username: true,
      role: true,
      destinationCalendar: true,
    },
  });

  await confirmHandler({
    ctx: {
      user: {
        id: user.id,
        uuid: user.uuid,
        email: user.email,
        username: user.username ?? "",
        role: user.role,
        destinationCalendar: user.destinationCalendar,
      },
      traceContext: distributedTracing.createTrace("confirm_booking_host_reject"),
    },
    input: {
      bookingId: pending.bookingId,
      confirmed: false,
      reason: "Not a fit",
      emailsEnabled: false,
    },
  });
}

async function expectStatus(bookingId: number, status: BookingStatus) {
  const booking = await prismock.booking.findUniqueOrThrow({
    where: { id: bookingId },
    select: { status: true },
  });
  expect(booking.status).toBe(status);
}

async function expectUnchanged(
  bookingId: number,
  status: BookingStatus,
  calendarMock: Awaited<ReturnType<typeof mockCalendar>>
) {
  const booking = await prismock.booking.findUniqueOrThrow({
    where: { id: bookingId },
    select: { status: true, references: { select: { id: true, type: true } } },
  });
  expect({
    status: booking.status,
    calendarEventsCreated: calendarMock.createEventCalls.length,
    referencesStored: booking.references.length,
  }).toEqual({
    status,
    calendarEventsCreated: 0,
    referencesStored: 0,
  });
}

function isAcceptedStatus(status: string) {
  return status === BookingStatus.ACCEPTED || status === "accepted";
}

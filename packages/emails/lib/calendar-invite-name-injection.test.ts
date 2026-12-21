import getBookingResponsesSchema from "@calcom/features/bookings/lib/getBookingResponsesSchema";
import { getFullName } from "@calcom/features/form-builder/utils";
import { FULL_NAME_LENGTH_MAX_LIMIT } from "@calcom/lib/constants";
import { buildCalendarEvent, buildPerson } from "@calcom/lib/test/builder";
import type { eventTypeBookingFields } from "@calcom/prisma/zod-utils";
import { ZUpdateProfileInputSchema } from "@calcom/trpc/server/routers/viewer/me/updateProfile.schema";
import type { CalendarEvent } from "@calcom/types/Calendar";
import { describe, expect, test } from "vitest";
import type { z } from "zod";
import AttendeeScheduledEmail from "../templates/attendee-scheduled-email";
import OrganizerScheduledEmail from "../templates/organizer-scheduled-email";
import generateIcsString from "./generateIcsString";

const ATTACKER_URL = "https://evil.test/x";
const LEGITIMATE_LOCATION = "Conference Room A";

/**
 * Fits in the profile name length limit and, while names are written through
 * unchanged, becomes its own LOCATION property after ICS unfolding.
 */
const LOCATION_PAYLOAD = `\r\nLOCATION:${ATTACKER_URL}\r\nX:`;

/**
 * Booker names are not length-limited. This becomes a VALARM component inside
 * the event when the name is copied onto an attendee or organizer line.
 */
const ALARM_PAYLOAD = `\r\nBEGIN:VALARM\r\nACTION:AUDIO\r\nTRIGGER:PT0S\r\nEND:VALARM\r\nX:`;

const BOOKING_FIELDS = [
  {
    name: "name",
    type: "name",
    required: true,
  },
  {
    name: "email",
    type: "email",
    required: true,
  },
] as z.infer<typeof eventTypeBookingFields> & z.BRAND<"HAS_SYSTEM_FIELDS">;

type NameResponse = string | { firstName: string; lastName?: string };

function logicalLines(ics: string): string[] {
  return ics
    .replace(/\r\n[ \t]/g, "")
    .replace(/\n[ \t]/g, "")
    .split(/\r\n|\n|\r/);
}

function injectedCalendarLines(lines: string[]): string[] {
  return lines.filter((line) => {
    if (line === "BEGIN:VALARM") return true;
    if (!line.startsWith("LOCATION:")) return false;
    return line.slice("LOCATION:".length).includes(ATTACKER_URL);
  });
}

function calendarEventWithNames({
  attendeeName = "Guest",
  organizerName = "Host",
  teamMemberName,
}: {
  attendeeName?: string;
  organizerName?: string;
  teamMemberName?: string;
}): CalendarEvent {
  const attendee = buildPerson({
    name: attendeeName,
    email: "booker@example.com",
    timeZone: "UTC",
  });
  const organizer = buildPerson({
    name: organizerName,
    email: "host@example.com",
    timeZone: "UTC",
  });
  let team: CalendarEvent["team"];
  if (teamMemberName) {
    team = {
      name: "Scheduling team",
      id: 1,
      members: [
        buildPerson({
          name: teamMemberName,
          email: "member@example.com",
          timeZone: "UTC",
        }),
      ],
    };
  }

  return buildCalendarEvent(
    {
      title: "Intro",
      location: LEGITIMATE_LOCATION,
      startTime: "2026-06-01T15:00:00.000Z",
      endTime: "2026-06-01T15:30:00.000Z",
      attendees: [attendee],
      organizer,
      team,
      iCalUID: "invite-name-injection-test",
      iCalSequence: 0,
    },
    true
  );
}

function linesFromInvite(event: CalendarEvent): string[] | null {
  try {
    const ics = generateIcsString({
      event,
      status: "CONFIRMED",
    });
    if (!ics) return null;
    return logicalLines(ics);
  } catch {
    return null;
  }
}

function expectSafeInvite(lines: string[] | null): void {
  if (!lines) return;
  expect(injectedCalendarLines(lines)).toEqual([]);
  expect(lines.some((line) => line.startsWith(`LOCATION:${LEGITIMATE_LOCATION}`))).toBe(true);
}

class AttendeeInviteProbe extends AttendeeScheduledEmail {
  async inviteLines(): Promise<string[] | null> {
    try {
      const payload = await this.getNodeMailerPayload();
      const icalEvent = payload.icalEvent;
      if (!icalEvent || typeof icalEvent !== "object" || !("content" in icalEvent)) return null;
      const content = icalEvent.content;
      if (typeof content !== "string" || content.length === 0) return null;
      return logicalLines(content);
    } catch {
      return null;
    }
  }

  async getHtml(): Promise<string> {
    return "<html></html>";
  }
}

class OrganizerInviteProbe extends OrganizerScheduledEmail {
  async inviteLines(): Promise<string[] | null> {
    try {
      const payload = await this.getNodeMailerPayload();
      const icalEvent = payload.icalEvent;
      if (!icalEvent || typeof icalEvent !== "object" || !("content" in icalEvent)) return null;
      const content = icalEvent.content;
      if (typeof content !== "string" || content.length === 0) return null;
      return logicalLines(content);
    } catch {
      return null;
    }
  }

  async getHtml(): Promise<string> {
    return "<html></html>";
  }
}

async function attendeeEmailLines(event: CalendarEvent): Promise<string[] | null> {
  const attendee = event.attendees[0];
  if (!attendee) return null;
  return new AttendeeInviteProbe(event, attendee).inviteLines();
}

async function organizerEmailLines(event: CalendarEvent): Promise<string[] | null> {
  return new OrganizerInviteProbe({ calEvent: event }).inviteLines();
}

async function acceptedBookerName(name: NameResponse): Promise<string | null> {
  const schema = getBookingResponsesSchema({
    bookingFields: BOOKING_FIELDS,
    view: "booking",
  });
  const parsed = await schema.safeParseAsync({
    name,
    email: "booker@example.com",
  });
  if (!parsed.success) return null;
  const fullName = getFullName(parsed.data.name);
  if (!fullName) return null;
  return fullName;
}

describe("calendar invite names", () => {
  test("a normal booker and host name keeps the real location and does not add an alarm", async () => {
    const event = calendarEventWithNames({});
    const lines = linesFromInvite(event);
    expect(lines).not.toBeNull();
    expectSafeInvite(lines);
    expectSafeInvite(await attendeeEmailLines(event));
    expectSafeInvite(await organizerEmailLines(event));
  });

  test("a public booking name with a line break cannot add a location or an alarm to the invite", async () => {
    for (const submittedName of [
      LOCATION_PAYLOAD,
      ALARM_PAYLOAD,
      { firstName: LOCATION_PAYLOAD, lastName: "Lee" },
    ]) {
      const fullName = await acceptedBookerName(submittedName);
      if (!fullName) continue;

      const event = calendarEventWithNames({ attendeeName: fullName });
      expectSafeInvite(linesFromInvite(event));
      expectSafeInvite(await attendeeEmailLines(event));
      expectSafeInvite(await organizerEmailLines(event));
    }
  });

  test("a profile display name with a line break cannot add a location to the host invite", () => {
    expect(LOCATION_PAYLOAD.length).toBeLessThanOrEqual(FULL_NAME_LENGTH_MAX_LIMIT);
    const parsed = ZUpdateProfileInputSchema.safeParse({ name: LOCATION_PAYLOAD });
    if (!parsed.success || !parsed.data.name) return;

    const event = calendarEventWithNames({ organizerName: parsed.data.name });
    expectSafeInvite(linesFromInvite(event));
  });

  test("attendee, organizer, and team-member names already on the event cannot add calendar properties", async () => {
    for (const payload of [LOCATION_PAYLOAD, ALARM_PAYLOAD]) {
      const asAttendee = calendarEventWithNames({ attendeeName: payload });
      const asOrganizer = calendarEventWithNames({ organizerName: payload });
      const asTeamMember = calendarEventWithNames({ teamMemberName: payload });

      expectSafeInvite(linesFromInvite(asAttendee));
      expectSafeInvite(linesFromInvite(asOrganizer));
      expectSafeInvite(linesFromInvite(asTeamMember));
      expectSafeInvite(await attendeeEmailLines(asAttendee));
      expectSafeInvite(await organizerEmailLines(asOrganizer));
      expectSafeInvite(await organizerEmailLines(asTeamMember));
    }
  });
});

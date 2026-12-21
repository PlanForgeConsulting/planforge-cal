import type { TFunction } from "i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import "vitest-fetch-mock";

import { MSTeamsLocationType } from "@calcom/app-store/constants";
import { bookingCreateSchemaLegacyPropsForApi } from "@calcom/features/bookings/lib/bookingCreateBodySchema";
import getBookingDataSchema from "@calcom/features/bookings/lib/getBookingDataSchema";
import getBookingDataSchemaForApi from "@calcom/features/bookings/lib/getBookingDataSchemaForApi";
import { getBookingFieldsWithSystemFields } from "@calcom/features/bookings/lib/getBookingFields";
import getBookingResponsesSchema from "@calcom/features/bookings/lib/getBookingResponsesSchema";
import { getCalEventResponses } from "@calcom/features/bookings/lib/getCalEventResponses";
import { getBookingData } from "@calcom/features/bookings/lib/handleNewBooking/getBookingData";
import type { getEventTypeResponse } from "@calcom/features/bookings/lib/handleNewBooking/getEventTypesFromDB";
import { createEvent, updateEvent } from "@calcom/features/calendars/lib/CalendarManager";
import { getFullName } from "@calcom/features/form-builder/utils";
import type { CalendarEvent } from "@calcom/types/Calendar";
import type { CredentialForCalendarServiceWithTenantId } from "@calcom/types/Credential";

const PHISH_URL = "https://booker.example/phish";
const PIXEL_URL = "https://booker.example/pixel.png";
const BOOKER_NAME = `</p><a href="${PHISH_URL}">Confirm this meeting</a>`;
const BOOKER_NOTES = `Please review\n<img src="${PIXEL_URL}" alt="agenda">\n<a href="${PHISH_URL}">Open the brief</a>`;
const FORM_ANSWER = `<a href="${PHISH_URL}">See the answer</a><img src="${PIXEL_URL}">`;
const ATTACKER_URLS = [PHISH_URL, PIXEL_URL];

const translate = ((key: string) => key) as TFunction;

const credential: CredentialForCalendarServiceWithTenantId = {
  id: 1,
  appId: "office365-calendar",
  type: "office365_calendar",
  userId: 11,
  user: { email: "host@example.com" },
  teamId: null,
  key: {
    access_token: "placeholder-access-token",
    expiry_date: Date.now() + 60 * 60 * 1000,
  },
  encryptedKey: null,
  invalid: false,
  delegationCredentialId: null,
  delegatedTo: null,
};

type CapturedRequest = { url: string; method: string; body?: string };

function bookingFields() {
  return getBookingFieldsWithSystemFields({
    bookingFields: [
      {
        name: "agenda",
        type: "textarea",
        label: "Agenda",
        editable: "user",
        required: false,
      },
    ],
    disableGuests: false,
    customInputs: [],
    metadata: {},
  });
}

function eventTypeFor(fields: ReturnType<typeof bookingFields>): getEventTypeResponse {
  return {
    id: 1,
    length: 30,
    bookingFields: fields,
    customInputs: [],
    seatsPerTimeSlot: null,
  } as getEventTypeResponse;
}

function calendarEventFromBooker(input: {
  name: string;
  notes: string | undefined;
  userFieldsResponses: CalendarEvent["userFieldsResponses"];
  responses: CalendarEvent["responses"];
}): CalendarEvent {
  return {
    type: "intro",
    title: "Intro",
    startTime: "2026-01-15T15:00:00.000Z",
    endTime: "2026-01-15T15:30:00.000Z",
    bookerUrl: "https://app.example.com",
    uid: "booking-uid",
    location: MSTeamsLocationType,
    description: null,
    additionalNotes: input.notes,
    userFieldsResponses: input.userFieldsResponses,
    responses: input.responses,
    organizer: {
      id: 11,
      name: "Host",
      email: "host@example.com",
      username: "host",
      timeZone: "UTC",
      language: { translate, locale: "en" },
    },
    attendees: [
      {
        name: input.name,
        email: "booker@example.com",
        timeZone: "UTC",
        language: { translate, locale: "en" },
      },
    ],
  };
}

function decodeAttribute(value: string) {
  return value
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*34;/g, '"')
    .replace(/&apos;|&#0*39;/gi, "'")
    .replace(/&#x0*2f;/gi, "/");
}

/**
 * Outlook renders Graph event bodies as HTML when contentType is html.
 * A booker-controlled URL is active markup when it is an attribute of a tag
 * (a link, an image, or any other element the booker closed the surrounding tags to create).
 * A text body is not HTML, so the same characters are not markup.
 */
function activeAttackerMarkup(contentType: string | undefined, content: string): string | null {
  if (contentType?.toLowerCase() === "text") return null;
  if (contentType?.toLowerCase() !== "html" && contentType) return contentType;

  const tagRe = /<\s*([a-zA-Z][\w:-]*)([^<>]*)>/g;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = tagRe.exec(content))) {
    const attrRe = /([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = attrRe.exec(tagMatch[2]))) {
      const raw = attrMatch[2] ?? attrMatch[3] ?? attrMatch[4];
      if (!raw) continue;
      const value = decodeAttribute(raw).trim();
      for (const url of ATTACKER_URLS) {
        if (value.includes(url)) {
          return `<${tagMatch[1]} ${attrMatch[1]}="${value}">`;
        }
      }
    }
  }
  return null;
}

function capturedRequests(): CapturedRequest[] {
  return fetchMock.mock.calls.map((call) => {
    const input = call[0] as RequestInfo | URL;
    const init = call[1] as RequestInit | undefined;
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (
      init?.method ?? (typeof input !== "string" && !(input instanceof URL) ? input.method : "GET")
    ).toUpperCase();
    const body = typeof init?.body === "string" ? init.body : undefined;
    return { url, method, body };
  });
}

function graphEventBodies(requests: CapturedRequest[]) {
  return requests
    .filter(
      (request) => request.method !== "GET" && request.body && request.url.includes("graph.microsoft.com")
    )
    .map((request) => {
      const payload = JSON.parse(request.body ?? "{}") as {
        body?: { contentType?: string; content?: string };
      };
      return { method: request.method, body: payload.body };
    });
}

async function writeTeamsEvent(event: CalendarEvent) {
  fetchMock.mockReset();
  const graphResponse = async (_input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const payload =
      method === "GET"
        ? {
            isOnlineMeeting: true,
            body: { contentType: "html", content: "<p>Existing Teams meeting details</p>" },
          }
        : { id: "office-event", iCalUId: "ical-uid" };
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  fetchMock.mockImplementation(graphResponse);

  await createEvent(credential, event);
  const created = graphEventBodies(capturedRequests());

  fetchMock.mockReset();
  fetchMock.mockImplementation(graphResponse);

  await updateEvent(credential, event, "office-event", null);
  const updated = graphEventBodies(capturedRequests());

  return { created, updated };
}

function expectNoAttackerMarkup(
  writes: { method: string; body?: { contentType?: string; content?: string } }[]
) {
  expect(writes.length).toBeGreaterThan(0);
  for (const write of writes) {
    const contentType = write.body?.contentType;
    const content = write.body?.content ?? "";
    expect.soft(contentType?.toLowerCase() === "html" || contentType?.toLowerCase() === "text").toBe(true);
    expect.soft(activeAttackerMarkup(contentType, content)).toBeNull();
  }
}

afterEach(() => {
  fetchMock.mockReset();
  vi.clearAllMocks();
});

describe("Outlook Teams event body", () => {
  it("does not render links or images supplied in the booking name, notes, or form answers", async () => {
    const fields = bookingFields();
    const schema = getBookingDataSchema({ view: "booking", bookingFields: fields });
    const bookingData = await getBookingData({
      reqBody: {
        eventTypeId: 1,
        start: "2026-01-15T15:00:00.000Z",
        end: "2026-01-15T15:30:00.000Z",
        timeZone: "UTC",
        language: "en",
        metadata: {},
        responses: {
          name: BOOKER_NAME,
          email: "booker@example.com",
          notes: BOOKER_NOTES,
          agenda: FORM_ANSWER,
          location: { value: MSTeamsLocationType, optionValue: "" },
        },
      },
      eventType: eventTypeFor(fields),
      schema,
    });

    const parsedResponses = await getBookingResponsesSchema({
      bookingFields: fields,
      view: "booking",
    }).parseAsync({
      name: BOOKER_NAME,
      email: "booker@example.com",
      notes: BOOKER_NOTES,
      agenda: FORM_ANSWER,
      location: { value: MSTeamsLocationType, optionValue: "" },
    });
    const { userFieldsResponses, responses } = getCalEventResponses({
      bookingFields: fields,
      responses: parsedResponses,
    });

    const event = calendarEventFromBooker({
      name: getFullName(bookingData.name),
      notes: bookingData.notes,
      userFieldsResponses: bookingData.calEventUserFieldsResponses ?? userFieldsResponses,
      responses: bookingData.calEventResponses ?? responses,
    });

    const writes = await writeTeamsEvent(event);
    expectNoAttackerMarkup(writes.created);
    expectNoAttackerMarkup(writes.updated);
  });

  it("does not render links or images supplied through the legacy booking name and notes", async () => {
    const fields = bookingFields();
    const legacyBody = {
      email: "booker@example.com",
      name: BOOKER_NAME,
      notes: BOOKER_NOTES,
      location: MSTeamsLocationType,
      customInputs: [{ label: "Agenda", value: FORM_ANSWER }],
    };
    const parsedLegacy = bookingCreateSchemaLegacyPropsForApi.parse(legacyBody);
    const schema = getBookingDataSchemaForApi({ view: "booking", bookingFields: fields });
    const bookingData = await getBookingData({
      reqBody: {
        eventTypeId: 1,
        start: "2026-01-15T15:00:00.000Z",
        end: "2026-01-15T15:30:00.000Z",
        timeZone: "UTC",
        language: "en",
        metadata: {},
        ...parsedLegacy,
      },
      eventType: eventTypeFor(fields),
      schema,
    });

    const event = calendarEventFromBooker({
      name: getFullName(bookingData.name),
      notes: bookingData.notes,
      userFieldsResponses: bookingData.calEventUserFieldsResponses ?? null,
      responses: bookingData.calEventResponses ?? null,
    });

    const writes = await writeTeamsEvent(event);
    expectNoAttackerMarkup(writes.created);
    expectNoAttackerMarkup(writes.updated);
  });
});

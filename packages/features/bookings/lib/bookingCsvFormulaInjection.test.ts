import { getLocationValueForDB } from "@calcom/app-store/locations";
import getBookingResponsesSchema from "@calcom/features/bookings/lib/getBookingResponsesSchema";
import { getEventName } from "@calcom/features/eventtypes/lib/eventNaming";
import { getFullName } from "@calcom/features/form-builder/utils";
import { objectsToCsv } from "@calcom/lib/csvUtils";
import type { eventTypeBookingFields } from "@calcom/prisma/zod-utils";
import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import type { z } from "zod";

const FORMULA_PREFIX = /^=|^\+|^-|^@|^\t|^\r/;
const HYPERLINK_PAYLOAD = '=HYPERLINK("https://example.invalid","n")';
const COMMAND_PAYLOAD = "=cmd|' /C calc'!A0";

const bookingFields = [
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
  {
    name: "location",
    type: "radioInput",
    required: false,
    optionsInputs: {
      somewhereElse: {
        type: "text",
        required: true,
        placeholder: "",
      },
      attendeeInPerson: {
        type: "address",
        required: true,
        placeholder: "",
      },
    },
  },
] as z.infer<typeof eventTypeBookingFields> & z.BRAND<"HAS_SYSTEM_FIELDS">;

const translate = ((key: string, options?: { eventName?: string; host?: string; attendeeName?: string }) => {
  if (key === "event_between_users") {
    return `${options?.eventName} between ${options?.host} and ${options?.attendeeName}`;
  }
  return key;
}) as unknown as TFunction;

function parseCsv(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < csv.length; i++) {
    const char = csv[i];
    if (inQuotes) {
      if (char === '"') {
        if (csv[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
      continue;
    }
    if (char === ",") {
      row.push(field);
      field = "";
      continue;
    }
    if (char === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      continue;
    }
    if (char === "\r" && csv[i + 1] === "\n") {
      continue;
    }
    field += char;
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows;
}

function expectNeutralized(cell: string, payload: string) {
  expect(cell.startsWith("'")).toBe(true);
  expect(cell.slice(1)).toBe(payload);
  expect(FORMULA_PREFIX.test(cell)).toBe(false);
}

/**
 * Same columns as BookingsCsvDownload.transformBookingToCsv. The component joins
 * attendee names and emails with "; " and passes the rows to downloadAsCsv, which
 * writes them with objectsToCsv.
 */
function bookingExportCsv(row: {
  uid: string;
  title: string;
  status: string;
  attendeeNames: string[];
  emails: string[];
  eventTypeTitle: string;
  location: string;
}) {
  return objectsToCsv([
    {
      booking_uid: row.uid,
      title: row.title,
      status: row.status,
      attendee_name: row.attendeeNames.join("; "),
      email: row.emails.join("; "),
      event_type: row.eventTypeTitle,
      location: row.location,
    },
  ]);
}

describe("booking export formula injection", () => {
  it("accepts a booker formula name and free-text location and writes them as spreadsheet formulas", async () => {
    const schema = getBookingResponsesSchema({
      bookingFields,
      view: "booking",
    });
    const parsed = await schema.parseAsync({
      name: COMMAND_PAYLOAD,
      email: "booker@example.com",
      location: {
        value: "somewhereElse",
        optionValue: HYPERLINK_PAYLOAD,
      },
    });

    const attendeeName = getFullName(parsed.name);
    expect(attendeeName).toBe(COMMAND_PAYLOAD);

    const locationValue = parsed.location?.optionValue || parsed.location?.value || "";
    const { bookingLocation } = getLocationValueForDB(locationValue, [{ type: "somewhereElse" }]);
    expect(bookingLocation).toBe(HYPERLINK_PAYLOAD);

    const title = getEventName({
      attendeeName,
      eventType: "30 min",
      eventName: "{Scheduler}",
      host: "Organizer",
      location: bookingLocation,
      eventDuration: 30,
      bookingFields: parsed,
      t: translate,
    });
    expect(title).toBe(COMMAND_PAYLOAD);

    const csv = bookingExportCsv({
      uid: "booking-uid",
      title,
      status: "accepted",
      attendeeNames: [attendeeName],
      emails: [parsed.email],
      eventTypeTitle: "30 min",
      location: bookingLocation,
    });
    const [, data] = parseCsv(csv);

    expect(data[0]).toBe("booking-uid");
    expectNeutralized(data[1], COMMAND_PAYLOAD);
    expect(data[2]).toBe("accepted");
    expectNeutralized(data[3], COMMAND_PAYLOAD);
    expect(data[4]).toBe("booker@example.com");
    expect(data[5]).toBe("30 min");
    expectNeutralized(data[6], HYPERLINK_PAYLOAD);
  });

  it("accepts a split first name that starts with a formula and exports that full name", async () => {
    const schema = getBookingResponsesSchema({
      bookingFields: bookingFields.map((field) =>
        field.name === "name" ? { ...field, variant: "firstAndLastName" } : field
      ) as typeof bookingFields,
      view: "booking",
    });
    const parsed = await schema.parseAsync({
      name: { firstName: COMMAND_PAYLOAD, lastName: "Lee" },
      email: "+1+1@example.com",
    });
    const attendeeName = getFullName(parsed.name);
    expect(attendeeName).toBe(`${COMMAND_PAYLOAD} Lee`);

    const csv = bookingExportCsv({
      uid: "booking-uid",
      title: "30 min between Organizer and guest",
      status: "accepted",
      attendeeNames: [attendeeName, "Alice"],
      emails: [String(parsed.email)],
      eventTypeTitle: "30 min",
      location: "integrations:daily",
    });
    const [, data] = parseCsv(csv);

    expectNeutralized(data[3], `${COMMAND_PAYLOAD} Lee; Alice`);
    expectNeutralized(data[4], "+1+1@example.com");
    expect(data[1]).toBe("30 min between Organizer and guest");
    expect(data[6]).toBe("integrations:daily");
  });

  it("keeps an in-person address that starts with a formula in the location column", async () => {
    const schema = getBookingResponsesSchema({
      bookingFields,
      view: "booking",
    });
    const parsed = await schema.parseAsync({
      name: "Booker",
      email: "booker@example.com",
      location: {
        value: "attendeeInPerson",
        optionValue: HYPERLINK_PAYLOAD,
      },
    });
    const locationValue = parsed.location?.optionValue || parsed.location?.value || "";
    const { bookingLocation } = getLocationValueForDB(locationValue, [{ type: "attendeeInPerson" }]);
    expect(bookingLocation).toBe(HYPERLINK_PAYLOAD);

    const csv = bookingExportCsv({
      uid: "booking-uid",
      title: "30 min between Organizer and Booker",
      status: "accepted",
      attendeeNames: ["Booker"],
      emails: ["booker@example.com"],
      eventTypeTitle: "30 min",
      location: bookingLocation,
    });
    const [, data] = parseCsv(csv);

    expect(data[3]).toBe("Booker");
    expectNeutralized(data[6], HYPERLINK_PAYLOAD);
  });

  it("leaves the default event title as text when it does not start with a formula", () => {
    const title = getEventName({
      attendeeName: COMMAND_PAYLOAD,
      eventType: "30 min",
      eventName: null,
      host: "Organizer",
      location: "integrations:daily",
      eventDuration: 30,
      bookingFields: { name: COMMAND_PAYLOAD },
      t: translate,
    });
    expect(title).toBe(`30 min between Organizer and ${COMMAND_PAYLOAD}`);

    const csv = bookingExportCsv({
      uid: "booking-uid",
      title,
      status: "accepted",
      attendeeNames: [COMMAND_PAYLOAD],
      emails: ["booker@example.com"],
      eventTypeTitle: "30 min",
      location: "integrations:daily",
    });
    const [, data] = parseCsv(csv);

    expect(data[1]).toBe(title);
    expect(FORMULA_PREFIX.test(data[1])).toBe(false);
    expectNeutralized(data[3], COMMAND_PAYLOAD);
  });
});

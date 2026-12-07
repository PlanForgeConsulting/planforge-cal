// Any site can open or frame a public booking page, so booking events posted to another window are reduced
// to an allowlist. Host email, form responses, phone numbers, booking ids, video call URLs and credentials
// must never be added here.
const LIGHTWEIGHT_BOOKING_FIELDS = [
  "uid",
  "title",
  "startTime",
  "endTime",
  "eventTypeId",
  "status",
  "paymentRequired",
  "isRecurring",
] as const;

const EVENT_TYPE_FIELDS = ["id", "slug", "title", "length"] as const;

const ORGANIZER_FIELDS = ["name", "timeZone"] as const;

const RECURRING_BOOKING_FIELDS = ["startTime", "endTime"] as const;

const LIGHTWEIGHT_BOOKING_EVENTS = new Set([
  "bookingSuccessfulV2",
  "rescheduleBookingSuccessfulV2",
  "dryRunBookingSuccessfulV2",
  "dryRunRescheduleBookingSuccessfulV2",
]);

const FULL_BOOKING_EVENTS = new Set(["bookingSuccessful", "rescheduleBookingSuccessful"]);

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") {
    return {};
  }
  return value as Record<string, unknown>;
}

function pickFields(source: unknown, fields: readonly string[]): Record<string, unknown> {
  const record = asRecord(source);
  const picked: Record<string, unknown> = {};
  for (const field of fields) {
    if (field in record) {
      picked[field] = record[field];
    }
  }
  return picked;
}

function pickLightweightBooking(source: unknown): Record<string, unknown> {
  const picked = pickFields(source, LIGHTWEIGHT_BOOKING_FIELDS);
  const allBookings = asRecord(source).allBookings;
  if (Array.isArray(allBookings)) {
    picked.allBookings = allBookings.map((booking) => pickFields(booking, RECURRING_BOOKING_FIELDS));
  }
  return picked;
}

export function getCrossWindowSafeEventData(type: string, data: unknown): unknown {
  if (LIGHTWEIGHT_BOOKING_EVENTS.has(type)) {
    return pickLightweightBooking(data);
  }

  const record = asRecord(data);

  if (FULL_BOOKING_EVENTS.has(type)) {
    return {
      booking: pickFields(record.booking, LIGHTWEIGHT_BOOKING_FIELDS),
      eventType: pickFields(record.eventType, EVENT_TYPE_FIELDS),
      date: record.date,
      duration: record.duration,
      organizer: pickFields(record.organizer, ORGANIZER_FIELDS),
      confirmed: record.confirmed,
    };
  }

  if (type === "bookingCancelled") {
    return {
      booking: pickFields(record.booking, LIGHTWEIGHT_BOOKING_FIELDS),
      eventType: pickFields(record.eventType, EVENT_TYPE_FIELDS),
      organizer: pickFields(record.organizer, ORGANIZER_FIELDS),
    };
  }

  return data;
}

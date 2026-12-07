import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { SdkActionManager } from "../sdk-action-manager";

/**
 * Placeholders for booking fields the embed forwards to its parent.
 * Not live credentials.
 */
const HOST_EMAIL = "host-secret@example.com";
const FORM_ANSWER = "secret-company-answer";
const SMS_REMINDER_NUMBER = "+15551230001";
const VIDEO_CALL_URL = "https://meet.example.test/secret-room-token";
const BOOKING_ID = 48291033;
const ONE_TIME_PASSWORD = "placeholder-one-time-password";

const BOOKING_SECRETS = [
  HOST_EMAIL,
  FORM_ANSWER,
  SMS_REMINDER_NUMBER,
  VIDEO_CALL_URL,
  String(BOOKING_ID),
  ONE_TIME_PASSWORD,
];

type ParentCall = {
  message: unknown;
  targetOrigin: string;
};

const parentCalls: ParentCall[] = [];

function assertParentLearnsNothing(secrets: readonly string[]) {
  for (const call of parentCalls) {
    expect(call.targetOrigin).not.toBe("*");
    const serialized = JSON.stringify(call.message);
    for (const secret of secrets) {
      expect(serialized).not.toContain(secret);
    }
  }
}

let sdkActionManager: SdkActionManager | null = null;

beforeAll(async () => {
  const parent = {
    postMessage(message: unknown, targetOrigin: string) {
      parentCalls.push({ message, targetOrigin });
    },
  };
  Object.defineProperty(window, "parent", {
    configurable: true,
    get: () => parent,
  });
  Object.defineProperty(window, "top", {
    configurable: true,
    get: () => ({}),
  });

  if (window.top === window || window.parent === window) {
    throw new Error("This window is still top-level, so the embed parent listener will not attach");
  }

  const embed = await import("../../embed-iframe");
  sdkActionManager = embed.sdkActionManager;
});

beforeEach(() => {
  parentCalls.length = 0;
});

function bookingPayload() {
  return {
    booking: {
      id: BOOKING_ID,
      uid: "booking-uid-placeholder",
      userPrimaryEmail: HOST_EMAIL,
      smsReminderNumber: SMS_REMINDER_NUMBER,
      responses: { notes: FORM_ANSWER },
      videoCallUrl: VIDEO_CALL_URL,
      oneTimePassword: ONE_TIME_PASSWORD,
      user: { email: null, name: "Host", timeZone: "Europe/London" },
    },
    eventType: { id: 7 },
    date: "2026-12-07T15:00:00.000Z",
    duration: 30,
    organizer: {
      name: "Host",
      email: HOST_EMAIL,
      timeZone: "Europe/London",
    },
    confirmed: true,
  };
}

describe("embed parent messages for booking events", () => {
  it("attaches the parent forwarder because this document is framed", () => {
    expect(sdkActionManager).not.toBeNull();
  });

  it("does not post bookingSuccessful to the embedding parent with a wildcard origin", () => {
    sdkActionManager?.fire("bookingSuccessful", bookingPayload());
    assertParentLearnsNothing(BOOKING_SECRETS);
  });

  it("does not post rescheduleBookingSuccessful to the embedding parent with a wildcard origin", () => {
    sdkActionManager?.fire("rescheduleBookingSuccessful", bookingPayload());
    assertParentLearnsNothing(BOOKING_SECRETS);
  });

  it("does not post bookingCancelled to the embedding parent with a wildcard origin", () => {
    const payload = bookingPayload();
    sdkActionManager?.fire("bookingCancelled", {
      booking: payload.booking,
      eventType: payload.eventType,
      organizer: payload.organizer,
    });
    assertParentLearnsNothing(BOOKING_SECRETS);
  });

  it("does not post a booking video URL to the embedding parent with a wildcard origin", () => {
    sdkActionManager?.fire("bookingSuccessfulV2", {
      uid: "booking-uid-placeholder",
      title: "Intro",
      startTime: "2026-12-07T15:00:00.000Z",
      endTime: "2026-12-07T15:30:00.000Z",
      eventTypeId: 7,
      status: "ACCEPTED",
      paymentRequired: false,
      isRecurring: false,
      videoCallUrl: VIDEO_CALL_URL,
    });
    assertParentLearnsNothing([VIDEO_CALL_URL, HOST_EMAIL]);
  });
});

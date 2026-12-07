import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({
  useRouter: () => ({
    push: vi.fn(),
    replace: vi.fn(),
  }),
  useSearchParams: () => new URLSearchParams(),
  useParams: () => ({}),
  usePathname: () => "/host/intro",
}));

import { sdkActionManager } from "@calcom/embed-core/embed-iframe";
import {
  BookerStoreProvider,
  useBookerStoreContext,
} from "@calcom/features/bookings/Booker/BookerStoreProvider";
import type { UseBookingFormReturnType } from "@calcom/features/bookings/Booker/hooks/useBookingForm";
import type { GetBookingType } from "@calcom/features/bookings/lib/get-booking";
import { BookingStatus } from "@calcom/prisma/enums";

import "@calcom/app-store/BookingPageTagManager";

import type { IUseBookings } from "@calcom/web/modules/bookings/hooks/useBookings";
import { useBookings } from "@calcom/web/modules/bookings/hooks/useBookings";

vi.mock("@calcom/lib/hooks/useCompatSearchParams", () => ({
  useCompatSearchParams: () => new URLSearchParams(),
}));

vi.mock("@calcom/features/bookings/lib/create-booking", () => ({
  createBooking: vi.fn(),
}));

import { createBooking } from "@calcom/features/bookings/lib/create-booking";

/**
 * Values the booking API returns to the booker page and that the success
 * event then forwards. They are placeholders, not live credentials.
 * user.email is null because RegularBookingService strips that field; the
 * host address still travels on userPrimaryEmail.
 */
const HOST_EMAIL = "host-secret@example.com";
const BOOKER_EMAIL = "booker-secret@example.com";
const FORM_ANSWER = "secret-company-answer";
const SMS_REMINDER_NUMBER = "+15551230001";
const ATTENDEE_PHONE = "+15551230002";
const VIDEO_CALL_URL = "https://meet.example.test/secret-room-token";
const BOOKING_ID = 48291033;
const ONE_TIME_PASSWORD = "placeholder-one-time-password";

const BOOKING_SECRETS = [
  HOST_EMAIL,
  BOOKER_EMAIL,
  FORM_ANSWER,
  SMS_REMINDER_NUMBER,
  ATTENDEE_PHONE,
  VIDEO_CALL_URL,
  String(BOOKING_ID),
  ONE_TIME_PASSWORD,
];

type OpenerCall = {
  message: unknown;
  targetOrigin: string;
};

const openerCalls: OpenerCall[] = [];

function installOpener() {
  const opener = {
    postMessage(message: unknown, targetOrigin: string) {
      openerCalls.push({ message, targetOrigin });
    },
  };
  Object.defineProperty(window, "opener", {
    configurable: true,
    writable: true,
    value: opener,
  });
}

function clearOpener() {
  openerCalls.length = 0;
  Object.defineProperty(window, "opener", {
    configurable: true,
    writable: true,
    value: null,
  });
}

/**
 * A message that leaves the booking page must not use a wildcard target, and
 * must not carry the host address, form answers, phone numbers, booking id,
 * video URL, or the booking one-time password.
 * Sending nothing to the opener satisfies this.
 */
function assertOpenerLearnsNothing(secrets: readonly string[]) {
  for (const call of openerCalls) {
    expect(call.targetOrigin).not.toBe("*");
    const serialized = JSON.stringify(call.message);
    for (const secret of secrets) {
      expect(serialized).not.toContain(secret);
    }
  }
}

function apiBooking(overrides: Record<string, unknown> = {}) {
  return {
    id: BOOKING_ID,
    uid: "booking-uid-placeholder",
    title: "Intro",
    startTime: "2026-12-07T15:00:00.000Z",
    endTime: "2026-12-07T15:30:00.000Z",
    status: BookingStatus.ACCEPTED,
    eventTypeId: 7,
    paymentRequired: false,
    isDryRun: false,
    userPrimaryEmail: HOST_EMAIL,
    smsReminderNumber: SMS_REMINDER_NUMBER,
    responses: {
      name: "Booker",
      email: BOOKER_EMAIL,
      notes: FORM_ANSWER,
    },
    videoCallUrl: VIDEO_CALL_URL,
    oneTimePassword: ONE_TIME_PASSWORD,
    user: {
      name: "Host",
      email: null,
      timeZone: "Europe/London",
    },
    attendees: [
      {
        name: "Booker",
        email: BOOKER_EMAIL,
        phoneNumber: ATTENDEE_PHONE,
      },
    ],
    ...overrides,
  };
}

function successEventPayload(booking: ReturnType<typeof apiBooking> = apiBooking()) {
  return {
    booking,
    eventType: { id: 7, slug: "intro" },
    date: String(booking.startTime),
    duration: 30,
    organizer: {
      name: "Host",
      email: booking.userPrimaryEmail || booking.user.email || "Email-less",
      timeZone: booking.user.timeZone || "Europe/London",
    },
    confirmed: booking.status !== BookingStatus.PENDING,
  };
}

function lightweightEventPayload(booking: ReturnType<typeof apiBooking>, isRecurring: boolean) {
  return {
    uid: booking.uid,
    title: booking.title,
    startTime: booking.startTime,
    endTime: booking.endTime,
    eventTypeId: booking.eventTypeId,
    status: booking.status,
    paymentRequired: booking.paymentRequired,
    isRecurring,
    videoCallUrl: booking.videoCallUrl,
  };
}

const eventData = {
  id: 7,
  slug: "intro",
  subsetOfHosts: [],
  requiresConfirmation: false,
  isDynamic: false,
  metadata: {},
  forwardParamsSuccessRedirect: false,
  successRedirectUrl: "",
  length: 30,
  recurringEvent: null,
  schedulingType: null,
  subsetOfUsers: [
    {
      name: "Host",
      username: "host",
      avatarUrl: "",
      weekStart: "Monday",
      profile: { id: 1 },
      bookerUrl: "https://app.example.test/host",
    },
  ],
} as IUseBookings["event"]["data"];

const bookingForm = {
  getValues: (name?: string) => {
    if (name === "responses.name") return "Booker";
    if (name === "responses.email") return BOOKER_EMAIL;
    return {
      responses: {
        name: "Booker",
        email: BOOKER_EMAIL,
        notes: FORM_ANSWER,
      },
    };
  },
  clearErrors: () => undefined,
  setError: () => undefined,
} as UseBookingFormReturnType["bookingForm"];

function HookWrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return (
    <QueryClientProvider client={queryClient}>
      <BookerStoreProvider>{children}</BookerStoreProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  clearOpener();
  installOpener();
  window.history.replaceState(null, "", "/host/intro?slot=2026-12-07T15:00:00.000Z");
  vi.mocked(createBooking).mockReset();
});

describe("booking page opener messages", () => {
  it("requires an sdk action manager so the booking page listener is attached", () => {
    expect(sdkActionManager).not.toBeNull();
  });

  it("does not post bookingSuccessful to an arbitrary opener", () => {
    sdkActionManager?.fire("bookingSuccessful", successEventPayload());
    assertOpenerLearnsNothing(BOOKING_SECRETS);
  });

  it("does not post rescheduleBookingSuccessful to an arbitrary opener", () => {
    sdkActionManager?.fire("rescheduleBookingSuccessful", successEventPayload());
    assertOpenerLearnsNothing(BOOKING_SECRETS);
  });

  it("does not post bookingCancelled to an arbitrary opener", () => {
    const booking = apiBooking();
    sdkActionManager?.fire("bookingCancelled", {
      booking,
      eventType: { id: 7 },
      organizer: {
        name: "Host",
        email: booking.userPrimaryEmail || booking.user.email || "Email-less",
        timeZone: booking.user.timeZone,
      },
    });
    assertOpenerLearnsNothing(BOOKING_SECRETS);
  });

  it("does not post the lightweight booking success events with a video URL to an arbitrary opener", () => {
    const booking = apiBooking();
    const payload = lightweightEventPayload(booking, false);
    sdkActionManager?.fire("bookingSuccessfulV2", payload);
    sdkActionManager?.fire("rescheduleBookingSuccessfulV2", payload);
    sdkActionManager?.fire("dryRunBookingSuccessfulV2", payload);
    sdkActionManager?.fire("dryRunRescheduleBookingSuccessfulV2", payload);
    assertOpenerLearnsNothing([VIDEO_CALL_URL, HOST_EMAIL, FORM_ANSWER, SMS_REMINDER_NUMBER]);
  });

  it("does not post a recurring booking video URL to an arbitrary opener", () => {
    sdkActionManager?.fire("bookingSuccessfulV2", {
      ...lightweightEventPayload(apiBooking(), true),
      allBookings: [{ startTime: "2026-12-07T15:00:00.000Z", endTime: "2026-12-07T15:30:00.000Z" }],
    });
    assertOpenerLearnsNothing([VIDEO_CALL_URL]);
  });
});

describe("useBookings forwards the create-booking response through the opener", () => {
  it("does not disclose a completed booking to the page that opened the booker", async () => {
    vi.mocked(createBooking).mockResolvedValue(apiBooking());
    if (!sdkActionManager) {
      throw new Error("sdkActionManager was not created");
    }
    const fire = vi.spyOn(sdkActionManager, "fire");

    const { result } = renderHook(
      () =>
        useBookings({
          event: { data: eventData },
          bookingForm,
          metadata: {},
        }),
      { wrapper: HookWrapper }
    );

    await act(async () => {
      result.current.handleBookEvent();
    });

    await waitFor(() => {
      expect(fire).toHaveBeenCalledWith("bookingSuccessful", expect.anything());
    });

    assertOpenerLearnsNothing(BOOKING_SECRETS);
    fire.mockRestore();
  });

  it("does not disclose a rescheduled booking to the page that opened the booker", async () => {
    vi.mocked(createBooking).mockResolvedValue(apiBooking());
    if (!sdkActionManager) {
      throw new Error("sdkActionManager was not created");
    }
    const fire = vi.spyOn(sdkActionManager, "fire");

    const { result } = renderHook(
      () => {
        const setRescheduleUid = useBookerStoreContext((state) => state.setRescheduleUid);
        const setBookingData = useBookerStoreContext((state) => state.setBookingData);
        const bookings = useBookings({
          event: { data: eventData },
          bookingForm,
          metadata: {},
        });
        return { setRescheduleUid, setBookingData, handleBookEvent: bookings.handleBookEvent };
      },
      { wrapper: HookWrapper }
    );

    act(() => {
      result.current.setRescheduleUid("previous-booking-uid");
      result.current.setBookingData({
        uid: "previous-booking-uid",
        startTime: "2026-12-01T15:00:00.000Z",
        attendees: [],
      } as GetBookingType);
    });

    await act(async () => {
      result.current.handleBookEvent();
    });

    await waitFor(() => {
      expect(fire).toHaveBeenCalledWith("rescheduleBookingSuccessful", expect.anything());
    });

    assertOpenerLearnsNothing(BOOKING_SECRETS);
    fire.mockRestore();
  });

  it("does not disclose a dry-run video URL to the page that opened the booker", async () => {
    vi.mocked(createBooking).mockResolvedValue(
      apiBooking({
        isDryRun: true,
        userPrimaryEmail: null,
      })
    );
    if (!sdkActionManager) {
      throw new Error("sdkActionManager was not created");
    }
    const fire = vi.spyOn(sdkActionManager, "fire");

    const { result } = renderHook(
      () =>
        useBookings({
          event: { data: eventData },
          bookingForm,
          metadata: {},
          isBookingDryRun: true,
        }),
      { wrapper: HookWrapper }
    );

    await act(async () => {
      result.current.handleBookEvent();
    });

    await waitFor(() => {
      expect(fire).toHaveBeenCalledWith("dryRunBookingSuccessfulV2", expect.anything());
    });

    assertOpenerLearnsNothing([VIDEO_CALL_URL, HOST_EMAIL, FORM_ANSWER, SMS_REMINDER_NUMBER]);
    fire.mockRestore();
  });
});

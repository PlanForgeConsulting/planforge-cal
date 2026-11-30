import { Injectable } from "@nestjs/common";
import type { AuthOptionalUser } from "@/modules/auth/decorators/get-optional-user/get-optional-user.decorator";
import type { ApiAuthGuardUser } from "@/modules/auth/strategies/api-auth/api-auth.strategy";
import { EventTypeAccessService } from "@/modules/event-types/services/event-type-access.service";
import { PrismaReadService } from "@/modules/prisma/prisma-read.service";

type BookingOwnership = { userId: number | null; eventTypeId: number | null };

type LegacyBookingDetails = {
  user: { email: string } | null;
  userPrimaryEmail: string | null;
  smsReminderNumber: string | null;
  customInputs: unknown;
  responses: Record<string, unknown>;
  location: string | null;
  cancelledBy: string | null;
  rescheduledBy: string | null;
  attendees: { email: string; phoneNumber: string | null }[];
  seatsReferences: unknown[];
  tracking: unknown;
  assignmentReason: unknown[];
};

type BookingForRescheduleDetails = {
  smsReminderNumber: string | null;
  customInputs: unknown;
  responses: Record<string, unknown>;
  location: string | null;
  attendees: { bookingSeat: { data: unknown; metadata: unknown } | null }[];
};

// Fields a caller holding only the booking uid already sees in the attendee list or calendar invite.
const SHAREABLE_RESPONSE_FIELDS = ["name", "email", "displayEmail", "guests", "displayGuests"];

// When the attendee picks one of these, the booking location is the attendee's own phone number or address.
const ATTENDEE_SUPPLIED_LOCATION_TYPES = new Set(["phone", "attendeeInPerson", "somewhereElse"]);

export function getShareableResponses(responses: unknown): Record<string, unknown> {
  if (!responses || typeof responses !== "object") return {};
  const source = responses as Record<string, unknown>;
  const shareable: Record<string, unknown> = {};
  for (const field of SHAREABLE_RESPONSE_FIELDS) {
    if (field in source) shareable[field] = source[field];
  }
  return shareable;
}

export function hasAttendeeSuppliedLocation(responses: unknown): boolean {
  if (!responses || typeof responses !== "object") return false;
  const location = (responses as Record<string, unknown>).location;
  if (!location || typeof location !== "object") return false;
  const locationType = (location as Record<string, unknown>).value;
  return typeof locationType === "string" && ATTENDEE_SUPPLIED_LOCATION_TYPES.has(locationType);
}

export function withoutHostEmail(
  email: string | null | undefined,
  hostEmails: (string | null | undefined)[]
): string | undefined {
  if (!email) return undefined;
  const normalizedEmail = email.toLowerCase();
  return hostEmails.some((hostEmail) => hostEmail?.toLowerCase() === normalizedEmail) ? undefined : email;
}

@Injectable()
export class BookingDetailsAccessService {
  constructor(
    private readonly eventTypeAccessService: EventTypeAccessService,
    private readonly dbRead: PrismaReadService
  ) {}

  /**
   * Contact details and form answers are only for the booking host and the event type's owners and admins.
   * Every booking passed in must pass, so callers must check exactly the bookings they return.
   */
  async canViewContactDetails(authUser: AuthOptionalUser, bookings: BookingOwnership[]): Promise<boolean> {
    if (!authUser || !bookings.length) return false;
    if (authUser.isSystemAdmin) return true;

    const eventTypeAccess = new Map<number, boolean>();
    for (const booking of bookings) {
      if (booking.userId === authUser.id) continue;
      if (!booking.eventTypeId) return false;

      let hasEventTypeAccess = eventTypeAccess.get(booking.eventTypeId);
      if (hasEventTypeAccess === undefined) {
        hasEventTypeAccess = await this.isEventTypeAdminOrOwner(authUser, booking.eventTypeId);
        eventTypeAccess.set(booking.eventTypeId, hasEventTypeAccess);
      }
      if (!hasEventTypeAccess) return false;
    }
    return true;
  }

  withholdLegacyBookingDetails<T extends LegacyBookingDetails>(booking: T): T {
    const hostEmails = [booking.user?.email, booking.userPrimaryEmail];
    return {
      ...booking,
      user: booking.user ? { ...booking.user, email: "" } : booking.user,
      userPrimaryEmail: null,
      smsReminderNumber: null,
      customInputs: null,
      responses: getShareableResponses(booking.responses),
      location: hasAttendeeSuppliedLocation(booking.responses) ? null : booking.location,
      cancelledBy: withoutHostEmail(booking.cancelledBy, hostEmails) ?? null,
      rescheduledBy: withoutHostEmail(booking.rescheduledBy, hostEmails) ?? null,
      attendees: booking.attendees.map((attendee) => ({ ...attendee, phoneNumber: null })),
      seatsReferences: [],
      tracking: null,
      assignmentReason: [],
    };
  }

  withholdBookingForRescheduleDetails<T extends BookingForRescheduleDetails>(booking: T): T {
    return {
      ...booking,
      smsReminderNumber: null,
      customInputs: null,
      responses: getShareableResponses(booking.responses),
      location: null,
      attendees: booking.attendees.map((attendee) => ({
        ...attendee,
        bookingSeat: attendee.bookingSeat ? { ...attendee.bookingSeat, data: null, metadata: null } : null,
      })),
    };
  }

  private async isEventTypeAdminOrOwner(authUser: ApiAuthGuardUser, eventTypeId: number): Promise<boolean> {
    const eventType = await this.dbRead.prisma.eventType.findUnique({
      where: { id: eventTypeId },
      select: { id: true, teamId: true, userId: true },
    });
    if (!eventType) return false;
    return this.eventTypeAccessService.userIsEventTypeAdminOrOwner(authUser, eventType);
  }
}

import { ReserveSlotInput_2024_04_15 } from "@calcom/platform-types";
import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { DateTime } from "luxon";
import { v4 as uuid } from "uuid";
import { z } from "zod";
import { SlotsRepository_2024_04_15 } from "@/modules/slots/slots-2024-04-15/slots.repository";
import { EventTypesRepository_2024_04_15 } from "@/platform/event-types/event-types_2024_04_15/event-types.repository";

const eventTypeMetadataSchema = z
  .object({
    multipleDuration: z.number().array().optional(),
  })
  .nullable();

@Injectable()
export class SlotsService_2024_04_15 {
  constructor(
    private readonly eventTypeRepo: EventTypesRepository_2024_04_15,
    private readonly slotsRepo: SlotsRepository_2024_04_15
  ) {}

  async reserveSlot(input: ReserveSlotInput_2024_04_15, headerUid?: string) {
    const uid = headerUid || uuid();
    const eventType = await this.eventTypeRepo.getEventTypeWithSeats(input.eventTypeId);
    if (!eventType) {
      throw new NotFoundException("Event Type not found");
    }

    this.validateSlotRange(input, eventType);

    let shouldReserveSlot = true;
    if (eventType.seatsPerTimeSlot) {
      const bookingWithAttendees = input.bookingUid
        ? await this.slotsRepo.getBookingWithAttendees(input.bookingUid)
        : undefined;
      const bookingAttendeesLength = bookingWithAttendees?.attendees?.length;
      if (bookingAttendeesLength) {
        const seatsLeft = eventType.seatsPerTimeSlot - bookingAttendeesLength;
        if (seatsLeft < 1) shouldReserveSlot = false;
      } else {
        shouldReserveSlot = false;
      }
    }

    if (eventType && shouldReserveSlot && !input._isDryRun) {
      await Promise.all(
        eventType.users.map((user) =>
          this.slotsRepo.upsertSelectedSlot(user.id, input, uid, eventType.seatsPerTimeSlot !== null)
        )
      );
    }

    return uid;
  }

  // The reserved range is treated as busy time for the host across all of their event types,
  // so it must never exceed what a single booking of this event type could occupy.
  private validateSlotRange(
    input: Pick<ReserveSlotInput_2024_04_15, "slotUtcStartDate" | "slotUtcEndDate">,
    eventType: { length: number; metadata: unknown }
  ) {
    const slotStart = DateTime.fromISO(input.slotUtcStartDate, { zone: "utc" });
    const slotEnd = DateTime.fromISO(input.slotUtcEndDate, { zone: "utc" });
    const multipleDuration =
      eventTypeMetadataSchema.safeParse(eventType.metadata).data?.multipleDuration ?? [];
    const maxSlotLengthInMinutes = Math.max(eventType.length, ...multipleDuration);

    if (!slotStart.isValid || !slotEnd.isValid || slotEnd <= slotStart) {
      throw new BadRequestException("slotUtcEndDate must be a valid date after slotUtcStartDate");
    }

    if (slotEnd.diff(slotStart, "minutes").minutes > maxSlotLengthInMinutes) {
      throw new BadRequestException(
        `Reserved slot can be at most ${maxSlotLengthInMinutes} minutes long for this event type`
      );
    }
  }

  async deleteSelectedslot(uid?: string) {
    if (!uid) return;

    return this.slotsRepo.deleteSelectedSlots(uid);
  }

  async checkIfIsTeamEvent(eventTypeId?: number) {
    if (!eventTypeId) return false;

    const event = await this.eventTypeRepo.getEventTypeById(eventTypeId);
    return !!event?.teamId;
  }
}

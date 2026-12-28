import { isReservableSlotRange, resolveReservationUid } from "@calcom/platform-libraries/slots";
import { ReserveSlotInput_2024_04_15 } from "@calcom/platform-types";
import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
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

  async reserveSlot(input: ReserveSlotInput_2024_04_15, cookieUid?: string, clientIp?: string) {
    const { uid, uidPrefix } = resolveReservationUid({ ip: clientIp, existingUid: cookieUid });
    const eventType = await this.eventTypeRepo.getEventTypeWithSeats(input.eventTypeId);
    if (!eventType) {
      throw new NotFoundException("Event Type not found");
    }

    if (
      !isReservableSlotRange({
        slotUtcStartDate: input.slotUtcStartDate,
        slotUtcEndDate: input.slotUtcEndDate,
        eventLength: eventType.length,
        multipleDuration: eventTypeMetadataSchema.safeParse(eventType.metadata).data?.multipleDuration,
      })
    ) {
      throw new BadRequestException("Slot range does not match a bookable duration of this event type");
    }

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
      await this.slotsRepo.deleteOtherHoldsOfOwner(input, uidPrefix, uid);
    }

    return uid;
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

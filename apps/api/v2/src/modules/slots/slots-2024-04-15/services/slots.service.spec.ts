import { BadRequestException } from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { SlotsService_2024_04_15 } from "./slots.service";
import { SlotsRepository_2024_04_15 } from "@/modules/slots/slots-2024-04-15/slots.repository";
import { EventTypesRepository_2024_04_15 } from "@/platform/event-types/event-types_2024_04_15/event-types.repository";

describe("SlotsService_2024_04_15", () => {
  let service: SlotsService_2024_04_15;
  let eventTypeRepo: { getEventTypeWithSeats: jest.Mock; getEventTypeById: jest.Mock };
  let slotsRepo: { upsertSelectedSlot: jest.Mock; getBookingWithAttendees: jest.Mock };

  beforeEach(async () => {
    eventTypeRepo = { getEventTypeWithSeats: jest.fn(), getEventTypeById: jest.fn() };
    slotsRepo = { upsertSelectedSlot: jest.fn().mockResolvedValue(null), getBookingWithAttendees: jest.fn() };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SlotsService_2024_04_15,
        { provide: EventTypesRepository_2024_04_15, useValue: eventTypeRepo },
        { provide: SlotsRepository_2024_04_15, useValue: slotsRepo },
      ],
    }).compile();

    service = module.get<SlotsService_2024_04_15>(SlotsService_2024_04_15);
  });

  describe("reserveSlot", () => {
    const slotUtcStartDate = "2024-06-02T04:00:00.000Z";

    const mockEventType = (overrides: { length?: number; metadata?: unknown } = {}) => {
      eventTypeRepo.getEventTypeWithSeats.mockResolvedValue({
        users: [{ id: 101 }],
        seatsPerTimeSlot: null,
        length: 45,
        metadata: null,
        ...overrides,
      });
    };

    it("reserves a slot matching the event length", async () => {
      mockEventType();

      const uid = await service.reserveSlot({
        eventTypeId: 1,
        slotUtcStartDate,
        slotUtcEndDate: "2024-06-02T04:45:00.000Z",
      });

      expect(uid).toEqual(expect.any(String));
      expect(slotsRepo.upsertSelectedSlot).toHaveBeenCalledTimes(1);
    });

    it("accepts the longest of the event's variable lengths", async () => {
      mockEventType({ metadata: { multipleDuration: [45, 90] } });

      await expect(
        service.reserveSlot({ eventTypeId: 1, slotUtcStartDate, slotUtcEndDate: "2024-06-02T05:30:00.000Z" })
      ).resolves.toEqual(expect.any(String));
    });

    it.each([
      ["longer than the event length", "2024-06-02T04:46:00.000Z"],
      ["spanning several years", "2027-06-02T04:00:00.000Z"],
      ["ending before it starts", "2024-06-02T03:15:00.000Z"],
      ["with zero length", slotUtcStartDate],
    ])("rejects a slot %s without storing it", async (_label, slotUtcEndDate) => {
      mockEventType();

      await expect(
        service.reserveSlot({ eventTypeId: 1, slotUtcStartDate, slotUtcEndDate }, "existing-uid")
      ).rejects.toThrow(BadRequestException);
      expect(slotsRepo.upsertSelectedSlot).not.toHaveBeenCalled();
    });
  });
});

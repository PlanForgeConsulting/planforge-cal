import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { Test, TestingModule } from "@nestjs/testing";
import { SlotsService_2024_09_04 } from "./slots.service";
import { EventTypesRepository_2024_06_14 } from "@/platform/event-types/event-types_2024_06_14/event-types.repository";
import { AvailableSlotsService } from "@/lib/services/available-slots.service";
import { MembershipsRepository } from "@/modules/memberships/memberships.repository";
import { MembershipsService } from "@/modules/memberships/services/memberships.service";
import { SlotsInputService_2024_09_04 } from "@/modules/slots/slots-2024-09-04/services/slots-input.service";
import { SlotsOutputService_2024_09_04 } from "@/modules/slots/slots-2024-09-04/services/slots-output.service";
import { SlotsRepository_2024_09_04 } from "@/modules/slots/slots-2024-09-04/slots.repository";
import { TeamsRepository } from "@/modules/teams/teams/teams.repository";

describe("SlotsService_2024_09_04", () => {
  let service: SlotsService_2024_09_04;
  let eventTypesRepository: EventTypesRepository_2024_06_14;
  let availableSlotsService: AvailableSlotsService;
  let slotsInputService: SlotsInputService_2024_09_04;
  let slotsRepository: SlotsRepository_2024_09_04;
  let membershipsService: MembershipsService;

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SlotsService_2024_09_04,
        {
          provide: SlotsInputService_2024_09_04,
          useValue: {
            transformGetSlotsQuery: jest.fn(),
            transformRoutingGetSlotsQuery: jest.fn(),
          },
        },
        {
          provide: EventTypesRepository_2024_06_14,
          useValue: {
            getEventTypeById: jest.fn(),
            getEventTypeWithHosts: jest.fn(),
          },
        },
        {
          provide: SlotsRepository_2024_09_04,
          useValue: {
            getByUid: jest.fn(),
            findActiveOverlappingBooking: jest.fn(),
            getOverlappingSlotReservation: jest.fn(),
            updateSlot: jest.fn(),
          },
        },
        {
          provide: SlotsOutputService_2024_09_04,
          useValue: {
            getAvailableSlots: jest.fn().mockResolvedValue({
              slots: {
                "2024-01-15": [{ time: "2024-01-15T10:00:00.000Z" }, { time: "2024-01-15T11:00:00.000Z" }],
              },
            }),
            getReservationSlotCreated: jest.fn(),
          },
        },
        {
          provide: AvailableSlotsService,
          useValue: {
            getAvailableSlots: jest.fn(),
          },
        },
        {
          provide: MembershipsService,
          useValue: {
            haveMembershipsInCommon: jest.fn(),
          },
        },
        {
          provide: MembershipsRepository,
          useValue: {},
        },
        {
          provide: TeamsRepository,
          useValue: {},
        },
      ],
    }).compile();

    service = module.get<SlotsService_2024_09_04>(SlotsService_2024_09_04);
    slotsInputService = module.get<SlotsInputService_2024_09_04>(SlotsInputService_2024_09_04);
    eventTypesRepository = module.get<EventTypesRepository_2024_06_14>(EventTypesRepository_2024_06_14);
    availableSlotsService = module.get<AvailableSlotsService>(AvailableSlotsService);
    slotsRepository = module.get<SlotsRepository_2024_09_04>(SlotsRepository_2024_09_04);
    membershipsService = module.get<MembershipsService>(MembershipsService);

    jest.clearAllMocks();
  });

  describe("getAvailableSlotsWithRouting", () => {
    const sharedTestData = {
      eventTypeId: 123,
      start: "2024-01-15T00:00:00.000Z",
      end: "2024-01-16T00:00:00.000Z",
      timeZone: "America/New_York",
      mockEventType: {
        id: 123,
        slug: "test-event",
        teamId: null, // Not a team event
        length: 30,
      },
      mockSlotsResponse: {
        slots: {},
      },
      baseInputQuery: {
        type: "byEventTypeId" as const,
        isTeamEvent: false,
        start: "2024-01-15T00:00:00.000Z",
        end: "2024-01-16T00:00:00.000Z",
        duration: undefined,
        eventTypeId: 123,
        eventTypeSlug: "test-event",
        usernameList: [],
        timeZone: "America/New_York",
        orgSlug: null,
        rescheduleUid: null,
      },
      routingParams: {
        routedTeamMemberIds: [456, 789],
        skipContactOwner: true,
        teamMemberEmail: "test@example.com",
      },
    };

    beforeEach(() => {
      // Setup shared mocks
      (eventTypesRepository.getEventTypeById as jest.Mock).mockResolvedValue(sharedTestData.mockEventType);
      (availableSlotsService.getAvailableSlots as jest.Mock).mockResolvedValue(
        sharedTestData.mockSlotsResponse
      );
    });

    it("should call getAvailableSlots with correct routing parameters", async () => {
      const inputQuery = {
        ...sharedTestData.baseInputQuery,
        ...sharedTestData.routingParams,
      };

      // Mock the transform method to return the expected transformed query
      const transformedQuery = {
        isTeamEvent: false,
        startTime: "2024-01-15T00:00:00.000Z",
        endTime: "2024-01-16T23:59:59.000Z",
        eventTypeId: 123,
        eventTypeSlug: "test-event",
        usernameList: [],
        timeZone: "America/New_York",
        orgSlug: null,
        rescheduleUid: null,
        ...sharedTestData.routingParams,
      };
      (slotsInputService.transformRoutingGetSlotsQuery as jest.Mock).mockResolvedValue(transformedQuery);

      await service.getAvailableSlotsWithRouting({
        ...inputQuery,
      });

      const { start: _1, end: _2, type: _3, ...queryWithoutStartEndAndType } = sharedTestData.baseInputQuery;

      expect(availableSlotsService.getAvailableSlots).toHaveBeenCalledWith({
        input: {
          ...queryWithoutStartEndAndType,
          startTime: "2024-01-15T00:00:00.000Z",
          endTime: "2024-01-16T23:59:59.000Z",
          ...sharedTestData.routingParams,
        },
        ctx: {},
      });
    });
  });

  describe("getAvailableSlotsWithRouting - Error Scenarios", () => {
    const baseInputQuery = {
      type: "byEventTypeId" as const,
      eventTypeId: 123,
      start: "2024-01-15T00:00:00.000Z",
      end: "2024-01-16T00:00:00.000Z",
      timeZone: "America/New_York",
    };

    it("should handle when event type is not found", async () => {
      const notFoundError = new NotFoundException("Event Type not found");
      (slotsInputService.transformRoutingGetSlotsQuery as jest.Mock).mockRejectedValue(notFoundError);

      await expect(
        service.getAvailableSlotsWithRouting({
          ...baseInputQuery,
          teamMemberEmail: "test@example.com",
        })
      ).rejects.toThrow(NotFoundException);

      expect(slotsInputService.transformRoutingGetSlotsQuery).toHaveBeenCalledWith({
        ...baseInputQuery,
        teamMemberEmail: "test@example.com",
      });
    });

    it("should handle invalid time range error and throw BadRequestException", async () => {
      const transformedQuery = {
        isTeamEvent: false,
        startTime: "2024-01-16T00:00:00.000Z",
        endTime: "2024-01-15T23:59:59.000Z",
        eventTypeId: 123,
        eventTypeSlug: "test-event",
        usernameList: [],
        timeZone: "America/New_York",
        orgSlug: null,
        rescheduleUid: null,
        routedTeamMemberIds: null,
        skipContactOwner: false,
        teamMemberEmail: null,
      };

      (slotsInputService.transformRoutingGetSlotsQuery as jest.Mock).mockResolvedValue(transformedQuery);
      (availableSlotsService.getAvailableSlots as jest.Mock).mockRejectedValue(
        new Error("Invalid time range given - start time must be before end time")
      );

      await expect(service.getAvailableSlotsWithRouting(baseInputQuery)).rejects.toThrow(BadRequestException);

      await expect(service.getAvailableSlotsWithRouting(baseInputQuery)).rejects.toThrow(
        "Invalid time range given - check the 'start' and 'end' query parameters."
      );
    });

    it("should re-throw non-time-range errors without modification", async () => {
      const genericError = new Error("Database connection failed");
      const transformedQuery = {
        isTeamEvent: false,
        startTime: "2024-01-15T00:00:00.000Z",
        endTime: "2024-01-16T23:59:59.000Z",
        eventTypeId: 123,
        eventTypeSlug: "test-event",
        usernameList: [],
        timeZone: "America/New_York",
        orgSlug: null,
        rescheduleUid: null,
        routedTeamMemberIds: null,
        skipContactOwner: false,
        teamMemberEmail: null,
      };

      (slotsInputService.transformRoutingGetSlotsQuery as jest.Mock).mockResolvedValue(transformedQuery);
      (availableSlotsService.getAvailableSlots as jest.Mock).mockRejectedValue(genericError);

      await expect(service.getAvailableSlotsWithRouting(baseInputQuery)).rejects.toThrow(genericError);
    });

    it("should handle non-Error objects thrown by dependencies", async () => {
      const transformedQuery = {
        isTeamEvent: false,
        startTime: "2024-01-15T00:00:00.000Z",
        endTime: "2024-01-16T23:59:59.000Z",
        eventTypeId: 123,
        eventTypeSlug: "test-event",
        usernameList: [],
        timeZone: "America/New_York",
        orgSlug: null,
        rescheduleUid: null,
        routedTeamMemberIds: null,
        skipContactOwner: false,
        teamMemberEmail: null,
      };

      (slotsInputService.transformRoutingGetSlotsQuery as jest.Mock).mockResolvedValue(transformedQuery);
      const nonErrorObject = { message: "Something went wrong", code: "UNKNOWN_ERROR" };
      (availableSlotsService.getAvailableSlots as jest.Mock).mockRejectedValue(nonErrorObject);

      await expect(service.getAvailableSlotsWithRouting(baseInputQuery)).rejects.toEqual(nonErrorObject);
    });
  });

  describe("getAvailableSlotsWithRouting - Edge Cases", () => {
    it("should handle null and undefined routing parameters", async () => {
      const input = {
        type: "byEventTypeId" as const,
        eventTypeId: 123,
        start: "2024-01-15T00:00:00.000Z",
        end: "2024-01-16T00:00:00.000Z",
        timeZone: "America/New_York",
        teamMemberEmail: undefined,
        routedTeamMemberIds: undefined,
        skipContactOwner: undefined,
      };

      const transformedQuery = {
        isTeamEvent: false,
        startTime: "2024-01-15T00:00:00.000Z",
        endTime: "2024-01-16T23:59:59.000Z",
        eventTypeId: 123,
        eventTypeSlug: "test-event",
        usernameList: [],
        timeZone: "America/New_York",
        orgSlug: null,
        rescheduleUid: null,
        teamMemberEmail: null,
        routedTeamMemberIds: null,
        skipContactOwner: false,
      };

      (slotsInputService.transformRoutingGetSlotsQuery as jest.Mock).mockResolvedValue(transformedQuery);
      (availableSlotsService.getAvailableSlots as jest.Mock).mockResolvedValue({ slots: {} });

      await service.getAvailableSlotsWithRouting(input);

      expect(availableSlotsService.getAvailableSlots).toHaveBeenCalledWith({
        input: expect.objectContaining({
          teamMemberEmail: null,
          routedTeamMemberIds: null,
          skipContactOwner: false,
        }),
        ctx: {},
      });
    });

    it("should handle empty routedTeamMemberIds array", async () => {
      const input = {
        type: "byEventTypeId" as const,
        eventTypeId: 123,
        start: "2024-01-15T00:00:00.000Z",
        end: "2024-01-16T00:00:00.000Z",
        timeZone: "America/New_York",
        routedTeamMemberIds: [],
      };

      const transformedQuery = {
        isTeamEvent: false,
        startTime: "2024-01-15T00:00:00.000Z",
        endTime: "2024-01-16T23:59:59.000Z",
        eventTypeId: 123,
        eventTypeSlug: "test-event",
        usernameList: [],
        timeZone: "America/New_York",
        orgSlug: null,
        rescheduleUid: null,
        routedTeamMemberIds: [],
        skipContactOwner: false,
        teamMemberEmail: null,
      };

      (slotsInputService.transformRoutingGetSlotsQuery as jest.Mock).mockResolvedValue(transformedQuery);
      (availableSlotsService.getAvailableSlots as jest.Mock).mockResolvedValue({ slots: {} });

      await service.getAvailableSlotsWithRouting(input);

      expect(availableSlotsService.getAvailableSlots).toHaveBeenCalledWith({
        input: expect.objectContaining({
          routedTeamMemberIds: [],
        }),
        ctx: {},
      });
    });

    it("should handle all routing parameters being provided", async () => {
      const input = {
        type: "byEventTypeId" as const,
        eventTypeId: 123,
        start: "2024-01-15T00:00:00.000Z",
        end: "2024-01-16T00:00:00.000Z",
        timeZone: "America/New_York",
        routedTeamMemberIds: [1, 2, 3],
        skipContactOwner: true,
        teamMemberEmail: "team@example.com",
      };

      const transformedQuery = {
        isTeamEvent: false,
        startTime: "2024-01-15T00:00:00.000Z",
        endTime: "2024-01-16T23:59:59.000Z",
        eventTypeId: 123,
        eventTypeSlug: "test-event",
        usernameList: [],
        timeZone: "America/New_York",
        orgSlug: null,
        rescheduleUid: null,
        routedTeamMemberIds: [1, 2, 3],
        skipContactOwner: true,
        teamMemberEmail: "team@example.com",
      };

      (slotsInputService.transformRoutingGetSlotsQuery as jest.Mock).mockResolvedValue(transformedQuery);
      (availableSlotsService.getAvailableSlots as jest.Mock).mockResolvedValue({ slots: {} });

      await service.getAvailableSlotsWithRouting(input);

      expect(availableSlotsService.getAvailableSlots).toHaveBeenCalledWith({
        input: expect.objectContaining({
          routedTeamMemberIds: [1, 2, 3],
          skipContactOwner: true,
          teamMemberEmail: "team@example.com",
        }),
        ctx: {},
      });
    });
  });

  describe("updateReservedSlot", () => {
    const ownerId = 10;
    const otherUserId = 20;
    const eventType = { id: 1, userId: ownerId, teamId: null, length: 60, seatsPerTimeSlot: null, hosts: [] };
    const reservedSlot = { id: 100, uid: "reservation-uid", eventTypeId: eventType.id, userId: ownerId };
    const input = { eventTypeId: eventType.id, slotStart: "2050-09-05T10:00:00.000Z" };

    beforeEach(() => {
      (slotsRepository.getByUid as jest.Mock).mockResolvedValue(reservedSlot);
      (eventTypesRepository.getEventTypeWithHosts as jest.Mock).mockResolvedValue(eventType);
      (slotsRepository.findActiveOverlappingBooking as jest.Mock).mockResolvedValue(null);
      (slotsRepository.getOverlappingSlotReservation as jest.Mock).mockResolvedValue(null);
      (slotsRepository.updateSlot as jest.Mock).mockResolvedValue(reservedSlot);
      (membershipsService.haveMembershipsInCommon as jest.Mock).mockResolvedValue(false);
    });

    it("rejects a custom reservation duration from an unauthenticated request", async () => {
      await expect(
        service.updateReservedSlot({ ...input, reservationDuration: 60 * 24 * 120 }, reservedSlot.uid)
      ).rejects.toThrow(UnauthorizedException);

      expect(slotsRepository.updateSlot).not.toHaveBeenCalled();
    });

    it("rejects a custom reservation duration from a user who can not manage the event type", async () => {
      await expect(
        service.updateReservedSlot(
          { ...input, reservationDuration: 60 * 24 * 120 },
          reservedSlot.uid,
          otherUserId
        )
      ).rejects.toThrow(ForbiddenException);

      expect(slotsRepository.updateSlot).not.toHaveBeenCalled();
    });

    it("rejects moving a reservation to a different event type", async () => {
      await expect(
        service.updateReservedSlot(
          { ...input, eventTypeId: 2, reservationDuration: 60 * 24 * 120 },
          reservedSlot.uid,
          otherUserId
        )
      ).rejects.toThrow(BadRequestException);

      expect(eventTypesRepository.getEventTypeWithHosts).not.toHaveBeenCalled();
      expect(slotsRepository.updateSlot).not.toHaveBeenCalled();
    });

    it("applies the default reservation duration to an unauthenticated update", async () => {
      await service.updateReservedSlot(input, reservedSlot.uid);

      expect(slotsRepository.updateSlot).toHaveBeenCalledWith(
        input.slotStart,
        "2050-09-05T11:00:00.000Z",
        reservedSlot.id,
        5
      );
    });

    it("applies a custom reservation duration for the event type owner", async () => {
      await service.updateReservedSlot({ ...input, reservationDuration: 30 }, reservedSlot.uid, ownerId);

      expect(slotsRepository.updateSlot).toHaveBeenCalledWith(
        input.slotStart,
        "2050-09-05T11:00:00.000Z",
        reservedSlot.id,
        30
      );
    });
  });
});

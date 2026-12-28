import process from "node:process";
import { afterEach, describe, expect, it, vi } from "vitest";

// We want to test that the UID cookie set by reserveSlotHandler is configured with the correct
// SameSite and Secure attributes depending on the environment (http vs https).
// reserveSlotHandler relies on WEBAPP_URL being evaluated at import time, so we need to reset modules
// between tests after tweaking process.env to simulate different deployment environments.
//
// The handler also calls into Prisma and the SelectedSlotRepository, so we stub those parts out.

// We alias the module path once we know WEBAPP_URL has been configured.
const dynamicImportHandler = async () => await import("./reserveSlot.handler");

// The repository instance method is used to check for an existing reservation by someone else.
// To keep this unit test isolated from the database layer, we stub this to always resolve falsey.
const deleteOtherHoldsOfOwner = vi.fn().mockResolvedValue({ count: 0 });
vi.mock("@calcom/features/selectedSlots/repositories/PrismaSelectedSlotRepository", () => ({
  PrismaSelectedSlotRepository: vi.fn().mockImplementation(function () {
    return {
      findReservedByOthers: vi.fn().mockResolvedValue(null),
      deleteOtherHoldsOfOwner,
    };
  }),
}));

const buildInput = (durationInMinutes = 15) => {
  const start = new Date(Date.now() + 60 * 60 * 1000);
  return {
    slotUtcStartDate: start.toISOString(),
    slotUtcEndDate: new Date(start.getTime() + durationInMinutes * 60 * 1000).toISOString(),
    eventTypeId: 1,
    bookingUid: undefined,
    _isDryRun: false,
  };
};

// A tiny helper to build a canned handler context with stubbed Prisma methods.
const buildContext = () => {
  const prismaStub = {
    eventType: {
      // Return a minimal event type that will exercise the happy path.
      findUnique: vi
        .fn()
        .mockResolvedValue({ users: [{ id: 1 }], seatsPerTimeSlot: null, length: 15, metadata: null }),
    },
    booking: {
      findFirst: vi.fn().mockResolvedValue(null),
    },
    selectedSlots: {
      upsert: vi.fn().mockResolvedValue(null),
    },
  } as unknown as any;

  // Capture header values to assert on.
  let cookieHeaderValue: string | null = null;
  const resStub = {
    setHeader: vi.fn((_name: string, value: string) => {
      cookieHeaderValue = value;
    }),
  };

  const reqStub = {
    cookies: {} as Record<string, string>,
    headers: { "x-forwarded-for": "203.0.113.10" } as Record<string, string>,
  };

  return { prismaStub, resStub, reqStub, getCookieHeader: () => cookieHeaderValue };
};

describe("reserveSlotHandler cookie settings", () => {
  const originalWebappUrl = process.env.NEXT_PUBLIC_WEBAPP_URL;

  afterEach(() => {
    // Reset the module registry and restore the WEBAPP_URL between tests.
    vi.resetModules();
    if (originalWebappUrl === undefined) {
      delete process.env.NEXT_PUBLIC_WEBAPP_URL;
    } else {
      process.env.NEXT_PUBLIC_WEBAPP_URL = originalWebappUrl;
    }
  });

  it("sets SameSite=None and Secure when WEBAPP_URL is https", async () => {
    process.env.NEXT_PUBLIC_WEBAPP_URL = "https://example.com";
    vi.resetModules();
    const { reserveSlotHandler } = await dynamicImportHandler();
    const { prismaStub, reqStub, resStub, getCookieHeader } = buildContext();
    await reserveSlotHandler({
      ctx: { prisma: prismaStub, req: reqStub, res: resStub },
      input: buildInput(),
    });
    const cookie = getCookieHeader();
    expect(cookie).toMatch(/SameSite=None/);
    expect(cookie).toMatch(/Secure/);
  });

  it("falls back to SameSite=Lax and no Secure for http WEBAPP_URL", async () => {
    process.env.NEXT_PUBLIC_WEBAPP_URL = "http://localhost:3000";
    vi.resetModules();
    const { reserveSlotHandler } = await dynamicImportHandler();
    const { prismaStub, reqStub, resStub, getCookieHeader } = buildContext();
    await reserveSlotHandler({
      ctx: { prisma: prismaStub, req: reqStub, res: resStub },
      input: buildInput(),
    });
    const cookie = getCookieHeader();
    expect(cookie).toMatch(/SameSite=Lax/);
    expect(cookie).not.toMatch(/Secure/);
  });
});

describe("reserveSlotHandler hold ownership", () => {
  afterEach(() => {
    deleteOtherHoldsOfOwner.mockClear();
  });

  it("gives callers from the same network one hold per event type even without a uid cookie", async () => {
    const { reserveSlotHandler } = await dynamicImportHandler();
    const first = buildContext();
    const second = buildContext();

    const firstHold = await reserveSlotHandler({
      ctx: { prisma: first.prismaStub, req: first.reqStub, res: first.resStub },
      input: buildInput(),
    });
    const secondHold = await reserveSlotHandler({
      ctx: { prisma: second.prismaStub, req: second.reqStub, res: second.resStub },
      input: buildInput(),
    });

    const uidPrefix = firstHold.uid.slice(0, firstHold.uid.indexOf("-") + 1);
    expect(secondHold.uid).not.toBe(firstHold.uid);
    expect(secondHold.uid.startsWith(uidPrefix)).toBe(true);
    expect(deleteOtherHoldsOfOwner).toHaveBeenLastCalledWith(
      expect.objectContaining({
        eventTypeId: 1,
        uidPrefix,
        keep: expect.objectContaining({ uid: secondHold.uid }),
      })
    );
  });

  it("does not let a client-chosen uid cookie escape the network's hold limit", async () => {
    const { reserveSlotHandler } = await dynamicImportHandler();
    const { prismaStub, reqStub, resStub } = buildContext();
    reqStub.cookies.uid = "client-chosen-uid";

    const hold = await reserveSlotHandler({
      ctx: { prisma: prismaStub, req: reqStub, res: resStub },
      input: buildInput(),
    });

    expect(hold.uid).not.toBe("client-chosen-uid");
    expect(deleteOtherHoldsOfOwner).toHaveBeenCalledTimes(1);
  });

  it("rejects holds that do not match a bookable duration of the event type", async () => {
    const { reserveSlotHandler } = await dynamicImportHandler();
    const { prismaStub, reqStub, resStub } = buildContext();

    await expect(
      reserveSlotHandler({
        ctx: { prisma: prismaStub, req: reqStub, res: resStub },
        input: buildInput(24 * 60),
      })
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(prismaStub.selectedSlots.upsert).not.toHaveBeenCalled();
  });
});

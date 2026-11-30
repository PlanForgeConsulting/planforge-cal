import process from "node:process";
import { CalendarSubscriptionService } from "@calcom/features/calendar-subscription/lib/CalendarSubscriptionService";
import { CalendarCacheEventService } from "@calcom/features/calendar-subscription/lib/cache/CalendarCacheEventService";
import { CredentialRepository } from "@calcom/features/credentials/repositories/CredentialRepository";
import tasker from "@calcom/features/tasker";
import { POST as taskCronPost } from "@calcom/features/tasker/api/cron";
import tasks from "@calcom/features/tasker/tasks";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { GET as taskCleanupGet } from "../../tasks/cleanup/route";
import { GET as taskCronGet } from "../../tasks/cron/route";
import { GET as calendarSubscriptionsGet } from "../calendar-subscriptions/route";
import { GET as calendarSubscriptionsCleanupGet } from "../calendar-subscriptions-cleanup/route";
import { GET as selectedCalendarsGet } from "../selected-calendars/route";

/**
 * The handlers build the accepted bearer value with string interpolation.
 * When CRON_SECRET is missing, that expression is still a concrete header, so
 * these tests send exactly that header and require the jobs not to run.
 */
const mocks = vi.hoisted(() => ({
  taskFindMany: vi.fn(),
  taskUpdate: vi.fn(),
  sendWebhook: vi.fn(async () => undefined),
  sendAwaitingPaymentEmail: vi.fn(async () => undefined),
}));

vi.mock("@calcom/prisma/client", () => {
  class PrismaClientKnownRequestError extends Error {
    code: string;
    constructor(message: string, meta?: { code?: string }) {
      super(message);
      this.code = meta?.code ?? "";
    }
  }
  return { Prisma: { PrismaClientKnownRequestError } };
});

vi.mock("@calcom/prisma", () => {
  const prisma = {
    task: {
      findMany: mocks.taskFindMany,
      update: mocks.taskUpdate,
    },
  };
  return { prisma, default: prisma };
});

const routeParams = { params: Promise.resolve({}) };
const configuredCronApiKey = "configured-cron-api-key";
const configuredCronSecret = "configured-cron-secret";

const originalSendWebhook = tasks.sendWebhook;
const originalSendAwaitingPaymentEmail = tasks.sendAwaitingPaymentEmail;
const originalCronSecret = process.env.CRON_SECRET;
const originalCronApiKey = process.env.CRON_API_KEY;

function forgedAuthorization(): string {
  return `Bearer ${process.env.CRON_SECRET}`;
}

function queuedTasks() {
  return [
    {
      id: "task-webhook",
      type: "sendWebhook",
      payload: "{}",
      attempts: 0,
      maxAttempts: 3,
      scheduledAt: new Date(0),
      succeededAt: null,
      lastFailedAttemptAt: null,
    },
    {
      id: "task-email",
      type: "sendAwaitingPaymentEmail",
      payload: "{}",
      attempts: 0,
      maxAttempts: 3,
      scheduledAt: new Date(0),
      succeededAt: null,
      lastFailedAttemptAt: null,
    },
  ];
}

function request(url: string, authorization?: string) {
  return new NextRequest(url, {
    method: "GET",
    headers: authorization === undefined ? undefined : { authorization },
  });
}

function requestWithApiKeyQuery(url: string, apiKey: string) {
  const parsed = new URL(url);
  parsed.searchParams.set("apiKey", apiKey);
  return new NextRequest(parsed);
}

function expectQueueUntouched() {
  expect(mocks.taskFindMany).not.toHaveBeenCalled();
  expect(mocks.sendWebhook).not.toHaveBeenCalled();
  expect(mocks.sendAwaitingPaymentEmail).not.toHaveBeenCalled();
  expect(mocks.taskUpdate).not.toHaveBeenCalled();
}

describe("cron routes when CRON_SECRET is missing or empty", () => {
  const isCacheEnabled = vi.spyOn(CalendarSubscriptionService.prototype, "isCacheEnabled");
  const isSyncEnabled = vi.spyOn(CalendarSubscriptionService.prototype, "isSyncEnabled");
  const checkForNewSubscriptions = vi.spyOn(
    CalendarSubscriptionService.prototype,
    "checkForNewSubscriptions"
  );
  const cleanupStaleCache = vi.spyOn(CalendarCacheEventService.prototype, "cleanupStaleCache");
  const findDelegationCredentials = vi.spyOn(
    CredentialRepository,
    "findAllDelegationByTypeIncludeUserAndTake"
  );
  const taskCleanup = vi.spyOn(tasker, "cleanup");

  beforeAll(() => {
    tasks.sendWebhook = () => Promise.resolve(mocks.sendWebhook);
    tasks.sendAwaitingPaymentEmail = () => Promise.resolve(mocks.sendAwaitingPaymentEmail);
  });

  afterAll(() => {
    tasks.sendWebhook = originalSendWebhook;
    tasks.sendAwaitingPaymentEmail = originalSendAwaitingPaymentEmail;
  });

  beforeEach(() => {
    mocks.taskFindMany.mockReset();
    mocks.taskUpdate.mockReset();
    mocks.sendWebhook.mockReset();
    mocks.sendAwaitingPaymentEmail.mockReset();
    mocks.taskFindMany.mockResolvedValue(queuedTasks());
    mocks.taskUpdate.mockResolvedValue({});
    mocks.sendWebhook.mockResolvedValue(undefined);
    mocks.sendAwaitingPaymentEmail.mockResolvedValue(undefined);

    isCacheEnabled.mockReset();
    isSyncEnabled.mockReset();
    checkForNewSubscriptions.mockReset();
    cleanupStaleCache.mockReset();
    findDelegationCredentials.mockReset();
    taskCleanup.mockReset();

    isCacheEnabled.mockResolvedValue(true);
    isSyncEnabled.mockResolvedValue(true);
    checkForNewSubscriptions.mockResolvedValue(undefined);
    cleanupStaleCache.mockResolvedValue(undefined);
    findDelegationCredentials.mockResolvedValue([]);
    taskCleanup.mockResolvedValue(undefined);

    process.env.CRON_API_KEY = configuredCronApiKey;
    delete process.env.CRON_SECRET;
  });

  afterEach(() => {
    if (originalCronSecret === undefined) {
      delete process.env.CRON_SECRET;
    } else {
      process.env.CRON_SECRET = originalCronSecret;
    }
    if (originalCronApiKey === undefined) {
      delete process.env.CRON_API_KEY;
    } else {
      process.env.CRON_API_KEY = originalCronApiKey;
    }
  });

  describe.each([
    ["unset", () => delete process.env.CRON_SECRET],
    [
      "empty",
      () => {
        process.env.CRON_SECRET = "";
      },
    ],
  ] as const)("CRON_SECRET %s", (_label, arrangeSecret) => {
    beforeEach(() => {
      arrangeSecret();
    });

    // An empty secret interpolates to a bearer value with trailing whitespace.
    // Fetch header normalization strips that whitespace, so the Authorization
    // header no longer matches. The apiKey query is not normalized that way.

    test("GET /api/tasks/cron does not process queued webhook or email tasks", async () => {
      const response = await taskCronGet(
        request("http://localhost/api/tasks/cron", forgedAuthorization()),
        routeParams
      );

      expectQueueUntouched();
      expect(response.status).toBe(401);
    });

    test("task cron POST handler does not process queued webhook or email tasks", async () => {
      const response = await taskCronPost(
        new NextRequest("http://localhost/api/tasks/cron", {
          method: "POST",
          headers: { authorization: forgedAuthorization() },
        })
      );

      expectQueueUntouched();
      expect(response.status).toBe(401);
    });

    test("GET /api/tasks/cleanup does not run task cleanup", async () => {
      const response = await taskCleanupGet(
        request("http://localhost/api/tasks/cleanup", forgedAuthorization()),
        routeParams
      );

      expect(taskCleanup).not.toHaveBeenCalled();
      expect(response.status).toBe(401);
    });

    test("GET /api/cron/calendar-subscriptions does not start subscription work", async () => {
      const response = await calendarSubscriptionsGet(
        request("http://localhost/api/cron/calendar-subscriptions", forgedAuthorization()),
        routeParams
      );

      expect(isCacheEnabled).not.toHaveBeenCalled();
      expect(isSyncEnabled).not.toHaveBeenCalled();
      expect(checkForNewSubscriptions).not.toHaveBeenCalled();
      expect(response.status).toBe(403);
    });

    test("calendar-subscriptions does not accept the forged value from the apiKey query", async () => {
      const response = await calendarSubscriptionsGet(
        requestWithApiKeyQuery("http://localhost/api/cron/calendar-subscriptions", forgedAuthorization()),
        routeParams
      );

      expect(checkForNewSubscriptions).not.toHaveBeenCalled();
      expect(isCacheEnabled).not.toHaveBeenCalled();
      expect(response.status).toBe(403);
    });

    test("GET /api/cron/calendar-subscriptions-cleanup does not delete cache rows", async () => {
      const response = await calendarSubscriptionsCleanupGet(
        request("http://localhost/api/cron/calendar-subscriptions-cleanup", forgedAuthorization()),
        routeParams
      );

      expect(cleanupStaleCache).not.toHaveBeenCalled();
      expect(response.status).toBe(403);
    });

    test("calendar-subscriptions-cleanup does not accept the forged value from the apiKey query", async () => {
      const response = await calendarSubscriptionsCleanupGet(
        requestWithApiKeyQuery(
          "http://localhost/api/cron/calendar-subscriptions-cleanup",
          forgedAuthorization()
        ),
        routeParams
      );

      expect(cleanupStaleCache).not.toHaveBeenCalled();
      expect(response.status).toBe(403);
    });

    test("GET /api/cron/selected-calendars does not load delegation credentials", async () => {
      const response = await selectedCalendarsGet(
        request("http://localhost/api/cron/selected-calendars", forgedAuthorization()),
        routeParams
      );

      expect(findDelegationCredentials).not.toHaveBeenCalled();
      expect(response.status).toBe(401);
    });

    test("selected-calendars does not accept the forged value from the apiKey query", async () => {
      const response = await selectedCalendarsGet(
        requestWithApiKeyQuery("http://localhost/api/cron/selected-calendars", forgedAuthorization()),
        routeParams
      );

      expect(findDelegationCredentials).not.toHaveBeenCalled();
      expect(response.status).toBe(401);
    });
  });

  test("an unrelated authorization header is rejected when CRON_SECRET is unset", async () => {
    const response = await taskCronGet(
      request("http://localhost/api/tasks/cron", "Bearer configured-cron-secret"),
      routeParams
    );

    expectQueueUntouched();
    expect(response.status).toBe(401);
  });

  test("a configured cron secret still processes the queue", async () => {
    process.env.CRON_SECRET = configuredCronSecret;

    const response = await taskCronGet(
      request("http://localhost/api/tasks/cron", `Bearer ${configuredCronSecret}`),
      routeParams
    );

    expect(response.status).toBe(200);
    expect(mocks.taskFindMany).toHaveBeenCalledTimes(1);
    expect(mocks.sendWebhook).toHaveBeenCalledTimes(1);
    expect(mocks.sendAwaitingPaymentEmail).toHaveBeenCalledTimes(1);
    expect(mocks.taskUpdate).toHaveBeenCalledTimes(2);
  });

  test("a wrong-length bearer is rejected when the cron secret is configured", async () => {
    process.env.CRON_SECRET = configuredCronSecret;

    const response = await taskCronGet(request("http://localhost/api/tasks/cron", "Bearer x"), routeParams);

    expectQueueUntouched();
    expect(response.status).toBe(401);
  });

  test("the other cron key still starts calendar subscription work", async () => {
    const response = await calendarSubscriptionsGet(
      request("http://localhost/api/cron/calendar-subscriptions", configuredCronApiKey),
      routeParams
    );

    expect(response.status).toBe(200);
    expect(checkForNewSubscriptions).toHaveBeenCalledTimes(1);
  });
});

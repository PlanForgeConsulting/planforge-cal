import { prisma } from "@calcom/prisma";
import { WebhookTriggerEvents } from "@calcom/prisma/enums";
import { createContextInner } from "@calcom/trpc/server/createContext";
import { webhookRouter } from "@calcom/trpc/server/routers/viewer/webhook/_router";
import { createCallerFactory } from "@calcom/trpc/server/trpc";
import type { Session } from "next-auth";
import { beforeEach, describe, expect, test } from "vitest";
import getWebhooks from "../getWebhooks";
import { createWebhookSignature } from "../sendPayload";

/**
 * Obvious placeholders. These stand in for the signing secret stored on a webhook row.
 * They are not credentials for any deployment.
 */
const PARENT_SIGNING_SECRET = "placeholder-parent-webhook-signing-secret";
const INACTIVE_PARENT_SIGNING_SECRET = "placeholder-inactive-parent-webhook-signing-secret";
const CHILD_SIGNING_SECRET = "placeholder-child-webhook-signing-secret";
const UNRELATED_SIGNING_SECRET = "placeholder-unrelated-webhook-signing-secret";

const PARENT_SUBSCRIBER_URL = "https://subscriber.example/parent-bookings";
const CHILD_SUBSCRIBER_URL = "https://subscriber.example/member-a-bookings";
const UNRELATED_SUBSCRIBER_URL = "https://subscriber.example/unrelated";

const PARENT_EVENT_TYPE_ID = 100;
const MEMBER_A_CHILD_EVENT_TYPE_ID = 101;
const MEMBER_B_CHILD_EVENT_TYPE_ID = 102;
const UNRELATED_EVENT_TYPE_ID = 103;

const ADMIN_USER_ID = 1;
const MEMBER_A_USER_ID = 2;
const MEMBER_B_USER_ID = 3;
const OUTSIDER_USER_ID = 4;

const BOOKING_BODY = JSON.stringify({
  triggerEvent: WebhookTriggerEvents.BOOKING_CREATED,
  createdAt: "2026-01-01T00:00:00.000Z",
  payload: {
    title: "Forged booking",
    eventTypeId: MEMBER_B_CHILD_EVENT_TYPE_ID,
  },
});

const createCaller = createCallerFactory(webhookRouter);

function collectStrings(value: unknown, found: string[]): void {
  if (typeof value === "string") {
    found.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectStrings(entry, found);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const entry of Object.values(value)) {
      collectStrings(entry, found);
    }
  }
}

function signaturesFromResponse(response: unknown): string[] {
  const strings: string[] = [];
  collectStrings(response, strings);
  return strings.map((candidate) => createWebhookSignature({ secret: candidate, body: BOOKING_BODY }));
}

async function signedInCaller(userId: number) {
  const session = {
    user: { id: userId },
    expires: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    upId: `usr-${userId}`,
  } as Session;

  return createCaller(
    await createContextInner({
      locale: "en",
      session,
    })
  );
}

async function resetRows() {
  await prisma.webhook.deleteMany();
  await prisma.membership.deleteMany();
  await prisma.eventType.deleteMany({ where: { parentId: { not: null } } });
  await prisma.eventType.deleteMany();
  await prisma.team.deleteMany();
  await prisma.user.deleteMany();
}

async function seedManagedEventWebhooks() {
  await prisma.user.create({
    data: {
      id: ADMIN_USER_ID,
      email: "admin@example.com",
      username: "team-admin",
      name: "Team Admin",
    },
  });
  await prisma.user.create({
    data: {
      id: MEMBER_A_USER_ID,
      email: "member-a@example.com",
      username: "member-a",
      name: "Member A",
    },
  });
  await prisma.user.create({
    data: {
      id: MEMBER_B_USER_ID,
      email: "member-b@example.com",
      username: "member-b",
      name: "Member B",
    },
  });
  await prisma.user.create({
    data: {
      id: OUTSIDER_USER_ID,
      email: "outsider@example.com",
      username: "outsider",
      name: "Outsider",
    },
  });

  await prisma.team.create({
    data: {
      id: 10,
      name: "Shared team",
      slug: "shared-team",
    },
  });

  await prisma.membership.create({
    data: { teamId: 10, userId: ADMIN_USER_ID, role: "OWNER", accepted: true },
  });
  await prisma.membership.create({
    data: { teamId: 10, userId: MEMBER_A_USER_ID, role: "MEMBER", accepted: true },
  });
  await prisma.membership.create({
    data: { teamId: 10, userId: MEMBER_B_USER_ID, role: "MEMBER", accepted: true },
  });

  await prisma.eventType.create({
    data: {
      id: PARENT_EVENT_TYPE_ID,
      title: "Managed consultation",
      slug: "managed-consultation",
      length: 30,
      teamId: 10,
      userId: null,
    },
  });
  await prisma.eventType.create({
    data: {
      id: MEMBER_A_CHILD_EVENT_TYPE_ID,
      title: "Managed consultation",
      slug: "managed-consultation-a",
      length: 30,
      userId: MEMBER_A_USER_ID,
      parentId: PARENT_EVENT_TYPE_ID,
    },
  });
  await prisma.eventType.create({
    data: {
      id: MEMBER_B_CHILD_EVENT_TYPE_ID,
      title: "Managed consultation",
      slug: "managed-consultation-b",
      length: 30,
      userId: MEMBER_B_USER_ID,
      parentId: PARENT_EVENT_TYPE_ID,
    },
  });
  await prisma.eventType.create({
    data: {
      id: UNRELATED_EVENT_TYPE_ID,
      title: "Someone else",
      slug: "someone-else",
      length: 15,
      userId: OUTSIDER_USER_ID,
    },
  });

  await prisma.webhook.create({
    data: {
      id: "parent-active-webhook",
      subscriberUrl: PARENT_SUBSCRIBER_URL,
      secret: PARENT_SIGNING_SECRET,
      eventTypeId: PARENT_EVENT_TYPE_ID,
      active: true,
      eventTriggers: [WebhookTriggerEvents.BOOKING_CREATED],
      appId: null,
    },
  });
  await prisma.webhook.create({
    data: {
      id: "parent-inactive-webhook",
      subscriberUrl: "https://subscriber.example/parent-inactive",
      secret: INACTIVE_PARENT_SIGNING_SECRET,
      eventTypeId: PARENT_EVENT_TYPE_ID,
      active: false,
      eventTriggers: [WebhookTriggerEvents.BOOKING_CREATED],
      appId: null,
    },
  });
  await prisma.webhook.create({
    data: {
      id: "child-a-webhook",
      subscriberUrl: CHILD_SUBSCRIBER_URL,
      secret: CHILD_SIGNING_SECRET,
      eventTypeId: MEMBER_A_CHILD_EVENT_TYPE_ID,
      active: true,
      eventTriggers: [WebhookTriggerEvents.BOOKING_CREATED],
      appId: null,
    },
  });
  await prisma.webhook.create({
    data: {
      id: "unrelated-webhook",
      subscriberUrl: UNRELATED_SUBSCRIBER_URL,
      secret: UNRELATED_SIGNING_SECRET,
      eventTypeId: UNRELATED_EVENT_TYPE_ID,
      active: true,
      eventTriggers: [WebhookTriggerEvents.BOOKING_CREATED],
      appId: null,
    },
  });
}

describe("webhook list parent event type signing secret", () => {
  beforeEach(async () => {
    await resetRows();
    await seedManagedEventWebhooks();
  });

  test("an assigned member who lists their child event type cannot obtain the parent webhook signing secret", async () => {
    const deliverySubscribers = await getWebhooks({
      eventTypeId: MEMBER_B_CHILD_EVENT_TYPE_ID,
      userId: MEMBER_B_USER_ID,
      triggerEvent: WebhookTriggerEvents.BOOKING_CREATED,
    });
    const parentDelivery = deliverySubscribers.find(
      (subscriber) => subscriber.subscriberUrl === PARENT_SUBSCRIBER_URL
    );
    expect(parentDelivery?.secret).toBeTruthy();
    const genuineSignature = createWebhookSignature({
      secret: parentDelivery?.secret,
      body: BOOKING_BODY,
    });
    expect(genuineSignature).not.toBe("no-secret-provided");

    const memberA = await signedInCaller(MEMBER_A_USER_ID);
    const listedForMemberA = await memberA.list({ eventTypeId: MEMBER_A_CHILD_EVENT_TYPE_ID });

    const memberB = await signedInCaller(MEMBER_B_USER_ID);
    const listedForMemberB = await memberB.list({ eventTypeId: MEMBER_B_CHILD_EVENT_TYPE_ID });

    const webhooksAfter = await prisma.webhook.findMany({ select: { id: true } });
    expect(webhooksAfter.map((webhook) => webhook.id).sort()).toEqual(
      ["parent-active-webhook", "parent-inactive-webhook", "child-a-webhook", "unrelated-webhook"].sort()
    );

    for (const listed of [listedForMemberA, listedForMemberB]) {
      const serialized = JSON.stringify(listed);
      expect(serialized).not.toContain(PARENT_SIGNING_SECRET);
      expect(serialized).not.toContain(INACTIVE_PARENT_SIGNING_SECRET);
      expect(serialized).not.toContain(UNRELATED_SIGNING_SECRET);
      expect(signaturesFromResponse(listed)).not.toContain(genuineSignature);
      expect(listed.some((webhook) => webhook.subscriberUrl === CHILD_SUBSCRIBER_URL)).toBe(
        listed === listedForMemberA
      );
    }
  });

  test("a signed-in user who does not own the child event type is refused before any webhook is returned", async () => {
    const outsider = await signedInCaller(OUTSIDER_USER_ID);

    await expect(outsider.list({ eventTypeId: MEMBER_A_CHILD_EVENT_TYPE_ID })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    try {
      await outsider.list({ eventTypeId: MEMBER_A_CHILD_EVENT_TYPE_ID });
    } catch (error) {
      expect(JSON.stringify(error)).not.toContain(PARENT_SIGNING_SECRET);
    }
  });
});

import prismock from "@calcom/testing/lib/__mocks__/prisma";
import { AppCategories, MembershipRole, WebhookTriggerEvents } from "@calcom/prisma/enums";
import { createContextInner } from "@calcom/trpc/server/createContext";
import { createCallerFactory } from "@calcom/trpc/server/trpc";
import type { Session } from "next-auth";
import { afterEach, describe, expect, test, vi } from "vitest";
import { credentialsRouter } from "./_router";

const createCredentialsCaller = createCallerFactory(credentialsRouter);

const PLACEHOLDER_KEY = { placeholder: true };
const ZOOM_LOCATION = [{ type: "integrations:zoom" }];
const DAILY_LOCATION = [{ type: "integrations:daily" }];

type SignedInUser = {
  id: number;
  uuid: string;
  email: string;
  name: string | null;
  metadata: unknown;
};

function sessionFor(user: SignedInUser): Session {
  return {
    hasValidLicense: true,
    expires: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    upId: `usr-${user.id}`,
    user: {
      id: user.id,
      uuid: user.uuid,
      email: user.email,
      name: user.name,
    },
  };
}

async function createUser(email: string): Promise<SignedInUser> {
  const user = await prismock.user.create({
    data: {
      email,
      username: email.split("@")[0],
      name: email,
      metadata: {},
    },
    select: {
      id: true,
      uuid: true,
      email: true,
      name: true,
      metadata: true,
    },
  });
  return user;
}

async function createCaller(user: SignedInUser) {
  const ctx = await createContextInner({
    locale: "en",
    session: sessionFor(user),
  });
  return createCredentialsCaller(ctx);
}

async function seedApps() {
  await prismock.app.createMany({
    data: [
      {
        slug: "zoom",
        dirName: "zoomvideo",
        categories: [AppCategories.conferencing, AppCategories.video],
        enabled: true,
      },
      {
        slug: "team-calendar",
        dirName: "team-calendar",
        categories: [AppCategories.calendar],
        enabled: true,
      },
      {
        slug: "zapier",
        dirName: "zapier",
        categories: [AppCategories.automation],
        enabled: true,
      },
      {
        slug: "make",
        dirName: "make",
        categories: [AppCategories.automation],
        enabled: true,
      },
      {
        slug: "closecom",
        dirName: "closecom",
        categories: [AppCategories.crm],
        enabled: true,
      },
    ],
  });
}

async function createTeam(name: string) {
  return prismock.team.create({
    data: {
      name,
      slug: name,
    },
    select: { id: true },
  });
}

async function addMembership(userId: number, teamId: number, role: MembershipRole, accepted: boolean) {
  await prismock.membership.create({
    data: {
      userId,
      teamId,
      role,
      accepted,
    },
  });
}

/**
 * Team integrations the signed-in caller must not be able to remove unless they
 * are an accepted owner or admin of this team.
 */
async function createTeamIntegrations(teamId: number, ownerId: number) {
  const video = await prismock.credential.create({
    data: {
      type: "zoom_video",
      key: PLACEHOLDER_KEY,
      appId: "zoom",
      teamId,
    },
    select: { id: true },
  });
  const calendar = await prismock.credential.create({
    data: {
      type: "team_calendar",
      key: PLACEHOLDER_KEY,
      appId: "team-calendar",
      teamId,
    },
    select: { id: true },
  });
  const zapier = await prismock.credential.create({
    data: {
      type: "zapier_automation",
      key: PLACEHOLDER_KEY,
      appId: "zapier",
      teamId,
    },
    select: { id: true },
  });
  const make = await prismock.credential.create({
    data: {
      type: "make_automation",
      key: PLACEHOLDER_KEY,
      appId: "make",
      teamId,
    },
    select: { id: true },
  });
  const crm = await prismock.credential.create({
    data: {
      type: "closecom_crm",
      key: PLACEHOLDER_KEY,
      appId: "closecom",
      teamId,
    },
    select: { id: true },
  });

  const parentEvent = await prismock.eventType.create({
    data: {
      title: "Team meeting",
      slug: `team-meeting-${teamId}`,
      length: 30,
      teamId,
      locations: ZOOM_LOCATION,
      metadata: { apps: { closecom: { enabled: true } } },
    },
    select: { id: true },
  });
  const managedChild = await prismock.eventType.create({
    data: {
      title: "Managed child",
      slug: `managed-child-${teamId}`,
      length: 30,
      userId: ownerId,
      parentId: parentEvent.id,
      locations: ZOOM_LOCATION,
    },
    select: { id: true },
  });
  const calendarEvent = await prismock.eventType.create({
    data: {
      title: "Calendar event",
      slug: `calendar-event-${teamId}`,
      length: 30,
      teamId,
      locations: [{ type: "integrations:daily" }],
    },
    select: { id: true },
  });
  const destinationCalendar = await prismock.destinationCalendar.create({
    data: {
      integration: "team_calendar",
      externalId: `calendar-${teamId}`,
      eventTypeId: calendarEvent.id,
      credentialId: calendar.id,
    },
    select: { id: true },
  });

  const zapierKey = await prismock.apiKey.create({
    data: {
      userId: ownerId,
      teamId,
      appId: "zapier",
      hashedKey: `placeholder-zapier-${teamId}`,
    },
    select: { id: true },
  });
  const makeKey = await prismock.apiKey.create({
    data: {
      userId: ownerId,
      teamId,
      appId: "make",
      hashedKey: `placeholder-make-${teamId}`,
    },
    select: { id: true },
  });
  const zapierWebhook = await prismock.webhook.create({
    data: {
      id: `zapier-hook-${teamId}`,
      teamId,
      appId: "zapier",
      subscriberUrl: "https://example.com/zapier",
      eventTriggers: [WebhookTriggerEvents.BOOKING_CREATED],
    },
    select: { id: true },
  });
  const makeWebhook = await prismock.webhook.create({
    data: {
      id: `make-hook-${teamId}`,
      teamId,
      appId: "make",
      subscriberUrl: "https://example.com/make",
      eventTriggers: [WebhookTriggerEvents.BOOKING_CREATED],
    },
    select: { id: true },
  });

  return {
    video,
    calendar,
    zapier,
    make,
    crm,
    parentEvent,
    managedChild,
    calendarEvent,
    destinationCalendar,
    zapierKey,
    makeKey,
    zapierWebhook,
    makeWebhook,
  };
}

async function attemptDelete(caller: Awaited<ReturnType<typeof createCaller>>, id: number, teamId?: number) {
  try {
    await caller.delete({ id, teamId });
    return { rejected: false as const };
  } catch (error) {
    return { rejected: true as const, error };
  }
}

async function expectTeamUntouched(
  teamId: number,
  resources: Awaited<ReturnType<typeof createTeamIntegrations>>
) {
  const credentials = await prismock.credential.findMany({
    where: { teamId },
    select: { id: true },
  });
  expect(credentials.map((credential) => credential.id).sort()).toEqual(
    [
      resources.video.id,
      resources.calendar.id,
      resources.zapier.id,
      resources.make.id,
      resources.crm.id,
    ].sort()
  );

  const parent = await prismock.eventType.findUnique({
    where: { id: resources.parentEvent.id },
    select: { locations: true, hidden: true },
  });
  const child = await prismock.eventType.findUnique({
    where: { id: resources.managedChild.id },
    select: { locations: true, hidden: true },
  });
  expect(parent?.locations).toEqual(ZOOM_LOCATION);
  expect(parent?.hidden).toBe(false);
  expect(child?.locations).toEqual(ZOOM_LOCATION);

  const destination = await prismock.destinationCalendar.findUnique({
    where: { id: resources.destinationCalendar.id },
    select: { id: true },
  });
  expect(destination).not.toBeNull();

  const apiKeys = await prismock.apiKey.findMany({
    where: { teamId },
    select: { id: true, appId: true },
  });
  expect(apiKeys.map((key) => key.id).sort()).toEqual([resources.zapierKey.id, resources.makeKey.id].sort());

  const webhooks = await prismock.webhook.findMany({
    where: { teamId },
    select: { id: true },
  });
  expect(webhooks.map((hook) => hook.id).sort()).toEqual(
    [resources.zapierWebhook.id, resources.makeWebhook.id].sort()
  );
}

describe("viewer.credentials.delete team authorization", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("a signed-out caller cannot delete a team credential", async () => {
    await seedApps();
    const owner = await createUser("owner-signed-out@example.com");
    const team = await createTeam("signed-out-team");
    const resources = await createTeamIntegrations(team.id, owner.id);
    const ctx = await createContextInner({ locale: "en", session: null });
    const caller = createCredentialsCaller(ctx);

    const result = await attemptDelete(caller, resources.video.id, team.id);

    expect(result.rejected).toBe(true);
    await expectTeamUntouched(team.id, resources);
  });

  test("an accepted owner can delete that team's credential and only that team's records", async () => {
    await seedApps();
    const owner = await createUser("owner-allowed@example.com");
    const outsiderOwner = await createUser("outsider-owner@example.com");
    const team = await createTeam("allowed-team");
    const otherTeam = await createTeam("bystander-team");
    await addMembership(owner.id, team.id, MembershipRole.OWNER, true);
    const resources = await createTeamIntegrations(team.id, owner.id);
    const bystander = await createTeamIntegrations(otherTeam.id, outsiderOwner.id);
    const caller = await createCaller(owner);

    const result = await attemptDelete(caller, resources.video.id, team.id);

    expect(result.rejected).toBe(false);
    const deleted = await prismock.credential.findUnique({
      where: { id: resources.video.id },
      select: { id: true },
    });
    expect(deleted).toBeNull();
    const parent = await prismock.eventType.findUnique({
      where: { id: resources.parentEvent.id },
      select: { locations: true },
    });
    const child = await prismock.eventType.findUnique({
      where: { id: resources.managedChild.id },
      select: { locations: true },
    });
    expect(parent?.locations).toEqual(DAILY_LOCATION);
    expect(child?.locations).toEqual(DAILY_LOCATION);
    await expectTeamUntouched(otherTeam.id, bystander);
    const calendarStillThere = await prismock.credential.findUnique({
      where: { id: resources.calendar.id },
      select: { id: true },
    });
    expect(calendarStillThere).not.toBeNull();
  });

  test("an accepted admin can delete that team's calendar credential and its destination calendar", async () => {
    await seedApps();
    const admin = await createUser("admin-allowed@example.com");
    const owner = await createUser("calendar-owner@example.com");
    const team = await createTeam("calendar-team");
    await addMembership(admin.id, team.id, MembershipRole.ADMIN, true);
    const resources = await createTeamIntegrations(team.id, owner.id);
    const caller = await createCaller(admin);

    const result = await attemptDelete(caller, resources.calendar.id, team.id);

    expect(result.rejected).toBe(false);
    expect(
      await prismock.credential.findUnique({ where: { id: resources.calendar.id }, select: { id: true } })
    ).toBeNull();
    expect(
      await prismock.destinationCalendar.findUnique({
        where: { id: resources.destinationCalendar.id },
        select: { id: true },
      })
    ).toBeNull();
    expect(
      await prismock.credential.findUnique({ where: { id: resources.video.id }, select: { id: true } })
    ).not.toBeNull();
  });

  test.each([
    ["no membership", MembershipRole.OWNER, false, false],
    ["a pending owner invite", MembershipRole.OWNER, false, true],
    ["an accepted member", MembershipRole.MEMBER, true, true],
  ] as const)("%s cannot delete the team's video, calendar, automation, or crm credentials", async (_label, role, accepted, createMembership) => {
    await seedApps();
    const owner = await createUser(`victim-owner-${role}-${accepted}@example.com`);
    const callerUser = await createUser(`caller-${role}-${accepted}@example.com`);
    const team = await createTeam(`victim-${role}-${accepted}`);
    await addMembership(owner.id, team.id, MembershipRole.OWNER, true);
    if (createMembership) {
      await addMembership(callerUser.id, team.id, role, accepted);
    }
    const resources = await createTeamIntegrations(team.id, owner.id);
    const caller = await createCaller(callerUser);

    for (const credentialId of [
      resources.video.id,
      resources.calendar.id,
      resources.zapier.id,
      resources.make.id,
      resources.crm.id,
    ]) {
      await attemptDelete(caller, credentialId, team.id);
    }

    await expectTeamUntouched(team.id, resources);
  });

  test("admin of one team cannot delete another team's credential by sending either team id", async () => {
    await seedApps();
    const admin = await createUser("cross-admin@example.com");
    const victimOwner = await createUser("cross-victim@example.com");
    const teamA = await createTeam("team-a");
    const teamB = await createTeam("team-b");
    await addMembership(admin.id, teamA.id, MembershipRole.ADMIN, true);
    await addMembership(victimOwner.id, teamB.id, MembershipRole.OWNER, true);
    const teamAResources = await createTeamIntegrations(teamA.id, admin.id);
    const teamBResources = await createTeamIntegrations(teamB.id, victimOwner.id);
    const caller = await createCaller(admin);

    await attemptDelete(caller, teamBResources.video.id, teamB.id);
    await attemptDelete(caller, teamBResources.calendar.id, teamA.id);
    await attemptDelete(caller, teamBResources.zapier.id, teamA.id);
    await attemptDelete(caller, teamAResources.video.id, teamB.id);

    await expectTeamUntouched(teamB.id, teamBResources);
    const teamAVideo = await prismock.credential.findUnique({
      where: { id: teamAResources.video.id },
      select: { id: true, teamId: true },
    });
    expect(teamAVideo).toEqual({ id: teamAResources.video.id, teamId: teamA.id });
    const teamAParent = await prismock.eventType.findUnique({
      where: { id: teamAResources.parentEvent.id },
      select: { locations: true },
    });
    expect(teamAParent?.locations).toEqual(ZOOM_LOCATION);
  });

  test("a caller-supplied team id is ignored when the credential belongs to the signed-in user", async () => {
    await seedApps();
    const user = await createUser("own-credential@example.com");
    const victimOwner = await createUser("foreign-team-owner@example.com");
    const foreignTeam = await createTeam("foreign-team");
    await addMembership(victimOwner.id, foreignTeam.id, MembershipRole.OWNER, true);
    const foreign = await createTeamIntegrations(foreignTeam.id, victimOwner.id);
    const ownCredential = await prismock.credential.create({
      data: {
        type: "zoom_video",
        key: PLACEHOLDER_KEY,
        appId: "zoom",
        userId: user.id,
      },
      select: { id: true },
    });
    const ownEvent = await prismock.eventType.create({
      data: {
        title: "Personal",
        slug: "personal",
        length: 30,
        userId: user.id,
        locations: ZOOM_LOCATION,
      },
      select: { id: true },
    });
    const caller = await createCaller(user);

    const result = await attemptDelete(caller, ownCredential.id, foreignTeam.id);

    expect(result.rejected).toBe(false);
    expect(
      await prismock.credential.findUnique({ where: { id: ownCredential.id }, select: { id: true } })
    ).toBeNull();
    const ownLocations = await prismock.eventType.findUnique({
      where: { id: ownEvent.id },
      select: { locations: true },
    });
    expect(ownLocations?.locations).toEqual(DAILY_LOCATION);
    await expectTeamUntouched(foreignTeam.id, foreign);
  });

  test("deletion is limited to the credential that was on the authorized team at delete time", async () => {
    await seedApps();
    const admin = await createUser("toctou-admin@example.com");
    const otherOwner = await createUser("toctou-other@example.com");
    const teamA = await createTeam("toctou-a");
    const teamB = await createTeam("toctou-b");
    await addMembership(admin.id, teamA.id, MembershipRole.ADMIN, true);
    await addMembership(otherOwner.id, teamB.id, MembershipRole.OWNER, true);
    const credential = await prismock.credential.create({
      data: {
        type: "zoom_video",
        key: PLACEHOLDER_KEY,
        appId: "zoom",
        teamId: teamA.id,
      },
      select: { id: true },
    });
    await prismock.eventType.create({
      data: {
        title: "A",
        slug: "toctou-a",
        length: 30,
        teamId: teamA.id,
        locations: ZOOM_LOCATION,
      },
    });
    const teamBResources = await createTeamIntegrations(teamB.id, otherOwner.id);

    const originalFindFirst = prismock.credential.findFirst.bind(prismock.credential);
    let moved = false;
    vi.spyOn(prismock.credential, "findFirst").mockImplementation(async (args) => {
      const found = await originalFindFirst(args);
      if (!moved && found && found.id === credential.id) {
        moved = true;
        await prismock.credential.update({
          where: { id: credential.id },
          data: { teamId: teamB.id },
        });
      }
      return found;
    });

    const caller = await createCaller(admin);
    await attemptDelete(caller, credential.id, teamA.id);

    const surviving = await prismock.credential.findUnique({
      where: { id: credential.id },
      select: { id: true, teamId: true },
    });
    expect(surviving).toEqual({ id: credential.id, teamId: teamB.id });
    await expectTeamUntouched(teamB.id, teamBResources);
  });
});

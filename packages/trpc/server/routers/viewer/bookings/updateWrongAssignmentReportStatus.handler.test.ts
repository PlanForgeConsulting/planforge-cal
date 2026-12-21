import { randomUUID } from "node:crypto";
import { BookingRepository } from "@calcom/features/bookings/repositories/BookingRepository";
import { WrongAssignmentReportRepository } from "@calcom/features/bookings/repositories/WrongAssignmentReportRepository";
import { WrongAssignmentReportService } from "@calcom/features/bookings/services/WrongAssignmentReportService";
import { MembershipRole, WrongAssignmentReportStatus } from "@calcom/prisma/enums";
import { createCallerFactory } from "@calcom/trpc/server/trpc";
import type { TrpcSessionUser } from "@calcom/trpc/server/types";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { bookingsRouter } from "./_router";
import { reportWrongAssignmentHandler } from "./reportWrongAssignment.handler";
import { updateWrongAssignmentReportStatusHandler } from "./updateWrongAssignmentReportStatus.handler";
import { ZUpdateWrongAssignmentReportStatusInputSchema } from "./updateWrongAssignmentReportStatus.schema";

/**
 * The in-memory client stands in for Prisma. Membership rows are the authorization
 * source a fix has to read; report writes are recorded so a status change that is
 * rolled back after the fact still fails the test.
 */
const harness = vi.hoisted(() => {
  type ReportRow = {
    id: string;
    bookingUid: string;
    reportedById: number | null;
    correctAssignee: string | null;
    additionalNotes: string;
    teamId: number | null;
    status: string;
    reviewedById: number | null;
    reviewedAt: Date | null;
  };

  type MembershipRow = {
    id: number;
    userId: number;
    teamId: number;
    accepted: boolean;
    role: string;
  };

  type Write = {
    reportId: string;
    before: { status: string; reviewedById: number | null; reviewedAt: string | null; teamId: number | null };
    after: { status: string; reviewedById: number | null; reviewedAt: string | null; teamId: number | null };
  };

  const reports: ReportRow[] = [];
  const memberships: MembershipRow[] = [];
  const bookings = new Map<string, Record<string, unknown>>();
  const users = new Map<number, Record<string, unknown>>();
  const writes: Write[] = [];
  let swapTeamAfterRead: { reportId: string; nextTeamId: number } | null = null;

  function clone<T>(value: T): T {
    return structuredClone(value);
  }

  function matchField(actual: unknown, expected: unknown): boolean {
    if (expected instanceof Date) {
      return actual instanceof Date && actual.getTime() === expected.getTime();
    }
    if (expected && typeof expected === "object") {
      const record = expected as Record<string, unknown>;
      if ("in" in record && Array.isArray(record.in)) {
        return record.in.includes(actual);
      }
      if ("equals" in record) {
        return actual === record.equals;
      }
      if ("not" in record) {
        return !matchField(actual, record.not);
      }
      return false;
    }
    return actual === expected;
  }

  function matchesWhere(row: Record<string, unknown>, where: Record<string, unknown> | undefined): boolean {
    if (!where) return true;
    if (where.userId_teamId && typeof where.userId_teamId === "object") {
      const compound = where.userId_teamId as { userId: number; teamId: number };
      return matchesWhere(row, {
        ...where,
        userId: compound.userId,
        teamId: compound.teamId,
        userId_teamId: undefined,
      });
    }
    if (where.AND) {
      const clauses = Array.isArray(where.AND) ? where.AND : [where.AND];
      if (!clauses.every((clause) => matchesWhere(row, clause as Record<string, unknown>))) return false;
    }
    if (where.OR) {
      const clauses = Array.isArray(where.OR) ? where.OR : [where.OR];
      if (!clauses.some((clause) => matchesWhere(row, clause as Record<string, unknown>))) return false;
    }
    if (where.NOT && matchesWhere(row, where.NOT as Record<string, unknown>)) return false;
    for (const [key, expected] of Object.entries(where)) {
      if (key === "AND" || key === "OR" || key === "NOT" || key === "userId_teamId") continue;
      if (expected === undefined) continue;
      if (!matchField(row[key], expected)) return false;
    }
    return true;
  }

  function snapshotReport(row: ReportRow) {
    return {
      status: row.status,
      reviewedById: row.reviewedById,
      reviewedAt: row.reviewedAt ? row.reviewedAt.toISOString() : null,
      teamId: row.teamId,
    };
  }

  function takeSwap(row: ReportRow | undefined, where: Record<string, unknown> | undefined) {
    if (!row || !swapTeamAfterRead || !where) return;
    if (where.id !== swapTeamAfterRead.reportId) return;
    row.teamId = swapTeamAfterRead.nextTeamId;
    swapTeamAfterRead = null;
  }

  const prisma = {
    wrongAssignmentReport: {
      async findUnique(args: { where: Record<string, unknown>; select?: unknown }) {
        const row = reports.find((report) =>
          matchesWhere(report as unknown as Record<string, unknown>, args.where)
        );
        const snapshot = row ? clone(row) : null;
        takeSwap(row, args.where);
        return snapshot;
      },
      async findFirst(args: { where: Record<string, unknown>; select?: unknown }) {
        return this.findUnique(args);
      },
      async findMany() {
        return reports.map((report) => clone(report));
      },
      async create(args: { data: Partial<ReportRow>; select?: unknown }) {
        const row: ReportRow = {
          id: args.data.id ?? randomUUID(),
          bookingUid: args.data.bookingUid ?? "",
          reportedById: args.data.reportedById ?? null,
          correctAssignee: args.data.correctAssignee ?? null,
          additionalNotes: args.data.additionalNotes ?? "",
          teamId: args.data.teamId ?? null,
          status: args.data.status ?? WrongAssignmentReportStatus.PENDING,
          reviewedById: args.data.reviewedById ?? null,
          reviewedAt: args.data.reviewedAt ?? null,
        };
        reports.push(row);
        return clone(row);
      },
      async update(args: { where: Record<string, unknown>; data: Partial<ReportRow>; select?: unknown }) {
        const row = reports.find((report) =>
          matchesWhere(report as unknown as Record<string, unknown>, args.where)
        );
        if (!row) {
          const error = new Error("Record to update not found");
          throw error;
        }
        const before = snapshotReport(row);
        Object.assign(row, args.data);
        writes.push({ reportId: row.id, before, after: snapshotReport(row) });
        return clone(row);
      },
    },
    membership: {
      async findUnique(args: { where: Record<string, unknown> }) {
        const row = memberships.find((membership) =>
          matchesWhere(membership as unknown as Record<string, unknown>, args.where)
        );
        return row ? clone(row) : null;
      },
      async findFirst(args: { where: Record<string, unknown> }) {
        return this.findUnique(args);
      },
      async findMany(args: { where?: Record<string, unknown> }) {
        return memberships
          .filter((membership) => matchesWhere(membership as unknown as Record<string, unknown>, args?.where))
          .map((membership) => clone(membership));
      },
    },
    booking: {
      async findUnique(args: { where: { uid?: string; id?: number } }) {
        if (args.where.uid) return clone(bookings.get(args.where.uid) ?? null);
        for (const booking of bookings.values()) {
          if (booking.id === args.where.id) return clone(booking);
        }
        return null;
      },
    },
    user: {
      async findUnique(args: { where: Record<string, unknown> }) {
        const id = typeof args.where.id === "number" ? args.where.id : undefined;
        if (id === undefined) return null;
        const user = users.get(id);
        if (!user) return null;
        if (!matchesWhere(user, args.where)) return null;
        return clone(user);
      },
      async findFirst(args: { where: Record<string, unknown> }) {
        return this.findUnique(args);
      },
    },
    eventType: {
      async findFirst() {
        return null;
      },
    },
    webhook: {
      async findMany() {
        return [];
      },
    },
    profile: {
      async findFirst() {
        return null;
      },
      async findUnique() {
        return null;
      },
      async findMany() {
        return [];
      },
    },
    async $transaction<T>(input: ((tx: typeof prisma) => Promise<T>) | Promise<unknown>[]) {
      if (typeof input === "function") return input(prisma);
      return Promise.all(input);
    },
  };

  const moduleExports = new Proxy(
    {
      __esModule: true,
      default: prisma,
      prisma,
      readonlyPrisma: prisma,
    },
    {
      get(target, prop) {
        if (prop in target) return target[prop as keyof typeof target];
        if (prop === "then") return undefined;
        return {};
      },
    }
  );

  return {
    prisma,
    moduleExports,
    reports,
    memberships,
    bookings,
    users,
    writes,
    armTeamSwap(reportId: string, nextTeamId: number) {
      swapTeamAfterRead = { reportId, nextTeamId };
    },
    reset() {
      reports.length = 0;
      memberships.length = 0;
      bookings.clear();
      users.clear();
      writes.length = 0;
      swapTeamAfterRead = null;
    },
  };
});

vi.mock("@calcom/prisma", () => harness.moduleExports);

const TEAM_ID = 50;
const OTHER_TEAM_ID = 90;
const BOOKING_UID = "booking-uid-wrong-assignment";

const memberId = 10;
const outsiderId = 11;
const teamAdminId = 12;
const teamOwnerId = 13;
const otherTeamAdminId = 14;
const invitedAdminId = 15;
const systemAdminId = 16;

function sessionUser(id: number, email: string, role = "USER"): NonNullable<TrpcSessionUser> {
  return {
    id,
    email,
    name: email,
    locale: "en",
    username: `user${id}`,
    role,
  } as NonNullable<TrpcSessionUser>;
}

function seedUser(id: number, email: string, role = "USER") {
  harness.users.set(id, {
    id,
    uuid: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
    username: `user${id}`,
    name: `User ${id}`,
    email,
    locale: "en",
    role,
    locked: false,
    metadata: null,
    selectedCalendars: [],
    profiles: [],
    timeZone: "UTC",
    weekStart: "Monday",
    bufferTime: 0,
    hideBranding: false,
    twoFactorEnabled: false,
    completedOnboarding: true,
    identityProvider: "CAL",
    requiresBookerEmailVerification: false,
  });
}

function seedMembership(userId: number, teamId: number, role: string, accepted: boolean) {
  harness.memberships.push({
    id: harness.memberships.length + 1,
    userId,
    teamId,
    role,
    accepted,
  });
}

function seedBooking(organizerId: number) {
  const organizer = harness.users.get(organizerId);
  harness.bookings.set(BOOKING_UID, {
    id: 100,
    uid: BOOKING_UID,
    title: "Round robin intro",
    startTime: new Date("2026-01-15T15:00:00.000Z"),
    endTime: new Date("2026-01-15T15:30:00.000Z"),
    status: "ACCEPTED",
    userId: organizerId,
    user: {
      id: organizerId,
      email: organizer?.email,
      name: organizer?.name,
    },
    eventType: {
      id: 7,
      title: "Round robin",
      slug: "round-robin",
      teamId: TEAM_ID,
      team: { id: TEAM_ID, parentId: null },
      parent: null,
      hosts: [],
      users: [],
    },
    attendees: [{ email: "guest@example.com", name: "Guest" }],
    assignmentReason: [{ reasonString: "Round robin" }],
  });
}

function seedReport(overrides: Partial<(typeof harness.reports)[number]> = {}) {
  const row = {
    id: overrides.id ?? randomUUID(),
    bookingUid: overrides.bookingUid ?? `booking-${randomUUID()}`,
    reportedById: overrides.reportedById ?? memberId,
    correctAssignee: overrides.correctAssignee ?? null,
    additionalNotes: overrides.additionalNotes ?? "Wrong host",
    teamId: overrides.teamId === undefined ? TEAM_ID : overrides.teamId,
    status: overrides.status ?? WrongAssignmentReportStatus.PENDING,
    reviewedById: overrides.reviewedById ?? null,
    reviewedAt: overrides.reviewedAt ?? null,
  };
  harness.reports.push(row);
  return row;
}

function writeChanged(write: (typeof harness.writes)[number]) {
  return (
    write.before.status !== write.after.status ||
    write.before.reviewedById !== write.after.reviewedById ||
    write.before.reviewedAt !== write.after.reviewedAt
  );
}

async function updateStatus(
  user: NonNullable<TrpcSessionUser>,
  reportId: string,
  status: WrongAssignmentReportStatus
) {
  const input = ZUpdateWrongAssignmentReportStatusInputSchema.parse({ reportId, status });
  return updateWrongAssignmentReportStatusHandler({
    ctx: { user },
    input,
  });
}

async function expectStatusUnchanged(reportId: string, action: () => Promise<unknown>) {
  const before = harness.reports.find((report) => report.id === reportId);
  if (!before) throw new Error("missing report");
  const snapshot = {
    status: before.status,
    reviewedById: before.reviewedById,
    reviewedAt: before.reviewedAt,
    teamId: before.teamId,
  };
  const writesBefore = harness.writes.length;
  await action().catch(() => undefined);
  const after = harness.reports.find((report) => report.id === reportId);
  expect(after?.status).toBe(snapshot.status);
  expect(after?.reviewedById).toBe(snapshot.reviewedById);
  expect(after?.reviewedAt).toEqual(snapshot.reviewedAt);
  expect(
    harness.writes.slice(writesBefore).some((write) => write.reportId === reportId && writeChanged(write))
  ).toBe(false);
}

const createBookingsCaller = createCallerFactory(bookingsRouter);

describe("updateWrongAssignmentReportStatus authorization", () => {
  const member = sessionUser(memberId, "member@example.com");
  const outsider = sessionUser(outsiderId, "outsider@example.com");
  const teamAdmin = sessionUser(teamAdminId, "admin@example.com");
  const teamOwner = sessionUser(teamOwnerId, "owner@example.com");
  const otherTeamAdmin = sessionUser(otherTeamAdminId, "other-admin@example.com");
  const invitedAdmin = sessionUser(invitedAdminId, "invited-admin@example.com");
  const systemAdmin = sessionUser(systemAdminId, "system-admin@example.com", "ADMIN");

  beforeEach(() => {
    harness.reset();
    seedUser(memberId, member.email);
    seedUser(outsiderId, outsider.email);
    seedUser(teamAdminId, teamAdmin.email);
    seedUser(teamOwnerId, teamOwner.email);
    seedUser(otherTeamAdminId, otherTeamAdmin.email);
    seedUser(invitedAdminId, invitedAdmin.email);
    seedUser(systemAdminId, systemAdmin.email, "ADMIN");
    seedMembership(memberId, TEAM_ID, MembershipRole.MEMBER, true);
    seedMembership(teamAdminId, TEAM_ID, MembershipRole.ADMIN, true);
    seedMembership(teamOwnerId, TEAM_ID, MembershipRole.OWNER, true);
    seedMembership(otherTeamAdminId, OTHER_TEAM_ID, MembershipRole.ADMIN, true);
    seedMembership(invitedAdminId, TEAM_ID, MembershipRole.ADMIN, false);
    seedBooking(memberId);
  });

  it("does not let the member who filed the report resolve it with the id the filing response returns", async () => {
    const filed = await reportWrongAssignmentHandler({
      ctx: { user: member },
      input: {
        bookingUid: BOOKING_UID,
        additionalNotes: "This meeting was assigned to the wrong host",
        correctAssignee: "right-host@example.com",
      },
    });

    const parsed = ZUpdateWrongAssignmentReportStatusInputSchema.safeParse({
      reportId: filed.reportId,
      status: WrongAssignmentReportStatus.RESOLVED,
    });
    expect(parsed.success).toBe(true);

    const stored = harness.reports.find((report) => report.id === filed.reportId);
    expect(stored?.status).toBe(WrongAssignmentReportStatus.PENDING);
    expect(stored?.teamId).toBe(TEAM_ID);
    expect(stored?.reviewedById).toBeNull();

    await expectStatusUnchanged(filed.reportId, () =>
      updateStatus(member, filed.reportId, WrongAssignmentReportStatus.RESOLVED)
    );
    const after = harness.reports.find((report) => report.id === filed.reportId);
    expect(after?.reviewedById).not.toBe(member.id);
  });

  it.each([
    WrongAssignmentReportStatus.RESOLVED,
    WrongAssignmentReportStatus.DISMISSED,
    WrongAssignmentReportStatus.PENDING,
  ])("does not let a signed-in user outside the team set status %s when they know the report id", async (status) => {
    const report = seedReport({ status: WrongAssignmentReportStatus.REVIEWED, reviewedById: teamAdminId });
    await expectStatusUnchanged(report.id, () => updateStatus(outsider, report.id, status));
    expect(harness.reports.find((row) => row.id === report.id)?.reviewedById).not.toBe(outsider.id);
  });

  it("does not let an accepted team member close another member's report", async () => {
    const report = seedReport({ reportedById: outsiderId });
    await expectStatusUnchanged(report.id, () =>
      updateStatus(member, report.id, WrongAssignmentReportStatus.DISMISSED)
    );
  });

  it("does not let an admin of a different team update the report", async () => {
    const report = seedReport();
    await expectStatusUnchanged(report.id, () =>
      updateStatus(otherTeamAdmin, report.id, WrongAssignmentReportStatus.RESOLVED)
    );
    expect(harness.reports.find((row) => row.id === report.id)?.reviewedById).not.toBe(otherTeamAdmin.id);
  });

  it("does not let an unaccepted team admin update the report", async () => {
    const report = seedReport();
    await expectStatusUnchanged(report.id, () =>
      updateStatus(invitedAdmin, report.id, WrongAssignmentReportStatus.RESOLVED)
    );
  });

  it("does not let a system admin who is not a team admin or owner update the report", async () => {
    const report = seedReport();
    await expectStatusUnchanged(report.id, () =>
      updateStatus(systemAdmin, report.id, WrongAssignmentReportStatus.DISMISSED)
    );
  });

  it("does not let anyone update a report that has no team", async () => {
    const report = seedReport({ teamId: null });
    await expectStatusUnchanged(report.id, () =>
      updateStatus(teamAdmin, report.id, WrongAssignmentReportStatus.RESOLVED)
    );
    await expectStatusUnchanged(report.id, () =>
      updateStatus(teamOwner, report.id, WrongAssignmentReportStatus.DISMISSED)
    );
    await expectStatusUnchanged(report.id, () =>
      updateStatus(member, report.id, WrongAssignmentReportStatus.PENDING)
    );
  });

  it("does not update a report on another team when the caller administers a different team", async () => {
    const authorizedTeamReport = seedReport({ teamId: TEAM_ID, bookingUid: "booking-on-team" });
    const otherReport = seedReport({ teamId: OTHER_TEAM_ID, bookingUid: "booking-on-other-team" });

    await expectStatusUnchanged(otherReport.id, () =>
      updateStatus(teamAdmin, otherReport.id, WrongAssignmentReportStatus.RESOLVED)
    );
    expect(harness.reports.find((row) => row.id === authorizedTeamReport.id)?.status).toBe(
      WrongAssignmentReportStatus.PENDING
    );
  });

  it("does not keep a status write when the report team changes after the report is read", async () => {
    const report = seedReport({ teamId: TEAM_ID });
    harness.armTeamSwap(report.id, OTHER_TEAM_ID);

    await expectStatusUnchanged(report.id, () =>
      updateStatus(teamAdmin, report.id, WrongAssignmentReportStatus.RESOLVED)
    );

    const stored = harness.reports.find((row) => row.id === report.id);
    expect(stored?.status).toBe(WrongAssignmentReportStatus.PENDING);
    expect(stored?.reviewedById).toBeNull();
    expect(stored?.teamId).toBe(OTHER_TEAM_ID);
  });

  it("lets an accepted admin of the report team resolve it and records that admin as the reviewer", async () => {
    const report = seedReport();
    const result = await updateStatus(teamAdmin, report.id, WrongAssignmentReportStatus.RESOLVED);
    const stored = harness.reports.find((row) => row.id === report.id);
    expect(stored?.status).toBe(WrongAssignmentReportStatus.RESOLVED);
    expect(stored?.reviewedById).toBe(teamAdmin.id);
    expect(result.report.status).toBe(WrongAssignmentReportStatus.RESOLVED);
    expect(result.report.reviewedById).toBe(teamAdmin.id);
  });

  it("lets an accepted owner of the report team dismiss it and records that owner as the reviewer", async () => {
    const report = seedReport();
    await updateStatus(teamOwner, report.id, WrongAssignmentReportStatus.DISMISSED);
    const stored = harness.reports.find((row) => row.id === report.id);
    expect(stored?.status).toBe(WrongAssignmentReportStatus.DISMISSED);
    expect(stored?.reviewedById).toBe(teamOwner.id);
  });

  it("does not create or update a report when the id does not exist", async () => {
    const missingId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    await expect(updateStatus(teamAdmin, missingId, WrongAssignmentReportStatus.RESOLVED)).rejects.toThrow();
    expect(harness.reports.find((row) => row.id === missingId)).toBeUndefined();
    expect(harness.writes).toEqual([]);
  });

  it("returns the new report id from the report service without letting that caller review it", async () => {
    const service = new WrongAssignmentReportService({
      bookingRepo: new BookingRepository(harness.prisma as never),
      wrongAssignmentReportRepo: new WrongAssignmentReportRepository(harness.prisma as never),
    });
    const filed = await service.report({
      userId: member.id,
      userEmail: member.email,
      userName: member.name,
      userLocale: "en",
      bookingUid: BOOKING_UID,
      additionalNotes: "Host should have been someone else",
    });

    await expectStatusUnchanged(filed.reportId, () =>
      updateStatus(member, filed.reportId, WrongAssignmentReportStatus.DISMISSED)
    );
  });

  it("does not let a signed-in member update status through the bookings router", async () => {
    const report = seedReport();
    const caller = createBookingsCaller({
      locale: "en",
      session: {
        user: { id: member.id, email: member.email, name: member.name },
        upId: `usr-${member.id}`,
        expires: new Date(Date.now() + 60_000).toISOString(),
      },
      prisma: harness.prisma,
      insightsDb: harness.prisma,
    } as never);

    await expectStatusUnchanged(report.id, () =>
      caller.updateWrongAssignmentReportStatus({
        reportId: report.id,
        status: WrongAssignmentReportStatus.RESOLVED,
      })
    );
    expect(harness.reports.find((row) => row.id === report.id)?.reviewedById).not.toBe(member.id);
  });
});

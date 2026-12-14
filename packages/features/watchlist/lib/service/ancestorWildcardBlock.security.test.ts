import { randomUUID } from "node:crypto";
import logger from "@calcom/lib/logger";
import type { PrismaClient } from "@calcom/prisma/client";
import { WatchlistAction, WatchlistSource, WatchlistType } from "@calcom/prisma/enums";
import { beforeEach, describe, expect, test } from "vitest";
import { GlobalWatchlistRepository } from "../repository/GlobalWatchlistRepository";
import { OrganizationWatchlistRepository } from "../repository/OrganizationWatchlistRepository";
import { GlobalBlockingService } from "./GlobalBlockingService";
import { OrganizationBlockingService } from "./OrganizationBlockingService";
import { SpamCheckService } from "./SpamCheckService";
import { WatchlistService } from "./WatchlistService";

/**
 * In-memory stand-in for the watchlist queries the repositories send to Prisma.
 * Rows are returned only when they satisfy the where object, including exact
 * membership for `value: { in: [...] }`. A wildcard entry is therefore visible
 * to the blocking services only when their lookup list names that entry.
 */
type WatchlistRow = {
  id: string;
  type: string;
  value: string;
  description: string | null;
  isGlobal: boolean;
  organizationId: number | null;
  action: string;
  source: string;
  lastUpdatedAt: Date;
};

type Where = Record<string, unknown>;

function matchesField(actual: unknown, condition: unknown): boolean {
  if (condition !== null && typeof condition === "object") {
    const filter = condition as Record<string, unknown>;
    if ("in" in filter) {
      return Array.isArray(filter.in) && filter.in.includes(actual);
    }
    if ("notIn" in filter) {
      return Array.isArray(filter.notIn) && !filter.notIn.includes(actual);
    }
    if ("equals" in filter) {
      return actual === filter.equals;
    }
    if ("not" in filter) {
      if (filter.not !== null && typeof filter.not === "object") {
        return !matchesField(actual, filter.not);
      }
      return actual !== filter.not;
    }
    if ("startsWith" in filter) {
      return typeof actual === "string" && actual.startsWith(String(filter.startsWith));
    }
    if ("endsWith" in filter) {
      return typeof actual === "string" && actual.endsWith(String(filter.endsWith));
    }
    if ("contains" in filter) {
      return typeof actual === "string" && actual.includes(String(filter.contains));
    }
    throw new Error(`Unsupported watchlist query filter ${JSON.stringify(filter)}`);
  }
  return actual === condition;
}

function matchesWhere(row: WatchlistRow, where: Where): boolean {
  for (const [key, condition] of Object.entries(where)) {
    if (key === "OR") {
      const clauses = condition as Where[];
      if (!clauses.some((clause) => matchesWhere(row, clause))) return false;
      continue;
    }
    if (key === "AND") {
      const clauses = condition as Where[];
      if (!clauses.every((clause) => matchesWhere(row, clause))) return false;
      continue;
    }
    if (key === "NOT") {
      if (Array.isArray(condition)) {
        if (condition.some((clause) => matchesWhere(row, clause as Where))) return false;
      } else if (matchesWhere(row, condition as Where)) {
        return false;
      }
      continue;
    }
    if (!matchesField(row[key as keyof WatchlistRow], condition)) return false;
  }
  return true;
}

function project(row: WatchlistRow, select?: Record<string, boolean>): WatchlistRow {
  if (!select) return { ...row };
  const projected: Record<string, unknown> = {};
  for (const key of Object.keys(select)) {
    if (select[key]) projected[key] = row[key as keyof WatchlistRow];
  }
  return projected as WatchlistRow;
}

function createWatchlistPrisma() {
  const rows: WatchlistRow[] = [];
  const prisma = {
    watchlist: {
      async create({ data, select }: { data: Partial<WatchlistRow>; select?: Record<string, boolean> }) {
        const row: WatchlistRow = {
          id: randomUUID(),
          type: data.type ?? "",
          value: data.value ?? "",
          description: data.description ?? null,
          isGlobal: data.isGlobal ?? false,
          organizationId: data.organizationId ?? null,
          action: data.action ?? WatchlistAction.BLOCK,
          source: data.source ?? WatchlistSource.MANUAL,
          lastUpdatedAt: data.lastUpdatedAt ?? new Date(),
        };
        rows.push(row);
        return project(row, select);
      },
      async findMany({ where, select }: { where: Where; select?: Record<string, boolean> }) {
        return rows.filter((row) => matchesWhere(row, where)).map((row) => project(row, select));
      },
      async findFirst({ where, select }: { where: Where; select?: Record<string, boolean> }) {
        const found = rows.find((row) => matchesWhere(row, where));
        return found ? project(found, select) : null;
      },
    },
  };
  return prisma as unknown as PrismaClient;
}

const ORGANIZATION_ID = 42;
const OTHER_ORGANIZATION_ID = 99;

function createHarness() {
  const prisma = createWatchlistPrisma();
  const globalRepo = new GlobalWatchlistRepository(prisma);
  const orgRepo = new OrganizationWatchlistRepository(prisma);
  const watchlist = new WatchlistService({
    globalRepo,
    orgRepo,
    logger: logger.getSubLogger({ prefix: ["ancestor-wildcard-block"] }),
  });
  const globalBlocking = new GlobalBlockingService({ globalRepo });
  const orgBlocking = new OrganizationBlockingService({ orgRepo });
  const spamCheck = new SpamCheckService(globalBlocking, orgBlocking);
  return { watchlist, globalBlocking, orgBlocking, spamCheck };
}

async function blockDomain(
  watchlist: WatchlistService,
  value: string,
  scope: { isGlobal: true } | { isGlobal: false; organizationId: number }
) {
  await watchlist.createEntry({
    type: WatchlistType.DOMAIN,
    value,
    action: WatchlistAction.BLOCK,
    isGlobal: scope.isGlobal,
    organizationId: scope.isGlobal ? undefined : scope.organizationId,
  });
}

/** Same calls RegularBookingService makes around the spam check before it stores a booking. */
async function bookingSpamDecision(
  spamCheck: SpamCheckService,
  email: string,
  organizationId: number | null
) {
  spamCheck.startCheck({ email, organizationId });
  return spamCheck.waitForCheck();
}

describe("ancestor wildcard domain blocks", () => {
  let harness: ReturnType<typeof createHarness>;

  beforeEach(() => {
    harness = createHarness();
  });

  test("global booking spam check blocks a nested subdomain of a wildcard domain", async () => {
    await blockDomain(harness.watchlist, "*.example.com", { isGlobal: true });

    const decision = await bookingSpamDecision(harness.spamCheck, "user@a.b.example.com", null);

    expect(decision.isBlocked).toBe(true);
  });

  test("global booking spam check blocks a deeper nested subdomain of a wildcard domain", async () => {
    await blockDomain(harness.watchlist, "*.example.com", { isGlobal: true });

    const decision = await bookingSpamDecision(harness.spamCheck, "user@a.b.c.example.com", null);

    expect(decision.isBlocked).toBe(true);
  });

  test("organization booking spam check blocks a nested subdomain of that organization's wildcard", async () => {
    await blockDomain(harness.watchlist, "*.example.com", {
      isGlobal: false,
      organizationId: ORGANIZATION_ID,
    });

    const decision = await bookingSpamDecision(harness.spamCheck, "user@a.b.example.com", ORGANIZATION_ID);

    expect(decision.isBlocked).toBe(true);
  });

  test("organization wildcard does not block bookings for a different organization", async () => {
    await blockDomain(harness.watchlist, "*.example.com", {
      isGlobal: false,
      organizationId: ORGANIZATION_ID,
    });

    const decision = await bookingSpamDecision(
      harness.spamCheck,
      "user@a.b.example.com",
      OTHER_ORGANIZATION_ID
    );

    expect(decision.isBlocked).toBe(false);
  });

  test("global wildcard still blocks a nested booker when an organization id is present", async () => {
    await blockDomain(harness.watchlist, "*.example.com", { isGlobal: true });

    const decision = await bookingSpamDecision(harness.spamCheck, "user@a.b.example.com", ORGANIZATION_ID);

    expect(decision.isBlocked).toBe(true);
  });

  test("normalized booker email and wildcard are blocked", async () => {
    await blockDomain(harness.watchlist, "*.EXAMPLE.COM", { isGlobal: true });

    const decision = await bookingSpamDecision(harness.spamCheck, "  User@A.B.Example.COM ", null);

    expect(decision.isBlocked).toBe(true);
  });

  test("multi-level public suffix wildcard blocks a nested subdomain", async () => {
    await blockDomain(harness.watchlist, "*.example.co.uk", { isGlobal: true });

    const decision = await bookingSpamDecision(harness.spamCheck, "user@a.b.example.co.uk", null);

    expect(decision.isBlocked).toBe(true);
  });

  test("a wildcard on an intermediate parent blocks hosts nested under that parent", async () => {
    await blockDomain(harness.watchlist, "*.b.example.com", { isGlobal: true });

    const blocked = await harness.globalBlocking.isBlocked("user@x.a.b.example.com");

    expect(blocked.isBlocked).toBe(true);
  });

  test("global bulk check blocks nested addresses and leaves unrelated addresses open", async () => {
    await blockDomain(harness.watchlist, "*.example.com", { isGlobal: true });

    const results = await harness.globalBlocking.areBlocked([
      "user@a.b.example.com",
      "user@a.b.c.example.com",
      "user@other.com",
    ]);

    expect(results.get("user@a.b.example.com")?.isBlocked).toBe(true);
    expect(results.get("user@a.b.c.example.com")?.isBlocked).toBe(true);
    expect(results.get("user@other.com")?.isBlocked).toBe(false);
  });

  test("organization bulk check blocks nested addresses for that organization", async () => {
    await blockDomain(harness.watchlist, "*.example.com", {
      isGlobal: false,
      organizationId: ORGANIZATION_ID,
    });

    const results = await harness.orgBlocking.areBlocked(
      ["user@a.b.example.com", "user@other.com"],
      ORGANIZATION_ID
    );

    expect(results.get("user@a.b.example.com")?.isBlocked).toBe(true);
    expect(results.get("user@other.com")?.isBlocked).toBe(false);
  });

  test("immediate subdomain of a wildcard stays blocked", async () => {
    await blockDomain(harness.watchlist, "*.example.com", { isGlobal: true });

    const decision = await bookingSpamDecision(harness.spamCheck, "user@b.example.com", null);

    expect(decision.isBlocked).toBe(true);
  });

  test("wildcard does not block the apex domain", async () => {
    await blockDomain(harness.watchlist, "*.example.com", { isGlobal: true });

    const decision = await bookingSpamDecision(harness.spamCheck, "user@example.com", null);

    expect(decision.isBlocked).toBe(false);
  });

  test("exact domain block does not block a nested subdomain", async () => {
    await blockDomain(harness.watchlist, "example.com", { isGlobal: true });

    const decision = await bookingSpamDecision(harness.spamCheck, "user@a.b.example.com", null);

    expect(decision.isBlocked).toBe(false);
  });

  test("organization wildcard does not apply when the booking has no organization", async () => {
    await blockDomain(harness.watchlist, "*.example.com", {
      isGlobal: false,
      organizationId: ORGANIZATION_ID,
    });

    const decision = await bookingSpamDecision(harness.spamCheck, "user@a.b.example.com", null);

    expect(decision.isBlocked).toBe(false);
  });
});

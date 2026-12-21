/**
 * @vitest-environment node
 */

import process from "node:process";
import { getUserSession } from "@calcom/features/auth/lib/userFromSessionUtils";
import type { TrackingData } from "@calcom/lib/tracking/server";
import { IdentityProvider } from "@calcom/prisma/enums";
import type { NextApiRequest } from "next";
import type { NextRequest } from "next/server";
import type { Account, User } from "next-auth";
import type { JWT } from "next-auth/jwt";
import { getToken } from "next-auth/jwt";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../route";

const PLACEHOLDER_NEXT_AUTH_SECRET = "placeholder-nextauth-secret";
const PLACEHOLDER_CSRF_TOKEN = "placeholder-csrf-token";
const PLACEHOLDER_NEW_PASSWORD = "Placeholder1";
const PLACEHOLDER_OLD_PASSWORD_HASH = "placeholder-old-hash";
const SESSION_COOKIE = "next-auth.session-token";
const VICTIM_EMAIL = "session-reset-victim@example.com";
const VICTIM_ID = 42;

type Row = Record<string, unknown>;

const memory = vi.hoisted(() => {
  const tables = new Map<string, Row[]>();
  const csrf = new Map<string, string>();
  return { tables, csrf };
});

const PRISMA_WRITE_KEYS = new Set([
  "increment",
  "decrement",
  "multiply",
  "divide",
  "set",
  "push",
  "unset",
  "upsert",
  "update",
  "create",
  "connect",
  "disconnect",
  "delete",
]);

function isWriteOperation(value: object): boolean {
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => PRISMA_WRITE_KEYS.has(key));
}

function asTime(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Number.NaN;
}

function matchesValue(actual: unknown, expected: unknown): boolean {
  if (expected && typeof expected === "object" && !Array.isArray(expected) && !(expected instanceof Date)) {
    const operation = expected as Record<string, unknown>;
    if ("gt" in operation) return asTime(actual) > asTime(operation.gt);
    if ("gte" in operation) return asTime(actual) >= asTime(operation.gte);
    if ("lt" in operation) return asTime(actual) < asTime(operation.lt);
    if ("lte" in operation) return asTime(actual) <= asTime(operation.lte);
    if ("in" in operation && Array.isArray(operation.in)) return operation.in.includes(actual);
    if ("equals" in operation) return matchesValue(actual, operation.equals);
    if ("not" in operation) return !matchesValue(actual, operation.not);
  }
  if (expected instanceof Date || actual instanceof Date) {
    return asTime(actual) === asTime(expected);
  }
  return actual === expected;
}

function matchesWhere(row: Row, where: unknown): boolean {
  if (!where || typeof where !== "object") return true;
  const criteria = where as Record<string, unknown>;
  if (Array.isArray(criteria.AND) && !criteria.AND.every((entry) => matchesWhere(row, entry))) return false;
  if (Array.isArray(criteria.OR) && !criteria.OR.some((entry) => matchesWhere(row, entry))) return false;
  if (criteria.NOT && matchesWhere(row, criteria.NOT)) return false;
  for (const [key, value] of Object.entries(criteria)) {
    if (key === "AND" || key === "OR" || key === "NOT") continue;
    if (!matchesValue(row[key], value)) return false;
  }
  return true;
}

function applyWrite(record: Row, data: Record<string, unknown>) {
  for (const [key, value] of Object.entries(data)) {
    if (value instanceof Date || value === null || typeof value !== "object" || Array.isArray(value)) {
      record[key] = value;
      continue;
    }
    if (!isWriteOperation(value)) {
      record[key] = value;
      continue;
    }
    const operation = value as Record<string, unknown>;
    if ("increment" in operation) {
      record[key] = Number(record[key] ?? 0) + Number(operation.increment);
      continue;
    }
    if ("decrement" in operation) {
      record[key] = Number(record[key] ?? 0) - Number(operation.decrement);
      continue;
    }
    if ("set" in operation) {
      record[key] = operation.set;
      continue;
    }
    if ("unset" in operation) {
      delete record[key];
      continue;
    }
    if ("upsert" in operation || "update" in operation || "create" in operation) {
      const current = record[key];
      const exists = !!current && typeof current === "object" && !Array.isArray(current);
      const nested = (operation.upsert ?? {}) as { update?: Row; create?: Row };
      const payload = exists
        ? (nested.update ?? (operation.update as Row | undefined) ?? nested.create ?? {})
        : (nested.create ?? (operation.create as Row | undefined) ?? {});
      record[key] = {
        ...(exists ? (current as Row) : {}),
        ...payload,
        updatedAt: new Date(),
      };
      continue;
    }
    record[key] = value;
  }
  record.updatedAt = new Date();
}

function project(record: Row, selection?: unknown): Row {
  if (!selection || typeof selection !== "object") return { ...record };
  const output: Row = {};
  for (const [key, value] of Object.entries(selection as Record<string, unknown>)) {
    if (value === true) {
      output[key] = record[key];
      continue;
    }
    if (value && typeof value === "object") {
      const related = record[key];
      if (related !== undefined) {
        output[key] = related;
      } else if (key.endsWith("s")) {
        output[key] = [];
      } else {
        output[key] = null;
      }
    }
  }
  return output;
}

function table(model: string): Row[] {
  const existing = memory.tables.get(model);
  if (existing) return existing;
  const created: Row[] = [];
  memory.tables.set(model, created);
  return created;
}

function createModel(model: string) {
  return {
    findFirst: async (args?: { where?: unknown; select?: unknown; include?: unknown }) => {
      const found = table(model).find((row) => matchesWhere(row, args?.where));
      return found ? project(found, args?.select ?? args?.include) : null;
    },
    findFirstOrThrow: async (args?: { where?: unknown; select?: unknown; include?: unknown }) => {
      const found = table(model).find((row) => matchesWhere(row, args?.where));
      if (!found) throw new Error(`No ${model} row matched the query`);
      return project(found, args?.select ?? args?.include);
    },
    findUnique: async (args?: { where?: unknown; select?: unknown; include?: unknown }) => {
      const found = table(model).find((row) => matchesWhere(row, args?.where));
      return found ? project(found, args?.select ?? args?.include) : null;
    },
    findMany: async (args?: { where?: unknown; select?: unknown; include?: unknown }) => {
      return table(model)
        .filter((row) => matchesWhere(row, args?.where))
        .map((row) => project(row, args?.select ?? args?.include));
    },
    create: async (args: { data: Row; select?: unknown }) => {
      const created: Row = {};
      applyWrite(created, args.data);
      table(model).push(created);
      return project(created, args.select);
    },
    update: async (args: { where: unknown; data: Row; select?: unknown }) => {
      const found = table(model).find((row) => matchesWhere(row, args.where));
      if (!found) throw new Error(`No ${model} row matched the update`);
      applyWrite(found, args.data);
      return project(found, args.select);
    },
    updateMany: async (args: { where?: unknown; data: Row }) => {
      const matches = table(model).filter((row) => matchesWhere(row, args.where));
      for (const row of matches) applyWrite(row, args.data);
      return { count: matches.length };
    },
    upsert: async (args: { where: unknown; create: Row; update: Row; select?: unknown }) => {
      const found = table(model).find((row) => matchesWhere(row, args.where));
      if (found) {
        applyWrite(found, args.update);
        return project(found, args.select);
      }
      const created: Row = {};
      applyWrite(created, args.create);
      table(model).push(created);
      return project(created, args.select);
    },
    delete: async (args: { where: unknown }) => {
      const rows = table(model);
      const index = rows.findIndex((row) => matchesWhere(row, args.where));
      if (index === -1) throw new Error(`No ${model} row matched the delete`);
      const [removed] = rows.splice(index, 1);
      return removed;
    },
    deleteMany: async (args?: { where?: unknown }) => {
      const rows = table(model);
      const kept = rows.filter((row) => !matchesWhere(row, args?.where));
      const count = rows.length - kept.length;
      rows.splice(0, rows.length, ...kept);
      return { count };
    },
    count: async (args?: { where?: unknown }) => {
      return table(model).filter((row) => matchesWhere(row, args?.where)).length;
    },
  };
}

const prisma = vi.hoisted(() => {
  return new Proxy(
    {},
    {
      get(_target, property) {
        if (property === "$transaction") {
          return async (input: unknown) => {
            if (typeof input === "function") return input(prisma);
            if (Array.isArray(input)) return Promise.all(input);
            throw new Error("Unsupported transaction");
          };
        }
        if (typeof property !== "string" || property.startsWith("$")) return undefined;
        return createModel(property);
      },
    }
  );
});

vi.mock("@calcom/prisma", () => ({
  default: prisma,
  prisma,
}));

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get(name: string) {
      const value = memory.csrf.get(name);
      return value === undefined ? undefined : { name, value };
    },
    set(name: string, value: string) {
      memory.csrf.set(name, value);
    },
    delete(name: string) {
      memory.csrf.delete(name);
    },
  }),
  headers: async () => new Headers(),
}));

function victimRow(): Row {
  return {
    id: VICTIM_ID,
    uuid: "00000000-0000-4000-8000-000000000042",
    email: VICTIM_EMAIL,
    name: "Session Reset Victim",
    username: "session-reset-victim",
    role: "USER",
    locale: "en",
    locked: false,
    metadata: null,
    identityProvider: IdentityProvider.CAL,
    identityProviderId: null,
    emailVerified: new Date("2024-01-01T00:00:00.000Z"),
    password: {
      hash: PLACEHOLDER_OLD_PASSWORD_HASH,
      userId: VICTIM_ID,
      updatedAt: new Date("2024-01-01T00:00:00.000Z"),
    },
    teams: [],
    profiles: [],
    selectedCalendars: [],
    destinationCalendar: null,
    movedToProfileId: null,
    avatarUrl: null,
    timeZone: "Europe/London",
    weekStart: "Sunday",
    bufferTime: 0,
    hideBranding: false,
    completedOnboarding: true,
    twoFactorEnabled: false,
    createdDate: new Date("2024-01-01T00:00:00.000Z"),
  };
}

function sessionRequest(sessionToken: string): NextApiRequest {
  return {
    cookies: { [SESSION_COOKIE]: sessionToken },
    headers: {},
  } as NextApiRequest;
}

function identifiesAccount(token: unknown): boolean {
  if (!token || typeof token !== "object") return false;
  const record = token as Record<string, unknown>;
  return record.sub === String(VICTIM_ID) || record.id === VICTIM_ID || record.email === VICTIM_EMAIL;
}

async function mintSessionToken(): Promise<string> {
  const { getOptions } = await import("@calcom/features/auth/lib/next-auth-options");
  const options = getOptions({
    getDubId: () => undefined,
    getTrackingData: (): TrackingData => ({}),
  });
  const jwt = options.callbacks?.jwt;
  const encode = options.jwt?.encode;
  if (!jwt || !encode) throw new Error("Session callbacks are not configured");

  const user = {
    id: VICTIM_ID,
    name: "Session Reset Victim",
    email: VICTIM_EMAIL,
    username: "session-reset-victim",
    role: "USER",
    locale: "en",
    profile: { id: null, upId: `usr-${VICTIM_ID}` },
  } as User;
  const account = {
    type: "credentials",
    provider: "credentials",
    providerAccountId: String(VICTIM_ID),
  } as Account;
  const issued = (await jwt({
    token: { sub: String(VICTIM_ID), email: VICTIM_EMAIL, name: "Session Reset Victim" },
    user,
    account,
    trigger: "signIn",
  })) as JWT;

  return encode({
    token: issued,
    secret: PLACEHOLDER_NEXT_AUTH_SECRET,
    maxAge: 30 * 24 * 60 * 60,
  });
}

async function laterRequestAccepts(sessionToken: string): Promise<boolean> {
  const { getOptions } = await import("@calcom/features/auth/lib/next-auth-options");
  const options = getOptions({
    getDubId: () => undefined,
    getTrackingData: (): TrackingData => ({}),
  });
  const jwt = options.callbacks?.jwt;
  if (!jwt) throw new Error("Session callbacks are not configured");
  const token = await getToken({
    req: sessionRequest(sessionToken),
    secret: PLACEHOLDER_NEXT_AUTH_SECRET,
    secureCookie: false,
  });
  if (!token) return false;
  try {
    const nextToken = await jwt({ token });
    return identifiesAccount(nextToken);
  } catch {
    return false;
  }
}

async function signedInApiAccepts(sessionToken: string): Promise<boolean> {
  const { user, session } = await getUserSession({ req: sessionRequest(sessionToken) });
  return Boolean(user && session && user.id === VICTIM_ID);
}

async function resetPassword(requestId: string): Promise<number> {
  memory.csrf.set("calcom.csrf_token", PLACEHOLDER_CSRF_TOKEN);
  const request = new Request("http://localhost:3000/api/auth/reset-password", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": "203.0.113.10",
    },
    body: JSON.stringify({
      csrfToken: PLACEHOLDER_CSRF_TOKEN,
      password: PLACEHOLDER_NEW_PASSWORD,
      requestId,
    }),
  });
  const response = await POST(request as NextRequest, { params: Promise.resolve({}) });
  return response.status;
}

describe("password reset session revocation", () => {
  beforeEach(() => {
    process.env.NEXTAUTH_SECRET = PLACEHOLDER_NEXT_AUTH_SECRET;
    process.env.NEXTAUTH_URL = "http://localhost:3000";
    delete process.env.VERCEL;
    delete process.env.UNKEY_ROOT_KEY;
    memory.tables.clear();
    memory.csrf.clear();
    table("user").push(victimRow());
  });

  afterEach(() => {
    memory.tables.clear();
    memory.csrf.clear();
  });

  it("stops accepting a session issued before the reset and still accepts one issued after it", async () => {
    const requestId = "reset-request-victim";
    table("resetPasswordRequest").push({
      id: requestId,
      email: VICTIM_EMAIL,
      expires: new Date(Date.now() + 60 * 60 * 1000),
    });

    const stolenSession = await mintSessionToken();
    // Resolve the cookie once before the reset. The session helper keeps an in-process cache, and a reset still has to revoke a cookie that was already accepted.
    expect(await laterRequestAccepts(stolenSession)).toBe(true);
    expect(await signedInApiAccepts(stolenSession)).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 1100));
    const status = await resetPassword(requestId);
    expect(status).toBeGreaterThanOrEqual(200);
    expect(status).toBeLessThan(300);

    const victim = table("user").find((row) => row.id === VICTIM_ID);
    const password = victim?.password as { hash?: string } | undefined;
    expect(password?.hash !== PLACEHOLDER_OLD_PASSWORD_HASH).toBe(true);

    expect.soft(await laterRequestAccepts(stolenSession)).toBe(false);
    expect.soft(await signedInApiAccepts(stolenSession)).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 1100));
    const replacementSession = await mintSessionToken();
    expect(await laterRequestAccepts(replacementSession)).toBe(true);
    expect(await signedInApiAccepts(replacementSession)).toBe(true);
  });
});

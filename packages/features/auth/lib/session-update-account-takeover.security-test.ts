import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import type { NextApiRequest, NextApiResponse } from "next";
import NextAuth from "next-auth";
import { encode } from "next-auth/jwt";
import { beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Placeholder signing secret for this test only. It is not a deployed credential.
 * The session handler and API v2 must share it, the same way they share NEXTAUTH_SECRET.
 */
const TEST_AUTH_SECRET = "test-nextauth-secret";

const ATTACKER_ID = 11;
const ATTACKER_EMAIL = "attacker@example.com";
const VICTIM_EMAIL = "victim@example.com";

const accounts = vi.hoisted(() => {
  const rows = [
    {
      id: 11,
      email: "attacker@example.com",
      username: "attacker",
      name: "Attacker",
      role: "USER",
      metadata: null,
      profiles: [],
      movedToProfile: null,
    },
    {
      id: 22,
      email: "victim@example.com",
      username: "victim",
      name: "Victim",
      role: "ADMIN",
      metadata: null,
      profiles: [],
      movedToProfile: null,
    },
  ];

  function findAccount(where: { id?: unknown; email?: unknown } | undefined) {
    if (!where) return null;
    const match = rows.find((account) => {
      const idMatches = where.id === undefined || Number(where.id) === account.id;
      const emailMatches = typeof where.email !== "string" || where.email.toLowerCase() === account.email;
      const hasLookup = where.id !== undefined || typeof where.email === "string";
      return hasLookup && idMatches && emailMatches;
    });
    return match ? { ...match, profiles: [], movedToProfile: null } : null;
  }

  return { rows, findAccount };
});

vi.mock("@calcom/prisma", () => {
  const user = {
    findFirst: vi.fn(async ({ where }: { where?: { id?: unknown; email?: unknown } }) =>
      accounts.findAccount(where)
    ),
    findUnique: vi.fn(async ({ where }: { where?: { id?: unknown; email?: unknown } }) =>
      accounts.findAccount(where)
    ),
    update: vi.fn(),
  };
  const prisma = {
    user,
    membership: { findUnique: vi.fn().mockResolvedValue(null) },
    team: { findFirst: vi.fn().mockResolvedValue(null) },
  };
  return { prisma, default: prisma };
});

vi.mock("./dub", () => ({
  dub: { track: { lead: vi.fn() } },
  getDubCustomer: vi.fn(),
}));

type AccountRecord = {
  id: number;
  email: string;
  username: string;
  name: string;
  role: string;
  isSystemAdmin?: boolean;
};

type AuthOutcome = { kind: "success"; user: AccountRecord } | { kind: "error"; error: Error };

type StrategyInstance = {
  authenticate(request: unknown): Promise<unknown>;
  success: (user: AccountRecord) => void;
  error: (error: Error) => void;
};

type StrategyBundle = {
  ApiAuthStrategy: new (
    config: { get(key: string): string | undefined },
    oauthFlowService: object,
    tokensRepository: object,
    tokensService: object,
    userRepository: UserDirectory,
    apiKeysRepository: object,
    oauthRepository: object,
    usersService: { getUserMainOrgId(user: AccountRecord): number | null },
    membershipsRepository: object
  ) => StrategyInstance;
  NextAuthStrategy: new (
    userRepository: UserDirectory,
    config: { get(key: string): string | undefined }
  ) => StrategyInstance;
  UsersService: new (
    userRepository: UserDirectory
  ) => {
    getUserMainOrgId(user: AccountRecord): number | null;
  };
};

type UserDirectory = {
  findByEmailWithProfile(email: string): Promise<AccountRecord | null>;
  findByIdWithProfile(id: number): Promise<AccountRecord | null>;
  findByEmail(email: string): Promise<AccountRecord | null>;
  findById(id: number): Promise<AccountRecord | null>;
};

const repoRoot = path.resolve(__dirname, "../../../..");

function userDirectory(): UserDirectory {
  const lookup = (arg: unknown) => {
    if (typeof arg === "string") return accounts.findAccount({ email: arg });
    if (typeof arg === "number") return accounts.findAccount({ id: arg });
    if (arg && typeof arg === "object") {
      const record = arg as { id?: unknown; email?: unknown; where?: { id?: unknown; email?: unknown } };
      return accounts.findAccount(record.where ?? record);
    }
    return null;
  };
  return {
    findByEmailWithProfile: async (email) => lookup(email),
    findByIdWithProfile: async (id) => lookup(id),
    findByEmail: async (email) => lookup(email),
    findById: async (id) => lookup(id),
  };
}

async function loadStrategies(): Promise<StrategyBundle> {
  const cacheDir = path.join(repoRoot, "node_modules/.cache");
  mkdirSync(cacheDir, { recursive: true });
  const outdir = mkdtempSync(path.join(cacheDir, "session-email-takeover-"));
  const outfile = path.join(outdir, "strategies.cjs");
  execFileSync(
    process.execPath,
    [path.join(__dirname, "session-update-account-takeover.bundle.mjs"), outfile],
    {
      cwd: repoRoot,
      stdio: "pipe",
    }
  );

  const requireFromRepo = createRequire(path.join(repoRoot, "package.json"));
  return requireFromRepo(outfile) as StrategyBundle;
}

function applySetCookies(jar: Record<string, string>, setCookieHeader: string | string[] | undefined) {
  const next = { ...jar };
  let headers: string[] = [];
  if (Array.isArray(setCookieHeader)) {
    headers = setCookieHeader;
  } else if (setCookieHeader) {
    headers = [setCookieHeader];
  }
  for (const header of headers) {
    const [pair, ...attributes] = header.split(";").map((part) => part.trim());
    const separator = pair.indexOf("=");
    if (separator < 0) continue;
    const name = pair.slice(0, separator);
    const value = decodeURIComponent(pair.slice(separator + 1));
    const expired = attributes.some((attribute) => {
      const normalized = attribute.toLowerCase();
      return normalized === "max-age=0" || normalized.startsWith("expires=thu, 01 jan 1970");
    });
    if (expired || value.length === 0) {
      delete next[name];
    } else {
      next[name] = value;
    }
  }
  return next;
}

type AuthResponse = {
  statusCode: number;
  body: unknown;
  cookies: Record<string, string>;
};

async function callAuth(
  action: string,
  method: "GET" | "POST",
  cookies: Record<string, string>,
  body?: Record<string, unknown>
): Promise<AuthResponse> {
  const { getOptions } = await import("./next-auth-options");
  const headerStore = new Map<string, string | number | string[]>();
  let statusCode = 200;
  let responseBody: unknown;
  const response = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    setHeader(name: string, value: string | number | string[]) {
      headerStore.set(name.toLowerCase(), value);
      return this;
    },
    getHeader(name: string) {
      return headerStore.get(name.toLowerCase());
    },
    send(payload: unknown) {
      responseBody = payload;
      return this;
    },
    json(payload: unknown) {
      responseBody = payload;
      return this;
    },
    end() {
      return this;
    },
  };
  const request = {
    method,
    body,
    cookies,
    headers: { host: "localhost:3000", "x-forwarded-proto": "http" },
    query: { nextauth: [action] },
  };

  await NextAuth(
    request as unknown as NextApiRequest,
    response as unknown as NextApiResponse,
    getOptions({
      getDubId: () => undefined,
      getTrackingData: () => ({}),
    })
  );

  const setCookie = headerStore.get("set-cookie");
  return {
    statusCode,
    body: responseBody,
    cookies: applySetCookies(cookies, typeof setCookie === "number" ? undefined : setCookie),
  };
}

function apiRequest(cookies: Record<string, string>) {
  return {
    cookies,
    headers: {},
    params: {},
    get(_name: string) {
      return undefined;
    },
  };
}

function authConfig() {
  return {
    get(key: string) {
      if (key === "next.authSecret") return TEST_AUTH_SECRET;
      if (key === "api.apiKeyPrefix") return "cal_";
      return undefined;
    },
  };
}

async function authenticate(
  strategy: StrategyInstance,
  cookies: Record<string, string>
): Promise<AuthOutcome> {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      resolve({ kind: "error", error: new Error("Authentication did not settle") });
    }, 5000);
    strategy.success = (user) => {
      clearTimeout(timeout);
      resolve({ kind: "success", user });
    };
    strategy.error = (error) => {
      clearTimeout(timeout);
      resolve({ kind: "error", error });
    };
    try {
      Promise.resolve(strategy.authenticate(apiRequest(cookies))).catch((error: Error) => {
        clearTimeout(timeout);
        resolve({ kind: "error", error });
      });
    } catch (error) {
      clearTimeout(timeout);
      resolve({ kind: "error", error: error instanceof Error ? error : new Error("Authentication failed") });
    }
  });
}

function summarize(outcome: AuthOutcome) {
  if (outcome.kind === "error") {
    return { error: outcome.error.message };
  }
  return {
    id: outcome.user.id,
    email: outcome.user.email,
    role: outcome.user.role,
    isSystemAdmin: outcome.user.isSystemAdmin === true,
  };
}

describe("session update cannot replace the authenticated account", () => {
  let strategies: StrategyBundle;
  let attackerSession: Record<string, string>;

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = TEST_AUTH_SECRET;
    process.env.NEXTAUTH_URL = "http://localhost:3000";
    strategies = await loadStrategies();
    const sessionToken = await encode({
      secret: TEST_AUTH_SECRET,
      maxAge: 30 * 24 * 60 * 60,
      token: {
        sub: String(ATTACKER_ID),
        id: ATTACKER_ID,
        email: ATTACKER_EMAIL,
        name: "Attacker",
        username: "attacker",
        role: "USER",
        profileId: 1,
        upId: "usr-attacker",
      },
    });
    attackerSession = { "next-auth.session-token": sessionToken };
  });

  async function strategiesFor(cookies: Record<string, string>) {
    const directory = userDirectory();
    const config = authConfig();
    const usersService = new strategies.UsersService(directory);
    const apiAuth = new strategies.ApiAuthStrategy(config, {}, {}, {}, directory, {}, {}, usersService, {});
    const nextAuth = new strategies.NextAuthStrategy(directory, config);
    const [apiOutcome, nextOutcome] = await Promise.all([
      authenticate(apiAuth, cookies),
      authenticate(nextAuth, cookies),
    ]);
    return { apiOutcome, nextOutcome };
  }

  it("resolves an untouched session cookie to the signed-in account", async () => {
    const { apiOutcome, nextOutcome } = await strategiesFor(attackerSession);

    expect(apiOutcome.kind).toBe("success");
    expect(nextOutcome.kind).toBe("success");
    if (apiOutcome.kind === "success") {
      expect(apiOutcome.user.id).toBe(ATTACKER_ID);
      expect(apiOutcome.user.isSystemAdmin).toBe(false);
    }
    if (nextOutcome.kind === "success") {
      expect(nextOutcome.user.id).toBe(ATTACKER_ID);
      expect(nextOutcome.user.role).toBe("USER");
    }
  });

  it("does not authenticate API v2 as the account named in a session update", async () => {
    const csrf = await callAuth("csrf", "GET", { ...attackerSession });
    expect(csrf.statusCode).toBeLessThan(400);
    const csrfToken =
      csrf.body && typeof csrf.body === "object" && "csrfToken" in csrf.body
        ? String(csrf.body.csrfToken)
        : "";
    expect(csrfToken.length).toBeGreaterThan(0);

    const updated = await callAuth("session", "POST", csrf.cookies, {
      csrfToken,
      data: {
        email: VICTIM_EMAIL,
        username: "victim",
        name: "Victim",
        profileId: 999,
        upId: "usr-victim",
      },
    });
    expect(updated.statusCode).not.toBe(400);
    expect(updated.statusCode).toBeLessThan(500);

    const { apiOutcome, nextOutcome } = await strategiesFor(updated.cookies);

    const signedInAccount = {
      id: ATTACKER_ID,
      email: ATTACKER_EMAIL,
      role: "USER",
      isSystemAdmin: false,
    };
    for (const outcome of [apiOutcome, nextOutcome]) {
      if (outcome.kind === "error") continue;
      expect(summarize(outcome)).toEqual(signedInAccount);
    }
  });
});

/**
 * @vitest-environment node
 *
 * Security spec for password login while the email-verification feature is on.
 * These tests fail while an unverified CAL account created by public signup
 * can still obtain a credentials session and call an authenticated tRPC procedure.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { FeaturesRepository } from "@calcom/features/flags/features.repository";
import { hashPassword } from "@calcom/lib/auth/hashPassword";
import { IdentityProvider } from "@calcom/prisma/enums";
import { TRPCError } from "@trpc/server";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SIGNUP_PASSWORD_PLACEHOLDER = "Placeholder1";

type StoredUser = Record<string, unknown> & {
  id: number;
  email: string;
  username: string | null;
  emailVerified: Date | null;
  identityProvider: string;
  locked: boolean;
  password: { hash: string; userId: number } | null;
  role: string;
  twoFactorEnabled: boolean;
  metadata: unknown;
  completedOnboarding: boolean;
  createdDate: Date;
  teams: unknown[];
  profiles: unknown[];
  accounts: unknown[];
  selectedCalendars: unknown[];
};

type StoredToken = {
  id: number;
  identifier: string;
  token: string;
  expires: Date;
  secondaryEmailId: number | null;
};

type StoredFeature = {
  slug: string;
  enabled: boolean;
  description: string | null;
  type: string | null;
  stale: boolean | null;
  lastUsedAt: Date | null;
  createdAt: Date | null;
  updatedAt: Date | null;
  updatedBy: number | null;
};

const { state, prismaStub } = vi.hoisted(() => {
  const state = {
    users: [] as StoredUser[],
    tokens: [] as StoredToken[],
    features: [] as StoredFeature[],
    nextUserId: 1,
    nextTokenId: 1,
  };

  function featureRow(slug: string, enabled: boolean): StoredFeature {
    const now = new Date();
    return {
      slug,
      enabled,
      description: slug,
      type: "OPERATIONAL",
      stale: false,
      lastUsedAt: now,
      createdAt: now,
      updatedAt: now,
      updatedBy: null,
    };
  }

  function matches(record: Record<string, unknown>, where: Record<string, unknown> | undefined): boolean {
    if (!where) return true;
    const entries = Object.entries(where).filter(([key]) => key !== "OR" && key !== "AND" && key !== "NOT");
    if (where.OR && Array.isArray(where.OR)) {
      if (!matches(record, Object.fromEntries(entries))) return false;
      return (where.OR as Record<string, unknown>[]).some((branch) => matches(record, branch));
    }
    if (where.AND && Array.isArray(where.AND)) {
      if (!matches(record, Object.fromEntries(entries))) return false;
      return (where.AND as Record<string, unknown>[]).every((branch) => matches(record, branch));
    }
    if (where.NOT && typeof where.NOT === "object") {
      if (!matches(record, Object.fromEntries(entries))) return false;
      return !matches(record, where.NOT as Record<string, unknown>);
    }
    if (entries.length === 0) return true;
    return entries.every(([key, expected]) => fieldMatches(record[key], expected));
  }

  function fieldMatches(actual: unknown, expected: unknown): boolean {
    if (expected && typeof expected === "object" && !Array.isArray(expected) && !(expected instanceof Date)) {
      const condition = expected as Record<string, unknown>;
      if ("equals" in condition) {
        if (
          condition.mode === "insensitive" &&
          typeof actual === "string" &&
          typeof condition.equals === "string"
        ) {
          return actual.toLowerCase() === condition.equals.toLowerCase();
        }
        return actual === condition.equals;
      }
      if ("not" in condition) {
        return condition.not === null ? actual !== null && actual !== undefined : actual !== condition.not;
      }
      if ("isNot" in condition) {
        return condition.isNot === null
          ? actual !== null && actual !== undefined
          : actual !== condition.isNot;
      }
      if ("is" in condition) {
        return condition.is === null ? actual === null || actual === undefined : actual === condition.is;
      }
      if (actual && typeof actual === "object") {
        return matches(actual as Record<string, unknown>, condition);
      }
      return false;
    }
    return actual === expected;
  }

  function project(record: Record<string, unknown>, select: Record<string, unknown> | undefined) {
    if (!select) return { ...record };
    const projected: Record<string, unknown> = {};
    for (const [key, spec] of Object.entries(select)) {
      const value = record[key];
      if (spec === true) {
        projected[key] = value;
        continue;
      }
      if (!spec || typeof spec !== "object") continue;
      const nested = spec as { select?: Record<string, unknown> };
      if (Array.isArray(value)) {
        projected[key] = nested.select
          ? value.map((item) =>
              item && typeof item === "object"
                ? project(item as Record<string, unknown>, nested.select)
                : item
            )
          : value;
        continue;
      }
      if (nested.select && value && typeof value === "object") {
        projected[key] = project(value as Record<string, unknown>, nested.select);
        continue;
      }
      projected[key] = value;
    }
    return projected;
  }

  function present(
    record: Record<string, unknown> | null,
    args?: { select?: Record<string, unknown>; include?: Record<string, unknown> }
  ) {
    if (!record) return null;
    if (args?.select) return project(record, args.select);
    const presented = { ...record };
    if (args?.include) {
      for (const [key, spec] of Object.entries(args.include)) {
        const value = record[key];
        if (
          spec &&
          typeof spec === "object" &&
          "select" in spec &&
          value &&
          typeof value === "object" &&
          !Array.isArray(value)
        ) {
          presented[key] = project(
            value as Record<string, unknown>,
            (spec as { select: Record<string, unknown> }).select
          );
        } else {
          presented[key] = value ?? [];
        }
      }
    }
    return presented;
  }

  function materializeUser(data: Record<string, unknown>, id: number): StoredUser {
    const passwordInput = data.password as { create?: { hash?: string } } | undefined;
    const hash = passwordInput?.create?.hash;
    return {
      uuid: randomUUID(),
      name: null,
      bio: null,
      avatarUrl: null,
      timeZone: "Europe/London",
      weekStart: "Sunday",
      bufferTime: 0,
      hideBranding: false,
      theme: null,
      appTheme: null,
      trialEndsAt: null,
      lastActiveAt: null,
      defaultScheduleId: null,
      locale: "en",
      timeFormat: 12,
      twoFactorSecret: null,
      backupCodes: null,
      identityProviderId: null,
      invitedTo: null,
      brandColor: null,
      darkBrandColor: null,
      allowDynamicBooking: true,
      allowSEOIndexing: true,
      receiveMonthlyDigestEmail: true,
      requiresBookerEmailVerification: false,
      verified: false,
      movedToProfileId: null,
      isPlatformManaged: false,
      destinationCalendar: null,
      ...data,
      id,
      email: String(data.email).toLowerCase(),
      username: (data.username as string | null | undefined) ?? null,
      emailVerified: (data.emailVerified as Date | null | undefined) ?? null,
      identityProvider: (data.identityProvider as string | undefined) ?? IdentityProvider.CAL,
      locked: (data.locked as boolean | undefined) ?? false,
      role: (data.role as string | undefined) ?? "USER",
      twoFactorEnabled: (data.twoFactorEnabled as boolean | undefined) ?? false,
      metadata: data.metadata ?? null,
      completedOnboarding: (data.completedOnboarding as boolean | undefined) ?? false,
      createdDate: (data.createdDate as Date | undefined) ?? new Date(),
      password: hash ? { hash, userId: id } : null,
      teams: [],
      profiles: [],
      accounts: [],
      selectedCalendars: [],
    };
  }

  function applyUserUpdate(user: StoredUser, data: Record<string, unknown>) {
    for (const [key, value] of Object.entries(data)) {
      if (key === "password" && value && typeof value === "object") {
        const passwordWrite = value as { create?: { hash?: string }; update?: { hash?: string } };
        const hash = passwordWrite.update?.hash ?? passwordWrite.create?.hash;
        if (hash) user.password = { hash, userId: user.id };
        continue;
      }
      user[key] = value;
    }
  }

  function findUser(where: Record<string, unknown> | undefined) {
    return state.users.find((user) => matches(user, where)) ?? null;
  }

  const unsupported = (model: string, op: string, args: unknown): never => {
    throw new Error(`Prisma stub has no ${model}.${op} for ${JSON.stringify(args)}`);
  };

  const prismaStub = {
    user: {
      findUnique: async (args: {
        where: Record<string, unknown>;
        select?: Record<string, unknown>;
        include?: Record<string, unknown>;
      }) => present(findUser(args.where), args),
      findFirst: async (args: {
        where: Record<string, unknown>;
        select?: Record<string, unknown>;
        include?: Record<string, unknown>;
      }) => present(findUser(args.where), args),
      findMany: async () => state.users.map((user) => ({ ...user })),
      create: async (args: { data: Record<string, unknown>; select?: Record<string, unknown> }) => {
        const user = materializeUser(args.data, state.nextUserId++);
        state.users.push(user);
        return present(user, args);
      },
      update: async (args: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
        select?: Record<string, unknown>;
      }) => {
        const user = findUser(args.where);
        if (!user) throw new Error("User to update was not found");
        applyUserUpdate(user, args.data);
        return present(user, args);
      },
      delete: async () => unsupported("user", "delete", {}),
    },
    verificationToken: {
      create: async (args: { data: Omit<StoredToken, "id"> }) => {
        const token: StoredToken = { id: state.nextTokenId++, ...args.data };
        state.tokens.push(token);
        return token;
      },
      findFirst: async (args: { where: Record<string, unknown> }) =>
        state.tokens.find((token) => matches(token, args.where)) ?? null,
      delete: async (args: { where: { id: number } }) => {
        const index = state.tokens.findIndex((token) => token.id === args.where.id);
        if (index === -1) throw new Error("Verification token to delete was not found");
        const [token] = state.tokens.splice(index, 1);
        return token;
      },
    },
    feature: {
      findMany: async () => [...state.features].sort((a, b) => a.slug.localeCompare(b.slug)),
      findUnique: async (args: { where: { slug?: string }; select?: Record<string, unknown> }) => {
        const feature =
          state.features.find((row) => !args.where.slug || row.slug === args.where.slug) ?? null;
        return feature ? present(feature, args) : null;
      },
    },
    profile: {
      findMany: async () => [],
      findFirst: async () => null,
      findUnique: async () => null,
    },
    tempOrgRedirect: {
      findUnique: async () => null,
    },
    team: {
      findUnique: async () => null,
      findFirst: async () => null,
    },
    membership: {
      findMany: async () => [],
      findFirst: async () => null,
      findUnique: async () => null,
    },
    account: {
      findMany: async () => [],
      create: async (args: { data: Record<string, unknown> }) => args.data,
    },
  };

  state.features.push(featureRow("email-verification", true));

  return { state, prismaStub, featureRow };
});

vi.mock("@calcom/prisma", () => ({
  prisma: prismaStub,
  default: prismaStub,
  readonlyPrisma: prismaStub,
}));

vi.mock("@calcom/emails/auth-email-service", () => ({
  sendEmailVerificationLink: vi.fn(async () => undefined),
  sendEmailVerificationCode: vi.fn(async () => undefined),
  sendChangeOfEmailVerificationLink: vi.fn(async () => undefined),
}));

vi.mock("@calcom/features/watchlist/operations/check-if-email-in-watchlist.controller", () => ({
  checkIfEmailIsBlockedInWatchlistController: async () => false,
}));

function resetStore() {
  state.users.length = 0;
  state.tokens.length = 0;
  state.features.length = 0;
  state.nextUserId = 1;
  state.nextTokenId = 1;
  const now = new Date();
  state.features.push({
    slug: "email-verification",
    enabled: true,
    description: "email-verification",
    type: "OPERATIONAL",
    stale: false,
    lastUsedAt: now,
    createdAt: now,
    updatedAt: now,
    updatedBy: null,
  });
  (
    FeaturesRepository as unknown as { featuresCache: { data: unknown[]; expiry: number } | null }
  ).featuresCache = null;
}

function requireUser(email: string): StoredUser {
  const user = state.users.find((row) => row.email === email);
  if (!user) {
    throw new Error(`Expected a stored user for ${email}`);
  }
  return user;
}

function setEmailVerificationEnabled(enabled: boolean) {
  const feature = state.features.find((row) => row.slug === "email-verification");
  if (!feature) throw new Error("email-verification feature row is missing");
  feature.enabled = enabled;
  (
    FeaturesRepository as unknown as { featuresCache: { data: unknown[]; expiry: number } | null }
  ).featuresCache = null;
}

async function postSignup(body: { email: string; username: string; password: string }) {
  const { POST } = await import("./route");
  const request = new NextRequest("http://app.cal.local:3000/api/auth/signup", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": "203.0.113.10",
    },
    body: JSON.stringify(body),
  });
  return POST(request, { params: Promise.resolve({}) });
}

async function passwordSessionEstablished(email: string, password: string) {
  const { authorizeCredentials, getOptions } = await import("@calcom/features/auth/lib/next-auth-options");
  let authorized: Awaited<ReturnType<typeof authorizeCredentials>>;
  try {
    authorized = await authorizeCredentials({
      email,
      password,
      totpCode: "",
      backupCode: "",
    });
  } catch {
    return false;
  }
  if (!authorized) return false;

  const options = getOptions({
    getDubId: () => undefined,
    getTrackingData: () => ({}),
  });
  const signIn = options.callbacks?.signIn;
  if (!signIn) return false;
  const decision = await signIn({
    user: authorized,
    account: {
      type: "credentials",
      provider: "credentials",
      providerAccountId: email,
    },
    profile: undefined,
    credentials: { email, password, totpCode: "", backupCode: "" },
  });
  return decision === true;
}

async function trpcProcedureAcceptsSession(userId: number, email: string) {
  process.env.NEXTAUTH_SECRET = process.env.NEXTAUTH_SECRET || "nextauth-test-secret-placeholder";
  process.env.NEXTAUTH_URL = process.env.NEXTAUTH_URL || "http://app.cal.local:3000";
  const { encode } = await import("next-auth/jwt");
  const jwt = await encode({
    token: {
      sub: String(userId),
      email,
      name: email,
      jti: randomUUID(),
    },
    secret: process.env.NEXTAUTH_SECRET,
    maxAge: 60 * 60,
  });
  const req = {
    headers: {
      cookie: `next-auth.session-token=${jwt}`,
      "accept-language": "en",
    },
    cookies: {
      "next-auth.session-token": jwt,
    },
  };
  const { createContext } = await import("@calcom/trpc/server/createContext");
  const { getServerSession } = await import("@calcom/features/auth/lib/getServerSession");
  const authedProcedure = (await import("@calcom/trpc/server/procedures/authedProcedure")).default;
  const ctx = await createContext({ req, res: {} }, getServerSession);
  const middlewares = authedProcedure._def.middlewares;

  const invoke = async (index: number, current: typeof ctx): Promise<{ ok: boolean }> => {
    const middleware = middlewares[index];
    if (!middleware) return { ok: true };
    return middleware({
      ctx: current,
      type: "mutation",
      path: "viewer.eventTypes.create",
      getRawInput: async () => ({}),
      meta: undefined,
      input: undefined,
      next: async (opts?: { ctx?: typeof ctx }) => invoke(index + 1, opts?.ctx ?? current),
    });
  };

  try {
    await invoke(0, ctx);
    return true;
  } catch (error) {
    if (error instanceof TRPCError && error.code === "UNAUTHORIZED") return false;
    throw error;
  }
}

async function storeVerifiedUser(email: string) {
  const hash = await hashPassword(SIGNUP_PASSWORD_PLACEHOLDER);
  const id = state.nextUserId++;
  const user: StoredUser = {
    id,
    uuid: randomUUID(),
    email,
    username: email.split("@")[0],
    name: "Verified Owner",
    emailVerified: new Date(),
    identityProvider: IdentityProvider.CAL,
    locked: false,
    password: { hash, userId: id },
    role: "USER",
    twoFactorEnabled: false,
    metadata: null,
    completedOnboarding: true,
    createdDate: new Date(),
    bio: null,
    avatarUrl: null,
    timeZone: "Europe/London",
    weekStart: "Sunday",
    bufferTime: 0,
    hideBranding: false,
    theme: null,
    appTheme: null,
    trialEndsAt: null,
    lastActiveAt: null,
    defaultScheduleId: null,
    locale: "en",
    timeFormat: 12,
    twoFactorSecret: null,
    backupCodes: null,
    identityProviderId: null,
    invitedTo: null,
    brandColor: null,
    darkBrandColor: null,
    allowDynamicBooking: true,
    allowSEOIndexing: true,
    receiveMonthlyDigestEmail: true,
    requiresBookerEmailVerification: false,
    verified: false,
    movedToProfileId: null,
    isPlatformManaged: false,
    destinationCalendar: null,
    teams: [],
    profiles: [],
    accounts: [],
    selectedCalendars: [],
  };
  state.users.push(user);
  return user;
}

describe("unverified password login", () => {
  beforeEach(() => {
    resetStore();
    vi.clearAllMocks();
  });

  afterEach(() => {
    (FeaturesRepository as unknown as { featuresCache: null }).featuresCache = null;
  });

  it("ships email verification enabled", () => {
    const migration = readFileSync(
      path.join(
        process.cwd(),
        "packages/prisma/migrations/20230523101834_email_verification_feature_flag/migration.sql"
      ),
      "utf8"
    );
    expect(migration).toContain("'email-verification'");
    expect(migration).toMatch(/email-verification[\s\S]*true/);
  });

  it("uses JWT sessions", async () => {
    const { getOptions } = await import("@calcom/features/auth/lib/next-auth-options");
    const options = getOptions({
      getDubId: () => undefined,
      getTrackingData: () => ({}),
    });
    expect(options.session?.strategy).toBe("jwt");
  });

  it("rejects a password session and authenticated tRPC calls for a public unverified signup", async () => {
    const verified = await storeVerifiedUser("verified-owner@example.com");
    expect(await passwordSessionEstablished(verified.email, SIGNUP_PASSWORD_PLACEHOLDER)).toBe(true);
    expect(await trpcProcedureAcceptsSession(verified.id, verified.email)).toBe(true);

    const email = "mailbox-owner@example.com";
    const response = await postSignup({
      email,
      username: "mailboxowner",
      password: SIGNUP_PASSWORD_PLACEHOLDER,
    });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(201);

    const created = requireUser(email);
    expect(created.emailVerified).toBeNull();
    expect(created.identityProvider).toBe(IdentityProvider.CAL);
    expect(created.password?.hash).toBeTruthy();
    expect(created.password?.hash).not.toBe(SIGNUP_PASSWORD_PLACEHOLDER);

    const duplicate = await postSignup({
      email,
      username: "mailboxowner2",
      password: SIGNUP_PASSWORD_PLACEHOLDER,
    });
    expect(duplicate.status).toBe(409);
    expect(state.users.filter((user) => user.email === email)).toHaveLength(1);

    expect(await passwordSessionEstablished(email, SIGNUP_PASSWORD_PLACEHOLDER)).toBe(false);
    expect(await trpcProcedureAcceptsSession(created.id, email)).toBe(false);
  });

  it("still allows password login when email verification is turned off", async () => {
    setEmailVerificationEnabled(false);
    const email = "unverified-allowed@example.com";
    const response = await postSignup({
      email,
      username: "unverifiedallowed",
      password: SIGNUP_PASSWORD_PLACEHOLDER,
    });
    expect(response.status).toBe(201);
    const created = requireUser(email);
    expect(created.emailVerified).toBeNull();
    expect(await passwordSessionEstablished(email, SIGNUP_PASSWORD_PLACEHOLDER)).toBe(true);
    expect(await trpcProcedureAcceptsSession(created.id, email)).toBe(true);
  });

  it("allows password login for a non-CAL account that has no verified email", async () => {
    const email = "google-user@example.com";
    const hash = await hashPassword(SIGNUP_PASSWORD_PLACEHOLDER);
    const id = state.nextUserId++;
    state.users.push({
      id,
      uuid: randomUUID(),
      email,
      username: "googleuser",
      name: "Google User",
      emailVerified: null,
      identityProvider: IdentityProvider.GOOGLE,
      locked: false,
      password: { hash, userId: id },
      role: "USER",
      twoFactorEnabled: false,
      metadata: null,
      completedOnboarding: true,
      createdDate: new Date(),
      bio: null,
      avatarUrl: null,
      timeZone: "Europe/London",
      weekStart: "Sunday",
      bufferTime: 0,
      hideBranding: false,
      theme: null,
      appTheme: null,
      trialEndsAt: null,
      lastActiveAt: null,
      defaultScheduleId: null,
      locale: "en",
      timeFormat: 12,
      twoFactorSecret: null,
      backupCodes: null,
      identityProviderId: "google-subject",
      invitedTo: null,
      brandColor: null,
      darkBrandColor: null,
      allowDynamicBooking: true,
      allowSEOIndexing: true,
      receiveMonthlyDigestEmail: true,
      requiresBookerEmailVerification: false,
      verified: false,
      movedToProfileId: null,
      isPlatformManaged: false,
      destinationCalendar: null,
      teams: [],
      profiles: [],
      accounts: [],
      selectedCalendars: [],
    });

    expect(await passwordSessionEstablished(email, SIGNUP_PASSWORD_PLACEHOLDER)).toBe(true);
  });

  it("keeps Google sign-in from taking over an unverified CAL account", async () => {
    const email = "mailbox-owner@example.com";
    const response = await postSignup({
      email,
      username: "mailboxowner",
      password: SIGNUP_PASSWORD_PLACEHOLDER,
    });
    expect(response.status).toBe(201);
    const created = requireUser(email);
    const passwordHash = created.password?.hash;

    const { getOptions } = await import("@calcom/features/auth/lib/next-auth-options");
    const signIn = getOptions({
      getDubId: () => undefined,
      getTrackingData: () => ({}),
    }).callbacks?.signIn;
    if (!signIn) {
      throw new Error("Credentials and OAuth sign-in callback is missing");
    }
    const decision = await signIn({
      user: {
        id: "999",
        email,
        name: "Mailbox Owner",
        emailVerified: new Date(),
      },
      account: {
        provider: "google",
        providerAccountId: "google-subject",
        type: "oauth",
      },
      profile: {
        email,
        name: "Mailbox Owner",
        email_verified: true,
      },
    });

    expect(decision).not.toBe(true);
    expect(state.users.find((user) => user.email === email)?.password?.hash).toBe(passwordHash);
    expect(state.users.filter((user) => user.email === email)).toHaveLength(1);
  });

  it("marks the signup account verified when its verification token is redeemed and then accepts that password", async () => {
    const email = "mailbox-owner@example.com";
    const response = await postSignup({
      email,
      username: "mailboxowner",
      password: SIGNUP_PASSWORD_PLACEHOLDER,
    });
    expect(response.status).toBe(201);
    const created = requireUser(email);
    const passwordHash = created.password?.hash;
    expect(state.tokens).toHaveLength(1);
    expect(state.tokens[0]?.identifier).toBe(email);

    const verifyEmail = await import("../../../../lib/pages/auth/verify-email");
    const res = {
      statusCode: 200,
      redirectedTo: undefined as string | undefined,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: unknown) {
        return payload;
      },
      redirect(url: string) {
        this.redirectedTo = url;
        return this;
      },
    };
    await verifyEmail.handler({ query: { token: state.tokens[0]?.token } } as never, res as never);

    expect(created.emailVerified).toBeInstanceOf(Date);
    expect(created.password?.hash).toBe(passwordHash);
    expect(res.redirectedTo).toBeTruthy();
    expect(await passwordSessionEstablished(email, SIGNUP_PASSWORD_PLACEHOLDER)).toBe(true);
    expect(await trpcProcedureAcceptsSession(created.id, email)).toBe(true);
  });

  it("sends browser onboarding to the verify-email page without being the API gate", async () => {
    const email = "mailbox-owner@example.com";
    const response = await postSignup({
      email,
      username: "mailboxowner",
      password: SIGNUP_PASSWORD_PLACEHOLDER,
    });
    expect(response.status).toBe(201);
    const created = requireUser(email);
    const { checkOnboardingRedirect } = await import("@calcom/features/auth/lib/onboardingUtils");
    const redirectPath = await checkOnboardingRedirect(created.id, {
      checkEmailVerification: true,
      organizationId: null,
    });
    expect(redirectPath).toBe("/auth/verify-email");
    // The page redirect is not what authorizes tRPC. The session check is.
    expect(await trpcProcedureAcceptsSession(created.id, email)).toBe(false);
  });
});

import type { NextApiRequest, NextApiResponse } from "next";
import { beforeEach, describe, expect, it, vi } from "vitest";
import userSyncHandler from "./user-sync";

/**
 * In-memory stand-in for the Prisma queries this route actually issues.
 * JSON path equality follows the shipped query compiler, which emits Postgres
 * `#>> ARRAY[...]::text[]` (text extraction, not a whole-document compare).
 * User reads also apply the locked-user filter from the extended Prisma client.
 */
const harness = vi.hoisted(() => {
  type CredentialRow = {
    id: number;
    type: string;
    key: Record<string, unknown>;
    userId: number | null;
    teamId: number | null;
    appId: string | null;
    invalid: boolean | null;
    delegationCredentialId: string | null;
  };

  type UserRow = {
    id: number;
    email: string;
    locked: boolean;
  };

  type MembershipRow = {
    userId: number;
    teamId: number;
    accepted: boolean;
  };

  type JsonEqualsFilter = {
    path: string[];
    equals: unknown;
  };

  function jsonPathText(value: unknown, path: string[]): string | null {
    let current: unknown = value;
    for (const segment of path) {
      if (current === null || typeof current !== "object") return null;
      current = (current as Record<string, unknown>)[segment];
    }
    if (typeof current === "string") return current;
    if (typeof current === "number" || typeof current === "boolean") return String(current);
    if (current === null || current === undefined) return null;
    return JSON.stringify(current);
  }

  function isJsonEqualsFilter(value: unknown): value is JsonEqualsFilter {
    if (value === null || typeof value !== "object") return false;
    const filter = value as { path?: unknown; equals?: unknown };
    return Array.isArray(filter.path) && filter.path.every((segment) => typeof segment === "string");
  }

  const state = {
    credentials: [] as CredentialRow[],
    users: [] as UserRow[],
    memberships: [] as MembershipRow[],
    credentialFindFirstCalls: 0,
    userFindFirstCalls: 0,
    reset() {
      this.credentials = [];
      this.users = [];
      this.memberships = [];
      this.credentialFindFirstCalls = 0;
      this.userFindFirstCalls = 0;
    },
  };

  const prisma = {
    credential: {
      async findFirst(args: { where?: { appId?: string; key?: unknown } }) {
        state.credentialFindFirstCalls += 1;
        const where = args.where ?? {};
        if (!isJsonEqualsFilter(where.key)) {
          throw new Error("credential.findFirst key filter is not a JSON path equality");
        }
        const keyFilter = where.key;
        const row = state.credentials.find((credential) => {
          if (where.appId !== undefined && credential.appId !== where.appId) return false;
          return jsonPathText(credential.key, keyFilter.path) === keyFilter.equals;
        });
        return row ? { ...row, key: row.key } : null;
      },
    },
    user: {
      async findFirst(args: {
        where?: {
          email?: string;
          locked?: boolean;
          teams?: { some?: { teamId?: number; accepted?: boolean } };
        };
      }) {
        state.userFindFirstCalls += 1;
        const where = { ...(args.where ?? {}) };
        // packages/prisma/extensions/exclude-locked-users.ts adds locked: false
        // unless the caller already named the locked field.
        if (!JSON.stringify(where).includes('"locked":')) {
          where.locked = false;
        }
        const row = state.users.find((user) => {
          if (where.email !== undefined && user.email !== where.email) return false;
          if (where.locked !== undefined && user.locked !== where.locked) return false;
          const some = where.teams?.some;
          if (some) {
            const member = state.memberships.some((membership) => {
              if (membership.userId !== user.id) return false;
              if (some.teamId !== undefined && membership.teamId !== some.teamId) return false;
              if (some.accepted !== undefined && membership.accepted !== some.accepted) return false;
              return true;
            });
            if (!member) return false;
          }
          return true;
        });
        return row ? { id: row.id, email: row.email } : null;
      },
    },
  };

  return { state, prisma };
});

vi.mock("@calcom/prisma", async (importOriginal) => {
  const original = await importOriginal<typeof import("@calcom/prisma")>();
  return {
    ...original,
    prisma: harness.prisma,
    default: harness.prisma,
  };
});

// The integration router loads every app handler. This test only needs the real
// Salesforce module, which is the entry the catch-all route dispatches to.
vi.mock("@calcom/app-store/apps.server.generated", () => ({
  apiHandlers: {
    salesforce: import("@calcom/app-store/salesforce/api"),
  },
}));

const INSTANCE_URL = "https://acme.my.salesforce.com";
const OTHER_INSTANCE_URL = "https://other.my.salesforce.com";
const ORG_ID = "00DORG000000001AAA";
const IDENTITY_URL = `https://login.salesforce.com/id/${ORG_ID}/005USER00000001AAA`;
const MEMBER_EMAIL = "member@example.com";
const STRANGER_EMAIL = "stranger@example.com";
const PENDING_EMAIL = "pending@example.com";
const LOCKED_EMAIL = "locked@example.com";
const OTHER_TEAM_EMAIL = "other-team@example.com";
const TEAM_ID = 10;
const OTHER_TEAM_ID = 20;

type Probe = {
  label: string;
  body: Record<string, unknown>;
  session?: { user: { id: number; email: string } };
};

function seedConnectedTeam() {
  harness.state.credentials.push({
    id: 1,
    type: "salesforce_crm",
    key: {
      instance_url: INSTANCE_URL,
      id: IDENTITY_URL,
    },
    userId: null,
    teamId: TEAM_ID,
    appId: "salesforce",
    invalid: false,
    delegationCredentialId: null,
  });
  harness.state.credentials.push({
    id: 2,
    type: "salesforce_crm",
    key: {
      instance_url: OTHER_INSTANCE_URL,
      id: "https://login.salesforce.com/id/00DOTHER0000002AAA/005USER00000002AAA",
    },
    userId: null,
    teamId: OTHER_TEAM_ID,
    appId: "salesforce",
    invalid: false,
    delegationCredentialId: null,
  });
  harness.state.users.push(
    { id: 101, email: MEMBER_EMAIL, locked: false },
    { id: 102, email: STRANGER_EMAIL, locked: false },
    { id: 103, email: PENDING_EMAIL, locked: false },
    { id: 104, email: LOCKED_EMAIL, locked: true },
    { id: 105, email: OTHER_TEAM_EMAIL, locked: false }
  );
  harness.state.memberships.push(
    { userId: 101, teamId: TEAM_ID, accepted: true },
    { userId: 103, teamId: TEAM_ID, accepted: false },
    { userId: 104, teamId: TEAM_ID, accepted: true },
    { userId: 105, teamId: OTHER_TEAM_ID, accepted: true }
  );
}

function createResponse() {
  const res = {
    statusCode: 0,
    body: undefined as unknown,
    writableEnded: false,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      this.writableEnded = true;
      return this;
    },
  };
  return res;
}

const membershipProbes: Probe[] = [
  {
    label: "accepted member",
    body: { instanceUrl: INSTANCE_URL, orgId: ORG_ID, email: MEMBER_EMAIL },
  },
  {
    label: "accepted member with different email casing",
    body: { instanceUrl: INSTANCE_URL, orgId: ORG_ID, email: "Member@Example.com" },
  },
  {
    label: "unknown email",
    body: { instanceUrl: INSTANCE_URL, orgId: ORG_ID, email: "missing@example.com" },
  },
  {
    label: "known user who is not on the team",
    body: { instanceUrl: INSTANCE_URL, orgId: ORG_ID, email: STRANGER_EMAIL },
  },
  {
    label: "pending invite",
    body: { instanceUrl: INSTANCE_URL, orgId: ORG_ID, email: PENDING_EMAIL },
  },
  {
    label: "locked member",
    body: { instanceUrl: INSTANCE_URL, orgId: ORG_ID, email: LOCKED_EMAIL },
  },
  {
    label: "member of a different connected team",
    body: { instanceUrl: INSTANCE_URL, orgId: ORG_ID, email: OTHER_TEAM_EMAIL },
  },
  {
    label: "wrong organization id",
    body: { instanceUrl: INSTANCE_URL, orgId: "00DWRONG0000003AAA", email: MEMBER_EMAIL },
  },
  {
    label: "unknown instance url",
    body: { instanceUrl: "https://unknown.my.salesforce.com", orgId: ORG_ID, email: MEMBER_EMAIL },
  },
  {
    label: "other team's instance url with this team's member",
    body: { instanceUrl: OTHER_INSTANCE_URL, orgId: "00DOTHER0000002AAA", email: MEMBER_EMAIL },
  },
];

function assertMembershipIsHidden(
  results: { label: string; status: number; body: unknown }[],
  lookups: { credentialFindFirstCalls: number; userFindFirstCalls: number }
) {
  const serialized = results.map((result) => JSON.stringify({ status: result.status, body: result.body }));
  expect(serialized).toEqual(results.map(() => serialized[0]));

  const first = results[0];
  expect(first?.status).not.toBe(200);
  expect(first?.body).not.toEqual({ success: true });
  expect(JSON.stringify(first?.body)).not.toContain(MEMBER_EMAIL);

  expect(lookups.credentialFindFirstCalls).toBe(0);
  expect(lookups.userFindFirstCalls).toBe(0);
}

async function postToHandler(probe: Probe) {
  const req = {
    method: "POST",
    body: probe.body,
    headers: {},
    cookies: {},
    query: {},
    session: probe.session,
  } as NextApiRequest;
  const res = createResponse();
  await userSyncHandler(req, res as unknown as NextApiResponse);
  return { label: probe.label, status: res.statusCode, body: res.body };
}

describe("Salesforce user-sync membership disclosure", () => {
  beforeEach(() => {
    harness.state.reset();
    seedConnectedTeam();
  });

  it("does not let an unauthenticated caller distinguish team members", async () => {
    const results = [];
    for (const probe of membershipProbes) {
      results.push(await postToHandler(probe));
    }

    assertMembershipIsHidden(results, harness.state);
  });

  it("does not let a logged-in user from outside the team distinguish members", async () => {
    const outsider = { user: { id: 999, email: "outsider@example.com" } };
    const results = [];
    for (const probe of membershipProbes) {
      results.push(await postToHandler({ ...probe, session: outsider }));
    }

    assertMembershipIsHidden(results, harness.state);
  });

  it("does not let the public integration route distinguish team members", async () => {
    const { default: integrationHandler } = await import(
      "../../../../apps/web/pages/api/integrations/[...args]"
    );
    const callsBefore = {
      credentialFindFirstCalls: harness.state.credentialFindFirstCalls,
      userFindFirstCalls: harness.state.userFindFirstCalls,
    };

    const results = [];
    for (const probe of membershipProbes) {
      const req = {
        method: "POST",
        body: probe.body,
        headers: {},
        cookies: {},
        query: { args: ["salesforce", "user-sync"] },
      } as NextApiRequest;
      const res = createResponse();
      await integrationHandler(req, res as unknown as NextApiResponse);
      results.push({ label: probe.label, status: res.statusCode, body: res.body });
    }

    assertMembershipIsHidden(results, {
      credentialFindFirstCalls: harness.state.credentialFindFirstCalls - callsBefore.credentialFindFirstCalls,
      userFindFirstCalls: harness.state.userFindFirstCalls - callsBefore.userFindFirstCalls,
    });
  });
});

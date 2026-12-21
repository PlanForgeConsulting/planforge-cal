/**
 * @vitest-environment node
 *
 * Concurrent setup requests must not each become a platform admin.
 * The hold at user creation forces both requests past every user-count
 * read before either insert commits, so a second count between the check
 * and the insert still loses. A lock or a one-admin constraint lets the
 * second request wait or conflict instead of arriving at insert.
 */

import process from "node:process";
import { getServerSession } from "@calcom/features/auth/lib/getServerSession";
import { authorizeCredentials } from "@calcom/features/auth/lib/next-auth-options";
import prisma from "@calcom/prisma";
import { UserPermissionRole } from "@calcom/prisma/enums";
import type { NextApiRequest } from "next";
import { NextRequest } from "next/server";
import { encode } from "next-auth/jwt";
import { afterEach, describe, expect, it } from "vitest";
import { POST } from "../route";

const SETUP_PASSWORD_PLACEHOLDER = "Placeholder-Admin-Setup-1";
const SESSION_SECRET_PLACEHOLDER = "placeholder-nextauth-secret";

const SETUP_ACCOUNTS = [
  {
    username: "setup-owner",
    full_name: "Setup Owner",
    email_address: "setup-owner@example.com",
  },
  {
    username: "setup-racer",
    full_name: "Setup Racer",
    email_address: "setup-racer@example.com",
  },
] as const;

type UserCreate = typeof prisma.user.create;

function createPairGate(timeoutMs: number) {
  let arrived = 0;
  let release: (() => void) | undefined;
  const bothArrived = new Promise<void>((resolve) => {
    release = resolve;
  });

  return async function waitForOverlappingInsert() {
    arrived += 1;
    if (arrived >= 2) {
      release?.();
      return;
    }
    await Promise.race([
      bothArrived,
      new Promise<void>((resolve) => {
        setTimeout(resolve, timeoutMs);
      }),
    ]);
  };
}

function holdInsertsUntilBothAttempted(waitForOverlappingInsert: () => Promise<void>) {
  const user = prisma.user as { create: UserCreate };
  const originalCreate = user.create.bind(prisma.user);
  user.create = (async (args) => {
    await waitForOverlappingInsert();
    return originalCreate(args);
  }) as UserCreate;

  const originalTransaction = prisma.$transaction.bind(prisma);
  prisma.$transaction = (async (arg: unknown, options?: unknown) => {
    if (typeof arg !== "function") {
      return originalTransaction(arg as never, options as never);
    }
    return originalTransaction(async (tx: { user: { create: UserCreate } }) => {
      const txCreate = tx.user.create.bind(tx.user);
      tx.user.create = (async (txArgs) => {
        await waitForOverlappingInsert();
        return txCreate(txArgs);
      }) as UserCreate;
      return arg(tx);
    }, options as never);
  }) as typeof prisma.$transaction;

  return () => {
    user.create = originalCreate;
    prisma.$transaction = originalTransaction;
  };
}

function setupRequest(account: (typeof SETUP_ACCOUNTS)[number]) {
  return new NextRequest("http://localhost/api/auth/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      username: account.username,
      full_name: account.full_name,
      email_address: account.email_address,
      password: SETUP_PASSWORD_PLACEHOLDER,
    }),
  });
}

async function postSetup(account: (typeof SETUP_ACCOUNTS)[number]) {
  const response = await POST(setupRequest(account), { params: Promise.resolve({}) });
  return response.status;
}

async function listSetupUsers() {
  return prisma.user.findMany({
    where: {
      email: { in: SETUP_ACCOUNTS.map((account) => account.email_address) },
    },
    select: {
      id: true,
      email: true,
      role: true,
      emailVerified: true,
      locked: true,
      password: { select: { userId: true } },
    },
  });
}

async function deleteSetupUsers() {
  await prisma.user.deleteMany({
    where: {
      email: { in: SETUP_ACCOUNTS.map((account) => account.email_address) },
    },
  });
}

async function serverSessionRole(userId: number, email: string) {
  process.env.NEXTAUTH_SECRET = SESSION_SECRET_PLACEHOLDER;
  process.env.NEXTAUTH_URL = "http://localhost:3000";
  const token = await encode({
    secret: SESSION_SECRET_PLACEHOLDER,
    token: { sub: String(userId), email },
  });
  const req = {
    cookies: { "next-auth.session-token": token },
    headers: {},
  } as NextApiRequest;
  const session = await getServerSession({ req });
  return session?.user.role ?? null;
}

describe("POST /api/auth/setup", () => {
  afterEach(async () => {
    await deleteSetupUsers();
  });

  it("lets only one overlapping request create a platform admin", async () => {
    await deleteSetupUsers();

    const release = holdInsertsUntilBothAttempted(createPairGate(3_000));
    let statuses: number[];
    try {
      statuses = await Promise.all(SETUP_ACCOUNTS.map((account) => postSetup(account)));
    } finally {
      release();
    }

    expect(statuses.every((status) => status < 500)).toBe(true);

    const users = await listSetupUsers();

    for (const user of users) {
      expect(user.role).toBe(UserPermissionRole.ADMIN);
      expect(user.emailVerified).toBeTruthy();
      expect(user.locked).toBe(false);
      expect(user.password).not.toBeNull();

      const sessionUser = await authorizeCredentials({
        email: user.email,
        password: SETUP_PASSWORD_PLACEHOLDER,
        totpCode: "",
        backupCode: "",
      });
      expect(sessionUser?.id).toBe(user.id);
      expect(sessionUser?.email).toBe(user.email);

      expect(await serverSessionRole(user.id, user.email)).toBe(UserPermissionRole.ADMIN);
    }

    expect(users).toHaveLength(1);
  });
});

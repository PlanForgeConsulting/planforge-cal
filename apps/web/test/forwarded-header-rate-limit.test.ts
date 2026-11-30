import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import http from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { sendVerifyEmailCodeHandler } from "@calcom/trpc/server/routers/viewer/auth/sendVerifyEmailCode.handler";
import type { NextApiRequest, NextApiResponse } from "next";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST as forgotPasswordPost } from "../app/api/auth/forgot-password/route";
import { POST as resetPasswordPost } from "../app/api/auth/reset-password/route";
import { POST as signupPost } from "../app/api/auth/signup/route";
import { POST as cancelPost } from "../app/api/cancel/route";
import bookEvent from "../pages/api/book/event";
import bookRecurringEvent from "../pages/api/book/recurring-event";

/** Satisfies validPassword and is not a stored credential. */
const PASSWORD_PLACEHOLDER = "Placeholder1";

const { CSRF_PLACEHOLDER } = vi.hoisted(() => {
  const env = globalThis.process.env;
  env.UNKEY_ROOT_KEY = "placeholder-unkey-root-key";
  env.CALENDSO_ENCRYPTION_KEY = "placeholder-calendso-encryption-key";
  env.DATABASE_URL = "postgresql://placeholder:placeholder@127.0.0.1:1/none?connect_timeout=1";
  env.DATABASE_DIRECT_URL = env.DATABASE_URL;
  delete env.CLOUDFLARE_TURNSTILE_SECRET;
  delete env.NEXT_PUBLIC_CLOUDFLARE_USE_TURNSTILE_IN_BOOKER;
  delete env.NEXT_PUBLIC_VERCEL_USE_BOTID_IN_BOOKER;
  delete env.IP_BANLIST;
  // Matches the request body so handlers reach the rate-limit check. Not a live token.
  return { CSRF_PLACEHOLDER: "a".repeat(64) };
});

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (name === "calcom.csrf_token" ? { value: CSRF_PLACEHOLDER } : undefined),
    getAll: () => [{ name: "calcom.csrf_token", value: CSRF_PLACEHOLDER }],
    delete: () => undefined,
  }),
  headers: async () => new Headers(),
}));

const require = createRequire(import.meta.url);
const { NextRequestAdapter } = require("next/dist/server/web/spec-extension/adapters/next-request") as {
  NextRequestAdapter: {
    fromNodeNextRequest: (request: object, signal: AbortSignal) => Request;
  };
};
const { NodeNextRequest } = require("next/dist/server/base-http/node") as {
  NodeNextRequest: new (
    req: IncomingMessage
  ) => {
    headers: IncomingMessage["headers"];
    body: unknown;
    originalRequest: IncomingMessage;
  };
};

/**
 * The statement Next's handleRequestImpl runs before a route sees the request.
 * Loaded from the installed next package so the test executes that expression
 * rather than a handwritten copy. See next/dist/server/base-server.js.
 */
const applyNextForwardedForDefault = (() => {
  const source = readFileSync(require.resolve("next/dist/server/base-server.js"), "utf8");
  const statement = source.match(/req\.headers\['x-forwarded-for'\] \?\?= [\s\S]*?;/);
  if (!statement) {
    throw new Error("Next.js x-forwarded-for default was not found in next/dist/server/base-server.js");
  }
  return new Function(
    "req",
    "originalRequest",
    `var _originalRequest_socket, _originalRequest_socket1;\n${statement[0]}`
  ) as (req: { headers: IncomingMessage["headers"] }, originalRequest: IncomingMessage | null) => void;
})();

const CORE_LIMIT = 10;

type LimitBody = {
  namespace: string;
  identifier: string;
  limit: number;
  duration: number;
  cost?: number;
};

type Bucket = { count: number; reset: number };

const buckets = new Map<string, Bucket>();

function limitResponse(body: LimitBody) {
  const key = `${body.namespace}\0${body.identifier}`;
  const now = Date.now();
  let bucket = buckets.get(key);
  if (!bucket || bucket.reset <= now) {
    bucket = { count: 0, reset: now + body.duration };
    buckets.set(key, bucket);
  }
  const cost = body.cost ?? 1;
  bucket.count += cost;
  const success = bucket.count <= body.limit;
  return {
    status: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      meta: { requestId: "placeholder-request" },
      data: {
        success,
        limit: body.limit,
        remaining: Math.max(0, body.limit - bucket.count),
        reset: bucket.reset,
      },
    }),
  };
}

type Delivered = {
  web: NextRequest;
  pages: NextApiRequest;
  peerAddress: string | undefined;
};

/**
 * Send one HTTP request to a local Node server, then build the request objects
 * the App Router and Pages Router handlers receive after Next.js copies headers.
 */
async function deliver(
  clientHeaders: Record<string, string>,
  body: string,
  path: string
): Promise<Delivered> {
  const incoming = await new Promise<IncomingMessage>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      res.end();
      server.close();
      resolve(req);
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      const request = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path,
          method: "POST",
          headers: {
            ...clientHeaders,
            "content-type": "application/json",
            "content-length": Buffer.byteLength(body),
          },
        },
        (response) => {
          response.resume();
        }
      );
      request.on("error", reject);
      request.end(body);
    });
  });

  for (const [name, value] of Object.entries(clientHeaders)) {
    expect(incoming.headers[name.toLowerCase()]).toBe(value);
  }

  const nodeNext = new NodeNextRequest(incoming);
  // The adapter forwards `request.body` when it is set. NodeNextRequest stores the
  // IncomingMessage there, which is not a fetch body. The route body is the bytes
  // the client sent, attached on the NextRequest below.
  nodeNext.body = null;
  applyNextForwardedForDefault(nodeNext, nodeNext.originalRequest);
  const adapted = NextRequestAdapter.fromNodeNextRequest(nodeNext, new AbortController().signal);
  const headers = new Headers(adapted.headers);
  const web = new NextRequest(`http://127.0.0.1${path}`, {
    method: "POST",
    headers,
    body,
  });

  const pages = nodeNext.originalRequest as IncomingMessage & {
    body: unknown;
    query: Record<string, string>;
  };
  pages.body = JSON.parse(body) as unknown;
  pages.query = {};

  return {
    web,
    pages: pages as unknown as NextApiRequest,
    peerAddress: incoming.socket?.remoteAddress,
  };
}

function pagesResponse() {
  const res = {
    statusCode: 200,
    body: undefined as { message?: string } | undefined,
    writableEnded: false,
    setHeader() {
      return res;
    },
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(data: { message?: string }) {
      res.body = data;
      res.writableEnded = true;
      return res;
    },
  };
  return res as typeof res & NextApiResponse;
}

async function appStatus(response: Response): Promise<number> {
  return response.status;
}

const emptyParams = { params: Promise.resolve({}) };

const forwardingAttacks: { name: string; headers: (address: string) => Record<string, string> }[] = [
  { name: "cf-connecting-ip", headers: (address) => ({ "cf-connecting-ip": address }) },
  { name: "true-client-ip", headers: (address) => ({ "true-client-ip": address }) },
  { name: "x-forwarded-for", headers: (address) => ({ "x-forwarded-for": address }) },
  // Next fills a missing x-forwarded-for from the socket, and that outranks x-real-ip.
  { name: "x-real-ip", headers: (address) => ({ "x-real-ip": address }) },
  // An empty x-forwarded-for is present, so Next does not replace it, and getIP skips it.
  {
    name: "x-real-ip with an empty x-forwarded-for",
    headers: (address) => ({ "x-forwarded-for": "", "x-real-ip": address }),
  },
];

async function statusesForRotatingHeader(
  attack: (typeof forwardingAttacks)[number],
  path: string,
  body: string,
  invoke: (delivered: Delivered) => Promise<number>
): Promise<number[]> {
  buckets.clear();
  const statuses: number[] = [];
  for (let i = 1; i <= CORE_LIMIT + 1; i++) {
    const delivered = await deliver(attack.headers(`203.0.113.${i}`), body, path);
    statuses.push(await invoke(delivered));
  }
  return statuses;
}

function expectPeerLimitHeld(statuses: number[]) {
  expect(statuses[0]).not.toBe(429);
  expect(statuses[CORE_LIMIT]).toBe(429);
}

describe("forwarding headers must not mint new per-address rate-limit buckets", () => {
  beforeEach(() => {
    buckets.clear();
    fetchMock.mockResponse(async (request: Request) => {
      if (!request.url.includes("/v2/ratelimit.limit")) {
        return { status: 404, body: "" };
      }
      const body = (await request.json()) as LimitBody;
      expect(body.namespace).toBe("core");
      expect(body.limit).toBe(CORE_LIMIT);
      return limitResponse(body);
    });
  });

  it("still limits a caller who keeps the same x-forwarded-for value", async () => {
    buckets.clear();
    const statuses: number[] = [];
    for (let i = 0; i < CORE_LIMIT + 1; i++) {
      const delivered = await deliver({ "x-forwarded-for": "203.0.113.10" }, "{}", "/api/auth/signup");
      const response = await signupPost(delivered.web, emptyParams);
      statuses.push(await appStatus(response));
    }
    expectPeerLimitHeld(statuses);
  });

  describe("signup", () => {
    it.each(forwardingAttacks)("limits signup when $name rotates on one connection", async (attack) => {
      const statuses = await statusesForRotatingHeader(
        attack,
        "/api/auth/signup",
        "{}",
        async (delivered) => {
          const response = await signupPost(delivered.web, emptyParams);
          return appStatus(response);
        }
      );
      expectPeerLimitHeld(statuses);
    });
  });

  describe("forgot-password", () => {
    it.each(
      forwardingAttacks
    )("limits password reset mail when $name rotates on one connection", async (attack) => {
      const body = JSON.stringify({ email: "rate-limit-probe@example.com" });
      const statuses = await statusesForRotatingHeader(
        attack,
        "/api/auth/forgot-password",
        body,
        async (delivered) => {
          const response = await forgotPasswordPost(delivered.web, emptyParams);
          return appStatus(response);
        }
      );
      expectPeerLimitHeld(statuses);
    });
  });

  describe("reset-password", () => {
    it.each(
      forwardingAttacks
    )("limits password reset when $name rotates on one connection", async (attack) => {
      const body = JSON.stringify({
        csrfToken: CSRF_PLACEHOLDER,
        password: PASSWORD_PLACEHOLDER,
        requestId: "request-does-not-exist",
      });
      const statuses = await statusesForRotatingHeader(
        attack,
        "/api/auth/reset-password",
        body,
        async (delivered) => {
          const response = await resetPasswordPost(delivered.web, emptyParams);
          return appStatus(response);
        }
      );
      expectPeerLimitHeld(statuses);
    });
  });

  describe("cancel", () => {
    it.each(
      forwardingAttacks
    )("limits unauthenticated cancellation when $name rotates on one connection", async (attack) => {
      const body = JSON.stringify({
        uid: "uid-does-not-exist",
        csrfToken: CSRF_PLACEHOLDER,
      });
      const statuses = await statusesForRotatingHeader(attack, "/api/cancel", body, async (delivered) => {
        const response = await cancelPost(delivered.web, emptyParams);
        return appStatus(response);
      });
      expectPeerLimitHeld(statuses);
    });
  });

  describe("book event", () => {
    it.each(forwardingAttacks)("limits booking when $name rotates on one connection", async (attack) => {
      const statuses = await statusesForRotatingHeader(attack, "/api/book/event", "{}", async (delivered) => {
        const previousNodeEnv = globalThis.process.env.NODE_ENV;
        // The pages wrapper instruments the handler when NODE_ENV is not development.
        // That instrumentation rejects this test's request object before the handler runs.
        // The rate-limit check is inside the handler, which is what production calls.
        globalThis.process.env.NODE_ENV = "development";
        try {
          const res = pagesResponse();
          await bookEvent(delivered.pages, res);
          return res.statusCode;
        } finally {
          globalThis.process.env.NODE_ENV = previousNodeEnv;
        }
      });
      expectPeerLimitHeld(statuses);
    });
  });

  describe("book recurring event", () => {
    it.each(
      forwardingAttacks
    )("limits recurring booking when $name rotates on one connection", async (attack) => {
      const statuses = await statusesForRotatingHeader(
        attack,
        "/api/book/recurring-event",
        "[]",
        async (delivered) => {
          const res = pagesResponse();
          await bookRecurringEvent(delivered.pages, res);
          return res.statusCode;
        }
      );
      expectPeerLimitHeld(statuses);
    });
  });

  describe("send verification code", () => {
    it.each(
      forwardingAttacks
    )("limits verification mail when $name rotates on one connection", async (attack) => {
      const statuses = await statusesForRotatingHeader(
        attack,
        "/api/auth/verify-email",
        "{}",
        async (delivered) => {
          try {
            await sendVerifyEmailCodeHandler({
              input: {
                email: "rate-limit-probe@example.com",
                language: "en",
              },
              req: delivered.pages,
            });
            return 200;
          } catch (error) {
            if (
              error &&
              typeof error === "object" &&
              "statusCode" in error &&
              typeof error.statusCode === "number"
            ) {
              return error.statusCode;
            }
            return 500;
          }
        }
      );
      expectPeerLimitHeld(statuses);
    });
  });
});

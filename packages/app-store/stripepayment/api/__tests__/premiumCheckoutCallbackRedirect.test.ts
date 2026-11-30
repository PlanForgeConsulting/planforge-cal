import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getServerSession } from "@calcom/features/auth/lib/getServerSession";
import { CONSOLE_URL, WEBAPP_URL, WEBSITE_URL } from "@calcom/lib/constants";
import { usernameCheck } from "@calcom/lib/server/username";
import { prisma } from "@calcom/prisma";
import type { NextApiRequest, NextApiResponse } from "next";
import { redirect as nextRedirect } from "next/dist/server/api-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getStripeCustomerIdFromUserId } from "../../lib/customer";
import stripe from "../../lib/server";

/**
 * Stripe Checkout stores success_url and cancel_url and later sends the browser
 * there. stripe-node 9.16.0 form-encodes the session params and does not rewrite
 * the URL (lib/makeRequest.js getRequestOpts encode default, lib/utils.js
 * stringifyRequestData). The placeholder is substituted by Stripe before the
 * browser request, per Stripe's Checkout success_url contract. Next.js 16.2.3
 * then builds req.query from URLSearchParams (searchParamsToUrlQuery).
 */
const CHECKOUT_SESSION_ID = "cs_test_victim";
const VICTIM_USER_ID = 42;
const VICTIM_EMAIL = "victim@example.com";
const VICTIM_USERNAME = "wantedname";
const CUSTOMER_ID = "cus_victim";

const requireFromStripePackage = createRequire(
  join(dirname(fileURLToPath(import.meta.url)), "../../package.json")
);

type StripeClientMock = {
  customers: {
    retrieve: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
  checkout: {
    sessions: {
      create: ReturnType<typeof vi.fn>;
      retrieve: ReturnType<typeof vi.fn>;
    };
  };
};

const stripeMock = stripe as unknown as StripeClientMock;

const mockPrisma = prisma as unknown as {
  user: {
    findFirst: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
};

vi.mock("@calcom/prisma", () => {
  const client = {
    user: {
      findFirst: vi.fn(),
      update: vi.fn(),
    },
  };
  return { default: client, prisma: client };
});

vi.mock("../../lib/server", () => ({
  default: {
    customers: {
      retrieve: vi.fn(),
      update: vi.fn(),
    },
    checkout: {
      sessions: {
        create: vi.fn(),
        retrieve: vi.fn(),
      },
    },
  },
}));

vi.mock("../../lib/customer", () => ({
  getStripeCustomerIdFromUserId: vi.fn(async () => "cus_victim"),
}));

vi.mock("@calcom/features/auth/lib/getServerSession", () => ({
  getServerSession: vi.fn(async () => ({
    user: { id: 42, email: "victim@example.com", name: "Victim User" },
  })),
}));

vi.mock("@calcom/lib/server/username", () => ({
  usernameCheck: vi.fn(async () => ({ available: true, premium: true, suggestedUsername: "" })),
}));

vi.mock("@calcom/features/auth/lib/sendVerificationRequest", () => ({
  default: vi.fn(async () => undefined),
}));

vi.mock("../../lib/VerificationTokenService", () => ({
  VerificationTokenService: {
    create: vi.fn(async () => "verification-token-placeholder"),
  },
}));

vi.mock("@calcom/app-store/apps.server.generated", () => ({
  apiHandlers: {
    stripepayment: import("../index"),
  },
}));

function allowedOrigins(): Set<string> {
  return new Set([new URL(WEBAPP_URL).origin, new URL(WEBSITE_URL).origin, new URL(CONSOLE_URL).origin]);
}

function createResponse() {
  const headers: Record<string, string> = {};
  const res = {
    statusCode: 200,
    writableEnded: false,
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    setHeader(name: string, value: string) {
      headers[name.toLowerCase()] = value;
      return this;
    },
    writeHead(status: number, nextHeaders?: Record<string, string>) {
      this.statusCode = status;
      if (nextHeaders) {
        for (const [name, value] of Object.entries(nextHeaders)) {
          headers[name.toLowerCase()] = value;
        }
      }
      return this;
    },
    write() {
      return true;
    },
    end() {
      this.writableEnded = true;
      return this;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.writableEnded = true;
      this.body = body;
      return this;
    },
    body: undefined as unknown,
    redirect(statusOrUrl: string | number, url?: string) {
      // next/dist/server/api-utils redirect at Next 16.2.3 writes the Location
      // header from its url argument and does not allowlist hosts.
      return nextRedirect(this as unknown as NextApiResponse, statusOrUrl, url);
    },
  };
  return res;
}

function queryFromBrowserUrl(url: string): Record<string, string | string[]> {
  const parsed = new URL(url);
  const query: Record<string, string | string[]> = {};
  for (const [key, value] of parsed.searchParams.entries()) {
    const existing = query[key];
    if (typeof existing === "undefined") {
      query[key] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      query[key] = [existing, value];
    }
  }
  return query;
}

function stripeReturnUrlAfterSubstitution(returnUrl: string): string {
  return returnUrl.split("{CHECKOUT_SESSION_ID}").join(CHECKOUT_SESSION_ID);
}

function formRoundTrip(params: { success_url: string; cancel_url: string }) {
  const stripeUtils = requireFromStripePackage("stripe/lib/utils.js") as {
    stringifyRequestData: (data: Record<string, unknown>) => string;
  };
  const qs = requireFromStripePackage("qs") as {
    parse: (input: string) => Record<string, unknown>;
  };
  const stripePackage = requireFromStripePackage("stripe/package.json") as { version: string };
  expect(stripePackage.version).toBe("9.16.0");
  const encoded = stripeUtils.stringifyRequestData(params);
  return qs.parse(encoded);
}

function callbackOrigin(callbackUrl: string): string {
  const absolute = /^https?:\/\//.test(callbackUrl) ? callbackUrl : new URL(callbackUrl, WEBAPP_URL).href;
  return new URL(absolute).origin;
}

function embeddedCallbackOrigins(returnUrl: string): string[] {
  const decoded = stripeReturnUrlAfterSubstitution(returnUrl);
  const callbackUrl = new URL(decoded).searchParams.get("callbackUrl");
  if (callbackUrl === null || callbackUrl === "") return [];
  return [callbackOrigin(callbackUrl)];
}

function assertOriginsAreAllowed(origins: string[], context: string) {
  const allowed = allowedOrigins();
  for (const origin of origins) {
    expect(allowed.has(origin), `${context} origin ${origin}`).toBe(true);
  }
}

function assertLocationStaysInsideApp(location: string | undefined) {
  expect(location).toEqual(expect.any(String));
  const resolved = new URL(location ?? "", WEBAPP_URL);
  assertOriginsAreAllowed([resolved.origin], `Location ${location}`);
  const email = resolved.searchParams.get("email");
  const username = resolved.searchParams.get("username");
  if (email === VICTIM_EMAIL || username === VICTIM_USERNAME) {
    expect(allowedOrigins().has(resolved.origin)).toBe(true);
  }
}

async function runSubscription(callbackUrl: string) {
  const { default: subscription } = await import("../subscription");
  const req = {
    method: "GET",
    query: {
      intentUsername: VICTIM_USERNAME,
      callbackUrl,
    },
    url: `/api/integrations/stripepayment/subscription?intentUsername=${VICTIM_USERNAME}&callbackUrl=${encodeURIComponent(callbackUrl)}`,
  } as unknown as NextApiRequest;
  const res = createResponse();
  await subscription(req, res as unknown as NextApiResponse);
  return res;
}

async function runPaymentCallback(
  query: Record<string, string | string[]>,
  paymentStatus: "paid" | "unpaid"
) {
  stripeMock.checkout.sessions.retrieve.mockResolvedValue({
    id: CHECKOUT_SESSION_ID,
    customer: CUSTOMER_ID,
    payment_status: paymentStatus,
  });
  const { default: paymentCallback } = await import("../paymentCallback");
  const req = {
    method: "GET",
    query,
    url: "/api/integrations/stripepayment/paymentCallback",
  } as unknown as NextApiRequest;
  const res = createResponse();
  await paymentCallback(req, res as unknown as NextApiResponse);
  return res;
}

describe("premium checkout callback redirect", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getStripeCustomerIdFromUserId).mockResolvedValue(CUSTOMER_ID);
    vi.mocked(usernameCheck).mockResolvedValue({
      available: true,
      premium: true,
      suggestedUsername: "",
    });
    mockPrisma.user.findFirst.mockResolvedValue({
      id: VICTIM_USER_ID,
      email: VICTIM_EMAIL,
      locale: "en",
      metadata: { stripeCustomerId: CUSTOMER_ID },
    });
    mockPrisma.user.update.mockResolvedValue({ id: VICTIM_USER_ID });
    stripeMock.customers.retrieve.mockResolvedValue({
      id: CUSTOMER_ID,
      email: VICTIM_EMAIL,
      deleted: false,
      metadata: { username: VICTIM_USERNAME },
    });
    stripeMock.customers.update.mockResolvedValue({ id: CUSTOMER_ID });
    stripeMock.checkout.sessions.create.mockImplementation(
      async (params: { success_url: string; cancel_url: string }) => {
        return {
          id: CHECKOUT_SESSION_ID,
          url: `https://checkout.stripe.com/c/pay/${CHECKOUT_SESSION_ID}`,
          success_url: params.success_url,
          cancel_url: params.cancel_url,
          ...params,
        };
      }
    );
  });

  async function returnUrlsFor(callbackUrl: string) {
    await runSubscription(callbackUrl);
    expect(stripeMock.checkout.sessions.create).toHaveBeenCalled();
    const params = stripeMock.checkout.sessions.create.mock.calls[0][0] as {
      success_url: string;
      cancel_url: string;
      customer: string;
      metadata: { userId: string; intentUsername: string };
    };
    expect(params.customer).toBe(CUSTOMER_ID);
    expect(params.metadata.userId).toBe(String(VICTIM_USER_ID));
    expect(params.metadata.intentUsername).toBe(VICTIM_USERNAME);
    const roundTripped = formRoundTrip({
      success_url: params.success_url,
      cancel_url: params.cancel_url,
    });
    const successUrl = String(roundTripped.success_url);
    const cancelUrl = String(roundTripped.cancel_url);
    expect(successUrl).toBe(params.success_url);
    expect(cancelUrl).toBe(params.cancel_url);
    return { successUrl, cancelUrl };
  }

  it.each([
    ["https", "https://attacker.example/collect"],
    ["http", "http://attacker.example/collect"],
    ["prefix userinfo", `${WEBAPP_URL}@attacker.example/collect`],
    ["dotted host", "http://app.cal.local.attacker.example/collect"],
    ["sibling subdomain", "http://evil.app.cal.local:3000/collect"],
  ])("does not place an off-origin %s callback into the Stripe return URL", async (_label, callbackUrl) => {
    const { successUrl, cancelUrl } = await returnUrlsFor(callbackUrl);
    assertOriginsAreAllowed(embeddedCallbackOrigins(successUrl), "success_url");
    assertOriginsAreAllowed(embeddedCallbackOrigins(cancelUrl), "cancel_url");
  });

  it.each([
    ["https cancel", "https://attacker.example/collect", "unpaid"],
    ["http cancel", "http://attacker.example/collect", "unpaid"],
    ["prefix userinfo cancel", `${WEBAPP_URL}@attacker.example/collect`, "unpaid"],
    ["dotted host cancel", "http://app.cal.local.attacker.example/collect", "unpaid"],
    ["https paid", "https://attacker.example/collect", "paid"],
    ["prefix userinfo paid", `${WEBAPP_URL}@attacker.example/collect`, "paid"],
  ] as const)("does not redirect the browser to an off-origin callback with the account email (%s)", async (_label, callbackUrl, paymentStatus) => {
    const { successUrl, cancelUrl } = await returnUrlsFor(callbackUrl);
    const returnUrl = paymentStatus === "paid" ? successUrl : cancelUrl;
    const query = queryFromBrowserUrl(stripeReturnUrlAfterSubstitution(returnUrl));
    expect(query.checkoutSessionId).toBe(CHECKOUT_SESSION_ID);
    const res = await runPaymentCallback(query, paymentStatus);
    assertLocationStaysInsideApp(res.getHeader("location"));
    const landed = new URL(String(res.getHeader("location")), WEBAPP_URL);
    if (landed.searchParams.get("email") || landed.searchParams.get("username")) {
      expect(landed.searchParams.get("email")).toBe(VICTIM_EMAIL);
      expect(landed.searchParams.get("username")).toBe(VICTIM_USERNAME);
      expect(allowedOrigins().has(landed.origin)).toBe(true);
    }
  });

  it.each([
    ["https cancel", "https://attacker.example/collect", "unpaid"],
    ["http cancel", "http://attacker.example/collect", "unpaid"],
    ["prefix userinfo cancel", `${WEBAPP_URL}@attacker.example/collect`, "unpaid"],
    ["https paid", "https://attacker.example/collect", "paid"],
  ] as const)("does not honor a direct off-origin callbackUrl on the payment callback (%s)", async (_label, callbackUrl, paymentStatus) => {
    const res = await runPaymentCallback(
      { callbackUrl, checkoutSessionId: CHECKOUT_SESSION_ID },
      paymentStatus
    );
    const location = res.getHeader("location");
    if (location) {
      assertLocationStaysInsideApp(location);
    } else {
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
    }
  });

  it("keeps a same-origin absolute callback on the app origin", async () => {
    const callbackUrl = `${WEBAPP_URL}/settings/profile`;
    const { successUrl } = await returnUrlsFor(callbackUrl);
    assertOriginsAreAllowed(embeddedCallbackOrigins(successUrl), "success_url");
    const query = queryFromBrowserUrl(stripeReturnUrlAfterSubstitution(successUrl));
    const res = await runPaymentCallback(query, "unpaid");
    const landed = new URL(String(res.getHeader("location")), WEBAPP_URL);
    expect(landed.origin).toBe(new URL(WEBAPP_URL).origin);
    expect(landed.pathname).toBe("/settings/profile");
  });

  it("keeps a relative callback on the app origin", async () => {
    const callbackUrl = "/settings/profile";
    const { cancelUrl } = await returnUrlsFor(callbackUrl);
    assertOriginsAreAllowed(embeddedCallbackOrigins(cancelUrl), "cancel_url");
    const query = queryFromBrowserUrl(stripeReturnUrlAfterSubstitution(cancelUrl));
    const res = await runPaymentCallback(query, "unpaid");
    const landed = new URL(String(res.getHeader("location")), WEBAPP_URL);
    expect(landed.origin).toBe(new URL(WEBAPP_URL).origin);
    expect(landed.pathname).toBe("/settings/profile");
  });
});

describe("integrations route dispatches the premium checkout handlers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getStripeCustomerIdFromUserId).mockResolvedValue(CUSTOMER_ID);
    vi.mocked(usernameCheck).mockResolvedValue({
      available: true,
      premium: true,
      suggestedUsername: "",
    });
    mockPrisma.user.findFirst.mockResolvedValue({
      id: VICTIM_USER_ID,
      email: VICTIM_EMAIL,
      locale: "en",
      metadata: {},
    });
    mockPrisma.user.update.mockResolvedValue({ id: VICTIM_USER_ID });
    stripeMock.customers.retrieve.mockResolvedValue({
      id: CUSTOMER_ID,
      email: VICTIM_EMAIL,
      deleted: false,
      metadata: { username: VICTIM_USERNAME },
    });
    stripeMock.customers.update.mockResolvedValue({ id: CUSTOMER_ID });
    stripeMock.checkout.sessions.create.mockResolvedValue({
      id: CHECKOUT_SESSION_ID,
      url: `https://checkout.stripe.com/c/pay/${CHECKOUT_SESSION_ID}`,
    });
    stripeMock.checkout.sessions.retrieve.mockResolvedValue({
      id: CHECKOUT_SESSION_ID,
      customer: CUSTOMER_ID,
      payment_status: "unpaid",
    });
  });

  it("does not copy an off-origin callbackUrl into checkout when dispatched by the integrations route", async () => {
    const { default: integrationsRoute } = await import(
      "../../../../../apps/web/pages/api/integrations/[...args]"
    );
    const callbackUrl = "https://attacker.example/collect";
    const subscriptionRes = createResponse();
    await integrationsRoute(
      {
        method: "GET",
        query: {
          args: ["stripepayment", "subscription"],
          intentUsername: VICTIM_USERNAME,
          callbackUrl,
        },
        url: "/api/integrations/stripepayment/subscription",
      } as unknown as NextApiRequest,
      subscriptionRes as unknown as NextApiResponse
    );

    const params = stripeMock.checkout.sessions.create.mock.calls[0]?.[0] as
      | { success_url?: string; cancel_url?: string }
      | undefined;
    if (params?.success_url) {
      const roundTripped = formRoundTrip({
        success_url: params.success_url,
        cancel_url: params.cancel_url ?? params.success_url,
      });
      assertOriginsAreAllowed(embeddedCallbackOrigins(String(roundTripped.success_url)), "route success_url");
      assertOriginsAreAllowed(embeddedCallbackOrigins(String(roundTripped.cancel_url)), "route cancel_url");
    } else {
      expect(subscriptionRes.getHeader("location") ?? "").not.toContain("attacker.example");
    }
  });

  it("does not follow an off-origin callbackUrl on the payment callback route without a session", async () => {
    vi.mocked(getServerSession).mockResolvedValue(null);
    const { default: integrationsRoute } = await import(
      "../../../../../apps/web/pages/api/integrations/[...args]"
    );
    const callbackUrl = "https://attacker.example/collect";
    const callbackRes = createResponse();
    await integrationsRoute(
      {
        method: "GET",
        query: {
          args: ["stripepayment", "paymentCallback"],
          callbackUrl,
          checkoutSessionId: CHECKOUT_SESSION_ID,
        },
        url: `/api/integrations/stripepayment/paymentCallback?callbackUrl=${encodeURIComponent(callbackUrl)}&checkoutSessionId=${CHECKOUT_SESSION_ID}`,
      } as unknown as NextApiRequest,
      callbackRes as unknown as NextApiResponse
    );
    const location = callbackRes.getHeader("location");
    if (location) {
      assertLocationStaysInsideApp(location);
    } else {
      expect(callbackRes.statusCode).toBeGreaterThanOrEqual(400);
    }
  });
});

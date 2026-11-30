import type { ServerResponse } from "node:http";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import process from "node:process";
import { WEBAPP_URL } from "@calcom/lib/constants";
import prisma from "@calcom/prisma";
import type { NextApiRequest, NextApiResponse } from "next";
import { redirect as nextRedirect } from "next/dist/server/api-utils";
import { parseRelativeUrl } from "next/dist/shared/lib/router/utils/parse-relative-url";
import type { Session } from "next-auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeOAuthState } from "../../_utils/oauth/encodeOAuthState";
import larkAdd from "../../larkcalendar/api/add";
import larkCallback from "../../larkcalendar/api/callback";
import feishuAdd from "./add";
import feishuCallback from "./callback";

vi.mock("@calcom/prisma", () => {
  const db = {
    app: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    credential: {
      findFirst: vi.fn(),
      create: vi.fn(),
      update: vi.fn(),
    },
    selectedCalendar: {
      create: vi.fn(),
    },
  };
  return { default: db, prisma: db };
});

const USER_ID = 42;
const APP_ORIGIN = new URL(WEBAPP_URL).origin;
const PLACEHOLDER_NEXT_AUTH_SECRET = "placeholder-nextauth-secret";

type DbMock = {
  app: { findUnique: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn> };
  credential: {
    findFirst: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    update: ReturnType<typeof vi.fn>;
  };
  selectedCalendar: { create: ReturnType<typeof vi.fn> };
};

const db = prisma as unknown as DbMock;

type Upstream = "success" | "throw" | "malformed-calendar";

let upstream: Upstream = "success";

type Handler = (req: NextApiRequest, res: NextApiResponse) => Promise<void> | void;

type CalendarApi = {
  name: string;
  slug: string;
  callbackPath: string;
  authorizeHost: string;
  add: Handler;
  callback: Handler;
};

const calendars: CalendarApi[] = [
  {
    name: "Feishu",
    slug: "feishu-calendar",
    callbackPath: "/api/integrations/feishucalendar/callback",
    authorizeHost: "open.feishu.cn",
    add: feishuAdd as Handler,
    callback: feishuCallback as Handler,
  },
  {
    name: "Lark",
    slug: "lark-calendar",
    callbackPath: "/api/integrations/larkcalendar/callback",
    authorizeHost: "open.larksuite.com",
    add: larkAdd as Handler,
    callback: larkCallback as Handler,
  },
];

type HttpResult = {
  status: number;
  location: string | null;
  body: string;
};

function placeholderAppKeys() {
  return {
    app_id: "placeholder-app-id",
    app_secret: "placeholder-app-secret",
    open_verification_token: "placeholder-verification-token",
    app_access_token: "placeholder-app-access-token",
    app_ticket: "placeholder-app-ticket",
    expire_date: Math.floor(Date.now() / 1000) + 3600,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function requestUrl(input: RequestInfo | URL) {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function installUpstreamFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = requestUrl(input);
    if (url.includes("/authen/v1/access_token")) {
      if (upstream === "throw") {
        throw new Error("upstream unavailable");
      }
      return jsonResponse({
        code: 0,
        data: {
          expires_in: 3600,
          access_token: "placeholder-user-access-token",
          refresh_token: "placeholder-user-refresh-token",
          refresh_expires_in: 7200,
        },
      });
    }
    if (url.includes("/calendars/primary")) {
      if (upstream === "malformed-calendar") {
        return jsonResponse({});
      }
      return new Response(null, { status: 204 });
    }
    return new Response(null, { status: 204 });
  }) as typeof fetch;
}

function attachNextResponse(res: ServerResponse): NextApiResponse {
  const apiRes = res as NextApiResponse;
  apiRes.status = (statusCode: number) => {
    res.statusCode = statusCode;
    return apiRes;
  };
  apiRes.json = (body: unknown) => {
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(JSON.stringify(body));
    return apiRes;
  };
  // Next 16.2.3 writes the redirect target into the Location header unchanged.
  apiRes.redirect = (statusOrUrl: string | number, url?: string) => nextRedirect(apiRes, statusOrUrl, url);
  return apiRes;
}

function locationHeader(rawHeaders: string[]) {
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() === "location") {
      return rawHeaders[index + 1] ?? null;
    }
  }
  return null;
}

function invoke(
  handler: Handler,
  init: { query: NextApiRequest["query"]; userId?: number; url?: string }
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const apiReq = req as NextApiRequest;
      apiReq.query = init.query;
      apiReq.url = init.url ?? req.url;
      apiReq.session = init.userId === undefined ? null : ({ user: { id: init.userId } } as Session);
      const apiRes = attachNextResponse(res);
      void Promise.resolve(handler(apiReq, apiRes))
        .catch((error: unknown) => {
          if (!res.writableEnded) {
            res.statusCode = 500;
            res.end(error instanceof Error ? error.message : "handler error");
          }
        })
        .finally(() => {
          if (!res.writableEnded) res.end();
        });
    });

    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      const client = httpRequest(
        { hostname: "127.0.0.1", port: address.port, path: "/", method: "GET" },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => chunks.push(chunk));
          response.on("end", () => {
            server.close();
            resolve({
              status: response.statusCode ?? 0,
              location: locationHeader(response.rawHeaders),
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
        }
      );
      client.on("error", (error) => {
        server.close();
        reject(error);
      });
      client.end();
    });
  });
}

function navigatedTo(location: string, callbackPath: string) {
  // Clients trim HTTP whitespace from the Location field value, then resolve it
  // against the callback URL. Node's WHATWG URL parser does both of those steps.
  return new URL(location.trim(), `${APP_ORIGIN}${callbackPath}`);
}

function expectInstalledApps(result: HttpResult, callbackPath: string) {
  expect(result.location).toEqual(expect.any(String));
  const destination = navigatedTo(result.location ?? "", callbackPath);
  expect(destination.origin).toBe(APP_ORIGIN);
  expect(
    destination.pathname === "/apps/installed" || destination.pathname.startsWith("/apps/installed/")
  ).toBe(true);
}

function signedState(returnTo: string) {
  const state = encodeOAuthState({
    query: {
      state: JSON.stringify({
        returnTo,
        onErrorReturnTo: `${WEBAPP_URL}/apps`,
        fromApp: true,
      }),
    },
    session: { user: { id: USER_ID } },
  } as NextApiRequest);
  if (!state) {
    throw new Error("encodeOAuthState did not sign the return address");
  }
  return state;
}

async function callbackWithState(calendar: CalendarApi, state: string, mode: Upstream) {
  upstream = mode;
  const relative = `${calendar.callbackPath}?${new URLSearchParams({
    code: "placeholder-auth-code",
    state,
  }).toString()}`;
  // Same parser Next 16.2.3 uses for a pages API request URL.
  const parsed = parseRelativeUrl(relative);
  return invoke(calendar.callback, {
    query: parsed.query as NextApiRequest["query"],
    userId: USER_ID,
    url: relative,
  });
}

describe.each(calendars)("$name calendar return address", (calendar) => {
  beforeEach(() => {
    process.env.NEXTAUTH_SECRET = PLACEHOLDER_NEXT_AUTH_SECRET;
    upstream = "success";
    installUpstreamFetch();
    db.app.findUnique.mockImplementation(async (args: { where: { slug: string } }) => ({
      slug: args.where.slug,
      keys: placeholderAppKeys(),
    }));
    db.app.update.mockResolvedValue({});
    db.credential.findFirst.mockResolvedValue(null);
    db.credential.create.mockResolvedValue({ id: 1 });
    db.credential.update.mockResolvedValue({ id: 1 });
    db.selectedCalendar.create.mockResolvedValue({ id: 1 });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    "//evil.example/phish",
    " https://evil.example/phish",
    "\\\\evil.example/phish",
    "/\\evil.example/phish",
  ])("keeps the browser on the installed-apps page when returnTo is %j", async (returnTo) => {
    upstream = "success";
    const addResult = await invoke(calendar.add, {
      query: {
        state: JSON.stringify({
          returnTo,
          onErrorReturnTo: `${WEBAPP_URL}/apps`,
          fromApp: true,
        }),
      },
      userId: USER_ID,
    });

    expect(addResult.location).toBeNull();
    const authorize = JSON.parse(addResult.body) as { url: string };
    const echoedState = new URL(authorize.url).searchParams.get("state");
    expect(echoedState).toEqual(expect.any(String));
    expect(new URL(authorize.url).host).toBe(calendar.authorizeHost);

    const callbackResult = await callbackWithState(calendar, echoedState ?? "", "success");
    expectInstalledApps(callbackResult, calendar.callbackPath);
  });

  it("keeps the browser on the installed-apps page when the signed returnTo is replaced before the callback", async () => {
    const signed = JSON.parse(signedState(`${WEBAPP_URL}/apps/installed/calendar`)) as {
      returnTo?: string;
    };
    signed.returnTo = "//evil.example/phish";
    const callbackResult = await callbackWithState(calendar, JSON.stringify(signed), "success");
    expectInstalledApps(callbackResult, calendar.callbackPath);
  });

  it("keeps the browser on the installed-apps page when connecting fails after the state is accepted", async () => {
    const callbackResult = await callbackWithState(calendar, signedState("//evil.example/phish"), "throw");
    expectInstalledApps(callbackResult, calendar.callbackPath);
  });

  it("keeps the browser on the installed-apps page when a later calendar response throws", async () => {
    const callbackResult = await callbackWithState(
      calendar,
      signedState("//evil.example/phish"),
      "malformed-calendar"
    );
    expect(db.credential.create).toHaveBeenCalled();
    expectInstalledApps(callbackResult, calendar.callbackPath);
  });

  it("rewrites an absolute off-origin returnTo onto the app origin", async () => {
    const callbackResult = await callbackWithState(
      calendar,
      signedState("http://evil.example/phish"),
      "success"
    );
    expect(callbackResult.location).toEqual(expect.any(String));
    const destination = navigatedTo(callbackResult.location ?? "", calendar.callbackPath);
    expect(destination.origin).toBe(APP_ORIGIN);
    expect(destination.hostname).not.toBe("evil.example");
  });

  it("follows a same-origin returnTo", async () => {
    const returnTo = `${WEBAPP_URL}/apps/installed/calendar?hl=${calendar.slug}`;
    const callbackResult = await callbackWithState(calendar, signedState(returnTo), "success");
    expect(callbackResult.location).toEqual(expect.any(String));
    expect(navigatedTo(callbackResult.location ?? "", calendar.callbackPath).href).toBe(
      new URL(returnTo).href
    );
  });
});

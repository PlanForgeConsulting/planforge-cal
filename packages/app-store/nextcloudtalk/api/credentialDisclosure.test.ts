import prismaMock from "@calcom/testing/lib/__mocks__/prismaMock";
import type { CalendarEvent, Person } from "@calcom/types/Calendar";
import type { CredentialPayload } from "@calcom/types/Credential";
import type { NextApiRequest, NextApiResponse } from "next";
import type { Session } from "next-auth";
import { createMocks } from "node-mocks-http";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "vitest-fetch-mock";

import type { TFunction } from "i18next";
import integrationHandler from "../../../../apps/web/pages/api/integrations/[...args]";
import VideoApiAdapter from "../lib/VideoApiAdapter";

/**
 * The Nextcloud Talk client secret is an installation credential configured by an admin.
 * These tests call the install and token endpoints the product exposes and require that
 * secret (and the refresh token) never travel in a URL a browser or an access log receives.
 * Percent-decoding and reversible encodings are checked so moving the same value into
 * another encoding of the query string still fails.
 */

const CLIENT_SECRET = "PLACEHOLDER_NEXTCLOUD_CLIENT_SECRET";
const CLIENT_ID = "PLACEHOLDER_NEXTCLOUD_CLIENT_ID";
const REFRESH_TOKEN = "PLACEHOLDER_NEXTCLOUD_REFRESH_TOKEN";
const HOST = "https://nextcloud.example.test";
const TOKEN_PATH = "/index.php/apps/oauth2/api/v1/token";

const getServerSession = vi.hoisted(() => vi.fn());

vi.mock("@calcom/features/auth/lib/getServerSession", () => ({
  getServerSession,
}));

// The generated registry starts a dynamic import of every app. The route only
// needs the Nextcloud Talk handlers, which are the same module that registry maps.
vi.mock("@calcom/app-store/apps.server.generated", () => ({
  apiHandlers: {
    nextcloudtalk: import("@calcom/app-store/nextcloudtalk/api"),
  },
}));

const memberSession = {
  expires: "2099-01-01T00:00:00.000Z",
  user: {
    id: 42,
    role: "USER",
    email: "member@example.test",
  },
} as Session;

function reversibleEncodings(secret: string): string[] {
  return [
    secret,
    Buffer.from(secret, "utf8").toString("base64"),
    Buffer.from(secret, "utf8").toString("base64url"),
  ];
}

function materialDiscloses(material: string, secret: string): boolean {
  const needles = reversibleEncodings(secret).filter((needle) => needle.length > 0);
  const pending = [material];
  const seen = new Set<string>();

  while (pending.length > 0) {
    const current = pending.pop();
    if (current === undefined || seen.has(current)) continue;
    seen.add(current);
    if (needles.some((needle) => current.includes(needle))) return true;

    try {
      const decoded = decodeURIComponent(current.replaceAll("+", "%20"));
      if (!seen.has(decoded)) pending.push(decoded);
    } catch {
      // The fragment is not percent-encoded.
    }
  }

  return false;
}

function responseDiscloses(parts: unknown[], secret: string): boolean {
  return materialDiscloses(JSON.stringify(parts), secret);
}

function requestUrl(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function requestBody(init: RequestInit | undefined): string {
  const body = init?.body;
  if (typeof body === "string") return body;
  if (body instanceof URLSearchParams) return body.toString();
  return "";
}

function installKeys() {
  prismaMock.app.findUnique.mockResolvedValue({
    slug: "nextcloudtalk",
    keys: {
      nextcloudTalkHost: HOST,
      nextcloudTalkClientId: CLIENT_ID,
      nextcloudTalkClientSecret: CLIENT_SECRET,
    },
  } as never);
}

async function invokeIntegration(query: NextApiRequest["query"], session: Session | null) {
  getServerSession.mockResolvedValue(session);
  const { req, res } = createMocks<NextApiRequest, NextApiResponse>({
    method: "GET",
    query,
  });
  await integrationHandler(req, res);
  let body: unknown = res._getData();
  try {
    body = res._getJSONData();
  } catch {
    // Non-JSON bodies are still part of what the client receives.
  }
  return { status: res.statusCode, body, headers: res._getHeaders() };
}

describe("Nextcloud Talk client secret disclosure", () => {
  beforeEach(() => {
    fetchMock.resetMocks();
    getServerSession.mockReset();
    installKeys();
  });

  it("does not return the app client secret to a signed-in non-admin starting installation", async () => {
    const response = await invokeIntegration(
      {
        args: ["nextcloudtalk", "add"],
        state: JSON.stringify({ fromApp: true, returnTo: `${HOST}/return` }),
      },
      memberSession
    );

    expect(response.status).toBeLessThan(400);
    const serialized = JSON.stringify(response.body);
    expect(serialized).toContain(HOST);
    expect(responseDiscloses([response.status, response.body, response.headers], CLIENT_SECRET)).toBe(false);
  });

  it("does not put the app client secret on the authorization-code token request URL", async () => {
    const seen: { url: string; body: string }[] = [];
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: requestUrl(input), body: requestBody(init) });
      return new Response(
        JSON.stringify({
          access_token: "PLACEHOLDER_ACCESS_TOKEN",
          token_type: "Bearer",
          expires_in: 3600,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const response = await invokeIntegration(
      {
        args: ["nextcloudtalk", "callback"],
        code: "PLACEHOLDER_AUTHORIZATION_CODE",
      },
      memberSession
    );

    const tokenRequests = seen.filter((request) => request.url.includes(TOKEN_PATH));
    expect(tokenRequests.length).toBeGreaterThan(0);
    for (const request of tokenRequests) {
      expect(materialDiscloses(request.url, CLIENT_SECRET)).toBe(false);
    }
    expect(response.status).toBeLessThan(500);
  });

  it("does not put the app client secret or refresh token on the refresh request URL", async () => {
    const seen: { url: string; body: string }[] = [];
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = requestUrl(input);
      seen.push({ url, body: requestBody(init) });
      if (url.includes(TOKEN_PATH)) {
        return new Response(
          JSON.stringify({
            access_token: "PLACEHOLDER_ACCESS_TOKEN",
            refresh_token: "PLACEHOLDER_ROTATED_REFRESH_TOKEN",
            token_type: "Bearer",
            expires_in: 3600,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          ocs: {
            meta: { status: "ok", statuscode: 200, message: "OK" },
            data: { token: "PLACEHOLDER_ROOM_TOKEN" },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const translate = ((key: string) => key) as TFunction;
    const person: Person = {
      name: "Ada",
      email: "ada@example.test",
      timeZone: "UTC",
      language: { translate, locale: "en" },
    };
    const event: CalendarEvent = {
      type: "Meeting",
      title: "Sync",
      startTime: "2026-01-01T00:00:00.000Z",
      endTime: "2026-01-01T00:30:00.000Z",
      organizer: person,
      attendees: [person],
    };
    const credential = {
      id: 7,
      appId: "nextcloudtalk",
      type: "nextcloudtalk_video",
      userId: 42,
      user: { email: "member@example.test" },
      teamId: null,
      key: {
        access_token: "PLACEHOLDER_ACCESS_TOKEN",
        refresh_token: REFRESH_TOKEN,
        expiry_date: 1,
        token_type: "Bearer",
      },
      invalid: false,
      encryptedKey: null,
      delegationCredentialId: null,
    } as CredentialPayload;

    const adapter = VideoApiAdapter(credential);
    await adapter.createMeeting(event);

    const tokenRequests = seen.filter(
      (request) => request.url.startsWith(HOST) && request.url.includes(TOKEN_PATH)
    );
    expect(tokenRequests.length).toBeGreaterThan(0);
    for (const request of seen.filter((request) => request.url.startsWith(HOST))) {
      expect(materialDiscloses(request.url, CLIENT_SECRET)).toBe(false);
      expect(materialDiscloses(request.url, REFRESH_TOKEN)).toBe(false);
    }
  });
});

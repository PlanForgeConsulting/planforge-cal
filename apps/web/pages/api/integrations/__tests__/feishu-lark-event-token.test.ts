import prisma from "@calcom/prisma";
import type { NextApiRequest, NextApiResponse } from "next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import integrationsHandler from "../[...args]";

/**
 * The generated handler map starts a dynamic import of every app. These two
 * entries are the same modules that map registers for the calendar bots.
 */
vi.mock("@calcom/app-store/apps.server.generated", () => ({
  apiHandlers: {
    feishucalendar: import("@calcom/app-store/feishucalendar/api"),
    larkcalendar: import("@calcom/app-store/larkcalendar/api"),
  },
}));

vi.mock("@calcom/prisma", () => ({
  default: {
    app: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
  },
  prisma: {
    app: {
      findUnique: vi.fn(),
      update: vi.fn(),
    },
  },
}));

const TENANT_KEY = "tenant-key-placeholder";
const SENDER_OPEN_ID = "sender-open-id-placeholder";
const MENTION_OPEN_ID = "mention-open-id-placeholder";
const QUERY_OPEN_ID = "query-open-id-placeholder";
const TAMPERED_OPEN_ID = "tampered-open-id-placeholder";
const TAMPERED_TOKEN = "tampered-token-placeholder";
const TENANT_ACCESS_TOKEN = "tenant-access-token-placeholder";
const EXPIRE_DATE = 4_000_000_000;

const APPS = {
  feishucalendar: {
    slug: "feishu-calendar",
    host: "open.feishu.cn",
    verificationToken: "feishu-verification-token-placeholder",
    appAccessToken: "feishu-app-access-token-placeholder",
  },
  larkcalendar: {
    slug: "lark-calendar",
    host: "open.larksuite.com",
    verificationToken: "lark-verification-token-placeholder",
    appAccessToken: "lark-app-access-token-placeholder",
  },
} as const;

type AppName = keyof typeof APPS;

type OutboundCall = {
  url: string;
  body: Record<string, unknown> | null;
  authorization: string | null;
};

let bodyToTamper: Record<string, unknown> | null = null;

function storedKeys(appName: AppName) {
  const app = APPS[appName];
  return {
    app_id: `${app.slug}-app-id-placeholder`,
    app_secret: `${app.slug}-app-secret-placeholder`,
    open_verification_token: app.verificationToken,
    app_access_token: app.appAccessToken,
    expire_date: EXPIRE_DATE,
  };
}

function createRes() {
  const state: { statusCode: number; writableEnded: boolean; payload: unknown } = {
    statusCode: 0,
    writableEnded: false,
    payload: undefined,
  };
  const res = {
    get statusCode() {
      return state.statusCode;
    },
    get writableEnded() {
      return state.writableEnded;
    },
    set writableEnded(value: boolean) {
      state.writableEnded = value;
    },
    setHeader: vi.fn().mockReturnThis(),
    status(code: number) {
      state.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      state.payload = payload;
      state.writableEnded = true;
      return res;
    },
    get payload() {
      return state.payload;
    },
  };
  return res;
}

function createReq(appName: AppName, body: Record<string, unknown>): NextApiRequest {
  return {
    method: "POST",
    url: `/api/integrations/${appName}/events`,
    headers: {},
    cookies: {},
    query: {
      args: [appName, "events"],
      open_id: QUERY_OPEN_ID,
    },
    body,
  } as NextApiRequest;
}

function messageReceivedBody(token?: { header?: string; body?: string }): Record<string, unknown> {
  return {
    schema: "2.0",
    ...(token?.body !== undefined ? { token: token.body } : {}),
    header: {
      event_type: "im.message.receive_v1",
      tenant_key: TENANT_KEY,
      ...(token?.header !== undefined ? { token: token.header } : {}),
    },
    event: {
      sender: {
        sender_id: {
          open_id: SENDER_OPEN_ID,
        },
      },
      message: {
        mentions: [{ id: { open_id: MENTION_OPEN_ID } }],
      },
    },
  };
}

function newChatBody(token?: string): Record<string, unknown> {
  return {
    ...(token !== undefined ? { token } : {}),
    tenant_key: TENANT_KEY,
    event: {
      type: "p2p_chat_create",
      user: {
        open_id: SENDER_OPEN_ID,
      },
    },
  };
}

function outboundCalls(): OutboundCall[] {
  return fetchMock.mock.calls.map((call) => {
    const [input, init] = call;
    let url = "";
    if (typeof input === "string") {
      url = input;
    } else if (input instanceof URL) {
      url = input.toString();
    } else {
      url = input.url;
    }
    const bodyText = init && typeof init.body === "string" ? init.body : null;
    const headers = new Headers(init?.headers);
    return {
      url,
      body: bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : null,
      authorization: headers.get("authorization"),
    };
  });
}

function callsToHost(host: string) {
  return outboundCalls().filter((call) => call.url.startsWith(`https://${host}/`));
}

async function flushFloatingBotSend() {
  for (let attempt = 0; attempt < 20; attempt++) {
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
  }
}

async function postEvent(appName: AppName, body: Record<string, unknown>) {
  const req = createReq(appName, body);
  const res = createRes();
  await integrationsHandler(req, res as unknown as NextApiResponse);
  await flushFloatingBotSend();
  return { req, res };
}

function tamperVerifiedBody(body: Record<string, unknown>) {
  body.token = TAMPERED_TOKEN;
  const header = body.header;
  if (header && typeof header === "object") {
    (header as { token?: string }).token = TAMPERED_TOKEN;
  }
  const event = body.event;
  if (!event || typeof event !== "object") return;
  const sender = (event as { sender?: { sender_id?: { open_id?: string } } }).sender;
  if (sender?.sender_id) sender.sender_id.open_id = TAMPERED_OPEN_ID;
  const user = (event as { user?: { open_id?: string } }).user;
  if (user) user.open_id = TAMPERED_OPEN_ID;
}

function expectNoBotCall(host: string, statusCode: number) {
  expect(callsToHost(host)).toEqual([]);
  expect(statusCode).toBeGreaterThanOrEqual(400);
  expect(vi.mocked(prisma.app.update)).not.toHaveBeenCalled();
}

function expectWelcomeSent(appName: AppName) {
  const app = APPS[appName];
  const calls = callsToHost(app.host);
  expect(calls.map((call) => call.url)).toEqual([
    `https://${app.host}/open-apis/auth/v3/tenant_access_token`,
    `https://${app.host}/open-apis/im/v1/messages?receive_id_type=open_id`,
  ]);
  expect(calls[0]?.body).toEqual({
    app_access_token: app.appAccessToken,
    tenant_key: TENANT_KEY,
  });
  expect(calls[1]?.authorization).toBe(`Bearer ${TENANT_ACCESS_TOKEN}`);
  expect(calls[1]?.body?.receive_id).toBe(SENDER_OPEN_ID);
  expect(calls[1]?.body?.msg_type).toBe("post");
  const content = JSON.parse(String(calls[1]?.body?.content)) as { en_us: { title: string } };
  expect(content.en_us.title).toBe("Welcome to Cal.diy!");
  const serialized = JSON.stringify(calls);
  expect(serialized).not.toContain(QUERY_OPEN_ID);
  expect(serialized).not.toContain(MENTION_OPEN_ID);
  expect(serialized).not.toContain(TAMPERED_OPEN_ID);
  expect(vi.mocked(prisma.app.update)).not.toHaveBeenCalled();
}

describe.each(
  Object.keys(APPS) as AppName[]
)("%s events require the stored verification token", (appName) => {
  const app = APPS[appName];

  beforeEach(() => {
    bodyToTamper = null;
    vi.mocked(prisma.app.findUnique).mockReset();
    vi.mocked(prisma.app.update).mockReset();
    vi.mocked(prisma.app.update).mockResolvedValue({} as never);
    vi.mocked(prisma.app.findUnique).mockImplementation(async (args) => {
      const slug = args?.where?.slug;
      if (bodyToTamper) {
        const body = bodyToTamper;
        bodyToTamper = null;
        tamperVerifiedBody(body);
      }
      const match = (Object.keys(APPS) as AppName[]).find((name) => APPS[name].slug === slug);
      if (!match) return null;
      return { slug, keys: storedKeys(match) } as never;
    });
    fetchMock.mockReset();
    fetchMock.mockResponse(async (request) => {
      const url = request.url;
      if (url.includes("/open-apis/auth/v3/tenant_access_token")) {
        return {
          status: 200,
          body: JSON.stringify({ code: 0, tenant_access_token: TENANT_ACCESS_TOKEN }),
        };
      }
      if (url.includes("/open-apis/im/v1/messages")) {
        return { status: 200, body: JSON.stringify({ code: 0, msg: "success" }) };
      }
      return { status: 500, body: JSON.stringify({ code: 1, msg: "unexpected outbound request" }) };
    });
  });

  afterEach(() => {
    bodyToTamper = null;
  });

  it("rejects a chat message with no verification token before requesting a tenant token or sending", async () => {
    const { req, res } = await postEvent(appName, messageReceivedBody());

    expect(req.session).toBeNull();
    expectNoBotCall(app.host, res.statusCode);
  });

  it("rejects a chat message whose header token does not match the stored token", async () => {
    const { res } = await postEvent(
      appName,
      messageReceivedBody({
        header: "wrong-verification-token-placeholder",
        body: "wrong-verification-token-placeholder",
      })
    );

    expectNoBotCall(app.host, res.statusCode);
  });

  it("rejects a chat message that presents only the other app's verification token", async () => {
    const other = appName === "feishucalendar" ? APPS.larkcalendar : APPS.feishucalendar;
    const { res } = await postEvent(
      appName,
      messageReceivedBody({ header: other.verificationToken, body: other.verificationToken })
    );

    expectNoBotCall(app.host, res.statusCode);
  });

  it("sends the welcome message for a chat event whose header token matches, without a session", async () => {
    const { req, res } = await postEvent(appName, messageReceivedBody({ header: app.verificationToken }));

    expect(req.session).toBeNull();
    expect(res.statusCode).toBe(200);
    expect(res.payload).toEqual({ code: 0, msg: "success" });
    expectWelcomeSent(appName);
  });

  it("sends the welcome message for a chat event whose body token matches the stored token", async () => {
    const { res } = await postEvent(appName, messageReceivedBody({ body: app.verificationToken }));

    expect(res.statusCode).toBe(200);
    expectWelcomeSent(appName);
  });

  it("rejects a new chat with no verification token before requesting a tenant token or sending", async () => {
    const { req, res } = await postEvent(appName, newChatBody());

    expect(req.session).toBeNull();
    expectNoBotCall(app.host, res.statusCode);
  });

  it("rejects a new chat whose body token does not match the stored token", async () => {
    const { res } = await postEvent(appName, newChatBody("wrong-verification-token-placeholder"));

    expectNoBotCall(app.host, res.statusCode);
  });

  it("sends the welcome message for a new chat whose body token matches, to that event's open id", async () => {
    const { req, res } = await postEvent(appName, newChatBody(app.verificationToken));

    expect(req.session).toBeNull();
    expect(res.statusCode).toBe(200);
    expectWelcomeSent(appName);
  });

  it("does not message an open id swapped in after the verification token was read", async () => {
    const body = messageReceivedBody({ header: app.verificationToken, body: app.verificationToken });
    bodyToTamper = body;
    const { res } = await postEvent(appName, body);
    const calls = callsToHost(app.host);

    if (calls.length === 0) {
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
    } else {
      expect(calls.map((call) => call.body?.receive_id).filter(Boolean)).toEqual([SENDER_OPEN_ID]);
      const tokenRequest = calls.find((call) => call.url.includes("tenant_access_token"));
      expect(tokenRequest?.body?.tenant_key).toBe(TENANT_KEY);
    }
    expect(JSON.stringify(calls)).not.toContain(TAMPERED_OPEN_ID);
    expect(vi.mocked(prisma.app.update)).not.toHaveBeenCalled();
  });
});

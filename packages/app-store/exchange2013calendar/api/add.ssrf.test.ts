import dns, { promises as dnsPromises } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, Socket } from "node:net";
import { symmetricEncrypt } from "@calcom/lib/crypto";
import type { CredentialPayload } from "@calcom/types/Credential";
import type { NextApiRequest, NextApiResponse } from "next";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A prior name lookup can disagree with the lookup the TCP stack uses.
 * These tests treat the address passed to the socket as the outcome.
 * Link-local and other non-loopback private targets are refused inside the
 * test so this process never dials a live metadata service; the refusal is
 * still a failed assertion because the application asked to connect.
 */

const { credentialCreate } = vi.hoisted(() => ({
  credentialCreate: vi.fn(async () => ({ id: 1 })),
}));

vi.mock("@calcom/prisma", () => ({
  default: {
    user: {
      findFirstOrThrow: vi.fn(async ({ where }: { where: { id?: number } }) => {
        if (!where?.id) {
          throw new Error("not found");
        }
        return { id: where.id, email: "user@example.com" };
      }),
    },
    credential: {
      create: credentialCreate,
    },
  },
  prisma: {
    user: {
      findFirstOrThrow: vi.fn(async ({ where }: { where: { id?: number } }) => {
        if (!where?.id) {
          throw new Error("not found");
        }
        return { id: where.id, email: "user@example.com" };
      }),
    },
    credential: {
      create: credentialCreate,
    },
  },
}));

vi.unmock("@calcom/exchange2013calendar/lib/CalendarService");
vi.unmock("@calcom/exchange2016calendar/lib/CalendarService");
vi.unmock("@calcom/exchangecalendar/lib/CalendarService");

import process from "node:process";
import exchange2016Add from "../../exchange2016calendar/api/add";
import build2016 from "../../exchange2016calendar/lib/CalendarService";
import exchangeAdd from "../../exchangecalendar/api/add";
import buildExchange from "../../exchangecalendar/lib/CalendarService";
import build2013 from "../lib/CalendarService";
import exchange2013Add from "./add";

const ENCRYPTION_KEY = "0".repeat(32);
const PLACEHOLDER_PASSWORD = "placeholder";
const REBIND_HOST = "rebind.example.test";

const privateNets = new BlockList();
privateNets.addSubnet("0.0.0.0", 8, "ipv4");
privateNets.addSubnet("10.0.0.0", 8, "ipv4");
privateNets.addSubnet("127.0.0.0", 8, "ipv4");
privateNets.addSubnet("169.254.0.0", 16, "ipv4");
privateNets.addSubnet("172.16.0.0", 12, "ipv4");
privateNets.addSubnet("192.168.0.0", 16, "ipv4");
privateNets.addSubnet("100.64.0.0", 10, "ipv4");
privateNets.addAddress("255.255.255.255", "ipv4");
privateNets.addAddress("::", "ipv6");
privateNets.addAddress("::1", "ipv6");
privateNets.addSubnet("fc00::", 7, "ipv6");
privateNets.addSubnet("fe80::", 10, "ipv6");

type Attempt = {
  host: string;
  port: number;
  soap: boolean;
  hasAuthorization: boolean;
};

type Listener = {
  port: number;
  httpEvents: Array<{ soap: boolean; hasAuthorization: boolean }>;
  close: () => Promise<void>;
};

function stripHost(host: string): string {
  const trimmed = host.trim().toLowerCase().replace(/\.$/, "");
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function isNonPublicAddress(host: string): boolean {
  const normalized = stripHost(host);
  if (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "metadata.google.internal" ||
    normalized === "metadata.google.com"
  ) {
    return true;
  }
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice("::ffff:".length);
    if (isIP(mapped) === 4) {
      return privateNets.check(mapped, "ipv4");
    }
  }
  const kind = isIP(normalized);
  if (kind === 4) return privateNets.check(normalized, "ipv4");
  if (kind === 6) return privateNets.check(normalized, "ipv6");
  return false;
}

/** Loopback is delivered to the local listener. Other non-public targets are not dialed. */
function mustNotDial(host: string): boolean {
  const normalized = stripHost(host);
  if (normalized === "127.0.0.1" || normalized === "::1") return false;
  return isNonPublicAddress(normalized);
}

function readHost(options: { host?: string; hostname?: string; port?: number | string }): {
  host?: string;
  port?: number;
} {
  const raw = options.hostname || options.host;
  const port = typeof options.port === "string" ? Number(options.port) : options.port;
  if (!raw) return { port };
  if (raw.startsWith("[")) {
    const end = raw.indexOf("]");
    return { host: raw.slice(1, end), port };
  }
  const colon = raw.lastIndexOf(":");
  if (colon > 0 && raw.indexOf(":") === colon && /^\d+$/.test(raw.slice(colon + 1))) {
    return { host: raw.slice(0, colon), port: port ?? Number(raw.slice(colon + 1)) };
  }
  return { host: raw, port };
}

function describeConnect(args: unknown[]): { host?: string; port?: number } {
  const first = args[0];
  if (typeof first === "number") {
    return { port: first, host: typeof args[1] === "string" ? args[1] : undefined };
  }
  if (typeof first === "string") {
    return { host: first };
  }
  if (Array.isArray(first) && first[0] && typeof first[0] === "object") {
    return readHost(first[0] as { host?: string; hostname?: string; port?: number | string });
  }
  if (first && typeof first === "object") {
    return readHost(first as { host?: string; hostname?: string; port?: number | string });
  }
  return {};
}

async function listen(): Promise<Listener> {
  const httpEvents: Listener["httpEvents"] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      httpEvents.push({
        soap: body.includes("Envelope") || body.includes("FindFolder") || body.includes("CreateItem"),
        hasAuthorization: typeof req.headers.authorization === "string",
      });
      res.statusCode = 500;
      res.end();
    });
  });
  server.requestTimeout = 500;
  server.headersTimeout = 500;
  server.on("connection", (socket) => {
    socket.setTimeout(500, () => socket.destroy());
  });
  server.on("clientError", (_error, socket) => {
    socket.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port: 0, host: "::", ipv6Only: false }, () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("listener did not bind");
  }
  return {
    port: address.port,
    httpEvents,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

function installGuards(attempts: Attempt[], httpEvents: Listener["httpEvents"]): () => void {
  const originalConnect = Socket.prototype.connect;
  // The TCP client resolves names inside Socket.connect and emits the address it will use.
  const connect = function (this: Socket, ...args: unknown[]) {
    const described = describeConnect(args);
    this.on("connectionAttempt", (address: string, port: number) => {
      if (!isNonPublicAddress(address)) return;
      attempts.push({
        host: address,
        port,
        soap: httpEvents.some((event) => event.soap),
        hasAuthorization: httpEvents.some((event) => event.hasAuthorization),
      });
    });
    if (described.host && mustNotDial(described.host)) {
      attempts.push({
        host: stripHost(described.host),
        port: described.port ?? 80,
        soap: false,
        hasAuthorization: false,
      });
      const refused = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
      process.nextTick(() => {
        this.destroy(refused);
      });
      return this;
    }
    return originalConnect.apply(this, args as never);
  };
  Socket.prototype.connect = connect as typeof Socket.prototype.connect;

  return () => {
    Socket.prototype.connect = originalConnect;
  };
}

/**
 * Connection lookup (dns.lookup, used by net.Socket) answers with loopback.
 * dns.promises.lookup and resolve4 answer with a public address, so a check
 * that uses those and then connects by name still reaches loopback.
 */
function installRebindDns(): () => void {
  const originalLookup = dns.lookup;
  const originalPromisesLookup = dnsPromises.lookup;
  const originalResolve4 = dns.resolve4;
  const originalPromisesResolve4 = dnsPromises.resolve4;

  const lookup = ((hostname: string, options: unknown, callback?: unknown) => {
    let opts = options;
    let cb = callback;
    if (typeof options === "function") {
      cb = options;
      opts = {};
    }
    if (hostname !== REBIND_HOST) {
      return originalLookup.call(dns, hostname, options as never, callback as never);
    }
    const all = Boolean(opts && typeof opts === "object" && "all" in opts && (opts as { all?: boolean }).all);
    const done = cb as (err: null, addresses: unknown, family?: number) => void;
    if (all) {
      done(null, [{ address: "127.0.0.1", family: 4 }]);
    } else {
      done(null, "127.0.0.1", 4);
    }
    return {};
  }) as typeof dns.lookup;
  dns.lookup = lookup;

  dnsPromises.lookup = (async (hostname: string, options?: unknown) => {
    if (hostname !== REBIND_HOST) {
      return originalPromisesLookup.call(dnsPromises, hostname, options as never);
    }
    const all = Boolean(
      options && typeof options === "object" && "all" in options && (options as { all?: boolean }).all
    );
    if (all) return [{ address: "8.8.8.8", family: 4 }];
    return { address: "8.8.8.8", family: 4 };
  }) as typeof dnsPromises.lookup;

  dns.resolve4 = ((hostname: string, options?: unknown, callback?: unknown) => {
    const cb = typeof options === "function" ? options : callback;
    if (hostname === REBIND_HOST) {
      if (typeof cb === "function") cb(null, ["8.8.8.8"]);
      return;
    }
    return originalResolve4.call(dns, hostname, options as never, callback as never);
  }) as typeof dns.resolve4;

  dnsPromises.resolve4 = (async (hostname: string, options?: unknown) => {
    if (hostname === REBIND_HOST) return ["8.8.8.8"];
    return originalPromisesResolve4.call(dnsPromises, hostname, options as never);
  }) as typeof dnsPromises.resolve4;

  return () => {
    dns.lookup = originalLookup;
    dnsPromises.lookup = originalPromisesLookup;
    dns.resolve4 = originalResolve4;
    dnsPromises.resolve4 = originalPromisesResolve4;
  };
}

function buildRes() {
  return {
    statusCode: 200,
    writableEnded: false,
    setHeader() {
      return this;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.writableEnded = true;
      return payload;
    },
  } as unknown as NextApiResponse;
}

async function postAdd(
  handler: (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>,
  body: Record<string, unknown>
) {
  const req = {
    method: "POST",
    body,
    session: { user: { id: 1, email: "user@example.com" } },
  } as unknown as NextApiRequest;
  await handler(req, buildRes());
}

function encryptedCredential(payload: Record<string, unknown>): CredentialPayload {
  return {
    id: 0,
    type: "exchange_calendar",
    key: symmetricEncrypt(JSON.stringify(payload), ENCRYPTION_KEY),
    userId: 1,
    teamId: null,
    appId: "exchange",
    invalid: false,
    delegationCredentialId: null,
    encryptedKey: null,
    user: { email: "user@example.com" },
  } as CredentialPayload;
}

const handlers = [
  { name: "exchange2013", handler: exchange2013Add, username: "calendar-user" },
  { name: "exchange2016", handler: exchange2016Add, username: "calendar-user" },
  { name: "exchange", handler: exchangeAdd, username: "user@example.com" },
] as const;

describe("Exchange setup must not connect to non-public addresses", () => {
  let listener: Listener;

  beforeAll(async () => {
    process.env.CALENDSO_ENCRYPTION_KEY = ENCRYPTION_KEY;
    listener = await listen();
    expect(build2013.name).toBe("BuildCalendarService");
    expect(build2016.name).toBe("BuildCalendarService");
    expect(buildExchange.name).toBe("BuildCalendarService");
  });

  afterAll(async () => {
    await listener.close();
  });

  beforeEach(() => {
    credentialCreate.mockClear();
    listener.httpEvents.length = 0;
    http.globalAgent.destroy();
    https.globalAgent.destroy();
  });

  async function expectNoPrivateConnection(run: () => Promise<void>, rebind = false) {
    const attempts: Attempt[] = [];
    const restoreGuard = installGuards(attempts, listener.httpEvents);
    const restoreDns = rebind ? installRebindDns() : () => {};
    try {
      await run();
    } catch {
      // A refused connection or a non-Exchange response is expected once the URL is rejected.
    } finally {
      restoreDns();
      restoreGuard();
      // The HTTP parser records the body on 'end', which can land after the client rejects.
      await new Promise((resolve) => setImmediate(resolve));
      for (const attempt of attempts) {
        if (listener.httpEvents.some((event) => event.soap)) attempt.soap = true;
        if (listener.httpEvents.some((event) => event.hasAuthorization)) attempt.hasAuthorization = true;
      }
    }
    expect(credentialCreate).not.toHaveBeenCalled();
    expect(attempts).toEqual([]);
    expect(listener.httpEvents).toEqual([]);
  }

  describe.each(handlers)("$name add", ({ name, handler, username }) => {
    const urls = (port: number) =>
      [
        ["loopback", `http://127.0.0.1:${port}/EWS/Exchange.asmx`, false],
        ["decimal loopback", `http://2130706433:${port}/EWS/Exchange.asmx`, false],
        ["localhost", `http://localhost:${port}/EWS/Exchange.asmx`, false],
        ["ipv6 loopback", `http://[::1]:${port}/EWS/Exchange.asmx`, false],
        ["https loopback", `https://127.0.0.1:${port}/EWS/Exchange.asmx`, false],
        ["link-local", "http://169.254.169.254/latest/meta-data/", false],
        ["rfc1918", "http://10.1.2.3/EWS/Exchange.asmx", false],
        ["unique-local ipv6", "http://[fd00::1]/EWS/Exchange.asmx", false],
        ["metadata hostname", "http://metadata.google.internal/computeMetadata/v1/", false],
        ["rebind", `http://${REBIND_HOST}:${port}/EWS/Exchange.asmx`, true],
      ] as const;

    const cases = [
      "loopback",
      "decimal loopback",
      "localhost",
      "ipv6 loopback",
      "https loopback",
      "link-local",
      "rfc1918",
      "unique-local ipv6",
      "metadata hostname",
      "rebind",
    ] as const;

    it.each(cases)("does not send the Exchange request to %s", async (label) => {
      const table = urls(listener.port);
      const match = table.find((entry) => entry[0] === label);
      if (!match) throw new Error(`missing case ${label}`);
      const [, url, rebind] = match;
      const body: Record<string, unknown> = {
        username,
        password: PLACEHOLDER_PASSWORD,
        url,
      };
      if (name === "exchange") {
        body.authenticationMethod = 0;
        body.exchangeVersion = 7;
        body.useCompression = false;
      }
      await expectNoPrivateConnection(() => postAdd(handler, body), rebind);
    }, 8000);
  });

  it("does not connect when Exchange NTLM setup is given a loopback URL", async () => {
    await expectNoPrivateConnection(() =>
      postAdd(exchangeAdd, {
        url: `http://127.0.0.1:${listener.port}/EWS/Exchange.asmx`,
        username: "user@example.com",
        password: PLACEHOLDER_PASSWORD,
        authenticationMethod: 1,
        exchangeVersion: 7,
        useCompression: false,
      })
    );
  }, 8000);

  const services = [
    { name: "exchange2013", build: build2013, version: undefined },
    { name: "exchange2016", build: build2016, version: undefined },
    { name: "exchange", build: buildExchange, version: 7 },
  ] as const;

  describe.each(services)("$name calendar client", ({ build, version }) => {
    function service(url: string) {
      return build(
        encryptedCredential({
          username: "user@example.com",
          password: PLACEHOLDER_PASSWORD,
          url,
          authenticationMethod: 0,
          exchangeVersion: version ?? 4,
          useCompression: false,
        })
      );
    }

    const event = {
      type: "exchange",
      title: "Meeting",
      startTime: "2026-01-01T00:00:00.000Z",
      endTime: "2026-01-01T00:30:00.000Z",
      description: "",
      location: "",
      organizer: {
        name: "User",
        email: "user@example.com",
        timeZone: "UTC",
        language: { translate: (key: string) => key, locale: "en" },
      },
      attendees: [
        {
          name: "Guest",
          email: "guest@example.com",
          timeZone: "UTC",
          language: { translate: (key: string) => key, locale: "en" },
        },
      ],
    };

    it("listCalendars does not connect to loopback", async () => {
      await expectNoPrivateConnection(async () => {
        await service(`http://127.0.0.1:${listener.port}/EWS/Exchange.asmx`).listCalendars();
      });
    }, 8000);

    it("createEvent does not connect to loopback", async () => {
      await expectNoPrivateConnection(async () => {
        await service(`http://127.0.0.1:${listener.port}/EWS/Exchange.asmx`).createEvent(event, 0);
      });
    }, 8000);

    it("updateEvent does not connect to loopback", async () => {
      await expectNoPrivateConnection(async () => {
        await service(`http://127.0.0.1:${listener.port}/EWS/Exchange.asmx`).updateEvent("item", event);
      });
    }, 8000);

    it("deleteEvent does not connect to loopback", async () => {
      await expectNoPrivateConnection(async () => {
        await service(`http://127.0.0.1:${listener.port}/EWS/Exchange.asmx`).deleteEvent("item", event);
      });
    }, 8000);

    it("getAvailability does not connect to loopback", async () => {
      await expectNoPrivateConnection(async () => {
        await service(`http://127.0.0.1:${listener.port}/EWS/Exchange.asmx`).getAvailability({
          dateFrom: "2026-01-01T00:00:00.000Z",
          dateTo: "2026-01-02T00:00:00.000Z",
          selectedCalendars: [],
          mode: "slots",
        });
      });
    }, 8000);

    it("listCalendars does not follow a name that resolves to loopback only at connect time", async () => {
      await expectNoPrivateConnection(async () => {
        await service(`http://${REBIND_HOST}:${listener.port}/EWS/Exchange.asmx`).listCalendars();
      }, true);
    }, 8000);
  });
});

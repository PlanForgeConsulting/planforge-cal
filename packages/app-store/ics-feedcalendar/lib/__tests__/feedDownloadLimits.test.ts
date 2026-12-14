// @vitest-environment node
import http from "node:http";
import type { AddressInfo } from "node:net";
import process from "node:process";
import { symmetricEncrypt } from "@calcom/lib/crypto";
import type { CredentialPayload } from "@calcom/types/Credential";
import type { NextApiRequest, NextApiResponse } from "next";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Placeholder only. The service reads CALENDSO_ENCRYPTION_KEY when its module loads.
 * A 32-byte value is required by the AES-256 helper; this is not a deployed secret.
 */
const encryptionKey = vi.hoisted(() => {
  const existing = process.env.CALENDSO_ENCRYPTION_KEY;
  if (existing && Buffer.byteLength(existing, "latin1") === 32) return existing;
  const placeholder = "0".repeat(32);
  process.env.CALENDSO_ENCRYPTION_KEY = placeholder;
  return placeholder;
});

const credentialCreate = vi.hoisted(() => vi.fn());
const userFind = vi.hoisted(() => vi.fn(async () => ({ id: 7, email: "member@example.com" })));

vi.mock("@calcom/prisma", () => ({
  default: {
    user: {
      findFirstOrThrow: userFind,
    },
    credential: {
      create: credentialCreate,
    },
  },
}));

vi.mock("../../../_utils/getInstalledAppPath", () => ({
  default: () => "/apps/installed/calendar",
}));

import addHandler from "../../api/add";
import BuildCalendarService from "../CalendarService";

const SMALL_FEED = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "PRODID:-//PlanForge//Feed limits test//EN",
  "X-WR-CALNAME:Feed",
  "BEGIN:VEVENT",
  "UID:evt-1",
  "DTSTART:20260115T150000Z",
  "DTEND:20260115T160000Z",
  "SUMMARY:Review",
  "END:VEVENT",
  "END:VCALENDAR",
  "",
].join("\r\n");

/** Larger than a calendar feed the process should hold in memory. The assertion is that the client stops before this body is exhausted, not that a particular byte cap was chosen. */
const OFFERED_BODY_BYTES = 12 * 1024 * 1024;

/** Undici's default body timeout is 300s. A download that never completes must not wait that long. */
const DOWNLOAD_DEADLINE_MS = 20_000;

/** Far more feeds than one credential should cause the server to retrieve. */
const UNBOUNDED_URL_COUNT = 200;

type RunningServer = {
  origin: string;
  requestCount: () => number;
  bytesWritten: () => number;
  close: () => Promise<void>;
};

const runningServers: RunningServer[] = [];

function listen(handler: http.RequestListener): Promise<RunningServer> {
  const server = http.createServer(handler);
  server.on("clientError", () => {
    /* Aborted downloads surface as client errors. */
  });

  let requests = 0;
  let bytes = 0;
  const tracked: RunningServer = {
    origin: "",
    requestCount: () => requests,
    bytesWritten: () => bytes,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };

  server.on("request", () => {
    requests += 1;
  });

  const countBytes: http.RequestListener = (req, res) => {
    const originalWrite = res.write.bind(res);
    res.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
      const length = Buffer.isBuffer(chunk)
        ? chunk.length
        : Buffer.byteLength(String(chunk), typeof encoding === "string" ? encoding : undefined);
      bytes += length;
      return originalWrite(chunk as never, encoding as never, cb as never);
    }) as typeof res.write;
    const originalEnd = res.end.bind(res);
    res.end = ((chunk?: unknown, encoding?: unknown, cb?: unknown) => {
      if (chunk) {
        const length = Buffer.isBuffer(chunk)
          ? chunk.length
          : Buffer.byteLength(String(chunk), typeof encoding === "string" ? encoding : undefined);
        bytes += length;
      }
      return originalEnd(chunk as never, encoding as never, cb as never);
    }) as typeof res.end;
    handler(req, res);
  };

  server.removeAllListeners("request");
  server.on("request", (req, res) => {
    requests += 1;
    countBytes(req, res);
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      tracked.origin = `http://127.0.0.1:${address.port}`;
      runningServers.push(tracked);
      resolve(tracked);
    });
  });
}

function serveSmallFeed(): Promise<RunningServer> {
  return listen((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/calendar; charset=utf-8" });
    res.end(SMALL_FEED);
  });
}

function serveOversizedFeed(): Promise<RunningServer> {
  const filler = Buffer.alloc(64 * 1024, 0x58);
  return listen((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/calendar; charset=utf-8" });
    let sent = 0;
    let stopped = false;
    res.on("close", () => {
      stopped = true;
    });
    res.on("error", () => {
      stopped = true;
    });

    const pump = () => {
      if (stopped) return;
      if (sent >= OFFERED_BODY_BYTES) {
        res.end();
        return;
      }
      const remaining = OFFERED_BODY_BYTES - sent;
      const chunk = remaining >= filler.length ? filler : filler.subarray(0, remaining);
      let ok = false;
      try {
        ok = res.write(chunk);
      } catch {
        stopped = true;
        return;
      }
      sent += chunk.length;
      if (sent >= OFFERED_BODY_BYTES) {
        res.end();
        return;
      }
      if (!ok) res.once("drain", pump);
      else setImmediate(pump);
    };
    pump();
  });
}

function serveStalledFeed(): Promise<RunningServer> {
  return listen((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/calendar; charset=utf-8" });
    res.write("BEGIN:VCALENDAR\r\n");
  });
}

function credentialFor(urls: string[]): CredentialPayload {
  return {
    id: 0,
    type: "ics-feed_calendar",
    key: symmetricEncrypt(JSON.stringify({ urls }), encryptionKey),
    userId: 7,
    teamId: null,
    appId: "ics-feed",
    invalid: false,
    delegationCredentialId: null,
    encryptedKey: null,
    user: { email: "member@example.com" },
  } as CredentialPayload;
}

function serviceFor(urls: string[]) {
  return BuildCalendarService(credentialFor(urls));
}

function createResponse() {
  return {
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
}

async function postInstall(urls: string[]) {
  const res = createResponse();
  await addHandler(
    {
      method: "POST",
      body: { urls },
      session: { user: { id: 7, email: "member@example.com" } },
    } as unknown as NextApiRequest,
    res as unknown as NextApiResponse
  );
  return res;
}

async function settlesWithin(work: Promise<unknown>, deadlineMs: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    work.then(
      () => "settled" as const,
      () => "settled" as const
    ),
    new Promise<"pending">((resolve) => {
      timer = setTimeout(() => resolve("pending"), deadlineMs);
    }),
  ]);
  if (timer) clearTimeout(timer);
  return outcome;
}

beforeAll(() => {
  const fetchMock = (globalThis as { fetchMock?: { disableMocks: () => void } }).fetchMock;
  fetchMock?.disableMocks();
});

afterEach(async () => {
  credentialCreate.mockClear();
  userFind.mockClear();
  while (runningServers.length > 0) {
    const server = runningServers.pop();
    if (server) await server.close();
  }
});

describe("ICS feed downloads stay within process limits", () => {
  it("still lists and reads a small calendar feed", async () => {
    const server = await serveSmallFeed();
    const url = `${server.origin}/calendar.ics`;
    const service = serviceFor([url]);

    const calendars = await service.listCalendars();
    expect(calendars).toHaveLength(1);
    expect(calendars[0]?.externalId).toBe(url);

    const busy = await service.getAvailability({
      dateFrom: "2026-01-15T00:00:00.000Z",
      dateTo: "2026-01-16T00:00:00.000Z",
      selectedCalendars: [],
      mode: "slots",
    });
    expect(busy.length).toBeGreaterThan(0);
    expect(server.requestCount()).toBe(2);
  });

  it("installs a small feed for the signed-in user", async () => {
    const server = await serveSmallFeed();
    const res = await postInstall([`${server.origin}/calendar.ics`]);

    expect(res.statusCode).toBe(200);
    expect(credentialCreate).toHaveBeenCalledTimes(1);
    expect(server.requestCount()).toBe(1);
    expect(server.bytesWritten()).toBeGreaterThan(0);
  });

  it("does not buffer an oversized feed while listing calendars", async () => {
    const server = await serveOversizedFeed();
    const service = serviceFor([`${server.origin}/huge.ics`]);

    const outcome = await settlesWithin(service.listCalendars(), DOWNLOAD_DEADLINE_MS);

    expect(outcome).toBe("settled");
    expect(server.requestCount()).toBeGreaterThan(0);
    expect(server.bytesWritten()).toBeLessThan(OFFERED_BODY_BYTES);
  });

  it("does not buffer an oversized feed while calculating availability", async () => {
    const server = await serveOversizedFeed();
    const service = serviceFor([`${server.origin}/huge.ics`]);

    const outcome = await settlesWithin(
      service.getAvailability({
        dateFrom: "2026-01-15T00:00:00.000Z",
        dateTo: "2026-01-16T00:00:00.000Z",
        selectedCalendars: [],
        mode: "slots",
      }),
      DOWNLOAD_DEADLINE_MS
    );

    expect(outcome).toBe("settled");
    expect(server.requestCount()).toBeGreaterThan(0);
    expect(server.bytesWritten()).toBeLessThan(OFFERED_BODY_BYTES);
  });

  it("rejects an oversized feed on install without storing the credential", async () => {
    const server = await serveOversizedFeed();
    const res = await Promise.race([
      postInstall([`${server.origin}/huge.ics`]),
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error("install did not settle")), DOWNLOAD_DEADLINE_MS);
      }),
    ]);

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(credentialCreate).not.toHaveBeenCalled();
    expect(server.requestCount()).toBeGreaterThan(0);
    expect(server.bytesWritten()).toBeLessThan(OFFERED_BODY_BYTES);
  });

  it("stops listing calendars when a feed never finishes", async () => {
    const server = await serveStalledFeed();
    const service = serviceFor([`${server.origin}/stall.ics`]);

    const outcome = await settlesWithin(service.listCalendars(), DOWNLOAD_DEADLINE_MS);

    expect(outcome).toBe("settled");
    expect(server.requestCount()).toBeGreaterThan(0);
  });

  it("stops availability calculation when a feed never finishes", async () => {
    const server = await serveStalledFeed();
    const service = serviceFor([`${server.origin}/stall.ics`]);

    const outcome = await settlesWithin(
      service.getAvailability({
        dateFrom: "2026-01-15T00:00:00.000Z",
        dateTo: "2026-01-16T00:00:00.000Z",
        selectedCalendars: [],
        mode: "slots",
      }),
      DOWNLOAD_DEADLINE_MS
    );

    expect(outcome).toBe("settled");
    expect(server.requestCount()).toBeGreaterThan(0);
  });

  it("stops install when a feed never finishes and does not store the credential", async () => {
    const server = await serveStalledFeed();
    const outcome = await settlesWithin(postInstall([`${server.origin}/stall.ics`]), DOWNLOAD_DEADLINE_MS);

    expect(outcome).toBe("settled");
    expect(credentialCreate).not.toHaveBeenCalled();
    expect(server.requestCount()).toBeGreaterThan(0);
  });

  it("does not download every feed when a credential lists an unbounded number of urls", async () => {
    const server = await serveSmallFeed();
    const urls = Array.from({ length: UNBOUNDED_URL_COUNT }, (_, index) => `${server.origin}/${index}.ics`);
    const service = serviceFor(urls);

    const outcome = await settlesWithin(service.listCalendars(), DOWNLOAD_DEADLINE_MS);

    expect(outcome).toBe("settled");
    expect(server.requestCount()).toBeLessThan(UNBOUNDED_URL_COUNT);
  });

  it("does not download every feed when availability is calculated for an unbounded url list", async () => {
    const server = await serveSmallFeed();
    const urls = Array.from({ length: UNBOUNDED_URL_COUNT }, (_, index) => `${server.origin}/${index}.ics`);
    const service = serviceFor(urls);

    const outcome = await settlesWithin(
      service.getAvailability({
        dateFrom: "2026-01-15T00:00:00.000Z",
        dateTo: "2026-01-16T00:00:00.000Z",
        selectedCalendars: [],
        mode: "slots",
      }),
      DOWNLOAD_DEADLINE_MS
    );

    expect(outcome).toBe("settled");
    expect(server.requestCount()).toBeLessThan(UNBOUNDED_URL_COUNT);
  });

  it("rejects install of an unbounded url list without storing the credential", async () => {
    const server = await serveSmallFeed();
    const urls = Array.from({ length: UNBOUNDED_URL_COUNT }, (_, index) => `${server.origin}/${index}.ics`);

    const res = await Promise.race([
      postInstall(urls),
      new Promise<never>((_resolve, reject) => {
        setTimeout(() => reject(new Error("install did not settle")), DOWNLOAD_DEADLINE_MS);
      }),
    ]);

    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(credentialCreate).not.toHaveBeenCalled();
    expect(server.requestCount()).toBeLessThan(UNBOUNDED_URL_COUNT);
  });
});

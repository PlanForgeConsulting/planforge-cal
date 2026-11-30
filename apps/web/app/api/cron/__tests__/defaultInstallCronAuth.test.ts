/**
 * @vitest-environment node
 *
 * Default install leaves the cron credential from the example environment in place.
 * These tests execute deploy/install.sh and .gitpod.yml, load the resulting file with
 * the same dotenv parser next.config.ts uses, and call the cron route handlers.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import type { Params } from "app/_types";
import { parse as parseDotenv } from "dotenv";
import type { NextRequest } from "next/server";
import { NextRequest as NextRequestConstructor } from "next/server";
import { afterEach, beforeAll, describe, test, vi } from "vitest";

const repoRoot = path.resolve(__dirname, "../../../../../../");
const WEBHOOK_DELIVERY_URL = "http://127.0.0.1/cron-webhook-delivery-test";

type DbCall = { model: string; method: string };

const db = vi.hoisted(() => {
  const calls: DbCall[] = [];
  let travelScheduleReads = 0;
  return {
    calls,
    reset(): void {
      calls.length = 0;
      travelScheduleReads = 0;
    },
    record(model: string, method: string): unknown {
      calls.push({ model, method });
      if (model === "travelSchedule" && method === "findMany") {
        travelScheduleReads += 1;
        if (travelScheduleReads === 1) {
          return [
            {
              id: 1,
              prevTimeZone: "Europe/Berlin",
              timeZone: "America/New_York",
              startDate: new Date(0),
              endDate: null,
              user: { id: 42, timeZone: "UTC", defaultScheduleId: 9 },
            },
          ];
        }
      }
      if (model === "webhookScheduledTriggers" && method === "findMany") {
        return [
          {
            id: "scheduled-job",
            jobName: null,
            payload: "{}",
            subscriberUrl: "http://127.0.0.1/cron-webhook-delivery-test",
            webhook: { secret: "placeholder", version: "1" },
          },
        ];
      }
      if (model === "booking" && method === "findMany") {
        return [{ id: 1, user: null, attendees: [] }];
      }
      if (model === "feature" && method === "findUnique") {
        return { enabled: true };
      }
      if (model === "user" && method === "findUnique") {
        return { defaultScheduleId: 9 };
      }
      if (method === "findMany" || method === "findFirst") return [];
      if (method === "create" || method === "update" || method === "delete") return { id: 1 };
      if (method === "deleteMany" || method === "updateMany") return { count: 0 };
      return null;
    },
  };
});

vi.mock("@calcom/prisma", () => {
  function model(name: string) {
    return new Proxy(
      {},
      {
        get(_target, method) {
          if (typeof method !== "string" || method === "then") return undefined;
          return () => Promise.resolve(db.record(name, method));
        },
      }
    );
  }

  const prisma = new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== "string" || prop === "then") return undefined;
        return model(prop);
      },
    }
  );

  return {
    prisma,
    default: prisma,
    bookingMinimalSelect: { id: true },
  };
});

type FetchMock = {
  resetMocks: () => void;
  requests: () => Request[];
};

type CronHandler = (request: NextRequest, context: { params: Promise<Params> }) => Promise<Response>;

type RouteCase = {
  name: string;
  method: "GET" | "POST";
  pathname: string;
  acceptsCronApiKey: boolean;
  load: () => Promise<CronHandler>;
};

const routes: RouteCase[] = [
  {
    name: "bookingReminder",
    method: "POST",
    pathname: "/api/cron/bookingReminder",
    acceptsCronApiKey: true,
    load: async () => (await import("../bookingReminder/route")).POST,
  },
  {
    name: "changeTimeZone",
    method: "POST",
    pathname: "/api/cron/changeTimeZone",
    acceptsCronApiKey: true,
    load: async () => (await import("../changeTimeZone/route")).POST,
  },
  {
    name: "webhookTriggers",
    method: "POST",
    pathname: "/api/cron/webhookTriggers",
    acceptsCronApiKey: true,
    load: async () => (await import("../webhookTriggers/route")).POST,
  },
  {
    name: "syncAppMeta",
    method: "POST",
    pathname: "/api/cron/syncAppMeta",
    acceptsCronApiKey: true,
    load: async () => (await import("../syncAppMeta/route")).POST,
  },
  {
    name: "calendar-subscriptions",
    method: "GET",
    pathname: "/api/cron/calendar-subscriptions",
    acceptsCronApiKey: true,
    load: async () => (await import("../calendar-subscriptions/route")).GET,
  },
  {
    name: "calendar-subscriptions-cleanup",
    method: "GET",
    pathname: "/api/cron/calendar-subscriptions-cleanup",
    acceptsCronApiKey: true,
    load: async () => (await import("../calendar-subscriptions-cleanup/route")).GET,
  },
  {
    name: "selected-calendars",
    method: "GET",
    pathname: "/api/cron/selected-calendars",
    acceptsCronApiKey: true,
    load: async () => (await import("../selected-calendars/route")).GET,
  },
  {
    name: "tasks/cron",
    method: "GET",
    pathname: "/api/tasks/cron",
    acceptsCronApiKey: false,
    load: async () => (await import("../../tasks/cron/route")).GET,
  },
  {
    name: "tasks/cleanup",
    method: "GET",
    pathname: "/api/tasks/cleanup",
    acceptsCronApiKey: false,
    load: async () => (await import("../../tasks/cleanup/route")).GET,
  },
];

const handlers = new Map<string, CronHandler>();

function readDotenvValue(filePath: string, name: string): string {
  const parsed = parseDotenv(readFileSync(filePath));
  return parsed[name] ?? "";
}

function readGitpodInitScript(): string {
  const raw = readFileSync(path.join(repoRoot, ".gitpod.yml"), "utf8");
  const lines = raw.split("\n");
  const start = lines.findIndex((line) => line.trimEnd().endsWith("init: |"));
  if (start < 0) throw new Error(".gitpod.yml has no init script");

  const body: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      body.push("");
      continue;
    }
    const indent = line.match(/^( *)/)?.[1].length ?? 0;
    const contentIndent = body.find((entry) => entry.trim())?.match(/^( *)/)?.[1].length;
    if (contentIndent !== undefined && indent < contentIndent) break;
    body.push(line);
  }

  const contentIndent = body
    .filter((line) => line.trim())
    .reduce((min, line) => Math.min(min, line.match(/^( *)/)?.[1].length ?? min), 80);

  return body.map((line) => (line.trim() ? line.slice(contentIndent) : "")).join("\n");
}

function runProducedCronKey(mode: "install.sh" | "gitpod"): string {
  const dir = mkdtempSync(path.join(tmpdir(), "cron-install-"));
  try {
    cpSync(path.join(repoRoot, ".env.example"), path.join(dir, ".env.example"));
    const bin = path.join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    // The installers invoke yarn after copying the env file. A stub lets the real
    // secret-rotation commands finish without installing the repo into the temp dir.
    writeFileSync(path.join(bin, "yarn"), "#!/bin/sh\nexit 0\n");
    chmodSync(path.join(bin, "yarn"), 0o755);
    mkdirSync(path.join(dir, "deploy/codespaces"), { recursive: true });
    cpSync(
      path.join(repoRoot, "deploy/codespaces/install.sh"),
      path.join(dir, "deploy/codespaces/install.sh")
    );

    const env = { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}`, CODESPACES: "" };

    try {
      if (mode === "install.sh") {
        execFileSync("bash", [path.join(repoRoot, "deploy/install.sh")], {
          cwd: dir,
          env,
          stdio: "pipe",
        });
      } else {
        execFileSync("bash", ["-c", readGitpodInitScript()], {
          cwd: dir,
          env,
          stdio: "pipe",
        });
      }
    } catch (error: unknown) {
      const status =
        typeof error === "object" && error !== null && "status" in error ? String(error.status) : "unknown";
      throw new Error(`${mode} failed with status ${status}`);
    }

    return readDotenvValue(path.join(dir, ".env"), "CRON_API_KEY");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function assertDistinctGeneratedKeys(mode: "install.sh" | "gitpod", published: string): void {
  const first = runProducedCronKey(mode);
  const second = runProducedCronKey(mode);
  if (!first || !second || first === second || first === published || second === published) {
    throw new Error(`${mode} must write a new non-empty CRON_API_KEY that is not the example value`);
  }
}

function fetchMock(): FetchMock {
  const mock = (globalThis as { fetchMock?: FetchMock }).fetchMock;
  if (!mock) throw new Error("fetch mock was not installed");
  return mock;
}

function rejectionFailure(response: Response, label: string): string | null {
  const problems: string[] = [];
  if (db.calls.length > 0) {
    problems.push(
      `reached the cron job (${db.calls.map((call) => `${call.model}.${call.method}`).join(", ")})`
    );
  }
  const delivered = fetchMock()
    .requests()
    .some((request) => request.url === WEBHOOK_DELIVERY_URL);
  if (delivered) problems.push("delivered a scheduled webhook");
  if (response.status !== 401 && response.status !== 403) {
    problems.push(`ran the cron job (status ${response.status})`);
  }
  if (problems.length === 0) return null;
  return `${label}: ${problems.join("; ")}`;
}

async function expectRejected(
  route: RouteCase,
  request: NextRequest,
  label: string,
  failures: string[]
): Promise<void> {
  try {
    const response = await callRoute(route, request);
    const failure = rejectionFailure(response, label);
    if (failure) failures.push(failure);
  } catch (error: unknown) {
    failures.push(`${label}: ${error instanceof Error ? error.name : "request failed"}`);
  }
}

function headerRequest(route: RouteCase, authorization: string | null): NextRequest {
  const headers = new Headers();
  if (authorization !== null) headers.set("authorization", authorization);
  return new NextRequestConstructor(`http://localhost${route.pathname}`, {
    method: route.method,
    headers,
  });
}

function queryRequest(route: RouteCase, apiKey: string): NextRequest {
  const url = new URL(`http://localhost${route.pathname}`);
  url.searchParams.set("apiKey", apiKey);
  return new NextRequestConstructor(url, { method: route.method });
}

async function callRoute(route: RouteCase, request: NextRequest): Promise<Response> {
  db.reset();
  fetchMock().resetMocks();
  let handler = handlers.get(route.name);
  if (!handler) {
    handler = await route.load();
    handlers.set(route.name, handler);
  }
  return handler(request, { params: Promise.resolve({}) });
}

async function withCronEnv(
  cronApiKey: string | undefined,
  cronSecret: string | undefined,
  run: () => Promise<void>
): Promise<void> {
  const previousKey = process.env.CRON_API_KEY;
  const previousSecret = process.env.CRON_SECRET;
  try {
    if (cronApiKey === undefined) delete process.env.CRON_API_KEY;
    else process.env.CRON_API_KEY = cronApiKey;
    if (cronSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = cronSecret;
    await run();
  } finally {
    if (previousKey === undefined) delete process.env.CRON_API_KEY;
    else process.env.CRON_API_KEY = previousKey;
    if (previousSecret === undefined) delete process.env.CRON_SECRET;
    else process.env.CRON_SECRET = previousSecret;
  }
}

describe("default install cron authentication", () => {
  let publishedCronKey = "";
  let installedCronKey = "";

  beforeAll(() => {
    publishedCronKey = readDotenvValue(path.join(repoRoot, ".env.example"), "CRON_API_KEY");
    installedCronKey = runProducedCronKey("install.sh");
  });

  afterEach(() => {
    db.reset();
    fetchMock().resetMocks();
  });

  test("the example environment does not ship a cron api key", () => {
    if (publishedCronKey !== "") {
      throw new Error("CRON_API_KEY in .env.example must be empty");
    }
  });

  test("deploy/install.sh replaces the cron api key", () => {
    assertDistinctGeneratedKeys("install.sh", publishedCronKey);
  });

  test("gitpod init replaces the cron api key", () => {
    assertDistinctGeneratedKeys("gitpod", publishedCronKey);
  });

  test("cron routes reject the example key loaded by a default install", async () => {
    const failures: string[] = [];
    await withCronEnv(installedCronKey, undefined, async () => {
      for (const route of routes.filter((candidate) => candidate.acceptsCronApiKey)) {
        await expectRejected(
          route,
          headerRequest(route, publishedCronKey),
          `${route.name} authorization header`,
          failures
        );
        await expectRejected(
          route,
          queryRequest(route, publishedCronKey),
          `${route.name} apiKey query`,
          failures
        );
      }
    });
    if (failures.length > 0) throw new Error(failures.join("\n"));
  });

  test("cron routes reject a blank cron api key", async () => {
    const failures: string[] = [];
    await withCronEnv("", "", async () => {
      for (const route of routes.filter((candidate) => candidate.acceptsCronApiKey)) {
        await expectRejected(route, queryRequest(route, ""), `${route.name} blank apiKey`, failures);
        await expectRejected(route, headerRequest(route, ""), `${route.name} blank authorization`, failures);
      }
    });
    if (failures.length > 0) throw new Error(failures.join("\n"));
  });

  test("cron routes reject the bearer value of an unset cron secret", async () => {
    const failures: string[] = [];
    await withCronEnv(undefined, undefined, async () => {
      const unsetSecretBearer = `Bearer ${process.env.CRON_SECRET}`;
      for (const route of routes) {
        await expectRejected(
          route,
          headerRequest(route, unsetSecretBearer),
          `${route.name} unset cron secret`,
          failures
        );
      }
    });
    if (failures.length > 0) throw new Error(failures.join("\n"));
  });
});

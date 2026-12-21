import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { ThrottlerStorageRedisService } from "@nest-lab/throttler-storage-redis";
import type { ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { ThrottlerException } from "@nestjs/throttler";
import express, { type Request, type Response } from "express";
import { Redis } from "ioredis";
import { Throttle } from "@/lib/endpoint-throttler-decorator";
import { CustomThrottlerGuard } from "@/lib/throttler-guard";
import { AtomsVerificationController } from "@/modules/atoms/controllers/atoms.verification.controller";
import type { PrismaReadService } from "@/modules/prisma/prisma-read.service";

jest.mock("@/modules/atoms/services/verification-atom.service", () => ({
  VerificationAtomsService: class VerificationAtomsService {},
}));

const REDIS_URL = "redis://127.0.0.1:6379/15";
const SEARCH_CAP = 20;

const sendCodeHandler = AtomsVerificationController.prototype.sendEmailVerificationCode;
const verifyCodeHandler = AtomsVerificationController.prototype.verifyEmailCode;

type Handler = (...args: never[]) => unknown;

describe("API v2 throttler client address", () => {
  const redisClients: Redis[] = [];

  afterEach(async () => {
    await Promise.all(redisClients.splice(0).map((client) => client.quit()));
  });

  describe("atoms verification email send-code", () => {
    it("keeps the route cap for one socket when cf-connecting-ip changes on every request", async () => {
      const routeLimit = readRouteLimit(sendCodeHandler);
      const { guard } = await createGuard(routeLimit + 5);
      const stable = await acceptedHttpAttempts({
        guard,
        handler: sendCodeHandler,
        cap: SEARCH_CAP,
        headersForAttempt: () => ({}),
      });

      const rotating = await acceptedHttpAttempts({
        guard: (await createGuard(routeLimit + 5)).guard,
        handler: sendCodeHandler,
        cap: SEARCH_CAP,
        headersForAttempt: (attempt) => ({ "cf-connecting-ip": `198.51.100.${attempt + 1}` }),
      });

      expect(stable).toBe(routeLimit);
      expect(stable).toBeLessThan(SEARCH_CAP);
      expect(rotating).toBe(stable);
    });

    it("keeps the route cap when the same cf-connecting-ip is repeated", async () => {
      const routeLimit = readRouteLimit(sendCodeHandler);
      const { guard } = await createGuard(routeLimit + 5);
      const accepted = await acceptedHttpAttempts({
        guard,
        handler: sendCodeHandler,
        cap: SEARCH_CAP,
        headersForAttempt: () => ({ "cf-connecting-ip": "198.51.100.20" }),
      });

      expect(accepted).toBe(routeLimit);
    });

    it("gives a second socket its own route allowance", async () => {
      const routeLimit = readRouteLimit(sendCodeHandler);
      const { guard } = await createGuard(routeLimit + 5);
      const first = await acceptedPeerAttempts(guard, sendCodeHandler, "203.0.113.10", {});
      const second = await acceptedPeerAttempts(guard, sendCodeHandler, "203.0.113.11", {});

      expect(first).toBe(routeLimit);
      expect(second).toBe(first);
    });

    it("keeps the route cap when only CF-Connecting-IP is set", async () => {
      const routeLimit = readRouteLimit(sendCodeHandler);
      const { guard } = await createGuard(routeLimit + 5);
      let accepted = 0;

      for (let attempt = 0; attempt < SEARCH_CAP; attempt++) {
        const allowed = await allowRequest(
          guard,
          sendCodeHandler,
          peerRequest("203.0.113.50", { "CF-Connecting-IP": `198.51.100.${attempt + 1}` })
        );
        if (!allowed) break;
        accepted += 1;
      }

      expect(accepted).toBe(routeLimit);
    });
  });

  describe("atoms verification email verify-code", () => {
    it("keeps the default cap for one socket when cf-connecting-ip changes on every request", async () => {
      expect(new Reflector().get(Throttle, verifyCodeHandler)).toBeUndefined();
      const configuredLimit = 4;
      const { guard } = await createGuard(configuredLimit);
      const stable = await acceptedHttpAttempts({
        guard,
        handler: verifyCodeHandler,
        cap: SEARCH_CAP,
        headersForAttempt: () => ({}),
      });
      const rotating = await acceptedHttpAttempts({
        guard: (await createGuard(configuredLimit)).guard,
        handler: verifyCodeHandler,
        cap: SEARCH_CAP,
        headersForAttempt: (attempt) => ({ "cf-connecting-ip": `198.51.100.${attempt + 1}` }),
      });

      expect(stable).toBe(configuredLimit);
      expect(rotating).toBe(stable);
    });

    it("gives a second socket its own default allowance", async () => {
      const configuredLimit = 4;
      const { guard } = await createGuard(configuredLimit);
      const first = await acceptedPeerAttempts(guard, verifyCodeHandler, "203.0.113.10", {});
      const second = await acceptedPeerAttempts(guard, verifyCodeHandler, "203.0.113.11", {});

      expect(first).toBe(configuredLimit);
      expect(second).toBe(first);
    });
  });

  async function createGuard(defaultLimit: number): Promise<{ guard: CustomThrottlerGuard; redis: Redis }> {
    process.env.RATE_LIMIT_DEFAULT_LIMIT = String(defaultLimit);
    const redis = new Redis(REDIS_URL);
    redisClients.push(redis);
    await redis.ping();
    await redis.flushdb();
    const storage = new ThrottlerStorageRedisService(redis);
    const guard = new CustomThrottlerGuard(
      {
        throttlers: [{ name: "dummy", ttl: 60_000, limit: 120 }],
      },
      storage,
      new Reflector(),
      {} as PrismaReadService
    );
    await guard.onModuleInit();
    return { guard, redis };
  }
});

function readRouteLimit(handler: Handler): number {
  const routeLimit = new Reflector().get(Throttle, handler);
  if (!routeLimit || routeLimit.limit <= 0) {
    throw new Error("send-code route throttle metadata is missing");
  }
  return routeLimit.limit;
}

function createContext(handler: Handler, request: Request, response: Response): ExecutionContext {
  return {
    getClass: () => AtomsVerificationController,
    getHandler: () => handler,
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => response,
    }),
  } as unknown as ExecutionContext;
}

async function allowRequest(
  guard: CustomThrottlerGuard,
  handler: Handler,
  peers: { request: Request; response: Response }
): Promise<boolean> {
  try {
    return await guard.canActivate(createContext(handler, peers.request, peers.response));
  } catch (error) {
    if (error instanceof ThrottlerException) return false;
    throw error;
  }
}

function peerRequest(
  remoteAddress: string,
  headers: IncomingHttpHeaders
): { request: Request; response: Response } {
  const app = express();
  const request = Object.create(app.request) as Request;
  const socket = { remoteAddress };
  request.socket = socket as Request["socket"];
  request.connection = socket as Request["connection"];
  request.headers = { ...headers };
  request.method = "POST";
  request.url = "/v2/atoms/verification/email/send-code";

  if (request.ip !== remoteAddress) {
    throw new Error(`expected socket address ${remoteAddress}, got ${request.ip}`);
  }

  const response = Object.create(app.response) as Response;
  response.setHeader = () => response;
  response.header = (() => response) as Response["header"];
  return { request, response };
}

async function acceptedPeerAttempts(
  guard: CustomThrottlerGuard,
  handler: Handler,
  remoteAddress: string,
  headers: IncomingHttpHeaders
): Promise<number> {
  let accepted = 0;
  for (let attempt = 0; attempt < SEARCH_CAP; attempt++) {
    const allowed = await allowRequest(guard, handler, peerRequest(remoteAddress, headers));
    if (!allowed) return accepted;
    accepted += 1;
  }
  return accepted;
}

async function acceptedHttpAttempts(input: {
  guard: CustomThrottlerGuard;
  handler: Handler;
  headersForAttempt: (attempt: number) => Record<string, string>;
  cap: number;
}): Promise<number> {
  let accepted = 0;
  let sawForwardedHeaderDistinctFromSocket = input.headersForAttempt(0)["cf-connecting-ip"] === undefined;
  const app = express();
  app.use(async (req, res) => {
    if (req.ip !== req.socket.remoteAddress) {
      throw new Error("Express req.ip did not stay on the socket address");
    }
    const forwarded = req.headers["cf-connecting-ip"];
    if (typeof forwarded === "string" && forwarded !== req.ip) {
      sawForwardedHeaderDistinctFromSocket = true;
    }
    try {
      const allowed = await input.guard.canActivate(createContext(input.handler, req, res));
      if (allowed) accepted += 1;
      res.statusCode = allowed ? 200 : 429;
    } catch (error) {
      if (!(error instanceof ThrottlerException)) throw error;
      res.statusCode = 429;
    }
    res.end();
  });

  const server = createServer(app);
  const port = await listen(server);
  try {
    for (let attempt = 0; attempt < input.cap; attempt++) {
      const before = accepted;
      const status = await post(port, input.headersForAttempt(attempt));
      if (status >= 500) {
        throw new Error(`verification route throttler failed with status ${status}`);
      }
      if (accepted === before) break;
    }
  } finally {
    await closeServer(server);
  }

  if (!sawForwardedHeaderDistinctFromSocket && input.headersForAttempt(0)["cf-connecting-ip"]) {
    throw new Error("cf-connecting-ip did not reach the throttler on the live request");
  }
  return accepted;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo;
      resolve(address.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function post(port: number, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: "127.0.0.1",
        port,
        path: "/v2/atoms/verification/email/send-code",
        method: "POST",
        headers,
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

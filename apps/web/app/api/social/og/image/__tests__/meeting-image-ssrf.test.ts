// @vitest-environment node
/**
 * The public meeting preview must not ask the server to load an image URL
 * chosen by the caller. These tests fail while that fetch still happens.
 *
 * Run:
 * TZ=UTC yarn vitest run apps/web/app/api/social/og/image/__tests__/meeting-image-ssrf.test.ts
 */
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { crc32, deflateSync } from "node:zlib";
import type { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";

type Hit = { url: string };

type Recorder = {
  server: Server;
  port: number;
  hits: Hit[];
  baseUrl: string;
};

type FetchMockControls = {
  disableMocks: () => void;
};

const RED = { r: 255, g: 0, b: 0 };
const BLUE = { r: 0, g: 0, b: 255 };

function useRealFetch(): void {
  const controls = (globalThis as { fetchMock?: FetchMockControls }).fetchMock;
  if (!controls) {
    throw new Error("vitest fetch mock is not installed; the test would not perform a real request");
  }
  controls.disableMocks();
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type), data]);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(typeAndData) >>> 0);
  return Buffer.concat([length, typeAndData, checksum]);
}

function solidPng(width: number, height: number, color: { r: number; g: number; b: number }): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const row = Buffer.alloc(1 + width * 3);
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = color.r;
    row[2 + x * 3] = color.g;
    row[3 + x * 3] = color.b;
  }
  const raw = Buffer.alloc(row.length * height);
  for (let y = 0; y < height; y++) row.copy(raw, y * row.length);
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    signature,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<Recorder> {
  const hits: Hit[] = [];
  const server = createServer((req, res) => {
    hits.push({ url: req.url ?? "" });
    handler(req, res);
  });
  server.listen(0, "127.0.0.1");
  return once(server, "listening").then(() => {
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("test server did not bind a TCP port");
    }
    return {
      server,
      port: address.port,
      hits,
      baseUrl: `http://127.0.0.1:${address.port}`,
    };
  });
}

async function renderMeeting(
  get: (req: NextRequest) => Promise<Response>,
  meetingImage: string
): Promise<Buffer> {
  const { NextRequest } = await import("next/server");
  const url = new URL("http://preview.local/api/social/og/image");
  url.searchParams.set("type", "meeting");
  url.searchParams.set("title", "Intro");
  url.searchParams.set("meetingProfileName", "Guest");
  url.searchParams.set("names", "Guest");
  url.searchParams.set("usernames", "guest");
  url.searchParams.set("meetingImage", meetingImage);
  const response = await get(new NextRequest(url));
  return Buffer.from(await response.arrayBuffer());
}

describe("GET /api/social/og/image meetingImage SSRF", () => {
  let origin: Recorder;
  let secret: Recorder;
  let get: (req: NextRequest) => Promise<Response>;
  const savedEnv = {
    NEXT_PUBLIC_WEBAPP_URL: process.env.NEXT_PUBLIC_WEBAPP_URL,
    NEXT_PUBLIC_IS_E2E: process.env.NEXT_PUBLIC_IS_E2E,
  };

  beforeAll(async () => {
    useRealFetch();
    const red = solidPng(32, 32, RED);
    const blue = solidPng(32, 32, BLUE);
    secret = await listen((req, res) => {
      const color = req.url?.includes("blue") ? blue : red;
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": String(color.length),
      });
      res.end(color);
    });
    const fontsDir = join(dirname(fileURLToPath(import.meta.url)), "../../../../../../public/fonts");
    const fonts = new Map<string, Buffer>([
      ["/fonts/cal.ttf", readFileSync(join(fontsDir, "cal.ttf"))],
      ["/fonts/Inter-Regular.ttf", readFileSync(join(fontsDir, "Inter-Regular.ttf"))],
      ["/fonts/Inter-Medium.ttf", readFileSync(join(fontsDir, "Inter-Medium.ttf"))],
    ]);
    const asset = solidPng(8, 8, { r: 255, g: 255, b: 255 });
    origin = await listen((req, res) => {
      const path = req.url?.split("?")[0] ?? "";
      const font = fonts.get(path);
      if (font) {
        res.writeHead(200, { "Content-Type": "font/ttf", "Content-Length": String(font.length) });
        res.end(font);
        return;
      }
      if (path.startsWith("/bounce")) {
        const target = path.includes("blue") ? `${secret.baseUrl}/blue.png` : `${secret.baseUrl}/red.png`;
        res.writeHead(302, { Location: target });
        res.end();
        return;
      }
      // Logo and background must be real images so layout reaches the meeting image.
      res.writeHead(200, { "Content-Type": "image/png", "Content-Length": String(asset.length) });
      res.end(asset);
    });

    delete process.env.NEXT_PUBLIC_IS_E2E;
    process.env.NEXT_PUBLIC_WEBAPP_URL = origin.baseUrl;
    vi.resetModules();
    const route = await import("../route");
    get = route.GET;
  }, 120_000);

  beforeEach(() => {
    useRealFetch();
    secret.hits.length = 0;
    origin.hits.length = 0;
  });

  afterAll(async () => {
    secret?.server.close();
    origin?.server.close();
    if (savedEnv.NEXT_PUBLIC_WEBAPP_URL === undefined) delete process.env.NEXT_PUBLIC_WEBAPP_URL;
    else process.env.NEXT_PUBLIC_WEBAPP_URL = savedEnv.NEXT_PUBLIC_WEBAPP_URL;
    if (savedEnv.NEXT_PUBLIC_IS_E2E === undefined) delete process.env.NEXT_PUBLIC_IS_E2E;
    else process.env.NEXT_PUBLIC_IS_E2E = savedEnv.NEXT_PUBLIC_IS_E2E;
  });

  async function expectImageNotLoaded(meetingImage: string) {
    let renderError: unknown;
    try {
      await renderMeeting(get, meetingImage);
    } catch (error) {
      renderError = error;
    }
    expect(
      secret.hits.map((hit) => hit.url),
      renderError instanceof Error ? renderError.message : meetingImage
    ).toEqual([]);
  }

  test("does not fetch a loopback meeting image supplied on the query string", async () => {
    await expectImageNotLoaded(`${secret.baseUrl}/red.png`);
  });

  test("does not fetch a meeting image whose decimal address is loopback", async () => {
    await expectImageNotLoaded(`http://2130706433:${secret.port}/red.png`);
  });

  test("does not fetch a meeting image whose IPv4-mapped address is loopback", async () => {
    await expectImageNotLoaded(`http://[::ffff:127.0.0.1]:${secret.port}/red.png`);
  });

  test("does not fetch a meeting image addressed as localhost on another port", async () => {
    await expectImageNotLoaded(`http://localhost:${secret.port}/blue.png`);
  });

  test("does not follow a redirect from the webapp origin to another loopback image", async () => {
    await expectImageNotLoaded(`${origin.baseUrl}/bounce.png`);
  });

  test("does not follow a redirect when the initial meeting image uses a rewritten loopback form", async () => {
    await expectImageNotLoaded(`http://127.1:${origin.port}/bounce-blue.png`);
  });
});

/**
 * @vitest-environment node
 *
 * Spec for the Intercom sheet endpoint. These assertions fail while a booking
 * link from the query string is copied into the HTML script. They pass when
 * that response no longer runs the caller's script.
 */

import type { IncomingMessage } from "node:http";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { JSDOM, VirtualConsole } from "jsdom";
import { apiResolver } from "next/dist/server/api-utils/node/api-resolver";
import { parseUrl } from "next/dist/shared/lib/router/utils/parse-url";
import { getRouteMatcher } from "next/dist/shared/lib/router/utils/route-matcher";
import { getRouteRegex } from "next/dist/shared/lib/router/utils/route-regex";
import { describe, expect, it, vi } from "vitest";

// The generated app registry re-exports this get handler and nothing else for
// intercom. Keeping the test registry to that export still runs the real
// integration router, including its session check, without loading every app.
vi.mock("@calcom/app-store/apps.server.generated", async () => {
  const { default: get } = await import("@calcom/app-store/intercom/api/get");
  return {
    apiHandlers: {
      intercom: Promise.resolve({ get }),
    },
  };
});

import page from "./[...args]";

const MARKER = "__calsheetxss";
const PAGE = "/api/integrations/[...args]";
type RouteParams = Record<string, string | string[]>;
const matchIntegrationRoute: (pathname: string) => false | RouteParams = getRouteMatcher(getRouteRegex(PAGE));

type SheetResponse = {
  status: number;
  contentType: string;
  body: string;
};

function queryFromRequest(req: IncomingMessage): Record<string, string | string[]> {
  const parsed = parseUrl(req.url ?? "/");
  const parsedQuery = parsed.query;
  const query: Record<string, string | string[]> = {};
  if (parsedQuery && typeof parsedQuery === "object") {
    for (const [key, value] of Object.entries(parsedQuery)) {
      if (typeof value === "string" || Array.isArray(value)) {
        query[key] = value;
      }
    }
  }
  const pathname = parsed.pathname ?? "/";
  const params = matchIntegrationRoute(pathname);
  if (params) {
    Object.assign(query, params);
  }
  return query;
}

async function postSheet(urlValue: string): Promise<SheetResponse> {
  const path = `/api/integrations/intercom/get?url=${encodeURIComponent(urlValue)}`;
  const server = http.createServer((req, res) => {
    const query = queryFromRequest(req);
    void apiResolver(
      req,
      res,
      query,
      page,
      {
        previewModeId: "preview-mode-id",
        previewModeEncryptionKey: "preview-mode-encryption-key",
        previewModeSigningKey: "preview-mode-signing-key",
      },
      true,
      false,
      PAGE
    );
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const { port } = server.address() as AddressInfo;
  try {
    return await new Promise<SheetResponse>((resolve, reject) => {
      const body = "submitted=1";
      const request = http.request(
        {
          hostname: "127.0.0.1",
          port,
          path,
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "content-length": Buffer.byteLength(body).toString(),
            origin: "https://attacker.example",
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          response.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
          });
          response.on("end", () => {
            const contentTypeHeader = response.headers["content-type"];
            let contentType = "";
            if (Array.isArray(contentTypeHeader)) {
              contentType = contentTypeHeader.join(",");
            } else if (contentTypeHeader) {
              contentType = contentTypeHeader;
            }
            resolve({
              status: response.statusCode ?? 0,
              contentType,
              body: Buffer.concat(chunks).toString("utf8"),
            });
          });
        }
      );
      request.on("error", reject);
      request.end(body);
    });
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
  }
}

function markerInHtmlDocument(html: string): unknown {
  const virtualConsole = new VirtualConsole();
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    url: "http://app.cal.local:3000/api/integrations/intercom/get",
    virtualConsole,
  });
  return Reflect.get(dom.window, MARKER);
}

function markerFromSheetResponse(response: SheetResponse): unknown {
  if (!response.contentType.toLowerCase().startsWith("text/html")) {
    return undefined;
  }
  return markerInHtmlDocument(response.body);
}

describe("Intercom sheet url query", () => {
  it("executes a script in an HTML document when the document contains one", () => {
    const marker = markerInHtmlDocument(
      `<!DOCTYPE html><html><body><script>self.${MARKER}="control"</script></body></html>`
    );
    expect(marker).toBe("control");
  });

  it("does not run a script smuggled in a non-http booking link", async () => {
    const response = await postSheet(`x"+(self.${MARKER}="js")+"`);
    expect(markerFromSheetResponse(response)).toBeUndefined();
  });

  it("does not run a script that closes the sheet script element", async () => {
    const response = await postSheet(`</script><script>self.${MARKER}="html"</script>`);
    expect(markerFromSheetResponse(response)).toBeUndefined();
  });

  it("does not run a script smuggled in a cal.com hostname", async () => {
    const response = await postSheet(`https://x"+(self.${MARKER}="origin")+".cal.com/book`);
    expect(markerFromSheetResponse(response)).toBeUndefined();
  });

  it("does not run a script from a url on another host", async () => {
    const response = await postSheet(`https://attacker.example/"+(self.${MARKER}="foreign")+"`);
    expect(markerFromSheetResponse(response)).toBeUndefined();
  });
});

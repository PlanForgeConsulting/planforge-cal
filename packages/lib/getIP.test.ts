import type { NextApiRequest } from "next";
import { afterEach, describe, expect, it, vi } from "vitest";
import getIP from "./getIP";

function buildRequest(headers: Record<string, string>): Request {
  return new Request("https://example.com", { headers });
}

function buildNextApiRequest(
  headers: Record<string, string | string[]>,
  remoteAddress?: string
): NextApiRequest {
  return { headers, socket: { remoteAddress } } as unknown as NextApiRequest;
}

const spoofedHeaders = {
  "cf-connecting-ip": "1.1.1.1",
  "true-client-ip": "2.2.2.2",
  "x-forwarded-for": "3.3.3.3, 10.0.0.1",
  "x-real-ip": "4.4.4.4",
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("getIP", () => {
  describe("without a trusted proxy", () => {
    it("ignores forwarding headers on a Web Request", () => {
      expect(getIP(buildRequest(spoofedHeaders))).toBe("127.0.0.1");
    });

    it("returns 127.0.0.1 when no IP headers are present", () => {
      expect(getIP(buildRequest({}))).toBe("127.0.0.1");
    });

    it("uses the socket address of a NextApiRequest and ignores forwarding headers", () => {
      expect(getIP(buildNextApiRequest(spoofedHeaders, "198.51.100.7"))).toBe("198.51.100.7");
    });

    it("unwraps IPv4-mapped IPv6 socket addresses", () => {
      expect(getIP(buildNextApiRequest({}, "::ffff:198.51.100.7"))).toBe("198.51.100.7");
    });

    it("keeps plain IPv6 socket addresses", () => {
      expect(getIP(buildNextApiRequest({}, "2001:db8::1"))).toBe("2001:db8::1");
    });

    it("returns 127.0.0.1 when a NextApiRequest has no socket address", () => {
      expect(getIP(buildNextApiRequest(spoofedHeaders))).toBe("127.0.0.1");
    });

    it("ignores an invalid TRUSTED_PROXY_COUNT", () => {
      vi.stubEnv("TRUSTED_PROXY_COUNT", "-1");
      expect(getIP(buildRequest(spoofedHeaders))).toBe("127.0.0.1");
    });
  });

  describe("with TRUSTED_IP_HEADER", () => {
    it("reads the configured header and ignores the others", () => {
      vi.stubEnv("TRUSTED_IP_HEADER", "CF-Connecting-IP");
      expect(getIP(buildRequest(spoofedHeaders))).toBe("1.1.1.1");
      expect(getIP(buildNextApiRequest(spoofedHeaders, "198.51.100.7"))).toBe("1.1.1.1");
    });

    it("uses the right-most entry when the header holds a list", () => {
      vi.stubEnv("TRUSTED_IP_HEADER", "x-real-ip");
      expect(getIP(buildRequest({ "x-real-ip": "9.9.9.9, 4.4.4.4" }))).toBe("4.4.4.4");
    });

    it("falls back to the socket address when the header is missing", () => {
      vi.stubEnv("TRUSTED_IP_HEADER", "cf-connecting-ip");
      expect(getIP(buildNextApiRequest({ "x-forwarded-for": "3.3.3.3" }, "198.51.100.7"))).toBe(
        "198.51.100.7"
      );
      expect(getIP(buildRequest({ "x-forwarded-for": "3.3.3.3" }))).toBe("127.0.0.1");
    });
  });

  describe("with TRUSTED_PROXY_COUNT", () => {
    it("uses the address appended by a single proxy", () => {
      vi.stubEnv("TRUSTED_PROXY_COUNT", "1");
      expect(getIP(buildRequest({ "x-forwarded-for": "3.3.3.3, 203.0.113.5" }))).toBe("203.0.113.5");
    });

    it("skips the addresses appended by inner proxies", () => {
      vi.stubEnv("TRUSTED_PROXY_COUNT", "2");
      expect(getIP(buildRequest({ "x-forwarded-for": "3.3.3.3, 203.0.113.5, 10.0.0.1" }))).toBe(
        "203.0.113.5"
      );
    });

    it("ignores the other forwarding headers", () => {
      vi.stubEnv("TRUSTED_PROXY_COUNT", "1");
      expect(getIP(buildRequest(spoofedHeaders))).toBe("10.0.0.1");
    });

    it("joins repeated x-forwarded-for values on a NextApiRequest", () => {
      vi.stubEnv("TRUSTED_PROXY_COUNT", "1");
      expect(getIP(buildNextApiRequest({ "x-forwarded-for": ["5.5.5.5", "6.6.6.6"] }))).toBe("6.6.6.6");
    });

    it("falls back to the socket address when fewer proxies appended an entry", () => {
      vi.stubEnv("TRUSTED_PROXY_COUNT", "2");
      expect(getIP(buildNextApiRequest({ "x-forwarded-for": "3.3.3.3" }, "198.51.100.7"))).toBe(
        "198.51.100.7"
      );
      expect(getIP(buildRequest({ "x-forwarded-for": "3.3.3.3" }))).toBe("127.0.0.1");
    });

    it("prefers TRUSTED_IP_HEADER when both are configured", () => {
      vi.stubEnv("TRUSTED_PROXY_COUNT", "1");
      vi.stubEnv("TRUSTED_IP_HEADER", "cf-connecting-ip");
      expect(getIP(buildRequest(spoofedHeaders))).toBe("1.1.1.1");
    });
  });
});

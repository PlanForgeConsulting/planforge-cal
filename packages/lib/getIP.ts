import process from "node:process";
import type { NextApiRequest } from "next";
import z from "zod";
import logger from "./logger";

const FALLBACK_IP = "127.0.0.1";

function readHeader(request: Request | NextApiRequest, name: string): string | undefined {
  const value = request instanceof Request ? request.headers.get(name) : request.headers[name];
  if (Array.isArray(value)) return value.join(",");
  return value ?? undefined;
}

function splitAddresses(value: string): string[] {
  return value
    .split(",")
    .map((address) => address.trim())
    .filter(Boolean);
}

function normalizeAddress(address: string): string {
  return address.startsWith("::ffff:") && address.includes(".") ? address.slice("::ffff:".length) : address;
}

function getTrustedProxyCount(): number {
  const count = Number(process.env.TRUSTED_PROXY_COUNT);
  return Number.isInteger(count) && count > 0 ? count : 0;
}

function getSocketAddress(request: Request | NextApiRequest): string | undefined {
  if (request instanceof Request) return undefined;
  return request.socket?.remoteAddress;
}

/**
 * Returns the client address used for rate limiting and the IP banlist.
 *
 * Forwarding headers (`x-forwarded-for`, `cf-connecting-ip`, `x-real-ip`, ...) are set by
 * whoever sends the request, so they are only read when the operator declares which proxy
 * in front of the app rewrites them:
 *  - `TRUSTED_IP_HEADER`: a header the edge always overwrites with the client address,
 *    e.g. `cf-connecting-ip` when the origin is only reachable through Cloudflare.
 *  - `TRUSTED_PROXY_COUNT`: how many proxies each append the address they were connected
 *    from to `x-forwarded-for`. The client address is that many entries from the right,
 *    because everything further left was supplied by the client.
 *
 * Without either, the socket address is used. App Router requests do not expose the
 * socket, and Next.js only copies it into `x-forwarded-for` when the client did not send
 * one, so those requests share {@link FALLBACK_IP}.
 **/
export default function getIP(request: Request | NextApiRequest): string {
  const trustedHeader = process.env.TRUSTED_IP_HEADER?.trim().toLowerCase();
  if (trustedHeader) {
    const address = splitAddresses(readHeader(request, trustedHeader) ?? "").pop();
    if (address) return normalizeAddress(address);
  }

  const trustedProxyCount = getTrustedProxyCount();
  if (trustedProxyCount > 0) {
    const forwarded = splitAddresses(readHeader(request, "x-forwarded-for") ?? "");
    if (forwarded.length >= trustedProxyCount) {
      return normalizeAddress(forwarded[forwarded.length - trustedProxyCount]);
    }
  }

  const socketAddress = getSocketAddress(request);
  return socketAddress ? normalizeAddress(socketAddress) : FALLBACK_IP;
}

const banlistSchema = z.array(z.string());

export function isIpInBanlist(request: Request | NextApiRequest) {
  const IP = getIP(request);
  const rawBanListJson = process.env.IP_BANLIST || "[]";
  const banList = banlistSchema.parse(JSON.parse(rawBanListJson));
  if (banList.includes(IP)) {
    logger.warn(`Found banned IP: ${IP} in IP_BANLIST`);
    return true;
  }
  return false;
}

export function isIpInBanListString(identifer: string) {
  const rawBanListJson = process.env.IP_BANLIST || "[]";
  const banList = banlistSchema.parse(JSON.parse(rawBanListJson));
  if (banList.includes(identifer)) {
    logger.warn(`Found banned IP: ${identifer} in IP_BANLIST`);
    return true;
  }
  return false;
}

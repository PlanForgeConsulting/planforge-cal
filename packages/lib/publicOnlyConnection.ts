import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import { ErrorCode } from "./errorCodes";
import { ErrorWithCode } from "./errors";
import { isBlockedHostname, isPrivateIP } from "./ssrfProtection";

/**
 * Guards for outbound connections to user-supplied servers (for example Exchange EWS URLs).
 * Unlike `validateUrlForSSRF`, non-public addresses are refused on self-hosted instances too,
 * and the address check happens inside the socket's own lookup, so the address that was
 * checked is the address that is dialed.
 */

function nonPublicHostError(host: string): ErrorWithCode {
  return new ErrorWithCode(ErrorCode.Forbidden, `Connections to non-public host "${host}" are not allowed`);
}

function isNonPublicHost(rawHost: string | null | undefined): boolean {
  if (!rawHost) return true;
  let host = rawHost.trim().toLowerCase().replace(/\.$/, "");
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (!host || host === "localhost" || host.endsWith(".localhost") || isBlockedHostname(host)) return true;
  return isIP(host) !== 0 && isPrivateIP(host);
}

export function assertPublicHost(host: string | null | undefined): void {
  if (isNonPublicHost(host)) throw nonPublicHostError(host ?? "");
}

export function assertPublicHttpUrl(urlString: string): void {
  let url: URL;
  try {
    url = new URL(urlString);
  } catch {
    throw new ErrorWithCode(ErrorCode.BadRequest, "Invalid server URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ErrorWithCode(ErrorCode.BadRequest, "Only HTTP and HTTPS server URLs are allowed");
  }
  assertPublicHost(url.hostname);
}

/**
 * Drop-in `lookup` for sockets: resolves with the same resolver Node uses to connect and
 * fails if any answer is non-public, so a name cannot pass a separate check and then
 * connect to a private address.
 */
export const publicOnlyLookup: LookupFunction = (hostname, options, callback) => {
  dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error, "");
    if (addresses.length === 0 || addresses.some(({ address }) => isPrivateIP(address))) {
      return callback(nonPublicHostError(hostname), "");
    }
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
};

type LookupEntry = { address: string; family: 4 | 6 };

/** `publicOnlyLookup` shaped for axios's `lookup` option; always answers with the full vetted list. */
export function lookupPublicAddresses(
  hostname: string,
  _options: object,
  callback: (error: Error | null, addresses: LookupEntry[]) => void
): void {
  publicOnlyLookup(hostname, { all: true }, (error, addresses) => {
    if (error || !Array.isArray(addresses)) return callback(error ?? nonPublicHostError(hostname), []);
    callback(
      null,
      addresses.map(({ address, family }) => ({ address, family: family === 6 ? 6 : 4 }))
    );
  });
}

type ConnectionOptions = { host?: string | null; hostname?: string | null };
type CreateConnectionCallback = (error: Error | null, socket?: Duplex) => void;
type CreateConnection = (
  options: ConnectionOptions,
  callback?: CreateConnectionCallback
) => Duplex | undefined;

// Node skips `lookup` for IP-literal hosts, so those are refused before the socket is created.
function refuseNonPublicConnections<T extends http.Agent>(agent: T): T {
  const target = agent as T & { createConnection: CreateConnection };
  const createConnection = target.createConnection.bind(agent);
  target.createConnection = (options, callback) => {
    const host = options.hostname ?? options.host;
    if (!isNonPublicHost(host)) return createConnection(options, callback);
    const error = nonPublicHostError(host ?? "");
    if (!callback) throw error;
    callback(error);
    return undefined;
  };
  return agent;
}

let agents: { http: http.Agent; https: https.Agent } | undefined;

export function getPublicOnlyAgents(): { http: http.Agent; https: https.Agent } {
  agents ??= {
    http: refuseNonPublicConnections(new http.Agent({ lookup: publicOnlyLookup })),
    https: refuseNonPublicConnections(new https.Agent({ lookup: publicOnlyLookup })),
  };
  return agents;
}

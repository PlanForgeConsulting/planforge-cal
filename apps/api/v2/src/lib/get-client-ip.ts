import type { Request } from "express";

export function getClientIp(request?: Request): string | undefined {
  const cfConnectingIp = request?.headers?.["cf-connecting-ip"];
  return (Array.isArray(cfConnectingIp) ? cfConnectingIp[0] : cfConnectingIp) ?? request?.ip;
}

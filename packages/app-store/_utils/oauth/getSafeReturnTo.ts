import { getSafeRedirectUrl } from "@calcom/lib/getSafeRedirectUrl";

// getSafeRedirectUrl throws for anything that is not an absolute http(s) URL (e.g. "//host", "\\host",
// " https://host"). Those values must never reach a redirect, so a rejection is treated as "no return address".
export function getSafeReturnTo(returnTo: unknown): string | null {
  if (typeof returnTo !== "string") return null;
  try {
    return getSafeRedirectUrl(returnTo);
  } catch {
    return null;
  }
}

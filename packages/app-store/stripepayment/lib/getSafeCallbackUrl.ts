import { WEBAPP_URL } from "@calcom/lib/constants";

// The premium checkout callback receives the account email and username as query params,
// so it must only ever point at the web app itself, never at WEBSITE_URL/CONSOLE_URL or elsewhere.
export function getSafeCallbackUrl(callbackUrl: unknown): URL {
  const appOrigin = new URL(WEBAPP_URL).origin;
  const fallback = new URL(`${WEBAPP_URL}/`);

  if (typeof callbackUrl !== "string" || !callbackUrl) {
    return fallback;
  }

  let absoluteUrl = callbackUrl;
  if (!/^https?:\/\//i.test(callbackUrl)) {
    absoluteUrl = `${WEBAPP_URL}${callbackUrl}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(absoluteUrl);
  } catch {
    return fallback;
  }

  // Prefixing WEBAPP_URL does not by itself guarantee the origin, e.g. "@evil.example" turns it into userinfo.
  if (parsed.origin !== appOrigin) {
    return fallback;
  }

  parsed.username = "";
  parsed.password = "";
  return parsed;
}

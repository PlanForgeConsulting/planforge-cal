import { createHash, timingSafeEqual } from "node:crypto";
import process from "node:process";

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

// An unset or blank secret must never authorize a request: otherwise an empty `apiKey` or a
// literal `Bearer undefined` header would match it.
function matchesSecret(provided: string | null | undefined, expected: string | undefined): boolean {
  if (!provided || !expected?.trim()) return false;
  return timingSafeEqual(digest(provided), digest(expected));
}

export function isValidCronApiKey(provided: string | null | undefined): boolean {
  return matchesSecret(provided, process.env.CRON_API_KEY);
}

export function isValidCronSecretBearer(authorization: string | null | undefined): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret?.trim()) return false;
  return matchesSecret(authorization, `Bearer ${secret}`);
}

export function isValidCronCredential(provided: string | null | undefined): boolean {
  return isValidCronApiKey(provided) || isValidCronSecretBearer(provided);
}

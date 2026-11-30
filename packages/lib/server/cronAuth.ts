import { createHash, timingSafeEqual } from "node:crypto";
import process from "node:process";

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

// Hashing first gives equal-length buffers, so timingSafeEqual never throws and the
// comparison time does not reveal the configured secret's length.
function safeEqual(provided: string, expected: string): boolean {
  return timingSafeEqual(digest(provided), digest(expected));
}

function getConfiguredSecret(name: "CRON_SECRET" | "CRON_API_KEY"): string | null {
  const value = process.env[name];
  if (!value || value.trim() === "") return null;
  return value;
}

export function isValidCronSecretBearer(authorization: string | null | undefined): boolean {
  const secret = getConfiguredSecret("CRON_SECRET");
  if (!secret || !authorization) return false;
  return safeEqual(authorization, `Bearer ${secret}`);
}

export function isValidCronApiKey(apiKey: string | null | undefined): boolean {
  const key = getConfiguredSecret("CRON_API_KEY");
  if (!key || !apiKey) return false;
  return safeEqual(apiKey, key);
}

export function isValidCronCredential(credential: string | null | undefined): boolean {
  return isValidCronApiKey(credential) || isValidCronSecretBearer(credential);
}

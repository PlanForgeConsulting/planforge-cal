import { createHash, timingSafeEqual } from "node:crypto";

export function isValidVerificationToken(provided: unknown, expected: string): boolean {
  if (typeof provided !== "string" || provided.length === 0 || expected.length === 0) return false;
  // Hashing gives equal-length buffers so the comparison does not leak the expected token's length.
  const providedDigest = createHash("sha256").update(provided).digest();
  const expectedDigest = createHash("sha256").update(expected).digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

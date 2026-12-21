import prisma from "@calcom/prisma";
import type { JWT } from "next-auth/jwt";

/**
 * Session tokens are stateless JWTs, so a password reset can only end existing sessions
 * by rejecting tokens issued before `User.passwordChangedAt`.
 */
export async function isSessionTokenRevoked(token: JWT): Promise<boolean> {
  const userId = Number(token.sub);
  if (!Number.isInteger(userId) || userId <= 0) return false;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { passwordChangedAt: true },
  });
  if (!user?.passwordChangedAt) return false;

  if (typeof token.iat !== "number") return true;
  // `iat` is truncated to whole seconds, so a token from the same second as the change counts as older.
  return token.iat * 1000 <= user.passwordChangedAt.getTime();
}

import dayjs from "@calcom/dayjs";
import type { PrismaClient } from "@calcom/prisma";
import type { AccessScope } from "@calcom/prisma/enums";

interface CreateAccessCodeInput {
  code: string;
  clientId: string;
  userId?: number;
  teamId?: number;
  scopes: AccessScope[];
  codeChallenge?: string;
  codeChallengeMethod?: string;
}

interface CreateRefreshGrantInput {
  id: string;
  clientId: string;
  userId?: number | null;
  teamId?: number | null;
  scopes: AccessScope[];
  currentTokenId: string;
  expiresAt: Date;
}

export class AccessCodeRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async create(input: CreateAccessCodeInput): Promise<void> {
    await this.prisma.accessCode.create({
      data: {
        code: input.code,
        clientId: input.clientId,
        userId: input.userId,
        teamId: input.teamId,
        expiresAt: dayjs().add(10, "minutes").toDate(),
        scopes: input.scopes,
        codeChallenge: input.codeChallenge,
        codeChallengeMethod: input.codeChallengeMethod,
      },
    });
  }

  async findValidCode(code: string, clientId: string) {
    return this.prisma.accessCode.findFirst({
      where: {
        code,
        clientId,
        expiresAt: {
          gt: new Date(),
        },
      },
      select: {
        userId: true,
        teamId: true,
        scopes: true,
        codeChallenge: true,
        codeChallengeMethod: true,
      },
    });
  }

  async createRefreshGrant(input: CreateRefreshGrantInput): Promise<void> {
    await this.prisma.oAuthRefreshGrant.create({
      data: {
        id: input.id,
        clientId: input.clientId,
        userId: input.userId ?? null,
        teamId: input.teamId ?? null,
        scopes: input.scopes,
        currentTokenId: input.currentTokenId,
        expiresAt: input.expiresAt,
      },
    });
  }

  async findRefreshGrant(id: string, clientId: string) {
    return this.prisma.oAuthRefreshGrant.findFirst({
      where: { id, clientId },
      select: {
        id: true,
        userId: true,
        teamId: true,
        scopes: true,
        expiresAt: true,
        revokedAt: true,
      },
    });
  }

  /**
   * Compare-and-swap on currentTokenId so only one caller can rotate a given refresh token.
   * Returns false when the presented token was already rotated, or the grant is revoked or expired.
   */
  async rotateRefreshGrant(input: {
    id: string;
    clientId: string;
    presentedTokenId: string;
    nextTokenId: string;
  }): Promise<boolean> {
    const { count } = await this.prisma.oAuthRefreshGrant.updateMany({
      where: {
        id: input.id,
        clientId: input.clientId,
        currentTokenId: input.presentedTokenId,
        revokedAt: null,
        expiresAt: { gt: new Date() },
      },
      data: { currentTokenId: input.nextTokenId },
    });
    return count === 1;
  }

  async revokeRefreshGrant(id: string, clientId: string): Promise<void> {
    await this.prisma.oAuthRefreshGrant.updateMany({
      where: { id, clientId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  async deleteExpiredAndUsedCodes(code: string, clientId: string) {
    await this.prisma.accessCode.deleteMany({
      where: {
        OR: [
          {
            expiresAt: {
              lt: new Date(),
            },
          },
          {
            code,
            clientId,
          },
        ],
      },
    });
  }
}

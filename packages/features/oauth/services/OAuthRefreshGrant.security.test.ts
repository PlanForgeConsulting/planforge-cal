import prismock from "@calcom/testing/lib/__mocks__/prisma";
import { createHash, randomBytes } from "node:crypto";
import isAuthorized from "@calcom/features/auth/lib/oAuthAuthorization";
import { AccessCodeRepository } from "@calcom/features/oauth/repositories/AccessCodeRepository";
import { OAuthClientRepository } from "@calcom/features/oauth/repositories/OAuthClientRepository";
import { type OAuth2Tokens, OAuthService } from "@calcom/features/oauth/services/OAuthService";
import { generateSecret } from "@calcom/features/oauth/utils/generateSecret";
import { AccessScope, OAuthClientStatus, OAuthClientType } from "@calcom/prisma/enums";
import { POST as refreshAccessTokenRoute } from "app/api/auth/oauth/refreshToken/route";
import jwt from "jsonwebtoken";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const REDIRECT_URI = "https://app.example.com/callback";
const ENCRYPTION_KEY_PLACEHOLDER = "test-encryption-key";

type ClientKind = "PUBLIC" | "CONFIDENTIAL";

type IssuedGrant = {
  service: OAuthService;
  clientId: string;
  resourceOwnerId: number;
  clientSecret?: string;
  tokens: OAuth2Tokens;
};

function codeChallengeFor(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function refreshTokenExpiresAtMs(refreshToken: string): number {
  const decoded = jwt.decode(refreshToken);
  if (!decoded || typeof decoded === "string" || typeof decoded.exp !== "number") {
    throw new Error("issued refresh token is missing an expiry");
  }
  return decoded.exp * 1000;
}

async function accountIdForAccessToken(accessToken: string | undefined): Promise<number | null> {
  if (!accessToken) return null;
  const account = await isAuthorized(accessToken, ["READ_PROFILE"]);
  if (!account || account.isTeam) return null;
  return account.id;
}

async function tryRefresh(
  service: OAuthService,
  clientId: string,
  refreshToken: string,
  clientSecret?: string
): Promise<OAuth2Tokens | null> {
  try {
    return await service.refreshAccessToken(clientId, refreshToken, clientSecret);
  } catch {
    return null;
  }
}

async function issueGrant(kind: ClientKind): Promise<IssuedGrant> {
  const developer = await prismock.user.create({
    data: {
      email: `developer-${kind.toLowerCase()}@example.com`,
      username: `developer-${kind.toLowerCase()}`,
      name: "App developer",
    },
  });
  const resourceOwner = await prismock.user.create({
    data: {
      email: `owner-${kind.toLowerCase()}@example.com`,
      username: `owner-${kind.toLowerCase()}`,
      name: "Resource owner",
    },
  });

  const clientId = `client-${kind.toLowerCase()}`;
  let clientSecret: string | undefined;
  let storedSecret: string | null = null;
  let clientType = OAuthClientType.CONFIDENTIAL;
  if (kind === "PUBLIC") {
    clientType = OAuthClientType.PUBLIC;
  }
  if (kind === "CONFIDENTIAL") {
    const [hashed, plain] = generateSecret("placeholder-client-secret");
    clientSecret = plain;
    storedSecret = hashed;
  }

  await prismock.oAuthClient.create({
    data: {
      clientId,
      redirectUri: REDIRECT_URI,
      name: "Third-party app",
      clientType,
      clientSecret: storedSecret,
      status: OAuthClientStatus.APPROVED,
      user: { connect: { id: developer.id } },
    },
  });

  const service = new OAuthService({
    oAuthClientRepository: new OAuthClientRepository(prismock),
    accessCodeRepository: new AccessCodeRepository(prismock),
  });

  let codeVerifier: string | undefined;
  let codeChallenge: string | undefined;
  let codeChallengeMethod: string | undefined;
  if (kind === "PUBLIC") {
    codeVerifier = randomBytes(32).toString("base64url");
    codeChallenge = codeChallengeFor(codeVerifier);
    codeChallengeMethod = "S256";
  }
  const { authorizationCode } = await service.generateAuthorizationCode(
    clientId,
    resourceOwner.id,
    REDIRECT_URI,
    [AccessScope.READ_PROFILE],
    undefined,
    undefined,
    codeChallenge,
    codeChallengeMethod
  );

  const tokens = await service.exchangeCodeForTokens(
    clientId,
    authorizationCode,
    clientSecret,
    REDIRECT_URI,
    codeVerifier
  );

  return {
    service,
    clientId,
    resourceOwnerId: resourceOwner.id,
    clientSecret,
    tokens,
  };
}

async function postRefresh(input: {
  clientId: string;
  refreshToken?: string;
  clientSecret?: string;
  authorizationHeader?: string;
}): Promise<{ accessToken?: string; refreshToken?: string }> {
  const params = new URLSearchParams({
    client_id: input.clientId,
    grant_type: "refresh_token",
  });
  if (input.refreshToken) {
    params.set("refresh_token", input.refreshToken);
  }
  if (input.clientSecret) {
    params.set("client_secret", input.clientSecret);
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
  };
  if (input.authorizationHeader) {
    headers.Authorization = input.authorizationHeader;
  }

  const request = new NextRequest("http://localhost/api/auth/oauth/refreshToken", {
    method: "POST",
    body: params.toString(),
    headers,
  });
  const response = await refreshAccessTokenRoute(request, { params: Promise.resolve({}) });
  const body = (await response.json()) as { access_token?: string; refresh_token?: string };
  return { accessToken: body.access_token, refreshToken: body.refresh_token };
}

describe.each(["PUBLIC", "CONFIDENTIAL"] as const)("%s OAuth refresh grants", (kind) => {
  beforeEach(() => {
    vi.stubEnv("CALENDSO_ENCRYPTION_KEY", ENCRYPTION_KEY_PLACEHOLDER);
  });

  it("accepts one refresh and authorizes the resource owner", async () => {
    const grant = await issueGrant(kind);
    const refreshed = await grant.service.refreshAccessToken(
      grant.clientId,
      grant.tokens.refreshToken,
      grant.clientSecret
    );

    expect(await accountIdForAccessToken(refreshed.accessToken)).toBe(grant.resourceOwnerId);
  });

  it("does not authorize the resource owner when a presented refresh token is used again", async () => {
    const grant = await issueGrant(kind);
    const refreshed = await grant.service.refreshAccessToken(
      grant.clientId,
      grant.tokens.refreshToken,
      grant.clientSecret
    );
    expect(await accountIdForAccessToken(refreshed.accessToken)).toBe(grant.resourceOwnerId);

    const replayed = await tryRefresh(
      grant.service,
      grant.clientId,
      grant.tokens.refreshToken,
      grant.clientSecret
    );
    const replayedAccountId = await accountIdForAccessToken(replayed?.accessToken);

    expect(replayedAccountId).not.toBe(grant.resourceOwnerId);
  });

  it("does not authorize the resource owner from a refresh made after the original grant expiry", async () => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-01-01T00:00:00.000Z"),
    });
    try {
      const grant = await issueGrant(kind);
      const originalExpiryMs = refreshTokenExpiresAtMs(grant.tokens.refreshToken);

      vi.setSystemTime(new Date(originalExpiryMs - 60_000));
      const refreshed = await grant.service.refreshAccessToken(
        grant.clientId,
        grant.tokens.refreshToken,
        grant.clientSecret
      );
      expect(await accountIdForAccessToken(refreshed.accessToken)).toBe(grant.resourceOwnerId);

      vi.setSystemTime(new Date(originalExpiryMs + 60_000));
      const extended = await tryRefresh(
        grant.service,
        grant.clientId,
        refreshed.refreshToken,
        grant.clientSecret
      );
      const extendedAccountId = await accountIdForAccessToken(extended?.accessToken);

      expect(extendedAccountId).not.toBe(grant.resourceOwnerId);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not authorize the resource owner from two simultaneous uses of one refresh token", async () => {
    const grant = await issueGrant(kind);
    const results = await Promise.all([
      tryRefresh(grant.service, grant.clientId, grant.tokens.refreshToken, grant.clientSecret),
      tryRefresh(grant.service, grant.clientId, grant.tokens.refreshToken, grant.clientSecret),
    ]);

    const authorizedOwnerIds: number[] = [];
    for (const result of results) {
      if (!result) continue;
      const accountId = await accountIdForAccessToken(result.accessToken);
      if (accountId === grant.resourceOwnerId) {
        authorizedOwnerIds.push(accountId);
      }
    }

    expect(authorizedOwnerIds.length).toBeLessThan(2);
  });
});

describe("POST /api/auth/oauth/refreshToken", () => {
  beforeEach(() => {
    vi.stubEnv("CALENDSO_ENCRYPTION_KEY", ENCRYPTION_KEY_PLACEHOLDER);
  });

  it("does not authorize the resource owner when a public client replays a refresh token in the form body", async () => {
    const grant = await issueGrant("PUBLIC");
    const first = await postRefresh({
      clientId: grant.clientId,
      refreshToken: grant.tokens.refreshToken,
    });
    expect(first.accessToken).toBeTruthy();
    expect(await accountIdForAccessToken(first.accessToken ?? "")).toBe(grant.resourceOwnerId);

    const replay = await postRefresh({
      clientId: grant.clientId,
      refreshToken: grant.tokens.refreshToken,
    });
    const replayedAccountId = await accountIdForAccessToken(replay.accessToken);

    expect(replayedAccountId).not.toBe(grant.resourceOwnerId);
  });

  it("does not authorize the resource owner when a public client replays a refresh token in the authorization header", async () => {
    const grant = await issueGrant("PUBLIC");
    const first = await postRefresh({
      clientId: grant.clientId,
      authorizationHeader: `Bearer ${grant.tokens.refreshToken}`,
    });
    expect(await accountIdForAccessToken(first.accessToken ?? "")).toBe(grant.resourceOwnerId);

    const replay = await postRefresh({
      clientId: grant.clientId,
      authorizationHeader: `Bearer ${grant.tokens.refreshToken}`,
    });
    const replayedAccountId = await accountIdForAccessToken(replay.accessToken);

    expect(replayedAccountId).not.toBe(grant.resourceOwnerId);
  });

  it("does not authorize the resource owner when the refresh route is called after the original grant expiry", async () => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: new Date("2026-01-01T00:00:00.000Z"),
    });
    try {
      const grant = await issueGrant("PUBLIC");
      const originalExpiryMs = refreshTokenExpiresAtMs(grant.tokens.refreshToken);

      vi.setSystemTime(new Date(originalExpiryMs - 60_000));
      const refreshed = await postRefresh({
        clientId: grant.clientId,
        refreshToken: grant.tokens.refreshToken,
      });
      expect(await accountIdForAccessToken(refreshed.accessToken ?? "")).toBe(grant.resourceOwnerId);

      vi.setSystemTime(new Date(originalExpiryMs + 60_000));
      const extended = await postRefresh({
        clientId: grant.clientId,
        refreshToken: refreshed.refreshToken ?? "",
      });
      const extendedAccountId = await accountIdForAccessToken(extended.accessToken);

      expect(extendedAccountId).not.toBe(grant.resourceOwnerId);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not authorize the resource owner when a confidential client replays a refresh token", async () => {
    const grant = await issueGrant("CONFIDENTIAL");
    const first = await postRefresh({
      clientId: grant.clientId,
      refreshToken: grant.tokens.refreshToken,
      clientSecret: grant.clientSecret,
    });
    expect(await accountIdForAccessToken(first.accessToken ?? "")).toBe(grant.resourceOwnerId);

    const replay = await postRefresh({
      clientId: grant.clientId,
      refreshToken: grant.tokens.refreshToken,
      clientSecret: grant.clientSecret,
    });
    const replayedAccountId = await accountIdForAccessToken(replay.accessToken);

    expect(replayedAccountId).not.toBe(grant.resourceOwnerId);
  });
});

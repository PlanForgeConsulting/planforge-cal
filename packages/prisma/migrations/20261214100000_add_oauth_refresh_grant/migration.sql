-- CreateTable
CREATE TABLE "public"."OAuthRefreshGrant" (
    "id" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "userId" INTEGER,
    "teamId" INTEGER,
    "scopes" "public"."AccessScope"[],
    "currentTokenId" TEXT NOT NULL,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OAuthRefreshGrant_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OAuthRefreshGrant_clientId_idx" ON "public"."OAuthRefreshGrant"("clientId");

-- CreateIndex
CREATE INDEX "OAuthRefreshGrant_userId_idx" ON "public"."OAuthRefreshGrant"("userId");

-- CreateIndex
CREATE INDEX "OAuthRefreshGrant_teamId_idx" ON "public"."OAuthRefreshGrant"("teamId");

-- AddForeignKey
ALTER TABLE "public"."OAuthRefreshGrant" ADD CONSTRAINT "OAuthRefreshGrant_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "public"."OAuthClient"("clientId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."OAuthRefreshGrant" ADD CONSTRAINT "OAuthRefreshGrant_userId_fkey" FOREIGN KEY ("userId") REFERENCES "public"."users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "public"."OAuthRefreshGrant" ADD CONSTRAINT "OAuthRefreshGrant_teamId_fkey" FOREIGN KEY ("teamId") REFERENCES "public"."Team"("id") ON DELETE CASCADE ON UPDATE CASCADE;

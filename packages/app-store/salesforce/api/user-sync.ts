import { createHmac, timingSafeEqual } from "node:crypto";
import process from "node:process";
import { CredentialRepository } from "@calcom/features/credentials/repositories/CredentialRepository";
import { UserRepository } from "@calcom/features/users/repositories/UserRepository";
import logger from "@calcom/lib/logger";
import { prisma } from "@calcom/prisma";
import type { NextApiRequest, NextApiResponse } from "next";

const log = logger.getSubLogger({ prefix: ["[salesforce/user-sync]"] });

const SALESFORCE_USER_SYNC_TOKEN_HEADER = "x-cal-salesforce-sync-token";

/**
 * Each connected Salesforce org gets its own token so that a token can only ever
 * speak for the org it was issued to; the org id it is bound to is later required
 * to match the org stored on the credential that the request resolves to.
 */
function computeSalesforceUserSyncToken({ secret, orgId }: { secret: string; orgId: string }): string {
  return createHmac("sha256", secret).update(orgId).digest("hex");
}

function isAuthorizedForOrg(req: NextApiRequest, orgId: string): boolean {
  const secret = process.env.SALESFORCE_USER_SYNC_SECRET;
  if (!secret) return false;

  const providedToken = req.headers?.[SALESFORCE_USER_SYNC_TOKEN_HEADER];
  if (typeof providedToken !== "string" || !providedToken) return false;

  const expected = Buffer.from(computeSalesforceUserSyncToken({ secret, orgId }));
  const provided = Buffer.from(providedToken);
  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

// Every check after authentication fails the same way so the response never reveals
// which of instance, org, or team membership did not match.
function rejectInvalidRequest(res: NextApiResponse) {
  return res.status(400).json({ error: "Invalid request" });
}

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  const { instanceUrl, orgId: sfdcOrgId, salesforceUserId, email, changedFields, timestamp } = req.body ?? {};

  if (typeof sfdcOrgId !== "string" || !sfdcOrgId || !isAuthorizedForOrg(req, sfdcOrgId)) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  if (typeof instanceUrl !== "string" || !instanceUrl || typeof email !== "string" || !email) {
    return rejectInvalidRequest(res);
  }

  log.info("Received user sync request", {
    instanceUrl,
    sfdcOrgId,
    salesforceUserId,
    email,
    changedFields,
    timestamp,
  });

  const credentialRepository = new CredentialRepository(prisma);
  const credential = await credentialRepository.findByAppIdAndKeyValue({
    appId: "salesforce",
    keyPath: ["instance_url"],
    value: instanceUrl,
    keyFields: ["id"],
  });

  if (!credential) {
    log.error(`No credential found for ${instanceUrl}`);
    return rejectInvalidRequest(res);
  }

  if (!credential.teamId) {
    log.error(`Missing teamId for credential ${credential.id}`);
    return rejectInvalidRequest(res);
  }

  const salesforceCredentialId = (credential.key as { id?: string } | null)?.id;

  if (!salesforceCredentialId) {
    log.error(`Missing SFDC id for credential ${credential.id}`);
    return rejectInvalidRequest(res);
  }

  let storedSfdcOrgId: string | undefined;
  try {
    storedSfdcOrgId = new URL(salesforceCredentialId).pathname.split("/")[2];
  } catch {
    log.error(`Invalid SFDC credential URL format for credential ${credential.id}`);
    return rejectInvalidRequest(res);
  }

  if (storedSfdcOrgId !== sfdcOrgId) {
    log.error(`Mismatched orgId ${sfdcOrgId} for credential ${credential.id}`);
    return rejectInvalidRequest(res);
  }

  const userRepository = new UserRepository(prisma);
  const user = await userRepository.findByEmailAndTeamId({
    email,
    teamId: credential.teamId,
  });

  if (!user) {
    log.error(`User not found for email ${email} and teamId ${credential.teamId}`);
    return rejectInvalidRequest(res);
  }

  return res.status(200).json({ success: true });
}

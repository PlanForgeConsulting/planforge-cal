import { FeaturesRepository } from "@calcom/features/flags/features.repository";
import prisma from "@calcom/prisma";
import { IdentityProvider } from "@calcom/prisma/enums";

/**
 * Password (CAL) accounts are created for any email a caller submits, so until the mailbox owner
 * redeems the verification link the account must not be usable. Accounts from an external IdP
 * prove the email through that IdP instead.
 */
export async function isEmailVerificationPending(user: {
  emailVerified: Date | null;
  identityProvider: IdentityProvider;
}): Promise<boolean> {
  if (user.emailVerified || user.identityProvider !== IdentityProvider.CAL) return false;
  const featuresRepository = new FeaturesRepository(prisma);
  return featuresRepository.checkIfFeatureIsEnabledGlobally("email-verification");
}

import {
  isExperimentalFingerprint,
  isNoLatticesIdentity,
  NO_LATTICES_IDENTITY_REQUIRED,
  TEST_MAIL_DOMAIN,
} from "../../common/NoLattices.ts";
import type { IdentityRow } from "../types.ts";

export function experimentalHqcRegistrationEnabled(): boolean {
  return (Deno.env.get("EBP_ENABLE_HQC") ?? "true").toLowerCase() === "true";
}

export function mailboxIdentityPolicyError(
  identity: IdentityRow,
  domain: string,
  requireNoLattices: boolean,
): string | undefined {
  if (
    !requireNoLattices && identity.encryption_key_type !== "hqc" &&
    !isExperimentalFingerprint(identity.fingerprint)
  ) return;
  if (!experimentalHqcRegistrationEnabled()) {
    return "Experimental HQC is disabled on this server.";
  }
  if (domain !== TEST_MAIL_DOMAIN) {
    return "Experimental identities can only register @test.pqpost.com mailboxes.";
  }
  if (
    !isNoLatticesIdentity({
      signingKeyType: identity.signing_key_type,
      encryptionKeyType: identity.encryption_key_type,
      encryptionKeyDetails: identity.encryption_key_details,
      fingerprint: identity.fingerprint,
    })
  ) return NO_LATTICES_IDENTITY_REQUIRED;
}

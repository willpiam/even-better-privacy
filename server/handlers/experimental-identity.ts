import {
  HQC_IDENTITY_REQUIRED,
  HQC_TEST_DOMAIN_REQUIRED,
  isExperimentalFingerprint,
  isExperimentalHqcIdentity,
  TEST_MAIL_DOMAIN,
} from "../../common/NoLattices.ts";
import type { IdentityRow } from "../types.ts";

export function experimentalHqcRegistrationEnabled(): boolean {
  return (Deno.env.get("EBP_ENABLE_HQC") ?? "true").toLowerCase() === "true";
}

export function mailboxIdentityPolicyError(
  identity: IdentityRow,
  domain: string,
  requireHqc: boolean,
): string | undefined {
  if (
    !requireHqc && identity.encryption_key_type !== "hqc" &&
    !isExperimentalFingerprint(identity.fingerprint)
  ) return;
  if (!experimentalHqcRegistrationEnabled()) {
    return "Experimental HQC is disabled on this server.";
  }
  if (domain !== TEST_MAIL_DOMAIN) {
    return HQC_TEST_DOMAIN_REQUIRED;
  }
  if (
    !isExperimentalHqcIdentity({
      encryptionKeyType: identity.encryption_key_type,
      encryptionKeyDetails: identity.encryption_key_details,
      fingerprint: identity.fingerprint,
    })
  ) return HQC_IDENTITY_REQUIRED;
}

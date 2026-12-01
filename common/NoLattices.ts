import { HQC_VARIANT } from "../core/KemProfiles.ts";

export const NO_LATTICES_PROFILE = "sphincs-hqc";
export const NO_LATTICES_MAIL_MODE = "no-lattices";
export const MAIL_MODE_HEADER = "x-ebp-mail-mode";
export const TEST_MAIL_DOMAIN = "test.pqpost.com";
export const NO_LATTICES_IDENTITY_REQUIRED =
  "No lattices - experimental requires a SPHINCS+ and HQC-5 identity.";
export const HQC_IDENTITY_REQUIRED =
  "Experimental signup requires an HQC-5 identity with an ebp_test fingerprint.";
export const HQC_TEST_DOMAIN_REQUIRED =
  "Experimental identities can only register @test.pqpost.com mailboxes.";

export function hasNoLatticesKeyTypes(
  signing: unknown,
  encryption: unknown,
): boolean {
  return signing === "sphincs" && encryption === "hqc";
}

export function isExperimentalFingerprint(fingerprint: string): boolean {
  return fingerprint.startsWith("ebp_test");
}

export function isExperimentalHqcIdentity(identity: {
  encryptionKeyType: unknown;
  encryptionKeyDetails?: { variant?: unknown } | null;
  fingerprint: string;
}): boolean {
  return identity.encryptionKeyType === "hqc" &&
    identity.encryptionKeyDetails?.variant === HQC_VARIANT &&
    isExperimentalFingerprint(identity.fingerprint);
}

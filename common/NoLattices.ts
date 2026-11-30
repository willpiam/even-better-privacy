import { HQC_VARIANT } from "../core/KemProfiles.ts";

export const NO_LATTICES_PROFILE = "sphincs-hqc";
export const NO_LATTICES_MAIL_MODE = "no-lattices";
export const MAIL_MODE_HEADER = "x-ebp-mail-mode";
export const TEST_MAIL_DOMAIN = "test.pqpost.com";
export const NO_LATTICES_FINGERPRINT_PREFIX = "ebp_testsh1";
export const NO_LATTICES_IDENTITY_REQUIRED =
  "No lattices - experimental requires a SPHINCS+ and HQC-5 identity.";

export function hasNoLatticesKeyTypes(
  signing: unknown,
  encryption: unknown,
): boolean {
  return signing === "sphincs" && encryption === "hqc";
}

export function isExperimentalFingerprint(fingerprint: string): boolean {
  return fingerprint.startsWith("ebp_test");
}

export function isNoLatticesIdentity(identity: {
  signingKeyType: unknown;
  encryptionKeyType: unknown;
  encryptionKeyDetails?: { variant?: unknown } | null;
  fingerprint: string;
}): boolean {
  return hasNoLatticesKeyTypes(
    identity.signingKeyType,
    identity.encryptionKeyType,
  ) &&
    identity.encryptionKeyDetails?.variant === HQC_VARIANT &&
    identity.fingerprint.startsWith(NO_LATTICES_FINGERPRINT_PREFIX);
}

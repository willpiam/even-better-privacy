import type { EncryptionKeyOptions } from "./Keys.ts";

export const HQC_VARIANT = "hqc_5_v5_1";
export const HQC_SEED_LENGTH = 32;
export const HQC_PUBLIC_KEY_LENGTH = 7237;
export const HQC_CIPHERTEXT_LENGTH = 14421;

const kyberProfiles = {
  ml_kem512: {
    publicKeyLength: 800,
    ciphertextLength: 768,
    secretKeyLength: 1632,
  },
  ml_kem768: {
    publicKeyLength: 1184,
    ciphertextLength: 1088,
    secretKeyLength: 2400,
  },
  ml_kem1024: {
    publicKeyLength: 1568,
    ciphertextLength: 1568,
    secretKeyLength: 3168,
  },
} as const;

export const KYBER_VARIANTS = Object.keys(kyberProfiles);

export function isEncryptionKeyType(
  value: unknown,
): value is EncryptionKeyOptions {
  return value === "kyber" || value === "hqc";
}

export function defaultKemVariant(type: EncryptionKeyOptions): string {
  return type === "hqc" ? HQC_VARIANT : "ml_kem1024";
}

export function kemProfile(type: EncryptionKeyOptions, variant: unknown) {
  if (type === "hqc" && variant === HQC_VARIANT) {
    return {
      publicKeyLength: HQC_PUBLIC_KEY_LENGTH,
      ciphertextLength: HQC_CIPHERTEXT_LENGTH,
      secretKeyLength: HQC_SEED_LENGTH,
    };
  }
  if (
    type === "kyber" && typeof variant === "string" &&
    Object.hasOwn(kyberProfiles, variant)
  ) {
    return kyberProfiles[variant as keyof typeof kyberProfiles];
  }
  throw new Error(
    `Invalid ${type === "hqc" ? "HQC" : "Kyber"} KEM variant: ${variant}`,
  );
}

export function isValidKemPublicKey(
  type: EncryptionKeyOptions,
  variant: unknown,
  publicKey: Uint8Array,
): boolean {
  return publicKey.length === kemProfile(type, variant).publicKeyLength &&
    (type !== "hqc" || (publicKey[publicKey.length - 1] & 0xe0) === 0);
}

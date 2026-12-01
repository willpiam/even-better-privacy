import type { EncryptionKeyOptions } from "./Keys.ts";

export const HQC_VARIANT = "hqc_5_v5_1";
export const HQC_SEED_LENGTH = 32;
export const HQC_PUBLIC_KEY_LENGTH = 7237;
export const HQC_CIPHERTEXT_LENGTH = 14421;

export const FRODOKEM_VARIANT = "frodokem_1344_shake";
export const FRODOKEM_SEED_LENGTH = 112;
export const FRODOKEM_PUBLIC_KEY_LENGTH = 21520;
export const FRODOKEM_SECRET_KEY_LENGTH = 43088;
export const FRODOKEM_CIPHERTEXT_LENGTH = 21696;

const fixedProfiles = {
  hqc: {
    variant: HQC_VARIANT,
    publicKeyLength: HQC_PUBLIC_KEY_LENGTH,
    ciphertextLength: HQC_CIPHERTEXT_LENGTH,
    secretKeyLength: HQC_SEED_LENGTH,
  },
  frodokem: {
    variant: FRODOKEM_VARIANT,
    publicKeyLength: FRODOKEM_PUBLIC_KEY_LENGTH,
    ciphertextLength: FRODOKEM_CIPHERTEXT_LENGTH,
    secretKeyLength: FRODOKEM_SECRET_KEY_LENGTH,
  },
} as const;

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
  return value === "kyber" || value === "hqc" || value === "frodokem";
}

export function defaultKemVariant(type: EncryptionKeyOptions): string {
  return type === "kyber" ? "ml_kem1024" : fixedProfiles[type].variant;
}

export function kemProfile(type: EncryptionKeyOptions, variant: unknown) {
  if (type === "kyber") {
    if (typeof variant === "string" && Object.hasOwn(kyberProfiles, variant)) {
      return kyberProfiles[variant as keyof typeof kyberProfiles];
    }
  } else if (type === "hqc" || type === "frodokem") {
    const profile = fixedProfiles[type];
    if (variant === profile.variant) return profile;
  }
  const algorithm = { kyber: "Kyber", hqc: "HQC", frodokem: "FrodoKEM" }[type];
  throw new Error(
    `Invalid ${algorithm ?? "unknown"} KEM variant: ${variant}`,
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

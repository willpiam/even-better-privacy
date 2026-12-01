import type { ExternalIdentity } from "./ExternalIdentity.ts";
import { computeExternalFingerprint } from "./Fingerprint.ts";
import { base64ToBytes, bytesToBase64 } from "./Base64.ts";
import { hexToBytes } from "./Hex.ts";
import {
  defaultKemVariant,
  isEncryptionKeyType,
  isValidKemPublicKey,
} from "./KemProfiles.ts";

export function externalIdentityFromEmbeddedRecord(
  record: Record<string, unknown>,
  expectedSenderFingerprint?: string,
): ExternalIdentity | null {
  if (
    (record.signingKeyType !== undefined &&
      record.signingKeyType !== "dilithium" &&
      record.signingKeyType !== "sphincs") ||
    (record.encryptionKeyType !== undefined &&
      !isEncryptionKeyType(record.encryptionKeyType)) ||
    (record.fingerprint !== undefined && typeof record.fingerprint !== "string")
  ) return null;
  const signingKey = typeof record.signingKey === "string"
    ? record.signingKey
    : undefined;
  const encryptionKey = typeof record.encryptionKey === "string"
    ? record.encryptionKey
    : undefined;
  if (!signingKey || !encryptionKey) {
    return null;
  }

  const signingKeyType = record.signingKeyType === "sphincs"
    ? "sphincs" as const
    : "dilithium" as const;
  const encryptionKeyType = isEncryptionKeyType(record.encryptionKeyType)
    ? record.encryptionKeyType
    : "kyber";
  if (encryptionKeyType !== "kyber" && !record.encryptionKeyDetails) {
    return null;
  }
  const ext: ExternalIdentity = {
    fingerprint: typeof record.fingerprint === "string"
      ? record.fingerprint
      : "",
    signingKeyType,
    encryptionKeyType,
    signingKey,
    encryptionKey,
    signingKeyDetails: (record.signingKeyDetails as ExternalIdentity[
      "signingKeyDetails"
    ]) ?? {
      variant: signingKeyType === "sphincs" ? "slh_dsa_sha2_256s" : "ml_dsa87",
    },
    encryptionKeyDetails: (record.encryptionKeyDetails as ExternalIdentity[
      "encryptionKeyDetails"
    ]) ?? { variant: defaultKemVariant(encryptionKeyType) },
    details: (record.details as ExternalIdentity["details"]) ?? {},
    detailsMeta: (record.detailsMeta as ExternalIdentity["detailsMeta"]) ?? {},
  };

  const signSizes: Record<string, number> = {
    ml_dsa44: 1312,
    ml_dsa65: 1952,
    ml_dsa87: 2592,
  };
  for (const hash of ["sha2", "shake"]) {
    for (const size of [128, 192, 256]) {
      for (const mode of ["f", "s"]) {
        signSizes[`slh_dsa_${hash}_${size}${mode}`] = size / 4;
      }
    }
  }
  try {
    const signVariant = ext.signingKeyDetails?.variant ?? "";
    const kemVariant = ext.encryptionKeyDetails?.variant ?? "";
    const signingBytes = base64ToBytes(signingKey);
    if (
      !signVariant.startsWith(
        signingKeyType === "sphincs" ? "slh_dsa_" : "ml_dsa",
      ) ||
      signingBytes.length !== signSizes[signVariant] ||
      bytesToBase64(signingBytes) !== signingKey ||
      !isValidKemPublicKey(
        encryptionKeyType,
        kemVariant,
        hexToBytes(encryptionKey),
      )
    ) return null;
  } catch {
    return null;
  }

  const computed = computeExternalFingerprint(ext);
  if (!computed) {
    return null;
  }
  if (ext.fingerprint && ext.fingerprint !== computed) return null;
  if (expectedSenderFingerprint && computed !== expectedSenderFingerprint) {
    return null;
  }
  ext.fingerprint = computed;
  return ext;
}

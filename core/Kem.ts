import { gcm } from "@noble/ciphers/aes";
import { sha256 } from "@noble/hashes/sha2";
import { randomBytes } from "@noble/hashes/utils";
import * as kyber from "@noble/post-quantum/ml-kem";
import type { ExternalIdentity } from "./ExternalIdentity.ts";
import { computeExternalFingerprint } from "./Fingerprint.ts";
import { frodoKem1344Shake } from "./FrodoKem.ts";
import { concatBytes, hexToBytes, toHex } from "./Hex.ts";
import { requireExperimentalHqc } from "./Hqc.ts";
import {
  defaultKemVariant,
  isValidKemPublicKey,
  kemProfile,
} from "./KemProfiles.ts";
import { AsymmetricEncryptionKey, type EncryptionKeyOptions } from "./Keys.ts";
import { getNativePqBackend } from "./NativePq.ts";
import { parseStrictJson } from "./StrictJson.ts";

const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;

type KemKeys = { publicKey: Uint8Array; secretKey: Uint8Array };

function standardKem(
  type: Exclude<EncryptionKeyOptions, "hqc">,
  variant: string,
) {
  if (type === "frodokem") return frodoKem1344Shake;
  return kyber[variant as "ml_kem512" | "ml_kem768" | "ml_kem1024"];
}

export function generateKemKeys(
  type: EncryptionKeyOptions,
  variant: string,
  seed?: Uint8Array,
): KemKeys {
  kemProfile(type, variant);
  if (type === "kyber") {
    const nativeKeygen = getNativePqBackend()?.mlKemKeygen;
    if (nativeKeygen) return nativeKeygen(variant, seed);
    return standardKem(type, variant).keygen(seed);
  }
  if (type !== "hqc") {
    return standardKem(type, variant).keygen(seed);
  }
  const hqc = requireExperimentalHqc();
  const [publicKey, secretKey] = seed
    ? hqc.deriveKeyPair(seed)
    : hqc.generateKeyPair();
  return { publicKey, secretKey };
}

export function deserializeKemKeys(type: EncryptionKeyOptions, json: string) {
  const data = parseStrictJson(json);
  const variant = data.variant === undefined && type === "kyber"
    ? defaultKemVariant(type)
    : data.variant;
  const profile = kemProfile(type, variant);
  const publicKey = hexToBytes(data.publicKey);
  const secretKey = hexToBytes(data.secretKey);
  if (
    type !== "kyber" &&
    (!isValidKemPublicKey(type, variant, publicKey) ||
      secretKey.length !== profile.secretKeyLength)
  ) {
    throw new Error(`Invalid ${type === "hqc" ? "HQC" : "FrodoKEM"} key`);
  }
  // The expanded FrodoKEM secret key embeds the public key after the 32-byte fallback secret.
  if (
    type === "frodokem" &&
    publicKey.some((byte, index) => byte !== secretKey[32 + index])
  ) {
    throw new Error("FrodoKEM secret key does not match its public key");
  }
  return { variant: variant as string, keys: { publicKey, secretKey } };
}

export class KemEncryptionKey extends AsymmetricEncryptionKey {
  protected constructor(
    readonly type: EncryptionKeyOptions,
    readonly variant: string,
    private readonly keys: KemKeys,
  ) {
    super();
  }

  static create(
    type: EncryptionKeyOptions,
    seed?: Uint8Array,
  ): KemEncryptionKey {
    const variant = defaultKemVariant(type);
    return new KemEncryptionKey(
      type,
      variant,
      generateKemKeys(type, variant, seed),
    );
  }

  static deserialize(
    type: EncryptionKeyOptions,
    json: string,
  ): KemEncryptionKey {
    const { variant, keys } = deserializeKemKeys(type, json);
    return new KemEncryptionKey(type, variant, keys);
  }

  static publicOnly(
    type: EncryptionKeyOptions,
    publicKeyHex: string,
    variant = defaultKemVariant(type),
  ): KemEncryptionKey {
    const publicKey = hexToBytes(publicKeyHex);
    if (!isValidKemPublicKey(type, variant, publicKey)) {
      throw new Error("Invalid KEM public key");
    }
    return new KemEncryptionKey(type, variant, {
      publicKey,
      secretKey: new Uint8Array(),
    });
  }

  static forRecipient(recipient: ExternalIdentity): KemEncryptionKey {
    const type = recipient.encryptionKeyType;
    const variant = recipient.encryptionKeyDetails?.variant;
    // Existing ML-KEM contacts may omit variant metadata.
    if (type !== "kyber") {
      kemProfile(type, variant);
      if (computeExternalFingerprint(recipient) !== recipient.fingerprint) {
        throw new Error(
          `Invalid ${
            type === "hqc" ? "HQC" : "FrodoKEM"
          } recipient fingerprint`,
        );
      }
    }
    return KemEncryptionKey.publicOnly(type, recipient.encryptionKey, variant);
  }

  get publicKey(): string {
    return toHex(this.keys.publicKey);
  }

  get ciphertextLength(): number {
    return kemProfile(this.type, this.variant).ciphertextLength;
  }

  toRawFingerprint(): Uint8Array {
    return sha256(this.keys.publicKey);
  }

  toFingerprint(): string {
    return toHex(this.toRawFingerprint());
  }

  encryptParts(message: string): {
    kemCiphertext: Uint8Array;
    nonce: Uint8Array;
    ciphertext: Uint8Array;
  } {
    const publicKey = this.keys.publicKey;
    let kemCiphertext: Uint8Array;
    let sharedSecret: Uint8Array;
    if (this.type === "hqc") {
      [kemCiphertext, sharedSecret] = requireExperimentalHqc().encap(publicKey);
    } else if (this.type === "kyber" && getNativePqBackend()?.mlKemEncapsulate) {
      const result = getNativePqBackend()!.mlKemEncapsulate!(
        this.variant,
        publicKey,
      );
      kemCiphertext = result.cipherText;
      sharedSecret = result.sharedSecret;
    } else {
      const result = standardKem(this.type, this.variant).encapsulate(
        publicKey,
      );
      kemCiphertext = result.cipherText;
      sharedSecret = result.sharedSecret;
    }
    try {
      const nonce = randomBytes(NONCE_LENGTH);
      const ciphertext = gcm(sharedSecret, nonce).encrypt(
        new TextEncoder().encode(message),
      );
      return { kemCiphertext, nonce, ciphertext };
    } finally {
      sharedSecret.fill(0);
    }
  }

  encrypt(message: string): string {
    const { kemCiphertext, nonce, ciphertext } = this.encryptParts(message);
    return toHex(concatBytes(kemCiphertext, nonce, ciphertext));
  }

  decrypt(ciphertext: string): string {
    const data = hexToBytes(ciphertext);
    const size = this.ciphertextLength;
    if (data.length < size + NONCE_LENGTH + TAG_LENGTH) {
      throw new Error("Invalid KEM ciphertext length");
    }
    const kemCiphertext = data.subarray(0, size);
    const nonce = data.subarray(size, size + NONCE_LENGTH);
    const encrypted = data.subarray(size + NONCE_LENGTH);
    const secretKey = this.keys.secretKey;
    const sharedSecret = this.type === "hqc"
      ? requireExperimentalHqc().decap(kemCiphertext, secretKey)
      : this.type === "kyber" && getNativePqBackend()?.mlKemDecapsulate
      ? getNativePqBackend()!.mlKemDecapsulate!(
        this.variant,
        kemCiphertext,
        secretKey,
      )
      : standardKem(this.type, this.variant).decapsulate(
        kemCiphertext,
        secretKey,
      );
    try {
      return new TextDecoder().decode(
        gcm(sharedSecret, nonce).decrypt(encrypted),
      );
    } finally {
      sharedSecret.fill(0);
    }
  }

  toJSON(): string {
    return JSON.stringify(
      {
        variant: this.variant,
        fingerprint: this.toFingerprint(),
        publicKey: this.publicKey,
        secretKey: toHex(this.keys.secretKey),
      },
      null,
      2,
    );
  }
}

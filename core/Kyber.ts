import type { ExternalIdentity } from "./ExternalIdentity.ts";
import { hexToBytes } from "./Hex.ts";
import {
  deserializeKemKeys,
  generateKemKeys,
  KemEncryptionKey,
} from "./Kem.ts";
import { kemProfile, KYBER_VARIANTS } from "./KemProfiles.ts";

export class KyberEncryptionKey extends KemEncryptionKey {
  constructor(
    variant = "ml_kem1024",
    options?: { seed?: Uint8Array },
    keys?: { publicKey: Uint8Array; secretKey: Uint8Array },
  ) {
    kemProfile("kyber", variant);
    super(
      "kyber",
      variant,
      keys ?? generateKemKeys("kyber", variant, options?.seed),
    );
  }

  static listVariants(): string[] {
    return [...KYBER_VARIANTS];
  }

  static EncryptFor(recipient: ExternalIdentity, message: string): string {
    return KyberEncryptionKey.fromPublicKey(
      recipient.encryptionKey,
      recipient.encryptionKeyDetails?.variant,
    ).encrypt(message);
  }

  static fromJSON(json: string): KyberEncryptionKey {
    const { variant, keys } = deserializeKemKeys("kyber", json);
    return new KyberEncryptionKey(variant, undefined, keys);
  }

  static fromPublicKey(
    publicKey: string,
    variant = "ml_kem1024",
  ): KyberEncryptionKey {
    return new KyberEncryptionKey(variant, undefined, {
      publicKey: hexToBytes(publicKey),
      secretKey: new Uint8Array(),
    });
  }
}

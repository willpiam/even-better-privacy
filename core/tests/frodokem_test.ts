import {
  deepStrictEqual as assertEquals,
  throws as assertThrows,
} from "node:assert/strict";
import { sha256 } from "@noble/hashes/sha2";
import { computeIdentityFingerprint as websiteFingerprint } from "../../website/crypto.js";
import { externalIdentityFromEmbeddedRecord } from "../EmbeddedIdentity.ts";
import {
  decodeFingerprintBech32,
  encodeFingerprintBech32,
  isValidFingerprintBech32,
} from "../Fingerprint.ts";
import { frodoKem1344Shake } from "../FrodoKem.ts";
import { hexToBytes, toHex } from "../Hex.ts";
import { Identity } from "../Identity.ts";
import {
  FRODOKEM_CIPHERTEXT_LENGTH,
  FRODOKEM_VARIANT,
} from "../KemProfiles.ts";

Deno.test("salted FrodoKEM-1344-SHAKE passes the upstream known-answer vector", () => {
  // The two randombytes outputs for count 0 in PQCkemKAT_43088_shake.rsp.
  const keySeed = hexToBytes(
    "7c9935a0b07694aa0c6d10e4db6b1add2fd81a25ccb148032dcd739936737f2d" +
      "b505d7cfad1b497499323c8686325e4792f267aafa3f87ca60d01cb54f29202a3e" +
      "784ccb7ebcdcfd45542b7f6af778742e0f4479175084aa488b3b74340678aa38e" +
      "22e9628b0a161fdeb0bd252173b9c",
  );
  const encapsulationSeed = hexToBytes(
    "9f08587687ff66765c671de73e918d2823ca573ff4e7a31a9160324026e540eacb" +
      "3a04e0d54c75deb9705bfdfbdf935a7528802ee6e5b0c6a73b2b761d9bd0848a" +
      "6e4cf3fc4ca84f14e0331af35bfef41e42b13a6dae6df937f738c1857ba1ca",
  );
  const { publicKey, secretKey } = frodoKem1344Shake.keygen(keySeed);
  assertEquals(
    toHex(sha256(publicKey)),
    "974d5514fb13114bb667527e84090b6de0dfeea01435c60a3edc570d331a5bd6",
  );
  assertEquals(
    toHex(sha256(secretKey)),
    "02d4f71096b36f46a903f77fcc9b7764366d9a8f84f06c9f86c464cf69526d8f",
  );
  const { cipherText, sharedSecret } = frodoKem1344Shake.encapsulate(
    publicKey,
    encapsulationSeed,
  );
  assertEquals(
    toHex(sha256(cipherText)),
    "aa07799759e87ad1d080b2d1eb31d11e3ef93e665df9a8bae5027f4e40fc7a46",
  );
  assertEquals(
    toHex(sharedSecret),
    "8d20f971464df19e0561bdd385afd0e2ef0ce212efd45a632f5d2c64f3d66aac",
  );
  assertEquals(
    frodoKem1344Shake.decapsulate(cipherText, secretKey),
    sharedSecret,
  );
});

Deno.test("FrodoKEM identities use the expected Bech32 prefixes and one wire variant", () => {
  for (
    const [signing, hrp, kyberHrp] of [
      ["dilithium", "ebpdf", "ebpdk"],
      ["sphincs", "ebpsf", "ebpsk"],
    ] as const
  ) {
    const { summary } = new Identity(signing, "frodokem");
    const { hrp: decodedHrp, bytes } = decodeFingerprintBech32(
      summary.fingerprint,
    );
    assertEquals(decodedHrp, hrp);
    assertEquals(isValidFingerprintBech32(summary.fingerprint), true);
    assertEquals(websiteFingerprint(summary), summary.fingerprint);
    assertEquals(summary.encryptionKeyDetails.variant, FRODOKEM_VARIANT);
    assertEquals(
      externalIdentityFromEmbeddedRecord(summary)?.fingerprint,
      summary.fingerprint,
    );
    const wrongPrefix = {
      ...summary,
      fingerprint: encodeFingerprintBech32(bytes, kyberHrp),
    };
    assertEquals(externalIdentityFromEmbeddedRecord(wrongPrefix), null);
    assertThrows(
      () => Identity.EncryptFor(wrongPrefix, "message"),
      /recipient fingerprint/,
    );
    for (
      const variant of [
        "frodokem_976_shake",
        "frodokem_1344_aes",
        "efrodokem_1344_shake",
      ]
    ) {
      assertEquals(
        externalIdentityFromEmbeddedRecord({
          ...summary,
          encryptionKeyDetails: { variant },
        }),
        null,
      );
    }
  }
});

Deno.test("FrodoKEM storage and ciphertext authentication round-trip", () => {
  const seed = new Uint8Array(64).fill(7);
  const slot = {
    profile: "dilithium-frodokem",
    account: 0,
    change: "external",
    index: 5,
  } as const;
  const identity = Identity.fromAccount(seed, slot);
  assertEquals(
    Identity.fromAccount(seed, slot).toFingerprint(),
    identity.toFingerprint(),
  );
  const key = new Uint8Array(32).fill(4);
  const stored = identity.toStorageFormatWithKey(
    key,
    new Uint8Array(16).fill(8),
  );
  const restored = Identity.fromStorageFormatWithKey(stored, key);
  const ciphertext = Identity.EncryptFor(identity.summary, "FrodoKEM message");
  assertEquals(
    restored.encryptionKey.ciphertextLength,
    FRODOKEM_CIPHERTEXT_LENGTH,
  );
  assertEquals(restored.encryptionKey.decrypt(ciphertext), "FrodoKEM message");
  const tampered = hexToBytes(ciphertext);
  tampered[FRODOKEM_CIPHERTEXT_LENGTH - 1] ^= 1;
  assertThrows(() => restored.encryptionKey.decrypt(toHex(tampered)));
});

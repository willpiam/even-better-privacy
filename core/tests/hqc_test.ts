import { assert, assertEquals, assertThrows } from "@std/assert";
import { externalIdentityFromEmbeddedRecord } from "../EmbeddedIdentity.ts";
import {
  computeIdentityFingerprint,
  decodeFingerprintBech32,
  encodeFingerprintBech32,
} from "../Fingerprint.ts";
import { hexToBytes, toHex } from "../Hex.ts";
import { setExperimentalHqcEnabled } from "../Hqc.ts";
import { Identity } from "../Identity.ts";
import { HQC_CIPHERTEXT_LENGTH, HQC_VARIANT } from "../KemProfiles.ts";
import { computeIdentityFingerprint as websiteFingerprint } from "../../website/crypto.js";

Deno.test("HQC-5 is opt-in and uses the v5.1 test fingerprint namespace", async () => {
  assertThrows(
    () => new Identity("dilithium", "hqc"),
    Error,
    "Enable experimental HQC",
  );
  await setExperimentalHqcEnabled(true);
  try {
    // HQC team v5.1.0, kats/ref/hqc-5/PQCkemKAT_32.rsp, count = 0.
    const encryptionSeed = hexToBytes(
      "7c9935a0b07694aa0c6d10e4db6b1add2fd81a25ccb148032dcd739936737f2d",
    );
    for (
      const [signing, hrp] of [
        ["dilithium", "ebp_testdh"],
        ["sphincs", "ebp_testsh"],
      ] as const
    ) {
      const identity = new Identity(signing, "hqc", { encryptionSeed });
      const summary = identity.summary;
      assertEquals(decodeFingerprintBech32(summary.fingerprint).hrp, hrp);
      assertEquals(summary.encryptionKeyDetails.variant, HQC_VARIANT);
      assertEquals(
        identity.encryptionKey.toFingerprint(),
        "3223da019014e832c23548b0614b93aedeb0dbeaa9c0a75547e937e8e9a03b9d",
      );
      assertEquals(websiteFingerprint(summary), summary.fingerprint);
      assertEquals(
        externalIdentityFromEmbeddedRecord(summary)?.fingerprint,
        summary.fingerprint,
      );
      const legacyHrp = signing === "dilithium" ? "ebpdk" : "ebpsk";
      const spoofed = {
        ...summary,
        fingerprint: encodeFingerprintBech32(
          decodeFingerprintBech32(summary.fingerprint).bytes,
          legacyHrp,
        ),
      };
      assertEquals(externalIdentityFromEmbeddedRecord(spoofed), null);
      assertThrows(
        () => Identity.EncryptFor(spoofed, "test"),
        Error,
        "Invalid HQC recipient fingerprint",
      );
      assertThrows(() =>
        computeIdentityFingerprint({ ...summary, encryptionKeyType: "kyber" })
      );
      assertEquals(
        externalIdentityFromEmbeddedRecord({
          ...summary,
          encryptionKeyDetails: { variant: "hqc_3_v5_1" },
        }),
        null,
      );
    }
  } finally {
    await setExperimentalHqcEnabled(false);
  }
});

Deno.test("HQC HD identities recover and encrypt with mixed recipients", async () => {
  await setExperimentalHqcEnabled(true);
  try {
    const seed = new Uint8Array(64).fill(5);
    const slot = { account: 0, change: "external", index: 4 } as const;
    const hqc = Identity.fromAccount(seed, {
      ...slot,
      profile: "dilithium-hqc",
    });
    const kyber = Identity.fromAccount(seed, { ...slot, profile: "dilithium" });
    const recovered = Identity.fromAccount(seed, {
      ...slot,
      profile: "dilithium-hqc",
    });
    assertEquals(recovered.toFingerprint(), hqc.toFingerprint());
    assert(hqc.signingKey.publicKey !== kyber.signingKey.publicKey);
    assertEquals(hqc.hdProvenance?.path, "m/ebp'/dilithium-hqc'/0'/0/4");

    const storageKey = new Uint8Array(32).fill(4);
    const stored = hqc.toStorageFormatWithKey(
      storageKey,
      new Uint8Array(16).fill(8),
    );
    const loaded = Identity.fromStorageFormatWithKey(stored, storageKey);
    const publicOnly = Identity.fromStorageFormat(stored);
    const ciphertext = publicOnly.encryptionKey.encrypt("A test message");
    assertEquals(loaded.encryptionKey.decrypt(ciphertext), "A test message");
    const tampered = hexToBytes(ciphertext);
    tampered[0] ^= 1;
    assertThrows(() => loaded.encryptionKey.decrypt(toHex(tampered)));

    const envelope = hqc.signAndEncryptForMany("Mixed recipients", [
      kyber.summary,
      hqc.summary,
    ]);
    const entry = envelope.recipients.find((item) =>
      item.fingerprint === hqc.toFingerprint()
    );
    assertEquals(entry?.kemCiphertext.length, HQC_CIPHERTEXT_LENGTH * 2);
    for (const recipient of [kyber, loaded]) {
      const result = recipient.decryptAndVerifyMulti(envelope, hqc.summary);
      assertEquals(result.message, "Mixed recipients");
      assertEquals(result.verified, true);
    }
    await setExperimentalHqcEnabled(false);
    assertEquals(
      Identity.fromStorageFormat(stored).toFingerprint(),
      loaded.toFingerprint(),
    );
    assertThrows(
      () => Identity.fromStorageFormatWithKey(stored, storageKey),
      Error,
      "Enable experimental HQC",
    );
    assertThrows(
      () => loaded.encryptionKey.decrypt(ciphertext),
      Error,
      "Enable experimental HQC",
    );
    assertThrows(
      () => Identity.EncryptFor(hqc.summary, "test"),
      Error,
      "Enable experimental HQC",
    );
  } finally {
    await setExperimentalHqcEnabled(false);
  }
});

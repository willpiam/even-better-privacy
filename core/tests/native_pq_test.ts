import { assertEquals } from "@std/assert";
import * as dilithium from "@noble/post-quantum/ml-dsa";
import * as kyber from "@noble/post-quantum/ml-kem";
import * as slh_dsa from "@noble/post-quantum/slh-dsa";
import { DilithiumSigningKey } from "../Dilithium.ts";
import { frodoKem1344Shake } from "../FrodoKem.ts";
import { KemEncryptionKey } from "../Kem.ts";
import { setNativePqBackend } from "../NativePq.ts";
import { SphincsSigningKey } from "../Sphincs.ts";

Deno.test("NativePq backend hooks intercept SLH-DSA, ML-DSA, ML-KEM, and FrodoKEM", () => {
  const calls: string[] = [];
  const prevFrodoKeygen = frodoKem1344Shake.keygen.bind(frodoKem1344Shake);
  const prevFrodoEncaps = frodoKem1344Shake.encapsulate.bind(frodoKem1344Shake);
  const prevFrodoDecaps = frodoKem1344Shake.decapsulate.bind(frodoKem1344Shake);

  // Capture real outputs first via JS fallback, then verify the hooks fire.
  const frodoSeed = new Uint8Array(112).fill(3);
  const frodoEncSeed = new Uint8Array(96).fill(4);
  const frodoKeys = prevFrodoKeygen(frodoSeed);
  const frodoEnc = prevFrodoEncaps(frodoKeys.publicKey, frodoEncSeed);
  const frodoSecret = prevFrodoDecaps(frodoEnc.cipherText, frodoKeys.secretKey);

  setNativePqBackend({
    slhDsaKeygen(variant, seed) {
      calls.push(`slhDsaKeygen:${variant}:${seed?.length ?? 0}`);
      return slh_dsa.slh_dsa_sha2_128f.keygen(seed);
    },
    slhDsaSign(variant, message, secretKey) {
      calls.push(`slhDsaSign:${variant}`);
      return slh_dsa.slh_dsa_sha2_128f.sign(message, secretKey);
    },
    slhDsaVerify(variant, sig, msg, pk) {
      calls.push(`slhDsaVerify:${variant}`);
      return slh_dsa.slh_dsa_sha2_128f.verify(sig, msg, pk);
    },
    mlDsaKeygen(variant, seed) {
      calls.push(`mlDsaKeygen:${variant}:${seed?.length ?? 0}`);
      return dilithium.ml_dsa87.keygen(seed);
    },
    mlDsaSign(variant, message, secretKey) {
      calls.push(`mlDsaSign:${variant}`);
      return dilithium.ml_dsa87.sign(message, secretKey);
    },
    mlDsaVerify(variant, sig, msg, pk) {
      calls.push(`mlDsaVerify:${variant}`);
      return dilithium.ml_dsa87.verify(sig, msg, pk);
    },
    mlKemKeygen(variant, seed) {
      calls.push(`mlKemKeygen:${variant}:${seed?.length ?? 0}`);
      return kyber.ml_kem1024.keygen(seed);
    },
    mlKemEncapsulate(variant, pk) {
      calls.push(`mlKemEncapsulate:${variant}`);
      return kyber.ml_kem1024.encapsulate(pk);
    },
    mlKemDecapsulate(variant, ct, sk) {
      calls.push(`mlKemDecapsulate:${variant}`);
      return kyber.ml_kem1024.decapsulate(ct, sk);
    },
    frodoKem1344Keygen(seed) {
      calls.push(`frodoKeygen:${seed?.length ?? 0}`);
      return frodoKeys;
    },
    frodoKem1344Encapsulate(_pk, seed) {
      calls.push(`frodoEncaps:${seed?.length ?? 0}`);
      return frodoEnc;
    },
    frodoKem1344Decapsulate() {
      calls.push("frodoDecaps");
      return frodoSecret;
    },
  });

  try {
    const slh = new SphincsSigningKey("slh_dsa_sha2_128f", {
      seed: new Uint8Array(48).fill(1),
    });
    const slhSig = slh.sign("hello");
    assertEquals(slh.verify("hello", slhSig), true);
    assertEquals(slh.hasMatchingPrivateKey(), true);

    const dsa = new DilithiumSigningKey("ml_dsa87", {
      seed: new Uint8Array(32).fill(2),
    });
    const dsaSig = dsa.sign("hello");
    assertEquals(dsa.verify("hello", dsaSig), true);

    const kem = KemEncryptionKey.create("kyber", new Uint8Array(64).fill(5));
    assertEquals(kem.decrypt(kem.encrypt("secret")), "secret");

    const frodo = KemEncryptionKey.create("frodokem", frodoSeed);
    assertEquals(frodo.decrypt(frodo.encrypt("frodo-secret")), "frodo-secret");

    assertEquals(calls, [
      "slhDsaKeygen:slh_dsa_sha2_128f:48",
      "slhDsaSign:slh_dsa_sha2_128f",
      "slhDsaVerify:slh_dsa_sha2_128f",
      "slhDsaKeygen:slh_dsa_sha2_128f:48",
      "mlDsaKeygen:ml_dsa87:32",
      "mlDsaSign:ml_dsa87",
      "mlDsaVerify:ml_dsa87",
      "mlKemKeygen:ml_kem1024:64",
      "mlKemEncapsulate:ml_kem1024",
      "mlKemDecapsulate:ml_kem1024",
      "frodoKeygen:112",
      "frodoEncaps:0",
      "frodoDecaps",
    ]);
  } finally {
    setNativePqBackend(null);
  }
});

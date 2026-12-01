import { randomBytes } from "@noble/hashes/utils";
import {
  FRODOKEM_CIPHERTEXT_LENGTH,
  FRODOKEM_PUBLIC_KEY_LENGTH,
  FRODOKEM_SECRET_KEY_LENGTH,
  FRODOKEM_SEED_LENGTH,
} from "./KemProfiles.ts";
import { getNativePqBackend } from "./NativePq.ts";
import * as backend from "./vendor/frodokem1344.generated.js";

const ENCAPSULATION_RANDOMNESS_LENGTH = 96;
const SHARED_SECRET_LENGTH = 32;
const memory = new Uint8Array(backend.memory.buffer);
const randomnessOffset = backend.ebp_frodo1344_workspace();
const publicKeyOffset = randomnessOffset + FRODOKEM_SEED_LENGTH;
const secretKeyOffset = publicKeyOffset + FRODOKEM_PUBLIC_KEY_LENGTH;
const ciphertextOffset = secretKeyOffset + FRODOKEM_SECRET_KEY_LENGTH;
const sharedSecretOffset = ciphertextOffset + FRODOKEM_CIPHERTEXT_LENGTH;

function clearMemory() {
  memory.fill(0, 0, backend.ebp_frodo1344_stack_size());
  memory.fill(0, randomnessOffset, sharedSecretOffset + SHARED_SECRET_LENGTH);
}

export const frodoKem1344Shake = {
  keygen(seed?: Uint8Array) {
    if (seed && seed.length !== FRODOKEM_SEED_LENGTH) {
      throw new Error("Invalid FrodoKEM key generation seed length");
    }
    const nativeKeygen = getNativePqBackend()?.frodoKem1344Keygen;
    if (nativeKeygen) {
      return nativeKeygen(seed);
    }
    const randomness = seed ?? randomBytes(FRODOKEM_SEED_LENGTH);
    try {
      memory.set(randomness, randomnessOffset);
      if (
        backend.ebp_frodo1344_keypair(
          publicKeyOffset,
          secretKeyOffset,
          randomnessOffset,
        ) !== 0
      ) {
        throw new Error("FrodoKEM key generation failed");
      }
      return {
        publicKey: memory.slice(publicKeyOffset, secretKeyOffset),
        secretKey: memory.slice(secretKeyOffset, ciphertextOffset),
      };
    } finally {
      if (!seed) randomness.fill(0);
      clearMemory();
    }
  },

  encapsulate(publicKey: Uint8Array, seed?: Uint8Array) {
    if (publicKey.length !== FRODOKEM_PUBLIC_KEY_LENGTH) {
      throw new Error("Invalid FrodoKEM public key length");
    }
    if (seed && seed.length !== ENCAPSULATION_RANDOMNESS_LENGTH) {
      throw new Error("Invalid FrodoKEM encapsulation randomness length");
    }
    const nativeEncaps = getNativePqBackend()?.frodoKem1344Encapsulate;
    if (nativeEncaps) {
      return nativeEncaps(publicKey, seed);
    }
    const randomness = seed ?? randomBytes(ENCAPSULATION_RANDOMNESS_LENGTH);
    try {
      memory.set(publicKey, publicKeyOffset);
      memory.set(randomness, randomnessOffset);
      if (
        backend.ebp_frodo1344_encaps(
          ciphertextOffset,
          sharedSecretOffset,
          publicKeyOffset,
          randomnessOffset,
        ) !== 0
      ) {
        throw new Error("FrodoKEM encapsulation failed");
      }
      return {
        cipherText: memory.slice(ciphertextOffset, sharedSecretOffset),
        sharedSecret: memory.slice(
          sharedSecretOffset,
          sharedSecretOffset + SHARED_SECRET_LENGTH,
        ),
      };
    } finally {
      if (!seed) randomness.fill(0);
      clearMemory();
    }
  },

  decapsulate(ciphertext: Uint8Array, secretKey: Uint8Array) {
    if (
      ciphertext.length !== FRODOKEM_CIPHERTEXT_LENGTH ||
      secretKey.length !== FRODOKEM_SECRET_KEY_LENGTH
    ) {
      throw new Error("Invalid FrodoKEM ciphertext or secret key length");
    }
    const nativeDecaps = getNativePqBackend()?.frodoKem1344Decapsulate;
    if (nativeDecaps) {
      return nativeDecaps(ciphertext, secretKey);
    }
    try {
      memory.set(ciphertext, ciphertextOffset);
      memory.set(secretKey, secretKeyOffset);
      if (
        backend.ebp_frodo1344_decaps(
          sharedSecretOffset,
          ciphertextOffset,
          secretKeyOffset,
        ) !== 0
      ) {
        throw new Error("FrodoKEM decapsulation failed");
      }
      return memory.slice(
        sharedSecretOffset,
        sharedSecretOffset + SHARED_SECRET_LENGTH,
      );
    } finally {
      clearMemory();
    }
  },
};

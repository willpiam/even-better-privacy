export type NativePqKeyPair = {
  publicKey: Uint8Array;
  secretKey: Uint8Array;
};

export type NativePqEncapsulation = {
  cipherText: Uint8Array;
  sharedSecret: Uint8Array;
};

export type NativePqBackend = {
  slhDsaKeygen?: (variant: string, seed?: Uint8Array) => NativePqKeyPair;
  slhDsaSign?: (
    variant: string,
    message: Uint8Array,
    secretKey: Uint8Array,
  ) => Uint8Array;
  slhDsaVerify?: (
    variant: string,
    signature: Uint8Array,
    message: Uint8Array,
    publicKey: Uint8Array,
  ) => boolean;
  mlDsaKeygen?: (variant: string, seed?: Uint8Array) => NativePqKeyPair;
  mlDsaSign?: (
    variant: string,
    message: Uint8Array,
    secretKey: Uint8Array,
  ) => Uint8Array;
  mlDsaVerify?: (
    variant: string,
    signature: Uint8Array,
    message: Uint8Array,
    publicKey: Uint8Array,
  ) => boolean;
  mlKemKeygen?: (variant: string, seed?: Uint8Array) => NativePqKeyPair;
  mlKemEncapsulate?: (
    variant: string,
    publicKey: Uint8Array,
  ) => NativePqEncapsulation;
  mlKemDecapsulate?: (
    variant: string,
    ciphertext: Uint8Array,
    secretKey: Uint8Array,
  ) => Uint8Array;
  frodoKem1344Keygen?: (seed?: Uint8Array) => NativePqKeyPair;
  frodoKem1344Encapsulate?: (
    publicKey: Uint8Array,
    seed?: Uint8Array,
  ) => NativePqEncapsulation;
  frodoKem1344Decapsulate?: (
    ciphertext: Uint8Array,
    secretKey: Uint8Array,
  ) => Uint8Array;
};

let nativePqBackend: NativePqBackend | null = null;

/** Register an optional native PQ accelerator (e.g. mobile C/OpenSSL module). */
export function setNativePqBackend(backend: NativePqBackend | null): void {
  nativePqBackend = backend;
}

export function getNativePqBackend(): NativePqBackend | null {
  return nativePqBackend;
}

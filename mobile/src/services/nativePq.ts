import {Buffer} from 'buffer';
import {NativeModules} from 'react-native';
import {setNativePqBackend, type NativePqBackend} from '../../../core/NativePq';

type NativePqModule = {
  isAvailable?: () => boolean;
  slhDsaKeygen?: (variant: string, seedB64: string) => {publicKey: string; secretKey: string};
  slhDsaSign?: (variant: string, messageB64: string, secretKeyB64: string) => string;
  slhDsaVerify?: (variant: string, signatureB64: string, messageB64: string, publicKeyB64: string) => boolean;
  mlDsaKeygen?: (variant: string, seedB64: string) => {publicKey: string; secretKey: string};
  mlDsaSign?: (variant: string, messageB64: string, secretKeyB64: string) => string;
  mlDsaVerify?: (variant: string, signatureB64: string, messageB64: string, publicKeyB64: string) => boolean;
  mlKemKeygen?: (variant: string, seedB64: string) => {publicKey: string; secretKey: string};
  mlKemEncapsulate?: (variant: string, publicKeyB64: string) => {cipherText: string; sharedSecret: string};
  mlKemDecapsulate?: (variant: string, ciphertextB64: string, secretKeyB64: string) => string;
  frodoKem1344Keygen?: (seedB64: string) => {publicKey: string; secretKey: string};
  frodoKem1344Encapsulate?: (publicKeyB64: string, seedB64: string) => {cipherText: string; sharedSecret: string};
  frodoKem1344Decapsulate?: (ciphertextB64: string, secretKeyB64: string) => string;
};

function toB64(bytes?: Uint8Array): string {
  if (!bytes || bytes.length === 0) return '';
  return Buffer.from(
    bytes.buffer as ArrayBuffer,
    bytes.byteOffset,
    bytes.byteLength,
  ).toString('base64');
}

function fromB64(value: string): Uint8Array {
  const buf = Buffer.from(value, 'base64');
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

export function createNativePqBackend(
  nativeModule: NativePqModule | undefined = NativeModules.EbpNativePq as NativePqModule | undefined,
): NativePqBackend | null {
  if (!nativeModule?.isAvailable?.()) {
    return null;
  }
  const backend: NativePqBackend = {};
  if (nativeModule.slhDsaKeygen) {
    const fn = nativeModule.slhDsaKeygen.bind(nativeModule);
    backend.slhDsaKeygen = (variant, seed) => {
      const pair = fn(variant, toB64(seed));
      return {publicKey: fromB64(pair.publicKey), secretKey: fromB64(pair.secretKey)};
    };
  }
  if (nativeModule.slhDsaSign) {
    const fn = nativeModule.slhDsaSign.bind(nativeModule);
    backend.slhDsaSign = (variant, message, secretKey) =>
      fromB64(fn(variant, toB64(message), toB64(secretKey)));
  }
  if (nativeModule.slhDsaVerify) {
    const fn = nativeModule.slhDsaVerify.bind(nativeModule);
    backend.slhDsaVerify = (variant, signature, message, publicKey) =>
      fn(variant, toB64(signature), toB64(message), toB64(publicKey));
  }
  if (nativeModule.mlDsaKeygen) {
    const fn = nativeModule.mlDsaKeygen.bind(nativeModule);
    backend.mlDsaKeygen = (variant, seed) => {
      const pair = fn(variant, toB64(seed));
      return {publicKey: fromB64(pair.publicKey), secretKey: fromB64(pair.secretKey)};
    };
  }
  if (nativeModule.mlDsaSign) {
    const fn = nativeModule.mlDsaSign.bind(nativeModule);
    backend.mlDsaSign = (variant, message, secretKey) =>
      fromB64(fn(variant, toB64(message), toB64(secretKey)));
  }
  if (nativeModule.mlDsaVerify) {
    const fn = nativeModule.mlDsaVerify.bind(nativeModule);
    backend.mlDsaVerify = (variant, signature, message, publicKey) =>
      fn(variant, toB64(signature), toB64(message), toB64(publicKey));
  }
  if (nativeModule.mlKemKeygen) {
    const fn = nativeModule.mlKemKeygen.bind(nativeModule);
    backend.mlKemKeygen = (variant, seed) => {
      const pair = fn(variant, toB64(seed));
      return {publicKey: fromB64(pair.publicKey), secretKey: fromB64(pair.secretKey)};
    };
  }
  if (nativeModule.mlKemEncapsulate) {
    const fn = nativeModule.mlKemEncapsulate.bind(nativeModule);
    backend.mlKemEncapsulate = (variant, publicKey) => {
      const res = fn(variant, toB64(publicKey));
      return {cipherText: fromB64(res.cipherText), sharedSecret: fromB64(res.sharedSecret)};
    };
  }
  if (nativeModule.mlKemDecapsulate) {
    const fn = nativeModule.mlKemDecapsulate.bind(nativeModule);
    backend.mlKemDecapsulate = (variant, ciphertext, secretKey) =>
      fromB64(fn(variant, toB64(ciphertext), toB64(secretKey)));
  }
  if (nativeModule.frodoKem1344Keygen) {
    const fn = nativeModule.frodoKem1344Keygen.bind(nativeModule);
    backend.frodoKem1344Keygen = seed => {
      const pair = fn(toB64(seed));
      return {publicKey: fromB64(pair.publicKey), secretKey: fromB64(pair.secretKey)};
    };
  }
  if (nativeModule.frodoKem1344Encapsulate) {
    const fn = nativeModule.frodoKem1344Encapsulate.bind(nativeModule);
    backend.frodoKem1344Encapsulate = (publicKey, seed) => {
      const res = fn(toB64(publicKey), toB64(seed));
      return {cipherText: fromB64(res.cipherText), sharedSecret: fromB64(res.sharedSecret)};
    };
  }
  if (nativeModule.frodoKem1344Decapsulate) {
    const fn = nativeModule.frodoKem1344Decapsulate.bind(nativeModule);
    backend.frodoKem1344Decapsulate = (ciphertext, secretKey) =>
      fromB64(fn(toB64(ciphertext), toB64(secretKey)));
  }
  return backend;
}

/** Register Android native OpenSSL 3.6 + FrodoKEM-1344 acceleration when present. */
export function installNativePqBackend(): boolean {
  const backend = createNativePqBackend();
  setNativePqBackend(backend);
  return backend !== null;
}

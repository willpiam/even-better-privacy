import {base64ToBytes, bytesToBase64} from '../../../core/Base64';
import {callNative, EbpNativeError} from './bridge';

export const AES_SALT_LENGTH = 16;
const AES_IV_LENGTH = 12;
const AES_VERSION = 4;

export class DecryptionAuthError extends Error {
  constructor(message = 'Decryption failed') {
    super(message);
    this.name = 'DecryptionAuthError';
  }
}

export class StorageFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StorageFormatError';
  }
}

/** Version and salt of an EBP v4 AES blob (version || salt || IV || ciphertext || tag). */
export function readAesHeader(encoded: string): {version: number; salt: Uint8Array} {
  let data: Uint8Array;
  try {
    data = base64ToBytes(encoded);
  } catch {
    throw new StorageFormatError('Invalid ciphertext encoding');
  }
  if (data.length < 1 + AES_SALT_LENGTH + AES_IV_LENGTH) {
    throw new StorageFormatError('Invalid ciphertext');
  }
  if (data[0] !== AES_VERSION) {
    throw new StorageFormatError('Unsupported ciphertext version');
  }
  return {version: data[0], salt: data.slice(1, 1 + AES_SALT_LENGTH)};
}

/** Raw AES-256-GCM; output is ciphertext || 16-byte tag. */
export async function aesGcmEncrypt(
  key: Uint8Array,
  iv: Uint8Array,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  const out = await callNative<string>('aesGcm.encrypt', {
    key: bytesToBase64(key),
    iv: bytesToBase64(iv),
    data: bytesToBase64(plaintext),
  });
  return base64ToBytes(out);
}

export async function aesGcmDecrypt(
  key: Uint8Array,
  iv: Uint8Array,
  ciphertext: Uint8Array,
): Promise<Uint8Array> {
  try {
    const out = await callNative<string>('aesGcm.decrypt', {
      key: bytesToBase64(key),
      iv: bytesToBase64(iv),
      data: bytesToBase64(ciphertext),
    });
    return base64ToBytes(out);
  } catch (error) {
    if (error instanceof EbpNativeError && error.code === 'auth_failed') {
      throw new DecryptionAuthError();
    }
    throw error;
  }
}

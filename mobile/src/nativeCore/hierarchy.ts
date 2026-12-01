import {randomBytes} from '@noble/hashes/utils';
import {stringToHex, toHex} from '../../../core/Hex';
import {callNativeSync} from './bridge';

export const MAX_HIERARCHY_CONTEXT_LENGTH = 256;

export interface HierarchyCertificateData {
  version: number;
  masterFingerprint: string;
  childFingerprint: string;
  timestamp: number;
  expiry: number;
  context: string;
  salt: string;
  masterSignature: string | null;
  childSignature: string | null;
}

export interface SignedHierarchyCertificate extends HierarchyCertificateData {
  masterSignature: string;
  childSignature: string;
}

export type HierarchyValidationResult = {ok: true} | {ok: false; error: string};

export function createHierarchyCertificate(
  masterFingerprint: string,
  childFingerprint: string,
  options?: {timestamp?: number; expiry?: number; context?: string; salt?: string},
): HierarchyCertificateData {
  if (masterFingerprint === childFingerprint) {
    throw new Error('master and child fingerprints must differ');
  }
  const context = options?.context ?? '';
  if (context.length > MAX_HIERARCHY_CONTEXT_LENGTH) {
    throw new Error(`context exceeds maximum length (${MAX_HIERARCHY_CONTEXT_LENGTH})`);
  }
  const expiry = options?.expiry ?? 0;
  if (!Number.isSafeInteger(expiry) || expiry < 0) {
    throw new Error('expiry must be 0 or a positive unix timestamp in milliseconds');
  }
  const timestamp = options?.timestamp ?? Date.now();
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new Error('timestamp must be a positive unix timestamp in milliseconds');
  }
  return callNativeSync<HierarchyCertificateData>('hierarchy.unsigned', {
    masterFingerprint,
    childFingerprint,
    timestamp,
    expiry,
    context,
    salt: options?.salt ?? toHex(randomBytes(16)),
  });
}

export function getHierarchySignaturePayload(
  cert: Pick<
    HierarchyCertificateData,
    'version' | 'masterFingerprint' | 'childFingerprint' | 'timestamp' | 'expiry' | 'context' | 'salt'
  >,
): string {
  return callNativeSync<string>('hierarchy.signaturePayload', {
    certificate: {masterSignature: null, childSignature: null, ...cert},
  });
}

export function encodeHierarchyCertificate(cert: SignedHierarchyCertificate): string {
  return callNativeSync<string>('hierarchy.encode', {certificate: cert});
}

export function decodeHierarchyCertificate(encoded: string): SignedHierarchyCertificate | null {
  try {
    return callNativeSync<SignedHierarchyCertificate | null>('hierarchy.decode', {encoded});
  } catch {
    return null;
  }
}

export function validateHierarchyCertificateDraft(
  cert: HierarchyCertificateData,
): HierarchyValidationResult {
  try {
    const decoded = callNativeSync<HierarchyCertificateData | null>('hierarchy.decodeDraft', {
      encoded: stringToHex(JSON.stringify(cert)),
    });
    return decoded ? {ok: true} : {ok: false, error: 'invalid hierarchy certificate'};
  } catch {
    return {ok: false, error: 'invalid hierarchy certificate'};
  }
}

export function isHierarchyCertificateExpired(
  cert: Pick<HierarchyCertificateData, 'expiry'>,
  now: number = Date.now(),
): boolean {
  return cert.expiry !== 0 && cert.expiry <= now;
}

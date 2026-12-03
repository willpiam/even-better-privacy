/**
 * Pure encrypt/decrypt helpers (Deno/Jest-testable; no RNFS / storage).
 */
import type {ExternalIdentity} from '../../../core/ExternalIdentity.ts';
import {
  buildEncryptedMessagePayload,
  buildEncryptedSignedMessagePayload,
} from '../../../core/Payloads.ts';

type EncryptFor = (
  recipient: ExternalIdentity,
  message: string,
) => string | Promise<string>;

type VerifiedMessage = {
  message: string;
  verified: boolean;
  verifyStatus: 'valid' | 'invalid';
};

export function normalizeFileUri(uri: string): string {
  return uri.startsWith('file://') ? uri.replace('file://', '') : uri;
}

export function publicIdentityBlock(
  identity: {readonly summary: ExternalIdentity},
): Record<string, unknown> {
  const summary = identity.summary;
  return {
    fingerprint: summary.fingerprint,
    signingKeyType: summary.signingKeyType,
    encryptionKeyType: summary.encryptionKeyType,
    signingKey: summary.signingKey,
    encryptionKey: summary.encryptionKey,
    signingKeyDetails: summary.signingKeyDetails,
    encryptionKeyDetails: summary.encryptionKeyDetails,
  };
}

export function requireCiphertext(
  payload: Record<string, unknown>,
): string {
  const ciphertext = String(payload.ciphertext ?? '');
  if (!ciphertext) {
    throw new Error('Payload missing ciphertext');
  }
  return ciphertext;
}

export function senderFieldsFromPayload(payload: Record<string, unknown>): {
  senderFingerprint?: string;
  embeddedIdentity?: Record<string, unknown>;
} {
  const senderFingerprint =
    typeof payload.senderFingerprint === 'string'
      ? payload.senderFingerprint
      : undefined;
  const embeddedIdentity =
    payload.senderIdentity && typeof payload.senderIdentity === 'object'
      ? (payload.senderIdentity as Record<string, unknown>)
      : undefined;
  return {senderFingerprint, embeddedIdentity};
}

export function isEncryptedMessageType(type: unknown): boolean {
  return type === 'ebp-encrypted-message';
}

export function isEncryptedSignedMessageType(type: unknown): boolean {
  return type === 'ebp-encrypted-signed-message';
}

export function isEncryptedSignedMessageMultiType(type: unknown): boolean {
  return type === 'ebp-encrypted-signed-message-multi';
}

export function isEncryptedFileType(type: unknown): boolean {
  return type === 'ebp-encrypted-file';
}

export function isEncryptedSignedFileType(type: unknown): boolean {
  return type === 'ebp-encrypted-signed-file';
}

export async function encryptMessageWithIdentity(
  params: {
    message: string;
    recipient: ExternalIdentity;
    identity?: {
      readonly summary: ExternalIdentity;
      toFingerprint(): string;
      signAndEncryptFor(
        message: string,
        recipient: ExternalIdentity,
      ): string | Promise<string>;
    };
    sign?: boolean;
  },
  encryptFor: EncryptFor,
): Promise<Record<string, unknown>> {
  if (!params.message) {
    throw new Error('Message is required');
  }
  if (!params.recipient?.fingerprint) {
    throw new Error('Recipient is required');
  }
  if (params.sign) {
    if (!params.identity) {
      throw new Error('Password is required when signing');
    }
    const ciphertext = await params.identity.signAndEncryptFor(
      params.message,
      params.recipient,
    );
    return buildEncryptedSignedMessagePayload({
      recipientFingerprint: params.recipient.fingerprint,
      senderFingerprint: params.identity.toFingerprint(),
      ciphertext,
      senderIdentity: publicIdentityBlock(params.identity),
    }) as Record<string, unknown>;
  }
  const ciphertext = await encryptFor(params.recipient, params.message);
  return buildEncryptedMessagePayload({
    recipientFingerprint: params.recipient.fingerprint,
    ciphertext,
  }) as Record<string, unknown>;
}

export async function decryptMessageWithIdentity(params: {
  identity: {
    decrypt(ciphertext: string): string | Promise<string>;
    decryptAndVerify(
      ciphertext: string,
      sender: ExternalIdentity,
    ): VerifiedMessage | Promise<VerifiedMessage>;
  };
  payload: Record<string, unknown>;
  sender?: ExternalIdentity | null;
}): Promise<{
  message: string;
  verified: boolean | null;
  verifyStatus: 'unsigned' | 'valid' | 'invalid';
}> {
  const ciphertext = requireCiphertext(params.payload);
  if (isEncryptedMessageType(params.payload.type)) {
    return {
      message: await params.identity.decrypt(ciphertext),
      verified: null,
      verifyStatus: 'unsigned',
    };
  }
  if (isEncryptedSignedMessageType(params.payload.type)) {
    if (!params.sender) {
      throw new Error('Sender required to verify signature');
    }
    const result = await params.identity.decryptAndVerify(ciphertext, params.sender);
    return {
      message: result.message,
      verified: result.verified,
      verifyStatus: result.verifyStatus,
    };
  }
  throw new Error('Unsupported payload type');
}

import {Buffer} from 'buffer';
import {bytesToBase64} from '../../../core/Base64';
import type {ExternalIdentity} from '../../../core/ExternalIdentity';
import {shortFingerprint} from '../../../core/Fingerprint';
import type {HdChange, HdProfile} from '../../../core/HdPath';
import type {
  IdentityPublicData,
  IdentityPublicExport,
  IdentityPublicExportOptions,
} from '../../../core/Identity';
import type {EncryptionKeyOptions, SigningKeyOptions} from '../../../core/Keys';
import type {
  MultiRecipientAttachmentManifestEntry,
  SignaturePurpose,
} from '../../../core/MessageHash';
import type {RecipientEncapsulation} from '../../../core/MultiRecipientCipher';
import {callNative, callNativeSync, EbpNativeError} from './bridge';
import {requireExperimentalHqc} from './hqc';
import {DecryptionAuthError, StorageFormatError} from './symmetric';

type NativeIdentity = {handle: number; public: IdentityPublicData};

export type MultiRecipientPayload = {
  recipients: RecipientEncapsulation[];
  contentNonce: string;
  ciphertext: string;
};

export type MultiRecipientEncryption = MultiRecipientPayload & {
  contentKey: string;
  signature: string;
  recipientFingerprints: string[];
  attachmentManifest: MultiRecipientAttachmentManifestEntry[];
};

export type VerifiedMessage = {
  message: string;
  verified: boolean;
  verifyStatus: 'valid' | 'invalid';
};

export type VerifiedMultiMessage = VerifiedMessage & {
  contentKey: string;
  recipientFingerprints: string[];
  attachmentManifest: MultiRecipientAttachmentManifestEntry[];
};

const HD_PROFILE_INDEX: Record<HdProfile, number> = {
  dilithium: 0,
  sphincs: 1,
  'dilithium-hqc': 2,
  'sphincs-hqc': 3,
  'dilithium-frodokem': 4,
  'sphincs-frodokem': 5,
};

type FinalizerRegistry = {
  register(target: object, value: number, token: object): void;
  unregister(token: object): void;
};
declare const FinalizationRegistry:
  | (new (cleanup: (value: number) => void) => FinalizerRegistry)
  | undefined;

/** Lets native free private keys once JS drops the facade object. */
const finalizer: FinalizerRegistry | null =
  typeof FinalizationRegistry === 'function'
    ? new FinalizationRegistry(handle => {
        callNative('identity.release', {handle}).catch(() => undefined);
      })
    : null;

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function hasOwn(record: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function requireHqcFor(type: string | undefined): void {
  if (type === 'hqc') requireExperimentalHqc();
}

function hdArgs(params: {
  mnemonic: string;
  passphrase?: string;
  profile: HdProfile;
  account?: number;
  change?: HdChange;
}) {
  return {
    mnemonic: params.mnemonic,
    passphrase: params.passphrase ?? '',
    profile: HD_PROFILE_INDEX[params.profile],
    account: params.account ?? 0,
    change: params.change === 'internal' ? 1 : 0,
  };
}

/**
 * Private identity backed by an opaque c-core handle. Key material never leaves
 * native memory; this object caches the public snapshot returned by each call.
 */
export class Identity {
  readonly isPrivateLoaded = true as const;
  private handle: number | null;
  private pub: IdentityPublicData;

  private constructor(native: NativeIdentity) {
    this.handle = native.handle;
    this.pub = native.public;
    finalizer?.register(this, native.handle, this);
  }

  static async create(
    signingKeyType: SigningKeyOptions,
    encryptionKeyType: EncryptionKeyOptions,
  ): Promise<Identity> {
    requireHqcFor(encryptionKeyType);
    return new Identity(
      await callNative<NativeIdentity>('identity.create', {signingKeyType, encryptionKeyType}),
    );
  }

  static async fromMnemonic(params: {
    mnemonic: string;
    passphrase?: string;
    profile: HdProfile;
    account?: number;
    change?: HdChange;
    index?: number;
  }): Promise<Identity> {
    if (params.profile.endsWith('-hqc')) requireExperimentalHqc();
    return new Identity(
      await callNative<NativeIdentity>('identity.fromMnemonic', {
        ...hdArgs(params),
        index: params.index ?? 0,
      }),
    );
  }

  /** Fingerprints for HD indices without loading private identities into the registry. */
  static async hdFingerprints(params: {
    mnemonic: string;
    passphrase?: string;
    profile: HdProfile;
    account?: number;
    change?: HdChange;
    indices: number[];
  }): Promise<string[]> {
    if (params.profile.endsWith('-hqc')) requireExperimentalHqc();
    return callNative<string[]>('hd.fingerprints', {
      ...hdArgs(params),
      indices: params.indices,
    });
  }

  static async fromStorageFormatWithKey(storage: string, key: Uint8Array): Promise<Identity> {
    const pub = Identity.readPublicData(storage);
    requireHqcFor(pub?.encryptionKeyType);
    try {
      return new Identity(
        await callNative<NativeIdentity>('identity.load', {storage, key: bytesToBase64(key)}),
      );
    } catch (error) {
      if (error instanceof EbpNativeError) {
        if (error.code === 'auth_failed') throw new DecryptionAuthError();
        if (error.code === 'storage_format') throw new StorageFormatError(error.message);
      }
      throw error;
    }
  }

  static readPublicData(storage: string): IdentityPublicData | null {
    try {
      return callNativeSync<IdentityPublicData | null>('identity.readPublic', {storage});
    } catch (error) {
      if (error instanceof EbpNativeError) return null;
      throw error;
    }
  }

  static async EncryptFor(recipient: ExternalIdentity, message: string): Promise<string> {
    requireHqcFor(recipient.encryptionKeyType);
    return callNative<string>('external.encrypt', {recipient, message});
  }

  static async VerifySignature(
    sender: ExternalIdentity,
    message: string,
    signature: string,
    salt?: string,
    purpose: SignaturePurpose = 'message',
  ): Promise<boolean> {
    return callNative<boolean>('external.verify', {
      identity: sender,
      message,
      signature,
      salt: salt ?? '',
      purpose,
    });
  }

  private requireHandle(): number {
    if (this.handle === null) throw new Error('Identity has been released');
    return this.handle;
  }

  private async invoke<T>(op: string, args: object = {}): Promise<T> {
    return callNative<T>(op, {...args, handle: this.requireHandle()});
  }

  get publicData(): IdentityPublicData {
    return clone(this.pub);
  }

  get signingKeyType(): SigningKeyOptions {
    return this.pub.signingKeyType;
  }

  get encryptionKeyType(): EncryptionKeyOptions {
    return this.pub.encryptionKeyType;
  }

  /** Snapshot; mutate through attachDetail/removeDetail/revokeDetail. */
  get details(): ReadonlyMap<string, [string, string]> {
    return new Map(Object.entries(clone(this.pub.details ?? {})));
  }

  get detailsNonce(): number {
    return this.pub.detailsNonce ?? 0;
  }

  get revocationCertificate(): string | null {
    return this.pub.revocationCertificate ?? null;
  }

  get revokedDetails(): ReadonlyMap<string, string> {
    return new Map(Object.entries(this.pub.revokedDetails ?? {}));
  }

  toFingerprint(): string {
    return this.pub.fingerprint;
  }

  toShortFingerprint(): string {
    return shortFingerprint(this.pub.fingerprint);
  }

  isRevoked(): boolean {
    return !!this.pub.revocationCertificate;
  }

  isDetailRevoked(path: string): boolean {
    return hasOwn(this.pub.revokedDetails ?? {}, path);
  }

  /** Full public export (both keys and details); same field order as TypeScript core. */
  get summary(): ExternalIdentity {
    const pub = this.pub;
    return {
      version: 1,
      fingerprint: pub.fingerprint,
      signingKeyType: pub.signingKeyType,
      encryptionKeyType: pub.encryptionKeyType,
      details: clone(pub.details ?? {}),
      signingKey: pub.signingKey,
      encryptionKey: pub.encryptionKey,
      signingKeyDetails: {variant: pub.signingKeyDetails.variant},
      encryptionKeyDetails: {variant: pub.encryptionKeyDetails.variant},
    } as ExternalIdentity;
  }

  async toPublicExport(options: IdentityPublicExportOptions = {}): Promise<IdentityPublicExport> {
    return this.invoke<IdentityPublicExport>('identity.publicExport', {
      includeSigningKey: options.includeSigningKey ?? true,
      includeEncryptionKey: options.includeEncryptionKey ?? true,
      includeDetails: options.includeDetails ?? true,
    });
  }

  async toStorageFormatWithKey(key: Uint8Array, salt: Uint8Array): Promise<string> {
    return this.invoke<string>('identity.store', {
      key: bytesToBase64(key),
      salt: bytesToBase64(salt),
    });
  }

  async signMessage(
    message: string,
    salt?: string,
    purpose: SignaturePurpose = 'message',
  ): Promise<string> {
    return this.invoke<string>('identity.sign', {message, salt: salt ?? '', purpose});
  }

  async verifyMessage(
    message: string,
    signature: string,
    salt?: string,
    purpose: SignaturePurpose = 'message',
  ): Promise<boolean> {
    return this.invoke<boolean>('identity.verify', {message, signature, salt: salt ?? '', purpose});
  }

  async signAndEncryptFor(message: string, recipient: ExternalIdentity): Promise<string> {
    requireHqcFor(recipient.encryptionKeyType);
    return this.invoke<string>('identity.signEncrypt', {recipient, message});
  }

  async signAndEncryptForMany(
    message: string,
    recipients: ExternalIdentity[],
    options?: {
      attachmentManifest?: MultiRecipientAttachmentManifestEntry[];
      contentKeyHex?: string;
    },
  ): Promise<MultiRecipientEncryption> {
    if (!Array.isArray(recipients) || recipients.length === 0) {
      throw new Error('at least one recipient is required');
    }
    recipients.forEach(recipient => requireHqcFor(recipient.encryptionKeyType));
    return this.invoke<MultiRecipientEncryption>('identity.signEncryptMany', {
      message,
      recipients,
      attachmentManifest: (options?.attachmentManifest ?? []).map(entry => ({
        attachmentId: entry.attachmentId,
        ciphertextSha256: entry.ciphertextSha256,
      })),
      ...(options?.contentKeyHex ? {contentKey: options.contentKeyHex} : {}),
    });
  }

  async decryptAndVerify(ciphertext: string, sender: ExternalIdentity): Promise<VerifiedMessage> {
    return this.invoke<VerifiedMessage>('identity.decryptVerify', {ciphertext, sender});
  }

  async decryptAndVerifyMulti(
    payload: MultiRecipientPayload,
    sender: ExternalIdentity,
  ): Promise<VerifiedMultiMessage> {
    return this.invoke<VerifiedMultiMessage>('identity.decryptVerifyMany', {
      payload: {
        recipients: payload.recipients,
        contentNonce: payload.contentNonce,
        ciphertext: payload.ciphertext,
      },
      sender,
    });
  }

  /** Unsigned KEM decryption (TypeScript core: `identity.encryptionKey.decrypt`). */
  async decrypt(ciphertext: string): Promise<string> {
    const plaintext = await this.invoke<string>('identity.decrypt', {ciphertext});
    return Buffer.from(plaintext, 'base64').toString('utf8');
  }

  async attachDetail(path: string, detail: string): Promise<void> {
    this.pub = await this.invoke<IdentityPublicData>('identity.attachDetail', {
      path,
      detail,
      timestamp: Date.now(),
    });
  }

  /**
   * Signed detail proof at the current detailsNonce. With `advanceNonce: false` the
   * nonce is left in place (throwaway proofs that are never published as details).
   */
  async createDetailProof(
    path: string,
    detail: string,
    options: {advanceNonce?: boolean} = {},
  ): Promise<string> {
    const result = await this.invoke<{proof: string; public: IdentityPublicData}>(
      'identity.createDetailProof',
      {path, detail, timestamp: Date.now(), advanceNonce: options.advanceNonce ?? true},
    );
    this.pub = result.public;
    return result.proof;
  }

  async removeDetail(path: string): Promise<void> {
    this.pub = await this.invoke<IdentityPublicData>('identity.removeDetail', {path});
  }

  async getDetail(path: string): Promise<string | null> {
    if (!hasOwn(this.pub.details ?? {}, path)) return null;
    return this.invoke<string | null>('identity.getDetail', {path});
  }

  async revokeDetail(path: string, reason?: string): Promise<string> {
    if (!hasOwn(this.pub.details ?? {}, path)) {
      throw new Error(`Detail not found: ${path}`);
    }
    const result = await this.invoke<{certificate: string; public: IdentityPublicData}>(
      'identity.revoke',
      {type: 'detail', target: path, timestamp: Date.now(), ...(reason !== undefined ? {reason} : {})},
    );
    this.pub = result.public;
    return result.certificate;
  }

  async createIdentityRevocation(reason?: string): Promise<string> {
    if (this.pub.revocationCertificate) throw new Error('Identity is already revoked');
    const result = await this.invoke<{certificate: string; public: IdentityPublicData}>(
      'identity.revoke',
      {type: 'identity', timestamp: Date.now(), ...(reason !== undefined ? {reason} : {})},
    );
    this.pub = result.public;
    return result.certificate;
  }

  /** Pre-signed certificate in the emergency nonce space; does not revoke this identity. */
  async generateEmergencyRevocationCertificate(reason?: string): Promise<string> {
    return this.invoke<string>('identity.emergencyRevocation', {
      timestamp: Date.now(),
      ...(reason !== undefined ? {reason} : {}),
    });
  }

  /** Frees the native private keys now instead of waiting for idle eviction. */
  async release(): Promise<void> {
    const handle = this.handle;
    if (handle === null) return;
    this.handle = null;
    finalizer?.unregister(this);
    await callNative('identity.release', {handle});
  }
}

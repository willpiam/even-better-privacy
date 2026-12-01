/**
 * Jest stand-in for `src/nativeCore/ebpNativeCoreModule.ts`.
 *
 * Answers the libebp_core JSON ops with the TypeScript core so service and
 * screen tests run the real facade without the Android library. Never bundled:
 * `metro.config.js` blocks every core module this file imports.
 */
import {Buffer} from 'buffer';
import {gcm} from '@noble/ciphers/aes';
import {DecryptionAuthError, StorageFormatError} from '../../core/AES';
import {base64ToBytes, bytesToBase64} from '../../core/Base64';
import type {ExternalIdentity} from '../../core/ExternalIdentity';
import {setExperimentalHqcEnabled} from '../../core/Hqc';
import {indexToChange, type HdProfile} from '../../core/HdPath';
import {
  createHierarchyCertificate,
  decodeHierarchyCertificate,
  encodeHierarchyCertificate,
  getHierarchySignaturePayload,
  validateHierarchyCertificateDraft,
} from '../../core/HierarchyCertificate';
import {hexToString} from '../../core/Hex';
import {Identity} from '../../core/Identity';
import {generateMnemonic, mnemonicToSeed, validateMnemonic} from '../../core/Mnemonic';

export type EbpNativeCoreModule = {
  isAvailable(): boolean;
  callSync(op: string, argsJson: string): string;
  call(op: string, argsJson: string): Promise<string>;
};

type Args = Record<string, any>;

class OpError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

const PROFILES: HdProfile[] = [
  'dilithium',
  'sphincs',
  'dilithium-hqc',
  'sphincs-hqc',
  'dilithium-frodokem',
  'sphincs-frodokem',
];

const handles = new Map<number, Identity>();
let nextHandle = 1;

function register(identity: Identity) {
  const handle = nextHandle++;
  handles.set(handle, identity);
  return {handle, public: identity.publicData};
}

function held(args: Args): Identity {
  const identity = handles.get(args.handle);
  if (!identity) throw new OpError('bad_handle', 'Unknown identity handle');
  return identity;
}

function hdIdentity(args: Args, index: number): Identity {
  const profile = PROFILES[args.profile];
  if (!profile) throw new OpError('invalid_argument', 'Unknown HD profile');
  return Identity.fromAccount(mnemonicToSeed(args.mnemonic, args.passphrase ?? ''), {
    profile,
    account: args.account ?? 0,
    change: indexToChange(args.change ?? 0),
    index,
  });
}

function revocation(identity: Identity, args: Args) {
  const certificate =
    args.type === 'identity'
      ? identity.createIdentityRevocation(args.reason)
      : identity.revokeDetail(args.target, args.reason);
  return {certificate, public: identity.publicData};
}

const ops: Record<string, (args: Args) => unknown> = {
  version: () => 'reference',
  'hqc.setEnabled': args => setExperimentalHqcEnabled(!!args.enabled),

  'identity.create': args =>
    register(new Identity(args.signingKeyType, args.encryptionKeyType)),
  'identity.fromMnemonic': args => register(hdIdentity(args, args.index ?? 0)),
  'hd.fingerprints': args =>
    (args.indices as number[]).map(index => hdIdentity(args, index).toFingerprint()),
  'identity.readPublic': args => Identity.readPublicData(args.storage),
  'identity.load': args =>
    register(Identity.fromStorageFormatWithKey(args.storage, base64ToBytes(args.key))),
  'identity.release': args => {
    handles.delete(args.handle);
    return null;
  },
  'identity.releaseAll': () => {
    handles.clear();
    return null;
  },
  'identity.public': args => held(args).publicData,
  'identity.publicExport': args =>
    held(args).toPublicExport({
      includeSigningKey: args.includeSigningKey,
      includeEncryptionKey: args.includeEncryptionKey,
      includeDetails: args.includeDetails,
    }),
  'identity.store': args =>
    held(args).toStorageFormatWithKey(base64ToBytes(args.key), base64ToBytes(args.salt)),

  'identity.sign': args =>
    held(args).signMessage(args.message, args.salt || undefined, args.purpose),
  'identity.verify': args =>
    held(args).verifyMessage(args.message, args.signature, args.salt || undefined, args.purpose),
  'identity.decrypt': args =>
    Buffer.from(held(args).encryptionKey.decrypt(args.ciphertext), 'utf8').toString('base64'),
  'identity.signEncrypt': args =>
    held(args).signAndEncryptFor(args.message, args.recipient as ExternalIdentity),
  'identity.signEncryptMany': args =>
    held(args).signAndEncryptForMany(args.message, args.recipients, {
      attachmentManifest: args.attachmentManifest,
      contentKeyHex: args.contentKey,
    }),
  'identity.decryptVerify': args => held(args).decryptAndVerify(args.ciphertext, args.sender),
  'identity.decryptVerifyMany': args =>
    held(args).decryptAndVerifyMulti(args.payload, args.sender),

  'identity.attachDetail': args => {
    const identity = held(args);
    identity.attachDetail(args.path, args.detail);
    return identity.publicData;
  },
  'identity.createDetailProof': args => {
    const identity = held(args);
    const nonce = identity.detailsNonce;
    const proof = identity.createDetailProof(args.path, args.detail);
    if (args.advanceNonce === false) identity.detailsNonce = nonce;
    return {proof, public: identity.publicData};
  },
  'identity.removeDetail': args => {
    const identity = held(args);
    identity.details.delete(args.path);
    return identity.publicData;
  },
  'identity.getDetail': args => held(args).getDetail(args.path),
  'identity.revoke': args => revocation(held(args), args),
  'identity.emergencyRevocation': args =>
    held(args).generateEmergencyRevocationCertificate(args.reason),

  'external.verify': args =>
    Identity.VerifySignature(
      args.identity,
      args.message,
      args.signature,
      args.salt || undefined,
      args.purpose,
    ),
  'external.encrypt': args => Identity.EncryptFor(args.recipient, args.message),

  'mnemonic.generate': args => generateMnemonic(args.strength),
  'mnemonic.validate': args => validateMnemonic(args.mnemonic),

  'hierarchy.unsigned': args =>
    createHierarchyCertificate(args.masterFingerprint, args.childFingerprint, {
      timestamp: args.timestamp,
      expiry: args.expiry,
      context: args.context,
      salt: args.salt,
    }),
  'hierarchy.signaturePayload': args => getHierarchySignaturePayload(args.certificate),
  'hierarchy.encode': args => encodeHierarchyCertificate(args.certificate),
  'hierarchy.decode': args => decodeHierarchyCertificate(args.encoded),
  'hierarchy.decodeDraft': args => {
    const cert = JSON.parse(hexToString(args.encoded));
    return validateHierarchyCertificateDraft(cert).ok ? cert : null;
  },

  'aesGcm.encrypt': args =>
    bytesToBase64(gcm(base64ToBytes(args.key), base64ToBytes(args.iv)).encrypt(base64ToBytes(args.data))),
  'aesGcm.decrypt': args => {
    try {
      return bytesToBase64(
        gcm(base64ToBytes(args.key), base64ToBytes(args.iv)).decrypt(base64ToBytes(args.data)),
      );
    } catch {
      throw new OpError('auth_failed', 'Decryption failed');
    }
  },
};

function failure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code =
    error instanceof OpError
      ? error.code
      : error instanceof DecryptionAuthError
      ? 'auth_failed'
      : error instanceof StorageFormatError
      ? 'storage_format'
      : 'error';
  return JSON.stringify({ok: false, error: code, message});
}

function lookup(op: string): (args: Args) => unknown {
  const handler = ops[op];
  if (!handler) throw new OpError('unknown_op', `Unknown op: ${op}`);
  return handler;
}

export const referenceEbpNativeCore: EbpNativeCoreModule = {
  isAvailable: () => true,
  callSync(op, argsJson) {
    try {
      const value = lookup(op)(JSON.parse(argsJson));
      return JSON.stringify({ok: true, value: value ?? null});
    } catch (error) {
      return failure(error);
    }
  },
  async call(op, argsJson) {
    try {
      const value = await lookup(op)(JSON.parse(argsJson));
      return JSON.stringify({ok: true, value: value ?? null});
    } catch (error) {
      return failure(error);
    }
  },
};

export function getEbpNativeCoreModule(): EbpNativeCoreModule | null {
  return referenceEbpNativeCore;
}

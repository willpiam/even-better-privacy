import {disableBiometricUnlock} from './biometricUnlock';
import {clearMailDataCache} from './mail/mailCache';
import RNFS from 'react-native-fs';
import {writeFileAtomic} from './atomicFile';
import {
  DecryptionAuthError,
  Identity,
  randomBytes,
  readAesHeader,
  type IdentityPublicData,
} from '../ebpCore';
import {deriveIdentityKey} from './argon2';
import type {AppState, SigningType, StoredIdentityMeta} from '../types';
import {sameBytes} from './unlockSessionLogic';
import {KeyedQueue} from '../../../common/KeyedQueue';
import {
  cacheUnlockedIdentity,
  captureUnlockGeneration,
  getUnlockMaterial,
  lock as lockIdentitySession,
} from './unlockSession';

export const BASE_DIR = `${RNFS.DocumentDirectoryPath}/ebp`;
const STATE_FILE = `${BASE_DIR}/state.json`;
const CONTACTS_DIR = `${BASE_DIR}/contacts`;
const CERTIFICATES_DIR = `${BASE_DIR}/certificates`;
const PENDING_CERTIFICATES_FILE = `${BASE_DIR}/pending-certificates.json`;

/** No cached key, or the session was idle-locked. */
export class IdentityLockedError extends Error {
  readonly code = 'identity_locked';
  constructor(message = 'identity locked') {
    super(message);
    this.name = 'IdentityLockedError';
  }
}

/** Cached key no longer decrypts (salt change or corrupt ciphertext). The cache entry is dropped. */
export class IdentitySessionStaleError extends Error {
  readonly code = 'identity_session_stale';
  constructor(message = 'identity unlock is stale') {
    super(message);
    this.name = 'IdentitySessionStaleError';
  }
}

function identityPath(name: string): string {
  return `${BASE_DIR}/${name}.identity.json`;
}

function passwordBytes(password: string): Uint8Array {
  return new TextEncoder().encode(password);
}

async function writeIdentityStorage(
  path: string,
  identity: Identity,
  password: string,
  name: string,
  keepKey = false,
  createNew = false,
): Promise<{storageData: string; key: Uint8Array; salt: Uint8Array}> {
  if (!password) throw new Error('Password is required');
  const salt = randomBytes(16);
  const key = await deriveIdentityKey(passwordBytes(password), salt);
  try {
    const storageData = await identity.toStorageFormatWithKey(key, salt);
    if (!createNew) await disableBiometricUnlock(name);
    await writeFileAtomic(path, storageData, createNew);
    if (createNew) await disableBiometricUnlock(name);
    return {storageData, key, salt};
  } catch (error) {
    key.fill(0);
    throw error;
  } finally {
    if (!keepKey) {
      key.fill(0);
    }
  }
}

async function ensureBaseDir(): Promise<void> {
  const exists = await RNFS.exists(BASE_DIR);
  if (!exists) {
    await RNFS.mkdir(BASE_DIR);
  }
}

export async function ensureAppDirs(): Promise<void> {
  await ensureBaseDir();
  if (!(await RNFS.exists(CONTACTS_DIR))) {
    await RNFS.mkdir(CONTACTS_DIR);
  }
  if (!(await RNFS.exists(CERTIFICATES_DIR))) {
    await RNFS.mkdir(CERTIFICATES_DIR);
  }
}

function normalizeName(name: string): string {
  const value = name.trim();
  if (!value) {
    throw new Error('Identity name is required');
  }
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) {
    throw new Error(
      'Identity name must use only letters, numbers, dash, underscore',
    );
  }
  return value;
}

function publicDataToMeta(
  name: string,
  publicData: IdentityPublicData,
): StoredIdentityMeta {
  return {
    name,
    fingerprint: publicData.fingerprint,
    ...(publicData.revocationCertificate ? {revoked: true} : {}),
    signingKeyType: publicData.signingKeyType as SigningType,
    encryptionKeyType: publicData.encryptionKeyType,
  };
}

function parseEncryptedField(raw: string): string {
  const parsed = JSON.parse(raw) as {encrypted?: unknown};
  if (typeof parsed.encrypted !== 'string') {
    throw new Error('Missing encrypted private identity data');
  }
  return parsed.encrypted;
}

export async function listIdentities(): Promise<StoredIdentityMeta[]> {
  await ensureBaseDir();
  const entries = await RNFS.readDir(BASE_DIR);
  const identities: StoredIdentityMeta[] = [];

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.identity.json')) {
      continue;
    }
    const name = entry.name.replace(/\.identity\.json$/, '');
    const raw = await RNFS.readFile(entry.path, 'utf8');
    const publicData = Identity.readPublicData(raw);
    if (!publicData) {
      continue;
    }
    identities.push(publicDataToMeta(name, publicData));
  }

  identities.sort((a, b) => a.name.localeCompare(b.name));
  return identities;
}

export async function persistIdentity(params: {
  name: string;
  password: string;
  identity: Identity;
  overwrite?: boolean;
  unlock?: boolean;
}): Promise<StoredIdentityMeta> {
  const name = normalizeName(params.name);
  const isCurrent = params.unlock ? captureUnlockGeneration(name) : null;
  await ensureBaseDir();
  const path = identityPath(name);
  const exists = await RNFS.exists(path);
  if (exists && params.overwrite !== true) {
    throw new Error('Identity already exists');
  }
  const {storageData, key, salt} = await writeIdentityStorage(
    path,
    params.identity,
    params.password,
    name,
    params.unlock === true,
    params.overwrite !== true,
  );
  const publicData = Identity.readPublicData(storageData);
  if (!publicData) {
    if (params.unlock) key.fill(0);
    throw new Error('Failed to read identity public data');
  }
  if (params.unlock && isCurrent) {
    try {
      await cacheUnlockedIdentity(name, key, salt, isCurrent);
    } catch (error) {
      key.fill(0);
      throw error;
    }
    const {unlockMailWithIdentityPassword} = await import('./mail/accountStore');
    await unlockMailWithIdentityPassword(name, params.password, isCurrent);
    if (!isCurrent()) {
      throw new Error('Identity unlock cancelled by lock');
    }
  }
  await setCurrentIdentity(name);
  return publicDataToMeta(name, publicData);
}

async function decryptIdentity(raw: string, password: string) {
  if (!password) throw new Error('Password is required');
  const {salt} = readAesHeader(parseEncryptedField(raw));
  const key = await deriveIdentityKey(passwordBytes(password), salt);
  try {
    return {identity: await Identity.fromStorageFormatWithKey(raw, key), key, salt};
  } catch (error) {
    key.fill(0);
    throw error;
  }
}

export async function loadIdentity(
  name: string,
  password: string,
): Promise<Identity> {
  if (!password) {
    throw new Error('Password is required');
  }
  await ensureAppDirs();
  const path = identityPath(normalizeName(name));
  const exists = await RNFS.exists(path);
  if (!exists) {
    throw new Error('Identity not found');
  }
  const raw = await RNFS.readFile(path, 'utf8');
  const material = await decryptIdentity(raw, password);
  material.key.fill(0);
  return material.identity;
}

/**
 * Derive the storage key, cache it for the idle session, and verify it decrypts.
 * Returns the normalized identity name.
 */
export async function unlockIdentity(
  name: string,
  password: string,
): Promise<string> {
  if (!password) {
    throw new Error('Password is required');
  }
  const normalized = normalizeName(name);
  const isCurrent = captureUnlockGeneration(normalized);
  await ensureAppDirs();
  const path = identityPath(normalized);
  if (!(await RNFS.exists(path))) {
    throw new Error('Identity not found');
  }
  const raw = await RNFS.readFile(path, 'utf8');
  let decrypted: Awaited<ReturnType<typeof decryptIdentity>>;
  try {
    decrypted = await decryptIdentity(raw, password);
  } catch (error) {
    if (error instanceof DecryptionAuthError) {
      throw new Error('Wrong password');
    }
    throw error;
  }
  const {key, salt} = decrypted;
  await decrypted.identity.release();
  try {
    await cacheUnlockedIdentity(normalized, key, salt, isCurrent);
  } catch (error) {
    key.fill(0);
    throw error;
  }
  const {unlockMailWithIdentityPassword} = await import('./mail/accountStore');
  await unlockMailWithIdentityPassword(normalized, password, isCurrent);
  if (!isCurrent()) {
    throw new Error('Identity unlock cancelled by lock');
  }
  return normalized;
}

/**
 * Re-read the identity with the cached storage key.
 * A salt change or decrypt failure evicts the session and throws
 * {@link IdentitySessionStaleError}. A missing session throws
 * {@link IdentityLockedError}.
 */
export async function readUnlockedIdentityStorage(
  name: string,
): Promise<{raw: string; key: Uint8Array}> {
  const normalized = normalizeName(name);
  const material = getUnlockMaterial(normalized);
  if (!material) {
    throw new IdentityLockedError();
  }
  await ensureAppDirs();
  const path = identityPath(normalized);
  if (!(await RNFS.exists(path))) {
    lockIdentitySession(normalized);
    throw new IdentityLockedError();
  }
  const raw = await RNFS.readFile(path, 'utf8');
  let salt: Uint8Array;
  try {
    salt = readAesHeader(parseEncryptedField(raw)).salt;
  } catch {
    lockIdentitySession(normalized);
    throw new IdentitySessionStaleError();
  }
  if (!sameBytes(salt, material.salt)) {
    lockIdentitySession(normalized);
    throw new IdentitySessionStaleError();
  }
  return {raw, key: material.key};
}

export async function loadIdentityUnlocked(name: string): Promise<Identity> {
  const normalized = normalizeName(name);
  const {raw, key} = await readUnlockedIdentityStorage(name);
  try {
    return await Identity.fromStorageFormatWithKey(raw, key);
  } catch {
    lockIdentitySession(normalized);
    throw new IdentitySessionStaleError();
  }
}

/** Re-save with the cached key and salt so the session stays valid. */
export async function saveIdentityUnlocked(
  name: string,
  identity: Identity,
): Promise<void> {
  const normalized = normalizeName(name);
  const material = getUnlockMaterial(normalized);
  if (!material) {
    throw new IdentityLockedError();
  }
  await ensureAppDirs();
  const storageData = await identity.toStorageFormatWithKey(
    material.key,
    material.salt,
  );
  await writeFileAtomic(identityPath(normalized), storageData);
}

/** Password path for creation flows; otherwise the unlock session. */
export async function loadIdentityForUse(
  name: string,
  password?: string,
): Promise<Identity> {
  if (password) {
    return loadIdentity(name, password);
  }
  return loadIdentityUnlocked(name);
}

export async function saveIdentityForUse(
  name: string,
  identity: Identity,
  password?: string,
): Promise<void> {
  if (password) {
    await saveIdentity(name, password, identity);
    return;
  }
  await saveIdentityUnlocked(name, identity);
}

const identityMutations = new KeyedQueue();

/** Serialize the entire load, update, and save, rather than just the write. */
export async function mutateIdentityForUse<T>(
  name: string,
  password: string | undefined,
  mutate: (identity: Identity) => T | Promise<T>,
): Promise<{identity: Identity; result: T}> {
  return identityMutations.run(normalizeName(name), async () => {
    const identity = await loadIdentityForUse(name, password);
    const result = await mutate(identity);
    await saveIdentityForUse(name, identity, password);
    return {identity, result};
  });
}

export async function importIdentity(params: {
  storageJson: string;
  name?: string;
  overwrite?: boolean;
}): Promise<StoredIdentityMeta> {
  const parsed = JSON.parse(params.storageJson) as {encrypted?: unknown};
  if (typeof parsed.encrypted !== 'string') {
    throw new Error('Invalid identity file: missing encrypted field');
  }
  const publicData = Identity.readPublicData(params.storageJson);
  if (!publicData) {
    throw new Error('Invalid identity file: missing public data');
  }
  const name = normalizeName(
    params.name ?? publicData.fingerprint.slice(0, 16),
  );
  await ensureBaseDir();
  const path = identityPath(name);
  const exists = await RNFS.exists(path);
  if (exists && params.overwrite !== true) {
    throw new Error('Identity already exists; enable overwrite to replace');
  }
  const createNew = params.overwrite !== true;
  if (!createNew) {
    await disableBiometricUnlock(name);
    lockIdentitySession(name);
  }
  await writeFileAtomic(path, params.storageJson, createNew);
  if (createNew) {
    await disableBiometricUnlock(name);
    lockIdentitySession(name);
  }
  return publicDataToMeta(name, publicData);
}

export async function deleteIdentity(name: string): Promise<void> {
  const normalized = normalizeName(name);
  await ensureBaseDir();
  const path = identityPath(normalized);
  if (!(await RNFS.exists(path))) {
    throw new Error('Identity not found');
  }
  await disableBiometricUnlock(normalized);
  await RNFS.unlink(path);
  lockIdentitySession(normalized);
  const current = await getCurrentIdentity();
  if (current === normalized) {
    await setCurrentIdentity(null);
  }
}

export async function readIdentityRaw(name: string): Promise<string> {
  await ensureAppDirs();
  const path = identityPath(normalizeName(name));
  const exists = await RNFS.exists(path);
  if (!exists) {
    throw new Error('Identity not found');
  }
  return RNFS.readFile(path, 'utf8');
}

export async function saveIdentity(
  name: string,
  password: string,
  identity: Identity,
): Promise<void> {
  await ensureAppDirs();
  const path = identityPath(normalizeName(name));
  await writeIdentityStorage(path, identity, password, normalizeName(name));
}

export async function getCurrentIdentityRequired(): Promise<string> {
  const current = await getCurrentIdentity();
  if (!current) {
    throw new Error('No current identity selected');
  }
  return current;
}

export function getContactsDir(): string {
  return CONTACTS_DIR;
}

export function getCertificatesDir(): string {
  return CERTIFICATES_DIR;
}

export function getPendingCertificatesFile(): string {
  return PENDING_CERTIFICATES_FILE;
}

export async function setCurrentIdentity(name: string | null): Promise<void> {
  await ensureBaseDir();
  const payload: AppState = {currentIdentity: name};
  await writeFileAtomic(STATE_FILE, JSON.stringify(payload));
  clearMailDataCache();
}

export async function getCurrentIdentity(): Promise<string | null> {
  await ensureBaseDir();
  const exists = await RNFS.exists(STATE_FILE);
  if (!exists) {
    return null;
  }
  const raw = await RNFS.readFile(STATE_FILE, 'utf8');
  try {
    const parsed = JSON.parse(raw) as AppState;
    return parsed.currentIdentity ?? null;
  } catch {
    return null;
  }
}

/** Public identity data for the current wallet (no password unlock). */
export async function readCurrentIdentityPublic(): Promise<{
  name: string;
  publicData: IdentityPublicData;
} | null> {
  const name = await getCurrentIdentity();
  if (!name) {
    return null;
  }
  const path = identityPath(normalizeName(name));
  if (!(await RNFS.exists(path))) {
    return null;
  }
  const raw = await RNFS.readFile(path, 'utf8');
  const publicData = Identity.readPublicData(raw);
  if (!publicData) {
    return null;
  }
  return {name, publicData};
}

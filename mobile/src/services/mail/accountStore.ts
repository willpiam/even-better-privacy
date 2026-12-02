import {KeyedQueue} from "../../../../common/KeyedQueue.ts";
import {writeFileAtomic} from "../atomicFile";
import {clearMailDataCache} from './mailCache';
import RNFS from 'react-native-fs';
import {randomBytes} from '../../ebpCore';
import {bytesToBase64, base64ToBytes} from '../../ebpCore';
import {aesGcmDecrypt, aesGcmEncrypt} from '../../nativeCore/symmetric';
import {
  deriveMailSecretsKey,
  MAIL_SECRETS_KDF_ITERATIONS,
} from './pbkdf2Native';
import {
  type MailAccountRecord,
  type MailAccountStore,
  type MailAuthSecrets,
} from './types';
import {ensureIdentityMailDir, mailAccountPath, mailSecretsPath} from './paths';
import {onIdentityLocked} from '../unlockSession';
import {
  DEFAULT_MAIL_STORE,
  deleteAccountFromStore,
  filterPersistableSecrets,
  isEncryptedSecretsEnvelope,
  mailSecretsStoreKey,
  mergeMailAccountRecord,
  parseMailAccountStore,
  resolveSelectedAccountId,
  upsertAccountInStore,
} from './accountStoreLogic';

export {
  DEFAULT_MAIL_STORE,
  deleteAccountFromStore,
  filterPersistableSecrets,
  isEncryptedSecretsEnvelope,
  mailSecretsStoreKey,
  mergeMailAccountRecord,
  parseMailAccountStore,
  resolveSelectedAccountId,
  upsertAccountInStore,
} from './accountStoreLogic';

const accountUpdates = new KeyedQueue();
const secretsMemory = new Map<string, MailAuthSecrets>();
const pinMemory = new Map<string, string>();

export class MailSecretsLockedError extends Error {
  constructor() {
    super('Mail secrets locked; unlock your identity first');
  }
}

function getSecretsStoreInMemory(
  identityName: string,
): Record<string, MailAuthSecrets> {
  const out: Record<string, MailAuthSecrets> = {};
  const prefix = `${identityName}:`;
  for (const [key, secrets] of secretsMemory.entries()) {
    if (key.startsWith(prefix)) {
      out[key.slice(prefix.length)] = secrets;
    }
  }
  return out;
}

function setSecretsStoreInMemory(
  identityName: string,
  store: Record<string, MailAuthSecrets>,
  pin?: string,
): void {
  const prefix = `${identityName}:`;
  for (const key of [...secretsMemory.keys()]) {
    if (key.startsWith(prefix)) {
      secretsMemory.delete(key);
    }
  }
  for (const [accountId, secrets] of Object.entries(store)) {
    secretsMemory.set(mailSecretsStoreKey(identityName, accountId), secrets);
  }
  if (pin) {
    pinMemory.set(identityName, pin);
  }
}

export function getMailPinInMemory(identityName: string): string | null {
  return pinMemory.get(identityName) ?? null;
}

/** Drop decrypted mail secrets and the remembered PIN for one identity, or all. */
export function clearMailSecretsMemory(identityName?: string): void {
  clearMailDataCache();
  if (!identityName) {
    secretsMemory.clear();
    pinMemory.clear();
    return;
  }
  const prefix = `${identityName}:`;
  for (const key of [...secretsMemory.keys()]) {
    if (key.startsWith(prefix)) {
      secretsMemory.delete(key);
    }
  }
  pinMemory.delete(identityName);
}

export function hasMailSecretsInMemory(identityName: string): boolean {
  const prefix = `${identityName}:`;
  for (const key of secretsMemory.keys()) {
    if (key.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

export async function getMailSecretsStatus(
  identityName: string,
): Promise<{inMemory: boolean; locked: boolean}> {
  if (hasMailSecretsInMemory(identityName)) {
    return {inMemory: true, locked: false};
  }
  const path = mailSecretsPath(identityName);
  if (!(await RNFS.exists(path))) {
    return {inMemory: false, locked: false};
  }
  const raw = await RNFS.readFile(path, 'utf8');
  try {
    const parsed = JSON.parse(raw) as unknown;
    return {inMemory: false, locked: isEncryptedSecretsEnvelope(parsed)};
  } catch {
    return {inMemory: false, locked: false};
  }
}

async function readMailSecretsVault(
  identityName: string,
  pin: string,
): Promise<Record<string, MailAuthSecrets>> {
  const path = mailSecretsPath(identityName);
  if (!(await RNFS.exists(path))) {
    return {};
  }
  const raw = await RNFS.readFile(path, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('Invalid email secrets file');
  }
  if (isEncryptedSecretsEnvelope(parsed)) {
    let decrypted: Record<string, MailAuthSecrets>;
    try {
      decrypted = await decryptSecretsStore(pin, raw);
    } catch {
      throw new Error(
        'Stored mail credentials could not be unlocked with the identity password',
      );
    }
    const store = await readMailStore(identityName, true);
    const accountIds = new Set(store.accounts.map(account => account.id));
    const retained = Object.fromEntries(
      Object.entries(decrypted).filter(([id]) => accountIds.has(id)),
    );
    // Older versions could leave encrypted entries for removed accounts.
    if (
      Object.keys(retained).length !== Object.keys(decrypted).length &&
      await RNFS.exists(mailAccountPath(identityName))
    ) {
      await writeMailSecretsVault(identityName, pin, retained);
    }
    return retained;
  }
  throw new Error('Unsupported mail credential format');
}

/** Called only after the identity password has been verified. */
export async function unlockMailWithIdentityPassword(
  identityName: string,
  password: string,
  isCurrent = () => true,
): Promise<boolean> {
  return accountUpdates.run(identityName, async () => {
    if (!isCurrent()) return false;
    try {
      const retained = await readMailSecretsVault(identityName, password);
      if (!isCurrent()) return false;
      setSecretsStoreInMemory(identityName, retained, password);
      return true;
    } catch {
      if (isCurrent()) {
        setSecretsStoreInMemory(identityName, {});
        pinMemory.delete(identityName);
      }
      return false;
    }
  });
}

export async function persistMailSecretsStore(
  identityName: string,
): Promise<void> {
  const pin = pinMemory.get(identityName);
  const secrets = getSecretsStoreInMemory(identityName);
  const store = await readMailStore(identityName);
  const secretStore = filterPersistableSecrets(store.accounts, secrets);
  if (!pin) {
    if (Object.keys(secretStore).length === 0) return;
    throw new Error('Unlock your identity to save encrypted mail credentials');
  }
  await writeMailSecretsVault(identityName, pin, secretStore);
}

async function writeMailSecretsVault(
  identityName: string,
  pin: string,
  secretStore: Record<string, MailAuthSecrets>,
): Promise<void> {
  const secretsPath = mailSecretsPath(identityName);
  if (Object.keys(secretStore).length === 0) {
    if (await RNFS.exists(secretsPath)) {
      await RNFS.unlink(secretsPath);
    }
    return;
  }
  await saveEncryptedSecrets(identityName, pin, secretStore);
}

export async function saveMailAccountWithSecrets(
  identityName: string,
  params: {
    record: Omit<MailAccountRecord, 'createdAt' | 'updatedAt'>;
    imapPassword?: string;
    smtpPassword?: string;
  },
): Promise<MailAccountRecord> {
  return accountUpdates.run(identityName, async () => {
  const {record, imapPassword, smtpPassword} = params;
  const accountId = record.id;
  const existingSecrets = getMailSecretsInMemory(identityName, accountId);
  const nextSecrets: MailAuthSecrets = {
    imapPassword:
      imapPassword && imapPassword.length > 0
        ? imapPassword
        : existingSecrets?.imapPassword ?? '',
    smtpPassword:
      smtpPassword && smtpPassword.length > 0
        ? smtpPassword
        : existingSecrets?.smtpPassword ?? '',
  };
  if (!nextSecrets.imapPassword || !nextSecrets.smtpPassword) {
    throw new Error('IMAP and SMTP passwords are required');
  }
  const effectivePin = pinMemory.get(identityName);
  if (record.config.persistSecrets && !effectivePin) {
    throw new Error('Unlock your identity to save encrypted mail credentials');
  }
  const saved = await upsertMailAccountUnlocked(identityName, record);
  setMailSecretsInMemory(identityName, accountId, nextSecrets);
  if (record.config.persistSecrets) {
    if (!effectivePin) {
      throw new Error(
        'Unlock your identity to save encrypted mail credentials',
      );
    }
    pinMemory.set(identityName, effectivePin);
    await persistMailSecretsStore(identityName);
  } else if (pinMemory.has(identityName)) {
    await persistMailSecretsStore(identityName);
  }
  return saved;
  });
}

export async function readMailStore(
  identityName: string,
  strict = false,
): Promise<MailAccountStore> {
  await ensureIdentityMailDir(identityName);
  const path = mailAccountPath(identityName);
  if (!(await RNFS.exists(path))) {
    return {...DEFAULT_MAIL_STORE, accounts: []};
  }
  const raw = await RNFS.readFile(path, 'utf8');
  return parseMailAccountStore(raw, strict);
}

export async function writeMailStore(
  identityName: string,
  store: MailAccountStore,
): Promise<void> {
  await ensureIdentityMailDir(identityName);
  await writeFileAtomic(
    mailAccountPath(identityName),
    JSON.stringify(store, null, 2),
  );
  clearMailDataCache();
}

export async function upsertMailAccount(
  identityName: string,
  record: Omit<MailAccountRecord, 'createdAt' | 'updatedAt'> & {
    createdAt?: number;
    updatedAt?: number;
  },
): Promise<MailAccountRecord> {
  return accountUpdates.run(identityName, () => upsertMailAccountUnlocked(identityName, record));
}

async function upsertMailAccountUnlocked(
  identityName: string,
  record: Omit<MailAccountRecord, 'createdAt' | 'updatedAt'> & {
    createdAt?: number;
    updatedAt?: number;
  },
): Promise<MailAccountRecord> {
  const store = await readMailStore(identityName);
  const existing = store.accounts.find(a => a.id === record.id);
  const next = mergeMailAccountRecord(existing, record, Date.now());
  await writeMailStore(identityName, upsertAccountInStore(store, next));
  return next;
}

export async function deleteMailAccount(
  identityName: string,
  accountId: string,
): Promise<void> {
  return accountUpdates.run(identityName, async () => {
    const store = await readMailStore(identityName, true);
    if (!store.accounts.some(account => account.id === accountId)) return;
    const next = deleteAccountFromStore(store, accountId);
    const path = mailSecretsPath(identityName);
    const previousVault = await RNFS.exists(path)
      ? await RNFS.readFile(path, 'utf8')
      : null;
    if (previousVault !== null) {
      if (next.accounts.length > 0) {
        const pin = pinMemory.get(identityName);
        if (!pin) throw new MailSecretsLockedError();
        const saved = await decryptSecretsStore(pin, previousVault);
        delete saved[accountId];
        await writeMailSecretsVault(identityName, pin, saved);
      } else {
        await RNFS.unlink(path);
      }
    }
    try {
      await writeMailStore(identityName, next);
    } catch (error) {
      if (previousVault !== null) await writeFileAtomic(path, previousVault);
      throw error;
    }
    secretsMemory.delete(mailSecretsStoreKey(identityName, accountId));
  });
}

export async function selectMailAccount(
  identityName: string,
  accountId: string,
): Promise<void> {
  return accountUpdates.run(identityName, async () => {
  const store = await readMailStore(identityName);
  if (!store.accounts.some(a => a.id === accountId)) {
    throw new Error('Mail account not found');
  }
  store.selectedAccountId = accountId;
  await writeMailStore(identityName, store);
  });
}

export function setMailSecretsInMemory(
  identityName: string,
  accountId: string,
  secrets: MailAuthSecrets,
): void {
  clearMailDataCache();
  secretsMemory.set(mailSecretsStoreKey(identityName, accountId), secrets);
}

export function getMailSecretsInMemory(
  identityName: string,
  accountId: string,
): MailAuthSecrets | null {
  return (
    secretsMemory.get(mailSecretsStoreKey(identityName, accountId)) ?? null
  );
}

export async function encryptSecretsStore(
  pin: string,
  secrets: Record<string, MailAuthSecrets>,
): Promise<string> {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = await deriveMailSecretsKey(
    pin,
    salt,
    MAIL_SECRETS_KDF_ITERATIONS,
  );
  const plaintext = new TextEncoder().encode(JSON.stringify(secrets));
  const ciphertext = await aesGcmEncrypt(key, iv, plaintext);
  return JSON.stringify({
    version: 1,
    algorithm: 'AES-GCM',
    kdf: 'PBKDF2-SHA-256',
    iterations: MAIL_SECRETS_KDF_ITERATIONS,
    salt: bytesToBase64(salt),
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(ciphertext),
  });
}

export async function decryptSecretsStore(
  pin: string,
  envelopeJson: string,
): Promise<Record<string, MailAuthSecrets>> {
  const envelope = JSON.parse(envelopeJson) as {
    salt: string;
    ciphertext: string;
    iv: string;
    iterations: number;
  };
  if (!isEncryptedSecretsEnvelope(envelope))
    throw new Error('Unsupported mail credential format');
  const salt = base64ToBytes(envelope.salt);
  const iv = base64ToBytes(envelope.iv);
  const key = await deriveMailSecretsKey(pin, salt, envelope.iterations);
  const decrypted = await aesGcmDecrypt(
    key,
    iv,
    base64ToBytes(envelope.ciphertext),
  );
  return JSON.parse(new TextDecoder().decode(decrypted)) as Record<
    string,
    MailAuthSecrets
  >;
}

export async function saveEncryptedSecrets(
  identityName: string,
  pin: string,
  secrets: Record<string, MailAuthSecrets>,
): Promise<void> {
  await ensureIdentityMailDir(identityName);
  const blob = await encryptSecretsStore(pin, secrets);
  await writeFileAtomic(mailSecretsPath(identityName), blob);
}

export async function resolveSelectedAccount(
  identityName: string,
  accountId?: string,
): Promise<{account: MailAccountRecord; secrets: MailAuthSecrets} | null> {
  return accountUpdates.run(identityName, async () => {
    const store = await readMailStore(identityName);
    const id = accountId ?? resolveSelectedAccountId(store);
    const account = store.accounts.find(a => a.id === id);
    if (!account) return null;
    const secrets = getMailSecretsInMemory(identityName, account.id);
    if (!secrets) throw new MailSecretsLockedError();
    return {account, secrets};
  });
}

onIdentityLocked(name => {
  clearMailSecretsMemory(name);
});

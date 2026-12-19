import {sha256} from '@noble/hashes/sha2.js';
import {Buffer} from 'buffer';
import {NativeModules} from 'react-native';
import {Identity as CoreIdentity} from '../../core/Identity';
import {Identity} from '../src/ebpCore';
import {
  persistIdentity,
  importIdentity,
  loadIdentity,
  unlockIdentity,
  mutateIdentityForUse,
  loadIdentityUnlocked,
} from '../src/services/storage';
import {writeFileAtomic} from '../src/services/atomicFile';
import {unlockMailWithIdentityPassword} from '../src/services/mail/accountStore';

jest.mock('../src/services/biometricUnlock', () => ({
  disableBiometricUnlock: jest.fn(async () => {}),
}));

const mockFiles = new Map<string, string>();
jest.mock('react-native', () => ({
  NativeModules: {
    EbpAtomicFile: {
      write: jest.fn(async (path: string, content: string) => {
        mockFiles.set(path, content);
      }),
      writeNew: jest.fn(async (path: string, content: string) => {
        if (mockFiles.has(path)) throw new Error('Identity already exists');
        mockFiles.set(path, content);
      }),
    },
  },
}));
jest.mock('react-native-fs', () => ({
  DocumentDirectoryPath: '/documents',
  exists: jest.fn(async (path: string) => !path.endsWith(".identity.json") || mockFiles.has(path)),
  mkdir: jest.fn(async () => {}),
  readFile: jest.fn(async (path: string) => mockFiles.get(path)),
  writeFile: jest.fn(async (path: string, content: string) => {
    mockFiles.set(path, content);
  }),
}));
jest.mock('../src/services/argon2', () => ({
  deriveIdentityKey: jest.fn(async (bytes: Uint8Array) =>
    require('@noble/hashes/sha2.js').sha256(bytes),
  ),
}));
jest.mock('../src/services/unlockSession', () => {
  const materials = new Map();
  return {
    captureUnlockGeneration: () => () => true,
    cacheUnlockedIdentity: jest.fn(
      async (name: string, key: Uint8Array, salt: Uint8Array) =>
        materials.set(name, {key: key.slice(), salt: salt.slice()}),
    ),
    getUnlockMaterial: (name: string) => materials.get(name),
    lock: (name: string) => materials.delete(name),
  };
});
jest.mock('../src/services/mail/accountStore', () => ({
  unlockMailWithIdentityPassword: jest.fn(async () => true),
}));

describe('mobile identity storage passwords and mutations', () => {
  it('allows only one exclusive creation across generate and import', async () => {
    const password = 'Disposable-Identity-42!';
    const name = 'race';
    const generated = await Identity.create('dilithium', 'kyber');
    const imported = new CoreIdentity('dilithium', 'kyber');
    const storageJson = imported.toStorageFormatWithKey(
      sha256(Buffer.from(password, 'utf8')),
      new Uint8Array(16),
    );
    NativeModules.EbpAtomicFile.writeNew.mockClear();
    try {
      const results = await Promise.allSettled([
        persistIdentity({name, password, identity: generated}),
        importIdentity({name, storageJson}),
      ]);
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
      expect(NativeModules.EbpAtomicFile.writeNew).toHaveBeenCalledTimes(2);
      const winner = results.find(result => result.status === 'fulfilled');
      if (winner?.status !== 'fulfilled') throw new Error('Missing winner');
      const stored = await loadIdentity(name, password);
      try {
        expect(stored.toFingerprint()).toBe(winner.value.fingerprint);
      } finally {
        await stored.release();
      }
    } finally {
      await generated.release();
    }
  });

  it('fails closed on an older native bridge without exclusive creation', async () => {
    const bridge = NativeModules.EbpAtomicFile;
    const writeNew = bridge.writeNew;
    bridge.writeNew = undefined;
    const path = '/documents/ebp/older-bridge.identity.json';
    try {
      await expect(writeFileAtomic(path, 'disposable', true)).rejects.toThrow(
        'Exclusive identity storage is unavailable',
      );
      expect(mockFiles.has(path)).toBe(false);
    } finally {
      bridge.writeNew = writeNew;
    }
  });

  it('preserves the existing identity when atomic replacement fails', async () => {
    const identity = await Identity.create('dilithium', 'kyber');
    await persistIdentity({
      name: 'atomic',
      password: 'password',
      identity,
      overwrite: true,
    });
    await unlockIdentity('atomic', 'password');
    const path = '/documents/ebp/atomic.identity.json';
    const original = mockFiles.get(path);
    NativeModules.EbpAtomicFile.write.mockRejectedValueOnce(
      new Error('disk full'),
    );
    await expect(
      mutateIdentityForUse('atomic', undefined, current =>
        current.attachDetail('name', 'Alice'),
      ),
    ).rejects.toThrow('disk full');
    expect(mockFiles.get(path)).toBe(original);
    expect((await loadIdentityUnlocked('atomic')).details.size).toBe(0);
  });
  it('creates, loads, and unlocks with exact password bytes', async () => {
    const identity = await Identity.create('dilithium', 'kyber');
    const password = ' Exact-Password-42! ';
    await persistIdentity({name: 'exact', password, identity, overwrite: true});
    const raw = mockFiles.get('/documents/ebp/exact.identity.json')!;
    const key = sha256(Buffer.from(password, 'utf8'));
    expect(CoreIdentity.fromStorageFormatWithKey(raw, key).toFingerprint()).toBe(
      identity.toFingerprint(),
    );
    expect((await loadIdentity('exact', password)).toFingerprint()).toBe(
      identity.toFingerprint(),
    );
    await unlockIdentity('exact', password);
    expect(unlockMailWithIdentityPassword).toHaveBeenLastCalledWith(
      'exact',
      password,
      expect.any(Function),
    );
  });

  it('never trims passwords and rejects older ciphertext before deriving a key', async () => {
    const identity = new CoreIdentity('dilithium', 'kyber');
    const password = ' Exact-Password-42! ';
    const key = sha256(Buffer.from(password.trim(), 'utf8'));
    const raw = identity.toStorageFormatWithKey(key, new Uint8Array(16));
    mockFiles.set('/documents/ebp/exact-only.identity.json', raw);
    await expect(loadIdentity('exact-only', password)).rejects.toThrow();
    expect(
      (await loadIdentity('exact-only', password.trim())).toFingerprint(),
    ).toBe(identity.toFingerprint());
    for (const version of [1, 2, 3]) {
      const data = JSON.parse(raw);
      const bytes = Buffer.from(data.encrypted, 'base64');
      bytes[0] = version;
      data.encrypted = bytes.toString('base64');
      mockFiles.set(
        '/documents/ebp/obsolete.identity.json',
        JSON.stringify(data),
      );
      await expect(unlockIdentity('obsolete', password)).rejects.toThrow(
        'Unsupported ciphertext version',
      );
    }
  });

  it('preserves concurrent updates and releases the queue after a failed mutation', async () => {
    const identity = await Identity.create('dilithium', 'kyber');
    const password = 'Concurrent-Password-42';
    await persistIdentity({
      name: 'concurrent',
      password,
      identity,
      overwrite: true,
    });
    await unlockIdentity('concurrent', password);
    await Promise.all(
      ['first', 'second'].map(path =>
        mutateIdentityForUse('concurrent', undefined, current =>
          current.attachDetail(path, path),
        ),
      ),
    );
    const loaded = await loadIdentityUnlocked('concurrent');
    expect([...loaded.details.keys()]).toEqual(['first', 'second']);
    expect(loaded.detailsNonce).toBe(2);
    await expect(
      mutateIdentityForUse('concurrent', undefined, () => {
        throw new Error('failed');
      }),
    ).rejects.toThrow('failed');
    await mutateIdentityForUse('concurrent', undefined, current =>
      current.attachDetail('third', 'three'),
    );
    expect((await loadIdentityUnlocked('concurrent')).details.size).toBe(3);
  });

  it('caches the unlock session when persistIdentity is called with unlock: true', async () => {
    const {deriveIdentityKey} = require('../src/services/argon2');
    jest.mocked(deriveIdentityKey).mockClear();
    const identity = await Identity.create('dilithium', 'kyber');
    const password = 'Fresh-Signup-Password-42!';
    await persistIdentity({
      name: 'fresh-unlocked',
      password,
      identity,
      overwrite: true,
      unlock: true,
    });
    expect(deriveIdentityKey).toHaveBeenCalledTimes(1);
    expect(unlockMailWithIdentityPassword).toHaveBeenLastCalledWith(
      'fresh-unlocked',
      password,
      expect.any(Function),
    );
    expect((await loadIdentityUnlocked('fresh-unlocked')).toFingerprint()).toBe(
      identity.toFingerprint(),
    );
  });
});

import {Identity as CoreIdentity} from '../../core/Identity';
import {Identity} from '../src/ebpCore';
import {referenceEbpNativeCore} from '../jest/ebpNativeCoreReference';
import {
  aesGcmDecrypt,
  aesGcmEncrypt,
  DecryptionAuthError,
} from '../src/nativeCore/symmetric';

const key = new Uint8Array(32).fill(7);
const salt = new Uint8Array(16).fill(3);

let alice: Identity;
let bob: Identity;
beforeAll(async () => {
  alice = await Identity.create('dilithium', 'kyber');
  bob = await Identity.create('dilithium', 'kyber');
});

test('storage written by the facade loads in TypeScript core and back', async () => {
  const storage = await alice.toStorageFormatWithKey(key, salt);
  expect(CoreIdentity.fromStorageFormatWithKey(storage, key).toFingerprint()).toBe(
    alice.toFingerprint(),
  );
  expect(Identity.readPublicData(storage)?.fingerprint).toBe(alice.toFingerprint());
  const reloaded = await Identity.fromStorageFormatWithKey(storage, key);
  expect(reloaded.toFingerprint()).toBe(alice.toFingerprint());
  await reloaded.release();
});

test('a wrong storage key surfaces as DecryptionAuthError', async () => {
  const storage = await alice.toStorageFormatWithKey(key, salt);
  await expect(
    Identity.fromStorageFormatWithKey(storage, new Uint8Array(32)),
  ).rejects.toBeInstanceOf(DecryptionAuthError);
});

test('signatures and sign-encrypt round-trip through the bridge', async () => {
  const signature = await alice.signMessage('hello', 'ab');
  expect(await Identity.VerifySignature(alice.summary, 'hello', signature, 'ab')).toBe(true);
  expect(await Identity.VerifySignature(alice.summary, 'hellx', signature, 'ab')).toBe(false);

  const ciphertext = await alice.signAndEncryptFor('secret', bob.summary);
  expect(await bob.decryptAndVerify(ciphertext, alice.summary)).toEqual({
    message: 'secret',
    verified: true,
    verifyStatus: 'valid',
  });

  const many = await alice.signAndEncryptForMany('group', [alice.summary, bob.summary]);
  const opened = await bob.decryptAndVerifyMulti(many, alice.summary);
  expect(opened.message).toBe('group');
  expect(opened.verified).toBe(true);

  expect(await bob.decrypt(await Identity.EncryptFor(bob.summary, 'plain'))).toBe('plain');
});

test('detail proofs can leave the saved nonce untouched', async () => {
  const nonce = alice.detailsNonce;
  expect(await alice.createDetailProof('mail::delete', 'x', {advanceNonce: false})).toMatch(
    /^[0-9a-f]+$/,
  );
  expect(alice.detailsNonce).toBe(nonce);
  await alice.attachDetail('email', 'alice@example.test');
  expect(alice.detailsNonce).toBe(nonce + 1);
  expect(await alice.getDetail('email')).toBe('alice@example.test');
  await alice.removeDetail('email');
  expect(alice.details.has('email')).toBe(false);
  expect(await alice.getDetail('email')).toBeNull();
});

test('released identities reject further private operations', async () => {
  const temporary = await Identity.create('dilithium', 'kyber');
  await temporary.release();
  await expect(temporary.signMessage('late')).rejects.toThrow('released');
  expect(temporary.toFingerprint()).toMatch(/\S/);
});

test('raw AES-GCM appends the tag and rejects tampering', async () => {
  const iv = new Uint8Array(12).fill(1);
  const sealed = await aesGcmEncrypt(key, iv, new Uint8Array([1, 2, 3]));
  expect(sealed).toHaveLength(3 + 16);
  expect(Array.from(await aesGcmDecrypt(key, iv, sealed))).toEqual([1, 2, 3]);
  sealed[0] ^= 1;
  await expect(aesGcmDecrypt(key, iv, sealed)).rejects.toBeInstanceOf(DecryptionAuthError);
});

test('unknown ops fail with a structured error', () => {
  expect(JSON.parse(referenceEbpNativeCore.callSync('nope', '{}'))).toEqual({
    ok: false,
    error: 'unknown_op',
    message: 'Unknown op: nope',
  });
});

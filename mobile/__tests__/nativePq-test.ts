import {Buffer} from 'buffer';
import {getNativePqBackend, setNativePqBackend} from '../../core/NativePq';
import {createNativePqBackend, installNativePqBackend} from '../src/services/nativePq';

jest.mock('react-native', () => ({
  NativeModules: {},
}));

describe('mobile native PQ bridge', () => {
  afterEach(() => {
    setNativePqBackend(null);
  });

  it('returns null when the native module is absent or unavailable', () => {
    expect(createNativePqBackend(undefined)).toBeNull();
    expect(createNativePqBackend({isAvailable: () => false})).toBeNull();
    expect(installNativePqBackend()).toBe(false);
    expect(getNativePqBackend()).toBeNull();
  });

  it('encodes and decodes binary payloads across the native module boundary', () => {
    const pk = Uint8Array.from([1, 2, 3, 4]);
    const sk = Uint8Array.from([5, 6, 7, 8]);
    const sig = Uint8Array.from([9, 10]);
    const ct = Uint8Array.from([11, 12]);
    const ss = Uint8Array.from([13, 14]);
    const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');

    const mockNative = {
      isAvailable: () => true,
      slhDsaKeygen: jest.fn(() => ({publicKey: b64(pk), secretKey: b64(sk)})),
      slhDsaSign: jest.fn(() => b64(sig)),
      slhDsaVerify: jest.fn(() => true),
      frodoKem1344Keygen: jest.fn(() => ({publicKey: b64(pk), secretKey: b64(sk)})),
      frodoKem1344Encapsulate: jest.fn(() => ({cipherText: b64(ct), sharedSecret: b64(ss)})),
      frodoKem1344Decapsulate: jest.fn(() => b64(ss)),
    };

    const backend = createNativePqBackend(mockNative)!;
    expect(backend).not.toBeNull();

    const pair = backend.slhDsaKeygen!('slh_dsa_sha2_256s');
    expect(mockNative.slhDsaKeygen).toHaveBeenCalledWith('slh_dsa_sha2_256s', '');
    expect(Array.from(pair.publicKey)).toEqual([1, 2, 3, 4]);
    expect(Array.from(pair.secretKey)).toEqual([5, 6, 7, 8]);

    const seed = Uint8Array.from([42, 43]);
    backend.frodoKem1344Keygen!(seed);
    expect(mockNative.frodoKem1344Keygen).toHaveBeenCalledWith(b64(seed));

    const enc = backend.frodoKem1344Encapsulate!(pk);
    expect(mockNative.frodoKem1344Encapsulate).toHaveBeenCalledWith(b64(pk), '');
    expect(Array.from(enc.cipherText)).toEqual([11, 12]);
    expect(Array.from(enc.sharedSecret)).toEqual([13, 14]);

    const dec = backend.frodoKem1344Decapsulate!(ct, sk);
    expect(Array.from(dec)).toEqual([13, 14]);
  });
});

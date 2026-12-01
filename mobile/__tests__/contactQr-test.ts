import {Identity} from '../../core/Identity';
import {setExperimentalHqcEnabled} from '../../core/Hqc';
import {sha256Hex} from '../../core/MessageHash';
import {decodeNfcContact, MAX_NFC_PAYLOAD_BYTES} from '../src/services/contactNfc';
import {
  ContactQrScanner,
  encodeContactQr,
  getContactQrEmail,
} from '../src/services/contactQr';

describe('contact QR exchange', () => {
  test('recovers the longer HQC-5 contact from reordered QR frames', async () => {
    await setExperimentalHqcEnabled(true);
    try {
      const {summary} = new Identity('dilithium', 'hqc');
      const email = 'alice@example.test';
      const frames = encodeContactQr(summary, 'Alice', email);
      const scanner = new ContactQrScanner();
      expect(frames.length).toBeGreaterThan(9);
      expect(frames[0]).toMatch(/^EBP-CONTACT-3:/);
      expect(frames.join('\n').length).toBeLessThanOrEqual(MAX_NFC_PAYLOAD_BYTES);
      expect(decodeNfcContact(frames.join('\n')).identity.fingerprint).toBe(summary.fingerprint);
      const received = [...frames].reverse().map(frame => scanner.add(frame));
      expect(received.at(-1)?.contact).toMatchObject({
        name: 'Alice',
        email,
        identity: {
          fingerprint: summary.fingerprint,
          encryptionKeyType: 'hqc',
          encryptionKey: summary.encryptionKey,
        },
      });
    } finally {
      await setExperimentalHqcEnabled(false);
    }
  });

  test.each([
    ['dilithium', undefined],
    ['dilithium', 'Alice@example.test'],
    ['sphincs', 'zoë@example.test'],
  ] as const)(
    'recovers the %s identity with email %s from shuffled frames with duplicates',
    (keyType, email) => {
      const {summary} = new Identity(keyType, 'kyber');
      const frames = encodeContactQr(summary, 'Zoë 🦊', email);
      const scanner = new ContactQrScanner();
      const reversed = [...frames].reverse();

      expect(frames.length).toBeGreaterThan(1);
      expect(scanner.add(reversed[0])).toEqual({
        received: 1,
        total: frames.length,
      });
      expect(scanner.add(reversed[0])).toEqual({
        received: 1,
        total: frames.length,
      });
      const results = reversed.slice(1).map(frame => scanner.add(frame));
      expect(
        results.slice(0, -1).every(result => result.contact === undefined),
      ).toBe(true);
      expect(results.at(-1)?.contact).toEqual({
        name: 'Zoë 🦊',
        ...(email === undefined ? {} : {email}),
        identity: expect.objectContaining({
          fingerprint: summary.fingerprint,
          signingKey: summary.signingKey,
          encryptionKey: summary.encryptionKey,
          signingKeyDetails: summary.signingKeyDetails,
          encryptionKeyDetails: summary.encryptionKeyDetails,
          details: {},
        }),
      });
    },
  );

  test('exchanges a FrodoKEM contact by QR and NFC', () => {
    const {summary} = new Identity('dilithium', 'frodokem');
    const frames = encodeContactQr(summary, 'Alice', 'alice@example.test');
    expect(frames.length).toBeGreaterThan(16);
    expect(frames[0]).toMatch(/^EBP-CONTACT-4:/);
    const payload = frames.join('\n');
    expect(payload.length).toBeLessThanOrEqual(MAX_NFC_PAYLOAD_BYTES);
    const scanner = new ContactQrScanner();
    const received = [...frames].reverse().map(frame => scanner.add(frame));
    expect(received.at(-1)?.contact).toEqual(decodeNfcContact(payload));
    expect(received.at(-1)?.contact?.identity).toMatchObject({
      fingerprint: summary.fingerprint,
      encryptionKey: summary.encryptionKey,
      encryptionKeyDetails: summary.encryptionKeyDetails,
    });
  });

  test('shares only an active cleartext email from the identity', () => {
    const email = 'Alice@example.test';
    const opaque: [string, string] = [sha256Hex(email), 'opaque proof'];
    const details = {
      'opaque::email': opaque,
      email: [email, 'proof'] as [string, string],
    };

    expect(getContactQrEmail({details})).toBe(email);
    expect(
      getContactQrEmail({details, revokedDetails: {email: 'certificate'}}),
    ).toBeUndefined();
    expect(
      getContactQrEmail({details: {'opaque::email': opaque}}),
    ).toBeUndefined();
  });

  test('rejects unrelated codes, mixed identities, and damaged frames', () => {
    const {summary} = new Identity('dilithium', 'kyber');
    const frames = encodeContactQr(summary, 'Alice');
    const other = encodeContactQr(summary, 'Bob');
    const scanner = new ContactQrScanner();

    expect(() => scanner.add('https://example.com')).toThrow(/EBP contact QR/);
    scanner.add(frames[0]);
    expect(() => scanner.add(other[1])).toThrow(/different contact/);
    scanner.add(frames[1]);
    expect(() => scanner.add(frames[1].replace(/.$/, '!'))).toThrow(/conflict/);
    frames.slice(2, -1).forEach(frame => scanner.add(frame));
    expect(() => scanner.add(frames.at(-1)!.replace(/.$/, '!'))).toThrow(
      /damaged/,
    );
  });

  test('rejects a mismatched fingerprint even when all frame digests match', () => {
    const {summary} = new Identity('dilithium', 'kyber');
    const wrongFingerprint = new Identity('dilithium', 'kyber').toFingerprint();
    const frames = encodeContactQr(summary, 'Alice', 'alice@example.test');
    const oldDigest = frames[0].split(':')[1];
    const chunks = frames
      .map(frame => frame.split(':').slice(3).join(':'))
      .map(chunk => chunk.replace(summary.fingerprint, wrongFingerprint));
    const newDigest = sha256Hex(chunks.join(''));
    const tamperedFrames = frames.map((frame, index) => {
      const header = frame.split(':').slice(0, 3).join(':');
      return `${header.replace(oldDigest, newDigest)}:${chunks[index]}`;
    });
    const scanner = new ContactQrScanner();
    tamperedFrames.slice(0, -1).forEach(frame => scanner.add(frame));
    expect(() => scanner.add(tamperedFrames.at(-1)!)).toThrow(/fingerprint/);
    expect(() => decodeNfcContact(tamperedFrames.join('\n'))).toThrow(
      /fingerprint/,
    );
  });

  test('rejects an incomplete NFC transfer', () => {
    const {summary} = new Identity('dilithium', 'kyber');
    const frames = encodeContactQr(summary, 'Alice');
    expect(() => decodeNfcContact(frames.slice(0, -1).join('\n'))).toThrow(
      /incomplete/,
    );
  });
});

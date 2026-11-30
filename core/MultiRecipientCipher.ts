import { gcm } from "@noble/ciphers/aes";
import { randomBytes } from "@noble/hashes/utils";
import type { ExternalIdentity } from "./ExternalIdentity.ts";
import { KemEncryptionKey } from "./Kem.ts";
import { HqcDisabledError } from "./Hqc.ts";
import { hexToBytes, toHex } from "./Hex.ts";

const CONTENT_KEY_SIZE = 32;
const NONCE_SIZE = 12;
const TAG_SIZE = 16;

export type RecipientEncapsulation = {
	fingerprint: string;
	kemCiphertext: string;
	keyWrapNonce: string;
	wrappedContentKey: string;
};

export class MultiRecipientCipher {
	static encryptForMany(
		plaintext: Uint8Array,
		recipients: ExternalIdentity[],
		options?: { contentKey?: Uint8Array },
	): {
		recipients: RecipientEncapsulation[];
		contentNonce: string;
		ciphertext: string;
		contentKey: Uint8Array;
	} {
		if (!Array.isArray(recipients) || recipients.length === 0) {
			throw new Error("at least one recipient is required");
		}
		const uniqueRecipients = dedupeRecipients(recipients);
		const contentKey = options?.contentKey ?? randomBytes(CONTENT_KEY_SIZE);
		if (contentKey.length !== CONTENT_KEY_SIZE) {
			throw new Error("content key must be 32 bytes");
		}
		const { contentNonce, ciphertext } = MultiRecipientCipher.encryptWithContentKey(plaintext, contentKey);
		const entries = uniqueRecipients.map((recipient) => MultiRecipientCipher.wrapContentKeyForRecipient(contentKey, recipient));
		return { recipients: entries, contentNonce, ciphertext, contentKey };
	}

	static wrapContentKeyForRecipient(contentKey: Uint8Array, recipient: ExternalIdentity): RecipientEncapsulation {
		const key = KemEncryptionKey.forRecipient(recipient);
		const parts = key.encryptParts(toHex(contentKey));
		return {
			fingerprint: recipient.fingerprint,
			kemCiphertext: toHex(parts.kemCiphertext),
			keyWrapNonce: toHex(parts.nonce),
			wrappedContentKey: toHex(parts.ciphertext),
		};
	}

	static unwrapContentKey(entry: RecipientEncapsulation, myKey: KemEncryptionKey): Uint8Array {
		if (entry.kemCiphertext.length !== myKey.ciphertextLength * 2 ||
			entry.keyWrapNonce.length !== NONCE_SIZE * 2 ||
			entry.wrappedContentKey.length !== (CONTENT_KEY_SIZE * 2 + TAG_SIZE) * 2) {
			throw new Error("failed to unwrap content key");
		}
		const packed = `${entry.kemCiphertext}${entry.keyWrapNonce}${entry.wrappedContentKey}`;
		let contentKeyHex = "";
		try {
			contentKeyHex = myKey.decrypt(packed);
		} catch (error) {
			if (error instanceof HqcDisabledError) throw error;
			throw new Error("failed to unwrap content key");
		}
		const contentKey = hexToBytes(contentKeyHex);
		if (contentKey.length !== CONTENT_KEY_SIZE) {
			throw new Error("invalid wrapped content key size");
		}
		return contentKey;
	}

	static encryptWithContentKey(
		plaintext: Uint8Array,
		contentKey: Uint8Array,
	): {
		contentNonce: string;
		ciphertext: string;
	} {
		if (contentKey.length !== CONTENT_KEY_SIZE) {
			throw new Error("content key must be 32 bytes");
		}
		const nonce = randomBytes(NONCE_SIZE);
		const cipher = gcm(contentKey, nonce);
		const ciphertext = cipher.encrypt(plaintext);
		return {
			contentNonce: toHex(nonce),
			ciphertext: toHex(ciphertext),
		};
	}

	static decryptWithContentKey(ciphertextHex: string, contentNonceHex: string, contentKey: Uint8Array): Uint8Array {
		if (contentKey.length !== CONTENT_KEY_SIZE) {
			throw new Error("content key must be 32 bytes");
		}
		const ciphertext = hexToBytes(ciphertextHex);
		const nonce = hexToBytes(contentNonceHex);
		if (nonce.length !== NONCE_SIZE) {
			throw new Error("invalid content nonce size");
		}
		const decipher = gcm(contentKey, nonce);
		return decipher.decrypt(ciphertext);
	}
}

function dedupeRecipients(recipients: ExternalIdentity[]): ExternalIdentity[] {
	const seen = new Set<string>();
	const out: ExternalIdentity[] = [];
	for (const recipient of recipients) {
		if (seen.has(recipient.fingerprint)) continue;
		seen.add(recipient.fingerprint);
		out.push(recipient);
	}
	return out;
}

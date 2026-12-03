import type { ExternalIdentity } from "../../core/ExternalIdentity.ts";
import { Identity } from "../../core/Identity.ts";
import { verifyMessagePayload } from "../../mobile/src/services/signVerifyLogic.ts";

export async function verifyMobileMessage(
  payload: Record<string, unknown>,
  publicIdentity: ExternalIdentity,
  message?: string,
): Promise<boolean> {
  const { verified } = await verifyMessagePayload(
    { payload, publicIdentity, message },
    Identity.VerifySignature,
  );
  return verified;
}

export function asMessageDecryptor(identity: Identity) {
  return {
    decrypt: (ciphertext: string) => identity.encryptionKey.decrypt(ciphertext),
    decryptAndVerify: identity.decryptAndVerify.bind(identity),
  };
}

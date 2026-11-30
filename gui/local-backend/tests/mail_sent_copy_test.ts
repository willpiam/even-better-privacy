import { assert, assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert";
import { Buffer } from "node:buffer";
import { simpleParser } from "mailparser";
import nodemailer from "nodemailer";
import { getContext } from "../../../cli/utils.ts";
import { parseEmailAttachmentCleartextEnvelope } from "../../../core/EmailAttachmentPayload.ts";
import { hexToBytes } from "../../../core/Hex.ts";
import { Identity } from "../../../core/Identity.ts";
import { sha256Hex } from "../../../core/MessageHash.ts";
import { MultiRecipientCipher } from "../../../core/MultiRecipientCipher.ts";
import { extractArmoredPayload, type EbpEncryptedSignedMessageMultiPayload } from "../../../core/Payloads.ts";
import { saveExternalContact } from "../contacts.ts";
import { saveIdentity } from "../identity.ts";
import { DEFAULT_MAIL_ACCOUNT, saveMailSecretsStore, saveMailStore } from "../mail-account.ts";
import { mailListSearchQuery } from "../mail-imap.ts";
import { handleMailRoutes } from "../mail-routes.ts";
import { compileRawMessage } from "../mail-send.ts";
import { lockIdentity, unlockIdentity } from "../unlock-session.ts";

Deno.test("compileRawMessage builds a CRLF RFC822 message", async () => {
  const raw = await compileRawMessage({
    from: "Ada <ada@ex.com>",
    to: "Bob <bob@ex.com>",
    subject: "Hello",
    text: "See you",
  });
  const text = new TextDecoder().decode(raw);
  assertStringIncludes(text, "Subject: Hello");
  assertStringIncludes(text, "To: Bob <bob@ex.com>");
  assertStringIncludes(text, "See you");
  assert(text.includes("\r\n"));
});

Deno.test("compileRawMessage adds threading headers", async () => {
  const raw = await compileRawMessage({
    from: "Ada <ada@pqpost.com>",
    to: "bob@pqpost.com",
    subject: "Re: Hello",
    text: "armor",
    messageId: "<abc@pqpost.com>",
    inReplyTo: "<prev@pqpost.com>",
    references: "<prev@pqpost.com>",
  });
  const text = new TextDecoder().decode(raw);
  assertStringIncludes(text, "Subject: Re: Hello");
  assertStringIncludes(text, "Message-ID: <abc@pqpost.com>");
  assertStringIncludes(text, "In-Reply-To: <prev@pqpost.com>");
  assertStringIncludes(text, "References: <prev@pqpost.com>");
});

Deno.test("mail list search returns every message when the query is empty", () => {
  assertEquals(mailListSearchQuery(""), { all: true });
  assertEquals(mailListSearchQuery("bob"), {
    or: [{ from: "bob" }, { subject: "bob" }, { body: "bob" }],
  });
});

Deno.test("sending encrypted mail signs once and binds attachments to the same content key", async () => {
  const home = await Deno.makeTempDir();
  const ctx = await getContext(home);
  const password = "Disposable mail fixture";
  const sender = new Identity("dilithium", "kyber");
  const recipient = new Identity("dilithium", "kyber");
  const account = {
    id: "mail",
    name: "Test mail",
    createdAt: 1,
    updatedAt: 1,
    config: { ...DEFAULT_MAIL_ACCOUNT, fromEmail: "ada@example.test", persistSecrets: false },
  };
  const createTransport = nodemailer.createTransport;
  const sign = Identity.prototype.signAndEncryptForMany;
  let signCalls = 0;
  let raw: Buffer | undefined;
  try {
    await saveIdentity(ctx, password, sender);
    await saveExternalContact(ctx, recipient.summary, "bob");
    await saveMailStore(ctx.identityDir, { selectedAccountId: account.id, accounts: [account] });
    await unlockIdentity(ctx, password);
    await saveMailSecretsStore(ctx.identityDir, { mail: { imapPassword: "imap", smtpPassword: "smtp" } });
    Identity.prototype.signAndEncryptForMany = function (...args) {
      signCalls++;
      return sign.apply(this, args);
    };
    nodemailer.createTransport = ((options: { streamTransport?: boolean }) =>
      options.streamTransport ? createTransport(options) : {
        sendMail: ({ raw: message }: { raw: Buffer }) => {
          raw = message;
          throw new Error("captured outgoing mail");
        },
      }) as typeof createTransport;

    const url = new URL("http://localhost/api/v1/mail/send-ebp");
    const req = new Request(url, {
      method: "POST",
      body: JSON.stringify({
        home, subject: "Encrypted attachment", message: "See the attachment",
        recipients: [{ contact: "bob", email: "bob@example.test" }],
        attachments: [{ fileName: "test.txt", mimeType: "text/plain", fileDataBase64: btoa("test file") }],
      }),
    });
    await assertRejects(() => handleMailRoutes(req, url), Error, "captured outgoing mail");
    assertEquals(signCalls, 1);
    assert(raw);
    const mime = await simpleParser(raw);
    const payload = extractArmoredPayload(mime.text ?? "") as EbpEncryptedSignedMessageMultiPayload | null;
    assert(payload?.type === "ebp-encrypted-signed-message-multi");
    const body = recipient.decryptAndVerifyMulti(payload, sender.summary);
    assertEquals(body.verified, true);
    assertEquals(body.message, "See the attachment");
    const attachment = JSON.parse(mime.attachments[0].content.toString("utf8"));
    assertEquals(body.attachmentManifest, [{
      attachmentId: attachment.attachmentId,
      ciphertextSha256: sha256Hex(attachment.ciphertext),
    }]);
    const cleartext = MultiRecipientCipher.decryptWithContentKey(
      attachment.ciphertext, attachment.contentNonce, hexToBytes(body.contentKey),
    );
    const file = parseEmailAttachmentCleartextEnvelope(new TextDecoder().decode(cleartext));
    assertEquals(new TextDecoder().decode(file.fileBytes), "test file");
  } finally {
    Identity.prototype.signAndEncryptForMany = sign;
    nodemailer.createTransport = createTransport;
    lockIdentity(ctx);
    await Deno.remove(home, { recursive: true });
  }
});

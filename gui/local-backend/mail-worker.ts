import {Buffer} from "node:buffer";
import { simpleParser } from "mailparser";
import { EBP_ENCRYPTED_ATTACHMENT_CONTENT_TYPE } from "../../core/EmailAttachmentPayload.ts";

type MimeAttachment = { filename?: string; contentType?: string; size?: number; content: Uint8Array };
type ParseMode = "message" | "attachment";

type ParseRequest = {
  mode: ParseMode;
  source: Uint8Array;
};

declare const self: {
  onmessage: (event: MessageEvent<ParseRequest>) => Promise<void>;
  postMessage: (message: unknown) => void;
};

self.onmessage = async (event: MessageEvent<ParseRequest>) => {
  try {
    const parsed = await simpleParser(Buffer.from(event.data.source));
    const decoder = new TextDecoder();
    const attachments = (parsed.attachments ?? []).map((att: MimeAttachment) => ({
      filename: att.filename ?? "attachment",
      contentType: att.contentType ?? "application/octet-stream",
      size: att.size ?? 0,
      content: att.contentType === EBP_ENCRYPTED_ATTACHMENT_CONTENT_TYPE
        ? decoder.decode(att.content)
        : undefined,
    }));
    const data = event.data.mode === "attachment"
      ? { attachments }
      : { text: parsed.text ?? "", html: parsed.html ? String(parsed.html) : "", attachments };
    self.postMessage({ ok: true, data });
  } catch (err) {
    self.postMessage({
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};

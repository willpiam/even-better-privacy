export const MAILBOX_TERMS_VERSION = "1";

export type MailboxTerms = { version: string; url: string };

export function parseMailboxTerms(version: unknown): MailboxTerms | undefined {
  if (typeof version !== "string" || !/^[1-9][0-9]{0,7}$/.test(version)) return;
  return { version, url: `https://pqpost.com/mailbox-terms/v${version}` };
}

import { MAX_ENCRYPTED_FILE_BYTES } from "../../common/FileLimits.ts";
import { type EmailPublication, emailDetailMatches, publishedMailboxDetail } from "../../common/EmailDetails.ts";
import { type MailboxTerms, parseMailboxTerms } from "../../common/MailboxTerms.ts";
import {
  MAIL_MODE_HEADER,
  NO_LATTICES_MAIL_MODE,
  NO_LATTICES_PROFILE,
  TEST_MAIL_DOMAIN,
} from "../../common/NoLattices.ts";
import { isExperimentalHqcEnabled } from "../../core/Hqc.ts";
import { Identity } from "../../core/Identity.ts";
import { sha256Hex } from "../../core/MessageHash.ts";
import { isHdProfile, type HdChange, type HdProfile } from "../../core/HdPath.ts";
import {
  apiUrl,
  type CLIContext,
  getContext,
  listIdentityNames,
  stableStringify,
} from "../../cli/utils.ts";
import {
  base64ToBytes,
  HttpError,
  randomHex,
  safeFileName,
  STATUS,
} from "./http.ts";
import { loadIdentityPublic, toSafeString } from "./identity.ts";
import {
  DEFAULT_MAIL_ACCOUNT,
  getMailSecretsStore,
  getMailStore,
  type MailAccountConfig,
  normalizeMailConfig,
  saveMailSecretsStore,
  saveMailStore,
} from "./mail-account.ts";

export type MailAttachmentInput = {
  fileName: string;
  mimeType: string;
  fileDataBase64: string;
};

export type ParsedMailAttachmentInput = {
  fileName: string;
  mimeType: string;
  fileBytes: Uint8Array;
};

export type MailRecipientInput = {
  contact: string;
  email: string;
};

export function parseMailAttachmentInputs(
  input: unknown,
): ParsedMailAttachmentInput[] {
  if (!Array.isArray(input)) return [];
  return input.map((entry, index) => {
    if (!entry || typeof entry !== "object") {
      throw new HttpError(
        STATUS.BadRequest,
        `attachment #${index + 1} is invalid`,
      );
    }
    const item = entry as Partial<MailAttachmentInput>;
    const fileName = safeFileName(
      typeof item.fileName === "string" ? item.fileName : "",
    );
    const mimeType =
      typeof item.mimeType === "string" && item.mimeType.trim().length > 0
        ? item.mimeType
        : "application/octet-stream";
    if (!fileName) {
      throw new HttpError(
        STATUS.BadRequest,
        `attachment #${index + 1} missing fileName`,
      );
    }
    if (
      typeof item.fileDataBase64 !== "string" || !item.fileDataBase64.length
    ) {
      throw new HttpError(
        STATUS.BadRequest,
        `attachment #${index + 1} missing fileDataBase64`,
      );
    }
    const fileBytes = base64ToBytes(item.fileDataBase64);
    if (fileBytes.length > MAX_ENCRYPTED_FILE_BYTES) {
      throw new HttpError(
        STATUS.BadRequest,
        `attachment #${
          index + 1
        } exceeds max supported size (${MAX_ENCRYPTED_FILE_BYTES} bytes)`,
      );
    }
    return { fileName, mimeType, fileBytes };
  });
}

export function parseMailRecipientsInput(input: unknown): MailRecipientInput[] {
  if (!Array.isArray(input)) return [];
  return input.map((entry, index) => {
    if (!entry || typeof entry !== "object") {
      throw new HttpError(
        STATUS.BadRequest,
        `recipient #${index + 1} is invalid`,
      );
    }
    const item = entry as { contact?: unknown; email?: unknown };
    const contact = toSafeString(item.contact, 256);
    const email = toSafeString(item.email, 512);
    if (!contact) {
      throw new HttpError(
        STATUS.BadRequest,
        `recipient #${index + 1} missing contact`,
      );
    }
    if (!email) {
      throw new HttpError(
        STATUS.BadRequest,
        `recipient #${index + 1} missing email`,
      );
    }
    return { contact, email };
  });
}

export function formatMessageId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) return trimmed;
  return `<${trimmed.replace(/^<|>$/g, "")}>`;
}

export function hashPayload(payload: unknown): string {
  return sha256Hex(stableStringify(payload));
}

export function sourceByteLength(source: unknown): number {
  if (typeof source === "string") {
    return new TextEncoder().encode(source).length;
  }
  if (source instanceof Uint8Array) return source.byteLength;
  if (source instanceof ArrayBuffer) return source.byteLength;
  return 0;
}

export function durationMs(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}

export function parseHdProfile(value: unknown): HdProfile {
  const noLattices = isExperimentalHqcEnabled();
  const profile = value ?? (noLattices ? NO_LATTICES_PROFILE : "dilithium");
  if (!isHdProfile(profile)) {
    throw new HttpError(STATUS.BadRequest, "Invalid HD identity profile");
  }
  return profile;
}

export function parseHdChange(value: unknown): HdChange {
  if (value === "internal") return "internal";
  return "external";
}

export function parseNonNegativeInteger(
  value: unknown,
  fallback: number,
): number {
  const parsed = typeof value === "number"
    ? value
    : typeof value === "string"
    ? Number.parseInt(value, 10)
    : fallback;
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

export type EbpMailConfig = {
  enabled: boolean;
  domain?: string;
  noLattices?: boolean;
  imap?: MailEndpoint;
  smtp?: MailEndpoint;
  publicationNoticeVersion?: string;
  mailboxTerms?: MailboxTerms;
};

export async function fetchEbpMailConfig(
  server: string,
  mode?: "test" | typeof NO_LATTICES_MAIL_MODE,
): Promise<EbpMailConfig> {
  let res: Response;
  try {
    res = await fetch(apiUrl(server, "/api/v1/mail/signup/config"), {
      headers: mode ? { [MAIL_MODE_HEADER]: mode } : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (e) {
    throw new HttpError(
      STATUS.BadGateway,
      `key server unreachable: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (res.status === 404) {
    await res.body?.cancel();
    return { enabled: false };
  }
  if (!res.ok) {
    await res.body?.cancel();
    throw new HttpError(
      STATUS.BadGateway,
      `mail sign-up config failed: HTTP ${res.status}`,
    );
  }
  const { mailboxTermsVersion, ...config } = await res.json() as EbpMailConfig & {
    mailboxTermsVersion?: unknown;
  };
  if (mode === NO_LATTICES_MAIL_MODE &&
    (config.domain !== TEST_MAIL_DOMAIN || config.noLattices !== true)) {
    return { enabled: false };
  }
  const mailboxTerms = parseMailboxTerms(mailboxTermsVersion);
  if (mailboxTermsVersion !== undefined && !mailboxTerms) {
    throw new HttpError(STATUS.BadGateway, "invalid mailbox terms version from key server");
  }
  return { ...config, mailboxTerms };
}

export type MailEndpoint = { host: string; port: number; secure: boolean };

export function isMailEndpoint(value: unknown): value is MailEndpoint {
  const endpoint = value as Partial<MailEndpoint> | null;
  return typeof endpoint?.host === "string" && !!endpoint.host &&
    !/[\s/\\@?#]/.test(endpoint.host) &&
    typeof endpoint.port === "number" && Number.isInteger(endpoint.port) &&
    endpoint.port > 0 && endpoint.port <= 65535 &&
    typeof endpoint.secure === "boolean";
}

/** The desktop and CLI persist this mutation only after signup succeeds. */
export async function requestEbpMailbox(
  identity: Identity,
  server: string,
  options: {
    username: string;
    domain: string;
    headers?: Record<string, string>;
    emailPublication: EmailPublication;
    publicationNoticeVersion?: unknown;
    acceptedMailboxTermsVersion?: unknown;
  },
) {
  const { username, domain, emailPublication } = options;
  const email = `${username}@${domain}`;
  const { path, detail } = publishedMailboxDetail(email, emailPublication);
  if (emailPublication === "opaque" && emailDetailMatches("email", identity.getDetail("email"), email)) {
    identity.details.delete("email");
  }
  identity.attachDetail(path, detail);
  const fingerprint = identity.toFingerprint();
  const mailPassword = randomHex(16);
  const res = await fetch(apiUrl(server, "/api/v1/mail/signup"), {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(60_000),
    headers: { "content-type": "application/json", ...options.headers },
    body: JSON.stringify({
      fingerprint,
      username,
      mailPassword,
      detailProof: identity.details.get(path)![1],
      emailPublication,
      publicationNoticeVersion: options.publicationNoticeVersion,
      acceptedMailboxTermsVersion: options.acceptedMailboxTermsVersion,
    }),
  });
  const result = await res.json().catch(() => null);
  if (!res.ok) {
    throw new HttpError(
      res.status === STATUS.Conflict || res.status === STATUS.PreconditionFailed ? res.status : STATUS.BadGateway,
      typeof result?.error === "string" ? result.error.replaceAll(mailPassword, "[redacted]") : `HTTP ${res.status}`,
    );
  }
  if (result?.ok !== true || result.email !== email ||
    (result.fingerprint !== undefined && result.fingerprint !== fingerprint) ||
    !isMailEndpoint(result.imap) || !isMailEndpoint(result.smtp)) {
    throw new HttpError(STATUS.BadGateway, "The key server returned an unexpected mailbox response.");
  }
  const login = typeof result.login === "string" && result.login ? result.login : email;
  return { email, login, imap: result.imap, smtp: result.smtp, mailPassword };
}

export function checkoutOriginForServer(
  domain: string,
  server: string,
): string | null {
  const origin = new URL(server).origin;
  if (domain === "test.pqpost.com" && origin === "http://127.0.0.1:8789") {
    return origin;
  }
  if (
    domain === "test.pqpost.com" &&
    (origin === "https://keys.pqpost.com" || origin === "https://test-api.pqpost.com")
  ) return "https://test.pqpost.com";
  if (domain === "pqpost.com" && origin === "https://keys.pqpost.com") {
    return "https://pqpost.com";
  }
  return null;
}

/**
 * The managed address for `identity`. Identities restored from a recovery
 * phrase carry no details, so fall back to the key server's verified record.
 */
export async function resolveManagedEmail(
  identity: Identity,
  server: string,
  domain: string,
): Promise<string> {
  const suffix = `@${domain.toLowerCase()}`;
  const local = identity.getDetail("email")?.toLowerCase();
  if (local && local.endsWith(suffix)) return local;
  let res: Response;
  try {
    res = await fetch(
      apiUrl(
        server,
        `/api/v1/identity/${encodeURIComponent(identity.toFingerprint())}`,
      ),
    );
  } catch (e) {
    throw new HttpError(
      STATUS.BadGateway,
      `key server unreachable: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
  if (!res.ok) {
    throw new HttpError(
      res.status >= 500 ? STATUS.BadGateway : STATUS.NotFound,
      res.status >= 500
        ? `key server could not look up this mailbox (HTTP ${res.status})`
        : `this identity has no verified ${suffix} mailbox on the key server`,
    );
  }
  const record = await res.json().catch(() => ({})) as {
    details?: Record<string, [string, string]>;
    detailsMeta?: Record<string, { verified?: boolean }>;
    revokedDetails?: string[];
  };
  const remote = record.details?.email?.[0]?.toLowerCase();
  const verified = record.detailsMeta?.email?.verified === true &&
    !(record.revokedDetails ?? []).includes("email");
  if (!remote || !verified || !remote.endsWith(suffix)) {
    throw new HttpError(
      STATUS.NotFound,
      `this identity has no verified ${suffix} mailbox on the key server`,
    );
  }
  return remote;
}

export async function saveEbpMailAccount(identityDir: string, options: {
  email: string;
  login: string;
  imap: MailEndpoint;
  smtp: MailEndpoint;
  mailPassword?: string;
  fromName?: string;
  /** Recovery reuses the existing account ID, including a partial signup. */
  replaceExisting?: boolean;
}): Promise<{ accountId: string; accountConfig: MailAccountConfig }> {
  const store = await getMailStore(identityDir);
  const matches = options.replaceExisting
    ? store.accounts.filter((account) =>
      account.config.fromEmail?.toLowerCase() === options.email.toLowerCase()
    )
    : [];
  if (matches.length > 1) {
    throw new Error("Multiple local accounts match this address.");
  }
  const existing = matches[0];
  const accountConfig = normalizeMailConfig(DEFAULT_MAIL_ACCOUNT, {
    authType: "password",
    imapHost: options.imap.host,
    imapPort: options.imap.port,
    imapSecure: options.imap.secure,
    smtpHost: options.smtp.host,
    smtpPort: options.smtp.port,
    smtpSecure: options.smtp.secure,
    username: options.login,
    fromEmail: options.email,
    fromName: options.fromName ?? existing?.config.fromName ?? "",
    persistSecrets: true,
  });
  const accountId = existing?.id ?? `mail-${randomHex(8)}`;
  const now = Date.now();
  if (existing) {
    existing.config = accountConfig;
    existing.updatedAt = now;
  } else {
    store.accounts.push({
      id: accountId,
      name: "EBP Mail",
      config: accountConfig,
      createdAt: now,
      updatedAt: now,
    });
  }
  store.selectedAccountId = accountId;
  await saveMailStore(identityDir, store);
  if (options.mailPassword) {
    const secrets = await getMailSecretsStore(identityDir);
    secrets[accountId] = {
      imapPassword: options.mailPassword,
      smtpPassword: options.mailPassword,
    };
    await saveMailSecretsStore(identityDir, secrets);
  }
  return { accountId, accountConfig };
}

export async function nextHdIdentity(
  ctx: CLIContext,
  seed: Uint8Array,
  profile: HdProfile,
  account: number,
  change: HdChange,
): Promise<Identity> {
  const existing = new Set<string>();
  for (const name of await listIdentityNames(ctx.identityDir)) {
    const identityCtx = await getContext(undefined, name);
    try {
      const publicData = await loadIdentityPublic({
        ...identityCtx,
        identityDir: ctx.identityDir,
        contactsDir: ctx.contactsDir,
        identityPath: `${ctx.identityDir}/${name}.identity.json`,
      });
      if (publicData?.fingerprint) existing.add(publicData.fingerprint);
    } catch {
      // Ignore unreadable identity records during HD slot discovery.
    }
  }
  for (let index = 0; index < 100_000; index++) {
    const identity = Identity.fromAccount(seed, {
      profile,
      account,
      change,
      index,
    });
    if (!existing.has(identity.toFingerprint())) return identity;
  }
  throw new HttpError(
    STATUS.BadRequest,
    "unable to find unused HD identity slot",
  );
}

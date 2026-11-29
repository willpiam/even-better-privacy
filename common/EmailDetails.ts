import { sha256Hex } from "../core/MessageHash.ts";

export const EMAIL_DETAIL_PATHS = ["email", "opaque::email"] as const;
export type EmailDetailPath = (typeof EMAIL_DETAIL_PATHS)[number];
export type EmailPublication = "plaintext" | "opaque";
// Keep in sync with the version on the signup notice in gui/index.html.
export const MAILBOX_PUBLICATION_NOTICE_VERSION = "1";

export function isEmailDetailPath(path: string): path is EmailDetailPath {
  return path === "email" || path === "opaque::email";
}

export function publishedMailboxDetail(
  email: string,
  publication: EmailPublication,
) {
  return publication === "opaque"
    ? { path: "opaque::email" as const, detail: sha256Hex(email) }
    : { path: "email" as const, detail: email };
}

/** Hash a full address exactly as typed, after trimming surrounding whitespace. */
export function opaqueEmailSearchHash(query: string): string | null {
  const email = query.trim();
  return email.length <= 254 &&
      /^[^\s@<>,;"]+@[^\s@<>,;".]+(?:\.[^\s@<>,;".]+)+$/u.test(email)
    ? sha256Hex(email)
    : null;
}

export function setIdentitySearchQuery(
  params: URLSearchParams,
  query: string,
): void {
  params.set("query", query);
  const hash = opaqueEmailSearchHash(query);
  if (hash) params.set("opaqueEmailHash", hash);
}

export function emailDetailMatches(
  path: EmailDetailPath,
  detail: unknown,
  email: string,
): boolean {
  if (typeof detail !== "string") return false;
  return path === "opaque::email"
    ? detail === sha256Hex(email.trim())
    : detail.trim().toLowerCase() === email.trim().toLowerCase();
}

type EmailClaimIdentity = {
  details?: Record<string, unknown>;
  detailsMeta?: Record<string, unknown>;
  revoked?: boolean;
  revokedDetails?: string[];
};

export function isEmailClaimVerified(
  identity: EmailClaimIdentity,
  path: EmailDetailPath,
): boolean {
  if (
    identity.revoked ||
    (Array.isArray(identity.revokedDetails) &&
      identity.revokedDetails.includes(path))
  ) return false;
  const meta = identity.detailsMeta?.[path];
  return !!meta && typeof meta === "object" && "verified" in meta &&
    meta.verified === true;
}

/** Owner-supplied contact records cannot endorse their own addresses. */
export function withoutEmailVerification<T extends EmailClaimIdentity>(
  identity: T,
): T {
  const detailsMeta = { ...identity.detailsMeta };
  for (const path of EMAIL_DETAIL_PATHS) delete detailsMeta[path];
  return { ...identity, detailsMeta };
}

export function hasVerifiedEmail(
  identity: EmailClaimIdentity,
  email: string,
): boolean {
  return EMAIL_DETAIL_PATHS.some((path) => {
    const entry = identity.details?.[path];
    const detail = Array.isArray(entry) ? entry[0] : entry;
    return isEmailClaimVerified(identity, path) &&
      emailDetailMatches(path, detail, email);
  });
}

// Exact verified-email matching for compose autofill.
// Search results are substring hits, so callers must run them through this
// filter before treating a fingerprint as the recipient.

import { hasVerifiedEmail } from "./EmailDetails.ts";

export const VERIFIED_EMAIL_SEARCH_PAGE_SIZE = 100;
export const VERIFIED_EMAIL_SEARCH_MAX_PAGES = 10;

export type EmailIdentityCandidate = {
  fingerprint?: string;
  revoked?: boolean;
  details?: Record<string, unknown>;
  detailsMeta?: Record<string, unknown>;
  revokedDetails?: string[];
};

export type VerifiedEmailMatch =
  | { status: "unique"; fingerprint: string }
  | { status: "none" }
  | { status: "ambiguous" };

export type VerifiedEmailPage = {
  identities: EmailIdentityCandidate[];
  hasNextPage: boolean;
};

export type LocalContactRef = {
  name: string;
  fingerprint: string;
};

export type RecipientResolution =
  | { action: "use"; name: string; source: "local" | "pinned" }
  | { action: "import"; fingerprint: string }
  | { action: "unresolved" };

export function matchVerifiedEmailIdentities(
  candidates: EmailIdentityCandidate[],
  email: string,
): VerifiedEmailMatch {
  if (!email.includes("@")) return { status: "none" };
  const fingerprints = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate) continue;
    const fingerprint = candidate.fingerprint?.trim() ?? "";
    if (!fingerprint || !hasVerifiedEmail(candidate, email)) continue;
    fingerprints.add(fingerprint);
  }
  if (fingerprints.size === 1) {
    return { status: "unique", fingerprint: [...fingerprints][0] };
  }
  if (fingerprints.size === 0) return { status: "none" };
  return { status: "ambiguous" };
}

export async function searchVerifiedEmailIdentity(
  email: string,
  fetchPage: (page: number, limit: number) => Promise<VerifiedEmailPage>,
): Promise<VerifiedEmailMatch> {
  const trimmed = email.trim();
  if (!trimmed.includes("@")) return { status: "none" };
  const seen: EmailIdentityCandidate[] = [];
  for (let page = 1; page <= VERIFIED_EMAIL_SEARCH_MAX_PAGES; page += 1) {
    const result = await fetchPage(page, VERIFIED_EMAIL_SEARCH_PAGE_SIZE);
    seen.push(...result.identities);
    const current = matchVerifiedEmailIdentities(seen, trimmed);
    if (current.status === "ambiguous") return current;
    if (!result.hasNextPage || result.identities.length === 0) return current;
  }
  return { status: "ambiguous" };
}

/**
 * Local email matches win. A saved contact with the server fingerprint is
 * pinned and is not replaced. Import only when the server match is unique
 * and the device has no copy of that fingerprint.
 */
export function decideRecipientResolution(input: {
  localEmailMatches: LocalContactRef[];
  serverMatch: VerifiedEmailMatch;
  localFingerprintMatches: LocalContactRef[];
}): RecipientResolution {
  if (input.localEmailMatches.length === 1) {
    return {
      action: "use",
      name: input.localEmailMatches[0].name,
      source: "local",
    };
  }
  if (input.localEmailMatches.length > 1) return { action: "unresolved" };
  if (input.serverMatch.status !== "unique") return { action: "unresolved" };
  const fingerprint = input.serverMatch.fingerprint;
  const pinned = input.localFingerprintMatches.filter(
    (contact) => contact.fingerprint === fingerprint,
  );
  if (pinned.length === 1) {
    return { action: "use", name: pinned[0].name, source: "pinned" };
  }
  if (pinned.length > 1) return { action: "unresolved" };
  return { action: "import", fingerprint };
}

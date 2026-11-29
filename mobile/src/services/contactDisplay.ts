import type {
  ServerIdentitySummary,
  StoredContact,
} from './contacts';
import {shortFingerprint} from '../../../core/Fingerprint';
import {emailDetailMatches, isEmailClaimVerified} from '../../../common/EmailDetails';

export type ContactLike = {
  fingerprint: string;
  localAlias?: string;
  localEmail?: string;
  details?: Record<string, [string, string]>;
  detailsMeta?: Record<string, unknown>;
  revoked?: boolean;
  revokedDetails?: string[];
  resolvedOpaqueEmail?: string;
  /** Storage filename / import handle — search only, never display. */
  storageName?: string;
};

export type ContactLabels = {
  primary: string;
  secondary: string;
  condensedFingerprint: string;
  unverifiedEmail: boolean;
};

function getDetailValue(
  details: Record<string, [string, string]> | undefined,
  path: string,
): string | null {
  if (!details) {
    return null;
  }
  const val = details[path];
  const value = Array.isArray(val) ? val[0] : val;
  return typeof value === 'string' && value ? value : null;
}

/** Alias of shortFingerprint for existing contact-display callers. */
export const condenseFingerprint = shortFingerprint;

function displayEmail(like: ContactLike): {label: string; verified: boolean} | null {
  const published = getDetailValue(like.details, 'email')?.trim();
  if (published) {
    return {label: published, verified: isEmailClaimVerified(like, 'email')};
  }
  const hash = getDetailValue(like.details, 'opaque::email');
  const opaque = like.resolvedOpaqueEmail?.trim();
  if (opaque && emailDetailMatches('opaque::email', hash, opaque)) {
    return {label: opaque, verified: isEmailClaimVerified(like, 'opaque::email')};
  }
  const local = like.localEmail?.trim();
  if (local) {
    return {label: local, verified: !!hash && emailDetailMatches('opaque::email', hash, local) &&
      isEmailClaimVerified(like, 'opaque::email')};
  }
  return hash ? {label: `Opaque email (${hash.slice(0, 12)}…)`, verified: isEmailClaimVerified(like, 'opaque::email')} : null;
}

export function resolveContactLabels(like: ContactLike): ContactLabels {
  const condensedFingerprint = shortFingerprint(like.fingerprint);
  const email = displayEmail(like);

  const alias = like.localAlias?.trim();
  const publishedName = getDetailValue(like.details, 'name')?.trim();

  let primary: string;
  let emailUsedAsPrimary = false;
  if (alias) {
    primary = alias;
  } else if (publishedName) {
    primary = publishedName;
  } else if (email) {
    primary = email.label;
    emailUsedAsPrimary = true;
  } else {
    primary = condensedFingerprint;
  }

  const secondary =
    email && !emailUsedAsPrimary ? email.label : condensedFingerprint;

  return {primary, secondary, condensedFingerprint, unverifiedEmail: !!email && !email.verified};
}

export function contactSearchHaystack(like: ContactLike): string {
  const publishedName = getDetailValue(like.details, 'name') ?? '';
  const email = getDetailValue(like.details, 'email') ?? '';
  return [
    like.localAlias ?? '',
    publishedName,
    email,
    like.resolvedOpaqueEmail ?? '',
    like.localEmail ?? '',
    like.fingerprint,
    like.storageName ?? '',
  ]
    .join(' ')
    .toLowerCase();
}

export function contactMatchesSearch(like: ContactLike, query: string, opaqueHash: string | null): boolean {
  return (opaqueHash !== null && !like.revoked && !like.revokedDetails?.includes('opaque::email') &&
    getDetailValue(like.details, 'opaque::email') === opaqueHash) || contactSearchHaystack(like).includes(query);
}

export function storedContactToLike(item: StoredContact): ContactLike {
  return {
    fingerprint: item.contact.fingerprint,
    localAlias: item.localAlias,
    localEmail: item.localEmail,
    details: item.contact.details,
    detailsMeta: item.contact.detailsMeta,
    revoked: item.contact.revoked,
    revokedDetails: item.contact.revokedDetails,
    resolvedOpaqueEmail: item.contact.resolvedOpaqueDetails?.['opaque::email'],
    storageName: item.name,
  };
}

export function serverIdentityToLike(
  entry: ServerIdentitySummary,
): ContactLike {
  return {
    fingerprint: entry.fingerprint,
    details: entry.details,
    detailsMeta: entry.detailsMeta,
    revoked: entry.revoked,
    revokedDetails: entry.revokedDetails,
  };
}

import {lookupVerifiedEmail} from "../../../common/VerifiedEmailLookup.ts";
import {hasVerifiedEmail, setIdentitySearchQuery, withoutEmailVerification} from '../../../common/EmailDetails.ts';
import {EMAIL_VERIFY_REQUEST_PATH, verificationRequestDetail} from "../../../common/MailVerification.ts";
import {mutateIdentityForUse} from "./storage";
import {KeyedQueue} from "../../../common/KeyedQueue.ts";
import {mergeContactRefresh, validateContact} from "../../../common/Contacts.ts";
import {writeFileAtomic} from "./atomicFile";
const contactUpdates = new KeyedQueue();
import RNFS from 'react-native-fs';
import type {ExternalIdentity} from '../ebpCore';
import {sha256Hex} from '../ebpCore';
import {
  decideRecipientResolution,
  matchVerifiedEmailIdentities,
} from '../../../common/VerifiedEmailMatch.ts';
import {getServerUrl} from './settings';
import {ensureAppDirs, getContactsDir} from './storage';
import {
  apiUrl,
  canEncryptMailToContact,
  contactMatchesEmail,
  emailsEqualIgnoreCase,
  getDetailValue,
  normalizeContactName,
  normalizeExternalIdentity,
} from './contactsLogic';

export {
  apiUrl,
  contactMatchesEmail,
  emailsEqualIgnoreCase,
  getDetailValue,
  normalizeContactName,
  normalizeExternalIdentity,
  normalizeServerIdentity,
  stripRevokedDetails,
} from './contactsLogic';

export type StoredContact = {
  name: string;
  contact: ExternalIdentity;
  localAlias?: string;
  localEmail?: string;
};

export type ServerIdentitySummary = {
  fingerprint: string;
  signingKeyType: 'dilithium' | 'sphincs';
  encryptionKeyType: ExternalIdentity['encryptionKeyType'];
  details: Record<string, [string, string]>;
  detailsMeta?: Record<string, {verified: boolean; verifiedAt: number | null}>;
  createdAt?: number;
  revoked?: boolean;
  revokedDetails?: string[];
};

export type BrowseServerIdentitiesResult = {
  identities: ServerIdentitySummary[];
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
};

function contactPath(name: string): string {
  return `${getContactsDir()}/${normalizeContactName(name)}.json`;
}

export async function listContacts(): Promise<StoredContact[]> {
  await ensureAppDirs();
  const dir = getContactsDir();
  const entries = await RNFS.readDir(dir);
  const contacts: StoredContact[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) {
      continue;
    }
    try {
    const name = entry.name.replace(/\.json$/, '');
    const raw = await RNFS.readFile(entry.path, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const contact = validateContact(parsed);
    const localAlias =
      typeof parsed.localAlias === 'string' ? parsed.localAlias : undefined;
    const localEmail =
      typeof parsed.localEmail === 'string' ? parsed.localEmail : undefined;
    contacts.push({name, contact, localAlias, localEmail});
    } catch (error) { console.warn(`Skipping damaged contact ${JSON.stringify(entry.name)}`, String(error)); }
  }
  contacts.sort((a, b) => a.name.localeCompare(b.name));
  return contacts;
}

/**
 * Find local contacts by identity email details or locally saved email.
 * On opaque hash match, persists cleartext via resolveOpaqueDetail when needed.
 */
export async function findContactsByEmail(
  email: string,
  snapshot?: StoredContact[],
): Promise<StoredContact[]> {
  const trimmed = email.trim();
  if (!trimmed) {
    return [];
  }
  const normalized = trimmed.toLowerCase();
  const contacts = snapshot ?? await listContacts();
  const matches: StoredContact[] = [];
  for (const item of contacts) {
    if (!canEncryptMailToContact(item.contact, trimmed)) {
      continue;
    }
    const matchesLocalEmail =
      item.localEmail &&
      emailsEqualIgnoreCase(item.localEmail, normalized);
    if (
      !matchesLocalEmail &&
      !contactMatchesEmail(item.contact, trimmed, normalized)
    ) {
      continue;
    }
    matches.push(item);
    const opaqueHash = getDetailValue(item.contact.details, 'opaque::email');
    const resolved = item.contact.resolvedOpaqueDetails?.['opaque::email'];
    if (
      opaqueHash &&
      !item.contact.revokedDetails?.includes('opaque::email') &&
      sha256Hex(trimmed) === opaqueHash &&
      !(resolved && emailsEqualIgnoreCase(resolved, normalized))
    ) {
      try {
        await resolveOpaqueDetail({
          fingerprint: item.contact.fingerprint,
          path: 'opaque::email',
          value: trimmed,
        }, item);
      } catch {
        // Lookup still succeeds even if persist fails.
      }
    }
  }
  return matches;
}

export type VerifiedRecipientResolution =
  | {status: 'unique'; name: string; emailVerified?: boolean}
  | {status: 'none'}
  | {status: 'ambiguous'};

/**
 * Resolve a To address to one EBP contact.
 * A saved contact wins. Otherwise the key server is used only when exactly
 * one unrevoked identity has a verified email detail equal to the address.
 */
export async function resolveVerifiedRecipient(
  email: string,
): Promise<VerifiedRecipientResolution> {
  const contacts = await listContacts();
  const local = await findContactsByEmail(email, contacts);
  if (local.length === 1) {
    return {status: 'unique', name: local[0].name, emailVerified: hasVerifiedEmail(local[0].contact, email)};
  }
  if (local.length > 1) {
    return {status: 'ambiguous'};
  }
  const serverMatch = await lookupVerifiedEmail(await getServerUrl(), email);
  if (serverMatch.status !== 'unique') return {status: serverMatch.status === 'ambiguous' ? 'ambiguous' : 'none'};
  if (
    contacts.some(
      ({contact}) => contact.fingerprint === serverMatch.fingerprint &&
        !canEncryptMailToContact(contact, email),
    )
  ) {
    return {status: 'none'};
  }
  const decision = decideRecipientResolution({
    localEmailMatches: [],
    serverMatch,
    localFingerprintMatches: contacts.map(item => ({
      name: item.name,
      fingerprint: item.contact.fingerprint,
    })),
  });
  if (decision.action === 'use') {
    return {status: 'unique', name: decision.name, emailVerified: true};
  }
  if (decision.action !== 'import') {
    return {status: 'none'};
  }
  const saved = await fetchContactFromServer({fingerprint: decision.fingerprint});
  const imported = {name: saved.name, contact: await loadContact(saved.name)};
  const confirmed = imported
    ? matchVerifiedEmailIdentities([imported.contact], email)
    : {status: 'none' as const};
  if (confirmed.status !== 'unique') {
    if (imported) {
      try {
        await deleteContact({name: imported.name});
      } catch {
        // Leave the file if it cannot be removed; it is not selected.
      }
    }
    return {status: 'none'};
  }
  return {status: 'unique', name: saved.name, emailVerified: true};
}

export async function importContact(
  payload: string | ExternalIdentity,
  name?: string,
): Promise<{name: string; fingerprint: string}> {
  await ensureAppDirs();
  const parsed =
    typeof payload === 'string'
      ? (JSON.parse(payload) as Record<string, unknown>)
      : (payload as unknown as Record<string, unknown>);
  return saveContact(withoutEmailVerification(normalizeExternalIdentity(parsed)), name);
}

async function saveContact(contact: ExternalIdentity, name?: string) {
  const contactName = normalizeContactName(name ?? contact.fingerprint.slice(0, 16));
  const path = contactPath(contactName);
  return contactUpdates.run(path, async () => {
    const existing = await RNFS.exists(path) ? validateContact(JSON.parse(await RNFS.readFile(path, 'utf8'))) : null;
    const merged = mergeContactRefresh(existing, contact);
    await writeFileAtomic(path, JSON.stringify(merged, null, 2));
    return {name: contactName, fingerprint: contact.fingerprint};
  });
}

export async function importScannedContact(
  payload: ExternalIdentity,
  localAlias: string,
  email?: string,
): Promise<string> {
  // Normalization recomputes the fingerprint from the keys before any write.
  const contact = withoutEmailVerification(normalizeExternalIdentity(
    payload as unknown as Record<string, unknown>,
  ));
  const contacts = await listContacts();
  const name =
    contacts.find(item => item.contact.fingerprint === contact.fingerprint)
      ?.name ?? contact.fingerprint;
  const path = contactPath(name);
  return contactUpdates.run(path, async () => {
    if (await RNFS.exists(path)) {
      const existing = validateContact(
        JSON.parse(await RNFS.readFile(path, 'utf8')),
      );
      if (existing.fingerprint !== contact.fingerprint) {
        throw new Error('A contact with this storage name already exists.');
      }
      const {localEmail} = existing as ExternalIdentity & {localEmail?: string};
      if (email && !existing.revoked && !localEmail) {
        await writeFileAtomic(
          path,
          JSON.stringify({...existing, localEmail: email}, null, 2),
        );
      }
      return name;
    }
    await writeFileAtomic(
      path,
      JSON.stringify({...contact, localAlias, localEmail: email}, null, 2),
    );
    return name;
  });
}

export async function deleteContact(params: {
  name?: string;
  fingerprint?: string;
}): Promise<string> {
  await ensureAppDirs();
  const contacts = await listContacts();
  let target = params.name
    ? contacts.find(c => c.name === params.name)
    : undefined;
  if (!target && params.fingerprint) {
    target = contacts.find(c => c.contact.fingerprint === params.fingerprint);
  }
  if (!target) {
    throw new Error('Contact not found');
  }
  await RNFS.unlink(contactPath(target.name));
  return target.name;
}

export async function loadContact(nameOrFingerprint: string): Promise<ExternalIdentity> {
  await ensureAppDirs();
  const byNamePath = contactPath(nameOrFingerprint);
  if (await RNFS.exists(byNamePath)) {
    const raw = await RNFS.readFile(byNamePath, 'utf8');
    return validateContact(JSON.parse(raw));
  }
  const contacts = await listContacts();
  const byPrefix = contacts.find(c =>
    c.contact.fingerprint.startsWith(nameOrFingerprint),
  );
  if (!byPrefix) {
    throw new Error('Contact not found');
  }
  return byPrefix.contact;
}

/**
 * Resolve a typed contact name / fingerprint / prefix to a full fingerprint.
 * Mirrors GUI `resolveCertificateFingerprint`: raw `ebp…` values pass through;
 * otherwise try local contacts, then return the trimmed input.
 */
export async function resolveContactFingerprint(value: string): Promise<string> {
  const raw = value.trim();
  if (!raw) {
    return '';
  }
  if (raw.startsWith('ebp')) {
    return raw;
  }
  try {
    const contact = await loadContact(raw);
    return contact.fingerprint;
  } catch {
    return raw;
  }
}

export async function fetchContactFromServer(params: {
  fingerprint: string;
  name?: string;
  server?: string;
}): Promise<{name: string; fingerprint: string}> {
  const server = params.server ?? (await getServerUrl());
  const res = await fetch(
    apiUrl(server, `/api/v1/identity/${encodeURIComponent(params.fingerprint)}`),
  );
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const reason = typeof body.error === 'string' ? body.error : `HTTP ${res.status}`;
    throw new Error(`Failed to fetch identity: ${reason}`);
  }
  const normalized = normalizeExternalIdentity(body, params.fingerprint);
  if (normalized.fingerprint !== params.fingerprint) throw new Error('Server returned a different identity');
  await ensureAppDirs();
  return saveContact(normalized, params.name);
}

async function findContactByFingerprint(
  fingerprint: string,
): Promise<{name: string; contact: ExternalIdentity; path: string}> {
  const contacts = await listContacts();
  const target = contacts.find(c => c.contact.fingerprint === fingerprint);
  if (!target) {
    throw new Error('Contact not found');
  }
  return {name: target.name, contact: target.contact, path: contactPath(target.name)};
}

export async function resolveOpaqueDetail(params: {
  fingerprint: string;
  path: string;
  value: string;
}, known?: StoredContact): Promise<{ok: boolean; path: string}> {
  if (!params.path.startsWith('opaque::')) {
    throw new Error('path must start with opaque::');
  }
  const found = known ? {...known, path: contactPath(known.name)} : await findContactByFingerprint(params.fingerprint);
  return contactUpdates.run(found.path, async () => {
  found.contact = validateContact(JSON.parse(await RNFS.readFile(found.path, 'utf8')));
  if (found.contact.fingerprint !== params.fingerprint) throw new Error('Contact changed');
  const detailEntry = found.contact.details?.[params.path];
  const expectedHash = Array.isArray(detailEntry) ? detailEntry[0] : detailEntry;
  if (typeof expectedHash !== 'string' || !expectedHash.length) {
    throw new Error('opaque detail not found');
  }
  const candidateHash = sha256Hex(params.value);
  if (candidateHash !== expectedHash) {
    throw new Error('value does not match opaque detail hash');
  }
  found.contact.resolvedOpaqueDetails = {
    ...(found.contact.resolvedOpaqueDetails ?? {}),
    [params.path]: params.value,
  };
  await writeFileAtomic(found.path, JSON.stringify(found.contact, null, 2));
  return {ok: true, path: params.path};
  });
}

export async function updateContactLocalNotes(params: {
  fingerprint: string;
  localAlias?: string | null;
  localDescription?: string | null;
  localEmail?: string | null;
}): Promise<void> {
  const found = await findContactByFingerprint(params.fingerprint);
  return contactUpdates.run(found.path, async () => {
  found.contact = validateContact(JSON.parse(await RNFS.readFile(found.path, 'utf8')));
  const raw = found.contact as ExternalIdentity & {
    localAlias?: string;
    localDescription?: string;
    localEmail?: string;
  };
  if (params.localAlias !== undefined) {
    if (params.localAlias === null || params.localAlias === '') {
      delete raw.localAlias;
    } else {
      raw.localAlias = params.localAlias;
    }
  }
  if (params.localDescription !== undefined) {
    if (params.localDescription === null || params.localDescription === '') {
      delete raw.localDescription;
    } else {
      raw.localDescription = params.localDescription;
    }
  }
  if (params.localEmail !== undefined) {
    if (params.localEmail === null || params.localEmail === '') {
      delete raw.localEmail;
    } else {
      raw.localEmail = params.localEmail;
    }
  }
  await writeFileAtomic(found.path, JSON.stringify(raw, null, 2));
  });
}

export async function requestVerifyEmail(params: {
  fingerprint: string;
  identityName: string;
  password?: string;
  detail: string;
  path?: string;
  server?: string;
}): Promise<unknown> {
  const server = params.server ?? (await getServerUrl());
  const {result: authorization} = await mutateIdentityForUse(params.identityName, params.password, async identity => {
    if (identity.toFingerprint() !== params.fingerprint) throw new Error('Only the identity owner can request verification');
    return await identity.createDetailProof(EMAIL_VERIFY_REQUEST_PATH, verificationRequestDetail(params.path ?? 'email', params.detail));
  });
  const res = await fetch(apiUrl(server, '/api/v1/verify-email/request'), {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify({
      fingerprint: params.fingerprint,
      detail: params.detail,
      authorization,
      ...(params.path ? {path: params.path} : {}),
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const reason =
      typeof (body as {error?: string}).error === 'string'
        ? (body as {error?: string}).error
        : `HTTP ${res.status}`;
    throw new Error(`Failed to send verification email: ${reason}`);
  }
  return body;
}

export async function browseServerIdentities(params?: {
  query?: string;
  page?: number;
  limit?: number;
  server?: string;
}): Promise<BrowseServerIdentitiesResult> {
  const server = params?.server ?? (await getServerUrl());
  const query = (params?.query ?? '').trim();
  const path = query ? '/api/v1/identities/search' : '/api/v1/identities';
  const url = new URL(apiUrl(server, path));
  url.searchParams.set("view", "summary");
  if (params?.page && Number.isFinite(params.page)) {
    url.searchParams.set('page', String(Math.max(1, Math.floor(params.page))));
  }
  if (query) {
    setIdentitySearchQuery(url.searchParams, query);
  }
  if (params?.limit && Number.isFinite(params.limit)) {
    url.searchParams.set(
      'limit',
      String(Math.max(1, Math.min(100, Math.floor(params.limit)))),
    );
  }
  const res = await fetch(url.toString());
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const reason = typeof body.error === 'string' ? body.error : `HTTP ${res.status}`;
    throw new Error(`Failed to browse server identities: ${reason}`);
  }
  const identities = Array.isArray(body.identities)
    ? (body.identities as ServerIdentitySummary[])
    : [];
  const pagination =
    body.pagination && typeof body.pagination === 'object'
      ? (body.pagination as Record<string, unknown>)
      : {};
  const page = Number(pagination.page ?? body.page ?? 1);
  const pageSize = Number(pagination.pageSize ?? body.pageSize ?? identities.length);
  const total = Number(pagination.total ?? body.total ?? identities.length);
  const totalPages = Number(
    pagination.totalPages ??
      body.totalPages ??
      (total > 0 ? Math.ceil(total / Math.max(pageSize, 1)) : 1),
  );
  const hasMore = pagination.hasMore;
  const hasNextPage =
    typeof hasMore === 'boolean' ? hasMore : page < totalPages;
  return {
    identities,
    page,
    pageSize,
    total,
    totalPages,
    hasNextPage,
  };
}

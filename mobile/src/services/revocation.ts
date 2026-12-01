import {normalizeServerUrl} from "../../../common/ServerPolicy.ts";
import {FILE_FORMAT_VERSIONS, type Identity} from '../ebpCore';
import {loadIdentityForUse, mutateIdentityForUse} from './storage';
import {getServerUrl} from './settings';

/** Same retry rules as common/RevocationRetry.ts, for the async native Identity. */
async function prepareIdentityRevocation(identity: Identity, reason?: string): Promise<string> {
  return identity.revocationCertificate ?? identity.createIdentityRevocation(reason);
}

async function prepareDetailRevocation(
  identity: Identity,
  path: string,
  reason?: string,
): Promise<string> {
  // A newly attached value needs a new revocation even if this path was revoked before.
  const saved = identity.revokedDetails.get(path);
  return !identity.details.has(path) && saved ? saved : identity.revokeDetail(path, reason);
}

function apiUrl(server: string, path: string): string {
  const base = normalizeServerUrl(server);
  return `${base}${path.startsWith('/') ? path : `/${path}`}`;
}

export async function revokeDetail(params: {
  identityName: string;
  password?: string;
  path: string;
  reason?: string;
  push?: boolean;
  server?: string;
}): Promise<void> {
  const {identity, result: certificate} = await mutateIdentityForUse(
    params.identityName,
    params.password,
    current => prepareDetailRevocation(current, params.path, params.reason),
  );
  if (params.push) {
    const server = params.server ?? (await getServerUrl());
    const res = await fetch(apiUrl(server, '/api/v1/revoke'), {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        fingerprint: identity.toFingerprint(),
        type: 'detail',
        target: params.path,
        certificate,
      }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as {error?: string};
      throw new Error(
        `Failed to push revocation: ${body.error ?? `HTTP ${res.status}`}`,
      );
    }
  }
}

export async function revokeIdentity(params: {
  identityName: string;
  password?: string;
  reason?: string;
  push?: boolean;
  server?: string;
}): Promise<void> {
  const {identity, result: certificate} = await mutateIdentityForUse(
    params.identityName,
    params.password,
    current => prepareIdentityRevocation(current, params.reason),
  );
  if (params.push) {
    const server = params.server ?? (await getServerUrl());
    const res = await fetch(apiUrl(server, '/api/v1/revoke'), {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        fingerprint: identity.toFingerprint(),
        type: 'identity',
        certificate,
      }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as {error?: string};
      throw new Error(
        `Failed to push revocation: ${body.error ?? `HTTP ${res.status}`}`,
      );
    }
  }
}

export async function generateEmergencyCert(params: {
  identityName: string;
  password?: string;
}): Promise<{
  type: string;
  version: number;
  fingerprint: string;
  certificate: string;
  createdAt: string;
  warning: string;
}> {
  const identity = await loadIdentityForUse(
    params.identityName,
    params.password,
  );
  const certificate = await identity.generateEmergencyRevocationCertificate();
  return {
    type: 'ebp-emergency-revocation-certificate',
    version: FILE_FORMAT_VERSIONS.emergencyRevocationCertificate,
    fingerprint: identity.toFingerprint(),
    certificate,
    createdAt: new Date().toISOString(),
    warning:
      'KEEP THIS SECURE. Anyone with this certificate can revoke your identity.',
  };
}

import {normalizeServerUrl} from "../../../common/ServerPolicy.ts";
import {
  buildIdentityStateFromExternal,
  computeStateHash,
  stableStringify,
  type Identity,
} from '../ebpCore';
import {loadIdentityForUse} from './storage';

function apiUrl(server: string, path: string): string {
  const base = normalizeServerUrl(server);
  const suffix = path.startsWith('/') ? path : `/${path}`;
  return `${base}${suffix}`;
}

export async function publishIdentity(params: {
  identityName: string;
  password?: string;
  server: string;
  identity?: Identity;
}): Promise<string> {
  const identity =
    params.identity ??
    (await loadIdentityForUse(params.identityName, params.password));
  const summary = identity.summary;

  const identityRes = await fetch(
    apiUrl(params.server, `/api/v1/identity/${summary.fingerprint}`),
  );
  if (identityRes.ok) {
    const remote = await identityRes.json();
    if (
      remote.signingKey !== summary.signingKey ||
      remote.encryptionKey !== summary.encryptionKey ||
      remote.signingKeyType !== summary.signingKeyType ||
      remote.encryptionKeyType !== summary.encryptionKeyType
    ) {
      throw new Error('Server identity keys differ from local identity');
    }
    return summary.fingerprint;
  } else {
    // Server returns 400 "unknown subject" (formerly 404) when the
    // fingerprint is not registered yet — treat that as "not published".
    const body = await identityRes.json().catch(() => ({}));
    const unknown =
      identityRes.status === 404 ||
      (identityRes.status === 400 && body?.error === 'unknown subject');
    if (!unknown) {
      const reason = body?.error ?? `HTTP ${identityRes.status}`;
      throw new Error(`Failed to query server identity: ${reason}`);
    }
  }

  const fromState = null;
  const toState = computeStateHash(buildIdentityStateFromExternal(summary, {}));
  const transitionMessage = stableStringify({fromState, toState});
  const stateSignature = await identity.signMessage(transitionMessage);

  const payload = {
    signingKeyType: summary.signingKeyType,
    encryptionKeyType: summary.encryptionKeyType,
    signingKey: summary.signingKey,
    encryptionKey: summary.encryptionKey,
    signingKeyDetails: summary.signingKeyDetails,
    encryptionKeyDetails: summary.encryptionKeyDetails,
    fingerprint: summary.fingerprint,
    fromState,
    toState,
    stateSignature,
  };

  const publishRes = await fetch(apiUrl(params.server, '/api/v1/identity'), {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(payload),
  });

  if (!publishRes.ok) {
    const body = await publishRes.json().catch(() => ({}));
    const reason = body?.error ?? `HTTP ${publishRes.status}`;
    throw new Error(`Failed to publish identity: ${reason}`);
  }

  return summary.fingerprint;
}

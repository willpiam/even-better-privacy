import AsyncStorage from '@react-native-async-storage/async-storage';
import {EMAIL_DETAIL_PATHS, emailDetailMatches, isEmailClaimVerified, publishedMailboxDetail, type EmailPublication} from '../../../../common/EmailDetails';
import {
  HQC_IDENTITY_REQUIRED,
  HQC_TEST_DOMAIN_REQUIRED,
  isExperimentalFingerprint,
  MAIL_MODE_HEADER,
  NO_LATTICES_MAIL_MODE,
  TEST_MAIL_DOMAIN,
} from '../../../../common/NoLattices';
import {requireExperimentalHqc} from '../../../../core/Hqc';
import {completeMailboxSignup} from './pendingSignup';
import {
  Identity,
  MAIL_DELETE_PATH,
  MAIL_PASSWORD_RESET_PATH,
  MAIL_PAYMENT_CANCEL_PATH,
  MAIL_PAYMENT_ORDER_PATH,
  MAIL_PAYMENT_RECOVER_PATH,
  buildMailDeleteDetail,
  buildMailPaymentOrderDetail,
  buildMailPasswordResetDetail,
  randomHex,
  sha256Hex,
} from '../../ebpCore';
import {apiUrl} from '../contactsLogic';
import {
  unlockIdentity,
  loadIdentityUnlocked,
  mutateIdentityForUse,
} from '../storage';
import {
  deleteMailAccount,
  getMailSecretsStatus,
  readMailStore,
  saveMailAccountWithSecrets,
  selectMailAccount,
} from './accountStore';
import {
  buildEbpMailAccountRecord,
  buildMailAddress,
  buildMailDeleteRequest,
  buildMailPasswordResetRequest,
  buildSignupRequest,
  isManagedMailAddress,
  mailboxDeleteConfirmed,
  parseSignupConfig,
  parseSignupResponse,
  parseTestPaymentAssets,
  parseUsernameAvailability,
  parseVerifiedManagedEmail,
  testCheckoutUrl,
  validateMailUsername,
  type EbpSignupConfig,
  type EbpSignupResult,
  type PaymentAsset,
  type UsernameAvailability,
} from './ebpSignupLogic';

export class EbpMailApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'EbpMailApiError';
    this.status = status;
  }
}

async function readError(res: Response): Promise<string> {
  const body = (await res.json().catch(() => ({}))) as {error?: string};
  return body.error ?? `HTTP ${res.status}`;
}

type TestSignupMode = boolean | typeof NO_LATTICES_MAIL_MODE;

function mailModeInit(testMode: TestSignupMode, init: RequestInit = {}): RequestInit {
  if (!testMode) return init;
  const headers = new Headers(init.headers);
  headers.set(MAIL_MODE_HEADER, testMode === true ? 'test' : testMode);
  return {...init, headers};
}

export async function fetchEbpSignupConfig(
  server: string,
  testMode: TestSignupMode = false,
): Promise<EbpSignupConfig> {
  const res = await fetch(
    apiUrl(server, '/api/v1/mail/signup/config'),
    mailModeInit(testMode),
  );
  if (res.status === 404) {
    return {enabled: false};
  }
  if (!res.ok) {
    throw new Error(`Mail sign-up config failed: ${await readError(res)}`);
  }
  const config = parseSignupConfig(await res.json());
  if (testMode === NO_LATTICES_MAIL_MODE &&
    (!config.enabled || config.domain !== TEST_MAIL_DOMAIN || !config.noLattices)) {
    return {enabled: false};
  }
  return config;
}

export async function checkEbpUsername(
  server: string,
  raw: string,
  testMode: TestSignupMode = false,
): Promise<UsernameAvailability> {
  const check = validateMailUsername(raw);
  if (!check.ok) {
    return {available: false, purchasable: false, username: check.username, reason: check.reason};
  }
  const res = await fetch(
    apiUrl(
      server,
      `/api/v1/mail/username-available?u=${encodeURIComponent(check.username)}`,
    ),
    mailModeInit(testMode),
  );
  if (!res.ok) {
    throw new Error(`Username check failed: ${await readError(res)}`);
  }
  return parseUsernameAvailability(await res.json(), check.username);
}

export async function fetchTestPaymentAssets(
  server: string,
  mode: true | typeof NO_LATTICES_MAIL_MODE = true,
): Promise<PaymentAsset[]> {
  const res = await fetch(
    apiUrl(server, '/api/v1/mail/payment/config'),
    mailModeInit(mode),
  );
  if (!res.ok) {
    throw new Error(`Payment config failed: ${await readError(res)}`);
  }
  return parseTestPaymentAssets(await res.json());
}

export type PaymentOrderStatus =
  | 'quoted'
  | 'pending'
  | 'confirmed'
  | 'fulfilled'
  | 'cancelled'
  | 'expired'
  | 'manual_review';

function orderStorageKey(server: string, identityName: string, username: string): string {
  return `ebp.mail.order:${server}:${identityName}:${username}`;
}

export async function rememberedPaymentOrder(
  server: string,
  identityName: string,
  username: string,
): Promise<string> {
  return (await AsyncStorage.getItem(orderStorageKey(server, identityName, username))) ?? '';
}

export async function rememberPaymentOrder(
  server: string,
  identityName: string,
  username: string,
  orderId: string | null,
): Promise<void> {
  const key = orderStorageKey(server, identityName, username);
  if (orderId) await AsyncStorage.setItem(key, orderId);
  else await AsyncStorage.removeItem(key);
}

async function signedPaymentProof(
  identityName: string,
  password: string | undefined,
  path: string,
  detail: string,
  domain?: string,
): Promise<{fingerprint: string; proof: string}> {
  const {result} = await mutateIdentityForUse(identityName, password, identity => {
    if (domain !== undefined && identity.encryptionKeyType === 'hqc') {
      requireExperimentalHqc();
      if (domain !== TEST_MAIL_DOMAIN) throw new Error(HQC_TEST_DOMAIN_REQUIRED);
    }
    identity.attachDetail(path, detail);
    const proof = identity.details.get(path)?.[1];
    if (!proof) throw new Error('Failed to sign payment authorization');
    identity.details.delete(path);
    return {fingerprint: identity.toFingerprint(), proof};
  });
  return result;
}

export async function createTestPaymentOrder(params: {
  identityName: string;
  password?: string;
  username: string;
  domain: string;
  server: string;
  emailPublication?: EmailPublication;
}): Promise<{orderId: string; checkoutUrl: string}> {
  const check = validateMailUsername(params.username);
  if (!check.ok) throw new Error(check.reason);
  const email = buildMailAddress(check.username, params.domain);
  const signed = await signedPaymentProof(
    params.identityName,
    params.password,
    MAIL_PAYMENT_ORDER_PATH,
    buildMailPaymentOrderDetail(email, "", ""),
    params.domain,
  );
  const res = await fetch(
    apiUrl(params.server, '/api/v1/mail/payment/order'),
    mailModeInit(isExperimentalFingerprint(signed.fingerprint) ? NO_LATTICES_MAIL_MODE : true, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        fingerprint: signed.fingerprint,
        username: check.username,
        network: "",
        asset: "",
        emailPublication: params.emailPublication,
        proof: signed.proof,
      }),
    }),
  );
  const body = (await res.json().catch(() => ({}))) as {orderId?: string; error?: string};
  if (!res.ok || typeof body.orderId !== 'string') {
    throw new EbpMailApiError(res.status, body.error ?? `HTTP ${res.status}`);
  }
  const checkoutUrl = testCheckoutUrl(params.server, body.orderId);
  if (!checkoutUrl) throw new Error('Checkout is not available for this key server.');
  await rememberPaymentOrder(params.server, params.identityName, check.username, body.orderId);
  return {orderId: body.orderId, checkoutUrl};
}

export async function recoverTestPaymentOrder(params: {
  identityName: string;
  password?: string;
  username: string;
  domain: string;
  server: string;
  forCancellation?: boolean;
}): Promise<string | null> {
  const check = validateMailUsername(params.username);
  if (!check.ok) throw new Error(check.reason);
  const signed = await signedPaymentProof(
    params.identityName,
    params.password,
    MAIL_PAYMENT_RECOVER_PATH,
    buildMailAddress(check.username, params.domain),
    params.domain,
  );
  const res = await fetch(
    apiUrl(params.server, '/api/v1/mail/payment/recover'),
    mailModeInit(params.domain === TEST_MAIL_DOMAIN, {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        fingerprint: signed.fingerprint,
        username: check.username,
        proof: signed.proof,
        forCancellation: params.forCancellation,
      }),
    }),
  );
  const body = (await res.json().catch(() => ({}))) as {orderId?: string | null; cancellationLookup?: boolean; error?: string};
  if (!res.ok) throw new EbpMailApiError(res.status, body.error ?? `HTTP ${res.status}`);
  if (params.forCancellation && !body.orderId && body.cancellationLookup !== true) {
    throw new Error('This key server could not check whether the purchase can be cancelled. Your setup is still saved.');
  }
  return typeof body.orderId === 'string' ? body.orderId : null;
}

export async function fetchPaymentOrderStatus(
  server: string,
  orderId: string,
): Promise<PaymentOrderStatus> {
  return (await fetchPaymentOrderSnapshot(server, orderId, undefined, true)).status;
}

export async function fetchPaymentOrderSnapshot(
  server: string,
  orderId: string,
  signal?: AbortSignal,
  checkPayment = false,
): Promise<{status: PaymentOrderStatus; email?: string; fingerprint?: string}> {
  const res = await fetch(
    apiUrl(server, '/api/v1/mail/payment/status'),
    {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({orderId, checkPayment}),
      signal,
    },
  );
  const body = (await res.json().catch(() => ({}))) as {status?: PaymentOrderStatus; email?: string; fingerprint?: string; error?: string};
  if (!res.ok || typeof body.status !== 'string') {
    throw new EbpMailApiError(res.status, body.error ?? `HTTP ${res.status}`);
  }
  return {status: body.status, email: body.email, fingerprint: body.fingerprint};
}

export async function cancelPaymentOrder(params: {
  server: string;
  orderId: string;
  identityName: string;
  password: string;
}): Promise<void> {
  const {server, orderId, identityName, password} = params;
  const {proof} = await signedPaymentProof(identityName, password, MAIL_PAYMENT_CANCEL_PATH, orderId);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch(apiUrl(server, '/api/v1/mail/payment/cancel'), {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({orderId, confirmUnpaid: true, proof}),
      signal: controller.signal,
    });
    const body = (await res.json().catch(() => ({}))) as {status?: string; error?: string};
    if (!res.ok || body.status !== 'cancelled') {
      throw new EbpMailApiError(res.status, res.status === 404
        ? 'This key server could not cancel the purchase. Your setup is still saved.'
        : body.error ?? 'Cancellation could not be confirmed. Try again.');
    }
  } catch (error) {
    if (error instanceof EbpMailApiError) throw error;
    throw new Error('Cancellation could not be confirmed. Your setup is still saved. Try again.');
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Sign the chosen email detail for `username@domain`, ask the key server to create
 * the mailbox, then persist the detail and a ready-to-use mail account.
 * The identity is only saved after the server accepts, so a rejected signup
 * leaves local state untouched.
 */
export async function signupEbpMailbox(params: {
  identityName: string;
  password?: string;
  username: string;
  server: string;
  config: EbpSignupConfig;
  testMode?: boolean;
  emailPublication?: EmailPublication;
  publicationNoticeVersion: string;
  acceptedMailboxTermsVersion?: string;
}): Promise<EbpSignupResult & {accountId: string; mailPassword: string}> {
  const config = params.config;
  if (!config.enabled) {
    throw new Error('This key server does not offer EBP email sign-up');
  }
  const check = validateMailUsername(params.username);
  if (!check.ok) {
    throw new Error(check.reason);
  }
  if (params.password !== undefined) await unlockIdentity(params.identityName, params.password);
  if ((await getMailSecretsStatus(params.identityName)).locked) {
    throw new Error(
      'Stored mail credentials could not be unlocked with the identity password',
    );
  }
  const email = buildMailAddress(check.username, config.domain);
  const {path, detail} = publishedMailboxDetail(email, params.emailPublication ?? 'plaintext');
  const mailPassword = randomHex(16);
  const {result} = await mutateIdentityForUse(
    params.identityName,
    undefined,
    async identity => {
      const experimental = identity.encryptionKeyType === 'hqc';
      if (experimental) {
        requireExperimentalHqc();
        if (config.domain !== TEST_MAIL_DOMAIN) throw new Error(HQC_TEST_DOMAIN_REQUIRED);
        if (!config.noLattices) throw new Error('The key server must offer HQC addresses at test.pqpost.com.');
      }
      if (config.noLattices && !experimental) throw new Error(HQC_IDENTITY_REQUIRED);
      if (params.emailPublication === 'opaque' && emailDetailMatches('email', identity.getDetail('email'), email)) {
        identity.details.delete('email');
      }
      identity.attachDetail(path, detail);
      const entry = identity.details.get(path);
      if (!entry) {
        throw new Error('Failed to sign email detail');
      }
      const fingerprint = identity.toFingerprint();

      const res = await fetch(apiUrl(params.server, '/api/v1/mail/signup'), mailModeInit(experimental ? NO_LATTICES_MAIL_MODE : params.testMode === true, {
        method: 'POST',
        headers: {'content-type': 'application/json'},
        body: buildSignupRequest({
          fingerprint,
          username: check.username,
          mailPassword,
          detailProof: entry[1],
          emailPublication: params.emailPublication,
          publicationNoticeVersion: params.publicationNoticeVersion,
          acceptedMailboxTermsVersion: params.acceptedMailboxTermsVersion,
        }),
      }));
      if (!res.ok) {
        throw new EbpMailApiError(res.status, await readError(res));
      }
      const result = parseSignupResponse(await res.json(), {
        email,
        fingerprint,
        config,
      });
      if (experimental && (result.email !== email || result.fingerprint !== fingerprint)) {
        throw new Error('The key server returned an unexpected experimental mailbox.');
      }
      return result;
    },
  );

  const accountId = `ebp-${Date.now()}`;
  await saveMailAccountWithSecrets(params.identityName, {
    record: buildEbpMailAccountRecord({id: accountId, result}),
    imapPassword: mailPassword,
    smtpPassword: mailPassword,
  });
  await selectMailAccount(params.identityName, accountId);
  await completeMailboxSignup(params.server, params.identityName, result.email).catch(() => {});
  return {...result, accountId, mailPassword};
}

/**
 * Decrypt with the password the caller already collected.
 * `unlockSession.ts` does not export `loadIdentityUnlocked`.
 */
async function openIdentity(name: string, password: string): Promise<Identity> {
  await unlockIdentity(name, password);
  return loadIdentityUnlocked(name);
}

/** Sign on a copy so the saved identity's `detailsNonce` is not consumed. */
function signThrowawayDetail(
  identity: Identity,
  path: string,
  detail: string,
): string {
  const signer = Identity.fromJSON(identity.toJSON());
  const nonce = identity.detailsNonce;
  signer.attachDetail(path, detail);
  if (identity.detailsNonce !== nonce) {
    throw new Error('Mailbox proof consumed the saved identity nonce');
  }
  const proof = signer.details.get(path)?.[1];
  if (!proof) {
    throw new Error('Failed to sign mailbox proof');
  }
  return proof;
}

/** A verified published address, or the hash when the address is opaque. */
export async function lookupVerifiedManagedEmail(
  server: string,
  fingerprint: string,
  domain: string,
): Promise<string | {opaqueHash: string} | null> {
  try {
    const res = await fetch(apiUrl(server, `/api/v1/identity/${encodeURIComponent(fingerprint)}`));
    if (!res.ok) return null;
    const body = await res.json();
    if (body?.fingerprint !== fingerprint || body.revoked) return null;
    const email = parseVerifiedManagedEmail(body, domain);
    if (email) return email;
    const opaqueHash = body.details?.['opaque::email']?.[0];
    return typeof opaqueHash === 'string' && /^[a-f0-9]{64}$/.test(opaqueHash) &&
      isEmailClaimVerified(body, 'opaque::email') ? {opaqueHash} : null;
  } catch {
    return null;
  }
}

async function saveManagedMailboxAccount(params: {
  identityName: string;
  result: EbpSignupResult;
  mailPassword: string;
  accountId?: string;
  fromName?: string;
}): Promise<string> {
  const store = await readMailStore(params.identityName);
  const email = params.result.email.toLowerCase();
  const byId = params.accountId
    ? store.accounts.find(account => account.id === params.accountId)
    : undefined;
  const byEmail = store.accounts.find(
    account => account.config.fromEmail.toLowerCase() === email,
  );
  const existing = byId ?? byEmail;
  const accountId = existing?.id ?? `ebp-${Date.now()}`;
  await saveMailAccountWithSecrets(params.identityName, {
    record: buildEbpMailAccountRecord({
      id: accountId,
      result: params.result,
      fromName: params.fromName ?? existing?.config.fromName,
    }),
    imapPassword: params.mailPassword,
    smtpPassword: params.mailPassword,
  });
  await selectMailAccount(params.identityName, accountId);
  return accountId;
}

/**
 * Set a new mailbox password for the identity's verified managed address and
 * store it locally. The reset proof is signed on a clone and is not saved.
 */
export async function resetEbpMailbox(params: {
  identityName: string;
  password: string;
  server: string;
  config: EbpSignupConfig;
  expectedEmail?: string;
  accountId?: string;
  fromName?: string;
}): Promise<EbpSignupResult & {accountId: string; mailPassword: string}> {
  if (!params.config.enabled) {
    throw new Error('This key server does not offer EBP email');
  }
  const identity = await openIdentity(params.identityName, params.password);
  if ((await getMailSecretsStatus(params.identityName)).locked) {
    throw new Error(
      'Stored mail credentials could not be unlocked with the identity password',
    );
  }
  const expectedEmail = params.expectedEmail?.trim().toLowerCase();
  if (expectedEmail && !isManagedMailAddress(expectedEmail, params.config.domain)) {
    throw new Error('The mailbox does not match this setup domain.');
  }
  const published = expectedEmail ? null : await lookupVerifiedManagedEmail(
    params.server,
    identity.toFingerprint(),
    params.config.domain,
  );
  const knownEmail = expectedEmail || (typeof published === 'string' ? published : '');
  const mailboxDomain = knownEmail ? undefined : params.config.domain;
  const mailPassword = randomHex(16);
  const proof = signThrowawayDetail(
    identity,
    MAIL_PASSWORD_RESET_PATH,
    buildMailPasswordResetDetail(knownEmail || `@${mailboxDomain}`, sha256Hex(mailPassword)),
  );
  const res = await fetch(
    apiUrl(params.server, '/api/v1/mail/reset-password'),
    {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: buildMailPasswordResetRequest({
        fingerprint: identity.toFingerprint(),
        mailPassword,
        proof,
        mailboxDomain,
      }),
    },
  );
  if (!res.ok) {
    throw new EbpMailApiError(res.status, await readError(res));
  }
  const result = parseSignupResponse(await res.json(), {
    email: knownEmail,
    fingerprint: identity.toFingerprint(),
    config: params.config,
  });
  if (!isManagedMailAddress(result.email, params.config.domain) || (knownEmail && result.email !== knownEmail)) {
    throw new Error('Mail server returned an unexpected mailbox address');
  }
  const accountId = await saveManagedMailboxAccount({
    identityName: params.identityName,
    result,
    mailPassword,
    accountId: params.accountId,
    fromName: params.fromName,
  });
  await completeMailboxSignup(params.server, params.identityName, result.email).catch(() => {});
  return {...result, accountId, mailPassword};
}

async function deleteLocalMailboxAccounts(
  identityName: string,
  email: string,
): Promise<void> {
  const store = await readMailStore(identityName);
  const target = email.toLowerCase();
  const ids = store.accounts
    .filter(account => account.config.fromEmail.toLowerCase() === target)
    .map(account => account.id);
  for (const id of ids) {
    await deleteMailAccount(identityName, id);
  }
}

/**
 * Revoke the managed mailbox on the key server, then remove the matching
 * local mail account. The delete proof is signed on a clone and is not saved.
 */
export async function deleteEbpMailbox(params: {
  identityName: string;
  password: string;
  server: string;
  email: string;
  confirm: string;
}): Promise<{email: string}> {
  const email = params.email.trim().toLowerCase();
  if (!mailboxDeleteConfirmed(email, params.confirm)) {
    throw new Error(`Type ${email} to confirm`);
  }
  const identity = await openIdentity(params.identityName, params.password);
  // The key server verifies the signed address against the hosted account.
  // This still works after the published email detail has been revoked.
  const proof = signThrowawayDetail(
    identity,
    MAIL_DELETE_PATH,
    buildMailDeleteDetail(email),
  );
  const res = await fetch(apiUrl(params.server, '/api/v1/mail/delete'), {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: buildMailDeleteRequest({
      fingerprint: identity.toFingerprint(),
      email,
      proof,
    }),
  });
  if (!res.ok) {
    throw new EbpMailApiError(res.status, await readError(res));
  }
  await mutateIdentityForUse(params.identityName, undefined, current => {
    for (const path of EMAIL_DETAIL_PATHS) {
      if (emailDetailMatches(path, current.getDetail(path), email)) current.details.delete(path);
    }
  });
  await deleteLocalMailboxAccounts(params.identityName, email);
  return {email};
}

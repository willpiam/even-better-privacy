import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {chromium, expect} from '@playwright/test';

// Run the real signup UI in Chromium with an isolated, mocked payment server.
// No keys, real payments, or running local backend are needed.
const root = new URL('../', import.meta.url);
const server = 'https://keys.example.test';
const domain = 'test.pqpost.com';
const orderId = '123e4567-e89b-42d3-a456-426614174000';
const html = readFileSync(new URL('gui/index.html', root), 'utf8')
  .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '')
  .replace(/<link\b[^>]*>/gi, '') + `
  <style>
    .modal-overlay, .onboarding-step {display:none}
    .modal-overlay.active, .onboarding-step.active {display:block}
    .modal-overlay {position:fixed;inset:0;background:white;overflow:auto}
    #password-modal {z-index:100}
    #confirm-modal {z-index:100}
    [hidden] {display:none!important}
  </style>
  <script type="module">
    import {initOnboarding, maybeOpenOnboardingOnFirstRun} from '/js/onboarding.js';
    initOnboarding({navigateTo(){}});
    await maybeOpenOnboardingOnFirstRun();
    window.ready = true;
  </script>`;
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE ||
  (existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
const browser = await chromium.launch({headless: true, ...(executablePath ? {executablePath} : {})});
try {
  const context = await browser.newContext();
  const calls = [];
  let status = 'pending';
  let termsVersion = '1';
  let orderExists = false;
  let signupFails = false;
  let abandonedOrder = 'quoted';
  const page = await context.newPage();
  await page.exposeFunction('mockApi', async (path, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : {};
    calls.push({path, body});
    if (path.startsWith('/mail/ebp-signup/config')) {
      return {enabled: true, domain, mailboxTerms: {version: termsVersion, url: `https://pqpost.com/mailbox-terms/v${termsVersion}`}};
    }
    if (path === '/mail/ebp-signup/resume-state') {
      if (body.identity === 'Removed') return {action: abandonedOrder === 'cancelled' ? 'cancelled' : 'unavailable', reason: 'Identity removed from this device'};
      if (body.email.startsWith('tester@')) return {action: 'completed'};
      return {action: 'resume'};
    }
    if (path === '/mail/ebp-payment/cancel') {
      assert.equal(body.confirmUnpaid, true);
      assert.equal(body.orderId, orderId);
      assert.equal(body.identity, 'Personal');
      assert.equal(body.password, 'identity-secret');
      abandonedOrder = 'cancelled';
      return {status: 'cancelled'};
    }
    if (path.startsWith('/mail/ebp-signup/username')) return {purchasable: true, username: 'alice', usdCents: 500};
    if (path.startsWith('/mail/ebp-payment/config')) return {enabled: true, assets: [{network: 'ethereum-sepolia', symbol: 'ETH'}]};
    if (path === '/publish') return {ok: true};
    if (path === '/mail/ebp-payment/recover') return {orderId: orderExists ? orderId : null};
    if (path === '/mail/ebp-payment/order') {
      orderExists = true;
      return {orderId};
    }
    if (path === '/mail/ebp-payment/status') {
      assert.equal(body.orderId, orderId);
      return {status};
    }
    if (path === '/mail/ebp-signup') {
      if (signupFails) throw new Error('Temporary mailbox failure');
      return {email: `alice@${domain}`, fingerprint: 'fp', connection: {}};
    }
    throw new Error(`Unexpected API call: ${path}`);
  });
  await page.route('https://onboarding.example.test/**', async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/') return route.fulfill({contentType: 'text/html', body: html});
    if (path === '/js/state.js') return route.fulfill({contentType: 'text/javascript', body:
      `export const DEFAULT_SERVER_URL = ${JSON.stringify(server)};
       export const state = {server: DEFAULT_SERVER_URL, currentIdentity:'Personal', identities:[{name:'Personal'}]};`});
    if (path === '/js/ui.js') return route.fulfill({contentType: 'text/javascript', body:
      'export const api = (...args) => window.mockApi(...args); export function setStatus() {}'});
    if (path === '/js/render.js') return route.fulfill({contentType: 'text/javascript', body:
      'export async function loadAll() {}'});
    if (['/js/onboarding.js', '/js/mail-signup-resume.js', '/js/modals.js'].includes(path)) {
      return route.fulfill({contentType: 'text/javascript', body: readFileSync(new URL(`gui${path}`, root), 'utf8')});
    }
    return route.fulfill({status: 404, body: ''});
  });
  const resume = () => page.getByRole('button', {name: /^Resume email setup: alice@/});
  async function acceptTerms() {
    const agreement = page.locator('#onboarding-accept-mailbox-terms');
    await expect(agreement).not.toBeChecked();
    await expect(page.locator('#onboarding-publication-next')).toBeDisabled();
    await expect(page.getByRole('link', {name: 'PQPost Mailbox Terms'})).toHaveAttribute('href', `https://pqpost.com/mailbox-terms/v${termsVersion}`);
    await agreement.check();
  }
  async function choosePublication(publication) {
    await expect(page.locator('#onboarding-publication-next')).toBeDisabled();
    await page.locator(`[name="onboarding-email-publication"][value="${publication}"]`).check();
    await acceptTerms();
    await page.click('#onboarding-publication-next');
  }
  async function unlock() {
    await expect(page.locator('#password-modal')).toBeVisible();
    await page.fill('#password-modal-input', 'identity-secret');
    await page.click('#password-modal-confirm');
  }
  async function reload() {
    await page.reload();
    await page.waitForFunction(() => window.ready);
  }
  async function saved() {
    return page.evaluate(() => Object.entries(localStorage).filter(([key]) => key.startsWith('ebp.mail.signup:')));
  }

  await page.goto('https://onboarding.example.test/');
  await page.waitForFunction(() => window.ready);
  await page.click('#identities-open-onboarding');
  await expect(page.locator('#onboarding-use-current')).toBeEnabled();
  await page.click('#onboarding-use-current');
  await page.fill('#onboarding-username', 'alice');
  await expect(page.locator('#onboarding-address-next')).toBeEnabled();
  await page.click('#onboarding-address-next');
  await expect(page.locator('#onboarding-publication-notice')).toContainText('can read it');
  await expect(page.getByRole('link', {name: 'PQPost Privacy Policy'})).toHaveAttribute('href', 'https://pqpost.com/privacy');
  const noticeVersion = await page.locator('#onboarding-publication-notice').getAttribute('data-version');
  assert(noticeVersion);
  await choosePublication('opaque');
  await unlock();
  await expect(page.locator('#onboarding-checkout')).toBeVisible();
  const checkpoint = await saved();
  assert.equal(checkpoint.length, 1);
  assert.equal(JSON.parse(checkpoint[0][1]).identityName, 'Personal');
  assert.equal(JSON.parse(checkpoint[0][1]).orderId, orderId);
  assert.equal(JSON.parse(checkpoint[0][1]).emailPublication, 'opaque');
  assert.equal(JSON.parse(checkpoint[0][1]).publicationNoticeVersion, noticeVersion);
  assert.equal(JSON.parse(checkpoint[0][1]).acceptedMailboxTermsVersion, termsVersion);
  assert.equal(JSON.stringify(checkpoint).includes('identity-secret'), false);

  // Leaving during payment and returning to the same order after a full reload.
  await reload();
  await resume().click();
  await unlock();
  await expect(page.locator('#onboarding-checkout-link')).toHaveAttribute('href', new RegExp(orderId));
  assert.equal(calls.filter(c => c.path === '/mail/ebp-payment/order').length, 1);

  // An expired quote stays recoverable and checking cannot create another order.
  status = 'expired';
  await page.click('#onboarding-retry');
  await expect(page.locator('#onboarding-create-error')).toContainText('Your order is saved');
  await page.click('#onboarding-retry');
  await expect(page.locator('#onboarding-create-error')).toContainText('Your order is saved');
  assert.equal((await saved()).length, 1);
  assert.equal(calls.filter(c => c.path === '/mail/ebp-payment/order').length, 1);

  // Payment on another device, a transient provisioning failure, then retry.
  status = 'confirmed';
  signupFails = true;
  termsVersion = '2';
  await reload();
  const publications = calls.filter(c => c.path === '/publish').length;
  await resume().click();
  await expect(page.locator('#onboarding-publication-notice')).toBeVisible();
  await expect(page.locator('[name="onboarding-email-publication"][value="opaque"]')).toBeChecked();
  assert.equal(calls.filter(c => c.path === '/publish').length, publications);
  await acceptTerms();
  await page.getByRole('button', {name: 'Agree to publication'}).click();
  await unlock();
  await expect(page.locator('#onboarding-create-error')).toContainText('Temporary mailbox failure');
  assert.equal((await saved()).length, 1);
  signupFails = false;
  await page.click('#onboarding-retry');
  await expect(page.locator('#onboarding-result-email')).toHaveText(`alice@${domain}`);
  assert.equal((await saved()).length, 0);
  assert.equal(calls.filter(c => c.path === '/mail/ebp-payment/order').length, 1);
  assert(calls.filter(c => c.path === '/mail/ebp-signup').every(c => c.body.emailPublication === 'opaque'));
  assert(calls.filter(c => c.path === '/mail/ebp-signup').every(c => c.body.publicationNoticeVersion === noticeVersion));
  assert(calls.filter(c => c.path === '/mail/ebp-signup').every(c => c.body.acceptedMailboxTermsVersion === termsVersion));

  // Completion also removes the visible resume entry when setup is reopened.
  await page.click('#onboarding-open-inbox');
  await page.click('#identities-open-onboarding');
  await expect(resume()).toHaveCount(0);
  await reload();
  await expect(page.locator('#onboarding-modal')).not.toBeVisible();

  // The older order-only storage format also offers resume.
  await page.evaluate(({server, orderId}) => {
    localStorage.setItem(`ebp.mail.order:${server}:Old identity:alice`, orderId);
    localStorage.setItem('ebp.mail.signup:damaged', '{');
  }, {server, orderId});
  await reload();
  await expect(resume()).toContainText('Old identity');
  await resume().click();
  await choosePublication('plaintext');
  await unlock();
  await expect(page.locator('#onboarding-result-email')).toHaveText(`alice@${domain}`);
  assert.equal(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('ebp.mail.order:'))), false);
  // A failed deletion must not bring completed records back via legacy storage.
  const remaining = await page.evaluate(async ({server, domain, orderId}) => {
    const {savePendingSignup, completeMailboxSignup, pendingSignups} = await import('/js/mail-signup-resume.js');
    const signup = {server, domain, orderId, identityName: 'Personal', username: 'alice'};
    savePendingSignup(localStorage, signup);
    savePendingSignup(localStorage, {...signup, username: 'bob'});
    localStorage.setItem(`ebp.mail.order:${server}:Personal:alice`, orderId);
    const original = Storage.prototype.removeItem;
    Storage.prototype.removeItem = () => { throw new Error('Delete failed'); };
    try {
      completeMailboxSignup(localStorage, server, 'Personal', `alice@${domain}`);
    } finally {
      Storage.prototype.removeItem = original;
    }
    return pendingSignups(localStorage, server, domain).map(item => item.username);
  }, {server, domain, orderId});
  assert.deepEqual(remaining, ['bob']);

  await page.evaluate(({server, orderId, domain}) => {
    localStorage.clear();
    localStorage.setItem(`ebp.mail.order:${server}:Personal:tester`, orderId);
    localStorage.setItem(`ebp.mail.order:${server}:Personal:alice`, orderId);
    localStorage.setItem(`ebp.mail.order:${server}:Removed:test`, orderId);
  }, {server, orderId, domain});
  await reload();
  await expect(page.locator('#identities-open-onboarding')).toHaveText('Resume email setup');
  await expect(page.locator('#onboarding-modal')).toBeVisible();
  await expect(page.getByText('Identity removed from this device')).toBeVisible();
  await page.getByRole('button', {name: 'Remove reminder'}).click();
  await page.locator('#confirm-modal').getByRole('button', {name: 'Remove reminder', exact: true}).click();
  await expect(page.getByText('Identity removed from this device')).toHaveCount(0);
  assert.equal(calls.filter(c => c.path === '/mail/ebp-payment/cancel').length, 0);
  await page.getByRole('button', {name: 'Cancel email purchase'}).click();
  await page.getByRole('button', {name: 'Cancel unpaid purchase'}).click();
  await unlock();
  await expect(page.getByRole('button', {name: 'Cancel email purchase'})).toHaveCount(0);
  await reload();
  await expect(page.locator('#identities-open-onboarding')).toHaveText('Get started');
  await context.close();
  console.log('Onboarding resumes the original order across reloads, retains failures/expired orders, and supports older saved orders.');
} finally {
  await browser.close();
}

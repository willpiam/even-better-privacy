import { assert, assertEquals } from "jsr:@std/assert@^1.0.6";
import { handleRequest } from "../routes.ts";
import { initSecurity, setCsrfTokenForTest } from "../security.ts";
import { Identity } from "../../../core/Identity.ts";
import { AES } from "../../../core/AES.ts";
import { hexToString } from "../../../core/Hex.ts";
import { sha256Hex } from "../../../core/MessageHash.ts";
import { MAILBOX_PUBLICATION_NOTICE_VERSION } from "../../../common/EmailDetails.ts";
import { MAILBOX_TERMS_VERSION } from "../../../common/MailboxTerms.ts";
import { setExperimentalHqcEnabled } from "../../../core/Hqc.ts";
import { MAIL_MODE_HEADER, NO_LATTICES_MAIL_MODE } from "../../../common/NoLattices.ts";

const TEST_TOKEN = "s".repeat(64);
const PASSWORD = "Correct-Horse-Battery-9";
const DOMAIN = "test.pqpost.com";
const MAIL_HOST = "mail.pqpost.com";
const SERVER = "http://127.0.0.1:8789";

type SignupBody = {
  fingerprint: string;
  username: string;
  mailPassword: string;
  detailProof: string;
  emailPublication?: string;
  publicationNoticeVersion?: string;
  acceptedMailboxTermsVersion?: string;
};

function req(method: string, path: string, body?: unknown): Request {
  return new Request(`http://127.0.0.1:8787${path}`, {
    method,
    headers: {
      host: "127.0.0.1:8787",
      origin: "tauri://localhost",
      "content-type": "application/json",
      "x-ebp-csrf": TEST_TOKEN,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

async function withEnv(
  fn: (home: string, signups: SignupBody[], setSignupStatus: (s: number) => void, payments: Record<string, unknown>[]) => Promise<void>,
  primaryDomain = DOMAIN,
): Promise<void> {
  const securityHome = await Deno.makeTempDir({ prefix: "ebp-signup-sec-" });
  const home = await Deno.makeTempDir({ prefix: "ebp-signup-home-" });
  const realFetch = globalThis.fetch;
  const signups: SignupBody[] = [];
  const payments: Record<string, unknown>[] = [];
  let signupStatus = 200;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const mode = new Headers(init?.headers).get(MAIL_MODE_HEADER);
    const domain = mode === NO_LATTICES_MAIL_MODE || mode === "test" ? DOMAIN : primaryDomain;
    if (url.pathname === "/api/v1/mail/signup/config") {
      return jsonResponse({
        enabled: true,
        domain,
        ...(mode === NO_LATTICES_MAIL_MODE && { noLattices: true }),
        imap: { host: MAIL_HOST, port: 993, secure: true },
        smtp: { host: MAIL_HOST, port: 465, secure: true },
      });
    }
    if (url.pathname === "/api/v1/mail/username-available") {
      const u = url.searchParams.get("u");
      return jsonResponse({ available: u !== "taken", username: u });
    }
    if (url.pathname === "/api/v1/mail/payment/recover") {
      payments.push(JSON.parse(String(init?.body)));
      return jsonResponse({ orderId: null });
    }
    if (url.pathname === "/api/v1/mail/payment/order") {
      payments.push(JSON.parse(String(init?.body)));
      return jsonResponse({ orderId: "123e4567-e89b-42d3-a456-426614174000" });
    }
    if (url.pathname === "/api/v1/mail/payment/cancel") {
      payments.push(JSON.parse(String(init?.body)));
      return jsonResponse({ status: "cancelled" });
    }
    if (url.pathname === "/api/v1/mail/signup") {
      const body = JSON.parse(String(init?.body)) as SignupBody;
      if (body.fingerprint.startsWith("ebp_test")) assertEquals(mode, NO_LATTICES_MAIL_MODE);
      signups.push(body);
      if (signupStatus !== 200) {
        return jsonResponse({ error: "That address is taken." }, signupStatus);
      }
      const email = `${body.username}@${domain}`;
      return jsonResponse({
        ok: true,
        email,
        login: email,
        imap: { host: MAIL_HOST, port: 993, secure: true },
        smtp: { host: MAIL_HOST, port: 465, secure: true },
      });
    }
    return jsonResponse({ error: "unexpected" }, 500);
  }) as typeof fetch;
  try {
    await initSecurity({ home: securityHome, persist: false });
    setCsrfTokenForTest(TEST_TOKEN);
    await fn(home, signups, (s) => {
      signupStatus = s;
    }, payments);
  } finally {
    globalThis.fetch = realFetch;
    await Deno.remove(securityHome, { recursive: true });
    await Deno.remove(home, { recursive: true });
  }
}

async function createIdentity(home: string): Promise<void> {
  const res = await handleRequest(req("POST", "/api/v1/identity/generate", {
    name: "wizard",
    password: PASSWORD,
    signingType: "dilithium",
    encryptionType: "kyber",
    home,
  }));
  const text = await res.text();
  assert(res.status < 300, `generate failed: ${res.status} ${text}`);
}

Deno.test({
  name: "republishing matching keys skips signing and opens the session for mailbox setup",
  permissions: { read: true, write: true, env: true, net: true, sys: ["hostname"] },
  fn: async () => {
    await withEnv(async (home, signups) => {
      await createIdentity(home);
      const publicIdentity = Identity.fromStorageFormat(await Deno.readTextFile(`${home}/.ebp/wizard.identity.json`));
      const fingerprint = publicIdentity.toFingerprint();
      const mockFetch = globalThis.fetch;
      const signMessage = Identity.prototype.signMessage;
      const deriveKey = AES.deriveKeyForStorage;
      let signs = 0;
      let derivations = 0;
      globalThis.fetch = (input, init) =>
        String(input) === `${SERVER}/api/v1/identity/${fingerprint}`
          ? Promise.resolve(jsonResponse(publicIdentity.summary))
          : mockFetch(input, init);
      Identity.prototype.signMessage = function (...args) {
        signs++;
        return signMessage.apply(this, args);
      };
      AES.deriveKeyForStorage = function (...args) {
        derivations++;
        return deriveKey.apply(this, args);
      };
      try {
        const common = { home, server: SERVER, identity: "wizard" };
        const publish = await handleRequest(req("POST", "/api/v1/publish", { ...common, password: PASSWORD }));
        assertEquals(await publish.json(), { ok: true, fingerprint });
        assertEquals(signs, 0);
        const signup = await handleRequest(req("POST", "/api/v1/mail/ebp-signup", { ...common, username: "alice" }));
        assertEquals((await signup.json()).email, `alice@${DOMAIN}`);
        assertEquals(signups.length, 1);
        assertEquals(derivations, 1);
        const denied = await handleRequest(req("POST", "/api/v1/mail/ebp-signup", {
          ...common, username: "bob", password: "incorrect",
        }));
        assertEquals(denied.status, 401);
        await denied.text();
        assertEquals(signups.length, 1);
      } finally {
        globalThis.fetch = mockFetch;
        Identity.prototype.signMessage = signMessage;
        AES.deriveKeyForStorage = deriveKey;
      }
    });
  },
});

Deno.test({
  name: "ebp-signup: provisions mailbox, stores email detail and mail account",
  permissions: { read: true, write: true, env: true, net: true, sys: ["hostname"] },
  fn: async () => {
    await withEnv(async (home, signups) => {
      await createIdentity(home);

      const cfgRes = await handleRequest(req("GET", `/api/v1/mail/ebp-signup/config?home=${encodeURIComponent(home)}&server=${SERVER}`));
      const cfg = await cfgRes.json();
      assertEquals(cfg.enabled, true);
      assertEquals(cfg.domain, DOMAIN);

      const userRes = await handleRequest(req("GET", `/api/v1/mail/ebp-signup/username?home=${encodeURIComponent(home)}&u=Alice&server=${SERVER}`));
      assertEquals((await userRes.json()).available, true);

      const badRes = await handleRequest(req("GET", `/api/v1/mail/ebp-signup/username?home=${encodeURIComponent(home)}&u=ab&server=${SERVER}`));
      const bad = await badRes.json();
      assertEquals(bad.available, false);
      assert(bad.reason);

      const res = await handleRequest(req("POST", "/api/v1/mail/ebp-signup", {
        home,
        server: SERVER,
        password: PASSWORD,
        username: "Alice",
      }));
      const body = await res.json();
      assertEquals(res.status, 200, JSON.stringify(body));
      assertEquals(body.email, `alice@${DOMAIN}`);
      assertEquals(body.connection.login, `alice@${DOMAIN}`);
      assertEquals(body.connection.password.length, 32);
      assertEquals(signups.length, 1);
      assertEquals(signups[0].username, "alice");
      assertEquals(signups[0].mailPassword, body.connection.password);

      const acctRes = await handleRequest(req("GET", `/api/v1/mail/account?home=${encodeURIComponent(home)}&server=${SERVER}`));
      const acct = await acctRes.json();
      assertEquals(acct.selectedAccountId, body.accountId);
      assertEquals(acct.account.imapHost, MAIL_HOST);
      assertEquals(acct.account.fromEmail, `alice@${DOMAIN}`);
      assertEquals(acct.hasImapPassword, true);

      const idRes = await handleRequest(req("GET", `/api/v1/identity/public?home=${encodeURIComponent(home)}&server=${SERVER}`));
      const idText = await idRes.text();
      assert(idText.includes(`alice@${DOMAIN}`), "identity should carry the email detail");

      const reconcile = (identity: string) => handleRequest(req("POST", "/api/v1/mail/ebp-signup/resume-state", {
        home, server: SERVER, identity, email: `alice@${DOMAIN}`,
      }));
      assertEquals((await (await reconcile("wizard")).json()).action, "completed");
      assertEquals((await (await reconcile("removed")).json()).action, "unavailable");
    });
  },
});

Deno.test({
  name: "ebp-signup: opaque publication signs and stores the hash while the account retains its address",
  permissions: { read: true, write: true, env: true, net: true, sys: ["hostname"] },
  fn: async () => {
    await withEnv(async (home, signups) => {
      await createIdentity(home);
      const email = `opaquebox@${DOMAIN}`;
      const res = await handleRequest(req("POST", "/api/v1/mail/ebp-signup", {
        home, server: SERVER, password: PASSWORD, username: "opaquebox",
        emailPublication: "opaque",
        publicationNoticeVersion: MAILBOX_PUBLICATION_NOTICE_VERSION,
        acceptedMailboxTermsVersion: MAILBOX_TERMS_VERSION,
      }));
      const body = await res.json();
      assertEquals(res.status, 200, JSON.stringify(body));
      assertEquals(body.email, email);
      assertEquals(signups[0].emailPublication, "opaque");
      assertEquals(signups[0].publicationNoticeVersion, MAILBOX_PUBLICATION_NOTICE_VERSION);
      assertEquals(signups[0].acceptedMailboxTermsVersion, MAILBOX_TERMS_VERSION);
      const publicRecord = await (await handleRequest(req("GET", `/api/v1/identity/public?home=${encodeURIComponent(home)}&server=${SERVER}`))).json();
      const [claim] = publicRecord.details;
      assertEquals(claim.path, "opaque::email");
      assertEquals(claim.detail, sha256Hex(email));
      assertEquals(JSON.stringify(publicRecord).includes(email), false);
      const reconcile = await handleRequest(req("POST", "/api/v1/mail/ebp-signup/resume-state", {
        home, server: SERVER, identity: "wizard", email,
      }));
      assertEquals((await reconcile.json()).action, "completed");
    });
  },
});

Deno.test({
  name: "ebp-payment signs separate recovery, order, and cancellation proofs",
  permissions: { read: true, write: true, env: true, net: true, sys: ["hostname"] },
  fn: async () => {
    await withEnv(async (home, _signups, _setStatus, payments) => {
      await createIdentity(home);
      const common = { home, server: SERVER, identity: "wizard", password: PASSWORD, username: "Alice" };
      const recovery = await handleRequest(req("POST", "/api/v1/mail/ebp-payment/recover", common));
      assertEquals(recovery.status, 200, await recovery.clone().text());
      const order = await handleRequest(req("POST", "/api/v1/mail/ebp-payment/order", { ...common, network: "ethereum-sepolia", asset: "USDC" }));
      const result = await order.json();
      assertEquals(order.status, 200, JSON.stringify(result));
      assertEquals(result.checkoutUrl, "http://127.0.0.1:8789/checkout.html#123e4567-e89b-42d3-a456-426614174000");
      const cancellation = await handleRequest(req("POST", "/api/v1/mail/ebp-payment/cancel", {
        ...common, orderId: result.orderId, confirmUnpaid: true,
      }));
      assertEquals(cancellation.status, 200, await cancellation.clone().text());
      assertEquals(payments.length, 3);
      const decode = (value: unknown) => JSON.parse(new TextDecoder().decode(Uint8Array.from(String(value).match(/../g)!, (part) => parseInt(part, 16))));
      const recoveryProof = decode(payments[0].proof);
      const orderProof = decode(payments[1].proof);
      assertEquals(recoveryProof.path, "ebp-mail::payment-recover");
      assertEquals(orderProof.path, "ebp-mail::payment-order");
      assertEquals(orderProof.detail, JSON.stringify(["alice@test.pqpost.com", "ethereum-sepolia", "USDC"]));
      assertEquals(orderProof.nonce, recoveryProof.nonce + 1);
      const cancelProof = decode(payments[2].proof);
      assertEquals(cancelProof.path, "ebp-mail::payment-cancel");
      assertEquals(cancelProof.detail, result.orderId);
      assertEquals(cancelProof.nonce, orderProof.nonce + 1);
      assertEquals(Object.keys(payments[2]).sort(), ["confirmUnpaid", "orderId", "proof"]);
    });
  },
});

Deno.test({
  name: "concurrent payment proofs and detail changes preserve state and distinct nonces",
  permissions: { read: true, write: true, env: true, net: true, sys: ["hostname"] },
  fn: async () => {
    await withEnv(async (home, _signups, _setStatus, payments) => {
      await createIdentity(home);
      const common = { home, server: SERVER, identity: "wizard", password: PASSWORD, username: "Alice" };
      const unlocked = await handleRequest(req("POST", "/api/v1/identity/unlock", common));
      assertEquals(unlocked.status, 200);
      const responses = await Promise.all([
        handleRequest(req("POST", "/api/v1/mail/ebp-payment/recover", common)),
        handleRequest(req("POST", "/api/v1/mail/ebp-payment/order", { ...common, network: "ethereum-sepolia", asset: "USDC" })),
        handleRequest(req("POST", "/api/v1/detail", { home, identity: "wizard", path: "name", detail: "Alice" })),
      ]);
      assertEquals(responses.map(response => response.status), [200, 200, 200]);
      const identity = Identity.fromStorageFormat(await Deno.readTextFile(`${home}/.ebp/wizard.identity.json`), PASSWORD);
      assertEquals(identity.getDetail("name"), "Alice");
      assertEquals(identity.detailsNonce, 3);
      const nonces = payments.map(payment => JSON.parse(hexToString(String(payment.proof))).nonce);
      nonces.push(JSON.parse(hexToString(identity.details.get("name")![1])).nonce);
      assertEquals(nonces.sort(), [0, 1, 2]);
    });
  },
});

Deno.test({
  name: "ebp-signup: an HQC HD profile uses the test domain and regular identities still use production",
  permissions: { read: true, write: true, env: true, net: true, sys: ["hostname"] },
  fn: async () => {
    await withEnv(async (home, signups) => {
      await createIdentity(home);
      await setExperimentalHqcEnabled(true);
      const derive = Identity.fromAccount;
      const indexes: number[] = [];
      Identity.fromAccount = function (seed, options) {
        indexes.push(options.index);
        return derive.call(this, seed, options);
      };
      try {
        const signup = (identity: string, domain?: string) => handleRequest(req("POST", "/api/v1/mail/ebp-signup", {
          home, identity, domain, server: SERVER, password: PASSWORD, username: "experimentaluser",
        }));
        const regular = await signup("wizard", "pqpost.com");
        assertEquals(regular.status, 200);
        assertEquals((await regular.json()).email, "experimentaluser@pqpost.com");

        const generated = await handleRequest(req("POST", "/api/v1/hd/identity", {
          home,
          name: "experimental",
          profile: "dilithium-hqc",
          password: PASSWORD,
          mnemonic: "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        }));
        const { identity } = await generated.json();
        assertEquals(generated.status, 201);
        assertEquals(indexes, [0]);
        assert(identity.fingerprint.startsWith("ebp_testdh1"));
        assertEquals(identity.hdProvenance.profile, "dilithium-hqc");
        const rejected = await signup("experimental", "pqpost.com");
        assertEquals(rejected.status, 400);
        assert((await rejected.json()).error.includes("only register @test.pqpost.com"));
        assertEquals(signups.length, 1);
        const result = await signup("experimental");
        assertEquals(result.status, 200);
        const { email } = await result.json();
        assertEquals(email, "experimentaluser@test.pqpost.com");
        assertEquals(signups[1].fingerprint, identity.fingerprint);
      } finally {
        Identity.fromAccount = derive;
        await setExperimentalHqcEnabled(false);
      }
    }, "pqpost.com");
  },
});

Deno.test({
  name: "ebp-signup: server rejection leaves identity and mail store untouched",
  permissions: { read: true, write: true, env: true, net: true, sys: ["hostname"] },
  fn: async () => {
    await withEnv(async (home, _signups, setSignupStatus) => {
      await createIdentity(home);
      setSignupStatus(409);
      const res = await handleRequest(req("POST", "/api/v1/mail/ebp-signup", {
        home,
        server: SERVER,
        password: PASSWORD,
        username: "bob",
      }));
      assertEquals(res.status, 409);
      await res.body?.cancel();

      const idRes = await handleRequest(req("GET", `/api/v1/identity/public?home=${encodeURIComponent(home)}&server=${SERVER}`));
      const idText = await idRes.text();
      assert(!idText.includes(`bob@${DOMAIN}`));

      const acctRes = await handleRequest(req("GET", `/api/v1/mail/account?home=${encodeURIComponent(home)}&server=${SERVER}`));
      const acct = await acctRes.json();
      assertEquals((acct.accounts ?? []).length, 0);
    });
  },
});

Deno.test({
  name: "ebp-signup: rejects invalid usernames before contacting the server",
  permissions: { read: true, write: true, env: true, net: true, sys: ["hostname"] },
  fn: async () => {
    await withEnv(async (home, signups) => {
      await createIdentity(home);
      const res = await handleRequest(req("POST", "/api/v1/mail/ebp-signup", {
        home,
        server: SERVER,
        password: PASSWORD,
        username: "postmaster",
      }));
      assertEquals(res.status, 400);
      await res.body?.cancel();
      assertEquals(signups.length, 0);
    });
  },
});

import { assert, assertEquals, assertRejects } from "jsr:@std/assert@^1.0.6";
import { createIdentityPayload, createSignedProof, identityRegistrationPayload } from "./helpers.ts";
import { sha256Hex } from "../../core/MessageHash.ts";
import { Identity } from "../../core/Identity.ts";
import { setExperimentalHqcEnabled } from "../../core/Hqc.ts";
import { HQC_VARIANT } from "../../core/KemProfiles.ts";
import { MAIL_MODE_HEADER, NO_LATTICES_MAIL_MODE, TEST_MAIL_DOMAIN } from "../../common/NoLattices.ts";
import { MAILBOX_TERMS_VERSION } from "../../common/MailboxTerms.ts";
import {
  type EmailPublication,
  MAILBOX_PUBLICATION_NOTICE_VERSION,
  publishedMailboxDetail,
} from "../../common/EmailDetails.ts";
import {
  buildMailDeleteDetail,
  buildMailPasswordResetDetail,
  MAIL_DELETE_PATH,
  MAIL_PASSWORD_RESET_PATH,
  validateMailUsername,
} from "../../common/MailUsername.ts";
import { deleteHostedMailboxByAddress, setStalwartClientForTests } from "../handlers/mail-signup.ts";
import { initDb } from "../db/index.ts";
import { StalwartClient } from "../stalwart.ts";
import { rateLimitStore } from "../rate-limit.ts";

type MainModule = typeof import("../main.ts");

const DOMAIN = "pqpost.test";
const MAIL_PASSWORD = "x".repeat(32);
const E2E_SECRET = "e2e-test-secret-value";

type FakeStalwart = {
  calls: Array<{ method: string; args: Record<string, unknown> }>;
  failCreate: boolean;
  accounts: Map<string, Record<string, unknown>>;
};

function fakeStalwart(): { state: FakeStalwart; fetch: typeof fetch } {
  const state: FakeStalwart = { calls: [], failCreate: false, accounts: new Map() };
  let nextId = 1;
  const fakeFetch: typeof fetch = (input, init) => {
    assertEquals(String(input), "https://stalwart.test/jmap");
    const body = JSON.parse(String(init?.body));
    const [method, args] = body.methodCalls[0];
    state.calls.push({ method, args });
    let result: Record<string, unknown> = {};
    if (method === "x:Domain/get") {
      const domains = [{ id: "d1", name: Deno.env.get("MAIL_DOMAIN") }];
      if (domains[0].name === "pqpost.com") {
        domains.push({ id: "d2", name: "test.pqpost.com" });
      }
      result = { list: domains.filter((domain) => !args.ids || args.ids.includes(domain.id)) };
    } else if (method === "x:Account/set" && args.create) {
      if (state.failCreate) {
        result = { notCreated: { new1: { type: "serverFail", description: "boom" } } };
      } else {
        const id = `a${nextId++}`;
        state.accounts.set(id, { ...args.create.new1, id });
        result = { created: { new1: { id } } };
      }
    } else if (method === "x:Account/get") {
      result = { list: args.ids.map((id: string) => state.accounts.get(id)).filter(Boolean) };
    } else if (method === "x:Account/set" && args.destroy) {
      for (const id of args.destroy) state.accounts.delete(id);
      result = { destroyed: args.destroy };
    } else if (method === "x:Account/set" && args.update) {
      result = { updated: args.update };
    }
    return Promise.resolve(
      new Response(JSON.stringify({ methodResponses: [[method, result, "c1"]] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
  };
  return { state, fetch: fakeFetch };
}

async function withServer(
  fn: (mod: MainModule, stalwart: FakeStalwart) => Promise<void>,
  opts: { enabled?: boolean; domain?: string; domainId?: string; useConfiguredClient?: boolean } = {},
): Promise<void> {
  const dbPath = await Deno.makeTempFile({ suffix: ".sqlite" });
  Deno.env.set("DB_TYPE", "sqlite");
  Deno.env.set("DB_PATH", dbPath);
  Deno.env.set("MAIL_DOMAIN", opts.domain ?? DOMAIN);
  Deno.env.set("MAIL_HOST", `mail.${DOMAIN}`);
  Deno.env.set("MAIL_SIGNUP_ENABLED", opts.enabled === false ? "false" : "true");
  Deno.env.set("MAIL_E2E_SECRET", E2E_SECRET);
  Deno.env.set("MAILBOX_TERMS_REQUIRED", "false");
  const stalwart = fakeStalwart();
  const originalFetch = globalThis.fetch;
  const adminConfig = {
    STALWART_ADMIN_URL: "https://stalwart.test",
    STALWART_ADMIN_TOKEN: "t",
    STALWART_DOMAIN_ID: opts.domainId ?? "",
  };
  const previousAdminConfig = Object.keys(adminConfig).map(key => [key, Deno.env.get(key)] as const);
  if (opts.useConfiguredClient) {
    globalThis.fetch = stalwart.fetch;
    for (const [key, value] of Object.entries(adminConfig)) Deno.env.set(key, value);
  } else {
    setStalwartClientForTests(new StalwartClient(
      { baseUrl: adminConfig.STALWART_ADMIN_URL, token: adminConfig.STALWART_ADMIN_TOKEN, domainId: opts.domainId ?? null },
      stalwart.fetch,
    ));
  }
  rateLimitStore.clear();
  const mod: MainModule = await import(`../main.ts#${crypto.randomUUID()}`);
  try {
    await fn(mod, stalwart.state);
  } finally {
    try {
      await mod.closeDb();
    } catch {
      // ignore
    }
    try {
      Deno.removeSync(dbPath);
    } catch {
      // ignore
    }
    setStalwartClientForTests(null);
    globalThis.fetch = originalFetch;
    for (const [key, value] of previousAdminConfig) {
      if (value === undefined) Deno.env.delete(key);
      else Deno.env.set(key, value);
    }
    for (const key of ["DB_PATH", "MAIL_DOMAIN", "MAIL_HOST", "MAIL_SIGNUP_ENABLED", "MAIL_E2E_SECRET", "MAILBOX_TERMS_REQUIRED"]) {
      Deno.env.delete(key);
    }
  }
}

async function registerIdentity(mod: MainModule, identity?: Identity) {
  const { payload, fingerprint, signingKey } = identity
    ? { payload: identityRegistrationPayload(identity), fingerprint: identity.toFingerprint(), signingKey: identity.signingKey }
    : createIdentityPayload();
  const res = await mod.handleRequest(
    new Request("http://localhost/api/v1/identity", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
  assertEquals(res.status, 200);
  await res.body?.cancel();
  return { fingerprint, signingKey };
}

function post(
  mod: MainModule,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
  resetLimit = true,
): Promise<Response> {
  if (resetLimit) rateLimitStore.clear();
  return mod.handleRequest(
    new Request(`http://localhost${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

function e2eHeaders(): Record<string, string> {
  return { "x-ebp-e2e-secret": E2E_SECRET };
}

function get(mod: MainModule, path: string): Promise<Response> {
  return mod.handleRequest(new Request(`http://localhost${path}`));
}

async function signup(
  mod: MainModule,
  identity: Awaited<ReturnType<typeof registerIdentity>>,
  username: string,
  nonce = 0,
  headers: Record<string, string> = {},
  resetLimit = true,
  emailPublication?: EmailPublication,
  publicationNoticeVersion?: string,
  acceptedMailboxTermsVersion?: string,
): Promise<Response> {
  const primaryDomain = Deno.env.get("MAIL_DOMAIN");
  const domain = primaryDomain === "pqpost.com" &&
      (headers[MAIL_MODE_HEADER] === "test" || headers[MAIL_MODE_HEADER] === NO_LATTICES_MAIL_MODE)
    ? TEST_MAIL_DOMAIN
    : primaryDomain;
  const { path, detail } = publishedMailboxDetail(`${username.trim().toLowerCase()}@${domain}`, emailPublication ?? "plaintext");
  const { proof } = createSignedProof(identity.signingKey, {
    nonce,
    path,
    detail,
    timestamp: Date.now(),
  });
  return await post(mod, "/api/v1/mail/signup", {
    fingerprint: identity.fingerprint,
    username,
    mailPassword: MAIL_PASSWORD,
    detailProof: proof,
    emailPublication,
    publicationNoticeVersion,
    acceptedMailboxTermsVersion,
  }, headers, resetLimit);
}

Deno.test("validateMailUsername enforces shape and reserved names", () => {
  assert(validateMailUsername("Alice.Smith").ok);
  assertEquals(validateMailUsername("Alice").ok && validateMailUsername("Alice").username, "alice");
  assert(!validateMailUsername("ab").ok);
  assert(!validateMailUsername("a".repeat(31)).ok);
  assert(!validateMailUsername("-alice").ok);
  assert(!validateMailUsername("al..ice").ok);
  assert(!validateMailUsername("al_ice").ok);
  assert(!validateMailUsername("postmaster").ok);
  assert(!validateMailUsername("e2e123").ok);
  assert(validateMailUsername("e2e").ok);
});

Deno.test("mail signup config reports disabled when flag is off", async () => {
  await withServer(async (mod) => {
    const res = await get(mod, "/api/v1/mail/signup/config");
    assertEquals(await res.json(), { enabled: false });
    const signupRes = await post(mod, "/api/v1/mail/signup", {});
    assertEquals(signupRes.status, 503);
    await signupRes.body?.cancel();
  }, { enabled: false });
});

Deno.test("mail signup config returns domain and connection info", async () => {
  await withServer(async (mod) => {
    const res = await get(mod, "/api/v1/mail/signup/config");
    const body = await res.json();
    assertEquals(body.enabled, true);
    assertEquals(body.domain, DOMAIN);
    assertEquals(body.publicationNoticeVersion, MAILBOX_PUBLICATION_NOTICE_VERSION);
    assertEquals(body.mailboxTermsVersion, undefined);
    assertEquals(body.imap, { host: `mail.${DOMAIN}`, port: 993, secure: true });
    assertEquals(body.smtp, { host: `mail.${DOMAIN}`, port: 465, secure: true });
  });
});

Deno.test("signup provisions mailbox, stores verified email detail", async () => {
  await withServer(async (mod, stalwart) => {
    const identity = await registerIdentity(mod);
    const res = await signup(mod, identity, "Alice");
    const body = await res.json();
    assertEquals(res.status, 200, JSON.stringify(body));
    assertEquals(body.email, `alice@${DOMAIN}`);
    assertEquals(body.login, `alice@${DOMAIN}`);
    assertEquals(stalwart.accounts.size, 1);
    assertEquals(await (await mod.getDbForTests()).query("SELECT mailbox_id FROM mailbox_publication_consents"), []);
    const createCall = stalwart.calls.find((c) => c.method === "x:Account/set");
    const created = (createCall!.args.create as Record<string, Record<string, unknown>>).new1;
    assertEquals(created.name, "alice");
    assertEquals(created.domainId, "d1");

    const idRes = await get(mod, `/api/v1/identity/${identity.fingerprint}`);
    const idBody = await idRes.json();
    assertEquals(idBody.details.email[0], `alice@${DOMAIN}`);
    assertEquals(idBody.detailsMeta.email.verified, true);

    const availRes = await get(mod, "/api/v1/mail/username-available?u=alice");
    const avail = await availRes.json();
    assertEquals(avail.available, false);
  });
});

Deno.test({
  name: "signup reuses the resolved test domain across requests and still checks the domain name",
  // The SQLite FFI library lives for the test process, and closeDb stops the shared rate-limit timer.
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    await withServer(async (mod, stalwart) => {
      for (const [username, domain, domainId, headers, publication] of [
        ["longfreename", "pqpost.com", "d1", {}, "plaintext"],
        ["longfreename", "test.pqpost.com", "d2", { "x-ebp-mail-mode": "test" }, "opaque"],
        ["anotherlongfree", "test.pqpost.com", "d2", { "x-ebp-mail-mode": "test" }, "opaque"],
      ] as const) {
        const identity = await registerIdentity(mod, new Identity("dilithium", "kyber"));
        const response = await signup(mod, identity, username, 0, headers, true, publication);
        const result = await response.json();
        assertEquals(response.status, 200, JSON.stringify(result));
        assertEquals(result.email, `${username}@${domain}`);
        const account = [...stalwart.accounts.values()].find((entry) =>
          entry.domainId === domainId && entry.description === identity.fingerprint
        );
        assertEquals(account?.name, username);
        const record = await (await get(mod, `/api/v1/identity/${identity.fingerprint}`)).json();
        const { path, detail } = publishedMailboxDetail(result.email, publication);
        assertEquals(Object.keys(record.details), [path]);
        assertEquals(record.details[path][0], detail);
        assertEquals(record.detailsMeta[path].verified, true);
      }
      assertEquals(stalwart.calls.filter(call => call.method === "x:Domain/get").map(call => call.args.ids), [
        ["d1"], ["d1"], null, ["d2"],
      ]);
    }, { domain: "pqpost.com", domainId: "d1", useConfiguredClient: true });
  },
});

Deno.test("experimental mailbox provisioning isolates the HQC variant and production domain", {
  // The SQLite library stays loaded and closeDb stops the shared rate-limit timer.
  sanitizeResources: false,
  sanitizeOps: false,
}, async () => {
  const previous = Deno.env.get("EBP_ENABLE_HQC");
  const headers = { [MAIL_MODE_HEADER]: NO_LATTICES_MAIL_MODE };
  await setExperimentalHqcEnabled(true);
  Deno.env.set("EBP_ENABLE_HQC", "true");
  try {
    await withServer(async (mod, stalwart) => {
      const config = await mod.handleRequest(new Request("http://localhost/api/v1/mail/signup/config", { headers }));
      const { enabled, domain, noLattices } = await config.json();
      assertEquals({ enabled, domain, noLattices }, { enabled: true, domain: TEST_MAIL_DOMAIN, noLattices: true });

      const normal = await registerIdentity(mod);
      const experimental = await registerIdentity(mod, new Identity("dilithium", "hqc"));
      assert(experimental.fingerprint.startsWith("ebp_testdh1"));
      const username = "experimentbox";
      const wrongDomain = await signup(mod, experimental, username);
      assertEquals(wrongDomain.status, 400);
      assert((await wrongDomain.json()).error.includes("only register @test.pqpost.com"));
      const wrongIdentity = await signup(mod, normal, username, 0, headers);
      assertEquals(wrongIdentity.status, 400);
      assert((await wrongIdentity.json()).error.includes("requires an HQC-5 identity"));

      const db = await mod.getDbForTests();
      const setVariant = async (variant: string) => {
        await db.query("UPDATE identities SET encryption_key_details = ? WHERE fingerprint = ?",
          [JSON.stringify({ variant }), experimental.fingerprint]);
      };
      await setVariant("hqc_retired_fixture");
      const retired = await signup(mod, experimental, username, 0, headers);
      assertEquals(retired.status, 400);
      assert((await retired.json()).error.includes("requires an HQC-5 identity"));
      assertEquals(stalwart.calls, []);
      assertEquals(await db.query("SELECT id FROM mailboxes"), []);

      await setVariant(HQC_VARIANT);
      const test = await signup(mod, experimental, username, 0, headers);
      assertEquals(test.status, 200);
      const testBox = await test.json();
      assertEquals(testBox.email, `${username}@${TEST_MAIL_DOMAIN}`);
      const production = await signup(mod, normal, username);
      assertEquals(production.status, 200);
      assertEquals((await production.json()).email, `${username}@pqpost.com`);
      assertEquals(await db.query(
        `SELECT m.domain, i.encryption_key_details FROM mailboxes m
         JOIN identities i ON i.fingerprint = m.identity_fingerprint WHERE m.domain = ?`,
        [TEST_MAIL_DOMAIN],
      ), [[TEST_MAIL_DOMAIN, JSON.stringify({ variant: HQC_VARIANT })]]);

      await deleteHostedMailboxByAddress(db, testBox.email, experimental.fingerprint);
      assertEquals([...stalwart.accounts.values()].map(account => account.domainId), ["d1"]);
      assertEquals(await db.query("SELECT domain FROM mailboxes"), [["pqpost.com"]]);
    }, { domain: "pqpost.com", domainId: "d1" });
  } finally {
    if (previous === undefined) Deno.env.delete("EBP_ENABLE_HQC");
    else Deno.env.set("EBP_ENABLE_HQC", previous);
    await setExperimentalHqcEnabled(false);
  }
});

Deno.test("username-available rejects reserved and accepts free names", async () => {
  await withServer(async (mod) => {
    const reserved = await (await get(mod, "/api/v1/mail/username-available?u=admin")).json();
    assertEquals(reserved.available, false);
    assert(reserved.reason);
    const free = await (await get(mod, "/api/v1/mail/username-available?u=bob")).json();
    assertEquals(free, { available: true, username: "bob", email: `bob@${DOMAIN}` });
  });
});

Deno.test({ name: "test.pqpost.com reserves short names in availability and signup", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  await withServer(async (mod, stalwart) => {
    const identity = await registerIdentity(mod);
    for (const username of ["abc", "abcdefg", "ABCDEFGH"]) {
      const available = await (await get(mod, `/api/v1/mail/username-available?u=${username}`)).json();
      assertEquals(available.available, false);
      assertEquals(available.reason, "Names shorter than 9 characters are not available for registration yet.");
      const res = await post(mod, "/api/v1/mail/signup", {
        fingerprint: identity.fingerprint,
        username,
      });
      assertEquals(res.status, 400);
      assertEquals((await res.json()).error, available.reason);
    }
    const bypass = await post(mod, "/api/v1/mail/signup", {
      fingerprint: identity.fingerprint,
      username: "e2e123",
    }, e2eHeaders());
    assertEquals(bypass.status, 400);
    await bypass.body?.cancel();
    assertEquals(stalwart.accounts.size, 0);
    assertEquals(stalwart.calls.length, 0);

    const available = await (await get(mod, "/api/v1/mail/username-available?u=abcdefghi")).json();
    assertEquals(available.available, true);
    const res = await signup(mod, identity, "abcdefghi");
    assertEquals(res.status, 200, JSON.stringify(await res.clone().json()));
    await res.body?.cancel();
    assertEquals(stalwart.accounts.size, 1);
  }, { domain: "test.pqpost.com" });
} });

Deno.test("signup rejects unpublished identity and bad proofs", async () => {
  await withServer(async (mod, stalwart) => {
    const { fingerprint, signingKey } = createIdentityPayload();
    const unpublished = await signup(mod, { fingerprint, signingKey }, "carol");
    assertEquals(unpublished.status, 400);
    await unpublished.body?.cancel();

    const identity = await registerIdentity(mod);
    const { proof } = createSignedProof(identity.signingKey, {
      nonce: 0,
      path: "email",
      detail: `someone-else@${DOMAIN}`,
      timestamp: Date.now(),
    });
    const bad = await post(mod, "/api/v1/mail/signup", {
      fingerprint: identity.fingerprint,
      username: "carol",
      mailPassword: MAIL_PASSWORD,
      detailProof: proof,
    });
    assertEquals(bad.status, 400);
    await bad.body?.cancel();
    assertEquals(stalwart.accounts.size, 0);
  });
});

Deno.test("signup enforces unique username and one mailbox per identity", async () => {
  await withServer(async (mod) => {
    const first = await registerIdentity(mod);
    const ok = await signup(mod, first, "dave");
    assertEquals(ok.status, 200);
    await ok.body?.cancel();

    const again = await signup(mod, first, "dave2", 1);
    assertEquals(again.status, 409);
    await again.body?.cancel();

    const second = await registerIdentity(mod);
    const dup = await signup(mod, second, "dave");
    assertEquals(dup.status, 409);
    await dup.body?.cancel();
  });
});

Deno.test("signup rolls back reservation when Stalwart fails", async () => {
  await withServer(async (mod, stalwart) => {
    const identity = await registerIdentity(mod);
    stalwart.failCreate = true;
    const failed = await signup(mod, identity, "erin");
    assertEquals(failed.status, 502);
    await failed.body?.cancel();

    const avail = await (await get(mod, "/api/v1/mail/username-available?u=erin")).json();
    assertEquals(avail.available, true);

    stalwart.failCreate = false;
    const retry = await signup(mod, identity, "erin");
    assertEquals(retry.status, 200);
    await retry.body?.cancel();
  });
});

Deno.test("reset-password requires a fresh identity-signed proof", async () => {
  await withServer(async (mod, stalwart) => {
    const identity = await registerIdentity(mod);
    const ok = await signup(mod, identity, "frank");
    assertEquals(ok.status, 200);
    await ok.body?.cancel();

    const newPassword = "n".repeat(24);
    const detail = buildMailPasswordResetDetail(`frank@${DOMAIN}`, sha256Hex(newPassword));
    const { proof } = createSignedProof(identity.signingKey, {
      nonce: 1,
      path: MAIL_PASSWORD_RESET_PATH,
      detail,
      timestamp: Date.now(),
    });
    const res = await post(mod, "/api/v1/mail/reset-password", {
      fingerprint: identity.fingerprint,
      mailPassword: newPassword,
      proof,
    });
    assertEquals(res.status, 200);
    await res.body?.cancel();
    assert(stalwart.calls.some((c) => c.method === "x:Account/set" && c.args.update));

    const mismatched = await post(mod, "/api/v1/mail/reset-password", {
      fingerprint: identity.fingerprint,
      mailPassword: "z".repeat(24),
      proof,
    });
    assertEquals(mismatched.status, 400);
    await mismatched.body?.cancel();

    const stale = createSignedProof(identity.signingKey, {
      nonce: 2,
      path: MAIL_PASSWORD_RESET_PATH,
      detail,
      timestamp: Date.now() - 60 * 60_000,
    });
    const staleRes = await post(mod, "/api/v1/mail/reset-password", {
      fingerprint: identity.fingerprint,
      mailPassword: newPassword,
      proof: stale.proof,
    });
    assertEquals(staleRes.status, 400);
    await staleRes.body?.cancel();
  });
});

Deno.test("e2e addresses require the test secret and can be deleted", async () => {
  await withServer(async (mod, stalwart) => {
    const blocked = await (await get(mod, "/api/v1/mail/username-available?u=e2e42")).json();
    assertEquals(blocked.available, false);

    const identity = await registerIdentity(mod);
    const denied = await signup(mod, identity, "e2e42");
    assertEquals(denied.status, 400);
    await denied.body?.cancel();
    assertEquals(stalwart.accounts.size, 0);

    const created = await signup(mod, identity, "e2e42", 0, e2eHeaders());
    const createdBody = await created.json();
    assertEquals(created.status, 200, JSON.stringify(createdBody));
    assertEquals(createdBody.email, `e2e42@${DOMAIN}`);

    const missing = await post(mod, "/api/v1/mail/e2e/cleanup", { usernames: ["e2e42"] });
    assertEquals(missing.status, 404);
    await missing.body?.cancel();

    const wrongName = await post(mod, "/api/v1/mail/e2e/cleanup", { usernames: ["alice"] }, e2eHeaders());
    assertEquals(wrongName.status, 400);
    await wrongName.body?.cancel();
    assertEquals(stalwart.accounts.size, 1);

    const removed = await post(mod, "/api/v1/mail/e2e/cleanup", { usernames: ["e2e42"] }, e2eHeaders());
    const removedBody = await removed.json();
    assertEquals(removed.status, 200, JSON.stringify(removedBody));
    assertEquals(removedBody.removed, ["e2e42"]);
    assertEquals(stalwart.accounts.size, 0);

    const idRes = await get(mod, `/api/v1/identity/${identity.fingerprint}`);
    const idBody = await idRes.json();
    assertEquals(idBody.details.email, undefined);
    const avail = await (await get(mod, "/api/v1/mail/username-available?u=e2e42")).json();
    assertEquals(avail.available, false);

    const again = await signup(mod, identity, "e2e42", 1, e2eHeaders());
    assertEquals(again.status, 200, await again.text());
  });
});

Deno.test("e2e sweep deletes only old test mailboxes", async () => {
  await withServer(async (mod, stalwart) => {
    const oldIdentity = await registerIdentity(mod);
    const recentIdentity = await registerIdentity(mod);
    assertEquals((await signup(mod, oldIdentity, "e2e100", 0, e2eHeaders())).status, 200);
    assertEquals((await signup(mod, recentIdentity, "e2e200", 0, e2eHeaders())).status, 200);

    const db = await mod.getDbForTests();
    await db.query("UPDATE mailboxes SET created_at = ? WHERE username = ?", [
      Date.now() - 2 * 60 * 60_000,
      "e2e100",
    ]);

    const swept = await post(
      mod,
      "/api/v1/mail/e2e/cleanup",
      { sweepOlderThanHours: 1 },
      e2eHeaders(),
    );
    const body = await swept.json();
    assertEquals(swept.status, 200, JSON.stringify(body));
    assertEquals(body.removed, ["e2e100"]);
    assertEquals(stalwart.accounts.size, 1);

    const kept = await post(mod, "/api/v1/mail/e2e/cleanup", { usernames: ["e2e200"] }, e2eHeaders());
    assertEquals((await kept.json()).removed, ["e2e200"]);
    assertEquals(stalwart.accounts.size, 0);
  });
});

Deno.test("e2e signup is not capped by the public signup rate limit", async () => {
  await withServer(async (mod) => {
    for (let i = 0; i < 4; i++) {
      const identity = await registerIdentity(mod);
      const res = await signup(mod, identity, `e2e${1000 + i}`, 0, e2eHeaders(), false);
      assertEquals(res.status, 200, await res.text());
    }
  });
});

function deleteProof(
  identity: Awaited<ReturnType<typeof registerIdentity>>,
  email: string,
  timestamp = Date.now(),
): string {
  return createSignedProof(identity.signingKey, {
    nonce: 0,
    path: MAIL_DELETE_PATH,
    detail: buildMailDeleteDetail(email),
    timestamp,
  }).proof;
}

Deno.test("hosted signup records the terms and publication consent and removes both on deletion", async () => {
  const domain = "pqpost.com";
  await withServer(async (mod, stalwart) => {
    const identity = await registerIdentity(mod);
    const username = "opaqueuser";
    const email = `${username}@${domain}`;
    const unsupported = await post(mod, "/api/v1/mail/signup", {
      fingerprint: identity.fingerprint,
      username,
      emailPublication: "opaque",
      publicationNoticeVersion: "unsupported",
    });
    assertEquals(unsupported.status, 400);
    assertEquals((await unsupported.json()).error, "unsupported mailbox publication notice version");

    Deno.env.set("MAILBOX_TERMS_REQUIRED", "true");
    for (const suffix of ["", "?mode=test"]) {
      const config = await (await get(mod, `/api/v1/mail/signup/config${suffix}`)).json();
      assertEquals(config.mailboxTermsVersion, MAILBOX_TERMS_VERSION);
    }
    for (const [terms, notice] of [[undefined, MAILBOX_PUBLICATION_NOTICE_VERSION], ["old", MAILBOX_PUBLICATION_NOTICE_VERSION], [MAILBOX_TERMS_VERSION, undefined]]) {
      const rejected = await post(mod, "/api/v1/mail/signup", {
        fingerprint: identity.fingerprint,
        username,
        acceptedMailboxTermsVersion: terms,
        publicationNoticeVersion: notice,
      });
      assertEquals(rejected.status, 412);
      await rejected.body?.cancel();
      assertEquals(stalwart.accounts.size, 0);
    }

    const startedAt = Date.now();
    const created = await signup(mod, identity, username, 0, {}, true, "opaque", MAILBOX_PUBLICATION_NOTICE_VERSION, MAILBOX_TERMS_VERSION);
    assertEquals(created.status, 200);
    await created.body?.cancel();
    const db = await mod.getDbForTests();
    const receipts = await db.query(
      `SELECT consent.notice_version, consent.publication, consent.accepted_at
       FROM mailbox_publication_consents consent JOIN mailboxes mailbox ON mailbox.id = consent.mailbox_id
       WHERE mailbox.username = ? AND mailbox.domain = ?`,
      [username, domain],
    );
    assertEquals(receipts.length, 1);
    const [version, mode, time] = receipts[0];
    assertEquals(version, MAILBOX_PUBLICATION_NOTICE_VERSION);
    assertEquals(mode, "opaque");
    assert(Number(time) >= startedAt && Number(time) <= Date.now());
    const termsReceipts = await db.query(
      `SELECT terms.terms_version, terms.accepted_at
       FROM mailbox_terms_acceptances terms JOIN mailboxes mailbox ON mailbox.id = terms.mailbox_id
       WHERE mailbox.username = ? AND mailbox.domain = ?`,
      [username, domain],
    );
    assertEquals(termsReceipts, [[MAILBOX_TERMS_VERSION, time]]);

    const reset = await post(mod, "/api/v1/mail/reset-password", {
      fingerprint: identity.fingerprint,
      mailboxDomain: domain,
      mailPassword: MAIL_PASSWORD,
      proof: createSignedProof(identity.signingKey, {
        nonce: 1,
        path: MAIL_PASSWORD_RESET_PATH,
        detail: buildMailPasswordResetDetail(`@${domain}`, sha256Hex(MAIL_PASSWORD)),
        timestamp: Date.now(),
      }).proof,
    });
    assertEquals(reset.status, 200);
    assertEquals((await reset.json()).email, email);

    const removed = await post(mod, "/api/v1/mail/delete", {
      fingerprint: identity.fingerprint,
      email,
      proof: deleteProof(identity, email),
    });
    assertEquals(removed.status, 200);
    await removed.body?.cancel();
    const record = await (await get(mod, `/api/v1/identity/${identity.fingerprint}`)).json();
    assertEquals(record.revokedDetails, ["opaque::email"]);
    assertEquals(record.detailsMeta["opaque::email"].verified, false);
    assertEquals(record.details.email, undefined);
    assertEquals(await db.query("SELECT mailbox_id FROM mailbox_publication_consents"), []);
    assertEquals(await db.query("SELECT mailbox_id FROM mailbox_terms_acceptances"), []);
  }, { domain });
});

Deno.test("delete destroys the mailbox, revokes the email detail, and retires the name", async () => {
  await withServer(async (mod, stalwart) => {
    const identity = await registerIdentity(mod);
    assertEquals((await signup(mod, identity, "grace")).status, 200);
    assertEquals(stalwart.accounts.size, 1);

    Deno.env.set("MAIL_SIGNUP_ENABLED", "false");
    const res = await post(mod, "/api/v1/mail/delete", {
      fingerprint: identity.fingerprint,
      proof: deleteProof(identity, `grace@${DOMAIN}`),
    });
    const body = await res.json();
    assertEquals(res.status, 200, JSON.stringify(body));
    assertEquals(body, { ok: true, email: `grace@${DOMAIN}` });
    assertEquals(stalwart.accounts.size, 0);

    const idBody = await (await get(mod, `/api/v1/identity/${identity.fingerprint}`)).json();
    assertEquals(idBody.revokedDetails, ["email"]);
    assertEquals(idBody.detailsMeta.email.verified, false);

    Deno.env.set("MAIL_SIGNUP_ENABLED", "true");
    const avail = await (await get(mod, "/api/v1/mail/username-available?u=grace")).json();
    assertEquals(avail.available, false);

    const other = await registerIdentity(mod);
    const takeover = await signup(mod, other, "grace");
    assertEquals(takeover.status, 409);
    await takeover.body?.cancel();

    const again = await post(mod, "/api/v1/mail/delete", {
      fingerprint: identity.fingerprint,
      proof: deleteProof(identity, `grace@${DOMAIN}`),
    });
    assertEquals(again.status, 404);
    await again.body?.cancel();

    const retried = await post(mod, "/api/v1/mail/delete", {
      fingerprint: identity.fingerprint,
      email: `grace@${DOMAIN}`,
      proof: deleteProof(identity, `grace@${DOMAIN}`),
    });
    assertEquals(retried.status, 200);
    assertEquals(await retried.json(), { ok: true, email: `grace@${DOMAIN}` });
    assertEquals(stalwart.accounts.size, 0);
  });
});

Deno.test("operator deletion requires the matching identity and removes the hosted account", async () => {
  await withServer(async (mod, stalwart) => {
    const owner = await registerIdentity(mod);
    const other = await registerIdentity(mod);
    assertEquals((await signup(mod, owner, "operatorcase")).status, 200);
    const email = `operatorcase@${DOMAIN}`;

    const db = await initDb(Deno.env.get("DB_PATH")!);
    try {
      await assertRejects(() => deleteHostedMailboxByAddress(db, email, other.fingerprint), Error, "No matching hosted mailbox");
      assertEquals(stalwart.accounts.size, 1);
      await deleteHostedMailboxByAddress(db, email, owner.fingerprint);
      assertEquals(stalwart.accounts.size, 0);
    } finally {
      await db.close();
    }

    const identity = await (await get(mod, `/api/v1/identity/${owner.fingerprint}`)).json();
    assertEquals(identity.revokedDetails, ["email"]);
    const attempt = await signup(mod, other, "operatorcase");
    assertEquals(attempt.status, 409);
    await attempt.body?.cancel();
  });
});

Deno.test("delete rejects stale, mismatched, and foreign proofs", async () => {
  await withServer(async (mod, stalwart) => {
    const identity = await registerIdentity(mod);
    assertEquals((await signup(mod, identity, "heidi")).status, 200);
    const attacker = await registerIdentity(mod);

    const cases = [
      deleteProof(identity, `heidi@${DOMAIN}`, Date.now() - 60 * 60_000),
      deleteProof(identity, `other@${DOMAIN}`),
      deleteProof(attacker, `heidi@${DOMAIN}`),
      createSignedProof(identity.signingKey, {
        nonce: 0,
        path: MAIL_PASSWORD_RESET_PATH,
        detail: buildMailDeleteDetail(`heidi@${DOMAIN}`),
        timestamp: Date.now(),
      }).proof,
    ];
    for (const proof of cases) {
      const res = await post(mod, "/api/v1/mail/delete", { fingerprint: identity.fingerprint, proof });
      assertEquals(res.status, 400);
      await res.body?.cancel();
    }
    assertEquals(stalwart.accounts.size, 1);

    const noMailbox = await post(mod, "/api/v1/mail/delete", {
      fingerprint: attacker.fingerprint,
      proof: deleteProof(attacker, `heidi@${DOMAIN}`),
    });
    assertEquals(noMailbox.status, 404);
    await noMailbox.body?.cancel();
  });
});

Deno.test("after delete the old signup proof cannot be replayed, but a new name works", async () => {
  await withServer(async (mod, stalwart) => {
    const identity = await registerIdentity(mod);
    const { proof: oldProof } = createSignedProof(identity.signingKey, {
      nonce: 0,
      path: "email",
      detail: `ivan@${DOMAIN}`,
      timestamp: Date.now(),
    });
    const created = await post(mod, "/api/v1/mail/signup", {
      fingerprint: identity.fingerprint,
      username: "ivan",
      mailPassword: MAIL_PASSWORD,
      detailProof: oldProof,
    });
    assertEquals(created.status, 200);
    await created.body?.cancel();

    const deleted = await post(mod, "/api/v1/mail/delete", {
      fingerprint: identity.fingerprint,
      proof: deleteProof(identity, `ivan@${DOMAIN}`),
    });
    assertEquals(deleted.status, 200);
    await deleted.body?.cancel();

    const replay = await post(mod, "/api/v1/mail/signup", {
      fingerprint: identity.fingerprint,
      username: "ivan",
      mailPassword: MAIL_PASSWORD,
      detailProof: oldProof,
    });
    assertEquals(replay.status, 409);
    await replay.body?.cancel();

    const db = await mod.getDbForTests();
    await db.query("DELETE FROM retired_mail_usernames WHERE username = ?", ["ivan"]);
    const replayUnretired = await post(mod, "/api/v1/mail/signup", {
      fingerprint: identity.fingerprint,
      username: "ivan",
      mailPassword: MAIL_PASSWORD,
      detailProof: oldProof,
    });
    assertEquals(replayUnretired.status, 400);
    await replayUnretired.body?.cancel();

    const fresh = await signup(mod, identity, "ivan2", 1);
    const freshBody = await fresh.json();
    assertEquals(fresh.status, 200, JSON.stringify(freshBody));
    assertEquals(freshBody.email, `ivan2@${DOMAIN}`);
    assertEquals(stalwart.accounts.size, 1);
    const idBody = await (await get(mod, `/api/v1/identity/${identity.fingerprint}`)).json();
    assertEquals(idBody.details.email[0], `ivan2@${DOMAIN}`);
    assertEquals(idBody.detailsMeta.email.verified, true);
    assertEquals(idBody.revokedDetails, []);
  });
});

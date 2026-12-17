import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { MAILBOX_PUBLICATION_NOTICE_VERSION } from "../../common/EmailDetails.ts";
import { MAILBOX_TERMS_VERSION } from "../../common/MailboxTerms.ts";
import { type ExternalIdentity, Identity } from "../../core/Identity.ts";
import { verifyDetailProof } from "../../core/DetailProof.ts";
import {
  buildMailPasswordResetDetail,
  MAIL_PASSWORD_RESET_PATH,
} from "../../common/MailUsername.ts";
import { sha256Hex } from "../../core/MessageHash.ts";
import { mnemonicToSeed } from "../../core/Mnemonic.ts";
import {
  clearMailSecrets,
  getMailStore,
  resolveMailAccount,
  saveMailSecretsStore,
  unlockMailSecretsWithPin,
} from "../../gui/local-backend/mail-account.ts";
import { readState, stableStringify, writeState } from "../utils.ts";
import { saveEbpMailAccount } from "../../gui/local-backend/route-support.ts";

const password = "Example-Local-Password-873";
const cli = new URL("../main.ts", import.meta.url).pathname;
const endpoints = {
  imap: { host: "mail.pqpost.com", port: 993, secure: true },
  smtp: { host: "mail.pqpost.com", port: 465, secure: true },
};
const terms = ["--accept-terms", MAILBOX_TERMS_VERSION];

async function run(
  home: string,
  args: string[],
  input = "",
  command = "signup",
) {
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-read",
      "--allow-write",
      "--allow-env",
      "--allow-net=127.0.0.1",
      cli,
      command,
      "--home",
      home,
      ...args,
    ],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const writer = child.stdin.getWriter();
  if (input) await writer.write(new TextEncoder().encode(input));
  await writer.close();
  const { code, stdout, stderr } = await child.output();
  const output = new TextDecoder().decode(stdout) +
    new TextDecoder().decode(stderr);
  return { code, output };
}

type Publication =
  & Pick<
    ExternalIdentity,
    "signingKeyType" | "signingKey" | "signingKeyDetails"
  >
  & {
    fingerprint: string;
    fromState: null;
    toState: string;
    stateSignature: string;
  };
type Signup = {
  username: string;
  fingerprint: string;
  emailPublication: string;
  detailProof: string;
  mailPassword: string;
  publicationNoticeVersion: string;
  acceptedMailboxTermsVersion: string;
};

type Reset = {
  fingerprint: string;
  proof: string;
  mailPassword: string;
  mailboxDomain?: string;
};

function keyServer() {
  const published: Publication[] = [];
  const signups: Signup[] = [];
  const resets: Reset[] = [];
  const mailboxes = new Map<string, { email: string; password: string }>();
  const config = {
    ...endpoints,
    enabled: true,
    domain: "pqpost.com",
    publicationNoticeVersion: MAILBOX_PUBLICATION_NOTICE_VERSION,
    mailboxTermsVersion: MAILBOX_TERMS_VERSION as string | undefined,
  };
  const state = {
    reject: false,
    taken: false,
    interrupt: false,
    revoked: false,
    resetError: false,
    unexpectedEmail: false,
    insecure: false,
    beforeResetResponse: undefined as (() => Promise<void>) | undefined,
  };
  const server = Deno.serve(
    { hostname: "127.0.0.1", port: 0, onListen() {} },
    async (request) => {
      const { pathname, searchParams } = new URL(request.url);
      if (pathname === "/api/v1/mail/signup/config") {
        return Response.json(config);
      }
      if (pathname === "/api/v1/mail/username-available") {
        return Response.json({
          username: searchParams.get("u"),
          available: !state.taken && !Array.from(mailboxes.values()).some(
            (mailbox) =>
              mailbox.email === searchParams.get("u") + "@pqpost.com",
          ),
          reason: "Taken.",
        });
      }
      if (pathname.startsWith("/api/v1/identity/")) {
        const identity = published.find((p) =>
          pathname.endsWith("/" + p.fingerprint)
        );
        return identity
          ? Response.json(identity)
          : Response.json({ error: "unknown subject" }, { status: 404 });
      }
      if (pathname === "/api/v1/identity" && request.method === "POST") {
        const identity: Publication = await request.json();
        published.push(identity);
        return Response.json({ fingerprint: identity.fingerprint });
      }
      if (pathname === "/api/v1/mail/signup" && request.method === "POST") {
        const body: Signup = await request.json();
        signups.push(body);
        if (!published.some((p) => p.fingerprint === body.fingerprint)) {
          return Response.json({ error: "Identity must be published first" }, {
            status: 400,
          });
        }
        if (state.reject) {
          return Response.json({
            error: "Conflict.\x1b[2J " + body.mailPassword,
          }, { status: 409 });
        }
        const email = body.username + "@pqpost.com";
        mailboxes.set(body.fingerprint, { email, password: body.mailPassword });
        if (state.interrupt) {
          return Response.json({ error: "Interrupted after provisioning." }, {
            status: 503,
          });
        }
        return Response.json({
          ok: true,
          email,
          login: email,
          fingerprint: body.fingerprint,
          ...endpoints,
        });
      }
      if (
        pathname === "/api/v1/mail/reset-password" && request.method === "POST"
      ) {
        const body: Reset = await request.json();
        resets.push(body);
        const mailbox = mailboxes.get(body.fingerprint);
        const signer = published.find((p) =>
          p.fingerprint === body.fingerprint
        );
        if (
          !mailbox || !signer ||
          (body.mailboxDomain && body.mailboxDomain !== "pqpost.com")
        ) {
          return Response.json({ error: "no mailbox for this identity" }, {
            status: 404,
          });
        }
        if (state.revoked) {
          return Response.json({ error: "identity is revoked" }, {
            status: 400,
          });
        }
        const verification = verifyDetailProof({
          signingKeyType: signer.signingKeyType,
          signingKey: signer.signingKey,
          signingVariant: signer.signingKeyDetails.variant,
          path: MAIL_PASSWORD_RESET_PATH,
          detail: buildMailPasswordResetDetail(
            body.mailboxDomain ? "@" + body.mailboxDomain : mailbox.email,
            sha256Hex(body.mailPassword),
          ),
          proof: body.proof,
        });
        if (
          !verification.ok ||
          Date.now() - verification.record.timestamp > 600_000 ||
          verification.record.timestamp - Date.now() > 120_000 ||
          !/^[0-9a-f]{32}$/.test(body.mailPassword)
        ) {
          return Response.json({ error: "invalid proof" }, { status: 400 });
        }
        if (state.resetError) {
          return Response.json({
            error: "Rejected " + body.mailPassword + "\x1b[2J",
          }, { status: 502 });
        }
        mailbox.password = body.mailPassword;
        await state.beforeResetResponse?.();
        // The real reset response has no fingerprint or login.
        return Response.json({
          ok: true,
          email: state.unexpectedEmail
            ? "differentmail@pqpost.com"
            : mailbox.email,
          ...endpoints,
          ...(state.insecure
            ? { smtp: { ...endpoints.smtp, secure: false } }
            : {}),
        });
      }
      return new Response(null, { status: 500 });
    },
  );
  const url = `http://127.0.0.1:${server.addr.port}`;
  return {
    url,
    state,
    config,
    published,
    signups,
    resets,
    mailboxes,
    shutdown: () => server.shutdown(),
  };
}

Deno.test("signup publishes the recoverable keys, signs only an opaque address and saves an encrypted desktop account", async () => {
  const home = await Deno.makeTempDir();
  const dir = home + "/.ebp";
  const backup = home + "/recovery.json";
  const server = keyServer();
  try {
    await writeState(dir, { currentIdentity: "old", server: server.url });
    const { code, output } = await run(home, [
      "QuickSender@PQPOST.COM",
      "--name",
      "personal",
      "--opaque",
      "--recovery-output",
      backup,
      ...terms,
    ], `${password}\n${password}\n`);
    assertEquals(code, 0, output);
    assertEquals(await readState(dir), {
      currentIdentity: "personal",
      server: server.url,
    });
    const email = "quicksender@pqpost.com";
    assertStringIncludes(output, email);
    const file = dir + "/personal.identity.json";
    const stored = await Deno.readTextFile(file);
    const identity = Identity.fromStorageFormat(stored, password);
    const { mnemonic, path } = JSON.parse(await Deno.readTextFile(backup));
    assertEquals(mnemonic.split(" ").length, 24);
    assertEquals(path, "m/ebp'/dilithium'/0'/0/0");
    const recovered = Identity.fromAccount(mnemonicToSeed(mnemonic), {
      profile: "dilithium",
      account: 0,
      change: "external",
      index: 0,
    });
    assertEquals(identity.toFingerprint(), recovered.toFingerprint());
    assertEquals(server.published.length, 1);
    const { fingerprint, fromState, toState, stateSignature } =
      server.published[0];
    assertEquals(fingerprint, identity.toFingerprint());
    assert(
      identity.verifyMessage(
        stableStringify({ fromState, toState }),
        stateSignature,
      ),
    );
    assert(!JSON.stringify(server.published).includes(email));
    assertEquals(server.signups.length, 1);
    const signup = server.signups[0];
    assertEquals(signup.fingerprint, fingerprint);
    assertEquals(signup.username, "quicksender");
    assertEquals(signup.emailPublication, "opaque");
    assertEquals(
      signup.publicationNoticeVersion,
      MAILBOX_PUBLICATION_NOTICE_VERSION,
    );
    assertEquals(signup.acceptedMailboxTermsVersion, MAILBOX_TERMS_VERSION);
    assertEquals(identity.getDetail("opaque::email"), sha256Hex(email));
    assertEquals(
      identity.details.get("opaque::email")?.[1],
      signup.detailProof,
    );
    assert(!stored.includes(email));
    assert(/^[0-9a-f]{32}$/.test(signup.mailPassword));
    const accounts = dir + "/mail-account.json";
    const secrets = dir + "/mail-account.secrets.json";
    const localFiles = stored + await Deno.readTextFile(accounts) +
      await Deno.readTextFile(secrets);
    for (const secret of [password, mnemonic, signup.mailPassword]) {
      assert(!output.includes(secret));
      assert(!localFiles.includes(secret));
    }
    const requests = JSON.stringify([server.published, server.signups]);
    assert(!requests.includes(password) && !requests.includes(mnemonic));
    if (Deno.build.os !== "windows") {
      for (const path of [backup, file, accounts, secrets]) {
        assertEquals((await Deno.stat(path)).mode! & 0o777, 0o600);
      }
    }
    await unlockMailSecretsWithPin(dir, password);
    const loaded = await resolveMailAccount(dir);
    assertEquals(loaded.account.config.fromEmail, email);
    assertEquals(loaded.account.config.imapHost, endpoints.imap.host);
    assertEquals(loaded.secrets, {
      imapPassword: signup.mailPassword,
      smtpPassword: signup.mailPassword,
    });

    const originalVault = await Deno.readTextFile(secrets);
    const other = await run(home, [
      "anothersender",
      "--plaintext",
      ...terms,
      "--recovery-output",
      home + "/other-backup",
    ], "Different-Pass-1234\nDifferent-Pass-1234\n");
    assertEquals(other.code, 1);
    assertStringIncludes(
      other.output,
      "Stored mail credentials could not be unlocked",
    );
    assertEquals(await Deno.readTextFile(secrets), originalVault);
    await assertRejects(
      () => Deno.stat(home + "/other-backup"),
      Deno.errors.NotFound,
    );
    assertEquals(server.published.length, 1);
    assertEquals(server.signups.length, 1);
  } finally {
    clearMailSecrets(dir);
    await server.shutdown();
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("rejected signup keeps the keys without a false claim or account, then retries with the same identity", async () => {
  const home = await Deno.makeTempDir();
  const dir = home + "/.ebp";
  const server = keyServer();
  server.config.mailboxTermsVersion = undefined;
  const args = ["001234567", "--server", server.url, "--plaintext"];
  try {
    await writeState(dir, {
      currentIdentity: "other",
      server: "https://previous.example",
    });
    server.state.reject = true;
    const failed = await run(home, [
      ...args,
      "--recovery-output",
      home + "/backup",
    ], `${password}\n${password}\n`);
    assertEquals(failed.code, 1, failed.output);
    assertStringIncludes(failed.output, "--identity 001234567");
    assertStringIncludes(failed.output, "Conflict.");
    assert(
      !failed.output.includes("\x1b") &&
        !failed.output.includes(server.signups[0].mailPassword),
    );
    const file = dir + "/001234567.identity.json";
    const initial = await Deno.readTextFile(file);
    assertEquals(Identity.readPublicData(initial)?.details, {});
    await assertRejects(
      () => Deno.stat(dir + "/mail-account.json"),
      Deno.errors.NotFound,
    );
    await assertRejects(
      () => Deno.stat(dir + "/mail-account.secrets.json"),
      Deno.errors.NotFound,
    );
    assertEquals((await run(home, args)).code, 1);
    assertEquals(await Deno.readTextFile(file), initial);
    server.state.reject = false;
    const retry = await run(
      home,
      [...args, "--identity", "001234567"],
      password + "\n",
    );
    assertEquals(retry.code, 0, retry.output);
    assertEquals(server.published.length, 1);
    assertEquals(server.signups.length, 2);
    assertEquals(server.signups[1].fingerprint, server.signups[0].fingerprint);
    assertEquals(server.signups[1].username, "001234567");
    assertEquals(server.signups[1].emailPublication, "plaintext");
    assertEquals(server.signups[1].acceptedMailboxTermsVersion, undefined);
    assertEquals(
      Identity.fromStorageFormat(await Deno.readTextFile(file), password)
        .getDetail("email"),
      "001234567@pqpost.com",
    );
    assertEquals(await readState(dir), {
      currentIdentity: "other",
      server: "https://previous.example",
    });
  } finally {
    await server.shutdown();
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("signup refuses unsafe inputs, unavailable addresses and missing consent before writing keys or publishing", async () => {
  const home = await Deno.makeTempDir();
  const server = keyServer();
  try {
    const reject = async (args: string[], reason: string) => {
      const result = await run(home, ["--server", server.url, ...args]);
      assertEquals(result.code, 1, result.output);
      assertStringIncludes(result.output, reason);
    };
    await reject(["admin"], "reserved");
    await reject(["alice@example.org"], "Use only");
    await reject(["quicksender", "--name", "../bad"], "local identity name");
    await reject(["quicksender", "--encryption", "hqc"], "test.pqpost.com");
    await reject(["quicksender", "--opaque", "--plaintext"], "Usage");
    await reject(["quicksender"], "--plaintext or --opaque");
    await reject(["quicksender", "--opaque"], "--accept-terms");
    await reject(
      ["quicksender", "--opaque", "--accept-terms", "2"],
      "--accept-terms",
    );
    await reject(["quicksender", "--opaque", ...terms], "--recovery-output");
    await reject(
      ["quicksender", "--identity", "missing"],
      "Identity file not found",
    );
    await reject([
      "quicksender",
      "--opaque",
      ...terms,
      "--recovery-output",
      home + "/backup",
      "--show-mail-password",
    ], "terminal");
    await reject([
      "quicksender",
      "--opaque",
      ...terms,
      "--recovery-output",
      home + "/backup",
      "--password",
      "weak",
    ], "password policy");
    server.state.taken = true;
    await reject(["quicksender"], "Taken.");
    server.config.publicationNoticeVersion = "unknown";
    await reject(["quicksender"], "current publication notice");
    server.config.domain = "test.pqpost.com";
    await reject(["quicksender"], "does not offer");
    server.config.enabled = false;
    await reject(["quicksender"], "does not offer");
    assertEquals(server.published.length, 0);
    assertEquals(server.signups.length, 0);
    assertEquals(Array.from(Deno.readDirSync(home)), []);
  } finally {
    await server.shutdown();
    await Deno.remove(home, { recursive: true });
  }
});

const recover = (home: string, args: string[], pin = password) =>
  run(home, args, pin + "\n", "recover-mailbox");

async function signupFixture(
  home: string,
  server: ReturnType<typeof keyServer>,
  opaque = false,
) {
  return await run(home, [
    "quicksender",
    "--name",
    "work",
    "--server",
    server.url,
    opaque ? "--opaque" : "--plaintext",
    "--recovery-output",
    home + "/backup.json",
    ...terms,
  ], `${password}\n${password}\n`);
}

Deno.test("recover-mailbox recovers an opaque address on a fresh home with only the rederived identity", async () => {
  const original = await Deno.makeTempDir();
  const restored = await Deno.makeTempDir();
  const dir = restored + "/.ebp";
  const server = keyServer();
  const email = "quicksender@pqpost.com";
  try {
    const signup = await signupFixture(original, server, true);
    assertEquals(signup.code, 0, signup.output);
    const { mnemonic } = JSON.parse(
      await Deno.readTextFile(original + "/backup.json"),
    );
    const seed = mnemonicToSeed(mnemonic);
    const identity = Identity.fromAccount(seed, {
      profile: "dilithium",
      account: 0,
      change: "external",
      index: 0,
    });
    seed.fill(0);
    assertEquals(identity.toFingerprint(), server.signups[0].fingerprint);
    assertEquals(identity.details.size, 0);
    await Deno.mkdir(dir);
    const path = dir + "/restored.identity.json";
    const initial = identity.toStorageFormat(password);
    await Deno.writeTextFile(path, initial, { mode: 0o600 });

    const missing = await recover(restored, [
      "--server",
      server.url,
      "--identity",
      "missing",
    ]);
    assertEquals(missing.code, 1);
    assertEquals(server.resets.length, 0);
    const wrongAddress = await recover(restored, [
      "wrongaddress",
      "--server",
      server.url,
      "--identity",
      "restored",
    ]);
    assertEquals(wrongAddress.code, 1);
    assertEquals(
      server.mailboxes.get(identity.toFingerprint())?.password,
      server.signups[0].mailPassword,
    );
    assertEquals((await getMailStore(dir)).accounts.length, 0);

    const result = await recover(restored, [
      "--server",
      server.url,
      "--identity",
      "restored",
    ]);
    assertEquals(result.code, 0, result.output);
    assertStringIncludes(result.output, email);
    assertEquals(server.resets.length, 2);
    const request = server.resets[1];
    assertEquals(request.mailboxDomain, "pqpost.com");
    assertEquals(request.fingerprint, identity.toFingerprint());
    assert(!JSON.stringify(request).includes(email));
    assertEquals(await Deno.readTextFile(path), initial);
    assertEquals(server.published.length, 1);
    assertEquals(server.signups.length, 1);
    assertEquals(await readState(dir), undefined);
    await unlockMailSecretsWithPin(dir, password);
    const account = await resolveMailAccount(dir);
    assertEquals(account.account.config.fromEmail, email);
    assertEquals(account.secrets.imapPassword, request.mailPassword);
    assertEquals(account.secrets.smtpPassword, request.mailPassword);
    assertEquals(
      server.mailboxes.get(request.fingerprint)?.password,
      request.mailPassword,
    );
    assert(!result.output.includes(request.mailPassword));
    assert(!result.output.includes(password));
    assert(!result.output.includes(request.proof));
    const secretsPath = dir + "/mail-account.secrets.json";
    const disk = await Deno.readTextFile(secretsPath);
    assertEquals(JSON.parse(disk).algorithm, "AES-GCM");
    assert(!disk.includes(request.mailPassword));
    if (Deno.build.os !== "windows") {
      assertEquals((await Deno.stat(secretsPath)).mode! & 0o777, 0o600);
    }
  } finally {
    clearMailSecrets(dir);
    await server.shutdown();
    await Deno.remove(original, { recursive: true });
    await Deno.remove(restored, { recursive: true });
  }
});

Deno.test("interrupted signup with a provisioned mailbox directs to CLI recovery; retry does not republish", async () => {
  const home = await Deno.makeTempDir();
  const dir = home + "/.ebp";
  const server = keyServer();
  const args = ["quicksender", "--identity", "work", "--server", server.url];
  try {
    server.state.interrupt = true;
    const interrupted = await signupFixture(home, server, true);
    assertEquals(interrupted.code, 1);
    assertStringIncludes(
      interrupted.output,
      "recover-mailbox quicksender --identity work",
    );
    const file = dir + "/work.identity.json";
    const initial = await Deno.readTextFile(file);
    assertEquals(Identity.readPublicData(initial)?.details, {});
    const retrySignup = await run(home, args);
    assertEquals(retrySignup.code, 1);
    assertStringIncludes(
      retrySignup.output,
      "recover-mailbox quicksender --identity work",
    );
    assertEquals(server.resets.length, 0);
    const result = await recover(home, args);
    assertEquals(result.code, 0, result.output);
    assertEquals(server.resets[0].mailboxDomain, undefined);
    assertEquals(server.published.length, 1);
    assertEquals(server.signups.length, 1);
    assertEquals(await Deno.readTextFile(file), initial);
    await unlockMailSecretsWithPin(dir, password);
    assertEquals(
      (await resolveMailAccount(dir)).secrets.imapPassword,
      server.resets[0].mailPassword,
    );
  } finally {
    clearMailSecrets(dir);
    await server.shutdown();
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("recovery rejects local and remotely revoked identities, wrong password, wrong address and insecure responses", async () => {
  const home = await Deno.makeTempDir();
  const dir = home + "/.ebp";
  const server = keyServer();
  const args = ["--identity", "work", "--server", server.url];
  try {
    const signup = await signupFixture(home, server, true);
    assertEquals(signup.code, 0, signup.output);
    const file = dir + "/work.identity.json";
    const initial = await Deno.readTextFile(file);
    const vault = dir + "/mail-account.secrets.json";
    const originalVault = await Deno.readTextFile(vault);
    const metadata = await Deno.readTextFile(dir + "/mail-account.json");
    const wrongPassword = await recover(home, args, "wrong-password");
    assertEquals(wrongPassword.code, 1);
    const wrongAddress = await recover(home, ["wrongaddress", ...args]);
    assertEquals(wrongAddress.code, 1);
    const identity = Identity.fromStorageFormat(initial, password);
    identity.createIdentityRevocation();
    await Deno.writeTextFile(file, identity.toStorageFormat(password));
    const local = await recover(home, args);
    assertEquals(local.code, 1);
    assertStringIncludes(local.output, "local identity is revoked");
    assertEquals(server.resets.length, 0);
    await Deno.writeTextFile(file, initial);
    const fingerprint = identity.toFingerprint();
    const mailbox = server.mailboxes.get(fingerprint)!;
    server.mailboxes.delete(fingerprint);
    const noMailbox = await recover(home, args);
    assertEquals(noMailbox.code, 1);
    assertStringIncludes(noMailbox.output, "No active mailbox");
    server.mailboxes.set(fingerprint, mailbox);
    server.state.revoked = true;
    const remote = await recover(home, args);
    assertEquals(remote.code, 1);
    assertStringIncludes(remote.output, "published identity is revoked");
    server.state.revoked = false;
    server.state.resetError = true;
    const rejected = await recover(home, args);
    assertEquals(rejected.code, 1);
    assert(!rejected.output.includes(server.resets.at(-1)!.mailPassword));
    assert(!rejected.output.includes("\x1b"));
    server.state.resetError = false;
    server.state.unexpectedEmail = true;
    const unexpected = await recover(home, args);
    assertEquals(unexpected.code, 1);
    assertStringIncludes(
      unexpected.output,
      "Unexpected mailbox reset response",
    );
    server.state.unexpectedEmail = false;
    server.state.insecure = true;
    const insecure = await recover(home, args);
    assertEquals(insecure.code, 1);
    assertStringIncludes(insecure.output, "Unexpected mailbox reset response");
    assertEquals(await Deno.readTextFile(vault), originalVault);
    assertEquals(await Deno.readTextFile(dir + "/mail-account.json"), metadata);
    assertEquals(await Deno.readTextFile(file), initial);
    assertEquals(server.published.length, 1);
    assertEquals(server.signups.length, 1);
  } finally {
    await server.shutdown();
    await Deno.remove(home, { recursive: true });
  }
});

Deno.test("recovery preflights the encrypted vault, preserves other accounts and retries failed local persistence without duplicating metadata", async () => {
  const home = await Deno.makeTempDir();
  const dir = home + "/.ebp";
  const server = keyServer();
  const args = ["--identity", "work", "--server", server.url];
  const vault = dir + "/mail-account.secrets.json";
  const backup = vault + ".test-backup";
  try {
    server.state.interrupt = true;
    const interrupted = await signupFixture(home, server);
    assertEquals(interrupted.code, 1);
    await unlockMailSecretsWithPin(dir, "Other-Vault-Password");
    const other = await saveEbpMailAccount(dir, {
      ...endpoints,
      email: "unrelated@example.org",
      login: "unrelated@example.org",
      mailPassword: "disposable-other-mail-password",
    });
    clearMailSecrets(dir);
    const originalVault = await Deno.readTextFile(vault);
    const locked = await recover(home, args);
    assertEquals(locked.code, 1);
    assertStringIncludes(
      locked.output,
      "Stored mail credentials could not be unlocked",
    );
    assertEquals(server.resets.length, 0);
    assertEquals(await Deno.readTextFile(vault), originalVault);

    // Reinitialize the test vault with the identity password, keeping the other account.
    await Deno.remove(vault);
    await unlockMailSecretsWithPin(dir, password);
    await saveMailSecretsStore(dir, {
      [other.accountId]: {
        imapPassword: "disposable-other-mail-password",
        smtpPassword: "disposable-other-mail-password",
      },
    });
    clearMailSecrets(dir);
    server.state.beforeResetResponse = async () => {
      // After preflight, replace the encrypted file with a directory to force
      // atomic rename failure (portable even if the tests run as root).
      await Deno.rename(vault, backup);
      await Deno.mkdir(vault);
    };
    const failure = await recover(home, args);
    assertEquals(failure.code, 1, failure.output);
    assertStringIncludes(
      failure.output,
      "reset remotely, but local credentials could not be saved",
    );
    assert(!failure.output.includes(server.resets[0].mailPassword));
    assert(!failure.output.includes("Mail credentials saved encrypted"));
    const partial = await getMailStore(dir);
    assertEquals(partial.accounts.length, 2);
    const partialId = partial.selectedAccountId;
    assert(partialId && partialId !== other.accountId);
    await Deno.remove(vault);
    await Deno.rename(backup, vault);
    server.state.beforeResetResponse = undefined;

    const retry = await recover(home, args);
    assertEquals(retry.code, 0, retry.output);
    assertEquals(server.resets.length, 2);
    assert(server.resets[0].mailPassword !== server.resets[1].mailPassword);
    await unlockMailSecretsWithPin(dir, password);
    const restored = await resolveMailAccount(dir);
    assertEquals(restored.account.id, partialId);
    assertEquals(restored.secrets.imapPassword, server.resets[1].mailPassword);
    assertEquals((await getMailStore(dir)).accounts.length, 2);
    assertEquals(
      (await resolveMailAccount(dir, other.accountId)).secrets.imapPassword,
      "disposable-other-mail-password",
    );
    // Also re-rotate an already configured account, preserving its ID.
    clearMailSecrets(dir);
    const repeat = await recover(home, args);
    assertEquals(repeat.code, 0, repeat.output);
    await unlockMailSecretsWithPin(dir, password);
    assertEquals((await resolveMailAccount(dir)).account.id, partialId);
    assertEquals((await getMailStore(dir)).accounts.length, 2);
  } finally {
    clearMailSecrets(dir);
    await server.shutdown();
    await Deno.remove(home, { recursive: true });
  }
});

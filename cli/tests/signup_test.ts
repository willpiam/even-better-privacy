import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { MAILBOX_PUBLICATION_NOTICE_VERSION } from "../../common/EmailDetails.ts";
import { MAILBOX_TERMS_VERSION } from "../../common/MailboxTerms.ts";
import { Identity } from "../../core/Identity.ts";
import { sha256Hex } from "../../core/MessageHash.ts";
import { mnemonicToSeed } from "../../core/Mnemonic.ts";
import {
  clearMailSecrets,
  resolveMailAccount,
  unlockMailSecretsWithPin,
} from "../../gui/local-backend/mail-account.ts";
import { readState, stableStringify, writeState } from "../utils.ts";

const password = "Example-Local-Password-873";
const cli = new URL("../main.ts", import.meta.url).pathname;
const endpoints = {
  imap: { host: "mail.pqpost.com", port: 993, secure: true },
  smtp: { host: "mail.pqpost.com", port: 465, secure: true },
};
const terms = ["--accept-terms", MAILBOX_TERMS_VERSION];

async function run(home: string, args: string[], input = "") {
  const child = new Deno.Command(Deno.execPath(), {
    args: [
      "run",
      "--allow-read",
      "--allow-write",
      "--allow-env",
      "--allow-net=127.0.0.1",
      cli,
      "signup",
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

type Publication = {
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

function keyServer() {
  const published: Publication[] = [];
  const signups: Signup[] = [];
  const config = {
    ...endpoints,
    enabled: true,
    domain: "pqpost.com",
    publicationNoticeVersion: MAILBOX_PUBLICATION_NOTICE_VERSION,
    mailboxTermsVersion: MAILBOX_TERMS_VERSION as string | undefined,
  };
  const state = { reject: false, taken: false };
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
          available: !state.taken,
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
        return Response.json({
          ok: true,
          email,
          login: email,
          fingerprint: body.fingerprint,
          ...endpoints,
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

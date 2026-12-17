import type { parseArgs } from "@std/cli/parse-args";
import { emailDetailMatches } from "../../common/EmailDetails.ts";
import {
  buildMailPasswordResetDetail,
  MAIL_PASSWORD_RESET_PATH,
  validateMailUsername,
} from "../../common/MailUsername.ts";
import { HQC_TEST_DOMAIN_REQUIRED } from "../../common/NoLattices.ts";
import { sha256Hex } from "../../core/MessageHash.ts";
import {
  clearMailSecrets,
  getMailStore,
  unlockMailSecretsWithPin,
} from "../../gui/local-backend/mail-account.ts";
import {
  fetchEbpMailConfig,
  isMailEndpoint,
  saveEbpMailAccount,
} from "../../gui/local-backend/route-support.ts";
import { withFileLock } from "../json-store.ts";
import { terminalText } from "../terminal.ts";
import {
  apiUrl,
  type CLIContext,
  loadIdentity,
  randomHex,
  readPassword,
} from "../utils.ts";

const DOMAIN = "pqpost.com";
const DEFAULT_SERVER = "https://keys.pqpost.com";
type Args = ReturnType<typeof parseArgs>;

function mailboxAddress(raw: string): string {
  const check = validateMailUsername(raw.trim().replace(/@pqpost\.com$/i, ""));
  if (!check.ok) throw new Error(check.reason);
  return `${check.username}@${DOMAIN}`;
}

function secureEndpoint(value: unknown) {
  return isMailEndpoint(value) && value.secure;
}

async function recover(args: Args, ctx: CLIContext): Promise<void> {
  const allowed = new Set([
    "_",
    "home",
    "identity",
    "server",
    "password",
    "show-mail-password",
  ]);
  if (
    args._.length > 1 ||
    Object.entries(args).some(([key, value]) =>
      !allowed.has(key) && value !== undefined && value !== false
    )
  ) {
    throw new Error(
      "Usage: ebp recover-mailbox [username] [--identity <name>] [--server <url>]",
    );
  }
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/.test(ctx.currentIdentity)) {
    throw new Error("Invalid local identity name.");
  }
  if (args.server === "") throw new Error("Provide a URL with --server.");
  if (args["show-mail-password"] && !Deno.stderr.isTerminal()) {
    throw new Error("Only reveal a mail password on a terminal.");
  }
  const suppliedEmail = args._.length
    ? mailboxAddress(String(args._[0]))
    : undefined;
  const file = await Deno.lstat(ctx.identityPath).catch((error) => {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  });
  if (!file?.isFile) {
    throw new Error(
      "Identity file not found. Restore the original identity first (e.g. ebp hd derive).",
    );
  }
  const password = (args.password as string | undefined) ??
    await readPassword("Identity password: ");
  const { identity } = await loadIdentity(ctx, password);
  if (identity.isRevoked()) throw new Error("The local identity is revoked.");
  if (identity.encryptionKeyType === "hqc") {
    throw new Error(HQC_TEST_DOMAIN_REQUIRED);
  }
  const server = ctx.server ?? DEFAULT_SERVER;
  const plaintext = !identity.isDetailRevoked("email")
    ? identity.getDetail("email")?.toLowerCase()
    : undefined;
  const knownEmail = plaintext?.endsWith(`@${DOMAIN}`) ? plaintext : undefined;
  const opaque = !identity.isDetailRevoked("opaque::email")
    ? identity.getDetail("opaque::email")
    : null;
  if (suppliedEmail && knownEmail && suppliedEmail !== knownEmail) {
    throw new Error("The requested address differs from the identity's email.");
  }
  const expectedEmail = suppliedEmail ?? knownEmail;
  if (
    expectedEmail && opaque &&
    !emailDetailMatches("opaque::email", opaque, expectedEmail)
  ) {
    throw new Error(
      "The requested address does not match the identity's opaque email.",
    );
  }

  // Match signup's lock and refresh the encrypted store before rotating anything.
  await withFileLock(`${ctx.identityDir}/mail-account.json`, async () => {
    const store = await getMailStore(ctx.identityDir);
    if (
      expectedEmail &&
      store.accounts.filter((account) =>
          account.config.fromEmail?.toLowerCase() === expectedEmail
        ).length > 1
    ) {
      throw new Error(
        "Multiple local accounts match this address; resolve the duplicates before recovery.",
      );
    }
    await unlockMailSecretsWithPin(ctx.identityDir, password);
    const config = await fetchEbpMailConfig(server);
    if (
      config.enabled !== true || config.domain !== DOMAIN ||
      !secureEndpoint(config.imap) || !secureEndpoint(config.smtp)
    ) {
      throw new Error("This server does not offer secure @pqpost.com mail.");
    }

    const mailPassword = randomHex(16);
    const fingerprint = identity.toFingerprint();
    const proof = identity.createDetailProof(
      MAIL_PASSWORD_RESET_PATH,
      buildMailPasswordResetDetail(
        expectedEmail ?? `@${DOMAIN}`,
        sha256Hex(mailPassword),
      ),
    );

    // Never publish or save this transient proof (including the incremented nonce).
    // In particular, an opaque recovery must not publish a plaintext email detail.
    console.log(
      `Rotating the mailbox password for ${fingerprint} on ${server}…`,
    );
    let res: Response;
    try {
      res = await fetch(apiUrl(server, "/api/v1/mail/reset-password"), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(60_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          fingerprint,
          mailPassword,
          proof,
          ...(expectedEmail ? {} : { mailboxDomain: DOMAIN }),
        }),
      });
    } catch {
      throw new Error(
        "Reset outcome is unknown; retry recovery with the same identity and server.",
      );
    }
    const result = await res.json().catch(() => null);
    if (!res.ok) {
      if (res.status === 404) {
        throw new Error("No active mailbox for this identity or domain.");
      }
      if (res.status === 400 && result?.error === "identity is revoked") {
        throw new Error("The published identity is revoked.");
      }
      // Do not echo arbitrary server text: it could contain the new password or proof.
      throw new Error(
        `Mailbox reset rejected (HTTP ${res.status}). If the password changed, retry recovery.`,
      );
    }
    const email = result?.email;
    let validAddress = false;
    try {
      validAddress = typeof email === "string" &&
        mailboxAddress(email) === email;
    } catch {
      // A malformed response is never persisted.
    }
    if (
      result?.ok !== true || !validAddress ||
      (expectedEmail && email !== expectedEmail) ||
      (opaque && !emailDetailMatches("opaque::email", opaque, email)) ||
      (result.fingerprint !== undefined &&
        result.fingerprint !== fingerprint) ||
      (result.login !== undefined && result.login !== email) ||
      !secureEndpoint(result.imap) || !secureEndpoint(result.smtp)
    ) {
      throw new Error(
        "Unexpected mailbox reset response. The password may have changed; retry recovery with the same identity and server.",
      );
    }

    try {
      await saveEbpMailAccount(ctx.identityDir, {
        email,
        login: email,
        imap: result.imap,
        smtp: result.smtp,
        mailPassword,
        replaceExisting: true,
      });
    } catch {
      // The remote reset cannot be rolled back. A metadata-only account may
      // already exist; a retry will reuse it and rotate to a fresh password.
      throw new Error(
        "Mailbox password was reset remotely, but local credentials could not be saved. Fix the local store and retry recovery with the same identity and server.",
      );
    }
    console.log(`✓ Recovered ${email}. Mail credentials saved encrypted.`);
    if (args["show-mail-password"]) {
      console.error(`Mail password: ${mailPassword}`);
    }
  });
}

export async function cmdRecoverMailbox(
  args: Args,
  ctx: CLIContext,
): Promise<void> {
  try {
    await recover(args, ctx);
  } catch (error) {
    console.error(
      `Recovery failed: ${
        terminalText(error instanceof Error ? error.message : error)
      }`,
    );
    Deno.exitCode = 1;
  } finally {
    clearMailSecrets(ctx.identityDir);
  }
}

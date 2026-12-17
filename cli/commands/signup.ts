import type { parseArgs } from "@std/cli/parse-args";
import {
  EMAIL_DETAIL_PATHS,
  type EmailPublication,
  MAILBOX_PUBLICATION_NOTICE_VERSION,
} from "../../common/EmailDetails.ts";
import { validateMailUsername } from "../../common/MailUsername.ts";
import type { MailboxTerms } from "../../common/MailboxTerms.ts";
import { HQC_TEST_DOMAIN_REQUIRED } from "../../common/NoLattices.ts";
import { validatePassword } from "../../common/PasswordPolicy.ts";
import { type HdProfile, hdProfileForKeyTypes } from "../../core/HdPath.ts";
import { Identity } from "../../core/Identity.ts";
import { generateMnemonic, mnemonicToSeed } from "../../core/Mnemonic.ts";
import {
  clearMailSecrets,
  getMailStore,
  unlockMailSecretsWithPin,
} from "../../gui/local-backend/mail-account.ts";
import {
  fetchEbpMailConfig,
  isMailEndpoint,
  requestEbpMailbox,
  saveEbpMailAccount,
} from "../../gui/local-backend/route-support.ts";
import { writePrivateFileAtomic } from "../atomic-file.ts";
import { withFileLock } from "../json-store.ts";
import { terminalText } from "../terminal.ts";
import {
  apiUrl,
  type CLIContext,
  ensurePrivateDir,
  getIdentityPath,
  loadIdentity,
  readPassword,
  saveIdentity,
  updateState,
} from "../utils.ts";
import { publishIdentity } from "./server.ts";

const DEFAULT_SERVER = "https://keys.pqpost.com";
const DOMAIN = "pqpost.com";
type Args = ReturnType<typeof parseArgs>;

function signupProfile(args: Args, ctx: CLIContext): HdProfile {
  const signing = args.signing ?? "dilithium";
  const encryption = args.encryption ?? "kyber";
  if (ctx.experimentalHqc || encryption === "hqc") {
    throw new Error(
      `${HQC_TEST_DOMAIN_REQUIRED} Use 'ebp settings no-lattices off' for @pqpost.com.`,
    );
  }
  if (signing !== "dilithium" && signing !== "sphincs") {
    throw new Error("Use --signing dilithium or sphincs.");
  }
  if (encryption !== "kyber" && encryption !== "frodokem") {
    throw new Error("Use --encryption kyber or frodokem.");
  }
  return hdProfileForKeyTypes(signing, encryption);
}

function signupTarget(args: Args, ctx: CLIContext) {
  if (args._.length > 1 || args.force || (args.opaque && args.plaintext)) {
    throw new Error(
      "Usage: ebp signup [username] [--plaintext | --opaque] [--name <name> | --identity <name>]",
    );
  }
  if (args.server === "") throw new Error("Provide a URL with --server.");
  if (args["recovery-output"] === "") {
    throw new Error("Provide a new file path with --recovery-output.");
  }
  if (
    args.mnemonic !== undefined || args.passphrase !== undefined ||
    args.profile !== undefined || args.path !== undefined
  ) {
    throw new Error(
      "To use a specific HD path or phrase, run 'ebp hd derive' first and sign up with --identity.",
    );
  }
  const existing = args.identity !== undefined;
  if (
    existing &&
    (args.name !== undefined || args.signing || args.encryption ||
      args["recovery-output"])
  ) {
    throw new Error(
      "Use --identity without new identity options to continue with an existing identity.",
    );
  }
  const profile = existing ? undefined : signupProfile(args, ctx);
  const raw = args._[0] ??
    prompt("Choose your @pqpost.com username (9–30 characters)");
  if (!raw) throw new Error("Enter a username or run 'ebp signup <username>'.");
  const check = validateMailUsername(
    String(raw).trim().replace(/@pqpost\.com$/i, ""),
  );
  if (!check.ok) throw new Error(check.reason);
  const { username } = check;
  const name = (args.identity ?? args.name ?? username) as string;
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127}$/.test(name)) {
    throw new Error(
      "Use a local identity name with letters, numbers, underscores, dots or hyphens.",
    );
  }
  const identityPath = getIdentityPath(ctx.identityDir, name);
  return {
    username,
    profile,
    server: ctx.server ?? DEFAULT_SERVER,
    local: { ...ctx, currentIdentity: name, identityPath },
  };
}

async function checkAddress(
  server: string,
  username: string,
  recoveryName?: string,
) {
  const config = await fetchEbpMailConfig(server);
  if (
    config.enabled !== true || config.domain !== DOMAIN ||
    !isMailEndpoint(config.imap) || !config.imap.secure ||
    !isMailEndpoint(config.smtp) || !config.smtp.secure
  ) {
    throw new Error(
      `This server does not offer secure @${DOMAIN} signup. Try --server ${DEFAULT_SERVER}.`,
    );
  }
  if (
    config.publicationNoticeVersion !== undefined &&
    config.publicationNoticeVersion !== MAILBOX_PUBLICATION_NOTICE_VERSION
  ) {
    throw new Error("Update EBP to review the current publication notice.");
  }
  const res = await fetch(
    apiUrl(
      server,
      `/api/v1/mail/username-available?u=${encodeURIComponent(username)}`,
    ),
    { redirect: "error", signal: AbortSignal.timeout(15_000) },
  );
  const result = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(
      `Username check failed: ${result?.error ?? `HTTP ${res.status}`}`,
    );
  }
  if (result?.available !== true || result.purchasable) {
    const reason = result?.reason || "That address is unavailable.";
    const recovery = recoveryName
      ? ` If this is your mailbox, run 'ebp recover-mailbox ${username} --identity ${recoveryName}' with the same home and server.`
      : "";
    throw new Error(reason + recovery);
  }
  if (
    result.username !== username ||
    (result.email !== undefined && result.email !== `${username}@${DOMAIN}`)
  ) {
    throw new Error("The key server checked a different address.");
  }
  return config.mailboxTerms;
}

function reviewPublication(args: Args, terms?: MailboxTerms): EmailPublication {
  console.log(
    "EBP publishes your public keys. Your mail provider can read ordinary email.",
  );
  console.log(
    "Plaintext makes your address searchable by username or full address.",
  );
  console.log(
    "Opaque publishes a hash. Anyone who knows or guesses the full address can find you.",
  );
  const choice = args.opaque
    ? "opaque"
    : args.plaintext
    ? "plaintext"
    : prompt("Publish plaintext or opaque?")?.trim().toLowerCase();
  if (choice !== "plaintext" && choice !== "opaque") {
    throw new Error("Choose --plaintext or --opaque to publish your address.");
  }
  if (terms) {
    console.log("PQPost Privacy Policy — https://pqpost.com/privacy");
    console.log(`PQPost Mailbox Terms v${terms.version} — ${terms.url}`);
    const accepted = args["accept-terms"] === undefined
      ? confirm("Do you accept these terms?")
      : args["accept-terms"] === terms.version;
    if (!accepted) {
      throw new Error(
        `Review and accept the current terms with --accept-terms ${terms.version}.`,
      );
    }
  }
  return choice;
}

async function newIdentity(
  profile: HdProfile,
  output?: string,
): Promise<Identity> {
  const mnemonic = generateMnemonic(256);
  const seed = mnemonicToSeed(mnemonic);
  const identity = Identity.fromAccount(seed, {
    profile,
    account: 0,
    change: "external",
    index: 0,
  });
  seed.fill(0);
  const path = identity.hdProvenance!.path;
  if (output) {
    try {
      await writePrivateFileAtomic(
        output,
        JSON.stringify({ mnemonic, path }, null, 2),
        { createNew: true },
      );
    } catch (error) {
      if (error instanceof Deno.errors.AlreadyExists) {
        throw new Error(
          "Recovery file already exists. Choose a new --recovery-output path.",
        );
      }
      throw error;
    }
    console.log(
      "Recovery words and path saved. Move the file to secure offline storage.",
    );
  } else {
    console.error(
      "Write down these 24 words and the recovery path. Anyone with the words can recover your keys.",
    );
    console.error(path);
    const words = mnemonic.split(" ");
    console.error(
      words.map((word, i) =>
        `${String(i + 1).padStart(2)}. ${word.padEnd(9)}${
          i % 4 === 3 ? "\n" : " "
        }`
      ).join(""),
    );
    const index = crypto.getRandomValues(new Uint8Array(1))[0] % words.length;
    const answer = await readPassword(
      `Confirm your backup by entering word #${index + 1}: `,
    );
    if (answer.toLowerCase() !== words[index]) {
      throw new Error("Recovery word did not match. Signup cancelled.");
    }
  }
  return identity;
}

async function checkIdentityPath(local: CLIContext, creating: boolean) {
  const file = await Deno.lstat(local.identityPath).catch((error) => {
    if (error instanceof Deno.errors.NotFound) return null;
    throw error;
  });
  const name = local.currentIdentity;
  if (creating && file) {
    throw new Error(
      `Identity ${name} already exists. Choose another --name or retry with --identity ${name}.`,
    );
  }
  if (!creating && !file?.isFile) {
    throw new Error(`Identity file not found for ${name}.`);
  }
}

async function prepareIdentity(
  local: CLIContext,
  password: string,
  profile?: HdProfile,
  output?: string,
): Promise<Identity> {
  if (!profile) {
    const { identity } = await loadIdentity(local, password);
    if (identity.encryptionKeyType === "hqc") {
      throw new Error(HQC_TEST_DOMAIN_REQUIRED);
    }
    if (
      identity.revocationCertificate ||
      EMAIL_DETAIL_PATHS.some((path) => identity.details.has(path))
    ) {
      throw new Error(
        "Signup requires an unrevoked identity without an email detail.",
      );
    }
    return identity;
  }

  const identity = await newIdentity(profile, output);
  await ensurePrivateDir(local.identityDir);
  await ensurePrivateDir(local.contactsDir);
  await writePrivateFileAtomic(
    local.identityPath,
    identity.toStorageFormat(password),
    { createNew: true },
  );
  console.log(`Identity saved as ${local.currentIdentity}.`);
  return identity;
}

async function checkMailStore(dir: string, email: string, password: string) {
  const store = await getMailStore(dir);
  if (store.accounts.some((a) => a.config.fromEmail?.toLowerCase() === email)) {
    throw new Error("This address is already configured locally.");
  }
  await unlockMailSecretsWithPin(dir, password);
}

async function signup(args: Args, ctx: CLIContext): Promise<void> {
  const { username, profile, local, server } = signupTarget(args, ctx);
  await checkIdentityPath(local, !!profile);
  const email = `${username}@${DOMAIN}`;
  console.log(`Checking ${email} on ${server}…`);
  const terms = await checkAddress(
    server,
    username,
    profile ? undefined : local.currentIdentity,
  );
  const emailPublication = reviewPublication(args, terms);
  const output = args["recovery-output"] as string | undefined;
  if (
    profile && !output && !(Deno.stdin.isTerminal() && Deno.stderr.isTerminal())
  ) {
    throw new Error(
      "Use --recovery-output <new-file> to back up recovery words outside an interactive terminal.",
    );
  }
  if (args["show-mail-password"] && !Deno.stderr.isTerminal()) {
    throw new Error("Only reveal a mail password on a terminal.");
  }
  if (profile && args.password === undefined) {
    console.log(
      "Use at least 12 characters. If mail credentials are saved here, use the password that unlocks them.",
    );
  }
  const password = (args.password as string | undefined) ??
    await readPassword("Identity password: ");
  if (profile) {
    const policy = validatePassword(password);
    if (!policy.ok) {
      throw new Error([policy.reason, ...policy.suggestions].join(" "));
    }
    if (
      !args.password && password !== await readPassword("Confirm password: ")
    ) {
      throw new Error("Passwords do not match.");
    }
  }

  // Check the shared mail store before committing keys or publishing anything.
  await checkMailStore(ctx.identityDir, email, password);
  const identity = await prepareIdentity(local, password, profile, output);
  const name = local.currentIdentity;
  try {
    await publishIdentity(identity, server);
    console.log(`Published ${identity.toFingerprint()} on ${server}.`);
    const mailbox = await requestEbpMailbox(identity, server, {
      username,
      domain: DOMAIN,
      emailPublication,
      publicationNoticeVersion: MAILBOX_PUBLICATION_NOTICE_VERSION,
      acceptedMailboxTermsVersion: terms?.version,
    });
    if (
      !mailbox.imap.secure || !mailbox.smtp.secure || mailbox.login !== email
    ) {
      throw new Error("Unexpected mailbox connection settings.");
    }
    await saveIdentity(local, password, identity);
    await withFileLock(`${ctx.identityDir}/mail-account.json`, async () => {
      // Reload under the lock in case another signup finished during the prompts.
      await checkMailStore(ctx.identityDir, email, password);
      await saveEbpMailAccount(ctx.identityDir, mailbox);
    });
    if (profile) {
      await updateState(ctx.identityDir, {
        currentIdentity: name,
        ...(!ctx.server && { server }),
      });
    }
    console.log(
      `✓ Created ${email} with ${emailPublication} publication. Mail credentials saved encrypted.`,
    );
    console.log(
      `IMAP ${terminalText(mailbox.imap.host)}:${mailbox.imap.port} TLS`,
    );
    console.log(
      `SMTP ${terminalText(mailbox.smtp.host)}:${mailbox.smtp.port} TLS`,
    );
    if (args["show-mail-password"]) {
      console.error(`Mail password: ${mailbox.mailPassword}`);
    }
  } catch (error) {
    console.error(
      `Identity ${name} is saved. Retry with --identity ${name} on the same server if the address is still available.`,
    );
    console.error(
      `If the mailbox was created, run 'ebp recover-mailbox ${username} --identity ${name}' with the same home and server.`,
    );
    throw error;
  }
}

export async function cmdSignup(args: Args, ctx: CLIContext): Promise<void> {
  try {
    await signup(args, ctx);
  } catch (error) {
    console.error(
      `Signup failed: ${
        terminalText(error instanceof Error ? error.message : error)
      }`,
    );
    Deno.exitCode = 1;
  } finally {
    clearMailSecrets(ctx.identityDir);
  }
}

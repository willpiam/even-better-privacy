import { normalizeServerUrl } from "../common/ServerPolicy.ts";
export { normalizeServerUrl, isLoopbackHost } from "../common/ServerPolicy.ts";
import { parseStrictJson } from "../core/StrictJson.ts";
import { withFileLock } from "./json-store.ts";
import { ExternalIdentity, Identity } from "../core/Identity.ts";
import { writePrivateFileAtomic } from "./atomic-file.ts";
import { DecryptionAuthError, StorageFormatError } from "../core/AES.ts";
import {
  buildIdentityStateFromExternal,
  canonicalize,
  computeStateHash,
  type IdentityState,
  stableStringify,
} from "../core/StateHash.ts";

export interface CLIContext {
  identityDir: string;
  identityPath: string;
  contactsDir: string;
  currentIdentity: string;
  server?: string;
  experimentalHqc?: boolean;
}

export interface CLIState {
  currentIdentity: string;
  server?: string;
  experimentalHqc?: boolean;
}

type AuthenticatedCLIState = {
  version: 2;
  state: CLIState;
  mac: string;
};

export type { IdentityState };

const STATE_AUTH_KEY_FILE = "state.key";

function isAuthenticatedState(value: unknown): value is AuthenticatedCLIState {
  return Boolean(
    value &&
      typeof value === "object" &&
      (value as { version?: unknown }).version === 2 &&
      typeof (value as { mac?: unknown }).mac === "string" &&
      typeof (value as { state?: unknown }).state === "object",
  );
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytesStrict(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error("invalid hex");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < hex.length; i += 2) {
    out[i / 2] = Number.parseInt(hex.slice(i, i + 2), 16);
  }
  return out;
}

async function readOrCreateStateAuthKey(
  identityDir: string,
): Promise<Uint8Array> {
  const path = `${identityDir}/${STATE_AUTH_KEY_FILE}`;
  try {
    return hexToBytesStrict((await Deno.readTextFile(path)).trim());
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  await ensurePrivateDir(identityDir);
  const key = new Uint8Array(32);
  crypto.getRandomValues(key);
  try { await Deno.writeTextFile(path, bytesToHex(key), { mode: 0o600, createNew: true }); }
  catch (error) {
    if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
    return hexToBytesStrict((await Deno.readTextFile(path)).trim());
  }
  return key;
}

async function stateMac(identityDir: string, state: CLIState): Promise<string> {
  const keyBytes = await readOrCreateStateAuthKey(identityDir);
  const keyData = new Uint8Array(keyBytes).buffer as ArrayBuffer;
  const key = await crypto.subtle.importKey(
    "raw",
    keyData,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const payload = stableStringify(state);
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payload),
  );
  return bytesToHex(new Uint8Array(sig));
}

export async function readState(
  identityDir: string,
): Promise<CLIState | undefined> {
  try {
    const json = await Deno.readTextFile(`${identityDir}/state.json`);
    const parsed = parseStrictJson(json);
    if (!isAuthenticatedState(parsed)) throw new StorageFormatError("Unauthenticated legacy state.json is unsupported; restore authenticated state or explicitly recreate preferences");
    const expected = await stateMac(identityDir, parsed.state);
    if (parsed.mac !== expected) {
      throw new StorageFormatError("state.json authentication failed");
    }
    return {...parsed.state, ...(parsed.state.server ? {server: normalizeServerUrl(parsed.state.server)} : {})};
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return undefined;
    throw e;
  }
}

export async function writeState(
  identityDir: string,
  state: CLIState,
): Promise<void> {
  await ensurePrivateDir(identityDir);
  state = {...state, ...(state.server ? {server: normalizeServerUrl(state.server)} : {})};
  const envelope: AuthenticatedCLIState = {
    version: 2,
    state,
    mac: await stateMac(identityDir, state),
  };
  await writePrivateFileAtomic(`${identityDir}/state.json`, JSON.stringify(envelope, null, 2));
}

export async function updateState(
  identityDir: string,
  updates: Partial<CLIState>,
): Promise<CLIState> {
  await ensurePrivateDir(identityDir);
  return withFileLock(`${identityDir}/state.json`, async () => {
  const existing = (await readState(identityDir)) ??
    { currentIdentity: "identity" };
  const next = { ...existing, ...updates };
  await writeState(identityDir, next);
  return next;
  });
}

export async function listIdentityNames(
  identityDir: string,
): Promise<string[]> {
  try {
    const entries = Deno.readDir(identityDir);
    const names: string[] = [];
    const seen = new Set<string>();
    for await (const entry of entries) {
      if (entry.isFile) {
        let name: string | null = null;
        if (entry.name.endsWith(".identity.json")) {
          name = entry.name.replace(".identity.json", "");
        }
        if (name && !seen.has(name)) {
          seen.add(name);
          names.push(name);
        }
      }
    }
    return names;
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return [];
    throw e;
  }
}

/** Get the identity file path, preferring new format if it exists */
export function getIdentityPath(
  identityDir: string,
  identityName: string,
): string {
  const newPath = `${identityDir}/${identityName}.identity.json`;
  return newPath;
}

export async function getContext(
  homeDir?: string,
  identityOverride?: string,
  serverOverride?: string,
): Promise<CLIContext> {
  const base = resolveBaseDir(homeDir);
  const identityDir = `${base}/.ebp`;
  const state = await readState(identityDir);
  const currentIdentity = identityOverride ?? state?.currentIdentity ??
    "identity";
  const requestedServer = serverOverride ?? state?.server;
  const server = requestedServer ? normalizeServerUrl(requestedServer) : undefined;
  const identityPath = await getIdentityPath(identityDir, currentIdentity);
  return {
    identityDir,
    identityPath,
    contactsDir: `${identityDir}/contacts`,
    currentIdentity,
    server,
    ...(state?.experimentalHqc === true ? { experimentalHqc: true } : {}),
  };
}

function resolveBaseDir(homeDir?: string): string {
  if (homeDir) return homeDir;

  const home = Deno.env.get("HOME");
  if (home && home.trim().length > 0) return home;

  const userProfile = Deno.env.get("USERPROFILE");
  if (userProfile && userProfile.trim().length > 0) return userProfile;

  const homeDrive = Deno.env.get("HOMEDRIVE");
  const homePath = Deno.env.get("HOMEPATH");
  if (homeDrive && homePath) return `${homeDrive}${homePath}`;

  return ".";
}

export async function ensureDir(
  path: string,
  options?: { mode?: number },
): Promise<void> {
  try {
    await Deno.mkdir(path, { recursive: true, mode: options?.mode });
  } catch (e) {
    if (!(e instanceof Deno.errors.AlreadyExists)) throw e;
  }
}

// Ensure a directory that must not be world-readable (identity/contacts/etc.
// dirs under ~/.ebp/). Creates the directory with mode 0o700 and tightens
// any pre-existing permissions. No-op for the mode on Windows. See F-STORAGE-04.
export async function ensurePrivateDir(path: string): Promise<void> {
  await ensureDir(path, { mode: 0o700 });
  if (Deno.build.os === "windows") return;
  try {
    await Deno.chmod(path, 0o700);
  } catch {
    // best-effort: some platforms (e.g. Windows, mounted volumes) may not
    // support chmod.
  }
}
// F-CLI-01: read a password from stdin without echoing it to the terminal.
//
// When stdin is a TTY, switch to raw mode (cbreak) so keystrokes are read
// individually without being echoed by the terminal driver. When stdin is
// not a TTY (e.g. a pipe under `deno test`), we fall back to an ordinary
// line-read so scripts and test harnesses still work.
export async function readPassword(prompt: string): Promise<string> {
  await Deno.stdout.write(new TextEncoder().encode(prompt));

  let rawSet = false;
  try {
    // setRaw is only valid on TTY stdin; throws otherwise.
    Deno.stdin.setRaw(true, { cbreak: true });
    rawSet = true;
  } catch {
    // not a TTY — fall through to buffered read path.
  }

  try {
    if (!rawSet) {
      // A pipe can deliver the password and its confirmation in one write.
      // Consume only this line so the next prompt sees its own answer.
      const byte = new Uint8Array(1);
      const line: number[] = [];
      while (true) {
        const n = await Deno.stdin.read(byte);
        if (n === null && !line.length) throw new Error("Failed to read password");
        if (n === null || byte[0] === 0x0a) break;
        if (line.length >= 1024) throw new Error("Password is too long");
        line.push(byte[0]);
      }
      return new TextDecoder().decode(new Uint8Array(line)).trim();
    }

    const decoder = new TextDecoder();
    const chunk = new Uint8Array(1);
    const chars: number[] = [];
    while (true) {
      const n = await Deno.stdin.read(chunk);
      if (n === null) break;
      const b = chunk[0];
      // CR, LF, EOT (Ctrl-D) — treat as end of input.
      if (b === 0x0d || b === 0x0a || b === 0x04) {
        break;
      }
      // Ctrl-C — propagate as a failed read rather than return partial.
      if (b === 0x03) {
        throw new Error("password read aborted");
      }
      // Backspace / DEL — pop one char.
      if (b === 0x7f || b === 0x08) {
        if (chars.length > 0) chars.pop();
        continue;
      }
      chars.push(b);
    }
    // Write a newline after the (silent) input so the next prompt is on
    // its own line.
    await Deno.stdout.write(new TextEncoder().encode("\n"));
    return decoder.decode(new Uint8Array(chars)).trim();
  } finally {
    if (rawSet) {
      try {
        Deno.stdin.setRaw(false);
      } catch { /* best-effort */ }
    }
  }
}

export async function readStdin(): Promise<string> {
  const chunks: Uint8Array[] = [];
  const reader = Deno.stdin.readable.getReader();

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }

  const totalLength = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const result = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }

  return new TextDecoder().decode(result).trim();
}

export { canonicalize, computeStateHash, stableStringify };

export function buildStateFromExternal(
  ext: ExternalIdentity,
  details: Record<string, [string, string]>,
): IdentityState {
  return buildIdentityStateFromExternal(ext, details);
}

export type ParsedArgs = Record<string, unknown> & { [key: string]: unknown };

export function ensureServer(ctx: CLIContext, args: ParsedArgs): string {
  const override = args["server"] as string | undefined;
  const server = override ?? ctx.server;
  if (!server) {
    console.error(
      "No server configured. Set one with: ebp server <url> (or pass --server <url>)",
    );
    Deno.exit(1);
  }
  try {
    return normalizeServerUrl(server);
  } catch (e) {
    console.error(
      `Invalid server URL: ${e instanceof Error ? e.message : String(e)}`,
    );
    Deno.exit(1);
  }
}

export function apiUrl(server: string, path: string): string {
  const base = normalizeServerUrl(server);
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${base}${suffix}`;
}

export function randomHex(byteLength = 16): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function baseName(path: string): string {
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/");
  return parts[parts.length - 1] || "encrypted.bin";
}

const MAX_SAFE_FILE_NAME_BYTES = 200;

export function safeFileName(fileName: string): string {
  const cleaned = baseName(fileName).replace(/[\u0000-\u001F\u007F]/g, "")
    .replace(
      /\.\./g,
      "_",
    );
  return truncateUtf8FileName(cleaned, MAX_SAFE_FILE_NAME_BYTES);
}

function truncateUtf8FileName(fileName: string, maxBytes: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(fileName).length <= maxBytes) return fileName;

  const dot = fileName.lastIndexOf(".");
  const extension = dot > 0 && dot < fileName.length - 1
    ? fileName.slice(dot)
    : "";
  const extensionBytes = encoder.encode(extension).length;
  const stemBudget = Math.max(1, maxBytes - extensionBytes);
  const stem = extension ? fileName.slice(0, dot) : fileName;

  let out = "";
  let used = 0;
  for (const ch of stem) {
    const len = encoder.encode(ch).length;
    if (used + len > stemBudget) break;
    out += ch;
    used += len;
  }
  return `${out}${extension}`;
}

export function identityLoadErrorMessage(error: unknown): string {
  if (error instanceof DecryptionAuthError) {
    return "Failed to decrypt identity: wrong password or tampered data.";
  }
  if (error instanceof StorageFormatError) {
    return `Failed to load identity: ${error.message}`;
  }
  return "Failed to load identity: unexpected identity file error.";
}

let warnedAboutTestIdentity = false;

export function isTestIdentityPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  return normalized.split("/").includes("test_identities") &&
    normalized.endsWith(".identity.json");
}

export function shouldBlockTestIdentityPath(path: string): boolean {
  if (!isTestIdentityPath(path)) return false;
  return Deno.env.get("EBP_PROD") === "1" ||
    (Deno.env.get("NODE_ENV") ?? "").toLowerCase() === "production";
}

export function testIdentityWarning(path: string): string | null {
  if (!isTestIdentityPath(path)) return null;
  return `[ebp] warning: ${path} is a documented-password test fixture; do not use it outside local tests.`;
}

export async function loadIdentity(
  ctx: CLIContext,
  password?: string,
): Promise<{ identity: Identity; password: string }> {
  let storageData: string;
  try {
    storageData = await Deno.readTextFile(ctx.identityPath);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) {
      console.error("No identity found. Run 'generate' first.");
      Deno.exit(1);
    }
    throw e;
  }

  if (shouldBlockTestIdentityPath(ctx.identityPath)) {
    console.error(
      "Refusing to load documented-password test identity in production mode.",
    );
    Deno.exit(1);
  }
  const fixtureWarning = testIdentityWarning(ctx.identityPath);
  if (fixtureWarning && !warnedAboutTestIdentity) {
    console.error(fixtureWarning);
    warnedAboutTestIdentity = true;
  }

  const pwd = password ?? await readPassword("Enter password: ");

  let identity: Identity;
  try {
    identity = Identity.fromStorageFormat(storageData, pwd);
  } catch (e) {
    console.error(identityLoadErrorMessage(e));
    Deno.exit(1);
  }

  return { identity, password: pwd };
}

export async function saveIdentity(
  ctx: CLIContext,
  password: string,
  identity: Identity,
  options: { createNew?: boolean } = {},
): Promise<void> {
  const baseName = ctx.currentIdentity;
  const dir = ctx.identityDir;
  const newPath = `${dir}/${baseName}.identity.json`;

  await ensurePrivateDir(dir);
  const storageData = identity.toStorageFormat(password);
  await writePrivateFileAtomic(newPath, storageData, options);

  ctx.identityPath = newPath;
}

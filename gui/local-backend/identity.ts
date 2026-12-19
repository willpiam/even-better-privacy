import { Identity, type IdentityPublicData } from "../../core/Identity.ts";
import { writePrivateFileAtomic } from "../../cli/atomic-file.ts";
import { DecryptionAuthError, StorageFormatError } from "../../core/AES.ts";
import {
  type CLIContext,
  ensurePrivateDir,
  shouldBlockTestIdentityPath,
  testIdentityWarning,
} from "../../cli/utils.ts";
import { HttpError, STATUS } from "./http.ts";

/** Read the private identity file, enforcing the test-fixture guard. */
export async function readIdentityStorage(ctx: CLIContext): Promise<string> {
  let storageData: string;
  try {
    storageData = await Deno.readTextFile(ctx.identityPath);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) {
      throw new HttpError(STATUS.NotFound, "identity not found");
    }
    throw e;
  }

  if (shouldBlockTestIdentityPath(ctx.identityPath)) {
    throw new HttpError(
      STATUS.Forbidden,
      "refusing to load documented-password test identity in production mode",
    );
  }
  const fixtureWarning = testIdentityWarning(ctx.identityPath);
  if (fixtureWarning) console.warn(fixtureWarning);
  return storageData;
}

export function toIdentityDecryptHttpError(e: unknown): unknown {
  if (e instanceof DecryptionAuthError) {
    return new HttpError(
      STATUS.Unauthorized,
      "failed to decrypt identity (wrong password or tampered data)",
    );
  }
  if (e instanceof StorageFormatError) {
    return new HttpError(
      STATUS.BadRequest,
      `invalid identity file: ${e.message}`,
    );
  }
  return e;
}

export async function loadIdentity(
  ctx: CLIContext,
  password: string,
): Promise<Identity> {
  const storageData = await readIdentityStorage(ctx);

  let identity: Identity;
  try {
    identity = Identity.fromStorageFormat(storageData, password);
  } catch (e) {
    throw toIdentityDecryptHttpError(e);
  }

  return identity;
}

/** Load only the public portion of an identity (no password required) */
export async function loadIdentityPublic(
  ctx: CLIContext,
): Promise<IdentityPublicData | null> {
  let storageData: string;
  try {
    storageData = await Deno.readTextFile(ctx.identityPath);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) {
      return null;
    }
    throw e;
  }

  return Identity.readPublicData(storageData);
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
  await saveIdentityStorage(newPath, storageData, options);
  console.log(`Saved identity to ${newPath}`);

  ctx.identityPath = newPath;
}

/** Commit a complete identity file, translating only an exclusive-name conflict. */
export async function saveIdentityStorage(
  path: string,
  storageData: string,
  options: { createNew?: boolean } = {},
): Promise<void> {
  try {
    await writePrivateFileAtomic(path, storageData, options);
  } catch (error) {
    if (options.createNew && error instanceof Deno.errors.AlreadyExists) {
      throw new HttpError(
        STATUS.Conflict,
        "identity already exists; pass force to overwrite",
      );
    }
    throw error;
  }
}

/** Re-save with an already-derived storage key (unlock session path). */
export async function saveIdentityWithKey(
  ctx: CLIContext,
  key: Uint8Array,
  salt: Uint8Array,
  identity: Identity,
): Promise<void> {
  const dir = ctx.identityDir;
  const newPath = `${dir}/${ctx.currentIdentity}.identity.json`;

  await ensurePrivateDir(dir);
  const storageData = identity.toStorageFormatWithKey(key, salt);
  await writePrivateFileAtomic(newPath, storageData);

  ctx.identityPath = newPath;
}

export function resolveServer(ctx: CLIContext, override?: string): string {
  const server = override ?? ctx.server;
  if (!server) throw new HttpError(STATUS.BadRequest, "server not configured");
  return server.replace(/\/+$/, "");
}

export function toSafeString(value: unknown, max = 512): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

export function clampPort(value: unknown, fallback: number): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return fallback;
  return n;
}

export function asBool(value: unknown, fallback = false): boolean {
  return typeof value === "boolean" ? value : fallback;
}

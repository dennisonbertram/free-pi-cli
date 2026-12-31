import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { link, lstat, mkdir, open, stat, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { atomicRename } from "./atomic-rename";

export interface StoredCredentials {
  token: string;
  /** Normalized origin of the server that minted the token. Absent in legacy files. */
  issuer?: string;
}

/** The HTTP(S) origin of a base URL, or undefined if invalid. */
export function normalizeOrigin(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

const errorCode = (err: unknown): string | undefined =>
  typeof err === "object" && err !== null && "code" in err ? String(err.code) : undefined;

/**
 * Whether an open handle's stats and a path's stats name the same file. On some Windows versions Node 23 reports `dev: 0` from
 * lstat()/stat() while FileHandle.stat() reports the volume serial number (issue #36). On win32 only, a path-side `dev` of 0 is
 * treated as unknown and the file is matched by `ino` (the NTFS file index) alone. A handle-side 0, any other `dev` mismatch, or
 * any `ino` mismatch is still a different file.
 */
export function sameFile(handle: Pick<Stats, "dev" | "ino">, path: Pick<Stats, "dev" | "ino">, platform: string = process.platform): boolean {
  return handle.ino === path.ino && (handle.dev === path.dev || (path.dev === 0 && platform === "win32"));
}

async function regularFileAt(path: string): Promise<Stats | null> {
  try {
    const entry = await lstat(path);
    if (!entry.isFile()) throw new Error(`refusing non-file credentials path: ${path}`);
    return entry;
  } catch (err) {
    if (errorCode(err) === "ENOENT") return null;
    throw err;
  }
}

/** Missing files return null. Unreadable or invalid files are reported without revealing their contents. */
export async function loadCredentials(credentialsPath: string): Promise<StoredCredentials | null> {
  const entry = await regularFileAt(credentialsPath);
  if (!entry) return null;

  let raw: string;
  try {
    const handle = await open(credentialsPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const opened = await handle.stat();
      if (!opened.isFile()) throw new Error(`refusing non-file credentials path: ${credentialsPath}`);
      // Windows lacks O_NOFOLLOW. Confirm the descriptor is the same regular file
      // we observed before open and that the path is still a regular file before reading.
      if (!constants.O_NOFOLLOW) {
        const current = await regularFileAt(credentialsPath);
        if (!current || !sameFile(opened, entry) || !sameFile(opened, current)) {
          throw new Error(`credentials path changed while opening: ${credentialsPath}`);
        }
      }
      raw = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (errorCode(err) === "ENOENT") return null;
    throw err;
  }

  let parsed: Partial<StoredCredentials> | null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("credentials file contains invalid JSON");
  }
  if (typeof parsed?.token !== "string" || parsed.token.length === 0) {
    throw new Error("credentials file contains an invalid token");
  }
  const issuer = typeof parsed.issuer === "string" ? normalizeOrigin(parsed.issuer) : undefined;
  return issuer === undefined ? { token: parsed.token } : { token: parsed.token, issuer };
}

export async function loadJwt(credentialsPath: string): Promise<string | null> {
  return (await loadCredentials(credentialsPath))?.token ?? null;
}

/** A lock older than this belongs to a terminal that crashed mid-write; holders keep it for milliseconds. */
const LOCK_STALE_MS = 10_000;

/**
 * Runs `fn` while holding `<credentials>.lock`, an O_EXCL lock file shared by every terminal that replaces or
 * removes the credentials, so their read-compare-write steps never interleave.
 */
async function withCredentialsLock<T>(credentialsPath: string, fn: () => Promise<T>): Promise<T> {
  const lockPath = `${credentialsPath}.lock`;
  const deadline = Date.now() + 3 * LOCK_STALE_MS;
  for (;;) {
    try {
      await (await open(lockPath, "wx", 0o600)).close();
      break;
    } catch (err) {
      if (errorCode(err) !== "EEXIST") throw err;
    }
    const age = await stat(lockPath).then((s) => Date.now() - s.mtimeMs, () => 0);
    if (age > LOCK_STALE_MS) {
      // ponytail: two terminals taking over the same stale lock can both unlink; needs a crashed holder plus a tie.
      if (await unlink(lockPath).then(() => true, () => false)) continue;
    }
    if (Date.now() > deadline) throw new Error(`credentials are locked by another Freepi (${lockPath}); try again`);
    await new Promise((r) => setTimeout(r, 25));
  }
  try {
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => {});
  }
}

export class CredentialsChangedError extends Error {
  constructor() {
    super("Credentials changed because another terminal signed in. Run Freepi again to use that sign-in.");
  }
}

/**
 * Publishes a complete private file. First-run startup can require that the destination is still absent (`onlyIfMissing`);
 * a re-sign-in after an expiry can require that it still holds the expired token (`replaceToken`).
 */
export async function saveJwt(
  credentialsPath: string,
  token: string,
  opts: { issuer?: string; onlyIfMissing?: boolean; replaceToken?: string } = {},
): Promise<void> {
  const issuer = opts.issuer === undefined ? undefined : normalizeOrigin(opts.issuer);
  const record: StoredCredentials = issuer === undefined ? { token } : { token, issuer };
  const directory = dirname(credentialsPath);
  await mkdir(directory, { recursive: true });
  const temporaryPath = join(directory, `.${basename(credentialsPath)}.save-${randomUUID()}`);
  const handle = await open(temporaryPath, "wx", 0o600);
  try {
    try {
      await handle.chmod(0o600);
      await handle.writeFile(JSON.stringify(record));
    } finally {
      await handle.close();
    }

    await regularFileAt(credentialsPath);
    if (opts.onlyIfMissing) {
      // An atomic link fails if another writer published a file after our read.
      try {
        await link(temporaryPath, credentialsPath);
      } catch (err) {
        if (errorCode(err) === "EEXIST") throw new CredentialsChangedError();
        throw err;
      }
    } else {
      // The lock makes compare-then-rename atomic against other terminals' replaces and logouts.
      await withCredentialsLock(credentialsPath, async () => {
        if (opts.replaceToken !== undefined && (await loadCredentials(credentialsPath))?.token !== opts.replaceToken) {
          throw new CredentialsChangedError();
        }
        await atomicRename(temporaryPath, credentialsPath);
      });
    }
  } finally {
    try {
      await unlink(temporaryPath);
    } catch (err) {
      if (errorCode(err) !== "ENOENT") throw err;
    }
  }
}

export type ClearJwtOutcome = "cleared" | "replaced";

export interface ClearJwtOptions {
  /** Test seam for deterministic replacement races; production leaves it unset. */
  afterQuarantine?: (quarantinePath: string) => Promise<void>;
  /** Test seam for deterministic quarantine names. */
  id?: () => string;
}

/** Removes only the saved sign-in the caller expects. An expected absence never removes a file. */
export async function clearJwt(
  credentialsPath: string,
  expected: StoredCredentials | null,
  opts: ClearJwtOptions = {},
): Promise<ClearJwtOutcome> {
  if (expected === null) return (await loadCredentials(credentialsPath)) ? "replaced" : "cleared";
  if (!(await regularFileAt(credentialsPath))) return "cleared";
  return withCredentialsLock(credentialsPath, () => clearLocked(credentialsPath, expected, opts));
}

async function clearLocked(
  credentialsPath: string,
  expected: StoredCredentials,
  opts: ClearJwtOptions,
): Promise<ClearJwtOutcome> {
  if (!(await regularFileAt(credentialsPath))) return "cleared";

  // Move the entry before comparing it. Later sign-ins publish at the original path.
  const quarantinePath = join(
    dirname(credentialsPath),
    `.${basename(credentialsPath)}.logout-${process.pid}-${(opts.id ?? randomUUID)()}`,
  );
  try {
    await atomicRename(credentialsPath, quarantinePath);
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      return (await loadCredentials(credentialsPath)) ? "replaced" : "cleared";
    }
    throw err;
  }

  await opts.afterQuarantine?.(quarantinePath);
  if (!(await regularFileAt(quarantinePath))) {
    throw new Error(`credentials moved during logout could not be found at ${quarantinePath}`);
  }

  let current: StoredCredentials | null = null;
  let readError: unknown;
  try {
    current = await loadCredentials(quarantinePath);
  } catch (err) {
    readError = err;
  }
  if (current?.token === expected.token && current.issuer === expected.issuer) {
    await unlink(quarantinePath);
    return (await loadCredentials(credentialsPath)) ? "replaced" : "cleared";
  }

  // Restore a changed or unreadable file without overwriting a later sign-in.
  try {
    await link(quarantinePath, credentialsPath);
  } catch (err) {
    if (errorCode(err) === "EEXIST") {
      throw new Error(
        `credentials changed again during logout; newer credentials remain at ${credentialsPath} and the prior record was preserved at ${quarantinePath}`,
      );
    }
    throw new Error(
      `could not safely restore credentials; the record was preserved at ${quarantinePath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  await unlink(quarantinePath);
  if (readError !== undefined) throw readError;
  return "replaced";
}

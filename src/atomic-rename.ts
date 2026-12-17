// NTFS-safe atomic rename helpers. On Windows, antivirus scanners (Windows Defender),
// the search indexer, or a concurrent reader can briefly hold a handle on the target
// file, causing rename()/renameSync() to fail with EPERM, EBUSY, or EACCES.
// Retrying a few times with short exponential backoff absorbs those transient locks
// without delaying POSIX platforms or masking permanent errors.
import { renameSync } from "node:fs";
import { rename } from "node:fs/promises";

const RETRYABLE_WIN32_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_INITIAL_DELAY_MS = 15;
const DEFAULT_MAX_DELAY_MS = 120;

export interface AtomicRenameOptions {
  /** Total attempts before rethrowing (default 5). */
  maxAttempts?: number;
  /** Delay before the first retry in ms (default 15). */
  initialDelayMs?: number;
  /** Cap on per-retry delay in ms (default 120). */
  maxDelayMs?: number;
  /** Override platform for testing (default process.platform). */
  platform?: NodeJS.Platform;
  /** Override async rename implementation for testing. */
  renameImpl?: (from: string, to: string) => Promise<void>;
  /** Override sync rename implementation for testing. */
  renameSyncImpl?: (from: string, to: string) => void;
  /** Override async delay for testing. */
  sleep?: (ms: number) => Promise<void>;
  /** Override sync delay for testing. */
  sleepSync?: (ms: number) => void;
}

function errorCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err
    ? String((err as { code: unknown }).code)
    : undefined;
}

function isRetryableWin32Error(err: unknown): boolean {
  const code = errorCode(err);
  return code !== undefined && RETRYABLE_WIN32_CODES.has(code);
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function defaultSleepSync(ms: number): void {
  if (ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // Fallback if SharedArrayBuffer is unavailable.
    }
  }
}

function retryDelay(attemptIndex: number, initialDelayMs: number, maxDelayMs: number): number {
  return Math.min(initialDelayMs * 2 ** attemptIndex, maxDelayMs);
}

export async function atomicRename(from: string, to: string, opts: AtomicRenameOptions = {}): Promise<void> {
  const platform = opts.platform ?? process.platform;
  const renameFn = opts.renameImpl ?? rename;
  if (platform !== "win32") {
    await renameFn(from, to);
    return;
  }
  const maxAttempts = Math.max(1, opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const initialDelayMs = opts.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  const maxDelayMs = opts.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const sleep = opts.sleep ?? defaultSleep;

  for (let attempt = 0; ; attempt++) {
    try {
      await renameFn(from, to);
      return;
    } catch (err) {
      if (attempt + 1 >= maxAttempts || !isRetryableWin32Error(err)) throw err;
      await sleep(retryDelay(attempt, initialDelayMs, maxDelayMs));
    }
  }
}

export function atomicRenameSync(from: string, to: string, opts: AtomicRenameOptions = {}): void {
  const platform = opts.platform ?? process.platform;
  const renameFn = opts.renameSyncImpl ?? renameSync;
  if (platform !== "win32") {
    renameFn(from, to);
    return;
  }
  const maxAttempts = Math.max(1, opts.maxAttempts ?? DEFAULT_MAX_ATTEMPTS);
  const initialDelayMs = opts.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
  const maxDelayMs = opts.maxDelayMs ?? DEFAULT_MAX_DELAY_MS;
  const sleepSync = opts.sleepSync ?? defaultSleepSync;

  for (let attempt = 0; ; attempt++) {
    try {
      renameFn(from, to);
      return;
    } catch (err) {
      if (attempt + 1 >= maxAttempts || !isRetryableWin32Error(err)) throw err;
      sleepSync(retryDelay(attempt, initialDelayMs, maxDelayMs));
    }
  }
}

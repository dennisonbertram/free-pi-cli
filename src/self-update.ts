// In-place self-update. No re-exec (Node has no execve) — a
// successful update lands on disk and applies next launch, exactly like
// Claude Code / gemini-cli.
// Every gate and every failure mode falls back to phase-1 behavior
// (`fallback`) rather than throwing — this function must never crash or
// block CLI startup, and must never run a real npm command outside of the
// injected `spawn` (R7: fully unit-testable with zero real npm calls).
import { homedir } from "node:os";
import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, posix, win32 } from "node:path";
import { compareVersions } from "@freepi/shared";
import { EXACT_SEMVER, npmChildEnv, resolveNpmCliPath } from "./npm-cli";
import { getFreePiAgentDir } from "./paths";
import { CLI_VERSION } from "./version";

export type SelfUpdateOutcome = "updated-continue" | "updated-exit" | "notice" | "blocked" | "backed-off";

export interface SpawnResult {
  status: number | null;
  stdout: string;
  error?: Error;
}

export interface SelfUpdateSpawnOptions {
  timeout: number;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface SelfUpdateDeps {
  env: Record<string, string | undefined>;
  autoUpdateEnabled: () => boolean;
  spawn: (cmd: string, args: string[], opts: SelfUpdateSpawnOptions) => SpawnResult;
  cliRealpath: string;
  log: (message: string) => void;
  /**
   * Defaults to process.execPath. npm is spawned as `<execPath> <npm-cli.js>
   * <args>` — never as a bare `npm` resolved through PATH, where a project's
   * node_modules/.bin/npm shim would run instead (Astra finding).
   */
  execPath?: string;
  /** Injected in tests; defaults to process.platform. */
  platform?: NodeJS.Platform;
  /** Injected in tests; defaults to fs.existsSync (inside npm-cli.ts). */
  exists?: (path: string) => boolean;
  /** Injected in tests; defaults to fs.realpathSync.native. */
  realpath?: (path: string) => string;
  /**
   * The running CLI's version — the advertised target must be strictly newer
   * or nothing is installed. Injected in tests; defaults to CLI_VERSION.
   */
  cliVersion?: string;
  /**
   * The CLI's state dir (the failed-update record lives here). Defaults to
   * the agent dir; injected in tests so nothing touches the real home.
   */
  stateDir?: string;
}

const NPM_ROOT_TIMEOUT_MS = 10_000;
const NPM_INSTALL_TIMEOUT_MS = 60_000;
/** A version whose update failed is not retried for this long (issue #1211). */
export const SELF_UPDATE_BACKOFF_MS = 24 * 60 * 60 * 1000;

/** The per-version "last update attempt failed" record inside the agent dir. */
export function selfUpdateFailurePath(stateDir: string): string {
  return join(stateDir, "self-update-failed.json");
}

/** Best-effort — a state dir that cannot be written must never break startup. */
export function recordSelfUpdateFailure(stateDir: string, version: string, at: number = Date.now()): void {
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(selfUpdateFailurePath(stateDir), JSON.stringify({ version, at }));
  } catch {}
}

/** True when `version` already failed an update within the backoff window. A missing/corrupt record means "not backed off". */
function selfUpdateBackedOff(stateDir: string, version: string, now: number): boolean {
  try {
    const rec = JSON.parse(readFileSync(selfUpdateFailurePath(stateDir), "utf8")) as { version?: unknown; at?: unknown };
    return rec.version === version && typeof rec.at === "number" && rec.at <= now && now - rec.at < SELF_UPDATE_BACKOFF_MS;
  } catch {
    return false;
  }
}

function clearSelfUpdateFailure(stateDir: string): void {
  try {
    rmSync(selfUpdateFailurePath(stateDir), { force: true });
  } catch {}
}

function canonicalizePath(
  p: string,
  platform: NodeJS.Platform,
  realpathFn: (path: string) => string = (path) => realpathSync.native(path),
): string {
  const pathImpl = platform === "win32" ? win32 : posix;
  let resolved: string;
  try {
    resolved = realpathFn(p);
  } catch {
    resolved = pathImpl.resolve(p);
  }
  const parsedRoot = pathImpl.parse(resolved).root;
  if (resolved.length > parsedRoot.length) {
    resolved = resolved.replace(platform === "win32" ? /[\\/]+$/ : /\/+$/, "");
  }
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Checks whether `cliRealpath` is equal to or inside `globalRoot` using
 * canonicalized paths (realpathSync.native with resolve fallback) and
 * case-insensitive comparison on win32.
 */
export function isInsideGlobalRoot(
  cliRealpath: string,
  globalRoot: string,
  platform: NodeJS.Platform,
  realpathFn?: (path: string) => string,
): boolean {
  if (!cliRealpath || !globalRoot) return false;
  const normCli = canonicalizePath(cliRealpath, platform, realpathFn);
  const normRoot = canonicalizePath(globalRoot, platform, realpathFn);
  const { sep } = platform === "win32" ? win32 : posix;
  const prefix = normRoot.endsWith(sep) ? normRoot : normRoot + sep;
  return normCli === normRoot || normCli.startsWith(prefix);
}

/** True when `cliRealpath` points inside npm's `_npx` cache directory (POSIX or Windows). */
export function isNpxCachePath(cliRealpath: string): boolean {
  return /(?:^|[\\/])_npx(?:[\\/]|$)/i.test(cliRealpath);
}

/** True when this CLI was launched via npx / npm exec or from a cached `_npx` install. */
export function isNpxRun(env: Record<string, string | undefined>, cliRealpath: string): boolean {
  return Boolean(
    env.npm_config_user_agent ||
    env.npm_lifecycle_event === "npx" ||
    env.npm_command === "exec" ||
    isNpxCachePath(cliRealpath),
  );
}

export async function maybeSelfUpdate(
  action: "notice" | "block",
  latest: string | undefined,
  deps: SelfUpdateDeps,
): Promise<SelfUpdateOutcome> {
  const fallback = (): SelfUpdateOutcome => (action === "notice" ? "notice" : "blocked");

  try {
    // Gate (a): enabled — config default-true, env is a one-off override.
    if ("FREEPI_NO_AUTO_UPDATE" in deps.env || !deps.autoUpdateEnabled()) return fallback();

    // Gate (b): npx / stale `_npx` cached installs cannot be updated via `npm install -g`.
    // On `block` (426 / upgrade-required), return "blocked" immediately — bypassing global
    // 24h backoff and `npm root -g` — so run.ts cleanly relaunches via `relaunchViaNpx`.
    if (isNpxRun(deps.env, deps.cliRealpath)) return fallback();

    // Only the exact version the server reported may be installed — never the
    // moving "latest" tag and never a guessed version (issue #1211, same rule
    // the required-update relaunch enforces).
    if (!latest || !EXACT_SEMVER.test(latest)) return fallback();
    const target = latest;

    // Never install a version that is not strictly newer than the running
    // CLI: the server advertises `latest` independently of its minimum, so it
    // can trail the running build — an exact-version `npm install -g` would
    // silently downgrade the global copy (issue #1211 review). A required
    // update with nothing newer keeps the blocked -> relaunch/manual
    // fallback; "notice" just keeps the banner.
    if (compareVersions(target, deps.cliVersion ?? CLI_VERSION) !== 1) return fallback();

    // A version that already failed an update is not retried for 24 h — an
    // EACCES/offline install would otherwise cost a blocking npm call on
    // every launch. The record lives in the CLI's existing state dir. A
    // blocked launch reports "backed-off", not "blocked", so run.ts prints
    // the manual-update message instead of spawning npx again (issue #1211).
    const stateDir = deps.stateDir ?? getFreePiAgentDir();
    if (selfUpdateBackedOff(stateDir, target, Date.now())) return action === "block" ? "backed-off" : fallback();

    // The npm that belongs to the running Node, spawned through it as
    // `execPath <npm-cli.js>` — no shell on any platform (a real exe, not
    // npm.cmd) and no PATH resolution (a repo-local npm shim cannot win).
    const execPath = deps.execPath ?? process.execPath;
    const platform = deps.platform ?? process.platform;
    const npmCli = resolveNpmCliPath("npm-cli.js", {
      execPath,
      platform,
      exists: deps.exists,
    });
    if (!npmCli) return fallback();
    // npm must neither run in the project nor inherit its npm/Node configuration.
    const cwd = homedir();
    const env = npmChildEnv(deps.env, execPath, process.cwd(), cwd, platform);

    // One short line while it runs — the probe + install can take seconds.
    deps.log(`Updating Freepi to ${target}…`);

    // Gate (c): updatable global npm install, path-boundary-checked (not a
    // raw string prefix — a sibling dir like "node_modules-evil" must not match).
    const root = deps.spawn(execPath, [npmCli, "root", "-g"], { timeout: NPM_ROOT_TIMEOUT_MS, cwd, env });
    if (root.error || root.status !== 0) {
      recordSelfUpdateFailure(stateDir, target);
      return fallback();
    }
    const globalRoot = root.stdout.trim();
    const isGlobalInstall = isInsideGlobalRoot(deps.cliRealpath, globalRoot, platform, deps.realpath);
    if (!isGlobalInstall) return fallback();

    const install = deps.spawn(execPath, [npmCli, "install", "-g", `free-pi-cli@${target}`], {
      timeout: NPM_INSTALL_TIMEOUT_MS,
      cwd,
      env,
    });
    if (install.error || install.status !== 0) {
      recordSelfUpdateFailure(stateDir, target);
      return fallback();
    }
    clearSelfUpdateFailure(stateDir);

    if (action === "notice") {
      deps.log(`updated to ${target}; applies next launch`);
      return "updated-continue";
    }
    // "block": run.ts runs the user's command through the hardened relaunch.
    deps.log(`updated to ${target}`);
    return "updated-exit";
  } catch {
    return fallback();
  }
}

export type BackgroundUpdateStatus = "updated" | "skipped" | "failed";

export interface BackgroundSelfUpdateDeps {
  env: Record<string, string | undefined>;
  autoUpdateEnabled: () => boolean;
  cliRealpath: string;
  execPath?: string;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  /** Injected in tests; defaults to fs.realpathSync.native. */
  realpath?: (path: string) => string;
  /** Injected in tests; defaults to fs.readFileSync (for checking the version already on disk). */
  readFile?: (path: string) => string;
  cliVersion?: string;
  stateDir?: string;
  /** Injected in tests; defaults to NPM_ROOT_TIMEOUT_MS / NPM_INSTALL_TIMEOUT_MS. */
  rootTimeoutMs?: number;
  installTimeoutMs?: number;
  /** Injected in tests; defaults to child_process.spawn. */
  spawnAsync?: (
    cmd: string,
    args: string[],
    opts: { cwd: string; env: NodeJS.ProcessEnv; stdio: ["ignore", "pipe", "ignore"]; shell: false; windowsHide: true },
  ) => Pick<ChildProcess, "stdout" | "on" | "kill"> & { pid?: number };
  /** Injected in tests for win32 timeout taskkill; defaults to child_process.spawn. */
  spawnTaskkill?: (
    cmd: string,
    args: string[],
    opts: { stdio: "ignore"; windowsHide: true },
  ) => { on?: (event: string, cb: () => void) => unknown; unref?: () => void };
}

/**
 * Process-local serialization queue for global `npm install -g free-pi-cli@…` writes.
 * Prevents a background update, a post-sign-in candidate update, and a manual `/update`
 * from racing and overwriting a newer version on disk with an older one.
 */
let globalInstallChain: Promise<void> = Promise.resolve();

export function withGlobalInstallLock<T>(fn: () => Promise<T>): Promise<T> {
  const prev = globalInstallChain;
  let release!: () => void;
  globalInstallChain = new Promise<void>((resolve) => {
    release = resolve;
  });
  return prev.then(fn).finally(() => release());
}

/** Reads the version currently installed under `<globalRoot>/free-pi-cli/package.json`, if readable. */
export function readInstalledGlobalVersion(
  globalRoot: string,
  platform: NodeJS.Platform = process.platform,
  readFile: (path: string) => string = (p) => readFileSync(p, "utf8"),
): string | undefined {
  try {
    const pathImpl = platform === "win32" ? win32 : posix;
    const pkgPath = pathImpl.join(globalRoot, "free-pi-cli", "package.json");
    const parsed = JSON.parse(readFile(pkgPath)) as { version?: unknown };
    return typeof parsed.version === "string" && EXACT_SEMVER.test(parsed.version) ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

function killTimedOutChild(
  child: Pick<ChildProcess, "kill"> & { pid?: number },
  platform: NodeJS.Platform,
  spawnTaskkill?: BackgroundSelfUpdateDeps["spawnTaskkill"],
): void {
  if (platform === "win32" && typeof child.pid === "number" && child.pid > 0) {
    try {
      const runKill = spawnTaskkill ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts));
      const killer = runKill("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer?.on?.("error", () => {
        try {
          child.kill?.();
        } catch {}
      });
      killer?.unref?.();
      return;
    } catch {
      // Fall back to child.kill() if taskkill could not be spawned.
    }
  }
  try {
    child.kill?.();
  } catch {}
}

function runAsyncCommand(
  spawnAsync: NonNullable<BackgroundSelfUpdateDeps["spawnAsync"]>,
  cmd: string,
  args: string[],
  opts: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    timeout: number;
    platform: NodeJS.Platform;
    spawnTaskkill?: BackgroundSelfUpdateDeps["spawnTaskkill"];
  },
): Promise<{ status: number | null; stdout: string; error?: Error }> {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = "";
    let child: Pick<ChildProcess, "stdout" | "on" | "kill"> & { pid?: number };
    try {
      child = spawnAsync(cmd, args, {
        cwd: opts.cwd,
        env: opts.env,
        stdio: ["ignore", "pipe", "ignore"],
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      resolve({ status: null, stdout: "", error: err instanceof Error ? err : new Error(String(err)) });
      return;
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killTimedOutChild(child, opts.platform, opts.spawnTaskkill);
      resolve({ status: null, stdout, error: new Error("timeout") });
    }, opts.timeout);
    timer.unref?.();

    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < 64_000) stdout += String(chunk);
    });
    child.on("error", (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: null, stdout, error: err });
    });
    child.on("close", (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: code, stdout });
    });
  });
}

/**
 * Non-blocking background self-update for soft ("notice") updates.
 * Never blocks CLI startup and never resets or interrupts an active session:
 * stages `free-pi-cli@<latest>` globally on disk so it applies on next launch.
 */
export async function startBackgroundSelfUpdate(
  latest: string | undefined,
  deps: BackgroundSelfUpdateDeps,
): Promise<BackgroundUpdateStatus> {
  try {
    if ("FREEPI_NO_AUTO_UPDATE" in deps.env || !deps.autoUpdateEnabled()) return "skipped";
    if (isNpxRun(deps.env, deps.cliRealpath)) return "skipped";
    if (!latest || !EXACT_SEMVER.test(latest)) return "skipped";
    if (compareVersions(latest, deps.cliVersion ?? CLI_VERSION) !== 1) return "skipped";

    const stateDir = deps.stateDir ?? getFreePiAgentDir();
    if (selfUpdateBackedOff(stateDir, latest, Date.now())) return "skipped";

    const execPath = deps.execPath ?? process.execPath;
    const platform = deps.platform ?? process.platform;
    const npmCli = resolveNpmCliPath("npm-cli.js", { execPath, platform, exists: deps.exists });
    if (!npmCli) return "skipped";

    const cwd = homedir();
    const env = npmChildEnv(deps.env, execPath, process.cwd(), cwd, platform);
    const spawnAsync = deps.spawnAsync ?? ((cmd, args, opts) => nodeSpawn(cmd, args, opts));

    const root = await runAsyncCommand(spawnAsync, execPath, [npmCli, "root", "-g"], {
      cwd,
      env,
      timeout: deps.rootTimeoutMs ?? NPM_ROOT_TIMEOUT_MS,
      platform,
      spawnTaskkill: deps.spawnTaskkill,
    });
    if (root.error || root.status !== 0) {
      recordSelfUpdateFailure(stateDir, latest);
      return "failed";
    }
    const globalRoot = root.stdout.trim();
    const isGlobalInstall = isInsideGlobalRoot(deps.cliRealpath, globalRoot, platform, deps.realpath);
    if (!isGlobalInstall) return "skipped";

    return await withGlobalInstallLock(async () => {
      // Recheck disk inside the exclusive lock so an older queued install can never
      // overwrite a newer version that another install already wrote.
      const onDisk = readInstalledGlobalVersion(globalRoot, platform, deps.readFile);
      if (onDisk && compareVersions(latest, onDisk) !== 1) return "skipped";

      const install = await runAsyncCommand(spawnAsync, execPath, [npmCli, "install", "-g", `free-pi-cli@${latest}`], {
        cwd,
        env,
        timeout: deps.installTimeoutMs ?? NPM_INSTALL_TIMEOUT_MS,
        platform,
        spawnTaskkill: deps.spawnTaskkill,
      });
      if (install.error || install.status !== 0) {
        recordSelfUpdateFailure(stateDir, latest);
        return "failed";
      }
      clearSelfUpdateFailure(stateDir);
      return "updated";
    });
  } catch {
    return "failed";
  }
}

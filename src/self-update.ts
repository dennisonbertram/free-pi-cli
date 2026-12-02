// In-place self-update. No re-exec (Node has no execve) — a
// successful update lands on disk and applies next launch, exactly like
// Claude Code / gemini-cli.
// Every gate and every failure mode falls back to phase-1 behavior
// (`fallback`) rather than throwing — this function must never crash or
// block CLI startup, and must never run a real npm command outside of the
// injected `spawn` (R7: fully unit-testable with zero real npm calls).
import { homedir } from "node:os";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

export async function maybeSelfUpdate(
  action: "notice" | "block",
  latest: string | undefined,
  deps: SelfUpdateDeps,
): Promise<SelfUpdateOutcome> {
  const fallback = (): SelfUpdateOutcome => (action === "notice" ? "notice" : "blocked");

  try {
    // Gate (a): enabled — config default-true, env is a one-off override.
    if ("FREEPI_NO_AUTO_UPDATE" in deps.env || !deps.autoUpdateEnabled()) return fallback();

    // Gate (b): not an ephemeral npx/dlx run (already the latest by definition).
    if (deps.env.npm_config_user_agent || deps.env.npm_lifecycle_event === "npx") return fallback();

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
    deps.log(`Updating free-pi to ${target}…`);

    // Gate (c): updatable global npm install, path-boundary-checked (not a
    // raw string prefix — a sibling dir like "node_modules-evil" must not match).
    const root = deps.spawn(execPath, [npmCli, "root", "-g"], { timeout: NPM_ROOT_TIMEOUT_MS, cwd, env });
    if (root.error || root.status !== 0) {
      recordSelfUpdateFailure(stateDir, target);
      return fallback();
    }
    const globalRoot = root.stdout.trim();
    const { sep } = platform === "win32" ? win32 : posix;
    const isGlobalInstall =
      deps.cliRealpath === globalRoot || deps.cliRealpath.startsWith(globalRoot + sep);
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

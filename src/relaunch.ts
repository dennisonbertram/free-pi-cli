// Required-update relaunch: when the server says this CLI is below its minimum
// version (typically a stale npx cache), re-run ourselves as
// `npx --yes free-pi-cli@<latest> <same args>` instead of telling the user to.
// The caller (run.ts) only invokes this for a REQUIRED update, before any ad,
// banner or model request; optional updates keep the notice / `/update` path.
//
// Hardening (security audit C1): this runs BEFORE pi's folder-trust prompt, so
// nothing here may let the project folder (or the inherited environment, which
// the outer npx filled from the project's .npmrc) influence what runs.
//  - No launcher script and no shell, on any platform. We spawn the running
//    node (process.execPath) directly on npm's own npx-cli.js, found at its
//    fixed place beside node. The `npx` launcher resolves node through PATH
//    (`#!/usr/bin/env node`), and shell:true on Windows runs %ComSpec% from the
//    environment. If npx-cli.js is missing we do not relaunch.
//  - cwd is the home folder, never the project folder, so a hostile repo's
//    .npmrc / local bins are not picked up. The original folder travels in
//    FREEPI_RELAUNCH_CWD and main.ts chdirs back (or exits if it cannot).
//  - npm_*, NODE_OPTIONS and NODE_PATH are dropped (names are case-insensitive).
//  - PATH is rebuilt: node's own dir first (npm's bin shims for the downloaded
//    package resolve node through PATH), then the old entries minus empty or
//    relative ones, anything inside the project folder (skipped when the
//    project folder is the home folder or a filesystem root, which would drop
//    too much, e.g. /usr/bin), and node_modules/.bin.
//  - only an exact semver (no leading zeros, no prerelease) from the server is
//    used; never the "latest" tag.
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { join } from "node:path";
import { EXACT_SEMVER, npmChildEnv, resolveNpmCliPath } from "./npm-cli";

/**
 * main.ts calls this first thing: return to the folder the user launched from.
 * Returns an error message when FREEPI_RELAUNCH_CWD is set but cannot be
 * restored (the caller must exit rather than run in the home folder).
 */
export function applyRelaunchCwd(
  env: Record<string, string | undefined>,
  chdir: (dir: string) => void = (d) => process.chdir(d),
  isDir: (p: string) => boolean = (p) => {
    try {
      return statSync(p).isDirectory();
    } catch {
      return false;
    }
  },
): string | undefined {
  const dir = env.FREEPI_RELAUNCH_CWD;
  delete env.FREEPI_RELAUNCH_CWD;
  if (!dir) return undefined;
  const fail = `Freepi: could not return to your project folder (${dir}) after updating. Run Freepi again from that folder.`;
  if (!isDir(dir)) return fail;
  try {
    chdir(dir);
  } catch {
    return fail;
  }
  return undefined;
}

export interface RelaunchChild {
  on(event: "error", cb: (err: Error) => void): unknown;
  on(event: "exit", cb: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  kill(signal?: NodeJS.Signals): unknown;
}

export interface RelaunchDeps {
  env: Record<string, string | undefined>;
  /** The user's original arguments (process.argv.slice(2)). */
  argv: readonly string[];
  platform: NodeJS.Platform;
  /** Config-file switch (cli-config `autoUpdate`). */
  autoUpdateEnabled: () => boolean;
  /** process.cwd(): the user's project folder, handed to the child in FREEPI_RELAUNCH_CWD. */
  cwd: string;
  /** os.homedir(): the folder npx is run from. */
  homedir: string;
  /** process.execPath: spawned directly; npm's npx-cli.js is looked up next to it. */
  execPath: string;
  exists?: (path: string) => boolean;
  mkdtemp?: (prefix: string) => string;
  rmDir?: (dir: string) => void;
  spawn: (
    cmd: string,
    args: string[],
    opts: { stdio: "inherit"; cwd: string; env: Record<string, string | undefined>; shell: false },
  ) => RelaunchChild;
  proc: { on(sig: NodeJS.Signals, cb: () => void): unknown; off(sig: NodeJS.Signals, cb: () => void): unknown };
  log: (message: string) => void;
  /** Called with a plain message when relaunch is skipped because the npm beside node is missing or broken. */
  onSkip?: (message: string) => void;
  /**
   * Extra child env (mid-session update-and-continue loop guard). Cannot override
   * FREEPI_AUTO_UPDATED, FREEPI_RELAUNCH_READY, or FREEPI_RELAUNCH_CWD.
   */
  extraEnv?: Record<string, string>;
}

function brokenNpmMessage(execPath: string, platform: NodeJS.Platform): string {
  const nvm = /[\\/]\.nvm[\\/]versions[\\/]node[\\/]v([^\\/]+)[\\/]/.exec(execPath);
  const cdHome = platform === "win32" ? "cd %USERPROFILE%" : "cd ~";
  // Run from the home folder: on Windows cmd looks in the current directory first, and a project folder is not trusted.
  const fix = nvm
    ? `To fix it, from your home folder (${cdHome}), reinstall Node ${nvm[1]} with nvm, then run:\n  npm i -g free-pi-cli@latest`
    : `To fix it, from your home folder (${cdHome}), reinstall Node or npm for that Node, then run:\n  npm i -g free-pi-cli@latest`;
  return `Freepi could not update itself. The npm that belongs to the Node it is running on (${execPath}) is missing or broken.\n${fix}`;
}

/**
 * Returns the relaunched process's exit code, or undefined when no relaunch
 * happened or it failed before the CLI started (caller prints the manual
 * "update with: npx free-pi-cli@latest" message and exits non-zero).
 */
export async function relaunchViaNpx(latest: string | undefined, deps: RelaunchDeps): Promise<number | undefined> {
  const { env } = deps;
  if ("FREEPI_NO_AUTO_UPDATE" in env || !deps.autoUpdateEnabled()) return undefined;
  // Loop guard: we ARE the relaunched process and are still below minimum.
  if (env.FREEPI_AUTO_UPDATED) return undefined;

  const win = deps.platform === "win32";

  // No fallback to the "latest" tag: only an exact version from the server.
  if (!latest || !EXACT_SEMVER.test(latest)) return undefined;
  const target = latest;
  // npm's own npx-cli.js beside the running node — never a PATH lookup
  // (resolveNpmCliPath is the shared trust boundary; see npm-cli.ts).
  const npxCliPath = resolveNpmCliPath("npx-cli.js", { execPath: deps.execPath, platform: deps.platform, exists: deps.exists });
  if (!npxCliPath) {
    deps.onSkip?.(brokenNpmMessage(deps.execPath, deps.platform));
    return undefined;
  }
  const childEnv = npmChildEnv(env, deps.execPath, deps.cwd, deps.homedir, deps.platform);
  // The relaunched CLI touches this file as soon as it starts, so a non-zero
  // exit with no file means npx itself failed (offline, bad install) and we
  // should fall back to the manual message rather than pass that code on.
  // mkdtemp itself can throw (no writable tmpdir, full disk); that is a
  // pre-launch failure like any other, so return undefined and let the caller
  // print the manual update message instead of crashing. (Fix from outside
  // PR #29 on the public free-pi-cli repo.)
  let readyDir: string;
  try {
    readyDir = (deps.mkdtemp ?? mkdtempSync)(join(tmpdir(), "free-pi-relaunch-"));
  } catch {
    return undefined;
  }
  const readyFile = join(readyDir, "started");

  try {
    deps.log(`Updating Freepi to ${target}…`);
    return await new Promise<number | undefined>((resolve) => {
      let child: RelaunchChild;
      try {
        child = deps.spawn(deps.execPath, [npxCliPath, "--yes", `free-pi-cli@${target}`, ...deps.argv], {
          stdio: "inherit",
          cwd: deps.homedir,
          env: {
            ...childEnv,
            ...(deps.extraEnv ?? {}),
            FREEPI_AUTO_UPDATED: target,
            FREEPI_RELAUNCH_READY: readyFile,
            FREEPI_RELAUNCH_CWD: deps.cwd,
          },
          shell: false,
        });
      } catch {
        resolve(undefined);
        return;
      }
      // POSIX: the terminal already delivers Ctrl+C (SIGINT) to the whole
      // foreground group (us, npx, the CLI), so forwarding it would multiply it.
      // We only need a no-op handler so we outlive the child and can report its
      // status. SIGTERM/SIGHUP are sent to us alone, so those are forwarded (SIGHUP as SIGTERM).
      // Windows: the console also delivers Ctrl+C to the whole group; installing
      // the same no-op SIGINT handler keeps this waiting parent alive until the
      // child exits so readyDir cleanup runs and the child's exit code is returned.
      const handlers: Array<[NodeJS.Signals, () => void]> = win
        ? [["SIGINT", () => {}]]
        : [
            ["SIGINT", () => {}],
            ["SIGTERM", () => void child.kill("SIGTERM")],
            ["SIGHUP", () => void child.kill("SIGTERM")]  // npm forwards SIGTERM to its child, not SIGHUP,
          ];
      for (const [sig, cb] of handlers) deps.proc.on(sig, cb);
      const done = (code: number | undefined) => {
        for (const [sig, cb] of handlers) deps.proc.off(sig, cb);
        resolve(code);
      };
      child.on("error", () => done(undefined));
      child.on("exit", (code, signal) => {
        const exitCode = code ?? 128 + (signal ? (osConstants.signals[signal] ?? 0) : 0);
        // Cancelled (Ctrl+C / SIGTERM / SIGHUP) before the CLI started is not an
        // install failure: pass the status through, no manual-update message.
        const cancelled = signal === "SIGINT" || signal === "SIGTERM" || signal === "SIGHUP" || exitCode === 130 || exitCode === 143 || exitCode === 129;
        done(exitCode !== 0 && !cancelled && !existsSync(readyFile) ? undefined : exitCode);
      });
    });
  } finally {
    try {
      (deps.rmDir ?? ((dir: string) => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })))(readyDir);
    } catch {
      // Best-effort cleanup: Windows Defender or the search indexer can briefly hold readyDir open.
    }
  }
}

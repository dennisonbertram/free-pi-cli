// Where npm's own CLI JS lives relative to the running Node. Every update
// path (/update, self-update, the required-update relaunch) resolves npm
// through this one trust boundary: spawn process.execPath on the returned
// absolute path, so a bare `npm` is never resolved through PATH — where a
// hostile project's node_modules/.bin/npm shim would win even with cwd set
// to the home folder (Astra finding). Extracted from relaunch.ts (security
// audit C1) so all three callers share the same layout rules and the same
// missing/broken behavior.
import { existsSync, realpathSync } from "node:fs";
import { posix, win32 } from "node:path";

export interface NpmCliDeps {
  /** process.execPath: npm's CLI is looked up inside the Node install it belongs to. */
  execPath: string;
  platform: NodeJS.Platform;
  /** Injected in tests; defaults to fs.existsSync. */
  exists?: (path: string) => boolean;
}

/**
 * Absolute path to npm's `bin/<cli>` beside `execPath`, or undefined when the
 * npm that belongs to this Node is missing or broken (each caller decides
 * what that means: relaunch skips with a message, self-update and /update
 * fall back). Never a PATH lookup. Debian/Ubuntu's distro node keeps npm
 * under /usr/share/nodejs instead of beside the binary.
 */
export function resolveNpmCliPath(cli: "npm-cli.js" | "npx-cli.js", deps: NpmCliDeps): string | undefined {
  const exists = deps.exists ?? existsSync;
  const win = deps.platform === "win32";
  const { dirname, join } = win ? win32 : posix;
  const nodeDir = dirname(deps.execPath);
  const bundled = win
    ? join(nodeDir, "node_modules", "npm", "bin", cli)
    : join(dirname(nodeDir), "lib", "node_modules", "npm", "bin", cli);
  let cliPath = bundled;
  if (!exists(cliPath)) {
    const distro = join("/usr/share/nodejs", "npm", "bin", cli);
    if (deps.platform !== "linux" || deps.execPath !== "/usr/bin/node" || !exists(distro)) return undefined;
    cliPath = distro;
  }
  // A broken npm (the cli file is present but the package root is not) crashes
  // with a long stack trace; treat it the same as missing.
  const root = join(dirname(cliPath), "..");
  if (!exists(join(root, "package.json")) || !exists(join(root, "lib", "cli.js"))) return undefined;
  return cliPath;
}

/** Real path (symlinks followed) so /tmp/x and /private/tmp/x compare equal; resolve() if it does not exist. */
function canonicalPath(p: string, platform: NodeJS.Platform): string {
  const path = platform === "win32" ? win32 : posix;
  let r: string;
  try {
    // Resolve symlinks only for paths written in the host filesystem’s syntax.
    r = (process.platform === "win32") === (platform === "win32") ? realpathSync.native(p) : path.resolve(p);
  } catch {
    r = path.resolve(p);
  }
  return platform === "win32" ? r.toLowerCase() : r;
}

function hasNodeModulesBin(entry: string): boolean {
  const parts = entry.split(/[\\/]+/).map((x) => x.toLowerCase());
  return parts.some((x, i) => x === "node_modules" && parts[i + 1] === ".bin");
}

// Exact x.y.z, no leading zeros. We do not publish prereleases; only this
// shape may be handed to npm by any caller (relaunch, self-update, /update).
export const EXACT_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** Child env: no npm_*, NODE_OPTIONS or NODE_PATH; PATH = node's dir + vetted old entries. */
export function npmChildEnv(
  env: NodeJS.ProcessEnv,
  execPath: string,
  project: string,
  home: string,
  platform: NodeJS.Platform,
): NodeJS.ProcessEnv {
  const win = platform === "win32";
  const { delimiter, dirname, isAbsolute, sep } = win ? win32 : posix;
  // Running from your own home folder or a filesystem root is not the hostile-repo case,
  // and "inside the project" would then drop ~/.local/bin, nvm dirs, or /usr/bin and /bin.
  const proj = canonicalPath(project, platform);
  const broad = proj === canonicalPath(home, platform) || dirname(proj) === proj;
  const projectPrefix = proj.endsWith(sep) ? proj : proj + sep;
  const out: Record<string, string | undefined> = {};
  let pathKey = "PATH";
  let oldPath = "";
  for (const [k, v] of Object.entries(env)) {
    const lk = k.toLowerCase();
    if (lk.startsWith("npm_") || lk === "node_options" || lk === "node_path") continue;
    if (lk === "path") {
      pathKey = k;
      oldPath = v ?? "";
      continue;
    }
    if (win && lk === "comspec") continue;
    out[k] = v;
  }
  if (win) {
    // npm launches the downloaded CLI through %ComSpec%; do not trust the inherited one.
    const sysRoot = Object.entries(env).find(([k]) => k.toLowerCase() === "systemroot")?.[1];
    const root = sysRoot && win32.isAbsolute(sysRoot) ? sysRoot : "C:\\Windows";
    const comKey = Object.keys(env).find((k) => k.toLowerCase() === "comspec") ?? "ComSpec";
    out[comKey] = win32.join(root, "System32", "cmd.exe");
  }
  const kept = oldPath
    .split(delimiter)
    .filter((entry) => {
      if (!entry || !isAbsolute(entry) || hasNodeModulesBin(entry)) return false;
      const target = canonicalPath(entry, platform);
      return !hasNodeModulesBin(target) && (broad || (target !== proj && !target.startsWith(projectPrefix)));
    });
  out[pathKey] = [dirname(execPath), ...kept].join(delimiter);
  return out;
}

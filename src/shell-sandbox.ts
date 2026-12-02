// OS sandbox for a shell command the host approved in a guest-tainted hive session.
//
// macOS: /usr/bin/sandbox-exec with an inline SBPL profile. Linux: bubblewrap.
// Elsewhere, and whenever per-call preparation fails, `prepare` says why and the caller
// offers only "outside the sandbox" or deny. The CLI uses it (via pi-launch.ts) only for shell commands a host approves in a hive session.
//
// What the sandbox guarantees without depending on any file name: no network, no reads
// outside the project, a per-call scratch dir and a short system runtime list, no writes
// outside the project and scratch, a minimal environment, a launcher that only root can
// change, signals limited to the sandbox, and (macOS) descendants killed at call end.
// Portability rule for the macOS read allowlist: list only what every Mac has (system dirs that
// exist on all releases, Homebrew's standard prefixes). Anything that varies per machine or per CI
// image (the active developer dir, OpenSSL config files of installed formulae, toolchain roots
// under the home) is resolved at prepare time, outside the sandbox, and passed in. The first
// version hardcoded /Applications/Xcode.app and failed on GitHub's macOS runners.
// Known residual (macOS): a sandboxed command can read the initial environment of any same-user
// host process, the CLI's included, through sysctl KERN_PROCARGS2. The kernel makes no sandbox
// check on that path (no process-info*, sysctl-read or syscall-unix rule changed the result),
// so the profile cannot close it; keep secrets out of the CLI's startup environment instead.
// Masking secrets by name inside the project and the read-only `node_modules`, `.git/hooks`
// and `.git/config` rules are best-effort defense in depth.
import type { BashSpawnHook } from "@earendil-works/pi-coding-agent";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";

// ------------------------------------------------------------------ secret names

/**
 * Full basenames, never rewritten: the JS test is `^(?:pat)$` on the basename and the
 * SBPL rule anchors the same text after the project path. Best effort, by name only.
 */
const ERRNO_WORDS: Record<string, string> = { EACCES: "permission denied", EPERM: "operation not permitted", ENOENT: "not found", ENOSPC: "disk full", EROFS: "read-only file system" };

/** A readable reason: errno in words plus the syscall and path when known, else the first line of the message. */
export function sandboxCause(err: unknown): string {
  const e = err as { code?: unknown; syscall?: unknown; path?: unknown } | null;
  if (typeof e?.code === "string") {
    const where = [e.syscall, e.path].filter((x): x is string => typeof x === "string").join(" ");
    return `${Object.hasOwn(ERRNO_WORDS, e.code) ? ERRNO_WORDS[e.code] : e.code}${where ? ` (${where})` : ""}`;
  }
  return (err instanceof Error ? err.message : String(err)).split("\n")[0].replace(/\.$/, "");
}

export const SECRET_NAME_PATTERNS: readonly string[] = [
  "\\.env(\\..*)?",
  "[^/]*\\.pem",
  "[^/]*\\.(key|p12|pfx)",
  "id_(rsa|dsa|ecdsa|ed25519)[^/]*",
  "\\.netrc",
  "\\.npmrc",
  "\\.git-credentials",
  "\\.pypirc",
  "(secrets?|credentials)\\.json",
];

const SECRET_RES = SECRET_NAME_PATTERNS.map((p) => new RegExp(`^(?:${p})$`));
export function isSecretName(basename: string): boolean {
  return SECRET_RES.some((re) => re.test(basename));
}

// ------------------------------------------------------------------ toolchain roots

/** Read-only roots under the home, only when present. No parent-of-`bin` expansion. */
const TOOLCHAIN_ROOTS = [
  ".nvm/versions/node",
  ".bun/bin",
  ".bun/install",
  ".volta/bin",
  ".volta/tools",
  ".fnm",
  ".local/share/fnm",
  ".cargo/bin",
  ".cargo/registry",
  ".rustup/toolchains",
  ".pyenv/shims",
  ".pyenv/versions",
  ".deno/bin",
  "go/bin",
  "go/pkg/mod",
  ".local/share/pnpm",
  "Library/pnpm", // macOS only in practice; filtered by existence
];

// ponytail: extend the list when a real host hits a missing toolchain.
export function toolchainRoots(home: string, exists: (p: string) => boolean = existsSync): string[] {
  return TOOLCHAIN_ROOTS.map((r) => join(home, r)).filter((p) => exists(p));
}

// ------------------------------------------------------------------ environment

const ENV_ALLOW = ["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "COLORTERM", "TZ", "USER", "LOGNAME", "SHELL", "PI_PROVIDER", "PI_MODEL"];

function under(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir.endsWith("/") ? dir : dir + "/");
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** The environment a sandboxed command sees. The CLI's own environment holds the free-pi token. */
export function sandboxEnv(
  base: NodeJS.ProcessEnv,
  o: { scratch: string; callId: string; project: string; pathPrefix?: string[]; developerDir?: string },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of ENV_ALLOW) if (base[k] !== undefined) env[k] = base[k];
  // An entry under the project (or relative, or empty = cwd) would let a command planted by an
  // earlier call shadow a trusted tool in the next one.
  env.PATH = [...(o.developerDir ? [join(o.developerDir, "usr/bin")] : []), ...(o.pathPrefix ?? []), ...(base.PATH ?? "/usr/bin:/bin").split(":")]
    .filter((p) => p.startsWith("/") && !under(p, o.project) && !under(realOrSelf(p), o.project))
    .join(":");
  // Tools resolve their toolchain from this instead of asking xcode-select, which cannot run inside.
  if (o.developerDir) env.DEVELOPER_DIR = o.developerDir;
  env.HOME = join(o.scratch, "home");
  env.TMP = env.TEMP = o.scratch;
  // Trailing slash like macOS's own temp dir: bsdtar appends its file name without one.
  env.TMPDIR = `${o.scratch}/`;
  // Compatibility, not a boundary: bun would crash on an unreadable .env.
  env.BUN_OPTIONS = "--no-env-file";
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_TERMINAL_PROMPT = "0";
  // No keychain or libsecret credential helper runs inside.
  env.GIT_CONFIG_COUNT = "1";
  env.GIT_CONFIG_KEY_0 = "credential.helper";
  env.GIT_CONFIG_VALUE_0 = "";
  env.npm_config_cache = join(o.scratch, "npm-cache");
  env.FREEPI_HIVE_CALL = o.callId;
  return env;
}

// ------------------------------------------------------------------ launcher trust

interface StatLike {
  isFile(): boolean;
  uid: number;
  nlink: number;
  mode: number;
}

/**
 * Root ownership is required: a user-owned binary could be aliased into the project by a
 * hard link and edited there. Returns null when trustworthy, else the reason.
 */
export function checkLauncher(path: string, project?: string, stat: (p: string) => StatLike = statSync): string | null {
  let real: string;
  let st: StatLike;
  try {
    real = realpathSync(path);
    st = stat(real);
  } catch {
    return "missing";
  }
  if (!st.isFile()) return "not a regular file";
  if (st.uid !== 0) return "owner is not root";
  if (st.nlink !== 1) return "file has more than one link";
  if ((st.mode & 0o022) !== 0) return "file is group or world writable";
  if (project && under(real, project)) return "file is inside the project";
  return null;
}

/**
 * Is `project` the home folder or a folder above it? Compared by device and inode, not
 * path text: two spellings of one folder can resolve to different path strings on macOS.
 * `stat` is injectable like checkLauncher's. A missing project answers false: prepare
 * realpaths it first, and a vanished dir fails the project scan instead.
 */
export function isHomeOrAbove(project: string, home: string, stat: (p: string) => { dev: number; ino: number } = statSync): boolean {
  let proj: { dev: number; ino: number };
  try {
    proj = stat(project);
  } catch {
    return false;
  }
  const realHome = realOrSelf(home);
  for (const d of [realHome, ...ancestors(realHome)]) {
    try {
      const st = stat(d);
      if (st.dev === proj.dev && st.ino === proj.ino) return true;
    } catch {}
  }
  return false;
}

// ------------------------------------------------------------------ project scan

export interface ProjectScan {
  sockets: string[];
  links: string[];
  nodeModules: string[];
  secretFiles: string[];
  /** Directories that could not be listed: a socket or link inside could not be found. */
  unreadable: string[];
  overflow: boolean;
}

const SCAN_LIMIT = 20_000;
// node_modules is exposed inside, so its sockets still matter, but its (possibly hundreds of
// thousands of) files are read-only as a whole and need no per-file link check.
const NODE_MODULES_FACTOR = 25;

/**
 * One bounded walk of the project. Symlinks are not followed. Unix sockets and files with
 * more than one link are load-bearing (masked / made read-only per call). `node_modules`
 * directories and secret-named files are best-effort.
 */
export function scanProject(project: string, limit = SCAN_LIMIT): ProjectScan {
  const scan: ProjectScan = { sockets: [], links: [], nodeModules: [], secretFiles: [], unreadable: [], overflow: false };
  let count = 0;
  let nmCount = 0;
  const stack: Array<{ dir: string; inNm: boolean }> = [{ dir: project, inNm: false }];
  while (stack.length && !scan.overflow) {
    const { dir, inNm } = stack.pop()!;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      scan.unreadable.push(dir);
      continue;
    }
    for (const e of entries) {
      if (inNm ? ++nmCount > limit * NODE_MODULES_FACTOR : ++count > limit) {
        scan.overflow = true;
        break;
      }
      const path = join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (!inNm && e.name === "node_modules") scan.nodeModules.push(path);
        stack.push({ dir: path, inNm: inNm || e.name === "node_modules" });
        continue;
      }
      if (e.isSocket()) {
        scan.sockets.push(path);
        continue;
      }
      let regular = e.isFile();
      if (!regular && !e.isFIFO() && !e.isBlockDevice() && !e.isCharacterDevice()) {
        // Some filesystems report an unknown entry type; ask the file itself.
        try {
          const st = lstatSync(path);
          if (st.isSocket()) scan.sockets.push(path);
          regular = st.isFile();
        } catch {
          scan.unreadable.push(path);
        }
      }
      if (!regular) continue;
      if (isSecretName(e.name)) scan.secretFiles.push(path);
      if (inNm) continue;
      try {
        if (lstatSync(path).nlink > 1) scan.links.push(path);
      } catch {
        scan.unreadable.push(path);
      }
    }
  }
  for (const k of ["sockets", "links", "nodeModules", "secretFiles", "unreadable"] as const) scan[k].sort();
  return scan;
}

// ------------------------------------------------------------------ macOS profile

const sbString = (s: string): string => {
  // A control character in a path would end the SBPL string and inject rules.
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new Error("path with a control character");
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
};
// A path as regex text. A `"` cannot appear in an SBPL `#"..."` literal (not even escaped), so it
// becomes `.`: the rule then also matches a sibling path that differs at that one character,
// which only ever denies more.
const reEscape = (s: string): string => {
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new Error("path with a control character");
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/"/g, ".");
};
// SBPL's `#"..."` is a raw regex literal: a backslash is a regex escape, not a string escape
// (`\.` matches a dot; `\\.` would match a backslash). The engine has no `(?:...)` group.
const sbRegex = (re: string): string => `#"${re}"`;

/**
 * System runtime reads, derived on macOS 15.7 (Apple silicon) by running a dev-work set under
 * `(allow file-read* (with report))`, collecting the paths from the sandbox log, then dropping
 * each entry in turn and keeping those whose removal changed a command's output. The commands:
 * coreutils, sed/awk/grep/tar/zip/gzip, git (status add commit diff log), python3, perl, node,
 * npm, bun test, curl, openssl, sqlite3, jq, sysctl, md5, Homebrew-installed gh and aomdec.
 * Never `/opt`, `/usr/local/etc`, `/Library/Application Support` or `/private/etc` as a whole.
 * Host-specific roots are NOT listed here: the active developer dir and the OpenSSL config files
 * of installed Homebrew formulae differ per machine (CI runners use /Applications/Xcode_<n>.app),
 * so they are resolved at prepare time (developerDir, opensslFiles) and passed to the profile.
 * Not needed on this release, so absent: /usr/lib (dyld shared cache), /usr/libexec,
 * /Library/Frameworks, /private/etc/{passwd,group,hosts} (user names come from the Mach service).
 */
const MAC_SYSTEM_READ_SUBPATHS: Array<[string, string]> = [
  ["/usr/bin", "every tool, and the /usr/bin shims' targets"],
  ["/usr/sbin", "sysctl, netstat"],
  ["/usr/share", "terminfo, locale data (perl, tar)"],
  ["/private/var/db/timezone", "zoneinfo for date"],
  ["/bin", "bash, sh, cat, ls, sed"],
  ["/sbin", "md5"],
  ["/System", "frameworks and the dyld shared cache (node, perl, npm, uname)"],
  ["/opt/homebrew/bin", "Homebrew tools: gh, aomdec"],
  ["/opt/homebrew/opt", "Homebrew formula links: aomdec dylibs"],
  ["/opt/homebrew/Cellar", "Homebrew formulae: gh, aomdec"],
  // Not exercised on the Apple-silicon machine that derived the list; Intel Homebrew layout.
  ["/usr/local/bin", "Intel Homebrew tools (unverified)"],
  ["/usr/local/opt", "Intel Homebrew formula links (unverified)"],
  ["/usr/local/Cellar", "Intel Homebrew formulae (unverified)"],
];

const MAC_SYSTEM_READ_LITERALS: Array<[string, string]> = [
  ["/private/var/select/developer_dir", "xcode-select: the link naming the active developer dir (resolved at prepare time too)"],
  ["/private/etc/localtime", "date"],
  ["/private/var/select/sh", "sh"],
  ["/", "bash opens / at startup; lists only the top-level names, which the ancestor stat rules reveal anyway"],
];
// Certificates only: the directory itself may hold private keys.
const MAC_SYSTEM_READ_PREFIXES: Array<[string, string]> = [["/private/etc/ssl/certs", "curl, openssl: CA bundle directory"]];
const MAC_SYSTEM_READ_FILES: Array<[string, string]> = [
  ["/private/etc/ssl/cert.pem", "curl, openssl: CA bundle"],
  ["/private/etc/ssl/openssl.cnf", "openssl"],
];

/** Mach services the dev-work set needs under `(deny mach-lookup)`, one per service. */
const MAC_MACH_SERVICES: Array<[string, string]> = [
  // Every other service the set requested (logd, notification_center, membership, cfprefsd,
  // configd, launchservicesd, coreservicesd) was dropped one at a time with no output change.
  ["com.apple.system.opendirectoryd.libinfo", "user and group names: id, ls -l, python pwd, git author"],
];

/**
 * Apple's /usr/bin/git, python3, make and cc are shims that call xcrun, which caches under
 * confstr(DARWIN_USER_TEMP_DIR) (it ignores TMPDIR) and reads Xcode's plists. Nothing under
 * /private/var/folders is allowed, so the shim fails inside. The real tools in the active
 * developer dir avoid the shim, so that dir is resolved here, outside the sandbox, and made
 * readable and first on PATH. Order: DEVELOPER_DIR, `xcode-select -p`, Xcode.app, Command Line
 * Tools. CI runners use /Applications/Xcode_<n>.app and developers keep several Xcodes, so no
 * install location can be assumed.
 */
export function developerDir(
  o: {
    env?: NodeJS.ProcessEnv;
    exec?: (file: string, args: string[], opts?: { timeout?: number }) => ExecResult;
    exists?: (p: string) => boolean;
    realpath?: (p: string) => string;
  } = {},
): string | null {
  const exists = o.exists ?? existsSync;
  const realpath = o.realpath ?? realpathSync;
  const run = o.exec ?? defaultExec;
  const candidates: string[] = [];
  if (o.env?.DEVELOPER_DIR) candidates.push(o.env.DEVELOPER_DIR);
  const sel = run("/usr/bin/xcode-select", ["-p"], { timeout: 5000 });
  const line = sel.status === 0 ? sel.stdout.trim() : "";
  if (line && !line.includes("\n")) candidates.push(line);
  candidates.push("/Applications/Xcode.app/Contents/Developer", "/Library/Developer/CommandLineTools");
  for (const c of candidates) {
    if (!c.startsWith("/")) continue;
    try {
      const real = realpath(c);
      if (exists(join(real, "usr/bin/git"))) return real;
    } catch {}
  }
  return null;
}

/**
 * Homebrew's openssl formulae keep a public config (and the CA bundle it points at) under
 * <prefix>/etc/openssl@N, and node, python and openssl read it at startup. Only those named
 * files are shared; <prefix>/etc as a whole can hold other tools' credentials.
 */
export function opensslFiles(
  o: { prefixes?: string[]; list?: (dir: string) => string[]; exists?: (p: string) => boolean } = {},
): { files: string[]; dirs: string[] } {
  const exists = o.exists ?? existsSync;
  const list =
    o.list ??
    ((d: string) => {
      try {
        return readdirSync(d);
      } catch {
        return [];
      }
    });
  const files: string[] = [];
  const dirs: string[] = [];
  for (const prefix of o.prefixes ?? ["/opt/homebrew", "/usr/local"]) {
    const etc = join(prefix, "etc");
    for (const name of list(etc)) {
      if (!/^openssl(@[0-9.]+)?$/.test(name)) continue;
      for (const f of ["openssl.cnf", "ct_log_list.cnf", "cert.pem"]) if (exists(join(etc, name, f))) files.push(join(etc, name, f));
      if (exists(join(etc, name, "certs"))) dirs.push(join(etc, name, "certs"));
    }
    if (exists(join(etc, "ca-certificates/cert.pem"))) files.push(join(etc, "ca-certificates/cert.pem"));
  }
  return { files, dirs };
}

const MAC_DEV_READ = ["/dev/null", "/dev/zero", "/dev/random", "/dev/urandom", "/dev/tty", "/dev/dtracehelper"];
const MAC_DEV_WRITE = ["/dev/null", "/dev/tty", "/dev/zero", "/dev/dtracehelper"];

export interface MacProfileInput {
  /** Real paths. */
  project: string;
  scratch: string;
  roots: string[];
  sockets: string[];
  links: string[];
  /** Top-most node_modules directories found by the scan. */
  nodeModules?: string[];
  /** The active developer dir, resolved at prepare time (see developerDir). */
  developerDir?: string;
  /** Extra files to read, by literal path (see opensslFiles). */
  files?: string[];
}

function ancestors(p: string): string[] {
  const out: string[] = [];
  for (let d = dirname(p); ; d = dirname(d)) {
    out.push(d);
    if (d === "/") break;
  }
  return out;
}

export function buildMacProfile(i: MacProfileInput): string {
  const P = reEscape(i.project);
  const L: string[] = ["(version 1)", "(allow default)", "(deny network*)"];

  // Reads: default-deny, then the project, scratch, toolchain roots and the system runtime.
  const hostRoots = i.developerDir ? [i.developerDir] : [];
  const readRoots = [i.project, i.scratch, ...i.roots, ...hostRoots, ...MAC_SYSTEM_READ_SUBPATHS.map(([p]) => p)];
  L.push("(deny file-read*)");
  L.push(`(allow file-read* ${[i.project, i.scratch, ...i.roots, ...hostRoots].map((p) => `(subpath ${sbString(p)})`).join(" ")})`);
  for (const f of i.files ?? []) L.push(`(allow file-read* (literal ${sbString(f)}))`);
  for (const [p, why] of MAC_SYSTEM_READ_SUBPATHS) L.push(`(allow file-read* (subpath ${sbString(p)})) ; ${why}`);
  for (const [p, why] of [...MAC_SYSTEM_READ_LITERALS, ...MAC_SYSTEM_READ_FILES]) L.push(`(allow file-read* (literal ${sbString(p)})) ; ${why}`);
  for (const [p, why] of MAC_SYSTEM_READ_PREFIXES) L.push(`(allow file-read* (subpath ${sbString(p)})) ; ${why}`);
  L.push(`(allow file-read* ${MAC_DEV_READ.map((p) => `(literal ${sbString(p)})`).join(" ")} (subpath "/dev/fd"))`);
  // stat of every ancestor (getcwd, realpath, git's upward .git search) without listing it.
  const metadata = new Set<string>(["/", "/etc", "/var"]); // /etc and /var are symlinks into /private
  const literalReads = [...MAC_SYSTEM_READ_LITERALS, ...MAC_SYSTEM_READ_FILES, ...MAC_SYSTEM_READ_PREFIXES].map(([p]) => p).concat(i.files ?? []);
  for (const p of [...readRoots, ...literalReads]) for (const a of ancestors(p)) metadata.add(a);
  L.push(`(allow file-read-metadata ${[...metadata].sort().map((p) => `(literal ${sbString(p)})`).join(" ")})`);

  // Writes: the project and scratch only.
  L.push("(deny file-write*)");
  L.push(`(allow file-write* (subpath ${sbString(i.project)}) (subpath ${sbString(i.scratch)}))`);
  L.push(`(allow file-write* ${MAC_DEV_WRITE.map((p) => `(literal ${sbString(p)})`).join(" ")})`);

  // From the per-call scan: nothing can reach a host listener or change a file shared with
  // somewhere outside the project.
  for (const s of i.sockets) L.push(`(deny file-read* file-write* (literal ${sbString(s)}))`);
  for (const f of i.links) L.push(`(deny file-write* (literal ${sbString(f)}))`);

  // A rule on a path does not follow the file when a directory above it is renamed, so moving
  // the parent of a protected file (or .git, or node_modules, or a masked socket's directory)
  // would walk around it. Deny unlinking/renaming each directory from the protected path's
  // parent up to the project root, and the protected directories themselves. Same idea as
  // Anthropic's sandbox-runtime ancestor-movement rules; written independently here.
  // `.git` is included even when absent: only its removal is denied, so `git init` still works.
  const guarded = new Set<string>([i.project, join(i.project, ".git"), ...(i.nodeModules ?? [])]);
  for (const f of [...i.sockets, ...i.links, ...(i.nodeModules ?? []), join(i.project, ".git")]) {
    for (let d = dirname(f); d.length >= i.project.length && (d === i.project || d.startsWith(i.project + "/")); d = dirname(d)) guarded.add(d);
  }
  for (const d of [...guarded].sort()) L.push(`(deny file-write-unlink (literal ${sbString(d)}))`);

  // Best effort, by path.
  for (const pat of SECRET_NAME_PATTERNS) L.push(`(deny file-read* file-write* (regex ${sbRegex(`^${P}/(.*/)?(${pat})$`)}))`);
  L.push(`(deny file-write* (regex ${sbRegex(`^${P}/(.*/)?node_modules(/.*)?$`)}))`);
  L.push(`(deny file-write* (regex ${sbRegex(`^${P}/\\.git/hooks(/.*)?$`)}))`);
  L.push(`(deny file-write* (regex ${sbRegex(`^${P}/\\.git/config$`)}))`);

  // Mach: nothing, then exactly what the dev-work set needs.
  L.push("(deny mach-lookup)");
  for (const [name, why] of MAC_MACH_SERVICES) L.push(`(allow mach-lookup (global-name ${sbString(name)})) ; ${why}`);

  // A sandboxed command cannot stop the CLI or another app (Apple's application.sb pattern).
  L.push("(deny signal)");
  L.push("(allow signal (target same-sandbox))");
  return L.join("\n") + "\n";
}

// ------------------------------------------------------------------ Linux arguments

// Not /usr whole: /usr/local/etc and /usr/local/var are where an admin keeps site configuration
// and data. What a command needs to run lives in these.
const BWRAP_SYSTEM_DIRS = [
  "/usr/bin",
  "/usr/sbin",
  "/usr/lib",
  "/usr/lib32",
  "/usr/lib64",
  "/usr/libexec",
  "/usr/share",
  "/usr/local/bin",
  "/usr/local/lib",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
];
const BWRAP_ETC = [
  "ld.so.cache",
  "ld.so.conf",
  "ld.so.conf.d",
  "ssl/certs", // not /etc/ssl itself: ssl/private holds keys
  "ssl/openssl.cnf",
  "ssl/cert.pem",
  "ca-certificates",
  "passwd",
  "group",
  "nsswitch.conf",
  "localtime",
  "locale.alias",
  "alternatives",
  "hosts",
  "resolv.conf", // harmless without a network
].map((e) => `/etc/${e}`);

export interface BwrapInput {
  project: string;
  cwd: string;
  scratch: string;
  roots: string[];
  sockets: string[];
  links: string[];
  secretFiles: string[];
  nodeModules: string[];
  /** An empty file that masks sockets and secret files. */
  emptyFile: string;
  exists?: (p: string) => boolean;
}

/** Everything before the command. No `--ro-bind / /`: the rest of the host does not exist inside. */
export function buildBwrapArgs(i: BwrapInput): string[] {
  const exists = i.exists ?? existsSync;
  const a: string[] = ["--unshare-all", "--die-with-parent", "--new-session"];
  const ro = (p: string) => a.push("--ro-bind", p, p);
  for (const d of BWRAP_SYSTEM_DIRS) if (exists(d)) ro(d);
  for (const e of BWRAP_ETC) if (exists(e)) ro(e);
  a.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/run");
  // Everything below goes after the tmpfs mounts, which would hide anything bound under /tmp or /run.
  for (const r of i.roots) ro(r);
  a.push("--bind", i.project, i.project);
  a.push("--bind", i.scratch, i.scratch); // after the tmpfs, so the same path exists inside
  // Directory binds first. A directory bind takes its contents from the host, so mounting it
  // after a mask would put the masked socket or secret back.
  for (const d of i.nodeModules) ro(d);
  if (exists(join(i.project, ".git/hooks"))) ro(join(i.project, ".git/hooks"));
  // Then file-level binds, last, over everything above. A bound path cannot be renamed away or
  // have a parent renamed (the kernel refuses with EBUSY), so no ancestor rule is needed here.
  if (exists(join(i.project, ".git/config"))) ro(join(i.project, ".git/config"));
  for (const f of i.links) ro(f);
  for (const s of i.sockets) a.push("--ro-bind", i.emptyFile, s);
  for (const f of i.secretFiles) a.push("--ro-bind", i.emptyFile, f);
  a.push("--chdir", i.cwd);
  return a;
}

// ------------------------------------------------------------------ the sandbox

export type Capability = { supported: true } | { supported: false; reason: string };
export type Prepared = { ready: true } | { ready: false; reason: string };
export type TakenRun =
  | { mode: "sandboxed"; shell: string; hook: BashSpawnHook; finish(): void }
  | { mode: "unsandboxed" }
  | { mode: "none" };

export interface ShellSandbox {
  /** Static per process, cached. */
  capability(): Capability;
  /** Follows the hive taint. */
  enabled: boolean;
  prepare(toolCallId: string, cwd: string): Prepared;
  mark(toolCallId: string, mode: "sandboxed" | "unsandboxed"): void;
  discard(toolCallId: string): void;
  take(toolCallId: string): TakenRun;
}

export interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

export interface ShellSandboxDeps {
  platform?: NodeJS.Platform | string;
  home?: string;
  exec?: (file: string, args: string[], opts?: { timeout?: number }) => ExecResult;
  /** Absolute, root-owned launcher and shell. Tests substitute stand-ins. */
  launcher?: { sandbox: string; shell: string };
  /** Test hook: replaces `fs.statSync` in the launcher trust check. */
  launcherStat?: (p: string) => StatLike;
  /** Test hook: entry limit for the project scan. */
  scanLimit?: number;
  /**
   * macOS: a python3 that is a real binary (not Apple's xcrun shim) for the call-end sweep. Default:
   * the active developer dir's. `null` forces the file-descriptor sweep.
   */
  python?: string | null;
}

const NOT_TRUSTWORTHY = "sandbox launcher is not trustworthy";
const TOO_LARGE = "project too large to check for sockets and hard links";

function defaultExec(file: string, args: string[], opts: { timeout?: number } = {}): ExecResult {
  const r = spawnSync(file, args, { encoding: "utf8", timeout: opts.timeout, maxBuffer: 64 * 1024 * 1024, env: { PATH: "/usr/bin:/bin" } });
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
const shWord = (s: string): string => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : shq(s));
const shArg = (s: string): string => (/^--[a-z0-9-]+$/.test(s) ? s : shq(s));

function removeTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true });
    return;
  } catch {}
  // A sandboxed command may have made a directory read-only; the owner can always chmod it back.
  const walk = (p: string) => {
    try {
      if (!lstatSync(p).isDirectory()) return;
      chmodSync(p, 0o700);
      for (const e of readdirSync(p)) walk(join(p, e));
    } catch {}
  };
  walk(path);
  try {
    rmSync(path, { recursive: true, force: true });
  } catch {}
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// Prints the pids (argv[3:]) whose sandbox matches a call's profile. sandbox_check is variadic:
// on arm64 macOS variadic arguments go on the stack, so the path is passed after five padding
// arguments that fill the argument registers; on x86_64 it is an ordinary fourth argument.
const SANDBOX_CHECK_SCRIPT = `
import ctypes, platform, sys
f = ctypes.CDLL("/usr/lib/libSystem.B.dylib").sandbox_check
pad = [0] * 5 if platform.machine() == "arm64" else []
f.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int] + [ctypes.c_long] * len(pad) + [ctypes.c_char_p]
f.restype = ctypes.c_int
NO_REPORT_PATH = 0x40000001
def denied(pid, op, path): return f(pid, op, NO_REPORT_PATH, *pad, path) != 0
ok, no = sys.argv[1].encode(), sys.argv[2].encode()
for arg in sys.argv[3:]:
    pid = int(arg)
    if not denied(pid, b"file-read-data", ok) and not denied(pid, b"file-write-data", ok) and denied(pid, b"file-read-data", no) and denied(pid, b"file-write-data", no):
        print(pid)
`;

interface PreparedCall {
  scratch: string;
  marker: string;
  shell: string;
  hook: BashSpawnHook;
  startedAt: number;
}

export function createShellSandbox(deps: ShellSandboxDeps = {}): ShellSandbox {
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? homedir();
  const exec = deps.exec ?? defaultExec;
  const launcher = deps.launcher ?? { sandbox: platform === "darwin" ? "/usr/bin/sandbox-exec" : "/usr/bin/bwrap", shell: "/bin/bash" };
  const stat = deps.launcherStat ?? statSync;
  const scanLimit = deps.scanLimit ?? SCAN_LIMIT;
  // macOS host-specific roots, resolved once per sandbox at the first prepare (outside the sandbox).
  let hostMac: { developerDir: string | null; openssl: { files: string[]; dirs: string[] } } | undefined;
  const macHost = () => (hostMac ??= { developerDir: developerDir({ env: process.env, exec }), openssl: opensslFiles() });
  const pythonPath = (): string | null => {
    if (deps.python !== undefined) return deps.python;
    const dev = platform === "darwin" ? macHost().developerDir : null;
    return dev && existsSync(join(dev, "usr/bin/python3")) ? join(dev, "usr/bin/python3") : null;
  };

  let cached: Capability | undefined;
  function probe(): Capability {
    if (platform === "win32") return { supported: false, reason: "Windows has no sandbox" };
    if (platform !== "darwin" && platform !== "linux") return { supported: false, reason: `No shell sandbox for ${platform}` };
    const mac = platform === "darwin";
    if (!existsSync(launcher.sandbox)) return { supported: false, reason: mac ? "sandbox-exec is unavailable" : "bubblewrap is not installed" };
    if (checkLauncher(launcher.sandbox, undefined, stat) !== null) return { supported: false, reason: NOT_TRUSTWORTHY };
    if (mac) {
      const r = exec(launcher.sandbox, ["-p", "(version 1)(allow default)", "/usr/bin/true"], { timeout: 5000 });
      return r.status === 0 ? { supported: true } : { supported: false, reason: "sandbox-exec is unavailable" };
    }
    const args = ["--unshare-all"];
    for (const d of ["/usr", "/bin", "/lib", "/lib64"]) if (existsSync(d)) args.push("--ro-bind", d, d);
    args.push("--proc", "/proc", "--dev", "/dev", "/bin/true");
    const r = exec(launcher.sandbox, args, { timeout: 5000 });
    if (r.status === 0) return { supported: true };
    const line = r.stderr.split("\n").find((l) => l.trim()) ?? "no error output";
    return { supported: false, reason: `bubblewrap cannot create a sandbox here: ${line.trim()}` };
  }

  const prepared = new Map<string, PreparedCall>();
  const decisions = new Map<string, "sandboxed" | "unsandboxed">();

  function dispose(id: string): void {
    const p = prepared.get(id);
    prepared.delete(id);
    if (p) removeTree(p.scratch);
  }

  /**
   * macOS: pi kills the process group only on cancel or timeout, so a background or setsid'd
   * descendant survives a normal exit. Finding it must not depend on anything it can change.
   *
   * Preferred sweep (python3 from the developer dir): ask the kernel, with sandbox_check, which
   * young orphans of this user are confined by THIS call's profile. A process cannot leave its
   * sandbox, so closing fds, scrubbing the environment, setsid, double forks and a changed
   * parent do not hide it. The signature is: may read and write the call's marker file in the
   * scratch dir, may not read or write /private/etc/hosts. Unsandboxed processes may do both,
   * app-sandboxed ones can do neither, and another call's processes cannot read this scratch dir.
   *
   * Fallback when no real python3 exists: a marker file descriptor (fd 63, opened by the outer
   * shell before it execs the sandbox) found with lsof, plus the environment marker, on young
   * orphans. `ps -E` hides the environment of Apple's own binaries and python closes inherited
   * fds, so a descendant that closes fd 63 and scrubs its environment escapes this fallback.
   */
  function killDescendants(callId: string, marker: string, startedAt: number): void {
    if (platform !== "darwin") return; // Linux: the pid namespace dies with bwrap
    const python = pythonPath();
    const uid = process.getuid?.();
    const envMarker = new RegExp(`(?:^|\\s)FREEPI_HIVE_CALL=${callId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=\\s|$)`);
    const window = Math.ceil((Date.now() - startedAt) / 1000) + 2;
    for (let round = 0; round < 5; round++) {
      const ps = exec("/bin/ps", ["-axo", "pid=,ppid=,uid=,etime="], { timeout: 10_000 });
      const candidates: number[] = [];
      for (const line of ps.stdout.split("\n")) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(line);
        if (!m) continue;
        const [pid, ppid, puid] = [Number(m[1]), Number(m[2]), Number(m[3])];
        const age = Number(m[4] ?? 0) * 86400 + Number(m[5] ?? 0) * 3600 + Number(m[6]) * 60 + Number(m[7]);
        // Survivors of a finished call are orphans: launchd adopted the top of each surviving tree.
        // Their children are adopted when the parent is killed, so the next round finds them.
        if (puid === uid && ppid === 1 && age <= window && pid !== process.pid) candidates.push(pid);
      }
      if (!candidates.length) return;
      const found = new Set<number>();
      if (python) {
        for (const n of exec(python, ["-c", SANDBOX_CHECK_SCRIPT, marker, "/private/etc/hosts", ...candidates.map(String)], { timeout: 15_000 }).stdout.split("\n")) {
          if (/^\d+$/.test(n.trim())) found.add(Number(n));
        }
      } else {
        const list = candidates.join(",");
        for (const n of exec("/usr/sbin/lsof", ["-a", "-p", list, "-t", "--", marker], { timeout: 10_000 }).stdout.split("\n")) {
          if (/^\d+$/.test(n.trim())) found.add(Number(n));
        }
        for (const line of exec("/bin/ps", ["-wwE", "-o", "pid=,command=", "-p", list], { timeout: 10_000 }).stdout.split("\n")) {
          const m = /^\s*(\d+)\s(.*)$/.exec(line);
          if (m && envMarker.test(m[2])) found.add(Number(m[1]));
        }
      }
      found.delete(process.pid);
      if (!found.size) return;
      for (const pid of found) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {}
      }
      sleepMs(50);
    }
  }

  return {
    enabled: false,

    capability() {
      return (cached ??= probe());
    },

    prepare(toolCallId, cwd) {
      dispose(toolCallId);
      decisions.delete(toolCallId);
      const cap = (cached ??= probe());
      if (!cap.supported) return { ready: false, reason: cap.reason };
      let project: string;
      try {
        project = realpathSync(cwd);
      } catch {
        return { ready: false, reason: "the working directory is not available" };
      }
      // The home folder or anything above it cannot be sandboxed: the whole project is
      // readable inside, so a home-as-project would expose every secret under it.
      if (isHomeOrAbove(project, home)) return { ready: false, reason: "the project is the home folder or a folder above it" };
      if (checkLauncher(launcher.sandbox, project, stat) !== null || checkLauncher(launcher.shell, project, stat) !== null) {
        return { ready: false, reason: NOT_TRUSTWORTHY };
      }
      const scan = scanProject(project, scanLimit);
      if (scan.overflow) return { ready: false, reason: TOO_LARGE };
      if (scan.unreadable.length) return { ready: false, reason: "a folder in the project cannot be read, so it cannot be checked for sockets and hard links" };

      let scratch: string | undefined;
      try {
        scratch = mkdtempSync(join(realpathSync(tmpdir()), "freepi-hive-"));
        const dir = scratch;
        mkdirSync(join(dir, "home"));
        mkdirSync(join(dir, "npm-cache"));
        const emptyFile = join(dir, "empty");
        const marker = join(dir, "call.fd");
        writeFileSync(emptyFile, "", { mode: 0o444 });
        const roots = toolchainRoots(home);
        const mac = platform === "darwin";
        const host = mac ? macHost() : undefined;
        /** The sandbox command line for one scan of the project. */
        const assemble = (scan: ProjectScan, cwdReal: string): string => {
          if (mac) {
            const profile = buildMacProfile({
              project,
              scratch: dir,
              roots: [...roots, ...(host?.openssl.dirs ?? [])],
              sockets: scan.sockets,
              links: scan.links,
              nodeModules: scan.nodeModules,
              developerDir: host?.developerDir ?? undefined,
              files: host?.openssl.files,
            });
            return `${shWord(launcher.sandbox)} -p ${shq(profile)}`;
          }
          const args = buildBwrapArgs({
            project,
            cwd: cwdReal,
            scratch: dir,
            roots,
            sockets: scan.sockets,
            links: scan.links,
            secretFiles: scan.secretFiles,
            nodeModules: scan.nodeModules,
            emptyFile,
          });
          return `${shWord(launcher.sandbox)} ${args.map(shArg).join(" ")}`;
        };
        // Build now so a path the profile cannot express makes the call "not ready", not a failure at run time.
        assemble(scan, project);
        const hook: BashSpawnHook = (ctx) => {
          const cwdReal = realpathSync(ctx.cwd);
          if (!under(cwdReal, project)) throw new Error("shell sandbox: the working directory moved outside the prepared project");
          // Scan again now, as close to the spawn as this process can get: the host may have made a
          // socket or hard link since prepare(), and the approval dialog can be open for a minute.
          // The race that remains is the gap between this scan and the kernel applying the profile
          // (milliseconds), plus anything the host or another process creates while the command
          // runs. A socket or hard link made in that window is reachable, and only the next call's
          // scan covers it. Closing it fully would need a stable view of the filesystem.
          const fresh = scanProject(project, scanLimit);
          if (fresh.overflow) throw new Error(`shell sandbox: ${TOO_LARGE}`);
          if (fresh.unreadable.length) throw new Error("shell sandbox: a folder in the project cannot be read, so it cannot be checked for sockets and hard links");
          const env = sandboxEnv(ctx.env, { scratch: dir, callId: toolCallId, project, developerDir: host?.developerDir ?? undefined });
          // macOS: fd 63 is the descriptor marker (see killDescendants); opened here, outside the sandbox.
          const markerFd = mac ? `exec 63>${shq(marker)}; ` : "";
          call.startedAt = Date.now();
          return { command: `${markerFd}exec ${assemble(fresh, cwdReal)} ${shWord(launcher.shell)} -c ${shq(ctx.command)}`, cwd: ctx.cwd, env };
        };
        const call: PreparedCall = { scratch: dir, marker, shell: launcher.shell, hook, startedAt: Date.now() };
        prepared.set(toolCallId, call);
        return { ready: true };
      } catch (err) {
        if (scratch) removeTree(scratch);
        return { ready: false, reason: `Couldn't set up the command sandbox: ${sandboxCause(err)}.` };
      }
    },

    mark(toolCallId, mode) {
      if (mode === "sandboxed") {
        if (!prepared.has(toolCallId)) throw new Error(`no ready sandbox for call ${toolCallId}`);
        decisions.set(toolCallId, "sandboxed");
        return;
      }
      dispose(toolCallId); // the scratch dir is not needed outside the sandbox
      decisions.set(toolCallId, "unsandboxed");
    },

    discard(toolCallId) {
      decisions.delete(toolCallId);
      dispose(toolCallId);
    },

    take(toolCallId) {
      const mode = decisions.get(toolCallId);
      decisions.delete(toolCallId);
      if (mode === "unsandboxed") return { mode: "unsandboxed" };
      const p = prepared.get(toolCallId);
      if (mode !== "sandboxed" || !p) return { mode: "none" };
      prepared.delete(toolCallId);
      let done = false;
      return {
        mode: "sandboxed",
        shell: p.shell,
        hook: p.hook,
        finish() {
          if (done) return;
          done = true;
          try {
            killDescendants(toolCallId, p.marker, p.startedAt);
          } finally {
            removeTree(p.scratch);
          }
        },
      };
    },
  };
}

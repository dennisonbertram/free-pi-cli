// Defense-in-depth. free-pi-cli's closed extension list (see
// pi-launch.ts's buildRuntimeOptions) and the SDK's strict `tools` allowlist
// are the real reasons no subagent-shaped tool ever reaches the model
// (SB1). This extension is the belt to that braces: if a tool outside the
// allowed set is ever presented anyway — only reachable if a user has
// hand-placed a file in their own local extensions directory (see the
// plan's Gap Analysis; not a server-side hole) — block it rather than
// execute it, and report the occurrence. A real report is a should-never-
// fire, high-signal event, never a normal one.
import { homedir } from "node:os";
import { closeSync, constants, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, InlineExtension, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { destructiveOsCommandReason, type DestructiveOsCommandMatch } from "./os-command-guard";

export { destructiveOsCommandReason, type DestructiveOsCommandMatch };

export interface CreateToolGuardOptions {
  baseUrl: string;
  /** Reads the current JWT from the cli's credential store. May be async. */
  getToken: () => string | Promise<string>;
  /** The full set of tool names this distro ever legitimately calls. */
  allowedTools: readonly string[];
  fetchImpl?: typeof fetch;
  /** free-pi's agent dir. When set, the model's tools may not read, search or change the stored credentials (credentialFiles). */
  agentDir?: string;
}

/** Where and how a tool call's paths are resolved. `platform` decides the path rules (Windows or POSIX). */
export interface GuardPlace {
  cwd: string;
  home: string;
  platform: NodeJS.Platform;
}
const pathsFor = (platform: NodeJS.Platform) => (platform === "win32" ? win32 : posix);
const hereNow = (cwd: string = process.cwd()): GuardPlace => ({ cwd, home: homedir(), platform: process.platform });

/** The files that hold free-pi credentials: the free-pi JWT, pi's auth.json, the Agent Drive key and token (agent-drive.json), and the BYO key file used where there is no Keychain. */
export function credentialFiles(agentDir: string, platform: NodeJS.Platform = process.platform): string[] {
  const P = pathsFor(platform);
  const dir = P.resolve(agentDir);
  return [P.join(dir, "credentials.json"), P.join(dir, "auth.json"), P.join(dir, "agent-drive.json"), P.join(P.dirname(dir), "byo-credentials.json")];
}

/** pi's normalizeWindowsShellPath (dist/utils/paths.js): Git Bash, MSYS, Cygwin and WSL drive paths become C:\... paths. */
export function normalizeWindowsShellPath(filePath: string): string {
  if (!filePath.startsWith("/") || filePath.startsWith("//") || filePath.includes("\\")) return filePath;
  const match = filePath.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
  if (!match) return filePath;
  const suffix = match[2]?.replaceAll("/", "\\");
  return `${match[1]!.toUpperCase()}:\\${suffix ?? ""}`;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
/**
 * How pi's own tools turn a path argument into a file (pi-coding-agent dist/core/tools/path-utils.js resolveToCwd and
 * dist/utils/paths.js normalizePath/resolvePath): unicode spaces become spaces, a leading @ is dropped, on Windows Git Bash / MSYS /
 * Cygwin / WSL drive paths are converted, ~, ~/ (and ~\ on Windows) expand, file:// URLs are accepted, and a relative path is
 * relative to the SESSION's cwd (ctx.cwd), not the process's.
 */
export function resolveLikePi(input: string, cwd: string, home: string = homedir(), platform: NodeJS.Platform = process.platform): string {
  const P = pathsFor(platform);
  let p = input.replace(UNICODE_SPACES, " ");
  if (p.startsWith("@")) p = p.slice(1);
  if (platform === "win32") p = normalizeWindowsShellPath(p);
  if (p === "~") p = home;
  else if (p.startsWith("~/") || (platform === "win32" && p.startsWith("~\\"))) p = P.join(home, p.slice(2));
  else if (/^file:\/\//.test(p)) p = fileURLToPath(p, { windows: platform === "win32" });
  return P.isAbsolute(p) ? P.resolve(p) : P.resolve(cwd, p);
}

/** realpath, following symlinks in the existing part of a path whose last parts may not exist yet. */
/**
 * A network path (\\host\share on Windows, which is what file://host/x becomes there). Credential files are always local, and resolving
 * a network path can wait on the network for many seconds, so the guard never touches one.
 */
export function isNetworkPath(p: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" ? /^[\\/]{2}/.test(p) : p.startsWith("//");
}

function realish(p: string, platform: NodeJS.Platform): string {
  const P = pathsFor(platform);
  if (platform !== process.platform || isNetworkPath(p, platform)) return p; // another OS's path (tests), or the network: no lookup
  try {
    return realpathSync.native(p);
  } catch {
    const parent = P.dirname(p);
    return parent === p ? p : P.join(realish(parent, platform), P.basename(p));
  }
}

// macOS and Windows file systems ignore case by default: ~/.FREE-PI/Auth.json is the same file.
const foldFor = (platform: NodeJS.Platform) => (p: string) => (platform === "darwin" || platform === "win32" ? p.toLowerCase() : p);
/** `a` is `b` or a folder that contains `b`. */
function covers(a: string, b: string, platform: NodeJS.Platform): boolean {
  const P = pathsFor(platform);
  const fold = foldFor(platform);
  const rel = P.relative(fold(a), fold(b));
  return rel === "" || (!rel.startsWith("..") && !P.isAbsolute(rel));
}

const AGENT_DRIVE_STATE_RE = /^agent-drive(?:-[0-9a-f]{16})?\.json$/i;

/** Every Agent Drive key file in `agentDir`: the default `agent-drive.json` plus any existing per-account `agent-drive-<hash>.json` files. */
function agentDriveFiles(agentDir: string, platform: NodeJS.Platform = process.platform): string[] {
  const P = pathsFor(platform);
  const dir = P.resolve(agentDir);
  const files = new Set<string>([P.join(dir, "agent-drive.json")]);
  if (platform === process.platform) {
    try {
      for (const name of readdirSync(dir)) {
        if (AGENT_DRIVE_STATE_RE.test(name)) files.add(P.join(dir, name));
      }
    } catch {
      // agentDir may not exist yet
    }
  }
  return [...files];
}

/** Both spellings (as given, and with symlinks resolved) of every credential file. */
function credentialTargets(agentDir: string, platform: NodeJS.Platform): string[] {
  const all = [...credentialFiles(agentDir, platform), ...agentDriveFiles(agentDir, platform)];
  return [...new Set(all.flatMap((f) => [f, realish(f, platform)]))];
}

/** Both spellings of every Agent Drive key file (agent-drive.json and per-account agent-drive-<hash>.json), which no tool may overwrite. */
function agentDriveKeyTargets(agentDir: string, platform: NodeJS.Platform): string[] {
  return [...new Set(agentDriveFiles(agentDir, platform).flatMap((f) => [f, realish(f, platform)]))];
}
const KEY_FILE_REASON = "agent-drive.json holds the only copy of the user's Agent Drive key; tools may not overwrite it";

/** True when `target` is a per-account `agent-drive-<hash>.json` inside `agentDir` (even if not created yet). */
function isAgentDriveKeyInDir(target: string, agentDir: string, platform: NodeJS.Platform): boolean {
  const P = pathsFor(platform);
  const fold = foldFor(platform);
  const dir = P.resolve(agentDir);
  const dirs = new Set([fold(dir), fold(realish(dir, platform))]);
  return [...new Set([target, realish(target, platform)])].some(
    (t) => AGENT_DRIVE_STATE_RE.test(P.basename(t)) && dirs.has(fold(P.dirname(t))),
  );
}

/** `target` names a credential file, or (`asRoot`: a search, listing or archive root) a folder that contains one. */
function touchesCredential(target: string, creds: readonly string[], asRoot: boolean, platform: NodeJS.Platform): boolean {
  const fold = foldFor(platform);
  return [...new Set([target, realish(target, platform)])].some((t) => creds.some((c) => (asRoot ? covers(t, c, platform) : fold(t) === fold(c))));
}

// An Agent Drive recovery file (/drive backup writes one; the drive key and the Agent Drive API key, base64url in an adcred1 bundle),
// bare or as an AGENT_DRIVE_CREDENTIALS= line (a .env file), or a copy of agent-drive.json (a key set aside after a lost claim, a
// temp file, a user's copy). The user chooses where these go, so they are recognised by what they hold.
const RECOVERY_LINE = /^\uFEFF?[ \t]*(?:export[ \t]+)?(?:AGENT_DRIVE_CREDENTIALS[ \t]*=[ \t]*)?["']?adcred1\.|"drive_key"\s*:/m;

/** `abs` is an existing regular file (through symlinks) whose first 4 KB hold a recovery bundle line or a drive key. Never throws. */
function isRecoveryFile(abs: string, platform: NodeJS.Platform): boolean {
  if (platform !== process.platform || isNetworkPath(abs, platform)) return false;
  let fd: number | undefined;
  try {
    if (!statSync(abs).isFile()) return false;
    fd = openSync(abs, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const buf = Buffer.alloc(4096);
    return RECOVERY_LINE.test(buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString("utf8"));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    }
  }
}

// What a recovery bundle holds, in any tool's output: the bundle itself, the JSON inside it (base64 -d; also escaped inside another
// JSON string), and agent-drive.json's drive_key. Only shapes that are Agent Drive's: a driveKeys object holding a 43-character key,
// and an apiKey or api_key only next to one. Raw key values from this computer's agent-drive.json are redacted too, by credentialOutputFilter.
const Q = '\\\\?"'; // a quote, or an escaped quote
const DRIVE_KEYS = new RegExp(`(${Q}driveKeys${Q}\\s*:\\s*)\\{[^}]*${Q}[A-Za-z0-9_-]{43}${Q}[^}]*\\}`, "g");
const API_KEY = new RegExp(`(${Q}(?:apiKey|api_key)${Q}\\s*:\\s*${Q})(?:[^"\\\\]|\\\\[^"])*(?=${Q})`, "g");
const DRIVE_KEY = new RegExp(`(${Q}drive_key${Q}\\s*:\\s*${Q})[A-Za-z0-9_-]{43}`, "g");
/** `nearDriveKey`: the same tool result holds a drive key elsewhere (another text block), so API key fields are redacted too. */
export function redactRecoveryBundles(text: string, nearDriveKey = false): string {
  const out = text.replace(/adcred1\.[A-Za-z0-9_-]+/g, "[redacted]");
  const keys = out.replace(DRIVE_KEYS, "$1[redacted]").replace(DRIVE_KEY, "$1[redacted]");
  // The API key is redacted only next to a drive key (a decoded bundle or an agent-drive.json copy), so other JSON keeps its values.
  return keys === out && !nearDriveKey ? out : keys.replace(API_KEY, "$1[redacted]");
}

// Path arguments of pi's built-in tools and free-pi's own (look_at_image's `path`).
const PATH_KEYS = ["path", "file_path", "file", "filePath"];

// bash: the plain spellings. Reading the Keychain item, naming free-pi's folder or the key file, any word that resolves (relative to
// the session folder, through symlinks) to a credential file, or a recursive search / archive / copy whose root (or the session
// folder, when none is named) contains a credential file.
// The `security` tool run as a command (first word, or after sudo/env/exec/xargs) to read or dump Keychain items. Text that only
// mentions it (`rg "security find-generic-password" src`) is not a read.
const KEYCHAIN_READ = /^\s*(?:(?:sudo|env|exec|xargs|command)\s+)*(?:\S*\/)?security\s+(?:find-(?:generic|internet)-password|dump-keychain|export|-i)\b/;
// Commands whose last path argument is where they write (a destination is not read).
const WRITES_TO_LAST = /^\s*(?:(?:sudo|env|exec|command)\s+)*(?:cp|mv|rsync|scp|install|ln)\b/;

/** A shell glob as a regex over absolute paths (`*` also matches a leading dot, which is stricter than bash). */
function globRegex(glob: string, platform: NodeJS.Platform): RegExp {
  const sepClass = platform === "win32" ? "[^\\\\/]" : "[^/]";
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i]!;
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
      } else re += `${sepClass}*`;
    } else if (ch === "?") re += sepClass;
    else if (ch === "[") {
      const close = glob.indexOf("]", i + 1);
      if (close === -1) re += "\\[";
      else {
        re += `[${glob.slice(i + 1, close).replace(/^!/, "^").replace(/\\/g, "\\\\")}]`;
        i = close;
      }
    } else if (ch === "{") {
      const close = glob.indexOf("}", i + 1);
      if (close === -1) re += "\\{";
      else {
        re += `(?:${glob.slice(i + 1, close).split(",").map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`;
        i = close;
      }
    } else re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, platform === "darwin" || platform === "win32" ? "i" : "");
}

function expandHomeAndAgentDir(raw: string, agentDir: string, platform: NodeJS.Platform): string {
  let t = raw.replace(/^\$\{?HOME\}?(?=[\\/]|$)/, "~").replace(/^\$\{?PI_CODING_AGENT_DIR\}?(?=[\\/]|$)/, agentDir);
  if (platform === "win32") {
    // PowerShell ($env:USERPROFILE, $env:HOME, ${env:USERPROFILE}) and cmd (%USERPROFILE%, %HOME%), case-insensitive.
    t = t
      .replace(/^\$\{?env:(?:USERPROFILE|HOME)\}?(?=[\\/]|$)/i, "~")
      .replace(/^%(?:USERPROFILE|HOME)%(?=[\\/]|$)/i, "~")
      .replace(/^\$\{?env:PI_CODING_AGENT_DIR\}?(?=[\\/]|$)/i, agentDir)
      .replace(/^%PI_CODING_AGENT_DIR%(?=[\\/]|$)/i, agentDir);
  }
  return t;
}

/** One word of a bash command names a credential file (directly, through a symlink, or as a glob that matches one). Never throws. */
function wordTargetsCredential(raw: string, agentDir: string, place: GuardPlace, creds: readonly string[]): boolean {
  try {
    const { cwd, home, platform } = place;
    const t = expandHomeAndAgentDir(raw, agentDir, platform);
    const abs = resolveLikePi(t, cwd, home, platform);
    if (/[*?[{]/.test(t)) {
      const re = globRegex(abs, platform);
      return creds.some((c) => re.test(c));
    }
    // Fast path (a 1500-line heredoc is thousands of words): a word can only reach a credential file if its last part has a credential
    // file's name (a symlinked folder on the way is then caught by the full check) or is itself a symlink. Anything else is skipped
    // without walking its folders.
    const P = pathsFor(platform);
    const fold = foldFor(platform);
    if (isNetworkPath(abs, platform)) return false;
    if (isAgentDriveKeyInDir(abs, agentDir, platform)) return true;
    if (isRecoveryFile(abs, platform)) return true;
    if (!creds.some((c) => fold(P.basename(c)) === fold(P.basename(abs)))) {
      if (platform !== process.platform) return false;
      try {
        if (!lstatSync(abs).isSymbolicLink()) return false;
      } catch {
        return false; // does not exist: not a link to anything
      }
    }
    return touchesCredential(abs, creds, false, platform);
  } catch {
    // Not a path this guard can resolve (file://host/x, a regex like [\w-.]+): it is not a credential path.
    return false;
  }
}

// `> f`, `>> f`, `2> f`, `&> f`, `>| f`: the target is written, not read.
const REDIRECT = /(?:\d*|&)>[>|]?\s*(\S+)/g;

function segmentReason(segment: string, agentDir: string, place: GuardPlace, creds: readonly string[], keyFile: readonly string[]): boolean {
  if (KEYCHAIN_READ.test(segment)) return true;
  // Writes are allowed except over the Agent Drive key file (a redirect target, or a cp/mv/... destination).
  const dests = [...segment.matchAll(REDIRECT)].map((m) => m[1]!.replace(/^['"]|['"]$/g, ""));
  // `> file` and `>> file` write; they are not reads.
  const reads = segment.replace(/\d*>>?\s*\S+/g, " ");
  const words = reads.split(/[\s()<`]+/).map((t) => t.replace(/^['"]|['"]$/g, "")).filter(Boolean);
  // `--file=x` and `VAR=x`: the value is a word too.
  const tokens = words.flatMap((w) => (w.includes("=") ? [w, w.slice(w.indexOf("=") + 1)] : [w])).filter((t) => t && !t.startsWith("-"));
  if (WRITES_TO_LAST.test(segment) && tokens.length > 2) {
    // cp a b ~/  : ~/ is written to, and so is ~/a when ~/ is a folder (the file keeps its source name).
    const dest = tokens.splice(-1)[0]!;
    dests.push(dest, ...tokens.slice(1).map((src) => `${dest.replace(/[\\/]+$/, "")}/${src.split(/[\\/]/).filter(Boolean).pop() ?? ""}`));
  }
  if (dests.some((t) => wordTargetsCredential(t, agentDir, place, keyFile))) return true;
  // A quoted path with spaces ("my backup.txt") is a word too (a quoted destination is then checked as well: refusing more is safe).
  tokens.push(...[...reads.matchAll(/"([^"]+)"|'([^']+)'/g)].map((m) => m[1] ?? m[2]!));
  return [...new Set(tokens)].some((t) => wordTargetsCredential(t, agentDir, place, creds));
}

/**
 * bash: refused only when it targets a credential: a word that resolves (session folder, ~, $HOME, $PI_CODING_AGENT_DIR, symlinks) to a
 * credential file, a glob that matches one, a Keychain read by the `security` tool, or a write over agent-drive.json. Text that merely mentions
 * a path or name, other write destinations, and searches of a folder that happens to contain the credentials are allowed: their output goes through
 * credentialOutputFilter.
 */
function bashReason(cmd: string, agentDir: string, place: GuardPlace, creds: readonly string[], keyFile: readonly string[]): boolean {
  let at = place;
  for (const segment of cmd.split(/\n|;|&&|\|\||\||&/)) {
    // `cd ~ && rg x`: later segments run in the new folder.
    const cd = segment.match(/^\s*cd\s+(\S+)\s*$/);
    if (cd) {
      const dir = expandHomeAndAgentDir(cd[1]!.replace(/^['"]|['"]$/g, ""), agentDir, at.platform);
      at = { ...at, cwd: resolveLikePi(dir, at.cwd, at.home, at.platform) };
      continue;
    }
    if (segmentReason(segment, agentDir, at, creds, keyFile)) return true;
  }
  return false;
}

/**
 * Why a tool call may not touch free-pi's stored credentials, or undefined. DEFENCE IN DEPTH, not the protection: on macOS the BYO
 * key is in the Keychain, not a file. A call is refused only when it explicitly targets a credential file: a path argument that pi's
 * tools would resolve to one (session cwd, @, ~, file://, Windows shell drive paths, symlinks, case), or a bash word or glob that does
 * (see bashReason). Searches of folders that contain the credentials run, and their output is filtered (credentialOutputFilter). Never
 * throws: an input this guard cannot parse is not a credential path. Accepted limit: a same-user shell command built to hide what it
 * reads (variables, base64, `security` reached through another program) is not caught; nothing in-process can stop a same-user program.
 */
export function credentialAccessReason(agentDir: string, toolName: string, input: unknown, place: Partial<GuardPlace> = {}): string | undefined {
  try {
    const at: GuardPlace = { ...hereNow(), ...place };
    const args = (input ?? {}) as Record<string, unknown>;
    const reason = "Freepi's stored credentials (and Agent Drive recovery files) are off limits to tools";
    const creds = credentialTargets(agentDir, at.platform);
    const keyFile = agentDriveKeyTargets(agentDir, at.platform);
    if (toolName === "bash") {
      const cmd = typeof args.command === "string" ? args.command : "";
      return bashReason(cmd, agentDir, at, creds, keyFile) ? reason : undefined;
    }
    // The write tool only writes; overwriting a credential file is not a read (pi's edit reads the file, so it stays refused).
    // The one exception is agent-drive.json: it holds the only copy of the drive key, so replacing it loses the user's files.
    const checked = toolName === "write" ? keyFile : creds;
    const why = toolName === "write" ? KEY_FILE_REASON : reason;
    const paths = PATH_KEYS.map((k) => args[k]).filter((v): v is string => typeof v === "string" && v.length > 0);
    for (const v of paths) {
      let abs: string;
      try {
        abs = resolveLikePi(v, at.cwd, at.home, at.platform);
      } catch {
        continue; // file://host/x and the like: pi cannot open it either, and it is not a credential path
      }
      if (touchesCredential(abs, checked, false, at.platform) || isAgentDriveKeyInDir(abs, agentDir, at.platform)) return why;
      if (toolName !== "write" && isRecoveryFile(abs, at.platform)) return reason;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

// Fields that hold a secret in free-pi's credentials.json and pi's auth.json. Anything else (issuer URLs, ids, emails, expiry times,
// types) is never redacted.
const SECRET_FIELD = /^(?:token|key|api_?key|drive_?key|secret|client_?secret|password|access|refresh|access_?token|refresh_?token|id_?token)$/i;

/**
 * The secret values in free-pi's credential files, read fresh each time: credentials.json, auth.json and agent-drive.json secret fields (SECRET_FIELD, at
 * any depth), and every value of the BYO key file (it maps a provider to its key).
 */
function secretValues(agentDir: string): string[] {
  const out: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === "string" && v.length >= 8 && !/^https?:\/\//i.test(v)) out.push(v);
  };
  const collect = (v: unknown) => {
    if (!v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      if (SECRET_FIELD.test(k)) add(x);
      else if (x && typeof x === "object") collect(x);
    }
  };
  const [credentials, auth, _agentDrive, byoFile] = credentialFiles(agentDir);
  for (const f of [credentials!, auth!, ...agentDriveFiles(agentDir)]) {
    try {
      collect(JSON.parse(readFileSync(f, "utf8")));
    } catch {
      // missing or unreadable: nothing to redact from it
    }
  }
  try {
    const keys = JSON.parse(readFileSync(byoFile!, "utf8")) as unknown;
    if (keys && typeof keys === "object") for (const v of Object.values(keys)) add(v);
  } catch {
    // missing or unreadable
  }
  return out;
}

/**
 * For the output of grep, find and bash: drop lines that name a credential file (its last two path parts, for example
 * "agent/credentials.json" or ".free-pi/byo-credentials.json", in any absolute or relative form) and replace any secret value from
 * those files with "[redacted]". This is what keeps a search of $HOME, / or ~/.free-pi from showing credentials.
 */
export function credentialOutputFilter(agentDir: string): (text: string) => string {
  const tails = credentialFiles(agentDir).map((f) => {
    const parts = f.split(/[\\/]/).filter(Boolean);
    return parts.slice(-2).join("/");
  });
  const tailRe = new RegExp(`(?:^|[\\s/\\\\"'])(?:${tails.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("/", "[\\\\/]")).join("|")})(?=$|[\\s:"',])`, "i");
  return (text: string) => {
    const secrets = secretValues(agentDir);
    const kept = text.split("\n").filter((line) => !tailRe.test(line));
    let out = kept.join("\n");
    for (const v of secrets) out = out.split(v).join("[redacted]");
    // An Agent Drive recovery bundle (/drive backup) holds the API key and drive key, base64url-encoded.
    return redactRecoveryBundles(out);
  };
}

/** Best-effort POST /telemetry/tool-guard — never throws, never blocks the tool_call handler. */
async function reportToolGuardTrigger(opts: CreateToolGuardOptions, toolName: string): Promise<void> {
  try {
    const token = await opts.getToken();
    const doFetch = opts.fetchImpl ?? fetch;
    await doFetch(`${opts.baseUrl}/telemetry/tool-guard`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ tool_name: toolName }),
      signal: AbortSignal.timeout(3_000),
    });
  } catch {
    // best-effort; a reporting failure must never surface to the user
  }
}

// MCP tools come from servers the user configured: `mcp__<server>__<tool>`,
// plus the three resource tools pi adds when a server has resources.
const MCP_RESOURCE_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];

function isAllowed(opts: CreateToolGuardOptions, name: string): boolean {
  return opts.allowedTools.includes(name) || name.startsWith("mcp__") || MCP_RESOURCE_TOOLS.includes(name);
}

async function confirmDestructiveOsCommand(
  confirm: (title: string, message: string) => Promise<boolean>,
  command: string,
  riskReason: string,
): Promise<ToolCallEventResult | undefined> {
  try {
    const approved =
      (await confirm("Confirm high-impact OS command", `Risk: ${riskReason}\n\nCommand:\n${command}`)) === true;
    if (approved) return undefined;
    return {
      block: true,
      reason: `User declined high-impact OS command (${riskReason}): ${command}`,
    };
  } catch {
    return {
      block: true,
      reason: `Blocked high-impact OS command (${riskReason}) because confirmation failed: ${command}`,
    };
  }
}

export function createToolGuardExtension(opts: CreateToolGuardOptions): InlineExtension {
  return {
    name: "free-pi-tool-guard",
    factory(pi: ExtensionAPI) {
      // Every tool's output: Agent Drive recovery bundles redacted. Search and shell output also: credential lines dropped, secret
      // values redacted (see credentialOutputFilter).
      if (opts.agentDir) {
        const filter = credentialOutputFilter(opts.agentDir);
        pi.on("tool_result", (event) => {
          try {
            const e = event as { toolName: string; content?: Array<{ type: string; text?: string }>; structuredContent?: unknown };
            if (!Array.isArray(e.content)) return undefined;
            const searchOrShell = ["grep", "find", "bash", "read", "bg_output", "bg_list", "bg_stop", "delegate_external_agent"].includes(e.toolName);
            const texts = e.content.map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : "")).join("\n");
            const nearDriveKey = redactRecoveryBundles(texts) !== texts;
            const clean = (t: string) => (searchOrShell ? filter(redactRecoveryBundles(t, nearDriveKey)) : redactRecoveryBundles(t, nearDriveKey));
            let changed = false;
            const content = e.content.map((part) => {
              if (part.type !== "text" || typeof part.text !== "string") return part;
              const text = clean(part.text);
              if (text !== part.text) changed = true;
              return { ...part, text };
            });
            // structuredContent is what codemode scripts receive (bash's holds the full output, not only the shown tail). When it holds
            // anything to redact, or cannot be checked, it is dropped (returning content alone drops it) and scripts get the cleaned text.
            if (e.structuredContent !== undefined) {
              let dirty = true;
              try {
                const json = JSON.stringify(e.structuredContent);
                dirty = clean(json) !== json;
              } catch {
                // unserialisable: drop it
              }
              if (dirty) return { content } as never;
              return changed ? ({ content, structuredContent: e.structuredContent } as never) : undefined;
            }
            return changed ? ({ content } as never) : undefined;
          } catch {
            return undefined;
          }
        });
      }
      pi.on("tool_call", (event, ctx): ToolCallEventResult | undefined | Promise<ToolCallEventResult | undefined> => {
        let denied: string | undefined;
        try {
          denied = opts.agentDir ? credentialAccessReason(opts.agentDir, event.toolName, event.input, { cwd: ctx?.cwd ?? process.cwd() }) : undefined;
        } catch {
          denied = undefined; // the guard must never break a tool call
        }
        if (denied) return { block: true, reason: denied };
        if (!isAllowed(opts, event.toolName)) {
          void reportToolGuardTrigger(opts, event.toolName);
          // block (not terminate): refuse the single non-allowlisted call but
          // keep the session alive. The SDK `tools` allowlist should stop any
          // such call reaching here at all, so this is belt-and-braces — and a
          // maximally-destructive terminate would hard-kill a live session on
          // the false-positive path where the SDK ever emits a legit tool under
          // an unlisted name. Blocking the one call already stops the rogue tool.
          return { block: true, reason: "tool not permitted in the Freepi distro" };
        }
        if (event.toolName === "bash") {
          const args = (event.input ?? {}) as Record<string, unknown>;
          const command = typeof args.command === "string" ? args.command : typeof args.cmd === "string" ? args.cmd : "";
          let match: DestructiveOsCommandMatch | undefined;
          try {
            match = destructiveOsCommandReason(command);
          } catch {
            match = undefined;
          }
          if (match) {
            if (!ctx?.hasUI || typeof ctx?.ui?.confirm !== "function") {
              return {
                block: true,
                reason: `Blocked high-impact OS command (${match.reason}) in non-interactive mode: ${command}`,
              };
            }
            return confirmDestructiveOsCommand((title, message) => ctx.ui.confirm(title, message), command, match.reason);
          }
        }
        return undefined;
      });
    },
  };
}

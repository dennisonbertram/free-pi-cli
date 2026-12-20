// Hive risky-action gate ("Risky-action gate"). Once a guest prompt has entered a session, every tool
// call in it passes through decideToolCall() and gets one of three answers:
// allow, deny (blocked with no dialog), or ask (the host decides).
//
// Pure apart from filesystem reads (realpath, directory scan) and the injected
// classifier. hive.ts owns the dialog. Precedence, first match wins:
//   1 nested call -> ask    2 unknown tool -> deny    3 hard deny / containment (a search that merely may reach a secret asks)
//   4 safe -> allow         5 always-ask tools        6 bash always asks (Jev is advice); write/edit to an
//   agent-instruction or host-run file always asks; classify the remaining write/edit
import { ASK_USER_TOOL_NAME } from "./choice-tool";
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { HiveClassifyResponseSchema } from "@freepi/shared";
import { BG_TOOL_NAMES } from "./bg-shell";
import { BUY_TOOL_NAME } from "./buy-tool";
import { SEND_MESSAGE_TOOL, SUBAGENT_TOOL } from "./subagents";
import { DELEGATE_EXTERNAL_AGENT_TOOL } from "./external-agents";
import { DOCS_TOOL_NAME } from "./docs-tool";
import { FUSION_PLAN_TOOL } from "./fusion";
import { TODO_TOOL_NAME } from "./todo-tool";
import { USAGE_TOOL_NAME } from "./usage-tool";
import { DOCS_LOOKUP_TOOL_NAME, WEB_SEARCH_TOOL_NAME } from "./web-tools";
import { STACK_TOOL_NAME } from "./stack-tool";
import { SECRET_NAME_PATTERNS } from "./shell-sandbox";

export type GuardDecision =
  | { action: "allow" }
  | { action: "deny"; reason: string }
  | { action: "ask"; reason: string; summary: string };

export interface GuardEvent {
  toolName: string;
  input: Record<string, unknown>;
  /** Set when another tool (for example a codemode script) made this call. */
  parentToolCallId?: string;
}

export type Classify = (
  tool: "bash" | "write" | "edit",
  input: Record<string, unknown>,
) => Promise<{ decision: "allow" | "ask"; reason: string }>;

export interface GuardOptions {
  cwd: string;
  /** Defaults to the user's home. Tests inject a fake one. */
  home?: string;
  /** Every tool name the distro ships (ALLOWED_TOOL_NAMES); MCP names are recognized by shape. */
  knownTools: readonly string[];
  classify: Classify;
  /** Defaults to process.platform. Tests inject "win32" to cover pi's Windows path rules. */
  platform?: string;
  /** Test seam: entry limit for the project scan for protected-name links (default 20,000). */
  scanLimit?: number;
}

/** Input longer than this is never sent to the classifier: a truncated view cannot authorize anything. */
export const GUARD_INPUT_LIMIT = 1500;
const CLASSIFY_TIMEOUT_MS = 2_500;
const SCAN_LIMIT = 20_000;

const MCP_RESOURCE_TOOLS = ["list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"];
const PATH_TOOLS = ["read", "write", "edit", "grep", "find", "ls"];
// ask_user never opens a dialog in a room: the tool itself returns the no-answer line there.
const SAFE_TOOLS = [TODO_TOOL_NAME, USAGE_TOOL_NAME, DOCS_TOOL_NAME, ASK_USER_TOOL_NAME];
const SAFE_READ_TOOLS = ["read", "grep", "find", "ls"];
// web tools are not SAFE: a guest could spend the host's allowance and send session text out in a query.
// freepi_stack is not SAFE either: report calls spend the host's premium credits ($0.10 each).
const ALWAYS_ASK = ["codemode", "tool_search", "find_skill", FUSION_PLAN_TOOL, WEB_SEARCH_TOOL_NAME, DOCS_LOOKUP_TOOL_NAME, STACK_TOOL_NAME, ...BG_TOOL_NAMES];
const CLASSIFIED = ["bash", "write", "edit"] as const;

// The same names the shell sandbox masks, case-insensitive: macOS and Windows volumes are.
const SECRET_BASENAME = SECRET_NAME_PATTERNS.map((p) => new RegExp(`^(?:${p})$`, "i"));
const SECRET_HOME_DIRS = [".ssh", ".aws", join(".config", "freepi"), ".free-pi"];
// The same secrets, as they appear inside a shell command.
const SECRET_IN_TEXT =
  /(?:^|[\s"'=:/\\])\.env(?:\.[\w.-]+)?(?=$|[\s"';|&)])|\.pem\b|\bid_(?:rsa|dsa|ecdsa|ed25519)|\.ssh\b|\.aws\b|\.config[\\/]freepi|\.free-pi\b/;
const BASH_DENY: Array<[RegExp, string]> = [
  [/\brm\s+(?:-\S+\s+)*(?:\/|~|\$HOME)\*?(?:\s|$)/, "destructive command"],
  [/(?:^|[\s;&|(])sudo\b/, "privileged command"],
  [/\bgit\s+(?:-\S+\s+)*push\b/, "git push"],
  [/\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/, "pipes a download into a shell"],
  [SECRET_IN_TEXT, "touches a secret path"],
];

// Files a later process reads as instructions or runs on the host. Names come from pi 1.2.0's loader
// (core/resource-loader.js:116) plus the usual host-run files. Case-insensitive: macOS and Windows volumes are.
const INSTRUCTION_OR_HOST_RUN_NAMES = ["agents.override.md", "agents.md", "claude.md", "package.json", "makefile", ".envrc"];
function protectedByName(rel: string): boolean {
  const segs = rel.split(sep).map((x) => x.toLowerCase());
  if (INSTRUCTION_OR_HOST_RUN_NAMES.includes(segs[segs.length - 1]!)) return true;
  if (segs.includes(".pi") || segs.includes(".agents")) return true;
  return segs.some(
    (seg, i) => (seg === ".github" && segs[i + 1] === "workflows") || (seg === ".git" && (segs[i + 1] === "hooks" || (segs[i + 1] === "config" && i + 2 === segs.length))),
  );
}

/**
 * Where protected-name symlinks anywhere in the project point, resolved lexically with readlink so a link whose
 * target does not exist yet still counts (creating the target would create the instruction file). Not followed
 * into node_modules or .git (the two protected .git entries are checked directly). null: too big to scan.
 */
function protectedLinkTargets(root: string, limit: number): string[] | null {
  const out: string[] = [];
  const note = (link: string) => {
    let target: string;
    try {
      target = resolve(dirname(link), readlinkSync(link));
    } catch {
      return;
    }
    out.push(target);
    const real = realpathDeepest(target);
    if (real !== null) out.push(real);
  };
  for (const entry of [".git/hooks", ".git/config"]) {
    const link = join(root, entry);
    try {
      if (lstatSync(link).isSymbolicLink()) note(link);
    } catch {
      // absent
    }
  }
  const queue = [root];
  let seen = 0;
  while (queue.length > 0) {
    const dir = queue.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++seen > limit) return null;
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        if (protectedByName(relative(root, path))) note(path);
      } else if (entry.isDirectory() && entry.name !== "node_modules" && entry.name !== ".git") {
        queue.push(path);
      }
    }
  }
  return out;
}

/** Does a write to `raw` reach an agent-instruction or host-run file? Checks the requested path, its realpath, and links to it. */
function isInstructionOrHostRun(raw: string, opts: GuardOptions, home: string): boolean {
  let lexical: string;
  try {
    lexical = resolveLikePi(raw, opts.cwd, home, opts.platform ?? process.platform);
  } catch {
    return true;
  }
  const root = realpathDeepest(opts.cwd) ?? opts.cwd;
  const real = realpathDeepest(lexical);
  if (protectedByName(relative(opts.cwd, lexical)) || (real !== null && protectedByName(relative(root, real)))) return true;
  // The file may be reached through a link kept under a protected name (.pi -> resources, docs/CLAUDE.md -> notes.md).
  const targets = protectedLinkTargets(root, opts.scanLimit ?? SCAN_LIMIT);
  if (targets === null) return true;
  return targets.some((t) => isInside(t, lexical) || (real !== null && isInside(t, real)));
}

const deny = (reason: string): GuardDecision => ({ action: "deny", reason });

function pathOf(input: Record<string, unknown>): string | undefined {
  for (const key of ["path", "file_path", "file"]) if (typeof input[key] === "string") return input[key] as string;
  return undefined;
}

function summarize(tool: string, input: Record<string, unknown>): string {
  const text = tool === "bash" ? String(input.command ?? "") : (pathOf(input) ?? JSON.stringify(input));
  return `${tool}: ${text.length > 400 ? `${text.slice(0, 400)}...` : text}`;
}

/**
 * Resolve the way pi's tools do (pi 1.2.0 utils/paths.js normalizePath/resolvePath, which the
 * SDK does not export): strip a leading @, expand ~ (and ~\\ on Windows), convert Git Bash style
 * drive paths on Windows, accept file:// URLs, then resolve against cwd.
 */
function resolveLikePi(raw: string, cwd: string, home: string, platform: string): string {
  let p = raw.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ");
  if (p.startsWith("@")) p = p.slice(1);
  if (platform === "win32" && p.startsWith("/") && !p.startsWith("//") && !p.includes("\\")) {
    const m = p.match(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i);
    if (m) p = `${m[1]!.toUpperCase()}:\\${m[2]?.replaceAll("/", "\\") ?? ""}`;
  }
  if (p === "~") p = home;
  else if (p.startsWith("~/") || (platform === "win32" && p.startsWith("~\\"))) p = join(home, p.slice(2));
  if (/^file:\/\//.test(p)) p = fileURLToPath(p);
  return resolve(cwd, p);
}

/** realpath of the deepest existing ancestor, plus the not-yet-existing rest. null when a dangling symlink is in the way. */
function realpathDeepest(p: string): string | null {
  let current = p;
  const rest: string[] = [];
  for (;;) {
    try {
      return join(realpathSync(current), ...rest.reverse());
    } catch {
      try {
        lstatSync(current); // exists but cannot resolve: a dangling symlink could be written through
        return null;
      } catch {
        // really absent: look one level up
      }
    }
    const parent = dirname(current);
    if (parent === current) return null;
    rest.push(basename(current));
    current = parent;
  }
}

function isInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function isSecret(target: string, home: string): boolean {
  if (SECRET_BASENAME.some((re) => re.test(basename(target)))) return true;
  return SECRET_HOME_DIRS.some((dir) => {
    const lexical = join(home, dir);
    return isInside(lexical, target) || isInside(realpathDeepest(lexical) ?? lexical, target);
  });
}

/** The secret basename a link resolves to, else null. A dangling link's raw target counts: a write could create it. */
function linkSecretName(link: string): string | null {
  let name: string;
  try {
    name = basename(realpathSync(link));
  } catch {
    try {
      name = basename(readlinkSync(link));
    } catch {
      return null;
    }
  }
  return SECRET_BASENAME.some((re) => re.test(name)) ? name : null;
}

/** The basename of the first secret file a search could read here, "no" when there is none, "unknown" when too big to scan. */
function scanForSecret(dir: string): string {
  const queue = [dir];
  let seen = 0;
  while (queue.length > 0) {
    const current = queue.pop()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue; // a file, or unreadable: nothing to scan
    }
    for (const entry of entries) {
      if (++seen > SCAN_LIMIT) return "unknown";
      if (SECRET_BASENAME.some((re) => re.test(entry.name))) return entry.name;
      // A search can read through a link, so an innocent-named link to a secret-named file counts too.
      if (entry.isSymbolicLink()) {
        const name = linkSecretName(join(current, entry.name));
        if (name !== null) return name;
      }
      // node_modules and .git are scanned too: grep --hidden with an explicit glob searches them.
      if (entry.isDirectory()) queue.push(join(current, entry.name));
    }
  }
  return "no";
}

type PathVerdict = { deny: string } | { ask: string } | undefined;

/** Step 3 for one path argument: containment in the real project, secrets, and (for searches) secrets below it. */
function checkPath(raw: string, search: boolean, opts: GuardOptions, home: string): PathVerdict {
  let lexical: string;
  let target: string | null;
  try {
    lexical = resolveLikePi(raw, opts.cwd, home, opts.platform ?? process.platform);
    target = realpathDeepest(lexical);
  } catch {
    return { deny: "unreadable path" };
  }
  const root = realpathDeepest(opts.cwd) ?? opts.cwd;
  if (target === null || !isInside(root, target)) return { deny: "outside the project" };
  // The requested name is checked too: a secret-named link to an innocent file is still a
  // secret (a read goes through the link; a write would replace its target).
  if (isSecret(lexical, home) || isSecret(target, home)) return { deny: "secret path" };
  if (search) {
    const scan = scanForSecret(target);
    // Most repos have a .env somewhere, so this asks rather than denies; the search target itself being secret is denied above.
    if (scan === "unknown") return { ask: "search too large to check for secrets" };
    if (scan !== "no") return { ask: `search may include secret files (${scan})` };
  }
  return undefined;
}

function pathVerdict(tool: string, input: Record<string, unknown>, opts: GuardOptions, home: string): PathVerdict {
  if (tool === "read_mcp_resource") {
    const uri = input.uri;
    return typeof uri === "string" && uri.startsWith("file:") ? checkPath(uri, false, opts, home) : undefined;
  }
  if (!PATH_TOOLS.includes(tool)) return undefined;
  const raw = pathOf(input);
  const search = tool === "grep" || tool === "find" || tool === "ls";
  if (raw === undefined) return search ? checkPath(".", true, opts, home) : { deny: "missing path" };
  const verdict = checkPath(raw, search, opts, home);
  if (verdict) return verdict;
  // pi's read falls back to similarly named files (curly quotes, NFD, AM/PM) that this check never saw.
  if (tool === "read" && !existsSync(resolveLikePi(raw, opts.cwd, home, opts.platform ?? process.platform))) {
    return { ask: "file not found; pi may open a similarly named file" };
  }
  return undefined;
}

export function createClassifier(opts: {
  baseUrl: string;
  getToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
}): Classify {
  const unavailable = { decision: "ask" as const, reason: "classifier unavailable" };
  return async (tool, input) => {
    // An explicit timer, not AbortSignal.timeout: that one is unref'd, and on Windows under bun it left a hung
    // fetch with nothing scheduled. The race also covers a fetch that ignores the signal.
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<typeof unavailable>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve(unavailable);
      }, CLASSIFY_TIMEOUT_MS);
    });
    const answer = (async () => {
      const token = await opts.getToken();
      const res = await (opts.fetchImpl ?? fetch)(`${opts.baseUrl}/hive/classify`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ tool, input }),
        signal: controller.signal,
      });
      if (!res.ok) return unavailable;
      const parsed = HiveClassifyResponseSchema.safeParse(await res.json());
      return parsed.success ? parsed.data : { decision: "ask" as const, reason: "classifier gave no answer" };
    })().catch(() => unavailable);
    try {
      return await Promise.race([answer, deadline]);
    } finally {
      clearTimeout(timer);
    }
  };
}

export async function decideToolCall(event: GuardEvent, opts: GuardOptions): Promise<GuardDecision> {
  const { toolName: tool, input } = event;
  const home = opts.home ?? homedir();
  const ask = (reason: string): GuardDecision => ({ action: "ask", reason, summary: summarize(tool, input) });

  // 1. An allowed outer call never authorizes its children.
  if (event.parentToolCallId) return ask("nested call made by another tool");

  // 2. Fail closed on anything we do not recognize.
  const mcp = tool.startsWith("mcp__") || MCP_RESOURCE_TOOLS.includes(tool);
  if (!mcp && !opts.knownTools.includes(tool)) return deny("tool not permitted");

  // 3. Hard deny and containment.
  if (tool === BUY_TOOL_NAME) return deny("purchases are never run for a guest");
  // A subagent runs its own tool calls outside this gate, so a guest prompt never starts one.
  if (tool === SUBAGENT_TOOL || tool === SEND_MESSAGE_TOOL || tool === DELEGATE_EXTERNAL_AGENT_TOOL) return deny("subagents are never started for a guest");
  const path = pathVerdict(tool, input, opts, home);
  if (path && "deny" in path) return deny(path.deny);
  if (tool === "bash") {
    const command = String(input.command ?? "");
    for (const [re, reason] of BASH_DENY) if (re.test(command)) return deny(reason);
  }

  // 4. Safe without a dialog or the classifier.
  if (SAFE_TOOLS.includes(tool)) return { action: "allow" };
  if (SAFE_READ_TOOLS.includes(tool)) return path ? ask(path.ask) : { action: "allow" };

  // 5. Always ask.
  if (mcp || ALWAYS_ASK.includes(tool)) return ask("needs the host's approval");

  // 6. Classify what is left of bash/write/edit; a truncated view never authorizes.
  if (CLASSIFIED.includes(tool as (typeof CLASSIFIED)[number])) {
    if (JSON.stringify(input).length > GUARD_INPUT_LIMIT) return ask("input too long to classify");
    // Never auto-allowed: a write here changes what the next agent or tool run on this machine does.
    if (tool !== "bash") {
      const raw = pathOf(input);
      if (raw !== undefined && isInstructionOrHostRun(raw, opts, home)) return ask("changes an agent-instruction or host-run file");
    }
    const verdict = await opts.classify(tool as (typeof CLASSIFIED)[number], input).catch(() => undefined);
    if (tool === "bash") {
      // Owner decision 2026-10-17: a guest's bash never auto-runs. Jev's score is advice shown in the dialog.
      return ask(verdict && /\bp=\d/.test(verdict.reason) ? `Jev: ${verdict.reason}` : "Jev: unavailable");
    }
    return verdict?.decision === "allow" ? { action: "allow" } : ask(verdict?.reason ?? "classifier unavailable");
  }
  return ask("unclassified tool");
}

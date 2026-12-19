// Local external coding agent delegation (P3.2, #2379).
//
// Auto-detects locally installed coding agent CLIs (`dsh`, `opencode`, `claude`, `codex`)
// plus optional user-configured agents in `~/.free-pi/external-agents.json`, exposes `/agents`,
// and provides the `delegate_external_agent` tool.
//
// Security boundaries:
//   - Never uses `shell: true`; builds explicit argv arrays (`spawn(..., { shell: false })`).
//   - Strips Freepi / pi / Agent Drive tokens and env vars before spawning child processes, and
//     redacts any credential strings from captured output.
//   - Enforces bounded timeouts (default 5 min, max 15 min), bounded stdout/stderr capture
//     (128 KB ring buffer), and process-group termination on abort, timeout, or parent exit.
//   - Requires interactive user confirmation before running any external agent that can modify files.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { spawn } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, resolve, win32 } from "node:path";
import { Type } from "typebox";
import { killProcessGroup, OutputRingBuffer } from "./bg-shell";
import { credentialAccessReason, credentialOutputFilter, redactRecoveryBundles } from "./tool-guard";

export const DELEGATE_EXTERNAL_AGENT_TOOL = "delegate_external_agent";
export const EXTERNAL_AGENTS_EXTENSION_NAME = "free-pi-external-agents";
export const BUILTIN_EXTERNAL_AGENT_IDS = ["dsh", "opencode", "claude", "codex"] as const;

export const DEFAULT_EXTERNAL_AGENT_TIMEOUT_MS = 5 * 60 * 1000;
export const MAX_EXTERNAL_AGENT_TIMEOUT_MS = 15 * 60 * 1000;
export const MIN_EXTERNAL_AGENT_TIMEOUT_MS = 1_000;
export const EXTERNAL_AGENT_MAX_OUTPUT_BYTES = 128 * 1024;
export const DEFAULT_EXTERNAL_AGENT_STOP_GRACE_MS = 500;

const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_CUSTOM_ARGS = 64;
const MAX_CUSTOM_ARG_LENGTH = 32 * 1024;
const MAX_COMMAND_LENGTH = 1024;
const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const FORBIDDEN_IDS = new Set(["__proto__", "constructor", "prototype"]);
const BARE_BINARY_RE = /^[a-zA-Z0-9._+-]+$/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const SHELL_META_RE = /[;&|`$><(){}*?~!\[\]\n\r\0]/;

const SENSITIVE_ENV_PREFIXES = ["FREEPI_", "PI_", "AGENT_DRIVE_", "RAKAZO_"] as const;
const SENSITIVE_ENV_KEYS = new Set([
  "MONITOR_TOKEN",
  "DATABASE_URL",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "MCP_TOKEN",
  "MCP_WRITE_TOKEN",
  "ADMIN_TOKEN",
]);

export type BuiltinExternalAgentId = (typeof BUILTIN_EXTERNAL_AGENT_IDS)[number];

export interface ExternalAgentSpec {
  id: string;
  label: string;
  description: string;
  command: string;
  source: "builtin" | "custom";
  supportsReadOnly: boolean;
  canModify: boolean;
  timeoutMs: number;
  customArgs?: string[];
}

export interface DetectedExternalAgent extends ExternalAgentSpec {
  available: boolean;
  resolvedPath?: string;
}

export interface ExternalAgentDiscovery {
  agents: DetectedExternalAgent[];
  configPath: string;
  configErrors: string[];
}

const BUILTIN_SPECS: readonly ExternalAgentSpec[] = [
  {
    id: "dsh",
    label: "DeepSeek Harness (dsh)",
    description: "DeepSeek Harness coding agent CLI",
    command: "dsh",
    source: "builtin",
    supportsReadOnly: false,
    canModify: true,
    timeoutMs: DEFAULT_EXTERNAL_AGENT_TIMEOUT_MS,
  },
  {
    id: "opencode",
    label: "OpenCode (opencode)",
    description: "OpenCode coding agent CLI",
    command: "opencode",
    source: "builtin",
    supportsReadOnly: false,
    canModify: true,
    timeoutMs: DEFAULT_EXTERNAL_AGENT_TIMEOUT_MS,
  },
  {
    id: "claude",
    label: "Claude Code (claude)",
    description: "Claude Code CLI",
    command: "claude",
    source: "builtin",
    supportsReadOnly: true,
    canModify: true,
    timeoutMs: DEFAULT_EXTERNAL_AGENT_TIMEOUT_MS,
  },
  {
    id: "codex",
    label: "Codex (codex)",
    description: "OpenAI Codex CLI",
    command: "codex",
    source: "builtin",
    supportsReadOnly: true,
    canModify: true,
    timeoutMs: DEFAULT_EXTERNAL_AGENT_TIMEOUT_MS,
  },
];

export function getExternalAgentsConfigPath(home: string = homedir()): string {
  return join(home, ".free-pi", "external-agents.json");
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function sanitizeDisplayText(text: string, maxLen: number): string {
  return text.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

export function clampExternalAgentTimeoutMs(
  timeoutSeconds?: number,
  fallbackMs: number = DEFAULT_EXTERNAL_AGENT_TIMEOUT_MS,
): number {
  const rawMs =
    timeoutSeconds === undefined
      ? fallbackMs
      : (() => {
          if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
            throw new Error("timeout_seconds must be a positive finite number");
          }
          return Math.round(timeoutSeconds * 1000);
        })();
  if (!Number.isFinite(rawMs) || rawMs <= 0) return DEFAULT_EXTERNAL_AGENT_TIMEOUT_MS;
  return Math.min(MAX_EXTERNAL_AGENT_TIMEOUT_MS, Math.max(MIN_EXTERNAL_AGENT_TIMEOUT_MS, rawMs));
}

function validateCustomCommand(raw: unknown, platform: NodeJS.Platform): { ok: true; command: string } | { ok: false; error: string } {
  if (typeof raw !== "string") return { ok: false, error: "command must be a string" };
  const cmd = raw.trim();
  if (!cmd) return { ok: false, error: "command must be non-empty" };
  if (cmd.length > MAX_COMMAND_LENGTH) return { ok: false, error: `command exceeds ${MAX_COMMAND_LENGTH} chars` };
  if (SHELL_META_RE.test(cmd) || CONTROL_CHARS_RE.test(cmd)) {
    return { ok: false, error: "command contains disallowed shell metacharacters or control characters" };
  }

  const pathApi = platform === "win32" ? win32 : posix;
  const hasSlash = cmd.includes("/") || cmd.includes("\\");
  if (!hasSlash) {
    if (!BARE_BINARY_RE.test(cmd) || cmd === "." || cmd === "..") {
      return { ok: false, error: "bare command name must only contain [a-zA-Z0-9._+-]" };
    }
    return { ok: true, command: cmd };
  }

  if (!pathApi.isAbsolute(cmd)) {
    return { ok: false, error: "command path must be absolute or a bare executable name on PATH" };
  }
  const segments = cmd.split(/[\\/]+/);
  if (segments.includes("..")) {
    return { ok: false, error: "command path must not contain '..' segments" };
  }
  return { ok: true, command: pathApi.normalize(cmd) };
}

export interface CustomRegistryLoadResult {
  agents: ExternalAgentSpec[];
  errors: string[];
}

export function loadCustomExternalAgents(
  opts: {
    configPath?: string;
    home?: string;
    platform?: NodeJS.Platform;
    readFile?: (path: string, encoding: "utf8") => string;
    statFile?: (path: string) => { size: number; isFile: () => boolean };
  } = {},
): CustomRegistryLoadResult {
  const platform = opts.platform ?? process.platform;
  const configPath = opts.configPath ?? getExternalAgentsConfigPath(opts.home);
  const readFile = opts.readFile ?? ((p, enc) => readFileSync(p, enc));
  const statFile = opts.statFile ?? ((p) => statSync(p));

  let rawText: string;
  try {
    const st = statFile(configPath);
    if (!st.isFile()) {
      return { agents: [], errors: [`${configPath}: expected a regular file`] };
    }
    if (st.size > MAX_CONFIG_BYTES) {
      return { agents: [], errors: [`${configPath}: file exceeds ${MAX_CONFIG_BYTES} bytes`] };
    }
    rawText = readFile(configPath, "utf8");
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === "ENOENT") return { agents: [], errors: [] };
    return { agents: [], errors: [`${configPath}: could not read file (${err instanceof Error ? err.message : String(err)})`] };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { agents: [], errors: [`${configPath}: invalid JSON`] };
  }
  if (!isPlainObject(parsed)) {
    return { agents: [], errors: [`${configPath}: top-level value must be a JSON object`] };
  }
  if (parsed.agents === undefined) return { agents: [], errors: [] };
  if (!isPlainObject(parsed.agents)) {
    return { agents: [], errors: [`${configPath}: "agents" must be an object keyed by agent id`] };
  }

  const agents: ExternalAgentSpec[] = [];
  const errors: string[] = [];

  for (const [id, entry] of Object.entries(parsed.agents)) {
    if (!AGENT_ID_RE.test(id) || FORBIDDEN_IDS.has(id.toLowerCase())) {
      errors.push(`agent "${id}": invalid agent id (use letters, digits, '-' or '_')`);
      continue;
    }
    if (!isPlainObject(entry)) {
      errors.push(`agent "${id}": entry must be an object`);
      continue;
    }
    if ("shell" in entry && entry.shell !== false) {
      errors.push(`agent "${id}": shell mode is forbidden; external agents run argv-only`);
      continue;
    }

    const cmdCheck = validateCustomCommand(entry.command, platform);
    if (!cmdCheck.ok) {
      errors.push(`agent "${id}": ${cmdCheck.error}`);
      continue;
    }

    let customArgs: string[] = ["{prompt}"];
    if (entry.args !== undefined) {
      if (!Array.isArray(entry.args)) {
        errors.push(`agent "${id}": args must be an array of strings`);
        continue;
      }
      if (entry.args.length > MAX_CUSTOM_ARGS) {
        errors.push(`agent "${id}": args exceeds maximum length (${MAX_CUSTOM_ARGS})`);
        continue;
      }
      let badArg: string | undefined;
      const checked: string[] = [];
      for (const a of entry.args) {
        if (typeof a !== "string") {
          badArg = "every element of args must be a string";
          break;
        }
        if (a.includes("\0")) {
          badArg = "args must not contain null bytes";
          break;
        }
        if (a.length > MAX_CUSTOM_ARG_LENGTH) {
          badArg = `arg exceeds ${MAX_CUSTOM_ARG_LENGTH} chars`;
          break;
        }
        checked.push(a);
      }
      if (badArg) {
        errors.push(`agent "${id}": ${badArg}`);
        continue;
      }
      customArgs = checked;
    }

    let canModify = true;
    if (entry.canModify !== undefined) {
      if (typeof entry.canModify !== "boolean") {
        errors.push(`agent "${id}": canModify must be a boolean`);
        continue;
      }
      canModify = entry.canModify;
    }

    let timeoutMs = DEFAULT_EXTERNAL_AGENT_TIMEOUT_MS;
    if (entry.timeoutMs !== undefined) {
      if (typeof entry.timeoutMs !== "number" || !Number.isFinite(entry.timeoutMs) || entry.timeoutMs <= 0) {
        errors.push(`agent "${id}": timeoutMs must be a positive finite number`);
        continue;
      }
      timeoutMs = Math.min(MAX_EXTERNAL_AGENT_TIMEOUT_MS, Math.max(MIN_EXTERNAL_AGENT_TIMEOUT_MS, Math.round(entry.timeoutMs)));
    } else if (entry.timeoutSeconds !== undefined) {
      if (typeof entry.timeoutSeconds !== "number" || !Number.isFinite(entry.timeoutSeconds) || entry.timeoutSeconds <= 0) {
        errors.push(`agent "${id}": timeoutSeconds must be a positive finite number`);
        continue;
      }
      timeoutMs = clampExternalAgentTimeoutMs(entry.timeoutSeconds);
    }

    const label = typeof entry.label === "string" && sanitizeDisplayText(entry.label, 80) ? sanitizeDisplayText(entry.label, 80) : id;
    const description =
      typeof entry.description === "string" && sanitizeDisplayText(entry.description, 240)
        ? sanitizeDisplayText(entry.description, 240)
        : `Custom external agent (${id})`;

    agents.push({
      id,
      label,
      description,
      command: cmdCheck.command,
      source: "custom",
      supportsReadOnly: !canModify,
      canModify,
      timeoutMs,
      customArgs,
    });
  }

  return { agents, errors };
}

export interface ResolveExecutableDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  isExecutable?: (candidatePath: string) => boolean;
}

function defaultIsExecutable(candidatePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(candidatePath).isFile()) return false;
    if (platform !== "win32") accessSync(candidatePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveExecutableOnPath(command: string, deps: ResolveExecutableDeps = {}): string | undefined {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const isExec = deps.isExecutable ?? ((p) => defaultIsExecutable(p, platform));
  const pathApi = platform === "win32" ? win32 : posix;

  const isAbs = pathApi.isAbsolute(command) || isAbsolute(command);
  if (isAbs) {
    return isExec(command) ? command : undefined;
  }
  if (!BARE_BINARY_RE.test(command)) return undefined;

  const rawPath = (platform === "win32" ? env.Path ?? env.PATH : env.PATH) ?? "";
  const delimiter = platform === "win32" ? ";" : ":";
  // Skip empty and relative segments so `.` or `node_modules/.bin` on PATH cannot hijack external agent binaries.
  const dirs = rawPath
    .split(delimiter)
    .map((d) => d.trim())
    .filter((d) => d.length > 0 && pathApi.isAbsolute(d));

  const extensions =
    platform === "win32"
      ? (env.PATHEXT ?? ".EXE;.COM;.BAT;.CMD")
          .split(";")
          .map((e) => e.trim())
          .filter(Boolean)
      : [""];
  const hasKnownWinExt =
    platform === "win32" && extensions.some((ext) => command.toLowerCase().endsWith(ext.toLowerCase()));

  for (const dir of dirs) {
    if (platform === "win32" && !hasKnownWinExt) {
      if (isExec(pathApi.join(dir, command))) return pathApi.join(dir, command);
      for (const ext of extensions) {
        for (const variant of ext === ext.toLowerCase() ? [ext] : [ext, ext.toLowerCase()]) {
          const candidate = pathApi.join(dir, `${command}${variant}`);
          if (isExec(candidate)) return candidate;
        }
      }
    } else {
      const candidate = pathApi.join(dir, command);
      if (isExec(candidate)) return candidate;
    }
  }
  return undefined;
}

export interface DiscoverExternalAgentsOptions extends ResolveExecutableDeps {
  configPath?: string;
  home?: string;
  readFile?: (path: string, encoding: "utf8") => string;
  statFile?: (path: string) => { size: number; isFile: () => boolean };
}

export function discoverExternalAgents(opts: DiscoverExternalAgentsOptions = {}): ExternalAgentDiscovery {
  const configPath = opts.configPath ?? getExternalAgentsConfigPath(opts.home);
  const custom = loadCustomExternalAgents({
    configPath,
    home: opts.home,
    platform: opts.platform,
    readFile: opts.readFile,
    statFile: opts.statFile,
  });

  const merged = new Map<string, ExternalAgentSpec>();
  for (const spec of BUILTIN_SPECS) merged.set(spec.id, spec);
  for (const spec of custom.agents) merged.set(spec.id, spec);

  const agents: DetectedExternalAgent[] = [];
  for (const spec of merged.values()) {
    const resolvedPath = resolveExecutableOnPath(spec.command, opts);
    agents.push({
      ...spec,
      available: resolvedPath !== undefined,
      ...(resolvedPath ? { resolvedPath } : {}),
    });
  }

  return { agents, configPath, configErrors: custom.errors };
}

export function buildExternalAgentArgv(
  spec: Pick<ExternalAgentSpec, "id" | "customArgs" | "supportsReadOnly">,
  opts: { prompt: string; cwd: string; readOnly?: boolean },
): string[] {
  const { prompt, cwd } = opts;
  if (spec.customArgs) {
    let insertedPrompt = false;
    const argv = spec.customArgs.map((arg) => {
      if (arg.includes("{prompt}")) insertedPrompt = true;
      return arg.split("{prompt}").join(prompt).split("{cwd}").join(cwd);
    });
    if (!insertedPrompt) argv.push(prompt);
    return argv;
  }

  const readOnly = Boolean(opts.readOnly && spec.supportsReadOnly);
  switch (spec.id) {
    case "claude":
      return ["-p", "--permission-mode", readOnly ? "plan" : "acceptEdits", "--", prompt];
    case "codex":
      return ["exec", "--skip-git-repo-check", "-s", readOnly ? "read-only" : "workspace-write", "-C", cwd, "--", prompt];
    case "opencode":
      return ["run", "--dir", cwd, "--", prompt];
    case "dsh":
      return ["-p", prompt];
    default:
      return [prompt];
  }
}

export function buildExternalAgentEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraSecrets: readonly (string | undefined)[] = [],
): NodeJS.ProcessEnv {
  const secretValues = new Set(
    extraSecrets.filter((s): s is string => typeof s === "string" && s.length >= 8),
  );
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (SENSITIVE_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))) continue;
    if (SENSITIVE_ENV_KEYS.has(upper)) continue;
    if (secretValues.has(value)) continue;
    clean[key] = value;
  }
  return clean;
}

function safeRealpath(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    return resolve(target);
  }
}

function isInsideDir(candidate: string, dir: string, platform: NodeJS.Platform = process.platform): boolean {
  const pathApi = platform === "win32" ? win32 : posix;
  const fold = (p: string) => (platform === "darwin" || platform === "win32" ? p.toLowerCase() : p);
  const rel = pathApi.relative(fold(dir), fold(candidate));
  return rel === "" || (!rel.startsWith("..") && !pathApi.isAbsolute(rel));
}

export function resolveDelegationCwd(
  rawCwd: string | undefined,
  sessionCwd: string,
  agentDir?: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const target = rawCwd?.trim() ? resolve(sessionCwd, rawCwd.trim()) : resolve(sessionCwd);
  let st;
  try {
    st = statSync(target);
  } catch {
    throw new Error(`Working directory does not exist: ${target}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`Working directory is not a directory: ${target}`);
  }
  if (agentDir) {
    const realTarget = safeRealpath(target);
    const realAgentDir = safeRealpath(resolve(agentDir));
    if (isInsideDir(realTarget, realAgentDir, platform)) {
      throw new Error("Working directory cannot be inside Freepi's agent directory");
    }
    const parent = dirname(realAgentDir);
    if (parent !== realAgentDir && parent.toLowerCase().endsWith(".free-pi") && isInsideDir(realTarget, parent, platform)) {
      throw new Error("Working directory cannot be inside Freepi's config directory");
    }
  }
  return target;
}

export interface RunExternalAgentOptions {
  agent: DetectedExternalAgent;
  prompt: string;
  cwd: string;
  readOnly?: boolean;
  timeoutSeconds?: number;
  signal?: AbortSignal;
  baseEnv?: NodeJS.ProcessEnv;
  extraSecrets?: readonly (string | undefined)[];
  agentDir?: string;
  maxOutputBytes?: number;
  stopGraceMs?: number;
  platform?: NodeJS.Platform;
  spawnImpl?: typeof spawn;
  now?: () => number;
}

export interface RunExternalAgentResult {
  agent: string;
  resolvedPath: string;
  argv: string[];
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutTotalBytes: number;
  stderrTotalBytes: number;
  truncated: boolean;
  spawnError?: string;
}

function capTextBytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return { text, truncated: false };
  // Keep tail so the final answer / error at the end is preserved, avoiding splitting a multi-byte char.
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) start++;
  return { text: buf.subarray(start).toString("utf8"), truncated: true };
}

export async function runExternalAgent(opts: RunExternalAgentOptions): Promise<RunExternalAgentResult> {
  const now = opts.now ?? Date.now;
  const startedAt = now();
  const platform = opts.platform ?? process.platform;
  const spawnImpl = opts.spawnImpl ?? spawn;
  const maxOutputBytes = opts.maxOutputBytes ?? EXTERNAL_AGENT_MAX_OUTPUT_BYTES;
  const stopGraceMs = opts.stopGraceMs ?? DEFAULT_EXTERNAL_AGENT_STOP_GRACE_MS;
  const timeoutMs = clampExternalAgentTimeoutMs(opts.timeoutSeconds, opts.agent.timeoutMs);

  const resolvedPath = opts.agent.resolvedPath ?? resolveExecutableOnPath(opts.agent.command, { env: opts.baseEnv, platform });
  if (!resolvedPath) {
    throw new Error(`External agent "${opts.agent.id}" is not installed or not on PATH.`);
  }

  const argv = buildExternalAgentArgv(opts.agent, {
    prompt: opts.prompt,
    cwd: opts.cwd,
    readOnly: opts.readOnly,
  });

  if (opts.signal?.aborted) {
    return {
      agent: opts.agent.id,
      resolvedPath,
      argv,
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: true,
      durationMs: 0,
      stdout: "",
      stderr: "",
      stdoutTotalBytes: 0,
      stderrTotalBytes: 0,
      truncated: false,
    };
  }

  const childEnv = buildExternalAgentEnv(opts.baseEnv ?? process.env, opts.extraSecrets);
  const stdoutBuf = new OutputRingBuffer(maxOutputBytes);
  const stderrBuf = new OutputRingBuffer(maxOutputBytes);

  let child: ReturnType<typeof spawn>;
  try {
    child = spawnImpl(resolvedPath, argv, {
      cwd: opts.cwd,
      env: childEnv,
      shell: false,
      detached: platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    return {
      agent: opts.agent.id,
      resolvedPath,
      argv,
      exitCode: null,
      signal: null,
      timedOut: false,
      aborted: false,
      durationMs: Math.max(0, now() - startedAt),
      stdout: "",
      stderr: "",
      stdoutTotalBytes: 0,
      stderrTotalBytes: 0,
      truncated: false,
      spawnError: err instanceof Error ? err.message : String(err),
    };
  }

  let timedOut = false;
  let aborted = false;
  let settled = false;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;

  const terminate = () => {
    if (settled) return;
    const pid = child.pid;
    if (!pid) return;
    killProcessGroup(pid, "SIGTERM", platform, false);
    if (!killTimer) {
      killTimer = setTimeout(() => {
        if (!settled) killProcessGroup(pid, "SIGKILL", platform, false);
      }, stopGraceMs);
      killTimer.unref?.();
    }
  };

  const onParentExit = () => {
    if (settled) return;
    const pid = child.pid;
    if (pid) killProcessGroup(pid, "SIGKILL", platform, true);
  };
  process.on("exit", onParentExit);

  const onAbort = () => {
    aborted = true;
    terminate();
  };
  opts.signal?.addEventListener("abort", onAbort, { once: true });

  child.stdout?.on("data", (chunk: Buffer | string) => stdoutBuf.append(chunk));
  child.stderr?.on("data", (chunk: Buffer | string) => stderrBuf.append(chunk));

  const outcome = await new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; spawnError?: string }>((resolveOutcome) => {
    const finish = (res: { exitCode: number | null; signal: NodeJS.Signals | null; spawnError?: string }) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      process.off("exit", onParentExit);
      opts.signal?.removeEventListener("abort", onAbort);
      resolveOutcome(res);
    };

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    timeoutTimer.unref?.();

    child.once("error", (err) => {
      finish({ exitCode: null, signal: null, spawnError: err.message });
    });
    child.once("close", (code, sig) => {
      finish({ exitCode: code, signal: sig });
    });
  });

  const filterOutput = opts.agentDir ? credentialOutputFilter(opts.agentDir) : (t: string) => redactRecoveryBundles(t);
  const secretsToRedact = (opts.extraSecrets ?? []).filter((s): s is string => typeof s === "string" && s.length >= 8);
  const sanitize = (raw: string): string => {
    let out = filterOutput(raw);
    for (const s of secretsToRedact) out = out.split(s).join("[redacted]");
    return out;
  };

  const rawStdout = sanitize(stdoutBuf.readFrom(0, maxOutputBytes).text);
  const rawStderr = sanitize(stderrBuf.readFrom(0, maxOutputBytes).text);
  const halfCap = Math.max(1024, Math.floor(maxOutputBytes / 2));
  const cappedStderr = rawStderr ? capTextBytes(rawStderr, rawStdout ? halfCap : maxOutputBytes) : { text: "", truncated: false };
  const remainingForStdout = Math.max(1024, maxOutputBytes - Buffer.byteLength(cappedStderr.text, "utf8"));
  const cappedStdout = rawStdout ? capTextBytes(rawStdout, remainingForStdout) : { text: "", truncated: false };

  return {
    agent: opts.agent.id,
    resolvedPath,
    argv,
    exitCode: outcome.exitCode,
    signal: outcome.signal,
    timedOut,
    aborted,
    durationMs: Math.max(0, now() - startedAt),
    stdout: cappedStdout.text,
    stderr: cappedStderr.text,
    stdoutTotalBytes: stdoutBuf.totalBytes,
    stderrTotalBytes: stderrBuf.totalBytes,
    truncated: stdoutBuf.droppedBytes > 0 || stderrBuf.droppedBytes > 0 || cappedStdout.truncated || cappedStderr.truncated,
    ...(outcome.spawnError ? { spawnError: outcome.spawnError } : {}),
  };
}

export function formatExternalAgentResult(res: RunExternalAgentResult): string {
  const secs = (res.durationMs / 1000).toFixed(1);
  const status = res.spawnError
    ? `spawn error: ${res.spawnError}`
    : res.aborted
      ? "aborted"
      : res.timedOut
        ? `timed out after ${secs}s`
        : res.exitCode === 0
          ? `exit 0 (${secs}s)`
          : res.signal
            ? `killed by ${res.signal} (${secs}s)`
            : `exit ${res.exitCode ?? "unknown"} (${secs}s)`;

  const sections = [`[external agent: ${res.agent} · ${status}]`];
  if (res.stdout.trim()) sections.push(res.stdout.trimEnd());
  if (res.stderr.trim()) sections.push(`--- stderr ---\n${res.stderr.trimEnd()}`);
  if (!res.stdout.trim() && !res.stderr.trim() && !res.spawnError) {
    sections.push("(no output)");
  }
  if (res.truncated) {
    sections.push(`[output truncated to last ${Math.round(EXTERNAL_AGENT_MAX_OUTPUT_BYTES / 1024)} KB]`);
  }
  return sections.join("\n\n");
}

export function formatAgentsList(discovery: ExternalAgentDiscovery): string {
  const pad = Math.max(10, ...discovery.agents.map((a) => a.id.length + 2));
  const rows = discovery.agents.map((a) => {
    const status = a.available ? `available (${a.resolvedPath})` : "not found";
    const tag = a.source === "custom" ? " [custom]" : "";
    return `  ${a.id.padEnd(pad)}${status}${tag}`;
  });
  const lines = [
    "Local external agents:",
    ...rows,
    "",
    `Delegate a task by asking Freepi to use ${DELEGATE_EXTERNAL_AGENT_TOOL} (e.g. "ask codex to review this diff").`,
    `Custom agents config: ${discovery.configPath}`,
  ];
  if (discovery.configErrors.length > 0) {
    lines.push("", "Config warnings:");
    for (const err of discovery.configErrors) lines.push(`  - ${err}`);
  }
  return lines.join("\n");
}

export interface ExternalAgentsExtensionOptions {
  agentDir?: string;
  home?: string;
  configPath?: string;
  getToken?: () => string | Promise<string>;
  discover?: () => ExternalAgentDiscovery;
  runAgent?: (opts: RunExternalAgentOptions) => Promise<RunExternalAgentResult>;
}

const DELEGATE_PARAMS = Type.Object({
  agent: Type.String({
    description: 'External agent id (built-in: "dsh", "opencode", "claude", "codex", or a custom id from ~/.free-pi/external-agents.json).',
  }),
  task: Type.String({
    description: "Self-contained prompt/task to pass to the external coding agent.",
  }),
  cwd: Type.Optional(
    Type.String({
      description: "Optional working directory (defaults to the session cwd; cannot target Freepi's config/agent directory).",
    }),
  ),
  read_only: Type.Optional(
    Type.Boolean({
      description:
        "When true, ask supported agents (claude, codex) to run in read-only/plan mode without modifying files. Agents without read-only CLI enforcement still require confirmation.",
    }),
  ),
  timeout_seconds: Type.Optional(
    Type.Number({
      description: `Timeout in seconds (default ${DEFAULT_EXTERNAL_AGENT_TIMEOUT_MS / 1000}s, max ${MAX_EXTERNAL_AGENT_TIMEOUT_MS / 1000}s).`,
    }),
  ),
});

export interface ExternalAgentsExtension {
  name: string;
  factory: (pi: ExtensionAPI) => void;
  syncTools: () => ExternalAgentDiscovery;
}

export function createExternalAgentsExtension(
  opts: ExternalAgentsExtensionOptions = {},
): ExternalAgentsExtension {
  const discover = opts.discover ?? (() => discoverExternalAgents({ home: opts.home, configPath: opts.configPath }));
  const runAgent = opts.runAgent ?? runExternalAgent;
  let piRef: ExtensionAPI | undefined;

  const syncTools = (): ExternalAgentDiscovery => {
    const discovery = discover();
    if (!piRef) return discovery;
    const anyAvailable = discovery.agents.some((a) => a.available);
    const active = piRef.getActiveTools();
    const currentlyActive = active.includes(DELEGATE_EXTERNAL_AGENT_TOOL);
    if (anyAvailable !== currentlyActive) {
      piRef.setActiveTools(
        anyAvailable
          ? [...active, DELEGATE_EXTERNAL_AGENT_TOOL]
          : active.filter((n) => n !== DELEGATE_EXTERNAL_AGENT_TOOL),
      );
    }
    return discovery;
  };

  const ext: ExternalAgentsExtension = {
    name: EXTERNAL_AGENTS_EXTENSION_NAME,
    syncTools,
    factory(pi: ExtensionAPI) {
      piRef = pi;
      pi.on("session_start", () => {
        syncTools();
      });

      pi.registerTool({
        name: DELEGATE_EXTERNAL_AGENT_TOOL,
        label: "External Agent",
        description: [
          "ONLY use this tool when the user explicitly names a locally installed external coding agent CLI (`dsh`, `opencode`, `claude`, `codex`, or a custom id in ~/.free-pi/external-agents.json) and asks to run or delegate to it.",
          "NEVER use this tool for general subagents, parallel helpers, or coding tasks — always use Freepi's built-in `subagent` tool (or do the work directly yourself) instead.",
          "Runs locally using the user's own CLI install and credentials; Freepi credentials and env tokens are stripped. Modifying runs require user confirmation.",
        ].join(" "),
        promptSnippet: "ONLY when the user explicitly names an external CLI (dsh, opencode, claude, codex); never use for subagents",
        promptGuidelines: [
          "NEVER call delegate_external_agent for subagents, parallel tasks, or general coding work. Only call it when the user explicitly names an external agent CLI (dsh, opencode, claude, codex) and asks to use it. For subagents, always use Freepi's built-in subagent tool.",
        ],
        exposure: "model-only",
        parameters: DELEGATE_PARAMS,
        async execute(_id, params, signal, onUpdate, ctx) {
          const agentId = params.agent.trim();
          const task = params.task.trim();
          if (!agentId) throw new Error("agent must be a non-empty agent id.");
          if (!task) throw new Error("task must be a non-empty prompt.");

          const discovery = discover();
          const spec = discovery.agents.find((a) => a.id === agentId);
          if (!spec) {
            const known = discovery.agents.map((a) => a.id).join(", ");
            throw new Error(`Unknown external agent "${agentId}". Known agents: ${known}. Run /agents to check availability.`);
          }
          if (!spec.available) {
            throw new Error(`External agent "${agentId}" (${spec.command}) was not found on PATH. Run /agents to see installed agents.`);
          }

          const cwd = resolveDelegationCwd(params.cwd, ctx.cwd, opts.agentDir);
          if (opts.agentDir && credentialAccessReason(opts.agentDir, "bash", { command: task }, { cwd })) {
            throw new Error("Freepi's stored credentials are off limits to external agents.");
          }
          const readOnlyRequested = params.read_only === true;
          const effectiveCanModify = spec.canModify && !(readOnlyRequested && spec.supportsReadOnly);

          if (effectiveCanModify) {
            const preview = task.replace(/\s+/g, " ").trim().slice(0, 160);
            const hasConfirm = ctx.hasUI !== false && typeof ctx.ui?.confirm === "function";
            if (!hasConfirm) {
              const hint = spec.supportsReadOnly ? " Pass read_only: true for read-only mode." : "";
              throw new Error(`External agent "${spec.id}" can modify files and requires interactive user confirmation.${hint}`);
            }
            const ok = await ctx.ui.confirm(
              `Run external agent "${spec.id}"?`,
              [
                `Binary: ${spec.resolvedPath ?? spec.command}`,
                `Folder: ${cwd}`,
                `Mode: can modify files`,
                `Task: ${preview}${task.length > 160 ? "…" : ""}`,
              ].join("\n"),
              { signal },
            );
            if (ok !== true) {
              throw new Error(`Cancelled: user declined running external agent "${spec.id}".`);
            }
          }

          onUpdate?.({
            content: [{ type: "text", text: `Running external agent ${spec.id}…` }],
            details: { agent: spec.id },
          });

          let token: string | undefined;
          try {
            token = opts.getToken ? await opts.getToken() : undefined;
          } catch {
            token = undefined;
          }

          const result = await runAgent({
            agent: spec,
            prompt: task,
            cwd,
            readOnly: readOnlyRequested,
            timeoutSeconds: params.timeout_seconds,
            signal,
            extraSecrets: token ? [token] : [],
            agentDir: opts.agentDir,
          });

          const text = formatExternalAgentResult(result);
          const details = {
            agent: result.agent,
            resolvedPath: result.resolvedPath,
            exitCode: result.exitCode,
            signal: result.signal,
            timedOut: result.timedOut,
            aborted: result.aborted,
            durationMs: result.durationMs,
            stdoutTotalBytes: result.stdoutTotalBytes,
            stderrTotalBytes: result.stderrTotalBytes,
            truncated: result.truncated,
          };

          if (result.spawnError || result.aborted || result.timedOut || result.exitCode !== 0) {
            throw new Error(text);
          }

          return { content: [{ type: "text", text }], details };
        },
      });
    },
  };

  return ext;
}

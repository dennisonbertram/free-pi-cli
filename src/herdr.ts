// Native Herdr support ("Supported by the agent"): report idle/working/blocked
// plus the resume command when this process runs inside a Herdr pane.
// Protocol: https://herdr.dev/tui/docs/add-herdr-support/
//
// Outside Herdr this module does nothing: no spawn, no sockets, no output.
// Failures talking to Herdr are swallowed and never affect the session.
import { spawn } from "node:child_process";
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { readHerdrEnabled } from "./cli-config";
import { getConfigPath } from "./paths";

export const HERDR_SOURCE = "free-pi";
export const HERDR_AGENT = "free-pi";
/** PATH command Herdr restore runs. Same package as resume-line.ts, with `--yes` so npx cannot stall on a TTY prompt. */
export const HERDR_RESUME_COMMAND = "npx";
export const HERDR_RESUME_YES = "--yes";
export const HERDR_RESUME_PACKAGE = "free-pi-cli@latest";
/** Flag that reopens a specific session. `--continue`/`--resume` take the latest in the folder, not this id. */
export const HERDR_RESUME_FLAG = "--session";
/** Resume argv / `--agent-session-id` need Herdr 0.9.2+. Older CLIs reject `--` and drop the whole state report. */
export const HERDR_RESUME_MIN_VERSION = { major: 0, minor: 9, patch: 2 };
export const HERDR_TIMEOUT_MS = 500;
export const HERDR_MAX_RESUME_ARGS = 64;
export const HERDR_MAX_RESUME_BYTES = 8 * 1024;

export type HerdrState = "idle" | "working" | "blocked";

export type HerdrLifecycleEvent =
  | "agent_start"
  | "agent_settled"
  | "session_before_compact"
  | "session_compact"
  | "session_compact_failed"
  | { type: "blocked"; message?: string }
  | { type: "unblocked" };

export interface HerdrPane {
  paneId: string;
  binPath: string;
  socketPath?: string;
}

export interface HerdrReport {
  method: "pane.report_agent" | "pane.release_agent";
  paneId: string;
  source: typeof HERDR_SOURCE;
  agent: typeof HERDR_AGENT;
  seq: number;
  state?: HerdrState;
  message?: string;
  agentSessionId?: string;
  resumeArgv?: string[];
}

export interface HerdrMachine {
  runActive: boolean;
  compacting: boolean;
  blockedDepth: number;
  blockedMessage?: string;
  sessionId?: string;
  state: HerdrState;
}

const CONTROL_OR_APOSTROPHE = /[\x00-\x1f\x7f']/;
const UI_WRAPPED = Symbol("freepi-herdr-ui");

function isOffValue(raw: string | undefined): boolean {
  if (raw === undefined || raw === "") return false;
  return raw === "0" || raw.toLowerCase() === "false" || raw.toLowerCase() === "off";
}

function isSafeToken(value: string): boolean {
  return value.length > 0 && value.length < 4096 && !CONTROL_OR_APOSTROPHE.test(value);
}

/** First argv word must be a PATH command name, not a path (Herdr resume_argv rule). */
export function isPathCommandName(name: string): boolean {
  if (!isSafeToken(name)) return false;
  if (name === "." || name === "..") return false;
  return !name.includes("/") && !name.includes("\\");
}

export function isValidResumeArgv(argv: readonly string[]): boolean {
  if (argv.length === 0 || argv.length > HERDR_MAX_RESUME_ARGS) return false;
  if (!isPathCommandName(argv[0]!)) return false;
  let bytes = 0;
  for (const arg of argv) {
    if (!isSafeToken(arg)) return false;
    bytes += Buffer.byteLength(arg, "utf8") + 1;
    if (bytes > HERDR_MAX_RESUME_BYTES) return false;
  }
  return true;
}

export function buildResumeArgv(sessionId?: string): string[] | undefined {
  const argv =
    sessionId && isSafeToken(sessionId)
      ? [HERDR_RESUME_COMMAND, HERDR_RESUME_YES, HERDR_RESUME_PACKAGE, HERDR_RESUME_FLAG, sessionId]
      : [HERDR_RESUME_COMMAND, HERDR_RESUME_YES, HERDR_RESUME_PACKAGE];
  return isValidResumeArgv(argv) ? argv : undefined;
}

export function parseHerdrVersion(text: string): { major: number; minor: number; patch: number } | undefined {
  const match = text.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

export function herdrVersionSupportsResume(
  version: { major: number; minor: number; patch: number } | undefined,
): boolean {
  if (!version) return false;
  const min = HERDR_RESUME_MIN_VERSION;
  if (version.major !== min.major) return version.major > min.major;
  if (version.minor !== min.minor) return version.minor > min.minor;
  return version.patch >= min.patch;
}

/** Session id Herdr may restore with `--session`. Pi has no file until the first user/assistant message. */
export function persistedSessionId(ctx: {
  sessionManager?: { getSessionId?: () => string; getSessionFile?: () => string | undefined };
}): string | undefined {
  const file = ctx.sessionManager?.getSessionFile?.();
  if (!file) return undefined;
  const id = ctx.sessionManager?.getSessionId?.();
  return id && isSafeToken(id) ? id : undefined;
}

/**
 * True only inside a Herdr pane, with the variables the guide requires, and
 * with neither FREEPI_HERDR=0 nor `{"herdr":false}` turning it off.
 */
export function detectHerdr(
  env: Record<string, string | undefined> = process.env,
  configPath?: string,
): HerdrPane | undefined {
  if (env.HERDR_ENV !== "1") return undefined;
  if (isOffValue(env.FREEPI_HERDR)) return undefined;
  if (configPath !== undefined && !readHerdrEnabled(configPath)) return undefined;
  const paneId = env.HERDR_PANE_ID?.trim() ?? "";
  const binPath = env.HERDR_BIN_PATH?.trim() ?? "";
  if (!isSafeToken(paneId) || !isSafeToken(binPath)) return undefined;
  const socketPath = env.HERDR_SOCKET_PATH?.trim();
  return { paneId, binPath, ...(socketPath && isSafeToken(socketPath) ? { socketPath } : {}) };
}

export function initialHerdrMachine(): HerdrMachine {
  return { runActive: false, compacting: false, blockedDepth: 0, state: "idle" };
}

function visibleState(machine: HerdrMachine): HerdrState {
  if (machine.blockedDepth > 0) return "blocked";
  if (machine.runActive || machine.compacting) return "working";
  return "idle";
}

/** Maps a pi lifecycle event to Herdr idle/working/blocked. */
export function applyHerdrEvent(machine: HerdrMachine, event: HerdrLifecycleEvent): HerdrMachine {
  const next = { ...machine };
  if (event === "agent_start") next.runActive = true;
  else if (event === "agent_settled") next.runActive = false;
  else if (event === "session_before_compact") next.compacting = true;
  else if (event === "session_compact" || event === "session_compact_failed") next.compacting = false;
  else if (typeof event === "object" && event.type === "blocked") {
    next.blockedDepth += 1;
    if (event.message) next.blockedMessage = event.message;
  } else if (typeof event === "object" && event.type === "unblocked") {
    next.blockedDepth = Math.max(0, next.blockedDepth - 1);
    if (next.blockedDepth === 0) next.blockedMessage = undefined;
  }
  next.state = visibleState(next);
  return next;
}

export function herdrBlockedMessage(state: HerdrState, message?: string): string | undefined {
  if (state !== "blocked") return undefined;
  const text = message?.trim();
  return text && isSafeToken(text) ? text.slice(0, 200) : "waiting for a decision";
}

export function buildReportAgentCli(pane: HerdrPane, report: HerdrReport): string[] {
  const args = ["pane", "report-agent", pane.paneId, "--source", report.source, "--agent", report.agent];
  if (report.state) args.push("--state", report.state);
  args.push("--seq", String(report.seq));
  const message = herdrBlockedMessage(report.state ?? "idle", report.message);
  if (message) args.push("--message", message);
  if (report.agentSessionId && isSafeToken(report.agentSessionId)) {
    args.push("--agent-session-id", report.agentSessionId);
  }
  if (report.resumeArgv && isValidResumeArgv(report.resumeArgv)) {
    args.push("--", ...report.resumeArgv);
  }
  return args;
}

export function buildReleaseAgentCli(pane: HerdrPane, report: HerdrReport): string[] {
  return [
    "pane",
    "release-agent",
    pane.paneId,
    "--source",
    report.source,
    "--agent",
    report.agent,
    "--seq",
    String(report.seq),
  ];
}

/** Socket payload for the same report (tests + the guide's alternate transport). */
export function buildHerdrSocketRequest(report: HerdrReport): {
  id: string;
  method: HerdrReport["method"];
  params: Record<string, unknown>;
} {
  const params: Record<string, unknown> = {
    pane_id: report.paneId,
    source: report.source,
    agent: report.agent,
    seq: report.seq,
  };
  if (report.method === "pane.report_agent") {
    params.state = report.state;
    const message = herdrBlockedMessage(report.state ?? "idle", report.message);
    if (message) params.message = message;
  }
  if (report.agentSessionId && isSafeToken(report.agentSessionId)) {
    params.agent_session_id = report.agentSessionId;
  }
  if (report.resumeArgv && isValidResumeArgv(report.resumeArgv)) {
    params.resume_argv = report.resumeArgv;
  }
  return { id: `${HERDR_SOURCE}:${report.seq}`, method: report.method, params };
}

export function spawnHerdrCli(
  binPath: string,
  args: string[],
  opts: { timeoutMs?: number; spawnImpl?: typeof spawn } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? HERDR_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    let child: ReturnType<typeof spawn> | undefined;
    const timer = setTimeout(() => {
      try {
        child?.kill();
      } catch {
        // ignore
      }
      done();
    }, timeoutMs);
    timer.unref?.();
    try {
      child = (opts.spawnImpl ?? spawn)(binPath, args, {
        stdio: "ignore",
        windowsHide: true,
      });
      child.unref?.();
      child.on("error", done);
      child.on("exit", done);
    } catch {
      done();
    }
  });
}

/** Best-effort `herdr --version`. Empty on timeout, missing binary, or spawn errors. */
export function readHerdrVersion(
  binPath: string,
  opts: { timeoutMs?: number; spawnImpl?: typeof spawn } = {},
): Promise<string | undefined> {
  const timeoutMs = opts.timeoutMs ?? HERDR_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    let out = "";
    const done = (text?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(text);
    };
    let child: ReturnType<typeof spawn> | undefined;
    const timer = setTimeout(() => {
      try {
        child?.kill();
      } catch {
        // ignore
      }
      done();
    }, timeoutMs);
    timer.unref?.();
    try {
      child = (opts.spawnImpl ?? spawn)(binPath, ["--version"], {
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      });
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk: string) => {
        out += chunk;
        if (out.length > 256) out = out.slice(0, 256);
      });
      child.on("error", () => done());
      child.on("close", () => done(out.trim() || undefined));
    } catch {
      done();
    }
  });
}

export interface HerdrReporter {
  handle(event: HerdrLifecycleEvent): void;
  setSession(sessionId: string | undefined): void;
  release(): Promise<void>;
  flush(): Promise<void>;
  snapshot(): HerdrMachine;
}

export function createHerdrReporter(opts: {
  env?: Record<string, string | undefined>;
  configPath?: string;
  send?: (binPath: string, args: string[]) => Promise<void>;
  now?: () => number;
  /** Tests that exercise a live reporter pass true; bun test otherwise stays a no-op. */
  allowInTests?: boolean;
  /** When set, skip the `--version` probe. Production probes and starts without resume argv. */
  resumeSupported?: boolean;
  readVersion?: (binPath: string) => Promise<string | undefined>;
}): HerdrReporter | undefined {
  const env = opts.env ?? process.env;
  if (!opts.allowInTests && env.BUN_TEST) return undefined;
  const pane = detectHerdr(env, opts.configPath);
  if (!pane) return undefined;

  const send = opts.send ?? ((bin, args) => spawnHerdrCli(bin, args));
  let seq = Math.max(1, opts.now?.() ?? Date.now());
  let machine = initialHerdrMachine();
  let queued: { args: string[] } | undefined;
  let inflight = false;
  let released = false;
  let drain: Promise<void> = Promise.resolve();
  let resumeSupported = opts.resumeSupported === true;

  const pump = (): Promise<void> => {
    if (inflight) return drain;
    inflight = true;
    drain = (async () => {
      try {
        while (queued) {
          const next = queued;
          queued = undefined;
          try {
            await send(pane.binPath, next.args);
          } catch {
            // Herdr must never affect the session.
          }
        }
      } finally {
        inflight = false;
        if (queued) void pump();
      }
    })();
    return drain;
  };

  const enqueue = (report: HerdrReport) => {
    if (released && report.method !== "pane.release_agent") return;
    const args =
      report.method === "pane.release_agent" ? buildReleaseAgentCli(pane, report) : buildReportAgentCli(pane, report);
    queued = { args };
    void pump();
  };

  const nextSeq = (): number => {
    seq += 1;
    return seq;
  };

  const reportState = () => {
    enqueue({
      method: "pane.report_agent",
      paneId: pane.paneId,
      source: HERDR_SOURCE,
      agent: HERDR_AGENT,
      seq: nextSeq(),
      state: machine.state,
      message: machine.blockedMessage,
      agentSessionId: resumeSupported ? machine.sessionId : undefined,
      resumeArgv: resumeSupported ? buildResumeArgv(machine.sessionId) : undefined,
    });
  };

  // Guide: report idle as soon as the agent is in the pane, not only after the first turn.
  reportState();

  if (opts.resumeSupported === undefined) {
    const readVersion = opts.readVersion ?? ((bin: string) => readHerdrVersion(bin));
    void readVersion(pane.binPath)
      .then((text) => {
        if (released) return;
        if (!herdrVersionSupportsResume(parseHerdrVersion(text ?? ""))) return;
        resumeSupported = true;
        reportState();
      })
      .catch(() => {
        // Stay on state-only reports.
      });
  }

  return {
    handle(event) {
      const before = machine;
      machine = applyHerdrEvent(machine, event);
      if (before.state !== machine.state || before.blockedDepth !== machine.blockedDepth) reportState();
    },
    setSession(sessionId) {
      const id = sessionId && isSafeToken(sessionId) ? sessionId : undefined;
      if (id === machine.sessionId) return;
      machine = { ...machine, sessionId: id };
      reportState();
    },
    async release() {
      if (released) return;
      released = true;
      enqueue({
        method: "pane.release_agent",
        paneId: pane.paneId,
        source: HERDR_SOURCE,
        agent: HERDR_AGENT,
        seq: nextSeq(),
      });
      await drain;
    },
    flush: () => drain,
    snapshot: () => machine,
  };
}

type UiLike = {
  confirm?: (...args: never[]) => unknown;
  select?: (...args: never[]) => unknown;
  input?: (...args: never[]) => unknown;
  custom?: (...args: never[]) => unknown;
};

const BLOCKED_MESSAGES = {
  confirm: "waiting for approval",
  select: "waiting for a choice",
  input: "waiting for input",
  custom: "waiting for a decision",
} as const;

/** Marks confirm/select/input/custom as Herdr `blocked` while they are open. */
export function wrapUiForBlocked(ui: UiLike | undefined, reporter: HerdrReporter): void {
  if (!ui || (ui as { [UI_WRAPPED]?: boolean })[UI_WRAPPED]) return;
  (ui as { [UI_WRAPPED]?: boolean })[UI_WRAPPED] = true;
  for (const key of ["confirm", "select", "input", "custom"] as const) {
    const original = ui[key];
    if (typeof original !== "function") continue;
    ui[key] = ((...args: never[]) => {
      reporter.handle({ type: "blocked", message: BLOCKED_MESSAGES[key] });
      try {
        const result = (original as (...a: never[]) => unknown).apply(ui, args);
        if (result && typeof (result as Promise<unknown>).then === "function") {
          return Promise.resolve(result).finally(() => reporter.handle({ type: "unblocked" }));
        }
        reporter.handle({ type: "unblocked" });
        return result;
      } catch (err) {
        reporter.handle({ type: "unblocked" });
        throw err;
      }
    }) as never;
  }
}

export function createHerdrExtension(opts: {
  env?: Record<string, string | undefined>;
  configPath?: string;
  send?: (binPath: string, args: string[]) => Promise<void>;
  now?: () => number;
  allowInTests?: boolean;
  resumeSupported?: boolean;
  readVersion?: (binPath: string) => Promise<string | undefined>;
} = {}): InlineExtension {
  return {
    name: "free-pi-herdr",
    factory(pi: ExtensionAPI) {
      const reporter = createHerdrReporter({
        env: opts.env ?? process.env,
        configPath: opts.configPath ?? getConfigPath(),
        send: opts.send,
        now: opts.now,
        allowInTests: opts.allowInTests,
        resumeSupported: opts.resumeSupported,
        readVersion: opts.readVersion,
      });
      if (!reporter) return;

      const bind = (_event: unknown, ctx: ExtensionContext) => {
        wrapUiForBlocked(ctx.ui as UiLike | undefined, reporter);
        reporter.setSession(persistedSessionId(ctx));
      };

      pi.on("session_start", bind);
      pi.on("agent_start", (event, ctx) => {
        bind(event, ctx);
        reporter.handle("agent_start");
      });
      pi.on("agent_settled", () => reporter.handle("agent_settled"));
      pi.on("session_before_compact", (event, ctx) => {
        bind(event, ctx);
        reporter.handle("session_before_compact");
      });
      pi.on("session_compact", () => reporter.handle("session_compact"));
      pi.on("session_compact_failed", () => reporter.handle("session_compact_failed"));
      pi.on("session_shutdown", () => {
        void reporter.release();
      });
    },
  };
}

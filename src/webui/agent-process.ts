// One agent process per open chat. The process is our own headless host
// (agent-host.ts), which speaks pi's JSON-lines RPC protocol: commands in on
// stdin, events and responses out on stdout.
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { AgentState } from "./protocol";

export interface HostCommand {
  command: string;
  args: string[];
}

export interface AgentProcessOptions {
  /** Resume this session; omit to start a new one. */
  sessionId?: string;
  cwd: string;
  agentDir: string;
  /** Exact directory pi stores this folder's sessions in. */
  sessionDir?: string;
  baseUrl: string;
  host: HostCommand;
  env?: NodeJS.ProcessEnv;
  readyTimeoutMs?: number;
  requestTimeoutMs?: number;
  spawnImpl?: typeof spawn;
  /** Non-JSON host output (stray logs, warnings) ends up here. */
  onLog?: (line: string) => void;
}

export type AgentWireMessage = Record<string, unknown>;

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const DEFAULT_READY_TIMEOUT_MS = 120_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
const STDERR_TAIL_LINES = 200;

export class AgentProcess {
  readonly child: ChildProcess;
  readonly cwd: string;
  sessionId?: string;
  sessionFile?: string;
  state?: AgentState;
  lastUsed = Date.now();
  readonly startedAt = Date.now();
  exited = false;

  private readonly pending = new Map<string, Pending>();
  private readonly listeners = new Set<(message: AgentWireMessage) => void>();
  private readonly exitListeners = new Set<(info: { code: number | null; signal: string | null }) => void>();
  private readonly stderrLines: string[] = [];
  private readonly requestTimeoutMs: number;
  private readonly onLog?: (line: string) => void;
  private requestSeq = 0;

  private constructor(child: ChildProcess, options: AgentProcessOptions) {
    this.child = child;
    this.cwd = options.cwd;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.onLog = options.onLog;
  }

  /** Spawn the host and wait for its `ready` line. */
  static async start(options: AgentProcessOptions): Promise<AgentProcess> {
    const args = [
      ...options.host.args,
      "--cwd",
      options.cwd,
      "--agent-dir",
      options.agentDir,
      "--session-dir",
      options.sessionDir ?? join(options.agentDir, "sessions"),
      "--base-url",
      options.baseUrl,
    ];
    if (options.sessionId) args.push("--session", options.sessionId);
    const spawnImpl = options.spawnImpl ?? spawn;
    const child = spawnImpl(options.host.command, args, {
      cwd: options.cwd,
      env: { ...process.env, ...options.env, FREEPI_WEBUI_HOST: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const agent = new AgentProcess(child, options);
    await agent.waitForReady(options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
    return agent;
  }

  private waitForReady(timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.kill();
        done(new Error(`The agent did not start within ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      const onExit = () => {
        const tail = this.stderrTail.trim();
        done(new Error(tail ? `The agent exited during startup.\n${tail}` : "The agent exited during startup."));
      };
      const done = (error?: Error) => {
        clearTimeout(timer);
        this.readyHandler = undefined;
        this.exitListeners.delete(onExit);
        if (error) reject(error);
        else resolve();
      };
      this.readyHandler = done;
      this.exitListeners.add(onExit);
      this.attach();
    });
  }

  private readyHandler?: (error?: Error) => void;

  private attach(): void {
    this.child.stderr?.setEncoding("utf8");
    this.child.stderr?.on("data", (chunk: string) => {
      for (const line of String(chunk).split("\n")) {
        if (!line.trim()) continue;
        this.stderrLines.push(line);
        if (this.stderrLines.length > STDERR_TAIL_LINES) this.stderrLines.shift();
        this.onLog?.(line);
      }
    });

    this.child.once("error", (error: Error) => {
      this.finish(null, null);
      this.readyHandler?.(error);
    });
    this.child.once("exit", (code, signal) => this.finish(code, signal));
    this.child.stdin?.on("error", () => {});

    if (!this.child.stdout) throw new Error("agent process has no stdout");
    const lines = createInterface({ input: this.child.stdout });
    lines.on("line", (line) => this.handleLine(line));
  }

  private handleLine(line: string): void {
    const text = line.trim();
    if (!text) return;
    let message: AgentWireMessage;
    try {
      message = JSON.parse(text) as AgentWireMessage;
    } catch {
      this.stderrLines.push(text);
      if (this.stderrLines.length > STDERR_TAIL_LINES) this.stderrLines.shift();
      this.onLog?.(text);
      return;
    }
    const type = message.type;
    if (type === "ready") {
      this.sessionId = typeof message.sessionId === "string" ? message.sessionId : this.sessionId;
      if (typeof message.sessionFile === "string") this.sessionFile = message.sessionFile;
      this.readyHandler?.();
      return;
    }
    if (type === "host_error") {
      const message_ = typeof message.message === "string" ? message.message : "The agent host reported an error.";
      this.readyHandler?.(new Error(message_));
      this.emit({ ...message, type: "host_error" });
      return;
    }
    if (type === "response") {
      const id = typeof message.id === "string" ? message.id : undefined;
      const entry = id ? this.pending.get(id) : undefined;
      if (entry && id) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        if (message.success === false) entry.reject(new Error(String(message.error ?? "Request failed")));
        else entry.resolve(message.data);
        return;
      }
      if (message.success === false) this.emit(message);
      return;
    }
    this.emit(message);
  }

  private finish(code: number | null, signal: string | null): void {
    if (this.exited) return;
    this.exited = true;
    const error = new Error(this.stderrTail.trim() || `The agent exited (${code ?? signal ?? "unknown"}).`);
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    for (const listener of this.exitListeners) listener({ code, signal });
  }

  private emit(message: AgentWireMessage): void {
    this.lastUsed = Date.now();
    for (const listener of this.listeners) {
      try {
        listener(message);
      } catch {
        // A broken subscriber must not take the agent down.
      }
    }
  }

  subscribe(listener: (message: AgentWireMessage) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onExit(listener: (info: { code: number | null; signal: string | null }) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }

  get stderrTail(): string {
    return this.stderrLines.join("\n");
  }

  /** Fire-and-forget command (no response correlation). */
  send(command: Record<string, unknown>): void {
    if (this.exited || !this.child.stdin?.writable) return;
    this.child.stdin.write(`${JSON.stringify(command)}\n`);
    this.lastUsed = Date.now();
  }

  /** Send a command and resolve with its `data` payload. */
  request<T = unknown>(command: Record<string, unknown>, timeoutMs = this.requestTimeoutMs): Promise<T> {
    if (this.exited) return Promise.reject(new Error("The agent has exited."));
    const id = `w${++this.requestSeq}`;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`The agent did not answer "${String(command.type)}" in time.`));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer });
      try {
        this.child.stdin?.write(`${JSON.stringify({ ...command, id })}\n`);
        this.lastUsed = Date.now();
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  /** Current session state straight from the agent. */
  async refreshState(): Promise<AgentState | undefined> {
    const [raw, levels] = await Promise.all([
      this.request<Record<string, unknown>>({ type: "get_state" }, 30_000).catch(() => undefined),
      this.request<{ levels?: unknown }>({ type: "get_available_thinking_levels" }, 30_000).catch(() => undefined),
    ]);
    if (!raw) return undefined;
    const availableLevels = Array.isArray(levels?.levels)
      ? levels.levels.filter((level): level is string => typeof level === "string")
      : undefined;
    const model = raw.model as { provider?: string; id?: string; name?: string } | undefined;
    this.state = {
      sessionId: String(raw.sessionId ?? this.sessionId ?? ""),
      ...(typeof raw.sessionName === "string" ? { sessionName: raw.sessionName } : {}),
      ...(typeof raw.sessionFile === "string" ? { sessionFile: raw.sessionFile } : {}),
      ...(model?.id ? { model: { provider: String(model.provider ?? ""), id: model.id, ...(model.name ? { name: model.name } : {}) } } : {}),
      ...(typeof raw.thinkingLevel === "string" ? { thinkingLevel: raw.thinkingLevel } : {}),
      ...(availableLevels?.length ? { thinkingLevels: availableLevels } : {}),
      isStreaming: raw.isStreaming === true,
      ...(typeof raw.isCompacting === "boolean" ? { isCompacting: raw.isCompacting } : {}),
      messageCount: typeof raw.messageCount === "number" ? raw.messageCount : 0,
      ...(typeof raw.pendingMessageCount === "number" ? { pendingMessageCount: raw.pendingMessageCount } : {}),
    };
    if (this.state.sessionFile) this.sessionFile = this.state.sessionFile;
    if (this.state.sessionId) this.sessionId = this.state.sessionId;
    return this.state;
  }

  kill(signal: NodeJS.Signals = "SIGTERM"): void {
    if (this.exited) return;
    try {
      this.child.kill(signal);
    } catch {
      // Already gone.
    }
    setTimeout(() => {
      if (!this.exited) {
        try {
          this.child.kill("SIGKILL");
        } catch {}
      }
    }, 2_000).unref?.();
  }
}

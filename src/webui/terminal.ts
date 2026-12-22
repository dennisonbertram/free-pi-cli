// Interactive shell sessions for the web UI terminal panel.
//
// Node cannot allocate a pseudo terminal on its own, so on POSIX we run the
// user's shell under `script`, which does allocate one: readline, colours, tab
// completion and job control all behave like a real terminal. The window size
// is fixed when the pty is created (the browser reports its own), because
// `script` gives us no handle to resize it; reopening the panel or pressing
// Restart picks up a new size. Windows has no `script`, so it falls back to a
// pipe-backed shell: commands run, but there is no line editing.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";

export type TerminalChunk =
  | { kind: "ready"; id: string; shell: string; cwd: string; cols: number; rows: number; pty: boolean }
  | { kind: "data"; data: string }
  | { kind: "exit"; code: number | null; signal: string | null };

export interface TerminalOptions {
  cwd: string;
  cols?: number;
  rows?: number;
  shell?: string;
  env?: NodeJS.ProcessEnv;
}

const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 30;
const SCROLLBACK_BYTES = 256 * 1024;
const MAX_INPUT_BYTES = 64 * 1024;

function clamp(value: number | undefined, min: number, max: number, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function defaultShell(): string {
  if (process.platform === "win32") return process.env.ComSpec ?? "cmd.exe";
  return process.env.SHELL ?? "/bin/sh";
}

function ptyCommand(shell: string, cols: number, rows: number): { command: string; args: string[] } | undefined {
  if (process.platform === "win32") return undefined;
  if (!existsSync("/usr/bin/script") && !existsSync("/bin/script")) return undefined;
  // `stty` runs before the shell so the resize never shows up in the transcript.
  const inner = `stty cols ${cols} rows ${rows} 2>/dev/null; exec ${JSON.stringify(shell)} -i`;
  if (process.platform === "darwin") return { command: "script", args: ["-q", "/dev/null", "sh", "-c", inner] };
  return { command: "script", args: ["-qfc", inner, "/dev/null"] };
}

export class TerminalSession {
  readonly id = randomUUID();
  readonly shell: string;
  readonly cwd: string;
  cols: number;
  rows: number;
  readonly pty: boolean;
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly listeners = new Set<(chunk: TerminalChunk) => void>();
  private readonly exitListeners = new Set<(chunk: Extract<TerminalChunk, { kind: "exit" }>) => void>();
  private scrollback = "";
  private exit?: Extract<TerminalChunk, { kind: "exit" }>;
  private killed = false;
  lastUsed = Date.now();

  constructor(options: TerminalOptions) {
    this.cwd = options.cwd;
    this.shell = options.shell ?? defaultShell();
    this.cols = clamp(options.cols, 20, 400, DEFAULT_COLS);
    this.rows = clamp(options.rows, 5, 200, DEFAULT_ROWS);
    const pty = ptyCommand(this.shell, this.cols, this.rows);
    this.pty = pty !== undefined;
    const env: NodeJS.ProcessEnv = {
      ...(options.env ?? process.env),
      TERM: "xterm-256color",
      // Keeps the prompt to one line even when the user's rc installs a banner.
      PROMPT_COMMAND: "",
    };
    const [command, args] = pty ? [pty.command, pty.args] : [this.shell, process.platform === "win32" ? [] : ["-i"]];
    this.child = spawn(command, args, { cwd: this.cwd, env, stdio: ["pipe", "pipe", "pipe"] }) as ChildProcessWithoutNullStreams;
    this.child.stdout.on("data", (chunk: Buffer) => this.emit({ kind: "data", data: chunk.toString("utf8") }));
    this.child.stderr.on("data", (chunk: Buffer) => this.emit({ kind: "data", data: chunk.toString("utf8") }));
    this.child.on("error", (error) => {
      this.emit({ kind: "data", data: `\r\n[shell error] ${error.message}\r\n` });
      this.finish(null, null);
    });
    this.child.on("close", (code, signal) => this.finish(code, signal));
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get exited(): boolean {
    return this.exit !== undefined || this.killed;
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }

  get replay(): TerminalChunk[] {
    const ready: TerminalChunk = { kind: "ready", id: this.id, shell: this.shell, cwd: this.cwd, cols: this.cols, rows: this.rows, pty: this.pty };
    return this.scrollback ? [ready, { kind: "data", data: this.scrollback }] : [ready];
  }

  subscribe(listener: (chunk: TerminalChunk) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onExit(listener: (chunk: Extract<TerminalChunk, { kind: "exit" }>) => void): () => void {
    if (this.exit) {
      listener(this.exit);
      return () => {};
    }
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  write(data: string): void {
    if (this.exited || typeof data !== "string" || data.length === 0) return;
    if (Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES) return;
    this.lastUsed = Date.now();
    this.child.stdin.write(data);
  }

  /** Best effort: without a pty handle the size only applies at creation time. */
  resize(cols: number, rows: number): { cols: number; rows: number } {
    this.cols = clamp(cols, 20, 400, this.cols);
    this.rows = clamp(rows, 5, 200, this.rows);
    return { cols: this.cols, rows: this.rows };
  }

  kill(): void {
    if (this.killed) return;
    this.killed = true;
    if (this.child.exitCode !== null || this.child.signalCode !== null) return;
    try {
      this.child.stdin.end();
      this.child.kill("SIGTERM");
      setTimeout(() => {
        if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL");
      }, 1500).unref?.();
    } catch {
      // Already gone.
    }
  }

  private emit(chunk: TerminalChunk): void {
    if (chunk.kind === "data") {
      this.scrollback = (this.scrollback + chunk.data).slice(-SCROLLBACK_BYTES);
    }
    for (const listener of this.listeners) listener(chunk);
  }

  private finish(code: number | null, signal: string | null): void {
    if (this.exit) return;
    this.exit = { kind: "exit", code, signal };
    for (const listener of this.listeners) listener(this.exit);
    for (const listener of this.exitListeners) listener(this.exit);
    this.exitListeners.clear();
  }
}

export class TerminalManager {
  private readonly sessions = new Map<string, TerminalSession>();
  private readonly sweeper: NodeJS.Timeout;

  constructor(
    private readonly options: { idleTimeoutMs?: number; onLog?: (line: string) => void } = {},
  ) {
    const interval = Math.min(60_000, Math.max(10_000, (options.idleTimeoutMs ?? 600_000) / 4));
    this.sweeper = setInterval(() => this.sweep(), interval);
    this.sweeper.unref?.();
  }

  create(options: TerminalOptions): TerminalSession {
    const session = new TerminalSession(options);
    this.sessions.set(session.id, session);
    session.onExit((chunk) => {
      this.options.onLog?.(`[terminal ${session.id.slice(0, 8)}] exited ${chunk.code ?? chunk.signal ?? ""}`.trim());
    });
    return session;
  }

  get(id: string): TerminalSession | undefined {
    return this.sessions.get(id);
  }

  kill(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    this.sessions.delete(id);
    session.kill();
    return true;
  }

  shutdown(): void {
    clearInterval(this.sweeper);
    for (const session of this.sessions.values()) session.kill();
    this.sessions.clear();
  }

  /** Sessions nobody is watching are closed so shells cannot pile up. */
  private sweep(): void {
    const now = Date.now();
    const idle = this.options.idleTimeoutMs ?? 600_000;
    for (const [id, session] of this.sessions) {
      if (session.subscriberCount > 0) continue;
      if (session.exited || now - session.lastUsed > idle) {
        this.sessions.delete(id);
        session.kill();
      }
    }
  }
}

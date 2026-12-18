// Background shell job manager, bounded ring-buffer output store, tool definitions
// (bg_output, bg_stop, bg_list), and the /jobs slash command (#1896).
//
// Security: launching a background command still goes through the `bash` tool
// (`tool-aliases.ts`) so `tool-guard.ts`, `hive-guard.ts`, `hive.ts`, and
// `shell-sandbox.ts` apply identically to foreground and background runs. When
// sandboxed, `taken.finish()` is held until the background process exits or is
// stopped (never run prematurely while the child is alive).
import type { AgentToolResult, BashSpawnHook, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";

export const BG_OUTPUT_TOOL_NAME = "bg_output";
export const BG_STOP_TOOL_NAME = "bg_stop";
export const BG_LIST_TOOL_NAME = "bg_list";
export const BG_TOOL_NAMES = [BG_OUTPUT_TOOL_NAME, BG_STOP_TOOL_NAME, BG_LIST_TOOL_NAME] as const;

export const DEFAULT_BG_MAX_BUFFER_BYTES = 512 * 1024;
export const DEFAULT_BG_MAX_OUTPUT_RETURN_BYTES = 32 * 1024;
export const DEFAULT_BG_MAX_CONCURRENT_JOBS = 16;
export const DEFAULT_BG_MAX_TOTAL_JOBS = 32;
export const DEFAULT_BG_STOP_GRACE_MS = 500;
const MAX_TIMEOUT_MS = 2_147_483_647;
const MAX_TIMEOUT_SECONDS = MAX_TIMEOUT_MS / 1000;
const BG_STATUS_KEY = "bg-jobs";

export type BgJobStatus = "running" | "exited" | "stopped";

export interface RingReadResult {
  text: string;
  startOffset: number;
  nextOffset: number;
  hasMore: boolean;
  truncatedBefore: boolean;
  droppedBytes: number;
  totalBytes: number;
  bufferedBytes: number;
}

export interface RingTailResult {
  text: string;
  totalBytes: number;
  droppedBytes: number;
  bufferedBytes: number;
  truncatedByBytes: boolean;
}

/** Skip up to 3 UTF-8 continuation bytes (`10xxxxxx`) at the start of a trimmed slice. */
function trimLeadingUtf8Continuations(buf: Buffer): Buffer {
  let i = 0;
  while (i < buf.length && i < 3 && (buf[i]! & 0xc0) === 0x80) i++;
  return i === 0 ? buf : buf.subarray(i);
}

/** Avoid cutting in the middle of a multi-byte UTF-8 sequence at `maxLen`. */
function sliceUtf8Safe(buf: Buffer, maxLen: number): Buffer {
  if (buf.length <= maxLen) return buf;
  let end = maxLen;
  // Walk back over any continuation bytes at the cut point, plus their leading byte.
  if (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    while (end > 0 && (buf[end - 1]! & 0xc0) === 0x80) end--;
    if (end > 0) end--;
  }
  return buf.subarray(0, end);
}

/**
 * Fixed-capacity byte ring buffer for background command output.
 * Retains the most recent `maxBytes` of UTF-8 output while tracking monotonic byte offsets.
 */
export class OutputRingBuffer {
  private chunks: Buffer[] = [];
  private _bufferedBytes = 0;
  private _totalBytes = 0;

  constructor(readonly maxBytes: number = DEFAULT_BG_MAX_BUFFER_BYTES) {
    if (!Number.isFinite(maxBytes) || maxBytes < 1) {
      throw new Error(`OutputRingBuffer maxBytes must be >= 1 (got ${maxBytes})`);
    }
  }

  get totalBytes(): number {
    return this._totalBytes;
  }

  get bufferedBytes(): number {
    return this._bufferedBytes;
  }

  get droppedBytes(): number {
    return this._totalBytes - this._bufferedBytes;
  }

  append(data: Buffer | string): void {
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    if (buf.length === 0) return;
    this._totalBytes += buf.length;

    if (buf.length >= this.maxBytes) {
      const kept = trimLeadingUtf8Continuations(buf.subarray(buf.length - this.maxBytes));
      this.chunks = kept.length > 0 ? [Buffer.from(kept)] : [];
      this._bufferedBytes = kept.length;
      return;
    }

    this.chunks.push(buf);
    this._bufferedBytes += buf.length;

    while (this._bufferedBytes > this.maxBytes && this.chunks.length > 0) {
      const excess = this._bufferedBytes - this.maxBytes;
      const head = this.chunks[0]!;
      if (head.length <= excess) {
        this.chunks.shift();
        this._bufferedBytes -= head.length;
      } else {
        const trimmed = trimLeadingUtf8Continuations(head.subarray(excess));
        this._bufferedBytes -= head.length - trimmed.length;
        if (trimmed.length === 0) this.chunks.shift();
        else this.chunks[0] = trimmed;
        break;
      }
    }

    // If shifting a whole chunk exposed a split multi-byte UTF-8 sequence, trim the orphan continuations.
    while (this.chunks.length > 0) {
      const head = this.chunks[0]!;
      const cleaned = trimLeadingUtf8Continuations(head);
      if (cleaned.length === head.length) break;
      this._bufferedBytes -= head.length - cleaned.length;
      if (cleaned.length === 0) this.chunks.shift();
      else {
        this.chunks[0] = cleaned;
        break;
      }
    }
  }

  readFrom(offset = 0, maxReturnBytes: number = DEFAULT_BG_MAX_OUTPUT_RETURN_BYTES): RingReadResult {
    const requested = Math.max(0, Math.floor(offset));
    const availableFrom = this.droppedBytes;
    const startOffset = Math.max(requested, availableFrom);
    const truncatedBefore = requested < availableFrom;

    if (startOffset >= this._totalBytes || this.chunks.length === 0) {
      return {
        text: "",
        startOffset: this._totalBytes,
        nextOffset: this._totalBytes,
        hasMore: false,
        truncatedBefore,
        droppedBytes: availableFrom,
        totalBytes: this._totalBytes,
        bufferedBytes: this._bufferedBytes,
      };
    }

    const combined = Buffer.concat(this.chunks, this._bufferedBytes);
    const relStart = startOffset - availableFrom;
    const cleanStart = trimLeadingUtf8Continuations(combined.subarray(relStart));
    const actualStartOffset = startOffset + (combined.length - relStart - cleanStart.length);
    const slice = sliceUtf8Safe(cleanStart, maxReturnBytes);
    const nextOffset = actualStartOffset + slice.length;

    return {
      text: slice.toString("utf8"),
      startOffset: actualStartOffset,
      nextOffset,
      hasMore: nextOffset < this._totalBytes,
      truncatedBefore,
      droppedBytes: availableFrom,
      totalBytes: this._totalBytes,
      bufferedBytes: this._bufferedBytes,
    };
  }

  tailLines(lines: number, maxReturnBytes: number = DEFAULT_BG_MAX_OUTPUT_RETURN_BYTES): RingTailResult {
    const n = Math.max(1, Math.floor(lines));
    const availableFrom = this.droppedBytes;
    if (this._bufferedBytes === 0) {
      return {
        text: "",
        totalBytes: this._totalBytes,
        droppedBytes: availableFrom,
        bufferedBytes: 0,
        truncatedByBytes: false,
      };
    }
    const combined = Buffer.concat(this.chunks, this._bufferedBytes);
    const truncatedByBytes = combined.length > maxReturnBytes;
    const rawTail = truncatedByBytes
      ? trimLeadingUtf8Continuations(combined.subarray(combined.length - maxReturnBytes))
      : combined;
    const text = rawTail.toString("utf8");
    const split = text.replace(/\r?\n$/, "").split(/\r?\n/);
    const selected = split.slice(-n).join("\n");
    return {
      text: selected,
      totalBytes: this._totalBytes,
      droppedBytes: availableFrom,
      bufferedBytes: this._bufferedBytes,
      truncatedByBytes,
    };
  }
}

export function killProcessGroup(
  pid: number,
  signal: NodeJS.Signals = "SIGKILL",
  platform: NodeJS.Platform = process.platform,
  sync = false,
): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (platform === "win32") {
    const taskkill = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
    const args = ["/F", "/T", "/PID", String(pid)];
    try {
      if (sync) {
        spawnSync(taskkill, args, { stdio: "ignore", windowsHide: true, timeout: 3000 });
      } else {
        const killer = spawn(taskkill, args, { stdio: "ignore", detached: true, windowsHide: true });
        killer.once("error", () => {});
      }
    } catch {
      // ignore if taskkill fails
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // process already gone
    }
  }
}

export type BgJobSnapshot = {
  id: string;
  command: string;
  cwd: string;
  pid: number | undefined;
  status: BgJobStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  startedAt: number;
  endedAt: number | undefined;
  totalBytes: number;
  bufferedBytes: number;
  droppedBytes: number;
  error?: string;
};

export interface StartBgJobSpec {
  /** Human-readable command shown in listings and summaries. */
  displayCommand: string;
  /** Executable to spawn (shell binary). */
  executable: string;
  /** Arguments passed to `executable`. */
  args: string[];
  /** Optional stdin payload (e.g. legacy WSL bash `-s`). */
  stdinText?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutSeconds?: number;
  /** Invoked once when the process exits or is terminated (used for sandbox cleanup). */
  onFinish?: () => void;
}

export interface BgShellManagerOptions {
  maxBufferBytes?: number;
  maxOutputReturnBytes?: number;
  maxConcurrentJobs?: number;
  maxTotalJobs?: number;
  stopGraceMs?: number;
  platform?: NodeJS.Platform;
  onChange?: (runningCount: number) => void;
  /** Register process.on("exit") synchronous cleanup. Default: true. */
  registerExitHook?: boolean;
}

interface InternalJob {
  id: string;
  command: string;
  cwd: string;
  pid: number | undefined;
  status: BgJobStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  startedAt: number;
  endedAt: number | undefined;
  buffer: OutputRingBuffer;
  lastReadOffset: number;
  error?: string;
  child: ChildProcess;
  stopping: boolean;
  settled: boolean;
  timeoutTimer?: ReturnType<typeof setTimeout>;
  onFinish?: () => void;
  finishCalled: boolean;
  exitPromise: Promise<void>;
  resolveExit: () => void;
}

function toSnapshot(job: InternalJob): BgJobSnapshot {
  return {
    id: job.id,
    command: job.command,
    cwd: job.cwd,
    pid: job.pid,
    status: job.status,
    exitCode: job.exitCode,
    signal: job.signal,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    totalBytes: job.buffer.totalBytes,
    bufferedBytes: job.buffer.bufferedBytes,
    droppedBytes: job.buffer.droppedBytes,
    ...(job.error ? { error: job.error } : {}),
  };
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatDuration(ms: number): string {
  const secs = Math.max(0, ms) / 1000;
  if (secs < 60) return `${secs < 10 ? secs.toFixed(1) : Math.floor(secs)}s`;
  const m = Math.floor(secs / 60);
  const s = Math.floor(secs % 60);
  return `${m}m ${s}s`;
}

export function formatJobStatus(job: Pick<BgJobSnapshot, "status" | "exitCode" | "signal">): string {
  if (job.status === "running") return "running";
  if (job.status === "stopped") return job.signal ? `stopped (${job.signal})` : "stopped";
  if (job.exitCode !== null) return `exited (code ${job.exitCode})`;
  if (job.signal) return `exited (${job.signal})`;
  return "exited";
}

export function resolveTimeoutMs(timeoutSeconds: number | undefined): number | undefined {
  if (timeoutSeconds === undefined) return undefined;
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) {
    throw new Error("Invalid timeout: must be a finite number of seconds");
  }
  const ms = timeoutSeconds * 1000;
  if (ms > MAX_TIMEOUT_MS) {
    throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
  }
  return ms;
}

export function buildShellEnv(ctx?: Pick<ExtensionContext, "model" | "thinkingLevel" | "sessionManager">): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PI_SESSION_ID;
  delete env.PI_SESSION_FILE;
  delete env.PI_PROVIDER;
  delete env.PI_MODEL;
  delete env.PI_REASONING_LEVEL;
  if (ctx) {
    const sid = ctx.sessionManager?.getSessionId?.();
    if (sid) env.PI_SESSION_ID = sid;
    const sessionFile = ctx.sessionManager?.getSessionFile?.();
    if (sessionFile) env.PI_SESSION_FILE = sessionFile;
    if (ctx.model) {
      env.PI_PROVIDER = ctx.model.provider;
      env.PI_MODEL = ctx.model.id;
    }
    if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
  }
  return env;
}

export function applySpawnHook(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  spawnHook?: BashSpawnHook,
): { command: string; cwd: string; env: NodeJS.ProcessEnv } {
  const base = { command, cwd, env };
  return spawnHook ? spawnHook(base) : base;
}

export class BgShellManager {
  private readonly maxBufferBytes: number;
  private readonly maxOutputReturnBytes: number;
  private readonly maxConcurrentJobs: number;
  private readonly maxTotalJobs: number;
  private readonly stopGraceMs: number;
  private readonly platform: NodeJS.Platform;
  private onChange?: (runningCount: number) => void;

  private readonly jobs = new Map<string, InternalJob>();
  private nextSeq = 1;
  private exitHandler?: () => void;

  constructor(opts: BgShellManagerOptions = {}) {
    this.maxBufferBytes = opts.maxBufferBytes ?? DEFAULT_BG_MAX_BUFFER_BYTES;
    this.maxOutputReturnBytes = opts.maxOutputReturnBytes ?? DEFAULT_BG_MAX_OUTPUT_RETURN_BYTES;
    this.maxConcurrentJobs = opts.maxConcurrentJobs ?? DEFAULT_BG_MAX_CONCURRENT_JOBS;
    this.maxTotalJobs = opts.maxTotalJobs ?? DEFAULT_BG_MAX_TOTAL_JOBS;
    this.stopGraceMs = opts.stopGraceMs ?? DEFAULT_BG_STOP_GRACE_MS;
    this.platform = opts.platform ?? process.platform;
    this.onChange = opts.onChange;

    if (opts.registerExitHook !== false) {
      this.exitHandler = () => this.killAllSync();
      process.on("exit", this.exitHandler);
    }
  }

  setOnChange(cb: ((runningCount: number) => void) | undefined): void {
    this.onChange = cb;
  }

  runningCount(): number {
    let n = 0;
    for (const j of this.jobs.values()) if (j.status === "running") n++;
    return n;
  }

  list(): BgJobSnapshot[] {
    return [...this.jobs.values()].map(toSnapshot);
  }

  get(jobId: string): BgJobSnapshot | undefined {
    const job = this.jobs.get(jobId);
    return job ? toSnapshot(job) : undefined;
  }

  clearFinished(): number {
    let removed = 0;
    for (const [id, job] of this.jobs) {
      if (job.status !== "running") {
        this.jobs.delete(id);
        removed++;
      }
    }
    if (removed > 0) this.notifyChange();
    return removed;
  }

  private evictFinishedIfNeeded(): void {
    if (this.jobs.size < this.maxTotalJobs) return;
    for (const [id, job] of this.jobs) {
      if (job.status !== "running") {
        this.jobs.delete(id);
        if (this.jobs.size < this.maxTotalJobs) break;
      }
    }
  }

  private notifyChange(): void {
    try {
      this.onChange?.(this.runningCount());
    } catch {
      // UI status updates must never break job lifecycle
    }
  }

  private invokeFinish(job: InternalJob): void {
    if (job.finishCalled) return;
    job.finishCalled = true;
    try {
      job.onFinish?.();
    } catch {
      // best effort cleanup
    }
  }

  async start(spec: StartBgJobSpec): Promise<BgJobSnapshot> {
    const timeoutMs = resolveTimeoutMs(spec.timeoutSeconds);
    if (this.runningCount() >= this.maxConcurrentJobs) {
      spec.onFinish?.();
      throw new Error(
        `Too many background jobs running (${this.maxConcurrentJobs} max). Stop a running job with ${BG_STOP_TOOL_NAME} first.`,
      );
    }
    if (!existsSync(spec.cwd)) {
      spec.onFinish?.();
      throw new Error(`Working directory does not exist: ${spec.cwd}`);
    }

    this.evictFinishedIfNeeded();

    const id = `bg-${this.nextSeq++}`;
    let child: ChildProcess;
    try {
      child = spawn(spec.executable, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        detached: this.platform !== "win32",
        stdio: [spec.stdinText !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      try {
        spec.onFinish?.();
      } catch {
        // ignore cleanup error
      }
      throw err;
    }

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((r) => {
      resolveExit = r;
    });

    const job: InternalJob = {
      id,
      command: spec.displayCommand,
      cwd: spec.cwd,
      pid: child.pid,
      status: "running",
      exitCode: null,
      signal: null,
      startedAt: Date.now(),
      endedAt: undefined,
      buffer: new OutputRingBuffer(this.maxBufferBytes),
      lastReadOffset: 0,
      child,
      stopping: false,
      settled: false,
      onFinish: spec.onFinish,
      finishCalled: false,
      exitPromise,
      resolveExit,
    };

    const settle = (code: number | null, sig: NodeJS.Signals | null, errMsg?: string) => {
      if (job.settled) return;
      job.settled = true;
      if (job.timeoutTimer) {
        clearTimeout(job.timeoutTimer);
        job.timeoutTimer = undefined;
      }
      job.exitCode = code;
      job.signal = sig;
      job.status = job.stopping ? "stopped" : "exited";
      job.endedAt = Date.now();
      if (errMsg) {
        job.error = errMsg;
        job.buffer.append(`[spawn error: ${errMsg}]\n`);
      }
      this.invokeFinish(job);
      this.notifyChange();
      job.resolveExit();
    };

    child.stdout?.on("data", (chunk: Buffer | string) => job.buffer.append(chunk));
    child.stderr?.on("data", (chunk: Buffer | string) => job.buffer.append(chunk));

    if (spec.stdinText !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(spec.stdinText);
    }

    // Wait for spawn confirmation (or immediate spawn failure such as ENOENT) before returning the job handle.
    await new Promise<void>((resolve, reject) => {
      let spawned = false;
      const onSpawn = () => {
        spawned = true;
        job.pid = child.pid;
        cleanupStartListeners();
        resolve();
      };
      const onError = (err: Error) => {
        cleanupStartListeners();
        if (!spawned) {
          settle(null, null, err.message);
          reject(err);
        } else {
          settle(null, null, err.message);
        }
      };
      const cleanupStartListeners = () => {
        child.off("spawn", onSpawn);
        child.off("error", onError);
      };
      child.once("spawn", onSpawn);
      child.once("error", onError);
    });

    child.on("error", (err: Error) => {
      settle(null, null, err.message);
    });
    child.on("close", (code, sig) => {
      settle(code, sig);
    });

    if (timeoutMs !== undefined) {
      job.timeoutTimer = setTimeout(() => {
        job.buffer.append(`\n[background job timed out after ${spec.timeoutSeconds}s]\n`);
        void this.stop(id);
      }, timeoutMs);
      job.timeoutTimer.unref?.();
    }

    this.jobs.set(id, job);
    this.notifyChange();
    return toSnapshot(job);
  }

  readOutput(
    jobId: string,
    opts: { offset?: number; tailLines?: number; maxBytes?: number } = {},
  ): { found: false } | { found: true; job: BgJobSnapshot; mode: "range"; read: RingReadResult } | { found: true; job: BgJobSnapshot; mode: "tail"; tail: RingTailResult } {
    const job = this.jobs.get(jobId);
    if (!job) return { found: false };
    const maxBytes = opts.maxBytes ?? this.maxOutputReturnBytes;

    if (opts.tailLines !== undefined) {
      const tail = job.buffer.tailLines(opts.tailLines, maxBytes);
      return { found: true, job: toSnapshot(job), mode: "tail", tail };
    }

    const incremental = opts.offset === undefined;
    const startFrom = incremental ? job.lastReadOffset : opts.offset!;
    const read = job.buffer.readFrom(startFrom, maxBytes);
    if (incremental) job.lastReadOffset = read.nextOffset;
    return { found: true, job: toSnapshot(job), mode: "range", read };
  }

  async stop(jobId: string): Promise<{ found: false } | { found: true; alreadyStopped: boolean; job: BgJobSnapshot }> {
    const job = this.jobs.get(jobId);
    if (!job) return { found: false };
    if (job.status !== "running") {
      return { found: true, alreadyStopped: true, job: toSnapshot(job) };
    }

    job.stopping = true;
    const pid = job.pid ?? job.child.pid;
    if (pid) {
      killProcessGroup(pid, "SIGTERM", this.platform, false);
      const exited = await Promise.race([
        job.exitPromise.then(() => true),
        new Promise<boolean>((r) => {
          const t = setTimeout(() => r(false), this.stopGraceMs);
          t.unref?.();
        }),
      ]);
      if (!exited && !job.settled) {
        killProcessGroup(pid, "SIGKILL", this.platform, false);
        await Promise.race([
          job.exitPromise,
          new Promise<void>((r) => {
            const t = setTimeout(r, 2000);
            t.unref?.();
          }),
        ]);
      }
    }
    this.invokeFinish(job);
    return { found: true, alreadyStopped: false, job: toSnapshot(job) };
  }

  async stopAll(): Promise<number> {
    const running = [...this.jobs.values()].filter((j) => j.status === "running");
    if (running.length === 0) return 0;
    await Promise.all(running.map((j) => this.stop(j.id)));
    return running.length;
  }

  /** Synchronously terminates all running child process groups (safe inside `process.on("exit")`). */
  killAllSync(): void {
    for (const job of this.jobs.values()) {
      if (job.status !== "running") continue;
      job.stopping = true;
      const pid = job.pid ?? job.child.pid;
      if (pid) killProcessGroup(pid, "SIGKILL", this.platform, true);
      this.invokeFinish(job);
    }
  }

  async shutdownAll(): Promise<void> {
    if (this.exitHandler) {
      process.off("exit", this.exitHandler);
      this.exitHandler = undefined;
    }
    await this.stopAll();
  }
}

export function formatJobsList(jobs: readonly BgJobSnapshot[], now = Date.now()): string {
  if (jobs.length === 0) return "No background jobs in this session.";
  return jobs
    .map((j) => {
      const elapsed = formatDuration((j.endedAt ?? now) - j.startedAt);
      const pidPart = j.pid ? ` · pid ${j.pid}` : "";
      const cmdPreview = j.command.replace(/\s+/g, " ").trim();
      const shortCmd = cmdPreview.length > 80 ? `${cmdPreview.slice(0, 79)}…` : cmdPreview;
      return `${j.id} · ${formatJobStatus(j)}${pidPart} · ${elapsed} · ${formatBytes(j.totalBytes)} · ${shortCmd}`;
    })
    .join("\n");
}

const BG_OUTPUT_PARAMS = Type.Object({
  job_id: Type.String({ description: "Background job id returned by bash (for example \"bg-1\")." }),
  offset: Type.Optional(
    Type.Number({
      description:
        "Byte offset to read from. Omit to read unread output since the last check; pass 0 to read from the start of retained output.",
    }),
  ),
  tail_lines: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 500,
      description: "Return only the last N lines currently in the buffer (ignores offset).",
    }),
  ),
});

const BG_STOP_PARAMS = Type.Object({
  job_id: Type.String({ description: "Background job id to terminate (for example \"bg-1\")." }),
});

const BG_LIST_PARAMS = Type.Object({});

export function updateBgStatus(ctx: Pick<ExtensionContext, "ui"> | undefined, runningCount: number): void {
  try {
    ctx?.ui?.setStatus?.(BG_STATUS_KEY, runningCount > 0 ? `bg: ${runningCount} running (/jobs)` : undefined);
  } catch {
    // UI may be torn down at shutdown
  }
}

export function registerBackgroundShellToolsAndCommands(
  pi: ExtensionAPI,
  manager: BgShellManager,
  opts: { registerCommand?: boolean } = {},
): { setContext(ctx: ExtensionContext): void } {
  let lastCtx: ExtensionContext | undefined;
  manager.setOnChange((count) => updateBgStatus(lastCtx, count));

  pi.on("session_start", (_event, ctx) => {
    lastCtx = ctx;
    updateBgStatus(ctx, manager.runningCount());
  });

  pi.on("session_shutdown", async () => {
    updateBgStatus(lastCtx, 0);
    lastCtx = undefined;
    await manager.shutdownAll();
  });

  pi.registerTool({
    name: BG_OUTPUT_TOOL_NAME,
    label: "Background Output",
    description:
      "Read buffered stdout/stderr and status for a background shell job started with bash (background: true). By default returns unread output since the last check; pass offset: 0 or tail_lines to inspect earlier output.",
    promptSnippet: "Inspect output and status of a running or finished background shell job",
    parameters: BG_OUTPUT_PARAMS,
    async execute(_id, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<unknown>> {
      lastCtx = ctx;
      const res = manager.readOutput(params.job_id, {
        offset: params.offset,
        tailLines: params.tail_lines,
      });
      if (!res.found) {
        return {
          content: [{ type: "text", text: `Unknown background job "${params.job_id}". Call ${BG_LIST_TOOL_NAME} to list jobs.` }],
          details: undefined,
          isError: true,
        };
      }
      const { job } = res;
      const elapsed = formatDuration((job.endedAt ?? Date.now()) - job.startedAt);
      const pidText = job.pid ? ` · pid ${job.pid}` : "";
      const header = `[${job.id} · ${formatJobStatus(job)}${pidText} · ${elapsed} · ${formatBytes(job.totalBytes)} total]`;

      if (res.mode === "tail") {
        const { tail } = res;
        const notes: string[] = [];
        if (tail.droppedBytes > 0) notes.push(`oldest ${formatBytes(tail.droppedBytes)} evicted from ring buffer`);
        if (tail.truncatedByBytes) notes.push("tail capped to 32 KB");
        const noteLine = notes.length ? `\n[${notes.join("; ")}]` : "";
        const body = tail.text || "(no output)";
        return {
          content: [{ type: "text", text: `${header}${noteLine}\n${body}` }],
          details: {
            jobId: job.id,
            status: job.status,
            exitCode: job.exitCode,
            pid: job.pid,
            totalBytes: job.totalBytes,
            droppedBytes: tail.droppedBytes,
          },
          structuredContent: {
            job_id: job.id,
            status: job.status,
            exit_code: job.exitCode,
            output: tail.text,
            total_bytes: job.totalBytes,
            dropped_bytes: tail.droppedBytes,
          },
        };
      }

      const { read } = res;
      const notes: string[] = [];
      if (read.truncatedBefore) {
        notes.push(`older output truncated (${formatBytes(read.droppedBytes)} dropped; buffer holds last ${formatBytes(read.bufferedBytes)})`);
      }
      const noteLine = notes.length ? `\n[${notes.join("; ")}]` : "";
      const emptyLabel = params.offset === undefined && read.totalBytes > 0 ? "(no new output)" : "(no output)";
      const body = read.text || emptyLabel;
      const moreLine = read.hasMore ? `\n\n[more output available; pass offset=${read.nextOffset} to continue]` : "";

      return {
        content: [{ type: "text", text: `${header}${noteLine}\n${body}${moreLine}` }],
        details: {
          jobId: job.id,
          status: job.status,
          exitCode: job.exitCode,
          pid: job.pid,
          totalBytes: job.totalBytes,
          nextOffset: read.nextOffset,
          droppedBytes: read.droppedBytes,
          hasMore: read.hasMore,
        },
        structuredContent: {
          job_id: job.id,
          status: job.status,
          exit_code: job.exitCode,
          output: read.text,
          next_offset: read.nextOffset,
          has_more: read.hasMore,
          total_bytes: job.totalBytes,
          dropped_bytes: read.droppedBytes,
        },
      };
    },
  });

  pi.registerTool({
    name: BG_STOP_TOOL_NAME,
    label: "Stop Background Job",
    description: "Terminate a running background shell job (and its child process group).",
    promptSnippet: "Stop a running background shell job by job_id",
    parameters: BG_STOP_PARAMS,
    async execute(_id, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<unknown>> {
      lastCtx = ctx;
      const res = await manager.stop(params.job_id);
      if (!res.found) {
        return {
          content: [{ type: "text", text: `Unknown background job "${params.job_id}". Call ${BG_LIST_TOOL_NAME} to list jobs.` }],
          details: undefined,
          isError: true,
        };
      }
      const { job, alreadyStopped } = res;
      const elapsed = formatDuration((job.endedAt ?? Date.now()) - job.startedAt);
      const text = alreadyStopped
        ? `Job ${job.id} already ${formatJobStatus(job)} (${elapsed}).`
        : `Stopped background job ${job.id}${job.pid ? ` (pid ${job.pid})` : ""} after ${elapsed}.`;
      return {
        content: [{ type: "text", text }],
        details: { jobId: job.id, status: job.status, exitCode: job.exitCode, pid: job.pid, alreadyStopped },
        structuredContent: { job_id: job.id, status: job.status, exit_code: job.exitCode, already_stopped: alreadyStopped },
      };
    },
  });

  pi.registerTool({
    name: BG_LIST_TOOL_NAME,
    label: "List Background Jobs",
    description: "List all background shell jobs in this session with their job_id, status, pid, duration, and command.",
    promptSnippet: "List running and recent background shell jobs",
    parameters: BG_LIST_PARAMS,
    async execute(_id, _params, _signal, _onUpdate, ctx) {
      lastCtx = ctx;
      const jobs = manager.list();
      return {
        content: [{ type: "text", text: formatJobsList(jobs) }],
        details: { jobs, runningCount: manager.runningCount() },
        structuredContent: {
          jobs: jobs.map((j) => ({
            id: j.id,
            command: j.command,
            cwd: j.cwd,
            pid: j.pid ?? null,
            status: j.status,
            exit_code: j.exitCode,
            signal: j.signal,
            started_at: j.startedAt,
            ended_at: j.endedAt ?? null,
            total_bytes: j.totalBytes,
            buffered_bytes: j.bufferedBytes,
            dropped_bytes: j.droppedBytes,
            ...(j.error !== undefined ? { error: j.error } : {}),
          })),
          running_count: manager.runningCount(),
        },
      };
    },
  });

  if (opts.registerCommand !== false && typeof pi.registerCommand === "function") {
    pi.registerCommand("jobs", {
      description: "List, inspect, or stop background shell jobs: /jobs, /jobs stop <id|all>, /jobs output <id>, /jobs clear",
      getArgumentCompletions: (prefix) => {
        const trimmed = prefix.trimStart();
        const parts = trimmed.split(/\s+/);
        if (parts.length <= 1) {
          const typed = (parts[0] ?? "").toLowerCase();
          const subs = ["stop", "output", "clear"].filter((s) => s.startsWith(typed) && s !== typed);
          return subs.length > 0 ? subs.map((value) => ({ value: `${value} `, label: value })) : null;
        }
        const sub = parts[0]!.toLowerCase();
        if ((sub === "stop" || sub === "output" || sub === "log") && parts.length === 2) {
          const idTyped = parts[1]!.toLowerCase();
          const candidates = [
            ...manager.list().map((j) => ({ id: j.id, desc: `${formatJobStatus(j)} · ${j.command.slice(0, 40)}` })),
            ...(sub === "stop" ? [{ id: "all", desc: "stop all running jobs" }] : []),
          ].filter((c) => c.id.toLowerCase().startsWith(idTyped));
          return candidates.length > 0
            ? candidates.map((c) => ({ value: `${sub} ${c.id}`, label: c.id, description: c.desc }))
            : null;
        }
        return null;
      },
      handler: async (args, ctx) => {
        lastCtx = ctx;
        const [sub = "", target = ""] = args.trim().split(/\s+/);
        const verb = sub.toLowerCase();
        if (!verb || verb === "list") {
          ctx.ui.notify(formatJobsList(manager.list()), "info");
          return;
        }
        if (verb === "clear") {
          const cleared = manager.clearFinished();
          ctx.ui.notify(cleared > 0 ? `Cleared ${cleared} finished background job${cleared === 1 ? "" : "s"}.` : "No finished jobs to clear.", "info");
          return;
        }
        if (verb === "stop") {
          if (!target) {
            ctx.ui.notify("Usage: /jobs stop <job_id|all>", "warning");
            return;
          }
          if (target.toLowerCase() === "all") {
            const count = await manager.stopAll();
            ctx.ui.notify(count > 0 ? `Stopped ${count} background job${count === 1 ? "" : "s"}.` : "No running background jobs.", "info");
            return;
          }
          const res = await manager.stop(target);
          if (!res.found) {
            ctx.ui.notify(`Unknown background job "${target}".`, "warning");
            return;
          }
          ctx.ui.notify(
            res.alreadyStopped ? `Job ${res.job.id} already ${formatJobStatus(res.job)}.` : `Stopped background job ${res.job.id}.`,
            "info",
          );
          return;
        }
        if (verb === "output" || verb === "log") {
          if (!target) {
            ctx.ui.notify("Usage: /jobs output <job_id>", "warning");
            return;
          }
          const res = manager.readOutput(target, { tailLines: 30 });
          if (!res.found) {
            ctx.ui.notify(`Unknown background job "${target}".`, "warning");
            return;
          }
          const body = res.mode === "tail" ? res.tail.text : "";
          ctx.ui.notify(`[${res.job.id} · ${formatJobStatus(res.job)}]\n${body || "(no output)"}`, "info");
          return;
        }
        ctx.ui.notify("Usage: /jobs [stop <id|all> | output <id> | clear]", "warning");
      },
    });
  }

  return {
    setContext(ctx: ExtensionContext) {
      lastCtx = ctx;
    },
  };
}

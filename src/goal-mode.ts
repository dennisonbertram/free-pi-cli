// Bounded autonomous Goal Mode: /goal <objective> [--steps N] [--minutes M],
// /goal status, /goal stop. Runs multi-step turns within explicit step and time
// budgets while respecting loop-guard, ad display, server caps/refusals, user
// interrupts (Esc / Ctrl+C), and pre-goal git shadow-ref checkpoints (/undo).
import { isContextOverflow } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CheckpointEntry, CheckpointResult } from "./checkpoints";
import {
  CAP_LIMIT_FALLBACK,
  CONCURRENT_SESSION_FALLBACK,
  HOURLY_LIMIT_FALLBACK,
  NON_RETRYABLE_LIMIT_CODES,
  parseErrorEnvelope,
  rawErrorMessage,
} from "./error-notice";
import { openTodosFromBranch, type Todo } from "./todo-tool";
import type { LoopTripInfo } from "./loop-guard";

export const GOAL_STATUS_KEY = "goal";

export const DEFAULT_GOAL_STEPS = 15;
export const MIN_GOAL_STEPS = 1;
export const MAX_GOAL_STEPS = 50;

export const DEFAULT_GOAL_MINUTES = 20;
export const MIN_GOAL_MINUTES = 1;
export const MAX_GOAL_MINUTES = 60;
export const GOAL_DISPATCH_WATCHDOG_MS = 5_000;

export const GOAL_COMPLETE_TAG = "<goal_complete>";
export const GOAL_BLOCKED_TAG = "<goal_blocked>";

export const GOAL_USAGE =
  "Usage: /goal <objective> [--steps N] [--minutes M] | /goal status | /goal stop\n" +
  `Defaults: --steps ${DEFAULT_GOAL_STEPS} (max ${MAX_GOAL_STEPS}), --minutes ${DEFAULT_GOAL_MINUTES} (max ${MAX_GOAL_MINUTES}).`;

const REFUSAL_LIMIT_CODES = new Set<string>([
  ...NON_RETRYABLE_LIMIT_CODES,
  "model_requires_credits",
  "premium_allowance",
  "guest_allowance",
  "global_cap",
  "ads_required",
  "account_review",
  "region_unavailable",
  "upgrade_required",
]);

const FILE_MODIFY_TOOLS = new Set(["write", "edit", "multi_edit", "notebook_edit"]);

export type GoalStopReason =
  | "completed"
  | "user_stop"
  | "interrupted"
  | "step_budget"
  | "time_budget"
  | "refusal"
  | "loop_guard"
  | "blocked"
  | "error"
  | "session_ended";

export interface GoalState {
  active: boolean;
  objective: string;
  maxSteps: number;
  maxMinutes: number;
  startedAt: number;
  deadlineAt: number;
  endedAt?: number;
  stepsUsed: number;
  checkpointsCreated: number;
  preGoalCheckpointSeq?: number;
  filesTouched: string[];
  stopReason?: GoalStopReason;
  detail?: string;
}

export interface ClampedBound {
  requested: number;
  applied: number;
}

export type GoalCommandParsed =
  | { kind: "usage" }
  | { kind: "status" }
  | { kind: "stop" }
  | { kind: "error"; message: string }
  | {
      kind: "start";
      objective: string;
      maxSteps: number;
      maxMinutes: number;
      clampedSteps?: ClampedBound;
      clampedMinutes?: ClampedBound;
    };

export interface GoalErrorInfo {
  kind: "refusal" | "error";
  status?: number;
  code?: string;
  message: string;
}

export interface GoalModeBridge {
  /** Returns true (and consumes the marker) when an extension input is Goal Mode's own continuation step. */
  consumeAutonomousInput(event: { source?: string; text?: string }): boolean;
  /** Called by loop-guard whenever the circuit-breaker trips. */
  onLoopGuardTrip(trip: LoopTripInfo): void;
  /** Internal wiring used by registerGoalMode. */
  _bind(hooks: {
    consumeAutonomousInput: (event: { source?: string; text?: string }) => boolean;
    onLoopGuardTrip: (trip: LoopTripInfo) => void;
  }): void;
}

export interface GoalModeOptions {
  /** Shared bridge connecting Goal Mode with loop-guard in pi-launch. */
  bridge?: GoalModeBridge;
  /** Capture a git shadow checkpoint before starting. Defaults to returning unavailable when no controller is wired. */
  captureCheckpoint?: (cwd: string, sessionId: string) => Promise<CheckpointResult>;
  /** Recorded checkpoints in this session (from checkpoints extension). */
  getCheckpoints?: () => readonly CheckpointEntry[];
  /** Total checkpoints currently recorded in this session (fallback when getCheckpoints is omitted). */
  getCheckpointCount?: () => number;
  /** Override post-dispatch watchdog timeout (ms) for tests. Defaults to GOAL_DISPATCH_WATCHDOG_MS. */
  dispatchWatchdogMs?: number;
  /** Clock override for tests. */
  now?: () => number;
  /** Timer overrides for tests. */
  setTimeoutImpl?: typeof setTimeout;
  clearTimeoutImpl?: typeof clearTimeout;
  /** Optional observer invoked on goal state transitions. */
  onStateChange?: (state: GoalState | undefined) => void;
}

/** Creates a lightweight bridge between Goal Mode and loop-guard. */
export function createGoalModeBridge(): GoalModeBridge {
  let bound:
    | {
        consumeAutonomousInput: (event: { source?: string; text?: string }) => boolean;
        onLoopGuardTrip: (trip: LoopTripInfo) => void;
      }
    | undefined;
  return {
    consumeAutonomousInput(event) {
      return bound ? bound.consumeAutonomousInput(event) : false;
    },
    onLoopGuardTrip(trip) {
      bound?.onLoopGuardTrip(trip);
    },
    _bind(hooks) {
      bound = hooks;
    },
  };
}

/** Clamps a step budget to [MIN_GOAL_STEPS, MAX_GOAL_STEPS]. */
export function clampGoalSteps(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_GOAL_STEPS;
  return Math.min(MAX_GOAL_STEPS, Math.max(MIN_GOAL_STEPS, Math.floor(n)));
}

/** Clamps a time budget (in minutes) to [MIN_GOAL_MINUTES, MAX_GOAL_MINUTES]. */
export function clampGoalMinutes(m: number): number {
  if (!Number.isFinite(m)) return DEFAULT_GOAL_MINUTES;
  return Math.min(MAX_GOAL_MINUTES, Math.max(MIN_GOAL_MINUTES, Math.floor(m)));
}

/**
 * Splits `/goal` args into tokens, respecting matched single/double quotes at
 * token boundaries without tripping on mid-word apostrophes (e.g. `user's`).
 */
function tokenizeGoalArgs(input: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const len = input.length;
  while (i < len) {
    while (i < len && /\s/.test(input[i]!)) i++;
    if (i >= len) break;
    const ch = input[i]!;
    if (ch === '"' || ch === "'") {
      const closeIdx = findClosingQuote(input, i + 1, ch);
      if (closeIdx !== -1) {
        tokens.push(unescapeQuoted(input.slice(i + 1, closeIdx), ch));
        i = closeIdx + 1;
        continue;
      }
    }
    let end = i;
    while (end < len && !/\s/.test(input[end]!)) end++;
    tokens.push(input.slice(i, end));
    i = end;
  }
  return tokens;
}

function findClosingQuote(input: string, start: number, quote: string): number {
  for (let i = start; i < input.length; i++) {
    if (input[i] === "\\" && i + 1 < input.length) {
      i++;
      continue;
    }
    if (input[i] === quote) {
      const next = input[i + 1];
      if (next === undefined || /\s/.test(next)) return i;
    }
  }
  return -1;
}

function unescapeQuoted(text: string, quote: string): string {
  return text.replace(new RegExp(`\\\\([\\\\${quote}])`, "g"), "$1");
}

function parseNumericFlag(raw: string, flag: string): { ok: true; value: number } | { ok: false; message: string } {
  const trimmed = raw.trim();
  if (!/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
    return { ok: false, message: `Invalid value "${raw}" for ${flag}: expected a number.` };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num)) {
    return { ok: false, message: `Invalid value "${raw}" for ${flag}: expected a finite number.` };
  }
  return { ok: true, value: num };
}

/** Parses `/goal` arguments into subcommands or a bounded objective + flags. */
export function parseGoalArgs(rawArgs: string): GoalCommandParsed {
  const trimmed = rawArgs.trim();
  if (!trimmed) return { kind: "usage" };

  const tokens = tokenizeGoalArgs(trimmed);
  if (tokens.length === 0) return { kind: "usage" };

  if (tokens.length === 1) {
    const first = tokens[0]!.toLowerCase();
    if (first === "help" || first === "--help" || first === "-h") return { kind: "usage" };
    if (first === "status") return { kind: "status" };
    if (first === "stop") return { kind: "stop" };
  }

  let maxSteps = DEFAULT_GOAL_STEPS;
  let maxMinutes = DEFAULT_GOAL_MINUTES;
  let clampedSteps: ClampedBound | undefined;
  let clampedMinutes: ClampedBound | undefined;
  const objectiveParts: string[] = [];
  let stopFlags = false;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (!stopFlags && tok === "--") {
      stopFlags = true;
      continue;
    }
    if (!stopFlags && (tok === "--steps" || tok.startsWith("--steps="))) {
      const rawVal = tok === "--steps" ? tokens[++i] : tok.slice("--steps=".length);
      if (rawVal === undefined) {
        return { kind: "error", message: `Missing value for --steps. ${GOAL_USAGE}` };
      }
      const parsed = parseNumericFlag(rawVal, "--steps");
      if (!parsed.ok) return { kind: "error", message: parsed.message };
      const applied = clampGoalSteps(parsed.value);
      if (parsed.value !== applied) clampedSteps = { requested: parsed.value, applied };
      maxSteps = applied;
      continue;
    }
    if (!stopFlags && (tok === "--minutes" || tok.startsWith("--minutes="))) {
      const rawVal = tok === "--minutes" ? tokens[++i] : tok.slice("--minutes=".length);
      if (rawVal === undefined) {
        return { kind: "error", message: `Missing value for --minutes. ${GOAL_USAGE}` };
      }
      const parsed = parseNumericFlag(rawVal, "--minutes");
      if (!parsed.ok) return { kind: "error", message: parsed.message };
      const applied = clampGoalMinutes(parsed.value);
      if (parsed.value !== applied) clampedMinutes = { requested: parsed.value, applied };
      maxMinutes = applied;
      continue;
    }
    objectiveParts.push(tok);
  }

  const objective = objectiveParts.join(" ").trim();
  if (!objective) {
    return { kind: "error", message: `Please provide a goal objective. ${GOAL_USAGE}` };
  }

  return {
    kind: "start",
    objective,
    maxSteps,
    maxMinutes,
    ...(clampedSteps ? { clampedSteps } : {}),
    ...(clampedMinutes ? { clampedMinutes } : {}),
  };
}

/** Formats a concise live footer indicator while Goal Mode is active (e.g. `goal: 3/15`). */
export function formatGoalFooter(state: Pick<GoalState, "active" | "stepsUsed" | "maxSteps">): string | undefined {
  if (!state.active) return undefined;
  return `goal: ${state.stepsUsed}/${state.maxSteps}`;
}

/** Formats milliseconds into a compact human duration (e.g. `45s`, `3m 12s`). */
export function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

function stopReasonLabel(reason: GoalStopReason | undefined): string {
  switch (reason) {
    case "completed":
      return "Completed";
    case "user_stop":
      return "Stopped by user (/goal stop)";
    case "interrupted":
      return "Interrupted by user";
    case "step_budget":
      return "Step budget reached";
    case "time_budget":
      return "Time budget reached";
    case "refusal":
      return "Stopped on usage/credit limit (429/402)";
    case "loop_guard":
      return "Stopped by loop guard";
    case "blocked":
      return "Blocked — needs input";
    case "session_ended":
      return "Session ended";
    case "error":
      return "Stopped on error";
    default:
      return "Stopped";
  }
}

function nextStepHint(state: GoalState): string | undefined {
  if (state.stopReason === "completed") return undefined;
  const undoHint = state.preGoalCheckpointSeq !== undefined ? ` or /undo ${state.preGoalCheckpointSeq} to revert` : "";
  switch (state.stopReason) {
    case "refusal":
      return `Wait for your usage limit to reset or run /buy-credits, then re-run /goal${undoHint}.`;
    case "step_budget":
    case "time_budget":
      return `Run /goal "${state.objective}" to continue with a fresh budget${undoHint}.`;
    case "loop_guard":
      return `Review progress, send a message or re-run /goal to continue${undoHint}.`;
    case "blocked":
      return `Reply to unblock the task, then re-run /goal${undoHint}.`;
    case "user_stop":
    case "interrupted":
      return `Send a message, run /goal to resume${undoHint ? `,${undoHint}` : ""}.`;
    case "error":
      return `Inspect the error above and retry with /goal${undoHint}.`;
    default:
      return `Run /goal to start another autonomous run${undoHint}.`;
  }
}

/** Formats `/goal status` output for an active or recently finished goal. */
export function formatGoalStatus(state: GoalState | undefined, nowMs: number = Date.now()): string {
  if (!state) {
    return `No active goal. ${GOAL_USAGE}`;
  }
  const elapsed = formatDuration((state.endedAt ?? nowMs) - state.startedAt);
  const ckptLine =
    state.preGoalCheckpointSeq !== undefined
      ? `${state.checkpointsCreated} (pre-goal #${state.preGoalCheckpointSeq})`
      : String(state.checkpointsCreated);
  if (!state.active) {
    return [
      `No active goal. Last goal: ${stopReasonLabel(state.stopReason)}`,
      `Objective: ${state.objective}`,
      `Steps: ${state.stepsUsed}/${state.maxSteps} · Elapsed: ${elapsed} · Checkpoints: ${ckptLine}`,
    ].join("\n");
  }
  const remainingMs = Math.max(0, state.deadlineAt - nowMs);
  return [
    `Goal active: ${state.objective}`,
    `Steps: ${state.stepsUsed}/${state.maxSteps}`,
    `Elapsed: ${elapsed} / ${state.maxMinutes}m (${formatDuration(remainingMs)} remaining)`,
    `Checkpoints: ${ckptLine}`,
  ].join("\n");
}

/** Formats the structured final summary printed when a goal finishes or stops. */
export function formatGoalSummary(state: GoalState): string {
  const end = state.endedAt ?? Date.now();
  const elapsed = formatDuration(end - state.startedAt);
  const ckptDetail =
    state.preGoalCheckpointSeq !== undefined
      ? `${state.checkpointsCreated} created (pre-goal #${state.preGoalCheckpointSeq} — /undo ${state.preGoalCheckpointSeq} to revert)`
      : state.checkpointsCreated > 0
        ? `${state.checkpointsCreated} created (/undo to revert)`
        : "none (not a git repo or unchanged)";
  const filesLine =
    state.filesTouched.length === 0
      ? "none recorded"
      : state.filesTouched.length <= 8
        ? state.filesTouched.join(", ")
        : `${state.filesTouched.slice(0, 8).join(", ")} (+${state.filesTouched.length - 8} more)`;

  const lines = [
    `Goal ${stopReasonLabel(state.stopReason)}`,
    `  Objective:   ${state.objective}`,
    `  Steps:       ${state.stepsUsed}/${state.maxSteps}`,
    `  Elapsed:     ${elapsed} (budget ${state.maxMinutes}m)`,
    `  Checkpoints: ${ckptDetail}`,
    `  Files:       ${filesLine}`,
  ];
  if (state.detail) lines.push(`  Detail:      ${state.detail}`);
  const next = nextStepHint(state);
  if (next) lines.push(`  Next:        ${next}`);
  return lines.join("\n");
}

/** Extracts plain assistant text from pi message content. */
export function extractAssistantText(message: unknown): string {
  if (!message || typeof message !== "object") return "";
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
      const text = (block as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("\n");
}

function stripCodeForSignalScan(text: string): string {
  return text.replace(/```[\s\S]*?```/g, "").replace(/`[^`]*`/g, "");
}

/** Detects explicit completion or blocked tags emitted by the assistant outside code spans. */
export function detectGoalSignal(
  text: string,
): { kind: "complete"; summary?: string } | { kind: "blocked"; reason?: string } | undefined {
  if (!text) return undefined;
  const scanned = stripCodeForSignalScan(text);
  const completeMatch = /<goal_complete>(?:\s*([\s\S]*?)\s*<\/goal_complete>)?/i.exec(scanned);
  if (completeMatch) {
    const summary = completeMatch[1]?.trim();
    return { kind: "complete", ...(summary ? { summary } : {}) };
  }
  const blockedMatch = /<goal_blocked>(?:\s*([\s\S]*?)\s*<\/goal_blocked>)?/i.exec(scanned);
  if (blockedMatch) {
    const reason = blockedMatch[1]?.trim();
    return { kind: "blocked", ...(reason ? { reason } : {}) };
  }
  return undefined;
}

/** Classifies an assistant error turn into a usage/credit refusal (429/402) or generic error. */
export function classifyGoalError(message: unknown): GoalErrorInfo | undefined {
  if (!message || typeof message !== "object") return undefined;
  const msg = message as { role?: string; stopReason?: string; errorMessage?: unknown };
  if (msg.stopReason !== "error") return undefined;
  const raw = rawErrorMessage(msg) ?? (typeof msg.errorMessage === "string" ? msg.errorMessage : undefined);
  const env = parseErrorEnvelope(raw);
  if (env) {
    if (env.status === 429 || env.status === 402 || REFUSAL_LIMIT_CODES.has(env.code)) {
      return { kind: "refusal", status: env.status, code: env.code, message: env.message };
    }
    return { kind: "error", status: env.status, code: env.code, message: env.message };
  }
  if (typeof raw === "string" && raw.trim()) {
    const statusMatch = /^(429|402)\b|\b(?:HTTP|status(?:\s+code)?)\s*(429|402)\b/i.exec(raw);
    if (
      statusMatch ||
      raw.includes(HOURLY_LIMIT_FALLBACK) ||
      raw.includes(CAP_LIMIT_FALLBACK) ||
      raw.includes(CONCURRENT_SESSION_FALLBACK)
    ) {
      const status = statusMatch ? Number(statusMatch[1] ?? statusMatch[2]) : 429;
      return { kind: "refusal", status, message: raw.trim() };
    }
    return { kind: "error", message: raw.trim() };
  }
  return { kind: "error", message: "The model request failed." };
}

/** Builds the initial autonomous prompt sent on step 1. */
export function buildGoalInitialPrompt(objective: string, maxSteps: number, maxMinutes: number): string {
  return [
    `Autonomous goal mode (bounded: up to ${maxSteps} steps, ${maxMinutes} minutes).`,
    `Objective: ${objective}`,
    "",
    "Work step by step using your tools, verify your changes, and keep progress concise.",
    "Keep a todo list with the todo tool: add each step, toggle it done as you finish it, and clear the list when all are done, before declaring the goal complete.",
    `When the objective is genuinely complete and verified, end your response with ${GOAL_COMPLETE_TAG} on its own line.`,
    `If you are strictly blocked and need human input to proceed, explain why and end with ${GOAL_BLOCKED_TAG} on its own line.`,
  ].join("\n");
}

/** Builds a short continuation prompt for subsequent steps when budget remains. */
export function buildGoalContinuationPrompt(state: GoalState, nowMs: number = Date.now(), openTodos: readonly Todo[] = []): string {
  const nextStep = Math.min(state.stepsUsed + 1, state.maxSteps);
  const remaining = formatDuration(Math.max(0, state.deadlineAt - nowMs));
  const open = openTodos.length
    ? ` Open todos: ${openTodos.map((t) => `#${t.id} ${t.text}`).join("; ")}. Toggle each done as you finish it.`
    : "";
  return (
    `Continue working on the goal: "${state.objective}" ` +
    `(step ${nextStep}/${state.maxSteps}, ${remaining} remaining).${open} ` +
    `Verify your work and end with ${GOAL_COMPLETE_TAG} when complete, or ${GOAL_BLOCKED_TAG} if blocked.`
  );
}

function pathFromArgs(args: unknown): string | undefined {
  if (!args || typeof args !== "object") return undefined;
  const record = args as { path?: unknown; file_path?: unknown; target_file?: unknown };
  for (const candidate of [record.path, record.file_path, record.target_file]) {
    if (typeof candidate === "string" && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

function sessionIdFor(ctx: unknown): string {
  const sm = (ctx as { sessionManager?: { getSessionId?: () => string } })?.sessionManager;
  return sm?.getSessionId?.() || "session";
}

/** Registers `/goal` command and bounded execution lifecycle handlers on `pi`. */
export function registerGoalMode(pi: ExtensionAPI, opts: GoalModeOptions = {}): void {
  const now = opts.now ?? Date.now;
  const setTimeoutFn = opts.setTimeoutImpl ?? setTimeout;
  const clearTimeoutFn = opts.clearTimeoutImpl ?? clearTimeout;
  const captureCheckpoint =
    opts.captureCheckpoint ?? (async (): Promise<CheckpointResult> => ({ ok: false, reason: "unavailable" }));
  const checkpointCount = () => (opts.getCheckpoints ? opts.getCheckpoints().length : (opts.getCheckpointCount?.() ?? 0));
  const hasCheckpointTracker = Boolean(opts.getCheckpoints || opts.getCheckpointCount);

  let activeState: GoalState | undefined;
  let lastState: GoalState | undefined;
  let latestCtx: ExtensionContext | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let dispatchWatchdogTimer: ReturnType<typeof setTimeout> | undefined;
  let initialCheckpointCount = 0;
  let preGoalCreated = 0;
  let turnCounted = false;
  let pendingStopReason: GoalStopReason | undefined;
  let pendingDetail: string | undefined;
  let lastTurnError: GoalErrorInfo | undefined;
  let pendingContinuationPrompt: string | undefined;
  const pendingToolPaths = new Map<string, string>();

  const clearDeadlineTimer = () => {
    if (deadlineTimer !== undefined) {
      clearTimeoutFn(deadlineTimer);
      deadlineTimer = undefined;
    }
  };

  const clearDispatchWatchdog = () => {
    if (dispatchWatchdogTimer !== undefined) {
      clearTimeoutFn(dispatchWatchdogTimer);
      dispatchWatchdogTimer = undefined;
    }
  };

  const syncCheckpointsCount = () => {
    if (!activeState) return;
    if (hasCheckpointTracker) {
      activeState.checkpointsCreated = Math.max(preGoalCreated, checkpointCount() - initialCheckpointCount);
    } else {
      activeState.checkpointsCreated = preGoalCreated;
    }
  };

  const updateFooter = (ctx?: ExtensionContext) => {
    const target = ctx ?? latestCtx;
    target?.ui?.setStatus?.(GOAL_STATUS_KEY, activeState ? formatGoalFooter(activeState) : undefined);
  };

  const finishGoal = (reason: GoalStopReason, ctx?: ExtensionContext, detail?: string) => {
    if (!activeState || !activeState.active) return;
    clearDeadlineTimer();
    clearDispatchWatchdog();
    pendingContinuationPrompt = undefined;
    pendingToolPaths.clear();
    syncCheckpointsCount();

    activeState.active = false;
    activeState.endedAt = now();
    activeState.stopReason = reason;
    if (detail) activeState.detail = detail;

    const finalSnapshot: GoalState = {
      ...activeState,
      filesTouched: [...activeState.filesTouched],
    };
    lastState = finalSnapshot;
    activeState = undefined;
    turnCounted = false;
    pendingStopReason = undefined;
    pendingDetail = undefined;
    lastTurnError = undefined;

    const target = ctx ?? latestCtx;
    target?.ui?.setStatus?.(GOAL_STATUS_KEY, undefined);
    opts.onStateChange?.(undefined);
    target?.ui?.notify?.(formatGoalSummary(finalSnapshot), reason === "completed" ? "info" : "warning");
  };

  const dispatchPrompt = (prompt: string, isContinuation: boolean, ctx: ExtensionContext) => {
    const send = (pi as { sendUserMessage?: ExtensionAPI["sendUserMessage"] }).sendUserMessage;
    if (typeof send !== "function") {
      finishGoal("error", ctx, "Agent prompt dispatch is unavailable in this session.");
      return;
    }
    const expectedSteps = activeState?.stepsUsed ?? 0;
    clearDispatchWatchdog();
    dispatchWatchdogTimer = setTimeoutFn(() => {
      dispatchWatchdogTimer = undefined;
      const target = latestCtx ?? ctx;
      if (
        activeState?.active &&
        activeState.stepsUsed === expectedSteps &&
        target?.isIdle?.() !== false
      ) {
        finishGoal("error", target, "Could not start the next goal step.");
      }
    }, opts.dispatchWatchdogMs ?? GOAL_DISPATCH_WATCHDOG_MS);
    (dispatchWatchdogTimer as { unref?: () => void }).unref?.();

    pendingContinuationPrompt = isContinuation ? prompt : undefined;
    try {
      Promise.resolve(send.call(pi, prompt, { expandPromptTemplates: false })).catch((err: unknown) => {
        if (isContinuation && pendingContinuationPrompt === prompt) pendingContinuationPrompt = undefined;
        const msg = err instanceof Error ? err.message : String(err);
        finishGoal("error", latestCtx ?? ctx, msg);
      });
    } catch (err) {
      if (isContinuation && pendingContinuationPrompt === prompt) pendingContinuationPrompt = undefined;
      const msg = err instanceof Error ? err.message : String(err);
      finishGoal("error", latestCtx ?? ctx, msg);
    }
  };

  opts.bridge?._bind({
    consumeAutonomousInput(event) {
      if (
        activeState?.active &&
        pendingContinuationPrompt !== undefined &&
        event.source === "extension" &&
        event.text === pendingContinuationPrompt
      ) {
        pendingContinuationPrompt = undefined;
        return true;
      }
      return false;
    },
    onLoopGuardTrip(trip) {
      if (!activeState?.active) return;
      if (trip.action === "stop") {
        pendingStopReason = "loop_guard";
        pendingDetail = `${trip.kind} limit (${trip.count})`;
        if (latestCtx && latestCtx.isIdle?.() !== false) {
          finishGoal("loop_guard", latestCtx, pendingDetail);
        }
      }
    },
  });

  pi.registerCommand("goal", {
    description: `Run a bounded autonomous goal: /goal <objective> [--steps N] [--minutes M] | /goal status | /goal stop`,
    getArgumentCompletions(prefix: string) {
      const p = prefix.trimStart().toLowerCase();
      const subs = [
        { value: "status", label: "status", description: "Show current goal progress and budget" },
        { value: "stop", label: "stop", description: "Halt the active goal and print summary" },
      ];
      // Not the word already typed in full: its suggestion would take the Enter meant to run the command.
      const left = subs.filter((s) => s.value.startsWith(p) && s.value !== p.trimEnd());
      return left.length > 0 ? left : null;
    },
    handler: async (args, ctx) => {
      latestCtx = ctx;
      const parsed = parseGoalArgs(args);

      if (parsed.kind === "usage") {
        ctx.ui.notify(GOAL_USAGE, "info");
        return;
      }
      if (parsed.kind === "error") {
        ctx.ui.notify(parsed.message, "warning");
        return;
      }
      if (parsed.kind === "status") {
        syncCheckpointsCount();
        ctx.ui.notify(formatGoalStatus(activeState ?? lastState, now()), "info");
        return;
      }
      if (parsed.kind === "stop") {
        if (!activeState?.active) {
          ctx.ui.notify("No active goal is running.", "info");
          return;
        }
        const wasBusy = ctx.isIdle?.() === false;
        finishGoal("user_stop", ctx);
        if (wasBusy) ctx.abort?.();
        return;
      }

      if (activeState?.active) {
        ctx.ui.notify("A goal is already running. Use /goal status or /goal stop first.", "warning");
        return;
      }
      if (ctx.isIdle && !ctx.isIdle()) {
        ctx.ui.notify("Wait for the current turn to finish before starting /goal.", "warning");
        return;
      }

      const cwd = (ctx as { cwd?: string }).cwd ?? process.cwd();
      const sid = sessionIdFor(ctx);
      initialCheckpointCount = checkpointCount();
      preGoalCreated = 0;
      let preGoalSeq: number | undefined;
      try {
        const ckpt = await captureCheckpoint(cwd, sid);
        if (ckpt.ok) {
          preGoalCreated = 1;
          preGoalSeq = ckpt.entry.seq;
        } else if (ckpt.reason === "unchanged") {
          const existing = opts.getCheckpoints?.();
          preGoalSeq = existing?.[existing.length - 1]?.seq;
        }
      } catch {
        // Checkpoints are best-effort; non-git folders still run Goal Mode.
      }

      const startedAt = now();
      const deadlineAt = startedAt + parsed.maxMinutes * 60_000;
      activeState = {
        active: true,
        objective: parsed.objective,
        maxSteps: parsed.maxSteps,
        maxMinutes: parsed.maxMinutes,
        startedAt,
        deadlineAt,
        stepsUsed: 0,
        checkpointsCreated: preGoalCreated,
        ...(preGoalSeq !== undefined ? { preGoalCheckpointSeq: preGoalSeq } : {}),
        filesTouched: [],
      };
      turnCounted = false;
      pendingStopReason = undefined;
      pendingDetail = undefined;
      lastTurnError = undefined;
      pendingContinuationPrompt = undefined;
      pendingToolPaths.clear();
      syncCheckpointsCount();
      opts.onStateChange?.({ ...activeState });

      clearDeadlineTimer();
      deadlineTimer = setTimeoutFn(() => {
        if (!activeState?.active) return;
        pendingStopReason = "time_budget";
        if (latestCtx && latestCtx.isIdle?.() === false) {
          latestCtx.abort?.();
        } else {
          finishGoal("time_budget", latestCtx);
        }
      }, Math.max(1, deadlineAt - startedAt));
      (deadlineTimer as { unref?: () => void }).unref?.();

      updateFooter(ctx);

      const notes: string[] = [
        `Started goal (${parsed.maxSteps} steps, ${parsed.maxMinutes}m max): ${parsed.objective}`,
      ];
      if (parsed.clampedSteps) {
        notes.push(
          `Clamped --steps ${parsed.clampedSteps.requested} to ${parsed.clampedSteps.applied} (valid range ${MIN_GOAL_STEPS}-${MAX_GOAL_STEPS}).`,
        );
      }
      if (parsed.clampedMinutes) {
        notes.push(
          `Clamped --minutes ${parsed.clampedMinutes.requested} to ${parsed.clampedMinutes.applied} (valid range ${MIN_GOAL_MINUTES}-${MAX_GOAL_MINUTES}).`,
        );
      }
      if (preGoalSeq !== undefined) {
        notes.push(
          preGoalCreated > 0
            ? `Saved pre-goal checkpoint #${preGoalSeq} (run /undo ${preGoalSeq} to revert).`
            : `Pre-goal state matches checkpoint #${preGoalSeq} (run /undo ${preGoalSeq} to revert).`,
        );
      }
      ctx.ui.notify(notes.join("\n"), "info");

      dispatchPrompt(buildGoalInitialPrompt(parsed.objective, parsed.maxSteps, parsed.maxMinutes), false, ctx);
    },
  });

  pi.on("turn_start", (_event, ctx) => {
    latestCtx = ctx;
    clearDispatchWatchdog();
    if (!activeState?.active) return;
    if (pendingStopReason) {
      ctx.abort?.();
      return;
    }
    if (now() >= activeState.deadlineAt) {
      pendingStopReason = "time_budget";
      ctx.abort?.();
      return;
    }
    if (activeState.stepsUsed >= activeState.maxSteps) {
      pendingStopReason = "step_budget";
      ctx.abort?.();
      return;
    }
    activeState.stepsUsed += 1;
    turnCounted = true;
    lastTurnError = undefined;
    syncCheckpointsCount();
    updateFooter(ctx);
  });

  pi.on("tool_execution_start", (event) => {
    if (!activeState?.active) return;
    if (FILE_MODIFY_TOOLS.has(event.toolName)) {
      const p = pathFromArgs(event.args);
      if (p) pendingToolPaths.set(event.toolCallId, p);
    }
  });

  pi.on("tool_execution_end", (event) => {
    const p = pendingToolPaths.get(event.toolCallId);
    pendingToolPaths.delete(event.toolCallId);
    if (!activeState?.active || event.isError || !p) return;
    if (!activeState.filesTouched.includes(p)) activeState.filesTouched.push(p);
  });

  pi.on("tool_call", () => {
    if (!activeState?.active) return;
    if (pendingStopReason) {
      return { block: true, terminate: true, reason: "Goal mode is stopping." };
    }
    if (now() >= activeState.deadlineAt) {
      pendingStopReason = "time_budget";
      return { block: true, terminate: true, reason: "Goal time budget reached." };
    }
  });

  pi.on("turn_end", (event, ctx) => {
    latestCtx = ctx;
    clearDispatchWatchdog();
    if (!activeState?.active) return;
    const msg = event.message as { role?: string; stopReason?: string; errorMessage?: unknown; content?: unknown } | undefined;
    if (!msg) return;

    if (msg.stopReason === "aborted") {
      turnCounted = false;
      if (!pendingStopReason) pendingStopReason = "interrupted";
      return;
    }

    if (msg.stopReason === "error") {
      // Refused as too long: pi compacts and resends this same step (once) before agent_settled, so the refused attempt is not a step.
      if (turnCounted && isContextOverflow(msg as never, 0)) activeState.stepsUsed -= 1;
      turnCounted = false;
      lastTurnError = classifyGoalError(msg);
      return;
    }

    lastTurnError = undefined;
    if (!turnCounted) {
      activeState.stepsUsed += 1;
    }
    turnCounted = false;
    syncCheckpointsCount();
    updateFooter(ctx);

    const text = extractAssistantText(msg);
    const signal = detectGoalSignal(text);
    const willContinue = (Array.isArray(event.toolResults) && event.toolResults.length > 0) || Boolean(ctx.hasPendingMessages?.());

    if (signal?.kind === "complete") {
      pendingStopReason = "completed";
      pendingDetail = signal.summary;
      if (willContinue) ctx.abort?.();
      return;
    }
    if (signal?.kind === "blocked") {
      pendingStopReason = "blocked";
      pendingDetail = signal.reason;
      if (willContinue) ctx.abort?.();
      return;
    }

    if (now() >= activeState.deadlineAt) {
      pendingStopReason = "time_budget";
      if (willContinue) ctx.abort?.();
      return;
    }
    if (activeState.stepsUsed >= activeState.maxSteps) {
      pendingStopReason = "step_budget";
      if (willContinue) ctx.abort?.();
      return;
    }
  });

  pi.on("agent_before_settle", (event) => {
    if (!activeState?.active) return;
    if (pendingStopReason) {
      return event.continue ? { continue: false } : undefined;
    }
    if (event.outcome === "aborted") {
      pendingStopReason = "interrupted";
      return event.continue ? { continue: false } : undefined;
    }
  });

  pi.on("agent_settled", (event, ctx) => {
    latestCtx = ctx;
    pendingToolPaths.clear();
    turnCounted = false;
    if (!activeState?.active) return;

    if (pendingStopReason) {
      finishGoal(pendingStopReason, ctx, pendingDetail);
      return;
    }
    if (event.aborted) {
      finishGoal("interrupted", ctx);
      return;
    }
    if (lastTurnError) {
      finishGoal(lastTurnError.kind, ctx, lastTurnError.message);
      return;
    }
    if (now() >= activeState.deadlineAt) {
      finishGoal("time_budget", ctx);
      return;
    }
    if (activeState.stepsUsed >= activeState.maxSteps) {
      finishGoal("step_budget", ctx);
      return;
    }

    const openTodos = typeof ctx.sessionManager.getBranch === "function" ? openTodosFromBranch(ctx.sessionManager.getBranch()) : [];
    dispatchPrompt(buildGoalContinuationPrompt(activeState, now(), openTodos), true, ctx);
  });

  pi.on("session_start", (event, ctx) => {
    latestCtx = ctx;
    const reason = (event as { reason?: string }).reason;
    if (activeState?.active && reason && reason !== "startup") {
      finishGoal("session_ended", ctx);
    }
  });

  pi.on("session_shutdown", (_event, ctx) => {
    clearDeadlineTimer();
    clearDispatchWatchdog();
    pendingContinuationPrompt = undefined;
    pendingToolPaths.clear();
    if (activeState?.active) {
      activeState.active = false;
      activeState.endedAt = now();
      activeState.stopReason = "session_ended";
      lastState = { ...activeState, filesTouched: [...activeState.filesTouched] };
      activeState = undefined;
      opts.onStateChange?.(undefined);
    }
    ctx?.ui?.setStatus?.(GOAL_STATUS_KEY, undefined);
  });
}

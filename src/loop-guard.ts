// Client-side runaway loop and compaction circuit-breaker.
// Tracks consecutive model/tool turns and consecutive automatic compactions since
// the last human input. When a threshold trips, pauses the autonomous loop and
// asks the user whether to continue or stop (or aborts with a notice in non-TTY /
// subagent sessions) instead of burning hundreds of model calls unattended.
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";

export const LOOP_GUARD_EXTENSION_NAME = "free-pi-loop-guard";

export const DEFAULT_MAX_AUTONOMOUS_TURNS = 40;
/** A subagent never has human input, so 40 cut off ordinary reviews (8 of 10 failed on a 174-file repo, 2026-12-29). */
export const DEFAULT_MAX_SUBAGENT_TURNS = 100;
/** Turns a subagent gets, with its tools blocked, to write up what it found before it is aborted. */
export const SUBAGENT_WRAP_UP_TURNS = 5;
export const SUBAGENT_WRAP_UP_REASON =
  "You reached the step limit for this task. Do not call any more tools. Reply now with everything you found or did so far, and say what you did not get to.";
export const DEFAULT_MAX_AUTONOMOUS_COMPACTIONS = 3;

export const LOOP_GUARD_ENV_TURNS = "FREEPI_MAX_AUTONOMOUS_TURNS";
export const LOOP_GUARD_ENV_COMPACTIONS = "FREEPI_MAX_AUTONOMOUS_COMPACTIONS";
export const LOOP_GUARD_ENV_DISABLE = "FREEPI_NO_LOOP_GUARD";

export const LOOP_BYPASS_OPTION = "Continue without pausing this session";
export const LOOP_STOP_OPTION = "Stop";

export const loopContinueOption = (n: number): string =>
  `Continue (allow ${n} more ${n === 1 ? "turn" : "turns"})`;

export const compactContinueOption = (n: number): string =>
  `Continue (allow ${n} more ${n === 1 ? "compaction" : "compactions"})`;

export type LoopTripKind = "turns" | "compactions";
export type LoopTripAction = "continue" | "bypass" | "stop";

export interface LoopTripInfo {
  kind: LoopTripKind;
  count: number;
  action: LoopTripAction;
}

export interface LoopGuardOptions {
  /** Override consecutive turns threshold (<= 0 disables turn limit). */
  maxTurns?: number;
  /** Override consecutive automatic compactions threshold (<= 0 disables compaction limit). */
  maxCompactions?: number;
  /** True only when stdin and stdout are both a terminal. Prevents blocking on select() in pipes/CI. */
  terminal?: boolean;
  /** True for subagent sessions: no one to ask, so at the turn limit it is told to report what it has, then aborted if it does not. */
  subagent?: boolean;
  /** Environment map override for tests. Defaults to process.env. */
  env?: Record<string, string | undefined>;
  /** Optional observer called whenever the circuit-breaker trips. */
  onTrip?: (trip: LoopTripInfo) => void;
  /** Optional predicate deciding whether an input event counts as human input that resets loop counters. */
  shouldResetOnInput?: (event: { source?: string; text?: string }) => boolean;
}

function isDisabledValue(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "0" || v === "off" || v === "false" || v === "no" || v === "none" || v === "unlimited";
}

function isTruthyValue(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

function parseThreshold(explicit: number | undefined, rawEnv: string | undefined, fallback: number): number | null {
  if (explicit !== undefined) {
    if (!Number.isFinite(explicit) || explicit <= 0) return null;
    return Math.floor(explicit);
  }
  if (rawEnv !== undefined) {
    if (isDisabledValue(rawEnv)) return null;
    const parsed = Number(rawEnv.trim());
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
    return fallback;
  }
  return fallback;
}

export function resolveLoopLimits(opts: Pick<LoopGuardOptions, "maxTurns" | "maxCompactions" | "env" | "subagent"> = {}): {
  maxTurns: number | null;
  maxCompactions: number | null;
} {
  const env = opts.env ?? process.env;
  if (isTruthyValue(env[LOOP_GUARD_ENV_DISABLE])) {
    return { maxTurns: null, maxCompactions: null };
  }
  return {
    maxTurns: parseThreshold(opts.maxTurns, env[LOOP_GUARD_ENV_TURNS], opts.subagent ? DEFAULT_MAX_SUBAGENT_TURNS : DEFAULT_MAX_AUTONOMOUS_TURNS),
    maxCompactions: parseThreshold(opts.maxCompactions, env[LOOP_GUARD_ENV_COMPACTIONS], DEFAULT_MAX_AUTONOMOUS_COMPACTIONS),
  };
}

export function createLoopGuardExtension(opts: LoopGuardOptions = {}): InlineExtension {
  const { maxTurns, maxCompactions } = resolveLoopLimits(opts);
  let turnsSinceHuman = 0;
  let compactionsSinceHuman = 0;
  let nextTurnPauseAt = maxTurns;
  let nextCompactionPauseAt = maxCompactions;
  let bypassed = false;
  let trippedThisRun = false;
  let wrappingUp = false;
  let prompting = false;
  let suppressNextUserReset = false;

  const resetCounters = () => {
    turnsSinceHuman = 0;
    compactionsSinceHuman = 0;
    nextTurnPauseAt = maxTurns;
    nextCompactionPauseAt = maxCompactions;
    trippedThisRun = false;
    wrappingUp = false;
  };

  const canPrompt = (ctx: ExtensionContext): boolean =>
    !opts.subagent &&
    opts.terminal === true &&
    (ctx.mode === "tui" || ctx.mode === "rpc") &&
    ctx.hasUI &&
    typeof ctx.ui?.select === "function";

  const tripMessage = (kind: LoopTripKind, count: number): string =>
    kind === "turns"
      ? `Paused after ${count} consecutive ${count === 1 ? "turn" : "turns"} without human input. Send a message to continue, or start fresh with /new.`
      : `Paused after ${count} consecutive automatic ${count === 1 ? "compaction" : "compactions"} without human input. Send a message to continue, or start fresh with /new.`;

  const promptTitle = (kind: LoopTripKind, count: number): string =>
    kind === "turns"
      ? `Freepi paused after ${count} ${count === 1 ? "turn" : "turns"} without human input. Continue?`
      : `Freepi paused after ${count} automatic ${count === 1 ? "compaction" : "compactions"} without human input. Continue?`;

  async function handleTrip(kind: LoopTripKind, count: number, ctx: ExtensionContext): Promise<LoopTripAction> {
    if (prompting) return "stop";
    let action: LoopTripAction = "stop";
    if (canPrompt(ctx)) {
      prompting = true;
      try {
        const cont = kind === "turns" ? loopContinueOption(maxTurns!) : compactContinueOption(maxCompactions!);
        const choice = await ctx.ui.select(promptTitle(kind, count), [cont, LOOP_BYPASS_OPTION, LOOP_STOP_OPTION]).catch(() => undefined);
        if (choice === cont) action = "continue";
        else if (choice === LOOP_BYPASS_OPTION) action = "bypass";
        else action = "stop";
      } finally {
        prompting = false;
      }
    }

    if (action === "bypass") {
      bypassed = true;
      ctx.ui?.notify?.("Runaway loop pause disabled for this session.", "info");
    } else if (action === "stop") {
      trippedThisRun = true;
      ctx.ui?.notify?.(tripMessage(kind, count), "warning");
    }

    opts.onTrip?.({ kind, count, action });
    return action;
  }

  return {
    name: LOOP_GUARD_EXTENSION_NAME,
    factory(pi: ExtensionAPI) {
      pi.on("session_start", () => {
        bypassed = false;
        suppressNextUserReset = false;
        resetCounters();
      });

      pi.on("input", (event) => {
        if (opts.shouldResetOnInput && !opts.shouldResetOnInput(event as { source?: string; text?: string })) {
          suppressNextUserReset = true;
          return;
        }
        suppressNextUserReset = false;
        resetCounters();
      });

      pi.on("message_start", (event) => {
        const msg = event.message as { role?: string } | undefined;
        if (msg?.role === "user") {
          if (suppressNextUserReset) {
            suppressNextUserReset = false;
            return;
          }
          resetCounters();
        }
      });

      pi.on("agent_start", () => {
        trippedThisRun = false;
      });

      pi.on("tool_call", () => {
        if (trippedThisRun) {
          return { block: true, terminate: true, reason: "Paused by the loop circuit-breaker. Wait for human input to continue." };
        }
        if (wrappingUp) return { block: true, reason: SUBAGENT_WRAP_UP_REASON };
      });

      pi.on("turn_end", async (event, ctx) => {
        const msg = event.message as { role?: string; stopReason?: string } | undefined;
        if (!msg || msg.stopReason === "aborted") return;
        turnsSinceHuman += 1;
        if (bypassed || trippedThisRun || nextTurnPauseAt === null || turnsSinceHuman < nextTurnPauseAt) return;
        const willContinue = (Array.isArray(event.toolResults) && event.toolResults.length > 0) || Boolean(ctx.hasPendingMessages?.());
        if (!willContinue) return;
        if (opts.subagent && !wrappingUp) {
          wrappingUp = true;
          nextTurnPauseAt = turnsSinceHuman + SUBAGENT_WRAP_UP_TURNS;
          return;
        }
        const action = await handleTrip("turns", turnsSinceHuman, ctx);
        if (action === "continue") {
          nextTurnPauseAt = turnsSinceHuman + maxTurns!;
        } else if (action === "stop") {
          ctx.abort?.();
        }
      });

      pi.on("agent_before_settle", async (event, ctx) => {
        if (bypassed) return;
        if (trippedThisRun) return event.continue ? { continue: false } : undefined;
        if (!event.continue || nextTurnPauseAt === null || turnsSinceHuman < nextTurnPauseAt) return;
        const action = await handleTrip("turns", turnsSinceHuman, ctx);
        if (action === "continue") {
          nextTurnPauseAt = turnsSinceHuman + maxTurns!;
          return;
        }
        if (action === "bypass") return;
        return { continue: false };
      });

      pi.on("session_before_compact", async (event, ctx) => {
        if (event.reason === "manual") return;
        if (trippedThisRun) return { cancel: true };
        if (bypassed || nextCompactionPauseAt === null || compactionsSinceHuman < nextCompactionPauseAt) return;
        const action = await handleTrip("compactions", compactionsSinceHuman, ctx);
        if (action === "continue") {
          nextCompactionPauseAt = compactionsSinceHuman + maxCompactions!;
          return;
        }
        if (action === "bypass") return;
        ctx.abort?.();
        return { cancel: true };
      });

      pi.on("session_compact", async (event, ctx) => {
        if (event.reason === "manual") {
          compactionsSinceHuman = 0;
          nextCompactionPauseAt = maxCompactions;
          trippedThisRun = false;
          return;
        }
        compactionsSinceHuman += 1;
        if (bypassed || trippedThisRun || nextCompactionPauseAt === null || compactionsSinceHuman < nextCompactionPauseAt) return;
        const action = await handleTrip("compactions", compactionsSinceHuman, ctx);
        if (action === "continue") {
          nextCompactionPauseAt = compactionsSinceHuman + maxCompactions!;
        } else if (action === "stop") {
          ctx.abort?.();
        }
      });

      pi.on("session_compact_failed", async (event, ctx) => {
        if (event.aborted || event.reason === "manual") return;
        compactionsSinceHuman += 1;
        if (bypassed || trippedThisRun || nextCompactionPauseAt === null || compactionsSinceHuman < nextCompactionPauseAt) return;
        const action = await handleTrip("compactions", compactionsSinceHuman, ctx);
        if (action === "continue") {
          nextCompactionPauseAt = compactionsSinceHuman + maxCompactions!;
        } else if (action === "stop") {
          ctx.abort?.();
        }
      });
    },
  };
}

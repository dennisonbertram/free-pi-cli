// Treatment: when a turn hits prompt-size-cap (413 context_too_long) or a
// context-overflow 400, compact once and retry. Control reports the hit and
// keeps today's error notice. Flag off: this module is not wired.
//
// One compact+retry per human turn. Reset on session_start and interactive
// input only — sendUserMessage emits input with source "extension", which must
// not clear the one-shot flag (that would loop). Loop-guard owns the 3-compact
// cap (including Continue); we skip our compact+retry if an automatic compact
// already ran this human turn or if three already ran. Treatment cancels
// further automatic compaction only after the one-shot has been used.
// Skip compact+retry when the turn was injected (source "extension") so a
// Telegram/Hive retry cannot run tools after Remote clears remoteTurn.
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { DEFAULT_MAX_AUTONOMOUS_COMPACTIONS } from "./loop-guard";
import { PROMPT_CAP_CODES, type ParsedEnvelope } from "./error-notice";

export const AUTO_COMPACT_ON_PROMPT_CAP = "auto_compact_on_prompt_cap";
export const AUTO_COMPACT_EXTENSION_NAME = "free-pi-auto-compact-on-prompt-cap";

export const AUTO_COMPACT_RETRYING_NOTICE = "Conversation was too long. Compacted once — retrying this turn.";
export const AUTO_COMPACT_FAILED_NOTICE =
  "Could not compact this conversation. Run /compact, or start a new session with /new.";

export type AutoCompactTrigger = "prompt_cap" | "overflow";
export type AutoCompactEvent =
  | "prompt_cap_hit"
  | "overflow_hit"
  | "compact_attempted"
  | "compact_succeeded"
  | "compact_failed"
  | "retry_attempted"
  | "retry_succeeded"
  | "retry_failed"
  | "skipped";
export type AutoCompactSkipReason =
  | "already_used"
  | "loop_guard"
  | "compact_in_progress"
  | "no_user_text"
  | "extension_input";

export interface AutoCompactReportExtra {
  reason?: AutoCompactSkipReason;
  trigger?: AutoCompactTrigger;
  latency_ms?: number;
}

export interface AutoCompactState {
  variant: "control" | "treatment";
  report?: (event: AutoCompactEvent, extra?: AutoCompactReportExtra) => void;
  used: boolean;
  autoCompactsSinceInput: number;
  pending?: { text: string; trigger: AutoCompactTrigger; startedAt: number };
  retrying: boolean;
  awaitingRetryResult: boolean;
  /** True when the current human turn was injected (Telegram, Hive, Goal Mode). */
  lastInputFromExtension: boolean;
}

export function createAutoCompactState(opts: {
  variant: "control" | "treatment";
  report?: AutoCompactState["report"];
}): AutoCompactState {
  return {
    variant: opts.variant,
    report: opts.report,
    used: false,
    autoCompactsSinceInput: 0,
    retrying: false,
    awaitingRetryResult: false,
    lastInputFromExtension: false,
  };
}

export function promptCapTriggerOf(env: ParsedEnvelope): AutoCompactTrigger | null {
  // 413 is the server's prompt-size cap proper; the same codes at other statuses (and
  // context_length_exceeded) are overflow-shaped. All of them mean "compact and retry".
  if (PROMPT_CAP_CODES.has(env.code) && env.status === 413) return "prompt_cap";
  if (PROMPT_CAP_CODES.has(env.code)) return "overflow";
  if (env.code === "context_length_exceeded") return "overflow";
  if (env.status === 400 && /context.?length|maximum context|too long/i.test(env.message)) return "overflow";
  return null;
}

export function lastUserPromptText(ctx: ExtensionContext): string | undefined {
  const branch = ctx.sessionManager.getBranch() as Array<{
    type?: string;
    message?: { role?: string; content?: unknown };
  }>;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type !== "message" || entry.message?.role !== "user") continue;
    const content = entry.message.content;
    if (typeof content === "string" && content.trim()) return content;
    if (!Array.isArray(content)) continue;
    const text = content
      .filter(
        (part): part is { type: string; text: string } =>
          !!part &&
          typeof part === "object" &&
          (part as { type?: unknown }).type === "text" &&
          typeof (part as { text?: unknown }).text === "string",
      )
      .map((part) => part.text)
      .join("\n")
      .trim();
    if (text) return text;
  }
  return undefined;
}

function resetOneShot(state: AutoCompactState): void {
  state.used = false;
  state.autoCompactsSinceInput = 0;
  state.pending = undefined;
  state.retrying = false;
  state.awaitingRetryResult = false;
  state.lastInputFromExtension = false;
}

function hitEvent(trigger: AutoCompactTrigger): AutoCompactEvent {
  return trigger === "prompt_cap" ? "prompt_cap_hit" : "overflow_hit";
}

export async function handleAutoCompactTurnError(opts: {
  ctx: ExtensionContext;
  envelope: ParsedEnvelope;
  state: AutoCompactState;
  now?: () => number;
  maxAutoCompactions?: number;
}): Promise<"handled" | "fallback"> {
  const trigger = promptCapTriggerOf(opts.envelope);
  if (!trigger) return "fallback";

  const state = opts.state;
  const now = opts.now ?? Date.now;
  const maxAuto = opts.maxAutoCompactions ?? DEFAULT_MAX_AUTONOMOUS_COMPACTIONS;

  if (state.variant === "control") {
    state.report?.(hitEvent(trigger), { trigger });
    return "fallback";
  }

  if (state.awaitingRetryResult) {
    state.awaitingRetryResult = false;
    state.report?.("retry_failed", { trigger });
    return "fallback";
  }

  if (state.used || state.retrying || state.pending) {
    state.report?.("skipped", { reason: state.retrying || state.pending ? "compact_in_progress" : "already_used", trigger });
    return "fallback";
  }

  // Telegram/Hive/Goal Mode inject via sendUserMessage (source "extension").
  // Retrying those after Remote clears remoteTurn would run tools without
  // remote approval. Leave the existing error notice.
  if (state.lastInputFromExtension) {
    state.report?.(hitEvent(trigger), { trigger });
    state.report?.("skipped", { reason: "extension_input", trigger });
    return "fallback";
  }

  if (state.autoCompactsSinceInput >= maxAuto) {
    state.report?.(hitEvent(trigger), { trigger });
    state.report?.("skipped", { reason: "loop_guard", trigger });
    return "fallback";
  }

  // pi's overflow recovery already used the one automatic compact this human turn.
  if (state.autoCompactsSinceInput >= 1) {
    state.report?.(hitEvent(trigger), { trigger });
    state.report?.("skipped", { reason: "already_used", trigger });
    return "fallback";
  }

  const text = lastUserPromptText(opts.ctx);
  state.report?.(hitEvent(trigger), { trigger });
  state.used = true;
  if (!text) {
    state.report?.("skipped", { reason: "no_user_text", trigger });
    if (opts.ctx.hasUI) opts.ctx.ui.notify(AUTO_COMPACT_FAILED_NOTICE, "warning");
    return "handled";
  }

  state.pending = { text, trigger, startedAt: now() };
  if (opts.ctx.hasUI) opts.ctx.ui.notify(AUTO_COMPACT_RETRYING_NOTICE, "info");
  return "handled";
}

export function createAutoCompactOnPromptCapExtension(opts: {
  state: AutoCompactState;
  now?: () => number;
  maxAutoCompactions?: number;
}): InlineExtension {
  const now = opts.now ?? Date.now;
  const maxAuto = opts.maxAutoCompactions ?? DEFAULT_MAX_AUTONOMOUS_COMPACTIONS;
  const { state } = opts;

  return {
    name: AUTO_COMPACT_EXTENSION_NAME,
    factory(pi: ExtensionAPI) {
      const flushPending = (ctx: ExtensionContext) => {
        if (!state.pending || state.retrying) return;
        if (typeof ctx.isIdle === "function" && !ctx.isIdle()) return;
        const pending = state.pending;
        state.pending = undefined;
        state.retrying = true;
        state.report?.("compact_attempted", { trigger: pending.trigger });
        ctx.compact({
          onComplete: () => {
            const latency_ms = Math.max(0, Math.round(now() - pending.startedAt));
            state.report?.("compact_succeeded", { trigger: pending.trigger, latency_ms });
            state.report?.("retry_attempted", { trigger: pending.trigger });
            state.awaitingRetryResult = true;
            state.retrying = false;
            try {
              pi.sendUserMessage(pending.text);
            } catch {
              state.awaitingRetryResult = false;
              state.report?.("retry_failed", { trigger: pending.trigger });
              if (ctx.hasUI) ctx.ui.notify(AUTO_COMPACT_FAILED_NOTICE, "warning");
            }
          },
          onError: (error) => {
            state.retrying = false;
            if (/cancel/i.test(error.message)) return;
            state.report?.("compact_failed", { trigger: pending.trigger });
            if (ctx.hasUI) ctx.ui.notify(AUTO_COMPACT_FAILED_NOTICE, "warning");
          },
        });
      };

      pi.on("session_start", () => {
        resetOneShot(state);
      });

      pi.on("input", (event) => {
        if (event.source === "extension") {
          state.lastInputFromExtension = true;
          return;
        }
        resetOneShot(state);
      });

      pi.on("session_compact", (event) => {
        if (event.reason === "manual") return;
        state.autoCompactsSinceInput += 1;
      });

      pi.on("session_compact_failed", (event) => {
        if (event.aborted || event.reason === "manual") return;
        state.autoCompactsSinceInput += 1;
      });

      pi.on("session_before_compact", (event) => {
        if (event.reason === "manual" || state.variant === "control") return;
        if (state.used) return { cancel: true };
      });

      pi.on("agent_settled", (_event, ctx) => {
        if (state.pending && !state.retrying) setTimeout(() => flushPending(ctx), 0);
      });

      pi.on("turn_end", (event) => {
        if (!state.awaitingRetryResult) return;
        const msg = event.message as { stopReason?: string } | undefined;
        if (!msg || msg.stopReason === "error" || msg.stopReason === "aborted") return;
        state.awaitingRetryResult = false;
        state.report?.("retry_succeeded");
      });
    },
  };
}

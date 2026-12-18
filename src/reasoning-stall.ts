// Guard against reasoning-only silent turn stalls (#2216):
// When a turn finishes with only thinking/reasoning content (empty visible text and 0 tool calls)
// or an empty completed reply, do not silently treat it as a normal completed turn.
// Automatically retry once per user turn (bounded, max 1 retry) with a hidden continuation nudge
// while omitting the stalled assistant entry from model context; if the retry also stalls,
// surface a clear recoverable warning notice so the user is never stuck in a silent loop.
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";

export const REASONING_STALL_RETRY_TYPE = "free-pi-reasoning-stall-retry";

export const REASONING_STALL_NUDGE =
  "Your previous response contained only internal reasoning with no visible reply or tool call. " +
  "Provide your visible response or call a tool now.";

export const REASONING_STALL_NOTICE =
  "The model finished with only thinking and no visible reply. Send a message to continue, or switch models with /model.";

export const EMPTY_REPLY_NOTICE =
  "The model returned an empty reply. Send a message to continue, or switch models with /model.";

export type SilentTurnKind = "reasoning_only" | "empty_reply";

interface AssistantLike {
  role?: string;
  stopReason?: string;
  content?: unknown;
}

interface BranchEntryLike {
  id?: string;
  type: string;
  customType?: string;
  targetId?: string;
  replacement?: unknown;
  message?: AssistantLike;
}

/**
 * Classifies an assistant message that ended without visible reply text or tool calls.
 * Returns undefined for normal replies, tool-calling steps, errors, and aborted turns.
 */
export function classifySilentTurn(msg: AssistantLike | undefined): SilentTurnKind | undefined {
  if (!msg || msg.role !== "assistant") return undefined;
  if (msg.stopReason === "aborted" || msg.stopReason === "error") return undefined;
  if (!Array.isArray(msg.content)) {
    return msg.stopReason === "stop" ? "empty_reply" : undefined;
  }

  let hasThinking = false;
  let hasVisibleText = false;
  let hasToolCall = false;

  for (const part of msg.content as Array<{ type?: string; text?: string; thinking?: string }>) {
    if (!part || typeof part !== "object") continue;
    if (part.type === "toolCall") {
      hasToolCall = true;
      break;
    }
    if (part.type === "text" && typeof part.text === "string" && part.text.trim().length > 0) {
      hasVisibleText = true;
      break;
    }
    if (part.type === "thinking" && typeof part.thinking === "string" && part.thinking.trim().length > 0) {
      hasThinking = true;
    }
  }

  if (hasToolCall || hasVisibleText) return undefined;
  if (hasThinking) return "reasoning_only";
  if (msg.stopReason === "stop") return "empty_reply";
  return undefined;
}

/**
 * Finds the latest non-omitted context-visible message in the branch and checks whether
 * it is a stalled reasoning-only or empty assistant reply.
 */
export function findTrailingStalledAssistantEntry(
  branch: readonly BranchEntryLike[],
): { entryId: string; kind: SilentTurnKind } | undefined {
  const omittedIds = new Set<string>();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type === "context_edit" && entry.targetId && entry.replacement === null) {
      omittedIds.add(entry.targetId);
      continue;
    }
    if (entry.type === "compaction" || entry.type === "custom_message" || entry.type === "branch_summary") {
      return undefined;
    }
    if (entry.type === "message") {
      if (entry.id && omittedIds.has(entry.id)) continue;
      if (entry.message?.role !== "assistant" || !entry.id) return undefined;
      const kind = classifySilentTurn(entry.message);
      return kind ? { entryId: entry.id, kind } : undefined;
    }
  }
  return undefined;
}

/**
 * Returns true if the current user turn already used its 1-retry budget for a silent stall.
 * Scoped per user turn: stops scanning once a real user message or compaction boundary is reached.
 */
export function hasRetriedStallInTurn(branch: readonly BranchEntryLike[]): boolean {
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type === "custom_message" && entry.customType === REASONING_STALL_RETRY_TYPE) {
      return true;
    }
    if (entry.type === "message" && entry.message?.role === "user") {
      return false;
    }
    if (entry.type === "compaction") {
      return false;
    }
  }
  return false;
}

export interface ReasoningStallOptions {
  /** Whether to emit a UI warning notice when the bounded retry also stalls (false for subagents). */
  notify?: boolean;
}

export function createReasoningStallExtension(opts: ReasoningStallOptions = {}): InlineExtension {
  const shouldNotify = opts.notify !== false;
  return {
    name: "free-pi-reasoning-stall",
    factory(pi: ExtensionAPI) {
      pi.on("agent_before_settle", (event, ctx) => {
        if (event.continue || event.outcome !== "completed") return;
        if (ctx.hasPendingMessages?.()) return;

        const branch = ctx.sessionManager.getBranch() as unknown as BranchEntryLike[];
        const stalled = findTrailingStalledAssistantEntry(branch);
        if (!stalled) return;

        if (hasRetriedStallInTurn(branch)) {
          if (shouldNotify) {
            ctx.ui.notify(stalled.kind === "reasoning_only" ? REASONING_STALL_NOTICE : EMPTY_REPLY_NOTICE, "warning");
          }
          return;
        }

        return {
          entries: [
            { type: "context_edit" as const, targetId: stalled.entryId, replacement: null },
            {
              type: "custom_message" as const,
              customType: REASONING_STALL_RETRY_TYPE,
              display: false,
              content: REASONING_STALL_NUDGE,
            },
          ],
          continue: true,
        };
      });
    },
  };
}

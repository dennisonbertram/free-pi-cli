// A response cut off by the context limit triggers pi's overflow recovery: compact the session,
// retry the turn. pi sizes the summary call's output budget as 0.8 * reserveTokens (~13k by
// default), and a very large conversation produces a summary longer than that. pi treats the
// "length" stop as an unusable partial summary and fails the whole recovery, leaving the
// session stuck on the truncated response (#1943).
//
// Recovery goes through pi's own compaction path, so request headers (login credential,
// x-turn-id), abort handling and usage totals stay pi's. When an automatic compaction fails
// because the summary hit the token cap, this extension asks pi for one manual compaction
// with a brevity instruction (ctx.compact -> AgentSession.compact). That is the only extra
// model call: the retry is a manual compaction, and a failed manual compaction is never
// retried, so there is no loop. If the retry also fails, or the user's own /compact hit the
// cap, the user gets one clear next step instead.
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { withoutModelPersistence } from "./default-model";
import { parseErrorEnvelope, type ActiveLimitTracker } from "./error-notice";

/** pi's wording for a "length" stop (getSummarizationFailure in pi-coding-agent's compaction). */
export const TOKEN_CAP_ERROR = /token cap/i;

/** Server refusal codes where the current model cannot compact, so falling back to a free model unblocks the session. */
export const COMPACT_LIMIT_CODES = new Set([
  "model_at_capacity",
  "model_requires_credits",
  "premium_allowance",
  "insufficient_credits",
  "daily_cap",
  "rolling_cap",
  "queue_wait",
]);

function parseCompactionEnvelope(msg: string) {
  const m = msg.match(/(\d{3})(?::)?\s*(\{[\s\S]*\})\s*$/);
  return parseErrorEnvelope(m ? `${m[1]}: ${m[2]}` : msg);
}

/** Extra instruction on the retry: the same call that hit the cap gets a smaller target, not a bigger one. */
export const BRIEF_INSTRUCTIONS =
  "Write the shortest summary that still lets the work continue: a few sentences per section at most. " +
  "Drop minor details, long quotes, and file contents.";

export const NEXT_STEP =
  "Start a fresh session with /new, or run /compact with a short focus, for example: /compact keep only the open task and the files changed.";

export interface CompactFallbackOptions {
  /** Free models from the catalog, best first. Used to compact when the current model is blocked by a limit. */
  freeModels?: () => Array<{ provider: string; id: string }>;
  /** Shared active-limit tracker so compaction fallback does not resend into an active account/free-model limit. */
  limitTracker?: ActiveLimitTracker;
  now?: () => number;
}

type ModelRef = NonNullable<ExtensionContext["model"]>;

export function createCompactFallbackExtension(opts: CompactFallbackOptions = {}): InlineExtension {
  const now = opts.now ?? Date.now;
  return {
    name: "free-pi-compact-fallback",
    factory(pi: ExtensionAPI) {
      // True while the retry this extension requested is running; its own outcome is reported by onError/onComplete.
      let retrying = false;
      // Set when auto-compaction failed while the agent run was still winding down; flushed once agent_settled makes pi idle.
      let pending: { current: ModelRef; freeModel: ModelRef } | undefined;

      const attemptPending = (ctx: ExtensionContext) => {
        if (!pending || retrying || !ctx.isIdle()) return;
        if (opts.limitTracker && (opts.limitTracker.isAccountLimitActive(now()) || opts.limitTracker.isFreeModelLimitActive(now()))) {
          pending = undefined;
          return;
        }
        const { current, freeModel } = pending;
        // Leave a model the user switched to manually alone.
        if (ctx.model?.provider !== current.provider || ctx.model?.id !== current.id) {
          pending = undefined;
          return;
        }
        pending = undefined;
        retrying = true;
        const restore = async () => {
          // Leave a model the user picked during the compaction alone.
          if (ctx.model?.provider === freeModel.provider && ctx.model?.id === freeModel.id) {
            try {
              await withoutModelPersistence(() => pi.setModel(current));
            } catch {
              /* best-effort restore */
            }
          }
        };
        void withoutModelPersistence(() => pi.setModel(freeModel))
          .then((switched) => {
            if (!switched) {
              retrying = false;
              return;
            }
            if (!ctx.isIdle()) {
              // A turn started while the model switched: compacting now would abort it.
              void restore().finally(() => {
                retrying = false;
              });
              return;
            }
            ctx.compact({
              onComplete: () => {
                void restore().finally(() => {
                  retrying = false;
                  ctx.ui.notify(`Session compacted using ${freeModel.id} (your current model was at its limit).`, "info");
                });
              },
              onError: (error) => {
                const errEnv = parseCompactionEnvelope(error.message);
                if (errEnv) opts.limitTracker?.record(errEnv, true, now());
                void restore().finally(() => {
                  retrying = false;
                  if (/cancel/i.test(error.message)) return;
                  ctx.ui.notify(`The session could not be compacted. ${NEXT_STEP}`, "warning");
                });
              },
            });
          })
          .catch(() => {
            retrying = false;
          });
      };

      pi.on("before_agent_start", (event) => {
        if ((event as { messageType?: string }).messageType === "user") pending = undefined;
      });
      pi.on("session_compact", () => {
        pending = undefined;
      });
      pi.on("session_start", () => {
        pending = undefined;
      });
      pi.on("session_shutdown", () => {
        pending = undefined;
      });
      pi.on("agent_settled", (_event, ctx) => {
        if (pending && !retrying) setTimeout(() => attemptPending(ctx), 0);
      });

      pi.on("session_compact_failed", (event, ctx) => {
        if (event.aborted || retrying) return;
        const msg = event.errorMessage ?? "";

        // Path 1: the current model rejected compaction because of a limit/capacity/credit rule.
        // pi wraps compaction errors with prefixes like "Compaction failed: Summarization failed: <status>: <json>".
        // Schedule after session_compact_failed returns so the failed compaction finishes unwinding
        // (and for auto-compaction, wait until agent_settled makes pi idle) before switching to a free model.
        const env = parseCompactionEnvelope(msg);
        if (env && COMPACT_LIMIT_CODES.has(env.code) && opts.freeModels) {
          const t = now();
          if (opts.limitTracker && (opts.limitTracker.isAccountLimitActive(t) || opts.limitTracker.isFreeModelLimitActive(t))) return;
          const current = ctx.model;
          const free = opts.freeModels();
          // Already on a free model (for example the big-turn "compact with free model first" path): its own caller restores the
          // model, so a nested fallback here would restore the wrong one.
          if (!current || free.some((f) => current.provider === f.provider && current.id === f.id)) {
            opts.limitTracker?.record(env, true, t);
            return;
          }
          const freeModel = free.map((f) => ctx.modelRegistry.find(f.provider, f.id)).find((m) => m !== undefined);
          if (!freeModel) return;
          pending = { current, freeModel };
          setTimeout(() => attemptPending(ctx), 0);
          return;
        }

        // Path 2: the summary hit the output token cap (#1943).
        if (!TOKEN_CAP_ERROR.test(msg)) return;
        if (event.reason === "manual") {
          ctx.ui.notify(`The summary was longer than the model's output limit. ${NEXT_STEP}`, "warning");
          return;
        }
        // pi emits this event while the automatic compaction is still winding down, so ctx.isIdle()
        // is false here; ctx.compact waits for idle itself, so it is called without a guard.
        retrying = true;
        ctx.compact({
          customInstructions: BRIEF_INSTRUCTIONS,
          onComplete: () => {
            retrying = false;
            ctx.ui.notify("Session compacted with a shorter summary. Send your last message again to continue.", "info");
          },
          onError: (error) => {
            retrying = false;
            if (/cancel/i.test(error.message)) return; // the user aborted
            ctx.ui.notify(`The session could not be compacted. ${NEXT_STEP}`, "warning");
          },
        });
      });
    },
  };
}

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
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";

/** pi's wording for a "length" stop (getSummarizationFailure in pi-coding-agent's compaction). */
export const TOKEN_CAP_ERROR = /token cap/i;

/** Extra instruction on the retry: the same call that hit the cap gets a smaller target, not a bigger one. */
export const BRIEF_INSTRUCTIONS =
  "Write the shortest summary that still lets the work continue: a few sentences per section at most. " +
  "Drop minor details, long quotes, and file contents.";

export const NEXT_STEP =
  "Start a fresh session with /new, or run /compact with a short focus, for example: /compact keep only the open task and the files changed.";

export function createCompactFallbackExtension(): InlineExtension {
  return {
    name: "free-pi-compact-fallback",
    factory(pi: ExtensionAPI) {
      // True while the retry this extension requested is running; its own outcome is reported by onError/onComplete.
      let retrying = false;
      pi.on("session_compact_failed", (event, ctx) => {
        if (event.aborted || retrying || !TOKEN_CAP_ERROR.test(event.errorMessage ?? "")) return;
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

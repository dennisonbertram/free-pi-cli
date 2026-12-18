// A response cut off by the context limit triggers pi's overflow recovery: compact the session,
// retry the turn. pi sizes the summary call's output budget as 0.8 * reserveTokens (~13k by
// default), and a very large conversation or heavy reasoning produces a summary longer than
// that. pi treats a "length" stop as an unusable partial summary and fails the whole recovery,
// leaving the session stuck on the truncated response (#1943).
//
// Recovery runs inside AgentSession._runDefaultCompaction (for automatic threshold/overflow
// compactions, never manual /compact) so every retry still goes through pi's own request path
// (login credential, x-session-id, x-turn-id, abort handling, and willRetry turn continuation):
//   1. Retry once with a tighter summary budget, BRIEF_INSTRUCTIONS, and thinking "off".
//   2. If that still fails (token cap, context overflow, tool call), try bounded chunked
//      summarization over the dropped messages (at most MAX_CHUNKS chunks).
//   3. If summarization still hits the output cap or returns incomplete/empty text, accept a
//      usable partial summary (or fall back to a deterministic checkpoint dropping oldest
//      messages) so compaction completes and the session never gets stuck.
//
// Limit/capacity/credit refusals (COMPACT_LIMIT_CODES) are rethrown so Path 1 below can
// temporarily compact on a free model and restore the user's selected model.
import {
  AgentSession,
  compact,
  generateSummaryWithUsage,
  type CompactionResult,
  type ExtensionAPI,
  type ExtensionContext,
  type InlineExtension,
  type SessionBeforeCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { contentText } from "@earendil-works/pi-ai";
import { withoutModelPersistence } from "./default-model";
import { parseErrorEnvelope, type ActiveLimitTracker } from "./error-notice";

/** pi's wording for a "length" stop (getSummarizationFailure in pi-coding-agent's compaction). */
export const TOKEN_CAP_ERROR = /token cap/i;

const RECOVERABLE_SUMMARY_ERROR =
  /token cap|incomplete|attempted to call a tool|empty summary|context.*overflow|too many tokens|maximum context length|prompt is too long|exceeds.*context/i;

const CONTEXT_OVERFLOW_ERROR =
  /context.*overflow|too many tokens|maximum context length|prompt is too long|exceeds.*context/i;

/** Tighter reserveTokens on retry so 0.8 * reserve caps output to a concise summary budget. */
export const TIGHT_RESERVE_TOKENS = 8_192;
/** Max chunks in chunked summarization fallback so retries stay strictly bounded. */
export const MAX_SUMMARY_CHUNKS = 3;
const MIN_USABLE_PARTIAL_CHARS = 8;

const COMPACTION_RECOVERY_PATCHED = Symbol.for("free-pi.agent-session-compaction-recovery");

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
type Preparation = SessionBeforeCompactEvent["preparation"];
type SummarizedMessages = Preparation["messagesToSummarize"];
type StreamFn = NonNullable<Parameters<typeof compact>[7]>;
type PiModel = NonNullable<Parameters<typeof compact>[1]>;
type RetrySettings = Parameters<typeof compact>[9];
type RetryCallbacks = Parameters<typeof compact>[10];

export function isRecoverableCompactionFailure(message: string): boolean {
  return RECOVERABLE_SUMMARY_ERROR.test(message);
}

export function cleanPartialSummary(text: string): string {
  // Strip any incomplete trailing tag (e.g. "<read-fi") left by mid-token truncation.
  return text.replace(/<[^>]*$/, "").trim();
}

export function isUsablePartialSummary(text: string): boolean {
  return cleanPartialSummary(text).length >= MIN_USABLE_PARTIAL_CHARS;
}

export function fileLists(fileOps: Preparation["fileOps"]): { readFiles: string[]; modifiedFiles: string[] } {
  const modified = new Set([...fileOps.edited, ...fileOps.written]);
  return {
    readFiles: [...fileOps.read].filter((f) => !modified.has(f)).sort(),
    modifiedFiles: [...modified].sort(),
  };
}

export function formatFileOperations(readFiles: string[], modifiedFiles: string[]): string {
  const sections: string[] = [];
  if (readFiles.length > 0) sections.push(`<read-files>\n${readFiles.join("\n")}\n</read-files>`);
  if (modifiedFiles.length > 0) sections.push(`<modified-files>\n${modifiedFiles.join("\n")}\n</modified-files>`);
  return sections.length === 0 ? "" : `\n\n${sections.join("\n\n")}`;
}

/** Split messages into at most `maxChunks` balanced slices for bounded chunked summarization. */
export function splitMessagesIntoChunks(messages: SummarizedMessages, maxChunks = MAX_SUMMARY_CHUNKS): SummarizedMessages[] {
  if (messages.length <= 1 || maxChunks <= 1) return [messages];
  const chunkCount = Math.min(maxChunks, messages.length);
  const weights = messages.map((m) => Math.max(1, JSON.stringify(m).length));
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const targetWeight = totalWeight / chunkCount;

  const chunks: SummarizedMessages[] = [];
  let start = 0;
  let running = 0;
  for (let i = 0; i < messages.length; i++) {
    running += weights[i]!;
    const remainingMsgs = messages.length - (i + 1);
    const remainingChunks = chunkCount - (chunks.length + 1);
    if (remainingChunks > 0 && running >= targetWeight && remainingMsgs >= remainingChunks) {
      chunks.push(messages.slice(start, i + 1));
      start = i + 1;
      running = 0;
    }
  }
  if (start < messages.length) chunks.push(messages.slice(start));
  return chunks.filter((c) => c.length > 0);
}

function extractMessageText(message: SummarizedMessages[number]): string {
  const m = message as { role?: string; content?: unknown };
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content)) {
    return (m.content as Array<{ type?: string; text?: string }>)
      .filter((p) => p?.type === "text" && typeof p.text === "string")
      .map((p) => p.text!)
      .join(" ");
  }
  return "";
}

/** Deterministic fallback summary when every summarization call fails or returns nothing usable. */
export function buildDeterministicCheckpoint(preparation: Preparation): CompactionResult {
  const { readFiles, modifiedFiles } = fileLists(preparation.fileOps);
  const allMessages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
  const userPrompts: string[] = [];
  for (let i = allMessages.length - 1; i >= 0 && userPrompts.length < 3; i--) {
    const m = allMessages[i]!;
    if ((m as { role?: string }).role !== "user") continue;
    const text = extractMessageText(m).replace(/\s+/g, " ").trim();
    if (text) userPrompts.unshift(text.length > 220 ? `${text.slice(0, 217)}...` : text);
  }
  const parts: string[] = [];
  if (preparation.previousSummary) {
    const prev = preparation.previousSummary.trim();
    parts.push(prev.length > 1500 ? `${prev.slice(0, 1497)}...` : prev);
  }
  parts.push(
    `## Checkpoint\nSummarization hit the model output limit; dropped ${allMessages.length} earlier messages to keep the session active.`,
  );
  if (userPrompts.length > 0) {
    parts.push(`## Recent Requests\n${userPrompts.map((p) => `- ${p}`).join("\n")}`);
  }
  const summary = parts.join("\n\n") + formatFileOperations(readFiles, modifiedFiles);
  return {
    summary,
    firstKeptEntryId: preparation.firstKeptEntryId,
    tokensBefore: preparation.tokensBefore,
    details: { readFiles, modifiedFiles },
  };
}

function wrapStreamFnForPartialCapture(
  baseStreamFn: StreamFn | undefined,
  onPartial: (text: string) => void,
): StreamFn | undefined {
  if (!baseStreamFn) return undefined;
  return ((m: unknown, ctx: unknown, opts: unknown) => {
    const wrapStream = (stream: { result?: () => Promise<unknown> } | undefined) => {
      if (!stream || typeof stream.result !== "function") return stream;
      const origResult = stream.result.bind(stream);
      return new Proxy(stream, {
        get(target, prop, receiver) {
          if (prop === "result") {
            return async () => {
              const msg = await origResult();
              if (msg && typeof msg === "object") {
                const am = msg as { stopReason?: unknown; content?: unknown };
                if ((am.stopReason === "length" || am.stopReason === "stop") && Array.isArray(am.content)) {
                  const txt = contentText(am.content as never).trim();
                  if (txt) onPartial(txt);
                }
              }
              return msg;
            };
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
    };
    const res = baseStreamFn(m as never, ctx as never, opts as never) as unknown;
    if (res && typeof (res as Promise<unknown>).then === "function") {
      return (res as Promise<any>).then(wrapStream) as never;
    }
    return wrapStream(res as any) as never;
  }) as StreamFn;
}

interface AgentSessionCompactionInternal {
  agent: { streamFunction?: StreamFn };
  settingsManager: { getRetrySettings(): RetrySettings };
  _extensionRunner?: { uiContext?: { notify?: (message: string, level?: string) => void } };
  _getSummarizationRequestAuth(
    model: ModelRef,
    signal?: AbortSignal,
  ): Promise<{ model: PiModel; apiKey?: string; headers?: Record<string, string>; env?: Record<string, string>; thinkingLevel?: string }>;
  _summarizationRetryCallbacks(meta: { source: string; reason: string }): RetryCallbacks;
  _runDefaultCompaction(
    preparation: Preparation,
    model: ModelRef,
    customInstructions: string | undefined,
    signal: AbortSignal | undefined,
    reason: string,
  ): Promise<CompactionResult>;
}

/**
 * Installs bounded compaction recovery on AgentSession.prototype._runDefaultCompaction.
 * Safe and idempotent across repeated calls and test setups.
 */
export function installCompactionRecovery(proto: object = AgentSession.prototype): void {
  const p = proto as Record<symbol, boolean> & AgentSessionCompactionInternal;
  if (p[COMPACTION_RECOVERY_PATCHED]) return;
  if (typeof p._runDefaultCompaction !== "function") return;
  p[COMPACTION_RECOVERY_PATCHED] = true;

  const origRun = p._runDefaultCompaction;

  p._runDefaultCompaction = async function (
    this: AgentSessionCompactionInternal,
    preparation: Preparation,
    model: ModelRef,
    customInstructions: string | undefined,
    signal: AbortSignal | undefined,
    reason: string,
  ): Promise<CompactionResult> {
    let bestPartial = "";
    const recordPartial = (text: string) => {
      if (cleanPartialSummary(text).length > cleanPartialSummary(bestPartial).length) {
        bestPartial = text;
      }
    };

    const origStreamFn = this.agent?.streamFunction;
    const wrappedStreamFn = wrapStreamFnForPartialCapture(origStreamFn, recordPartial);
    const runOrig = async (): Promise<CompactionResult> => {
      if (this.agent && wrappedStreamFn) {
        this.agent.streamFunction = wrappedStreamFn;
      }
      try {
        return await origRun.call(this, preparation, model, customInstructions, signal, reason);
      } finally {
        if (this.agent && origStreamFn !== undefined) {
          this.agent.streamFunction = origStreamFn;
        }
      }
    };

    let primaryError: unknown;
    try {
      const result = await runOrig();
      if (result.summary.trim().length > 0) return result;
      primaryError = new Error("Summarization returned an empty summary");
    } catch (err) {
      primaryError = err;
    }

    const msg = primaryError instanceof Error ? primaryError.message : String(primaryError);
    if (signal?.aborted || reason === "manual" || /cancel/i.test(msg)) {
      throw primaryError;
    }
    const env = parseCompactionEnvelope(msg);
    if (env && COMPACT_LIMIT_CODES.has(env.code)) {
      throw primaryError;
    }
    if (!isRecoverableCompactionFailure(msg)) {
      throw primaryError;
    }

    const notify = (message: string, level: "info" | "warning" = "info") => {
      this._extensionRunner?.uiContext?.notify?.(message, level);
    };
    const request = await this._getSummarizationRequestAuth(model, signal);
    const retrySettings = this.settingsManager.getRetrySettings();
    const callbacks = this._summarizationRetryCallbacks({ source: "compaction", reason });
    const streamFn = wrappedStreamFn ?? origStreamFn;
    const tightReserve = Math.min(preparation.settings.reserveTokens, TIGHT_RESERVE_TOKENS);
    const briefCombined = [customInstructions, BRIEF_INSTRUCTIONS].filter(Boolean).join("\n\n");
    const { readFiles, modifiedFiles } = fileLists(preparation.fileOps);
    const opsSuffix = formatFileOperations(readFiles, modifiedFiles);

    // Stage 1: Tighter budget + brevity instruction + thinking off (skipped if primary already overflowed input context).
    if (!CONTEXT_OVERFLOW_ERROR.test(msg)) {
      try {
        const tightPrep: Preparation = {
          ...preparation,
          settings: { ...preparation.settings, reserveTokens: tightReserve },
        };
        const res = await compact(
          tightPrep,
          request.model,
          request.apiKey,
          request.headers,
          briefCombined,
          signal,
          "off",
          streamFn,
          request.env,
          retrySettings,
          callbacks,
          undefined,
        );
        if (res.summary.trim().length > 0) {
          notify(
            reason === "overflow"
              ? "Session compacted with a shorter summary."
              : "Session compacted with a shorter summary. Send your last message again to continue.",
            "info",
          );
          return res;
        }
      } catch (retryErr) {
        const retryMsg = retryErr instanceof Error ? retryErr.message : String(retryErr);
        if (signal?.aborted || /cancel/i.test(retryMsg)) throw retryErr;
        const retryEnv = parseCompactionEnvelope(retryMsg);
        if (retryEnv && COMPACT_LIMIT_CODES.has(retryEnv.code)) throw retryErr;
      }
    }

    // Stage 2: Bounded chunked summarization over dropped messages.
    if (preparation.messagesToSummarize.length >= 2) {
      const chunks = splitMessagesIntoChunks(preparation.messagesToSummarize, MAX_SUMMARY_CHUNKS);
      if (chunks.length >= 2) {
        let rollingSummary = preparation.previousSummary;
        let chunkedOk = true;
        for (const chunk of chunks) {
          try {
            const res = await generateSummaryWithUsage(
              chunk,
              request.model,
              tightReserve,
              request.apiKey,
              request.headers,
              signal,
              briefCombined,
              rollingSummary,
              "off",
              streamFn,
              request.env,
              retrySettings,
              callbacks,
              undefined,
            );
            if (!res.text.trim()) {
              chunkedOk = false;
              break;
            }
            rollingSummary = res.text.trim();
          } catch (chunkErr) {
            const chunkMsg = chunkErr instanceof Error ? chunkErr.message : String(chunkErr);
            if (signal?.aborted || /cancel/i.test(chunkMsg)) throw chunkErr;
            const chunkEnv = parseCompactionEnvelope(chunkMsg);
            if (chunkEnv && COMPACT_LIMIT_CODES.has(chunkEnv.code)) throw chunkErr;
            chunkedOk = false;
            break;
          }
        }
        if (chunkedOk && rollingSummary) {
          let finalSummary = rollingSummary;
          if (preparation.isSplitTurn && preparation.turnPrefixMessages.length > 0) {
            try {
              const prefixRes = await generateSummaryWithUsage(
                preparation.turnPrefixMessages,
                request.model,
                Math.min(tightReserve, 4096),
                request.apiKey,
                request.headers,
                signal,
                briefCombined,
                undefined,
                "off",
                streamFn,
                request.env,
                retrySettings,
                callbacks,
                undefined,
              );
              if (prefixRes.text.trim()) {
                finalSummary = `${rollingSummary}\n\n---\n\n**Turn Context (split turn):**\n\n${prefixRes.text.trim()}`;
              }
            } catch {
              // Keep rolling history summary even if split-turn prefix hit the cap.
            }
          }
          notify("Session compacted using a chunked summary.", "info");
          return {
            summary: finalSummary + opsSuffix,
            firstKeptEntryId: preparation.firstKeptEntryId,
            tokensBefore: preparation.tokensBefore,
            details: { readFiles, modifiedFiles },
          };
        }
      }
    }

    // Stage 3: Accept usable partial summary + drop older messages, or deterministic checkpoint.
    if (isUsablePartialSummary(bestPartial)) {
      const cleaned = cleanPartialSummary(bestPartial);
      notify("Session compacted with a partial summary (older messages were dropped to fit the context limit).", "warning");
      return {
        summary: `${cleaned}\n\n[Note: summary was truncated at the output limit; older messages were dropped to continue.]${opsSuffix}`,
        firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
        details: { readFiles, modifiedFiles },
      };
    }

    notify("Session compacted by dropping older messages after summarization hit the limit.", "warning");
    return buildDeterministicCheckpoint(preparation);
  };
}

export function createCompactFallbackExtension(opts: CompactFallbackOptions = {}): InlineExtension {
  installCompactionRecovery();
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

        // Path 2: manual /compact hit the token cap — never retried behind the user's back; tell them the next step.
        if (!TOKEN_CAP_ERROR.test(msg)) return;
        if (event.reason === "manual") {
          ctx.ui.notify(`The summary was longer than the model's output limit. ${NEXT_STEP}`, "warning");
          return;
        }
        // Fallback safety net if an unpatched session emitted session_compact_failed on token cap.
        retrying = true;
        ctx.compact({
          customInstructions: BRIEF_INSTRUCTIONS,
          onComplete: () => {
            retrying = false;
            ctx.ui.notify(
              event.reason === "overflow"
                ? "Session compacted with a shorter summary."
                : "Session compacted with a shorter summary. Send your last message again to continue.",
              "info",
            );
          },
          onError: (error) => {
            retrying = false;
            if (/cancel/i.test(error.message)) return;
            ctx.ui.notify(`The session could not be compacted. ${NEXT_STEP}`, "warning");
          },
        });
      });
    },
  };
}

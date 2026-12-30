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
import { COMPACT_AND_RETRY_CODES, friendlyError, friendlyRawText, parseErrorEnvelope, type ActiveLimitTracker } from "./error-notice";
import { friendlyStatus } from "./friendly-error";
import { isPrivateProvider } from "./provider";

/** The longest unanswered request (characters) a summary carries over in full; a longer one stops the recovery. */
const MAX_CARRIED_REQUEST_CHARS = 40_000;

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
/**
 * Once the primary summarization failed, the fallback stages (image retry excluded) may issue at most this many
 * model calls in total: every one resends the conversation, so a failing endpoint must not multiply them without
 * bound. Enough for a tight re-summary, all chunks and the split-turn prefix.
 */
export const MAX_FALLBACK_SUMMARY_CALLS = MAX_SUMMARY_CHUNKS + 2;
/** Per-call retries inside the fallback stages: the stage fallback is the retry, so pi's full retry budget is not stacked on top. */
const FALLBACK_MAX_RETRIES = 1;
const MIN_USABLE_PARTIAL_CHARS = 8;

const PRIVATE_NOT_COMPACTED =
  "Could not compact this private chat. It was not sent to another model. Run /compact to try again, or /new to start fresh. If you are out of credits, run /buy-credits.";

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

/** Placeholder text substituted for omitted inline images and media payloads during compaction (#2852). */
export const COMPACTION_IMAGE_PLACEHOLDER = "[image omitted during compaction]";

const IMAGE_REFUSAL_CODES = new Set([
  "image_input_not_allowed",
  "image_input_disabled",
  "image_input_unreadable",
  "image_rejected",
  "image_unscreenable",
]);

const MEDIA_BLOCK_TYPES = new Set([
  "image",
  "image_url",
  "input_image",
  "file",
  "input_file",
  "document",
  "video",
  "video_url",
  "input_video",
  "input_audio",
]);

const MEDIA_PAYLOAD_KEYS = new Set([
  "image_url",
  "image",
  "url",
  "source",
  "data",
  "file_data",
  "file",
  "input_file",
  "video_url",
  "input_video",
  "input_audio",
  "image_b64",
]);

const DATA_MEDIA_URI_RE =
  /data:(?:image\\*\/[a-z0-9.+-]+|video\\*\/[a-z0-9.+-]+|application\\*\/pdf)(?:;[a-z0-9=.+-]+)*;base64,(?:(?!data:)(?:[A-Za-z0-9+/=_-]|\\+[\/nrt]|\s)){16,}/gi;
const DATA_IMAGE_TEXT_URI_RE =
  /data:image\\*\/[a-z0-9.+-]+(?:;[a-z0-9=.+-]+)*,[^\s"'`<>]{8,}/gi;
const BARE_MEDIA_BASE64_RE =
  /(?:iVBORw0KGgo|\/9j\/|R0lGOD[0-9a-zA-Z]|UklGR|JVBERi0)[A-Za-z0-9+/=_-]{24,}/g;

/** Replaces inline base64 media data URIs in text with a concise compaction placeholder. */
export function stripImageDataUris(text: string, aggressive = false): string {
  if (!text) return text;
  let next = /data:/i.test(text) ? text.replace(DATA_MEDIA_URI_RE, COMPACTION_IMAGE_PLACEHOLDER) : text;
  if (aggressive) {
    if (/data:/i.test(next)) next = next.replace(DATA_IMAGE_TEXT_URI_RE, COMPACTION_IMAGE_PLACEHOLDER);
    next = next.replace(BARE_MEDIA_BASE64_RE, COMPACTION_IMAGE_PLACEHOLDER);
  }
  return next;
}

function isMediaLocation(v: unknown): boolean {
  if (typeof v === "string") return /^\s*(?:data:|https?:\/\/)/i.test(v);
  if (!v || typeof v !== "object") return false;
  const rec = v as Record<string, unknown>;
  return ["url", "data", "file_data"].some(
    (k) => typeof rec[k] === "string" && /^\s*(?:data:|https?:\/\/)/i.test(rec[k] as string),
  );
}

function isAnthropicMediaSource(v: unknown): boolean {
  if (!v || typeof v !== "object" || Array.isArray(v)) return false;
  const rec = v as Record<string, unknown>;
  return typeof rec.data === "string" && typeof rec.media_type === "string";
}

function hasMediaPayloadField(o: Record<string, unknown>): boolean {
  return (
    "data" in o ||
    "source" in o ||
    "image_url" in o ||
    "url" in o ||
    "file_data" in o ||
    "image_b64" in o ||
    "video_url" in o ||
    "input_audio" in o ||
    "file" in o ||
    "input_file" in o
  );
}

function isCompactionMediaObject(o: Record<string, unknown>, inContentArray: boolean): boolean {
  if (typeof o.type === "string" && MEDIA_BLOCK_TYPES.has(o.type) && (inContentArray || hasMediaPayloadField(o))) {
    return true;
  }
  if (isMediaLocation(o.image_url) || isMediaLocation(o.file_data) || isMediaLocation(o.input_audio)) return true;
  if (typeof o.image_b64 === "string" && o.image_b64.length >= 16 && Object.keys(o).length <= 3) return true;
  if (isAnthropicMediaSource(o.source)) return true;
  return false;
}

function stripMediaFromValue(value: unknown, depth: number, inContentArray: boolean, aggressive: boolean): unknown {
  if (typeof value === "string") return stripImageDataUris(value, aggressive);
  if (value === null || typeof value !== "object") return value;
  if (depth > 32) return value;

  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((el) => {
      const next = stripMediaFromValue(el, depth + 1, inContentArray, aggressive);
      if (next !== el) changed = true;
      return next;
    });
    return changed ? out : value;
  }

  const rec = value as Record<string, unknown>;
  if (depth > 0 && isCompactionMediaObject(rec, inContentArray)) {
    return inContentArray ? { type: "text", text: COMPACTION_IMAGE_PLACEHOLDER } : COMPACTION_IMAGE_PLACEHOLDER;
  }

  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(rec)) {
    if (depth === 0 && (MEDIA_PAYLOAD_KEYS.has(k) || (k === "type" && typeof val === "string" && MEDIA_BLOCK_TYPES.has(val)))) {
      if (k !== "url" && k !== "data" && k !== "file") {
        changed = true;
        continue;
      }
    }
    if (k === "image_b64" && typeof val === "string" && val.length >= 16) {
      out[k] = COMPACTION_IMAGE_PLACEHOLDER;
      changed = true;
      continue;
    }
    const childInContent = depth === 0 && k === "content";
    const next = stripMediaFromValue(val, depth + 1, childInContent, aggressive);
    if (next !== val) changed = true;
    out[k] = next;
  }
  return changed ? out : value;
}

function stripImagesFromMessages<T>(messages: T[], aggressive = false): T[] {
  let changed = false;
  const next = messages.map((msg) => {
    const cleaned = stripMediaFromValue(msg, 0, false, aggressive) as T;
    if (cleaned !== msg) changed = true;
    return cleaned;
  });
  return changed ? next : messages;
}

/** Returns a copy of `preparation` with inline images/media blocks replaced by concise text placeholders. */
export function stripImagesFromPreparation(preparation: Preparation, aggressive = false): Preparation {
  const messagesToSummarize = stripImagesFromMessages(preparation.messagesToSummarize, aggressive);
  const turnPrefixMessages = stripImagesFromMessages(preparation.turnPrefixMessages, aggressive);
  const previousSummary =
    typeof preparation.previousSummary === "string"
      ? stripImageDataUris(preparation.previousSummary, aggressive)
      : preparation.previousSummary;
  if (
    messagesToSummarize === preparation.messagesToSummarize &&
    turnPrefixMessages === preparation.turnPrefixMessages &&
    previousSummary === preparation.previousSummary
  ) {
    return preparation;
  }
  return {
    ...preparation,
    messagesToSummarize,
    turnPrefixMessages,
    ...(previousSummary !== undefined ? { previousSummary } : {}),
  };
}

/** Returns a copy of a summarization LLM context with inline images/media blocks stripped. */
export function stripImagesFromContext<T>(context: T, aggressive = false): T {
  if (!context || typeof context !== "object") return context;
  const ctx = context as { systemPrompt?: unknown; messages?: unknown[] };
  const nextSystem =
    typeof ctx.systemPrompt === "string" ? stripImageDataUris(ctx.systemPrompt, aggressive) : ctx.systemPrompt;
  const nextMessages = Array.isArray(ctx.messages) ? stripImagesFromMessages(ctx.messages, aggressive) : ctx.messages;
  if (nextSystem === ctx.systemPrompt && nextMessages === ctx.messages) return context;
  return {
    ...context,
    ...(nextSystem !== ctx.systemPrompt ? { systemPrompt: nextSystem } : {}),
    ...(nextMessages !== ctx.messages ? { messages: nextMessages } : {}),
  };
}

/** True when a compaction error represents a server image-input refusal (e.g. 403 image_input_not_allowed). */
export function isImageInputRefusalError(message: string): boolean {
  const env = parseCompactionEnvelope(message);
  if (env) {
    if (IMAGE_REFUSAL_CODES.has(env.code)) return true;
    if (env.status === 403 && /image/i.test(env.message)) return true;
  }
  if (/image_input_not_allowed|image_input_disabled|image_unscreenable|image_rejected/i.test(message)) return true;
  return /\b403\b[\s\S]*\bimage\b/i.test(message);
}

const COMPACTION_OUTER_PREFIX = /^(Auto-compaction failed|Context overflow recovery failed|Compaction failed):\s*/;
const SUMMARIZATION_INNER_PREFIX = /^(?:Turn prefix )?[Ss]ummarization failed:\s*/;

function extractJsonFailureMessage(statusNum: number | undefined, jsonStr: string): string | undefined {
  try {
    const body = JSON.parse(jsonStr) as {
      message?: unknown;
      code?: unknown;
      detail?: unknown;
      error_description?: unknown;
      error?: unknown;
    };
    const errObj = body.error && typeof body.error === "object" ? (body.error as { message?: unknown; code?: unknown }) : undefined;
    const text = [
      body.message,
      errObj?.message,
      typeof body.error === "string" ? body.error : undefined,
      body.detail,
      body.error_description,
    ].find((v): v is string => typeof v === "string" && v.trim() !== "");
    if (text) return text.trim();
    const code = typeof body.code === "string" ? body.code : typeof errObj?.code === "string" ? errObj.code : undefined;
    if (code === "image_input_not_allowed") {
      return "Image input is not available for this account, so compaction could not include images.";
    }
    if (code === "image_input_disabled") {
      return "Image input is temporarily disabled across Freepi.";
    }
    return statusNum !== undefined ? friendlyStatus(statusNum, "user") : "Compaction failed due to an unexpected server error.";
  } catch {
    return statusNum !== undefined ? friendlyStatus(statusNum, "user") : undefined;
  }
}

/**
 * Formats any compaction/summarization error into a readable message, stripping raw JSON error bodies.
 * Preserves an outer prefix (`Auto-compaction failed: `, etc.) when present.
 */
export function formatCompactionError(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "Compaction could not complete.";

  const outerMatch = COMPACTION_OUTER_PREFIX.exec(trimmed);
  const outerPrefix = outerMatch ? `${outerMatch[1]}: ` : "";
  let cause = outerMatch ? trimmed.slice(outerMatch[0].length).trim() : trimmed;
  cause = cause.replace(SUMMARIZATION_INNER_PREFIX, "").trim();

  const statusJson = /^(\d{3})(?::)?\s*(\{[\s\S]*\})\s*$/.exec(cause) ?? /(\d{3})(?::)?\s*(\{[\s\S]*\})\s*$/.exec(cause);
  if (statusJson) {
    const status = Number(statusJson[1]);
    const jsonStr = statusJson[2]!;
    const readable = friendlyError(`${status}: ${jsonStr}`) ?? extractJsonFailureMessage(status, jsonStr)!;
    return `${outerPrefix}${readable}`;
  }

  const bareJson = /(\{[\s\S]*\})\s*$/.exec(cause);
  if (bareJson) {
    const parsed = extractJsonFailureMessage(undefined, bareJson[1]!);
    if (parsed !== undefined) return `${outerPrefix}${parsed}`;
  }

  const rawFriendly = friendlyRawText(cause);
  if (rawFriendly) return `${outerPrefix}${rawFriendly}`;

  return `${outerPrefix}${cause || "Compaction could not complete."}`;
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

/** Counts one model call per invocation and refuses further ones once the fallback budget is spent. */
function budgetedStreamFn(baseStreamFn: StreamFn | undefined, take: () => boolean): StreamFn | undefined {
  if (!baseStreamFn) return undefined;
  return ((m: unknown, ctx: unknown, opts: unknown) => {
    if (!take()) throw new Error("compaction summary call budget reached");
    return baseStreamFn(m as never, ctx as never, opts as never);
  }) as StreamFn;
}

function wrapStreamFnForCompaction(
  baseStreamFn: StreamFn | undefined,
  onPartial: (text: string) => void,
  isAggressive: () => boolean,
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
    const sanitizedCtx = stripImagesFromContext(ctx, isAggressive());
    const res = baseStreamFn(m as never, sanitizedCtx as never, opts as never) as unknown;
    if (res && typeof (res as Promise<unknown>).then === "function") {
      return (res as Promise<any>).then(wrapStream) as never;
    }
    return wrapStream(res as any) as never;
  }) as StreamFn;
}

type BranchEntry = { id: string; message?: unknown };

const CARRIED_REQUEST_HEADING =
  "\n\n## Current Request\nThe user's latest message before this point, in full. Answer it unless it is already answered below.\n\n";
const LOST_IMAGES_NOTICE = "The images in your last message were dropped to shorten this conversation. Attach them again if they are still needed.";

/**
 * After an overflow pi resends, and the request it must answer can be among the messages being summarized (the start of a long tool
 * loop, or a last message bigger than the part pi keeps). Returns that request word for word, to append to the summary. Undefined when
 * pi keeps the request, or when it was answered: after a finished reply pi only shortens the history and resends nothing. Throws when the request
 * cannot be kept: too long, or with images (a summary is text) the model has not worked with yet.
 */
function carriedRequest(branch: BranchEntry[], firstKeptEntryId: string): { section: string; lostImages: boolean } | undefined {
  const messages = branch.map((e) => (e.message ?? {}) as { role?: string; stopReason?: string; content?: unknown });
  const at = messages.map((m) => m.role).lastIndexOf("user");
  if (at < 0 || at >= branch.findIndex((e) => e.id === firstKeptEntryId)) return undefined;
  // Answered, or stopped by the user.
  if (messages.slice(at).some((m) => m.stopReason === "stop" || m.stopReason === "aborted")) return undefined;
  const request = messages[at]!;
  const text = extractMessageText(request as SummarizedMessages[number]).trim();
  if (text.length > MAX_CARRIED_REQUEST_CHARS) {
    throw new Error("your last message is too long to keep in a shortened conversation. Start a new session with /new, or send it in smaller parts.");
  }
  const lostImages = Array.isArray(request.content) && (request.content as Array<{ type?: string }>).some((p) => p?.type === "image");
  if (lostImages && !messages.slice(at).some((m) => m.stopReason === "toolUse")) {
    throw new Error("the images in your last message cannot be kept in a shortened conversation. Start a new session with /new and attach them there.");
  }
  const note = lostImages ? "\n\n(The images in this message are no longer attached. If you still need to see them, ask the user to attach them again.)" : "";
  return { section: `${CARRIED_REQUEST_HEADING}${text}${note}`, lostImages };
}

interface AgentSessionCompactionInternal {
  agent: { streamFunction?: StreamFn };
  settingsManager: { getRetrySettings(): RetrySettings };
  _extensionRunner?: { uiContext?: { notify?: (message: string, level?: string) => void } };
  _emit?(event: { type?: string; errorMessage?: unknown }): void;
  _getSummarizationRequestAuth(
    model: ModelRef,
    signal?: AbortSignal,
  ): Promise<{ model: PiModel; apiKey?: string; headers?: Record<string, string>; env?: Record<string, string>; thinkingLevel?: string }>;
  sessionManager?: { getBranch(): BranchEntry[] };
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
 * Installs bounded compaction recovery on AgentSession.prototype._runDefaultCompaction
 * (and formats any emitted compaction error events so raw JSON is never shown).
 * Safe and idempotent across repeated calls and test setups.
 */
export function installCompactionRecovery(proto: object = AgentSession.prototype): void {
  const p = proto as Record<symbol, boolean> & AgentSessionCompactionInternal;
  if (p[COMPACTION_RECOVERY_PATCHED]) return;
  if (typeof p._runDefaultCompaction !== "function") return;
  p[COMPACTION_RECOVERY_PATCHED] = true;

  if (typeof p._emit === "function") {
    const origEmit = p._emit;
    p._emit = function (this: AgentSessionCompactionInternal, event: { type?: string; errorMessage?: unknown }) {
      if (
        event &&
        (event.type === "compaction_end" || event.type === "summarization_retry_scheduled") &&
        typeof event.errorMessage === "string" &&
        event.errorMessage
      ) {
        return origEmit.call(this, { ...event, errorMessage: formatCompactionError(event.errorMessage) });
      }
      return origEmit.call(this, event);
    };
  }

  const origRun = p._runDefaultCompaction;

  const summarize = async function (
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

    let activePrep = stripImagesFromPreparation(preparation, false);
    let activeInstructions =
      typeof customInstructions === "string" ? stripImageDataUris(customInstructions, false) : customInstructions;
    let aggressiveStrip = false;

    const origStreamFn = this.agent?.streamFunction;
    const wrappedStreamFn = wrapStreamFnForCompaction(origStreamFn, recordPartial, () => aggressiveStrip);
    const runOrig = async (prep: Preparation, instr: string | undefined): Promise<CompactionResult> => {
      if (this.agent && wrappedStreamFn) {
        this.agent.streamFunction = wrappedStreamFn;
      }
      try {
        return await origRun.call(this, prep, model, instr, signal, reason);
      } finally {
        if (this.agent && origStreamFn !== undefined) {
          this.agent.streamFunction = origStreamFn;
        }
      }
    };

    let primaryError: unknown;
    try {
      const result = await runOrig(activePrep, activeInstructions);
      if (result.summary.trim().length > 0) return result;
      primaryError = new Error("Summarization returned an empty summary");
    } catch (err) {
      primaryError = err;
    }

    let msg = primaryError instanceof Error ? primaryError.message : String(primaryError);
    if (signal?.aborted || /cancel/i.test(msg)) {
      throw primaryError;
    }

    // Safety net: if a server still refused the summary with image_input_not_allowed / 403 image error,
    // retry once with aggressive image/media stripping across both preparation and outgoing context.
    if (isImageInputRefusalError(msg)) {
      aggressiveStrip = true;
      activePrep = stripImagesFromPreparation(activePrep, true);
      activeInstructions =
        typeof activeInstructions === "string" ? stripImageDataUris(activeInstructions, true) : activeInstructions;
      try {
        const retryResult = await runOrig(activePrep, activeInstructions);
        if (retryResult.summary.trim().length > 0) return retryResult;
        primaryError = new Error("Summarization returned an empty summary");
      } catch (retryErr) {
        primaryError = retryErr;
      }
      msg = primaryError instanceof Error ? primaryError.message : String(primaryError);
      if (signal?.aborted || /cancel/i.test(msg)) {
        throw primaryError;
      }
    }

    const env = parseCompactionEnvelope(msg);
    if (env && COMPACT_LIMIT_CODES.has(env.code)) {
      // Keep raw limit envelope on the thrown error so session_compact_failed can trigger free-model fallback;
      // _emit still formats compaction_end.errorMessage for the user.
      throw primaryError;
    }
    // The summary request itself was over the server's size limits: summarize in chunks, or drop the oldest messages.
    const summaryTooLong = env !== undefined && COMPACT_AND_RETRY_CODES.has(env.code);
    if (reason === "manual" || !(summaryTooLong || isRecoverableCompactionFailure(msg))) {
      throw new Error(formatCompactionError(msg));
    }

    const notify = (message: string, level: "info" | "warning" = "info") => {
      this._extensionRunner?.uiContext?.notify?.(message, level);
    };
    const request = await this._getSummarizationRequestAuth(model, signal);
    const retrySettings = this.settingsManager.getRetrySettings();
    const callbacks = this._summarizationRetryCallbacks({ source: "compaction", reason });
    const streamFn = wrappedStreamFn ?? origStreamFn;
    // Bounded fallback: one shared call budget across the stages below, and at most FALLBACK_MAX_RETRIES extra
    // attempts per stage call instead of pi's full retry budget (which stacks with the stage fallback).
    let fallbackCallsLeft = MAX_FALLBACK_SUMMARY_CALLS;
    const fallbackStreamFn = budgetedStreamFn(streamFn, () => {
      if (fallbackCallsLeft <= 0) return false;
      fallbackCallsLeft--;
      return true;
    });
    const fallbackRetrySettings: RetrySettings = retrySettings
      ? { ...retrySettings, maxRetries: Math.min(retrySettings.maxRetries, FALLBACK_MAX_RETRIES) }
      : undefined;
    const tightReserve = Math.min(activePrep.settings.reserveTokens, TIGHT_RESERVE_TOKENS);
    const briefCombined = [activeInstructions, BRIEF_INSTRUCTIONS].filter(Boolean).join("\n\n");
    const { readFiles, modifiedFiles } = fileLists(activePrep.fileOps);
    const opsSuffix = formatFileOperations(readFiles, modifiedFiles);

    // Stage 1: Tighter budget + brevity instruction + thinking off (skipped if primary already overflowed input context).
    if (!summaryTooLong && !CONTEXT_OVERFLOW_ERROR.test(msg)) {
      try {
        const tightPrep: Preparation = {
          ...activePrep,
          settings: { ...activePrep.settings, reserveTokens: tightReserve },
        };
        const res = await compact(
          tightPrep,
          request.model,
          request.apiKey,
          request.headers,
          briefCombined,
          signal,
          "off",
          fallbackStreamFn,
          request.env,
          fallbackRetrySettings,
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
    if (activePrep.messagesToSummarize.length >= 2) {
      const chunks = splitMessagesIntoChunks(activePrep.messagesToSummarize, MAX_SUMMARY_CHUNKS);
      if (chunks.length >= 2) {
        let rollingSummary = activePrep.previousSummary;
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
              fallbackStreamFn,
              request.env,
              fallbackRetrySettings,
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
          if (activePrep.isSplitTurn && activePrep.turnPrefixMessages.length > 0) {
            try {
              const prefixRes = await generateSummaryWithUsage(
                activePrep.turnPrefixMessages,
                request.model,
                Math.min(tightReserve, 4096),
                request.apiKey,
                request.headers,
                signal,
                briefCombined,
                undefined,
                "off",
                fallbackStreamFn,
                request.env,
                fallbackRetrySettings,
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
            firstKeptEntryId: activePrep.firstKeptEntryId,
            tokensBefore: activePrep.tokensBefore,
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
        firstKeptEntryId: activePrep.firstKeptEntryId,
        tokensBefore: activePrep.tokensBefore,
        details: { readFiles, modifiedFiles },
      };
    }

    notify("Session compacted by dropping older messages after summarization hit the limit.", "warning");
    return buildDeterministicCheckpoint(activePrep);
  };

  p._runDefaultCompaction = async function (this: AgentSessionCompactionInternal, preparation, model, customInstructions, signal, reason) {
    // Before any summary is paid for: this throws when the request cannot be kept.
    const carried = reason === "overflow" ? carriedRequest(this.sessionManager?.getBranch() ?? [], preparation.firstKeptEntryId) : undefined;
    if (carried?.lostImages) this._extensionRunner?.uiContext?.notify?.(LOST_IMAGES_NOTICE, "warning");
    // Carried again below: do not also summarize the copy an earlier compaction of the same turn added.
    const prep = carried ? { ...preparation, previousSummary: preparation.previousSummary?.split(CARRIED_REQUEST_HEADING)[0] } : preparation;
    const result = await summarize.call(this, prep, model, customInstructions, signal, reason);
    return carried ? { ...result, summary: result.summary + carried.section } : result;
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
        // A private chat is never compacted on another model: that would send its history outside the encryption.
        if (env && COMPACT_LIMIT_CODES.has(env.code) && isPrivateProvider(ctx.model?.provider)) {
          ctx.ui.notify(PRIVATE_NOT_COMPACTED, "warning");
          return;
        }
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

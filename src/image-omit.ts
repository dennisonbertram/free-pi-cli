// After the server refuses an image, or when the target model is text-only, later
// turns used to resend the same image from history and fail forever (#3101, #3099).
// This wraps every outgoing stream (normal turns, retries, compaction, summarization):
// replace refused images with a short placeholder, retry the refused turn once, and
// show one notice per session. Detection is by structured error code only.
import { createHash } from "node:crypto";
import { AgentSession, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { isByoModel } from "@freepi/pi-ads";
import { parseErrorEnvelope } from "./error-notice";

export const IMAGE_OMIT_PLACEHOLDER = "[image omitted: not supported for this model/account]";
export const IMAGE_OMIT_NOTICE =
  "That image couldn't be used with this model or account, so it was left out and the conversation continued.";

/**
 * Structured server codes that mean an image in the request was refused. The two outage codes
 * (image_screen_unavailable, attribution_unavailable) are not here: the image is fine, so the error
 * is shown as before and the same image can be sent again.
 */
export const IMAGE_REFUSAL_CODES = new Set([
  "image_input_not_allowed",
  "image_input_disabled",
  "image_input_unsupported_model",
  "image_input_unreadable",
  "image_rejected",
  "image_unscreenable",
]);

/** Refusals of attached images only; the server still accepts data URIs inside text (an HTML file the agent reads). */
const TYPED_ONLY_CODES = new Set([
  "image_input_not_allowed",
  "image_input_unsupported_model",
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

// Base64 characters only, then padding: what follows the payload (a closing `)` and more CSS, instructions) stays.
const DATA_IMAGE_URI_RE =
  /data:image\\*\/[a-z0-9.+-]+(?:;[a-z0-9=.+-]+)*;base64,[a-z0-9+/_%-]{16,}={0,2}/gi;

const IMAGE_OMIT_INSTALLED = Symbol.for("free-pi.agent-session-image-omit");
const IMAGE_OMIT_STATE = Symbol.for("free-pi.image-omit-state");
const IMAGE_OMIT_WRAP = Symbol.for("free-pi.image-omit-wrap");

type StreamFn = (model: unknown, context: unknown, options?: unknown) => unknown;

export interface ImageOmitState {
  /** Models the server said take no images, whatever the catalog listed. */
  textOnlyModels: Set<string>;
  /** Images refused on their own, so the server meant exactly that one. Left out for the whole session. */
  refusedHashes: Set<string>;
  /**
   * What to leave out for the rest of the current turn only: an account refusal (it can end), or several images
   * refused together (the server does not say which one). The next turn sends them again, and is retried if refused.
   */
  turn?: { users: number; omitAll: boolean; hashes: Set<string> };
  noticeShown: boolean;
}

export function createImageOmitState(): ImageOmitState {
  return { textOnlyModels: new Set(), refusedHashes: new Set(), noticeShown: false };
}

export function isImageRefusalCode(code: string | undefined): boolean {
  return typeof code === "string" && IMAGE_REFUSAL_CODES.has(code);
}

/** True when the error envelope carries a structured image-refusal code (never string-matched). */
export function isImageRefusalError(message: string): boolean {
  const env = parseImageRefusalEnvelope(message);
  return !!env && isImageRefusalCode(env.code);
}

export function imageRefusalCodeOf(message: string): string | undefined {
  const env = parseImageRefusalEnvelope(message);
  return env && isImageRefusalCode(env.code) ? env.code : undefined;
}

function parseImageRefusalEnvelope(message: string) {
  const direct = parseErrorEnvelope(message);
  if (direct) return direct;
  const m = message.match(/(\d{3})(?::)?\s*(\{[\s\S]*\})\s*$/);
  return m ? parseErrorEnvelope(`${m[1]}: ${m[2]}`) : undefined;
}

export function modelSupportsImages(model: unknown): boolean {
  if (!model || typeof model !== "object") return false;
  const input = (model as { input?: unknown }).input;
  return Array.isArray(input) && input.includes("image");
}

export function hashImagePayload(payload: string): string {
  return createHash("sha256").update(payload).digest("hex");
}

function payloadFromMedia(o: Record<string, unknown>): string | undefined {
  if (typeof o.data === "string" && o.data.length > 0) return o.data;
  if (typeof o.image_b64 === "string" && o.image_b64.length > 0) return o.image_b64;
  if (typeof o.file_data === "string" && o.file_data.length > 0) return o.file_data;
  if (typeof o.url === "string" && o.url.length > 0) return o.url;
  const imageUrl = o.image_url;
  if (typeof imageUrl === "string" && imageUrl.length > 0) return imageUrl;
  if (imageUrl && typeof imageUrl === "object") {
    const url = (imageUrl as { url?: unknown }).url;
    if (typeof url === "string" && url.length > 0) return url;
  }
  const source = o.source;
  if (source && typeof source === "object") {
    const data = (source as { data?: unknown }).data;
    if (typeof data === "string" && data.length > 0) return data;
  }
  return undefined;
}

function isMediaObject(o: Record<string, unknown>, inContentArray: boolean): boolean {
  if (typeof o.type === "string" && MEDIA_BLOCK_TYPES.has(o.type)) {
    return inContentArray || payloadFromMedia(o) !== undefined;
  }
  return payloadFromMedia(o) !== undefined && ("image_url" in o || "image_b64" in o || "file_data" in o);
}

function collectHashesFromValue(value: unknown, depth: number, into: Set<string>, inText: boolean): void {
  if (depth > 32 || value === null || value === undefined) return;
  if (typeof value === "string") {
    if (!inText) return;
    for (const match of value.matchAll(DATA_IMAGE_URI_RE)) into.add(hashImagePayload(match[0]!));
    return;
  }
  if (typeof value !== "object" || isToolCall(value)) return;
  if (Array.isArray(value)) {
    for (const el of value) collectHashesFromValue(el, depth + 1, into, inText);
    return;
  }
  const rec = value as Record<string, unknown>;
  const payload = payloadFromMedia(rec);
  if (payload) into.add(hashImagePayload(payload));
  for (const v of Object.values(rec)) collectHashesFromValue(v, depth + 1, into, inText);
}

/** Arguments the model wrote ({files: [{type: "file", path}]}) are data, never attachments. */
function isToolCall(value: object): boolean {
  return (value as { type?: unknown }).type === "toolCall";
}

/** Hashes of the images in a context; `inText` also counts data URIs inside text. */
export function collectImageHashes(context: unknown, inText = true): Set<string> {
  const hashes = new Set<string>();
  collectHashesFromValue(context, 0, hashes, inText);
  return hashes;
}

function shouldOmitPayload(payload: string | undefined, plan: StripPlan): boolean {
  if (!payload) return plan.omitAll;
  if (plan.omitAll) return true;
  return plan.hashes.has(hashImagePayload(payload));
}

function stripImageDataUris(text: string, plan: StripPlan): string {
  // By hash only, never by omitAll: a data URI in a file the agent is editing must reach the model unchanged,
  // or the placeholder is written back into the user's file.
  if (!text || plan.hashes.size === 0) return text;
  return text.replace(DATA_IMAGE_URI_RE, (uri) => (plan.hashes.has(hashImagePayload(uri)) ? IMAGE_OMIT_PLACEHOLDER : uri));
}

interface StripPlan {
  /** Every attached image; data URIs inside text only go by `hashes`. */
  omitAll: boolean;
  hashes: Set<string>;
}

function stripValue(value: unknown, depth: number, inContentArray: boolean, plan: StripPlan): unknown {
  if (typeof value === "string") return stripImageDataUris(value, plan);
  if (value === null || typeof value !== "object" || isToolCall(value)) return value;
  if (depth > 32) return value;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((el) => {
      const next = stripValue(el, depth + 1, true, plan);
      if (next !== el) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  const rec = value as Record<string, unknown>;
  if (depth > 0 && isMediaObject(rec, inContentArray) && shouldOmitPayload(payloadFromMedia(rec), plan)) {
    return inContentArray ? { type: "text", text: IMAGE_OMIT_PLACEHOLDER } : IMAGE_OMIT_PLACEHOLDER;
  }
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(rec)) {
    if (k === "image_b64" && typeof val === "string" && shouldOmitPayload(val, plan)) {
      out[k] = IMAGE_OMIT_PLACEHOLDER;
      changed = true;
      continue;
    }
    const next = stripValue(val, depth + 1, k === "content" || k === "parts", plan);
    if (next !== val) changed = true;
    out[k] = next;
  }
  return changed ? out : value;
}

export function stripImagesFromContext<T>(context: T, plan: StripPlan): T {
  // Tool schemas are not conversation content.
  const { tools, ...rest } = context as { tools?: unknown };
  const next = stripValue(rest, 0, false, plan);
  return (next === rest ? context : tools === undefined ? next : { ...(next as object), tools }) as T;
}

function userCount(context: unknown): number {
  const messages = (context as { messages?: unknown } | null)?.messages;
  return Array.isArray(messages) ? messages.filter((m) => (m as { role?: unknown } | null)?.role === "user").length : 0;
}

function stripPlanFor(state: ImageOmitState, model: unknown, context: unknown): StripPlan | null {
  if (!modelSupportsImages(model)) return { omitAll: true, hashes: state.refusedHashes };
  // A personal-key vision model is not bound by Freepi's image gate.
  if (isByoModel(model as { provider?: string })) return null;
  const turn = state.turn?.users === userCount(context) ? state.turn : undefined;
  const omitAll = state.textOnlyModels.has(modelIdOf(model)) || turn?.omitAll === true;
  const hashes = turn ? new Set([...state.refusedHashes, ...turn.hashes]) : state.refusedHashes;
  return omitAll || hashes.size > 0 ? { omitAll, hashes } : null;
}

function modelIdOf(model: unknown): string {
  return String((model as { id?: unknown } | null)?.id ?? "");
}

/** The messages the server checks (the last user message and everything after it), or all when those carry no image. */
function refusedImages(context: unknown, inText: boolean): Set<string> {
  const messages = (context as { messages?: unknown } | null)?.messages;
  if (Array.isArray(messages)) {
    let last = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if ((messages[i] as { role?: unknown } | null)?.role === "user") {
        last = i;
        break;
      }
    }
    const current = collectImageHashes(messages.slice(Math.max(last, 0)), inText);
    if (current.size > 0) return current;
  }
  return collectImageHashes(context, inText);
}

/** Remembers the refusal and returns what to leave out of the one retry. */
function recordRefusal(state: ImageOmitState, code: string, model: unknown, sent: unknown): StripPlan {
  if (code === "image_input_unsupported_model") state.textOnlyModels.add(modelIdOf(model));
  else {
    const typedOnly = TYPED_ONLY_CODES.has(code);
    const hashes = refusedImages(sent, !typedOnly);
    const account = typedOnly || code === "image_input_disabled";
    if (!account && hashes.size === 1) for (const h of hashes) state.refusedHashes.add(h);
    else state.turn = { users: userCount(sent), omitAll: account, hashes: typedOnly ? new Set() : hashes };
  }
  return stripPlanFor(state, model, sent) ?? { omitAll: true, hashes: state.refusedHashes };
}

function takeNotice(state: ImageOmitState): string | undefined {
  if (state.noticeShown) return undefined;
  state.noticeShown = true;
  return IMAGE_OMIT_NOTICE;
}

function errorTextOf(value: unknown): string | undefined {
  if (typeof value === "string" && value) return value;
  if (value instanceof Error) return value.message;
  if (value && typeof value === "object") {
    const rec = value as { errorMessage?: unknown; error?: unknown; message?: unknown; stopReason?: unknown };
    if (typeof rec.errorMessage === "string" && rec.errorMessage) return rec.errorMessage;
    if (typeof rec.message === "string" && rec.message) return rec.message;
    if (typeof rec.error === "string" && rec.error) return rec.error;
  }
  return undefined;
}

function wrapStreamResult(
  stream: { result?: () => Promise<unknown> } | undefined,
  runResult: () => Promise<unknown>,
) {
  if (!stream || typeof stream.result !== "function") return stream;
  return new Proxy(stream, {
    get(target, prop, receiver) {
      if (prop === "result") return runResult;
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? (val as (...a: unknown[]) => unknown).bind(target) : val;
    },
  });
}

async function settleStream(res: unknown): Promise<unknown> {
  const stream = res && typeof (res as Promise<unknown>).then === "function" ? await res : res;
  if (stream && typeof (stream as { result?: unknown }).result === "function") {
    return (stream as { result: () => Promise<unknown> }).result();
  }
  return stream;
}

export function wrapStreamFnForImageOmit(
  baseStreamFn: StreamFn | undefined,
  state: ImageOmitState,
  opts: { notify?: (message: string) => void } = {},
): StreamFn | undefined {
  if (!baseStreamFn) return undefined;
  return ((model: unknown, context: unknown, options?: unknown) => {
    const plan = stripPlanFor(state, model, context);
    let sent = context;
    if (plan) {
      sent = stripImagesFromContext(context, plan);
      if (sent !== context) {
        const notice = takeNotice(state);
        if (notice) opts.notify?.(notice);
      }
    }

    const invoke = (ctx: unknown) => {
      try {
        return baseStreamFn(model, ctx, options);
      } catch (err) {
        return Promise.reject(err);
      }
    };

    const retryWithoutImages = async (failedCtx: unknown, errText: string): Promise<unknown> => {
      const code = imageRefusalCodeOf(errText);
      if (!code || (options as { signal?: AbortSignal } | undefined)?.signal?.aborted) return undefined;
      const stripped = stripImagesFromContext(failedCtx, recordRefusal(state, code, model, failedCtx));
      if (stripped === failedCtx) return undefined; // nothing to leave out: the same request would be refused again
      const notice = takeNotice(state);
      if (notice) opts.notify?.(notice);
      return settleStream(invoke(stripped));
    };

    const res = invoke(sent);
    const attach = (stream: { result?: () => Promise<unknown> } | undefined) => {
      if (!stream || typeof stream.result !== "function") return stream;
      const origResult = stream.result.bind(stream);
      const settle = async () => {
        const outcome = await origResult().then((msg) => ({ msg }), (err: unknown) => ({ err }));
        const errText = errorTextOf("err" in outcome ? outcome.err : outcome.msg);
        // Outside the handler above, so a refused retry is reported and never retried again.
        const retried = errText ? await retryWithoutImages(sent, errText) : undefined;
        if (retried !== undefined) return retried;
        if ("err" in outcome) throw outcome.err;
        return outcome.msg;
      };
      let settled: Promise<unknown> | undefined;
      return wrapStreamResult(stream, () => (settled ??= settle())); // result() may be called twice
    };
    if (res && typeof (res as Promise<unknown>).then === "function") {
      return (res as Promise<{ result?: () => Promise<unknown> }>).then(attach) as never;
    }
    return attach(res as { result?: () => Promise<unknown> }) as never;
  }) as StreamFn;
}

function sessionState(session: object): ImageOmitState {
  const rec = session as Record<symbol, ImageOmitState>;
  rec[IMAGE_OMIT_STATE] ??= createImageOmitState();
  return rec[IMAGE_OMIT_STATE]!;
}

export function attachImageOmit(session: {
  agent?: { streamFunction?: StreamFn };
  _extensionRunner?: { uiContext?: { notify?: (message: string, level?: string) => void } };
}): void {
  const agent = session.agent;
  if (!agent) return;
  const orig = agent.streamFunction;
  if (!orig || (orig as { [IMAGE_OMIT_WRAP]?: boolean })[IMAGE_OMIT_WRAP]) return;
  const state = sessionState(session);
  const wrapped = wrapStreamFnForImageOmit(orig, state, {
    notify: (message) => session._extensionRunner?.uiContext?.notify?.(message, "warning"),
  }) as StreamFn & { [IMAGE_OMIT_WRAP]?: boolean };
  wrapped[IMAGE_OMIT_WRAP] = true;
  agent.streamFunction = wrapped;
}

/** Idempotent prototype patch so every AgentSession bind wraps streamFunction. */
export function installImageOmit(proto: object = AgentSession.prototype): void {
  const p = proto as Record<symbol, boolean> & {
    bindExtensions?: (...args: unknown[]) => unknown;
  };
  if (p[IMAGE_OMIT_INSTALLED]) return;
  if (typeof p.bindExtensions !== "function") return;
  p[IMAGE_OMIT_INSTALLED] = true;
  const orig = p.bindExtensions;
  p.bindExtensions = async function (this: { agent?: { streamFunction?: StreamFn } }, ...args: unknown[]) {
    const result = await orig.apply(this, args);
    attachImageOmit(this);
    return result;
  };
}

export function createImageOmitExtension(): InlineExtension {
  installImageOmit();
  return {
    name: "free-pi-image-omit",
    factory() {}, // the patch above does the work; its state lives and ends with the AgentSession
  };
}

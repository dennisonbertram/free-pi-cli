import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { hasCredential, scanSecretSpans } from "@freepi/shared/secret-patterns";
import {
  AUTO_LOOKUP_MS, GUIDE_LINE_ENTRY, MAX_GUIDE_BYTES, activeGuides, guideMessage, guideQuery, guidesIn, registerGuideLine, withGuides,
  type AutoReply, type Span,
} from "./auto-guide";
import { MNEMONIC_CONTEXT, scanCryptoSpans } from "./secret-bip39";
import { SKILL_HELPERS } from "./skill-helper-files";
import { Type } from "typebox";
import { CHECK_3D_TOOL_NAME, KIT_3D_MARKER } from "./model3d-tool";
import { DEFENSE_PROVIDER_NAME, PROVIDER_NAME, isPrivateProvider } from "./provider";
import { mergeSpans, type SecretShield } from "./secret-shield";
import { SECRET_PLACEHOLDER_PREFIX } from "./secret-vault";

export const SKILL_TOOL_NAME = "find_skill";
const PIN_ENTRY = "freepi_skill_pins";
const MAX_REPLY_BYTES = 128 * 1024;
const TIMED_OUT = "Skill lookup timed out";
const RELEASE = /^[a-f0-9]{64}$/;
const SLUG = /^(?=.{1,64}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
const PROFILE = /^[a-f0-9]{24}$/;

export interface CreateSkillToolOptions {
  baseUrl: string;
  getToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
  version: string;
  stacks: (cwd: string) => string[];
  publicTools: readonly string[];
  secretShield?: SecretShield;
  /** Automatic guides. Absent: only find_skill and /skill: load guides. */
  autoGuides?: {
    enabled: () => boolean;
    setEnabled: (on: boolean) => boolean;
    /** False while this chat must not cause a lookup (private chat, tools off, shared room). */
    allowed: (provider: string | undefined) => boolean;
  };
  checkBigTurnInput?: (pi: ExtensionAPI, ctx: ExtensionContext, measuredText: string, restoreText: string) => Promise<boolean>;
}

const parameters = Type.Object({
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 300, description: "Short task and technology, without chat, paths or file contents." })),
  id: Type.Optional(Type.String({ maxLength: 64, description: "Exact skill name from a result." })),
  resource: Type.Optional(Type.String({ maxLength: 420, description: "Resource handle from a loaded skill." })),
});

type Selector = { query: string; auto?: true; loaded?: string[] } | { id: string; release?: string } | { resource: string } | { names: true; release?: string };
type Choice = { id: string; description: string };
type Guide = Choice & {
  kind: "skill"; release: string; variant: string; content: string;
  resources: { name: string; handle: string }[];
};
type Reply = Guide | AutoReply | { kind: "resource"; id: string; release: string; name: string; content: string }
  | { kind: "choices"; choices: Choice[] } | { kind: "names"; names: string[] } | { kind: "none" };

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const slug = (v: unknown): v is string => typeof v === "string" && SLUG.test(v);
const choice = (v: unknown): boolean => record(v) && slug(v.id) && typeof v.description === "string" && v.description.length <= 1024;

const validResources = (v: unknown, prefix: string): boolean => Array.isArray(v) && v.length <= 64 &&
  v.every(r => record(r) && typeof r.name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,255}$/.test(r.name) &&
    !r.name.includes("..") && r.handle === prefix + r.name);

function validReply(v: unknown, selector: Selector): v is Reply {
  if (!record(v)) return false;
  if (v.kind === "none") return true;
  if ("auto" in selector && selector.auto) {
    return v.kind === "auto" && typeof v.release === "string" && RELEASE.test(v.release) &&
      Array.isArray(v.guides) && v.guides.length >= 1 && v.guides.length <= 3 &&
      new Set(v.guides.map(g => record(g) ? g.id : g)).size === v.guides.length &&
      v.guides.every(g => record(g) && slug(g.id) && !selector.loaded?.includes(g.id) && typeof g.variant === "string" &&
        // Shown on the terminal: no control characters.
        typeof g.title === "string" && g.title.trim() !== "" && g.title.length <= 80 && !/\p{C}/u.test(g.title) &&
        typeof g.content === "string" && g.content.trim() !== "" && validResources(g.resources, `${v.release}/${g.id}/`)) &&
      v.guides.reduce((n, g) => n + Buffer.byteLength(g.content), 0) <= MAX_GUIDE_BYTES;
  }
  if ("names" in selector) return v.kind === "names" && Array.isArray(v.names) && v.names.length <= 512 && v.names.every(slug);
  if (v.kind === "choices") return "query" in selector && Array.isArray(v.choices) && v.choices.length <= 3 && v.choices.every(choice);
  if (!slug(v.id) || typeof v.release !== "string" || !RELEASE.test(v.release) ||
      typeof v.content !== "string" || !v.content.trim() || Buffer.byteLength(v.content) > 65536) return false;
  const prefix = `${v.release}/${v.id}/`;
  if ("resource" in selector) return v.kind === "resource" && typeof v.name === "string" && selector.resource === prefix + v.name;
  if ("id" in selector && (v.id !== selector.id || (selector.release && v.release !== selector.release))) return false;
  return v.kind === "skill" && choice(v) && typeof v.variant === "string" && validResources(v.resources, prefix);
}

async function readBounded(response: Response): Promise<unknown> {
  if (!response.ok || !response.body || Number(response.headers.get("content-length")) > MAX_REPLY_BYTES) {
    await response.body?.cancel();
    throw Error("Unavailable");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > MAX_REPLY_BYTES) {
        await reader.cancel();
        throw Error("Oversized");
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    reader.releaseLock();
  }
}

// Resolve only reviewed local utilities. Returned content is displayed as text.
// Tool execution and shell approval still go through the ordinary harness.
function localHelpers(content: string) {
  return content.replace(/\{\{helper:([^{}]+)\}\}/g, (_, name) => {
    if (!SKILL_HELPERS.includes(name)) throw Error("Unsupported helper");
    const path = join(dirname(fileURLToPath(import.meta.url)), "skill-helpers", name);
    return process.platform === "win32" ? `"${path}"` : "'" + path.replaceAll("'", "'\\''") + "'";
  });
}

const result = (text: string, error = false) => ({
  content: [{ type: "text" as const, text }], details: { ok: !error }, ...(error ? { isError: true } : {}),
});
class StaleLookupError extends Error {}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error("Request aborted");
}

async function tokenBeforeAbort(getToken: CreateSkillToolOptions["getToken"], signal: AbortSignal): Promise<string> {
  if (signal.aborted) throw abortReason(signal);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(abortReason(signal));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    const value = await Promise.race([Promise.resolve().then(getToken), aborted]);
    if (typeof value !== "string" || !value.trim()) throw new Error("Missing authentication token");
    return value.trim();
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export function createSkillToolExtension(opts: CreateSkillToolOptions): InlineExtension {
  return {
    name: "free-pi-skill-tool",
    factory(pi: ExtensionAPI) {
      // The person named the guide: no automatic lookup for the same message.
      let typedSkill = false;
      const pins = new Map<string, string>();
      // Pins of automatic guides. They go back in through the "context" handler below, never through the restore of a guide loaded by hand.
      const autoPins = new Set<string>();
      const handles = new Map<string, Set<string>>();
      const privateNames = new Map<string, Set<string>>();
      const toolCallPrivate = new Map<string, boolean>();
      let profile: string | undefined;
      let restore = false;
      let overflowRetry = false;
      let recoveryGuide: Guide | undefined;
      let failure: "before-user-message" | "during-turn" | undefined;
      // One slow lookup must not turn guides off for the turn: a second failure does. Lookups sent together count as one failure.
      let failures = 0;
      const gaveUp = () => failures >= 2;
      const failed = (when: NonNullable<typeof failure>, seen: number) => {
        failure = when;
        if (seen === failures) failures++;
      };
      const clearFailure = () => { failure = undefined; failures = 0; };
      let generation = 0;
      let lifecycle = new AbortController();
      let selectedModel: string | undefined;
      let pendingRequestPrivate: boolean | undefined;
      let pendingProfileRequest: { model: string | undefined; generation: number } | undefined;
      const modelKey = (model: ExtensionContext["model"] | undefined) => model ? `${model.provider}\0${model.id}` : undefined;
      const advance = () => {
        generation++;
        lifecycle.abort(new StaleLookupError("Skill lookup belongs to an earlier session or model."));
        lifecycle = new AbortController();
        pendingProfileRequest = undefined;
      };
      const current = (scope: number) => {
        if (scope !== generation) throw new StaleLookupError("Skill lookup belongs to an earlier session or model.");
      };
      const local = (id: string) => pi.getCommands().some(c => c.name === `skill:${id}`);
      const providerPrivate = (ctx: ExtensionContext): boolean | undefined => {
        if (!ctx.model?.provider) return undefined;
        return isPrivateProvider(ctx.model.provider);
      };
      const freepi = (ctx: ExtensionContext) => ctx.model?.provider === PROVIDER_NAME || ctx.model?.provider === DEFENSE_PROVIDER_NAME;
      const privateForToolCall = (toolCallId: string): boolean => toolCallPrivate.get(toolCallId) ?? true;

      pi.on("message_start", event => {
        // Slash expansion and post-compaction restoration run before Pi emits
        // the first user message. A failure there still belongs to this turn.
        if (event.message.role === "user") {
          if (failure === "before-user-message") failure = "during-turn";
          else clearFailure();
          overflowRetry = false;
          recoveryGuide = undefined;
        }
      });
      pi.on("before_provider_request", (_event, ctx) => {
        pendingRequestPrivate = providerPrivate(ctx);
        const model = modelKey(ctx.model);
        if (selectedModel !== model) {
          selectedModel = model;
          profile = undefined;
        }
        pendingProfileRequest = { model, generation };
      });
      pi.on("message_end", (event, ctx) => {
        if (event.message.role !== "assistant") return;
        const originPrivate = pendingRequestPrivate === true || (event.message.provider
          ? isPrivateProvider(event.message.provider)
          : pendingRequestPrivate ?? providerPrivate(ctx) ?? true);
        pendingRequestPrivate = undefined;
        for (const block of event.message.content) {
          if (block.type !== "toolCall" || typeof block.id !== "string") continue;
          toolCallPrivate.set(block.id, originPrivate);
          while (toolCallPrivate.size > 128) toolCallPrivate.delete(toolCallPrivate.keys().next().value!);
        }
      });
      pi.on("after_provider_response", (event, ctx) => {
        const value = event.headers["x-freepi-skill-profile"];
        const key = modelKey(ctx.model);
        const request = pendingProfileRequest;
        pendingProfileRequest = undefined;
        profile = request && request.generation === generation && freepi(ctx) && key === selectedModel && request.model === key && value && PROFILE.test(value)
          ? value
          : undefined;
      });
      pi.on("model_select", event => {
        advance();
        selectedModel = modelKey(event.model);
        profile = undefined;
        privateNames.clear();
        recoveryGuide = undefined;
        if (overflowRetry) restore = true;
      });
      const restoreBranch = (ctx: ExtensionContext) => {
        advance();
        clearFailure();
        selectedModel = modelKey(ctx.model);
        profile = undefined;
        restore = false;
        overflowRetry = false;
        recoveryGuide = undefined;
        pendingRequestPrivate = undefined;
        pins.clear();
        autoPins.clear();
        handles.clear();
        privateNames.clear();
        toolCallPrivate.clear();
        const branch = ctx.sessionManager.getBranch();
        for (let i = branch.length - 1; i >= 0; i--) {
          const entry = branch[i]!;
          if (entry.type === "compaction") restore = true;
          if (entry.type !== "custom" || entry.customType !== PIN_ENTRY) continue;
          if (record(entry.data) && Array.isArray(entry.data.pins)) {
            for (const p of entry.data.pins.slice(-16)) {
              if (record(p) && slug(p.id) && typeof p.release === "string" && RELEASE.test(p.release)) {
                pins.set(p.id, p.release);
                if (p.auto === true) autoPins.add(p.id);
              }
            }
          }
          break;
        }
      };
      pi.on("session_start", (_event, ctx) => restoreBranch(ctx));
      pi.on("session_tree", (_event, ctx) => restoreBranch(ctx));

      async function lookup(selector: Selector, ctx: ExtensionContext, scope: number, privateOrigin: boolean, signal?: AbortSignal, timeoutMs = 4000): Promise<Reply> {
        const active = pi.getActiveTools().filter(name => opts.publicTools.includes(name));
        // The marker goes first, so the server's limit of 128 entries never cuts it off.
        const tools = [...(active.includes(CHECK_3D_TOOL_NAME) ? [KIT_3D_MARKER] : []), ...active].slice(0, 128);
        const timeoutController = new AbortController();
        const timeout = setTimeout(() => timeoutController.abort(new Error(TIMED_OUT)), timeoutMs);
        const requestSignal = AbortSignal.any([
          ...(signal ? [signal] : []), lifecycle.signal, timeoutController.signal,
        ]);
        const origin = opts.baseUrl.replace(/\/$/, "");
        try {
          const token = await tokenBeforeAbort(opts.getToken, requestSignal);
          current(scope);
          const response = await (opts.fetchImpl ?? fetch)(`${origin}/tools/skills`, {
            method: "POST", redirect: "error", signal: requestSignal,
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify({
              ...selector, client: "cli", tools, version: opts.version, platform: process.platform,
              stacks: !privateOrigin && ctx.isProjectTrusted() ? opts.stacks(ctx.cwd).slice(0, 16) : [],
              ...(!privateOrigin && freepi(ctx) && ctx.model ? { model: ctx.model.id.slice(0, 128), profile } : {}),
            }),
          });
          const value = await readBounded(response);
          current(scope);
          if (!validReply(value, selector)) throw Error("Invalid reply");
          if (value.kind === "names") {
            const releaseKey = "release" in selector ? selector.release ?? "" : "";
            privateNames.delete(releaseKey);
            privateNames.set(releaseKey, new Set(value.names));
            while (privateNames.size > 16) privateNames.delete(privateNames.keys().next().value!);
          }
          if (value.kind === "auto") for (const guide of value.guides) guide.content = localHelpers(guide.content);
          if (value.kind === "skill" || value.kind === "resource") value.content = localHelpers(value.content);
          return value;
        } finally {
          clearTimeout(timeout);
        }
      }

      function remember(guide: Pick<Guide, "id" | "release" | "resources">, scope: number, automatic = false): boolean {
        current(scope);
        const pinned = pins.get(guide.id);
        if (pinned && pinned !== guide.release) return false;
        if (pinned) pins.delete(guide.id);
        pins.set(guide.id, guide.release);
        if (automatic) autoPins.add(guide.id);
        else autoPins.delete(guide.id);
        handles.set(guide.id, new Set(guide.resources.map(r => r.handle)));
        if (pins.size > 16) {
          const oldest = pins.keys().next().value!;
          const oldestRelease = pins.get(oldest);
          pins.delete(oldest);
          autoPins.delete(oldest);
          handles.delete(oldest);
          if (oldestRelease) privateNames.delete(oldestRelease);
        }
        pi.appendEntry(PIN_ENTRY, { pins: [...pins].map(([id, release]) => ({ id, release, ...(autoPins.has(id) ? { auto: true } : {}) })) });
        if (!automatic) restore = false;
        return true;
      }

      async function accept(guide: Guide, ctx: ExtensionContext, scope: number, privateOrigin: boolean, signal?: AbortSignal, commit = true, didPinnedRead = false): Promise<Guide | undefined> {
        current(scope);
        if (local(guide.id)) return undefined;
        const pinned = pins.get(guide.id);
        if (pinned && pinned !== guide.release) {
          if (didPinnedRead) return undefined;
          const pinnedReply = await lookup({ id: guide.id, release: pinned }, ctx, scope, privateOrigin, signal);
          current(scope);
          if (pinnedReply.kind !== "skill" || (commit && !remember(pinnedReply, scope))) return undefined;
          return pinnedReply;
        }
        return !commit || remember(guide, scope) ? guide : undefined;
      }

      async function exact(id: string, ctx: ExtensionContext, scope: number, privateOrigin: boolean, signal?: AbortSignal, commit = true) {
        // Only names returned by the service may leave a private session.
        const pinned = pins.get(id);
        const namesKey = pinned ?? "";
        if (privateOrigin && !privateNames.get(namesKey)?.has(id)) {
          await lookup({ names: true, ...(pinned ? { release: pinned } : {}) }, ctx, scope, true, signal);
          current(scope);
          if (!privateNames.get(namesKey)?.has(id)) return undefined;
        }
        const requestedRelease = pins.get(id);
        const value = await lookup({ id, release: requestedRelease }, ctx, scope, privateOrigin, signal);
        current(scope);
        if (value.kind !== "skill") return undefined;
        return accept(value, ctx, scope, privateOrigin, signal, commit, requestedRelease !== undefined);
      }

      const resourceOwner = (resource: string): string | undefined => {
        for (const [id, release] of pins) {
          if (resource.startsWith(`${release}/${id}/`)) return id;
        }
        return undefined;
      };
      const containsSecret = (value: unknown): boolean => typeof value === "string" &&
        (value.includes(SECRET_PLACEHOLDER_PREFIX) || Boolean(opts.secretShield?.vault.containsSecret(value)) ||
          hasCredential(value) || scanSecretSpans(value).length > 0 || scanCryptoSpans(value).length > 0);
      /** Whether the text holds a secret that is not one of the `saved` places as a whole. Both lists are in order, so one walk is enough. */
      const unsaved = (text: string, saved: Span[]): boolean => {
        let rest = "";
        let cursor = 0;
        let at = 0;
        for (const { start, end } of mergeSpans(scanSecretSpans(text), scanCryptoSpans(text))) {
          while (at < saved.length && saved[at]!.end < end) at++;
          if (at === saved.length || saved[at]!.start > start) return true;
          rest += `${text.slice(cursor, start)}«»`;
          cursor = end;
        }
        rest += text.slice(cursor);
        // Shield reads a seed phrase on one line and by its exact length. Here one over several lines, with other words around it, stops the lookup too.
        if (MNEMONIC_CONTEXT.test(rest) && /\b[a-z]{3,8}(?:\s+[a-z]{3,8}){11}\b/.test(rest)) return true;
        // Catches what the spans leave out, such as `token=$NAME`. Only the values just checked are taken out, never a key name.
        return hasCredential(rest.replace(/(["'])«»\1/g, "«»"));
      };
      /** The text to look a guide up with, without the words that hold a saved secret. A secret that is not saved stops the lookup. */
      const guideText = (text: string): string | undefined => {
        if (text.includes(SECRET_PLACEHOLDER_PREFIX)) return undefined;
        const vault = opts.secretShield?.vault;
        const query = guideQuery(text, { saved: t => vault?.storedSpans(t) ?? [], longest: vault?.longest() ?? 0, unsaved });
        return query === undefined || containsSecret(query) ? undefined : query;
      };
      async function revalidateLatest(ctx: ExtensionContext, scope: number): Promise<Guide | undefined> {
        if (!pi.getActiveTools().includes(SKILL_TOOL_NAME)) return undefined;
        const id = [...pins.keys()].filter(x => !autoPins.has(x)).at(-1);
        if (!id || local(id) || gaveUp() || containsSecret(id)) return undefined;
        const guide = await exact(id, ctx, scope, providerPrivate(ctx) ?? true, ctx.signal);
        current(scope);
        return guide;
      }

      pi.on("input", async (event, ctx) => {
        if (event.source !== "extension" && !event.streamingBehavior) clearFailure();
        const rawText = event.text;
        const commandText = rawText.trimStart();
        typedSkill = commandText.startsWith("/skill:");
        if (event.source === "extension" || event.streamingBehavior || !commandText.startsWith("/skill:")) return;
        const runBigTurn = async (text: string) => opts.checkBigTurnInput?.(pi, ctx, text, rawText) ?? false;
        const match = /^\/skill:([a-z0-9-]+)(?:\s+([\s\S]*))?$/.exec(commandText);
        const id = match?.[1];
        if (!id || !slug(id) || local(id) || !pi.getActiveTools().includes(SKILL_TOOL_NAME)) {
          return await runBigTurn(rawText) ? { action: "handled" as const } : undefined;
        }
        const scope = generation;
        const seen = failures;
        const privateOrigin = providerPrivate(ctx) ?? true;
        let guide: Guide | undefined;
        try { if (!containsSecret(id)) guide = await exact(id, ctx, scope, privateOrigin, ctx.signal, false); }
        catch {
          if (scope !== generation) return;
          failed("before-user-message", seen);
        }
        if (scope !== generation) return;
        const text = guide
          ? `<skill name="${id}" location="freepi://skills/${guide.release}/${id}">\n${guide.content}\n</skill>`
          : `Skill ${id} is unavailable. Continue without it.`;
        const expanded = match?.[2] ? `${text}\n\n${match[2]}` : text;
        if (await runBigTurn(expanded)) return { action: "handled" as const };
        if (!guide) return { action: "transform" as const, text: expanded, images: event.images };
        current(scope);
        if (!remember(guide, scope)) {
          const unavailable = `Skill ${id} is unavailable. Continue without it.`;
          return { action: "transform" as const, text: match?.[2] ? `${unavailable}\n\n${match[2]}` : unavailable, images: event.images };
        }
        return { action: "transform" as const, text: expanded, images: event.images };
      });

      pi.on("session_compact", event => {
        restore = true;
        overflowRetry = event.reason === "overflow" && event.willRetry;
        recoveryGuide = undefined;
      });
      pi.on("agent_end", () => {
        overflowRetry = false;
        recoveryGuide = undefined;
      });
      pi.on("before_agent_start", async (_event, ctx) => {
        if (!restore) return;
        restore = false;
        overflowRetry = false;
        recoveryGuide = undefined;
        // Revalidate the most recently used instructions against current gates
        // and recalls. Nothing is appended to the static system prompt.
        const scope = generation;
        const seen = failures;
        try {
          const guide = await revalidateLatest(ctx, scope);
          if (guide) return { message: { customType: "freepi-skill", display: false, content: guide.content, details: { id: guide.id, release: guide.release, variant: guide.variant } } };
        } catch {
          if (scope === generation && !ctx.signal?.aborted) failed("before-user-message", seen);
        }
      });

      pi.on("context", async (event, ctx) => {
        if (!overflowRetry) return;
        if (!pi.getActiveTools().includes(SKILL_TOOL_NAME)) {
          restore = false;
          overflowRetry = false;
          recoveryGuide = undefined;
          return;
        }
        let guide = recoveryGuide;
        if (!guide) {
          const scope = generation;
          const seen = failures;
          try {
            guide = await revalidateLatest(ctx, scope);
          } catch {
            if (scope !== generation || ctx.signal?.aborted) return;
            failed("before-user-message", seen);
            restore = false;
            overflowRetry = false;
            return;
          }
          restore = false;
          if (!guide) {
            overflowRetry = false;
            return;
          }
          recoveryGuide = guide;
        }
        if (local(guide.id) || containsSecret(guide.id) || pins.get(guide.id) !== guide.release) {
          recoveryGuide = undefined;
          overflowRetry = false;
          return;
        }
        const alreadyPresent = event.messages.slice(-12).some(message => {
          if (message.role === "custom" && message.customType === "freepi-skill" && record(message.details)) {
            return message.details.id === guide.id && message.details.release === guide.release &&
              (message.details.variant === undefined || message.details.variant === guide.variant) && message.content === guide.content;
          }
          if (message.role !== "toolResult" || message.toolName !== SKILL_TOOL_NAME) return false;
          return message.content.some(block => {
            if (block.type !== "text" || Buffer.byteLength(block.text) > MAX_REPLY_BYTES) return false;
            try {
              const result = JSON.parse(block.text);
              return record(result) && result.kind === "skill" && result.id === guide.id &&
                result.release === guide.release && result.variant === guide.variant && result.content === guide.content;
            } catch {
              return false;
            }
          });
        });
        if (alreadyPresent) return;
        return {
          messages: [...event.messages, {
            role: "custom" as const,
            customType: "freepi-skill",
            content: guide.content,
            display: false,
            details: { id: guide.id, release: guide.release, variant: guide.variant },
            timestamp: Date.now(),
          }],
        };
      });

      const auto = opts.autoGuides;
      // Automatic guides that the "context" handler put back after a compaction or a resume, by id.
      const putBack = new Map<string, string>();
      /** Every guide the next model request will hold. */
      const loadedGuides = (ctx: ExtensionContext) =>
        new Map([...guidesIn(ctx.sessionManager.buildContextEntries?.() ?? ctx.sessionManager.getBranch()), ...putBack]);
      if (auto) {
        type Found = { reply: AutoReply; scope: number };
        const on = (ctx: ExtensionContext) => pi.getActiveTools().includes(SKILL_TOOL_NAME) && freepi(ctx) &&
          auto.allowed(ctx.model?.provider) && auto.enabled();
        // One time limit for everything a message waits for.
        let waited = 0;
        const timed = async <T,>(work: (limit: number) => Promise<T>): Promise<T | undefined> => {
          const limit = AUTO_LOOKUP_MS - waited;
          if (limit <= 0) return undefined;
          const started = performance.now();
          try { return await work(limit); }
          catch { return undefined; } // no guide is never a reason to stop a turn
          finally { waited += performance.now() - started; }
        };

        async function findGuides(query: string, ctx: ExtensionContext): Promise<Found | undefined> {
          const scope = generation;
          const loaded = [...new Set([...loadedGuides(ctx).keys(), ...autoPins])].filter(slug).slice(-8);
          const reply = await timed(limit => lookup({ query, auto: true, ...(loaded.length ? { loaded } : {}) }, ctx, scope, false, ctx.signal, limit));
          return reply?.kind === "auto" ? { reply, scope } : undefined;
        }
        /** The message for a reply. Everything is checked again here: the model, the chat or the loaded guides can have changed since. */
        function deliver(found: Found | undefined, ctx: ExtensionContext) {
          if (!found || found.scope !== generation || !on(ctx)) return undefined;
          const { release } = found.reply;
          const loaded = loadedGuides(ctx);
          const guides = found.reply.guides.filter(g => !local(g.id) && !loaded.has(g.id) && (pins.get(g.id) ?? release) === release);
          if (!guides.length) return undefined;
          for (const g of guides) {
            remember({ id: g.id, release, resources: g.resources }, generation, true);
            approved.add(`${release}/${g.id}`);
          }
          return guideMessage(release, guides);
        }

        // Guides the server still offers, as release/id. Checked again after a compaction or a resume.
        const approved = new Set<string>();
        let checked = false;
        let checkFailed = false;
        let pending: Promise<Found | undefined> | undefined;
        let queued: Promise<Found | undefined>[] = [];
        // Not `pending`: pi can compact between a message and its run.
        const reset = () => { approved.clear(); putBack.clear(); checked = false; };
        pi.on("session_start", reset);
        pi.on("session_tree", reset);
        pi.on("session_compact", reset);

        // Started here, so the lookup runs beside the rest of the turn's preparation. Input handlers that can decline a message ran before.
        pi.on("input", (event, ctx) => {
          if (!event.streamingBehavior) {
            pending = undefined;
            queued = [];
            waited = 0;
            if (checkFailed) checked = checkFailed = false;
          }
          // An own-key model never sends the person's text to Freepi; there the model can still call find_skill.
          const query = !typedSkill && on(ctx) ? guideText(event.text) : undefined;
          if (!query) return;
          if (event.streamingBehavior) {
            waited = 0;
            queued.push(findGuides(query, ctx));
          } else pending = findGuides(query, ctx);
        });
        pi.on("before_agent_start", async (event, ctx) => {
          const started = pending;
          pending = undefined;
          const message = event.messageType === "user" ? deliver(await started, ctx) : undefined;
          if (message) return { message };
        });
        // A message queued during a run is delivered after a turn ends, so its guide is stored just before it.
        pi.on("turn_end", async (event, ctx) => {
          if (!queued.length || event.outcome !== "completed") return;
          const entries = [...event.entries];
          for (const found of await Promise.all(queued.splice(0))) {
            const message = deliver(found, ctx);
            if (!message || entries.some(e => e.type === "custom_message" && guidesIn([e]).has(message.details.guides[0]!.id))) continue;
            entries.push({ type: "custom_message", ...message }, { type: "custom", customType: GUIDE_LINE_ENTRY, data: { titles: message.details.guides.map(g => g.title) } });
          }
          if (entries.length > event.entries.length) return { entries };
        });

        // After a compaction or a resume, guides that fell out of the conversation go back in at one fixed place, so the cached
        // prefix stays the same from one request to the next. Nothing is written to the session.
        pi.on("context", async (event, ctx) => {
          const active = activeGuides(ctx.sessionManager.getBranch());
          if (!active.length) return;
          const present = guidesIn(event.messages);
          const missing = active.flatMap(m => withGuides(m, id => (putBack.has(id) || !present.has(id)) && !local(id)) ?? []);
          if (!missing.length) return;
          const scope = generation;
          const known = (m: (typeof missing)[number]) => m.details.guides.every(g => approved.has(`${m.details.release}/${g.id}`));
          if (!checked && !missing.every(known) && on(ctx)) {
            checked = true;
            for (const release of new Set(missing.map(m => m.details.release))) {
              const reply = await timed(limit => lookup({ names: true, release }, ctx, scope, true, ctx.signal, limit));
              if (reply?.kind === "names") for (const id of reply.names) approved.add(`${release}/${id}`);
              else checkFailed = true; // the guide stays out until the person's next message
            }
          }
          if (scope !== generation) return;
          const back = missing.flatMap(m => withGuides(m, id => approved.has(`${m.details.release}/${id}`)) ?? []);
          if (!back.length) return;
          for (const m of back) m.details.guides.forEach((g, i) => putBack.set(g.id, m.content[i + 1]!.text));
          const at = event.messages.map(m => m.role === "compactionSummary" || m.role === "branchSummary").lastIndexOf(true) + 1;
          const messages = back.map(m => ({ role: "custom" as const, ...m, timestamp: 0 }));
          return { messages: [...event.messages.slice(0, at), ...messages, ...event.messages.slice(at)] };
        });

        registerGuideLine(pi);
        pi.registerCommand("guides", {
          description: "Load a matching task guide automatically: on or off",
          handler: async (args, ctx) => {
            const want = args.trim().toLowerCase();
            if (want === "on" || want === "off") {
              if (!auto.setEnabled(want === "on")) return ctx.ui.notify("Could not save the setting in ~/.free-pi/config.json.", "error");
            } else if (want) return ctx.ui.notify("Usage: /guides on | off", "info");
            ctx.ui.notify(auto.enabled()
              ? "Automatic guides are on. Turn them off with /guides off."
              : "Automatic guides are off. Turn them on with /guides on.", "info");
          },
        });
      }

      pi.registerTool({
        name: SKILL_TOOL_NAME, label: "Find Skill", parameters,
        description: "Find task guidance from Freepi. Provide one short query, an exact id, or a returned resource handle.",
        promptSnippet: "Look up specialized guidance for this task",
        promptGuidelines: ["Before specialized work, call find_skill with the task and technology. For distinct workflows, search for each separately. Reuse guidance already loaded. Skip trivial tasks and continue normally on a miss. Freepi may have loaded a guide already: follow it. Never say that no guide exists for a task unless find_skill found none for it."],
        async execute(toolCallId, args, signal, _update, ctx) {
          const scope = generation;
          const seen = failures;
          if (gaveUp()) return result("Skill lookup already failed twice this turn. Continue without it.", true);
          const { id, resource, query } = args;
          const privateOrigin = privateForToolCall(toolCallId);
          if ([id, resource, query].filter(x => x !== undefined).length !== 1 ||
              (id !== undefined && !slug(id)) || (query !== undefined && !query.trim())) {
            return result("Provide exactly one of query, id or resource.", true);
          }
          if ([id, resource, query].some(containsSecret)) return result("Remove credentials from the skill lookup.", true);
          if (id && local(id)) return result(`Use the local /skill:${id} command.`);
          if (resource !== undefined && !resourceOwner(resource)) {
            return result("Load the skill first, then use one of its listed resource handles.", true);
          }
          try {
            let data: Reply | undefined;
            if (id) data = await exact(id, ctx, scope, privateOrigin, signal);
            else if (resource) {
              const owner = resourceOwner(resource)!;
              if (!handles.get(owner)?.has(resource)) {
                const guide = await exact(owner, ctx, scope, privateOrigin, signal);
                current(scope);
                if (!guide || !handles.get(owner)?.has(resource)) return result("That resource is no longer available in this pinned guide.", true);
              }
              data = await lookup({ resource }, ctx, scope, privateOrigin, signal);
            } else {
              data = await lookup(privateOrigin ? { names: true } : { query: query!.trim() }, ctx, scope, privateOrigin, signal);
            }
            current(scope);
            if (!data || data.kind === "none") return result("No matching skill. Continue with the task.");
            if (data.kind === "skill" && !id) {
              if (local(data.id)) return result(`Use the local /skill:${data.id} command.`);
              data = await accept(data, ctx, scope, privateOrigin, signal);
              current(scope);
              if (!data) return result("No matching skill. Continue with the task.");
            }
            if (data.kind === "skill" && loadedGuides(ctx).get(data.id) === data.content) {
              return result(`The guide ${data.id} is already loaded in this conversation. Follow it.`);
            }
            return result(JSON.stringify(data));
          } catch (error) {
            if (scope !== generation || error instanceof StaleLookupError || signal?.aborted) return result("Skill lookup was cancelled or became stale. Continue with the task.", true);
            failed("during-turn", seen);
            const message = error instanceof Error ? error.message : "";
            const reason = message === "Oversized" ? "oversized response" : message === TIMED_OUT ? "timed out" : "service unavailable";
            return result(`Skill lookup failed (${reason}). ${gaveUp() ? "Continue without it. Do not retry this turn." : "You can try once more, or continue without it."}`, true);
          }
        },
      });
    },
  };
}

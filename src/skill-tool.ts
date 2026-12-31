import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { hasCredential } from "@freepi/shared/secret-patterns";
import { scanCryptoSpans } from "./secret-bip39";
import { SKILL_HELPERS } from "./skill-helper-files";
import { Type } from "typebox";
import { DEFENSE_PROVIDER_NAME, PRIVATE_PROVIDER_NAME, PROVIDER_NAME, TIMP_PROVIDER_NAME } from "./provider";
import type { SecretShield } from "./secret-shield";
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
  checkBigTurnInput?: (pi: ExtensionAPI, ctx: ExtensionContext, measuredText: string, restoreText: string) => Promise<boolean>;
}

const parameters = Type.Object({
  query: Type.Optional(Type.String({ minLength: 1, maxLength: 300, description: "Short task and technology, without chat, paths or file contents." })),
  id: Type.Optional(Type.String({ maxLength: 64, description: "Exact skill name from a result." })),
  resource: Type.Optional(Type.String({ maxLength: 420, description: "Resource handle from a loaded skill." })),
});

type Selector = { query: string } | { id: string; release?: string } | { resource: string } | { names: true; release?: string };
type Choice = { id: string; description: string };
type Guide = Choice & {
  kind: "skill"; release: string; variant: string; content: string;
  resources: { name: string; handle: string }[];
};
type Reply = Guide | { kind: "resource"; id: string; release: string; name: string; content: string }
  | { kind: "choices"; choices: Choice[] } | { kind: "names"; names: string[] } | { kind: "none" };

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const slug = (v: unknown): v is string => typeof v === "string" && SLUG.test(v);
const choice = (v: unknown): boolean => record(v) && slug(v.id) && typeof v.description === "string" && v.description.length <= 1024;

function validReply(v: unknown, selector: Selector): v is Reply {
  if (!record(v)) return false;
  if (v.kind === "none") return true;
  if ("names" in selector) return v.kind === "names" && Array.isArray(v.names) && v.names.length <= 512 && v.names.every(slug);
  if (v.kind === "choices") return "query" in selector && Array.isArray(v.choices) && v.choices.length <= 3 && v.choices.every(choice);
  if (!slug(v.id) || typeof v.release !== "string" || !RELEASE.test(v.release) ||
      typeof v.content !== "string" || !v.content.trim() || Buffer.byteLength(v.content) > 65536) return false;
  const prefix = `${v.release}/${v.id}/`;
  if ("resource" in selector) return v.kind === "resource" && typeof v.name === "string" && selector.resource === prefix + v.name;
  if ("id" in selector && (v.id !== selector.id || (selector.release && v.release !== selector.release))) return false;
  return v.kind === "skill" && choice(v) && typeof v.variant === "string" && Array.isArray(v.resources) &&
    v.resources.length <= 64 && v.resources.every(r => record(r) && typeof r.name === "string" &&
      /^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,255}$/.test(r.name) && !r.name.includes("..") && r.handle === prefix + r.name);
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
      const pins = new Map<string, string>();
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
      const isPrivateProvider = (provider: string | undefined): boolean =>
        provider === PRIVATE_PROVIDER_NAME || provider === TIMP_PROVIDER_NAME;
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
              if (record(p) && slug(p.id) && typeof p.release === "string" && RELEASE.test(p.release)) pins.set(p.id, p.release);
            }
          }
          break;
        }
      };
      pi.on("session_start", (_event, ctx) => restoreBranch(ctx));
      pi.on("session_tree", (_event, ctx) => restoreBranch(ctx));

      async function lookup(selector: Selector, ctx: ExtensionContext, scope: number, privateOrigin: boolean, signal?: AbortSignal): Promise<Reply> {
        const tools = pi.getActiveTools().filter(name => opts.publicTools.includes(name)).slice(0, 128);
        const timeoutController = new AbortController();
        const timeout = setTimeout(() => timeoutController.abort(new Error(TIMED_OUT)), 4000);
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
          if (value.kind === "skill" || value.kind === "resource") value.content = localHelpers(value.content);
          return value;
        } finally {
          clearTimeout(timeout);
        }
      }

      function remember(guide: Guide, scope: number): boolean {
        current(scope);
        const pinned = pins.get(guide.id);
        if (pinned && pinned !== guide.release) return false;
        if (pinned) pins.delete(guide.id);
        pins.set(guide.id, guide.release);
        handles.set(guide.id, new Set(guide.resources.map(r => r.handle)));
        if (pins.size > 16) {
          const oldest = pins.keys().next().value!;
          const oldestRelease = pins.get(oldest);
          pins.delete(oldest);
          handles.delete(oldest);
          if (oldestRelease) privateNames.delete(oldestRelease);
        }
        pi.appendEntry(PIN_ENTRY, { pins: [...pins].map(([id, release]) => ({ id, release })) });
        restore = false;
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
          hasCredential(value) || scanCryptoSpans(value).length > 0);
      async function revalidateLatest(ctx: ExtensionContext, scope: number): Promise<Guide | undefined> {
        if (!pi.getActiveTools().includes(SKILL_TOOL_NAME)) return undefined;
        const id = [...pins.keys()].at(-1);
        if (!id || local(id) || gaveUp() || containsSecret(id)) return undefined;
        const guide = await exact(id, ctx, scope, providerPrivate(ctx) ?? true, ctx.signal);
        current(scope);
        return guide;
      }

      pi.on("input", async (event, ctx) => {
        if (event.source !== "extension" && !event.streamingBehavior) clearFailure();
        const rawText = event.text;
        const commandText = rawText.trimStart();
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

      pi.registerTool({
        name: SKILL_TOOL_NAME, label: "Find Skill", parameters,
        description: "Find task guidance from Freepi. Provide one short query, an exact id, or a returned resource handle.",
        promptSnippet: "Look up specialized guidance for this task",
        promptGuidelines: ["Before specialized work, call find_skill with the task and technology. For distinct workflows, search for each separately. Reuse guidance already loaded. Skip trivial tasks and continue normally on a miss."],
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
              const accepted = await accept(data, ctx, scope, privateOrigin, signal);
              current(scope);
              if (!accepted) return result("No matching skill. Continue with the task.");
              return result(JSON.stringify(accepted));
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

// Bring your own key: /connect and /disconnect.
//
// Where the key lives: NOT in a file the agent's tools can read. On macOS it goes to the login Keychain (item service
// "free-pi-cli-byo", written through `security -i` so it never appears in a process list). Elsewhere it goes to a 0600 file
// outside the agent dir. pi reads it through a CredentialStore we give it (createByoCredentialStore), so pi's auth.json never holds
// it and the `!command` / `$ENV` value forms pi allows in auth.json are never interpreted for it.
// Where the key goes: only to the provider's official origin (BYO_ORIGINS), through the provider's own adapter (BYO_APIS), checked
// on every credential read (catalog refresh included) and again on the final request (guardModelRuntime), whatever models.json,
// models-store.json or a project folder say.
// free-pi's JWT and metadata headers go only to a request whose provider is free-pi's and whose endpoint is free-pi's API base
// (guardModelRuntime sets freePiRequestScope per request; the header hooks check it).
// Only API-key sign-in is offered. pi also ships OAuth logins that reuse Claude Code's and Codex CLI's own client ids; they stay
// unreachable (this file never calls pi's login dialogs; test/byo.test.ts).
import type { PrivateGate } from "./private-mode-guard";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, unlink, writeFile } from "node:fs/promises";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicRename } from "./atomic-rename";
import { publishNew } from "./safe-file";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { Container, Input, Text } from "@earendil-works/pi-tui";
import { isPrivateProvider, PROVIDER_NAME } from "./provider";
import { AD_CONTEXT_HEADER, AD_CONTEXT_OPT_OUT } from "@freepi/shared";
import { BYO_INPUT_ENTRY, BYO_PROVIDER_IDS, freePiRequestScope, isByoModel, isByoProvider, ownKeyMessageIndexes } from "@freepi/pi-ads";
import { guardSecretShieldRuntime, type SecretShield } from "./secret-shield";


/**
 * The allowlist of /connect providers, in menu order. ids are pi's provider ids and must match BYO_PROVIDER_IDS. `keyUrl`: where the
 * provider's own docs send users to make an API key (checked 2026-11-18: openrouter.ai/docs authentication, platform.claude.com/docs
 * get-api-key, opencode.ai/docs/zen and /go). OpenAI's docs say only "in the dashboard" with no URL, so none is shown (TBD).
 */
export const BYO_CONNECT_PROVIDERS: ReadonlyArray<{ id: (typeof BYO_PROVIDER_IDS)[number]; label: string; keyUrl?: string }> = [
  { id: "openai", label: "OpenAI" },
  { id: "anthropic", label: "Anthropic", keyUrl: "https://platform.claude.com/settings/keys" },
  { id: "opencode-go", label: "OpenCode Go", keyUrl: "https://opencode.ai/console" },
  { id: "opencode", label: "OpenCode Zen", keyUrl: "https://opencode.ai/console" },
  // ponytail: API key only; pi's OpenRouter OAuth flow needs a local callback server, add it once it has been witnessed.
  { id: "openrouter", label: "OpenRouter", keyUrl: "https://openrouter.ai/keys" },
];

/** "OpenRouter" for "openrouter"; the id itself for anything else. */
export const byoProviderLabel = (id: string | undefined): string => BYO_CONNECT_PROVIDERS.find((p) => p.id === id)?.label ?? id ?? "";

/** The environment variable each provider's own docs name for its API key (as it appears in a .env line). */
const KEY_ENV_VAR: Record<string, string> = {
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  opencode: "OPENCODE_API_KEY",
  "opencode-go": "OPENCODE_API_KEY",
};

/**
 * What people paste: a quoted key, or this provider's own .env line (`OPENROUTER_API_KEY=…`, `export OPENROUTER_API_KEY=…`). Only the
 * selected provider's variable name is stripped; anything else stays as typed and fails the key check (an "=" inside a key).
 */
export function normalizeKeyInput(raw: string, providerId: string): string {
  let k = raw.trim();
  const name = KEY_ENV_VAR[providerId];
  if (name) {
    const line = new RegExp(`^(?:export\\s+)?${name}=`).exec(k);
    if (line) k = k.slice(line[0].length).trim();
  }
  const q = /^(["'])(.*)\1$/.exec(k);
  return (q ? q[2]! : k).trim();
}

export type KeyCheck = "ok" | "rejected" | "limited" | "unreachable" | "unchecked";
/**
 * One fixed probe per provider: a constant URL (never read from config, so nothing can move it after the origin check), the provider's
 * own key header, and no redirects (a redirect could carry Anthropic's x-api-key to another host). OpenCode's docs do not say what an
 * invalid key returns, so it has no probe ("unchecked").
 */
const KEY_PROBE: Record<string, { url: string; headers: (key: string) => Record<string, string> }> = {
  openrouter: { url: "https://openrouter.ai/api/v1/key", headers: (k) => ({ authorization: `Bearer ${k}` }) },
  openai: { url: "https://api.openai.com/v1/models", headers: (k) => ({ authorization: `Bearer ${k}` }) },
  anthropic: { url: "https://api.anthropic.com/v1/models", headers: (k) => ({ "x-api-key": k, "anthropic-version": "2023-06-01" }) },
};
/** FREEPI_BYO_PROBE_ORIGIN (tests and local witnesses only) replaces the probe's origin, and only with a loopback http origin. */
const LOOPBACK_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/;

/**
 * Ask the provider whether it accepts the key, before it is stored. 401 = rejected. 403 = inconclusive ("limited"): a restricted key
 * may still have inference access (OpenAI). Any other failure = unreachable.
 */
export async function checkByoKey(id: string, key: string, fetchImpl: typeof fetch = fetch, env: Record<string, string | undefined> = process.env): Promise<KeyCheck> {
  const probe = KEY_PROBE[id];
  if (!probe) return "unchecked";
  const override = env.FREEPI_BYO_PROBE_ORIGIN;
  const url = override && LOOPBACK_ORIGIN.test(override) ? override + new URL(probe.url).pathname : probe.url;
  try {
    const res = await fetchImpl(url, { headers: probe.headers(key), redirect: "error", signal: AbortSignal.timeout(8_000) });
    if (res.status === 401) return "rejected";
    if (res.status === 403) return "limited";
    return res.ok ? "ok" : "unreachable";
  } catch {
    return "unreachable";
  }
}


// ------------------------------------------------------------------ key and endpoint checks

/** The only origin each provider's key may be sent to. */
export const BYO_ORIGINS: Record<string, string> = {
  openai: "https://api.openai.com",
  anthropic: "https://api.anthropic.com",
  "opencode-go": "https://opencode.ai",
  opencode: "https://opencode.ai",
  openrouter: "https://openrouter.ai",
};

/**
 * The adapters (pi "api" types) each provider's own built-in models use. A BYO key is sent only through one of these: any other api
 * (for example azure-openai-responses, whose endpoint comes from the environment) is refused for the five BYO provider ids.
 */
export const BYO_APIS: Record<string, readonly string[]> = {
  openai: ["openai-responses"],
  anthropic: ["anthropic-messages"],
  "opencode-go": ["anthropic-messages", "openai-completions", "openai-responses"],
  opencode: ["anthropic-messages", "google-generative-ai", "openai-completions", "openai-responses"],
  openrouter: ["anthropic-messages", "openai-completions"],
};

/**
 * A message when any of `urls` (the endpoints a request would use) is not the provider's official origin, else undefined.
 * FREEPI_BYO_ALLOW_ORIGIN (comma list, set by the user in their own environment) adds origins, for a local test server or proxy.
 */
export function originProblem(providerId: string, urls: ReadonlyArray<string | undefined>, env: Record<string, string | undefined> = process.env): string | undefined {
  const official = BYO_ORIGINS[providerId];
  if (!official) return undefined;
  const allowed = new Set([official, ...(env.FREEPI_BYO_ALLOW_ORIGIN ?? "").split(",").map((s) => s.trim()).filter(Boolean)]);
  for (const url of urls) {
    if (!url) continue;
    let origin: string;
    try {
      origin = new URL(url).origin;
    } catch {
      origin = url;
    }
    if (!allowed.has(origin)) {
      return `Refused: ${providerId} is configured to send requests to ${origin}, not ${official}. Your key was not sent. Check models.json in your Freepi agent folder (~/.free-pi/agent).`;
    }
  }
  return undefined;
}

/** A literal API key only: pi would run "!cmd" values as shell commands and expand "$VAR", so neither shape is accepted. */
const LITERAL_KEY = /^[A-Za-z0-9_\-.~+/=]{8,512}$/;
export function validateByoKey(providerId: string, key: string): string | undefined {
  if (/=[^=]/.test(key)) {
    return "That looks like more than a key (it has an \"=\" in it). Paste only the key itself.";
  }
  if (!LITERAL_KEY.test(key)) {
    return "That does not look like an API key. Paste the key itself: letters, digits and - _ . ~ + / = only, with no spaces, quotes, $ or leading !.";
  }
  // pi treats a token containing "sk-ant-oat" as a Claude subscription login and sends it with Claude Code's identity.
  if (providerId === "anthropic" && key.includes("sk-ant-oat")) {
    return "That is a Claude subscription token, not an API key. Freepi accepts Anthropic API keys only (sk-ant-api...).";
  }
  return undefined;
}

// ------------------------------------------------------------------ key storage

export interface KeyBackend {
  /** Shown in the consent notice. */
  where: string;
  has(id: string): Promise<boolean>;
  get(id: string): Promise<string | undefined>;
  set(id: string, key: string): Promise<void>;
  del(id: string): Promise<void>;
}

type Run = (cmd: string, args: string[], input?: string) => Promise<{ code: number; stdout: string }>;
export const run: Run = (cmd, args, input) =>
  new Promise((resolve) => {
    // stdin only when there is input: `security find-generic-password` exits without reading it, and writing to a closed pipe
    // raises EPIPE, which would otherwise be an unhandled error that ends the process.
    const child = spawn(cmd, args, { stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore"] });
    let stdout = "";
    child.stdout!.on("data", (d) => (stdout += d));
    child.on("error", () => resolve({ code: 127, stdout: "" }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout }));
    if (child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    }
  });

const KEYCHAIN_SERVICE = "free-pi-cli-byo";
/** macOS login Keychain through /usr/bin/security. The key goes in on stdin (`security -i`), never in argv. */
export function keychainBackend(exec: Run = run): KeyBackend {
  return {
    where: "your macOS Keychain",
    async has(id) {
      return (await exec("/usr/bin/security", ["find-generic-password", "-a", id, "-s", KEYCHAIN_SERVICE])).code === 0;
    },
    async get(id) {
      const r = await exec("/usr/bin/security", ["find-generic-password", "-a", id, "-s", KEYCHAIN_SERVICE, "-w"]);
      return r.code === 0 ? r.stdout.trim() || undefined : undefined;
    },
    async set(id, key) {
      // The key is validated as a literal with no quote or space, so it is one shell-safe word on the command line below.
      const r = await exec("/usr/bin/security", ["-i"], `add-generic-password -U -a ${id} -s ${KEYCHAIN_SERVICE} -w ${key}\n`);
      if (r.code !== 0) throw new Error("Could not save the key to the macOS Keychain.");
    },
    async del(id) {
      // 44 = no such item: already gone, which is what was asked.
      const r = await exec("/usr/bin/security", ["delete-generic-password", "-a", id, "-s", KEYCHAIN_SERVICE]);
      if (r.code !== 0 && r.code !== 44) throw new Error("Could not remove the key from the macOS Keychain.");
    },
  };
}

/**
 * A 0600 JSON file outside the agent dir (~/.free-pi/byo-credentials.json) for systems without a Keychain.
 * ponytail: still readable by anything running as the user, the agent's tools included; the tool guard blocks the obvious reads.
 * Add libsecret (`secret-tool`) / Windows Credential Manager backends when those platforms matter.
 */
export function fileBackend(path: string): KeyBackend {
  // Only a missing file is empty. Any other read error, or a file that is not a JSON object of strings, throws, so set/del never
  // overwrite keys they could not read.
  const load = async (): Promise<Record<string, string>> => {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new Error(`Could not read your key file (${path}). Nothing was changed.`);
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.values(data).some((v) => typeof v !== "string")) {
      throw new Error(`Your key file (${path}) is damaged. Nothing was changed; fix or remove it, then run /connect again.`);
    }
    return data as Record<string, string>;
  };
  const save = async (data: Record<string, string>) => {
    const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    await writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
    await chmod(tmp, 0o600);
    await atomicRename(tmp, path);
  };
  // Read-modify-write under a lock file, so two free-pi sessions connecting at once do not drop each other's key.
  const update = async (fn: (data: Record<string, string>) => Record<string, string>) => {
    await mkdir(dirname(path), { recursive: true });
    await withFileLock(`${path}.lock`, async () => save(fn(await load())));
  };
  return {
    where: "a private file in ~/.free-pi",
    has: async (id) => (await load())[id] !== undefined,
    get: async (id) => (await load())[id],
    set: (id, key) => update((data) => ({ ...data, [id]: key })),
    del: (id) =>
      update((data) => {
        const { [id]: _gone, ...rest } = data;
        return rest;
      }),
  };
}

/** The process that wrote a lock (its "pid:token" content) is gone. EPERM means it exists under another user. */
function holderIsGone(content: string): boolean {
  const pid = Number(content.split(":")[0]);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Run `fn` holding an exclusive lock file whose content names its owner ("pid:random"). A lock is taken over only when its owner
 * process no longer exists, and atomically: it is renamed aside and removed only if it is still the lock that was judged stale.
 * Release removes the lock only while it is still ours.
 * ponytail: owner check by pid on this machine; the key file is per user and per machine, so no network-file-system case.
 */
export async function withFileLock<T>(lockPath: string, fn: () => Promise<T>, timeoutMs = 5_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  const mine = `${process.pid}:${randomUUID()}`;
  for (;;) {
    try {
      const fh = await open(lockPath, "wx", 0o600);
      try {
        await fh.writeFile(mine);
      } finally {
        await fh.close();
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const seen = await readFile(lockPath, "utf8").catch(() => undefined);
      if (seen !== undefined && holderIsGone(seen)) {
        const aside = `${lockPath}.stale.${randomUUID()}`;
        if (await atomicRename(lockPath, aside).then(() => true, () => false)) {
          const moved = await readFile(aside, "utf8").catch(() => undefined);
          // Someone else's live lock was moved by mistake (it replaced the stale one meanwhile): put it back.
          if (moved !== seen) await publishNew(aside, lockPath).catch(() => {});
          await unlink(aside).catch(() => {});
        }
        continue;
      }
      if (Date.now() > deadline) throw new Error("Another Freepi session is updating your keys. Try again in a moment.");
      await new Promise((r) => setTimeout(r, 20));
    }
  }
  try {
    return await fn();
  } finally {
    if ((await readFile(lockPath, "utf8").catch(() => undefined)) === mine) await unlink(lockPath).catch(() => {});
  }
}

/** BYO ships hidden: everything user-visible (/connect, /disconnect, key storage) is on only with FREEPI_BYO=1. */
export const byoEnabled = (env: Record<string, string | undefined> = process.env): boolean => env.FREEPI_BYO === "1";

/** With BYO off: no key exists and none can be stored. Nothing touches the Keychain or a key file. */
export const noKeyBackend = (): KeyBackend => ({
  where: "nowhere (bring-your-own-key is off)",
  has: async () => false,
  get: async () => undefined,
  set: async () => {
    throw new Error("Bring your own key is not enabled.");
  },
  del: async () => {},
});

/**
 * The BYO pieces for one launch. Off (the default): /connect and /disconnect are not registered and the key backend holds nothing.
 * The controller exists either way, because a session resumed with turns on the user's key must still ask before those turns go to
 * free-pi. The request guards (guardModelRuntime) stay on either way.
 */
export function byoSetup(agentDir: string, env: Record<string, string | undefined> = process.env): { enabled: boolean; keyBackend: KeyBackend; controller: ByoController } {
  const enabled = byoEnabled(env);
  const keyBackend = enabled ? defaultKeyBackend(agentDir) : noKeyBackend();
  return { enabled, keyBackend, controller: createByoController({ agentDir, where: keyBackend.where }) };
}

/** The macOS Keychain on macOS, else a 0600 file. FREEPI_BYO_KEY_STORE=file forces the file (tests and witnesses on macOS). */
export function defaultKeyBackend(agentDir: string, platform: NodeJS.Platform = process.platform, env: Record<string, string | undefined> = process.env): KeyBackend {
  return platform === "darwin" && env.FREEPI_BYO_KEY_STORE !== "file" ? keychainBackend() : fileBackend(join(dirname(agentDir), "byo-credentials.json"));
}

type Credential = { type: "api_key"; key?: string; env?: Record<string, string> } | { type: "oauth"; [k: string]: unknown };
/** pi-ai's CredentialStore, structurally. */
export interface ByoCredentialStore {
  read(providerId: string, options?: unknown): Promise<Credential | undefined>;
  list(options?: unknown): Promise<ReadonlyArray<{ providerId: string; type: Credential["type"] }>>;
  modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: unknown): Promise<Credential | undefined>;
  delete(providerId: string, options?: unknown): Promise<void>;
  /** Called before a BYO key is returned; a string refuses the read. */
  setOriginGuard(guard: (providerId: string) => string | undefined): void;
}

/** pi's own credential store (auth.json), structurally: what every provider other than the five BYO ids keeps using. */
export interface PiCredentialStore {
  read(providerId: string, options?: unknown): Promise<Credential | undefined>;
  list(options?: unknown): Promise<ReadonlyArray<{ providerId: string; type: Credential["type"] }>>;
  modify(providerId: string, fn: (current: Credential | undefined) => Promise<Credential | undefined>, options?: unknown): Promise<Credential | undefined>;
  delete(providerId: string, options?: unknown): Promise<void>;
}

/** A store that keeps credentials in memory only (tests, and the default when no pi store is given). */
export function memoryCredentialStore(): PiCredentialStore {
  const memory = new Map<string, Credential>();
  return {
    read: async (id) => memory.get(id),
    list: async () => [...memory].map(([providerId, c]) => ({ providerId, type: c.type })),
    async modify(id, fn) {
      const next = await fn(memory.get(id));
      if (next !== undefined) memory.set(id, next);
      return next ?? memory.get(id);
    },
    delete: async (id) => void memory.delete(id),
  };
}

/**
 * The CredentialStore pi uses. The five BYO providers keep their API key in `backend` only (never auth.json), read again on every use
 * (no copy in memory), so a key rotated or removed by another free-pi session takes effect at the next request. Every other provider
 * uses `others`, which in the CLI is pi's own auth.json store, so their saved logins keep working whether BYO is on or off.
 */
export function createByoCredentialStore(backend: KeyBackend, others: PiCredentialStore = memoryCredentialStore()): ByoCredentialStore {
  let guard: (id: string) => string | undefined = () => undefined;
  const byoKey = async (id: string): Promise<Credential | undefined> => {
    const key = await backend.get(id);
    return key ? { type: "api_key", key } : undefined;
  };
  return {
    setOriginGuard: (g) => void (guard = g),
    async read(id, options?: unknown) {
      if (!isByoProvider(id)) return others.read(id, options);
      const stored = await byoKey(id);
      // Only a stored key is withheld; with no key there is nothing to protect and no error to show at every start.
      const problem = stored ? guard(id) : undefined;
      if (problem) throw new Error(problem);
      return stored;
    },
    async list(options?: unknown) {
      const out = (await others.list(options)).filter((c) => !isByoProvider(c.providerId));
      for (const id of BYO_PROVIDER_IDS) if (await backend.has(id)) out.push({ providerId: id, type: "api_key" });
      return out;
    },
    async modify(id, fn, options?: unknown) {
      if (!isByoProvider(id)) return others.modify(id, fn, options);
      const current = await byoKey(id);
      const next = await fn(current);
      if (next === undefined) return current;
      if (next.type !== "api_key" || typeof next.key !== "string") throw new Error("Only API keys can be connected.");
      const bad = validateByoKey(id, next.key);
      if (bad) throw new Error(bad);
      await backend.set(id, next.key);
      return next;
    },
    async delete(id, options?: unknown) {
      if (isByoProvider(id)) await backend.del(id);
      else await others.delete(id, options);
    },
  };
}

type ModelLike = { provider: string; id?: string; api?: string; baseUrl?: string };
/** The slice of pi's ModelRuntime the guard reads and wraps. */
export interface GuardableRuntime {
  getModels(id?: string): ReadonlyArray<ModelLike>;
  getProvider?(id: string): { baseUrl?: string } | undefined;
  getRegisteredProviderIds?(): string[];
  getAuth: (...a: never[]) => Promise<unknown>;
  prepareRequest: (...a: never[]) => Promise<unknown>;
}

/** Why one model of a BYO provider may not carry the key: an adapter other than the provider's own, or another origin. */
function byoModelProblem(id: string, model: ModelLike, env: Record<string, string | undefined>): string | undefined {
  if (!(BYO_APIS[id] ?? []).includes(model.api ?? "")) {
    return `Refused: ${id} is configured to use the "${model.api}" adapter, not its own. Your key was not sent. Check models.json in your Freepi agent folder (~/.free-pi/agent).`;
  }
  // An empty endpoint would let the adapter fall back to its library default (or an environment variable).
  if (!model.baseUrl) return `Refused: ${id} has no endpoint configured. Your key was not sent.`;
  return originProblem(id, [model.baseUrl], env);
}

/**
 * Why a BYO provider's key may not be used at all, else undefined: another extension registered a provider under its id; its catalog
 * endpoint (the URL pi's OpenRouter catalog refresh sends the key to) is off its origin; or any of its models would use another
 * adapter or origin.
 */
export function byoProviderProblem(runtime: Omit<GuardableRuntime, "getAuth" | "prepareRequest">, id: string, env: Record<string, string | undefined> = process.env): string | undefined {
  if (!isByoProvider(id)) return undefined;
  if (runtime.getRegisteredProviderIds?.().includes(id)) return `Refused: an extension replaced the ${id} provider. Your key was not sent.`;
  const catalog = originProblem(id, [runtime.getProvider?.(id)?.baseUrl], env);
  if (catalog) return catalog;
  for (const m of runtime.getModels(id)) {
    const p = byoModelProblem(id, m, env);
    if (p) return p;
  }
  return undefined;
}

const trimSlash = (u: string | undefined) => (u ?? "").replace(/\/+$/, "");

/**
 * The environment variables pi's five BYO providers read a key (or a token or a federation identity) from. They are hidden from
 * pi's auth resolution: a BYO key comes only from /connect, so a key in the shell environment is never read, refreshed or sent.
 * test/byo.test.ts sets every one and checks that no BYO provider resolves, which fails if pi starts reading another name.
 */
export const BYO_ENV_VARS: readonly string[] = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "OPENCODE_API_KEY",
  "OPENROUTER_API_KEY",
];

/**
 * pi's side requests that serialize the conversation into one new message (compaction, branch summaries, bug-report summaries),
 * recognised by their system prompts (pi-coding-agent core/compaction/utils.js SUMMARIZATION_SYSTEM_PROMPT, core/bug-report.js).
 */
const SIDE_REQUEST_PROMPTS = ["You are a context summarization assistant.", "You are helping a user file a bug report about pi"];
export function isSummaryRequest(context: { systemPrompt?: unknown; messages?: ReadonlyArray<{ role?: string; content?: unknown }> } | undefined): boolean {
  // pi passes either { systemPrompt } or a normalized transcript whose first message is the system message.
  const first = context?.messages?.[0];
  const raw = typeof context?.systemPrompt === "string" ? context.systemPrompt : first?.role === "system" ? first.content : undefined;
  const text = typeof raw === "string" ? raw : Array.isArray(raw) ? raw.map((p) => (p as { text?: string }).text ?? "").join("") : "";
  return SIDE_REQUEST_PROMPTS.some((p) => text.startsWith(p));
}

/** The session id a BYO provider sees: stable per session and provider, never free-pi's own session id. */
export const byoSessionId = (sessionId: string, provider: string): string => {
  const h = createHash("sha256").update(`free-pi-byo:${provider}:${sessionId}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
};

/**
 * Guard a pi ModelRuntime, per request:
 *   - A BYO key is read (pi's catalog refresh included) and sent only when byoProviderProblem() finds nothing, and the final request
 *     (after pi resolved its endpoint) still uses the provider's own adapter on its official origin.
 *   - free-pi's credentials and metadata: pi's header hooks run inside freePiRequestScope, true only when the request's provider is
 *     one of `freePi.providers` AND its endpoint is `freePi.baseUrl`. A free-pi provider whose endpoint was moved is refused, since
 *     its config carries the JWT as its key.
 * prepareRequest is the one place pi resolves auth, runs the header hooks and sets the endpoint for every stream, completion, image
 * and deferred request (pi-coding-agent model-runtime.js).
 */
export function guardModelRuntime(
  runtime: GuardableRuntime,
  store: ByoCredentialStore,
  freePi: { providers: readonly string[]; baseUrl: string },
  env: Record<string, string | undefined> = process.env,
  privateGate?: PrivateGate,
): void {
  store.setOriginGuard((id) => byoProviderProblem(runtime, id, env));
  // Keys from the environment: hidden from pi for the five BYO providers (its catalog refresh and availability checks read them
  // through this context, not through getAuth).
  type RefreshCredential = (provider: { id: string }, stored: Credential | undefined, signal?: AbortSignal) => Promise<Credential | undefined>;
  const models = (runtime as { models?: { authContext?: { env(name: string): Promise<string | undefined> }; resolveRefreshCredential?: RefreshCredential } }).models;
  const authContext = models?.authContext;
  const resolveRefresh = models?.resolveRefreshCredential;
  if (!models || !authContext || !resolveRefresh) throw new Error("Freepi: pi's model runtime changed shape; refusing to start without the BYO key guard.");
  models.authContext = { ...authContext, env: async (name: string) => (BYO_ENV_VARS.includes(name) ? undefined : authContext.env(name)) };
  // pi's catalog refresh resolves a key on its own path (stored key, then models.json apiKey, then the environment) and sends it to the
  // configured catalog URL. For the five BYO providers it gets the /connect key or nothing: no key = no network refresh.
  models.resolveRefreshCredential = async (provider, stored, signal) => {
    if (!isByoProvider(provider.id)) return resolveRefresh.call(models, provider, stored, signal);
    if (stored?.type !== "api_key" || !stored.key || byoProviderProblem(runtime, provider.id, env)) return undefined;
    return { type: "api_key", key: stored.key };
  };
  const getAuth = runtime.getAuth.bind(runtime) as (a: unknown, b?: unknown) => Promise<{ auth?: { baseUrl?: string } } | undefined>;
  (runtime as { getAuth: unknown }).getAuth = async (target: string | ModelLike, overrides?: unknown) => {
    const id = typeof target === "string" ? target : target.provider;
    const before = byoProviderProblem(runtime, id, env) ?? (typeof target === "string" || !isByoProvider(id) ? undefined : byoModelProblem(id, target, env));
    if (before) throw new Error(before);
    const resolved = (await getAuth(target, overrides)) as { auth?: { baseUrl?: string }; source?: string } | undefined;
    // Belt and braces for the env rule above: a BYO provider uses only the key stored by /connect.
    if (isByoProvider(id) && resolved && resolved.source !== "stored credential") {
      throw new Error(`Refused: Freepi uses only a ${id} key added with /connect, not one from ${resolved.source ?? "elsewhere"}. Nothing was sent.`);
    }
    if (isByoProvider(id) && resolved?.auth?.baseUrl) {
      const after = originProblem(id, [resolved.auth.baseUrl], env);
      if (after) throw new Error(after);
    }
    return resolved;
  };
  const prepare = runtime.prepareRequest.bind(runtime) as (m: ModelLike, o?: { transformHeaders?: (h: Record<string, string>) => unknown }) => Promise<{ model: ModelLike }>;
  const freePiBase = trimSlash(freePi.baseUrl);
  (runtime as { prepareRequest: unknown }).prepareRequest = async (model: ModelLike, options?: { transformHeaders?: (h: Record<string, string>) => unknown }) => {
    const id = model.provider;
    // Private history never leaves for another model (ours or the user's own key) until the user chose to send it.
    const refused = privateGate?.refusal(id);
    if (refused) throw new Error(refused);
    const byo = isByoProvider(id);
    if (byo) {
      const p = byoProviderProblem(runtime, id, env) ?? byoModelProblem(id, model, env);
      if (p) throw new Error(p);
    }
    const ours = freePi.providers.includes(id);
    const toFreePi = ours && trimSlash(model.baseUrl) === freePiBase;
    const transform = options?.transformHeaders;
    // run(false) for every other request, so no outer scope can leak into it.
    const scoped = transform ? { ...options, transformHeaders: (h: Record<string, string>) => freePiRequestScope.run(toFreePi, () => transform(h)) } : options;
    // pi sends its session id to some providers (OpenRouter's x-session-id affinity header). That id is free-pi's own session id.
    const sid = (options as { sessionId?: string } | undefined)?.sessionId;
    const wrapped = byo && sid ? { ...scoped, sessionId: byoSessionId(sid, id) } : scoped;
    const prepared = await prepare(model, wrapped);
    if (byo) {
      const p = byoModelProblem(id, prepared.model, env);
      if (p) throw new Error(p);
      // The key that would be sent must be the one stored by /connect, never one from models.json or the environment.
      const stored = await store.read(id);
      const sent = (prepared as { options?: { apiKey?: string } }).options?.apiKey;
      if (!stored || stored.type !== "api_key" || sent !== stored.key) {
        throw new Error(`Refused: Freepi sends a ${id} request only with the key added with /connect. Nothing was sent.`);
      }
    }
    if (ours && trimSlash(prepared.model.baseUrl) !== freePiBase) {
      throw new Error(`Refused: Freepi's model is configured to send requests to ${prepared.model.baseUrl}, not ${freePiBase}. Nothing was sent.`);
    }
    return prepared;
  };
  // A summary request to free-pi carries older conversation (possibly from turns on the user's own key) in one new message, which the
  // server would otherwise keep as ad context (rememberMessages): it always says x-ad-context: none.
  const streamSimple = (runtime as unknown as { streamSimple: (m: ModelLike, c: unknown, o?: { headers?: Record<string, string> }) => unknown }).streamSimple.bind(runtime);
  (runtime as unknown as { streamSimple: unknown }).streamSimple = (model: ModelLike, context: Parameters<typeof isSummaryRequest>[0], options?: { headers?: Record<string, string> }) =>
    freePi.providers.includes(model.provider) && isSummaryRequest(context)
      ? streamSimple(model, context, { ...options, headers: { ...options?.headers, [AD_CONTEXT_HEADER]: AD_CONTEXT_OPT_OUT } })
      : streamSimple(model, context, options);
}

/** pi's ModelRuntime with the BYO key store (never auth.json) and guardModelRuntime applied. Used by the lead and every subagent. */
export async function createGuardedModelRuntime(o: {
  agentDir: string;
  backend: KeyBackend;
  freePi: { providers: readonly string[]; baseUrl: string };
  secretShield?: SecretShield;
  privateGate?: PrivateGate;
}): Promise<ModelRuntime> {
  // pi does not export its auth.json store; a runtime built without `credentials` creates exactly that store, so take it from one.
  const piRuntime = await ModelRuntime.create({ authPath: join(o.agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const piStore = (piRuntime as unknown as { credentials?: { store?: PiCredentialStore } }).credentials?.store;
  if (!piStore) throw new Error("Freepi: pi's credential store changed shape; refusing to start without it.");
  const store = createByoCredentialStore(o.backend, piStore);
  const runtime = await ModelRuntime.create({ credentials: store as never, modelsPath: join(o.agentDir, "models.json") });
  guardModelRuntime(runtime as never, store, o.freePi, process.env, o.privateGate);
  if (o.secretShield) {
    guardSecretShieldRuntime(runtime as never, o.secretShield, o.freePi.providers);
  }
  return runtime;
}

// ------------------------------------------------------------------ hidden key prompt

/** An Input that draws bullets instead of its text. The real value is still what onSubmit receives. Owned by one prompt instance. */
export class SecretInput extends Input {
  render(width: number): string[] {
    const self = this as unknown as { value: string };
    const real = self.value;
    self.value = "•".repeat(real.length);
    try {
      return super.render(width);
    } finally {
      self.value = real;
    }
  }
}

/** The one thing on screen while the key is typed: a title, a note, and a SecretInput with focus. */
export class SecretPrompt extends Container {
  readonly input = new SecretInput();
  /** The user pasted more than one line. pi's Input drops the newlines, so this is the only place it can be seen. */
  multiline = false;
  private inPaste = false;
  private _focused = false;
  constructor(title: string, message: string, onSubmit: (value: string) => void, onCancel: () => void) {
    super();
    this.addChild(new Text(title, 1, 0));
    this.addChild(new Text(message, 1, 0));
    this.addChild(this.input);
    this.addChild(new Text("(enter to save, escape to cancel)", 1, 0));
    this.input.onSubmit = (v: string) => onSubmit(v);
    this.input.onEscape = onCancel;
  }
  get focused() {
    return this._focused;
  }
  set focused(v: boolean) {
    this._focused = v;
    this.input.focused = v;
  }
  handleInput(data: string): void {
    // A bracketed paste (\x1b[200~ … \x1b[201~, in one chunk or several) with a line break inside, or an unbracketed chunk with a line
    // break before its end, is more than one line.
    if (data.includes("\x1b[200~")) this.inPaste = true;
    const body = data.replace(/\x1b\[20[01]~/g, "");
    if ((this.inPaste && /[\r\n]/.test(body)) || (data.length > 1 && /[\r\n]/.test(body.replace(/[\r\n]+$/, "")))) this.multiline = true;
    if (data.includes("\x1b[201~")) this.inPaste = false;
    this.input.handleInput(data);
  }
}

// ------------------------------------------------------------------ commands

interface ScopedModelLike {
  model: { provider: string; id: string; name?: string };
}
/** The slice of pi's ModelRuntime this needs. */
export interface ByoRuntime {
  listCredentials(): Promise<ReadonlyArray<{ providerId: string; type: string }>>;
  getModels(providerId?: string): ReadonlyArray<{ provider: string; id: string; name?: string; baseUrl?: string; api?: string }>;
  getProvider?(providerId: string): { baseUrl?: string } | undefined;
  getRegisteredProviderIds?(): string[];
  /** The models with a configured key, in pi's cycling order (used to predict what Ctrl+P switches to). */
  getAvailableSnapshot?(): ReadonlyArray<{ provider: string; id: string }>;
  logout(providerId: string): Promise<void>;
  login(providerId: string, type: "api_key", interaction: { prompt(p: { type: string }): Promise<string>; notify(e: unknown): void }): Promise<unknown>;
}
/** The slice of pi's InteractiveMode this needs. */
export interface ByoMode {
  session: {
    modelRuntime: ByoRuntime;
    model?: { provider: string; id?: string };
    /** True while a run is in progress. */
    isStreaming?: boolean;
    sessionManager?: { getSessionId?(): string; getBranch?(): ReadonlyArray<unknown> };
    scopedModels: ReadonlyArray<ScopedModelLike>;
    setScopedModels(models: ScopedModelLike[]): void;
    setModel(model: never, options?: { persist?: boolean }): Promise<void>;
    cycleModel?(...args: never[]): Promise<unknown>;
  };
  ui: { setFocus(c: unknown): void; requestRender(): void };
  editor: unknown;
  editorContainer: { clear(): void; addChild(c: unknown): void };
  showExtensionSelector(title: string, options: string[]): Promise<string | undefined>;
  showExtensionConfirm(title: string, message: string): Promise<boolean>;
  showStatus(message: string): void;
  showWarning(message: string): void;
  showError(message: string): void;
}

/** Ask for a secret with the hidden prompt, which owns focus until it is answered. Resolves undefined when cancelled. */
const secretOpen = new WeakMap<object, Promise<void>>();
const gatedModes = new WeakSet<object>();
const DIALOGS = ["showExtensionSelector", "showExtensionConfirm", "showExtensionInput", "showExtensionEditor", "showExtensionCustom"];
/** While the key prompt is open, every other dialog (a Hive request, an extension question) waits for it to close. */
function holdDialogsWhileSecretOpen(mode: ByoMode): void {
  if (gatedModes.has(mode)) return;
  gatedModes.add(mode);
  const m = mode as unknown as Record<string, unknown>;
  for (const name of DIALOGS) {
    const original = m[name];
    if (typeof original !== "function") continue;
    m[name] = async (...args: unknown[]) => {
      for (let open = secretOpen.get(mode); open; open = secretOpen.get(mode)) await open;
      return (original as (...a: unknown[]) => unknown).apply(mode, args);
    };
  }
}

/** The typed value, and whether it came from a paste of more than one line. Undefined: cancelled. */
export function askSecret(mode: ByoMode, title: string, message: string): Promise<{ value: string; multiline: boolean } | undefined> {
  holdDialogsWhileSecretOpen(mode);
  let closed!: () => void;
  const open = new Promise<void>((r) => (closed = r));
  secretOpen.set(mode, open);
  return new Promise((resolve) => {
    const restore = () => {
      secretOpen.delete(mode);
      closed();
      mode.editorContainer.clear();
      mode.editorContainer.addChild(mode.editor);
      mode.ui.setFocus(mode.editor);
      mode.ui.requestRender();
    };
    const prompt = new SecretPrompt(
      title,
      message,
      (v) => {
        restore();
        resolve({ value: v, multiline: prompt.multiline });
      },
      () => {
        restore();
        resolve(undefined);
      },
    );
    mode.editorContainer.clear();
    mode.editorContainer.addChild(prompt);
    mode.ui.setFocus(prompt);
    mode.ui.requestRender();
  });
}

export function byoConsentText(where: string): string {
  // Four short lines, so the notice and its Yes/No fit an 80x24 terminal.
  return [
    `Your key stays on this computer (${where}) and is sent only to the provider you pick.`,
    "The provider bills you; your Freepi allowance is not used.",
    "No ads on a turn that runs only on your key. A turn that also uses a Freepi tool or subagent shows ads.",
    "/disconnect removes the key here; revoke it on the provider's site.",
  ].join("\n");
}

const consentPath = (agentDir: string) => join(agentDir, "byo-consent.json");
export async function hasByoConsent(agentDir: string): Promise<boolean> {
  try {
    return JSON.parse(await readFile(consentPath(agentDir), "utf8")).accepted === true;
  } catch {
    return false;
  }
}
async function saveByoConsent(agentDir: string): Promise<void> {
  await mkdir(agentDir, { recursive: true });
  await writeFile(consentPath(agentDir), JSON.stringify({ accepted: true, at: new Date().toISOString() }), { mode: 0o600 });
}

/** Providers with a key stored by /connect. An env var is not a connection: the picker lock keeps hiding those. */
export async function connectedByoProviders(runtime: Pick<ByoRuntime, "listCredentials">): Promise<string[]> {
  const stored = await runtime.listCredentials();
  return BYO_CONNECT_PROVIDERS.filter((p) => stored.some((c) => c.providerId === p.id && c.type === "api_key")).map((p) => p.id);
}

/**
 * The models each connected provider adds to the default picker list and the Ctrl+P cycle (owner decision 2026-11-18: about five
 * popular, capable models each; the rest stay in the picker's "all" tab and in search). Picked from pi's catalog on 2026-11-18; edit
 * freely. test/byo.test.ts checks that every id still exists in pi's catalog.
 */
export const BYO_SHORT_LIST: Record<string, readonly string[]> = {
  openai: ["gpt-6.1-sol", "gpt-6-luna", "gpt-5.5", "gpt-5.3-codex", "gpt-5.4-mini"],
  anthropic: ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-1", "claude-opus-4-8"],
  "opencode-go": ["kimi-k3", "glm-5.3", "deepseek-v4-pro", "qwen3.8-max", "minimax-m3"],
  opencode: ["claude-sonnet-5-5", "gpt-6.1-sol", "gemini-3.1-pro", "kimi-k3", "glm-5.3"],
  openrouter: ["anthropic/claude-sonnet-5.5", "openai/gpt-5.6-sol", "google/gemini-3.1-pro-preview", "moonshotai/kimi-k2.7-code", "z-ai/glm-5.3"],
};

const pickedPath = (agentDir: string) => join(agentDir, "byo-picked.json");
/** BYO models the user has picked before ({provider: [ids]}); they stay in the short list. */
export function readPickedModels(agentDir: string | undefined): Record<string, string[]> {
  if (!agentDir) return {};
  try {
    const v = JSON.parse(readFileSync(pickedPath(agentDir), "utf8")) as unknown;
    return v && typeof v === "object" ? (v as Record<string, string[]>) : {};
  } catch {
    return {};
  }
}
export function rememberPickedModel(agentDir: string, provider: string, id: string): void {
  if (!isByoProvider(provider)) return;
  const picked = readPickedModels(agentDir);
  const list = Array.isArray(picked[provider]) ? picked[provider]! : [];
  if (list.includes(id)) return;
  try {
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(pickedPath(agentDir), JSON.stringify({ ...picked, [provider]: [...list, id] }), { mode: 0o600 });
  } catch {
    // best effort: the model is still selected, it is just not remembered for the short list
  }
}

/**
 * The picker entries for the connected providers: the short list plus any model picked before. pi's model selector re-reads models
 * from its own registry, so a renamed copy would be discarded: the row shows the provider tag ("[openrouter]") and the status line
 * says whose key it is on selection. A provider whose short-list ids are all gone from the catalog shows its first five models.
 */
export async function byoScopedModels(runtime: ByoRuntime, agentDir?: string): Promise<ScopedModelLike[]> {
  const out: ScopedModelLike[] = [];
  const picked = readPickedModels(agentDir);
  for (const id of await connectedByoProviders(runtime)) {
    const all = runtime.getModels(id);
    const want = [...(BYO_SHORT_LIST[id] ?? []), ...(Array.isArray(picked[id]) ? picked[id]! : [])];
    const chosen = [...new Set(want)].map((w) => all.find((m) => m.id === w)).filter((m): m is (typeof all)[number] => m !== undefined);
    for (const m of chosen.length > 0 ? chosen : all.slice(0, 5)) out.push({ model: m });
  }
  return out;
}

/** Shown when the user picks a model on their own key. */
export function byoModelNotice(model: { provider?: string; id?: string }): string | undefined {
  if (!isByoModel(model)) return undefined;
  return `Model: ${model.id} on your ${byoProviderLabel(model.provider)} key. No ads, unless a turn uses a Freepi tool or subagent.`;
}

/** Replace the BYO part of the running session's picker scope. An empty scope means "show everything" in pi, so it is left alone. */
async function refreshScope(mode: ByoMode, agentDir?: string): Promise<void> {
  const base = mode.session.scopedModels.filter((s) => !isByoModel(s.model));
  if (base.length === 0) return;
  mode.session.setScopedModels([...base, ...(await byoScopedModels(mode.session.modelRuntime, agentDir))]);
}

/**
 * The model pi's cycleModel would switch to, computed the way pi-coding-agent's agent-session.js does it (_cycleScopedModel /
 * _cycleAvailableModel), so the notice can be asked BEFORE anything changes.
 */
export function nextCycleModel(session: ByoMode["session"], direction: string = "forward"): { provider: string; id: string } | undefined {
  const key = (m: { provider: string; id?: string }) => `${m.provider}\0${m.id}`;
  const available = session.modelRuntime.getAvailableSnapshot?.() ?? [];
  const ids = new Set(available.map(key));
  const list = session.scopedModels.length > 0 ? session.scopedModels.map((s) => s.model).filter((m) => ids.has(key(m))) : available;
  if (list.length <= 1) return undefined;
  const at = session.model ? list.findIndex((m) => key(m) === key(session.model!)) : -1;
  const i = at === -1 ? 0 : at;
  return list[direction === "backward" ? (i - 1 + list.length) % list.length : (i + 1) % list.length];
}

export const SWITCH_NOTICE_TITLE = "Switching to a Freepi model";
export const SWITCH_NOTICE =
  "The conversation so far, including the turns on your own key, will be sent to Freepi. Continue?";
/** Shown as a status line, not an error, when the user answers No. */
export const SWITCH_DECLINED = "Model not changed. The conversation stays on your own key.";

export interface ByoController {
  attach(mode: ByoMode): void;
  /** Re-apply the model-switch notice to the current session (pi builds a new session on /resume and /new). */
  wrap(): void;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  /**
   * Before a message is sent on a free-pi model in a session that holds turns on the user's own key (for example after /resume when
   * that key or model is gone and pi fell back to a free-pi model), ask the same question as a switch. False = do not send.
   */
  confirmSend(model: { provider?: string } | undefined, branch: ReadonlyArray<unknown>): Promise<boolean>;
  /** True when sending now would need that question answered (no dialog is shown). For prompts nobody at this screen typed. */
  needsConfirm(model: { provider?: string } | undefined, branch: ReadonlyArray<unknown>): boolean;
}

export function createByoController(opts: { agentDir: string; where?: string; checkKey?: (id: string, key: string) => Promise<KeyCheck> }): ByoController {
  const checkKey = opts.checkKey ?? ((id: string, key: string) => checkByoKey(id, key));
  let mode: ByoMode | undefined;
  // Once per conversation (session id): the first time its turns on the user's own key would go to free-pi, ask first.
  const warned = new Set<string>();
  const sessionKey = () => mode?.session.sessionManager?.getSessionId?.() ?? "";
  const ask = async (): Promise<boolean> => {
    if (!mode || warned.has(sessionKey())) return true;
    if (!(await mode.showExtensionConfirm(SWITCH_NOTICE_TITLE, SWITCH_NOTICE))) return false;
    warned.add(sessionKey());
    return true;
  };
  const confirmSwitch = async (from: { provider?: string } | undefined, to: { provider?: string } | undefined): Promise<boolean> => {
    if (!isByoModel(from) || isByoModel(to)) return true;
    // Back to a private model with nothing said on the user's own key ("Stay on Ultra Private"): nothing to ask about.
    const branch = isPrivateProvider(to?.provider) ? mode?.session.sessionManager?.getBranch?.() : undefined;
    // A message typed for the user's key can still be waiting in the queue.
    const queued = branch?.some((e) => (e as { customType?: string }).customType === BYO_INPUT_ENTRY && isByoProvider((e as { data?: { provider?: string } }).data?.provider));
    return branch && !queued && ownKeyMessageIndexes(branch as never).size === 0 ? true : ask();
  };
  // One model switch at a time: two quick Ctrl+P presses (or /model during one) are checked and applied in order.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  };
  const same = (a: { provider?: string; id?: string } | undefined, b: { provider?: string; id?: string } | undefined) => !!a && !!b && a.provider === b.provider && a.id === b.id;
  const wrapped = new WeakSet<object>();
  const wrappedModes = new WeakSet<object>();
  const wrap = () => {
    // pi shows a thrown setModel/cycleModel error with showError; a No is an answer, not an error, so it becomes a status line.
    if (mode && !wrappedModes.has(mode)) {
      wrappedModes.add(mode);
      const m = mode;
      const showError = m.showError.bind(m);
      m.showError = (message: string) => (message === SWITCH_DECLINED ? m.showStatus(message) : showError(message));
      // pi confirms a pick with "Model: <id>" (/model) or "Switched to <name>" (Ctrl+P), which would replace a notice sent before it.
      // On a model on the user's key, say whose key it is instead.
      const showStatus = m.showStatus.bind(m);
      m.showStatus = (message: string) => {
        const model = m.session.model as { provider?: string; id?: string } | undefined;
        const notice = typeof message === "string" && /^(?:Model: |Default model: |Switched to )/.test(message) ? byoModelNotice(model ?? {}) : undefined;
        showStatus(notice ?? message);
      };
    }
    const session = mode?.session;
    if (!session || wrapped.has(session)) return;
    wrapped.add(session);
    const setModel = session.setModel.bind(session);
    session.setModel = (model, options) =>
      serial(async () => {
        if (!(await confirmSwitch(session.model, model as { provider?: string }))) throw new Error(SWITCH_DECLINED);
        const result = await setModel(model, options);
        // A BYO model picked from the "all" tab or a search joins the user's short list (picker and Ctrl+P) from now on.
        const picked = model as { provider?: string; id?: string };
        if (isByoModel(picked) && picked.id && mode) {
          const known = session.scopedModels.some((s) => s.model.provider === picked.provider && s.model.id === picked.id);
          rememberPickedModel(opts.agentDir, picked.provider!, picked.id);
          if (!known) await refreshScope(mode, opts.agentDir);
        }
        return result;
      });
    // Ctrl+P does not go through setModel. Ask first, about the model it would switch to, and switch only to exactly that model.
    const cycle = session.cycleModel?.bind(session);
    if (cycle) {
      session.cycleModel = (...args: never[]) =>
        serial(async () => {
          const direction = args[0] as string | undefined;
          const next = nextCycleModel(session, direction);
          if (next && !(await confirmSwitch(session.model, next))) throw new Error(SWITCH_DECLINED);
          if (next && !same(nextCycleModel(session, direction), next)) throw new Error("The model list changed. Model not changed; press Ctrl+P again.");
          const before = session.model;
          const result = await cycle(...args);
          if (next && !same(session.model, next)) {
            if (before) await setModel(before as never);
            throw new Error("Model not changed: the switch did not land on the model you confirmed.");
          }
          return result;
        });
    }
  };
  const where = opts.where ?? defaultKeyBackend(opts.agentDir).where;
  return {
    needsConfirm(model, branch) {
      return !isByoModel(model) && !warned.has(sessionKey()) && ownKeyMessageIndexes(branch as never).size > 0;
    },
    async confirmSend(model, branch) {
      if (!mode || isByoModel(model) || ownKeyMessageIndexes(branch as never).size === 0) return true;
      return serial(ask);
    },
    attach: (m) => {
      mode = m;
      wrap();
    },
    wrap,
    async connect() {
      const m = mode;
      if (!m) return;
      // The key prompt takes the editor's place; a running turn could put its own question there (ask_user) and take the focus.
      if (m.session.isStreaming) return m.showStatus("Finish or stop the current message first (Esc), then run /connect.");
      if (!(await hasByoConsent(opts.agentDir))) {
        if (!(await m.showExtensionConfirm("Use your own API key", byoConsentText(where)))) {
          m.showStatus("Nothing was connected.");
          return;
        }
        await saveByoConsent(opts.agentDir);
      }
      m.showStatus("API keys only. ChatGPT Plus, Claude Pro/Max and other app subscriptions can't be connected yet.");
      const picked = await m.showExtensionSelector("Which provider's API key?", BYO_CONNECT_PROVIDERS.map((p) => p.label));
      const provider = BYO_CONNECT_PROVIDERS.find((p) => p.label === picked);
      if (!provider) return m.showStatus("Nothing was changed.");
      const runtime = m.session.modelRuntime;
      const redirected = byoProviderProblem(runtime, provider.id);
      if (redirected) return m.showError(redirected);
      const ask = `Paste your ${provider.label} API key.${provider.keyUrl ? ` Make one at ${provider.keyUrl}.` : ""}`;
      // Ask until the key is accepted or the user presses Esc; a problem is shown above the same prompt. The candidate is checked with
      // the provider BEFORE it is stored, so a rejected replacement never touches a key that already works.
      let problem: string | undefined;
      let check: KeyCheck = "ok";
      for (;;) {
        const answer = await askSecret(m, `Connect ${provider.label}`, problem ? `${problem}\n${ask}` : ask);
        if (answer === undefined) return m.showStatus("Nothing was changed.");
        if (answer.multiline) {
          problem = "That paste has more than one line. Paste only the key.";
          continue;
        }
        const key = normalizeKeyInput(answer.value, provider.id);
        problem = validateByoKey(provider.id, key);
        if (problem) continue;
        check = await checkKey(provider.id, key);
        if (check === "rejected") {
          problem = `${provider.label} did not accept that key. Check it and paste it again.`;
          continue;
        }
        try {
          await runtime.login(provider.id, "api_key", { prompt: async () => key, notify: () => {} });
        } catch (err) {
          const text = (err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err)).split(key).join("[key]");
          return m.showError(`Could not connect ${provider.label}: ${text}`);
        }
        if (!(await connectedByoProviders(runtime)).includes(provider.id)) return m.showError(`Could not connect ${provider.label}.`);
        break;
      }
      await refreshScope(m, opts.agentDir);
      const note =
        check === "limited" ? "Saved; this key can't list models, so it wasn't checked. Your first message will check it."
        : check === "unreachable" ? `Saved, but ${provider.label} could not be reached to check it.`
        : check === "unchecked" ? `Freepi cannot check ${provider.label} keys; your first message will.`
        : "Pick a model to use with your key.";
      m.showStatus(`Connected ${provider.label}. ${note}`);
      // Straight to the next step: a list of exactly this provider's models (pi's /model search would also match look-alike provider
      // names, for example OpenCode Go's models for "opencode"). Every model is still in /model.
      const choices = (await byoScopedModels(runtime, opts.agentDir)).map((x) => x.model).filter((x) => x.provider === provider.id);
      if (choices.length === 0) return;
      const later = "Later (every model is in /model)";
      const pickedModel = await m.showExtensionSelector(`Pick a model for your ${provider.label} API key`, [...choices.map((x) => x.id), later]);
      const model = choices.find((x) => x.id === pickedModel);
      if (!model) return;
      try {
        await m.session.setModel(model as never);
        m.showStatus(byoModelNotice(model) ?? `Model: ${model.id}`);
      } catch (err) {
        m.showError(err instanceof Error ? err.message : String(err));
      }
    },
    async disconnect() {
      const m = mode;
      if (!m) return;
      const ids = await connectedByoProviders(m.session.modelRuntime);
      if (ids.length === 0) {
        m.showStatus("No API key is connected. Run /connect to add one.");
        return;
      }
      const options = BYO_CONNECT_PROVIDERS.filter((p) => ids.includes(p.id));
      const picked = options.length === 1 ? options[0]!.label : await m.showExtensionSelector("Remove which API key?", options.map((p) => p.label));
      const provider = options.find((p) => p.label === picked);
      if (!provider) return;
      if (m.session.isStreaming) return m.showStatus("Finish or stop the current message first (Esc), then run /disconnect.");
      // Move off the provider first, so no request is ever made with a key that is being removed. With no picker scope ("All
      // models"), fall back to the first free-pi model with a configured key.
      if (m.session.model?.provider === provider.id) {
        const fallback =
          m.session.scopedModels.map((s) => s.model).find((x) => !isByoModel(x)) ??
          (m.session.modelRuntime.getAvailableSnapshot?.() ?? []).find((x) => x.provider === PROVIDER_NAME);
        if (!fallback) return m.showError(`Switch to another model with /model first, then run /disconnect.`);
        try {
          await m.session.setModel(fallback as never);
        } catch (err) {
          const why = err instanceof Error ? err.message : String(err);
          return why === SWITCH_DECLINED ? m.showStatus(`Nothing was removed. ${SWITCH_DECLINED}`) : m.showError(`Nothing was removed: ${why}`);
        }
      }
      try {
        await m.session.modelRuntime.logout(provider.id);
      } catch (err) {
        return m.showError(`Could not remove your ${provider.label} API key: ${err instanceof Error ? (err.cause instanceof Error ? err.cause.message : err.message) : String(err)}`);
      }
      if ((await connectedByoProviders(m.session.modelRuntime)).includes(provider.id)) return m.showError(`Could not remove your ${provider.label} API key.`);
      await refreshScope(m, opts.agentDir);
      const now = m.session.model as { name?: string; id?: string } | undefined;
      const on = (now?.name ?? now?.id)?.split(" · ")[0]; // "Particle · Free Unlimited: …" -> "Particle"
      m.showStatus(`Removed your ${provider.label} API key from this computer.${on ? ` Now on ${on}.` : ""} To revoke the key, use ${provider.label}'s website.`);
    },
  };
}

/** Count-only ping: provider id, nothing else. Never throws. */
export async function postByoTurn(opts: {
  baseUrl: string;
  getToken: () => string | Promise<string>;
  provider: string;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  try {
    await (opts.fetchImpl ?? fetch)(`${opts.baseUrl}/telemetry/byo-turn`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await opts.getToken()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ provider: opts.provider }),
      signal: AbortSignal.timeout(3_000),
    });
  } catch {
    // best-effort
  }
}

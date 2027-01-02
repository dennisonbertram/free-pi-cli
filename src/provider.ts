// Built via `pi.registerProvider(name, config)` per
// https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/custom-provider.md
// Types imported (type-only, erased at runtime — see note below) from the
// published package's real ProviderConfig/ProviderModelConfig
// (@earendil-works/pi-coding-agent@1.2.0, dist/core/extensions/types.d.ts).
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { AD_CONTEXT_HEADER, AD_CONTEXT_OPT_OUT } from "@freepi/shared";
import { CLI_VERSION } from "./version";

export const PROVIDER_NAME = "free-pi";
/** Second provider for the Defense models; pi badges each picker row with its provider name.
 * Picker order comes from pickerScopeFor (pi-launch.ts), not from this name. */
export const DEFENSE_PROVIDER_NAME = "free-pi-defense";
/** Third provider for confidential TIMP-E2EE-v2 models routed through the local blind-proxy shim. */
export const PRIVATE_PROVIDER_NAME = "free-pi-private";
/** Fourth provider for direct trustless TIMP (local verifying `timp up` proxy + Base USDC wallet, zero Freepi server). */
export const TIMP_PROVIDER_NAME = "timp";
/** End-to-end encrypted providers: their chats are never sent to another model unless the user chooses it (private-mode-guard.ts). */
export const isPrivateProvider = (provider: string | undefined): boolean =>
  provider === PRIVATE_PROVIDER_NAME || provider === TIMP_PROVIDER_NAME;
/**
 * Context window reported to pi, which compacts above window - reserve (default 16,384). The server refuses prompts over 1,000,000
 * estimated tokens (JSON chars / 4, spend rule prompt-size-cap) and compacting only after a refusal costs a failed request, so each window
 * keeps a ~15% margin under the server cap (850k for 1M models, 185k/195k for the 217k/231k caps). A model not listed here gets 262,144, the smallest
 * upstream window seeded in the catalog (union-alpha, Ling, Darkbloom), because its real window is unknown.
 */
export const CONTEXT_WINDOW = 850_000;
const UNKNOWN_MODEL_WINDOW = 262_144;
/**
 * Known windows. 850k (85% of the server 1M cap / 1M upstream window): models whose upstream window is 1M or more (OpenRouter, 2026-11-23) and the Fusion pickers (DeepSeek Pro plans,
 * Flash builds; both routed models must share one window or compact100's single reserve is wrong). Smaller: upstream windows (catalog
 * migrations 0201, 0035) and the server's per-model prompt caps (MODEL_PROMPT_TOKENS_MAX in spend-rules.ts).
 */
const CONTEXT_WINDOWS: Record<string, number> = {
  "particle": 850_000, "deepseek-v4-flash": 850_000, "deepseek-v4-pro": 850_000, "glm-5.3-flash": 850_000, "hy4-flash": 850_000,
  "ling-3.1-flash": 850_000, "fusion": 850_000, "🧨 fusion": 850_000,
  "gemini-4-hydrogen": 850_000, "gemini-4-argon": 850_000, "gemini-4-argon-flex": 850_000,
  "claude-opus-5.6": 850_000, "claude-sonnet-5.6": 850_000,
  // Solar Mini 4 has a 524,288-token context window (0201); 85% margin here.
  "solar-mini-4": 445_000,
  "ling-3.0-tiny": 262_144, "ling-3.0-flash": 262_144, "qwen3.5-35b-darkbloom": 262_144, "gpt-oss-20b": 131_072,
  "qwen3.7-flash": 185_000, "gpt-6.2-astra": 195_000, "gpt-6.3-astra": 195_000,
  // Savant 1.4: 4M-token window; the server caps it at 4,000,000 estimated tokens (prompt-size-cap-savant-1-4), 85% of that here.
  "savant-1.4": 3_400_000,
  // Real windows unverified; pinned low until confirmed.
  "deepseek-v4.1-flash-1017-ultrafast": 200_000, "deepseek-v4.1-flash-600tps": 200_000, "abliterated-large-v2": 200_000,
  "qwen4-35b-a3b-fp8-uncensored": 131_072,
};
export const contextWindowFor = (modelId: string): number => {
  const id = modelId.slice(modelId.lastIndexOf("/") + 1); // MODEL_ID is "deepseek/deepseek-v4-flash"
  const lower = id.toLowerCase();
  return CONTEXT_WINDOWS[id] ?? CONTEXT_WINDOWS[lower] ?? (lower.startsWith("deepseek-v4.1-flash") || lower.startsWith("deepseek-v4-flash") ? CONTEXT_WINDOW : UNKNOWN_MODEL_WINDOW);
};
export const MODEL_ID = "deepseek/deepseek-v4-flash";
/** Savant 1.4, the long-context model (4M-token window). */
export const LONG_CONTEXT_MODEL_ID = "savant-1.4";
/**
 * pi's HTTP idle timeout (header or body), in place of its 300 s default. Savant 1.4 sends nothing until its first token, which on a
 * multi-million-token prompt can take many minutes; the server waits up to SUBQ_TTFT_MAX_MS (default 840 s) for it.
 */
export const HTTP_IDLE_TIMEOUT_MS = 900_000;

// Built-in tool names we enable (pi-coding-agent 1.2.0, docs/settings.md lists
// read, bash, powershell, edit, write, grep, find, ls; codemode and tool_search
// are opt-in via defaultTools). Since 2026-10-13 pi-launch.ts loads pi's
// mcp/codemode/tool_search extensions for user-added MCP servers; those are
// not part of SAFE_TOOLS (see ALLOWED_TOOL_NAMES in pi-launch.ts and
// no-subagents.test.ts).
export const SAFE_TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;

/**
 * Pure builder for the free-pi provider config passed to `pi.registerProvider`.
 * Kept separate from pi-launch.ts so it's testable without touching the SDK.
 * The `ProviderConfig` import above is type-only, so this module (and its
 * test) never needs the pi package resolved at runtime — only for typecheck.
 */
/**
 * pi's openai-completions api is built on the openai SDK, which appends
 * `/chat/completions` to its baseURL — so the provider baseUrl must end in
 * `/v1` to reach the proxy's `/v1/chat/completions` route. Verified live
 * 2026-08-14: without this, every completion 404s.
 */
export function completionsBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  return trimmed.endsWith("/v1") ? trimmed : `${trimmed}/v1`;
}

/**
 * Client half: `sessionId` is the pi logical session id
 * selected once at launch by pi-launch.ts. Threaded through as a static header
 * (ProviderConfig.headers, confirmed on the installed SDK's ProviderConfig
 * type) rather than a JWT claim: the JWT is a 90-day credential shared
 * across every process a user launches, so it cannot itself identify one
 * running process. This also finally puts the already-plumbed-but-dormant
 * x-session-id field (completions.ts already reads it for trace grouping)
 * to work for R19 enforcement too.
 */
/** A selectable model from the server catalog (/client-version `models`). `id`
 * is what the CLI sends as the request model; `name` is the picker label. */
export interface CatalogModel {
  id: string;
  name: string;
  /** Server picker group; only 'defense' is special today. */
  section?: string;
  /** Credit tiers (server flag): 'premium' models need premium credits. Absent = flag off or an older server. */
  tier?: "regular" | "premium";
  /** Picker fields (additive, absent on an older server): shown name, access label, multiplier text. */
  display_name?: string;
  access?: "free_unlimited" | "free" | "premium_only";
  usage_x?: string | null;
  /** A promo makes the model free until this time (ISO); then it goes back to `promo_then`. */
  promo_until?: string;
  promo_then?: "free_unlimited" | "free" | "premium_only";
  /** For the picker's explanation: who made it, its public intelligence index, its context window in tokens. */
  maker?: string;
  intelligence?: number;
  context_window?: number;
  /** The most tokens one reply can have (thinking included). Absent when the server does not know it. */
  max_output_tokens?: number;
  unavailable?: boolean;
  /** Cached route health from /client-version. false = no healthy route right now. Absent = unknown. */
  healthy?: boolean;
  /** True when the server marks this model as accepting direct image inputs (otherwise text-only + look_at_image). */
  vision?: boolean;
  /** Optional model checkpoint / snapshot label (e.g. "1214"). Absent when unknown or omitted. */
  checkpoint?: string;
  /** Premium rows: billed whole credits per million input / output tokens (big-turn warning). */
  input_credits_per_mtok?: number;
  output_credits_per_mtok?: number;
  /** Confidential TIMP-E2EE-v2 enclave metadata (present on section === "private" rows). */
  timp_enclave_url?: string;
  timp_expected_mrtd?: string[];
  timp_expected_rtmr3?: string[];
  /** Set by the CLI (env or built-in mainnet defaults); the server catalog does not send these. */
  timp_expected_rtmr0?: string[];
  timp_expected_rtmr1?: string[];
  timp_expected_rtmr2?: string[];
  timp_require_all_registers?: boolean;
  timp_stream_supported?: boolean;
}

/**
 * The output limit of a model whose own limit is unknown, the same as the server's.
 *
 * buildProviderConfig registers it with pi as every Freepi model's maxTokens, also when the model can write more; the request
 * hook in output-limit.ts sends the model's real limit. They differ on purpose: pi takes a reply cut off below the registered
 * maxTokens for a full context, so it compacts the chat and asks again. The server lowers the limit when credits run low or a
 * fallback route can write less, and with the real limit registered each such reply would cost a compaction and a retry.
 */
export const MAX_OUTPUT_TOKENS = 32_768;

/** The model's own output limit from the catalog (/client-version), or MAX_OUTPUT_TOKENS when it is missing or not a positive integer. */
export function outputLimitFor(models: readonly CatalogModel[], modelId: string | undefined): number {
  const own = models.find((m) => m.id === modelId)?.max_output_tokens;
  return Number.isSafeInteger(own) && own! > 0 ? own! : MAX_OUTPUT_TOKENS;
}

export function splitCatalogModels(models: CatalogModel[]): {
  main: CatalogModel[];
  defense: CatalogModel[];
  private: CatalogModel[];
} {
  return {
    main: models.filter((m) => m.section !== "defense" && m.section !== "private"),
    defense: models.filter((m) => m.section === "defense"),
    private: models.filter((m) => m.section === "private"),
  };
}

/** x-ad-context: none on completions when ad context is off (FREEPI_NO_GRAVITY_PIXEL=1 or no current consent), so the server keeps no copy. */
export function adOptOutHeaders(adContext: unknown): Record<string, string> {
  return adContext ? {} : { [AD_CONTEXT_HEADER]: AD_CONTEXT_OPT_OUT };
}

/** Headers for web_search: ask for a sponsored line only when ad context is on (same gate as completions); otherwise opt out. */
export function webSearchAdHeaders(adContext: unknown): Record<string, string> {
  // x-sponsored-link: this client accepts the server's click-counting link (api.freepi.ai/r/s/...) as well as Gravity's own.
  return adContext ? { "x-sponsored-ok": "1", "x-sponsored-link": "1" } : adOptOutHeaders(adContext);
}

/**
 * Provider config for direct trustless TIMP (`timp` provider). Never attaches Freepi JWT,
 * x-session-id, or x-client-version headers — routes exclusively to the local verifying TIMP bridge.
 */
export function buildDirectTimpProviderConfig(
  baseUrl: string,
  localToken: string,
  models: CatalogModel[],
): ProviderConfig {
  return {
    name: TIMP_PROVIDER_NAME,
    baseUrl: completionsBaseUrl(baseUrl),
    apiKey: localToken,
    api: "openai-completions",
    models: models.map((m) => ({
      id: m.id,
      name: m.name,
      reasoning: true,
      input: ["text"] as ("text" | "image")[],
      cost: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0 },
      contextWindow: contextWindowFor(m.id),
      maxTokens: Math.min(MAX_OUTPUT_TOKENS, 16_384),
      compat: {
        supportsStore: false,
        supportsDeveloperRole: false,
        supportsUsageInStreaming: true,
        supportsStrictMode: false,
        maxTokensField: "max_tokens" as const,
      },
    })),
  };
}

export function buildProviderConfig(
  baseUrl: string,
  jwt: string,
  sessionId: string,
  // The catalog of selectable models (id = request model the server
  // resolves against model_catalog; name = picker label). The server forces the
  // real upstream per request, so these are display/routing ids, not upstream
  // model names.
  models: CatalogModel[],
  name: string = PROVIDER_NAME,
  /** Subagent sessions add x-freepi-subagent: 1 here. */
  extraHeaders: Record<string, string> = {},
): ProviderConfig {
  return {
    name,
    baseUrl: completionsBaseUrl(baseUrl),
    apiKey: jwt,
    api: "openai-completions",
    // The x-client-version header rides alongside x-session-id on every completion
    // so the server's forced-update gate
    // can enforce minCliVersion.
    headers: { "x-session-id": sessionId, "x-client-version": CLI_VERSION, ...extraHeaders },
    models: models.map((m) => ({
      id: m.id,
      name: m.name,
      // true so pi's thinking-level control works (shift+tab); the level starts at medium (buildSettingsManager).
      reasoning: true,
      // pi switches the system prompt to the `developer` role for reasoning models; keep `system`,
      // which the server's prompt-cache breakpoint and the upstream models expect.
      compat: { supportsDeveloperRole: false },
      input: m.vision ? (["text", "image"] as const) : (["text"] as const),
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: contextWindowFor(m.id),
      maxTokens: MAX_OUTPUT_TOKENS, // what pi plans with; output-limit.ts sends the model's own limit
    })),
  };
}

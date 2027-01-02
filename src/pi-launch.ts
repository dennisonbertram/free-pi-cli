import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  InteractiveMode,
  SessionManager,
  SettingsManager,
  type CreateAgentSessionRuntimeFactory,
  type ExtensionAPI,
  type InlineExtension,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Spacer, visibleWidth } from "@earendil-works/pi-tui";
import { BYO_PROVIDER_IDS, createAdsExtension, createSubagentHeartbeatExtension, createTurnHeaderExtension, isByoProvider, isFreePiRequest } from "@freepi/pi-ads";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { adOptOutHeaders, buildDirectTimpProviderConfig, buildProviderConfig, webSearchAdHeaders, completionsBaseUrl, DEFENSE_PROVIDER_NAME, HTTP_IDLE_TIMEOUT_MS, MODEL_ID, PRIVATE_PROVIDER_NAME, PROVIDER_NAME, SAFE_TOOLS, splitCatalogModels, TIMP_PROVIDER_NAME, type CatalogModel } from "./provider";
import { CONTINUE_UNREADABLE_NOTE } from "./resume-on-launch";
import { startTimpE2eeProxy, type TimpE2eeProxyHandle, type TimpModelTarget } from "./timp-e2ee";
import { TIMP_MAINNET_DEFAULTS } from "./timp-mainnet-defaults";
import { approvedTimpModels, defaultTimpModel, formatUsdcMicro } from "./timp";
import { startDirectTimpBridge, type DirectTimpBridgeHandle } from "./timp-proxy";
import { createSubagentToolsOffExtension, createToolsOffExtension, createToolsOffPromptExtension } from "./tools-off";
import { allEntries, createPrivateGate, createPrivateModeGuardExtension, hasUnreleasedPrivateHistory, isPrivateChat, type PrivateGate } from "./private-mode-guard";
import { createUsageToolExtension, USAGE_TOOL_NAME } from "./usage-tool";
import { createStackToolExtension, STACK_TOOL_NAME } from "./stack-tool";
import { createImageToolExtension, IMAGE_TOOL_NAME } from "./image-tool";
import { CREATE_WEBSITE_TOOL_NAME, createSitesToolExtension, MANAGE_WEBSITES_TOOL_NAME } from "./sites-tool";
import { createShareExtension, installShareHandler } from "./share";
import { ARTIFACT_TOOL_NAME, createArtifactToolExtension } from "./artifact-tool";
import { CHOICE_RULES, ASK_USER_TOOL_NAME, choiceEnabled, createChoiceToolExtension, type ChoiceArm } from "./choice-tool";
import { getConfigPath } from "./paths";
import { createVisionToolExtension, VISION_TOOL_NAME } from "./vision-tool";
import { createScreenshotToolExtension, SCREENSHOT_TOOL_NAME } from "./screenshot-tool";
import { createPreview3dToolExtension, PREVIEW_3D_TOOL_NAME } from "./render-3d";
import { CHECK_3D_TOOL_NAME, createModel3dExtension } from "./model3d-tool";
import { createMobileDeviceToolExtension, MOBILE_DEVICE_TOOL_NAME } from "./mobile-tool";
import { defaultPasteCacheDir } from "./image-paste";
import { createSvgToolExtension, SVG_TOOL_NAME } from "./svg-tool";
import { createTweetToolExtension, TWEET_TOOL_NAME } from "./tweet-tool";
import { createVideoToolExtension, fetchVideoCatalog, RESUME_VIDEO_TOOL_NAME, VIDEO_TOOL_NAME } from "./video-tool";
import { createWebToolsExtension, DOCS_LOOKUP_TOOL_NAME, WEB_SEARCH_TOOL_NAME } from "./web-tools";
import { createBuyToolExtension, BUY_TOOL_NAME } from "./buy-tool";
import { AGENT_DRIVE_TOOL_NAMES, createAgentDriveToolExtension } from "./agent-drive-tool";
import { createDocsSectionExtension, createDocsToolExtension, DOCS_TOOL_NAME } from "./docs-tool";
import { createTodoToolExtension, TODO_TOOL_NAME } from "./todo-tool";
import { BG_TOOL_NAMES } from "./bg-shell";
import { createToolAliasesExtension } from "./tool-aliases";
import { createActiveLimitTracker, createErrorNoticeExtension, createNoRetryLimitExtension, NO_SERVING_RECOVERY } from "./error-notice";
import { seedModelHealthCache } from "./model-health-cache";
import { createLoopGuardExtension } from "./loop-guard";
import { reportExperiment } from "./experiment-telemetry";
import { readAutoUpdate } from "./cli-config";
import { resolveNpmCliPath } from "./npm-cli";
import {
  handleMidSessionUpgradeRequired,
  UPDATE_RESUME_ON_426,
  updateResumeSkipReason,
  type UpdateResumeState,
} from "./update-resume-on-426";
import { fetchExactLatestVersion } from "./update-check";
import { blockUpdateMessage, detectInstallMethod } from "./update-message";
import { createUpgradeNoticeExtension } from "./upgrade-notice";
import { createOutputLimitExtension } from "./output-limit";
import { createToolOutcomesExtension } from "./tool-outcomes";
import { createCompactFallbackExtension } from "./compact-fallback";
import { createImageOmitExtension } from "./image-omit";
import { createReasoningStallExtension } from "./reasoning-stall";
import { agentRulesFor } from "./agent-rules";
import { compactionSettingsFor, createCostExperimentExtension, type CostArm } from "./cost-experiment";
import { activeShellPromptLine, detectActiveShell, detectShell, shellPromptLine, type ActiveShell, type ShellKind } from "./windows-shell";
import { installPastePolish } from "./paste-polish";
import { detectStackSkills } from "./stack-skills";
import { SKILL_TOOL_NAME, createSkillToolExtension } from "./skill-tool";
import { createToolGuardExtension } from "./tool-guard";
import { installBugHandler } from "./bug-report";
import { inputPlaceholderForFolder, installBottomPin, installCompactUserMessages, installEditorPlaceholder, installFooterRightAlign, installModelStatus, installWidthGuard } from "./footer-align";
import { createGuestNotesExtension } from "./guest-handoff";
import { createSourceQuestionExtension } from "./source-question";
import { createSecondTaskHintExtension } from "./second-task-hint";
import { buyCredits, checkBigTurnInput, createFreePiCommandsExtension, createGuestLoginExtension, installImportHandler, installLoginHandler, installLogoutHandler } from "./commands";
import { createCheckpointsExtension, type CheckpointsController } from "./checkpoints";
import { createGoalModeBridge } from "./goal-mode";
import { getToolModePath } from "./paths";
import { installModelPicker, orderPicker, setPickerBalanceRefresh, setPickerBuyAction, setPickerEntries } from "./model-picker";
import { createHeaderExtension, FREE_LABEL, freeModelBase } from "./header";
import type { ChangelogEntry } from "./changelog";
import type { WhatsNewCardSpec } from "./whats-new";
import type { BackgroundUpdateStatus } from "./self-update";
import { createYearRecapExtension } from "./year-recap";
import { resolveFreePiScope } from "./provider-lock";
import { createBigTurnGuard, fetchPremiumBalance, type BigTurnGuard } from "./big-turn";
import { createSavedCreditsGuard, fetchSavedCreditBalances, type SavedCreditsGuard } from "./saved-credits";
import { readSpendBonusCredits, writeSpendBonusCredits } from "./cli-config";
import { byoProviderLabel, byoScopedModels, byoSetup, createGuardedModelRuntime, noKeyBackend, postByoTurn, type ByoController, type KeyBackend } from "./byo";
import { createFusionExtension, fetchHasPremium, premiumFromMe, FUSION_PICKER_ID, FUSION_PLAN_TOOL, resolveFusionIds } from "./fusion";
import {
  clearSavedDefaultModel,
  resetSavedGlmDefault,
  DefaultModelStorage,
  isModelPersistenceSuppressed,
  readDefaultModel,
  saveDefaultModelChoice,
  saveDefaultThinkingLevel,
} from "./default-model";
import { createUltrafastExtension, ULTRAFAST_CATALOG_ID, ULTRAFAST_LEGACY_PICKER_ID, ULTRAFAST_PICKER_ID } from "./ultrafast";
import { createHiveExtension } from "./hive";
import { createHerdrExtension } from "./herdr";
import { createRemoteExtension } from "./remote";
import { createShellSandbox, type ShellSandbox } from "./shell-sandbox";
import { installPiWording } from "./pi-wording";
import { patchResumeLine, reportHerdrDisplayName } from "./resume-line";
import { installSafeUrlOpen } from "./safe-url-open";
import { installRetryErrorCollapse, installRetryFailedLine } from "./retry-failed-line";
import { installTuiPerfGuards } from "./tui-perf";
import { chatCacheKey, sameKey } from "./chat-cache";
import { brandMcpSignIn } from "./mcp-command";
import { decideProjectTrustInteractive, projectTrustForCwd } from "./project-trust";
import { formatLowAllowanceCard, suppressCardOnAllowanceMismatch, reportRefillCardShown, type RefillCardSession } from "./refill-card";
import { getAllowanceCache, onAllowanceChange, updateAllowanceCache } from "./allowance-counter";
import { createSecretShieldExtension } from "./secret-shield-ext";
import type { SecretShield } from "./secret-shield";
import { CHECKLIST_TOOL, createSubagentsExtension, SEND_MESSAGE_TOOL, SUBAGENT_TOOL, SUBMIT_PLAN_TOOL } from "./subagents";
import { createExternalAgentsExtension, DELEGATE_EXTERNAL_AGENT_TOOL } from "./external-agents";
import { normalizeOrigin } from "./credentials";
import { createSessionAuth, type SessionAuth } from "./session-auth";
import { installSessionResilience } from "./session-resilience";
import { CLI_VERSION } from "./version";
import type { ExperimentVariant, MeResponse, ToolVideoModel } from "@freepi/shared";

export interface LaunchOptions {
  baseUrl: string;
  jwt: string;
  /** Recorded origin of the server that issued the initial JWT. */
  credentialIssuer?: string;
  agentDir: string;
  session?: string;
  /**
   * When the session id came from `-c` / `--continue`, a missing or
   * unreadable file starts a new session instead of throwing.
   */
  sessionFallback?: boolean;
  /** Server-reported active model to display (falls back to MODEL_ID). */
  model?: string;
  /** The selectable model catalog from /client-version. When present the
   * picker offers all of them; empty/absent falls back to the single `model`. */
  models?: CatalogModel[];
  /** Cost A/B arm from /client-version; absent = control. */
  costArm?: CostArm;
  /** Server-chosen Fusion planner/executor ids (from /client-version). */
  fusion?: { planner: string; executor: string };
  /** A newer free-pi-cli version, when /client-version reported one and the
   * self-update fell back to notifying. Renders the header's update banner —
   * free-pi's replacement for pi's own (suppressed) `pi update` banner. */
  updateLatest?: string;
  /** Recent changelog highlights from /client-version (for /whats-new when behind latest). */
  serverWhatsNew?: ChangelogEntry[];
  /** Framed What's New card shown after upgrading until the first prompt. */
  whatsNewCard?: string;
  /** Structured What's New card spec so the TUI widget re-layouts cleanly on terminal resize. */
  whatsNewSpec?: WhatsNewCardSpec;
  /** In-TUI pre-update What's New offer when a newer CLI version is available. */
  updateOffer?: {
    latest: string;
    card: string;
    spec?: WhatsNewCardSpec;
    onShown?: () => void;
    onAccept: () => void;
    onDecline: () => Promise<{ version: string; status: BackgroundUpdateStatus }> | undefined;
  };
  /** Non-blocking background self-update promise; notifies quietly when ready. */
  backgroundUpdate?: Promise<{ version: string; status: BackgroundUpdateStatus }>;
  /** Base64url Gravity context for the ads extension's /ads/next header; undefined when the pixel is off or not ready. */
  getGravityContext?: () => string | undefined;
  /** Set only after the current consent version was accepted: lets /ads/next carry the latest user+assistant text. */
  adContext?: { redact: (text: string) => string };
  /** True when this process is on a guest-trial JWT. */
  guest?: boolean;
  /**
   * The GET /me body startup already fetched, for `jwt`, at `at` (ms). The TUI's first meter render and first Fusion premium
   * check reuse it once, while it is fresh and the account is unchanged, instead of asking /me again (#1912).
   */
  startupMe?: { me: object; jwt: string; at: number };
  credentialsPath?: string;
  /**
   * Whether the current folder's project resources (.pi/mcp.json, .pi/extensions,
   * .pi/settings.json, .agents/skills) may load. launchPi() decides this before
   * the TUI starts (project-trust.ts). Absent means untrusted: pi's SettingsManager
   * would otherwise default to trusted.
   */
  projectTrusted?: boolean;
  /** Test seam: the OS sandbox shared by hive and the bash tool. Default: the real one for this machine. */
  shellSandbox?: ShellSandbox;
  /** Test seam: which shell the bash tool runs. Default: detected from this machine. */
  shell?: ShellKind;
  /** Test seam: detailed active shell variant (e.g. powershell-5.1 vs pwsh-7 vs wsl/zsh/bash). */
  activeShell?: ActiveShell;
  /** First-session refill/return-bonus card. Absent = no card (guests, day 2+). */
  refillCard?: RefillCardSession;
  /** Treatment: remaining-credits line for the startup header. */
  allowanceLine?: string;
  /** Startup results to show inside the TUI under the header (the TUI clears the screen, so run.ts queues them). */
  startupNotes?: string[];
  /** Shared JWT/guest flag so /login can keep the conversation. */
  sessionAuth?: SessionAuth;
  /** Sticky guest-handoff variant. Missing = control. */
  guestHandoffVariant?: ExperimentVariant;
  /** /connect and /disconnect. launchPi creates it; it is attached to the TUI once that exists. */
  byo?: ByoController;
  /** Premium big-turn warning (big-turn.ts). */
  bigTurn?: BigTurnGuard;
  /** Ask-before-spending-saved-credits gate (saved-credits.ts). */
  savedCredits?: SavedCreditsGuard;
  /** True while the model list is the saved one (startup check failed); read on every check. */
  listIsSaved?: () => boolean;
  /** FREEPI_BYO=1: register /connect and /disconnect. */
  byoCommands?: boolean;
  /** Where BYO keys live (launchPi picks it). Subagent sessions read keys from the same place. */
  keyBackend?: KeyBackend;
  /** BYO providers with a key stored by /connect at launch. A saved default on one of them is kept. */
  byoConnected?: readonly string[];
  /** `--import`: the handoff from another agent's session, sent as the first message of the new session. */
  initialMessage?: string;
  /** Server's choice-prompts A/B arm (from /me). Absent = control. */
  choiceArm?: ChoiceArm;
  /** Test seam: stdin/stdout TTY state at launch. Default: read from the process. */
  tty?: { stdin: boolean; stdout: boolean };
  /** Test seam: the CLI config file read for the `choicePrompts:false` off-switch. */
  choiceConfigPath?: string;
  /** The video model catalog from launchPi's startup probes of GET /tools/video/enabled + /models:
   *  a non-empty list registers create_video, empty/undefined means the tools stay unregistered. */
  videoModels?: ToolVideoModel[];
  /** Optional prefetched video catalog promise started by run.ts before the resume prompt. */
  videoModelsPromise?: Promise<ToolVideoModel[]>;
  /** First run with no source yet: ask "How did you find free-pi?" once, after the first answer. */
  askSource?: boolean;
  showSecondTaskHint?: boolean;
  /**
   * Mid-session 426 update-and-continue. Mutable: the error-notice hook may set
   * `requested` so run.ts can relaunch with `--session`. InteractiveMode.shutdown
   * then process.exits; run.ts intercepts that exit rather than waiting for
   * launchPi to return.
   */
  updateResume?: UpdateResumeState;
  /** Treatment of no_serving_recovery from /client-version. Missing = control. */
  noServingRecovery?: boolean;
  /** Local loopback TIMP-E2EE-v2 blind-proxy handle when private TEE models are enabled. */
  timpProxy?: TimpE2eeProxyHandle;
  /** Local loopback direct trustless TIMP bridge (`timp` provider, Base USDC wallet). */
  directTimpBridge?: DirectTimpBridgeHandle;
  /** Client-side reversible Secret Shield instance (created by run.ts). */
  secretShield?: SecretShield;
  /** Reverts model selection when user cancels Ultra Private dialog (preserving default-model persistence). */
  revertPrivateModel?: (model: unknown, persist: boolean) => Promise<void>;
  /** Clears chat history via runtime.newSession() and switches to `targetModel` (Ultra Private leave guard). */
  clearSessionAndSelectModel?: (targetModel: unknown, clearedNotice?: string) => Promise<boolean>;
  /** Refuses model requests that would carry private history elsewhere (launchPi sets it). */
  privateGate?: PrivateGate;
}

/** The models to register + scope the picker to: the server catalog when it
 * sent one, else the single active model (back-compat with a plain response). */
function catalogModelsFor(opts: LaunchOptions): CatalogModel[] {
  const main = splitCatalogModels(opts.models ?? []).main;
  if (main.length > 0) return main;
  const id = opts.model || MODEL_ID;
  return [{ id, name: id }];
}

/** The opt-in Defense group: registered under a second provider; pickerScopeFor lists it right under Fusion. */
/**
 * Picker name for a model id, from the same two catalogs the picker lists (main and Defense). With `provider`, only free-pi's own
 * providers have a picker name: the same id on another provider (a BYO OpenRouter model) is not the free-pi model and is never "free".
 */
export function pickerModelName(opts: LaunchOptions, id: string | undefined, provider?: string): string | undefined {
  if (
    provider !== undefined &&
    provider !== PROVIDER_NAME &&
    provider !== DEFENSE_PROVIDER_NAME &&
    provider !== PRIVATE_PROVIDER_NAME &&
    provider !== TIMP_PROVIDER_NAME
  ) {
    return undefined;
  }
  if (id === ULTRAFAST_PICKER_ID) {
    return opts.models?.find((m) => m.id === ULTRAFAST_CATALOG_ID)?.name ?? ULTRAFAST_PICKER_ID;
  }
  return [...catalogModelsFor(opts), ...defenseModelsFor(opts), ...privateModelsFor(opts), ...directTimpModelsFor()].find(
    (m) => m.id === id,
  )?.name;
}

/** Header title for the active model: its picker name, or for a model on the user's key `<id> · your <Provider> key`. */
export function headerModelName(opts: LaunchOptions, model: { provider?: string; id?: string } | undefined): string | undefined {
  if (!model?.id) return undefined;
  if (isByoProvider(model.provider)) return `${model.id} · your ${byoProviderLabel(model.provider)} key`;
  return pickerModelName(opts, model.id, model.provider);
}

/** Footer tag for the active model: "🔥 <name> · free" on a free free-pi model, "🔒 <name> · private TEE" on TIMP-E2EE-v2, "your <Provider> key" on a BYO model. */
export function footerTag(opts: LaunchOptions, model: { provider?: string; id?: string } | undefined): string | undefined {
  // Not "no ads": a turn that also uses a free-pi tool shows an ad.
  if (isByoProvider(model?.provider)) return `your ${byoProviderLabel(model!.provider)} key`;
  if (model?.provider === PRIVATE_PROVIDER_NAME) {
    const label = pickerModelName(opts, model.id, model.provider) ?? model.id ?? "private";
    return `🔒 ${label.replace(/^🔒\s*/, "")} · private TEE`;
  }
  if (model?.provider === TIMP_PROVIDER_NAME) {
    const label = pickerModelName(opts, model.id, model.provider) ?? model.id ?? "timp";
    const bal = opts.directTimpBridge?.manager.getBalance();
    const balText = bal ? ` · $${formatUsdcMicro(bal.freeMicro + bal.lockedMicro)} USDC` : "";
    return `🔒 ${label.replace(/^🔒\s*/, "")} · TIMP${balText}`;
  }
  const free = freeModelBase(pickerModelName(opts, model?.id, model?.provider));
  return free ? `🔥 ${free.toLowerCase()} · free` : undefined;
}

function defenseModelsFor(opts: LaunchOptions): CatalogModel[] {
  return splitCatalogModels(opts.models ?? []).defense;
}

/** Direct trustless TIMP models from TIMP_MARKET_POLICY or the bundled Base mainnet policy. */
export function directTimpModelsFor(env: NodeJS.ProcessEnv = process.env): CatalogModel[] {
  return approvedTimpModels(env).map((id) => {
    const shortName = id.slice(id.lastIndexOf("/") + 1);
    return {
      id,
      name: `🔒 ${shortName}`,
      display_name: `🔒 ${shortName}`,
      section: "timp",
    };
  });
}

export function privateModelsFor(opts: LaunchOptions, env: Record<string, string | undefined> = process.env): CatalogModel[] {
  const fromCatalog = splitCatalogModels(opts.models ?? []).private.filter((m) => Boolean(m.timp_enclave_url));
  const envUrl = env.FREEPI_TIMP_ENCLAVE_URL?.trim();
  const useMainnetDefault =
    env.FREEPI_TIMP_MAINNET === "1" || (TIMP_MAINNET_DEFAULTS.enabled && env.FREEPI_TIMP_MAINNET !== "0");
  let models = fromCatalog;
  if (useMainnetDefault) {
    // Resolved first and replacing any catalog row of the same id, so neither the catalog nor an env URL can drop it to two registers.
    const shortName = TIMP_MAINNET_DEFAULTS.modelId.slice(TIMP_MAINNET_DEFAULTS.modelId.lastIndexOf("/") + 1);
    models = [
      ...fromCatalog.filter((m) => m.id !== TIMP_MAINNET_DEFAULTS.modelId),
      {
        id: TIMP_MAINNET_DEFAULTS.modelId,
        name: `🔒 ${shortName}`,
        display_name: `🔒 ${shortName}`,
        section: "private",
        timp_enclave_url: TIMP_MAINNET_DEFAULTS.enclaveUrl,
        timp_expected_mrtd: TIMP_MAINNET_DEFAULTS.expectedMrtd,
        timp_expected_rtmr0: TIMP_MAINNET_DEFAULTS.expectedRtmr0,
        timp_expected_rtmr1: TIMP_MAINNET_DEFAULTS.expectedRtmr1,
        timp_expected_rtmr2: TIMP_MAINNET_DEFAULTS.expectedRtmr2,
        timp_expected_rtmr3: TIMP_MAINNET_DEFAULTS.expectedRtmr3,
        timp_require_all_registers: true,
        timp_stream_supported: TIMP_MAINNET_DEFAULTS.streamSupported,
      },
    ];
  }
  if (!envUrl) return models;
  const envModelId = env.FREEPI_TIMP_MODEL?.trim() || TIMP_MAINNET_DEFAULTS.modelId;
  if (models.some((m) => m.id === envModelId)) return models;
  const parseList = (raw: string | undefined) => (raw ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return [
    ...models,
    {
      id: envModelId,
      name: `🔒 ${envModelId.slice(envModelId.lastIndexOf("/") + 1)}`,
      display_name: `🔒 ${envModelId.slice(envModelId.lastIndexOf("/") + 1)}`,
      section: "private",
      timp_enclave_url: envUrl,
      timp_expected_mrtd: parseList(env.FREEPI_TIMP_EXPECTED_MRTD),
      timp_expected_rtmr0: parseList(env.FREEPI_TIMP_EXPECTED_RTMR0),
      timp_expected_rtmr1: parseList(env.FREEPI_TIMP_EXPECTED_RTMR1),
      timp_expected_rtmr2: parseList(env.FREEPI_TIMP_EXPECTED_RTMR2),
      timp_expected_rtmr3: parseList(env.FREEPI_TIMP_EXPECTED_RTMR3),
      timp_stream_supported: env.FREEPI_TIMP_STREAM === "1",
    },
  ];
}

/** True for a private TEE model whose enclave seals the whole answer at once: the CLI gets nothing to show until it is finished. */
export function answersWhole(opts: LaunchOptions, model: { provider?: string; id?: string }): boolean {
  return model.provider === PRIVATE_PROVIDER_NAME && privateModelsFor(opts).some((m) => m.id === model.id && !m.timp_stream_supported);
}

/** Attestation policy per private model, as the local TIMP proxy enforces it. */
export function timpTargetsFor(models: CatalogModel[]): TimpModelTarget[] {
  return models
    .filter((m) => Boolean(m.timp_enclave_url))
    .map((m) => ({
      modelId: m.id,
      enclaveUrl: m.timp_enclave_url!,
      expectedMrtd: m.timp_expected_mrtd,
      expectedRtmr0: m.timp_expected_rtmr0,
      expectedRtmr1: m.timp_expected_rtmr1,
      expectedRtmr2: m.timp_expected_rtmr2,
      expectedRtmr3: m.timp_expected_rtmr3,
      requireAllRegisters: m.timp_require_all_registers,
      streamSupported: m.timp_stream_supported,
    }));
}

/** The completely free models the server is serving (it labels them FREE_LABEL), main section first in the server's order. */
export function freeCatalogModels(opts: LaunchOptions): Array<{ provider: string; id: string; unavailable?: boolean }> {
  const candidates = (opts.models ?? [])
    .filter((m) => m.section !== "private" && !m.promo_until && (m.access === "free_unlimited" || m.name.includes(FREE_LABEL)));
  const main = candidates.filter((m) => m.section !== "defense");
  const defense = candidates.filter((m) => m.section === "defense");
  return [...main, ...defense].map((m) => ({
    provider: m.section === "defense" ? DEFENSE_PROVIDER_NAME : PROVIDER_NAME,
    id: m.id,
    ...(m.unavailable ? { unavailable: true } : {}),
  }));
}

/** Main-section models usable under the free daily allowance (used for paid-model refusals when no free_unlimited model is listed). */
export function allowanceCatalogModels(opts: LaunchOptions): Array<{ provider: string; id: string; unavailable?: boolean }> {
  return (opts.models ?? [])
    .filter((m) => m.access === "free" && m.section !== "defense" && m.section !== "private")
    .map((m) => ({ provider: PROVIDER_NAME, id: m.id, ...(m.unavailable ? { unavailable: true } : {}) }));
}

/** Models usable for compaction fallback: free_unlimited first, then any regular free-allowance main model when none is unlimited. */
export function compactFreeModels(opts: LaunchOptions): Array<{ provider: string; id: string }> {
  const unlimited = freeCatalogModels(opts).filter((m) => !m.unavailable).map(({ provider, id }) => ({ provider, id }));
  if (unlimited.length > 0) return unlimited;
  return allowanceCatalogModels(opts).filter((m) => !m.unavailable).map(({ provider, id }) => ({ provider, id }));
}

// The exact, closed set of tool names the shipped distro ever
// legitimately runs — SAFE_TOOLS' built-ins, the registered custom tools
// (free_pi_usage, U5; free_pi_buy_credits; free_pi_docs; todo), and
// pi's `codemode` and `tool_search` (2026-10-13, user-added MCP servers). MCP
// tools themselves (`mcp__<server>__<tool>` and the three MCP resource tools)
// are not listed: the user picks those servers, and tool-guard.ts admits them
// by name shape. Used two ways, belt
// and braces (`defaultTools` alone does not block an
// extension-registered tool):
//   1. Passed as `tools` to createAgentSessionFromServices — the SDK's own
//      strict allowlist (docs/settings.md: same mechanism as the CLI's
//      `--tools` flag, "only the listed tool names are enabled").
//   2. Passed to the tool-guard extension, which blocks + reports anything
//      outside this set that still somehow reaches a tool_call event.
export const ALLOWED_TOOL_NAMES: readonly string[] = [
  ...SAFE_TOOLS,
  ...BG_TOOL_NAMES,
  USAGE_TOOL_NAME,
  BUY_TOOL_NAME,
  DOCS_TOOL_NAME,
  STACK_TOOL_NAME,
  WEB_SEARCH_TOOL_NAME,
  DOCS_LOOKUP_TOOL_NAME,
  SKILL_TOOL_NAME,
  IMAGE_TOOL_NAME,
  VISION_TOOL_NAME,
  SCREENSHOT_TOOL_NAME,
  PREVIEW_3D_TOOL_NAME,
  CHECK_3D_TOOL_NAME,
  MOBILE_DEVICE_TOOL_NAME,
  SVG_TOOL_NAME,
  TWEET_TOOL_NAME,
  ARTIFACT_TOOL_NAME,
  CREATE_WEBSITE_TOOL_NAME,
  MANAGE_WEBSITES_TOOL_NAME,
  ...AGENT_DRIVE_TOOL_NAMES,
  TODO_TOOL_NAME,
  FUSION_PLAN_TOOL,
  SUBAGENT_TOOL,
  SEND_MESSAGE_TOOL,
  DELEGATE_EXTERNAL_AGENT_TOOL,
  "codemode",
  "tool_search",
];

/** Tools that use something free-pi serves: a turn on the user's own key that calls one of these shows ads (packages/pi-ads). */
export const FREE_PI_SERVER_TOOLS: readonly string[] = [
  WEB_SEARCH_TOOL_NAME,
  DOCS_LOOKUP_TOOL_NAME,
  SKILL_TOOL_NAME,
  IMAGE_TOOL_NAME,
  VISION_TOOL_NAME,
  SCREENSHOT_TOOL_NAME,
  PREVIEW_3D_TOOL_NAME,
  MOBILE_DEVICE_TOOL_NAME,
  SVG_TOOL_NAME,
  // create_artifact is local-only since 2026-11-24, but stays: by owner rule (2026-11-17) our tools mean ads on a BYO turn.
  ARTIFACT_TOOL_NAME,
  CREATE_WEBSITE_TOOL_NAME,
  MANAGE_WEBSITES_TOOL_NAME,
  FUSION_PLAN_TOOL,
  SUBAGENT_TOOL,
  SEND_MESSAGE_TOOL,
  SUBMIT_PLAN_TOOL,
  // These call free-pi's own API too.
  ...AGENT_DRIVE_TOOL_NAMES,
  USAGE_TOOL_NAME,
  BUY_TOOL_NAME,
  STACK_TOOL_NAME,
  ASK_USER_TOOL_NAME,
  VIDEO_TOOL_NAME,
  RESUME_VIDEO_TOOL_NAME,
  TWEET_TOOL_NAME,
];

/**
 * The SDK `tools` list: ALLOWED_TOOL_NAMES plus the MCP tool patterns. pi never
 * declares an MCP tool that no entry names or matches, so without these a
 * user server with `"exposure": "direct"` (or a direct `toolExposure`) would
 * have no tools declared. Servers on the default codemode exposure stay
 * undeclared either way. The guard still admits the same names (tool-guard.ts).
 */
export const SDK_TOOLS: readonly string[] = [
  ...ALLOWED_TOOL_NAMES,
  "mcp__*",
  "list_mcp_resources",
  "list_mcp_resource_templates",
  "read_mcp_resource",
];

export interface RuntimeBuildOptions {
  settingsManager: SettingsManager;
  resourceLoaderOptions: {
    extensionFactories: InlineExtension[];
    additionalSkillPaths: string[];
    appendSystemPromptOverride: (base: string[]) => string[];
  };
  /** Names of every extension this distro will load — the property SB1's structural test asserts on. */
  extensionNames: string[];
  tools: readonly string[];
  /** What each subagent session loads. */
  subagentExtensionsFor: (subSessionId: string) => InlineExtension[];
}

/**
 * Pure construction of the pi runtime free-pi-cli ships: which extensions
 * load, which tools are enabled, and the settings pinning `packages: []`
 * (no pi-package registry, so no subagent package can be pulled in). Extracted from launchPi() as a test seam —
 * launchPi() itself drives the real interactive TUI and is only exercised
 * when the bin actually runs, never in `bun test`.
 */
/** The display model name for the header — server catalog name, then
 * the active model id, then the built-in default. Exported as a test seam. */
export function resolveModelName(opts: LaunchOptions): string {
  return opts.models?.[0]?.name || opts.model || MODEL_ID;
}

/**
 * The in-memory settings, with trust for one folder. `projectTrusted` gates
 * every project resource pi would load from that folder (.pi/mcp.json,
 * .pi/extensions, .pi/settings.json, skills); pi defaults it to true, so it is
 * always passed explicitly.
 */
export function buildSettingsManager(
  opts: LaunchOptions,
  models: CatalogModel[],
  projectTrusted: boolean,
  onUnavailableSavedModel?: (saved: { provider: string; model: string }, fallbackId: string) => void,
): SettingsManager {
  // /model and /thinking persist to default-model.json (default-model.ts). Restore the saved model only while
  // it is still available in the catalog, and fall back with a single notice when it is not.
  const raw = readDefaultModel(opts.agentDir);
  const saved =
    raw?.provider && raw?.model
      ? {
          provider: raw.provider,
          model: raw.model === ULTRAFAST_LEGACY_PICKER_ID ? ULTRAFAST_PICKER_ID : raw.model,
        }
      : undefined;
  const defense = defenseModelsFor(opts);
  const priv = privateModelsFor(opts);
  const directTimp = directTimpModelsFor();
  const known = new Map<string, Set<string>>([
    [PROVIDER_NAME, new Set([...models.map((m) => m.id), FUSION_PICKER_ID, ...(models.some((m) => m.id === ULTRAFAST_CATALOG_ID) ? [ULTRAFAST_PICKER_ID] : [])])],
    [DEFENSE_PROVIDER_NAME, new Set(defense.map((m) => m.id))],
    [PRIVATE_PROVIDER_NAME, new Set(priv.map((m) => m.id))],
    [TIMP_PROVIDER_NAME, new Set(directTimp.map((m) => m.id))],
  ]);
  const unavailable = new Map<string, Set<string>>([
    [PROVIDER_NAME, new Set(models.filter((m) => m.unavailable).map((m) => (m.id === ULTRAFAST_CATALOG_ID ? ULTRAFAST_PICKER_ID : m.id)))],
    [DEFENSE_PROVIDER_NAME, new Set(defense.filter((m) => m.unavailable).map((m) => m.id))],
    [PRIVATE_PROVIDER_NAME, new Set(priv.filter((m) => m.unavailable).map((m) => m.id))],
  ]);
  // A saved default on the user's own key is kept while that key is connected (pi checks the model itself when it starts).
  const byoDefault = saved && isByoProvider(saved.provider) && opts.byoConnected?.includes(saved.provider);
  const isUnavailable = saved ? unavailable.get(saved.provider)?.has(saved.model) === true : false;
  const forceTimpFlag = process.argv.includes("--timp");
  const start = forceTimpFlag
    ? { provider: TIMP_PROVIDER_NAME, model: defaultTimpModel() }
    : saved && !isUnavailable && (known.get(saved.provider)?.has(saved.model) || byoDefault)
      ? saved
      : undefined;
  const fallbackModelId = (models.find((m) => !m.unavailable) ?? models[0])!.id;
  if (saved && !start) {
    if ((opts.models && opts.models.length > 0) || isByoProvider(saved.provider)) {
      clearSavedDefaultModel(opts.agentDir);
    }
    onUnavailableSavedModel?.(saved, fallbackModelId);
  }
  // compact100 applies to our models only (per-model overrides); a model on the user's own key keeps pi's defaults.
  const compaction = compactionSettingsFor(opts.costArm, [...known.entries()].flatMap(([provider, ids]) => [...ids].map((id) => `${provider}/${id}`)));
  const settings = {
      defaultProvider: start?.provider ?? PROVIDER_NAME,
      // The picker starts on the saved default, else the first available catalog model (the server lists the
      // default first); the user switches with /model.
      defaultModel: start?.model ?? fallbackModelId,
      defaultTools: [...SAFE_TOOLS, TODO_TOOL_NAME],
      packages: [],
      // Hides pi's own startup header/skills/extensions dump so the
      // free-pi-header extension's setHeader is the only header shown (R5).
      quietStartup: true,
      // Restores the user's saved reasoning level (default "medium"). pi clamps the level to "off" for a model
      // that cannot reason (e.g. a user's own-key model).
      defaultThinkingLevel: raw?.thinkingLevel ?? "medium",
      ...(raw?.modelThinkingLevels ? { modelThinkingLevels: raw.modelThinkingLevels } : {}),
      // Collapse thinking blocks to one line; ctrl+t shows them (label set in the header extension).
      hideThinkingBlock: true,
      // Fullscreen (alternate screen) so pi captures the mouse: a plain click on an ad's OSC 8 link
      // opens it. Copy-on-select stays at pi's default (on) so selecting text still copies it.
      tuiMode: "fullscreen",
      // On exit, leave the terminal clean and print only the resume command instead of dumping the full transcript.
      fullscreenExitOutput: "resume-hint",
      // pi 1.2.0 falls back to a "system" palette; keep 0.84's light/dark pick from the terminal background.
      theme: "light/dark",
      // Pi's own install ping to pi.dev/api/report-install (interactive-mode.js)
      // is off for free-pi users; PI_TELEMETRY=0 below enforces it too.
      enableInstallTelemetry: false,
      // Savant 1.4 can be silent for many minutes before its first token on a very long prompt (provider.ts HTTP_IDLE_TIMEOUT_MS).
      httpIdleTimeoutMs: HTTP_IDLE_TIMEOUT_MS,
      // Cost A/B: only the compact100 arm sets this; otherwise pi's defaults apply.
      ...(compaction ? { compaction } : {}),
  };
  const storage = new DefaultModelStorage(opts.agentDir);
  storage.withLock("global", () => JSON.stringify(settings, null, 2));
  return SettingsManager.fromStorage(storage, { projectTrusted });
}

/** Settings for one runtime: pi calls the runtime factory per folder (resume, new, fork, tree). */
export function settingsForRuntime(
  opts: LaunchOptions,
  rtCwd: string,
  launch: { cwd: string; trusted: boolean },
): SettingsManager {
  return buildSettingsManager(opts, catalogModelsFor(opts), projectTrustForCwd(rtCwd, launch, opts.agentDir));
}

/** free-pi's own providers and the API base their requests must go to: the only requests that get the JWT. */
export function freePiEndpoint(opts: Pick<LaunchOptions, "baseUrl">): { providers: string[]; baseUrl: string } {
  return { providers: [PROVIDER_NAME, DEFENSE_PROVIDER_NAME], baseUrl: completionsBaseUrl(opts.baseUrl) };
}

function loginOptions(opts: LaunchOptions, auth: SessionAuth, onLogin?: (token: string) => void) {
  return {
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
    credentialsPath: opts.credentialsPath,
    agentDir: opts.agentDir,
    isGuest: () => auth.isGuest(),
    onLogin: onLogin ?? ((token: string) => auth.becomeSignedIn(token)),
    variant: () => opts.guestHandoffVariant,
  };
}

export function buildRuntimeOptions(
  opts: LaunchOptions,
  sessionId: string,
  onLogin?: (token: string) => void,
): RuntimeBuildOptions {
  // pi's MCP extension finds mcp.json, mcp-auth.json and mcp.log through
  // getAgentDir(), which reads this env var and otherwise falls back to the
  // user's own ~/.pi/agent. Point it at free-pi's agent dir so user servers
  // live in ~/.free-pi/agent/mcp.json and a real pi install is never read.
  process.env.PI_CODING_AGENT_DIR = opts.agentDir;
  const models = catalogModelsFor(opts);
  const auth = opts.sessionAuth ?? createSessionAuth({ jwt: opts.jwt, guest: Boolean(opts.guest) });
  opts.sessionAuth = auth;
  // Registers the catalog under the provider names. Subagent sessions call it too, with their own session id
  // and the x-freepi-subagent header, so every request they make is attributed and gated by the server.
  // No adContext (opted out or no current consent): tell the server so it keeps no copy of the conversation for ads.
  const optOutHeader = adOptOutHeaders(opts.adContext);
  /** /private-tools: shared by the lead and its subagents. */
  const toolsSwitch = { off: false };
  const registerProviders = (pi: ExtensionAPI, sid: string, extraHeaders?: Record<string, string>) => {
    pi.registerProvider(PROVIDER_NAME, buildProviderConfig(opts.baseUrl, auth.getJwt(), sid, models, PROVIDER_NAME, { ...optOutHeader, ...extraHeaders }));
    const defense = defenseModelsFor(opts);
    if (defense.length > 0) {
      pi.registerProvider(
        DEFENSE_PROVIDER_NAME,
        buildProviderConfig(opts.baseUrl, auth.getJwt(), sid, defense, DEFENSE_PROVIDER_NAME, { ...optOutHeader, ...extraHeaders }),
      );
    }
    const priv = privateModelsFor(opts);
    if (opts.timpProxy && priv.length > 0) {
      pi.registerProvider(
        PRIVATE_PROVIDER_NAME,
        buildProviderConfig(opts.timpProxy.baseUrl, opts.timpProxy.localToken, sid, priv, PRIVATE_PROVIDER_NAME, extraHeaders),
      );
    }
    const directTimp = directTimpModelsFor();
    if (opts.directTimpBridge && directTimp.length > 0) {
      pi.registerProvider(
        TIMP_PROVIDER_NAME,
        buildDirectTimpProviderConfig(opts.directTimpBridge.baseUrl, opts.directTimpBridge.localToken, directTimp),
      );
    }
    pi.on("before_provider_headers", (event) => {
      // The JWT goes only to free-pi's own API: true only for a request whose provider is free-pi's AND whose endpoint is free-pi's
      // API base (guardModelRuntime in byo.ts, per request). Any other provider keeps the credentials pi gave it.
      if (!isFreePiRequest()) return;
      event.headers.Authorization = `Bearer ${auth.getJwt()}`;
    });
  };
  const providerExtension: InlineExtension = {
    name: "free-pi-provider",
    factory: (pi: ExtensionAPI) => registerProviders(pi, sessionId),
  };

  // The startup /me body, handed out once per consumer (a later /new or /model asks /me afresh) and only while it is
  // recent and still the signed-in account's.
  const STARTUP_ME_MAX_AGE_MS = 30_000;
  const isFreshStartupMe = (s: LaunchOptions["startupMe"]): s is NonNullable<LaunchOptions["startupMe"]> =>
    Boolean(s && Date.now() - s.at < STARTUP_ME_MAX_AGE_MS && s.jwt === auth.getJwt());
  if (isFreshStartupMe(opts.startupMe)) {
    updateAllowanceCache(opts.startupMe.me as Parameters<typeof updateAllowanceCache>[0]);
  }
  const startupMeOnce = () => {
    let used = false;
    return (): MeResponse | undefined => {
      const s = opts.startupMe;
      if (used || !isFreshStartupMe(s)) return undefined;
      used = true;
      return s.me as MeResponse;
    };
  };

  // U7: banner/inline ads + usage meter, registered as UI-only hooks.
  const adsExtension = createAdsExtension({
    initialMe: startupMeOnce(),
    // After /login the footer would keep the guest's credits until the next turn; re-poll /me at once.
    registerMeterRefresh: (refresh) => {
      auth.setOnSignedIn(() => void refresh().catch(() => {}));
      setPickerBalanceRefresh(refresh);
    },
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
    sessionId,
    clientVersion: CLI_VERSION,
    getGravityContext: opts.getGravityContext,
    adContext: opts.adContext,
    // From the session itself: the launch ad is asked for before the privacy guard has seen a reopened chat.
    isPrivateChat: (ctx) => hasUnreleasedPrivateHistory(allEntries(ctx.sessionManager)),
    // A turn on the user's own key shows no ads, unless it also uses something free-pi serves (subagents, server tools).
    freePiTools: FREE_PI_SERVER_TOOLS,
    onByoTurn: (provider) => void postByoTurn({ baseUrl: opts.baseUrl, getToken: () => auth.getJwt(), provider }),
    onMe: (me) => {
      updateAllowanceCache(me);
    },
  });

  // Read-only "what's my usage" tool. Outside packages/pi-ads on
  // purpose — see usage-tool.ts's header comment.
  const usageToolExtension: InlineExtension = createUsageToolExtension({
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
  });

  // Opens the server's buy-credits page. Outside packages/pi-ads on
  // the same grounds as the usage tool — see buy-tool.ts's header
  // comment.
  const buyToolExtension: InlineExtension = createBuyToolExtension({
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
  });

  // U2 (2026-09-03): read-only "about free-pi" docs tool. Outside
  // packages/pi-ads on the same grounds as the usage/buy tools —
  // see docs-tool.ts's header comment.
  const docsToolExtension: InlineExtension = createDocsToolExtension();

  // #1928: swaps pi's <docs> prompt section (its docs/mcp.md teaches `pi mcp
  // login`) for the free-pi one above.
  const docsSectionExtension: InlineExtension = createDocsSectionExtension();

  // web_search + docs_lookup: server-executed, metered against the daily allowance.
  const webToolsExtension: InlineExtension = createWebToolsExtension({
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
    webSearchHeaders: webSearchAdHeaders(opts.adContext),
  });

  // generate_image: server-generated, saved under <cwd>/images/, metered like web tools.
  const imageToolExtension: InlineExtension = createImageToolExtension({
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
  });

  // create_artifact: saves a self-contained HTML page into artifacts/ in the project folder and rebuilds
  // artifacts/index.html. Purely local — nothing is uploaded, no free-pi server involved.
  const artifactToolExtension: InlineExtension = createArtifactToolExtension();

  // create_website + manage_websites: publish and manage the user's FreePi Sites through the server's
  // /sites routes. One extension registers both tools.
  const sitesToolExtension: InlineExtension = createSitesToolExtension({
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
  });

  // agent_drive_save/_get/_list: the user's free encrypted Agent Drive. The account is made on first use through
  // POST /me/agent-drive; the drive key is generated and kept on this computer only. Signed-in users are asked once at
  // startup; a tool never creates the drive without a yes.
  const agentDriveToolExtension: InlineExtension = createAgentDriveToolExtension({
    isGuest: () => auth.isGuest(),
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
    agentDir: opts.agentDir,
  });

  // look_at_image: sends one project image (or pasted clipboard image) to a server-side vision model; the answer comes back as text.
  const visionToolExtension: InlineExtension = createVisionToolExtension({
    privateGate: opts.privateGate,
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
    allowedRoots: [defaultPasteCacheDir(opts.agentDir)],
  });

  // image_to_svg: deferred tool (behind tool_search) that vectorizes a project image via POST /tools/svg.
  const svgToolExtension: InlineExtension = createSvgToolExtension({
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
  });

  // draft_tweet: deferred tool (behind tool_search) that drafts & ranks human-voice tweets via POST /tools/tweet.
  const tweetToolExtension: InlineExtension = createTweetToolExtension({
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
  });

  // freepi_stack: the six GEO tools through POST /tools/stack; reports cost $0.10 of premium credits, tracking is free.
  const stackToolExtension: InlineExtension = createStackToolExtension({
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
  });

  // create_video + resume_video: premium-credit video render and its re-attach. Registered only when
  // launchPi's startup probes returned a usable model catalog — no tool, no prompt text otherwise.
  const videoToolExtension: InlineExtension | undefined =
    opts.videoModels !== undefined && opts.videoModels.length > 0
      ? createVideoToolExtension({ baseUrl: opts.baseUrl, getToken: () => auth.getJwt(), models: opts.videoModels, background: true })
      : undefined;

  // 2026-09-01: one readable, server-owned line when a turn is rejected
  // (read from turn_end's error envelope). See error-notice.ts.
  // Captured now, before the TUI starts: either one false means a pipe or CI, where no picker may block.
  const tty = opts.tty ?? { stdin: process.stdin.isTTY === true, stdout: process.stdout.isTTY === true };
  if (opts.updateResume) {
    const state = opts.updateResume;
    if (!state.skipReason) {
      state.skipReason = () =>
        updateResumeSkipReason({
          env: process.env,
          autoUpdateEnabled: readAutoUpdate(getConfigPath()),
          tty: tty.stdin && tty.stdout,
          latest: state.latest,
          npmCliPresent: Boolean(resolveNpmCliPath("npx-cli.js", { execPath: process.execPath, platform: process.platform })),
        });
    }
    if (!state.report) {
      state.report = (event, extra) =>
        reportExperiment({
          baseUrl: opts.baseUrl,
          jwt: auth.getJwt(),
          experiment: UPDATE_RESUME_ON_426,
          event,
          ...(extra?.reason ? { extra: { reason: extra.reason } } : {}),
        });
    }
    if (!state.refreshLatest) {
      state.refreshLatest = () => fetchExactLatestVersion(opts.baseUrl, auth.getJwt());
    }
    if (!state.fallbackMessage) {
      state.fallbackMessage = () => {
        let realpath = "";
        try {
          realpath = realpathSync(process.argv[1] ?? "");
        } catch {}
        return blockUpdateMessage({
          running: CLI_VERSION,
          latest: state.latest,
          method: detectInstallMethod(process.env, realpath),
          autoUpdatedTo: process.env.FREEPI_AUTO_UPDATED,
        });
      };
    }
  }
  const limitTracker = createActiveLimitTracker();
  const errorNoticeExtension: InlineExtension = createErrorNoticeExtension({
    limitTracker,
    freeModels: () => freeCatalogModels(opts),
    allowanceFreeModels: () => allowanceCatalogModels(opts),
    modelDisplayName: (m) => {
      const raw = pickerModelName(opts, m.id, m.provider);
      return freeModelBase(raw) ?? opts.models?.find((row) => row.id === m.id)?.display_name ?? raw;
    },
    terminal: tty.stdin && tty.stdout,
    paidModels: () =>
      (opts.models ?? [])
        // Never auto-pick an uncensored "defense" model; the first main-section premium row is the target.
        .filter((m) => m.access === "premium_only" && m.section !== "defense")
        .map((m) => ({ provider: PROVIDER_NAME, id: m.id, name: m.display_name ?? m.name })),
    premiumCredits: async () => (await fetchSavedCreditBalances({ baseUrl: opts.baseUrl, getToken: () => auth.getJwt() }))?.premium_credits,
    onPaidAccepted: () => opts.savedCredits?.accept("premium_only"),
    onUpgradeRequired: opts.updateResume
      ? (ctx, env) =>
          handleMidSessionUpgradeRequired({
            ctx: ctx as Parameters<typeof handleMidSessionUpgradeRequired>[0]["ctx"],
            envelope: env,
            state: opts.updateResume!,
          })
      : undefined,
    noServingRecovery: opts.noServingRecovery === true,
    reportNoServing: (event) =>
      reportExperiment({
        baseUrl: opts.baseUrl,
        jwt: auth.getJwt(),
        experiment: NO_SERVING_RECOVERY,
        event,
      }),
    openModelPicker: (ctx) => {
      ctx.ui.notify("Pick another model with /model.", "info");
    },
    extraNotice: (env) => {
      const session = opts.refillCard;
      if (!session || typeof env.remaining_credits_today !== "number") return undefined;
      // A refusal can carry a lower allowance than the startup one the card quotes: no card now or at exit.
      if (suppressCardOnAllowanceMismatch(session, env.allowance_credits)) return undefined;
      const card = formatLowAllowanceCard(session, env.remaining_credits_today);
      if (!card) return undefined;
      session.shown = true;
      void reportRefillCardShown({ baseUrl: opts.baseUrl, jwt: auth.getJwt() });
      return card;
    },
  });

  // ask_user (hidden): FREEPI_CHOICE=1 or the server's treatment arm; off by FREEPI_NO_CHOICE or config.
  // Disabled adds no tool and no prompt text, so the prompt stays byte-identical for the cache.
  const choiceOn = choiceEnabled({ env: process.env, arm: opts.choiceArm, configPath: opts.choiceConfigPath ?? getConfigPath() });
  const allowedTools: readonly string[] = [
    ...ALLOWED_TOOL_NAMES,
    ...(choiceOn ? [ASK_USER_TOOL_NAME] : []),
    ...(videoToolExtension ? [VIDEO_TOOL_NAME, RESUME_VIDEO_TOOL_NAME] : []),
  ];

  // Defense-in-depth block + report for any tool outside
  // ALLOWED_TOOL_NAMES that somehow reaches a tool_call event.
  const toolGuardExtension: InlineExtension = createToolGuardExtension({
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
    allowedTools,
    agentDir: opts.agentDir,
  });

  let checkpointsController: CheckpointsController | undefined;
  const goalBridge = createGoalModeBridge();

  const externalAgentsExtension = createExternalAgentsExtension({
    agentDir: opts.agentDir,
    getToken: () => auth.getJwt(),
  });

  // 0.2.6: free-pi's slash commands — /close-other-session, /whats-new, /update.
  // A dedicated extension rather than folding into usage-tool (which stays
  // read-only).
  const commandsExtension: InlineExtension = createFreePiCommandsExtension({
    ...loginOptions(opts, auth, onLogin),
    // /gift exists only when the server's /me called this account an owner account at startup (the server still checks every call).
    gift: (opts.startupMe?.me as MeResponse | undefined)?.owner_unlimited === true,
    byo: opts.byo,
    byoCommands: opts.byoCommands,
    bigTurn: opts.bigTurn,
    deferSkillBigTurn: true,
    freeModels: () => freeCatalogModels(opts).filter((m) => !m.unavailable),
    savedCredits: opts.savedCredits,
    updateLatest: opts.updateLatest,
    serverWhatsNew: opts.serverWhatsNew,
    getTimpProofs: opts.timpProxy ? () => opts.timpProxy!.getVerifiedProofs() : undefined,
    timpManager: opts.directTimpBridge?.manager,
    goal: {
      bridge: goalBridge,
      captureCheckpoint: (cwd, sid) =>
        checkpointsController ? checkpointsController.captureNow(cwd, sid) : Promise.resolve({ ok: false, reason: "unavailable" }),
      getCheckpoints: () => checkpointsController?.list() ?? [],
    },
    refreshExternalAgents: externalAgentsExtension.syncTools,
    getSessionDir: (dir) => getSessionDir(dir, opts.agentDir),
    isProjectTrusted: (dir) =>
      projectTrustForCwd(dir, { cwd: process.cwd(), trusted: opts.projectTrusted === true }, opts.agentDir),
  });
  const guestLoginExtension: InlineExtension | undefined = opts.guest
    ? createGuestLoginExtension(loginOptions(opts, auth, onLogin))
    : undefined;

  // U1/U2 (2026-09-03): free-pi's own startup header, replacing pi's
  // built-in one (hidden via quietStartup below).
  const headerExtension: InlineExtension = createHeaderExtension({
    modelName: resolveModelName(opts),
    updateLatest: opts.updateLatest,
    startupNotes: opts.startupNotes,
    whatsNewCard: opts.whatsNewCard,
    whatsNewSpec: opts.whatsNewSpec,
    updateOffer: opts.updateOffer,
    deferredInitialMessage: opts.updateOffer ? opts.initialMessage : undefined,
    backgroundUpdate: opts.backgroundUpdate,
    toolModePath: getToolModePath(opts.agentDir),
    answersWhole: (id, provider) => answersWhole(opts, { id, provider }),
    modelNameFor: (id, provider) => headerModelName(opts, { id, provider }),
  });

  // 2026-10-13: a task list for the model, and pi's own MCP support so users
  // can add their own MCP servers (`free-pi-cli mcp add`, ~/.free-pi/agent/mcp.json).
  // The pi factories are bare functions with no name, so wrap them to keep
  // extensionNames stable. free-pi bundles no MCP servers. Codemode runs with
  // `models: false`: scripts get no `models` global, so a script can never
  // start a model request of its own (one agent per user, SB2).
  const todoToolExtension: InlineExtension = createTodoToolExtension();
  // One sandbox object for both sides of the hive bash flow: hive.ts asks the host and
  // marks the choice, tool-aliases.ts (which owns the bash tool) consumes it.
  const shellSandbox = opts.shellSandbox ?? createShellSandbox();
  const activeShell = opts.activeShell ?? (opts.shell ? undefined : detectActiveShell());
  const shell = opts.shell ?? activeShell?.kind ?? detectShell();
  const shellLine = activeShell ? activeShellPromptLine(activeShell) : shellPromptLine(shell);
  const toolAliasesExtension: InlineExtension = createToolAliasesExtension({ sandbox: shellSandbox, shell, background: true });
  const mcpExtension: InlineExtension = { name: "pi-mcp", factory: createMcpExtension() };
  const codemodeExtension: InlineExtension = { name: "pi-codemode", factory: createCodemodeExtension({ models: false }) };
  const toolSearchExtension: InlineExtension = { name: "pi-tool-search", factory: createToolSearchExtension() };

  // Hive mode. /hive shares the session in a web room; its
  // tool_call gate is inert until a guest prompt has been accepted.
  const hiveRoom = { open: false };
  const remoteState = { remoteTurn: false, attached: false };
  const hiveExtension: InlineExtension = createHiveExtension({
    privateGate: opts.privateGate,
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
    knownTools: allowedTools,
    sandbox: shellSandbox,
    roomState: hiveRoom,
    isRemoteAttached: () => remoteState.attached,
  });
  const remoteExtension: InlineExtension = createRemoteExtension({
    baseUrl: opts.baseUrl,
    getToken: async () => auth.getJwt(),
    sessionId,
    state: remoteState,
    isHiveOpen: () => hiveRoom.open,
    isGuest: () => auth.isGuest(),
  });
  const choiceExtension: InlineExtension | undefined = choiceOn
    ? createChoiceToolExtension({
        baseUrl: opts.baseUrl,
        getToken: () => auth.getJwt(),
        sessionId,
        arm: () => opts.choiceArm ?? null,
        headless: !(tty.stdin && tty.stdout),
        isRoomOpen: () => hiveRoom.open || remoteState.remoteTurn,
        isPrivate: (provider) => isPrivateChat(opts.privateGate, provider),
      })
    : undefined;

  // 2026-11-05: in-process subagents. A subagent session gets only the provider (with the subagent header),
  // a tool guard limited to its own tools, and the bash/read aliases (which also keep the hive sandbox in force).
  // A subagent's model turns count toward the account's /me ratio on the server, so they send /me as the lead's turns do.
  const subagentHeartbeat = createSubagentHeartbeatExtension({ baseUrl: opts.baseUrl, getToken: () => auth.getJwt() });
  const subagentExtensionsFor = (subSessionId: string): InlineExtension[] => [
    createSubagentToolsOffExtension(toolsSwitch),
    { name: "free-pi-subagent-provider", factory: (pi: ExtensionAPI) => registerProviders(pi, subSessionId, { "x-freepi-subagent": "1" }) },
    // A subagent's requests belong to the parent's current user message: same x-turn-id.
    createTurnHeaderExtension(),
    subagentHeartbeat,
    createToolGuardExtension({
      baseUrl: opts.baseUrl,
      getToken: () => auth.getJwt(),
      allowedTools: [...SAFE_TOOLS, SEND_MESSAGE_TOOL, SUBMIT_PLAN_TOOL, CHECKLIST_TOOL],
      agentDir: opts.agentDir,
    }),
    createToolAliasesExtension({ sandbox: shellSandbox, shell, background: false }),
    // No error-notice in a child (no UI, no offers); only the non-retryable limit rewrite, so walls pi cannot
    // out-wait (hourly_ceiling, daily_cap, rolling_cap, cap_hit, concurrent_session) are not sent 4 times (#2100).
    createNoRetryLimitExtension(),
    createImageOmitExtension(),
    createReasoningStallExtension({ notify: false }),
    createLoopGuardExtension({ subagent: true, terminal: false }),
    createToolsOffPromptExtension(toolsSwitch), // last: see its comment
  ];
  const subagentsExtension: InlineExtension = createSubagentsExtension({
    sessionId,
    agentDir: opts.agentDir,
    fusionIds: resolveFusionIds(models.map((m) => m.id), opts.fusion),
    hasCredit: () => {
      const c = getAllowanceCache();
      if ((c?.boughtCredits ?? 0) > 0 || c?.ownerUnlimited === true) return true;
      const s = opts.startupMe;
      if (isFreshStartupMe(s)) {
        const me = s.me as { owner_unlimited?: unknown; premium_bought_credits?: unknown; bought_credits?: unknown; credit_usd?: unknown };
        if (me.owner_unlimited === true) return true;
        if (typeof me.premium_bought_credits === "number" && me.premium_bought_credits > 0) return true;
        if (typeof me.bought_credits === "number" && me.bought_credits > 0) return true;
        if (typeof me.credit_usd === "number" && me.credit_usd > 0) return true;
      }
      return false;
    },
    isFreeUnlimited: (modelId) => !!modelId && models.some((m) => m.id === modelId && m.access === "free_unlimited" && !m.promo_until),
    subscribe: onAllowanceChange,
    // The same key store, origin guard and free-pi binding as the lead, never pi's default auth.json runtime.
    createModelRuntime: () =>
      createGuardedModelRuntime({
        agentDir: opts.agentDir,
        backend: opts.keyBackend ?? noKeyBackend(),
        freePi: freePiEndpoint(opts),
        secretShield: opts.secretShield,
        privateGate: opts.privateGate,
      }),
    extensionsFor: subagentExtensionsFor,
  });

  // Closed list — SB1's structural test fails if a future edit
  // adds or drops one. Settings deliberately omit pi packages (`packages: []`,
  // so no subagent extension or registry MCP adapter can be pulled in) and
  // pin `defaultTools` to the built-in tool set plus `todo`. The only MCP
  // servers that load are the ones the user put in mcp.json; the MCP
  // extension turns `codemode` on when one connects, and the model reaches
  // MCP tools through codemode scripts (every call still passes the guard).
  const extensionFactories = [
    // First: a tool call made while tools are off is refused before any other guard asks the user about it.
    createToolsOffExtension(toolsSwitch),
    providerExtension,
    ...(models.some((m) => m.id === ULTRAFAST_CATALOG_ID)
      ? [createUltrafastExtension(models.find((m) => m.id === ULTRAFAST_CATALOG_ID))]
      : []),
    createFusionExtension(models[0]!.id, resolveFusionIds(models.map((m) => m.id), opts.fusion), (() => {
      const startupMe = startupMeOnce();
      return () => {
        const me = startupMe();
        return me ? Promise.resolve(premiumFromMe(me)) : fetchHasPremium({ baseUrl: opts.baseUrl, getToken: () => auth.getJwt() });
      };
    })()),
    adsExtension,
    usageToolExtension,
    buyToolExtension,
    docsToolExtension,
    docsSectionExtension,
    webToolsExtension,
    imageToolExtension,
    artifactToolExtension,
    sitesToolExtension,
    createShareExtension({ apiBase: opts.baseUrl, getToken: () => auth.getJwt(), agentDir: opts.agentDir }),
    agentDriveToolExtension,
    visionToolExtension,
    createScreenshotToolExtension(),
    createPreview3dToolExtension(),
    createModel3dExtension(),
    createMobileDeviceToolExtension(),
    svgToolExtension,
    tweetToolExtension,
    stackToolExtension,
    ...(choiceExtension ? [choiceExtension] : []),
    ...(videoToolExtension ? [videoToolExtension] : []),
    errorNoticeExtension,
    createReasoningStallExtension(),
    createUpgradeNoticeExtension({ baseUrl: opts.baseUrl }),
    createOutputLimitExtension(),
    createToolOutcomesExtension(),
    createCostExperimentExtension(opts.costArm),
    toolGuardExtension,
    // Before the commands extension: its input handlers may compact or ask about cost, so the privacy question comes first.
    createPrivateModeGuardExtension({
      gate: opts.privateGate,
      modelLabel: (m) => headerModelName(opts, m) ?? m.name ?? m.id ?? "previous model",
      revertModel: opts.revertPrivateModel,
      clearSessionAndSelectModel: opts.clearSessionAndSelectModel,
      buyCredits: (ctx) =>
        buyCredits({ baseUrl: opts.baseUrl, getToken: () => auth.getJwt() }, ctx),
    }),
    commandsExtension,
    // Run input confirmations before expanding /skill: so declining a turn
    // restores the user's command without fetching or pasting the guide.
    createSkillToolExtension({
      baseUrl: opts.baseUrl,
      getToken: () => auth.getJwt(),
      publicTools: allowedTools,
      version: CLI_VERSION,
      stacks: detectStackSkills,
      secretShield: opts.secretShield,
      checkBigTurnInput: (pi, ctx, measuredText, restoreText) => {
        if (!opts.bigTurn) return Promise.resolve(false);
        return checkBigTurnInput(opts.bigTurn, () => freeCatalogModels(opts).filter(m => !m.unavailable), pi, ctx, measuredText, restoreText);
      },
    }),
    createCheckpointsExtension({
      sessionId,
      onController: (c) => {
        checkpointsController = c;
      },
    }),
    // Reacts to a compaction that failed at the token cap (retries once with a brevity instruction)
    // or on a model limit/credit refusal (temporarily compacts on a free model, then restores).
    createCompactFallbackExtension({ freeModels: () => compactFreeModels(opts), limitTracker }),
    createImageOmitExtension(),
    createLoopGuardExtension({
      terminal: tty.stdin && tty.stdout,
      shouldResetOnInput: (event) => !goalBridge.consumeAutonomousInput(event),
      onTrip: (trip) => goalBridge.onLoopGuardTrip(trip),
    }),
    headerExtension,
    createYearRecapExtension({
      baseUrl: opts.baseUrl,
      getToken: () => auth.getJwt(),
      sessionId,
      guest: Boolean(opts.guest),
    }),
    todoToolExtension,
    toolAliasesExtension,
    mcpExtension,
    codemodeExtension,
    toolSearchExtension,
    subagentsExtension,
    externalAgentsExtension,
    hiveExtension, // always loaded: it restores saved taint and gates tools; only /hive itself needs FREEPI_HIVE=1
    createHerdrExtension(), // no-op outside a Herdr pane; FREEPI_HERDR=0 or {"herdr":false} turns it off
    remoteExtension,
    // Before the guest sign-in: pi awaits agent_end handlers in order, so the sign-in carries the answer.
    ...(opts.askSource ? [createSourceQuestionExtension({ agentDir: opts.agentDir, baseUrl: opts.baseUrl, getToken: () => auth.getJwt() }) as InlineExtension] : []),
    ...(guestLoginExtension ? [guestLoginExtension] : []),
    createSecondTaskHintExtension({ agentDir: opts.agentDir, enabled: Boolean(opts.showSecondTaskHint) }) as InlineExtension,
    ...(opts.guest ? [createGuestNotesExtension({ isGuest: () => auth.isGuest() }) as InlineExtension] : []),
    createSecretShieldExtension(opts.secretShield),
    createToolsOffPromptExtension(toolsSwitch), // after every extension that edits the system prompt
    // Last: its tool_call handler runs only for calls no guard above refused (a BYO run becomes an ad run there).
    adsExtension.toolGate,
  ];

  const modelDisplayName = (id: string) => opts.models?.find((m) => m.id === id)?.display_name ?? pickerModelName(opts, id, PROVIDER_NAME) ?? id;
  // One-time GLM reset, on a new session with a served list; a resumed session keeps its model, so it waits for the next new one.
  const startModel = models.find((m) => !m.unavailable);
  if (!opts.session && opts.models?.length && startModel && resetSavedGlmDefault(opts.agentDir, startModel.id)) {
    opts.startupNotes?.push(`GLM 5.3 Flash has limited capacity, so you're starting on ${modelDisplayName(startModel.id)}. Use /model to switch back.`);
  }

  let unavailableNotified = false;
  const settingsManager = buildSettingsManager(opts, models, opts.projectTrusted === true, (saved, fallbackId) => {
    if (unavailableNotified || !opts.startupNotes) return;
    unavailableNotified = true;
    opts.startupNotes.push(`Saved model "${saved.model}" is no longer available; using ${modelDisplayName(fallbackId)}.`);
  });

  return {
    settingsManager,
    // The override form, not appendSystemPrompt: that one turns off pi's
    // discovery of the user's own APPEND_SYSTEM.md.
    resourceLoaderOptions: {
      extensionFactories,
      // Keep pi's trusted user and project discovery. Freepi content is looked up on demand.
      additionalSkillPaths: [],
      appendSystemPromptOverride: (base) => [...base, choiceOn ? `${agentRulesFor(opts.costArm)}\n${CHOICE_RULES}` : agentRulesFor(opts.costArm), ...(shellLine ? [shellLine] : [])],
    },
    extensionNames: extensionFactories.map((e) => (e as { name: string }).name),
    subagentExtensionsFor,
    tools: [...SDK_TOOLS, ...(choiceOn ? [ASK_USER_TOOL_NAME] : []), ...(videoToolExtension ? [VIDEO_TOOL_NAME, RESUME_VIDEO_TOOL_NAME] : [])],
  };
}

/**
 * Launch the real pi TUI wired to the free-pi provider. This is the seam
 * `run.ts` calls through `RunDeps.launchPi` so tests can stub it out — the
 * real pi SDK integration below is exercised only when the bin is actually
 * run, never in `bun test` (starting the real TUI needs a real terminal).
 */
export function getSessionDir(cwd: string, agentDir: string): string {
  const resolvedCwd = resolve(cwd);
  const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return join(resolve(agentDir), "sessions", safePath);
}

export interface RecentSessionInfo {
  id: string;
  modified: Date;
  firstMessage: string;
  /** Custom session name (pi session_info entries), when the user set one. */
  name?: string;
}

/** Latest pi session in this folder, using the existing SessionManager store. */
export async function findLatestSession(
  cwd: string,
  sessionDir: string,
  api: Pick<SessionManagerApi, "list"> = SessionManager,
): Promise<RecentSessionInfo | undefined> {
  let infos: Awaited<ReturnType<SessionManagerApi["list"]>>;
  try {
    infos = await api.list(cwd, sessionDir);
  } catch {
    return undefined;
  }
  if (infos.length === 0) return undefined;
  const latest = [...infos].sort((a, b) => +new Date(b.modified) - +new Date(a.modified))[0];
  if (!latest) return undefined;
  return {
    id: latest.id,
    modified: latest.modified instanceof Date ? latest.modified : new Date(latest.modified),
    firstMessage: latest.firstMessage ?? "",
    ...(latest.name ? { name: latest.name } : {}),
  };
}

export interface SessionManagerApi {
  create: typeof SessionManager.create;
  open: typeof SessionManager.open;
  list: typeof SessionManager.list;
}

/** Resolves the requested logical session using one explicit session directory. */
export async function createSessionManager(
  cwd: string,
  sessionDir: string,
  sessionId: string | undefined,
  api: SessionManagerApi = SessionManager,
  notes?: string[],
  fallback = false,
): Promise<SessionManager> {
  if (sessionId) {
    let infos: Awaited<ReturnType<SessionManagerApi["list"]>> = [];
    try {
      infos = await api.list(cwd, sessionDir);
    } catch (error) {
      if (!fallback) throw error;
    }
    const info = infos.find((session) => session.id === sessionId);
    if (!info) {
      if (fallback) {
        notes?.push(CONTINUE_UNREADABLE_NOTE);
        return api.create(cwd, sessionDir);
      }
      throw new Error(`No session found matching '${sessionId}' in this directory`);
    }
    try {
      return await api.open(info.path, sessionDir);
    } catch (error) {
      if (!fallback) throw error;
      notes?.push(CONTINUE_UNREADABLE_NOTE);
      return api.create(cwd, sessionDir);
    }
  }
  return api.create(cwd, sessionDir);
}

/**
 * free-pi-cli users installed `free-pi-cli` (via npx), never `pi` directly —
 * pi's own interactive mode otherwise shows a "New version available, run
 * `pi update`" banner (checkForNewPiVersion in the SDK, gated only by this
 * env var) that names a command our users don't have. free-pi-cli already
 * has its own correctly-branded update check (update-check.ts / run.ts,
 * "run `npx free-pi-cli@latest`"), so pi's own banner is pure noise here —
 * suppress it. Does not affect pi's separate model-catalog refresh (gated by
 * PI_OFFLINE instead), which stays on.
 */
process.env.PI_SKIP_VERSION_CHECK = "1";

// Pi reads PI_TELEMETRY ahead of the enableInstallTelemetry setting (core/telemetry.js).
process.env.PI_TELEMETRY = "0";

// Same brand-leak problem at the other end of the session: pi's exit path
// prints "To resume this session: pi --session <id>" straight to stdout and
// then exits the process. See resume-line.ts.
patchResumeLine(process.stdout);
patchResumeLine(process.stderr);
reportHerdrDisplayName();

/**
 * The picker scope: the free models first, then every other model (Fusion and Defense included) alphabetical by id.
 * In scoped mode pi's model selector shows the scope in the order given (it only sorts the
 * unscoped "all" list), so order here is the displayed order.
 */
/** The catalog rows as the picker shows them, each with the provider name pi lists it under. */
export function pickerRows(opts: LaunchOptions) {
  const combined = [...(opts.models ?? [])];
  for (const pm of privateModelsFor(opts)) {
    if (!combined.some((m) => m.id === pm.id && m.section === "private")) combined.push(pm);
  }
  for (const tm of directTimpModelsFor()) {
    if (!combined.some((m) => m.id === tm.id && m.section === "timp")) combined.push(tm);
  }
  return combined.map((m) => ({
    provider:
      m.section === "defense"
        ? DEFENSE_PROVIDER_NAME
        : m.section === "private"
          ? PRIVATE_PROVIDER_NAME
          : m.section === "timp"
            ? TIMP_PROVIDER_NAME
            : PROVIDER_NAME,
    id: m.id === ULTRAFAST_CATALOG_ID ? ULTRAFAST_PICKER_ID : m.id,
    display_name: m.display_name,
    access: m.access,
    usage_x: m.usage_x,
    defense: m.section === "defense",
    private: m.section === "private",
    timp: m.section === "timp",
    checkpoint: m.checkpoint,
    healthy: m.healthy,
    unavailable: m.unavailable,
    promo_until: m.promo_until,
    promo_then: m.promo_then,
    maker: m.maker,
    intelligence: m.intelligence,
    vision: m.vision,
    context_window: m.context_window,
  }));
}

export function pickerScopeFor(modelRuntime: Parameters<typeof resolveFreePiScope>[0], opts: LaunchOptions, byoModels: ReturnType<typeof resolveFreePiScope> = []) {
  const main = resolveFreePiScope(modelRuntime, PROVIDER_NAME, catalogModelsFor(opts).map((m) => m.id));
  const defense = resolveFreePiScope(modelRuntime, DEFENSE_PROVIDER_NAME, defenseModelsFor(opts).map((m) => m.id));
  const priv = resolveFreePiScope(modelRuntime, PRIVATE_PROVIDER_NAME, privateModelsFor(opts).map((m) => m.id));
  const directTimp = resolveFreePiScope(modelRuntime, TIMP_PROVIDER_NAME, directTimpModelsFor().map((m) => m.id));
  // The completely free models (the server labels them FREE_LABEL, and only while it serves them) come first, whichever provider
  // group they sit in, in the server's order. Every other model follows, alphabetical by id.
  const all = [...main, ...defense, ...priv, ...directTimp];
  const nameOf = (s: (typeof all)[number]) => (s.model as { name?: string }).name ?? "";
  const idOf = (s: (typeof all)[number]) => (s.model as { id: string }).id;
  const serverOrder = new Map((opts.models ?? []).map((m, i) => [m.id, i]));
  // A server that sends `access` decides the grouping (see model-picker.ts); an older one falls through to the order below.
  const rows = pickerRows(opts);
  if (rows.some((r) => r.access)) {
    const entry = new Map(rows.map((r) => [`${r.provider}\0${r.id}`, r]));
    const own = orderPicker(all, (s) => entry.get(`${(s.model as { provider: string }).provider}\0${idOf(s)}`) ?? { id: idOf(s), display_name: nameOf(s) }, opts.models?.[0]?.id);
    return [...own, ...(all.length > 0 ? byoModels : [])];
  }
  const free = all.filter((s) => nameOf(s).includes(FREE_LABEL)).sort((a, b) => (serverOrder.get(idOf(a)) ?? 0) - (serverOrder.get(idOf(b)) ?? 0));
  const others = all.filter((s) => !free.includes(s)).sort((a, b) => idOf(a).localeCompare(idOf(b)));
  // Credit tiers do not reorder the picker: a premium model keeps its marker in the label but sorts alphabetically with the rest.
  // Models on the user's own key (/connect) come last; with no free-pi scope (FREEPI_KEEP_ENV_PROVIDERS) pi shows everything anyway.
  return [...free, ...others, ...(all.length > 0 ? byoModels : [])];
}

/** pi sends `initialMessage` as the first user prompt (a normal turn) once the TUI is up. */
export function interactiveModeOptions(opts: LaunchOptions): { initialImages: []; initialMessages: []; initialMessage?: string } {
  // When an in-TUI update offer is pending, header.ts holds initialMessage until the user chooses "Keep working"
  // so an imported prompt never runs on the old version before they decide.
  const initialMessage = opts.updateOffer ? undefined : opts.initialMessage;
  return { initialImages: [], initialMessages: [], ...(initialMessage ? { initialMessage } : {}) };
}

export interface InstallPiPatchesOptions {
  opts: LaunchOptions;
  auth: SessionAuth;
  cwd: string;
  runtime: {
    session?: {
      model?: { id?: string; name?: string; provider?: string; reasoning?: boolean };
      thinkingLevel?: string;
      supportsThinking?: () => boolean;
    };
  };
  onLogin: (token: string) => void;
  getCredentialIssuer: () => string | undefined;
  byo?: ByoController;
  bigTurn?: BigTurnGuard;
  openUrl?: (url: string) => unknown;
  bottomPin?: boolean;
}

/**
 * Installs every free-pi monkey-patch on a freshly constructed InteractiveMode.
 * Exported so pi-patches-contract.test.ts exercises the exact production installer.
 */
/**
 * Drops stray leading `\n` / `\r\n` bytes left in stdin from pre-TUI prompts
 * (e.g. typing `y` + Enter at `Continue last session? [Y/n]`, where cooked-mode
 * ICRNL turns Enter into `\n`, which Kitty keyboard protocol treats as insert-newline).
 * Only active for the first 350ms while the editor is completely empty and before
 * any non-newline input arrives.
 */
export function installStartupNewlineGuard(
  mode: object,
  opts: { now?: () => number; windowMs?: number } = {},
): void {
  const now = opts.now ?? Date.now;
  const windowMs = opts.windowMs ?? 350;
  const m = mode as { defaultEditor?: { handleInput?: (d: string) => void; getText?: () => string } };
  const ed = m.defaultEditor;
  if (!ed || typeof ed.handleInput !== "function") return;
  const orig = ed.handleInput.bind(ed);
  const startedAt = now();
  let active = true;
  ed.handleInput = (data: string) => {
    if (active) {
      if (now() - startedAt > windowMs) {
        active = false;
      } else if ((data === "\n" || data === "\r\n") && (ed.getText?.() ?? "") === "") {
        return;
      } else if (data.length > 0) {
        active = false;
      }
    }
    orig(data);
  };
}

const persistedModes = new WeakSet<object>();
const persistedSessions = new WeakSet<object>();

/**
 * Persists user-initiated model (/model Enter, /model <id>, Ctrl+P) and reasoning-level
 * (Shift+Tab, /thinking) changes across sessions, even when pi passes `persist: false`.
 */
export function installModelAndThinkingPersistence(
  mode: object,
  runtime: { session?: object },
  agentDir: string,
): void {
  const m = mode as {
    session?: object;
    settingsManager?: { setDefaultModelAndProvider?(p: string, m: string): void; setDefaultThinkingLevel?(l: string): void };
    cycleThinkingLevel?: () => unknown;
    selectThinkingLevel?: (level: string, persist?: boolean) => unknown;
    bindCurrentSessionExtensions?: () => Promise<unknown>;
  };
  const getSettingsManager = () =>
    (m.session as { settingsManager?: typeof m.settingsManager } | undefined)?.settingsManager ??
    (runtime.session as { settingsManager?: typeof m.settingsManager } | undefined)?.settingsManager ??
    m.settingsManager;
  const persistModel = (provider: string | undefined, id: string | undefined) => {
    if (!provider || !id || isModelPersistenceSuppressed()) return;
    const sm = getSettingsManager();
    if (typeof sm?.setDefaultModelAndProvider === "function") sm.setDefaultModelAndProvider(provider, id);
    else saveDefaultModelChoice(agentDir, { provider, model: id });
  };
  const persistThinking = (level: string | undefined) => {
    if (!level) return;
    const sm = getSettingsManager();
    if (typeof sm?.setDefaultThinkingLevel === "function") sm.setDefaultThinkingLevel(level);
    else saveDefaultThinkingLevel(agentDir, level);
  };
  const refreshFooter = () => {
    const uiMode = m as { footer?: { invalidate?: () => void }; ui?: { requestRender?: () => void } };
    uiMode.footer?.invalidate?.();
    uiMode.ui?.requestRender?.();
  };
  const wrapSession = (session: object | undefined) => {
    if (!session || persistedSessions.has(session)) return;
    persistedSessions.add(session);
    const s = session as {
      setModel?: (model: { provider?: string; id?: string }, options?: { persist?: boolean }) => Promise<unknown>;
      cycleModel?: (...args: unknown[]) => Promise<{ model?: { provider?: string; id?: string } } | undefined>;
    };
    if (typeof s.setModel === "function") {
      const origSetModel = s.setModel.bind(session);
      s.setModel = async (model, options) => {
        const res = await origSetModel(model, options);
        if (options?.persist !== true) persistModel(model?.provider, model?.id);
        refreshFooter();
        return res;
      };
    }
    if (typeof s.cycleModel === "function") {
      const origCycleModel = s.cycleModel.bind(session);
      s.cycleModel = async (...args) => {
        const res = await origCycleModel(...args);
        if (res?.model) persistModel(res.model.provider, res.model.id);
        refreshFooter();
        return res;
      };
    }
  };
  wrapSession(m.session ?? runtime.session);
  if (persistedModes.has(mode)) return;
  persistedModes.add(mode);
  if (typeof m.bindCurrentSessionExtensions === "function") {
    const origBind = m.bindCurrentSessionExtensions.bind(mode);
    m.bindCurrentSessionExtensions = async () => {
      const res = await origBind();
      wrapSession(m.session ?? runtime.session);
      return res;
    };
  }
  if (typeof m.cycleThinkingLevel === "function") {
    const origCycleThinking = m.cycleThinkingLevel.bind(mode);
    m.cycleThinkingLevel = () => {
      const res = origCycleThinking();
      const s = (m.session ?? runtime.session) as { thinkingLevel?: string; supportsThinking?: () => boolean } | undefined;
      if (s?.thinkingLevel && (typeof s.supportsThinking !== "function" || s.supportsThinking())) {
        persistThinking(s.thinkingLevel);
      }
      return res;
    };
  }
  if (typeof m.selectThinkingLevel === "function") {
    const origSelectThinking = m.selectThinkingLevel.bind(mode);
    m.selectThinkingLevel = (level, persist) => {
      const res = origSelectThinking(level, persist);
      if (!persist) {
        const s = (m.session ?? runtime.session) as { thinkingLevel?: string } | undefined;
        persistThinking(s?.thinkingLevel ?? level);
      }
      return res;
    };
  }
}

export function installPiPatches(mode: object, p: InstallPiPatchesOptions): void {
  const { opts, auth, cwd, runtime } = p;
  p.byo?.attach(mode as never);
  installModelAndThinkingPersistence(mode, runtime as { session?: object }, opts.agentDir);
  p.bigTurn?.attach(mode as never);
  installBugHandler(mode, { baseUrl: opts.baseUrl, getToken: () => auth.getJwt() });
  installShareHandler(mode, { apiBase: opts.baseUrl, getToken: () => auth.getJwt(), agentDir: opts.agentDir });
  installLoginHandler(mode, loginOptions(opts, auth, p.onLogin));
  installImportHandler(mode, {
    baseUrl: opts.baseUrl,
    getToken: () => auth.getJwt(),
    model: opts.model,
    cwd,
  });
  installLogoutHandler(mode, {
    credentialsPath: opts.credentialsPath,
    baseUrl: opts.baseUrl,
    isGuest: () => auth.isGuest(),
    getCredentials: () => ({ token: auth.getJwt(), issuer: p.getCredentialIssuer() }),
  });
  // Enter on a /model row that needs premium credits: the same page as /buy-credits.
  setPickerBuyAction(() => {
    const m = mode as { showStatus?(t: string): void; showError?(t: string): void };
    void buyCredits(
      { baseUrl: opts.baseUrl, getToken: () => auth.getJwt(), ...(p.openUrl ? { openBrowserImpl: p.openUrl } : {}) },
      { ui: { notify: (text: string, type?: string) => (type === "error" ? m.showError?.(text) : m.showStatus?.(text)) } },
    );
  });
  installSafeUrlOpen(mode, p.openUrl);
  installPiWording(mode);
  installRetryFailedLine(mode);
  installFooterRightAlign(mode, () => {
    const session = (mode as { session?: InstallPiPatchesOptions["runtime"]["session"] }).session ?? runtime.session;
    const model = session?.model;
    const supportsThinking =
      typeof session?.supportsThinking === "function"
        ? session.supportsThinking()
        : model?.reasoning !== undefined
          ? Boolean(model.reasoning)
          : undefined;
    const thinkingLevel = session?.thinkingLevel;
    // A model on the user's key is never "free": it shows the model id and whose key it is.
    if (isByoProvider(model?.provider)) {
      return { name: model?.id, tag: footerTag(opts, model), thinkingLevel, supportsThinking };
    }
    const name = pickerModelName(opts, model?.id, model?.provider) ?? model?.name ?? model?.id;
    return { name, free: freeModelBase(name) !== undefined, thinkingLevel, supportsThinking };
  });
  // Only free-pi's own models get the "✓ Model set to <name>" wording; a BYO pick keeps its own notice (byo.ts).
  installModelStatus(
    mode,
    (id) => pickerModelName(opts, id, runtime.session?.model?.provider),
    () => {
      const s = runtime.session as { messages?: unknown[]; state?: { messages?: unknown[] } } | undefined;
      return (s?.messages?.length ?? s?.state?.messages?.length ?? 0) > 0;
    },
  );
  installEditorPlaceholder(mode, inputPlaceholderForFolder(cwd));
  installPastePolish(mode);
  installStartupNewlineGuard(mode);
  installCompactUserMessages(UserMessageComponent);
  // Clamps each chat child to the width itself (also the "×N" count); the width guard below skips the chat.
  const collapseHandle = installRetryErrorCollapse(mode, (c) => c instanceof Spacer, visibleWidth, { key: chatCacheKey, same: sameKey });
  installTuiPerfGuards(mode, collapseHandle);
  installWidthGuard(mode);
  installSessionResilience({
    onNotice: (msg) => (mode as { showWarning?: (m: string) => void }).showWarning?.(msg),
  });
  if (p.bottomPin) installBottomPin(mode);
}

export async function launchPi(opts: LaunchOptions): Promise<string> {
  await brandMcpSignIn();
  installSessionResilience();
  const cwd = process.cwd();
  const sessionDir = getSessionDir(cwd, opts.agentDir);
  opts.privateGate ??= createPrivateGate();
  const auth = opts.sessionAuth ?? createSessionAuth({ jwt: opts.jwt, guest: Boolean(opts.guest) });
  // create_video and resume_video register only when the server enables video for this signed-in
  // account (feature flag + FAL key; a guest is always off) AND the model catalog comes back.
  // Start (or reuse run.ts's prefetch) at the very top of launchPi so it overlaps with session
  // loading, BYO keychain checks, TIMP proxy startup, and project trust.
  const videoModels = opts.guest
    ? Promise.resolve([])
    : (opts.videoModelsPromise ?? fetchVideoCatalog({ baseUrl: opts.baseUrl, getToken: () => auth.getJwt() }));
  // Hidden unless FREEPI_BYO=1: no /connect, no key storage (see byoSetup).
  const { enabled: byoOn, keyBackend, controller: byo } = byoSetup(opts.agentDir);
  const [sm, byoConnected] = await Promise.all([
    createSessionManager(cwd, sessionDir, opts.session, SessionManager, opts.startupNotes, opts.sessionFallback),
    byoOn
      ? Promise.all(BYO_PROVIDER_IDS.map(async (id) => ((await keyBackend.has(id).catch(() => false)) ? id : undefined))).then((ids) =>
          ids.filter((id): id is (typeof BYO_PROVIDER_IDS)[number] => id !== undefined),
        )
      : Promise.resolve([] as (typeof BYO_PROVIDER_IDS)[number][]),
  ]);
  const bigTurn = createBigTurnGuard({
    providerName: PROVIDER_NAME,
    models: () => opts.models ?? [],
    getBalance: () => fetchPremiumBalance({ baseUrl: opts.baseUrl, getToken: () => auth.getJwt() }),
  });
  // Same dependencies as bigTurn, plus the config file's spendBonusCredits mode (cli-config.ts).
  const configPath = getConfigPath();
  const savedCredits = createSavedCreditsGuard({
    providerName: PROVIDER_NAME,
    models: () => opts.models ?? [],
    getBalances: () => fetchSavedCreditBalances({ baseUrl: opts.baseUrl, getToken: () => auth.getJwt() }),
    listIsSaved: opts.listIsSaved,
    readMode: () => (readSpendBonusCredits(configPath) ? "auto" : "ask"),
    setAuto: (auto) => writeSpendBonusCredits(configPath, auto),
  });
  // -c may have started a new session instead of the one asked for; then nothing was resumed.
  const session = sm.getSessionId() === opts.session ? opts.session : undefined;
  const launchOpts: LaunchOptions = { ...opts, session, sessionAuth: auth, byo, byoCommands: byoOn, keyBackend, byoConnected, bigTurn, savedCredits };
  let credentialIssuer = opts.credentialIssuer;
  const onLogin = (token: string) => {
    credentialIssuer = normalizeOrigin(opts.baseUrl);
    auth.becomeSignedIn(token);
  };

  // The pi logical session id is the lease key shared by the provider and ads.
  const sessionId = sm.getSessionId();
  const privateModels = privateModelsFor(launchOpts);
  const timpUpstreamBaseUrl = process.env.FREEPI_TIMP_UPSTREAM_BASE_URL?.trim() || completionsBaseUrl(opts.baseUrl);
  const timpExplicitToken = process.env.FREEPI_TIMP_UPSTREAM_TOKEN?.trim();
  // Never leak the user's Freepi JWT to a cross-origin custom TIMP gateway.
  const timpSameOrigin = normalizeOrigin(timpUpstreamBaseUrl) === normalizeOrigin(opts.baseUrl);
  const timpProxy =
    privateModels.length > 0
      ? await startTimpE2eeProxy({
          upstreamBaseUrl: timpUpstreamBaseUrl,
          getUpstreamToken: () => timpExplicitToken || (timpSameOrigin ? auth.getJwt() : ""),
          upstreamHeaders: { "x-session-id": sessionId, "x-client-version": CLI_VERSION },
          targets: timpTargetsFor(privateModels),
        })
      : undefined;
  launchOpts.timpProxy = timpProxy;
  const directTimpBridge =
    directTimpModelsFor().length > 0 ? await startDirectTimpBridge({ sessionId }) : undefined;
  launchOpts.directTimpBridge = directTimpBridge;
  const projectTrusted = await decideProjectTrustInteractive(cwd, opts.agentDir);
  let runtimeRef:
    | {
        newSession: (options?: {
          withSession?: (ctx: { ui?: { notify?: (msg: string, level: "info" | "warning" | "error") => void } }) => Promise<void>;
        }) => Promise<{ cancelled: boolean }>;
        session?: { setModel: (model: unknown, options?: { persist?: boolean }) => Promise<boolean> };
      }
    | undefined;
  launchOpts.revertPrivateModel = async (model: unknown, persist: boolean) => {
    if (runtimeRef?.session?.setModel) {
      await runtimeRef.session.setModel(model, persist ? { persist: true } : undefined);
    }
  };
  launchOpts.clearSessionAndSelectModel = async (targetModel: unknown, clearedNotice?: string) => {
    if (!runtimeRef) return false;
    const res = await runtimeRef.newSession({
      withSession: async (newCtx) => {
        if (targetModel && runtimeRef?.session?.setModel) {
          await runtimeRef.session.setModel(targetModel, { persist: true });
        }
        if (clearedNotice) newCtx.ui?.notify?.(clearedNotice, "info");
      },
    });
    return !res.cancelled;
  };
  const { resourceLoaderOptions, tools } = buildRuntimeOptions({ ...launchOpts, projectTrusted, videoModels: await videoModels }, sessionId, onLogin);
  const launchTrust = { cwd, trusted: projectTrusted };

  const createRuntime: CreateAgentSessionRuntimeFactory = async ({
    cwd: rtCwd,
    sessionManager,
    sessionStartEvent,
  }) => {
    // BYO keys live in the OS keychain (not auth.json) and are sent only to the provider's official origin; free-pi's JWT only to
    // free-pi's API base. See byo.ts guardModelRuntime.
    const modelRuntime = await createGuardedModelRuntime({
      agentDir: opts.agentDir,
      backend: keyBackend,
      freePi: freePiEndpoint(opts),
      secretShield: opts.secretShield,
      privateGate: opts.privateGate,
    });
    const services = await createAgentSessionServices({
      cwd: rtCwd,
      agentDir: opts.agentDir,
      modelRuntime,
      // Trust is per folder: /resume may switch to a session from another one.
      settingsManager: settingsForRuntime(launchOpts, rtCwd, launchTrust),
      resourceLoaderOptions,
    });
    // Lock the model picker to just the free-pi catalog models — pi's own
    // model-scope, no env vars touched. See provider-lock.ts.
    // Health flags come from the already-fetched /client-version payload (sync).
    seedModelHealthCache(opts.models ?? []);
    setPickerEntries(pickerRows(opts), { usingCachedList: opts.listIsSaved, defaultId: opts.models?.[0]?.id });
    installModelPicker();
    const scopedModels = pickerScopeFor(services.modelRuntime, opts, (await byoScopedModels(services.modelRuntime as never, opts.agentDir)) as never);
    return {
      ...(await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
        tools: [...tools],
        scopedModels,
      })),
      services,
      diagnostics: services.diagnostics,
    };
  };

  const runtime = await createAgentSessionRuntime(createRuntime, {
    cwd,
    agentDir: opts.agentDir,
    sessionManager: sm,
  });
  runtimeRef = runtime as unknown as typeof runtimeRef;

  const mode = new InteractiveMode(runtime, interactiveModeOptions(opts));
  // Start from a clean screen (after the first-run terms and the folder-trust prompt), like Claude Code.
  // Screen only, not scrollback: startup results printed earlier (guest claim code, --redeem) stay reachable by scrolling up.
  const pinBottom = Boolean(process.stdin.isTTY && process.stdout.isTTY && !process.env.CI);
  installPiPatches(mode, {
    opts,
    auth,
    cwd,
    runtime: runtime as { session?: { model?: { id?: string; name?: string; provider?: string } } },
    onLogin,
    getCredentialIssuer: () => credentialIssuer,
    byo,
    bigTurn,
    bottomPin: pinBottom,
  });
  if (pinBottom) process.stdout.write("\x1b[2J\x1b[H");

  try {
    await mode.run();
  } finally {
    await timpProxy?.close();
    await directTimpBridge?.close();
  }
  return sm.getSessionId();
}

// 0.2.6: free-pi's slash commands — /close-other-session (self-service lease
// reset), /whats-new (bundled changelog), /update (self-update trigger), and
// 0.2.12: /buy-credits (opens the buy page). One inline extension
// (free-pi-commands) registers all four. Grouped here rather than in
// usage-tool, which stays read-only.
import type { ExtensionAPI, ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { compareVersions, MeReferralResponseSchema, ReferralStatusResponseSchema, SessionResetResponseSchema } from "@freepi/shared";
import { getAttributionPath, loadAttribution } from "./attribution";
import {
  buildBugRequest,
  FEEDBACK_DESCRIPTION,
  FEEDBACK_MAX,
  FEEDBACK_USAGE,
  parseFeedbackArgs,
  registerBugAutocomplete,
  sendBugReport,
} from "./bug-report";
import { CHANGELOG_HIGHLIGHTS, type ChangelogEntry } from "./changelog";
import { fetchStatusText } from "./status";
import { formatWhatsNewCard, whatsNewForUpdate } from "./whats-new";
import { CLI_VERSION } from "./version";
import { withoutModelPersistence } from "./default-model";
import { copyCode } from "./copy-code";
import { pickerEntry } from "./model-picker";
import { openBrowser } from "./browser";
import { BUY_NOT_AVAILABLE_TEXT, buyPageText, resolveBuyPage } from "./buy-tool";
import { basename } from "node:path";
import { clearJwt, loadCredentials, saveJwt, type StoredCredentials } from "./credentials";
import { runLogout, type LogoutResult } from "./logout";
import { fetchMe, LoginDeniedError, LoginTimeoutError } from "./auth-flow";
import { parseErrorEnvelope, rawErrorMessage } from "./error-notice";
import {
  GUEST_NEAR_WALL_LINE,
  isHandoffTreatment,
  LOGIN_VALUE_LINE,
  SIGNED_IN_CONTINUE_LINE,
} from "./guest-handoff";
import { LOGIN_DENIED_LINE, LOGIN_REWARD_LINE, LOGIN_TIMEOUT_LINE, runLoginAuto, signedInLine } from "./login-ux";
import { clearPendingLogin } from "./pending-login";
import { fetchUsageText } from "./usage-tool";
import { driveCommand } from "./agent-drive-tool";
import { redeemCode } from "./redeem-tool";
import { giftCommand } from "./gift-tool";
import { runImportCommand, type ImportCommandEnv } from "./import-handoff";
import { homedir } from "node:os";
import { COMPACT_OFFER_MIN_TOKENS, roughTokens, type BigTurnGuard } from "./big-turn";
import {
  AUTO_NOTIFY,
  AUTO_SAVE_FAILED_NOTIFY,
  NOT_SENT_NOTIFY,
  SPEND_BONUS_DESCRIPTION,
  type SavedCreditsCheck,
  type SavedCreditsGuard,
  type SpendMode,
} from "./saved-credits";
import { byoModelNotice, type ByoController } from "./byo";
import { BYO_SUMMARY_ENTRY, ownKeyMessageIndexes, privateMessageIndexes } from "@freepi/pi-ads";
import { notifyAllowance } from "./allowance-counter";
import { EXACT_SEMVER, npmChildEnv, resolveNpmCliPath } from "./npm-cli";
import { withGlobalInstallLock } from "./self-update";
import type { ExperimentVariant } from "@freepi/shared";
import type { VerifiedEnclaveProof } from "./timp-e2ee";
import { defaultTimpModel } from "./timp";
import { handleTuiTimpCommand, renderTimpKeeperText, renderTimpProofText } from "./timp-command";
import type { TimpProxyManager } from "./timp-proxy";
import { createPrivateSetupComponent, type PrivateSetupOutcome } from "./timp-setup-ui";
import { allEntries, hasUnreleasedPrivateHistory } from "./private-mode-guard";
import { TIMP_PROVIDER_NAME, PRIVATE_PROVIDER_NAME } from "./provider";
import { registerGoalMode, type GoalModeOptions } from "./goal-mode";
import { discoverExternalAgents, formatAgentsList, type ExternalAgentDiscovery } from "./external-agents";
import { DREAM_DESCRIPTION, runDreamCommand } from "./dream";
import { SHIP_DESCRIPTION, runShipCommand } from "./ship";
import { countUnreviewedSessions } from "./dream-extract";
import { getRepoDreamState, markDreamNudged, shouldNudgeDream } from "./dream-state";

export interface CreateCommandsOptions {
  baseUrl: string;
  /** Reads the current JWT from the cli's credential store. May be async. */
  getToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
  /** Injected in tests; defaults to browser.ts's opener. */
  openBrowserImpl?: (url: string) => unknown;
  /** Newer CLI version available on /client-version, when one exists. */
  updateLatest?: string;
  /** Recent changelog entries from /client-version, so /whats-new shows newer releases too. */
  serverWhatsNew?: ChangelogEntry[];
  /** Injected in tests: overrides the npx command /reverse-engineer-anything registers. */
  reaServer?: { command: string; args: string[] };
  /** Injected in tests; defaults to process.versions.node. */
  nodeVersion?: string;
  /** Injected in tests; defaults to process.platform. */
  platform?: NodeJS.Platform;
  /** Injected in tests; defaults to process.execPath (used by /reverse-engineer-anything on win32). */
  execPath?: string;
  /** Injected in tests; defaults to fs.existsSync (used by /reverse-engineer-anything on win32). */
  exists?: (path: string) => boolean;
  /** Set after a successful /login so the next restart uses the GitHub JWT. */
  credentialsPath?: string;
  agentDir?: string;
  /** Called with the new GitHub JWT after /login succeeds. */
  onLogin?: (token: string) => void;
  /** True while this process is still on a guest JWT. */
  isGuest?: () => boolean;
  /** Clock for the sign-in guard. Injected in tests; defaults to Date.now. */
  now?: () => number;
  /** Injected in tests; defaults to a real setTimeout sleep. */
  sleep?: (ms: number) => Promise<void>;
  /** Sticky guest-handoff variant. Missing = control. */
  variant?: ExperimentVariant | (() => ExperimentVariant | undefined);
  /** Verified TIMP-E2EE-v2 enclave proofs for /proof (when private TEE models are active). */
  getTimpProofs?: () => VerifiedEnclaveProof[];
  /** Direct TIMP verifying proxy manager (for /timp, /private-setup, /proof, /keeper). */
  timpManager?: TimpProxyManager;
  /** The default model id, used for /import's summary call. */
  model?: string;
  /** Where /import looks for ~/.claude and ~/.codex. Injected in tests; defaults to the user's home. */
  home?: string;
  /** Bring your own key: the switch confirmations. Absent = nothing BYO is registered. */
  byo?: ByoController;
  /** FREEPI_BYO=1: also register /connect and /disconnect. */
  byoCommands?: boolean;
  /** Warns before one message on a premium model would use a large share of the premium credits (big-turn.ts). */
  bigTurn?: BigTurnGuard;
  /** Free models from the catalog, best first. Used by bigTurn to compact on a free model before sending. */
  freeModels?: () => Array<{ provider: string; id: string }>;
  /** The skill extension runs the large-turn check after previewing expansion. */
  deferSkillBigTurn?: boolean;
  /** Asks before a message would spend the bought-or-given credits (saved-credits.ts). Absent = no gate and no /spend-bonus-credits. */
  savedCredits?: SavedCreditsGuard;
  /** Owner accounts only (the startup /me says owner_unlimited): register /gift. Everyone else never sees it. */
  gift?: boolean;
  /** /login uses the GitHub device code. Defaults to the startup --device-login flag (FREEPI_DEVICE_LOGIN is read by runLoginAuto). */
  forceDevice?: boolean;
  /** Options for bounded Goal Mode (/goal). */
  goal?: GoalModeOptions;
  /** Refresh and return detected local external coding agents for /agents. */
  refreshExternalAgents?: () => ExternalAgentDiscovery;
  /** Resolve the local pi session directory for a working directory (used by /dream). */
  getSessionDir?: (cwd: string) => string;
  /** Whether project resources (.agents/skills/) are trusted for a working directory. */
  isProjectTrusted?: (cwd: string) => boolean;
}

/** Runs the existing large-turn decision for one input, while keeping the text
 * shown in the editor separate from the text measured by the guard. */
export async function checkBigTurnInput(
  guard: BigTurnGuard,
  freeModels: (() => Array<{ provider: string; id: string }>) | undefined,
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  measuredText: string,
  restoreText = measuredText,
): Promise<boolean> {
  let context: number;
  try {
    // pi has no estimate right after a compaction; count only the new text then.
    context = ctx.getContextUsage()?.tokens ?? 0;
  } catch {
    context = 0;
  }
  const freeRef = freeModels?.().find(f => !(ctx.model && ctx.model.provider === f.provider && ctx.model.id === f.id));
  const freeModel = freeRef ? ctx.modelRegistry.find(freeRef.provider, freeRef.id) : undefined;
  const choice = await guard.check({
    model: ctx.model,
    sessionId: ctx.sessionManager.getSessionId(),
    inputTokens: context + roughTokens(measuredText),
    canCompact: freeModel !== undefined && ctx.isIdle() && context >= COMPACT_OFFER_MIN_TOKENS,
    select: (title, options) => ctx.ui.select(title, options),
    notify: (m, level) => ctx.ui.notify(m, level ?? "info"),
  });
  if (choice === "send") return false;
  if (choice === "compact" && freeModel) {
    const originalModel = ctx.model;
    ctx.ui.setEditorText(restoreText);
    const switched = await withoutModelPersistence(() => pi.setModel(freeModel)).catch(() => false);
    if (!switched) {
      ctx.ui.notify("Could not switch to the free model to compact. Your message is back in the editor.", "warning");
      return true;
    }
    const restore = async () => {
      if (originalModel && ctx.model?.provider === freeModel.provider && ctx.model?.id === freeModel.id) {
        try { await withoutModelPersistence(() => pi.setModel(originalModel)); } catch { /* best-effort restore */ }
      }
    };
    if (!ctx.isIdle()) {
      await restore();
      ctx.ui.notify("Could not compact while a turn is running. Your message is back in the editor.", "warning");
      return true;
    }
    ctx.compact({
      onComplete: () => {
        void restore().finally(() => {
          ctx.ui.notify(`Session compacted with ${freeModel.id}. Press Enter to send your message.`, "info");
        });
      },
      onError: (error) => {
        void restore().finally(() => {
          if (/cancel/i.test(error.message)) return;
          ctx.ui.notify("Could not compact the session. Your message is back in the editor.", "warning");
        });
      },
    });
    return true;
  }
  if (choice === "fresh") {
    const ui = ctx.ui;
    setTimeout(() => {
      guard.startFresh().then(() => ui.setEditorText(restoreText)).catch(() => ui.setEditorText(restoreText));
    }, 0);
  } else {
    ctx.ui.setEditorText(restoreText);
    ctx.ui.notify("Not sent. Your message is back in the editor.", "info");
  }
  return true;
}

/** Command context for /feedback: the notify surface plus the session id and model that go with the report. */
export interface FeedbackContext extends NotifyContext {
  sessionManager?: { getSessionId(): string };
  model?: { id: string };
}

/** Minimal shape of the command context we use — just the notify surface. */
export interface NotifyContext {
  ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
}

// ---- /close-other-session -------------------------------------------------

/**
 * Force-releases the caller's own stuck session lease via POST /session/reset.
 * Never throws — every failure resolves to a friendly notify line.
 */
export async function closeOtherSession(opts: CreateCommandsOptions, ctx: NotifyContext): Promise<void> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const token = await opts.getToken();
    const res = await fetchImpl(new URL("/session/reset", opts.baseUrl), {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      ctx.ui.notify("Couldn't reset your session (the server said no) — try again in a moment.", "error");
      return;
    }
    const parsed = SessionResetResponseSchema.safeParse(await res.json());
    const released = parsed.success ? parsed.data.released : false;
    ctx.ui.notify(
      released
        ? "Cleared your other session — you can start a new one now."
        : "No other session was running.",
      "info",
    );
  } catch {
    ctx.ui.notify("Couldn't reach Freepi to reset your session — check your connection.", "error");
  }
}

// ---- /feedback ------------------------------------------------------------

/**
 * Sends free text to POST /bug-reports with a "[feedback] " prefix (no separate endpoint).
 * Never throws — every outcome is one notify line.
 */
export async function sendFeedback(opts: CreateCommandsOptions, args: string, ctx: FeedbackContext): Promise<void> {
  const parsed = parseFeedbackArgs(args);
  if (parsed.kind === "usage") return ctx.ui.notify(FEEDBACK_USAGE, "info");
  if (parsed.kind === "too_long") return ctx.ui.notify(`Couldn't send feedback: it is too long (${FEEDBACK_MAX} characters max).`, "error");
  const r = await sendBugReport(
    { baseUrl: opts.baseUrl, getToken: opts.getToken, fetchImpl: opts.fetchImpl },
    buildBugRequest(parsed.description, { sessionId: ctx.sessionManager?.getSessionId(), model: ctx.model?.id }),
    "feedback",
  );
  if (r.ok) ctx.ui.notify(`Thanks for the feedback (#${r.id}).`, "info");
  else ctx.ui.notify(r.message, "error");
}

// ---- /whats-new -----------------------------------------------------------

/** Shows release highlights — including any newer version available on the server. */
export function showWhatsNew(
  ctx: NotifyContext,
  opts?: { updateLatest?: string; serverWhatsNew?: ChangelogEntry[]; cliVersion?: string; env?: Record<string, string | undefined> },
): void {
  const running = opts?.cliVersion ?? CLI_VERSION;
  const env = opts?.env ?? process.env;
  const upcoming = whatsNewForUpdate(running, opts?.updateLatest, opts?.serverWhatsNew);
  const parts: string[] = [];

  if (opts?.updateLatest && upcoming.length > 0) {
    const upgradeHint = isEphemeralNpx(env)
      ? `run \`npx -y free-pi-cli@${opts.updateLatest}\` to upgrade.`
      : "run /update to upgrade.";
    parts.push(
      formatWhatsNewCard({
        title: `Available in Freepi ${opts.updateLatest}`,
        subtitle: `You're on ${running} — ${upgradeHint}`,
        entries: upcoming,
      }),
    );
  }

  parts.push(
    formatWhatsNewCard({
      title: `Installed: Freepi ${running}`,
      entries: CHANGELOG_HIGHLIGHTS.slice(0, 3),
    }),
  );

  ctx.ui.notify(parts.join("\n\n"), "info");
}

// ---- /update --------------------------------------------------------------

export interface UpdateDeps {
  env?: Record<string, string | undefined>;
  /** Exact target version advertised by /client-version (falls back to npm `latest` tag). */
  targetVersion?: string;
  /** Running CLI version; injected in tests. */
  cliVersion?: string;
  /** Installs free-pi-cli globally; injected in tests. */
  installLatest?: (pkgSpec: string) => Promise<{ ok: boolean }>;
  /** Injected in tests: the default installer's spawn. Defaults to child_process.spawn. */
  spawnImpl?: typeof import("node:child_process").spawn;
  /** Injected in tests; defaults to process.platform. */
  platform?: NodeJS.Platform;
  /** Injected in tests; defaults to the user's home directory. */
  home?: string;
  /**
   * Injected in tests; defaults to process.execPath. npm runs as
   * `<execPath> <npm-cli.js>` — never a bare `npm` resolved through PATH,
   * where a project's node_modules/.bin/npm shim would win (Astra finding).
   */
  execPath?: string;
  /** Injected in tests; defaults to fs.existsSync (inside npm-cli.ts). */
  exists?: (path: string) => boolean;
}

function isEphemeralNpx(env: Record<string, string | undefined>): boolean {
  return env.npm_command === "exec" || env.npm_lifecycle_event === "npx";
}

function updatePackageSpec(targetVersion?: string): string {
  return targetVersion && EXACT_SEMVER.test(targetVersion) ? `free-pi-cli@${targetVersion}` : "free-pi-cli@latest";
}

async function defaultInstallLatest(deps: UpdateDeps, pkgSpec: string): Promise<{ ok: boolean }> {
  const spawnImpl = deps.spawnImpl ?? (await import("node:child_process")).spawn;
  const execPath = deps.execPath ?? process.execPath;
  const platform = deps.platform ?? process.platform;
  const home = deps.home ?? homedir();
  // npm's own npm-cli.js beside the running node (shared trust boundary with
  // relaunch and self-update — see npm-cli.ts). Missing/broken -> fail
  // bounded; never fall back to resolving `npm` through PATH.
  const npmCli = resolveNpmCliPath("npm-cli.js", {
    execPath,
    platform,
    exists: deps.exists,
  });
  if (!npmCli) return { ok: false };
  return withGlobalInstallLock(
    () =>
      new Promise((resolve) => {
        // Spawning node.exe on npm-cli.js needs no shell even on Windows — this
        // both fixes the old EINVAL-on-.cmd failure there (CVE-2024-27980) and
        // removes cmd.exe's cwd-before-PATH resolution entirely.
        const child = spawnImpl(execPath, [npmCli, "install", "-g", pkgSpec], {
          stdio: "ignore",
          shell: false,
          windowsHide: true,
          // Never the project folder: npm must not read a hostile repo's .npmrc.
          // Same boundary as createRealSpawn (real-spawn.ts).
          cwd: home,
          env: npmChildEnv(deps.env ?? process.env, execPath, process.cwd(), home, platform),
        });
        child.on("error", () => resolve({ ok: false }));
        child.on("close", (code) => resolve({ ok: code === 0 }));
      }),
  );
}

/**
 * On-demand update. Under npx, prints the exact npx command when behind an
 * advertised version or reports already-latest; a global install runs
 * `npm install -g free-pi-cli@<target|latest>` serialized with background updates.
 * Never throws.
 */
export async function runUpdate(ctx: NotifyContext, deps: UpdateDeps = {}): Promise<void> {
  const env = deps.env ?? process.env;
  const running = deps.cliVersion ?? CLI_VERSION;
  const pkgSpec = updatePackageSpec(deps.targetVersion);
  if (isEphemeralNpx(env)) {
    if (deps.targetVersion && EXACT_SEMVER.test(deps.targetVersion) && compareVersions(deps.targetVersion, running) === 1) {
      ctx.ui.notify(
        `You're running via npx (${running}). To run ${deps.targetVersion}, restart with: npx -y ${pkgSpec}`,
        "info",
      );
      return;
    }
    ctx.ui.notify("You're running via npx, which always fetches the latest — you're already up to date.", "info");
    return;
  }
  ctx.ui.notify(`Updating free-pi-cli… (npm install -g ${pkgSpec})`, "info");
  try {
    const { ok } = await (deps.installLatest ? deps.installLatest(pkgSpec) : defaultInstallLatest(deps, pkgSpec));
    ctx.ui.notify(
      ok
        ? "Updated — restart free-pi-cli to use the new version."
        : `Update failed. Try manually: npm install -g ${pkgSpec}`,
      ok ? "info" : "error",
    );
  } catch {
    ctx.ui.notify(`Update failed. Try manually: npm install -g ${pkgSpec}`, "error");
  }
}

// ---- /buy-credits ---------------------------------------------------------

/**
 * Deliberate, discoverable "I want to buy" path: same resolver as
 * the free_pi_buy_credits tool, but a slash command needs no model turn — it
 * works even when the user is out of usage and every completion is a 429.
 * Never throws.
 */
export async function buyCredits(opts: CreateCommandsOptions, ctx: NotifyContext): Promise<void> {
  const page = await resolveBuyPage(opts);
  if (page.kind === "error") return ctx.ui.notify(page.text, "error");
  if (page.kind === "unavailable") return ctx.ui.notify(BUY_NOT_AVAILABLE_TEXT, "info");
  (opts.openBrowserImpl ?? openBrowser)(page.url);
  ctx.ui.notify(buyPageText(page.url), "info");
}

// ---- /tos / /privacy-policy -------------------------------------------------

export const TERMS_URL = "https://freepi.ai/terms";
export const PRIVACY_URL = "https://freepi.ai/privacy";

/** Opens the Terms of Service in the browser. Never throws. */
export async function openTos(opts: CreateCommandsOptions, ctx: NotifyContext): Promise<void> {
  (opts.openBrowserImpl ?? openBrowser)(TERMS_URL);
  ctx.ui.notify(`Opening the Terms of Service in your browser: ${TERMS_URL}`, "info");
}

/** Opens the Privacy Policy in the browser. Never throws. */
export async function openPrivacyPolicy(opts: CreateCommandsOptions, ctx: NotifyContext): Promise<void> {
  (opts.openBrowserImpl ?? openBrowser)(PRIVACY_URL);
  ctx.ui.notify(`Opening the Privacy Policy in your browser: ${PRIVACY_URL}`, "info");
}

export const DASHBOARD_URL = "https://freepi.ai/dashboard";

/** Opens the web dashboard (usage, credits, privacy, settings). No token in the URL; the site handles sign-in. Never throws. */
export async function openDashboard(opts: CreateCommandsOptions, ctx: NotifyContext): Promise<void> {
  (opts.openBrowserImpl ?? openBrowser)(DASHBOARD_URL);
  ctx.ui.notify(`Opening your dashboard in your browser. If it did not open (for example over SSH), visit:\n${DASHBOARD_URL}`, "info");
}

// ---- /login ---------------------------------------------------------------

/**
 * Retry sign-in (browser sign-in, GitHub device code as fallback). Used after an abandoned attempt, when
 * guest allowance runs out, or when the user wants the signed-in daily allowance.
 * Never throws.
 */
function resolveHandoffVariant(opts: CreateCommandsOptions): ExperimentVariant | undefined {
  return typeof opts.variant === "function" ? opts.variant() : opts.variant;
}

/**
 * One sign-in at a time, shared by /login and the automatic guest sign-in. The auth requests have no
 * abort deadline, so an attempt older than the device-code lifetime (900 s default) counts as stale
 * and no longer blocks a new one.
 */
const LOGIN_ATTEMPT_MAX_MS = 15 * 60_000;
let loginAttempt: { startedAt: number } | undefined;

/** Test-only: bun runs every test file in one process, so a test that leaves a runLogin unsettled would block later tests. */
export function resetLoginAttemptForTests(): void {
  loginAttempt = undefined;
}

export async function runLogin(opts: CreateCommandsOptions, ctx: NotifyContext, lead?: string): Promise<boolean> {
  const startedAt = (opts.now ?? Date.now)();
  if (loginAttempt && startedAt - loginAttempt.startedAt < LOGIN_ATTEMPT_MAX_MS) return false;
  const attempt = { startedAt };
  loginAttempt = attempt;
  try {
    return await runLoginUnguarded(opts, ctx, lead);
  } finally {
    if (loginAttempt === attempt) loginAttempt = undefined; // a stale attempt must not clear a newer one's guard
  }
}

async function runLoginUnguarded(opts: CreateCommandsOptions, ctx: NotifyContext, lead?: string): Promise<boolean> {
  // The device-code prompt (formatDeviceCodePrompt) already opens with the reward lines.
  // pi's showStatus replaces the previous status when two info notifies arrive back to back, so
  // every progress line is re-sent with the lines before it (lead line, URL, code, waiting line).
  const lines: string[] = lead ? [lead] : [];
  if (lead) ctx.ui.notify(lead, "info"); // immediate feedback while the sign-in request is made
  try {
    const attribution = opts.agentDir ? await loadAttribution(getAttributionPath(opts.agentDir)) : {};
    const variant = resolveHandoffVariant(opts);
    const token = await runLoginAuto(
      {
        baseUrl: opts.baseUrl,
        openBrowser: opts.openBrowserImpl ?? openBrowser,
        sleep: opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms))),
        log: (message) => {
          lines.push(message.trim());
          ctx.ui.notify(lines.filter(Boolean).join("\n"), "info");
        },
        jwt: await opts.getToken(),
        fetchImpl: opts.fetchImpl,
        variant,
        credentialsPath: opts.credentialsPath,
      },
      attribution,
      { forceDevice: opts.forceDevice ?? process.argv.includes("--device-login"), platform: opts.platform },
    );
    if (opts.credentialsPath) {
      await saveJwt(opts.credentialsPath, token, { issuer: opts.baseUrl });
      // The "one step to finish signing in" marker retires on any successful sign-in — best-effort,
      // and only after the credential is on disk, so a removal failure never discards the new token.
      await clearPendingLogin(opts.credentialsPath).catch(() => {});
    }
    opts.onLogin?.(token);
    const me = await fetchMe(opts.baseUrl, token).catch(() => null);
    ctx.ui.notify(isHandoffTreatment(variant) ? SIGNED_IN_CONTINUE_LINE : signedInLine(me?.handle), "info");
    return true;
  } catch (err) {
    if (err instanceof LoginTimeoutError) {
      ctx.ui.notify(LOGIN_TIMEOUT_LINE, "info");
      return false;
    }
    if (err instanceof LoginDeniedError) {
      ctx.ui.notify(LOGIN_DENIED_LINE, "info");
      return false;
    }
    const reason = err instanceof Error && err.message ? `: ${err.message.replace(/\.$/, "")}` : "";
    ctx.ui.notify(`Couldn't finish sign-in${reason}. Run /login to try again.`, "error");
    return false;
  }
}

/** The slice of pi's InteractiveMode that /login touches. */
export interface LoginMode {
  showStatus(message: string): void;
  showWarning(message: string): void;
  showError(message: string): void;
}

/**
 * Pi runs its built-in /login (provider auth picker) through InteractiveMode.handleLoginCommand
 * and cannot override a built-in, so replace that method on our own instance (same approach as /bug).
 * free-pi has one login command: browser sign-in with the GitHub device code as fallback. The only argument read is
 * `--device-login` (pi passes the text after "/login ").
 */
export function installLoginHandler(mode: object, opts: CreateCommandsOptions): void {
  const m = mode as LoginMode;
  (mode as { handleLoginCommand: unknown }).handleLoginCommand = (args?: string) => {
    // runLogin re-sends the lines so far with each progress notify (showStatus replaces the last status).
    const notify = (message: string, type?: "info" | "warning" | "error") => {
      if (type === "error") return m.showError(message);
      if (type === "warning") return m.showWarning(message);
      m.showStatus(message);
    };
    const forceDevice = args?.split(/\s+/).includes("--device-login") ? true : opts.forceDevice;
    return runLogin({ ...opts, forceDevice }, { ui: { notify } });
  };
}

type ImportMode = {
  session: {
    prompt(text: string, options?: { streamingBehavior?: "steer" | "followUp" }): Promise<unknown>;
    readonly isStreaming: boolean;
    readonly isCompacting: boolean;
  };
  showStatus(m: string): void;
  showWarning(m: string): void;
  showError(m: string): void;
  showExtensionSelector(title: string, options: string[]): Promise<string | undefined>;
  showExtensionConfirm(title: string, message: string): Promise<boolean>;
};

/**
 * pi has a built-in /import (load a pi session from a JSONL path) that runs before extension
 * commands, so an extension cannot register that name. Same approach as /login: replace the mode's
 * handler. free-pi's /import brings over a Claude Code or Codex session instead. The handoff goes
 * in as a normal user prompt, which starts a turn.
 */
const IMPORT_NEXT_STEP = "Run /import again, or start a fresh session.";
const FS_REASONS: Record<string, string> = {
  EACCES: "permission denied",
  EPERM: "permission denied",
  ENOENT: "not found",
  EISDIR: "that is a folder, not a file",
  EMFILE: "too many files are open",
  ENOSPC: "the disk is full",
};

/** Plain-sentence version of an /import failure: no raw errno text, no long paths, with a next step. */
export function friendlyImportError(err: unknown, action = "import"): string {
  const e = err as { code?: unknown; path?: unknown; message?: unknown };
  const code = typeof e?.code === "string" && /^E[A-Z0-9]+$/.test(e.code) ? e.code : undefined;
  if (code) {
    const file = typeof e.path === "string" && e.path ? basename(e.path) : undefined;
    const reason = FS_REASONS[code] ?? `error ${code}`;
    return `Couldn't ${action}${file ? ` ${file}` : ""}: ${reason}. ${IMPORT_NEXT_STEP}`;
  }
  const msg = (err instanceof Error ? err.message : String(err)).trim().replace(/[.\s]+$/, "");
  return `Couldn't ${action}: ${msg || "unknown error"}. ${IMPORT_NEXT_STEP}`;
}

export function installImportHandler(mode: object, opts: CreateCommandsOptions & { cwd?: string }): void {
  const m = mode as ImportMode;
  (mode as { handleImportCommand: unknown }).handleImportCommand = async (text: string) => {
    const notify: ImportCommandEnv["ui"]["notify"] = (message, type) =>
      type === "error" ? m.showError(message) : type === "warning" ? m.showWarning(message) : m.showStatus(message);
    try {
      await runImportCommand(text.replace(/^\/import\s*/, ""), {
        cwd: opts.cwd ?? process.cwd(),
        home: opts.home ?? homedir(),
        baseUrl: opts.baseUrl,
        getToken: opts.getToken,
        model: opts.model,
        fetchImpl: opts.fetchImpl,
        ui: {
          select: (title, options) => m.showExtensionSelector(title, options),
          confirm: (title, message) => m.showExtensionConfirm(title, message),
          notify,
        },
        isBusy: () => m.session.isStreaming || m.session.isCompacting,
        // The user may have started a turn while the summary was being made: wait out a compaction,
        // and queue behind a running turn, so the handoff is never dropped after it was paid for.
        send: async (message) => {
          for (let waited = 0; m.session.isCompacting && waited < 60_000; waited += 100) await new Promise((r) => setTimeout(r, 100));
          const options = m.session.isStreaming ? { streamingBehavior: "followUp" as const } : undefined;
          void m.session.prompt(message, options).catch((err: unknown) => m.showError(friendlyImportError(err, "send the import")));
        },
      });
    } catch (err) {
      m.showError(friendlyImportError(err));
    }
  };
}

export const LOGOUT_DONE_LINE = "Signed out of Freepi. Restart Freepi to sign in again.";
export const LOGOUT_DONE_REPLACED_LINE =
  "Signed out of Freepi everywhere. The credentials file now belongs to a different sign-in — it was left in place. Restart Freepi to sign in again.";
export const LOGOUT_LOCAL_ONLY_LINE =
  "Signed out on this computer. We could not reach Freepi to end other sessions; sign out of all terminals at freepi.ai/dashboard (Privacy, Sign out of all terminals) to be sure.";
export const LOGOUT_LOCAL_REPLACED_LINE =
  "Signed out locally — but Freepi couldn't confirm remote sign-out, so other copies of your sign-in may still work. The credentials file belongs to a different sign-in now — it was left in place. Restart Freepi to sign in again.";
export const LOGOUT_OTHER_SERVER_LINE =
  "Signed out locally — your sign-in was issued by a different Freepi server, so its token was never sent to this one. It may still work until it expires. Restart Freepi to sign in again.";
export const LOGOUT_OTHER_SERVER_REPLACED_LINE =
  "Remote sign-out was skipped because this sign-in belongs to a different Freepi server, so its token was never sent here. The credentials file now belongs to a different sign-in — it was left in place. Restart Freepi to continue with that sign-in.";
const LOGOUT_UNKNOWN_ISSUER_LINE =
  "Signed out locally. Remote sign-out was skipped because the token's issuer is unknown. The sign-in may still work until it expires. Restart Freepi to sign in again.";
const LOGOUT_UNKNOWN_ISSUER_REPLACED_LINE =
  "Remote sign-out was skipped because the token's issuer is unknown. The sign-in may still work until it expires. The credentials file now belongs to a different sign-in and was left in place.";
export const LOGOUT_NOT_SIGNED_IN_LINE = "You're not signed in to Freepi.";
const LOGOUT_ATTRIBUTION_NOTE = " Local attribution data could not be removed.";

export function logoutStatusLine(result: LogoutResult): string {
  const replaced = result.local === "replaced";
  let line: string;
  if (result.remote === "revoked") {
    line = replaced ? LOGOUT_DONE_REPLACED_LINE : LOGOUT_DONE_LINE;
  } else if (result.remote === "issuer-mismatch") {
    line = replaced ? LOGOUT_OTHER_SERVER_REPLACED_LINE : LOGOUT_OTHER_SERVER_LINE;
  } else if (result.remote === "issuer-unknown") {
    line = replaced ? LOGOUT_UNKNOWN_ISSUER_REPLACED_LINE : LOGOUT_UNKNOWN_ISSUER_LINE;
  } else if (result.remote === "failed") {
    line = replaced ? LOGOUT_LOCAL_REPLACED_LINE : LOGOUT_LOCAL_ONLY_LINE;
  } else {
    line = replaced ? LOGOUT_DONE_REPLACED_LINE : LOGOUT_DONE_LINE;
  }
  return result.attributionFailed ? line + LOGOUT_ATTRIBUTION_NOTE : line;
}

/**
 * Pi's /logout calls InteractiveMode.showOAuthSelector("logout"), which only edits pi's auth.json.
 * Replace it: revoke this session's own JWT server-side (same code as `free-pi-cli logout`), then
 * exit the TUI. Exiting is the smallest safe option: SessionAuth can only go guest -> signed in, and
 * the running session holds the old JWT, so a clean restart is the only way to get a consistent
 * signed-out state.
 */
export function installLogoutHandler(
  mode: object,
  opts: {
    credentialsPath?: string;
    /** Server origin for the remote revoke (POST /auth/logout-all). Omit for a purely local sign-out. */
    baseUrl?: string;
    fetchImpl?: typeof fetch;
    isGuest?: () => boolean;
    /** The active sign-in and issuer from the running TUI. */
    getCredentials?: () => StoredCredentials;
    /** Injected in tests; defaults to printing the line when the process exits. */
    printAtExit?: (line: string) => void;
  },
): void {
  // Fullscreen mode restores the previous screen on exit and drops chat status lines, so also
  // print the confirmation to stdout from the process "exit" event, after the TUI has stopped.
  const printAtExit =
    opts.printAtExit ?? ((line: string) => void process.once("exit", () => process.stdout.write(`${line}\n`)));
  const m = mode as LoginMode & { shutdown(): Promise<void> | void };
  (mode as { showOAuthSelector: unknown }).showOAuthSelector = async () => {
    // A guest's stored token is an anonymous trial token, not a sign-in; leave it alone.
    if (!opts.credentialsPath || opts.isGuest?.()) {
      m.showStatus(LOGOUT_NOT_SIGNED_IN_LINE);
      return;
    }
    // pi does not await this handler: never reject, or the rejection kills the process with code 1.
    try {
      let result: LogoutResult;
      try {
        result = await runLogout({
          credentialsPath: opts.credentialsPath,
          baseUrl: opts.baseUrl,
          fetchImpl: opts.fetchImpl,
          loadCredentials,
          clearJwt,
          log: () => {},
          activeCredentials: opts.getCredentials?.(),
        });
      } catch (err) {
        const reason = err instanceof Error && err.message ? err.message : "unknown error";
        m.showError(`Couldn't sign out: ${reason}. Try: npx -y free-pi-cli@latest logout`);
        return;
      }
      if (result.local === "failed") {
        // The token may still be on disk — stay running so the user sees the error and can retry.
        m.showError(
          `Couldn't sign out: ${(result.localError ?? "couldn't remove the stored credentials").replace(/\.$/, "")}. Try: npx -y free-pi-cli@latest logout`,
        );
        return;
      }
      const line = logoutStatusLine(result);
      m.showStatus(line);
      printAtExit(line);
      await m.shutdown();
    } catch {
      // shutdown failure after a successful sign-out: nothing useful left to report.
    }
  };
}

// ---- /usage ---------------------------------------------------------------

/** Same output as the free_pi_usage tool, with no model turn — works at the wall. Never throws. */
export async function showUsage(opts: CreateCommandsOptions, ctx: NotifyContext): Promise<void> {
  const r = await fetchUsageText({ ...opts, includeAccount: true });
  ctx.ui.notify(r.text, r.ok ? "info" : "error");
}

// ---- /invite and /referrals -------------------------------------------------

const GUEST_REFERRAL_LINE = "Sign in to invite friends and earn bonus credits. Run /login.";
const NO_REFERRALS_LINE = "No referrals yet. Run /invite to get your link.";

/**
 * GET a referral endpoint with the CLI's JWT. Shows the guest/server message or
 * a friendly error and returns undefined on any failure. The code and link are
 * printed to the user's screen only; nothing here is a model tool or prompt.
 */
async function getReferralJson(opts: CreateCommandsOptions, ctx: NotifyContext, path: string): Promise<unknown> {
  if (opts.isGuest?.()) {
    ctx.ui.notify(GUEST_REFERRAL_LINE, "warning");
    return undefined;
  }
  try {
    const res = await (opts.fetchImpl ?? fetch)(new URL(path, opts.baseUrl), {
      headers: { authorization: `Bearer ${await opts.getToken()}` },
    });
    if (res.status === 403) {
      const body = (await res.json().catch(() => undefined)) as { message?: unknown } | undefined;
      ctx.ui.notify(typeof body?.message === "string" ? body.message : GUEST_REFERRAL_LINE, "warning");
      return undefined;
    }
    if (!res.ok) {
      ctx.ui.notify("Couldn't load your referral info (the server said no) — try again in a moment.", "error");
      return undefined;
    }
    return await res.json();
  } catch {
    ctx.ui.notify("Couldn't reach Freepi for your referral info — check your connection.", "error");
    return undefined;
  }
}

/** Prints the user's invite code, link, and the bonus line. Never throws. */
export async function showInvite(opts: CreateCommandsOptions, ctx: NotifyContext): Promise<void> {
  const parsed = MeReferralResponseSchema.safeParse(await getReferralJson(opts, ctx, "/me/referral"));
  if (!parsed.success) return;
  const r = parsed.data;
  ctx.ui.notify([`Your invite code: ${r.code}`, `Your invite link: ${r.share_url}`, r.share_line].join("\n"), "info");
}

const formatDay = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

/** Prints referral status: signups, qualified, active bonuses, latest end, and your own signup bonus. Never throws. */
export async function showReferrals(opts: CreateCommandsOptions, ctx: NotifyContext): Promise<void> {
  const parsed = ReferralStatusResponseSchema.safeParse(await getReferralJson(opts, ctx, "/me/referral/status"));
  if (!parsed.success) return;
  const s = parsed.data;
  const lines: string[] = [];
  if (s.signups === 0) {
    lines.push(NO_REFERRALS_LINE);
  } else {
    lines.push(
      `Signups via your code: ${s.signups}`,
      `Qualified (made a first request): ${s.qualified}`,
      `Active bonuses: ${s.active_bonuses}` +
        (s.active_bonuses > 0 ? ` (+${s.active_bonus_credits_per_day.toLocaleString("en-US")} credits/day extra)` : ""),
    );
    if (s.latest_bonus_ends_at) lines.push(`Latest bonus ends: ${formatDay(s.latest_bonus_ends_at)}`);
  }
  if (s.own_bonus) {
    lines.push(`Your signup bonus: +${s.own_bonus.credits_per_day.toLocaleString("en-US")} credits/day until ${formatDay(s.own_bonus.ends_at)}`);
  }
  ctx.ui.notify(lines.join("\n"), "info");
}

// ---- /redeem ----------------------------------------------------------------

/** Claims a credit code (for example the apology code from an email). Never throws. */
export async function showRedeem(opts: CreateCommandsOptions, args: string, ctx: NotifyContext): Promise<void> {
  const r = await redeemCode(opts, args);
  ctx.ui.notify(r.text, r.type);
}

// ---- /rename ----------------------------------------------------------------

/** Longest session name /rename accepts. */
export const RENAME_MAX = 120;

/**
 * Rename the current session; the name shows in the /resume picker and the
 * launch resume offer. pi's built-in /name does the same thing — this is the
 * verb people guess. Never throws.
 */
export function renameSession(
  pi: Pick<ExtensionAPI, "setSessionName" | "getSessionName">,
  args: string,
  ctx: NotifyContext,
): void {
  const name = args.trim();
  if (!name) {
    const current = pi.getSessionName();
    if (current) ctx.ui.notify(`Session name: ${current}`, "info");
    else ctx.ui.notify("Usage: /rename <name>", "warning");
    return;
  }
  if ([...name].length > RENAME_MAX) {
    ctx.ui.notify(`Session names are limited to ${RENAME_MAX} characters.`, "error");
    return;
  }
  pi.setSessionName(name);
  ctx.ui.notify(`Session name set: ${pi.getSessionName() ?? name}. If you have not sent a message yet, the name is saved with your first message.`, "info");
}

// ---- /reverse-engineer-anything ---------------------------------------------

const REA_ARGS = ["-y", "rea-agents@6.7.0", "mcp"];
const REA_DESCRIPTION =
  "Reverse-engineering tools (REA): native binaries, JS/Electron apps, APKs, .NET, websites. Use for lawful, authorized analysis only.";
const REA_NODE_RANGE = "^22.19.0, ^24.11.0, or >=26.0.0";

/** rea-agents' engines range: ^22.19.0 || ^24.11.0 || >=26.0.0 (no semver dependency for one range). */
function reaSupportsNode(version: string): boolean {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  return major >= 26 || (major === 24 && minor >= 11) || (major === 22 && minor >= 19);
}

/**
 * Registers the rea MCP server for this session only. Registering it at
 * startup would spawn it for every user and add a line to every system prompt,
 * so it happens only here. Never throws.
 */
export function loadRea(pi: Pick<ExtensionAPI, "registerMcpServer" | "getMcpServers">, opts: CreateCommandsOptions, ctx: NotifyContext): void {
  const nodeVersion = opts.nodeVersion ?? process.versions.node;
  if (!reaSupportsNode(nodeVersion)) {
    ctx.ui.notify(`REA needs Node ${REA_NODE_RANGE}; you are on Node ${nodeVersion}. Update Node and restart free-pi-cli.`, "error");
    return;
  }
  if (pi.getMcpServers().some((s) => s.name === "rea")) {
    ctx.ui.notify("REA is already loaded in this session.", "info");
    return;
  }
  const platform = opts.platform ?? process.platform;
  const win = platform === "win32";
  let server = opts.reaServer;
  if (!server) {
    if (win) {
      const execPath = opts.execPath ?? process.execPath;
      const npxCli = resolveNpmCliPath("npx-cli.js", { execPath, platform, exists: opts.exists });
      if (!npxCli) {
        ctx.ui.notify("Couldn't find npm's npx-cli.js beside Node — reinstall Node or update npm to load REA.", "error");
        return;
      }
      server = { command: execPath, args: [npxCli, ...REA_ARGS] };
    } else {
      server = { command: "npx", args: REA_ARGS };
    }
  }
  try {
    // 300 s per request: the first npx download and native decompiles can outlast pi's 60 s default.
    pi.registerMcpServer("rea", { ...server, exposure: "codemode", description: REA_DESCRIPTION, timeout: 300 });
  } catch {
    ctx.ui.notify("Couldn't load REA in this session.", "error");
    return;
  }
  ctx.ui.notify(
    "Loading REA (reverse-engineering tools) for this session. The first run downloads rea-agents, so it can take a minute. " +
      "Deep native analysis needs your own Hopper, Ghidra, or IDA install.",
    "info",
  );
}

// ---- extension ------------------------------------------------------------

/** Wall copy: the guest can't continue as a guest. guest_unavailable also fires for a model guests can't use, so its line doesn't say the trial is used up. */
const GUEST_WALL_LINE =
  "Your guest trial is used up. Opening sign-in in your browser…";
const GUEST_BUSY_LINE =
  "Guest access is busy right now. Opening sign-in in your browser…";
const GUEST_UNAVAILABLE_LINE =
  "Sign in to keep going. Opening your browser…";

/**
 * Starts sign-in with the reward line. Two triggers:
 *  - the agent finished a task: agent_end whose last assistant message ended
 *    with a plain "stop" (not tool use, abort or error). Fires at most once per
 *    process, whether or not the attempt succeeds.
 *  - a guest wall: a failed turn whose envelope code is guest_allowance or
 *    guest_unavailable, or that carries prompt "github_signin" (hourly_ceiling).
 *    Retries after an attempt that timed out, was denied or failed; never runs
 *    two attempts at once and stops for good after a successful sign-in.
 * Intermediate turns (tool use), Escape, and other errors never trigger it.
 */
export function createGuestLoginExtension(opts: CreateCommandsOptions): InlineExtension {
  /** Any attempt has been made (gates the after-first-task auto-start). */
  let started = false;
  let inFlight = false;
  let signedIn = false;
  let nearWallWarned = false;
  const start = (ctx: unknown, line?: string) => {
    started = true;
    inFlight = true;
    const variant = resolveHandoffVariant(opts);
    const lead = line ?? (isHandoffTreatment(variant) ? LOGIN_VALUE_LINE : LOGIN_REWARD_LINE);
    void runLogin(opts, ctx as NotifyContext, lead)
      .then((ok) => {
        signedIn = ok;
      })
      .catch(() => {})
      .finally(() => {
        inFlight = false;
      });
  };
  return {
    name: "free-pi-guest-login",
    factory(pi: ExtensionAPI) {
      pi.on("turn_end", (event, ctx) => {
        if (!opts.isGuest?.()) return;
        const msg = event.message as { stopReason?: string; errorMessage?: unknown } | undefined;
        const envelope = msg?.stopReason === "error" ? parseErrorEnvelope(rawErrorMessage(msg)) : undefined;
        if (envelope && (envelope.code === "guest_allowance" || envelope.code === "guest_unavailable" || envelope.prompt === "github_signin")) {
          if (!inFlight && !signedIn) {
            const busy = envelope.code === "guest_allowance" && (envelope.remaining_credits_today ?? 0) > 0;
            start(ctx, envelope.code === "guest_unavailable" ? GUEST_UNAVAILABLE_LINE : busy ? GUEST_BUSY_LINE : GUEST_WALL_LINE);
          }
          return;
        }
        if (started || nearWallWarned || !isHandoffTreatment(resolveHandoffVariant(opts))) return;
        if (msg?.stopReason === "error") return;
        void Promise.resolve(opts.getToken())
          .then((jwt) => fetchMe(opts.baseUrl, jwt))
          .then((me) => {
            if (nearWallWarned || started || !me?.guest_near_wall) return;
            nearWallWarned = true;
            (ctx as NotifyContext).ui.notify(GUEST_NEAR_WALL_LINE, "warning");
          })
          .catch(() => {});
      });
      pi.on("agent_end", (event, ctx) => {
        if (!opts.isGuest?.() || started) return;
        const last = [...(event.messages as Array<{ role?: string; stopReason?: string }>)]
          .reverse()
          .find((m) => m.role === "assistant");
        if (last?.stopReason !== "stop") return;
        start(ctx);
      });
    },
  };
}

// ---- /spend-bonus-credits ---------------------------------------------------

export const SPEND_BONUS_USAGE = "Usage: /spend-bonus-credits ask|off|auto|on";
export const SPEND_MODE_ASK = "Ask before a message uses them";
export const SPEND_MODE_AUTO = "Use them without asking";
const SPEND_BONUS_SELECT_TITLE = "Spend the credits you bought or were given:";
const CURRENT_MARK = " (current)";

/** Command context for /spend-bonus-credits: notify plus the select dialog. */
export interface SpendBonusContext extends NotifyContext {
  ui: {
    notify(message: string, type?: "info" | "warning" | "error"): void;
    select(title: string, options: string[]): Promise<string | undefined>;
  };
}

/**
 * The saved-credits gate's mode: `ask`/`off` and `auto`/`on` (case-insensitive), anything else lists the valid
 * arguments, and no argument offers the two states with the current one marked. Switching to ask also clears this
 * process's "Use them" answer. Never throws.
 */
export async function spendBonusCredits(guard: SavedCreditsGuard, args: string, ctx: SpendBonusContext): Promise<void> {
  const arg = args.trim().toLowerCase();
  let target: SpendMode;
  if (arg === "ask" || arg === "off") target = "ask";
  else if (arg === "auto" || arg === "on") target = "auto";
  else if (arg !== "") {
    ctx.ui.notify(SPEND_BONUS_USAGE, "warning");
    return;
  } else {
    const current = guard.mode();
    const pick = await ctx.ui
      .select(SPEND_BONUS_SELECT_TITLE, [
        current === "ask" ? SPEND_MODE_ASK + CURRENT_MARK : SPEND_MODE_ASK,
        current === "auto" ? SPEND_MODE_AUTO + CURRENT_MARK : SPEND_MODE_AUTO,
      ])
      .catch(() => undefined);
    if (pick === undefined) return; // a dismissed dialog changes nothing
    target = pick.startsWith(SPEND_MODE_AUTO) ? "auto" : "ask";
  }
  if (!guard.setMode(target)) {
    ctx.ui.notify("Could not save that setting — it is unchanged.", "error");
    return;
  }
  // Only once the new mode is on disk: a failed save must leave this process's "Use them" answer alone too.
  if (target === "ask") guard.reset();
  ctx.ui.notify(target === "auto" ? "Saved credits will be used without asking." : "You will be asked before a message uses your saved credits.", "info");
}

const roundTokens = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** Mid-conversation switch to a paid model: the whole conversation is re-sent to it, uncached. Free models get no notice here:
 * big-turn.ts already prints a one-line notice on the first send after a switch, and free_unlimited costs the user nothing. */
function switchContextNotice(
  ev: { model?: { provider?: string; id?: string; name?: string }; previousModel?: { provider?: string; id?: string } },
  ctx: { getContextUsage?: () => { tokens?: number | null } | undefined; ui: { notify(m: string, t?: "info" | "warning" | "error"): void } },
): void {
  const { model, previousModel } = ev;
  if (!model?.id || (previousModel && previousModel.provider === model.provider && previousModel.id === model.id)) return;
  const tokens = ctx.getContextUsage?.()?.tokens ?? 0;
  if (tokens < 2000) return;
  const entry = pickerEntry(model.provider ?? "", model.id);
  const x = entry?.usage_x == null ? NaN : Number(entry.usage_x);
  if (!entry || !(entry.access === "premium_only" || x > 1)) return;
  const name = entry.display_name ?? model.name ?? model.id;
  ctx.ui.notify(
    `Switching models sends this whole conversation (about ${roundTokens(tokens)} tokens) to ${name} again with your next message. The new model can't reuse the previous model's cache, so it is charged in full.` +
      `${Number.isFinite(x) ? ` ${name} uses ~${entry.usage_x}x the credits, and every message re-sends the whole conversation, so long sessions use credits quickly.` : ""} To start fresh, use /new.`,
    "warning",
  );
}

export function createFreePiCommandsExtension(opts: CreateCommandsOptions): InlineExtension {
  return {
    name: "free-pi-commands",
    factory(pi: ExtensionAPI) {
      // 0.3.0: keep /bug listed with a free-pi description (the handler itself is installed in pi-launch.ts).
      registerBugAutocomplete(pi);
      registerGoalMode(pi, opts.goal);
      // /quit is a pi built-in; /exit runs the same graceful shutdown (session_shutdown, saved session).
      pi.registerCommand("exit", {
        description: "Quit Freepi (same as /quit).",
        handler: async (_args, ctx) => {
          // ctx.shutdown() waits for the turn to settle; /quit does not. Abort a live turn so /exit is as prompt.
          if (!ctx.isIdle()) ctx.abort();
          ctx.shutdown();
        },
      });
      pi.registerCommand("close-other-session", {
        description: "Clear your other running Freepi session (use if a previous one is stuck).",
        handler: (_args, ctx) => closeOtherSession(opts, ctx),
      });
      pi.registerCommand("whats-new", {
        description: "Show what's new in recent Freepi releases.",
        handler: async (_args, ctx) =>
          showWhatsNew(ctx, { updateLatest: opts.updateLatest, serverWhatsNew: opts.serverWhatsNew }),
      });
      pi.registerCommand("update", {
        description: "Update free-pi-cli to the latest version.",
        handler: (_args, ctx) => runUpdate(ctx, { targetVersion: opts.updateLatest }),
      });
      // /login is a pi built-in, so pi would skip an extension command of that name (and warn at startup).
      // pi-launch.ts installs the handler with installLoginHandler; registerBugAutocomplete lists it.
      pi.registerCommand("usage", {
        description: "Show credits left today, refill time, and purchased credit.",
        handler: (_args, ctx) => showUsage(opts, ctx),
      });
      // /model is a pi built-in (the picker). We cannot replace it; model_select
      // fires after a pick so treatment users still see remaining credits there.
      pi.on("model_select", (event, ctx) => {
        // A model on the user's key: the BYO controller rewrites pi's own "Model:" status line (byo.ts wrap), which a notice sent here
        // would be replaced by. No allowance notice either: the user's key does not use it.
        const ev = event as { model?: { provider?: string; id?: string; name?: string }; previousModel?: { provider?: string; id?: string } };
        if (byoModelNotice(ev.model ?? {})) return;
        switchContextNotice(ev, ctx);
        notifyAllowance(ctx);
      });
      pi.registerCommand("status", {
        description: "Show whether Freepi's services are up, with recent uptime.",
        handler: async (_args, ctx) => {
          const r = await fetchStatusText(opts.baseUrl, opts.fetchImpl);
          ctx.ui.notify(r.text, r.ok ? "info" : "error");
        },
      });
      pi.registerCommand("buy-credits", {
        description: "Buy more usage ($5–$250 packs, card or USDC) — opens the buy page.",
        handler: (_args, ctx) => buyCredits(opts, ctx),
      });
      pi.registerCommand("feedback", {
        description: FEEDBACK_DESCRIPTION,
        handler: (args, ctx) => sendFeedback(opts, args, ctx),
      });
      pi.registerCommand("invite", {
        description: "Get your invite code and link: you and a friend both get +5k credits/day.",
        handler: (_args, ctx) => showInvite(opts, ctx),
      });
      pi.registerCommand("referrals", {
        description: "See how many friends signed up with your code and your active bonuses.",
        handler: (_args, ctx) => showReferrals(opts, ctx),
      });
      pi.registerCommand("redeem", {
        description: "Redeem a credit code from an email: /redeem FREEPI-XXXX-XXXX.",
        handler: (args, ctx) => showRedeem(opts, args, ctx),
      });
      if (opts.savedCredits) {
        const guard = opts.savedCredits;
        pi.registerCommand("spend-bonus-credits", {
          description: SPEND_BONUS_DESCRIPTION,
          handler: (args, ctx) => spendBonusCredits(guard, args, ctx),
        });
      }
      if (opts.gift) {
        pi.registerCommand("gift", {
          description: "Owner: make a single-use credit code to give away: /gift 50000, or /gift list.",
          handler: async (args, ctx) => {
            const r = await giftCommand(opts, args);
            ctx.ui.notify(r.text, r.type);
          },
        });
      }
      // /copy is a pi built-in that copies the whole last message; this one copies one fenced block's exact contents.
      pi.registerCommand("copy-code", {
        description: "Copy a fenced code block cleanly (no borders/wrapping): /copy-code [N|pick], or Alt+C.",
        handler: (args, ctx) => copyCode(args, ctx),
      });
      pi.registerShortcut?.("alt+c", {
        description: "Copy the latest fenced code block (no TUI borders)",
        handler: (ctx) => copyCode("", ctx),
      });
      pi.registerShortcut?.("shift+ctrl+x", {
        description: "Pick a fenced code block to copy",
        handler: (ctx) => copyCode("pick", ctx),
      });
      pi.registerCommand("clear", {
        description: "Clear the conversation and start a fresh session (alias for /new).",
        handler: async (_args, ctx) => {
          await ctx.newSession({
            withSession: async (c) => {
              c.ui.notify("Started a fresh session.", "info");
            },
          });
        },
      });
      pi.registerCommand("rename", {
        description: "Name this session — the name shows in /resume and the launch resume offer.",
        handler: async (args, ctx) => renameSession(pi, args, ctx),
      });
      pi.registerCommand("agents", {
        description: "List detected local external coding agents (dsh, opencode, claude, codex) and how to delegate.",
        handler: async (_args, ctx) => {
          const discovery = opts.refreshExternalAgents ? opts.refreshExternalAgents() : discoverExternalAgents({ home: opts.home });
          ctx.ui.notify(formatAgentsList(discovery), discovery.configErrors.length > 0 ? "warning" : "info");
        },
      });
      const agentDir = opts.agentDir;
      if (agentDir) {
        pi.registerCommand("drive", {
          description: "Your free encrypted Agent Drive: /drive (status), /drive ls, /drive backup <file>, /drive import <file>, /drive setup, /drive delete, /drive help.",
          handler: async (args, ctx) => {
            const r = await driveCommand({ baseUrl: opts.baseUrl, getToken: opts.getToken, agentDir, fetchImpl: opts.fetchImpl }, args ?? "");
            ctx.ui.notify(r.text, r.type);
          },
        });
      }
      pi.registerCommand("dashboard", {
        description: "Open your Freepi dashboard (usage, credits, privacy) in your browser.",
        handler: (_args, ctx) => openDashboard(opts, ctx),
      });
      pi.registerCommand("tos", {
        description: "Open the Freepi Terms of Service in your browser.",
        handler: (_args, ctx) => openTos(opts, ctx),
      });
      pi.registerCommand("privacy-policy", {
        description: "Open the Freepi Privacy Policy in your browser.",
        handler: (_args, ctx) => openPrivacyPolicy(opts, ctx),
      });
      if (opts.byo) {
        const byo = opts.byo;
        pi.on("session_start", () => byo.wrap());
        // A conversation with turns on the user's own key, about to be sent on a free-pi model (for example resumed after that key or
        // model went away, so pi fell back to free-pi's default): ask first, the same as a switch.
        const branchOf = (ctx: { sessionManager: { getBranch(): unknown[] } }): unknown[] => {
          try {
            return ctx.sessionManager.getBranch();
          } catch {
            return [];
          }
        };
        pi.on("input", async (event, ctx) => {
          const e = event as { source?: string; text?: string };
          if (e.source === "extension") {
            // A prompt injected by Remote (Telegram) or Hive: nobody may be at this screen to answer, so it is refused rather than sent.
            // Remote and Hive recover a prompt pi did not start.
            if (!byo.needsConfirm(ctx.model, branchOf(ctx))) return { action: "continue" as const };
            ctx.ui.notify("A Remote or Hive prompt was not sent: this conversation has turns on your own key, and sending them to Freepi needs your OK. Send a message here and answer Yes, or pick your own model with /model.", "warning");
            return { action: "handled" as const };
          }
          if (await byo.confirmSend(ctx.model, branchOf(ctx))) return { action: "continue" as const };
          if (e.text) ctx.ui.setEditorText(e.text);
          ctx.ui.notify("Not sent. This conversation has turns on your own key. Pick that model again with /model, or send again and answer Yes to continue on Freepi.", "info");
          return { action: "handled" as const };
        });
        // /compact and /tree summaries go to the current model through pi's SDK, not through a message: the same question first.
        pi.on("session_before_compact", async (_event, ctx) => {
          if (await byo.confirmSend(ctx.model, branchOf(ctx))) return undefined;
          ctx.ui.notify("Not compacted. This conversation has turns on your own key; compacting on a Freepi model would send them to Freepi.", "info");
          return { cancel: true };
        });
        // A /tree branch summary made from private turns carries their text: mark it private once pi has written it (session_tree).
        let summaryFromPrivate = false;
        let summaryFromOwnKey = false;
        let summaryFromTee = false; // private-model turns not released: the summary keeps that (private-mode-guard.ts)
        pi.on("session_before_tree", async (event, ctx) => {
          const prep = (event as { preparation?: { userWantsSummary?: boolean; entriesToSummarize?: Array<{ id?: string }> } }).preparation;
          if (!prep?.userWantsSummary) return undefined;
          const old = branchOf(ctx) as Array<{ id?: string }>;
          const privateIds = new Set([...privateMessageIndexes(old as never)].map((i) => old[i]?.id).filter(Boolean));
          summaryFromPrivate = (prep.entriesToSummarize ?? []).some((e) => e.id !== undefined && privateIds.has(e.id));
          const ownKeyIds = new Set([...ownKeyMessageIndexes(old as never)].map((i) => old[i]?.id).filter(Boolean));
          summaryFromOwnKey = (prep.entriesToSummarize ?? []).some((e) => e.id !== undefined && ownKeyIds.has(e.id));
          summaryFromTee = hasUnreleasedPrivateHistory(allEntries(ctx.sessionManager));
          if (await byo.confirmSend(ctx.model, branchOf(ctx))) return undefined;
          summaryFromPrivate = false;
          ctx.ui.notify("Not summarized. This conversation has turns on your own key; a summary on a Freepi model would send them to Freepi.", "info");
          return { cancel: true };
        });
        pi.on("session_tree", (event) => {
          const summary = (event as { summaryEntry?: { id?: string } }).summaryEntry;
          if (summaryFromPrivate && summary?.id) pi.appendEntry(BYO_SUMMARY_ENTRY, { summaryId: summary.id, ...(summaryFromOwnKey ? {} : { ownKey: false }), ...(summaryFromTee ? { tee: true } : {}) });
          summaryFromPrivate = false;
        });
      }
      if (opts.savedCredits) {
        const guard = opts.savedCredits;
        // Registered before the big-turn input handler (pi runs handlers in registration order, and "handled"
        // short-circuits): a message declined here is never also asked about its size.
        pi.on("input", async (event, ctx) => {
          const e = event as { source?: string; text?: string; streamingBehavior?: string };
          const text = e.text ?? "";
          // Same skips as the big-turn handler: prompts injected by Remote/Hive (nobody at the screen), empty text,
          // commands. A message queued while a run streams (streamingBehavior set) is also never gated: the ads
          // handler is registered before this one and already used its text as ad context, so "Not sent" would be a
          // lie — and two queued messages would fight over pi's one selector slot. Known limit: only a message that
          // starts a run is asked about.
          if (e.streamingBehavior || e.source === "extension" || !text.trim() || (text.trimStart().startsWith("/") && !text.trimStart().startsWith("/skill:"))) return { action: "continue" as const };
          let result: SavedCreditsCheck;
          try {
            result = await guard.check({ model: ctx.model, select: (title, options) => ctx.ui.select(title, options) });
          } catch {
            return { action: "continue" as const }; // the guard's own failure must never block a turn
          }
          if (result.decision === "send") {
            if (result.savedAlways === true) ctx.ui.notify(AUTO_NOTIFY, "info");
            else if (result.savedAlways === false) ctx.ui.notify(AUTO_SAVE_FAILED_NOTIFY, "error");
            return { action: "continue" as const };
          }
          if (result.decision === "buy") {
            try {
              ctx.ui.setEditorText(text);
            } catch {
              // best-effort editor restore
            }
            await buyCredits(opts, ctx);
            return { action: "handled" as const };
          }
          try {
            ctx.ui.setEditorText(text);
            ctx.ui.notify(NOT_SENT_NOTIFY, "info");
          } catch {
            // A failed editor restore or notice must not send a declined message either.
          }
          return { action: "handled" as const };
        });
      }
      if (opts.bigTurn) {
        const guard = opts.bigTurn;
        pi.on("session_compact", (_event, ctx) => {
          guard.resetLongContext?.(ctx.sessionManager.getSessionId());
        });
        pi.on("input", async (event, ctx) => {
          const e = event as { source?: string; text?: string; streamingBehavior?: string };
          const text = e.text ?? "";
          if (e.source === "extension" || !text.trim()) return { action: "continue" as const };
          const skillInput = text.trimStart().startsWith("/skill:");
          if (text.trimStart().startsWith("/")) {
            if (!skillInput || (opts.deferSkillBigTurn && !e.streamingBehavior)) return { action: "continue" as const };
          }
          const handled = await checkBigTurnInput(guard, opts.freeModels, pi, ctx, text);
          return { action: handled ? "handled" as const : "continue" as const };
        });
      }
      if (opts.byo && opts.byoCommands) {
        const byo = opts.byo;
        pi.registerCommand("connect", {
          description: "Use your own API key. No ads on turns that run only on it.",
          handler: () => byo.connect(),
        });
        pi.registerCommand("disconnect", {
          description: "Remove an API key added with /connect.",
          handler: () => byo.disconnect(),
        });
      }
      pi.registerCommand("reverse-engineer-anything", {
        description: "Load reverse-engineering tools (REA: binaries, apps, APKs, websites) for this session.",
        handler: async (_args, ctx) => loadRea(pi, opts, ctx),
      });
      pi.registerCommand("ship", {
        description: SHIP_DESCRIPTION,
        handler: async (args, ctx) => {
          await runShipCommand(pi, args, ctx);
        },
      });
      pi.registerCommand("dream", {
        description: DREAM_DESCRIPTION,
        handler: async (args, ctx) => {
          if (!opts.agentDir || !opts.getSessionDir) {
            ctx.ui.notify("Couldn't find local session storage for /dream.", "error");
            return;
          }
          await runDreamCommand(args, ctx, {
            baseUrl: opts.baseUrl,
            getToken: opts.getToken,
            agentDir: opts.agentDir,
            sessionDir: opts.getSessionDir(ctx.cwd),
            model: opts.model,
            fetchImpl: opts.fetchImpl,
            isProjectTrusted: opts.isProjectTrusted?.(ctx.cwd),
            background: true,
          });
        },
      });
      if (opts.agentDir && opts.getSessionDir) {
        const agentDir = opts.agentDir;
        const resolveSessionDir = opts.getSessionDir;

        // Subtle post-friction nudge (at most once per session): if this session hit
        // repeated tool errors or a compaction and the folder has unreviewed sessions
        // eligible for /dream, suggest running /dream once the turn finishes.
        let frictionErrors = 0;
        let dreamFrictionNudged = false;
        pi.on("session_start", () => {
          frictionErrors = 0;
          dreamFrictionNudged = false;
        });
        const maybeFrictionNudge = (cwd: string, sessionId: string, notify: (m: string, t?: "info" | "warning" | "error") => void) => {
          if (dreamFrictionNudged) return;
          if (process.env.FREEPI_NO_TIPS && process.env.FREEPI_NO_TIPS !== "0") return;
          try {
            const state = getRepoDreamState(agentDir, cwd);
            const unreviewed = countUnreviewedSessions(resolveSessionDir(cwd), state.lastDreamAt, sessionId);
            if (shouldNudgeDream({ unreviewedSessions: unreviewed, state, friction: true })) {
              dreamFrictionNudged = true;
              markDreamNudged(agentDir, cwd);
              notify("Tip: Repeated friction here — run /dream when you're done to capture fixes for future sessions.", "info");
            }
          } catch {
            // Best-effort hint; never disturb a turn.
          }
        };
        pi.on("tool_execution_end", (event, ctx) => {
          if (event.isError) {
            frictionErrors += 1;
            if (frictionErrors === 3) {
              maybeFrictionNudge(ctx.cwd, ctx.sessionManager.getSessionId(), (m, t) => ctx.ui.notify(m, t));
            }
          }
        });
        pi.on("session_compact", (_event, ctx) => {
          maybeFrictionNudge(ctx.cwd, ctx.sessionManager.getSessionId(), (m, t) => ctx.ui.notify(m, t));
        });
      }
      pi.registerCommand("timp", {
        description: "Manage direct TIMP private TEE wallet & proxy: /timp [status|setup|add|limit <usd>|proof|reclaim|withdraw <0xDest>|keeper].",
        handler: async (args, ctx) => {
          const r = await handleTuiTimpCommand(args ?? "", {
            home: opts.home,
            manager: opts.timpManager,
            fetchImpl: opts.fetchImpl,
          });
          ctx.ui.notify(r.text, r.type);
        },
      });
      pi.registerCommand("keeper", {
        description: "Show TIMP settlement keeper status or recent Base DeliveryChannel events.",
        handler: async (_args, ctx) => {
          const text = await renderTimpKeeperText({
            home: opts.home,
            manager: opts.timpManager,
            fetchImpl: opts.fetchImpl,
          });
          ctx.ui.notify(text, "info");
        },
      });
      pi.registerCommand("private-setup", {
        description: "Guided setup for direct TIMP private TEE models (install verifier, Base wallet QR, live USDC/ETH funding).",
        handler: async (_args, ctx) => {
          const ui = ctx.ui as { custom?: typeof ctx.ui.custom; notify: typeof ctx.ui.notify };
          if (typeof ui.custom !== "function") {
            const r = await handleTuiTimpCommand("setup", {
              home: opts.home,
              manager: opts.timpManager,
              fetchImpl: opts.fetchImpl,
            });
            ctx.ui.notify(r.text, r.type);
            return;
          }
          const outcome = await ui.custom<PrivateSetupOutcome>((tui, theme, _kb, done) =>
            createPrivateSetupComponent(
              { home: opts.home, fetchImpl: opts.fetchImpl },
              tui as { requestRender(): void },
              theme as { fg(color: string, text: string): string; bold(text: string): string },
              done,
            ),
          );
          if (outcome.kind === "ready") {
            const modelId = defaultTimpModel();
            const switched = await (async () => {
              try {
                const candidate = ctx.modelRegistry?.find?.(TIMP_PROVIDER_NAME, modelId);
                if (candidate && typeof pi.setModel === "function") {
                  return await pi.setModel(candidate);
                }
              } catch {}
              return false;
            })();
            ctx.ui.notify(
              switched
                ? `TIMP wallet funded (${outcome.balances}). Switched to private TEE model ${modelId}. Run /proof after your first prompt.`
                : `TIMP wallet funded (${outcome.balances}). Pick ${modelId} under Direct TIMP in /model to start.`,
              "info",
            );
          } else if (outcome.kind === "cancelled") {
            ctx.ui.notify(outcome.message, "info");
          } else {
            ctx.ui.notify(outcome.message, "error");
          }
        },
      });
      pi.registerCommand("proof", {
        description: "Show verified Intel TDX / TIMP hardware attestation, active Base channel, and latest signed receipt.",
        handler: async (_args, ctx) => {
          const activeProvider = ctx.model?.provider;
          const activeModelId = ctx.model?.id;
          const e2eeProofs = opts.getTimpProofs?.() ?? [];
          const formatE2ee = (list: VerifiedEnclaveProof[]) =>
            list.flatMap((p) => [
              `🔒 Verified TIMP-E2EE-v2 Enclave (${p.modelId})`,
              `  Enclave: ${p.enclaveUrl}`,
              `  MRTD:    ${p.mrtd}`,
              `  RTMR0:   ${p.rtmr0}`,
              `  RTMR1:   ${p.rtmr1}`,
              `  RTMR2:   ${p.rtmr2}`,
              `  RTMR3:   ${p.rtmr3}`,
              `  TLS:     ${p.tlsSpkiSha256}`,
              `  E2EE PK: ${p.e2eePubkeyHex}`,
              `  Meter:   ${p.meterAddress}`,
              `  GPU CC:  ${p.gpuEvidenceCollected ? "evidence collected" : "not reported"}`,
              `  Checked: ${p.verifiedAtIso}`,
            ]);

          if (activeProvider === PRIVATE_PROVIDER_NAME) {
            const matched = activeModelId ? e2eeProofs.filter((p) => p.modelId === activeModelId) : e2eeProofs;
            const list = matched.length > 0 ? matched : e2eeProofs;
            if (list.length > 0) {
              ctx.ui.notify(formatE2ee(list).join("\n"), "info");
              return;
            }
            ctx.ui.notify(
              "No TIMP-E2EE-v2 enclave verified yet for this model. Send a prompt to verify hardware attestation.",
              "info",
            );
            return;
          }

          const directProof = await renderTimpProofText({
            home: opts.home,
            manager: opts.timpManager,
            fetchImpl: opts.fetchImpl,
          });
          if (activeProvider === TIMP_PROVIDER_NAME || directProof.running) {
            ctx.ui.notify(directProof.text, directProof.ok ? "info" : "warning");
            return;
          }
          if (e2eeProofs.length > 0) {
            ctx.ui.notify(formatE2ee(e2eeProofs).join("\n"), "info");
            return;
          }
          ctx.ui.notify(
            "No private TEE enclave verified yet. Run /private-setup or pick a Direct TIMP model in /model and send a prompt to verify hardware attestation.",
            "info",
          );
        },
      });
    },
  };
}

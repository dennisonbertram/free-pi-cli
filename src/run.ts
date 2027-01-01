import {
  fetchMe,
  type MeSnapshot,
  GuestUnavailableError,
  LoginDeniedError,
  LoginTimeoutError,
  startGuestSession,
  submitUserConsent,
  UnauthorizedError,
  UpgradeRequiredError,
} from "./auth-flow";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { getAttributionPath, loadAttribution, mergeAttribution, saveAttribution } from "./attribution";
import { parseAttributionFlags, parseImportFlag, parseModelFlag, parseRedeemFlag } from "./cli-args";
import { redeemCode } from "./redeem-tool";
import { applyStartModel } from "./default-model";
import { splitCatalogModels } from "./provider";
import type { ImportSource } from "./import-sessions";
import { findLatestSession, getSessionDir, privateModelsFor } from "./pi-launch";
import {
  isRecentSession,
  parseResumeFlags,
  promptResumeInteractive,
  readOneKeypress,
  recentHoursFromEnv,
  RESUME_ON_LAUNCH_EXPERIMENT,
  type RecentSession,
} from "./resume-on-launch";
import { CredentialsChangedError, loadCredentials, normalizeOrigin, saveJwt, type StoredCredentials } from "./credentials";
import { DEFAULT_BASE_URL } from "./env";
import { reportExperiment } from "./experiment-telemetry";
import { redactSecrets } from "./import-sessions";
import { sourceAskedPath } from "./source-question";
import { CONSENT_VERSION, hasCurrentConsentReceipt, NON_INTERACTIVE_CONSENT_TEXT, REPROMPT_CONSENT_TEXT, saveConsentReceipt } from "./consent";
import { parsePrintRequest } from "./print-args";
import { isHeadlessResult, readStdinPrompt, type HeadlessResult } from "./print-mode";
import { emphasize, runLoginAuto, signedInLine, GUEST_REFUSAL_LINE, LOGIN_DENIED_LINE, LOGIN_REWARD_LINE, LOGIN_TIMEOUT_LINE } from "./login-ux";
import { formatGuestBonusBox, isHandoffTreatment, LOGIN_VALUE_LINE } from "./guest-handoff";
import { clearPendingLogin, FINISH_SIGNIN_LINE, loadPendingLogin } from "./pending-login";
import { FIRST_TASK_EXPERIMENT, introSkipped, showFirstTaskHint, showIntro } from "./onboarding";
import {
  formatStarterMenu,
  getStarterMarkerPath,
  parseStarterKey,
  starterChoices,
  starterShownBefore,
  STARTER_EXPERIMENT,
} from "./starter";
import { SWITCH_IN_EXPERIMENT } from "./switch-in";
import type { ToolVideoModel } from "@freepi/shared";
import type { LaunchOptions } from "./pi-launch";
import {
  argvWithSession,
  isUpdateResumeHandoffExit,
  UPDATE_RESUME_ATTEMPTED_ENV,
  UPDATE_RESUME_ON_426,
  type UpdateResumeEvent,
  type UpdateResumeFallbackReason,
  type UpdateResumeState,
} from "./update-resume-on-426";
import type { BackgroundUpdateStatus, SelfUpdateOutcome } from "./self-update";
import type { ClientVersionCheck } from "./update-check";
import { STALE_LIST_NOTE, withModelListFallback } from "./model-list-cache";
import { blockUpdateMessage, type InstallMethod } from "./update-message";
import { CLI_VERSION } from "./version";
import {
  formatWhatsNewCard,
  markUpdateWhatsNewSeen,
  maybeWhatsNewSpec,
  shouldOfferUpdateWhatsNew,
  whatsNewForUpdate,
  type WhatsNewCardSpec,
} from "./whats-new";
import {
  fetchRefillStats,
  refillStatsFromMe,
  formatCreditsBackNudge,
  formatExitRefillCard,
  reportRefillCardShown,
  sessionFromStats,
  type RefillCardSession,
} from "./refill-card";
import { allowanceLine, updateAllowanceCache } from "./allowance-counter";
import { formatStreakGreeting } from "./streak-greeting";
import { readSecretShield, writeSecretShield } from "./cli-config";
import { getConfigPath, getSecretVaultPath } from "./paths";
import { SecretShield } from "./secret-shield";
import { SecretVault } from "./secret-vault";

export interface RunDeps {
  baseUrl: string;
  agentDir: string;
  credentialsPath: string;
  /** Shows the consent screen, returns true on accept. */
  promptConsent: (text?: string) => Promise<boolean>;
  /** Best-effort browser open; must never throw. May return (or resolve) false when the open failed. */
  openBrowser: (url: string) => unknown;
  sleep: (ms: number) => Promise<void>;
  launchPi: (opts: LaunchOptions) => Promise<string | void | HeadlessResult>;
  log: (message: string) => void;
  /**
   * Startup update check. Injectable so tests can stub it, mirroring
   * `launchPi`. Called only after the consent gate below has resolved — see
   * `run()`'s comment for why the ordering matters.
   */
  checkClientVersion: (baseUrl: string, cliVersion: string, jwt?: string | null) => Promise<ClientVersionCheck>;
  /**
   * Resume-on-launch seams. Defaults use the real pi session store and a
   * one-keypress TTY prompt. Tests inject these so they never touch a TTY.
   */
  findLatestSession?: (cwd: string, agentDir: string) => Promise<RecentSession | undefined>;
  promptResume?: (session: RecentSession) => Promise<boolean | "aborted">;
  reportResumeExposure?: (event: "offer_shown" | "offer_accepted") => void;
  /** Returning-guest startup prompt. Test seam; default reads one key (Enter = sign in, Esc = stay a guest). */
  promptGuestSignin?: () => Promise<"signin" | "guest" | "aborted">;
  /** Pre-update "What's new" prompt when a newer CLI version is available. Test seam; default reads one key. */
  promptUpdateWhatsNew?: (opts: { latest: string; card: string }) => Promise<"update" | "continue" | "aborted">;
  /** Non-blocking background self-update for soft ("notice") updates. When wired, avoids blocking CLI startup. */
  startBackgroundSelfUpdate?: (latest: string) => Promise<BackgroundUpdateStatus>;
  /** retain.first_task: called once when the first-run hint is shown. Test seam; default pings /telemetry/experiment. */
  reportFirstTaskExposure?: () => void;
  /** first_session_starter: one-key read and event report. Test seams; defaults read raw stdin and ping /telemetry/experiment. */
  askStarterKey?: () => Promise<string>;
  reportStarterEvent?: (event: "starter_shown" | "starter_picked") => void;
  /**
   * switch_in: treatment-only first-launch offer. Returns the handoff, "aborted", or undefined.
   * Absent in tests that do not cover the offer.
   */
  prepareSwitchIn?: (req: { jwt: string; model?: string }) => Promise<string | "aborted" | "declined" | undefined>;
  stdinIsTTY?: boolean;
  /** Environment and platform used to decide whether a browser sign-in is possible. Default: the process's. */
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  now?: () => Date;
  /**
   * In-place self-update, tried when checkClientVersion reports
   * "notice" or "block". Injectable (like checkClientVersion) so every gate
   * is unit-tested with zero real npm calls — see self-update.ts.
   */
  maybeSelfUpdate: (action: "notice" | "block", latest: string | undefined) => Promise<SelfUpdateOutcome>;
  /**
   * Required-update relaunch (see relaunch.ts): re-runs the CLI as the exact
   * npm version the server reported. Resolves to the child's exit code, or
   * undefined when it did not (or could not) relaunch. Optional; absent = the
   * manual message.
   */
  relaunchLatest?: (
    latest: string | undefined,
    onSkip?: (message: string) => void,
    opts?: { argv?: readonly string[]; extraEnv?: Record<string, string> },
  ) => Promise<number | undefined>;
  /**
   * How this copy of the CLI was launched ("npx" | "global" | "unknown"), which
   * picks the update command in the manual block message. Absent = unknown.
   */
  installMethod?: () => InstallMethod;
  /**
   * Starts Gravity's pixel in the background and returns the context getter for
   * the ads extension. Called only once the user has accepted the current
   * consent version (which discloses it). Must not block; run() swallows throws.
   */
  startGravityPixel?: (jwt: string) => (() => string | undefined) | undefined;
  /**
   * `--import`: builds the first message from another agent's session in this folder (it asks the
   * user to confirm and prints its own lines). Undefined = start normally. Absent in tests.
   */
  prepareImport?: (req: { source?: ImportSource; jwt: string; model?: string }) => Promise<string | undefined>;
  /** One startup line offering /import; `latestFreePi` is free-pi's own newest session here. Absent in tests. */
  importHint?: (latestFreePi: Date | undefined) => Promise<string | undefined>;
  /** A random tip line for this launch, or undefined (see tips.ts). Absent in tests. */
  startupTip?: (o: { importAvailable: boolean }) => string | undefined;
  /** Whether a Claude Code, Codex or OpenCode session exists for this folder (lets the tip mention /import). */
  hasImportableSession?: () => Promise<boolean>;
  /** Optional video catalog prefetch (started in parallel with resume/trust prompts to avoid a post-prompt RTT). */
  fetchVideoCatalog?: (baseUrl: string, jwt: string) => Promise<ToolVideoModel[]>;
  /** First-launch interactive Secret Shield prompt. Injected by main.ts when stdin/stdout are TTY; absent in tests. */
  promptSecretShield?: () => Promise<"enable" | "disable" | "aborted">;
  /** Optional path override for ~/.free-pi/config.json (used in tests). */
  configPath?: string;
  /** Test seam for reading the prompt piped to `-p -`. */
  readStdinPrompt?: () => Promise<string>;
  /**
   * Subscribe to SIGTERM/SIGHUP for the 426 handoff abort. Returns unsubscribe.
   * Default: process prependListener. Tests inject a bus — never emit SIGTERM on
   * the bun test process (that fires every other file's listeners).
   */
  observeTerminateSignals?: (handler: () => void) => () => void;
}

function defaultObserveTerminateSignals(handler: () => void): () => void {
  process.prependListener("SIGTERM", handler);
  if (process.platform !== "win32") process.prependListener("SIGHUP", handler);
  return () => {
    process.removeListener("SIGTERM", handler);
    if (process.platform !== "win32") process.removeListener("SIGHUP", handler);
  };
}

/** True = this hijack handled the exit (do not call the previous process.exit). */
type ProcessExitHijack = (code: number) => boolean;

let processExitHijackInstalled = false;
let processExitHijackUnderlying: typeof process.exit | undefined;
const processExitHijackStack: ProcessExitHijack[] = [];

/**
 * bun test runs files in parallel and they share one `process.exit`. Nested
 * `run()` calls must not restore a stale original over another file's hijack.
 * Walk the stack from the top; the first handler that returns true wins.
 */
function pushProcessExitHijack(handler: ProcessExitHijack): () => void {
  if (!processExitHijackInstalled) {
    processExitHijackUnderlying = process.exit.bind(process);
    processExitHijackInstalled = true;
    process.exit = ((code?: number) => {
      const n = code ?? 0;
      for (let i = processExitHijackStack.length - 1; i >= 0; i--) {
        if (processExitHijackStack[i]!(n)) return undefined as never;
      }
      return processExitHijackUnderlying!(n);
    }) as typeof process.exit;
  }
  processExitHijackStack.push(handler);
  return () => {
    const i = processExitHijackStack.lastIndexOf(handler);
    if (i >= 0) processExitHijackStack.splice(i, 1);
    if (processExitHijackStack.length === 0 && processExitHijackInstalled) {
      if (processExitHijackUnderlying) process.exit = processExitHijackUnderlying;
      processExitHijackInstalled = false;
      processExitHijackUnderlying = undefined;
    }
  };
}

async function resolveAttribution(agentDir: string, argv: readonly string[]) {
  const flags = parseAttributionFlags(argv);
  if (flags.error) return { error: flags.error };
  const fromFlags = { referral_code: flags.referralCode, signup_src: flags.signupSrc };
  const stored = await loadAttribution(getAttributionPath(agentDir));
  // First touch wins: what is already stored beats a newer flag or env value.
  const merged = mergeAttribution(stored, fromFlags);
  await saveAttribution(getAttributionPath(agentDir), merged);
  return { attribution: merged };
}

export const GUEST_SIGNIN_PROMPT = `You're using Freepi as a guest. ${LOGIN_REWARD_LINE}\nPress Enter to sign in, or Esc to keep going as a guest.`;

/** Enter = sign in, a bare Esc = stay a guest, Ctrl-C = abort. Anything else (arrow keys, letters) is ignored. */
export function parseGuestSigninKey(raw: string): "signin" | "guest" | "aborted" | undefined {
  if (raw === "\r" || raw === "\n") return "signin";
  if (raw === "\x1b") return "guest";
  if (raw === "\x03") return "aborted";
  return undefined;
}

/** U/Y = update & start on the new version now, Enter/Esc/N = start right away on current version, Ctrl-C = abort. */
export function parseUpdateOfferKey(raw: string): "update" | "continue" | "aborted" | undefined {
  if (raw === "u" || raw === "U" || raw === "y" || raw === "Y") return "update";
  if (raw === "\r" || raw === "\n" || raw === "\x1b" || raw === "n" || raw === "N") return "continue";
  if (raw === "\x03") return "aborted";
  return undefined;
}

async function promptGuestSigninInteractive(): Promise<"signin" | "guest" | "aborted"> {
  let prompt = `\n${GUEST_SIGNIN_PROMPT}\n`;
  for (;;) {
    const choice = parseGuestSigninKey(await readOneKeypress(prompt));
    prompt = "";
    if (choice) return choice;
  }
}

export { parseSourceAnswer } from "./source-question";

/**
 * What a rejected stored token was, read from its (unverified) payload. Only a
 * hint for choosing the sign-in prompt: any decode failure is "unknown".
 */
function storedTokenKind(jwt: string): "guest" | "github" | "unknown" {
  try {
    const claims = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8")) as unknown;
    if (typeof claims !== "object" || claims === null) return "unknown";
    return (claims as { guest?: unknown }).guest === true ? "guest" : "github";
  } catch {
    return "unknown";
  }
}

/** Runs the login (browser sign-in, or the device code as fallback), stores the JWT. */
async function loginFlow(
  deps: RunDeps,
  argv: readonly string[],
  priorJwt: string | null = null,
  onlyIfMissing = true,
  /** Expired credentials kept on disk during the sign-in; replaced only once the new token exists. */
  replace?: StoredCredentials,
): Promise<string> {
  const resolved = await resolveAttribution(deps.agentDir, argv);
  if ("error" in resolved && resolved.error) {
    throw new Error(resolved.error);
  }
  // A timeout or cancel is thrown to the caller, which says one calm line (the in-TUI "/login" hint
  // would be wrong here: the TUI does not exist yet).
  const token = await runLoginAuto(
    {
      baseUrl: deps.baseUrl,
      openBrowser: deps.openBrowser,
      sleep: deps.sleep,
      log: deps.log,
      jwt: priorJwt,
      credentialsPath: deps.credentialsPath,
      boxed: true,
    },
    resolved.attribution ?? {},
    { forceDevice: argv.includes("--device-login"), env: deps.env, platform: deps.platform },
  );
  // A re-sign-in after an expiry replaces the file only if it still holds the expired token; everything else keeps onlyIfMissing.
  await saveJwt(deps.credentialsPath, token, replace ? { issuer: deps.baseUrl, replaceToken: replace.token } : { issuer: deps.baseUrl, onlyIfMissing });
  // The "one step to finish signing in" marker retires on any successful sign-in — best-effort, and
  // only after the credential is on disk, so a removal failure can never discard the new token.
  await clearPendingLogin(deps.credentialsPath).catch(() => {});
  const me = await fetchMe(deps.baseUrl, token).catch(() => null);
  deps.log(signedInLine(me?.handle));
  return token;
}

export const SIGNIN_UNFINISHED_LINE = "Sign-in didn't finish. Run npx -y free-pi-cli@latest again when you're ready.";
export const SIGNIN_NEEDS_TERMINAL_LINE =
  "Your Freepi sign-in has expired and this run can't prompt. Run Freepi interactively to sign in.";
export const PRINT_NEEDS_SIGNIN_LINE =
  "Not signed in. Run `npx -y free-pi-cli@latest` in a terminal once to sign in; then -p/--print works.";

/** Pre-TUI end of a sign-in the user cancelled or let time out. */
function loginEndLine(err: unknown): string {
  return err instanceof LoginDeniedError ? LOGIN_DENIED_LINE : LOGIN_TIMEOUT_LINE;
}
export const SIGNIN_EXPIRED_LINE = `Your Freepi sign-in has expired. ${LOGIN_REWARD_LINE}`;
export const DECLINED_CALM_LINE = "OK, Freepi won't start. Run it again if you change your mind.";

function validateSessionId(value: string): string | undefined {
  try {
    // The public SDK entry point does not re-export assertValidSessionId in
    // 0.84.2, but SessionManager's public constructor invokes that exact SDK
    // validator. In-memory keeps this validation side-effect free.
    SessionManager.inMemory(process.cwd(), { id: value });
    return undefined;
  } catch (err) {
    return `Invalid --session value: ${err instanceof Error ? err.message : String(err)}`;
  }
}

function reportResumeExposure(
  deps: RunDeps,
  jwt: string,
  event: "offer_shown" | "offer_accepted",
  experiment: string = RESUME_ON_LAUNCH_EXPERIMENT,
): void {
  if (experiment === RESUME_ON_LAUNCH_EXPERIMENT && deps.reportResumeExposure) {
    deps.reportResumeExposure(event);
    return;
  }
  if (experiment === FIRST_TASK_EXPERIMENT && deps.reportFirstTaskExposure) {
    deps.reportFirstTaskExposure();
    return;
  }
  reportExperiment({ baseUrl: deps.baseUrl, jwt, experiment, event });
}

function reportStarterEvent(deps: RunDeps, jwt: string, event: "starter_shown" | "starter_picked"): void {
  reportExperiment({ baseUrl: deps.baseUrl, jwt, experiment: STARTER_EXPERIMENT, event });
}

function reportUpdateResume(
  deps: RunDeps,
  jwt: string,
  event: UpdateResumeEvent,
  reason?: UpdateResumeFallbackReason,
): void {
  reportExperiment({
    baseUrl: deps.baseUrl,
    jwt,
    experiment: UPDATE_RESUME_ON_426,
    event,
    ...(reason ? { extra: { reason } } : {}),
  });
}

function startBackgroundUpdate(deps: RunDeps, version: string) {
  return deps.startBackgroundSelfUpdate?.(version)
    .then((status) => ({ version, status }))
    .catch(() => ({ version, status: "failed" as const }));
}

async function tryRelaunch(
  deps: RunDeps,
  target: string | undefined,
  options?: Parameters<NonNullable<RunDeps["relaunchLatest"]>>[2],
) {
  let skipMessage: string | undefined;
  const relaunched = await deps.relaunchLatest?.(target, (message) => { skipMessage = message; }, options);
  return { relaunched, skipMessage };
}

async function relaunchAfterUpgradeRequired(
  deps: RunDeps,
  jwt: string,
  argv: readonly string[],
  versionCheck: ClientVersionCheck,
  updateResume: UpdateResumeState,
): Promise<number> {
  const sessionId = updateResume.requested?.sessionId;
  if (!sessionId) return 1;
  const target = updateResume.latest ?? versionCheck.latest;
  const manualFallback = (skipMessage?: string) =>
    skipMessage ??
    blockUpdateMessage({
      running: CLI_VERSION,
      required: versionCheck.min,
      latest: target,
      method: deps.installMethod?.() ?? "unknown",
      autoUpdatedTo: (deps.env ?? process.env).FREEPI_AUTO_UPDATED,
    });
  reportUpdateResume(deps, jwt, "relaunch_attempted");
  const selfOutcome = await deps.maybeSelfUpdate("block", target);
  if (selfOutcome === "backed-off") {
    reportUpdateResume(deps, jwt, "relaunch_fallback", "npm_unhealthy");
    deps.log(manualFallback());
    return 1;
  }
  const { relaunched, skipMessage } = await tryRelaunch(deps, target, {
    argv: argvWithSession(argv, sessionId),
    extraEnv: { [UPDATE_RESUME_ATTEMPTED_ENV]: "1" },
  });
  if (relaunched !== undefined) return relaunched;
  reportUpdateResume(deps, jwt, "relaunch_fallback", skipMessage ? "npm_unhealthy" : "spawn_error");
  deps.log(manualFallback(skipMessage));
  return 1;
}

async function handleStartupUpgradeRequired(
  deps: RunDeps,
  jwt: string | null,
  versionCheck: ClientVersionCheck,
  canPrompt: boolean,
): Promise<number> {
  const refreshed = await deps.checkClientVersion(deps.baseUrl, CLI_VERSION, jwt).catch(() => versionCheck);
  const blocked: ClientVersionCheck = {
    ...refreshed,
    action: "block",
    latest: refreshed.latest ?? versionCheck.latest,
    min: refreshed.min ?? versionCheck.min,
  };
  const handled = await handleVersionAction(deps, blocked, { canPrompt });
  return handled.code ?? 1;
}

async function defaultFindLatestSession(cwd: string, agentDir: string): Promise<RecentSession | undefined> {
  return findLatestSession(cwd, getSessionDir(cwd, agentDir));
}

/**
 * Acts on a non-"ok" version check: try the in-place self-update first, then
 * fall back to the notice / hard-stop text. Returns an exit code when the run
 * must end here, and `updateLatest` when only a banner is wanted.
 */
async function handleVersionAction(
  deps: RunDeps,
  versionCheck: ClientVersionCheck,
  opts: { canPrompt?: boolean } = {},
): Promise<{
  code?: number;
  updateLatest?: string;
  updateOfferSpec?: { latest: string; card: string; spec: WhatsNewCardSpec };
  /** Deferred until startup finishes and the final account is known (avoids competing installs). */
  backgroundUpdateLatest?: string;
}> {
  if (versionCheck.action === "notice" && versionCheck.latest) {
    const latest = versionCheck.latest;
    const offerEntries = whatsNewForUpdate(CLI_VERSION, latest, versionCheck.whatsNew);
    const shouldOffer =
      Boolean(opts.canPrompt) &&
      (Boolean(deps.promptUpdateWhatsNew) || Boolean(deps.startBackgroundSelfUpdate)) &&
      shouldOfferUpdateWhatsNew(latest, deps.agentDir);

    if (shouldOffer) {
      const spec: WhatsNewCardSpec = {
        title: `What's new in Freepi ${latest}`,
        subtitle: `You're on ${CLI_VERSION} — update now or keep working.`,
        entries:
          offerEntries.length > 0
            ? offerEntries
            : [{ version: latest, highlights: [`Freepi ${latest} is available now.`] }],
      };
      const card = formatWhatsNewCard(spec);
      // Shown inside the TUI once it loads — never printed before launch.
      // Marked seen inside header.ts when actually presented so an aborted startup never consumes it.
      return { updateLatest: latest, updateOfferSpec: { latest, card, spec } };
    }

    // Non-blocking path: defer staging until startup finishes and the final account is known.
    if (deps.startBackgroundSelfUpdate) {
      return { updateLatest: latest, backgroundUpdateLatest: latest };
    }
  }

  const outcome = await deps.maybeSelfUpdate(versionCheck.action as "notice" | "block", versionCheck.latest);
  if (outcome === "updated-exit") {
    // The update is installed; run the user's command through the same
    // hardened npx relaunch a required update uses (issue #1211) instead of
    // exiting for a manual re-run. Only when that cannot run (no dep wired,
    // or npm beside node missing/broken) do we fall back to telling them.
    const relaunched = await deps.relaunchLatest?.(versionCheck.latest);
    if (relaunched !== undefined) return { code: relaunched };
    deps.log("re-run free-pi-cli to use the update");
    // The update landed but the new CLI did not start, so the user's command
    // never ran — this launch cannot report success (issue #1211).
    return { code: 1 };
  }
  const manualMessage = () =>
    blockUpdateMessage({
      running: CLI_VERSION,
      required: versionCheck.min,
      latest: versionCheck.latest,
      method: deps.installMethod?.() ?? "unknown",
      autoUpdatedTo: (deps.env ?? process.env).FREEPI_AUTO_UPDATED,
    });
  if (outcome === "backed-off") {
    // A self-update to this version already failed inside the 24 h backoff;
    // spawning npx again on every launch just costs the wait (issue #1211).
    deps.log(manualMessage());
    return { code: 1 };
  }
  if (outcome === "blocked") {
    // Auto-running npx is safe only with the hardening in relaunch.ts. This
    // runs before pi's folder-trust prompt, so: the running node is spawned
    // directly on npm's npx-cli.js (no launcher, no shell, no PATH lookup of
    // node), from the home folder (not the project, whose .npmrc/local bins
    // could hijack it), with npm_*/NODE_OPTIONS/NODE_PATH removed, PATH
    // rebuilt without project or node_modules/.bin entries, and only for an
    // exact semver version from the server. The original folder is passed
    // back in FREEPI_RELAUNCH_CWD. If any of that cannot be satisfied we fall
    // back to the manual message below.
    const { relaunched, skipMessage } = await tryRelaunch(deps, versionCheck.latest);
    if (relaunched !== undefined) return { code: relaunched };
    deps.log(skipMessage ?? manualMessage());
    return { code: 1 };
  }
  // Carried into the session header as a boxed "Update Available" banner
  // (header.ts) rather than a log line the TUI immediately scrolls past —
  // this is free-pi's replacement for pi's own suppressed banner.
  // "updated-continue": self-update already logged its own line; proceed.
  return outcome === "notice" ? { updateLatest: versionCheck.latest } : {};
}

/** The one guest sign-in message, shown under the header on every guest start. */
function guestTrialNote(variant: "control" | "treatment" | undefined): string {
  return isHandoffTreatment(variant)
    ? `\nYou're on a short guest trial — ads pay for it. ${LOGIN_VALUE_LINE}\n`
    : "\nYou're on a short guest trial — ads pay for it. Sign in anytime (/login). GitHub recommended: accounts with GitHub history get the larger daily allowance.\n";
}

/** Orchestrates first-run consent, login, token validation, and pi launch. Returns the process exit code. */
/** The `iss` claim of a JWT (not verified: it only decides which origin a legacy credential belongs to), as an origin. */
function tokenIssuer(token: string): string | undefined {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { iss?: unknown };
    return typeof payload.iss === "string" ? normalizeOrigin(payload.iss) : undefined;
  } catch {
    return undefined;
  }
}

/** Record the issuer on a legacy credential, only if the file still holds that same token without an issuer (a newer sign-in wins). */
async function stampIssuer(credentialsPath: string, token: string, issuer: string): Promise<void> {
  const current = await loadCredentials(credentialsPath);
  if (!current || current.token !== token || current.issuer !== undefined) return;
  await saveJwt(credentialsPath, token, { issuer, replaceToken: token }); // under the lock: never over a newer sign-in or a logout
}

export async function run(deps: RunDeps, argv: readonly string[] = process.argv): Promise<number> {
  const printRequest = parsePrintRequest(argv);
  if (printRequest.error) {
    deps.log(printRequest.error);
    return 1;
  }
  let printPrompt: string | undefined;
  if (printRequest.requested) {
    const fromStdin = printRequest.prompt === "-";
    printPrompt = fromStdin
      ? await (deps.readStdinPrompt ?? readStdinPrompt)().then((text) => text.trim())
      : printRequest.prompt;
    if (!printPrompt) {
      deps.log(fromStdin ? "No prompt on stdin." : "Prompt is empty.");
      return 1;
    }
  }
  const resumeFlags = parseResumeFlags(argv);
  if (resumeFlags.sessionError) {
    deps.log(resumeFlags.sessionError);
    return 1;
  }
  if (resumeFlags.session) {
    const invalid = validateSessionId(resumeFlags.session);
    if (invalid) {
      deps.log(invalid);
      return 1;
    }
  }

  const pending = await loadPendingLogin(deps.credentialsPath);
  if (pending) deps.log(`\n${FINISH_SIGNIN_LINE}\n`);

  let stored = await loadCredentials(deps.credentialsPath).catch((err) => {
    const reason = err instanceof Error ? err.message : String(err);
    deps.log(`Couldn't read ${deps.credentialsPath}: ${reason}. Resolve the file error and run Freepi again.`);
    return undefined;
  });
  if (stored === undefined) return 1;
  const startupOrigin = normalizeOrigin(deps.baseUrl);
  // Every credential saved by 0.6.23 or earlier is {"token": ...} with no issuer. The token's own iss
  // claim decides where it belongs: a foreign iss means the credential was minted by another server —
  // the issuer check below then exits before any request, so the token is never sent to production or
  // stamped as production. Only a token with no usable iss claim counts as the default production
  // origin (#1205). Either way the credential is kept (#1726: clearing it would silently lose the
  // real sign-in).
  if (stored && stored.issuer === undefined) {
    const legacy = stored;
    const issuer = tokenIssuer(legacy.token) ?? (normalizeOrigin(DEFAULT_BASE_URL) ?? DEFAULT_BASE_URL);
    stored = { token: legacy.token, issuer };
    if (issuer === startupOrigin) {
      await stampIssuer(deps.credentialsPath, legacy.token, issuer).catch(() => {
        // not recorded on disk this time; it is used with this issuer anyway and stamped on a later start
      });
    }
  }
  let credentialIssuer = stored?.issuer;
  if (credentialIssuer && credentialIssuer !== startupOrigin) {
    deps.log(`The stored sign-in belongs to a different Freepi server (${credentialIssuer}). Restore that server URL or run free-pi-cli logout to clear the stored sign-in.`);
    return 1;
  }

  let jwt = stored?.token ?? null;
  const hadJwt = Boolean(jwt);
  if (printRequest.requested && !jwt) {
    deps.log(PRINT_NEEDS_SIGNIN_LINE);
    return 1;
  }

  // Startup results (guest trial line and bonus code, --redeem outcome, notices, hints) are queued and shown
  // inside the TUI under the header, because the TUI clears the screen. Before an early exit they print as before.
  const startupNotes: string[] = [];
  const note = (text: string) => void startupNotes.push(text);
  const flushNotes = () => {
    for (const n of startupNotes.splice(0)) deps.log(n);
  };
  // Version check FIRST, before consent, intro, or sign-in: a user on a
  // too-old version must update (or be told to) before being asked anything.
  // It is an anonymous GET /client-version (the stored JWT is attached only if
  // one exists). Only a required update acts here; a mere "notice" is handled
  // after sign-in as before.
  const checkVersion = withModelListFallback({
    check: (j) => deps.checkClientVersion(deps.baseUrl, CLI_VERSION, j),
    agentDir: deps.agentDir,
    origin: startupOrigin ?? deps.baseUrl,
    addNote: note,
    dropNote: (t) => {
      const i = startupNotes.indexOf(t);
      if (i >= 0) startupNotes.splice(i, 1);
    },
  });
  let versionCheck = await checkVersion(jwt);
  /** Set when a newer version exists and self-update fell back to notifying. */
  let updateLatest: string | undefined;
  let updateOfferSpec: { latest: string; card: string; spec: WhatsNewCardSpec } | undefined;
  let backgroundUpdateLatest: string | undefined;
  let versionHandled = false;
  if (versionCheck.action === "block") {
    const handled = await handleVersionAction(deps, versionCheck);
    if (handled.code !== undefined) return handled.code;
    updateLatest = handled.updateLatest;
    versionHandled = true;
  }

  // One stored-token /me serves the consent check, the startup snapshot, the refill stats and the TUI's first meter
  // render (#1912). It starts only after a required update has been handled: GET /me records return_bonus_card_shown
  // once per user, so a run that exits on the update block must not have fetched it.
  const prefetchJwt = jwt;
  const prefetchMe = prefetchJwt
    ? fetchMe(deps.baseUrl, prefetchJwt).then((m) => ({ m, at: Date.now() }), (error: unknown) => ({ error }))
    : undefined;

  const interactive = deps.stdinIsTTY ?? process.stdin.isTTY === true;
  /** Startup sign-in offers never block a scripted run: no TTY, a prompt on the command line, or print mode. */
  const canPrompt = interactive && !resumeFlags.hasPrompt && !printRequest.requested;
  // Prefetch the local importable-session scan in parallel with /me and the resume prompt so returning launches
  // do not pay a ~300ms disk scan sequentially after the user presses Y/Enter.
  const prefetchImportable =
    deps.startupTip && deps.hasImportableSession && canPrompt && hadJwt && !parseImportFlag(argv).requested
      ? deps.hasImportableSession().catch(() => false)
      : undefined;
  /** What the rejected stored token was, when the server refused it. */
  /** The rejected token itself; sent on sign-in only when it was a guest token (links the guest-to-GitHub bonus). */
  let rejectedJwt: string | undefined;
  let rejectedKind: "guest" | "github" | "unknown" = "unknown";
  let startedGuestThisRun = false;
  let signedInAfterExpiry = false;
  let guestHandoffVariant: "control" | "treatment" | undefined;
  /** Set only on a first-run guest start when retain.first_task is on and this user is in treatment. */
  let showFirstTask = false;
  /** True once the user has accepted CONSENT_VERSION (the one that discloses the Gravity pixel). */
  let consentCurrent = false;
  /** The expired credentials, still on disk while the user signs in again. */
  let expiredStored: StoredCredentials | undefined;
  /** First run with no source yet: ask "How did you find free-pi?" after the first answer. */
  let askSource = false;
  /** A former signed-in user whose login expired: the consent screen is skipped before sign-in. */
  let skipConsent = false;
  /** The consent screen was shown and accepted in this run. */
  let consentAccepted = false;
  /** Every accepted consent screen leaves a local receipt; only that receipt lets an expired login skip the screen. */
  const promptConsent = async (text?: string): Promise<boolean> => {
    if (!(await deps.promptConsent(text))) return false;
    await saveConsentReceipt(deps.agentDir).catch(() => {
      // no receipt: the next expired login shows the screen again, which is the safe side
    });
    return true;
  };
  const askConsent = async (): Promise<number | undefined> => {
    if (await promptConsent()) {
      consentAccepted = true;
      return undefined;
    }
    if (!interactive) return 1;
    deps.log(DECLINED_CALM_LINE);
    return 0;
  };

  if (jwt) {
    try {
      const first = await prefetchMe!;
      if ("error" in first) throw first.error;
      // Same meaning as checkToken: undefined = no usable consent_version in the response.
      const v = first.m?.consent_version;
      const serverConsent = typeof v === "string" || v === null ? v : undefined;
      // Re-consent: undefined = old server that doesn't report it, so skip.
      // Declining asks again next startup (nothing is remembered locally).
      consentCurrent = serverConsent === CONSENT_VERSION;
      if (serverConsent !== undefined && serverConsent !== CONSENT_VERSION) {
        if (printRequest.requested) {
          deps.log(NON_INTERACTIVE_CONSENT_TEXT);
          return 1;
        }
        if (!(await promptConsent(REPROMPT_CONSENT_TEXT))) {
          // A non-interactive run already got the "needs a terminal" text from the prompt and did not run: exit 1.
          if (!interactive) return 1;
          deps.log(DECLINED_CALM_LINE);
          return 0;
        }
        consentCurrent = true;
        try {
          await submitUserConsent(deps.baseUrl, jwt, CONSENT_VERSION);
        } catch (err) {
          // A dead JWT goes to the outer handler (clear + re-login); 426 self-heals;
          // anything else just means it was not recorded and we ask again next startup.
          if (err instanceof UnauthorizedError || err instanceof UpgradeRequiredError) throw err;
        }
      }
    } catch (err) {
      if (err instanceof UpgradeRequiredError) {
        return handleStartupUpgradeRequired(deps, jwt, versionCheck, canPrompt);
      }
      if (err instanceof UnauthorizedError) {
        rejectedKind = storedTokenKind(jwt);
        rejectedJwt = jwt;
        // The expired credentials stay on disk until a new token (signed-in or guest) replaces them, so a declined
        // consent, an abandoned retry or a failed guest start is still an expired login next time, not a first run.
        // Only a former signed-in user skips the consent screen (a former guest's sign-in creates a new account), and only
        // when this device holds a receipt for the current version: the sign-in records CONSENT_VERSION on a new account.
        skipConsent = canPrompt && rejectedKind === "github" && (await hasCurrentConsentReceipt(deps.agentDir));
        // Another terminal may have signed in or out since startup read the file: use what is there now.
        const onDisk = await loadCredentials(deps.credentialsPath).catch(() => null);
        if (onDisk && onDisk.token !== stored?.token) {
          deps.log(new CredentialsChangedError().message);
          return 1;
        }
        expiredStored = onDisk ?? undefined;
        jwt = null;
        credentialIssuer = undefined;
      }
      // Non-401 errors (network blip, 5xx) are not our cue to re-login;
      // fall through and let pi surface the real problem on first use.
    }
  }

  if (!jwt) {
    if (printRequest.requested) {
      deps.log(SIGNIN_NEEDS_TERMINAL_LINE);
      return 1;
    }
    // A rejected sign-in is still on disk and this run cannot prompt (no TTY, a positional prompt, or
    // --print): minting a guest over it would strand the account behind a guest identity. Tell the
    // user to sign in interactively instead.
    if (expiredStored && !canPrompt) {
      deps.log(SIGNIN_NEEDS_TERMINAL_LINE);
      return 1;
    }
    // An expired token is not a first run. A former signed-in user with a local receipt for the current version
    // already accepted the terms here, so the screen is skipped (a stale account consent is re-asked after sign-in).
    // A former signed-in user goes back to sign-in (never a fresh guest session); a former guest is offered it.
    // If sign-in fails, or the run can't prompt, fall through to the guest start.
    if (!skipConsent) {
      const exit = await askConsent();
      if (exit !== undefined) return exit;
    }
    if (expiredStored && canPrompt && rejectedKind !== "unknown") {
      try {
        if (rejectedKind === "github") {
          deps.log(`\n${SIGNIN_EXPIRED_LINE}\n`);
        }
        const choice =
          rejectedKind === "github" ? "signin" : await (deps.promptGuestSignin ?? promptGuestSigninInteractive)();
        if (choice === "aborted") {
          deps.log("Aborted.");
          return 1;
        }
        if (choice === "signin") {
          jwt = await loginFlow(deps, argv, rejectedKind === "guest" ? rejectedJwt : null, true, expiredStored);
          expiredStored = undefined;
          credentialIssuer = startupOrigin;
          signedInAfterExpiry = true; // consent is checked against the account below, once /me is read
        }
      } catch (err) {
        if (err instanceof UpgradeRequiredError) {
          return handleStartupUpgradeRequired(deps, null, versionCheck, canPrompt);
        }
        if (err instanceof CredentialsChangedError) {
          deps.log(err.message);
          return 1;
        }
        if (rejectedKind === "github") {
          // A former signed-in user must never silently become a guest. A timeout or browser cancel is
          // the user's own choice (calm line, exit 0); anything else is a failure worth explaining (exit 1).
          if (err instanceof LoginTimeoutError || err instanceof LoginDeniedError) {
            deps.log(loginEndLine(err));
            return 0;
          }
          const reason = (err instanceof Error && err.message ? err.message : "unknown error").replace(/\.$/, "");
          deps.log(`Couldn't finish sign-in: ${reason}. Run npx -y free-pi-cli@latest again to retry.`);
          return 1;
        }
        deps.log("\nCouldn't finish sign-in. Continuing as a guest.\n");
      }
    }
  }

  if (!jwt) {
    // A former guest who stays a guest gets a new guest account: that one needs the consent screen. The expired
    // credentials stay until the new guest (or fallback sign-in) token replaces them.
    if (!consentAccepted) {
      const exit = await askConsent();
      if (exit !== undefined) return exit;
    }
    // First-run onboarding — shown here (first-run only) above the
    // guest-trial or sign-in instructions the user must read, so it
    // survives the pi TUI taking over the screen. Returning users (JWT on
    // disk) skip this branch.
    const resolved = await resolveAttribution(deps.agentDir, argv);
    if ("error" in resolved && resolved.error) {
      deps.log(resolved.error);
      return 1;
    }
    const attribution = resolved.attribution ?? {};
    // Optional: a first run with no source yet is asked "How did you find free-pi?" in the TUI after its first
    // answer (source-question.ts), not before it. An expired former user is not a first run.
    askSource = canPrompt && rejectedKind === "unknown" && !attribution.signup_src && !existsSync(sourceAskedPath(deps.agentDir));
    try {
      const guest = await startGuestSession(deps.baseUrl, CONSENT_VERSION, attribution);
      await saveJwt(deps.credentialsPath, guest.token, expiredStored ? { issuer: deps.baseUrl, replaceToken: expiredStored.token } : { issuer: deps.baseUrl, onlyIfMissing: true });
      jwt = guest.token;
      credentialIssuer = startupOrigin;
      startedGuestThisRun = true;
      showIntro(deps.log);
      note(guestTrialNote(guest.guestHandoffVariant));
      if (guest.claimCode && guest.githubBonusCredits) {
        note(emphasize(formatGuestBonusBox(guest.claimCode, guest.githubBonusCredits).join("\n")) + "\n");
      }
      guestHandoffVariant = guest.guestHandoffVariant;
      showFirstTask = guest.firstTaskVariant === "treatment" && !resumeFlags.hasPrompt;
    } catch (err) {
      if (err instanceof UpgradeRequiredError) {
        return handleStartupUpgradeRequired(deps, null, versionCheck, canPrompt);
      }
      if (err instanceof CredentialsChangedError) {
        deps.log(err.message);
        return 1;
      }
      if (!(err instanceof GuestUnavailableError)) throw err;
      deps.log(`\n${GUEST_REFUSAL_LINE}`);
      try {
        jwt = await loginFlow(deps, argv, null, true, expiredStored);
        credentialIssuer = startupOrigin;
        showIntro(deps.log);
      } catch (loginErr) {
        if (loginErr instanceof UpgradeRequiredError) {
          return handleStartupUpgradeRequired(deps, null, versionCheck, canPrompt);
        }
        if (loginErr instanceof CredentialsChangedError) {
          deps.log(loginErr.message);
          return 1;
        }
        if (loginErr instanceof LoginTimeoutError || loginErr instanceof LoginDeniedError) {
          deps.log(loginEndLine(loginErr));
          return 0;
        }
        throw loginErr;
      }
    }
    consentCurrent = true;
  }

  // A stored sign-in that never saw the source question (it quit before its first answer, or predates the question)
  // is asked it once too. An expired former user is still excluded.
  if (hadJwt && rejectedJwt === undefined && canPrompt && !existsSync(sourceAskedPath(deps.agentDir))) {
    const resolved = await resolveAttribution(deps.agentDir, argv).catch(() => undefined);
    askSource = Boolean(resolved && "attribution" in resolved && !resolved.attribution?.signup_src);
  }

  let preservedPreviousList = false;
  const refreshVersionCheck = async (nextJwt: string | null, prev: ClientVersionCheck): Promise<ClientVersionCheck> => {
    const next = await checkVersion(nextJwt).catch((): ClientVersionCheck => ({ action: "ok", failed: true }));
    if (next.failed && !next.models?.length && prev.models?.length) {
      preservedPreviousList = true;
      if (!startupNotes.includes(STALE_LIST_NOTE)) note(STALE_LIST_NOTE);
      return {
        ...next,
        models: prev.models,
        ...(prev.fusion ? { fusion: prev.fusion } : {}),
        ...(next.model === undefined && prev.model !== undefined ? { model: prev.model } : {}),
      };
    }
    preservedPreviousList = false;
    return next;
  };

  // First run: the early check had no account, so ask again now that there is a
  // JWT (experiment assignment and the model list are per user).
  // Same after any token replacement, so a list saved for the old account is never shown to the new one.
  if (!hadJwt || signedInAfterExpiry || jwt !== stored?.token) versionCheck = await refreshVersionCheck(jwt, versionCheck);
  if (!versionHandled && versionCheck.action !== "ok") {
    const handled = await handleVersionAction(deps, versionCheck, { canPrompt });
    if (handled.code !== undefined) return handled.code;
    updateLatest = handled.updateLatest;
    updateOfferSpec = handled.updateOfferSpec;
    backgroundUpdateLatest = handled.backgroundUpdateLatest;
  }

  // Server-driven one-line notice (e.g. a data-handling disclosure during a
  // free-model trial). Printed to the terminal only — it never touches the
  // completion messages, so it is not part of the model context.
  if (versionCheck.notice) note(versionCheck.notice);

  let me: MeSnapshot | null = null;
  /** When `me` was fetched; the TUI reuses it for its first render only while it is fresh. */
  let meAt = 0;
  if (prefetchMe && jwt === prefetchJwt) {
    const first = await prefetchMe;
    if ("m" in first && first.m) {
      me = first.m;
      meAt = first.at;
    }
  }
  // A failed prefetch (5xx, network error) leaves the account state unknown, not "signed out": ask again, as before.
  if (!me) {
    me = await fetchMe(deps.baseUrl, jwt).catch(() => null);
    meAt = Date.now();
  }
  // Signed in again after an expiry without the consent screen: the account's recorded consent must be current.
  // The local receipt only proves this OS profile accepted; the account's own record is checked here. A screen
  // already accepted in this run is just sent, not shown twice.
  if (signedInAfterExpiry && me) {
    const v = me.consent_version;
    // Same meaning as the startup check: undefined = an old server that does not report it (consent stays unconfirmed).
    if (v === CONSENT_VERSION) consentCurrent = true;
    else if (typeof v === "string" || v === null) {
      if (!consentAccepted && !(await promptConsent(REPROMPT_CONSENT_TEXT))) {
        flushNotes();
        deps.log(DECLINED_CALM_LINE);
        return 0;
      }
      await submitUserConsent(deps.baseUrl, jwt, CONSENT_VERSION).catch(() => {
        // not recorded this time; the startup check asks again next run
      });
      consentCurrent = true;
    }
  } else if (signedInAfterExpiry) consentCurrent = consentAccepted;
  // Returning guest (valid stored guest token): offer GitHub sign-in before the TUI takes over.
  // Only once consent is confirmed: the sign-in submits CONSENT_VERSION, so the user must have seen it.
  if (me?.guest && !startedGuestThisRun && canPrompt && consentCurrent) {
    try {
      const choice = await (deps.promptGuestSignin ?? promptGuestSigninInteractive)();
      if (choice === "aborted") {
        flushNotes();
        deps.log("Aborted.");
        return 1;
      }
      if (choice === "signin") {
        jwt = await loginFlow(deps, argv, jwt, false);
        credentialIssuer = startupOrigin;
        me = await fetchMe(deps.baseUrl, jwt).catch(() => null);
        meAt = Date.now();
        // The model list and experiments are per account; a guest's list can be shorter.
        versionCheck = await refreshVersionCheck(jwt, versionCheck);
        // The refreshed result can differ from the one the update gate already acted on (e.g. a required update).
        if (versionCheck.action !== "ok") {
          const handled = await handleVersionAction(deps, versionCheck, { canPrompt });
          if (handled.code !== undefined) return handled.code;
          updateLatest = handled.updateLatest;
          updateOfferSpec = handled.updateOfferSpec ?? updateOfferSpec;
          backgroundUpdateLatest = handled.updateOfferSpec ? undefined : handled.backgroundUpdateLatest;
        } else {
          updateLatest = undefined;
          updateOfferSpec = undefined;
          backgroundUpdateLatest = undefined;
        }
      }
    } catch (err) {
      if (err instanceof UpgradeRequiredError) {
        return handleStartupUpgradeRequired(deps, jwt, versionCheck, canPrompt);
      }
      deps.log("\nCouldn't finish sign-in. Continuing as a guest.\n");
    }
  }
  // If startup prefetchMe failed transiently (5xx/timeout) and the retry /me succeeded with current consent,
  // restore consentCurrent here (after the returning-guest prompt gate) so the session isn't stuck in x-ad-context: none.
  if (!consentCurrent && !signedInAfterExpiry && me?.consent_version === CONSENT_VERSION) {
    consentCurrent = true;
  }
  let getGravityContext: (() => string | undefined) | undefined;
  if (consentCurrent) {
    try {
      getGravityContext = deps.startGravityPixel?.(jwt);
    } catch {
      // The pixel is optional; never let it stop startup.
    }
  }

  // Client-side Secret Shield: ask once on first interactive launch if unconfigured, then
  // load the local 0o600 vault so API keys, private keys & seed phrases stay off the wire.
  const shieldConfigPath = deps.configPath ?? getConfigPath();
  let shieldEnabled = readSecretShield(shieldConfigPath);
  if (shieldEnabled === undefined && deps.promptSecretShield && !printRequest.requested) {
    const choice = await deps.promptSecretShield();
    if (choice === "aborted") return 130;
    shieldEnabled = choice === "enable";
    writeSecretShield(shieldConfigPath, shieldEnabled);
  }
  const secretShield = new SecretShield({
    vault: new SecretVault(getSecretVaultPath(deps.agentDir)),
    enabled: shieldEnabled === true,
    onPersistToggle: (enabled) => writeSecretShield(shieldConfigPath, enabled),
  });

  // Same gate as the pixel: only after the current consent version was accepted, and not when the pixel is switched off.
  const adContext =
    consentCurrent && process.env.FREEPI_NO_GRAVITY_PIXEL !== "1"
      ? { redact: (text: string) => secretShield.scrubText(redactSecrets(text)) }
      : undefined;

  if (me) updateAllowanceCache(me);
  guestHandoffVariant = me?.experiments?.guest_handoff ?? guestHandoffVariant;
  // A returning guest (stored guest token) gets the same sign-in note on every start; a new guest got it above.
  if (me?.guest && !startedGuestThisRun) note(guestTrialNote(guestHandoffVariant));
  if (showFirstTask) {
    showFirstTaskHint(note);
    reportResumeExposure(deps, jwt, "offer_shown", FIRST_TASK_EXPERIMENT);
  }
  const startRefill = refillStatsFromMe(me);
  const refillSession: RefillCardSession = sessionFromStats(startRefill);
  // Skip the redundant "Your credits are back" startup note when the footer already shows credits.
  const creditsBack = startRefill && !me?.visible_allowance ? formatCreditsBackNudge(startRefill) : undefined;
  if (creditsBack) {
    note(`\n${creditsBack}`);
    void reportRefillCardShown({ baseUrl: deps.baseUrl, jwt });
  }
  const streakGreeting = formatStreakGreeting(me?.streak, { guest: me?.guest === true });
  if (streakGreeting) note(streakGreeting);

  // --redeem: claim a credit code before the session starts. A refusal is a friendly line; the session starts either way.
  const redeemFlag = parseRedeemFlag(argv);
  if (redeemFlag.requested) {
    const r = await redeemCode({ baseUrl: deps.baseUrl, getToken: () => jwt, isGuest: () => Boolean(me?.guest) }, redeemFlag.code ?? "");
    note(`\n${r.text}\n`);
  }

  // --model <id> (the homepage copies it for a model's ad): saved as the default when the server serves that id.
  const modelFlag = parseModelFlag(argv);
  if (modelFlag.requested) {
    const split = splitCatalogModels(versionCheck.models ?? []);
    const priv = privateModelsFor({ models: versionCheck.models } as never);
    const problem = applyStartModel(deps.agentDir, modelFlag.id, split.main, priv);
    if (problem) note(`\n${problem}\n`);
  }

  const importFlag = parseImportFlag(argv);
  // Start the video-catalog probe in parallel with session lookup and the resume prompt (0ms wait after keypress).
  const prefetchVideoModels =
    !me?.guest && jwt && deps.fetchVideoCatalog
      ? deps.fetchVideoCatalog(deps.baseUrl, jwt).catch(() => [] as ToolVideoModel[])
      : undefined;
  let session = resumeFlags.session;
  const lookupLatest = deps.findLatestSession ?? defaultFindLatestSession;
  if (!session && resumeFlags.continueLast && !resumeFlags.startNew) {
    session = (await lookupLatest(process.cwd(), deps.agentDir))?.id;
    if (!session) note("No earlier session in this folder; starting a new one.");
  }

  const experiment = versionCheck.experiments?.[RESUME_ON_LAUNCH_EXPERIMENT];
  const variant = experiment?.variant === "treatment" ? "treatment" : "control";
  const recentHours = recentHoursFromEnv(process.env, experiment?.recent_hours);
  if (
    !session &&
    !resumeFlags.startNew &&
    !resumeFlags.hasPrompt &&
    !importFlag.requested &&
    variant === "treatment" &&
    canPrompt
  ) {
    const latest = await lookupLatest(process.cwd(), deps.agentDir);
    const now = deps.now?.() ?? new Date();
    if (latest && isRecentSession(latest.modified, recentHours, now)) {
      reportResumeExposure(deps, jwt, "offer_shown");
      const answer = await (deps.promptResume ?? promptResumeInteractive)(latest);
      if (answer === "aborted") {
        flushNotes();
        deps.log("Aborted.");
        return 1;
      }
      if (answer) {
        reportResumeExposure(deps, jwt, "offer_accepted");
        session = latest.id;
      }
    }
  }

  // --import: seed the new session with another agent's session. It starts a new session, so it
  // does not combine with resuming one; it asks a question, so it needs a terminal.
  let initialMessage: string | undefined;
  let hintShown = false;
  let importHintNote: string | undefined; // shown last, just above the ad
  const switchInTreatment = versionCheck.experiments?.[SWITCH_IN_EXPERIMENT]?.variant === "treatment";
  let switchInAsked = false; // the offer line was answered with n; the starter menu then stays away so two prompts do not stack
  if (importFlag.requested && deps.prepareImport) {
    if (resumeFlags.session || resumeFlags.continueLast) {
      note("--import starts a new session, so it is ignored together with --session or --continue.");
    } else if (!interactive) {
      note("--import needs an interactive terminal. Starting normally.");
    } else {
      initialMessage = await deps.prepareImport({ source: importFlag.source, jwt, model: versionCheck.model }).catch(() => undefined);
    }
  } else if (
    !switchInTreatment &&
    !session &&
    !resumeFlags.continueLast &&
    !importFlag.requested &&
    canPrompt &&
    !resumeFlags.startNew &&
    deps.importHint
  ) {
    const latest = await lookupLatest(process.cwd(), deps.agentDir).catch(() => undefined);
    const hint = await deps.importHint(latest?.modified).catch(() => undefined);
    if (hint) {
      importHintNote = hint;
      hintShown = true;
    }
  }

  // switch_in (treatment only): first launch in this folder, a matching local session in the last 7 days.
  // Replaces the passive /import hint. Control is unchanged (hint above). Nothing is sent unless the user answers y.
  if (
    switchInTreatment &&
    deps.prepareSwitchIn &&
    !initialMessage &&
    !session &&
    !resumeFlags.continueLast &&
    !importFlag.requested &&
    !resumeFlags.startNew &&
    canPrompt
  ) {
    const latest = await lookupLatest(process.cwd(), deps.agentDir).catch(() => undefined);
    if (!latest) {
      const result = await deps.prepareSwitchIn({ jwt, model: versionCheck.model }).catch(() => undefined);
      if (result === "aborted") {
        flushNotes();
        deps.log("Aborted.");
        return 1;
      }
      if (result === "declined") switchInAsked = true;
      else if (result) initialMessage = result;
    }
  }

  // first_session_starter (treatment only): offer three starter prompts once, on a new user's first launch.
  // The server only assigns users with no earlier requests; the marker makes it once per machine.
  // Skip when a startup update offer is pending so accepting the update never discards a chosen prompt
  // (nor consumes the marker before the updated CLI relaunches).
  if (
    versionCheck.experiments?.[STARTER_EXPERIMENT]?.variant === "treatment" &&
    !updateOfferSpec &&
    !switchInAsked &&
    !initialMessage &&
    !session &&
    !showFirstTask &&
    !importFlag.requested &&
    !resumeFlags.startNew &&
    canPrompt &&
    !introSkipped() &&
    !starterShownBefore(deps.agentDir)
  ) {
    const choices = starterChoices();
    if (choices) {
      try {
        mkdirSync(deps.agentDir, { recursive: true });
        writeFileSync(getStarterMarkerPath(deps.agentDir), "1");
      } catch {}
      const report = (event: "starter_shown" | "starter_picked") =>
        deps.reportStarterEvent ? deps.reportStarterEvent(event) : reportStarterEvent(deps, jwt, event);
      deps.log(formatStarterMenu(choices));
      report("starter_shown");
      const picked = parseStarterKey(await (deps.askStarterKey ?? (() => readOneKeypress("")))(), choices.length);
      if (picked === "abort") {
        flushNotes();
        deps.log("Aborted.");
        return 1;
      }
      if (picked !== "dismiss") {
        report("starter_picked");
        initialMessage = choices[picked]!.prompt;
        note(`Sending: ${choices[picked]!.label}\n`);
      }
    }
  }

  // A tip (about one launch in three), on a returning interactive launch. Never blocks launch. It stacks with the import
  // hint; the import tip is skipped when the hint already says it.
  if (deps.startupTip && !importFlag.requested && canPrompt && hadJwt) {
    try {
      const importAvailable = !hintShown && ((await (prefetchImportable ?? deps.hasImportableSession?.().catch(() => false))) ?? false);
      const tip = deps.startupTip({ importAvailable });
      if (tip) note(tip);
    } catch {}
  }
  if (importHintNote) note(importHintNote);

  const updateResume: UpdateResumeState = {
    variant: versionCheck.experiments?.[UPDATE_RESUME_ON_426]?.variant === "control" ? "control" : "treatment",
    latest: versionCheck.latest ?? updateLatest,
  };
  const updateResumeAttempted = (deps.env ?? process.env)[UPDATE_RESUME_ATTEMPTED_ENV] === "1";
  if (updateResumeAttempted && session) reportUpdateResume(deps, jwt, "session_resumed");

  // InteractiveMode.shutdown() always process.exit(0) after tearing down the
  // TUI, so mode.run() never returns. When treatment accepted the 426 prompt,
  // hijack that *interactive* exit, relaunch, and let main.ts exit with the
  // child's code. SIGTERM/SIGHUP also end in process.exit(0); those must stop.
  // Do not listen for those signals until Enter — a SIGTERM listener suppresses
  // Node's default exit, and the project-trust prompt runs before InteractiveMode.
  let noteTuiExit: ((code: number) => void) | undefined;
  let signalStop = false;
  let handoffCommitted = false;
  let abortReported = false;
  let signalGuardAttached = false;
  let exitHijackAttached = false;
  let detachSignals: (() => void) | undefined;
  let popExitHijack = () => {};
  let userRequestedUpdateVersion: string | undefined;
  const markStop = () => {
    signalStop = true;
    if (updateResume.requested && !handoffCommitted && !abortReported) {
      abortReported = true;
      reportUpdateResume(deps, jwt, "relaunch_abort");
    }
  };
  const observeSignals = deps.observeTerminateSignals ?? defaultObserveTerminateSignals;
  const attachSignalGuard = () => {
    if (signalGuardAttached) return;
    signalGuardAttached = true;
    detachSignals = observeSignals(markStop);
  };
  const tuiExited = new Promise<number>((resolve) => {
    noteTuiExit = resolve;
  });
  const attachExitHijack = () => {
    if (exitHijackAttached) return;
    exitHijackAttached = true;
    popExitHijack = pushProcessExitHijack((n) => {
      if (
        isUpdateResumeHandoffExit({
          requested: Boolean(updateResume.requested || userRequestedUpdateVersion),
          exitCode: n,
          signalStop,
        }) &&
        noteTuiExit
      ) {
        handoffCommitted = true;
        noteTuiExit(0);
        return true;
      }
      return false;
    });
  };
  let requestedInner = updateResume.requested;
  Object.defineProperty(updateResume, "requested", {
    configurable: true,
    enumerable: true,
    get: () => requestedInner,
    set: (value: UpdateResumeState["requested"]) => {
      requestedInner = value;
      if (value) {
        attachSignalGuard();
        attachExitHijack();
      }
    },
  });
  if (requestedInner) {
    attachSignalGuard();
    attachExitHijack();
  }

  // After an update, show a framed what's-new card once inside the TUI (never
  // doubled with an in-TUI pre-update offer on the same launch, and only once
  // startup has passed all abortable prompts).
  const whatsNewSpec = updateOfferSpec ? undefined : maybeWhatsNewSpec(CLI_VERSION, deps.agentDir);
  const whatsNewCard = whatsNewSpec ? formatWhatsNewCard(whatsNewSpec) : undefined;

  // Dispatch at most one background update once the final account and versionCheck are settled.
  const backgroundUpdate =
    !updateOfferSpec && backgroundUpdateLatest ? startBackgroundUpdate(deps, backgroundUpdateLatest) : undefined;

  let finalSessionId: string | void | undefined;
  let launchError: unknown | undefined;
  let headlessExit: number | undefined;
  try {
    const launched = deps.launchPi({
      baseUrl: deps.baseUrl,
      jwt,
      credentialIssuer,
      agentDir: deps.agentDir,
      credentialsPath: deps.credentialsPath,
      session,
      model: versionCheck.model,
      models: versionCheck.models,
      listIsSaved: () => checkVersion.fromSavedList() || preservedPreviousList,
      fusion: versionCheck.fusion,
      costArm: versionCheck.costArm,
      updateLatest,
      serverWhatsNew: versionCheck.whatsNew,
      whatsNewCard,
      whatsNewSpec,
      updateOffer: updateOfferSpec
        ? {
            latest: updateOfferSpec.latest,
            card: updateOfferSpec.card,
            spec: updateOfferSpec.spec,
            onShown: () => markUpdateWhatsNewSeen(updateOfferSpec!.latest, deps.agentDir),
            onAccept: () => {
              userRequestedUpdateVersion = updateOfferSpec!.latest;
              attachSignalGuard();
              attachExitHijack();
            },
            onDecline: () => startBackgroundUpdate(deps, updateOfferSpec!.latest),
          }
        : undefined,
      backgroundUpdate,
      getGravityContext,
      adContext,
      guest: Boolean(me?.guest),
      startupMe: me ? { me, jwt, at: meAt } : undefined,
      refillCard: refillSession,
      allowanceLine: allowanceLine(),
      guestHandoffVariant,
      choiceArm: me?.choice_prompts_arm,
      initialMessage,
      startupNotes: startupNotes.splice(0),
      updateResume,
      noServingRecovery: versionCheck.experiments?.no_serving_recovery?.variant === "treatment",
      secretShield,
      ...(prefetchVideoModels ? { videoModelsPromise: prefetchVideoModels } : {}),
      ...(askSource ? { askSource } : {}),
      ...(canPrompt && !introSkipped() ? { showSecondTaskHint: true } : {}),
      ...(printPrompt ? { print: { prompt: printPrompt, json: printRequest.json } } : {}),
    }).then(
      (id) => ({ kind: "returned" as const, id }),
      (err: unknown) => ({ kind: "threw" as const, err }),
    );
    const raced = await Promise.race([
      launched,
      tuiExited.then((code) => ({ kind: "exited" as const, code })),
    ]);
    if (raced.kind === "returned") {
      if (isHeadlessResult(raced.id)) {
        headlessExit = raced.id.exitCode;
        finalSessionId = raced.id.sessionId;
      } else {
        finalSessionId = raced.id;
      }
    } else if (raced.kind === "threw") launchError = raced.err;
  } finally {
    noteTuiExit = undefined;
    popExitHijack();
    detachSignals?.();
  }

  if (userRequestedUpdateVersion && !signalStop) {
    const target = userRequestedUpdateVersion;
    const outcome = await deps.maybeSelfUpdate("block", target);
    if (outcome === "updated-exit" || outcome === "blocked") {
      const { relaunched, skipMessage } = await tryRelaunch(deps, target);
      if (relaunched !== undefined) return relaunched;
      deps.log(
        skipMessage ??
          blockUpdateMessage({
            running: CLI_VERSION,
            required: versionCheck.min,
            latest: target,
            method: deps.installMethod?.() ?? "unknown",
            autoUpdatedTo: (deps.env ?? process.env).FREEPI_AUTO_UPDATED,
          }),
      );
      return outcome === "updated-exit" ? 0 : 1;
    }
    if (outcome === "backed-off") {
      deps.log(
        blockUpdateMessage({
          running: CLI_VERSION,
          required: versionCheck.min,
          latest: target,
          method: deps.installMethod?.() ?? "unknown",
          autoUpdatedTo: (deps.env ?? process.env).FREEPI_AUTO_UPDATED,
        }),
      );
      return 1;
    }
    return 0;
  }
  if (updateResume.requested) {
    if (signalStop && !handoffCommitted) {
      if (!abortReported) {
        abortReported = true;
        reportUpdateResume(deps, jwt, "relaunch_abort");
      }
      return 1;
    }
    return relaunchAfterUpgradeRequired(deps, jwt, argv, versionCheck, updateResume);
  }
  if (launchError) {
    if (updateResumeAttempted) reportUpdateResume(deps, jwt, "relaunch_crash");
    throw launchError;
  }
  if (headlessExit !== undefined) return headlessExit;

  const endRefill = await fetchRefillStats(deps.baseUrl, jwt).catch(() => undefined);
  const exitCard = formatExitRefillCard(refillSession, endRefill);
  if (exitCard) {
    refillSession.shown = true;
    deps.log(`\n${exitCard}`);
    void reportRefillCardShown({ baseUrl: deps.baseUrl, jwt });
  }

  // First user feedback (2026-08-17): after closing the terminal, users didn't
  // know how to relaunch. The pi TUI's own exit line says `pi --session <id>`,
  // but our users installed `free-pi-cli` (via npx), not `pi`.
  deps.log(
    finalSessionId
      ? `\nfree-pi session ended. Start it again anytime:  npx -y free-pi-cli@latest --session ${finalSessionId}`
      : "\nfree-pi session ended. Start it again anytime:  npx -y free-pi-cli@latest",
  );
  deps.log("(or install once for a shorter command:  npm i -g free-pi-cli  →  free-pi-cli)\n");
  return 0;
}

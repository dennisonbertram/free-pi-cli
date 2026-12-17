import type { ExperimentVariant, FunnelEventName, GithubDeviceResponse, SigninExperiments } from "@freepi/shared";
import {
  DeviceCodeExpiredError,
  LoginAlreadyUsedError,
  LoginDeniedError,
  LoginTimeoutError,
  PollAbortedError,
  pollForToken,
  reportFunnelEvent,
  startConnect,
  startDeviceFlow,
  submitConsent,
} from "./auth-flow";
import { CLI_VERSION } from "./version";
import { copyToClipboard } from "./clipboard";
import { CONSENT_VERSION } from "./consent";
import type { Attribution } from "./attribution";
import { DEVICE_VALUE_LINE, HEADLESS_FALLBACK_LINE, isHandoffTreatment, LOGIN_VALUE_LINE } from "./guest-handoff";
import { savePendingLogin } from "./pending-login";

/** The one sign-in recommendation. Non-GitHub and new accounts get a smaller daily allowance, so no number is promised. */
export const LOGIN_REWARD_LINE =
  "Sign in on freepi.ai. GitHub recommended: accounts with GitHub history get the larger daily allowance. Google or email work too.";
/** The device-code prompt: that flow is GitHub only. */
export const DEVICE_REWARD_LINE = "Sign in with GitHub for a free daily allowance";
export { LOGIN_VALUE_LINE };
/** First-run line when the server refuses a guest trial, whatever the reason. No guest bonus is promised: a refused user has no guest account. */
export const GUEST_REFUSAL_LINE = LOGIN_REWARD_LINE;
export const LOGIN_WAITING_LINE = "Waiting for GitHub…";
export const LOGIN_TIMEOUT_LINE = "Sign-in timed out. Run npx free-pi-cli to try again.";
export const LINK_VALID_LINE = "This link works for 30 minutes.";
export const HEADLESS_DEVICE_HINT = "Or run with --device-login (GitHub only).";
export function formatHeadlessPrompt(connect: { connect_url: string; confirm_code: string }): string {
  const url = safeUrl(connect.connect_url);
  const code = clean(connect.confirm_code);
  return [
    "",
    `No browser here. Open this link on any device, check the code matches, and click Connect: ${url ?? NO_LINK_LINE}`,
    `Code: ${emphasize(code)}`,
    LINK_VALID_LINE,
    HEADLESS_DEVICE_HINT,
    "",
  ].join("\n");
}
/** The line printed after a successful sign-in; the handle is omitted when /me could not be read. */
export function signedInLine(handle?: string | null): string {
  const who = handle ? ` as @${clean(handle).replace(/^@/, "")}` : "";
  return `Signed in${who}. Type /usage to see your allowance and credits.`;
}
export const BROWSER_FAILED_LINE = "Couldn't open a browser here. Open the URL above yourself and enter the code.";
export const LOGIN_RETRY_HINT = "Run /login to try again.";
export const LOGIN_CODE_EXPIRED_LINE = "That code expired. Enter this new one before it times out.";
export const LOGIN_CODE_EXPIRY_HINT = "Enter the code on GitHub before it expires.";
/** Original code plus this many automatic remints (3 codes total). */
export const MAX_DEVICE_CODE_REMINTS = 2;

export function formatRemaining(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  if (s >= 90) return `${Math.round(s / 60)} min`;
  if (s >= 60) return "1 min";
  if (s > 0) return `${s} sec`;
  return "0 sec";
}

export function formatCodeExpiryLine(expiresInSeconds: number): string {
  return `  Code expires in ${formatRemaining(expiresInSeconds)}. ${LOGIN_CODE_EXPIRY_HINT}`;
}

export function formatWaitingLine(expiresInSeconds: number): string {
  return `${LOGIN_WAITING_LINE} code expires in ${formatRemaining(expiresInSeconds)}.`;
}

/** Prefer GitHub's prefilled URL so the browser skips the "type this code" step. */
export function deviceBrowserUrl(
  device: Pick<GithubDeviceResponse, "verification_uri" | "user_code"> & {
    verification_uri_complete?: string;
  },
): string {
  if (device.verification_uri_complete?.trim()) return device.verification_uri_complete.trim();
  try {
    const url = new URL(device.verification_uri);
    if (!url.searchParams.has("user_code")) url.searchParams.set("user_code", device.user_code);
    return url.toString();
  } catch {
    return device.verification_uri;
  }
}

export interface DeviceLoginDeps {
  baseUrl: string;
  /** Resolve/return false when the open failed; anything else counts as opened. */
  openBrowser: (url: string) => unknown;
  sleep: (ms: number) => Promise<void>;
  log: (message: string) => void;
  copy?: (text: string) => boolean;
  now?: () => number;
  fetchImpl?: typeof fetch;
  /** Guest JWT, when reporting funnel events during a trial. */
  jwt?: string | null;
  /** Treatment gets the value line + headless fallback copy. */
  variant?: ExperimentVariant;
  /** Persist an abandoned device code next to credentials.json. */
  credentialsPath?: string;
  /** Pre-TUI terminal: framed, colored, clickable prompt. The in-TUI /login keeps plain text. */
  boxed?: boolean;
  /** Test seams for the browser sign-in nudge and interrupt report. */
  signinHooks?: {
    schedule?: (fn: () => void, ms: number) => () => void;
    stdin?: NodeJS.ReadStream;
    exit?: (code: number) => void;
  };
}

export function formatDeviceCodePrompt(
  device: GithubDeviceResponse,
  variant?: ExperimentVariant,
  style: { color?: boolean; boxed?: boolean } = {},
): string {
  const expiry = formatCodeExpiryLine(device.expires_in ?? 900);
  const uri = safeUrl(device.verification_uri);
  const userCode = clean(device.user_code);
  if (style.boxed) {
    const color = style.color ?? colorEnabled();
    const rows: BoxRow[] = [
      { text: DEVICE_BOX_TITLE, style: (t) => sgr("1", t, color) },
      { text: SIGNIN_BOX_SUBTITLE, style: (t) => sgr("2", t, color) },
      { text: "" },
      ...urlRows("Open", uri, color),
      { text: `Enter code:  ${userCode}`, style: (t) => t.replace(userCode, emphasize(userCode, color)) },
    ];
    return ["", ...frame(rows, color), ...urlBelow("Open", uri, color), sgr("2", expiry, color), ""].join("\n");
  }
  const value = isHandoffTreatment(variant) ? DEVICE_VALUE_LINE : DEVICE_REWARD_LINE;
  return [
    "",
    value,
    "",
    uri ? `  Open ${uri}` : `  ${NO_LINK_LINE}`,
    `  Enter code:  ${userCode}`,
    expiry,
    "",
  ].join("\n");
}

/**
 * Full device-flow login with the improved UX: prominent code, clipboard
 * copy (best-effort), auto-open browser, waiting line, timeout. Expired
 * GitHub codes remint automatically (cap 2) so the user does not re-run
 * /login.
 */
export async function runDeviceLogin(
  deps: DeviceLoginDeps,
  attribution: Attribution = {},
): Promise<string> {
  let remints = 0;
  let lastSessionId: string | undefined;
  for (;;) {
    try {
      return await runDeviceLoginOnce(deps, attribution, {
        reminted: remints > 0,
        onSession: (id) => {
          lastSessionId = id;
        },
      });
    } catch (err) {
      const expired = err instanceof DeviceCodeExpiredError || err instanceof LoginTimeoutError;
      if (!expired || remints >= MAX_DEVICE_CODE_REMINTS) {
        throw err instanceof DeviceCodeExpiredError ? new LoginTimeoutError() : err;
      }
      if (lastSessionId) {
        await reportFunnelEvent(deps.baseUrl, "device_code_expired", {
          sessionId: lastSessionId,
          jwt: deps.jwt,
          fetchImpl: deps.fetchImpl,
        });
      }
      remints += 1;
      deps.log(`\n${LOGIN_CODE_EXPIRED_LINE}\n`);
    }
  }
}

async function runDeviceLoginOnce(
  deps: DeviceLoginDeps,
  attribution: Attribution,
  once: { reminted: boolean; onSession: (sessionId: string) => void },
): Promise<string> {
  const fetched = await startDeviceFlow(deps.baseUrl);
  const verificationUri = safeUrl(fetched.verification_uri);
  if (!verificationUri) throw new Error("GitHub sign-in did not return a valid https link");
  const device = { ...fetched, verification_uri: verificationUri, user_code: clean(fetched.user_code) };
  once.onSession(device.session_id);
  if (once.reminted) {
    await reportFunnelEvent(deps.baseUrl, "device_code_reminted", {
      sessionId: device.session_id,
      jwt: deps.jwt,
      fetchImpl: deps.fetchImpl,
    });
  }
  deps.log(formatDeviceCodePrompt(device, deps.variant, { boxed: deps.boxed }));

  if (deps.credentialsPath) {
    await savePendingLogin(deps.credentialsPath, {
      session_id: device.session_id,
      user_code: device.user_code,
      verification_uri: device.verification_uri,
      expires_at: (deps.now ?? Date.now)() + (device.expires_in ?? 900) * 1000,
    });
  }

  const copied = (deps.copy ?? copyToClipboard)(device.user_code);
  if (copied) deps.log("  (code copied to clipboard)\n");

  const expiresIn = device.expires_in ?? 900;
  deps.log(formatWaitingLine(expiresIn));
  const openUrl = safeUrl(deviceBrowserUrl(device));
  let browserOpened = false;
  try {
    browserOpened = openUrl !== undefined && (await deps.openBrowser(openUrl)) !== false;
  } catch {
    browserOpened = false;
  }
  if (browserOpened) {
    await reportFunnelEvent(deps.baseUrl, "browser_opened", {
      sessionId: device.session_id,
      jwt: deps.jwt,
      fetchImpl: deps.fetchImpl,
    });
  } else {
    // The URL and code are already printed above; say plainly that no browser opened.
    deps.log(copied ? BROWSER_FAILED_LINE : `${BROWSER_FAILED_LINE} ${HEADLESS_FALLBACK_LINE}`);
  }

  await submitConsent(deps.baseUrl, device.session_id, CONSENT_VERSION, attribution);

  const deadline = (deps.now ?? Date.now)() + expiresIn * 1000;
  const token = await pollForToken(
    deps.baseUrl,
    device.session_id,
    device.interval,
    deps.sleep,
    {
      deadline,
      now: deps.now,
      jwt: deps.jwt,
      fetchImpl: deps.fetchImpl,
      // The server echoes this back only from /auth/github/device responses that carry it;
      // an older server leaves it undefined and the poll body is unchanged (#1209).
      pollSecret: device.poll_secret,
      onSlowDown: () => {
        void reportFunnelEvent(deps.baseUrl, "device_poll_slow_down", {
          sessionId: device.session_id,
          jwt: deps.jwt,
          fetchImpl: deps.fetchImpl,
        });
      },
    },
  );
  return token;
}

// ---- "Connect this terminal" sign-in --------------------------------------

export const CONNECT_BROWSER_FAILED_LINE =
  "Couldn't open a browser here, so using the GitHub device code instead.";
export const CONNECT_FALLBACK_LINE =
  "Couldn't start the browser sign-in, so using the GitHub device code instead.";
export const LOGIN_DENIED_LINE = "Sign-in was cancelled in the browser. Run npx free-pi-cli to try again.";
export const DEVICE_LOGIN_HINT = "Prefer a GitHub device code? Run: npx -y free-pi-cli@latest --device-login";

/**
 * False in places where opening a browser cannot work: an SSH session, or
 * Linux with no display. Those go straight to the device-code flow (the user
 * types the code into github.com on any device).
 */
export function browserLikelyAvailable(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return false;
  if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) return false;
  return true;
}

/** Color only on a TTY with NO_COLOR unset. */
function colorEnabled(): boolean {
  return !process.env.NO_COLOR && process.stdout.isTTY === true;
}

/** Bold bright white when color is on; plain under NO_COLOR or a non-TTY stdout. */
export function emphasize(text: string, color: boolean = colorEnabled()): string {
  return color ? `\x1b[1;97m${text}\x1b[0m` : text;
}

const ESCAPE_SEQUENCES = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b./g;

/** Server text printed to the terminal: drop escape sequences and C0/C1 control characters. */
function clean(text: string): string {
  return text.replace(ESCAPE_SEQUENCES, "").replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

/** The cleaned URL when it is an https URL, else undefined (never print or open it). */
export function safeUrl(url: string): string | undefined {
  const cleaned = clean(url);
  return /^https:\/\/\S+$/.test(cleaned) ? cleaned : undefined;
}

const NO_LINK_LINE = "No safe sign-in link was provided.";

function sgr(code: string, text: string, color: boolean): string {
  return color ? `\x1b[${code}m${text}\x1b[0m` : text;
}

/**
 * Underlined cyan link. Under color it is also an OSC 8 hyperlink, with the full URL kept as the
 * visible text so it can still be selected and copied. Callers pass only a cleaned https URL.
 */
function link(url: string, color: boolean): string {
  if (!color) return url;
  return `\x1b]8;;${url}\x1b\\${sgr("4;96", url, true)}\x1b]8;;\x1b\\`;
}

interface BoxRow {
  /** Visible text; padding is computed from this alone. */
  text: string;
  /** Renders the text with colors. Must not change its visible width. */
  style?: (text: string) => string;
}

const SIGNIN_BOX_TITLE = "Sign in to Freepi";
/** The device-code box: that flow is GitHub only. */
const DEVICE_BOX_TITLE = "Sign in to Freepi with GitHub";
const SIGNIN_BOX_SUBTITLE = "Free daily allowance";
/** Widest row text kept inside the box: 2 spaces + text + 2 spaces + 2 borders stay within 80 columns. */
const MAX_BOX_ROW = 74;

/** Plain-ASCII box in the style of formatGuestBonusBox; colored border when color is on. */
function frame(rows: BoxRow[], color: boolean): string[] {
  const inner = Math.max(...rows.map((r) => r.text.length)) + 4;
  const edge = sgr("36", `+${"-".repeat(inner)}+`, color);
  const bar = sgr("36", "|", color);
  return [
    edge,
    ...rows.map((r) => `${bar}  ${(r.style ?? ((t) => t))(r.text)}${" ".repeat(inner - 2 - r.text.length)}${bar}`),
    edge,
  ];
}

/** The URL row, or a pointer to the unboxed line below when the full row would not fit. */
function urlRows(label: string, url: string | undefined, color: boolean): BoxRow[] {
  if (!url) return [{ text: NO_LINK_LINE }];
  const prefix = label ? `${label} ` : "";
  if (prefix.length + url.length > MAX_BOX_ROW) return [{ text: `${label || "Go to"} the link below:` }];
  return [{ text: `${prefix}${url}`, style: () => prefix + link(url, color) }];
}

function urlBelow(label: string, url: string | undefined, color: boolean): string[] {
  const prefix = label ? `${label} ` : "";
  return url && prefix.length + url.length > MAX_BOX_ROW ? ["", `  ${link(url, color)}`] : [];
}

export const STEPS_1_LINE = "1. Your browser opens to freepi.ai";
export const STEPS_2_LINE = "2. Sign in (GitHub recommended; Google or email work too)";
export const STEPS_3_LINE = "3. Check that the page shows this code, then click Connect:";
export const STEPS_LINK_LINE = "Browser didn't open? Copy this link:";

export function formatConnectPrompt(
  connect: { connect_url: string; confirm_code: string },
  color?: boolean,
  boxed = false,
  copy: NonNullable<SigninExperiments["signin_copy"]> = "control",
): string {
  const url = safeUrl(connect.connect_url);
  const code = clean(connect.confirm_code);
  if (copy === "steps") {
    const c = color ?? colorEnabled();
    if (boxed) {
      const rows: BoxRow[] = [
        { text: SIGNIN_BOX_TITLE, style: (t) => sgr("1", t, c) },
        { text: SIGNIN_BOX_SUBTITLE, style: (t) => sgr("2", t, c) },
        { text: "" },
        { text: STEPS_1_LINE },
        { text: STEPS_2_LINE },
        { text: STEPS_3_LINE },
        { text: "" },
        { text: `      ${code}`, style: (t) => t.replace(code, emphasize(code, c)) },
        { text: "" },
        ...(url ? [{ text: STEPS_LINK_LINE }] : []),
        // A link too wide for the box goes on its own line below it, so no placeholder row here.
        ...(url && url.length <= MAX_BOX_ROW ? urlRows("", url, c) : url ? [] : urlRows("", url, c)),
      ];
      return ["", ...frame(rows, c), ...urlBelow("", url, c), "", sgr("2", LINK_VALID_LINE, c), sgr("2", DEVICE_LOGIN_HINT, c), ""].join("\n");
    }
    return [
      "",
      LOGIN_REWARD_LINE,
      "",
      `  ${STEPS_1_LINE}`,
      `  ${STEPS_2_LINE}`,
      `  ${STEPS_3_LINE}`,
      "",
      `      ${emphasize(code, color)}`,
      "",
      ...(url ? [`  ${STEPS_LINK_LINE}`, `  ${url}`] : [`  ${NO_LINK_LINE}`]),
      "",
      LINK_VALID_LINE,
      DEVICE_LOGIN_HINT,
      "",
    ].join("\n");
  }
  if (boxed) {
    const c = color ?? colorEnabled();
    const rows: BoxRow[] = [
      { text: SIGNIN_BOX_TITLE, style: (t) => sgr("1", t, c) },
      { text: SIGNIN_BOX_SUBTITLE, style: (t) => sgr("2", t, c) },
      { text: "" },
      { text: `Confirmation code:  ${code}`, style: (t) => t.replace(code, emphasize(code, c)) },
      { text: "(the page must show the same code)", style: (t) => sgr("2", t, c) },
      { text: "" },
      { text: "Opening your browser to connect this terminal." },
      ...(url ? [{ text: "If it doesn't open, go to:" }] : []),
      ...urlRows("", url, c),
    ];
    return [
      "",
      ...frame(rows, c),
      ...urlBelow("", url, c),
      "",
      sgr("2", LINK_VALID_LINE, c),
      sgr("2", DEVICE_LOGIN_HINT, c),
      "",
    ].join("\n");
  }
  return [
    "",
    LOGIN_REWARD_LINE,
    "",
    ...(url
      ? ["  Opening your browser to connect this terminal. If it doesn't open, go to:", `  ${url}`]
      : [`  ${NO_LINK_LINE}`]),
    "",
    `  Confirmation code:  ${emphasize(code, color)}`,
    "  (the page must show the same code)",
    "",
    LINK_VALID_LINE,
    DEVICE_LOGIN_HINT,
    "",
  ].join("\n");
}

// ---- Sign-in experiments: nudge when the page does not open, device-code key, exit report ----

export const NUDGE_NOT_OPENED_MS = 25_000;
export const NUDGE_STUCK_MS = 90_000;
export const NUDGE_LINK_LINE = "Still waiting. Copy this link into any browser:";
export const NUDGE_DEVICE_KEY_LINE = "Or press D to use a GitHub device code instead.";
export const NUDGE_SWITCH_LINE = "Switching to a GitHub device code.";
export function nudgeStuckLine(code: string): string {
  return `Your browser page is open. Sign in (GitHub recommended; Google or email work too), check that it shows ${code}, then click Connect.`;
}

interface SigninNudge {
  /** Aborts when the user pressed D. */
  signal: AbortSignal;
  setOpened: (opened: boolean) => void;
  stop: () => void;
}

/**
 * Auto-help for the "help" arm. At 25 s without a page-opened signal it prints the link again and offers
 * D for the device code; at 90 s with the page open but no Connect it prints a one-line reminder.
 */
function startSigninNudge(input: {
  log: (m: string) => void;
  url: string;
  code: string;
  report: (event: FunnelEventName) => Promise<void>;
  onInterrupt: () => void;
  hooks: NonNullable<DeviceLoginDeps["signinHooks"]>;
}): SigninNudge {
  const schedule = input.hooks.schedule ?? ((fn, ms) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); });
  const stdin = input.hooks.stdin ?? process.stdin;
  const ac = new AbortController();
  let opened = false;
  let listening = false;
  let wasRaw = false;
  let wasFlowing = false;

  const onData = (chunk: Buffer | string) => {
    const key = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (key === "\x03") return input.onInterrupt();
    if (key.toLowerCase() === "d") {
      void input.report("device_key_pressed");
      input.log(NUDGE_SWITCH_LINE);
      stop();
      ac.abort();
    }
  };
  const listen = () => {
    if (!stdin.isTTY || typeof stdin.setRawMode !== "function") return false;
    wasRaw = stdin.isRaw;
    wasFlowing = stdin.readableFlowing === true;
    try {
      stdin.setRawMode(true);
    } catch {
      return false;
    }
    stdin.resume();
    stdin.on("data", onData);
    listening = true;
    return true;
  };
  const cancelFirst = schedule(() => {
    if (opened) return;
    void input.report("nudge_shown");
    const canKey = listen();
    input.log(["", NUDGE_LINK_LINE, `  ${input.url}`, ...(canKey ? [NUDGE_DEVICE_KEY_LINE] : []), ""].join("\n"));
  }, NUDGE_NOT_OPENED_MS);
  const cancelSecond = schedule(() => {
    if (opened) input.log(`\n${nudgeStuckLine(input.code)}\n`);
  }, NUDGE_STUCK_MS);

  function stop() {
    cancelFirst();
    cancelSecond();
    if (listening) {
      stdin.off("data", onData);
      try {
        stdin.setRawMode(wasRaw);
      } catch {
        // Git Bash / mintty / closed ConPTY handles can throw on setRawMode restore.
      }
      // Put stdin back as we found it: in-TUI /login shares it with pi, which needs it flowing.
      if (!wasFlowing) stdin.pause();
      listening = false;
    }
  }
  return { signal: ac.signal, setOpened: (o) => { opened = opened || o; }, stop };
}

/**
 * Browser sign-in: the server makes a one-time link and a short confirmation
 * code, the user approves on freepi.ai, and we poll for the JWT. Returns the
 * token, or undefined when no browser could be opened (the caller then uses
 * the device-code flow). Throws on timeout, cancel, or a failed start.
 *
 * Experiment arms come from the server (connect.experiments). Without them this is the original flow.
 */
export async function runConnectLogin(
  deps: DeviceLoginDeps,
  attribution: Attribution = {},
  opts: { headless?: boolean } = {},
): Promise<string | undefined> {
  let connect = await startConnect(deps.baseUrl, CONSENT_VERSION, attribution, {
    os: process.platform,
    cli_version: CLI_VERSION,
  });
  // A non-https link is never printed or opened; the caller falls back to the device code.
  const connectUrl = safeUrl(connect.connect_url);
  if (!connectUrl) throw new Error("browser sign-in did not return a valid https link");
  connect = { ...connect, connect_url: connectUrl, confirm_code: clean(connect.confirm_code) };
  const arms = connect.experiments;
  const hooks = deps.signinHooks ?? {};
  // Telemetry only when the server enrolled us (arms present); never awaited on the sign-in path.
  const report = (event: FunnelEventName): Promise<void> =>
    arms
      ? reportFunnelEvent(deps.baseUrl, event, { sessionId: connect.session_id, jwt: deps.jwt, fetchImpl: deps.fetchImpl })
      : Promise.resolve();
  deps.log(opts.headless ? formatHeadlessPrompt(connect) : formatConnectPrompt(connect, undefined, deps.boxed, arms?.signin_copy ?? "control"));

  let browserOpened = opts.headless === true;
  if (!opts.headless) {
    try {
      browserOpened = (await deps.openBrowser(connectUrl)) !== false;
    } catch {
      browserOpened = false;
    }
  }
  if (!browserOpened) {
    void report("browser_open_failed");
    deps.log(CONNECT_BROWSER_FAILED_LINE);
    return undefined;
  }

  deps.log(LOGIN_WAITING_LINE.replace("GitHub", "browser sign-in"));

  // While experiments are on, Ctrl-C reports that the CLI exited before completion (best effort, 1 s cap).
  const exit = hooks.exit ?? ((code: number) => process.exit(code));
  const interrupt = () => {
    void Promise.race([report("signin_exited"), new Promise((r) => setTimeout(r, 1000))]).finally(() => exit(130));
  };
  if (arms) process.once("SIGINT", interrupt);

  const nudge =
    arms?.signin_nudge === "help"
      ? startSigninNudge({ log: deps.log, url: connectUrl, code: connect.confirm_code, report, onInterrupt: interrupt, hooks })
      : undefined;

  const deadline = (deps.now ?? Date.now)() + connect.expires_in * 1000;
  try {
    const token = await pollForToken(deps.baseUrl, connect.session_id, connect.interval, deps.sleep, {
      deadline,
      now: deps.now,
      jwt: deps.jwt,
      fetchImpl: deps.fetchImpl,
      endpoint: "/auth/connect/poll",
      pollSecret: connect.poll_secret,
      signal: nudge?.signal,
      onPending: (body) => nudge?.setOpened(body.opened === true),
      // The request lasts 30 minutes; after the first 10, poll every 10 s instead of every 2 s.
      slowAfterMs: 10 * 60_000,
      // Generous per-request timeout: the server claims the delivery before it signs the JWT, so a
      // short one could fire after the claim — and the retry would land on 409 already_used.
      requestTimeoutMs: 120_000,
    });
    return token;
  } catch (err) {
    // The user pressed D: the caller runs the device-code flow.
    if (err instanceof PollAbortedError) return undefined;
    throw err;
  } finally {
    nudge?.stop();
    if (arms) process.off("SIGINT", interrupt);
  }
}

export interface AutoLoginOptions {
  /** --device-login: skip the browser sign-in. */
  forceDevice?: boolean;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
}

/**
 * The login every entry point uses: browser sign-in first, GitHub device code
 * when forced (flag or FREEPI_DEVICE_LOGIN), when no browser is possible, when
 * the browser fails to open, or when the server cannot start a browser
 * sign-in. A timeout or a Cancel is final: it is the user's answer, not a failure.
 */
export async function runLoginAuto(
  deps: DeviceLoginDeps,
  attribution: Attribution = {},
  opts: AutoLoginOptions = {},
): Promise<string> {
  const env = opts.env ?? process.env;
  const forced = opts.forceDevice || env.FREEPI_DEVICE_LOGIN === "1" || env.FREEPI_DEVICE_LOGIN === "true";
  if (!forced) {
    // No browser here (SSH, no display): the same connect link, opened on any other device.
    const headless = !browserLikelyAvailable(env, opts.platform);
    try {
      const token = await runConnectLogin(deps, attribution, { headless });
      if (token) return token;
    } catch (err) {
      // A lost delivery (already_used) is terminal like a timeout or cancel: the token is gone
      // server-side, so falling back to a device code would just bury the real problem.
      if (
        err instanceof LoginTimeoutError ||
        err instanceof LoginDeniedError ||
        err instanceof LoginAlreadyUsedError
      ) {
        throw err;
      }
      deps.log(CONNECT_FALLBACK_LINE);
    }
  }
  return runDeviceLogin(deps, attribution);
}

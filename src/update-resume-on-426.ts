// Mid-session upgrade_required (HTTP 426): treatment offers to update and
// continue this session. Control (and the flag off) keep today's server npx
// message. Relaunch reuses relaunch.ts; reopen reuses --session.

import { EXACT_SEMVER } from "./npm-cli";

export const UPDATE_RESUME_ON_426 = "update_resume_on_426";

/** Exact treatment prompt. Enter accepts. */
export const UPDATE_RESUME_PROMPT = "Freepi needs an update. Press Enter to update and continue this session.";

/** Child env: at most one auto-relaunch per session. */
export const UPDATE_RESUME_ATTEMPTED_ENV = "FREEPI_UPDATE_RESUME_ATTEMPTED";

export type UpdateResumeFallbackReason =
  | "auto_update_off"
  | "npm_unhealthy"
  | "loop_guard"
  | "non_tty"
  | "spawn_error";

export type UpdateResumeEvent =
  | "upgrade_required_prompt"
  | "upgrade_required_accepted"
  | "relaunch_attempted"
  | "relaunch_fallback"
  | "session_resumed"
  | "relaunch_abort"
  | "relaunch_error"
  | "relaunch_crash";

export interface UpdateResumeState {
  variant: "control" | "treatment";
  latest?: string;
  requested?: { sessionId: string };
  prompted?: boolean;
  skipReason?: () => UpdateResumeFallbackReason | undefined;
  report?: (event: UpdateResumeEvent, extra?: { reason?: UpdateResumeFallbackReason }) => void;
  /**
   * Re-read GET /client-version at 426 time. Startup `ok` omits `latest`, and
   * a later min bump needs the target the server requires now.
   */
  refreshLatest?: () => Promise<string | undefined>;
  /**
   * Optional platform/install-method-aware fallback copy (with cache-clearing
   * commands) shown when auto-update + relaunch cannot run mid-session.
   */
  fallbackMessage?: () => string;
}

/**
 * InteractiveMode.shutdown process.exits 0 for both the extension/TUI path
 * and SIGTERM (`shutdown({ fromSignal: true })`). Only the former is the
 * update handoff; a signal stop must not spawn a replacement CLI.
 */
export function isUpdateResumeHandoffExit(opts: {
  requested: boolean;
  exitCode: number;
  signalStop: boolean;
}): boolean {
  return opts.requested && opts.exitCode === 0 && !opts.signalStop;
}

const SESSION_ID = /^[A-Za-z0-9._:-]{1,200}$/;

/** Session ids that are safe to pass as `--session` to a relaunched npx. */
export function persistableSessionId(id: string | undefined): string | undefined {
  if (!id || !SESSION_ID.test(id)) return undefined;
  return id;
}

/**
 * Original user argv plus `--session <id>`, stripping a prior `--session`,
 * `-c` / `--continue` / `--resume`, or `--new` so the child reopens this session.
 */
export function argvWithSession(argv: readonly string[], sessionId: string): string[] {
  let args = [...argv];
  if (/(^|[\\/])(node|bun)(\.exe)?$/i.test(args[0] ?? "")) args = args.slice(2);
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--session") {
      if (args[i + 1] && !args[i + 1]!.startsWith("--")) i += 1;
      continue;
    }
    if (a.startsWith("--session=")) continue;
    if (a === "-c" || a === "--continue" || a === "--resume" || a === "--new") continue;
    out.push(a);
  }
  out.push("--session", sessionId);
  return out;
}

export function updateResumeSkipReason(opts: {
  env: Record<string, string | undefined>;
  autoUpdateEnabled: boolean;
  tty: boolean;
  latest: string | undefined;
  npmCliPresent: boolean;
}): UpdateResumeFallbackReason | undefined {
  if (opts.env[UPDATE_RESUME_ATTEMPTED_ENV] || opts.env.FREEPI_AUTO_UPDATED) return "loop_guard";
  if ("FREEPI_NO_AUTO_UPDATE" in opts.env || !opts.autoUpdateEnabled) return "auto_update_off";
  if (!opts.tty) return "non_tty";
  if (!opts.latest || !EXACT_SEMVER.test(opts.latest) || !opts.npmCliPresent) return "npm_unhealthy";
  return undefined;
}

export interface UpgradeRequiredCtx {
  mode?: string;
  hasUI?: boolean;
  ui: {
    confirm: (title: string, message?: string) => Promise<boolean | undefined>;
    notify: (message: string, level?: string) => void;
  };
  sessionManager?: { getSessionId?: () => string };
  shutdown?: () => void | Promise<void>;
}

const EARLY_SKIP = new Set<UpdateResumeFallbackReason>(["loop_guard", "auto_update_off", "non_tty"]);

function notifyFallback(ctx: UpgradeRequiredCtx, state: UpdateResumeState): "handled" | "fallback" {
  if (!state.fallbackMessage) return "fallback";
  ctx.ui.notify(state.fallbackMessage(), "info");
  return "handled";
}

/**
 * Treatment + relaunch possible: prompt, on Enter persist the session and
 * request TUI shutdown. InteractiveMode.shutdown process.exits; run.ts
 * intercepts that exit and relaunches. Otherwise return "fallback" and the
 * caller shows today's server npx message (or `state.fallbackMessage()` when wired).
 */
export async function handleMidSessionUpgradeRequired(opts: {
  ctx: UpgradeRequiredCtx;
  envelope: { code: string; message: string };
  state: UpdateResumeState;
}): Promise<"handled" | "fallback"> {
  const { ctx, envelope, state } = opts;
  if (envelope.code !== "upgrade_required") return "fallback";
  if (state.variant !== "treatment") return notifyFallback(ctx, state);
  if (state.prompted) return notifyFallback(ctx, state);

  const early = state.skipReason?.();
  if (early && EARLY_SKIP.has(early)) {
    state.prompted = true;
    state.report?.("relaunch_fallback", { reason: early });
    return notifyFallback(ctx, state);
  }

  if (state.refreshLatest) {
    const refreshed = await state.refreshLatest();
    if (refreshed) state.latest = refreshed;
  }

  const skip = state.skipReason?.();
  if (skip) {
    state.prompted = true;
    state.report?.("relaunch_fallback", { reason: skip });
    return notifyFallback(ctx, state);
  }

  if (ctx.mode !== "tui" || ctx.hasUI === false) {
    state.prompted = true;
    state.report?.("relaunch_fallback", { reason: "non_tty" });
    return notifyFallback(ctx, state);
  }

  const sessionId = persistableSessionId(ctx.sessionManager?.getSessionId?.());
  if (!sessionId) return notifyFallback(ctx, state);

  state.prompted = true;
  state.report?.("upgrade_required_prompt");
  let accepted: boolean | undefined;
  try {
    accepted = await ctx.ui.confirm(UPDATE_RESUME_PROMPT, "");
  } catch {
    state.report?.("relaunch_abort");
    return notifyFallback(ctx, state);
  }
  if (accepted !== true) return notifyFallback(ctx, state);

  state.report?.("upgrade_required_accepted");
  state.requested = { sessionId };
  try {
    await ctx.shutdown?.();
  } catch {
    // TUI may already be closing; the caller still relaunches from `requested`.
  }
  return "handled";
}

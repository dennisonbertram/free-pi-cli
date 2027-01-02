// Resume-on-launch: offer to continue the last pi session in this folder
// when the server assigns treatment. Reuses SessionManager + --session;
// no parallel store. User copy stays short and plain.

import { userArgv } from "./run-flags";

export const RESUME_ON_LAUNCH_EXPERIMENT = "resume_on_launch";
export const DEFAULT_RESUME_RECENT_HOURS = 48;

export const RESUME_PROMPT_SUFFIX = " [Y/n] ";

/** `-c` matches Claude Code / OpenCode; `--resume` is the older long alias of `--continue`. */
export function isContinueFlag(arg: string): boolean {
  return arg === "-c" || arg === "--continue" || arg === "--resume";
}

export const CONTINUE_NO_SESSION_NOTE = "No earlier session in this folder; starting a new one.";
export const CONTINUE_UNREADABLE_NOTE = "Could not reopen the last session; starting a new one.";

export interface RecentSession {
  id: string;
  modified: Date;
  firstMessage?: string;
  /** Custom session name (pi session_info entries), when the user set one. */
  name?: string;
}

export interface ResumeFlags {
  session?: string;
  sessionError?: string;
  continueLast: boolean;
  startNew: boolean;
  hasPrompt: boolean;
}

/**
 * Startup flags that skip or force resume. `--session` is the existing
 * resume path; `-c`/`--continue`/`--resume` take the latest session in this
 * folder; `--new` starts fresh. A leftover positional is treated as a
 * prompt and skips the offer.
 */
export function parseResumeFlags(argv: readonly string[]): ResumeFlags {
  const args = userArgv(argv);
  let session: string | undefined;
  let sessionError: string | undefined;
  let continueLast = false;
  let startNew = false;
  let hasPrompt = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === "--session") {
      const value = args[i + 1];
      if (!value || value.startsWith("--")) {
        sessionError = "Missing value for --session";
      } else {
        session = value;
        i += 1;
      }
      continue;
    }
    if (arg.startsWith("--session=")) {
      const value = arg.slice("--session=".length);
      if (!value) sessionError = "Missing value for --session";
      else session = value;
      continue;
    }
    if (isContinueFlag(arg)) {
      continueLast = true;
      continue;
    }
    if (arg === "--new") {
      startNew = true;
      continue;
    }
    if (arg === "--import") {
      if (args[i + 1] === "claude" || args[i + 1] === "codex" || args[i + 1] === "opencode") i += 1;
      continue;
    }
    if (arg === "--ref" || arg === "--src" || arg === "--redeem" || arg === "--model") {
      if (args[i + 1] && !String(args[i + 1]).startsWith("--")) i += 1;
      continue;
    }
    if (arg.startsWith("--ref=") || arg.startsWith("--src=") || arg.startsWith("--redeem=") || arg.startsWith("--model=")) continue;
    if (!arg.startsWith("-")) hasPrompt = true;
  }

  return { session, sessionError, continueLast, startNew, hasPrompt };
}

export function isRecentSession(modified: Date, recentHours: number, now: Date): boolean {
  const ageMs = now.getTime() - modified.getTime();
  return ageMs >= 0 && ageMs <= recentHours * 3_600_000;
}

export function recentHoursFromEnv(
  env: Record<string, string | undefined> = process.env,
  serverHours?: number,
): number {
  const raw = env.FREEPI_RESUME_RECENT_HOURS;
  if (raw !== undefined && raw !== "") {
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1) return n;
  }
  if (typeof serverHours === "number" && Number.isInteger(serverHours) && serverHours >= 1) {
    return serverHours;
  }
  return DEFAULT_RESUME_RECENT_HOURS;
}

export function formatResumeAge(modified: Date, now: Date): string {
  const deltaSec = Math.max(0, Math.floor((now.getTime() - modified.getTime()) / 1000));
  if (deltaSec < 60) return "just now";
  const minutes = Math.floor(deltaSec / 60);
  if (minutes < 60) return minutes === 1 ? "1 minute ago" : `${minutes} minutes ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return hours === 1 ? "1 hour ago" : `${hours} hours ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return "yesterday";
  return `${days} days ago`;
}

function previewText(firstMessage: string | undefined): string | undefined {
  if (!firstMessage) return undefined;
  // Control characters (ESC sequences etc.) would reach the terminal raw; names and first messages are stored text.
  const oneLine = firstMessage.replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!oneLine) return undefined;
  return oneLine.length > 60 ? `${oneLine.slice(0, 57)}...` : oneLine;
}

/** One-line offer. A custom session name is the label the user chose, so it leads. */
export function formatResumePrompt(session: RecentSession, now: Date = new Date()): string {
  const age = formatResumeAge(session.modified, now);
  const name = previewText(session.name);
  if (name) return `Continue last session "${name}" from ${age}?${RESUME_PROMPT_SUFFIX}`;
  const preview = previewText(session.firstMessage);
  const body = preview
    ? `Continue last session from ${age}: ${preview}?`
    : `Continue last session from ${age}?`;
  return `${body}${RESUME_PROMPT_SUFFIX}`;
}

/**
 * First keypress: Y/Enter = yes (default), n = no.
 * Returns null for Ctrl-C so the caller can exit.
 */
export function parseResumeKeypress(raw: string): boolean | null {
  if (raw === "\x03") return null;
  const ch = raw.slice(0, 1);
  if (ch === "n" || ch === "N") return false;
  return true;
}

export interface ResumePromptDeps {
  stdinIsTTY: boolean;
  write: (text: string) => void;
  askKey: (prompt: string) => Promise<string>;
  now?: Date;
}

export async function promptResume(session: RecentSession, deps: ResumePromptDeps): Promise<boolean | "aborted"> {
  if (!deps.stdinIsTTY) return false;
  const prompt = formatResumePrompt(session, deps.now ?? new Date());
  const raw = await deps.askKey(prompt);
  const parsed = parseResumeKeypress(raw);
  if (parsed === null) return "aborted";
  deps.write("\n");
  return parsed;
}

export async function readOneKeypress(
  prompt: string,
  stdin: NodeJS.ReadStream = process.stdin,
  stdout: NodeJS.WriteStream = process.stdout,
): Promise<string> {
  stdout.write(prompt);
  const wasRaw = stdin.isRaw;
  if (typeof stdin.setRawMode === "function") {
    try {
      stdin.setRawMode(true);
    } catch {
      // Git Bash / mintty / unusual ConPTY states can reject setRawMode; line-buffered input still works.
    }
  }
  stdin.resume();
  return await new Promise((resolve) => {
    const onData = (chunk: Buffer | string) => {
      stdin.off("data", onData);
      if (typeof stdin.setRawMode === "function") {
        try {
          stdin.setRawMode(wasRaw ?? false);
        } catch {
          // Best-effort restore.
        }
      }
      stdin.pause();
      resolve(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    };
    stdin.once("data", onData);
  });
}

export async function promptResumeInteractive(session: RecentSession): Promise<boolean | "aborted"> {
  return promptResume(session, {
    stdinIsTTY: process.stdin.isTTY === true,
    write: (text) => {
      process.stdout.write(text);
    },
    askKey: (prompt) => readOneKeypress(prompt),
  });
}

// Per-repo state for /dream: tracks when each folder was last consolidated,
// when we last nudged the user about it, and backs off after ignored nudges.
// Best-effort: corrupt or unwritable state never
// crashes launch or blocks a session.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { atomicRenameSync } from "./atomic-rename";
import { getDreamStatePath } from "./paths";

export const DREAM_NUDGE_MIN_SESSIONS = 5;
export const DREAM_NUDGE_AGED_MIN_SESSIONS = 3;
export const DREAM_NUDGE_AGED_DAYS = 7;
export const DREAM_NUDGE_COOLDOWN_HOURS = 48;
export const DREAM_NUDGE_BACKOFF_HOURS = 24 * 7;

export interface RepoDreamState {
  lastDreamAt?: string;
  lastNudgedAt?: string;
  /** How many times we nudged since the last /dream run (used to back off). */
  nudgedSinceDream?: number;
}

export type DreamStateMap = Record<string, RepoDreamState>;

/** Stable short hash for a resolved working directory path. */
export function repoKey(cwd: string): string {
  return createHash("sha256").update(resolve(cwd)).digest("hex").slice(0, 16);
}

export function readDreamState(agentDir: string): DreamStateMap {
  const path = getDreamStatePath(agentDir);
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as DreamStateMap;
    }
  } catch {
    // Missing or corrupt state starts fresh.
  }
  return {};
}

export function writeDreamState(agentDir: string, state: DreamStateMap): void {
  const path = getDreamStatePath(agentDir);
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
    atomicRenameSync(tmp, path);
  } catch {
    // Best-effort persistence.
  }
}

export function getRepoDreamState(agentDir: string, cwd: string): RepoDreamState {
  return readDreamState(agentDir)[repoKey(cwd)] ?? {};
}

export function markDreamCompleted(agentDir: string, cwd: string, now: Date = new Date()): void {
  const state = readDreamState(agentDir);
  state[repoKey(cwd)] = {
    lastDreamAt: now.toISOString(),
    nudgedSinceDream: 0,
  };
  writeDreamState(agentDir, state);
}

export function resetRepoDreamState(agentDir: string, cwd: string): void {
  const state = readDreamState(agentDir);
  delete state[repoKey(cwd)];
  writeDreamState(agentDir, state);
}

export function markDreamNudged(agentDir: string, cwd: string, now: Date = new Date()): void {
  const state = readDreamState(agentDir);
  const key = repoKey(cwd);
  const prev = state[key] ?? {};
  state[key] = {
    ...prev,
    lastNudgedAt: now.toISOString(),
    nudgedSinceDream: (prev.nudgedSinceDream ?? 0) + 1,
  };
  writeDreamState(agentDir, state);
}

/**
 * Whether this folder is due for a gentle /dream nudge:
 * - >= 5 unreviewed non-trivial sessions, OR (>= 3 sessions and >= 7 days since last dream)
 * - Not nudged in the last 48h (backs off to 7d after 2 ignored nudges)
 */
export function shouldNudgeDream(o: {
  unreviewedSessions: number;
  friction?: boolean;
  state: RepoDreamState;
  now?: Date;
}): boolean {
  const now = o.now ?? new Date();
  const { unreviewedSessions, state } = o;

  const daysSince = state.lastDreamAt ? (now.getTime() - Date.parse(state.lastDreamAt)) / 86_400_000 : 0;
  const threshold = o.friction || daysSince >= DREAM_NUDGE_AGED_DAYS
    ? DREAM_NUDGE_AGED_MIN_SESSIONS
    : DREAM_NUDGE_MIN_SESSIONS;
  if (unreviewedSessions < threshold) return false;

  if (state.lastNudgedAt) {
    const hoursSinceNudge = (now.getTime() - Date.parse(state.lastNudgedAt)) / 3_600_000;
    const cooldown =
      (state.nudgedSinceDream ?? 0) >= 2 ? DREAM_NUDGE_BACKOFF_HOURS : DREAM_NUDGE_COOLDOWN_HOURS;
    if (Number.isFinite(hoursSinceNudge) && hoursSinceNudge < cooldown) {
      return false;
    }
  }
  return true;
}

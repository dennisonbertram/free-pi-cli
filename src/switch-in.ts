// switch_in experiment (treatment only): on a new account's first launch in this
// folder, offer to pick up a recent Claude Code / Codex / OpenCode session.
// Discovery, redaction and summarization are the #727 import pipeline. This file
// is the first-launch offer, the local decline marker, and the 7-day window.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildHandoff } from "./import-handoff";
import { listFolderSessions, parseSession, SOURCE_LABEL, type ParsedSession, type SessionRef } from "./import-sessions";
import { getFreePiAgentDir } from "./paths";

export const SWITCH_IN_EXPERIMENT = "switch_in";
export const SWITCH_IN_WINDOW_MS = 7 * 24 * 3_600_000;

export function switchInOfferLine(tool: string): string {
  return `Pick up where you left off in ${tool}? (y/n)`;
}

/** y/Y accept, n/N decline, Ctrl-C abort. Enter and other keys (including a paste) are ignored. */
export function parseSwitchInKey(raw: string): boolean | "abort" | undefined {
  if (raw === "\x03") return "abort";
  if (raw === "\r" || raw === "\n") return undefined;
  if (raw === "y" || raw === "Y") return true;
  if (raw === "n" || raw === "N" || raw === "\x1b") return false;
  return undefined;
}

function folderKey(cwd: string): string {
  return createHash("sha256").update(cwd).digest("hex").slice(0, 16);
}

export function getSwitchInDeclineDir(agentDir: string = getFreePiAgentDir()): string {
  return join(agentDir, "switch-in-declined");
}

export function getSwitchInDeclinePath(cwd: string, agentDir: string = getFreePiAgentDir()): string {
  return join(getSwitchInDeclineDir(agentDir), folderKey(cwd));
}

export function switchInDeclined(cwd: string, agentDir: string = getFreePiAgentDir()): boolean {
  return existsSync(getSwitchInDeclinePath(cwd, agentDir));
}

export function recordSwitchInDecline(cwd: string, agentDir: string = getFreePiAgentDir()): void {
  const dir = getSwitchInDeclineDir(agentDir);
  mkdirSync(dir, { recursive: true });
  writeFileSync(getSwitchInDeclinePath(cwd, agentDir), "1");
}

export function isWithinSwitchInWindow(modified: Date, now: Date, windowMs: number = SWITCH_IN_WINDOW_MS): boolean {
  const age = now.getTime() - modified.getTime();
  return age >= 0 && age <= windowMs;
}

/** Newest Claude Code / Codex / OpenCode session for this folder, updated in the last 7 days. */
export async function findSwitchInSession(o: {
  cwd: string;
  home: string;
  now: Date;
  windowMs?: number;
}): Promise<SessionRef | undefined> {
  const found = await findReadableSwitchInSession(o);
  return found?.ref;
}

/** First in-window session that actually parses, skipping empty or unreadable files. */
export async function findReadableSwitchInSession(o: {
  cwd: string;
  home: string;
  now: Date;
  windowMs?: number;
}): Promise<ParsedSession | undefined> {
  const windowMs = o.windowMs ?? SWITCH_IN_WINDOW_MS;
  try {
    const refs = await listFolderSessions({ cwd: o.cwd, home: o.home, limit: 8 });
    let best: ParsedSession | undefined;
    for (const r of refs) {
      // Listed timestamps are newest-first and an upper bound for OpenCode fallbacks.
      // A date ahead of the clock does not prove every copy is too new; only too-old listed times stop the scan.
      if (best && r.modified.getTime() <= best.ref.modified.getTime()) break;
      if (o.now.getTime() - r.modified.getTime() > windowMs) break;
      let parsed: ParsedSession;
      try {
        parsed = await parseSession(r);
      } catch {
        continue;
      }
      if (parsed.messageCount === 0) continue;
      if (!isWithinSwitchInWindow(parsed.ref.modified, o.now, windowMs)) continue;
      if (!best || parsed.ref.modified.getTime() > best.ref.modified.getTime()) best = parsed;
    }
    return best;
  } catch {}
  return undefined;
}

export type SwitchInEvent = "offer_shown" | "offer_accepted" | "offer_declined";

export interface SwitchInDeps {
  cwd: string;
  home: string;
  agentDir: string;
  baseUrl: string;
  jwt: string;
  model?: string;
  now: Date;
  fetchImpl?: typeof fetch;
  askKey: (prompt: string) => Promise<string>;
  report: (event: SwitchInEvent) => void;
}

/**
 * Treatment-only first-launch offer. Returns the handoff message to seed the
 * session, "aborted" on Ctrl-C, "declined" on n, or undefined to start empty
 * without having asked (no session, unreadable file, earlier decline, failed
 * handoff). Nothing is sent to the model unless the user answers y.
 */
export async function prepareSwitchInOffer(d: SwitchInDeps): Promise<string | "aborted" | "declined" | undefined> {
  if (switchInDeclined(d.cwd, d.agentDir)) return undefined;
  const parsed = await findReadableSwitchInSession({ cwd: d.cwd, home: d.home, now: d.now });
  if (!parsed) return undefined;

  const tool = SOURCE_LABEL[parsed.ref.source];
  d.report("offer_shown");
  let prompt = `${switchInOfferLine(tool)} `;
  let answer: boolean | "abort" | undefined;
  while (answer === undefined) {
    answer = parseSwitchInKey(await d.askKey(prompt));
    prompt = "";
  }
  if (answer === "abort") return "aborted";
  if (!answer) {
    try {
      recordSwitchInDecline(d.cwd, d.agentDir);
    } catch {}
    d.report("offer_declined");
    return "declined";
  }
  d.report("offer_accepted");
  try {
    const { message } = await buildHandoff(parsed, {
      baseUrl: d.baseUrl,
      getToken: () => d.jwt,
      model: d.model,
      fetchImpl: d.fetchImpl,
    });
    return message;
  } catch {
    return undefined;
  }
}

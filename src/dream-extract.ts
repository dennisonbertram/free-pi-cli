// Local pi session scanner & digest builder for /dream.
// Reads JSONL session files from the folder's session directory (no server calls),
// redacts secrets, and extracts high-signal events (user requests/corrections,
// tool errors, commands run, files touched, compactions) within a strict char cap.
import { privateMessageIndexes } from "@freepi/pi-ads";
import { existsSync, readdirSync, readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets } from "./import-sessions";

export const DREAM_MAX_SESSIONS = 10;
export const DREAM_MIN_MESSAGES = 4;
export const DREAM_TOTAL_DIGEST_CAP = 40_000;
export const DREAM_PER_SESSION_CAP = 5_000;
const MAX_SESSION_FILE_BYTES = 10 * 1024 * 1024; // skip >10MB outliers

export interface SessionDigest {
  id: string;
  filePath: string;
  modifiedAt: Date;
  messageCount: number;
  compactions: number;
  toolErrors: number;
  digest: string;
}

interface RawEntry {
  type?: string;
  id?: string;
  timestamp?: string;
  summary?: string;
  message?: {
    role?: string;
    content?: unknown;
    isError?: boolean;
    toolName?: string;
  };
}

function clip(text: string, max: number): string {
  const clean = redactSecrets(text).replace(/\r\n/g, "\n").trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
}

function extractTextBlocks(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const out: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: string; text?: string };
    if (p.type === "text" && typeof p.text === "string" && p.text.trim()) {
      out.push(p.text);
    }
  }
  return out.join("\n");
}

function extractToolCalls(content: unknown): Array<{ name: string; args: Record<string, unknown> }> {
  if (!Array.isArray(content)) return [];
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  for (const part of content) {
    if (!part || typeof part !== "object") continue;
    const p = part as { type?: string; name?: string; arguments?: unknown };
    if (p.type === "toolCall" && typeof p.name === "string") {
      const args = p.arguments && typeof p.arguments === "object" ? (p.arguments as Record<string, unknown>) : {};
      calls.push({ name: p.name, args });
    }
  }
  return calls;
}

/** Parse one pi session JSONL file into a bounded, redacted digest. Returns undefined if trivial/unreadable. */
export function parsePiSessionForDream(filePath: string, modifiedAt: Date): SessionDigest | undefined {
  let raw: string;
  try {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > MAX_SESSION_FILE_BYTES) return undefined;
    raw = readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }

  let sessionId = filePath.split(/[\\/]/).pop()?.replace(/\.jsonl$/i, "") ?? "session";
  let messageCount = 0;
  let compactions = 0;
  let toolErrors = 0;

  const userMessages: string[] = [];
  const commands: string[] = [];
  const filesTouched = new Set<string>();
  const errors: string[] = [];
  const assistantNotes: string[] = [];

  const entries: RawEntry[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trimStart().startsWith("{")) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // A session can end with an incomplete record.
    }
  }
  // Compactions and tool results can also contain private context.
  if (privateMessageIndexes(entries).size) return undefined;
  for (const entry of entries) {
    if (entry.type === "session" && typeof entry.id === "string") {
      sessionId = entry.id;
      continue;
    }
    if (entry.type === "compaction") {
      compactions += 1;
      if (typeof entry.summary === "string" && entry.summary.trim()) {
        assistantNotes.push(`[compaction summary] ${clip(entry.summary, 600)}`);
      }
      continue;
    }
    if (entry.type !== "message" || !entry.message) continue;

    const msg = entry.message;
    if (msg.role === "user") {
      const text = extractTextBlocks(msg.content).trim();
      if (!text) continue;
      // Skip internal dream sessions if any ever land in session logs.
      if (/^\/dream(?:\s|$)/.test(text)) return undefined;
      messageCount += 1;
      userMessages.push(clip(text, 600));
    } else if (msg.role === "assistant") {
      messageCount += 1;
      const calls = extractToolCalls(msg.content);
      for (const call of calls) {
        const lower = call.name.toLowerCase();
        if (lower === "bash" || lower === "shell" || lower === "powershell") {
          const cmd = typeof call.args.command === "string" ? call.args.command : typeof call.args.cmd === "string" ? call.args.cmd : "";
          if (cmd.trim()) commands.push(clip(cmd, 200));
        }
        const pathArg =
          typeof call.args.path === "string"
            ? call.args.path
            : typeof call.args.file_path === "string"
              ? call.args.file_path
              : "";
        if (pathArg.trim()) filesTouched.add(clip(pathArg, 160));
      }
      const text = extractTextBlocks(msg.content).trim();
      if (text) assistantNotes.push(clip(text, 350));
    } else if (msg.role === "toolResult") {
      if (msg.isError) {
        toolErrors += 1;
        const errText = extractTextBlocks(msg.content);
        const toolLabel = msg.toolName || "tool";
        errors.push(`${toolLabel}: ${clip(errText || "(error)", 260)}`);
      }
    }
  }

  if (messageCount < DREAM_MIN_MESSAGES) return undefined;

  const dateStr = modifiedAt.toISOString().slice(0, 16).replace("T", " ");
  const sections: string[] = [
    `### Session ${sessionId.slice(0, 12)} (${dateStr} UTC, ${messageCount} msgs, ${toolErrors} tool errors${compactions ? `, ${compactions} compactions` : ""})`,
  ];

  // Keep first request + up to 6 subsequent user messages (corrections are gold).
  const pickedUsers =
    userMessages.length <= 7
      ? userMessages
      : [userMessages[0]!, ...userMessages.slice(-6)];
  if (pickedUsers.length > 0) {
    sections.push("User messages:\n" + pickedUsers.map((u) => `- ${u}`).join("\n"));
  }

  if (errors.length > 0) {
    const uniqErrors = [...new Set(errors)].slice(-8);
    sections.push("Tool errors:\n" + uniqErrors.map((e) => `- ${e}`).join("\n"));
  }

  if (commands.length > 0) {
    const uniqCmds = [...new Set(commands)].slice(-10);
    sections.push("Commands run:\n" + uniqCmds.map((c) => `- ${c}`).join("\n"));
  }

  if (filesTouched.size > 0) {
    const files = [...filesTouched].slice(0, 15);
    sections.push("Files touched: " + files.join(", "));
  }

  if (assistantNotes.length > 0) {
    const tail = assistantNotes.slice(-2);
    sections.push("Closing notes:\n" + tail.map((n) => `- ${n}`).join("\n"));
  }

  const full = redactSecrets(sections.join("\n\n"));
  const digest = full.length > DREAM_PER_SESSION_CAP ? `${full.slice(0, DREAM_PER_SESSION_CAP - 1)}…` : full;

  return {
    id: sessionId,
    filePath,
    modifiedAt,
    messageCount,
    compactions,
    toolErrors,
    digest,
  };
}

export interface ScanSessionsOptions {
  sessionDir: string;
  sinceIso?: string;
  maxSessions?: number;
  excludeSessionId?: string;
}

/**
 * Scan local pi JSONL sessions in `sessionDir` modified after `sinceIso`,
 * newest-first up to `maxSessions`, then returned in chronological order.
 */
export function scanSessionsForDream(opts: ScanSessionsOptions): SessionDigest[] {
  if (!existsSync(opts.sessionDir)) return [];
  const sinceMs = opts.sinceIso ? Date.parse(opts.sinceIso) : 0;
  const maxSessions = opts.maxSessions ?? DREAM_MAX_SESSIONS;

  let entries: string[];
  try {
    entries = readdirSync(opts.sessionDir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return [];
  }

  const candidates: Array<{ filePath: string; mtimeMs: number }> = [];
  for (const name of entries) {
    const filePath = join(opts.sessionDir, name);
    try {
      const st = lstatSync(filePath);
      if (!st.isFile()) continue;
      if (Number.isFinite(sinceMs) && sinceMs > 0 && st.mtimeMs <= sinceMs) continue;
      candidates.push({ filePath, mtimeMs: st.mtimeMs });
    } catch {
      continue;
    }
  }

  // Newest first so we pick the most recent non-trivial sessions up to the cap.
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);

  const digests: SessionDigest[] = [];
  for (const c of candidates) {
    if (digests.length >= maxSessions) break;
    const parsed = parsePiSessionForDream(c.filePath, new Date(c.mtimeMs));
    if (!parsed) continue;
    if (opts.excludeSessionId && parsed.id === opts.excludeSessionId) continue;
    digests.push(parsed);
  }

  // Chronological order so the consolidator sees how things evolved.
  return digests.reverse();
}

/** Fast count of unreviewed non-trivial sessions since `sinceIso` (for launch nudges). */
export function countUnreviewedSessions(sessionDir: string, sinceIso?: string, excludeSessionId?: string): number {
  return scanSessionsForDream({ sessionDir, sinceIso, excludeSessionId }).length;
}

/** Join session digests into one bounded string (never exceeds DREAM_TOTAL_DIGEST_CAP). */
export function combineDigests(digests: readonly SessionDigest[]): string {
  const parts: string[] = [];
  let total = 0;
  // Walk newest-first to guarantee recent sessions are kept if we hit the cap.
  for (let i = digests.length - 1; i >= 0; i--) {
    const d = digests[i]!.digest;
    if (total + d.length + 2 > DREAM_TOTAL_DIGEST_CAP) break;
    parts.unshift(d);
    total += d.length + 2;
  }
  return parts.join("\n\n");
}

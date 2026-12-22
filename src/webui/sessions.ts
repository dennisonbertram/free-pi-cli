// Session store for the web UI. Sessions are pi's own JSONL session files, in
// the same per-folder directory the CLI uses (getSessionDir), so a chat started
// in the terminal shows up in the web UI sidebar and vice versa.
import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager, type SessionInfo } from "@earendil-works/pi-coding-agent";
import { getSessionDir } from "../pi-launch";
import type { ProjectSummary, SessionSummary } from "./protocol";

const TITLE_MAX = 80;
const PREVIEW_MAX = 160;

/** One-line, length-capped version of a conversation snippet. */
export function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

export function sessionTitle(info: Pick<SessionInfo, "name" | "firstMessage">): string {
  if (info.name?.trim()) return info.name.trim();
  return clip(info.firstMessage, TITLE_MAX) || "New chat";
}

export function toSummary(info: SessionInfo, live = false, running = false): SessionSummary {
  return {
    id: info.id,
    cwd: info.cwd,
    ...(info.name?.trim() ? { name: info.name.trim() } : {}),
    title: sessionTitle(info),
    preview: clip(info.firstMessage, PREVIEW_MAX),
    createdAt: new Date(info.created).getTime(),
    updatedAt: new Date(info.modified).getTime(),
    messageCount: info.messageCount,
    live,
    running,
  };
}

export function sessionsDirFor(cwd: string, agentDir: string): string {
  return getSessionDir(cwd, agentDir);
}

/** Sessions for one project folder, newest first. Missing directories are empty. */
export async function listFolderSessions(cwd: string, agentDir: string): Promise<SessionInfo[]> {
  try {
    return await SessionManager.list(cwd, sessionsDirFor(cwd, agentDir));
  } catch {
    return [];
  }
}

export async function findSession(cwd: string, agentDir: string, id: string): Promise<SessionInfo | undefined> {
  const sessions = await listFolderSessions(cwd, agentDir);
  return sessions.find((session) => session.id === id);
}

/**
 * Replay a stored session as the message list the chat renders. Opening a
 * session manager is read-only until something appends to it.
 */
export async function readSessionMessages(
  cwd: string,
  agentDir: string,
  id: string,
): Promise<{ messages: unknown[]; session?: SessionInfo }> {
  const info = await findSession(cwd, agentDir, id);
  if (!info) return { messages: [] };
  try {
    const manager = SessionManager.open(info.path, sessionsDirFor(cwd, agentDir));
    return { messages: manager.buildSessionContext().messages, session: info };
  } catch {
    return { messages: [], session: info };
  }
}

/** Rename through pi's own `session_info` entry, so the CLI sees the name too. */
export async function renameSession(cwd: string, agentDir: string, id: string, name: string): Promise<boolean> {
  const info = await findSession(cwd, agentDir, id);
  if (!info) return false;
  const manager = SessionManager.open(info.path, sessionsDirFor(cwd, agentDir));
  manager.appendSessionInfo(name.trim());
  return true;
}

export async function deleteSession(cwd: string, agentDir: string, id: string): Promise<boolean> {
  const info = await findSession(cwd, agentDir, id);
  if (!info) return false;
  await unlink(info.path);
  return true;
}

/**
 * Every project folder that has sessions on this machine, most recently used
 * first. The folder name on disk is lossy, so the real path comes from each
 * session header.
 */
export async function listProjects(agentDir: string): Promise<ProjectSummary[]> {
  const root = join(agentDir, "sessions");
  let entries: string[];
  try {
    entries = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(root, entry.name));
  } catch {
    return [];
  }
  const byCwd = new Map<string, ProjectSummary>();
  await Promise.all(
    entries.map(async (dir) => {
      let infos: SessionInfo[];
      try {
        infos = await SessionManager.listAll(dir);
      } catch {
        return;
      }
      for (const info of infos) {
        if (!info.cwd) continue;
        const modified = new Date(info.modified).getTime();
        const existing = byCwd.get(info.cwd);
        if (existing) {
          existing.sessionCount += 1;
          existing.lastActive = Math.max(existing.lastActive, modified);
        } else {
          byCwd.set(info.cwd, { cwd: info.cwd, sessionCount: 1, lastActive: modified });
        }
      }
    }),
  );
  return [...byCwd.values()].sort((a, b) => b.lastActive - a.lastActive);
}

/** Cheap existence check used to reject a folder that is not a directory. */
export async function isDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

// Reads other coding agents' local session files (Claude Code, Codex, OpenCode) so free-pi can offer to
// continue that work. Everything here is read-only and tolerant: unknown line types and
// unparsable lines are skipped, and a file that yields no messages is reported as unreadable
// (messageCount 0) rather than throwing. Nothing leaves the machine from this file.
import { createReadStream, existsSync, realpathSync } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { redactSecrets } from "@freepi/shared/secret-patterns";
import { opencodeRefs, parseOpencodeSession } from "./import-opencode";

export type ImportSource = "claude" | "codex" | "opencode";
export const IMPORT_SOURCES: readonly ImportSource[] = ["claude", "codex", "opencode"];
export const SOURCE_LABEL: Record<ImportSource, string> = { claude: "Claude Code", codex: "Codex", opencode: "OpenCode" };

export function isImportSource(s: string): s is ImportSource {
  return s === "claude" || s === "codex" || s === "opencode";
}

export interface SessionRef {
  source: ImportSource;
  path: string;
  id: string;
  /** Folder the session ran in; "" when the file does not record one. */
  cwd: string;
  /** File modification time: when the session was last active. */
  modified: Date;
  /** Older OpenCode copies of this id in other stores. Picker shows one row; parse tries these if the newest copy is empty. */
  fallbacks?: SessionRef[];
}

export type ExtractEvent = { kind: "user" | "assistant" | "edit" | "command" | "error"; text: string };

export interface ParsedSession {
  ref: SessionRef;
  events: ExtractEvent[];
  /** User + assistant text messages. 0 means the file could not be read as a session. */
  messageCount: number;
  firstUserMessage: string;
}

// ---- folders --------------------------------------------------------------------------------

/** Nearest ancestor (or the folder itself) holding a `.git` entry. */
export function findGitRoot(cwd: string): string | undefined {
  let dir = cwd;
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir;
    const up = dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

const looksWindowsPath = (p: string): boolean => /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");

/** Normalize `/` vs `\` and drive-letter case on Windows so Claude Code and Codex cwds match reliably. */
function normalizeFolder(p: string, platform: NodeJS.Platform = process.platform): string {
  const win = platform === "win32" || looksWindowsPath(p);
  let s = win ? p.replace(/\\/g, "/") : p;
  if (win && /^[A-Za-z]:/.test(s)) s = `${s[0]!.toUpperCase()}${s.slice(1)}`;
  while (s.length > 1 && s.endsWith("/") && !(win && /^[A-Za-z]:\/$/.test(s))) {
    s = s.slice(0, -1);
  }
  return s;
}

function matchesAcceptedFolder(candidate: string, folders: Set<string>, platform: NodeJS.Platform): boolean {
  const norm = normalizeFolder(candidate, platform);
  if (folders.has(norm)) return true;
  if (platform === "win32" || looksWindowsPath(candidate)) {
    const low = norm.toLowerCase();
    for (const f of folders) {
      if (normalizeFolder(f, platform).toLowerCase() === low) return true;
    }
  }
  return false;
}

/** The folders whose sessions count as "this folder": the cwd, its real path, and the git root. */
export function acceptedFolders(cwd: string, platform: NodeJS.Platform = process.platform): Set<string> {
  const set = new Set<string>([normalizeFolder(cwd, platform)]);
  try {
    set.add(normalizeFolder(realpathSync(cwd), platform));
  } catch {}
  const root = findGitRoot(cwd);
  if (root) {
    set.add(normalizeFolder(root, platform));
    try {
      set.add(normalizeFolder(realpathSync(root), platform));
    } catch {}
  }
  return set;
}

/** Claude Code names a project folder after the cwd with every non-alphanumeric character as "-". */
export const claudeDirName = (cwd: string, platform: NodeJS.Platform = process.platform): string =>
  normalizeFolder(cwd, platform).replace(/[^a-zA-Z0-9]/g, "-");

// ---- discovery ------------------------------------------------------------------------------

/** First line of a file (at most 1 MB of it), read in small chunks. */
async function readFirstLine(path: string): Promise<string> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(64 * 1024);
    let text = "";
    for (let pos = 0; text.length < 1024 * 1024; pos += buf.length) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead === 0) break;
      text += buf.subarray(0, bytesRead).toString("utf8");
      const nl = text.indexOf("\n");
      if (nl !== -1) return text.slice(0, nl);
    }
    return text;
  } finally {
    await fh.close();
  }
}

/** The first `bytes` bytes of a file as text. */
async function readHead(path: string, bytes: number): Promise<string> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead).toString("utf8");
  } finally {
    await fh.close();
  }
}

/** Claude Code lines carry the session's cwd; the first few KB of a file nearly always include one. */
async function claudeCwd(path: string): Promise<string | undefined> {
  try {
    const m = /"cwd":("(?:[^"\\]|\\.)*")/.exec(await readHead(path, 256 * 1024));
    return m ? (JSON.parse(m[1]!) as string) : undefined;
  } catch {
    return undefined;
  }
}

// Session folders are only ever walked as real directories and files: a symlink anywhere below the
// session root (a link to ~/.ssh, say) is skipped, never followed. The root itself may be a link
// (dotfiles setups), so the walk is anchored at its real path and checked to stay inside it.
async function realRootOf(root: string): Promise<string | undefined> {
  return realpath(root).catch(() => undefined);
}
const inside = (realRoot: string, realPath: string) => realPath === realRoot || realPath.startsWith(realRoot + sep);

/** Real subdirectories (no links) of `dir`. */
async function subdirs(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory()).map((e) => e.name);
}

/** Real `.jsonl` files (no links) of `dir`, optionally only names starting with `prefix`. */
async function jsonlFiles(dir: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isFile() && e.name.startsWith(prefix) && e.name.endsWith(".jsonl")).map((e) => e.name);
}

async function claudeRefs(home: string, folders?: Set<string>, platform: NodeJS.Platform = process.platform): Promise<SessionRef[]> {
  const root = join(home, ".claude", "projects");
  const realRoot = await realRootOf(root);
  if (!realRoot) return [];
  const all = await subdirs(root);
  const foldDir = (name: string) =>
    platform === "win32" || (folders && [...folders].some(looksWindowsPath)) ? name.toLowerCase() : name;
  const wanted = folders ? new Set([...folders].map((f) => foldDir(claudeDirName(f, platform)))) : undefined;
  const out: SessionRef[] = [];
  for (const dir of all.filter((d) => !wanted || wanted.has(foldDir(d)))) {
    const realDir = await realpath(join(root, dir)).catch(() => undefined);
    if (!realDir || !inside(realRoot, realDir)) continue;
    for (const f of await jsonlFiles(join(root, dir))) {
      const path = join(root, dir, f);
      const st = await lstat(path).catch(() => undefined);
      if (!st?.isFile()) continue;
      const cwd = await claudeCwd(path);
      // The encoding is lossy (a/b-c and a/b/c collide), so trust a recorded cwd over the folder name.
      if (folders && cwd !== undefined && !matchesAcceptedFolder(cwd, folders, platform)) continue;
      out.push({
        source: "claude",
        path,
        id: f.slice(0, -".jsonl".length),
        cwd: cwd ?? [...(folders ?? [])].find((x) => foldDir(claudeDirName(x, platform)) === foldDir(dir)) ?? "",
        modified: st.mtime,
      });
    }
  }
  return out;
}

const CODEX_SCAN_LIMIT = 500;

async function codexRefs(home: string, folders: Set<string> | undefined, want: number, platform: NodeJS.Platform = process.platform): Promise<SessionRef[]> {
  const root = join(home, ".codex", "sessions");
  const realRoot = await realRootOf(root);
  if (!realRoot) return [];
  const files: string[] = [];
  const desc = (a: string, b: string) => (a < b ? 1 : -1);
  for (const y of (await subdirs(root)).sort(desc)) {
    for (const m of (await subdirs(join(root, y))).sort(desc)) {
      for (const d of (await subdirs(join(root, y, m))).sort(desc)) {
        for (const f of (await jsonlFiles(join(root, y, m, d), "rollout-")).sort(desc)) files.push(join(root, y, m, d, f));
      }
    }
  }
  // ponytail: newest 500 files by name only; a very old, long-running session could be missed.
  const out: SessionRef[] = [];
  for (const path of files.slice(0, CODEX_SCAN_LIMIT)) {
    if (out.length >= want) break;
    try {
      const meta = JSON.parse(await readFirstLine(path)) as { type?: string; payload?: { id?: string; cwd?: string; source?: unknown } };
      const p = meta.payload;
      if (meta.type !== "session_meta" || typeof p?.cwd !== "string") continue;
      if (typeof p.source === "object" && p.source !== null && "subagent" in p.source) continue;
      if (folders && !matchesAcceptedFolder(p.cwd, folders, platform)) continue;
      const st = await lstat(path);
      if (!st.isFile() || !inside(realRoot, await realpath(path))) continue;
      out.push({ source: "codex", path, id: typeof p.id === "string" ? p.id : basename(path, ".jsonl"), cwd: p.cwd, modified: st.mtime });
    } catch {}
  }
  return out;
}

const newestFirst = (a: SessionRef, b: SessionRef) => b.modified.getTime() - a.modified.getTime();

async function collect(
  home: string,
  source: ImportSource | undefined,
  folders: Set<string> | undefined,
  limit: number,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SessionRef[]> {
  const parts = await Promise.all([
    source === undefined || source === "claude" ? claudeRefs(home, folders, platform) : [],
    source === undefined || source === "codex" ? codexRefs(home, folders, limit, platform) : [],
    source === undefined || source === "opencode" ? opencodeRefs(home, folders, limit, new Date(), env, platform) : [],
  ]);
  return parts.flat().sort(newestFirst).slice(0, limit);
}

/** Sessions that ran in this folder (or its git root), newest first. */
export function listFolderSessions(o: { cwd: string; home: string; source?: ImportSource; limit?: number; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv }): Promise<SessionRef[]> {
  const platform = o.platform ?? process.platform;
  return collect(o.home, o.source, acceptedFolders(o.cwd, platform), o.limit ?? 10, platform, o.env);
}

/** The newest sessions from any folder. */
export function listRecentAnywhere(o: { home: string; source?: ImportSource; limit?: number; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv }): Promise<SessionRef[]> {
  return collect(o.home, o.source, undefined, o.limit ?? 5, o.platform ?? process.platform, o.env);
}

// ---- extraction -----------------------------------------------------------------------------

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function blocksText(content: unknown, types: readonly string[]): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b) => isObj(b) && typeof b.type === "string" && types.includes(b.type) && typeof b.text === "string")
    .map((b) => (b as { text: string }).text)
    .join("\n");
}

const CLAUDE_EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const CLAUDE_NOISE = /^\s*(<command-|<local-command|<system-reminder|<user-prompt-submit-hook|\[Request interrupted)/;

function claudeEvents(o: Record<string, unknown>, out: ExtractEvent[]): void {
  if (o.isSidechain === true || o.isMeta === true || !isObj(o.message)) return;
  const content = o.message.content;
  if (o.type === "user") {
    if (typeof content === "string") {
      if (content.trim() && !CLAUDE_NOISE.test(content)) out.push({ kind: "user", text: content });
      return;
    }
    if (!Array.isArray(content)) return;
    for (const b of content) {
      if (!isObj(b)) continue;
      if (b.type === "text" && typeof b.text === "string" && b.text.trim() && !CLAUDE_NOISE.test(b.text)) {
        out.push({ kind: "user", text: b.text });
      } else if (b.type === "tool_result" && b.is_error === true) {
        const t = blocksText(b.content, ["text"]);
        if (t.trim()) out.push({ kind: "error", text: t });
      }
    }
  } else if (o.type === "assistant" && Array.isArray(content)) {
    for (const b of content) {
      if (!isObj(b)) continue;
      if (b.type === "text" && typeof b.text === "string" && b.text.trim()) {
        out.push({ kind: "assistant", text: b.text });
      } else if (b.type === "tool_use" && typeof b.name === "string" && isObj(b.input)) {
        const input = b.input;
        if (CLAUDE_EDIT_TOOLS.has(b.name)) {
          const p = input.file_path ?? input.notebook_path ?? input.path;
          if (typeof p === "string") out.push({ kind: "edit", text: p });
        } else if (b.name === "Bash" && typeof input.command === "string") {
          out.push({ kind: "command", text: input.command });
        }
      }
    }
  }
}

const PATCH_FILE = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm;
const CODEX_INJECTED = /^\s*(?:<([A-Za-z_]+)>[\s\S]*<\/\1>\s*$|# AGENTS\.md instructions)/;
const CODEX_FAILED = /^\s*(?:exit code:?\s*[1-9]|.*exited with code [1-9]|script failed)/i;
const SHELLS = new Set(["bash", "sh", "zsh", "fish"]);

function patchEdits(text: string, out: ExtractEvent[]): boolean {
  let found = false;
  for (const m of text.matchAll(PATCH_FILE)) {
    out.push({ kind: "edit", text: m[1]!.trim() });
    found = true;
  }
  return found;
}

function shellCommand(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) {
    const a = v as string[];
    if (a.length >= 3 && SHELLS.has(basename(a[0]!)) && /^-\w*c$/.test(a[1]!)) return a[2];
    return a.join(" ");
  }
  return undefined;
}

function tryJson(s: unknown): unknown {
  if (typeof s !== "string") return s;
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

function codexEvents(o: Record<string, unknown>, out: ExtractEvent[]): void {
  const p = o.payload;
  if (o.type !== "response_item" || !isObj(p)) return;
  switch (p.type) {
    case "message": {
      if (p.role === "user") {
        const t = blocksText(p.content, ["input_text", "text"]);
        if (t.trim() && !CODEX_INJECTED.test(t)) out.push({ kind: "user", text: t });
      } else if (p.role === "assistant") {
        const t = blocksText(p.content, ["output_text", "text"]);
        if (t.trim()) out.push({ kind: "assistant", text: t });
      }
      return;
    }
    case "function_call": {
      if (typeof p.arguments === "string" && patchEdits(p.arguments, out)) return;
      const args = tryJson(p.arguments);
      if (isObj(args) && /shell|exec/i.test(String(p.name))) {
        const cmd = shellCommand(args.command ?? args.cmd);
        if (cmd) out.push({ kind: "command", text: cmd });
      }
      return;
    }
    case "local_shell_call": {
      const cmd = isObj(p.action) ? shellCommand(p.action.command) : undefined;
      if (cmd) out.push({ kind: "command", text: cmd });
      return;
    }
    case "custom_tool_call": {
      const input = typeof p.input === "string" ? p.input : "";
      if (patchEdits(input, out)) return;
      const first = input.split("\n").find((l) => l.trim());
      if (first) out.push({ kind: "command", text: first });
      return;
    }
    case "function_call_output":
    case "custom_tool_call_output": {
      const parsed = tryJson(p.output);
      if (isObj(parsed) && isObj(parsed.metadata) && typeof parsed.metadata.exit_code === "number") {
        if (parsed.metadata.exit_code !== 0 && typeof parsed.output === "string") out.push({ kind: "error", text: parsed.output });
        return;
      }
      const text = blocksText(p.output, ["input_text", "output_text", "text"]);
      if (CODEX_FAILED.test(text)) out.push({ kind: "error", text: text });
      return;
    }
  }
}

export const MAX_EVENTS = 5000;
const MAX_READ_BYTES = 8 * 1024 * 1024;
const HEAD_BYTES = 1024 * 1024;
const MAX_LINE_CHARS = 1_000_000;
/** Per-kind text caps, applied after redaction. They match what the extract and fallback use anyway. */
const TEXT_CAP: Record<ExtractEvent["kind"], number> = { user: 4_000, assistant: 4_000, edit: 400, command: 400, error: 400 };

/**
 * Lines of a file region, never holding a line over MAX_LINE_CHARS in memory: an over-long line is
 * dropped as it streams in. `end` is an inclusive byte offset.
 */
async function* readLines(path: string, start = 0, end?: number): AsyncGenerator<string> {
  const stream = createReadStream(path, { encoding: "utf8", start, end, highWaterMark: 64 * 1024 });
  let pending = "";
  let skipping = false;
  for await (const chunk of stream as AsyncIterable<string>) {
    let from = 0;
    for (;;) {
      const nl = chunk.indexOf("\n", from);
      if (nl === -1) {
        if (!skipping) {
          pending += chunk.slice(from);
          if (pending.length > MAX_LINE_CHARS) {
            pending = "";
            skipping = true;
          }
        }
        break;
      }
      if (skipping) skipping = false;
      else {
        const line = pending + chunk.slice(from, nl);
        pending = "";
        if (line.length <= MAX_LINE_CHARS) yield line;
      }
      from = nl + 1;
    }
  }
  if (!skipping && pending) yield pending;
}

function eventsFromLine(ref: SessionRef, line: string): ExtractEvent[] {
  const out: ExtractEvent[] = [];
  try {
    const o = JSON.parse(line) as unknown;
    if (isObj(o)) {
      if (ref.source === "claude") claudeEvents(o, out);
      else if (ref.source === "codex") codexEvents(o, out);
    }
  } catch {
    // junk line: skip
  }
  // Redact first, then cut, so a secret straddling the cut cannot leave a readable prefix.
  return out.map((e) => ({ kind: e.kind, text: redactSecrets(e.text).slice(0, TEXT_CAP[e.kind]) }));
}

/**
 * Reads one session file into events. Never throws: an unreadable file has messageCount 0.
 * Memory is bounded: lines over 1 MB are skipped, only the newest MAX_EVENTS events are kept (plus
 * the first request), and a file over 8 MB is read from its last 8 MB (the first request still comes
 * from the file's first MB).
 */
export async function parseSession(ref: SessionRef): Promise<ParsedSession> {
  if (ref.source === "opencode") return parseOpencodeSession(ref);
  let events: ExtractEvent[] = [];
  let first: ExtractEvent | undefined;
  let messageCount = 0;
  const take = (line: string) => {
    for (const e of eventsFromLine(ref, line)) {
      if (e.kind === "user" || e.kind === "assistant") messageCount++;
      if (!first && e.kind === "user") first = e;
      events.push(e);
      if (events.length > MAX_EVENTS * 2) events = events.slice(-MAX_EVENTS);
    }
  };
  try {
    const size = (await stat(ref.path)).size;
    if (size > MAX_READ_BYTES) {
      for await (const line of readLines(ref.path, 0, HEAD_BYTES - 1)) {
        if (first) break;
        for (const e of eventsFromLine(ref, line)) if (!first && e.kind === "user") first = e;
      }
      let partial = true; // the first line of a mid-file read is cut off
      for await (const line of readLines(ref.path, size - MAX_READ_BYTES)) {
        if (partial) {
          partial = false;
          continue;
        }
        take(line);
      }
    } else {
      for await (const line of readLines(ref.path)) take(line);
    }
  } catch {
    // unreadable file: whatever was read so far
  }
  events = events.slice(-MAX_EVENTS);
  if (first && !events.includes(first)) events.unshift(first);
  return { ref, events, messageCount, firstUserMessage: first?.text ?? "" };
}

/**
 * Cheap look for the picker: reads only the first MB. `readable` is true when a user or assistant
 * message shows up there, or when the file is bigger than that (cannot tell, so assume yes).
 */
export async function peekSession(ref: SessionRef): Promise<{ readable: boolean; firstUserMessage: string }> {
  if (ref.source === "opencode") {
    try {
      const p = await parseOpencodeSession(ref);
      return { readable: p.messageCount > 0, firstUserMessage: p.firstUserMessage };
    } catch {
      return { readable: false, firstUserMessage: "" };
    }
  }
  let readable = false;
  try {
    for await (const line of readLines(ref.path, 0, HEAD_BYTES - 1)) {
      for (const e of eventsFromLine(ref, line)) {
        if (e.kind === "user" || e.kind === "assistant") readable = true;
        if (e.kind === "user") return { readable: true, firstUserMessage: e.text };
      }
    }
    if (!readable && (await stat(ref.path)).size > HEAD_BYTES) readable = true;
  } catch {
    // unreadable
  }
  return { readable, firstUserMessage: "" };
}

// ---- secrets --------------------------------------------------------------------------------

// The credential patterns live in @freepi/shared/secret-patterns so the CLI publish check and the
// server's sites MCP scan are one detector. Re-exported here for the session-import and handoff
// redactors and the sites publish check.
export { redactSecrets };

/** True when a session's folder is this folder (or this folder's git root). */
export function folderMatches(cwd: string, sessionCwd: string, platform: NodeJS.Platform = process.platform): boolean {
  return matchesAcceptedFolder(sessionCwd, acceptedFolders(cwd, platform), platform);
}

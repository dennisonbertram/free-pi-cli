// OpenCode local session storage. Read-only. Unknown or unreadable layouts are
// skipped with no throw and no user-facing error — the caller treats an empty
// result as "nothing here".
//
// Two on-disk shapes, both under ~/.local/share/opencode/ (relative to `home`):
//   1. SQLite (current): opencode.db, tables session / message / part
//   2. Legacy JSON files: storage/session|message|part/...
import { createReadStream, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { join, sep } from "node:path";
import { redactSecrets } from "@freepi/shared/secret-patterns";
import type { ExtractEvent, ParsedSession, SessionRef } from "./import-sessions";

const require = createRequire(import.meta.url);

export const OPENCODE_SOURCE = "opencode" as const;
const SCAN_LIMIT = 500;
const MAX_JSON_BYTES = 1_000_000;
const MAX_EVENTS = 5000;
const MAX_SQLITE_BYTES = 8 * 1024 * 1024; // same total budget as the Claude Code / Codex readers
const TEXT_CAP: Record<ExtractEvent["kind"], number> = { user: 4_000, assistant: 4_000, edit: 400, command: 400, error: 400 };
const EDIT_TOOLS = new Set(["edit", "write", "multiedit", "strreplace", "apply_patch"]);
const SHELL_TOOLS = new Set(["bash", "shell", "command"]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const inside = (realRoot: string, realPath: string) => realPath === realRoot || realPath.startsWith(realRoot + sep);

export function opencodeDataDir(home: string): string {
  return join(home, ".local", "share", "opencode");
}

/** OpenCode stores under $XDG_DATA_HOME/opencode when that is set, else ~/.local/share/opencode. Scan both. */
export function opencodeDataDirs(home: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs: string[] = [];
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg) dirs.push(join(xdg, "opencode"));
  dirs.push(opencodeDataDir(home));
  return [...new Set(dirs)];
}

function looksWindowsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

/** OpenCode writes Windows directories with `/`; a POSIX backslash is part of the name. */
export function folderPathEquals(a: string, b: string): boolean {
  const n = (p: string) => {
    const windows = looksWindowsPath(p);
    let s = windows ? p.replace(/\\/g, "/") : p;
    if (windows && /^[A-Za-z]:\//.test(s)) s = `${s[0]!.toUpperCase()}${s.slice(1)}`;
    return s.length > 1 && s.endsWith("/") ? s.slice(0, -1) : s;
  };
  return n(a) === n(b);
}

function folderAccepted(cwd: string, folders: Set<string> | undefined): boolean {
  if (!folders) return true;
  if (!cwd) return false;
  for (const f of folders) if (folderPathEquals(cwd, f)) return true;
  return false;
}

function safeStoreId(id: string): string | undefined {
  if (!id || id === "." || id === "..") return undefined;
  if (/[\\/\0]/.test(id) || id.includes("..")) return undefined;
  return id;
}

function clipEvent(e: ExtractEvent): ExtractEvent {
  return { kind: e.kind, text: redactSecrets(e.text).slice(0, TEXT_CAP[e.kind]) };
}

function fromMs(ms: unknown, fallback: Date): Date {
  const n = typeof ms === "number" ? ms : typeof ms === "string" && /^\d+$/.test(ms) ? Number(ms) : NaN;
  if (!Number.isFinite(n) || n <= 0) return fallback;
  const d = new Date(n > 1e12 ? n : n * 1000);
  return Number.isNaN(d.getTime()) ? fallback : d;
}

function sessionCwd(o: Record<string, unknown>): string {
  if (typeof o.directory === "string") return o.directory;
  if (typeof o.cwd === "string") return o.cwd;
  const path = o.path;
  if (isObj(path) && typeof path.cwd === "string") return path.cwd;
  return "";
}

function sessionIdOf(o: Record<string, unknown>, fallback: string): string {
  return typeof o.id === "string" && o.id ? o.id : fallback;
}

function sessionUpdated(o: Record<string, unknown>, fallback: Date): Date {
  if (isObj(o.time)) return fromMs(o.time.updated ?? o.time.created, fallback);
  return fromMs(o.time_updated ?? o.timeUpdated ?? o.time_created, fallback);
}

function toolInput(part: Record<string, unknown>): Record<string, unknown> | undefined {
  const state = isObj(part.state) ? part.state : undefined;
  const input = state?.input ?? part.input;
  return isObj(input) ? input : undefined;
}

function partEvents(part: Record<string, unknown>, role: "user" | "assistant" | undefined, out: ExtractEvent[]): void {
  const type = typeof part.type === "string" ? part.type : "";
  if (type === "text" || type === "text-delta") {
    const text = typeof part.text === "string" ? part.text : "";
    if (!text.trim() || !role) return;
    out.push({ kind: role, text });
    return;
  }
  if (type !== "tool" && type !== "tool-call" && type !== "tool_use") return;
  const tool = String(part.tool ?? part.name ?? "").toLowerCase();
  const input = toolInput(part);
  if (EDIT_TOOLS.has(tool) && input) {
    const p = input.filePath ?? input.file_path ?? input.path ?? input.file ?? input.notebook_path;
    if (typeof p === "string" && p.trim()) out.push({ kind: "edit", text: p });
  } else if (SHELL_TOOLS.has(tool) && input) {
    const cmd = input.command ?? input.cmd;
    if (typeof cmd === "string" && cmd.trim()) out.push({ kind: "command", text: cmd });
  }
  const state = isObj(part.state) ? part.state : part;
  const status = typeof state.status === "string" ? state.status : "";
  if (status === "error" || status === "failed") {
    const err =
      (typeof state.error === "string" && state.error) ||
      (typeof state.output === "string" && state.output) ||
      (typeof part.error === "string" && part.error) ||
      "";
    if (err.trim()) out.push({ kind: "error", text: err });
  }
}

function messageEvents(msg: Record<string, unknown>, out: ExtractEvent[]): void {
  const role = msg.role === "user" || msg.role === "assistant" ? msg.role : undefined;
  if (typeof msg.content === "string" && msg.content.trim() && role) {
    out.push({ kind: role, text: msg.content });
  }
  const parts = Array.isArray(msg.parts) ? msg.parts : Array.isArray(msg.content) ? msg.content : [];
  for (const p of parts) if (isObj(p)) partEvents(p, role, out);
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(text) as unknown;
    return isObj(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

async function readJsonFile(path: string): Promise<Record<string, unknown> | undefined> {
  try {
    const st = await stat(path);
    if (!st.isFile() || st.size > MAX_JSON_BYTES) return undefined;
    const chunks: Buffer[] = [];
    let n = 0;
    for await (const c of createReadStream(path)) {
      const b = c as Buffer;
      n += b.length;
      if (n > MAX_JSON_BYTES) return undefined;
      chunks.push(b);
    }
    return parseJsonObject(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

async function realRootOf(root: string): Promise<string | undefined> {
  return realpath(root).catch(() => undefined);
}

async function realDirs(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isDirectory()).map((e) => e.name);
}

async function realJsonFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((e) => e.isFile() && e.name.endsWith(".json")).map((e) => e.name);
}

// ---- SQLite ---------------------------------------------------------------------------------

type SqliteReader = { all: (sql: string, params?: unknown[]) => unknown[]; close: () => void };

function openSqliteReadonly(path: string): SqliteReader | undefined {
  try {
    if (typeof Bun !== "undefined") {
      // bun:sqlite is available in tests. create:false so a missing file is not created.
      const { Database } = require("bun:sqlite") as {
        Database: new (p: string, o?: { readonly?: boolean; create?: boolean }) => {
          query: (s: string) => { all: (...a: unknown[]) => unknown[] };
          close: () => void;
        };
      };
      const db = new Database(path, { readonly: true, create: false });
      return {
        all: (sql, params = []) => db.query(sql).all(...params),
        close: () => {
          try {
            db.close();
          } catch {}
        },
      };
    }
  } catch {}
  try {
    const { DatabaseSync } = require("node:sqlite") as {
      DatabaseSync: new (p: string, o?: { readOnly?: boolean }) => {
        prepare: (s: string) => { all: (...a: unknown[]) => unknown[] };
        close: () => void;
      };
    };
    const db = new DatabaseSync(path, { readOnly: true });
    return {
      all: (sql, params = []) => db.prepare(sql).all(...params),
      close: () => {
        try {
          db.close();
        } catch {}
      },
    };
  } catch {
    return undefined;
  }
}

function rowObj(row: unknown): Record<string, unknown> | undefined {
  return isObj(row) ? row : undefined;
}

function sqliteRefs(dbPath: string, folders: Set<string> | undefined, want: number, now: Date): SessionRef[] {
  const db = openSqliteReadonly(dbPath);
  if (!db) return [];
  try {
    const rows = db.all(
      "SELECT id, directory, time_updated, parent_id FROM session ORDER BY time_updated DESC LIMIT ?",
      [SCAN_LIMIT],
    );
    const out: SessionRef[] = [];
    for (const raw of rows) {
      if (out.length >= want) break;
      const r = rowObj(raw);
      if (!r || typeof r.id !== "string") continue;
      if (r.parent_id != null && r.parent_id !== "") continue;
      const cwd = typeof r.directory === "string" ? r.directory : "";
      if (!folderAccepted(cwd, folders)) continue;
      out.push({
        source: OPENCODE_SOURCE,
        path: `${dbPath}#${r.id}`,
        id: r.id,
        cwd,
        modified: fromMs(r.time_updated, now),
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    db.close();
  }
}

function parseJsonCell(v: unknown): Record<string, unknown> | undefined {
  if (isObj(v)) return v;
  if (typeof v === "string") return parseJsonObject(v);
  return undefined;
}

function sqliteParse(ref: SessionRef): ParsedSession {
  const hash = ref.path.lastIndexOf("#");
  const dbPath = hash === -1 ? ref.path : ref.path.slice(0, hash);
  const empty: ParsedSession = { ref, events: [], messageCount: 0, firstUserMessage: "" };
  const db = openSqliteReadonly(dbPath);
  if (!db) return empty;
  try {
    const events: ExtractEvent[] = [];
    let first: ExtractEvent | undefined;
    let messageCount = 0;
    const take = (e: ExtractEvent) => {
      const clipped = clipEvent(e);
      if (clipped.kind === "user" || clipped.kind === "assistant") messageCount++;
      if (!first && clipped.kind === "user") first = clipped;
      events.push(clipped);
      if (events.length > MAX_EVENTS * 2) events.splice(0, events.length - MAX_EVENTS);
    };
    const roleByMsg = new Map<string, "user" | "assistant">();
    // Rows over MAX_JSON_BYTES are skipped (as the JSON reader does), and parts keep only the newest
    // MAX_SQLITE_BYTES in total, so a huge session cannot balloon memory before the offer is shown.
    const messages = db.all(
      "SELECT id, data FROM message WHERE session_id = ? AND length(data) <= ? ORDER BY time_created ASC LIMIT ?",
      [ref.id, MAX_JSON_BYTES, MAX_EVENTS],
    );
    for (const raw of messages) {
      const r = rowObj(raw);
      const data = r ? parseJsonCell(r.data) : undefined;
      if (!data) continue;
      const role = data.role === "user" || data.role === "assistant" ? data.role : undefined;
      if (typeof r?.id === "string" && role) roleByMsg.set(r.id, role);
      const got: ExtractEvent[] = [];
      messageEvents(data, got);
      for (const e of got) take(e);
    }
    const parts = db.all(
      `SELECT message_id, data FROM (
         SELECT message_id, data, time_created,
           sum(length(data)) OVER (ORDER BY time_created DESC ROWS UNBOUNDED PRECEDING) AS run
         FROM part WHERE session_id = ? AND length(data) <= ?
         ORDER BY time_created DESC LIMIT ?
       ) WHERE run <= ? ORDER BY time_created ASC`,
      [ref.id, MAX_JSON_BYTES, MAX_EVENTS, MAX_SQLITE_BYTES],
    );
    for (const raw of parts) {
      const r = rowObj(raw);
      const data = r ? parseJsonCell(r.data) : undefined;
      if (!data) continue;
      const msgId =
        (typeof r?.message_id === "string" && r.message_id) ||
        (typeof data.messageID === "string" && data.messageID) ||
        (typeof data.message_id === "string" && data.message_id) ||
        "";
      const role =
        data.role === "user" || data.role === "assistant" ? data.role : roleByMsg.get(msgId);
      const got: ExtractEvent[] = [];
      partEvents(data, role, got);
      for (const e of got) take(e);
    }
    const kept = events.slice(-MAX_EVENTS);
    if (first && !kept.includes(first)) kept.unshift(first);
    return { ref, events: kept, messageCount, firstUserMessage: first?.text ?? "" };
  } catch {
    return empty;
  } finally {
    db.close();
  }
}

// ---- legacy JSON files ----------------------------------------------------------------------

async function jsonRefs(root: string, folders: Set<string> | undefined, want: number): Promise<SessionRef[]> {
  const sessionRoot = join(root, "storage", "session");
  const realRoot = await realRootOf(sessionRoot);
  if (!realRoot) return [];
  const out: SessionRef[] = [];
  const projects = await realDirs(sessionRoot);
  for (const project of projects) {
    if (out.length >= SCAN_LIMIT) break;
    const dir = join(sessionRoot, project);
    const realDir = await realpath(dir).catch(() => undefined);
    if (!realDir || !inside(realRoot, realDir)) continue;
    for (const name of await realJsonFiles(dir)) {
      if (out.length >= SCAN_LIMIT) break;
      const path = join(dir, name);
      const st = await lstat(path).catch(() => undefined);
      if (!st?.isFile()) continue;
      const realFile = await realpath(path).catch(() => undefined);
      if (!realFile || !inside(realRoot, realFile)) continue;
      const obj = await readJsonFile(path);
      if (!obj) continue;
      const cwd = sessionCwd(obj);
      if (!folderAccepted(cwd, folders)) continue;
      out.push({
        source: OPENCODE_SOURCE,
        path,
        id: sessionIdOf(obj, name.replace(/\.json$/, "")),
        cwd,
        modified: sessionUpdated(obj, st.mtime),
      });
    }
  }
  out.sort((a, b) => b.modified.getTime() - a.modified.getTime());
  return out.slice(0, want);
}

async function jsonParse(ref: SessionRef): Promise<ParsedSession> {
  const empty: ParsedSession = { ref, events: [], messageCount: 0, firstUserMessage: "" };
  const id = safeStoreId(ref.id);
  const storage = ref.path.includes(`${sep}storage${sep}session${sep}`)
    ? ref.path.slice(0, ref.path.indexOf(`${sep}storage${sep}session${sep}`))
    : undefined;
  if (!id || !storage) return empty;
  const msgRoot = join(storage, "storage", "message");
  const partRoot = join(storage, "storage", "part");
  const realMsgRoot = await realRootOf(msgRoot);
  if (!realMsgRoot) return empty;
  const msgDir = join(msgRoot, id);
  const realMsgDir = await realpath(msgDir).catch(() => undefined);
  if (!realMsgDir || !inside(realMsgRoot, realMsgDir)) return empty;
  const events: ExtractEvent[] = [];
  let first: ExtractEvent | undefined;
  let messageCount = 0;
  const take = (e: ExtractEvent) => {
    const clipped = clipEvent(e);
    if (clipped.kind === "user" || clipped.kind === "assistant") messageCount++;
    if (!first && clipped.kind === "user") first = clipped;
    events.push(clipped);
    if (events.length > MAX_EVENTS * 2) events.splice(0, events.length - MAX_EVENTS);
  };
  const names = await realJsonFiles(msgDir);
  names.sort();
  const realPartRoot = await realRootOf(partRoot);
  for (const name of names.slice(0, MAX_EVENTS)) {
    const msgPath = join(msgDir, name);
    const realMsg = await realpath(msgPath).catch(() => undefined);
    if (!realMsg || !inside(realMsgRoot, realMsg)) continue;
    const msg = await readJsonFile(msgPath);
    if (!msg) continue;
    const got: ExtractEvent[] = [];
    messageEvents(msg, got);
    const role = msg.role === "user" || msg.role === "assistant" ? msg.role : undefined;
    const rawPartId = typeof msg.id === "string" ? msg.id : name.replace(/\.json$/, "");
    const partId = safeStoreId(rawPartId);
    if (partId && realPartRoot) {
      const partDir = join(partRoot, partId);
      const realPartDir = await realpath(partDir).catch(() => undefined);
      if (realPartDir && inside(realPartRoot, realPartDir)) {
        for (const partName of (await realJsonFiles(partDir)).slice(0, 200)) {
          const partPath = join(partDir, partName);
          const realPart = await realpath(partPath).catch(() => undefined);
          if (!realPart || !inside(realPartRoot, realPart)) continue;
          const part = await readJsonFile(partPath);
          if (part) partEvents(part, role, got);
        }
      }
    }
    for (const e of got) take(e);
  }
  const kept = events.slice(-MAX_EVENTS);
  if (first && !kept.includes(first)) kept.unshift(first);
  return { ref, events: kept, messageCount, firstUserMessage: first?.text ?? "" };
}

// ---- public ---------------------------------------------------------------------------------

export async function opencodeRefs(
  home: string,
  folders: Set<string> | undefined,
  want: number,
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): Promise<SessionRef[]> {
  try {
    const copies = new Map<string, SessionRef[]>();
    const add = (r: SessionRef) => {
      const list = copies.get(r.id) ?? [];
      if (list.some((x) => x.path === r.path)) return;
      list.push(r);
      copies.set(r.id, list);
    };
    for (const root of opencodeDataDirs(home, env)) {
      if (!existsSync(root)) continue;
      const dbPath = join(root, "opencode.db");
      const fromDb = existsSync(dbPath) ? sqliteRefs(dbPath, folders, want, now) : [];
      const fromJson = await jsonRefs(root, folders, want);
      const inRoot = new Set<string>();
      for (const r of fromDb) {
        inRoot.add(r.id);
        add(r);
      }
      for (const r of fromJson) {
        if (inRoot.has(r.id)) continue;
        add(r);
      }
    }
    return [...copies.values()]
      .map((list) => {
        list.sort((a, b) => b.modified.getTime() - a.modified.getTime());
        const [primary, ...rest] = list;
        return rest.length ? { ...primary!, fallbacks: rest } : primary!;
      })
      .sort((a, b) => b.modified.getTime() - a.modified.getTime())
      .slice(0, want);
  } catch {
    return [];
  }
}

async function parseOpencodeCopy(copy: SessionRef): Promise<ParsedSession> {
  const empty: ParsedSession = { ref: copy, events: [], messageCount: 0, firstUserMessage: "" };
  try {
    if (copy.path.includes("opencode.db")) return sqliteParse(copy);
    return await jsonParse(copy);
  } catch {
    return empty;
  }
}

export async function parseOpencodeSession(ref: SessionRef): Promise<ParsedSession> {
  const copies = [ref, ...(ref.fallbacks ?? [])];
  for (const copy of copies) {
    const parsed = await parseOpencodeCopy({ ...copy, fallbacks: undefined });
    if (parsed.messageCount > 0) return parsed;
  }
  return { ref, events: [], messageCount: 0, firstUserMessage: "" };
}

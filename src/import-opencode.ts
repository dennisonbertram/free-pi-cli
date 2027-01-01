// OpenCode local session storage. Read-only. Unknown or unreadable layouts are
// skipped with no throw and no user-facing error — the caller treats an empty
// result as "nothing here".
//
// Two on-disk shapes:
//   1. SQLite (current): opencode.db (or $OPENCODE_DB), tables session / message / part
//   2. Legacy JSON files: storage/session|message|part/...
import { createReadStream, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { lstat, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { redactSecrets } from "@freepi/shared/secret-patterns";
import type { ExtractEvent, ParsedSession, SessionRef } from "./import-sessions";

const require = createRequire(import.meta.url);

export const OPENCODE_SOURCE = "opencode" as const;
const SCAN_LIMIT = 500;
const FOLDER_SCAN_LIMIT = 5_000;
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

/**
 * Candidate OpenCode data directories across env overrides and platforms:
 *   - $OPENCODE_DATA_DIR / $OPENCODE_DATA_HOME
 *   - $XDG_DATA_HOME/opencode and ~/.local/share/opencode
 *   - macOS ~/Library/Application Support/opencode
 *   - Windows %LOCALAPPDATA%\opencode, %APPDATA%\opencode (and AppData fallbacks under `home`)
 */
export function opencodeDataDirs(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const dirs: string[] = [];
  const dataDir = env.OPENCODE_DATA_DIR?.trim();
  if (dataDir) dirs.push(dataDir);
  const dataHome = env.OPENCODE_DATA_HOME?.trim();
  if (dataHome) {
    dirs.push(join(dataHome, "opencode"));
    dirs.push(dataHome);
  }
  const xdg = env.XDG_DATA_HOME?.trim();
  if (xdg) dirs.push(join(xdg, "opencode"));
  dirs.push(opencodeDataDir(home));
  const macDir = join(home, "Library", "Application Support", "opencode");
  if (platform === "darwin" || existsSync(macDir)) dirs.push(macDir);
  const localAppData = env.LOCALAPPDATA?.trim();
  if (localAppData) dirs.push(join(localAppData, "opencode"));
  const appData = env.APPDATA?.trim();
  if (appData) dirs.push(join(appData, "opencode"));
  if (platform === "win32" || existsSync(join(home, "AppData"))) {
    dirs.push(join(home, "AppData", "Local", "opencode"));
    dirs.push(join(home, "AppData", "Roaming", "opencode"));
  }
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
    s = s.length > 1 && s.endsWith("/") ? s.slice(0, -1) : s;
    return windows ? s.toLowerCase() : s;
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
  if (typeof ms === "number") {
    if (!Number.isFinite(ms) || ms <= 0) return fallback;
    const d = new Date(ms > 1e12 ? ms : ms * 1000);
    return Number.isNaN(d.getTime()) ? fallback : d;
  }
  if (typeof ms === "string") {
    const trimmed = ms.trim();
    if (!trimmed) return fallback;
    if (/^\d+$/.test(trimmed)) return fromMs(Number(trimmed), fallback);
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed) && parsed > 0) return new Date(parsed);
  }
  return fallback;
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
    const cleanText = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    const v = JSON.parse(cleanText) as unknown;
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

/**
 * Runs `load` while dropping Node's "SQLite is an experimental feature" ExperimentalWarning.
 * Node 22.x (still allowed by engines: >=22.19.0) prints it on first require; since the startup
 * import hint opens opencode.db on every launch when it exists, every launch printed it (#65).
 * Node 24.24 no longer warns. Every other warning is forwarded unchanged, and the real
 * emitWarning is restored synchronously right after the load.
 */
export function withoutNodeSqliteExperimentalWarning<T>(load: () => T): T {
  const original = process.emitWarning;
  process.emitWarning = function (warning: string | Error, ...args: unknown[]) {
    const text = typeof warning === "string" ? warning : (warning?.message ?? "");
    const first = args[0];
    const type = typeof first === "string" ? first : (first as { type?: string } | undefined)?.type;
    if (type === "ExperimentalWarning" && /sqlite/i.test(text)) return;
    return (original as (...a: unknown[]) => void).call(process, warning, ...args);
  } as typeof process.emitWarning;
  try {
    return load();
  } finally {
    process.emitWarning = original;
  }
}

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
    const { DatabaseSync } = withoutNodeSqliteExperimentalWarning(() => require("node:sqlite")) as {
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

function tableColumns(db: SqliteReader, table: "session" | "project" | "message" | "part"): Set<string> {
  const cols = new Set<string>();
  try {
    for (const raw of db.all(`PRAGMA table_info(${table})`)) {
      const r = rowObj(raw);
      if (r && typeof r.name === "string") cols.add(r.name);
    }
  } catch {}
  return cols;
}

function makeEventCollector() {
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
  const finish = (ref: SessionRef): ParsedSession => {
    const kept = events.slice(-MAX_EVENTS);
    if (first && !kept.includes(first)) kept.unshift(first);
    return { ref, events: kept, messageCount, firstUserMessage: first?.text ?? "" };
  };
  return { take, finish };
}

function sqliteRefs(dbPath: string, folders: Set<string> | undefined, want: number, now: Date): SessionRef[] {
  const db = openSqliteReadonly(dbPath);
  if (!db) return [];
  try {
    const cols = tableColumns(db, "session");
    if (!cols.has("id")) return [];
    const projCols = cols.has("project_id") ? tableColumns(db, "project") : new Set<string>();
    const hasProjWorktree = projCols.has("id") && projCols.has("worktree");
    const fields = ["s.id AS id"];
    if (cols.has("directory")) fields.push("s.directory AS directory");
    if (cols.has("cwd")) fields.push("s.cwd AS cwd");
    if (cols.has("time_updated")) fields.push("s.time_updated AS time_updated");
    if (cols.has("time_created")) fields.push("s.time_created AS time_created");
    if (cols.has("parent_id")) fields.push("s.parent_id AS parent_id");
    if (cols.has("data")) fields.push("s.data AS data");
    if (hasProjWorktree) fields.push("p.worktree AS project_worktree");

    const joinSql = hasProjWorktree ? " LEFT JOIN project p ON p.id = s.project_id" : "";
    const whereSql = cols.has("parent_id") ? " WHERE (s.parent_id IS NULL OR s.parent_id = '')" : "";
    const orderCol = cols.has("time_updated") && cols.has("time_created")
      ? "COALESCE(s.time_updated, s.time_created)"
      : cols.has("time_updated")
        ? "s.time_updated"
        : cols.has("time_created")
          ? "s.time_created"
          : undefined;
    const orderSql = orderCol ? ` ORDER BY ${orderCol} DESC` : "";
    const limit = folders ? FOLDER_SCAN_LIMIT : Math.max(SCAN_LIMIT, want);
    const rows = db.all(`SELECT ${fields.join(", ")} FROM session s${joinSql}${whereSql}${orderSql} LIMIT ?`, [limit]);

    const out: SessionRef[] = [];
    for (const raw of rows) {
      if (out.length >= want) break;
      try {
        const r = rowObj(raw);
        if (!r || typeof r.id !== "string" || !r.id) continue;
        if (r.parent_id != null && r.parent_id !== "") continue;
        const data = parseJsonCell(r.data);
        const cwd =
          (typeof r.directory === "string" && r.directory) ||
          (typeof r.cwd === "string" && r.cwd) ||
          (typeof r.project_worktree === "string" && r.project_worktree) ||
          (data ? sessionCwd(data) : "");
        if (!folderAccepted(cwd, folders)) continue;
        const modified = fromMs(
          r.time_updated ?? r.time_created,
          data ? sessionUpdated(data, now) : now,
        );
        out.push({
          source: OPENCODE_SOURCE,
          path: `${dbPath}#${r.id}`,
          id: r.id,
          cwd,
          modified,
        });
      } catch {
        // skip single malformed row without discarding valid sessions
      }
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
  if (v instanceof Uint8Array) return parseJsonObject(Buffer.from(v).toString("utf8"));
  return undefined;
}

function sqliteParse(ref: SessionRef): ParsedSession {
  const hash = ref.path.lastIndexOf("#");
  const dbPath = hash === -1 ? ref.path : ref.path.slice(0, hash);
  const empty: ParsedSession = { ref, events: [], messageCount: 0, firstUserMessage: "" };
  const db = openSqliteReadonly(dbPath);
  if (!db) return empty;
  try {
    const collector = makeEventCollector();
    const roleByMsg = new Map<string, "user" | "assistant">();
    const msgCols = tableColumns(db, "message");
    if (msgCols.has("session_id")) {
      const hasData = msgCols.has("data");
      const hasRole = msgCols.has("role");
      const hasContent = msgCols.has("content");
      const msgFields = [msgCols.has("id") ? "id" : "rowid AS id"];
      if (hasData) msgFields.push("data");
      if (hasRole) msgFields.push("role");
      if (hasContent) msgFields.push("content");
      const msgWhere = hasData ? "session_id = ? AND (data IS NULL OR length(data) <= ?)" : "session_id = ?";
      const msgParams = hasData ? [ref.id, MAX_JSON_BYTES, MAX_EVENTS] : [ref.id, MAX_EVENTS];
      const msgOrder = msgCols.has("time_created") ? " ORDER BY time_created ASC" : "";
      let messages: unknown[] = [];
      try {
        messages = db.all(`SELECT ${msgFields.join(", ")} FROM message WHERE ${msgWhere}${msgOrder} LIMIT ?`, msgParams);
      } catch {}
      for (const raw of messages) {
        try {
          const r = rowObj(raw);
          if (!r) continue;
          const data = parseJsonCell(r.data) ?? (hasRole || hasContent ? { role: r.role, content: r.content } : undefined);
          if (!data) continue;
          const role = data.role === "user" || data.role === "assistant" ? data.role : undefined;
          const msgId = typeof r.id === "string" ? r.id : r.id != null ? String(r.id) : "";
          if (msgId && role) roleByMsg.set(msgId, role);
          const got: ExtractEvent[] = [];
          messageEvents(data, got);
          for (const e of got) collector.take(e);
        } catch {}
      }
    }

    const partCols = tableColumns(db, "part");
    if (partCols.has("data")) {
      let parts: unknown[] = [];
      const hasSessionId = partCols.has("session_id");
      const hasMessageId = partCols.has("message_id");
      const hasTimeCreated = partCols.has("time_created");
      if (hasSessionId && hasTimeCreated) {
        try {
          // Rows over MAX_JSON_BYTES are skipped, and parts keep only the newest MAX_SQLITE_BYTES in total.
          parts = db.all(
            `SELECT ${hasMessageId ? "message_id, " : ""}data FROM (
               SELECT ${hasMessageId ? "message_id, " : ""}data, time_created,
                 sum(length(data)) OVER (ORDER BY time_created DESC ROWS UNBOUNDED PRECEDING) AS run
               FROM part WHERE session_id = ? AND length(data) <= ?
               ORDER BY time_created DESC LIMIT ?
             ) WHERE run <= ? ORDER BY time_created ASC`,
            [ref.id, MAX_JSON_BYTES, MAX_EVENTS, MAX_SQLITE_BYTES],
          );
        } catch {
          parts = [];
        }
      }
      if (parts.length === 0 && (hasSessionId || (hasMessageId && msgCols.has("session_id") && msgCols.has("id")))) {
        try {
          const where = hasSessionId
            ? "session_id = ? AND length(data) <= ?"
            : "message_id IN (SELECT id FROM message WHERE session_id = ?) AND length(data) <= ?";
          const order = hasTimeCreated ? " ORDER BY time_created ASC" : "";
          parts = db.all(
            `SELECT ${hasMessageId ? "message_id, " : ""}data FROM part WHERE ${where}${order} LIMIT ?`,
            [ref.id, MAX_JSON_BYTES, MAX_EVENTS],
          );
        } catch {}
      }
      for (const raw of parts) {
        try {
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
          for (const e of got) collector.take(e);
        } catch {}
      }
    }
    return collector.finish(ref);
  } catch {
    return empty;
  } finally {
    db.close();
  }
}

// ---- legacy JSON files ----------------------------------------------------------------------

async function readJsonSessionRef(
  path: string,
  name: string,
  realRoot: string,
  folders: Set<string> | undefined,
): Promise<SessionRef | undefined> {
  try {
    const st = await lstat(path).catch(() => undefined);
    if (!st?.isFile()) return undefined;
    const realFile = await realpath(path).catch(() => undefined);
    if (!realFile || !inside(realRoot, realFile)) return undefined;
    const obj = await readJsonFile(path);
    if (!obj) return undefined;
    if ((typeof obj.parentID === "string" && obj.parentID) || (typeof obj.parent_id === "string" && obj.parent_id)) {
      return undefined;
    }
    const cwd = sessionCwd(obj);
    if (!folderAccepted(cwd, folders)) return undefined;
    return {
      source: OPENCODE_SOURCE,
      path,
      id: sessionIdOf(obj, name.replace(/\.json$/, "")),
      cwd,
      modified: sessionUpdated(obj, st.mtime),
    };
  } catch {
    return undefined;
  }
}

async function jsonRefs(root: string, folders: Set<string> | undefined, want: number): Promise<SessionRef[]> {
  const sessionRoot = join(root, "storage", "session");
  const realRoot = await realRootOf(sessionRoot);
  if (!realRoot) return [];
  const out: SessionRef[] = [];
  for (const name of await realJsonFiles(sessionRoot)) {
    if (out.length >= SCAN_LIMIT) break;
    const ref = await readJsonSessionRef(join(sessionRoot, name), name, realRoot, folders);
    if (ref) out.push(ref);
  }
  const projects = await realDirs(sessionRoot);
  for (const project of projects) {
    if (out.length >= SCAN_LIMIT) break;
    const dir = join(sessionRoot, project);
    const realDir = await realpath(dir).catch(() => undefined);
    if (!realDir || !inside(realRoot, realDir)) continue;
    for (const name of await realJsonFiles(dir)) {
      if (out.length >= SCAN_LIMIT) break;
      const ref = await readJsonSessionRef(join(dir, name), name, realRoot, folders);
      if (ref) out.push(ref);
    }
  }
  out.sort((a, b) => b.modified.getTime() - a.modified.getTime());
  return out.slice(0, want);
}

async function jsonParse(ref: SessionRef): Promise<ParsedSession> {
  const empty: ParsedSession = { ref, events: [], messageCount: 0, firstUserMessage: "" };
  const id = safeStoreId(ref.id);
  const marker = `${sep}storage${sep}session${sep}`;
  const storage = ref.path.includes(marker)
    ? ref.path.slice(0, ref.path.indexOf(marker))
    : undefined;
  if (!id || !storage) return empty;
  const msgRoot = join(storage, "storage", "message");
  const partRoot = join(storage, "storage", "part");
  const realMsgRoot = await realRootOf(msgRoot);
  const realMsgDir = realMsgRoot ? await realpath(join(msgRoot, id)).catch(() => undefined) : undefined;
  const collector = makeEventCollector();
  if (!realMsgRoot || !realMsgDir || !inside(realMsgRoot, realMsgDir)) {
    const sessionObj = await readJsonFile(ref.path);
    const inlineMsgs = sessionObj && Array.isArray(sessionObj.messages) ? sessionObj.messages : [];
    for (const m of inlineMsgs) {
      if (!isObj(m)) continue;
      const got: ExtractEvent[] = [];
      messageEvents(m, got);
      for (const e of got) collector.take(e);
    }
    return collector.finish(ref);
  }
  const names = await realJsonFiles(realMsgDir);
  names.sort();
  const realPartRoot = await realRootOf(partRoot);
  for (const name of names.slice(0, MAX_EVENTS)) {
    const msgPath = join(realMsgDir, name);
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
        const partNames = await realJsonFiles(partDir);
        partNames.sort();
        for (const partName of partNames.slice(0, 200)) {
          const partPath = join(partDir, partName);
          const realPart = await realpath(partPath).catch(() => undefined);
          if (!realPart || !inside(realPartRoot, realPart)) continue;
          const part = await readJsonFile(partPath);
          if (part) partEvents(part, role, got);
        }
      }
    }
    for (const e of got) collector.take(e);
  }
  return collector.finish(ref);
}

// ---- public ---------------------------------------------------------------------------------

export async function opencodeRefs(
  home: string,
  folders: Set<string> | undefined,
  want: number,
  now: Date = new Date(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<SessionRef[]> {
  const copies = new Map<string, SessionRef[]>();
  const add = (r: SessionRef) => {
    const list = copies.get(r.id) ?? [];
    if (list.some((x) => x.path === r.path)) return;
    list.push(r);
    copies.set(r.id, list);
  };
  const customDb = env.OPENCODE_DB?.trim();
  if (customDb && (isAbsolute(customDb) || customDb.includes("/") || customDb.includes("\\"))) {
    try {
      if (existsSync(customDb)) {
        for (const r of sqliteRefs(customDb, folders, want, now)) add(r);
      }
    } catch {}
  }
  for (const root of opencodeDataDirs(home, env, platform)) {
    if (!existsSync(root)) continue;
    const dbCandidates = [join(root, "opencode.db")];
    if (customDb && !isAbsolute(customDb) && !customDb.includes("/") && !customDb.includes("\\")) {
      dbCandidates.unshift(join(root, customDb));
    }
    for (const dbPath of [...new Set(dbCandidates)]) {
      try {
        if (existsSync(dbPath)) {
          for (const r of sqliteRefs(dbPath, folders, want, now)) add(r);
        }
      } catch {}
    }
    try {
      for (const r of await jsonRefs(root, folders, want)) add(r);
    } catch {}
  }
  return [...copies.values()]
    .map((list) => {
      list.sort((a, b) => b.modified.getTime() - a.modified.getTime());
      const [primary, ...rest] = list;
      return rest.length ? { ...primary!, fallbacks: rest } : primary!;
    })
    .sort((a, b) => b.modified.getTime() - a.modified.getTime())
    .slice(0, want);
}

async function parseOpencodeCopy(copy: SessionRef): Promise<ParsedSession> {
  const empty: ParsedSession = { ref: copy, events: [], messageCount: 0, firstUserMessage: "" };
  try {
    const hash = copy.path.lastIndexOf("#");
    if (hash !== -1 && !copy.path.toLowerCase().endsWith(".json")) return sqliteParse(copy);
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

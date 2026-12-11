// Synthetic Claude Code / Codex / OpenCode session files for the import tests. Nothing here is copied from a real session.
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function scratchHome(): string {
  return mkdtempSync(join(tmpdir(), "fp-import-"));
}

/** Claude Code's folder name for a project: every non-alphanumeric character becomes "-". */
export function claudeDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

function write(path: string, lines: unknown[], modified: Date): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, lines.map((l) => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  utimesSync(path, modified, modified);
  return path;
}

export const claudeUser = (text: string, extra: object = {}) => ({ type: "user", message: { role: "user", content: text }, ...extra });
export const claudeAssistantText = (text: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
export const claudeToolUse = (name: string, input: object) => ({
  type: "assistant",
  message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name, input }] },
});
export const claudeToolResult = (content: string, isError = false) => ({
  type: "user",
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content, is_error: isError }] },
});

export function writeClaudeSession(home: string, cwd: string, id: string, lines: unknown[], modified: Date): string {
  return write(join(home, ".claude", "projects", claudeDirName(cwd), `${id}.jsonl`), lines, modified);
}

export const codexMeta = (cwd: string, id: string, extra: object = {}) => ({
  timestamp: "2026-10-20T10:00:00.000Z",
  type: "session_meta",
  payload: { id, cwd, ...extra },
});
export const codexMessage = (role: "user" | "assistant", text: string) => ({
  type: "response_item",
  payload: { type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] },
});
export const codexShell = (command: string) => ({
  type: "response_item",
  payload: { type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", command] }), call_id: "c1" },
});
export const codexShellOutput = (output: string, exitCode: number) => ({
  type: "response_item",
  payload: { type: "function_call_output", call_id: "c1", output: JSON.stringify({ output, metadata: { exit_code: exitCode } }) },
});
export const codexPatch = (patch: string) => ({
  type: "response_item",
  payload: { type: "custom_tool_call", name: "apply_patch", input: patch, call_id: "c2" },
});

export function writeCodexSession(home: string, id: string, lines: unknown[], modified: Date): string {
  const d = modified.toISOString();
  const dir = join(home, ".codex", "sessions", d.slice(0, 4), d.slice(5, 7), d.slice(8, 10));
  return write(join(dir, `rollout-${d.slice(0, 19).replace(/:/g, "-")}-${id}.jsonl`), lines, modified);
}

/** Legacy OpenCode JSON layout under ~/.local/share/opencode/storage (or `dataDir`). */
export function writeOpencodeJsonSession(
  home: string,
  cwd: string,
  id: string,
  messages: Array<{ role: "user" | "assistant"; text: string; file?: string; command?: string }>,
  modified: Date,
  dataDir: string = join(home, ".local", "share", "opencode"),
): string {
  const sessionPath = join(dataDir, "storage", "session", "proj", `${id}.json`);
  write(sessionPath, [{ id, directory: cwd, time: { updated: modified.getTime(), created: modified.getTime() } }], modified);
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    const msgId = `${id}-m${i}`;
    write(join(dataDir, "storage", "message", id, `${msgId}.json`), [{ id: msgId, sessionID: id, role: m.role }], modified);
    write(
      join(dataDir, "storage", "part", msgId, `${msgId}-p.json`),
      [{ id: `${msgId}-p`, messageID: msgId, type: "text", text: m.text }],
      modified,
    );
    if (m.file) {
      write(
        join(dataDir, "storage", "part", msgId, `${msgId}-edit.json`),
        [{ id: `${msgId}-e`, messageID: msgId, type: "tool", tool: "edit", state: { status: "completed", input: { filePath: m.file } } }],
        modified,
      );
    }
    if (m.command) {
      write(
        join(dataDir, "storage", "part", msgId, `${msgId}-cmd.json`),
        [{ id: `${msgId}-c`, messageID: msgId, type: "tool", tool: "bash", state: { status: "completed", input: { command: m.command } } }],
        modified,
      );
    }
  }
  return sessionPath;
}

/** Current OpenCode SQLite layout. */
export function writeOpencodeSqliteSession(
  home: string,
  cwd: string,
  id: string,
  messages: Array<{ role: "user" | "assistant"; text: string; file?: string }>,
  modified: Date,
  dataDir: string = join(home, ".local", "share", "opencode"),
): string {
  const dir = dataDir;
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "opencode.db");
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS session (id TEXT PRIMARY KEY, directory TEXT, time_updated INTEGER, parent_id TEXT);
    CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
    CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, session_id TEXT, message_id TEXT, time_created INTEGER, data TEXT);
  `);
  db.query("INSERT OR REPLACE INTO session (id, directory, time_updated, parent_id) VALUES (?, ?, ?, NULL)").run(
    id,
    cwd,
    modified.getTime(),
  );
  messages.forEach((m, i) => {
    const msgId = `${id}-m${i}`;
    const t = modified.getTime() + i;
    db.query("INSERT OR REPLACE INTO message (id, session_id, time_created, data) VALUES (?, ?, ?, ?)").run(
      msgId,
      id,
      t,
      JSON.stringify({ role: m.role, time: { created: t } }),
    );
    db.query("INSERT OR REPLACE INTO part (id, session_id, message_id, time_created, data) VALUES (?, ?, ?, ?, ?)").run(
      `${msgId}-p`,
      id,
      msgId,
      t,
      JSON.stringify({ type: "text", text: m.text }),
    );
    if (m.file) {
      db.query("INSERT OR REPLACE INTO part (id, session_id, message_id, time_created, data) VALUES (?, ?, ?, ?, ?)").run(
        `${msgId}-e`,
        id,
        msgId,
        t + 1,
        JSON.stringify({ type: "tool", tool: "edit", state: { status: "completed", input: { filePath: m.file } } }),
      );
    }
  });
  db.close();
  return dbPath;
}

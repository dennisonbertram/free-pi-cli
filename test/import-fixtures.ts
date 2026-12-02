// Synthetic Claude Code / Codex session files for the import tests. Nothing here is copied from a real session.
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

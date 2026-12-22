// Stub agent host for test/webui.test.ts. Speaks the same JSON-lines RPC
// protocol as src/webui/agent-host.ts, but answers with canned turns so the
// web UI server can be tested without a model or a network.
import { createInterface } from "node:readline";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const argv = process.argv.slice(2);
function arg(name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : undefined;
}

const cwd = arg("cwd") ?? process.cwd();
const sessionDir = arg("session-dir") ?? arg("agent-dir");
const resume = arg("session");

const write = (message: unknown) => process.stdout.write(`${JSON.stringify(message)}\n`);
const respond = (id: string | undefined, command: string, data: unknown) =>
  write({ id, type: "response", command, success: true, data });

const manager = resume
  ? await (async () => {
      const match = (await SessionManager.list(cwd, sessionDir)).find((session) => session.id === resume);
      if (!match) throw new Error(`no session ${resume} in ${sessionDir}`);
      return SessionManager.open(match.path, sessionDir);
    })()
  : SessionManager.create(cwd, sessionDir);

const sessionId = manager.getSessionId();
const sessionFile = manager.getSessionFile();

let isStreaming = false;
let thinkingLevel = "medium";
let model = { provider: "free-pi", id: "stub-model", name: "Stub Model" };
let messageCount = 0;

function appendUser(text: string): void {
  manager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() } as never);
  messageCount += 1;
}

function appendAssistant(text: string): void {
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "text", text }],
    api: "stub",
    provider: model.provider,
    model: model.id,
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  } as never);
  messageCount += 1;
}

write({ type: "ready", sessionId, sessionFile, cwd });

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const command = JSON.parse(line) as { id?: string; type: string; message?: string; provider?: string; modelId?: string; level?: string; name?: string };

  switch (command.type) {
    case "get_state":
      respond(command.id, command.type, {
        sessionId,
        sessionFile,
        model,
        thinkingLevel,
        isStreaming,
        messageCount,
        pendingMessageCount: 0,
      });
      return;

    case "get_messages":
      respond(command.id, command.type, { messages: manager.buildSessionContext().messages });
      return;

    case "get_session_stats":
      respond(command.id, command.type, { userMessages: messageCount, assistantMessages: messageCount, toolCalls: 0, totalMessages: messageCount });
      return;

    case "set_model":
      model = { provider: command.provider ?? "free-pi", id: command.modelId ?? "stub-model", name: command.modelId ?? "Stub Model" };
      respond(command.id, command.type, { provider: model.provider, id: model.id, name: model.name });
      return;

    case "get_available_thinking_levels":
      respond(command.id, command.type, { levels: ["off", "low", "medium", "high", "max"] });
      return;

    case "set_thinking_level":
      thinkingLevel = command.level ?? "medium";
      respond(command.id, command.type, { level: thinkingLevel });
      write({ type: "thinking_level_changed", level: thinkingLevel });
      return;

    case "set_session_name":
      manager.appendSessionInfo(command.name ?? "Renamed");
      respond(command.id, command.type, {});
      write({ type: "session_info_changed", name: command.name });
      return;

    case "compact":
      respond(command.id, command.type, {});
      return;

    case "extension_ui_response":
      write({ type: "host_log", line: `ui ${command.id} ${String((command as { value?: string; confirmed?: boolean }).value ?? (command as { confirmed?: boolean }).confirmed ?? "cancelled")}` });
      return;

    case "abort":
      isStreaming = false;
      respond(command.id, command.type, {});
      write({ type: "agent_settled" });
      return;

    case "prompt": {
      const text = command.message ?? "";
      appendUser(text);
      isStreaming = true;
      respond(command.id, command.type, { disposition: "started" });

      const reply = `Echo: ${text}`;
      write({ type: "agent_start" });
      write({ type: "extension_ui_request", id: "ui-1", method: "select", title: "Pick one", options: ["A", "B"] });
      write({ type: "message_start", message: { role: "assistant", content: [], timestamp: Date.now(), model: model.id } });
      write({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: reply.slice(0, 5) } });
      write({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: reply.slice(5) } });
      write({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "ls" } });
      write({
        type: "tool_execution_end",
        toolCallId: "call-1",
        toolName: "bash",
        result: { content: [{ type: "text", text: "a.txt\nb.txt" }] },
        isError: false,
        durationMs: 12,
      });
      write({
        type: "message_end",
        message: {
          role: "assistant",
          content: [
            { type: "text", text: reply },
            { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } },
          ],
          timestamp: Date.now(),
          model: model.id,
        },
      });
      appendAssistant(reply);
      isStreaming = false;
      write({ type: "agent_settled" });
      return;
    }

    default:
      respond(command.id, command.type, {});
  }
});

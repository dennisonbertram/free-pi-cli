import type { AgentSessionRuntime } from "@earendil-works/pi-coding-agent";

export interface HeadlessRequest {
  prompt: string;
  json: boolean;
}

export interface HeadlessResult {
  headless: true;
  exitCode: number;
  sessionId?: string;
}

export interface HeadlessIo {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export function isHeadlessResult(value: unknown): value is HeadlessResult {
  return typeof value === "object" && value !== null && (value as { headless?: unknown }).headless === true;
}

interface AssistantPart {
  type?: string;
  text?: string;
}

interface AssistantMessage {
  role?: string;
  content?: AssistantPart[];
  stopReason?: string;
  errorMessage?: string;
  usage?: unknown;
}

export interface HeadlessOutcome {
  ok: boolean;
  text: string;
  usage: unknown;
  error?: string;
}

function lastAssistantMessage(messages: readonly unknown[]): AssistantMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as AssistantMessage;
    if (message?.role === "assistant") return message;
  }
  return undefined;
}

/** Final answer, usage and failure from the last assistant message a prompt produced. */
export function headlessOutcome(messages: readonly unknown[]): HeadlessOutcome {
  const message = lastAssistantMessage(messages);
  if (!message) return { ok: false, text: "", usage: {}, error: "No assistant response." };
  const text = (message.content ?? [])
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text as string)
    .join("\n");
  const usage = message.usage ?? {};
  if (message.stopReason === "error" || message.stopReason === "aborted") {
    return { ok: false, text, usage, error: message.errorMessage || `Request ${message.stopReason}` };
  }
  if (message.stopReason === "length") {
    return {
      ok: false,
      text,
      usage,
      error: "Response was truncated: the model reached its output token limit.",
    };
  }
  return { ok: true, text, usage };
}

function emitHeadless(
  messages: readonly unknown[],
  sessionId: string,
  json: boolean,
  stdout: (line: string) => void,
  stderr: (line: string) => void,
): HeadlessResult {
  const outcome = headlessOutcome(messages);
  if (json) {
    const payload = {
      ok: outcome.ok,
      text: outcome.text,
      sessionId,
      usage: outcome.usage,
      ...(outcome.error ? { error: outcome.error } : {}),
    };
    stdout(JSON.stringify(payload));
  } else if (outcome.text) {
    stdout(outcome.text);
  }
  if (outcome.error) stderr(outcome.error);
  return { headless: true, exitCode: outcome.ok ? 0 : 1, sessionId };
}

/** Runs one prompt without a TUI and writes the answer (or one JSON object) to stdout. */
export async function runHeadless(
  runtime: AgentSessionRuntime,
  request: HeadlessRequest,
  io: HeadlessIo = {},
): Promise<HeadlessResult> {
  const stdout = io.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const stderr = io.stderr ?? ((line: string) => console.error(line));
  const session = runtime.session;
  try {
    await session.bindExtensions({
      mode: request.json ? "json" : "print",
      commandContextActions: {
        waitForIdle: () => session.waitForIdle(),
        newSession: (options) => runtime.newSession(options),
        fork: async (entryId, options) => {
          const result = await runtime.fork(entryId, options);
          return { cancelled: result.cancelled };
        },
        navigateTree: async (targetId, options) => {
          const result = await session.navigateTree(targetId, options);
          return { cancelled: result.cancelled };
        },
        switchSession: (sessionPath, options) => runtime.switchSession(sessionPath, options),
        reload: async () => {
          await session.reload();
        },
      },
      onError: (err) => stderr(`Extension error (${err.extensionPath}): ${err.error}`),
    });
    await session.prompt(request.prompt);
    return emitHeadless(session.state.messages, session.sessionManager.getSessionId(), request.json, stdout, stderr);
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    const sessionId = session.sessionManager.getSessionId();
    if (request.json) {
      stdout(JSON.stringify({ ok: false, text: "", sessionId, usage: {}, error }));
    }
    stderr(error);
    return { headless: true, exitCode: 1, sessionId };
  } finally {
    await runtime.dispose();
  }
}

/** Reads a piped prompt for `-p -`. A TTY stdin is never read, so the CLI cannot hang. */
export async function readStdinPrompt(stream: NodeJS.ReadStream = process.stdin): Promise<string> {
  if (stream.isTTY) return "";
  return await new Promise((resolve) => {
    let data = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk: string) => {
      data += chunk;
    });
    stream.on("end", () => resolve(data.trim()));
    stream.resume();
  });
}

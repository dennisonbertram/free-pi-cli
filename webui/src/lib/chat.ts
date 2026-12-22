// Transcript model. The server forwards pi's raw agent events; this module
// folds them into the items the chat renders, and does the same for the
// history replayed from a session file.

export interface ImageAttachment {
  mimeType: string;
  data: string;
}

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ThinkingBlock {
  type: "thinking";
  text: string;
}

export interface ToolBlock {
  type: "tool";
  callId: string;
  name: string;
  args: unknown;
  status: "running" | "done" | "error";
  output?: string;
  durationMs?: number;
}

export type Block = TextBlock | ThinkingBlock | ToolBlock;

export type ChatItem =
  | { kind: "user"; id: string; text: string; images: ImageAttachment[]; at: number }
  | { kind: "assistant"; id: string; blocks: Block[]; streaming: boolean; at: number; error?: string; model?: string }
  | { kind: "notice"; id: string; title?: string; text: string; tone: "info" | "warn" | "error"; at: number };

type Json = Record<string, unknown>;

let counter = 0;
export function nextId(prefix: string): string {
  counter += 1;
  return `${prefix}-${counter}-${Date.now().toString(36)}`;
}

function textFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const block = part as { type?: string; text?: string };
      return block?.type === "text" ? (block.text ?? "") : "";
    })
    .filter(Boolean)
    .join("\n");
}

function imagesFromContent(content: unknown): ImageAttachment[] {
  if (!Array.isArray(content)) return [];
  return content
    .map((part) => part as { type?: string; data?: string; mimeType?: string })
    .filter((part) => part?.type === "image" && typeof part.data === "string" && typeof part.mimeType === "string")
    .map((part) => ({ data: part.data as string, mimeType: part.mimeType as string }));
}

/** Best-effort text of a tool result, which may be a content array or plain data. */
export function toolResultText(result: unknown): string {
  if (result === undefined || result === null) return "";
  if (typeof result === "string") return result;
  const value = result as { content?: unknown; details?: unknown; output?: unknown; message?: unknown };
  if (Array.isArray(value.content)) {
    const text = textFromContent(value.content);
    if (text) return text;
  }
  if (typeof value.output === "string") return value.output;
  if (typeof value.message === "string") return value.message;
  try {
    return JSON.stringify(value.content ?? value.details ?? result, null, 2);
  } catch {
    return String(result);
  }
}

function blocksFromContent(content: unknown, toolBlocks: Map<string, ToolBlock>): Block[] {
  if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
  if (!Array.isArray(content)) return [];
  const blocks: Block[] = [];
  for (const part of content) {
    const block = part as { type?: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: unknown };
    if (block?.type === "text") blocks.push({ type: "text", text: block.text ?? "" });
    else if (block?.type === "thinking") blocks.push({ type: "thinking", text: block.thinking ?? "" });
    else if (block?.type === "toolCall" && block.id) {
      const tool: ToolBlock = { type: "tool", callId: block.id, name: block.name ?? "tool", args: block.arguments ?? {}, status: "running" };
      toolBlocks.set(block.id, tool);
      blocks.push(tool);
    }
  }
  return blocks;
}

/** Replay a stored conversation into renderable items. */
export function historyToItems(messages: unknown[]): ChatItem[] {
  const items: ChatItem[] = [];
  const toolBlocks = new Map<string, ToolBlock>();
  for (const raw of messages) {
    const message = raw as Json & { role?: string; timestamp?: number };
    switch (message.role) {
      case "user":
        items.push({
          kind: "user",
          id: nextId("user"),
          text: textFromContent(message.content),
          images: imagesFromContent(message.content),
          at: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
        });
        break;
      case "assistant": {
        const blocks = blocksFromContent(message.content, toolBlocks);
        if (blocks.length === 0) break;
        items.push({
          kind: "assistant",
          id: nextId("assistant"),
          blocks,
          streaming: false,
          at: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
          ...(typeof message.model === "string" ? { model: message.model } : {}),
          ...(typeof message.errorMessage === "string" && message.errorMessage ? { error: message.errorMessage } : {}),
        });
        break;
      }
      case "toolResult": {
        const toolCallId = typeof message.toolCallId === "string" ? message.toolCallId : "";
        const block = toolBlocks.get(toolCallId);
        if (block) {
          block.output = toolResultText(message);
          block.status = message.isError === true ? "error" : "done";
          if (typeof message.durationMs === "number") block.durationMs = message.durationMs;
        }
        break;
      }
      case "bashExecution":
        items.push({
          kind: "notice",
          id: nextId("notice"),
          title: "bash",
          text: `$ ${String(message.command ?? "")}\n${String(message.output ?? "")}`.trim(),
          tone: message.isError === true || (typeof message.exitCode === "number" && message.exitCode !== 0) ? "warn" : "info",
          at: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
        });
        break;
      case "compactionSummary":
        items.push({
          kind: "notice",
          id: nextId("notice"),
          title: "Earlier conversation compacted",
          text: String(message.summary ?? ""),
          tone: "info",
          at: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
        });
        break;
      case "branchSummary":
        items.push({
          kind: "notice",
          id: nextId("notice"),
          title: "Branch summary",
          text: String(message.summary ?? ""),
          tone: "info",
          at: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
        });
        break;
      case "custom":
        if (message.display !== false) {
          items.push({
            kind: "notice",
            id: nextId("notice"),
            title: typeof message.customType === "string" ? message.customType : undefined,
            text: textFromContent(message.content),
            tone: "info",
            at: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
          });
        }
        break;
      default:
        break;
    }
  }
  return items;
}

function cloneAssistant(item: Extract<ChatItem, { kind: "assistant" }>, blocks: Block[]): ChatItem {
  return { ...item, blocks };
}

function lastAssistantIndex(items: ChatItem[]): number {
  for (let i = items.length - 1; i >= 0; i--) if (items[i]?.kind === "assistant") return i;
  return -1;
}

/** Find the streaming (or last) assistant item and rewrite its blocks. */
function withAssistant(items: ChatItem[], updater: (blocks: Block[]) => Block[]): ChatItem[] {
  const index = lastAssistantIndex(items);
  const item = items[index];
  if (!item || item.kind !== "assistant") return items;
  const next = [...items];
  next[index] = cloneAssistant(item, updater(item.blocks));
  return next;
}

function setBlock(blocks: Block[], index: number, block: Block): Block[] {
  const next = [...blocks];
  while (next.length < index) next.push({ type: "text", text: "" });
  next[index] = block;
  return next;
}

function findToolBlock(blocks: Block[], callId: string): ToolBlock | undefined {
  return blocks.find((block): block is ToolBlock => block.type === "tool" && block.callId === callId);
}

function replaceToolBlock(blocks: Block[], callId: string, updater: (block: ToolBlock) => ToolBlock): Block[] {
  return blocks.map((block) => (block.type === "tool" && block.callId === callId ? updater(block) : block));
}

export interface ReduceResult {
  items: ChatItem[];
  /** Set when the event says something about the agent as a whole. */
  running?: boolean;
  notice?: { title?: string; text: string; tone: "info" | "warn" | "error" };
}

/** Fold one agent event into the transcript. */
export function reduceEvent(items: ChatItem[], event: Json): ReduceResult {
  switch (event.type) {
    case "message_start": {
      const message = event.message as Json | undefined;
      if (message?.role === "assistant") {
        const toolBlocks = new Map<string, ToolBlock>();
        const blocks = blocksFromContent(message.content, toolBlocks);
        return {
          items: [
            ...items,
            {
              kind: "assistant",
              id: nextId("assistant"),
              blocks,
              streaming: true,
              at: typeof message.timestamp === "number" ? message.timestamp : Date.now(),
              ...(typeof message.model === "string" ? { model: message.model } : {}),
            },
          ],
        };
      }
      if (message?.role === "user") {
        const text = textFromContent(message.content);
        const duplicate = items.some(
          (item) => item.kind === "user" && item.text === text && Date.now() - item.at < 10_000,
        );
        if (duplicate || !text) return { items };
        return {
          items: [
            ...items,
            { kind: "user", id: nextId("user"), text, images: imagesFromContent(message.content), at: Date.now() },
          ],
        };
      }
      return { items };
    }

    case "message_update": {
      const update = event.assistantMessageEvent as Json | undefined;
      if (!update) return { items };
      const index = typeof update.contentIndex === "number" ? update.contentIndex : 0;
      switch (update.type) {
        case "text_delta":
          return {
            items: withAssistant(items, (blocks) => {
              const current = blocks[index];
              const text = current?.type === "text" ? current.text : "";
              return setBlock(blocks, index, { type: "text", text: text + String(update.delta ?? "") });
            }),
          };
        case "thinking_delta":
          return {
            items: withAssistant(items, (blocks) => {
              const current = blocks[index];
              const text = current?.type === "thinking" ? current.text : "";
              return setBlock(blocks, index, { type: "thinking", text: text + String(update.delta ?? "") });
            }),
          };
        case "toolcall_start": {
          const callId = String(update.id ?? "");
          if (!callId) return { items };
          return {
            items: withAssistant(items, (blocks) => {
              if (findToolBlock(blocks, callId)) return blocks;
              return setBlock(blocks, index, {
                type: "tool",
                callId,
                name: String(update.toolName ?? "tool"),
                args: {},
                status: "running",
              });
            }),
          };
        }
        case "toolcall_end": {
          const call = update.toolCall as Json | undefined;
          const callId = String(call?.id ?? update.id ?? "");
          if (!callId) return { items };
          return {
            items: withAssistant(items, (blocks) => {
              const existing = findToolBlock(blocks, callId);
              const block: ToolBlock = {
                type: "tool",
                callId,
                name: String(call?.name ?? existing?.name ?? update.toolName ?? "tool"),
                args: call?.arguments ?? existing?.args ?? {},
                status: existing?.status ?? "running",
                ...(existing?.output !== undefined ? { output: existing.output } : {}),
                ...(existing?.durationMs !== undefined ? { durationMs: existing.durationMs } : {}),
              };
              return findToolBlock(blocks, callId) ? replaceToolBlock(blocks, callId, () => block) : setBlock(blocks, index, block);
            }),
          };
        }
        case "error": {
          const message = update.error as Json | undefined;
          const error = typeof message?.errorMessage === "string" ? message.errorMessage : undefined;
          return {
            items: withAssistant(items, (blocks) => blocks).map((item) =>
              item.kind === "assistant" && item.streaming ? { ...item, streaming: false, ...(error ? { error } : {}) } : item,
            ),
          };
        }
        case "done":
          return {
            items: items.map((item) => (item.kind === "assistant" && item.streaming ? { ...item, streaming: false } : item)),
          };
        default:
          return { items };
      }
    }

    case "message_end": {
      const message = event.message as Json | undefined;
      if (message?.role !== "assistant") return { items };
      const finalBlocks = blocksFromContent(message.content, new Map());
      return {
        items: withAssistant(items, (blocks) => {
          const merged = finalBlocks.map((block) => {
            if (block.type !== "tool") return block;
            const existing = findToolBlock(blocks, block.callId);
            if (!existing) return block;
            return { ...block, status: existing.status, ...(existing.output !== undefined ? { output: existing.output } : {}) };
          });
          return merged.length > 0 ? merged : blocks;
        }).map((item) =>
          item.kind === "assistant" && item.streaming
            ? {
                ...item,
                streaming: false,
                ...(typeof message.errorMessage === "string" && message.errorMessage ? { error: message.errorMessage } : {}),
              }
            : item,
        ),
      };
    }

    case "tool_execution_start": {
      const callId = String(event.toolCallId ?? "");
      return {
        items: withAssistant(items, (blocks) => {
          const existing = findToolBlock(blocks, callId);
          if (existing) {
            return replaceToolBlock(blocks, callId, (block) => ({
              ...block,
              name: String(event.toolName ?? block.name),
              args: event.args ?? block.args,
              status: "running",
            }));
          }
          return [...blocks, { type: "tool", callId, name: String(event.toolName ?? "tool"), args: event.args ?? {}, status: "running" }];
        }),
      };
    }

    case "tool_execution_update": {
      const callId = String(event.toolCallId ?? "");
      const output = toolResultText(event.partialResult);
      return {
        items: withAssistant(items, (blocks) => replaceToolBlock(blocks, callId, (block) => ({ ...block, output }))),
      };
    }

    case "tool_execution_end": {
      const callId = String(event.toolCallId ?? "");
      const output = toolResultText(event.result);
      const isError = event.isError === true;
      return {
        items: withAssistant(items, (blocks) =>
          replaceToolBlock(blocks, callId, (block) => ({
            ...block,
            status: isError ? "error" : "done",
            output,
            ...(typeof event.durationMs === "number" ? { durationMs: event.durationMs } : {}),
          })),
        ),
      };
    }

    case "agent_start":
      return { items, running: true };

    case "agent_settled":
      return {
        items: items.map((item) => (item.kind === "assistant" && item.streaming ? { ...item, streaming: false } : item)),
        running: false,
      };

    case "auto_retry_start":
      return {
        items,
        notice: {
          title: "Retrying",
          text: `Attempt ${String(event.attempt ?? "?")} of ${String(event.maxAttempts ?? "?")}: ${String(event.errorMessage ?? "")}`,
          tone: "warn",
        },
      };

    case "auto_retry_end":
      return event.success === false
        ? { items, notice: { title: "Retries exhausted", text: String(event.finalError ?? "The model did not respond."), tone: "error" } }
        : { items };

    case "compaction_start":
      return { items, notice: { title: "Compacting context", text: "Summarizing earlier messages to make room.", tone: "info" } };

    case "compaction_end":
      return event.aborted === true
        ? { items }
        : {
            items,
            notice: {
              title: "Context compacted",
              text: event.errorMessage ? String(event.errorMessage) : "Earlier messages were summarized.",
              tone: event.errorMessage ? "warn" : "info",
            },
          };

    default:
      return { items };
  }
}

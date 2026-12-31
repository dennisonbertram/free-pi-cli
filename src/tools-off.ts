// `/private-tools off`: the model can only chat. Two layers, both on one per-process switch shared by the lead and its
// subagents: every tool call is blocked before it runs (the guarantee, since other extensions change the active tool set),
// and no tool definition leaves in a request. The active set itself is never touched, so `on` restores it exactly.
// Commands the user types (`!`, /remote, /hive) are not tool calls and are unaffected.
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";

export const TOOLS_OFF_EXTENSION_NAME = "free-pi-tools-off";
export const TOOLS_OFF_ENTRY = "free-pi-tools-off";
export const TOOLS_OFF_NOTICE =
  "Tools are off. The model can only chat: it can't open files, run commands or use the internet. Turn them back on with /private-tools on.";
export const TOOLS_ON_NOTICE = "Tools are on.";
export const TOOLS_ON_STATUS = "Tools are on. Turn them off with /private-tools off.";
export const TOOLS_BLOCKED = "Tools are off in this chat. Answer without tools.";
/** Without this the model still believes pi's prompt, announces a tool call and stops. */
export const TOOLS_OFF_PROMPT =
  "Tools are off in this chat. You cannot open files, run commands or use the internet, so do not say you will. Answer from the conversation only, and if the request needs a tool, tell the user to run /private-tools on.";

export interface ToolsSwitch {
  off: boolean;
}

type Item = Record<string, unknown>;

/** The request without any tool definition, including the ones providers carry inside the history. */
export function withoutToolDefinitions(payload: unknown): unknown {
  if (!payload || typeof payload !== "object") return payload;
  const { tools, tool_choice: _choice, parallel_tool_calls: _parallel, toolConfig: _config, ...rest } = payload as Item;
  const clean = (list: unknown[]): unknown[] =>
    list.flatMap((raw) => {
      const item = raw as Item;
      if (item?.type === "additional_tools") return []; // OpenAI Responses
      if (item?.type === "tool_search_output") return [{ ...item, tools: [] }];
      if (Array.isArray(item?.content)) {
        const content = (item.content as Item[]).filter((b) => b?.type !== "tool_addition"); // Anthropic
        if (content.length !== item.content.length) return content.length ? [{ ...item, content }] : [];
      }
      if (item && typeof item === "object" && "tools" in item) {
        const { tools: _added, ...message } = item; // a system message that adds tools
        return message.content ? [message] : [];
      }
      return [raw];
    });
  const out: Item = rest;
  for (const key of ["messages", "input"]) if (Array.isArray(out[key])) out[key] = clean(out[key] as unknown[]);
  if (out.config && typeof out.config === "object") {
    const { tools: _tools, toolConfig: _toolConfig, ...config } = out.config as Item; // Google
    out.config = config;
  }
  // Some proxies refuse a history with tool calls unless `tools` is present (pi sends [] for that reason).
  const hasCalls = Array.isArray(out.messages) && (out.messages as Item[]).some((m) => m?.role === "tool" || m?.tool_calls);
  if (Array.isArray(tools) && hasCalls) out.tools = [];
  return out;
}

function enforce(pi: ExtensionAPI, state: ToolsSwitch): void {
  pi.on("tool_call", () => (state.off ? { block: true, reason: TOOLS_BLOCKED } : undefined));
  pi.on("before_provider_request", (event) => (state.off ? withoutToolDefinitions(event.payload) : undefined));
}

/**
 * Appends TOOLS_OFF_PROMPT to a run's system prompt while tools are off. pi sends a returned systemPrompt for that run only and
 * never writes it into the session. It freezes the prompt, so register this after every extension that edits it. Being last, it
 * also checks a tool call again: an approval (Telegram, a confirm) can wait in an earlier handler while tools are turned off.
 */
export function createToolsOffPromptExtension(state: ToolsSwitch): InlineExtension {
  return {
    name: `${TOOLS_OFF_EXTENSION_NAME}-prompt`,
    factory(pi: ExtensionAPI) {
      pi.on("tool_call", () => (state.off ? { block: true, reason: TOOLS_BLOCKED } : undefined));
      pi.on("before_agent_start", (event) => (state.off ? { systemPrompt: `${event.systemPrompt}\n\n${TOOLS_OFF_PROMPT}` } : undefined));
    },
  };
}

/** The lead's extension: the command, the per-chat setting, and the block. Register it first. */
export function createToolsOffExtension(state: ToolsSwitch): InlineExtension {
  return {
    name: TOOLS_OFF_EXTENSION_NAME,
    factory(pi: ExtensionAPI) {
      enforce(pi, state);
      // Per chat: the last choice anywhere in the session holds, so moving in /tree never turns tools back on.
      pi.on("session_start", (_event, ctx) => {
        const last = [...ctx.sessionManager.getEntries()]
          .reverse()
          .find((e) => e.type === "custom" && e.customType === TOOLS_OFF_ENTRY) as { data?: { off?: boolean } } | undefined;
        state.off = last?.data?.off === true;
      });
      pi.registerCommand("private-tools", {
        description: "Turn the model's tools on or off",
        handler: async (args, ctx) => {
          const want = args.trim().toLowerCase();
          if (want !== "on" && want !== "off") return ctx.ui.notify(state.off ? TOOLS_OFF_NOTICE : TOOLS_ON_STATUS, "info");
          state.off = want === "off";
          pi.appendEntry(TOOLS_OFF_ENTRY, { off: state.off });
          ctx.ui.notify(state.off ? TOOLS_OFF_NOTICE : TOOLS_ON_NOTICE, "info");
        },
      });
    },
  };
}

/** For subagent sessions: the block only. Their own in-memory session never decides the switch. */
export function createSubagentToolsOffExtension(state: ToolsSwitch): InlineExtension {
  return { name: TOOLS_OFF_EXTENSION_NAME, factory: (pi: ExtensionAPI) => enforce(pi, state) };
}

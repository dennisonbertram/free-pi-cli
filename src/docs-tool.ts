// The free-pi guide as a read-only pi tool, mirroring
// usage-tool.ts's shape (own module, empty parameter schema, no event
// handlers, never throws, never touches the network or filesystem).
// The module also owns the free-pi replacement for pi's <docs> system-prompt
// section, which points the model at this tool for product questions.
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { FREE_PI_DOCS } from "./docs";

// Same pattern as the other custom tools: the one custom tool name needed by pi-launch.ts's tool-guard
// allowlist and the SDK's own strict `tools` allowlist so this tool isn't
// blocked as if it were rogue.
export const DOCS_TOOL_NAME = "free_pi_docs";

const PARAMS = Type.Object({});

export function createDocsToolExtension(): InlineExtension {
  return {
    name: "free-pi-docs-tool",
    factory(pi: ExtensionAPI) {
      pi.registerTool({
        name: DOCS_TOOL_NAME,
        label: "About free-pi",
        description: "Returns the built-in free-pi guide. Read-only, takes no arguments, makes no network calls.",
        promptSnippet: "Explain free-pi itself: what it is, how the free allowance and ads work, credits, and the free-pi slash commands",
        parameters: PARAMS,
        async execute() {
          return {
            content: [{ type: "text" as const, text: FREE_PI_DOCS }],
            details: { ok: true },
          };
        },
      });
    },
  };
}

// #1928: pi's <docs> section points at pi's bundled docs, whose docs/mcp.md
// teaches `pi mcp login`; the model relays that to users who have no `pi`
// binary. Keep pi's pointers and append this short correction (it is in the
// system prompt of every request). Skipped when a custom prompt replaced pi's.
export const FREE_PI_DOCS_SECTION = `
- free-pi: for questions about free-pi itself call ${DOCS_TOOL_NAME}. In pi docs, replace \`pi mcp login <server>\` with \`npx -y free-pi-cli mcp login <server>\` (or /mcp login inside a session), and ~/.pi with ~/.free-pi/agent.`;

export function createDocsSectionExtension(): InlineExtension {
  return {
    name: "free-pi-docs-section",
    factory(pi: ExtensionAPI) {
      pi.on("before_agent_start", (event) => {
        const o = event.systemPromptOptions;
        if (o.customPrompt || !o.sections.docs) return;
        o.sections.docs += FREE_PI_DOCS_SECTION;
      });
    },
  };
}

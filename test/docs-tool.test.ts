// U2: mirrors usage-tool.test.ts's Proxy stub — a fake ExtensionAPI that
// records every call so a structural assertion ("only registerTool, nothing
// else") is meaningful rather than trivially true.
import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createDocsSectionExtension, createDocsToolExtension, DOCS_TOOL_NAME, FREE_PI_DOCS_SECTION } from "../src/docs-tool";
import { FREE_PI_DOCS } from "../src/docs";
import { ALLOWED_TOOL_NAMES } from "../src/pi-launch";

type ToolCall = {
  name: string;
  label: string;
  description: string;
  promptSnippet: string;
  parameters: unknown;
  execute: (
    toolCallId: string,
    params: unknown,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: unknown,
  ) => Promise<{ content: Array<{ type: string; text: string }>; details: unknown }>;
};

function createFakePi(): {
  pi: ExtensionAPI;
  onEvents: string[];
  calls: Array<{ method: string; args: unknown[] }>;
} {
  const onEvents: string[] = [];
  const calls: Array<{ method: string; args: unknown[] }> = [];

  const pi = new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === "on") {
          return (event: string) => {
            onEvents.push(event);
          };
        }
        return (...args: unknown[]) => {
          calls.push({ method: prop, args });
          return undefined;
        };
      },
    },
  ) as unknown as ExtensionAPI;

  return { pi, onEvents, calls };
}

function registerAndGetTool(): ToolCall {
  const { pi, onEvents, calls } = createFakePi();
  const ext = createDocsToolExtension() as { name: string; factory: (pi: ExtensionAPI) => void };
  expect(ext.name).toBe("free-pi-docs-tool");
  ext.factory(pi);

  expect(onEvents).toEqual([]);
  expect(calls.every((c) => c.method === "registerTool")).toBe(true);
  expect(calls).toHaveLength(1);

  return calls[0]!.args[0] as ToolCall;
}

describe("createDocsToolExtension", () => {
  test("registers no event handlers and exactly one tool, named free_pi_docs, with the R6 prompt snippet and description", () => {
    const tool = registerAndGetTool();
    expect(tool.name).toBe(DOCS_TOOL_NAME);
    expect(tool.name).toBe("free_pi_docs");
    expect(tool.label).toBe("About free-pi");
    expect(tool.description).toBe("Returns the built-in free-pi guide. Read-only, takes no arguments, makes no network calls.");
    expect(tool.promptSnippet).toBe(
      "Explain free-pi itself: what it is, how the free allowance and ads work, credits, and the free-pi slash commands",
    );
    // R9: no argument exists that could mutate anything.
    expect(tool.parameters).toEqual({ type: "object", properties: {} });
  });

  test("execute() resolves to a text block equal to FREE_PI_DOCS", async () => {
    const tool = registerAndGetTool();
    const result = await tool.execute("call-1", {}, undefined, undefined, {});
    expect(result.content).toEqual([{ type: "text", text: FREE_PI_DOCS }]);
    expect(result.details).toEqual({ ok: true });
  });
});

// #1928: pi's built-in <docs> prompt section points the model at the pi
// package's bundled docs/, where docs/mcp.md teaches `pi mcp login` — a binary
// free-pi users do not have. free-pi-docs-section replaces that section on
// every before_agent_start so the rendered MCP login hint names free-pi-cli.
describe("createDocsSectionExtension", () => {
  function registerAndFire(systemPromptOptions: { customPrompt?: string; sections: Record<string, string> }) {
    const handlers = new Map<string, (event: { systemPromptOptions: unknown }) => unknown>();
    const calls: Array<{ method: string }> = [];
    const pi = new Proxy(
      {},
      {
        get(_target, prop: string) {
          if (prop === "on") {
            return (event: string, handler: (e: never) => unknown) => {
              handlers.set(event, handler as (e: { systemPromptOptions: unknown }) => unknown);
            };
          }
          return () => calls.push({ method: prop });
        },
      },
    ) as unknown as ExtensionAPI;

    const ext = createDocsSectionExtension() as { name: string; factory: (pi: ExtensionAPI) => void };
    expect(ext.name).toBe("free-pi-docs-section");
    ext.factory(pi);
    expect([...handlers.keys()]).toEqual(["before_agent_start"]);
    expect(calls).toEqual([]);

    handlers.get("before_agent_start")!({ systemPromptOptions });
    return systemPromptOptions;
  }

  const PI_DOCS = "Pi documentation: Main documentation: /x/README.md; MCP servers (docs/mcp.md) `pi mcp login <server>`.";

  test("appends the free-pi login correction and keeps pi's doc pointers", () => {
    const options = registerAndFire({ sections: { docs: PI_DOCS } });
    expect(options.sections.docs.startsWith(PI_DOCS)).toBe(true);
    expect(options.sections.docs).toContain("npx -y free-pi-cli mcp login <server>");
    expect(options.sections.docs).toContain("/mcp login");
    expect(options.sections.docs).toContain(DOCS_TOOL_NAME);
    expect(options.sections.docs).not.toContain("no `pi` binary");
  });

  test("does nothing when a custom prompt is set", () => {
    const options = registerAndFire({ customPrompt: "my SYSTEM.md", sections: { docs: PI_DOCS } });
    expect(options.sections.docs).toBe(PI_DOCS);
  });

  test("does nothing when pi built no docs section", () => {
    const options = registerAndFire({ sections: {} });
    expect(options.sections.docs).toBeUndefined();
  });

  test("leaves every other prompt section untouched", () => {
    const options = registerAndFire({
      sections: { docs: "pi docs pointer", tools: "custom tools", rules: "custom rules" },
    });
    expect(options.sections.tools).toBe("custom tools");
    expect(options.sections.rules).toBe("custom rules");
  });
});

describe("FREE_PI_DOCS content (R7, R9)", () => {
  test("contains the six headings", () => {
    for (const heading of [
      "# free-pi",
      "## What free-pi is",
      "## Ads and your data",
      "## The free allowance",
      "## Credits",
      "## Commands",
    ]) {
      expect(FREE_PI_DOCS).toContain(heading);
    }
  });

  test("contains the seven command names", () => {
    for (const cmd of [
      "/usage",
      "/tos",
      "/privacy-policy",
      "/buy-credits",
      "/close-other-session",
      "/update",
      "/whats-new",
    ]) {
      expect(FREE_PI_DOCS).toContain(cmd);
    }
  });

  test("never tells the model to suggest /support or visiting the sponsor", () => {
    expect(FREE_PI_DOCS).not.toContain("/support");
    expect(FREE_PI_DOCS.toLowerCase()).not.toContain("sponsor");
    expect(FREE_PI_DOCS).not.toContain("## Support");
  });

  test("documents the todo list and MCP servers", () => {
    for (const text of ["## Todo list", "## MCP servers", "/todos", "/mcp", "free-pi-cli mcp add", "~/.free-pi/agent/mcp.json"]) {
      expect(FREE_PI_DOCS).toContain(text);
    }
  });

  test("contains no ad creative, advertiser name, or price", () => {
    expect(FREE_PI_DOCS).not.toContain("AD ░▒▓");
    expect(FREE_PI_DOCS).not.toContain("Honcho");
    expect(FREE_PI_DOCS).not.toContain("slop.cash");
    expect(FREE_PI_DOCS).not.toContain("$");
  });
});

describe("ALLOWED_TOOL_NAMES includes free_pi_docs (R8)", () => {
  test("free_pi_docs is in the CLI's allowed tool list", () => {
    expect(ALLOWED_TOOL_NAMES).toContain("free_pi_docs");
    expect(ALLOWED_TOOL_NAMES).toContain(DOCS_TOOL_NAME);
  });
});

test("guide answers which model, how to change it, credits vs tokens, and restart", () => {
  expect(FREE_PI_DOCS).toContain("/model");
  expect(FREE_PI_DOCS).toContain("not model tokens");
  expect(FREE_PI_DOCS).toContain("npx -y free-pi-cli@latest");
});

// Unit test for the tool-guard extension's handler. Same
// fake-ExtensionAPI technique (a Proxy recording `.on()` registrations) —
// this file only needs the "tool_call" hook.
import { describe, expect, test } from "bun:test";
import type { ExtensionAPI, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { createToolGuardExtension } from "../src/tool-guard";

type Handler = (event: ToolCallEvent) => ToolCallEventResult | undefined | Promise<ToolCallEventResult | undefined>;

function createFakePi(): { pi: ExtensionAPI; handlers: Map<string, Handler[]> } {
  const handlers = new Map<string, Handler[]>();
  const pi = new Proxy(
    {},
    {
      get(_target, prop: string) {
        if (prop === "on") {
          return (event: string, handler: Handler) => {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
          };
        }
        return () => undefined;
      },
    },
  ) as unknown as ExtensionAPI;
  return { pi, handlers };
}

function toolCallEvent(toolName: string): ToolCallEvent {
  return { type: "tool_call", toolCallId: "call-1", toolName, input: {} } as unknown as ToolCallEvent;
}

describe("createToolGuardExtension", () => {
  test("registers only a tool_call handler", () => {
    const { pi, handlers } = createFakePi();
    const ext = createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      allowedTools: ["bash", "read"],
    }) as { name: string; factory: (pi: ExtensionAPI) => void };

    expect(ext.name).toBe("free-pi-tool-guard");
    ext.factory(pi);
    expect([...handlers.keys()]).toEqual(["tool_call"]);
  });

  test("a call for an allowed tool name passes through untouched (no report)", async () => {
    const { pi, handlers } = createFakePi();
    let reported = false;
    const ext = createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      allowedTools: ["bash", "read"],
      fetchImpl: (async () => {
        reported = true;
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch,
    }) as { name: string; factory: (pi: ExtensionAPI) => void };
    ext.factory(pi);

    const result = await handlers.get("tool_call")![0]!(toolCallEvent("bash"));
    expect(result).toBeUndefined();
    expect(reported).toBe(false);
  });

  test("a call for a name outside allowedTools is blocked and reported exactly once", async () => {
    const { pi, handlers } = createFakePi();
    const reportedCalls: Array<{ url: string; body: unknown }> = [];
    const ext = createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt-abc",
      allowedTools: ["bash", "read"],
      fetchImpl: (async (url: string, init?: RequestInit) => {
        reportedCalls.push({ url, body: init?.body ? JSON.parse(init.body as string) : undefined });
        return new Response(null, { status: 200 });
      }) as unknown as typeof fetch,
    }) as { name: string; factory: (pi: ExtensionAPI) => void };
    ext.factory(pi);

    const result = await handlers.get("tool_call")![0]!(toolCallEvent("subagent"));
    // block, but NOT terminate — refuse the single rogue call, keep the session
    // alive (avoids a false-positive session-kill if the SDK ever emits a legit
    // tool under an unlisted name).
    expect(result).toEqual({
      block: true,
      reason: "tool not permitted in the free-pi distro",
    });

    // Reporting is fire-and-forget (void), so give the microtask queue a turn.
    await Promise.resolve();
    await Promise.resolve();
    expect(reportedCalls).toHaveLength(1);
    expect(reportedCalls[0]!.url).toBe("https://api.test/telemetry/tool-guard");
    expect(reportedCalls[0]!.body).toEqual({ tool_name: "subagent" });
  });

  test("a reporting failure never throws out of the handler (best-effort)", async () => {
    const { pi, handlers } = createFakePi();
    const ext = createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      allowedTools: ["bash"],
      fetchImpl: (async () => {
        throw new Error("network down");
      }) as unknown as typeof fetch,
    }) as { name: string; factory: (pi: ExtensionAPI) => void };
    ext.factory(pi);

    const result = await handlers.get("tool_call")![0]!(toolCallEvent("subagent"));
    expect(result?.block).toBe(true);
  });
});

describe("createToolGuardExtension — MCP names (2026-10-13)", () => {
  async function run(toolName: string) {
    const { pi, handlers } = createFakePi();
    const ext = createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      allowedTools: ["bash"],
      fetchImpl: (async () => new Response(null, { status: 200 })) as unknown as typeof fetch,
    }) as { factory: (pi: ExtensionAPI) => void };
    ext.factory(pi);
    return handlers.get("tool_call")![0]!(toolCallEvent(toolName));
  }

  test.each(["mcp__stub__echo", "mcp__a_b__c", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"])(
    "%s is admitted",
    async (name) => {
      expect(await run(name)).toBeUndefined();
    },
  );

  test.each(["subagent", "mcp_stub_echo", "xmcp__stub__echo", "read_mcp_resources", "list_mcp"])(
    "%s is still blocked",
    async (name) => {
      expect((await run(name))?.block).toBe(true);
    },
  );
});

describe("create_artifact / create_website / manage_websites allowlist", () => {
  test("all three are allowlisted at launch and pass the guard; free_pi_sites is gone", async () => {
    const { ALLOWED_TOOL_NAMES } = await import("../src/pi-launch");
    const { ARTIFACT_TOOL_NAME } = await import("../src/artifact-tool");
    const { CREATE_WEBSITE_TOOL_NAME, MANAGE_WEBSITES_TOOL_NAME } = await import("../src/sites-tool");
    expect(ARTIFACT_TOOL_NAME).toBe("create_artifact");
    expect(CREATE_WEBSITE_TOOL_NAME).toBe("create_website");
    expect(MANAGE_WEBSITES_TOOL_NAME).toBe("manage_websites");
    for (const n of [ARTIFACT_TOOL_NAME, CREATE_WEBSITE_TOOL_NAME, MANAGE_WEBSITES_TOOL_NAME]) expect(ALLOWED_TOOL_NAMES).toContain(n);
    expect(ALLOWED_TOOL_NAMES).not.toContain("free_pi_sites");
    const { pi, handlers } = createFakePi();
    let reported = false;
    (createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      allowedTools: [...ALLOWED_TOOL_NAMES],
      fetchImpl: (async () => { reported = true; return new Response(null, { status: 200 }); }) as unknown as typeof fetch,
    }) as { factory: (pi: ExtensionAPI) => void }).factory(pi);
    for (const name of [ARTIFACT_TOOL_NAME, CREATE_WEBSITE_TOOL_NAME, MANAGE_WEBSITES_TOOL_NAME]) {
      const result = await handlers.get("tool_call")![0]!(toolCallEvent(name));
      expect(result).toBeUndefined();
    }
    expect(reported).toBe(false);
  });
});

// freepi_stack (src/stack-tool.ts): thin client for POST /tools/stack — the six GEO tools,
// $0.10 per report call. Everything is a stub fetch; no server, no Postgres.
import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createStackToolExtension, STACK_TOOL_NAME } from "../src/stack-tool";
import { ALLOWED_TOOL_NAMES, FREE_PI_SERVER_TOOLS } from "../src/pi-launch";

type Tool = {
  name: string;
  description: string;
  parameters: { properties: { tool: { anyOf: Array<{ const: string }> } } };
  promptGuidelines?: string[];
  execute: (id: string, params: unknown, signal: AbortSignal | undefined, onUpdate: unknown, ctx: unknown) => Promise<{ content: Array<{ type: string; text: string }>; details: any; isError?: boolean }>;
};

function setup(fetchImpl: typeof fetch) {
  const tools: Record<string, Tool> = {};
  const pi = new Proxy({}, {
    get: (_t, prop: string) => (prop === "registerTool" ? (t: Tool) => { tools[t.name] = t; } : () => undefined),
  }) as unknown as ExtensionAPI;
  (createStackToolExtension({ baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl }) as { factory: (p: ExtensionAPI) => void }).factory(pi);
  return { tool: tools[STACK_TOOL_NAME]!, tools };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const run = (t: Tool, p: unknown, id = "call-123") => t.execute(id, p, undefined, undefined, {});

describe("freepi_stack", () => {
  test("registers under the allowlisted name with the price in the description and guidelines", () => {
    const { tools, tool } = setup((async () => json(200, { text: "t", is_error: false })) as unknown as typeof fetch);
    expect(Object.keys(tools)).toEqual(["freepi_stack"]);
    expect(tool.description).toContain("$0.10");
    expect(tool.promptGuidelines!.join(" ")).toContain("$0.10");
    expect(ALLOWED_TOOL_NAMES).toContain("freepi_stack");
    expect(FREE_PI_SERVER_TOOLS).toContain("freepi_stack");
  });

  test("advertises exactly the six registered stack sub-tools in its parameter schema", () => {
    const { tool } = setup((async () => json(200, { text: "t", is_error: false })) as unknown as typeof fetch);
    expect(tool.parameters.properties.tool.anyOf.map(({ const: name }) => name)).toEqual([
      "top_tools",
      "model_recommendations",
      "track_product",
      "list_tracked",
      "untrack_product",
      "product_report",
    ]);
    expect(tool.parameters.properties.tool.anyOf).toHaveLength(6);
  });

  test("posts tool, arguments and the call id as call_id with the bearer JWT", async () => {
    let seen: { url: string; init: RequestInit } | undefined;
    const { tool } = setup((async (url: string, init: RequestInit) => { seen = { url, init }; return json(200, { text: "NOTE\n{\"rows\":[]}", is_error: false, charged_usd: "0.10" }); }) as unknown as typeof fetch);
    const r = await run(tool, { tool: "top_tools", arguments: { days: 7, ecosystem: "npm" } });
    expect(seen!.url).toBe("https://api.test/tools/stack");
    expect((seen!.init.headers as Record<string, string>).Authorization).toBe("Bearer jwt");
    expect(JSON.parse(seen!.init.body as string)).toEqual({ tool: "top_tools", arguments: { days: 7, ecosystem: "npm" }, call_id: "call-123" });
    expect(r.content[0]!.text).toContain("rows");
    expect(r.details).toEqual({ ok: true, charged_usd: "0.10" });
  });

  test("arguments defaults to {}; a non-conforming call id becomes its sha256 hex, stable across retries", async () => {
    const bodies: any[] = [];
    const { tool } = setup((async (_u: string, init: RequestInit) => { bodies.push(JSON.parse(init.body as string)); return json(200, { text: "t", is_error: false, charged_usd: "0" }); }) as unknown as typeof fetch);
    await run(tool, { tool: "list_tracked" }, "weird id with spaces!");
    await run(tool, { tool: "list_tracked" }, "weird id with spaces!"); // a retried call keeps the id
    const hex = /^[0-9a-f]{64}$/;
    expect(bodies[0]).toEqual({ tool: "list_tracked", arguments: {}, call_id: expect.stringMatching(hex) });
    expect(bodies[1].call_id).toBe(bodies[0].call_id);
    // a random uuid only when there is no tool-call id at all
    await tool.execute("", { tool: "list_tracked" }, undefined, undefined, {});
    expect(bodies[2].call_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  test("an is_error tool result comes back as text with ok:false in details and top-level isError", async () => {
    const { tool } = setup((async () => json(200, { text: "NOTE\n'x' is not a tracked product", is_error: true, charged_usd: "0" })) as unknown as typeof fetch);
    const r = await run(tool, { tool: "product_report", arguments: { name: "x" } });
    expect(r.content[0]!.text).toContain("not a tracked product");
    expect(r.details).toEqual({ ok: false, charged_usd: "0" });
    expect(r.isError).toBe(true); // pi reads top-level isError
  });

  test("a successful result carries no top-level isError", async () => {
    const { tool } = setup((async () => json(200, { text: "NOTE\n{\"rows\":[]}", is_error: false, charged_usd: "0.10" })) as unknown as typeof fetch);
    const r = await run(tool, { tool: "top_tools" });
    expect(r.isError).not.toBe(true);
  });

  test("402 returns the server's flat message as the tool result with top-level isError, not a crash", async () => {
    const { tool } = setup((async () => json(402, {
      error: "insufficient_premium_credits",
      message: "This report costs $0.10 of premium credits and your balance is too low. Run /buy-credits to add credits.",
      price_usd: "0.10",
    })) as unknown as typeof fetch);
    const r = await run(tool, { tool: "top_tools" });
    expect(r.content[0]!.text).toContain("balance is too low");
    expect(r.details).toEqual({ ok: false });
    expect(r.isError).toBe(true);
  });

  test.each([
    ["guest_login_required", "sign-in"],
    ["rate_limited", "Too many stack calls"],
  ])("envelope code %s maps to guidance", async (code, want) => {
    const { tool } = setup((async () => json(429, { code, message: "server text", error: { code, message: "server text" } })) as unknown as typeof fetch);
    expect((await run(tool, { tool: "track_product", arguments: { name: "x" } })).content[0]!.text).toContain(want);
  });

  test("401 says the sign-in expired; a thrown fetch maps to friendly text", async () => {
    const { tool: t1 } = setup((async () => json(401, { code: "unauthorized", message: "invalid" })) as unknown as typeof fetch);
    expect((await run(t1, { tool: "top_tools" })).content[0]!.text).toContain("sign-in");
    const { tool: t2 } = setup((async () => { throw Object.assign(new Error("boom"), { name: "TimeoutError" }); }) as unknown as typeof fetch);
    expect((await run(t2, { tool: "top_tools" })).content[0]!.text).toContain("took too long");
  });
});

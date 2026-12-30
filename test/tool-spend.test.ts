import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TOOL_SPEND_CANCELLED,
  TOOL_SPEND_DECLINED,
  TOOL_SPEND_NO_UI,
  createToolSpendCheck,
  type SpendContext,
} from "../src/tool-spend";
import { createWebToolsExtension, WEB_SEARCH_TOOL_NAME } from "../src/web-tools";
import { createVisionToolExtension, VISION_TOOL_NAME } from "../src/vision-tool";
import { createImageToolExtension, IMAGE_TOOL_NAME } from "../src/image-tool";
import { createSvgToolExtension, SVG_TOOL_NAME } from "../src/svg-tool";
import { createTweetToolExtension, TWEET_TOOL_NAME } from "../src/tweet-tool";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const me = (body: unknown) =>
  (async () =>
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

const ctxWith = (confirm?: (title: string, message: string) => Promise<boolean>): SpendContext => ({
  hasUI: true,
  ui: confirm ? { confirm } : undefined,
});

describe("createToolSpendCheck", () => {
  test("allowance left: allows without a dialog", async () => {
    let asked = 0;
    const check = createToolSpendCheck({ baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl: me({ remaining_credits_today: 10, bonus_credits: 500, premium_credits: 0 }) });
    const r = await check(ctxWith(async () => (asked++, true)), "web search");
    expect(r).toEqual({ ok: true });
    expect(asked).toBe(0);
  });
  test("allowance used up and credits left: asks, allows on yes, refuses on no", async () => {
    const fetchImpl = me({ remaining_credits_today: 0, bonus_credits: 200, premium_credits: 300 });
    const check = createToolSpendCheck({ baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl });
    const asked: Array<[string, string]> = [];
    const yes = await check(ctxWith(async (t, m) => (asked.push([t, m]), true)), "web search");
    expect(yes).toEqual({ ok: true });
    expect(asked[0]![0]).toBe("Use your credits for web search?");
    expect(asked[0]![1]).toContain("500 left");
    const check2 = createToolSpendCheck({ baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl });
    expect(await check2(ctxWith(async () => false), "web search")).toEqual({ ok: false, text: TOOL_SPEND_DECLINED });
  });
  test("no UI: refuses instead of charging", async () => {
    const check = createToolSpendCheck({ baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl: me({ remaining_credits_today: 0, bonus_credits: 200 }) });
    expect(await check({ hasUI: false }, "web search")).toEqual({ ok: false, text: TOOL_SPEND_NO_UI });
    expect(await check(undefined, "web search")).toEqual({ ok: false, text: TOOL_SPEND_NO_UI });
    expect(await check(ctxWith(undefined), "web search")).toEqual({ ok: false, text: TOOL_SPEND_NO_UI });
  });
  test("abort while asking: nothing is charged", async () => {
    const ac = new AbortController();
    const check = createToolSpendCheck({ baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl: me({ remaining_credits_today: 0, bonus_credits: 200 }) });
    const r = await check(ctxWith(async () => (ac.abort(), true)), "web search", ac.signal);
    expect(r).toEqual({ ok: false, text: TOOL_SPEND_CANCELLED });
  });
  test("no credits to draw or unreadable /me: fails open", async () => {
    const empty = createToolSpendCheck({ baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl: me({ remaining_credits_today: 0, bonus_credits: 0, premium_credits: 0 }) });
    expect(await empty({ hasUI: false }, "web search")).toEqual({ ok: true });
    const down = createToolSpendCheck({ baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl: (async () => { throw new Error("offline"); }) as unknown as typeof fetch });
    expect(await down({ hasUI: false }, "web search")).toEqual({ ok: true });
    const noAllowance = createToolSpendCheck({ baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl: me({ bonus_credits: 500 }) });
    expect(await noAllowance({ hasUI: false }, "web search")).toEqual({ ok: true });
  });
  test("reuses one /me read across calls within the cache window", async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls++;
      return new Response(JSON.stringify({ remaining_credits_today: 5 }), { status: 200 });
    }) as unknown as typeof fetch;
    let now = 1_000;
    const check = createToolSpendCheck({ baseUrl: "https://api.test", getToken: () => "jwt", fetchImpl, now: () => now, cacheMs: 1000 });
    await check(ctxWith(async () => true), "web search");
    await check(ctxWith(async () => true), "web search");
    expect(calls).toBe(1);
    now += 2000;
    await check(ctxWith(async () => true), "web search");
    expect(calls).toBe(2);
  });
});

function register(ext: unknown, tools: Record<string, any>) {
  const pi = new Proxy({}, {
    get: (_t, prop: string) => (prop === "registerTool" ? (t: any) => { tools[t.name] = t; } : () => undefined),
  }) as never;
  (ext as { factory: (p: never) => void }).factory(pi);
}

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("rest")]);

describe("paid tools ask before spending saved credits", () => {
  const refuse = async () => ({ ok: false as const, text: "BLOCKED: needs a yes" });

  test("web_search: a declined spend check prevents the server call", async () => {
    let fetched = 0;
    const tools: Record<string, any> = {};
    register(createWebToolsExtension({ baseUrl: "https://api.test", getToken: () => "jwt", spendCheck: refuse, fetchImpl: (async () => (fetched++, new Response("{}"))) as unknown as typeof fetch }), tools);
    const r = await tools[WEB_SEARCH_TOOL_NAME].execute("id", { query: "x" }, undefined, undefined, ctxWith(async () => false));
    expect(r.content[0].text).toBe("BLOCKED: needs a yes");
    expect(fetched).toBe(0);
  });

  test("look_at_image: a declined spend check prevents the server call", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "spend-vis-"));
    dirs.push(cwd);
    writeFileSync(join(cwd, "a.png"), PNG);
    let fetched = 0;
    const tools: Record<string, any> = {};
    register(createVisionToolExtension({ baseUrl: "https://api.test", getToken: () => "jwt", cwd, spendCheck: refuse, fetchImpl: (async () => (fetched++, new Response("{}"))) as unknown as typeof fetch }), tools);
    const r = await tools[VISION_TOOL_NAME].execute("id", { path: "a.png", question: "q" }, undefined, undefined, ctxWith(async () => false));
    expect(r.content[0].text).toBe("BLOCKED: needs a yes");
    expect(fetched).toBe(0);
  });

  test("generate_image, image_to_svg and draft_tweet: a declined spend check prevents the server call", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "spend-tools-"));
    dirs.push(cwd);
    let fetched = 0;
    const fetchImpl = (async () => (fetched++, new Response("{}"))) as unknown as typeof fetch;
    const tools: Record<string, any> = {};
    register(createImageToolExtension({ baseUrl: "https://api.test", getToken: () => "jwt", cwd, spendCheck: refuse, fetchImpl }), tools);
    const img = await tools[IMAGE_TOOL_NAME].execute("id", { prompt: "x" }, undefined, undefined, ctxWith(async () => false));
    expect(img.content[0].text).toBe("BLOCKED: needs a yes");
    register(createSvgToolExtension({ baseUrl: "https://api.test", getToken: () => "jwt", cwd, spendCheck: refuse, fetchImpl }), tools);
    const svg = await tools[SVG_TOOL_NAME].execute("id", { path: "a.png" }, undefined, undefined, ctxWith(async () => false));
    expect(svg.content[0].text).toBe("BLOCKED: needs a yes");
    register(createTweetToolExtension({ baseUrl: "https://api.test", getToken: () => "jwt", spendCheck: refuse, fetchImpl }), tools);
    const tweet = await tools[TWEET_TOOL_NAME].execute("id", { spark: "hello world" }, undefined, undefined, ctxWith(async () => false));
    expect(tweet.content[0].text).toBe("BLOCKED: needs a yes");
    expect(fetched).toBe(0);
  });

  test("draft_tweet full view shows the cost line", async () => {
    const tools: Record<string, any> = {};
    register(createTweetToolExtension({ baseUrl: "https://api.test", getToken: () => "jwt" }), tools);
    const theme = { fg: (_c: string, s: string) => s };
    const comp = tools[TWEET_TOOL_NAME].renderResult(
      { content: [{ type: "text", text: "Draft 1" }], details: { ok: true, cost_usd: "0.001" } },
      { expanded: true },
      theme,
      {},
    );
    expect(comp.render(80).join("\n")).toContain("Used 10 credits.");
  });

  test("compact cost rows: look_at_image and generate_image cost stays visible when collapsed", async () => {
    const { toolLines } = await import("../src/tool-view");
    const details = { ok: true, cost_usd: "0.0001" };
    const rows = toolLines({ name: "look_at_image", args: { path: "a.png" }, result: { content: [{ type: "text", text: "desc" }], details } });
    expect(rows.some((r) => r.text.includes("Used 1 credit."))).toBe(true);
    const imgRows = toolLines({ name: "generate_image", args: { prompt: "x" }, result: { content: [{ type: "text", text: "Saved" }], details } });
    expect(imgRows.some((r) => r.text.includes("Used 1 credit."))).toBe(true);
  });
});

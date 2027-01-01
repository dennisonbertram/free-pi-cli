// The explicit, tested no-subagent / no-second-concurrent-
// model-call guarantee. Two describe blocks:
//
//   SB1 (structural): buildRuntimeOptions()'s own output — the extension
//   list is closed, settings pin packages:[] / defaultTools, and the strict
//   `tools` allowlist is exactly SAFE_TOOLS plus the two legitimate custom
//   tools. Fails immediately if a future edit adds/renames an extension.
//
//   SB2 (dynamic): a REAL AgentSession, built from buildRuntimeOptions()'s
//   actual output (not a hand-rolled stand-in), driven through a real
//   multi-turn tool-calling conversation against a stub upstream. Proves
//   the shipped distro's own code path never has two completions requests
//   open at once, and every tool name it ever calls is in the allowed set.
//
// What this does NOT prove: that a user hasn't hand-edited their own local
// `~/.free-pi/agent/extensions/` directory (see the plan's Gap Analysis) —
// that is a client-machine trust boundary this project doesn't claim to
// close. R19 (the server-side session lease) is the
// server-side backstop for that residual case, not this test.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { ALLOWED_TOOL_NAMES, buildRuntimeOptions, resolveModelName, type LaunchOptions } from "../src/pi-launch";
import { MODEL_ID, SAFE_TOOLS } from "../src/provider";
import { BG_TOOL_NAMES } from "../src/bg-shell";
import { USAGE_TOOL_NAME } from "../src/usage-tool";
import { DOCS_LOOKUP_TOOL_NAME, WEB_SEARCH_TOOL_NAME } from "../src/web-tools";
import { IMAGE_TOOL_NAME } from "../src/image-tool";
import { ARTIFACT_TOOL_NAME } from "../src/artifact-tool";
import { CREATE_WEBSITE_TOOL_NAME, MANAGE_WEBSITES_TOOL_NAME } from "../src/sites-tool";
import { VISION_TOOL_NAME } from "../src/vision-tool";
import { SCREENSHOT_TOOL_NAME } from "../src/screenshot-tool";
import { PREVIEW_3D_TOOL_NAME } from "../src/render-3d";
import { CHECK_3D_TOOL_NAME } from "../src/model3d-tool";
import { MOBILE_DEVICE_EXT_NAME, MOBILE_DEVICE_TOOL_NAME } from "../src/mobile-tool";
import { SVG_TOOL_NAME } from "../src/svg-tool";
import { TWEET_TOOL_NAME } from "../src/tweet-tool";
import { BUY_TOOL_NAME } from "../src/buy-tool";
import { DOCS_TOOL_NAME } from "../src/docs-tool";
import { TODO_TOOL_NAME } from "../src/todo-tool";
import { FUSION_PLAN_TOOL } from "../src/fusion";
import { SEND_MESSAGE_TOOL, SUBAGENT_TOOL } from "../src/subagents";
import { DELEGATE_EXTERNAL_AGENT_TOOL, EXTERNAL_AGENTS_EXTENSION_NAME } from "../src/external-agents";
import { STACK_TOOL_NAME } from "../src/stack-tool";
import { AGENT_DRIVE_TOOL_NAMES } from "../src/agent-drive-tool";
import { resetAllowanceCache } from "../src/allowance-counter";

function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function baseOpts(baseUrl: string): LaunchOptions {
  return { baseUrl, jwt: "test-jwt", agentDir: tempDir("free-pi-agentdir-") };
}

describe("closed extension list", () => {
  test("a user can decline a /skill: command before lookup and get the original input back", () => {
    // Pi runs input handlers in registration order. Credit, BYO and large-turn
    // confirmations restore the text they receive when the user declines.
    const { extensionNames } = buildRuntimeOptions(baseOpts("http://example.test"), "decline-skill");
    const commands = extensionNames.indexOf("free-pi-commands");
    const expand = extensionNames.indexOf("free-pi-skill-tool");
    expect(commands).toBeGreaterThanOrEqual(0);
    expect(expand).toBeGreaterThan(commands);
  });

  test("pi's install telemetry (pi.dev/api/report-install) is disabled", () => {
    const opts = buildRuntimeOptions(baseOpts("http://example.test"), "session-a");
    expect(opts.settingsManager.getEnableInstallTelemetry()).toBe(false);
    expect(process.env.PI_TELEMETRY).toBe("0");
    // pi 1.2.0 default we keep: fullscreen, so a plain click on an ad opens it.
    expect(opts.settingsManager.getTuiMode()).toBe("fullscreen");
    expect(opts.settingsManager.getFullscreenCopyOnSelect()).toBe(true);
    // pi 1.2.0 default we pin back to 0.84 behavior.
    expect(opts.settingsManager.getThemeSetting()).toBe("light/dark");
  });

  test("buildRuntimeOptions registers exactly the known extensions — no more, no less", () => {
    const opts = buildRuntimeOptions(baseOpts("http://example.test"), "session-a");
    // The closed set deliberately grew to six with free-pi-buy-tool;
    // 2026-09-01: to seven with free-pi-error-notice (one readable line on a
    // 429); 2026-09-03: to eight with free-pi-header (the startup header,
    // U1/U2); 2026-09-03: to nine with free-pi-docs-tool (the free_pi_docs
    // tool, U2). Any further addition must be a reviewed, deliberate edit —
    // never accidental. 2026-10-17: free-pi-hive (hive mode; its tool_call gate only
    // acts after a guest prompt). 2026-10-20: free-pi-web-tools (web_search, docs_lookup)
    // and free-pi-image-tool (generate_image), reaching eighteen; 2026-10-25: free-pi-output-limit (clearer tool error when a call is cut off by the output limit); 2026-10-26: free-pi-vision-tool (look_at_image), twenty; free-pi-upgrade-notice (restart notice + slow-server hint, UI only), twenty-one; 2026-10-29: free-pi-tool-outcomes (reports failed tool-call ids in a request header for traces), twenty-two; 2026-11-02: free-pi-cost-experiment (cost A/B arms, inert without a server-assigned arm), twenty-three; 2026-11-05: free-pi-subagents (the `subagent` and `send_message` tools, in-process subagents; active only on Particle or with purchased credit), twenty-four; 2026-11-12: free-pi-remote (the Telegram remote; its command is always shown and its tool_call gate only acts in a turn started from Telegram), twenty-five; 2026-11-18: free-pi-ads-tool-gate (part of the ads extension: registered last, so its tool_call handler sees only calls every guard let through; a BYO run becomes an ad run there), twenty-six, and it must stay last; 2026-11-20: free-pi-artifact-tool (create_artifact, publishes a page to here.now), twenty-seven; free-pi-docs-section (replaces pi's <docs> prompt section, whose docs/mcp.md pointer taught the model `pi mcp login`, #1928), twenty-eight; 2026-11-23: free-pi-stack-tool (freepi_stack, the paid GEO report tools through POST /tools/stack), twenty-nine; 2026-11-25: free-pi-compact-fallback (recovery continues when the compaction summary itself hits the output token cap, #1943), thirty; 2026-11-24: free-pi-sites-tool (free_pi_sites, FreePi Sites publish and manage through the server), thirty-one — and that same day the list of tool names inside it was split into create_website + manage_websites (one extension still registers both, so the extension count is unchanged); create_artifact became a local-only artifact writer and here.now was dropped entirely; 2026-11-22: free-pi-herdr (native Herdr pane reports; no-op outside Herdr), thirty-two; 2026-12-07: free-pi-agent-drive-tool (agent_drive_save/_get/_list, the user's free encrypted Agent Drive), thirty-three; 2026-12-11: free-pi-year-recap (one-time year in Freepi card), thirty-four; 2026-12-22: free-pi-share (/unshare, takes shared sessions offline).
    expect(opts.extensionNames.at(-1)).toBe("free-pi-ads-tool-gate");
    expect([...opts.extensionNames].sort()).toEqual(
      [
        "free-pi-ads",
        "free-pi-ads-tool-gate",
        "free-pi-cost-experiment",
        "free-pi-buy-tool",
        "free-pi-checkpoints",
        "free-pi-commands",
        "free-pi-compact-fallback",
        "free-pi-docs-section",
        "free-pi-private-mode-guard",
        "free-pi-tools-off",
        "free-pi-tools-off-prompt",
        "free-pi-docs-tool",
        "free-pi-error-notice",
        "free-pi-upgrade-notice",
        "free-pi-fusion",
        "free-pi-header",
        "free-pi-year-recap",
        "free-pi-herdr",
        "free-pi-hive",
        "free-pi-loop-guard",
        "free-pi-remote",
        "free-pi-screenshot-tool",
        "free-pi-second-task-hint",
        "free-pi-secret-shield",
        "free-pi-preview-3d",
        "free-pi-model3d-tool",
        MOBILE_DEVICE_EXT_NAME,
        "free-pi-image-tool",
        "free-pi-artifact-tool",
        "free-pi-sites-tool",
        "free-pi-share",
        "free-pi-agent-drive-tool",
        "free-pi-stack-tool",
        "free-pi-subagents",
        EXTERNAL_AGENTS_EXTENSION_NAME,
        "free-pi-svg-tool",
        "free-pi-tweet-tool",
        "free-pi-output-limit",
        "free-pi-reasoning-stall",
        "free-pi-tool-outcomes",
        "free-pi-provider",
        "free-pi-tool-aliases",
        "free-pi-todo",
        "free-pi-tool-guard",
        "free-pi-usage-tool",
        "free-pi-vision-tool",
        "free-pi-web-tools",
        "free-pi-skill-tool",
        "pi-codemode",
        "pi-mcp",
        "pi-tool-search",
      ].sort(),
    );
  });

  test("settings pin packages: [] and defaultTools to exactly SAFE_TOOLS plus todo", () => {
    const opts = buildRuntimeOptions(baseOpts("http://example.test"), "session-b");
    const settings = opts.settingsManager.getGlobalSettings();
    expect(settings.packages).toEqual([]);
    expect([...(settings.defaultTools ?? [])].sort()).toEqual([...SAFE_TOOLS, TODO_TOOL_NAME].sort());
  });

  test("settings carry quietStartup: true (hides pi's own header)", () => {
    const opts = buildRuntimeOptions(baseOpts("http://example.test"), "session-quiet");
    const settings = opts.settingsManager.getGlobalSettings();
    expect(settings.quietStartup).toBe(true);
  });

  test("the strict SDK tools allowlist is exactly SAFE_TOOLS plus the custom tools, todo, codemode and tool_search", () => {
    const opts = buildRuntimeOptions(baseOpts("http://example.test"), "session-c");
    expect([...opts.tools].sort()).toEqual(
      [
        ...SAFE_TOOLS,
        ...BG_TOOL_NAMES,
        USAGE_TOOL_NAME,
        BUY_TOOL_NAME,
        DOCS_TOOL_NAME,
        STACK_TOOL_NAME,
        WEB_SEARCH_TOOL_NAME,
        DOCS_LOOKUP_TOOL_NAME,
        "find_skill",
        IMAGE_TOOL_NAME,
        VISION_TOOL_NAME,
        SCREENSHOT_TOOL_NAME,
        PREVIEW_3D_TOOL_NAME,
        CHECK_3D_TOOL_NAME,
        MOBILE_DEVICE_TOOL_NAME,
        SVG_TOOL_NAME,
        TWEET_TOOL_NAME,
        ARTIFACT_TOOL_NAME,
        CREATE_WEBSITE_TOOL_NAME,
        MANAGE_WEBSITES_TOOL_NAME,
        ...AGENT_DRIVE_TOOL_NAMES,
        TODO_TOOL_NAME,
        FUSION_PLAN_TOOL,
        SUBAGENT_TOOL,
        SEND_MESSAGE_TOOL,
        DELEGATE_EXTERNAL_AGENT_TOOL,
        "codemode",
        "tool_search",
        // MCP patterns, so direct-exposure user servers are declared (2026-10-14).
        "mcp__*",
        "list_mcp_resources",
        "list_mcp_resource_templates",
        "read_mcp_resource",
      ].sort(),
    );
    for (const name of ["background_bash", "task", "agent", "sub_agent", "spawn_agent"]) {
      expect(opts.tools).not.toContain(name);
    }
  });

  test("resolveModelName: catalog name, then model id, then MODEL_ID", () => {
    expect(
      resolveModelName({
        baseUrl: "http://example.test",
        jwt: "t",
        agentDir: tempDir("free-pi-agentdir-"),
        models: [{ id: "x", name: "Nice Name" }],
      }),
    ).toBe("Nice Name");
    expect(
      resolveModelName({
        baseUrl: "http://example.test",
        jwt: "t",
        agentDir: tempDir("free-pi-agentdir-"),
        models: [],
        model: "deepseek/deepseek-v4-flash",
      }),
    ).toBe("deepseek/deepseek-v4-flash");
    expect(
      resolveModelName({
        baseUrl: "http://example.test",
        jwt: "t",
        agentDir: tempDir("free-pi-agentdir-"),
      }),
    ).toBe(MODEL_ID);
  });

  test("SAFE_TOOLS / ALLOWED_TOOL_NAMES never contain a background-execution or foreign subagent tool name", () => {
    const forbidden = ["background_bash", "task", "agent", "sub_agent", "spawn_agent"];
    for (const name of forbidden) {
      expect(SAFE_TOOLS as readonly string[]).not.toContain(name);
      expect(ALLOWED_TOOL_NAMES).not.toContain(name);
    }
  });

  test("codemode and tool_search are the only new non-MCP names beyond the 2026-10-13 todo tool", () => {
    const known = [...SAFE_TOOLS, ...BG_TOOL_NAMES, USAGE_TOOL_NAME, BUY_TOOL_NAME, DOCS_TOOL_NAME, STACK_TOOL_NAME, WEB_SEARCH_TOOL_NAME, DOCS_LOOKUP_TOOL_NAME, "find_skill", IMAGE_TOOL_NAME, VISION_TOOL_NAME, SCREENSHOT_TOOL_NAME, PREVIEW_3D_TOOL_NAME, CHECK_3D_TOOL_NAME, MOBILE_DEVICE_TOOL_NAME, SVG_TOOL_NAME, TWEET_TOOL_NAME, ARTIFACT_TOOL_NAME, CREATE_WEBSITE_TOOL_NAME, MANAGE_WEBSITES_TOOL_NAME, ...AGENT_DRIVE_TOOL_NAMES, TODO_TOOL_NAME, FUSION_PLAN_TOOL, SUBAGENT_TOOL, SEND_MESSAGE_TOOL, DELEGATE_EXTERNAL_AGENT_TOOL];
    expect(ALLOWED_TOOL_NAMES.filter((n) => !known.includes(n)).sort()).toEqual(["codemode", "tool_search"]);
    expect(ALLOWED_TOOL_NAMES.some((n) => n.startsWith("mcp__"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// SB2: stub upstream shaped like the free-pi provider's own baseUrl
// (completionsBaseUrl appends /v1; the openai SDK inside pi-ai appends
// /chat/completions to that) — a raw OpenAI-completions-shaped streaming
// endpoint, scripted for exactly one tool call.
// ---------------------------------------------------------------------------

function sseFrame(chunk: unknown): string {
  return `data: ${JSON.stringify(chunk)}\n\n`;
}

/** Turn 1: an assistant message with one tool_call to "bash". */
function toolCallSse(): string {
  const start = {
    id: "resp-1",
    object: "chat.completion.chunk",
    created: 1,
    model: "deepseek/deepseek-v4-flash",
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              index: 0,
              id: "call-1",
              type: "function",
              function: { name: "bash", arguments: JSON.stringify({ command: "printf ok" }) },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  };
  const end = {
    id: "resp-1",
    object: "chat.completion.chunk",
    created: 1,
    model: "deepseek/deepseek-v4-flash",
    choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
  };
  return sseFrame(start) + sseFrame(end) + "data: [DONE]\n\n";
}

/** Turn 2 (after the tool result comes back): plain text ending the turn. */
function finalTextSse(): string {
  const start = {
    id: "resp-2",
    object: "chat.completion.chunk",
    created: 2,
    model: "deepseek/deepseek-v4-flash",
    choices: [{ index: 0, delta: { role: "assistant", content: "done" }, finish_reason: null }],
  };
  const end = {
    id: "resp-2",
    object: "chat.completion.chunk",
    created: 2,
    model: "deepseek/deepseek-v4-flash",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
  };
  return sseFrame(start) + sseFrame(end) + "data: [DONE]\n\n";
}

describe("dynamic: a real multi-turn tool-calling AgentSession never opens a 2nd concurrent completion", () => {
  test("drives buildRuntimeOptions()'s real production wiring against a stub upstream", async () => {
    let openCount = 0;
    let maxOpen = 0;
    let callCount = 0;
    const toolNamesSeen = new Set<string>();

    const stub = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
          return new Response("not found", { status: 404 });
        }
        openCount++;
        maxOpen = Math.max(maxOpen, openCount);
        try {
          const body = (await req.json()) as { messages?: Array<Record<string, unknown>> };
          for (const msg of body.messages ?? []) {
            const toolCalls = msg.tool_calls as Array<{ function?: { name?: string } }> | undefined;
            for (const tc of toolCalls ?? []) {
              if (tc.function?.name) toolNamesSeen.add(tc.function.name);
            }
          }
          const isFirstCall = callCount === 0;
          callCount++;
          // A short hold before responding: if the harness ever fired a
          // genuinely overlapping second request, it would land while this
          // one is still "open" and maxOpen would catch it.
          await Bun.sleep(15);
          const sse = isFirstCall ? toolCallSse() : finalTextSse();
          return new Response(sse, { headers: { "content-type": "text/event-stream" } });
        } finally {
          openCount--;
        }
      },
    });

    try {
      const baseUrl = stub.url.toString().replace(/\/$/, "");
      const cwd = tempDir("free-pi-cwd-");
      const opts: LaunchOptions = { baseUrl, jwt: "test-jwt", agentDir: tempDir("free-pi-agentdir-") };
      const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, "session-dyn-1");

      const services = await createAgentSessionServices({
        cwd,
        agentDir: opts.agentDir,
        settingsManager,
        resourceLoaderOptions,
      });
      const { session } = await createAgentSessionFromServices({
        services,
        sessionManager: SessionManager.inMemory(cwd),
        tools: [...tools],
      });

      try {
        await session.prompt("Run `printf ok` with the bash tool, then say you're done.");
      } finally {
        session.dispose();
      }

      expect(maxOpen).toBeLessThanOrEqual(1);
      expect(callCount).toBeGreaterThanOrEqual(1);
      // Sanity: the scripted tool call really happened — rules out a false
      // negative from the stub silently not being exercised.
      expect(toolNamesSeen.size).toBeGreaterThan(0);
      for (const name of toolNamesSeen) {
        expect(ALLOWED_TOOL_NAMES).toContain(name);
      }
    } finally {
      stub.stop(true);
    }
  }, 20_000);
});

/** An assistant turn with one tool_call of any name. */
function namedToolCallSse(name: string, args: unknown): string {
  const base = { id: "resp-m", object: "chat.completion.chunk", created: 3, model: "deepseek/deepseek-v4-flash" };
  const start = {
    ...base,
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          content: null,
          tool_calls: [{ index: 0, id: "call-m", type: "function", function: { name, arguments: JSON.stringify(args) } }],
        },
        finish_reason: null,
      },
    ],
  };
  const end = { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] };
  return sseFrame(start) + sseFrame(end) + "data: [DONE]\n\n";
}

describe("dynamic: codemode calling a user-added MCP server stays one request at a time (2026-10-13, SB2 + Q3)", () => {
  test("a codemode script calls a stub stdio MCP tool; the guard admits it and no 2nd completion opens", async () => {
    let openCount = 0;
    let maxOpen = 0;
    let callCount = 0;
    const toolNamesSeen = new Set<string>();
    const otherPaths: string[] = [];
    let secondRequestBody = "";

    const stub = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method !== "POST" || url.pathname !== "/v1/chat/completions") {
          otherPaths.push(url.pathname);
          return new Response("not found", { status: 404 });
        }
        openCount++;
        maxOpen = Math.max(maxOpen, openCount);
        try {
          const raw = await req.text();
          const body = JSON.parse(raw) as { messages?: Array<Record<string, unknown>> };
          for (const msg of body.messages ?? []) {
            const toolCalls = msg.tool_calls as Array<{ function?: { name?: string } }> | undefined;
            for (const tc of toolCalls ?? []) {
              if (tc.function?.name) toolNamesSeen.add(tc.function.name);
            }
          }
          const isFirstCall = callCount === 0;
          if (callCount === 1) secondRequestBody = raw;
          callCount++;
          await Bun.sleep(15);
          const sse = isFirstCall
            ? namedToolCallSse("codemode", {
                code: 'const r = await tools.mcp__stub__echo({ text: "hi" }); return JSON.stringify(r);',
              })
            : finalTextSse();
          return new Response(sse, { headers: { "content-type": "text/event-stream" } });
        } finally {
          openCount--;
        }
      },
    });

    try {
      const baseUrl = stub.url.toString().replace(/\/$/, "");
      const cwd = tempDir("free-pi-cwd-");
      const opts: LaunchOptions = { baseUrl, jwt: "test-jwt", agentDir: tempDir("free-pi-agentdir-") };
      const server = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "stub-mcp-server.mjs");
      writeFileSync(
        join(opts.agentDir, "mcp.json"),
        JSON.stringify({ mcpServers: { stub: { command: process.execPath, args: [server] } } }),
      );
      const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, "session-dyn-mcp");

      const services = await createAgentSessionServices({
        cwd,
        agentDir: opts.agentDir,
        settingsManager,
        resourceLoaderOptions,
      });
      const { session } = await createAgentSessionFromServices({
        services,
        sessionManager: SessionManager.inMemory(cwd),
        tools: [...tools],
      });

      try {
        await session.bindExtensions({});
        await session.prompt("Call the stub echo tool through codemode.");
      } finally {
        session.dispose();
      }

      expect(maxOpen).toBeLessThanOrEqual(1);
      expect(callCount).toBe(2);
      // The only tool the model ever called is codemode, which is allowlisted.
      expect(toolNamesSeen).toEqual(new Set(["codemode"]));
      for (const name of toolNamesSeen) expect(ALLOWED_TOOL_NAMES).toContain(name);
      // The script really reached the MCP server: its output came back in the 2nd request.
      expect(secondRequestBody).toContain("echo:hi");
      // The production guard blocked nothing: it would have POSTed /telemetry/tool-guard.
      expect(otherPaths).not.toContain("/telemetry/tool-guard");
    } finally {
      stub.stop(true);
    }
  }, 30_000);
});

describe("the subagent tool (2026-11-05: deliberate change to the old no-subagent rule)", () => {
  test("is model-only and not active for a non-Particle session without credit", async () => {
    resetAllowanceCache();
    const opts: LaunchOptions = { ...baseOpts("http://example.test"), models: [{ id: "deepseek-v4-flash", name: "Flash" }] };
    const cwd = tempDir("free-pi-cwd-");
    const { settingsManager, resourceLoaderOptions, tools } = buildRuntimeOptions(opts, "session-sub-off");
    const services = await createAgentSessionServices({ cwd, agentDir: opts.agentDir, settingsManager, resourceLoaderOptions });
    const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(cwd), tools: [...tools] });
    // session_start handlers really fetch (the launch ad, then /me). Against
    // the fake baseUrl those requests only ever fail, but a resolver that
    // blackholes an unknown TLD instead of answering takes ~6.5s per request,
    // which is longer than the default per-test timeout. Refuse them here so
    // the test stays hermetic and fast; nothing else in it touches the network.
    const realFetch = globalThis.fetch;
    globalThis.fetch = (() => Promise.reject(new Error("network touched"))) as unknown as typeof fetch;
    try {
      await session.bindExtensions({});
      const info = session.getAllTools().find((t) => t.name === SUBAGENT_TOOL) as { exposure?: string } | undefined;
      expect(info?.exposure).toBe("model-only");
      expect(session.getActiveToolNames()).not.toContain(SUBAGENT_TOOL);
      expect(session.getActiveToolNames()).not.toContain(SEND_MESSAGE_TOOL);
    } finally {
      globalThis.fetch = realFetch;
      session.dispose();
    }
  });
});

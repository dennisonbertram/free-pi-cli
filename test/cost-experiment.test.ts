import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { shouldCompact } from "@earendil-works/pi-coding-agent";
import { freePiRequestScope } from "@freepi/pi-ads";
import { AGENT_RULES, agentRulesFor } from "../src/agent-rules";
import { checkClientVersion } from "../src/update-check";
import { buildSettingsManager } from "../src/pi-launch";
import { CONTEXT_WINDOW, contextWindowFor } from "../src/provider";
import {
  createCostExperimentExtension, EFFICIENCY_RULE, REPEAT_NUDGE, RepeatTracker, trimToolOutput, type CostArm,
} from "../src/cost-experiment";

const FREE_CTX = { model: { provider: "free-pi", id: "m" } };
function harness(arm: CostArm | undefined) {
  const handlers: Record<string, (event: any) => any> = {};
  (createCostExperimentExtension(arm) as { factory: (pi: ExtensionAPI) => void }).factory({ on: (n: string, h: (e: unknown) => unknown) => { handlers[n] = h; } } as unknown as ExtensionAPI);
  return handlers;
}

test("the HTTP idle timeout outlasts Savant's longest first-token wait (SUBQ_TTFT_MAX_MS default 840 s)", () => {
  expect(buildSettingsManager({} as never, [{ id: "m" }] as never, false).getHttpIdleTimeoutMs()).toBe(900_000);
});

describe("compact100", () => {
  test("applies to free-pi models only: a model on the user's own key keeps pi's default reserve", () => {
    const sm = buildSettingsManager({ costArm: "compact100" } as never, [{ id: "m" }] as never, false);
    expect(sm.getCompactionSettings({ provider: "free-pi", id: "m" } as never).reserveTokens).toBe(contextWindowFor("m") - 100_000);
    expect(sm.getCompactionSettings({ provider: "openai", id: "gpt-4o" } as never).reserveTokens).toBe(16384);
    expect(sm.getCompactionSettings({ provider: "openai", id: "m" } as never).reserveTokens).toBe(16384);
  });
  test("Savant 1.4 keeps its whole window: compact100 does not apply to it", () => {
    const sm = buildSettingsManager({ costArm: "compact100" } as never, [{ id: "m" }, { id: "savant-1.4" }] as never, false);
    expect(sm.getCompactionSettings({ provider: "free-pi", id: "savant-1.4" } as never).reserveTokens).toBe(16384);
    expect(sm.getCompactionSettings({ provider: "free-pi", id: "m" } as never).reserveTokens).toBe(contextWindowFor("m") - 100_000);
  });
  test("pi compacts above 100k tokens, not at 99.9k, and control keeps pi's default", () => {
    const sm = buildSettingsManager({ costArm: "compact100" } as never, [{ id: "m" }] as never, false);
    const settings = sm.getCompactionSettings({ provider: "free-pi", id: "m" } as never);
    expect(settings.reserveTokens).toBe(contextWindowFor("m") - 100_000);
    expect(shouldCompact(100_001, contextWindowFor("m"), settings)).toBe(true);
    expect(shouldCompact(99_999, contextWindowFor("m"), settings)).toBe(false);
    const control = buildSettingsManager({} as never, [{ id: "m" }] as never, false).getCompactionSettings();
    expect(control).toEqual(buildSettingsManager({ costArm: "control" } as never, [{ id: "m" }] as never, false).getCompactionSettings());
    expect(control.reserveTokens).toBe(16384);
    expect(shouldCompact(CONTEXT_WINDOW - control.reserveTokens + 1, CONTEXT_WINDOW, control)).toBe(true);
    expect(shouldCompact(CONTEXT_WINDOW - control.reserveTokens - 616, CONTEXT_WINDOW, control)).toBe(false);
  });
});

describe("control and flag off are inert", () => {
  test("no arm: the extension registers nothing and the rules are unchanged", () => {
    expect(Object.keys(harness(undefined))).toEqual([]);
    expect(agentRulesFor(undefined)).toBe(AGENT_RULES);
    expect(agentRulesFor("control")).toBe(AGENT_RULES);
  });
  test("control only reports its arm in the header; no context or tool_result hook", () => {
    const h = harness("control");
    expect(Object.keys(h)).toEqual(["before_provider_headers"]);
    const headers: Record<string, string> = {};
    freePiRequestScope.run(true, () => h["before_provider_headers"]!({ headers }));
    expect(headers["x-freepi-cost-exp"]).toBe("control");
    // a request to any other provider (the user's own key) carries nothing of ours, even with an x-client-version header
    const other: Record<string, string> = { "x-client-version": "0" };
    h["before_provider_headers"]!({ headers: other });
    expect(other).toEqual({ "x-client-version": "0" });
  });
});

describe("old CLI / old server fall back to control", () => {
  test("a response without cost_experiment gives no arm; a signed-in check sends the capability header, a signed-out one does not", async () => {
    const seen: Array<string | null> = [];
    const fetchImpl = (async (_u: unknown, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("x-freepi-cost-exp"));
      return new Response(JSON.stringify({ min: "0.1.0", latest: "0.1.0" }));
    }) as unknown as typeof fetch;
    expect((await checkClientVersion("http://x", "0.1.0", fetchImpl, "jwt")).costArm).toBeUndefined();
    await checkClientVersion("http://x", "0.1.0", fetchImpl, null);
    expect(seen).toEqual(["1", null]);
  });
  test("a response with cost_experiment surfaces the arm", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ min: "0.1.0", latest: "0.1.0", cost_experiment: { arm: "efficiency" } }))) as unknown as typeof fetch;
    expect((await checkClientVersion("http://x", "0.1.0", fetchImpl, "jwt")).costArm).toBe("efficiency");
  });
});

// ---- efficiency ----
describe("efficiency", () => {
  test("rules: exactly one line is added, per run and only on a free-pi model; the session-wide prompt never has it", () => {
    expect(agentRulesFor("efficiency")).toBe(AGENT_RULES);
    expect(EFFICIENCY_RULE).toBe("- When several independent reads or searches are needed, issue them in the same turn.");
    const h = harness("efficiency");
    // The rule is appended to pi's live prompt sections; no full systemPrompt is returned (that would freeze a prompt that still lists
    // tools another extension turns off later, such as subagent/send_message).
    const start = (provider: string) => {
      const event = { systemPrompt: "BASE", systemPromptOptions: { appendSystemPrompt: "USER" } };
      const result = (h["before_agent_start"] as unknown as (e: unknown, c: unknown) => unknown)(event, { model: { provider, id: "m" } });
      return { result, appended: event.systemPromptOptions.appendSystemPrompt };
    };
    expect(start("free-pi")).toEqual({ result: undefined, appended: `USER\n${EFFICIENCY_RULE}` });
    expect(start("free-pi-defense")).toEqual({ result: undefined, appended: `USER\n${EFFICIENCY_RULE}` });
    expect(start("openai")).toEqual({ result: undefined, appended: "USER" });
    // any other provider (an env-configured one, a future BYO id), not only the five BYO ids
    expect(start("google")).toEqual({ result: undefined, appended: "USER" });
    expect(harness("control")["before_agent_start"]).toBeUndefined();
  });

  test("bash: trims to the last 500 lines and points at the temp file", () => {
    const seq = Array.from({ length: 2000 }, (_, i) => String(i + 3001)).join("\n") + "\n\n[Showing lines 3001-5000 of 5000. Full output: /tmp/pi-bash-1.log]";
    const out = trimToolOutput("bash", seq, {}, "/tmp/pi-bash-1.log")!;
    const lines = out.split("\n");
    expect(lines[0]).toBe("4501");
    expect(out).toContain("[Freepi trimmed this output to its last 500 of 5000 lines. The full output is saved in /tmp/pi-bash-1.log; read it with offset/limit or search it with grep.]");
    expect(out).not.toContain("Showing lines");
  });

  test("bash without a temp file says to rerun narrowed; small output is untouched", () => {
    const text = Array.from({ length: 900 }, (_, i) => `l${i}`).join("\n");
    expect(trimToolOutput("bash", text, {})).toContain("Rerun the command with head, tail, sed -n or grep");
    expect(trimToolOutput("bash", "a\nb\nc", {})).toBeUndefined();
  });

  test("read: keeps the first 500 lines and tells the model the next offset", () => {
    const text = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`).join("\n") + "\n\n[Showing lines 1-2000 of 4000. Use offset=2001 to continue.]";
    const out = trimToolOutput("read", text, {})!;
    expect(out.startsWith("line 1\n")).toBe(true);
    expect(out).toContain("line 500\n");
    expect(out).not.toContain("line 501");
    expect(out).toContain("[Freepi trimmed this output to lines 1-500. Use read with offset=501 and a limit, or grep, to see more.]");
    expect(trimToolOutput("read", text, { offset: 1001 })).toContain("lines 1001-1500. Use read with offset=1501");
  });

  test("the 16KB cap applies when lines are long", () => {
    const text = Array.from({ length: 100 }, () => "y".repeat(300)).join("\n"); // 30KB, 100 lines
    const out = trimToolOutput("read", text, {})!;
    expect(Buffer.byteLength(out.split("\n\n[Freepi")[0]!)).toBeLessThanOrEqual(16 * 1024);
  });

  test("a single very long line cannot bypass the 16KB cap (bash keeps its end, read its start) and says so", () => {
    const line = "z".repeat(200_000);
    const b = trimToolOutput("bash", `${line}\n\n[Showing last 50KB of line 1 (line is 195.3KB). Full output: /tmp/f.log]`, {}, "/tmp/f.log")!;
    expect(Buffer.byteLength(b.split("\n\n[Freepi")[0]!)).toBeLessThanOrEqual(16 * 1024);
    expect(b).toContain("The first line shown is cut partway");
    expect(b).not.toContain("Showing last");
    const r = trimToolOutput("read", `short\n${line}`, {})!;
    expect(Buffer.byteLength(r.split("\n\n[Freepi")[0]!)).toBeLessThanOrEqual(16 * 1024);
    expect(r).toContain("lines 1-1. Use read with offset=2");
    const r2 = trimToolOutput("read", line, { offset: 2 })!; // continuing from offset=2 reaches the long line itself
    expect(Buffer.byteLength(r2.split("\n\n[Freepi")[0]!)).toBeLessThanOrEqual(16 * 1024);
    expect(r2).toContain("Line 2 is cut partway");
  });

  test("bash exit status after pi's footer is kept, and the old footer is dropped", () => {
    const body = Array.from({ length: 2000 }, (_, i) => `l${i}`).join("\n");
    const out = trimToolOutput("bash", `${body}\n\n[Showing lines 1-2000 of 9000. Full output: /tmp/f.log]\n\nCommand exited with code 2`, {}, "/tmp/f.log")!;
    expect(out.endsWith("]\n\nCommand exited with code 2")).toBe(true);
    expect(out).toContain("last 500 of 9000 lines");
    expect(out).not.toContain("Showing lines");
  });

  test("nudge fires on the 3rd identical failure in a row, not before, and resets on success or change", () => {
    const t = new RepeatTracker();
    const fail = (cmd = "make", err = "boom") => t.note("bash", { command: cmd }, err, true);
    expect([fail(), fail(), fail()]).toEqual([false, false, true]);
    expect(fail()).toBe(false);
    t.note("bash", { command: "ls" }, "ok", false);
    expect([fail(), fail()]).toEqual([false, false]);
    expect(fail("other")).toBe(false); // different command resets
    expect([fail("make", "different error"), fail("make", "different error"), fail("make", "different error")]).toEqual([false, false, true]);
  });

  test("tool_result handler appends the nudge text on the 3rd failure and leaves other tools alone", () => {
    const h = harness("efficiency");
    const ev = (isError: boolean, tool = "bash") => ({ toolName: tool, input: { command: "false" }, content: [{ type: "text", text: "exit 1" }], isError });
    expect((h["tool_result"] as unknown as (e: unknown, c: unknown) => any)(ev(true), FREE_CTX)).toBeUndefined();
    expect((h["tool_result"] as unknown as (e: unknown, c: unknown) => any)(ev(true), FREE_CTX)).toBeUndefined();
    expect((h["tool_result"] as unknown as (e: unknown, c: unknown) => any)(ev(true), FREE_CTX).content[0].text).toBe(`exit 1\n\n${REPEAT_NUDGE}`);
    expect(REPEAT_NUDGE).toBe("Stop retrying this; change approach.");
    expect(h["tool_result"]!({ toolName: "edit", input: {}, content: [{ type: "text", text: "x\n".repeat(900) }], isError: false })).toBeUndefined();
  });
});

describe("compact100 reserve follows each model's window", () => {
  test("every model, including Fusion (planner DeepSeek Pro, executor Flash), compacts at 100k", () => {
    const sm = buildSettingsManager({ costArm: "compact100" } as never, [{ id: "deepseek-v4-pro" }, { id: "ling-3.0-flash" }, { id: "union-alpha" }, { id: "deepseek-v4-flash" }] as never, false);
    for (const id of ["deepseek-v4-pro", "ling-3.0-flash", "union-alpha", "🧨 fusion", "deepseek-v4-flash"]) {
      const settings = sm.getCompactionSettings({ provider: "free-pi", id } as never);
      expect(shouldCompact(100_001, contextWindowFor(id), settings)).toBe(true);
      expect(shouldCompact(99_999, contextWindowFor(id), settings)).toBe(false);
    }
    // Fusion's routed models share one window, so the single Fusion reserve is right on both.
    expect(contextWindowFor("deepseek-v4-pro")).toBe(contextWindowFor("deepseek-v4-flash"));
  });
});

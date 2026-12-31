import { describe, expect, test } from "bun:test";
import { FUSION_ID, FUSION_PICKER_ID } from "../src/fusion";
import { ULTRAFAST_CATALOG_ID, ULTRAFAST_PICKER_ID } from "../src/ultrafast";
import {
  capSubagentResult,
  MAX_PARALLEL,
  parsePlan,
  SUBAGENT_RESULT_MAX_BYTES,
  subagentConcurrency,
  subagentModelId,
  subagentsAvailable,
  substitutePrevious,
} from "../src/subagents";

const IDS = { planner: "deepseek-v4-pro", executor: "deepseek-v4-flash" };

describe("subagentModelId: planning model selection", () => {
  test("a paying user's planner runs on the planning model", () => {
    expect(subagentModelId("planner", "deepseek-v4-flash", IDS)).toBe("deepseek-v4-pro");
  });
  test("a free Particle user's planner stays on Particle (never silently moved to a paid model)", () => {
    expect(subagentModelId("planner", "particle", IDS)).toBe("particle");
  });
  test("other agents use the parent's current model", () => {
    for (const agent of ["scout", "worker", "reviewer"]) {
      expect(subagentModelId(agent, "claude-haiku-5", IDS)).toBe("claude-haiku-5");
      expect(subagentModelId(agent, "particle", IDS)).toBe("particle");
    }
  });
  test("when the parent is on Fusion (a virtual model), non-planner agents use the Fusion executor", () => {
    expect(subagentModelId("worker", FUSION_PICKER_ID, IDS)).toBe("deepseek-v4-flash");
    expect(subagentModelId("scout", FUSION_ID, IDS)).toBe("deepseek-v4-flash");
  });
  test("when the parent is on Ultrafast, non-planner agents use its physical catalog id", () => {
    expect(subagentModelId("worker", ULTRAFAST_PICKER_ID, IDS)).toBe(ULTRAFAST_CATALOG_ID);
    expect(subagentModelId("planner", ULTRAFAST_PICKER_ID, IDS)).toBe(IDS.planner);
  });
});

describe("subagentModelId: a private parent", () => {
  test.each(["free-pi-private", "timp"])("%s: every agent, the planner too, stays on the private model", (provider) => {
    for (const agent of ["planner", "scout", "worker", "reviewer"]) {
      expect(subagentModelId(agent, "private-model", IDS, provider)).toBe("private-model");
    }
  });
});

describe("subagentsAvailable: gating (premium credit or free_unlimited model)", () => {
  test("off for Particle without credit when not free_unlimited, on when free_unlimited", () => {
    expect(subagentsAvailable("particle", false)).toBe(false);
    expect(subagentsAvailable("particle", false, true)).toBe(true);
    expect(subagentsAvailable("deepseek-v4.1-flash", false, true)).toBe(true);
  });
  test("on for any model, Particle included, when the user has premium credit", () => {
    expect(subagentsAvailable("particle", true)).toBe(true);
    expect(subagentsAvailable("deepseek-v4-flash", true)).toBe(true);
  });
  test("off for a non-Particle model without credit, and when no model is selected", () => {
    expect(subagentsAvailable("deepseek-v4-flash", false)).toBe(false);
    expect(subagentsAvailable(undefined, false)).toBe(false);
  });
});

describe("subagentConcurrency", () => {
  test("4 at a time on every model (the server admits up to 4 parallel subagents of one parent on credit)", () => {
    expect(subagentConcurrency("particle")).toBe(4);
    expect(subagentConcurrency("deepseek-v4-flash")).toBe(4);
    expect(subagentConcurrency(undefined)).toBe(4);
  });
});

describe("substitutePrevious: chain mode", () => {
  test("replaces every {previous} with the prior step's text, verbatim", () => {
    expect(substitutePrevious("Plan from: {previous}. Again: {previous}", "A")).toBe("Plan from: A. Again: A");
  });
  test("does not interpret $ patterns in the previous text", () => {
    expect(substitutePrevious("use {previous}", "cost $& and $1")).toBe("use cost $& and $1");
  });
  test("leaves a task without the placeholder unchanged", () => {
    expect(substitutePrevious("no placeholder", "A")).toBe("no placeholder");
  });
});

describe("parsePlan: submit_plan validation", () => {
  test("accepts 1 to 8 tasks with a title and a task", () => {
    const r = parsePlan({ tasks: [{ title: "A", task: "do a" }, { title: "B", task: "do b" }] });
    expect(r).toEqual({ ok: true, tasks: [{ title: "A", task: "do a" }, { title: "B", task: "do b" }] });
  });
  test("rejects more than the maximum number of tasks", () => {
    const tasks = Array.from({ length: MAX_PARALLEL + 1 }, (_, i) => ({ title: `t${i}`, task: `x${i}` }));
    const r = parsePlan({ tasks });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(String(MAX_PARALLEL));
  });
  test("accepts exactly the maximum", () => {
    const tasks = Array.from({ length: MAX_PARALLEL }, (_, i) => ({ title: `t${i}`, task: `x${i}` }));
    expect(parsePlan({ tasks }).ok).toBe(true);
  });
  test("rejects an empty plan, a missing task text, and non-object input", () => {
    expect(parsePlan({ tasks: [] }).ok).toBe(false);
    expect(parsePlan({ tasks: [{ title: "A", task: "  " }] }).ok).toBe(false);
    expect(parsePlan({ tasks: [{ title: "A" }] }).ok).toBe(false);
    expect(parsePlan(null).ok).toBe(false);
    expect(parsePlan({}).ok).toBe(false);
  });
});

describe("provider headers and credit cache", () => {
  test("the subagent header rides along with the session id; the parent's provider has no such header", async () => {
    const { buildProviderConfig } = await import("../src/provider");
    const models = [{ id: "particle", name: "Particle" }];
    const sub = buildProviderConfig("http://x", "jwt", "s~sub-2", models, "free-pi", { "x-freepi-subagent": "1" });
    expect(sub.headers).toMatchObject({ "x-session-id": "s~sub-2", "x-freepi-subagent": "1" });
    const parent = buildProviderConfig("http://x", "jwt", "s", models);
    expect(parent.headers?.["x-freepi-subagent"]).toBeUndefined();
    expect(parent.headers?.["x-session-id"]).toBe("s");
  });

  test("the allowance cache keeps purchased credit separate from the daily allowance", async () => {
    const { getAllowanceCache, resetAllowanceCache, updateAllowanceCache } = await import("../src/allowance-counter");
    resetAllowanceCache();
    updateAllowanceCache({ remaining_credits_today: 10, allowance_credits: 10, premium_bought_credits: 0 });
    expect(getAllowanceCache()?.boughtCredits).toBe(0);
    updateAllowanceCache({ remaining_credits_today: 10, allowance_credits: 10, premium_bought_credits: 5000 });
    expect(getAllowanceCache()?.boughtCredits).toBe(5000);
    updateAllowanceCache({ remaining_credits_today: 10, allowance_credits: 10 });
    expect(getAllowanceCache()?.boughtCredits).toBeUndefined();
    resetAllowanceCache();
  });
});

describe("capSubagentResult: a subagent's reply into the lead is byte-capped (issue #1211)", () => {
  test("a reply at or under 16 KB passes through unchanged", () => {
    expect(capSubagentResult("done")).toBe("done");
    const at = "x".repeat(SUBAGENT_RESULT_MAX_BYTES);
    expect(capSubagentResult(at)).toBe(at);
  });

  test("a longer reply is cut to the cap plus a clear [truncated] marker", () => {
    const capped = capSubagentResult(`HEAD ${"z".repeat(SUBAGENT_RESULT_MAX_BYTES + 4_000)} TAIL`);
    expect(capped).toContain("HEAD");
    expect(capped).toContain("[truncated");
    expect(capped).not.toContain("TAIL");
    expect(Buffer.byteLength(capped, "utf8")).toBeLessThanOrEqual(SUBAGENT_RESULT_MAX_BYTES + 100);
  });

  test("even a single line longer than the cap is truncated, never emptied", () => {
    const capped = capSubagentResult("y".repeat(SUBAGENT_RESULT_MAX_BYTES * 3));
    expect(capped.length).toBeGreaterThan(SUBAGENT_RESULT_MAX_BYTES);
    expect(capped).toContain("[truncated");
  });
});

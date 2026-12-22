import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  createSubagentCardComponent,
  createSubagentLaunchComponent,
  headline,
  setSubagentCardsHidden,
  subagentsLine,
  isSubagentToolDetails,
  renderSubagentCardLines,
  renderSubagentLaunch,
  type SubagentCardTheme,
  type SubagentToolDetails,
} from "../src/subagent-card";
import { createExternalAgentsExtension, DELEGATE_EXTERNAL_AGENT_TOOL } from "../src/external-agents";

const plainTheme: SubagentCardTheme = {
  fg: (_c, t) => t,
};

describe("subagent-card (Typo-style launch header + rounded card)", () => {
  test("renderSubagentLaunch formats single, parallel, chain, and workflow modes cleanly", () => {
    expect(renderSubagentLaunch({ agent: "worker", task: "Build pong.html" }, plainTheme, 90)).toBe(
      "● Subagent · worker  Build pong.html",
    );
    expect(
      renderSubagentLaunch({ tasks: [{ agent: "scout", task: "a" }, { agent: "worker", task: "b" }] }, plainTheme, 90),
    ).toBe("● Subagents · 2 parallel [scout, worker]");
    expect(renderSubagentLaunch({ tasks: Array(6).fill({ agent: "scout", task: "a" }) }, plainTheme, 90)).toBe("● Subagents · 6 parallel [6 scouts]");
    expect(
      renderSubagentLaunch({ chain: [{ agent: "planner", task: "a" }, { agent: "worker", task: "b" }] }, plainTheme, 90),
    ).toBe("● Subagent chain · 2 steps [planner → worker]");
    expect(renderSubagentLaunch({ workflow: { goal: "Refactor auth" } }, plainTheme, 90)).toBe(
      "● Subagent workflow  Refactor auth",
    );
  });

  test("renderSubagentCardLines renders bounded 4-sided rounded box for running and completed states", () => {
    const running: SubagentToolDetails = {
      kind: "freepi_subagent",
      mode: "parallel",
      elapsedMs: 1400,
      runs: [
        { name: "scout-1", agent: "scout", modelId: "deepseek-v4.1-flash", status: "running", lastActivity: "reading src/main.ts" },
        { name: "worker-2", agent: "worker", modelId: "deepseek-v4.1-flash", status: "running", lastActivity: "running bash" },
      ],
    };
    const runningLines = renderSubagentCardLines(running, { isPartial: true }, plainTheme, 80);
    expect(runningLines[0]).toStartWith("╭─");
    expect(runningLines[0]).toEndWith("╮");
    expect(runningLines.at(-1)).toStartWith("╰");
    expect(runningLines.at(-1)).toEndWith("╯");
    expect(runningLines.join("\n")).toContain("2 running");
    expect(runningLines.join("\n")).toContain("scout-1");
    expect(runningLines.join("\n")).toContain("worker-2");
    for (const line of runningLines) expect(visibleWidth(line)).toBeLessThanOrEqual(78);

    const done: SubagentToolDetails = {
      kind: "freepi_subagent",
      mode: "single",
      elapsedMs: 4200,
      runs: [
        { name: "worker-1", agent: "worker", modelId: "deepseek-v4.1-flash", status: "completed", elapsedMs: 4200, preview: "Created pong.html\nSecond line" },
      ],
    };
    const collapsed = renderSubagentCardLines(done, { expanded: false }, plainTheme, 80);
    expect(collapsed.join("\n")).toContain("╭─ Freepi Subagent · 4.2s · deepseek-v4.1-flash");
    expect(collapsed.join("\n").match(/✓/g)).toHaveLength(1); // the row's, not a second one in the title
    expect(collapsed.join("\n")).toContain("ctrl+o expand");
    expect(collapsed.join("\n")).not.toContain("Second line");

    const expanded = renderSubagentCardLines(done, { expanded: true }, plainTheme, 80);
    expect(expanded.join("\n")).toContain("Second line");

    expect(isSubagentToolDetails(done)).toBe(true);
    expect(isSubagentToolDetails({})).toBe(false);
    expect(createSubagentLaunchComponent({ agent: "scout", task: "inspect" }, plainTheme).render(80)).toHaveLength(1);
    expect(createSubagentCardComponent(done, {}, plainTheme).card.render(80).length).toBeGreaterThanOrEqual(3);
  });
});

describe("subagent card at any size", () => {
  const runs: SubagentToolDetails["runs"] = [
    { name: "scout-1", agent: "scout", modelId: "m", status: "completed", elapsedMs: 900, task: "Find bugs", preview: "## Files Retrieved\n- **Cart** total has no `rounding`" },
    { name: "worker-2", agent: "worker", modelId: "m", status: "running", elapsedMs: 61_000, tokens: 12_300, task: "Write 日本語 tests for the cart module", lastActivity: "bash node --test\x1b]0;evil\x07\x1b[31m", tools: [{ name: "read", summary: "src/cart.js", status: "ok" }] },
    { name: "worker-3", agent: "worker", modelId: "m", status: "failed", elapsedMs: 10, error: "sign in again" },
    ...Array.from({ length: 13 }, (_, i) => ({ name: `scout-${i + 4}`, agent: "scout", status: "queued" as const, task: "Later" })),
  ];
  const details: SubagentToolDetails = { kind: "freepi_subagent", mode: "parallel", goal: "Ship it", elapsedMs: 61_000, runs };

  test("no line is ever wider than the terminal (pi crashes on one)", () => {
    for (let w = 1; w <= 140; w++) {
      for (const o of [{ isPartial: true }, { expanded: true }, { isPartial: true, maxRows: 5 }]) {
        for (const l of renderSubagentCardLines(details, o, plainTheme, w)) expect(visibleWidth(l)).toBeLessThanOrEqual(w);
      }
      expect(visibleWidth(renderSubagentLaunch({ agent: "worker", task: "Build" }, plainTheme, w))).toBeLessThanOrEqual(w);
    }
  });

  test("hidden: no rows while live, one line when finished, and the full card when expanded", () => {
    const finished = { ...details, runs: details.runs.slice(0, 1) };
    setSubagentCardsHidden(true);
    try {
      expect(createSubagentCardComponent(details, { isPartial: true }, plainTheme).render(100)).toEqual([]);
      expect(createSubagentCardComponent(finished, {}, plainTheme).render(100)).toEqual([" ✓ 1 subagent · 1 done · 1m 1s · ctrl+o expand"]);
      expect(createSubagentCardComponent(finished, { expanded: true }, plainTheme).render(100).length).toBeGreaterThan(3);
      for (let w = 1; w < 100; w++) expect(visibleWidth(subagentsLine(runs, plainTheme, w))).toBeLessThanOrEqual(w);
    } finally {
      setSubagentCardsHidden(false);
    }
  });

  test("a running agent's row shows its checklist progress", () => {
    const live = { ...details, runs: [{ name: "worker-1", agent: "worker", status: "running" as const, task: "Build", steps: ["a", "b", "c"], stepsDone: 1 }] };
    expect(renderSubagentCardLines(live, { isPartial: true }, plainTheme, 100).join("\n")).toContain("⣿⣤⣀ 1/3");
    expect(renderSubagentCardLines(live, { isPartial: true }, plainTheme, 100)[0]).not.toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/); // only rows spin
  });

  test("the title counts every agent, and a short screen hides queued rows first and says how many", () => {
    const text = renderSubagentCardLines(details, { isPartial: true, maxRows: 4 }, plainTheme, 110).join("\n");
    expect(text).toContain("1 running · 1 done · 1 failed · 13 queued");
    expect(text).toContain(`⣿⣿⣤${"⣀".repeat(13)} 2/16`);
    expect(text).toContain("worker-2");
    expect(text).toContain("sign in again");
    expect(text).toContain("12 more (12 queued)");
    expect(text).toContain("bash node --test");
    expect(text).not.toContain("evil"); // tool text cannot reach the terminal as an escape sequence
    expect(text).not.toContain("\x1b[31m");
  });

  test("a finished row shows the outcome, not the reply's heading", () => {
    expect(headline("## Files Retrieved\n- **Cart** total has no `rounding`")).toBe("Cart total has no rounding");
    expect(headline("## Only a heading")).toBe("");
    expect(headline("## Files Reviewed\n- a.ts\n## Summary\nNo bugs found.")).toBe("No bugs found.");
  });
});

describe("external-agents prompt guardrails", () => {
  test("delegate_external_agent explicitly forbids using it for general subagents", () => {
    let registered: { name: string; description: string; promptSnippet?: string; promptGuidelines?: string[] } | undefined;
    const ext = createExternalAgentsExtension({
      discover: () => ({ agents: [], configPath: "/tmp/none.json", configErrors: [] }),
    });
    ext.factory({
      on: () => {},
      registerCommand: () => {},
      registerTool: (t: { name: string; description: string; promptSnippet?: string; promptGuidelines?: string[] }) => {
        if (t.name === DELEGATE_EXTERNAL_AGENT_TOOL) registered = t;
      },
      getActiveTools: () => [],
      setActiveTools: () => {},
    } as never);
    expect(registered).toBeDefined();
    expect(registered!.description).toContain("ONLY use this tool when the user explicitly names");
    expect(registered!.description).toContain("built-in `subagent` tool");
    expect(registered!.promptGuidelines?.join(" ")).toContain("NEVER call delegate_external_agent for subagents");
  });
});

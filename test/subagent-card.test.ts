import { describe, expect, test } from "bun:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
  createSubagentCardComponent,
  createSubagentLaunchComponent,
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
    expect(runningLines.join("\n")).toContain("2/2 running");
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
    expect(collapsed.join("\n")).toContain("✓ Freepi Subagent · worker-1 · 4.2s");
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

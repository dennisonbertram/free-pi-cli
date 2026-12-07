import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOCS_TOOL_NAME } from "../src/docs-tool";
import { AGENT_RULES } from "../src/agent-rules";
import { buildRuntimeOptions } from "../src/pi-launch";
import { shellPromptLine } from "../src/windows-shell";

describe("always-on agent rules", () => {
  test("the append override keeps base entries and adds AGENT_RULES last", () => {
    const opts = buildRuntimeOptions(
      { baseUrl: "http://example.test", jwt: "t", agentDir: mkdtempSync(join(tmpdir(), "free-pi-rules-")), shell: "posix" },
      "s",
    );
    const override = opts.resourceLoaderOptions.appendSystemPromptOverride;
    expect(override).toBeDefined();
    expect(override!(["a", "b"])).toEqual(["a", "b", AGENT_RULES]);
    // appendSystemPrompt would disable user APPEND_SYSTEM.md discovery.
    expect("appendSystemPrompt" in opts.resourceLoaderOptions).toBe(false);
  });

  test("each rule is present", () => {
    for (const needle of [
      "Never an empty reply", // 1 visible status
      "free_pi_docs", // 2 docs tool
      "not model tokens",
      "npx free-pi-cli@latest",
      "300 lines", // 3 write in parts
      "Never print whole", // 4 secrets
      "Ask before", // 5 irreversible
      "cold starts", // 6 cloud GPU tools
      "next step", // 7 suggestion
    ]) {
      expect(AGENT_RULES).toContain(needle);
    }
    expect(AGENT_RULES).toContain(DOCS_TOOL_NAME);
    expect(AGENT_RULES).toContain("npx free-pi-cli mcp login");
  });

  test("stays short: it is paid for as tokens on every request", () => {
    expect(AGENT_RULES.length).toBeLessThan(1800);
    expect(AGENT_RULES.split(/\s+/).length).toBeLessThan(300);
  });

  test("does not hardcode a model name", () => {
    expect(AGENT_RULES).not.toMatch(/deepseek|qwen|gpt|claude|sonnet|llama/i);
  });

  test("on Windows the shell line follows AGENT_RULES", () => {
    const opts = buildRuntimeOptions(
      { baseUrl: "http://example.test", jwt: "t", agentDir: mkdtempSync(join(tmpdir(), "free-pi-rules-")), shell: "powershell" },
      "s",
    );
    expect(opts.resourceLoaderOptions.appendSystemPromptOverride(["a"])).toEqual(["a", AGENT_RULES, shellPromptLine("powershell")!]);
  });
});

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../package.json";
import { CHANGELOG_HIGHLIGHTS, highlightsFor } from "../src/changelog";

describe("changelog", () => {
  test("highlightsFor returns entries for a known version, undefined for an unknown one", () => {
    expect((highlightsFor("0.2.6") ?? []).length).toBeGreaterThan(0);
    expect(highlightsFor("9.9.9")).toBeUndefined();
  });

  test("the changelog has an entry matching package.json version (bump + changelog stay in sync)", () => {
    const version = (pkg as { version: string }).version;
    expect((highlightsFor(version) ?? []).length).toBeGreaterThan(0);
    expect(CHANGELOG_HIGHLIGHTS[0]?.version).toBe(version);
  });

  test("CHANGELOG.md has a top entry matching package.json version with at least one bullet", () => {
    const version = (pkg as { version: string }).version;
    const md = readFileSync(join(import.meta.dir, "..", "CHANGELOG.md"), "utf8");
    const sections = md.split(/^## \[/m).slice(1);
    const top = sections[0] ?? "";
    expect(top).toMatch(new RegExp(`^${version.replace(/\./g, "\\.")}\\] - \\d{4}-\\d{2}-\\d{2}\\b`));
    expect(top).toMatch(/^- \S/m);
  });

  test("0.6.19 announces ads changing per message", () => {
    expect(highlightsFor("0.6.19")).toEqual(["The ad banner now refreshes when you send a message, not on a timer."]);
  });

  test("0.6.18 announces the ad loading fix", () => {
    expect(highlightsFor("0.6.18")?.length).toBe(1);
  });

  test("0.6.17 announces fullscreen ad clicks and colored prompts", () => {
    expect(highlightsFor("0.6.17")?.length).toBe(2);
  });

  test("0.6.16 announces Ultrafast as a premium-credit model", () => {
    expect(highlightsFor("0.6.16")).toEqual([
      "New premium model: DeepSeek V4.1 Flash Ultrafast. Find it in /model as 🔥🔥🔥 ultrafast. It uses premium credits only.",
      "Subagents now need credits: they use premium credit, and up to 4 run at once.",
      "Fusion plans with DeepSeek Flash, since the Claude models are retired.",
    ]);
  });
});

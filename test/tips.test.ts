import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatTip, maybeTip, TIPS } from "../src/tips";

const dirs: string[] = [];
function agentDir(): string {
  const d = mkdtempSync(join(tmpdir(), "fp-tips-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A random source that returns the given values in order, then repeats the last. */
const seq = (...xs: number[]) => {
  let i = 0;
  return () => xs[Math.min(i++, xs.length - 1)]!;
};
const textOf = (line: string | undefined) => line?.replace(/^Tip: /, "");

describe("the tip list", () => {
  test("has about a dozen one-line tips, exactly one of them about /import", () => {
    expect(TIPS.length).toBeGreaterThanOrEqual(10);
    expect(TIPS.length).toBeLessThanOrEqual(16);
    expect(TIPS.filter((t) => t.needsImportSession)).toHaveLength(1);
    expect(TIPS.find((t) => t.needsImportSession)!.text).toContain("/import");
  });

  test("every tip is a single line, and none names a supplier or makes an ad/model-context promise", () => {
    for (const t of TIPS) {
      expect(t.text).not.toContain("\n");
      expect(t.text.length).toBeLessThanOrEqual(110);
      expect(t.text).not.toMatch(/openrouter|deepseek|anthropic|openai|surplus|\bads?\b|context window/i);
    }
  });

  test("every slash command a tip names is one free-pi really has", () => {
    const real = new Set([
      "import", "model", "usage", "invite", "todos", "close-other-session", "compact", "resume", "buy-credits", "feedback", "dream", "tasks",
    ]);
    // A tip for a hidden feature (needsByo) names a command that exists only while that feature is on: checked below.
    for (const t of TIPS.filter((x) => !x.needsByo)) for (const m of t.text.matchAll(/(?:^|\s)\/([a-z-]+)/g)) expect(real.has(m[1]!)).toBe(true);
  });
});

describe("maybeTip", () => {
  test("shows a tip on about 1 launch in 3: the first random draw decides", () => {
    const dir = agentDir();
    expect(maybeTip({ agentDir: dir, importAvailable: false, random: seq(0.2, 0) })).toMatch(/^Tip: /);
    expect(maybeTip({ agentDir: dir, importAvailable: false, random: seq(0.34, 0) })).toBeUndefined();
    expect(maybeTip({ agentDir: dir, importAvailable: false, random: seq(0.99, 0) })).toBeUndefined();
    let shown = 0;
    for (let i = 0; i < 3000; i++) if (maybeTip({ agentDir: dir, importAvailable: false })) shown++;
    expect(shown).toBeGreaterThan(800);
    expect(shown).toBeLessThan(1200);
  });

  test("never the same tip twice in a row, even if the random source asks for it", () => {
    const dir = agentDir();
    const first = maybeTip({ agentDir: dir, importAvailable: false, random: seq(0, 0) });
    const second = maybeTip({ agentDir: dir, importAvailable: false, random: seq(0, 0) });
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(textOf(second)).not.toBe(textOf(first));
    // and a long run never repeats back to back
    let prev = textOf(second);
    for (let i = 0; i < 200; i++) {
      const t = textOf(maybeTip({ agentDir: dir, importAvailable: false, random: seq(0, Math.random()) }));
      expect(t).not.toBe(prev);
      prev = t;
    }
  });

  test("a launch with no tip leaves the remembered tip alone", () => {
    const dir = agentDir();
    maybeTip({ agentDir: dir, importAvailable: false, random: seq(0, 0) });
    const before = readFileSync(join(dir, "last-tip"), "utf8");
    maybeTip({ agentDir: dir, importAvailable: false, random: seq(0.9) });
    expect(readFileSync(join(dir, "last-tip"), "utf8")).toBe(before);
  });

  test("the /import tip is never chosen when no session exists for this folder", () => {
    for (let i = 0; i < 300; i++) {
      const t = maybeTip({ agentDir: agentDir(), importAvailable: false, random: seq(0, i / 300) });
      expect(t).not.toContain("/import");
    }
  });

  test("the /import tip is preferred when a session exists, then alternates (no repeat)", () => {
    const dir = agentDir();
    const a = maybeTip({ agentDir: dir, importAvailable: true, random: seq(0, 0, 0.99) });
    expect(a).toContain("/import");
    const b = maybeTip({ agentDir: dir, importAvailable: true, random: seq(0, 0, 0.5) });
    expect(b).not.toContain("/import");
  });

  test("FREEPI_NO_TIPS=1 turns tips off; 0 and empty do not", () => {
    expect(maybeTip({ agentDir: agentDir(), importAvailable: false, random: seq(0, 0), env: { FREEPI_NO_TIPS: "1" } })).toBeUndefined();
    expect(maybeTip({ agentDir: agentDir(), importAvailable: false, random: seq(0, 0), env: { FREEPI_NO_TIPS: "0" } })).toBeDefined();
    expect(maybeTip({ agentDir: agentDir(), importAvailable: false, random: seq(0, 0), env: { FREEPI_NO_TIPS: "" } })).toBeDefined();
  });

  test.each([["garbage"], [""], ["-4"], ["9999"], ["1.5"], ["{\"a\":1}"]])("a corrupt state file (%j) is tolerated and repaired", (content) => {
    const dir = agentDir();
    writeFileSync(join(dir, "last-tip"), content);
    const t = maybeTip({ agentDir: dir, importAvailable: false, random: seq(0, 0) });
    expect(t).toMatch(/^Tip: /);
    expect(readFileSync(join(dir, "last-tip"), "utf8").trim()).toMatch(/^\d+$/);
  });

  test("an unwritable agent dir never throws", () => {
    expect(() => maybeTip({ agentDir: "/dev/null/nope", importAvailable: false, random: seq(0, 0) })).not.toThrow();
  });
});

describe("formatTip", () => {
  test("dim only when color is on", () => {
    expect(formatTip("Use /usage.", false)).toBe("Tip: Use /usage.");
    expect(formatTip("Use /usage.", true)).toBe("\x1b[2mTip: Use /usage.\x1b[0m");
  });

  test("maybeTip honours NO_COLOR over a TTY", () => {
    const line = maybeTip({ agentDir: agentDir(), importAvailable: false, random: seq(0, 0), env: { NO_COLOR: "1" }, color: true });
    expect(line).not.toContain("\x1b[");
  });
});

describe("tips stay truthful (regression)", () => {
  test("every slash command a tip names is registered by free-pi or is a pi built-in; /import is handled by the installed handler", async () => {
    const { BUILTIN_SLASH_COMMANDS } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/core/slash-commands.js");
    const known = new Set((BUILTIN_SLASH_COMMANDS as readonly { name: string }[]).map((c) => c.name));
    const { createFreePiCommandsExtension } = await import("../src/commands");
    const { createTodoToolExtension } = await import("../src/todo-tool");
    const noop = { on: () => {}, registerTool: () => {}, registerMcpServer: () => {}, getMcpServers: () => [] };
    for (const ext of [createFreePiCommandsExtension({ baseUrl: "https://x.test", getToken: () => "t" }), createTodoToolExtension()]) {
      (ext as unknown as { factory: (pi: unknown) => void }).factory({ ...noop, registerCommand: (n: string) => known.add(n) });
    }
    const { createSubagentsExtension } = await import("../src/subagents");
    (createSubagentsExtension({} as never) as unknown as { factory: (pi: unknown) => void }).factory({ ...noop, registerCommand: (n: string) => known.add(n) });
    expect(known.has("dream")).toBe(true);
    for (const t of TIPS.filter((x) => !x.needsByo)) for (const m of t.text.matchAll(/(?:^|\s)\/([a-z-]+)/g)) expect(known.has(m[1]!)).toBe(true);
    // With bring-your-own-key on, its tip's command is registered too.
    const { createByoController } = await import("../src/byo");
    const withByo = new Set<string>();
    (createFreePiCommandsExtension({ baseUrl: "https://x.test", getToken: () => "t", byo: createByoController({ agentDir: "/tmp/none" }), byoCommands: true }) as unknown as { factory: (pi: unknown) => void }).factory({ ...noop, registerCommand: (n: string) => withByo.add(n) });
    for (const t of TIPS.filter((x) => x.needsByo)) for (const m of t.text.matchAll(/(?:^|\s)\/([a-z-]+)/g)) expect(withByo.has(m[1]!)).toBe(true);
  });

  test("the --continue flag a tip names is still a recognised run flag", async () => {
    const { parseCliArgs } = await import("../src/cli-args");
    expect(TIPS.some((t) => t.text.includes("--continue"))).toBe(true);
    expect(parseCliArgs(["--continue"])).toEqual({ kind: "run" });
  });
});

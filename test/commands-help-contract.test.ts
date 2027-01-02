// Contract test for slash-command registration and /help completeness across account modes.
// Protects against commands silently disappearing, leaking into the wrong mode, or drifting
// out of sync with /help when splitting commands.ts or reorganizing /help.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ToolExecutionComponent,
  type ExtensionAPI,
  type InlineExtension,
} from "@earendil-works/pi-coding-agent";
import { helpLines } from "../src/header";
import { buildRuntimeOptions, type LaunchOptions } from "../src/pi-launch";
import { PROVIDER_NAME } from "../src/provider";
import { createSavedCreditsGuard } from "../src/saved-credits";

const tmpDirs: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

const origAgentDir = process.env.PI_CODING_AGENT_DIR;
const origToolExecRender = (ToolExecutionComponent.prototype as unknown as { render: unknown }).render;
let prevHive: string | undefined;
let prevByo: string | undefined;

beforeEach(() => {
  prevHive = process.env.FREEPI_HIVE;
  prevByo = process.env.FREEPI_BYO;
  delete process.env.FREEPI_HIVE;
  delete process.env.FREEPI_BYO;
});

afterEach(() => {
  if (prevHive === undefined) delete process.env.FREEPI_HIVE;
  else process.env.FREEPI_HIVE = prevHive;
  if (prevByo === undefined) delete process.env.FREEPI_BYO;
  else process.env.FREEPI_BYO = prevByo;
});

afterAll(() => {
  if (origAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = origAgentDir;
  (ToolExecutionComponent.prototype as unknown as { render: unknown }).render = origToolExecRender;
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

interface RecordedCommand {
  name: string;
  description?: string;
}

/** Runs every free-pi inline extension factory (and pi-mcp) against a minimal recording ExtensionAPI. */
function collectRegisteredCommands(opts: LaunchOptions, includePiMcp = false): RecordedCommand[] {
  const commands: RecordedCommand[] = [];
  const recorder = {
    registerCommand(name: string, def: { description?: string }) {
      commands.push({ name, description: def?.description });
    },
    registerProvider() {},
    registerVirtualModel() {},
    registerTool() {},
    registerToolRenderer() {},
    registerShortcut() {},
    registerFlag() {},
    registerMessageRenderer() {},
    on() {},
    getCommands() {
      return commands.map((c) => ({ ...c, source: "extension" }));
    },
    sendMessage() {},
    sendUserMessage() {},
    appendEntry() {},
    setSessionName() {},
    getSessionName() {
      return undefined;
    },
    setLabel() {},
    exec: async () => ({ stdout: "", stderr: "", code: 0, killed: false }),
    getActiveTools: () => [],
    getAllTools: () => [],
    setActiveTools() {},
    getThinkingLevel: () => "medium",
    setThinkingLevel() {},
    setModel: async () => true,
    events: { on() {}, emit() {} },
  } as unknown as ExtensionAPI;

  const { resourceLoaderOptions } = buildRuntimeOptions(opts, "sess-cmd-contract");
  for (const ext of resourceLoaderOptions.extensionFactories as InlineExtension[]) {
    if (typeof ext === "function") continue;
    if (ext.name.startsWith("pi-") && !(includePiMcp && ext.name === "pi-mcp")) continue;
    ext.factory(recorder);
  }
  return commands;
}

function baseOpts(overrides: Partial<LaunchOptions> = {}): LaunchOptions {
  return {
    baseUrl: "http://127.0.0.1:1",
    jwt: "test-jwt",
    agentDir: tempDir("freepi-cmd-contract-"),
    model: "deepseek-v4-flash",
    models: [{ id: "deepseek-v4-flash", name: "DeepSeek V4 Flash · 🔥 Free Unlimited: limited time" }],
    ...overrides,
  };
}

describe("slash-command registration & /help contract", () => {
  test("default signed-in session registers the expected commands and omits gated ones", () => {
    const cmds = collectRegisteredCommands(baseOpts(), true);
    const names = cmds.map((c) => c.name);

    // Core free-pi commands + pi-mcp's /mcp present in every signed-in session
    for (const expected of [
      "help",
      "exit",
      "usage",
      "status",
      "buy-credits",
      "redeem",
      "dashboard",
      "tos",
      "privacy-policy",
      "close-other-session",
      "invite",
      "referrals",
      "feedback",
      "whats-new",
      "unshare",
      "update",
      "copy-code",
      "rename",
      "drive",
      "jobs",
      "agents",
      "tools",
      "private-tools",
      "guides",
      "todos",
      "remote",
      "secret-shield",
      "reverse-engineer-anything",
      "d",
      "mcp",
    ]) {
      expect(names).toContain(expected);
    }

    // No duplicate slash command registrations
    expect(new Set(names).size).toBe(names.length);

    // Gated commands must stay unregistered by default
    expect(names).not.toContain("gift");
    expect(names).not.toContain("connect");
    expect(names).not.toContain("disconnect");
    expect(names).not.toContain("hive");
    expect(names).not.toContain("spend-bonus-credits");

    // Reverse /help parity: every /command advertised by helpLines([]) must map to a
    // real SDK built-in, a patched InteractiveMode handler, or a registered extension command.
    const builtinOrPatched = new Set([
      "new",
      "resume",
      "compact",
      "quit",
      "login",
      "logout",
      "import",
      "model",
      "bug",
    ]);
    const registeredNames = new Set(names);
    for (const line of helpLines([])) {
      const m = /^\/([a-z0-9-]+)\b/.exec(line);
      if (!m) continue;
      const cmd = m[1]!;
      const valid = builtinOrPatched.has(cmd) || registeredNames.has(cmd);
      expect(valid).toBe(true);
    }
  });

  test("guest session omits /d (year-recap)", () => {
    const cmds = collectRegisteredCommands(baseOpts({ guest: true }));
    expect(cmds.map((c) => c.name)).not.toContain("d");
  });

  test("owner_unlimited registers /gift; savedCredits registers /spend-bonus-credits", () => {
    const savedCredits = createSavedCreditsGuard({
      providerName: PROVIDER_NAME,
      models: () => [],
      getBalances: async () => undefined,
      readMode: () => "ask",
      setAuto: () => true,
    });
    const cmds = collectRegisteredCommands(
      baseOpts({
        startupMe: { me: { owner_unlimited: true }, jwt: "test-jwt", at: Date.now() },
        savedCredits,
      }),
    );
    const names = cmds.map((c) => c.name);
    expect(names).toContain("gift");
    expect(names).toContain("spend-bonus-credits");
    const help = helpLines(cmds).join("\n");
    expect(help).toContain("/gift");
    expect(help).toContain("/spend-bonus-credits");
  });

  test("FREEPI_HIVE=1 registers /hive and exposes it in /help", () => {
    process.env.FREEPI_HIVE = "1";
    const cmds = collectRegisteredCommands(baseOpts());
    expect(cmds.map((c) => c.name)).toContain("hive");
    expect(helpLines(cmds).join("\n")).toContain("/hive");
  });

  test("byoCommands registers /connect and /disconnect and exposes both in /help", () => {
    process.env.FREEPI_BYO = "1";
    const fakeByo = {
      attach() {},
      connect: async () => {},
      disconnect: async () => {},
      noticeFor: () => undefined,
    };
    const cmds = collectRegisteredCommands(
      baseOpts({
        byoCommands: true,
        byo: fakeByo as unknown as LaunchOptions["byo"],
      }),
    );
    const names = cmds.map((c) => c.name);
    expect(names).toContain("connect");
    expect(names).toContain("disconnect");
    const help = helpLines(cmds).join("\n");
    expect(help).toContain("/connect");
    expect(help).toContain("/disconnect");
  });
});

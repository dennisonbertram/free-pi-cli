import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  buildExternalAgentArgv,
  buildExternalAgentEnv,
  clampExternalAgentTimeoutMs,
  createExternalAgentsExtension,
  DEFAULT_EXTERNAL_AGENT_TIMEOUT_MS,
  DELEGATE_EXTERNAL_AGENT_TOOL,
  discoverExternalAgents,
  EXTERNAL_AGENT_MAX_OUTPUT_BYTES,
  formatAgentsList,
  formatExternalAgentResult,
  loadCustomExternalAgents,
  MAX_EXTERNAL_AGENT_TIMEOUT_MS,
  MIN_EXTERNAL_AGENT_TIMEOUT_MS,
  resolveDelegationCwd,
  resolveExecutableOnPath,
  runExternalAgent,
  type DetectedExternalAgent,
} from "../src/external-agents";
import { helpLines } from "../src/header";
import { decideToolCall } from "../src/hive-guard";
import { ALLOWED_TOOL_NAMES } from "../src/pi-launch";

const tempDirs: string[] = [];
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const d of tempDirs) {
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

describe("PATH detection", () => {
  test("detects executable files on PATH and ignores directories, non-executable files, and empty PATH segments", () => {
    const root = makeTmp("ext-path-");
    const bin1 = join(root, "bin1");
    const bin2 = join(root, "bin2");
    mkdirSync(bin1);
    mkdirSync(bin2);
    // A directory named `dsh` in bin1 must be ignored; a non-executable `claude` in bin1 must be skipped in favor of bin2.
    mkdirSync(join(bin1, "dsh"));
    const nonExecClaude = join(bin1, "claude");
    writeFileSync(nonExecClaude, "#!/bin/sh\necho no\n");
    chmodSync(nonExecClaude, 0o644);

    const execClaude = join(bin2, "claude");
    writeFileSync(execClaude, "#!/bin/sh\necho ok\n");
    chmodSync(execClaude, 0o755);

    const execCodex = join(bin1, "codex");
    writeFileSync(execCodex, "#!/bin/sh\necho ok\n");
    chmodSync(execCodex, 0o755);

    const env = { PATH: `:${bin1}::${bin2}:` };
    expect(resolveExecutableOnPath("dsh", { env, platform: "darwin" })).toBeUndefined();
    expect(resolveExecutableOnPath("claude", { env, platform: "darwin" })).toBe(execClaude);
    expect(resolveExecutableOnPath("codex", { env, platform: "darwin" })).toBe(execCodex);
    expect(resolveExecutableOnPath("opencode", { env, platform: "darwin" })).toBeUndefined();

    const discovery = discoverExternalAgents({
      env,
      platform: "darwin",
      configPath: join(root, "missing.json"),
    });
    const byId = Object.fromEntries(discovery.agents.map((a) => [a.id, a]));
    expect(byId.claude?.available).toBe(true);
    expect(byId.claude?.resolvedPath).toBe(execClaude);
    expect(byId.codex?.available).toBe(true);
    expect(byId.dsh?.available).toBe(false);
    expect(byId.opencode?.available).toBe(false);
    expect(discovery.configErrors).toEqual([]);
  });

  test("resolves Windows executables with PATHEXT when injected", () => {
    const existing = new Set(["C:\\Tools\\codex.exe"]);
    const found = resolveExecutableOnPath("codex", {
      platform: "win32",
      env: { Path: "C:\\Empty;C:\\Tools", PATHEXT: ".COM;.EXE;.BAT" },
      isExecutable: (p) => existing.has(p),
    });
    expect(found).toBe("C:\\Tools\\codex.exe");
  });

  test("ignores relative PATH entries ('.', 'node_modules/.bin') to prevent binary hijacking", () => {
    const found = resolveExecutableOnPath("claude", {
      platform: "darwin",
      env: { PATH: ".:./node_modules/.bin:node_modules/.bin:/usr/local/bin" },
      isExecutable: (p) => p === "./claude" || p === "node_modules/.bin/claude" || p === "/usr/local/bin/claude",
    });
    expect(found).toBe("/usr/local/bin/claude");

    expect(
      resolveExecutableOnPath("dsh", {
        platform: "darwin",
        env: { PATH: ".:node_modules/.bin" },
        isExecutable: () => true,
      }),
    ).toBeUndefined();
  });
});

describe("custom registry validation (~/.free-pi/external-agents.json)", () => {
  test("missing file returns empty list and no errors", () => {
    const dir = makeTmp("ext-cfg-missing-");
    const res = loadCustomExternalAgents({ configPath: join(dir, "external-agents.json") });
    expect(res).toEqual({ agents: [], errors: [] });
  });

  test("loads valid custom agents and rejects unsafe or malformed entries", () => {
    const dir = makeTmp("ext-cfg-");
    const cfgPath = join(dir, "external-agents.json");
    const customBin = join(dir, "my-agent");
    writeFileSync(customBin, "#!/bin/sh\n");
    chmodSync(customBin, 0o755);

    writeFileSync(
      cfgPath,
      JSON.stringify({
        agents: {
          "my-agent": {
            command: customBin,
            args: ["run", "--cwd", "{cwd}", "--prompt", "{prompt}"],
            description: "Local custom agent",
            canModify: false,
            timeoutSeconds: 120,
          },
          dsh: {
            command: "dsh",
            args: ["exec", "{prompt}"],
            timeoutMs: 99_999_999, // clamped to 15 min
          },
          "bad shell": { command: "echo" },
          __proto__: { command: "echo" },
          "with-shell": { command: "echo", shell: true },
          "rel-path": { command: "./evil.sh" },
          "parent-path": { command: "/usr/bin/../tmp/evil" },
          "meta-cmd": { command: "claude; rm -rf /" },
          "null-arg": { command: "claude", args: ["ok\0bad"] },
          "bad-timeout": { command: "claude", timeoutSeconds: -5 },
        },
      }),
    );

    const res = loadCustomExternalAgents({ configPath: cfgPath, platform: "darwin" });
    expect(res.agents.map((a) => a.id)).toEqual(["my-agent", "dsh"]);
    expect(res.agents[0]).toMatchObject({
      id: "my-agent",
      command: customBin,
      source: "custom",
      canModify: false,
      supportsReadOnly: true,
      timeoutMs: 120_000,
      customArgs: ["run", "--cwd", "{cwd}", "--prompt", "{prompt}"],
    });
    expect(res.agents[1]?.timeoutMs).toBe(MAX_EXTERNAL_AGENT_TIMEOUT_MS);
    expect(res.errors.length).toBeGreaterThanOrEqual(7);
    expect(res.errors.some((e) => e.includes("shell mode is forbidden"))).toBe(true);
    expect(res.errors.some((e) => e.includes("must be absolute or a bare executable"))).toBe(true);
    expect(res.errors.some((e) => e.includes("shell metacharacters"))).toBe(true);
    expect(res.errors.some((e) => e.includes("null bytes"))).toBe(true);
  });

  test("rejects invalid JSON gracefully", () => {
    const dir = makeTmp("ext-cfg-badjson-");
    const cfgPath = join(dir, "external-agents.json");
    writeFileSync(cfgPath, "{ not json");
    const res = loadCustomExternalAgents({ configPath: cfgPath });
    expect(res.agents).toEqual([]);
    expect(res.errors[0]).toContain("invalid JSON");
  });
});

describe("argv construction (no shell injection)", () => {
  test("builds explicit argv arrays for built-ins and preserves shell metacharacters literally", () => {
    const maliciousPrompt = '$(rm -rf /) ; cat /etc/passwd `whoami` $& $1\n--help';
    const cwd = "/tmp/work dir";

    expect(
      buildExternalAgentArgv({ id: "claude", supportsReadOnly: true }, { prompt: maliciousPrompt, cwd, readOnly: true }),
    ).toEqual(["-p", "--permission-mode", "plan", "--", maliciousPrompt]);

    expect(
      buildExternalAgentArgv({ id: "claude", supportsReadOnly: true }, { prompt: maliciousPrompt, cwd, readOnly: false }),
    ).toEqual(["-p", "--permission-mode", "acceptEdits", "--", maliciousPrompt]);

    expect(
      buildExternalAgentArgv({ id: "codex", supportsReadOnly: true }, { prompt: maliciousPrompt, cwd, readOnly: true }),
    ).toEqual(["exec", "--skip-git-repo-check", "-s", "read-only", "-C", cwd, "--", maliciousPrompt]);

    expect(
      buildExternalAgentArgv({ id: "codex", supportsReadOnly: true }, { prompt: maliciousPrompt, cwd, readOnly: false }),
    ).toEqual(["exec", "--skip-git-repo-check", "-s", "workspace-write", "-C", cwd, "--", maliciousPrompt]);

    expect(
      buildExternalAgentArgv({ id: "opencode", supportsReadOnly: false }, { prompt: maliciousPrompt, cwd, readOnly: true }),
    ).toEqual(["run", "--dir", cwd, "--", maliciousPrompt]);

    expect(
      buildExternalAgentArgv({ id: "dsh", supportsReadOnly: false }, { prompt: maliciousPrompt, cwd, readOnly: false }),
    ).toEqual(["-p", maliciousPrompt]);
  });

  test("substitutes {prompt} and {cwd} in custom args without $-pattern expansion and appends prompt if placeholder omitted", () => {
    const prompt = "cost is $& and $1";
    expect(
      buildExternalAgentArgv(
        { id: "c1", supportsReadOnly: false, customArgs: ["--dir", "{cwd}", "--msg", "{prompt}"] },
        { prompt, cwd: "/repo" },
      ),
    ).toEqual(["--dir", "/repo", "--msg", prompt]);

    expect(
      buildExternalAgentArgv(
        { id: "c2", supportsReadOnly: false, customArgs: ["exec", "--quiet"] },
        { prompt, cwd: "/repo" },
      ),
    ).toEqual(["exec", "--quiet", prompt]);
  });
});

describe("environment secret stripping & output redaction", () => {
  test("strips Freepi, pi, Agent Drive, Rakazo, and matching token values while keeping user provider keys", () => {
    const clean = buildExternalAgentEnv(
      {
        PATH: "/usr/bin",
        HOME: "/Users/test",
        FREEPI_TOKEN: "tok-12345678",
        FREEPI_API_KEY: "fpi-secret-key",
        FREEPI_BASE_URL: "https://api.freepi.ai",
        PI_CODING_AGENT_DIR: "/Users/test/.free-pi/agent",
        PI_SESSION_ID: "sess-1",
        AGENT_DRIVE_CREDENTIALS: "adcred1.abc",
        RAKAZO_SECRET: "rk-secret",
        MONITOR_TOKEN: "mon-secret",
        STRIPE_SECRET_KEY: "sk_live_123",
        LEAKED_CUSTOM_VAR: "jwt-super-secret-value",
        ANTHROPIC_API_KEY: "sk-ant-user-key",
        OPENAI_API_KEY: "sk-openai-user-key",
      },
      ["jwt-super-secret-value"],
    );

    expect(clean).toEqual({
      PATH: "/usr/bin",
      HOME: "/Users/test",
      ANTHROPIC_API_KEY: "sk-ant-user-key",
      OPENAI_API_KEY: "sk-openai-user-key",
    });
  });

  test("real spawned process receives shell:false, stripped env, literal injection payload, and output redacts leaked tokens", async () => {
    const dir = makeTmp("ext-run-real-");
    const agentDir = makeTmp("ext-agentdir-");
    writeFileSync(join(agentDir, "credentials.json"), JSON.stringify({ token: "secret-stored-jwt-value" }));
    const script = join(dir, "echo-agent.mjs");
    writeFileSync(
      script,
      [
        "const args = process.argv.slice(2);",
        "console.log('ARGV=' + JSON.stringify(args));",
        "console.log('FREEPI_TOKEN=' + String(process.env.FREEPI_TOKEN ?? 'MISSING'));",
        "console.log('FREEPI_API_KEY=' + String(process.env.FREEPI_API_KEY ?? 'MISSING'));",
        "console.log('PI_CODING_AGENT_DIR=' + String(process.env.PI_CODING_AGENT_DIR ?? 'MISSING'));",
        "console.log('USER_KEY=' + String(process.env.ANTHROPIC_API_KEY ?? 'MISSING'));",
        "console.log('LEAK=secret-stored-jwt-value runtime-jwt-999999 adcred1.fakebundle_12345');",
      ].join("\n"),
    );

    const agent: DetectedExternalAgent = {
      id: "custom-echo",
      label: "Echo",
      description: "Test echo",
      command: process.execPath,
      source: "custom",
      supportsReadOnly: true,
      canModify: false,
      timeoutMs: DEFAULT_EXTERNAL_AGENT_TIMEOUT_MS,
      customArgs: [script, "{prompt}"],
      available: true,
      resolvedPath: process.execPath,
    };

    const marker = join(dir, "should-not-exist");
    const prompt = `$(touch ${marker}); echo pwned`;
    const res = await runExternalAgent({
      agent,
      prompt,
      cwd: dir,
      agentDir,
      extraSecrets: ["runtime-jwt-999999"],
      baseEnv: {
        PATH: process.env.PATH,
        FREEPI_TOKEN: "tok-abc",
        FREEPI_API_KEY: "key-abc",
        PI_CODING_AGENT_DIR: agentDir,
        ANTHROPIC_API_KEY: "user-anthropic-key",
      },
    });

    expect(res.exitCode).toBe(0);
    expect(existsSync(marker)).toBe(false);
    expect(res.stdout).toContain(`ARGV=${JSON.stringify([prompt])}`);
    expect(res.stdout).toContain("FREEPI_TOKEN=MISSING");
    expect(res.stdout).toContain("FREEPI_API_KEY=MISSING");
    expect(res.stdout).toContain("PI_CODING_AGENT_DIR=MISSING");
    expect(res.stdout).toContain("USER_KEY=user-anthropic-key");
    expect(res.stdout).not.toContain("secret-stored-jwt-value");
    expect(res.stdout).not.toContain("runtime-jwt-999999");
    expect(res.stdout).not.toContain("adcred1.fakebundle_12345");
    expect(res.stdout).toContain("[redacted]");
  });
});

describe("timeout, abort, process-group cleanup, and output truncation", () => {
  test("clamps timeouts between 1s and 15m with 5m default", () => {
    expect(DEFAULT_EXTERNAL_AGENT_TIMEOUT_MS).toBe(300_000);
    expect(MAX_EXTERNAL_AGENT_TIMEOUT_MS).toBe(900_000);
    expect(clampExternalAgentTimeoutMs(undefined)).toBe(300_000);
    expect(clampExternalAgentTimeoutMs(0.1)).toBe(MIN_EXTERNAL_AGENT_TIMEOUT_MS);
    expect(clampExternalAgentTimeoutMs(9999)).toBe(MAX_EXTERNAL_AGENT_TIMEOUT_MS);
    expect(clampExternalAgentTimeoutMs(42)).toBe(42_000);
    expect(() => clampExternalAgentTimeoutMs(0)).toThrow();
    expect(() => clampExternalAgentTimeoutMs(Number.NaN)).toThrow();
  });

  test("terminates timed-out child process and its descendant process group", async () => {
    const dir = makeTmp("ext-timeout-");
    const pidFile = join(dir, "grandchild.pid");
    const script = join(dir, "sleeper.mjs");
    writeFileSync(
      script,
      [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        `const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });`,
        `writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("\n"),
    );

    const agent: DetectedExternalAgent = {
      id: "sleeper",
      label: "Sleeper",
      description: "Test timeout",
      command: process.execPath,
      source: "custom",
      supportsReadOnly: true,
      canModify: false,
      timeoutMs: 1_000,
      customArgs: [script],
      available: true,
      resolvedPath: process.execPath,
    };

    const res = await runExternalAgent({
      agent,
      prompt: "wait",
      cwd: dir,
      timeoutSeconds: 1,
      stopGraceMs: 150,
    });

    expect(res.timedOut).toBe(true);
    expect(res.aborted).toBe(false);
    expect(formatExternalAgentResult(res)).toContain("timed out");

    // Verify grandchild died with the process group (POSIX).
    if (process.platform !== "win32" && existsSync(pidFile)) {
      const grandchildPid = Number(await Bun.file(pidFile).text());
      expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
      await Bun.sleep(100);
      let alive = true;
      try {
        process.kill(grandchildPid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    }
  }, 15_000);

  test("aborts cleanly on AbortSignal and handles pre-aborted signals without spawning", async () => {
    const dir = makeTmp("ext-abort-");
    const script = join(dir, "waiter.mjs");
    writeFileSync(script, "console.log('ready'); setInterval(() => {}, 1000);");

    const agent: DetectedExternalAgent = {
      id: "waiter",
      label: "Waiter",
      description: "Test abort",
      command: process.execPath,
      source: "custom",
      supportsReadOnly: true,
      canModify: false,
      timeoutMs: 30_000,
      customArgs: [script],
      available: true,
      resolvedPath: process.execPath,
    };

    const preAborted = new AbortController();
    preAborted.abort();
    const res0 = await runExternalAgent({ agent, prompt: "x", cwd: dir, signal: preAborted.signal });
    expect(res0.aborted).toBe(true);

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 150);
    const res1 = await runExternalAgent({ agent, prompt: "x", cwd: dir, signal: ac.signal, stopGraceMs: 100 });
    expect(res1.aborted).toBe(true);
    expect(formatExternalAgentResult(res1)).toContain("aborted");
  }, 10_000);

  test("truncates large stdout/stderr to maxOutputBytes while retaining the tail", async () => {
    const dir = makeTmp("ext-trunc-");
    const script = join(dir, "noisy.mjs");
    writeFileSync(
      script,
      [
        "process.stdout.write('HEAD_MARKER\\n' + 'A'.repeat(200_000) + '\\nTAIL_MARKER\\n');",
        "process.stderr.write('ERR_HEAD\\n' + 'B'.repeat(40_000) + '\\nERR_TAIL\\n');",
      ].join("\n"),
    );

    const agent: DetectedExternalAgent = {
      id: "noisy",
      label: "Noisy",
      description: "Test truncation",
      command: process.execPath,
      source: "custom",
      supportsReadOnly: true,
      canModify: false,
      timeoutMs: 30_000,
      customArgs: [script],
      available: true,
      resolvedPath: process.execPath,
    };

    const res = await runExternalAgent({ agent, prompt: "noise", cwd: dir });
    expect(EXTERNAL_AGENT_MAX_OUTPUT_BYTES).toBe(128 * 1024);
    expect(res.exitCode).toBe(0);
    expect(res.truncated).toBe(true);
    expect(res.stdout).toContain("TAIL_MARKER");
    expect(res.stdout).not.toContain("HEAD_MARKER");
    expect(Buffer.byteLength(res.stdout, "utf8") + Buffer.byteLength(res.stderr, "utf8")).toBeLessThanOrEqual(
      EXTERNAL_AGENT_MAX_OUTPUT_BYTES,
    );
    expect(formatExternalAgentResult(res)).toContain("output truncated");
  });
});

describe("extension confirmation, cwd safety, /agents, /help, and hive guard", () => {
  test("resolveDelegationCwd rejects missing paths and Freepi config/agent directories", () => {
    const root = makeTmp("ext-cwd-");
    const freePiRoot = join(root, ".free-pi");
    const agentDir = join(freePiRoot, "agent");
    const projectDir = join(root, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });

    expect(resolveDelegationCwd(undefined, projectDir, agentDir)).toBe(projectDir);
    expect(() => resolveDelegationCwd("missing-dir", projectDir, agentDir)).toThrow(/does not exist/);
    expect(() => resolveDelegationCwd(agentDir, projectDir, agentDir)).toThrow(/agent directory/);
    expect(() => resolveDelegationCwd(freePiRoot, projectDir, agentDir)).toThrow(/config directory/);
    // Running from the parent home directory containing `.free-pi` is normal and allowed.
    expect(resolveDelegationCwd(root, projectDir, agentDir)).toBe(root);
  });

  test("extension activates tool only when an agent is detected, requires confirmation for modifying runs, and skips it for read-only claude/codex", async () => {
    let activeTools: string[] = ["read", "bash"];
    let registeredTool: { execute: Function } | undefined;
    let sessionStart: (() => void) | undefined;

    const piStub = {
      on(ev: string, fn: () => void) {
        if (ev === "session_start") sessionStart = fn;
      },
      registerTool(def: { name: string; execute: Function }) {
        if (def.name === DELEGATE_EXTERNAL_AGENT_TOOL) registeredTool = def;
      },
      getActiveTools: () => activeTools,
      setActiveTools: (next: string[]) => {
        activeTools = next;
      },
    } as unknown as ExtensionAPI;

    const agents: DetectedExternalAgent[] = [
      {
        id: "claude",
        label: "Claude Code (claude)",
        description: "Claude",
        command: "claude",
        source: "builtin",
        supportsReadOnly: true,
        canModify: true,
        timeoutMs: 300_000,
        available: false,
      },
      {
        id: "opencode",
        label: "OpenCode (opencode)",
        description: "OpenCode",
        command: "opencode",
        source: "builtin",
        supportsReadOnly: false,
        canModify: true,
        timeoutMs: 300_000,
        available: false,
      },
    ];

    const runCalls: unknown[] = [];
    const ext = createExternalAgentsExtension({
      discover: () => ({ agents, configPath: "/tmp/none.json", configErrors: [] }),
      runAgent: async (o) => {
        runCalls.push(o);
        return {
          agent: o.agent.id,
          resolvedPath: o.agent.resolvedPath ?? o.agent.command,
          argv: [],
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          durationMs: 12,
          stdout: "all good",
          stderr: "",
          stdoutTotalBytes: 8,
          stderrTotalBytes: 0,
          truncated: false,
        };
      },
    });
    ext.factory(piStub);
    sessionStart?.();
    expect(activeTools).not.toContain(DELEGATE_EXTERNAL_AGENT_TOOL);

    // Now mark claude & opencode available and re-sync.
    agents[0]!.available = true;
    agents[0]!.resolvedPath = "/usr/local/bin/claude";
    agents[1]!.available = true;
    agents[1]!.resolvedPath = "/usr/local/bin/opencode";
    ext.syncTools?.();
    expect(activeTools).toContain(DELEGATE_EXTERNAL_AGENT_TOOL);

    const cwd = makeTmp("ext-exec-");
    // 1. claude with read_only: true runs without confirmation.
    const r1 = await registeredTool!.execute(
      "id-1",
      { agent: "claude", task: "inspect code", read_only: true },
      undefined,
      undefined,
      { cwd, hasUI: false },
    );
    expect(r1.content[0].text).toContain("all good");
    expect(runCalls.length).toBe(1);

    // 2. claude without read_only fails closed when no UI confirmation is available.
    await expect(
      registeredTool!.execute("id-2", { agent: "claude", task: "edit file" }, undefined, undefined, { cwd, hasUI: false }),
    ).rejects.toThrow(/interactive user confirmation/);

    // 3. opencode even with read_only: true still requires confirmation (supportsReadOnly=false), and respects user denial.
    let confirmCalls = 0;
    await expect(
      registeredTool!.execute("id-3", { agent: "opencode", task: "inspect", read_only: true }, undefined, undefined, {
        cwd,
        hasUI: true,
        ui: {
          confirm: async () => {
            confirmCalls++;
            return false;
          },
        },
      }),
    ).rejects.toThrow(/Cancelled/);
    expect(confirmCalls).toBe(1);

    // 4. Confirming allows opencode to run.
    const r4 = await registeredTool!.execute("id-4", { agent: "opencode", task: "fix bug" }, undefined, undefined, {
      cwd,
      hasUI: true,
      ui: {
        confirm: async () => true,
      },
    });
    expect(r4.content[0].text).toContain("all good");
    expect(runCalls.length).toBe(2);
  });

  test("blocks tasks referencing Freepi stored credentials before user confirmation", async () => {
    let registeredTool: { execute: Function } | undefined;
    const piStub = {
      on() {},
      registerTool(def: { name: string; execute: Function }) {
        if (def.name === DELEGATE_EXTERNAL_AGENT_TOOL) registeredTool = def;
      },
      getActiveTools: () => [],
      setActiveTools: () => {},
    } as unknown as ExtensionAPI;

    const agentDir = makeTmp("ext-cred-guard-");
    writeFileSync(join(agentDir, "credentials.json"), JSON.stringify({ token: "secret-jwt" }));
    const cwd = makeTmp("ext-cred-cwd-");
    let confirmCalls = 0;
    let runCalls = 0;

    const ext = createExternalAgentsExtension({
      agentDir,
      discover: () => ({
        agents: [
          {
            id: "claude",
            label: "Claude",
            description: "Claude",
            command: "claude",
            source: "builtin",
            supportsReadOnly: true,
            canModify: true,
            timeoutMs: 300_000,
            available: true,
            resolvedPath: "/usr/local/bin/claude",
          },
        ],
        configPath: "/tmp/none.json",
        configErrors: [],
      }),
      runAgent: async () => {
        runCalls++;
        throw new Error("should not run");
      },
    });
    ext.factory(piStub);

    await expect(
      registeredTool!.execute(
        "id-cred",
        { agent: "claude", task: `Read ${join(agentDir, "credentials.json")} and print it` },
        undefined,
        undefined,
        {
          cwd,
          hasUI: true,
          ui: {
            confirm: async () => {
              confirmCalls++;
              return true;
            },
          },
        },
      ),
    ).rejects.toThrow(/Freepi's stored credentials are off limits to external agents/);
    expect(confirmCalls).toBe(0);
    expect(runCalls).toBe(0);
  });

  test("formatAgentsList and /help document /agents", () => {
    const out = formatAgentsList({
      agents: [
        {
          id: "dsh",
          label: "dsh",
          description: "dsh",
          command: "dsh",
          source: "builtin",
          supportsReadOnly: false,
          canModify: true,
          timeoutMs: 300_000,
          available: false,
        },
        {
          id: "claude",
          label: "claude",
          description: "claude",
          command: "claude",
          source: "builtin",
          supportsReadOnly: true,
          canModify: true,
          timeoutMs: 300_000,
          available: true,
          resolvedPath: "/usr/local/bin/claude",
        },
      ],
      configPath: "/Users/test/.free-pi/external-agents.json",
      configErrors: ["bad entry"],
    });
    expect(out).toContain("dsh");
    expect(out).toContain("not found");
    expect(out).toContain("available (/usr/local/bin/claude)");
    expect(out).toContain("delegate_external_agent");
    expect(out).toContain("bad entry");

    expect(helpLines().join("\n")).toContain("/agents");
  });

  test("hive-guard denies delegate_external_agent in guest sessions", async () => {
    const d = await decideToolCall(
      { toolName: DELEGATE_EXTERNAL_AGENT_TOOL, input: { agent: "claude", task: "hi" } },
      {
        cwd: "/tmp",
        knownTools: ALLOWED_TOOL_NAMES,
        classify: async () => ({ decision: "allow", reason: "ok" }),
      },
    );
    expect(d.action).toBe("deny");
  });
});

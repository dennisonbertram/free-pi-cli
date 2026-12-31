import { describe, expect, test } from "bun:test";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parseCliArgs } from "../src/cli-args";
import {
  applyHerdrEvent,
  buildHerdrSocketRequest,
  buildReleaseAgentCli,
  buildReportAgentCli,
  buildResumeArgv,
  createHerdrExtension,
  createHerdrReporter,
  detectHerdr,
  HERDR_AGENT,
  HERDR_RESUME_COMMAND,
  HERDR_RESUME_FLAG,
  HERDR_RESUME_PACKAGE,
  HERDR_RESUME_YES,
  HERDR_SOURCE,
  HERDR_TIMEOUT_MS,
  herdrVersionSupportsResume,
  initialHerdrMachine,
  isPathCommandName,
  isValidResumeArgv,
  parseHerdrVersion,
  persistedSessionId,
  readHerdrVersion,
  spawnHerdrCli,
  wrapUiForBlocked,
  type HerdrPane,
  type HerdrReport,
} from "../src/herdr";

const pane: HerdrPane = { paneId: "w1:p1", binPath: "/opt/herdr/herdr" };

const herdrEnv = {
  HERDR_ENV: "1",
  HERDR_PANE_ID: "w1:p1",
  HERDR_BIN_PATH: "/opt/herdr/herdr",
  HERDR_SOCKET_PATH: "/tmp/herdr.sock",
};

function tempConfig(contents: string): string {
  const dir = mkdtempSync(join(tmpdir(), "free-pi-herdr-cfg-"));
  const path = join(dir, "config.json");
  writeFileSync(path, contents);
  return path;
}

function report(partial: Partial<HerdrReport> & Pick<HerdrReport, "method" | "seq">): HerdrReport {
  return {
    paneId: pane.paneId,
    source: HERDR_SOURCE,
    agent: HERDR_AGENT,
    ...partial,
  };
}

describe("detectHerdr", () => {
  test("off outside Herdr, even if other HERDR_* vars leak in", () => {
    expect(detectHerdr({})).toBeUndefined();
    expect(detectHerdr({ HERDR_PANE_ID: "w1:p1", HERDR_BIN_PATH: "/opt/herdr" })).toBeUndefined();
    expect(detectHerdr({ HERDR_ENV: "0", HERDR_PANE_ID: "w1:p1", HERDR_BIN_PATH: "/opt/herdr" })).toBeUndefined();
    expect(detectHerdr({ HERDR_ENV: "true", HERDR_PANE_ID: "w1:p1", HERDR_BIN_PATH: "/opt/herdr" })).toBeUndefined();
  });

  test("off when HERDR_ENV=1 but pane or bin is missing", () => {
    expect(detectHerdr({ HERDR_ENV: "1", HERDR_BIN_PATH: "/opt/herdr" })).toBeUndefined();
    expect(detectHerdr({ HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1" })).toBeUndefined();
    expect(detectHerdr({ HERDR_ENV: "1", HERDR_PANE_ID: "", HERDR_BIN_PATH: "/opt/herdr" })).toBeUndefined();
  });

  test("FREEPI_HERDR=0 / false / off disables inside a pane", () => {
    expect(detectHerdr({ ...herdrEnv, FREEPI_HERDR: "0" })).toBeUndefined();
    expect(detectHerdr({ ...herdrEnv, FREEPI_HERDR: "false" })).toBeUndefined();
    expect(detectHerdr({ ...herdrEnv, FREEPI_HERDR: "OFF" })).toBeUndefined();
    expect(detectHerdr({ ...herdrEnv, FREEPI_HERDR: "1" })).toEqual({
      paneId: "w1:p1",
      binPath: "/opt/herdr/herdr",
      socketPath: "/tmp/herdr.sock",
    });
  });

  test('{"herdr":false} disables; missing config does not', () => {
    expect(detectHerdr(herdrEnv, tempConfig(JSON.stringify({ herdr: false })))).toBeUndefined();
    expect(detectHerdr(herdrEnv, tempConfig("{}"))).toMatchObject({ paneId: "w1:p1" });
    expect(detectHerdr(herdrEnv, join(tmpdir(), "no-such-freepi-herdr-config.json"))).toMatchObject({ paneId: "w1:p1" });
  });

  test("on when HERDR_ENV=1 and pane+bin are set", () => {
    expect(detectHerdr(herdrEnv)).toEqual({
      paneId: "w1:p1",
      binPath: "/opt/herdr/herdr",
      socketPath: "/tmp/herdr.sock",
    });
    expect(detectHerdr({ HERDR_ENV: "1", HERDR_PANE_ID: "w2:p3", HERDR_BIN_PATH: "/bin/herdr" })).toEqual({
      paneId: "w2:p3",
      binPath: "/bin/herdr",
    });
  });

  test("rejects control characters in pane id or bin path", () => {
    expect(detectHerdr({ ...herdrEnv, HERDR_PANE_ID: "w1:\np1" })).toBeUndefined();
    expect(detectHerdr({ ...herdrEnv, HERDR_BIN_PATH: "/opt/\nherdr" })).toBeUndefined();
    expect(detectHerdr({ ...herdrEnv, HERDR_PANE_ID: "w1:p1'" })).toBeUndefined();
  });
});

describe("state mapping", () => {
  test("idle -> working on agent_start, back to idle on agent_settled", () => {
    let m = initialHerdrMachine();
    expect(m.state).toBe("idle");
    m = applyHerdrEvent(m, "agent_start");
    expect(m.state).toBe("working");
    m = applyHerdrEvent(m, "agent_settled");
    expect(m.state).toBe("idle");
  });

  test("compaction is working until it ends", () => {
    let m = initialHerdrMachine();
    m = applyHerdrEvent(m, "session_before_compact");
    expect(m.state).toBe("working");
    m = applyHerdrEvent(m, "session_compact");
    expect(m.state).toBe("idle");
    m = applyHerdrEvent(m, "agent_start");
    m = applyHerdrEvent(m, "session_before_compact");
    expect(m.state).toBe("working");
    m = applyHerdrEvent(m, "session_compact_failed");
    expect(m.state).toBe("working");
    m = applyHerdrEvent(m, "agent_settled");
    expect(m.state).toBe("idle");
  });

  test("blocked overlays a turn; unblocked restores working or idle", () => {
    let m = applyHerdrEvent(initialHerdrMachine(), "agent_start");
    m = applyHerdrEvent(m, { type: "blocked", message: "waiting for approval" });
    expect(m.state).toBe("blocked");
    expect(m.blockedMessage).toBe("waiting for approval");
    m = applyHerdrEvent(m, { type: "unblocked" });
    expect(m.state).toBe("working");
    m = applyHerdrEvent(m, "agent_settled");
    m = applyHerdrEvent(m, { type: "blocked", message: "waiting for a choice" });
    expect(m.state).toBe("blocked");
    m = applyHerdrEvent(m, { type: "unblocked" });
    expect(m.state).toBe("idle");
  });

  test("nested blocked dialogs stay blocked until the last one closes", () => {
    let m = applyHerdrEvent(initialHerdrMachine(), { type: "blocked", message: "a" });
    m = applyHerdrEvent(m, { type: "blocked", message: "b" });
    expect(m.state).toBe("blocked");
    m = applyHerdrEvent(m, { type: "unblocked" });
    expect(m.state).toBe("blocked");
    m = applyHerdrEvent(m, { type: "unblocked" });
    expect(m.state).toBe("idle");
  });
});

describe("payload / command shape", () => {
  test("resume argv is npx --yes free-pi-cli@latest --session <id>, not --continue/--resume", () => {
    expect(buildResumeArgv("abc-123")).toEqual([
      HERDR_RESUME_COMMAND,
      HERDR_RESUME_YES,
      HERDR_RESUME_PACKAGE,
      HERDR_RESUME_FLAG,
      "abc-123",
    ]);
    expect(buildResumeArgv()).toEqual([HERDR_RESUME_COMMAND, HERDR_RESUME_YES, HERDR_RESUME_PACKAGE]);
    expect(HERDR_RESUME_COMMAND).toBe("npx");
    expect(HERDR_RESUME_YES).toBe("--yes");
    expect(HERDR_RESUME_FLAG).toBe("--session");
    expect(parseCliArgs(["--session", "abc-123"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["--continue"])).toEqual({ kind: "run" });
    expect(parseCliArgs(["--resume"])).toEqual({ kind: "run" });
    expect(isPathCommandName("npx")).toBe(true);
    expect(isPathCommandName("/usr/bin/npx")).toBe(false);
    expect(isValidResumeArgv(["npx", "--yes", "free-pi-cli@latest", "--session", "abc-123"])).toBe(true);
    expect(isValidResumeArgv(["npx", "free-pi-cli@latest", "--session", "it's"])).toBe(false);
  });

  test("report-agent CLI matches the add-herdr-support guide", () => {
    const args = buildReportAgentCli(
      pane,
      report({
        method: "pane.report_agent",
        seq: 2,
        state: "idle",
        agentSessionId: "sess-1",
        resumeArgv: buildResumeArgv("sess-1"),
      }),
    );
    expect(args).toEqual([
      "pane",
      "report-agent",
      "w1:p1",
      "--source",
      "free-pi",
      "--agent",
      "free-pi",
      "--state",
      "idle",
      "--seq",
      "2",
      "--agent-session-id",
      "sess-1",
      "--",
      "npx",
      "--yes",
      "free-pi-cli@latest",
      "--session",
      "sess-1",
    ]);
    expect(args[4]).not.toMatch(/^herdr:/);
  });

  test("blocked reports include --message; release uses release-agent", () => {
    expect(
      buildReportAgentCli(
        pane,
        report({ method: "pane.report_agent", seq: 3, state: "blocked", message: "waiting for approval" }),
      ),
    ).toEqual([
      "pane",
      "report-agent",
      "w1:p1",
      "--source",
      "free-pi",
      "--agent",
      "free-pi",
      "--state",
      "blocked",
      "--seq",
      "3",
      "--message",
      "waiting for approval",
    ]);
    expect(buildReleaseAgentCli(pane, report({ method: "pane.release_agent", seq: 4 }))).toEqual([
      "pane",
      "release-agent",
      "w1:p1",
      "--source",
      "free-pi",
      "--agent",
      "free-pi",
      "--seq",
      "4",
    ]);
  });

  test("socket payload uses pane.report_agent field names from the Socket API", () => {
    const body = buildHerdrSocketRequest(
      report({
        method: "pane.report_agent",
        seq: 9,
        state: "working",
        agentSessionId: "sess-1",
        resumeArgv: buildResumeArgv("sess-1"),
      }),
    );
    expect(body).toEqual({
      id: "free-pi:9",
      method: "pane.report_agent",
      params: {
        pane_id: "w1:p1",
        source: "free-pi",
        agent: "free-pi",
        seq: 9,
        state: "working",
        agent_session_id: "sess-1",
        resume_argv: ["npx", "--yes", "free-pi-cli@latest", "--session", "sess-1"],
      },
    });
    expect(buildHerdrSocketRequest(report({ method: "pane.release_agent", seq: 10 })).method).toBe("pane.release_agent");
  });

  test("Herdr 0.9.1 omits resume argv; 0.9.2+ keeps it", () => {
    expect(herdrVersionSupportsResume(parseHerdrVersion("herdr 0.9.1"))).toBe(false);
    expect(herdrVersionSupportsResume(parseHerdrVersion("herdr 0.9.2"))).toBe(true);
    expect(herdrVersionSupportsResume(parseHerdrVersion("0.9.5"))).toBe(true);
    expect(herdrVersionSupportsResume(parseHerdrVersion("1.0.0"))).toBe(true);
    expect(herdrVersionSupportsResume(parseHerdrVersion("nope"))).toBe(false);
    const withResume = buildReportAgentCli(
      pane,
      report({ method: "pane.report_agent", seq: 2, state: "working", resumeArgv: buildResumeArgv("sess-1") }),
    );
    expect(withResume.includes("--")).toBe(true);
    const without = buildReportAgentCli(pane, report({ method: "pane.report_agent", seq: 2, state: "working" }));
    expect(without.includes("--")).toBe(false);
  });
});

describe("reporter: no-op outside Herdr", () => {
  test("createHerdrReporter is undefined and send is never called", async () => {
    const calls: string[][] = [];
    const send = async (_bin: string, args: string[]) => {
      calls.push(args);
    };
    expect(createHerdrReporter({ env: {}, send, allowInTests: true })).toBeUndefined();
    expect(createHerdrReporter({ env: { HERDR_ENV: "1" }, send, allowInTests: true })).toBeUndefined();
    expect(createHerdrReporter({ env: { ...herdrEnv, FREEPI_HERDR: "0" }, send, allowInTests: true })).toBeUndefined();
    expect(calls).toEqual([]);
  });

  test("bun test skips the live reporter unless allowInTests is set", () => {
    const calls: string[][] = [];
    expect(
      createHerdrReporter({
        env: { ...herdrEnv, BUN_TEST: "1" },
        send: async (_b, a) => {
          calls.push(a);
        },
      }),
    ).toBeUndefined();
    expect(calls).toEqual([]);
  });
});

describe("reporter inside Herdr", () => {
  async function reporter() {
    const calls: Array<{ bin: string; args: string[] }> = [];
    const r = createHerdrReporter({
      env: herdrEnv,
      now: () => 1000,
      allowInTests: true,
      resumeSupported: true,
      send: async (bin, args) => {
        calls.push({ bin, args });
      },
    });
    expect(r).toBeDefined();
    await r!.flush();
    return { r: r!, calls };
  }

  test("first report is idle via HERDR_BIN_PATH, then working, idle, blocked, release", async () => {
    const { r, calls } = await reporter();
    expect(calls[0]).toEqual({
      bin: "/opt/herdr/herdr",
      args: [
        "pane",
        "report-agent",
        "w1:p1",
        "--source",
        "free-pi",
        "--agent",
        "free-pi",
        "--state",
        "idle",
        "--seq",
        "1001",
        "--",
        "npx",
        "--yes",
        "free-pi-cli@latest",
      ],
    });
    r.setSession("sess-9");
    await r.flush();
    r.handle("agent_start");
    await r.flush();
    r.handle({ type: "blocked", message: "waiting for approval" });
    await r.flush();
    r.handle({ type: "unblocked" });
    await r.flush();
    r.handle("agent_settled");
    await r.flush();
    await r.release();
    const states = calls.map((c) => c.args.filter((a, i) => c.args[i - 1] === "--state" || a === "release-agent"));
    expect(calls.some((c) => c.args.includes("sess-9") && c.args.includes("--agent-session-id"))).toBe(true);
    expect(calls.some((c) => c.args[1] === "release-agent")).toBe(true);
    expect(calls.at(-1)?.args[1]).toBe("release-agent");
    expect(states.flat()).toContain("working");
    expect(states.flat()).toContain("blocked");
    expect(calls.some((c) => c.args.includes("waiting for approval"))).toBe(true);
    expect(calls.every((c) => c.bin === "/opt/herdr/herdr")).toBe(true);
  });

  test("keeps only the latest report while one is in flight", async () => {
    let releaseFirst: () => void = () => {};
    const first = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const finished: string[][] = [];
    const r = createHerdrReporter({
      env: herdrEnv,
      now: () => 1,
      allowInTests: true,
      resumeSupported: true,
      send: async (_bin, args) => {
        if (finished.length === 0) await first;
        finished.push(args);
      },
    });
    await Promise.resolve();
    r!.handle("agent_start");
    r!.handle("agent_settled");
    r!.handle("agent_start");
    releaseFirst();
    await r!.flush();
    const reportedStates = finished.map((args) => args[args.indexOf("--state") + 1]);
    expect(reportedStates[0]).toBe("idle");
    expect(reportedStates.at(-1)).toBe("working");
    expect(finished).toHaveLength(2);
  });

  test("Herdr 0.9.1 never sends -- resume args, even after a session id", async () => {
    const calls: string[][] = [];
    const r = createHerdrReporter({
      env: herdrEnv,
      now: () => 10,
      allowInTests: true,
      resumeSupported: false,
      send: async (_bin, args) => {
        calls.push(args);
      },
    });
    await r!.flush();
    r!.setSession("sess-9");
    r!.handle("agent_start");
    await r!.flush();
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((args) => !args.includes("--") && !args.includes("--agent-session-id"))).toBe(true);
    expect(calls.some((args) => args.includes("working"))).toBe(true);
  });

  test("a --version probe of 0.9.5 enables resume on a later report", async () => {
    const calls: string[][] = [];
    const r = createHerdrReporter({
      env: herdrEnv,
      now: () => 20,
      allowInTests: true,
      readVersion: async () => "herdr 0.9.5",
      send: async (_bin, args) => {
        calls.push(args);
      },
    });
    await r!.flush();
    expect(calls[0]?.includes("--")).toBe(false);
    await Bun.sleep(0);
    await r!.flush();
    expect(calls.some((args) => args.includes("--yes") && args.includes("free-pi-cli@latest"))).toBe(true);
  });

  test("the --version probe waits for stdout to drain (close, not exit)", async () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill() {} });
    const spawnImpl = (() => child) as unknown as typeof import("node:child_process").spawn;
    const version = readHerdrVersion("/opt/herdr/herdr", { spawnImpl });
    child.emit("exit", 0);
    child.stdout.end("herdr 0.9.5\n");
    await once(child.stdout, "end");
    child.emit("close", 0);
    expect(await version).toBe("herdr 0.9.5");
  });

  test("a throwing send does not throw out to the session", async () => {
    const r = createHerdrReporter({
      env: herdrEnv,
      allowInTests: true,
      resumeSupported: true,
      send: async () => {
        throw new Error("herdr down");
      },
    });
    await expect(r!.flush()).resolves.toBeUndefined();
    r!.handle("agent_start");
    await expect(r!.flush()).resolves.toBeUndefined();
    await expect(r!.release()).resolves.toBeUndefined();
  });
});

function runFactory(ext: ReturnType<typeof createHerdrExtension>, pi: ExtensionAPI): void {
  (ext as { factory: (pi: ExtensionAPI) => void }).factory(pi);
}

describe("extension factory", () => {
  test("registers nothing outside Herdr", () => {
    const names: string[] = [];
    runFactory(createHerdrExtension({ env: {}, allowInTests: true }), {
      on: (name: string) => {
        names.push(name);
      },
    } as unknown as ExtensionAPI);
    expect(names).toEqual([]);
  });

  test("registers lifecycle hooks inside Herdr and reports through them", async () => {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const calls: string[][] = [];
    runFactory(createHerdrExtension({
      env: herdrEnv,
      now: () => 5,
      allowInTests: true,
      resumeSupported: true,
      send: async (_bin, args) => {
        calls.push(args);
      },
    }), {
      on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => {
        handlers.set(name, handler);
      },
    } as unknown as ExtensionAPI);
    expect([...handlers.keys()].sort()).toEqual([
      "agent_settled",
      "agent_start",
      "session_before_compact",
      "session_compact",
      "session_compact_failed",
      "session_shutdown",
      "session_start",
    ].sort());
    await Bun.sleep(0);
    const ctx = {
      ui: {
        confirm: async () => true,
        select: async () => "a",
      },
      sessionManager: { getSessionId: () => "sid-1", getSessionFile: () => "/tmp/sid-1.jsonl" },
    };
    await handlers.get("session_start")!({}, {
      ui: ctx.ui,
      sessionManager: { getSessionId: () => "sid-1", getSessionFile: () => undefined },
    });
    await Bun.sleep(0);
    expect(calls.some((a) => a.includes("--session") && a.includes("sid-1"))).toBe(false);
    await handlers.get("agent_start")!({}, ctx);
    await Bun.sleep(0);
    const confirmP = ctx.ui.confirm();
    await Bun.sleep(0);
    await confirmP;
    await Bun.sleep(0);
    await handlers.get("agent_settled")!({}, ctx);
    await handlers.get("session_shutdown")!({}, ctx);
    await Bun.sleep(0);
    expect(calls.some((a) => a.includes("sid-1") && a.includes("--session") && a.includes("--yes"))).toBe(true);
    expect(calls.some((a) => a.includes("working"))).toBe(true);
    expect(calls.some((a) => a.includes("blocked") && a.includes("waiting for approval"))).toBe(true);
    expect(calls.some((a) => a[1] === "release-agent")).toBe(true);
  });
});

describe("persistedSessionId", () => {
  test("needs a session file; an allocated id alone is not restorable", () => {
    expect(persistedSessionId({ sessionManager: { getSessionId: () => "sid-1" } })).toBeUndefined();
    expect(
      persistedSessionId({ sessionManager: { getSessionId: () => "sid-1", getSessionFile: () => undefined } }),
    ).toBeUndefined();
    expect(
      persistedSessionId({
        sessionManager: { getSessionId: () => "sid-1", getSessionFile: () => "/tmp/sid-1.jsonl" },
      }),
    ).toBe("sid-1");
  });
});

describe("wrapUiForBlocked", () => {
  test("confirm/select/input/custom report blocked then unblocked even when they throw", async () => {
    const events: string[] = [];
    const reporter = {
      handle: (event: { type?: string } | string) => {
        events.push(typeof event === "string" ? event : event.type ?? "");
      },
    };
    const ui = {
      confirm: async () => {
        throw new Error("nope");
      },
      select: async () => "x",
    };
    wrapUiForBlocked(ui, reporter as never);
    await expect(ui.confirm()).rejects.toThrow("nope");
    expect(await ui.select()).toBe("x");
    expect(events).toEqual(["blocked", "unblocked", "blocked", "unblocked"]);
  });
});

describe("spawnHerdrCli", () => {
  test.skipIf(process.platform === "win32")("runs a fake binary with the guide argv", async () => {
    const dir = mkdtempSync(join(tmpdir(), "free-pi-herdr-bin-"));
    const out = join(dir, "out.json");
    // A POSIX stub, not bun: macOS CI cannot start bun under HERDR_TIMEOUT_MS.
    const bin = join(dir, "herdr");
    writeFileSync(
      bin,
      `#!/bin/sh
{
  printf '['
  first=1
  for a in "$@"; do
    if [ "$first" = 1 ]; then first=0; else printf ','; fi
    printf '"%s"' "$a"
  done
  printf ']'
} > ${JSON.stringify(out)}
`,
    );
    chmodSync(bin, 0o755);
    await spawnHerdrCli(bin, ["pane", "report-agent", "w1:p1", "--source", "free-pi"]);
    const written = JSON.parse(await Bun.file(out).text()) as string[];
    expect(written).toEqual(["pane", "report-agent", "w1:p1", "--source", "free-pi"]);
  });

  test("kills a child that never exits and does not hang past the timeout", async () => {
    let killed = 0;
    const spawnImpl = (() => {
      const child = {
        unref() {},
        kill() {
          killed += 1;
        },
        on() {
          return child;
        },
      };
      return child;
    }) as unknown as typeof import("node:child_process").spawn;
    const started = Date.now();
    await spawnHerdrCli("/opt/herdr/herdr", ["pane"], { timeoutMs: 50, spawnImpl });
    expect(killed).toBe(1);
    expect(Date.now() - started).toBeLessThan(500);
    expect(HERDR_TIMEOUT_MS).toBe(500);
  });

  test("a missing binary resolves instead of throwing", async () => {
    await expect(spawnHerdrCli(join(tmpdir(), "no-such-herdr-binary"), ["pane", "report-agent", "w1:p1"])).resolves.toBeUndefined();
  });
});

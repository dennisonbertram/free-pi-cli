import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { OutputRingBuffer } from "../src/bg-shell";
import { decideToolCall, createClassifier } from "../src/hive-guard";
import { ALLOWED_TOOL_NAMES } from "../src/pi-launch";
import type { ShellSandbox, TakenRun } from "../src/shell-sandbox";
import { createToolAliasesExtension } from "../src/tool-aliases";
import { createToolGuardExtension, credentialAccessReason } from "../src/tool-guard";

const posixTest = process.platform === "win32" ? test.skip : test;
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await Bun.sleep(25);
  }
  throw new Error("Timed out waiting for condition");
}

function setupAliases(opts: Parameters<typeof createToolAliasesExtension>[0] = {}, settings: Record<string, unknown> = {}) {
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
  const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => Promise<unknown> | unknown>>();
  const statuses: Array<{ key: string; text: string | undefined }> = [];
  const notes: Array<{ message: string; type?: string }> = [];

  const pi = {
    registerTool: (t: any) => {
      tools[t.name] = t;
    },
    registerCommand: (name: string, def: any) => {
      commands[name] = def;
    },
    getSettings: () => settings,
    on: (name: string, h: (e: unknown, ctx: unknown) => unknown) => {
      const list = handlers.get(name) ?? [];
      list.push(h);
      handlers.set(name, list);
    },
  };

  (createToolAliasesExtension(opts) as { factory: (p: never) => void }).factory(pi as never);

  const cwd = tempDir("bg-shell-cwd-");
  const ctx = {
    cwd,
    model: undefined,
    sessionManager: { getSessionId: () => "bg-sess", getSessionFile: () => undefined },
    ui: {
      setStatus: (key: string, text: string | undefined) => statuses.push({ key, text }),
      notify: (message: string, type?: string) => notes.push({ message, type }),
    },
  };

  const emit = async (name: string, event: unknown = {}) => {
    for (const h of handlers.get(name) ?? []) {
      await h(event, ctx);
    }
  };

  cleanups.push(async () => {
    await emit("session_shutdown");
  });

  return { tools, commands, handlers, statuses, notes, ctx, cwd, emit };
}

describe("OutputRingBuffer", () => {
  test("bounds memory to maxBytes and tracks droppedBytes / truncatedBefore", () => {
    const buf = new OutputRingBuffer(20);
    buf.append("0123456789"); // 10
    buf.append("abcdefghij"); // 20
    buf.append("KLMNOPQRST"); // 30 -> drops first 10

    expect(buf.totalBytes).toBe(30);
    expect(buf.bufferedBytes).toBe(20);
    expect(buf.droppedBytes).toBe(10);

    const r0 = buf.readFrom(0);
    expect(r0.truncatedBefore).toBe(true);
    expect(r0.droppedBytes).toBe(10);
    expect(r0.text).toBe("abcdefghijKLMNOPQRST");
    expect(r0.nextOffset).toBe(30);
    expect(r0.hasMore).toBe(false);

    const r1 = buf.readFrom(25);
    expect(r1.truncatedBefore).toBe(false);
    expect(r1.text).toBe("PQRST");
    expect(r1.nextOffset).toBe(30);
  });

  test("handles single chunk larger than maxBytes and preserves valid UTF-8 boundaries", () => {
    const buf = new OutputRingBuffer(8);
    // 'é' is 2 bytes (0xC3 0xA9), '🚀' is 4 bytes
    buf.append("aaaaé🚀bbbb"); // 4 + 2 + 4 + 4 = 14 bytes
    expect(buf.bufferedBytes).toBeLessThanOrEqual(8);
    const r = buf.readFrom(0);
    expect(r.text).not.toContain("\uFFFD");
    expect(r.text.endsWith("bbbb")).toBe(true);
  });

  test("supports pagination with maxReturnBytes and tailLines", () => {
    const buf = new OutputRingBuffer(1024);
    buf.append("line1\nline2\nline3\nline4\n");
    const page1 = buf.readFrom(0, 12);
    expect(page1.text).toBe("line1\nline2\n");
    expect(page1.hasMore).toBe(true);
    const page2 = buf.readFrom(page1.nextOffset, 12);
    expect(page2.text).toBe("line3\nline4\n");
    expect(page2.hasMore).toBe(false);

    const tail = buf.tailLines(2);
    expect(tail.text).toBe("line3\nline4");
  });
});

describe("background shell tools & lifecycle", () => {
  posixTest("starts a background command, reads incremental output, lists, and stops process group", async () => {
    const { tools, statuses, ctx } = setupAliases({ bgOptions: { stopGraceMs: 150 } });
    await tools.bash;
    const pidFile = join(ctx.cwd, "child.pid");

    // Spawn a shell that starts a child sleep process and prints markers
    const startRes = await tools.bash.execute(
      "call-bg-1",
      {
        command: `sleep 60 & echo $! > "${pidFile}"; echo "READY_LINE"; wait`,
        background: true,
      },
      undefined,
      undefined,
      ctx,
    );

    expect(startRes.details.jobId).toBe("bg-1");
    expect(startRes.details.background).toBe(true);
    expect(startRes.details.status).toBe("running");
    expect(startRes.content[0].text).toContain("Started background job bg-1");
    expect(statuses.at(-1)).toEqual({ key: "bg-jobs", text: "bg: 1 running (/jobs)" });

    let firstText = "";
    // Wait for READY_LINE via bg_output
    for (let i = 0; i < 40; i++) {
      const out = await tools.bg_output.execute("call-o", { job_id: "bg-1", offset: 0 }, undefined, undefined, ctx);
      firstText = out.content[0].text;
      if (firstText.includes("READY_LINE")) break;
      await Bun.sleep(30);
    }
    expect(firstText).toContain("READY_LINE");

    // Incremental read consumes unread output, then subsequent read reports no new output
    const inc1 = await tools.bg_output.execute("call-o1", { job_id: "bg-1" }, undefined, undefined, ctx);
    expect(inc1.content[0].text).toContain("READY_LINE");
    const inc2 = await tools.bg_output.execute("call-o2", { job_id: "bg-1" }, undefined, undefined, ctx);
    expect(inc2.content[0].text).toContain("(no new output)");

    // bg_list shows the running job
    const listRes = await tools.bg_list.execute("call-l", {}, undefined, undefined, ctx);
    expect(listRes.content[0].text).toContain("bg-1");
    expect(listRes.content[0].text).toContain("running");

    // Wait for child.pid to be written so we can verify the entire process group is killed
    let childPid = 0;
    await waitUntil(() => {
      try {
        const raw = require("node:fs").readFileSync(pidFile, "utf8").trim();
        childPid = Number(raw);
        return Number.isInteger(childPid) && childPid > 0;
      } catch {
        return false;
      }
    });
    expect(isPidAlive(childPid)).toBe(true);

    // Stop the job
    const stopRes = await tools.bg_stop.execute("call-s", { job_id: "bg-1" }, undefined, undefined, ctx);
    expect(stopRes.details.status).toBe("stopped");
    expect(stopRes.content[0].text).toContain("Stopped background job bg-1");
    expect(statuses.at(-1)).toEqual({ key: "bg-jobs", text: undefined });

    await waitUntil(() => !isPidAlive(childPid));
    expect(isPidAlive(childPid)).toBe(false);
  });

  posixTest("captures natural exit code and notifies status update", async () => {
    const { tools, statuses, ctx } = setupAliases();
    await tools.bash.execute("call-bg-exit", { command: "echo done-ok; exit 7", background: true }, undefined, undefined, ctx);

    let out: any;
    await waitUntil(() => true);
    for (let i = 0; i < 40; i++) {
      out = await tools.bg_output.execute("o", { job_id: "bg-1", offset: 0 }, undefined, undefined, ctx);
      if (out.details.status === "exited") break;
      await Bun.sleep(25);
    }
    expect(out.details.status).toBe("exited");
    expect(out.details.exitCode).toBe(7);
    expect(out.content[0].text).toContain("exited (code 7)");
    expect(out.content[0].text).toContain("done-ok");
    expect(statuses.at(-1)).toEqual({ key: "bg-jobs", text: undefined });
  });

  posixTest("bounds noisy output in ring buffer without OOM and reports truncation", async () => {
    const { tools, ctx } = setupAliases({ bgOptions: { maxBufferBytes: 256, maxOutputReturnBytes: 128 } });
    // Emit ~4 KB of numbered lines
    await tools.bash.execute(
      "call-noisy",
      { command: 'i=0; while [ $i -lt 200 ]; do echo "line-$i-padding-0123456789"; i=$((i+1)); done', background: true },
      undefined,
      undefined,
      ctx,
    );

    let out: any;
    for (let i = 0; i < 60; i++) {
      out = await tools.bg_output.execute("o", { job_id: "bg-1", offset: 0 }, undefined, undefined, ctx);
      if (out.details.status === "exited") break;
      await Bun.sleep(25);
    }
    expect(out.details.status).toBe("exited");
    expect(out.details.totalBytes).toBeGreaterThan(2000);
    expect(out.details.droppedBytes).toBeGreaterThan(1500);
    expect(out.content[0].text).toContain("older output truncated");

    const tail = await tools.bg_output.execute("o-tail", { job_id: "bg-1", tail_lines: 3 }, undefined, undefined, ctx);
    expect(tail.content[0].text).toContain("line-199");
  });

  posixTest("enforces maxConcurrentJobs limit", async () => {
    const { tools, ctx } = setupAliases({ bgOptions: { maxConcurrentJobs: 2, stopGraceMs: 100 } });
    await tools.bash.execute("c1", { command: "sleep 30", background: true }, undefined, undefined, ctx);
    await tools.bash.execute("c2", { command: "sleep 30", background: true }, undefined, undefined, ctx);
    await expect(tools.bash.execute("c3", { command: "sleep 30", background: true }, undefined, undefined, ctx)).rejects.toThrow(
      /Too many background jobs running/,
    );
  });

  posixTest("terminates all running jobs and child process groups on session_shutdown", async () => {
    const { tools, ctx, emit } = setupAliases({ bgOptions: { stopGraceMs: 100 } });
    const pidFile = join(ctx.cwd, "orphan-check.pid");

    const startRes = await tools.bash.execute(
      "c-shut",
      { command: `sleep 60 & echo $! > "${pidFile}"; wait`, background: true },
      undefined,
      undefined,
      ctx,
    );
    const parentPid = startRes.details.pid as number;

    let childPid = 0;
    await waitUntil(() => {
      try {
        childPid = Number(require("node:fs").readFileSync(pidFile, "utf8").trim());
        return Number.isInteger(childPid) && childPid > 0;
      } catch {
        return false;
      }
    });

    await emit("session_shutdown");

    await waitUntil(() => !isPidAlive(parentPid) && !isPidAlive(childPid));
    expect(isPidAlive(parentPid)).toBe(false);
    expect(isPidAlive(childPid)).toBe(false);
    const listRes = await tools.bg_list.execute("l", {}, undefined, undefined, ctx);
    expect(listRes.details.runningCount).toBe(0);
    expect(listRes.details.jobs[0].status).toBe("stopped");
  });

  test("/jobs command lists, inspects, stops, and clears jobs", async () => {
    const { tools, commands, notes, ctx } = setupAliases({ bgOptions: { stopGraceMs: 100 } });
    expect(commands.jobs).toBeDefined();

    await commands.jobs.handler("", ctx);
    expect(notes.at(-1)?.message).toContain("No background jobs");

    if (process.platform === "win32") return;

    await tools.bash.execute("c1", { command: "echo hi-jobs; sleep 30", background: true }, undefined, undefined, ctx);
    for (let i = 0; i < 40; i++) {
      await commands.jobs.handler("output bg-1", ctx);
      if (notes.at(-1)?.message.includes("hi-jobs")) break;
      await Bun.sleep(25);
    }
    expect(notes.at(-1)?.message).toContain("hi-jobs");

    await commands.jobs.handler("", ctx);
    expect(notes.at(-1)?.message).toContain("bg-1");
    expect(notes.at(-1)?.message).toContain("running");

    await commands.jobs.handler("stop all", ctx);
    expect(notes.at(-1)?.message).toContain("Stopped 1 background job");

    await commands.jobs.handler("clear", ctx);
    expect(notes.at(-1)?.message).toContain("Cleared 1 finished background job");
  });
});

describe("security: sandbox and tool-guard enforcement for background shell", () => {
  posixTest("sandboxed background command defers taken.finish() until job stops or exits", async () => {
    let finished = 0;
    const hookCalls: string[] = [];
    const taken: TakenRun = {
      mode: "sandboxed",
      shell: "/bin/bash",
      hook: (c) => {
        hookCalls.push(c.command);
        return { ...c, command: `echo HOOKED_BG; ${c.command}` };
      },
      finish: () => {
        finished++;
      },
    };
    const sandbox = {
      enabled: true,
      capability: () => ({ supported: true }),
      prepare: () => ({ ready: true }),
      mark: () => undefined,
      discard: () => undefined,
      take: () => taken,
    } as unknown as ShellSandbox;

    const { tools, ctx } = setupAliases({ sandbox, bgOptions: { stopGraceMs: 100 } });
    await tools.bash.execute("call-sbx", { command: "sleep 30", background: true }, undefined, undefined, ctx);

    expect(hookCalls).toEqual(["sleep 30"]);
    // Critically, finish() MUST NOT have run while the sandboxed background job is alive!
    expect(finished).toBe(0);

    await tools.bg_stop.execute("call-stop", { job_id: "bg-1" }, undefined, undefined, ctx);
    expect(finished).toBe(1);
  });

  test("sandbox enabled with mode 'none' refuses background bash just like foreground", async () => {
    const sandbox = {
      enabled: true,
      capability: () => ({ supported: true }),
      prepare: () => ({ ready: true }),
      mark: () => undefined,
      discard: () => undefined,
      take: () => ({ mode: "none" }),
    } as unknown as ShellSandbox;

    const { tools, ctx } = setupAliases({ sandbox });
    await expect(tools.bash.execute("call-none", { command: "echo nope", background: true }, undefined, undefined, ctx)).rejects.toThrow(
      /no approval was recorded/,
    );
  });

  test("tool-guard blocks credential access on background bash and redacts secrets from bg_output", async () => {
    const agentDir = tempDir("bg-guard-agent-");
    const secret = "sk-super-secret-token-1234567890";
    writeFileSync(join(agentDir, "credentials.json"), JSON.stringify({ token: secret }));

    expect(
      credentialAccessReason(agentDir, "bash", { command: `cat ${join(agentDir, "credentials.json")}`, background: true }, { cwd: tempDir("bg-proj-") }),
    ).toBeDefined();

    const handlers = new Map<string, Array<(e: unknown, ctx: unknown) => Promise<unknown> | unknown>>();
    const pi = {
      on: (name: string, h: (e: unknown, ctx: unknown) => unknown) => {
        const list = handlers.get(name) ?? [];
        list.push(h);
        handlers.set(name, list);
      },
    };
    (createToolGuardExtension({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      allowedTools: ALLOWED_TOOL_NAMES,
      agentDir,
    }) as { factory: (p: never) => void }).factory(pi as never);

    // tool_call allows bg_output, bg_stop, bg_list
    const onCall = handlers.get("tool_call")![0]!;
    for (const toolName of ["bg_output", "bg_stop", "bg_list"]) {
      const res = (await onCall({ type: "tool_call", toolCallId: "t1", toolName, input: {} }, { cwd: process.cwd() })) as
        | ToolCallEventResult
        | undefined;
      expect(res).toBeUndefined();
    }

    // tool_result redacts secrets and credential paths from bg_output
    const onResult = handlers.get("tool_result")![0]!;
    const filtered = (await onResult(
      {
        type: "tool_result",
        toolName: "bg_output",
        content: [{ type: "text", text: `found ${join(agentDir, "credentials.json")}\ntoken=${secret}\nnormal line` }],
        structuredContent: { output: `token=${secret}`, exit_code: null },
      },
      {},
    )) as { content: Array<{ text: string }>; structuredContent?: unknown };

    expect(filtered.content[0]!.text).not.toContain(secret);
    expect(filtered.content[0]!.text).not.toContain("credentials.json");
    expect(filtered.content[0]!.text).toContain("normal line");
    expect(filtered.structuredContent).toBeUndefined();
  });

  test("hive-guard asks host before running bg_output, bg_stop, bg_list or background bash", async () => {
    const classify = createClassifier({
      baseUrl: "https://api.test",
      getToken: () => "jwt",
      fetchImpl: (async () => Response.json({ decision: "allow", reason: "p=0.10" })) as unknown as typeof fetch,
    });
    const cwd = tempDir("bg-hive-cwd-");
    mkdirSync(cwd, { recursive: true });

    for (const name of ["bg_output", "bg_stop", "bg_list"]) {
      const d = await decideToolCall({ toolName: name, input: { job_id: "bg-1" } }, { cwd, knownTools: ALLOWED_TOOL_NAMES, classify });
      expect(d.action).toBe("ask");
    }
    const bashBg = await decideToolCall(
      { toolName: "bash", input: { command: "npm run dev", background: true } },
      { cwd, knownTools: ALLOWED_TOOL_NAMES, classify },
    );
    expect(bashBg.action).toBe("ask");
    const bashDeny = await decideToolCall(
      { toolName: "bash", input: { command: "sudo rm -rf /", background: true } },
      { cwd, knownTools: ALLOWED_TOOL_NAMES, classify },
    );
    expect(bashDeny.action).toBe("deny");
  });
});

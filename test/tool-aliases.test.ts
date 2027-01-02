import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ShellSandbox, TakenRun } from "../src/shell-sandbox";
import { aliasArgs, createToolAliasesExtension, normalizeShellPath } from "../src/tool-aliases";
import type { ShellKind } from "../src/windows-shell";

describe("tool argument aliases", () => {
  const bash = (a: unknown) => aliasArgs(a, "command", ["cmd"]);
  const read = (a: unknown) => aliasArgs(a, "path", ["file", "file_path"]);

  test("bash: cmd becomes command", () => {
    expect(bash({ cmd: "ls" })).toEqual({ command: "ls" });
  });
  test("bash: an existing command wins and is untouched", () => {
    const a = { command: "a", cmd: "b" };
    expect(bash(a)).toBe(a);
  });
  test("unrelated keys are untouched", () => {
    expect(bash({ cmd: "ls", timeout: 5 })).toEqual({ command: "ls", timeout: 5 });
    const a = { timeout: 5 };
    expect(bash(a)).toBe(a);
  });
  test("read: file and file_path become path", () => {
    expect(read({ file: "a" })).toEqual({ path: "a" });
    expect(read({ file_path: "a", limit: 3 })).toEqual({ path: "a", limit: 3 });
  });
  test("non-objects pass through", () => {
    expect(bash(undefined)).toBeUndefined();
  });
});

describe("session settings reach the re-registered tools", () => {
  function register(settings: Record<string, unknown>) {
    const tools: Record<string, any> = {};
    let calls = 0;
    const pi = {
      registerTool: (t: any) => (tools[t.name] = t),
      getSettings: () => {
        calls++;
        return settings;
      },
      on: () => {},
    };
    (createToolAliasesExtension() as { factory: (p: never) => void }).factory(pi as never);
    return { tools, calls: () => calls };
  }

  test("settings are read at call time, not in the factory", async () => {
    const { tools, calls } = register({ shellCommandPrefix: "echo PFX_MARK" });
    expect(calls()).toBe(0);
    const res = await tools.bash.execute("id", { command: "echo body" }, undefined, undefined, {
      cwd: process.cwd(),
      model: undefined,
      sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined },
    });
    expect(calls()).toBeGreaterThan(0);
    const text = JSON.stringify(res.content);
    expect(text).toContain("PFX_MARK");
    expect(text).toContain("body");
  });

  test("read of an image on a text-only model names the look_at_image fallback (#30)", async () => {
    const { tools } = register({});
    const dir = mkdtempSync(join(tmpdir(), "tool-aliases-read-"));
    // 1x1 transparent PNG.
    writeFileSync(join(dir, "a.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64"));
    const ctxFor = (input: string[]) => ({
      cwd: dir,
      model: { input },
      sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined },
    });
    const textOnly = await tools.read.execute("id", { path: "a.png" }, undefined, undefined, ctxFor(["text"]));
    const textOnlyJson = JSON.stringify(textOnly.content);
    expect(textOnlyJson).toContain("look_at_image");
    expect(textOnlyJson).toContain("a.png");
    const vision = await tools.read.execute("id", { path: "a.png" }, undefined, undefined, ctxFor(["text", "image"]));
    expect(JSON.stringify(vision.content)).not.toContain("look_at_image with path");
  });
});

describe("normalizeShellPath (mirrors pi's normalizePath for shellPath)", () => {
  test("expands ~ and ~/x", () => {
    expect(normalizeShellPath("~", "linux", "/home/u")).toBe("/home/u");
    expect(normalizeShellPath("~/x", "linux", "/home/u")).toBe(join("/home/u", "x"));
  });
  test("file:// URLs become paths", () => {
    // A URL built from a real absolute path, so the case also holds on Windows.
    const abs = join(tmpdir(), "bash");
    expect(normalizeShellPath(pathToFileURL(abs).href, process.platform, "/h")).toBe(abs);
  });
  test("win32 converts Git Bash, WSL and Cygwin drive paths", () => {
    expect(normalizeShellPath("/c/Program Files/Git/bin/bash.exe", "win32", "C:\\h")).toBe(
      "C:\\Program Files\\Git\\bin\\bash.exe",
    );
    expect(normalizeShellPath("/mnt/d/x", "win32", "C:\\h")).toBe("D:\\x");
    expect(normalizeShellPath("/cygdrive/e", "win32", "C:\\h")).toBe("E:\\");
  });
  test("win32 leaves UNC and backslash paths alone; other platforms keep drive-looking paths", () => {
    expect(normalizeShellPath("//server/share", "win32", "C:\\h")).toBe("//server/share");
    expect(normalizeShellPath("/c/x", "linux", "/h")).toBe("/c/x");
  });
  test("win32 expands ~\\", () => {
    expect(normalizeShellPath("~\\x", "win32", "C:\\h")).toBe(join("C:\\h", "x"));
  });
});

// These run /bin/bash and a #! script, so they are POSIX-only; the refusal test below needs no shell and runs everywhere.
const posixTest = process.platform === "win32" ? test.skip : test;

describe("bash and the hive shell sandbox", () => {
  const dir = mkdtempSync(join(tmpdir(), "tool-aliases-sbx-"));
  const ctx = { cwd: dir, model: undefined, sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined } };
  // A shell that announces itself, then runs the command with bash.
  const settingsShell = join(dir, "settings-shell.sh");
  writeFileSync(settingsShell, '#!/bin/bash\necho SETTINGS-SHELL\nexec /bin/bash "$@"\n');
  chmodSync(settingsShell, 0o755);

  function bashWith(enabled: boolean, taken: TakenRun) {
    const takes: string[] = [];
    const sandbox = {
      enabled,
      capability: () => ({ supported: true }),
      prepare: () => ({ ready: true }),
      mark: () => undefined,
      discard: () => undefined,
      take: (id: string) => {
        takes.push(id);
        return taken;
      },
    } as unknown as ShellSandbox;
    const tools: Record<string, any> = {};
    const pi = { registerTool: (t: any) => (tools[t.name] = t), getSettings: () => ({ shellPath: settingsShell }), on: () => {} };
    (createToolAliasesExtension({ sandbox }) as { factory: (p: never) => void }).factory(pi as never);
    return { bash: tools.bash, takes };
  }
  const run = (b: any, command: string) => b.execute("call-1", { command }, undefined, undefined, ctx);

  posixTest("sandboxed: the sandbox's shell and spawn hook run the command, and finish() is called afterwards", async () => {
    let finished = 0;
    const hook = (c: { command: string; cwd: string; env: NodeJS.ProcessEnv }) => ({ ...c, command: `echo VIA-HOOK; ${c.command}` });
    const { bash, takes } = bashWith(true, { mode: "sandboxed", shell: "/bin/bash", hook, finish: () => void finished++ });
    const text = JSON.stringify((await run(bash, "echo BODY")).content);
    expect(takes).toEqual(["call-1"]);
    expect(text).toContain("VIA-HOOK");
    expect(text).toContain("BODY");
    expect(text).not.toContain("SETTINGS-SHELL"); // the settings shellPath is not used for a sandboxed call
    expect(finished).toBe(1);
  });

  posixTest("sandboxed: finish() still runs when the command fails to start", async () => {
    let finished = 0;
    const hook = () => {
      throw new Error("spawn refused");
    };
    const { bash } = bashWith(true, { mode: "sandboxed", shell: "/bin/bash", hook, finish: () => void finished++ });
    await expect(run(bash, "echo BODY")).rejects.toThrow("spawn refused");
    expect(finished).toBe(1);
  });

  posixTest("unsandboxed: runs plainly with the settings shellPath", async () => {
    const { bash } = bashWith(true, { mode: "unsandboxed" });
    const text = JSON.stringify((await run(bash, "echo BODY")).content);
    expect(text).toContain("SETTINGS-SHELL");
    expect(text).toContain("BODY");
  });

  test("no recorded mode while the sandbox is enabled: the call fails and nothing runs", async () => {
    const marker = join(dir, "must-not-exist");
    const { bash } = bashWith(true, { mode: "none" });
    await expect(run(bash, `touch ${marker}`)).rejects.toThrow(/no approval was recorded/);
    expect(existsSync(marker)).toBe(false);
  });

  posixTest("not enabled (an untainted session): runs plainly and never consults the sandbox", async () => {
    const { bash, takes } = bashWith(false, { mode: "none" });
    const text = JSON.stringify((await run(bash, "echo BODY")).content);
    expect(text).toContain("BODY");
    expect(text).toContain("SETTINGS-SHELL");
    expect(takes).toEqual([]);
  });
});

// pi's `!command` prompt input goes through session.executeBash, not the bash tool, so it never
// saw the PowerShell routing the tool has on a Windows box without bash. The extension answers
// pi's user_bash event with the same operations there.
describe("the ! prompt command (user_bash)", () => {
  function handler(shell: ShellKind, settings: Record<string, unknown> = {}) {
    const handlers = new Map<string, (e: unknown) => unknown>();
    const pi = {
      registerTool: () => {},
      getSettings: () => settings,
      on: (name: string, h: (e: unknown) => unknown) => handlers.set(name, h),
    };
    (createToolAliasesExtension({ shell }) as { factory: (p: never) => void }).factory(pi as never);
    return handlers.get("user_bash")!;
  }
  const event = { type: "user_bash", command: "dir", excludeFromContext: false, cwd: "C:\\" };

  test("Windows without bash: ! runs through the same PowerShell operations as the bash tool", () => {
    const res = handler("powershell")(event) as { operations?: { exec?: unknown } } | undefined;
    expect(res?.operations?.exec).toBeTypeOf("function");
  });

  test("a settings shellPath still wins", () => {
    expect(handler("powershell", { shellPath: "C:\\bash\\bash.exe" })(event)).toBeUndefined();
  });

  test("everywhere else ! keeps pi's own bash routing", () => {
    expect(handler("posix")(event)).toBeUndefined();
    expect(handler("bash")(event)).toBeUndefined();
    expect(handler("none")(event)).toBeUndefined();
  });
});

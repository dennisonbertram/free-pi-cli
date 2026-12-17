import { describe, expect, test } from "bun:test";
import type { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { createRealSpawn } from "../src/real-spawn";

type SpawnSyncOptions = { timeout: number; encoding: string; shell: boolean; windowsHide: boolean; cwd: string; env: NodeJS.ProcessEnv };
const cwd = homedir();
const env = { PATH: "/usr/bin" };

/** Records every spawnSync call; never launches a real process. */
function spawnSyncRecorder(result: Partial<ReturnType<typeof spawnSync>> = {}) {
  const calls: Array<{ cmd: string; args: string[]; options: SpawnSyncOptions }> = [];
  const impl = ((cmd: string, args: string[], options: SpawnSyncOptions) => {
    calls.push({ cmd, args, options });
    return { status: 0, stdout: "", stderr: "", pid: 1, output: [], signal: null, ...result };
  }) as unknown as typeof spawnSync;
  return { impl, calls };
}

describe("createRealSpawn — the one non-injected spawn in the distro", () => {
  test("forwards the cmd it's given verbatim — self-update passes the running node plus npm-cli.js, so no bare `npm` is ever resolved through PATH (a repo's node_modules/.bin/npm shim cannot win)", () => {
    const { impl, calls } = spawnSyncRecorder();
    createRealSpawn({ spawnSyncImpl: impl })("/opt/node/bin/node", ["/opt/node/lib/node_modules/npm/bin/npm-cli.js", "root", "-g"], { timeout: 10_000, cwd, env });
    expect(calls[0]?.cmd).toBe("/opt/node/bin/node");
    expect(calls[0]?.args).toEqual(["/opt/node/lib/node_modules/npm/bin/npm-cli.js", "root", "-g"]);
  });

  test("no shell on any platform — the cmd is the node executable itself, never npm.cmd, so the Windows .cmd shell workaround is gone for good", () => {
    const { impl, calls } = spawnSyncRecorder();
    createRealSpawn({ spawnSyncImpl: impl })("C:\\node\\node.exe", ["C:\\node\\node_modules\\npm\\bin\\npm-cli.js", "root", "-g"], { timeout: 10_000, cwd, env });
    expect(calls).toEqual([
      {
        cmd: "C:\\node\\node.exe",
        args: ["C:\\node\\node_modules\\npm\\bin\\npm-cli.js", "root", "-g"],
        options: { timeout: 10_000, encoding: "utf8", shell: false, windowsHide: true, cwd, env },
      },
    ]);
  });

  test("forwards the updater’s working directory and sanitized environment", () => {
    const { impl, calls } = spawnSyncRecorder();
    createRealSpawn({ spawnSyncImpl: impl })("/usr/bin/node", ["/usr/lib/node_modules/npm/bin/npm-cli.js", "root", "-g"], { timeout: 10_000, cwd, env });
    expect(calls[0]?.options.cwd).toBe(cwd);
    expect(calls[0]?.options.env).toBe(env);
  });

  test("maps spawnSync's result onto SpawnResult; null stdout becomes ''", () => {
    const { impl } = spawnSyncRecorder({ status: 1, stdout: null as unknown as string });
    const result = createRealSpawn({ spawnSyncImpl: impl })("/usr/bin/node", [], { timeout: 1, cwd, env });
    expect(result).toEqual({ status: 1, stdout: "", error: undefined });
  });

  test("propagates spawnSync's error field so self-update's gates can fall back", () => {
    const err = new Error("spawnSync EINVAL");
    const { impl } = spawnSyncRecorder({ error: err });
    const result = createRealSpawn({ spawnSyncImpl: impl })("/usr/bin/node", [], { timeout: 1, cwd, env });
    expect(result.error).toBe(err);
  });
});

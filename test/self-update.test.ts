import { describe, expect, test } from "bun:test";
import type { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { createRealSpawn } from "../src/real-spawn";
import { EventEmitter } from "node:events";
import {
  isInsideGlobalRoot,
  isNpxCachePath,
  isNpxRun,
  maybeSelfUpdate,
  recordSelfUpdateFailure,
  selfUpdateFailurePath,
  startBackgroundSelfUpdate,
  type SelfUpdateDeps,
  type SpawnResult,
} from "../src/self-update";

/** Records every spawn call so tests can assert an install was (or was NOT) attempted. */
function spawnRecorder(script: (cmd: string, args: string[]) => SpawnResult) {
  const calls: Array<{ cmd: string; args: string[] }> = [];
  const spawn = (cmd: string, args: string[]): SpawnResult => {
    calls.push({ cmd, args });
    return script(cmd, args);
  };
  return { spawn, calls };
}

// Built with join/sep (not literal "/") because the code under test does a
// path.sep boundary check — on a Windows runner a posix-literal fixture would
// never match and every happy-path test here would fail.
const NPM_ROOT_OK = join(sep, "opt", "homebrew", "lib", "node_modules");
const CLI_REALPATH_GLOBAL = join(NPM_ROOT_OK, "free-pi-cli", "dist", "index.js");

// The trusted node the tests pretend we run as, and the npm-cli.js npm ships
// beside it. npm must be spawned as `execPath <npm-cli.js>` — never as a bare
// "npm" resolved through PATH, where a repo's node_modules/.bin/npm shim wins.
const FAKE_NODE_ROOT = join(sep, "fake", "node");
const win = process.platform === "win32";
const FAKE_EXEC = win ? join(FAKE_NODE_ROOT, "node.exe") : join(FAKE_NODE_ROOT, "bin", "node");
const FAKE_NPM_CLI = join(win ? FAKE_NODE_ROOT : join(FAKE_NODE_ROOT, "lib"), "node_modules", "npm", "bin", "npm-cli.js");
const FAKE_NODE_LAYOUT = (p: string) => p.startsWith(FAKE_NODE_ROOT);

function happyPathSpawn(): (cmd: string, args: string[]) => SpawnResult {
  return (_cmd, args) => {
    // args[0] is the resolved npm-cli.js path; the npm argv starts at args[1].
    if (args[1] === "root") return { status: 0, stdout: `${NPM_ROOT_OK}\n` };
    if (args[1] === "install") return { status: 0, stdout: "" };
    return { status: 1, stdout: "" };
  };
}

function baseDeps(overrides: Partial<SelfUpdateDeps> = {}): SelfUpdateDeps {
  const { spawn } = spawnRecorder(happyPathSpawn());
  return {
    env: {},
    autoUpdateEnabled: () => true,
    spawn,
    cliRealpath: CLI_REALPATH_GLOBAL,
    log: () => {},
    execPath: FAKE_EXEC,
    platform: process.platform,
    exists: FAKE_NODE_LAYOUT,
    // A fixed running version keeps the strictly-newer gate deterministic —
    // the real CLI_VERSION moves with every release.
    cliVersion: "0.2.0",
    // A fresh scratch state dir per call keeps the backoff record out of the real ~/.free-pi.
    stateDir: mkdtempSync(join(tmpdir(), "fp-su-state-")),
    ...overrides,
  };
}

describe("maybeSelfUpdate — every gate falls back with NO install spawn", () => {
  test("FREEPI_NO_AUTO_UPDATE env present -> fallback, no spawn at all", async () => {
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    const outcome = await maybeSelfUpdate("notice", "0.3.0", baseDeps({ spawn, env: { FREEPI_NO_AUTO_UPDATE: "1" } }));
    expect(outcome).toBe("notice");
    expect(calls.length).toBe(0);
  });

  test("config autoUpdate:false -> fallback, no spawn at all", async () => {
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    const outcome = await maybeSelfUpdate("block", "0.3.0", baseDeps({ spawn, autoUpdateEnabled: () => false }));
    expect(outcome).toBe("blocked");
    expect(calls.length).toBe(0);
  });

  test("npm_config_user_agent set (npx/dlx signal) -> fallback, no spawn at all", async () => {
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    const outcome = await maybeSelfUpdate(
      "notice",
      "0.3.0",
      baseDeps({ spawn, env: { npm_config_user_agent: "npm/10.0.0 node/v22" } }),
    );
    expect(outcome).toBe("notice");
    expect(calls.length).toBe(0);
  });

  test("npm_lifecycle_event === 'npx' -> fallback, no spawn at all", async () => {
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    const outcome = await maybeSelfUpdate("notice", "0.3.0", baseDeps({ spawn, env: { npm_lifecycle_event: "npx" } }));
    expect(outcome).toBe("notice");
    expect(calls.length).toBe(0);
  });

  test("not a global install -> fallback, install never spawned", async () => {
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    const outcome = await maybeSelfUpdate(
      "notice",
      "0.3.0",
      baseDeps({ spawn, cliRealpath: join(sep, "Users", "dev", "free-pi", "packages", "cli", "dist", "index.js") }),
    );
    expect(outcome).toBe("notice");
    // "npm root -g" is still checked (that's how we learn it's not global) but install is not.
    expect(calls.some((c) => c.args[1] === "install")).toBe(false);
  });

  test("PATH-BOUNDARY: sibling dir sharing a string prefix is NOT global (codex fix)", async () => {
    // "/opt/homebrew/lib/node_modules-evil/..." shares a raw string prefix with
    // NPM_ROOT_OK but is a different directory entirely — a naive
    // `.startsWith(root)` would wrongly treat this as a global install.
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    const outcome = await maybeSelfUpdate(
      "notice",
      "0.3.0",
      baseDeps({ spawn, cliRealpath: join(`${NPM_ROOT_OK}-evil`, "free-pi-cli", "dist", "index.js") }),
    );
    expect(outcome).toBe("notice");
    expect(calls.some((c) => c.args[1] === "install")).toBe(false);
  });

  test("exact equality with npm root -g also counts as global (boundary edge)", async () => {
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    const outcome = await maybeSelfUpdate("block", "0.3.0", baseDeps({ spawn, cliRealpath: NPM_ROOT_OK }));
    expect(outcome).toBe("updated-exit");
    expect(calls.some((c) => c.args[1] === "install")).toBe(true);
  });
});

describe("maybeSelfUpdate — success paths", () => {
  test("notice + successful install -> updated-continue, logs the applies-next-launch line", async () => {
    const logs: string[] = [];
    const outcome = await maybeSelfUpdate("notice", "0.3.0", baseDeps({ log: (m) => logs.push(m) }));
    expect(outcome).toBe("updated-continue");
    expect(logs.join("\n")).toContain("0.3.0");
    expect(logs.join("\n")).toContain("applies next launch");
  });

  test("block + successful install -> updated-exit; run.ts then relaunches (its own test)", async () => {
    const logs: string[] = [];
    const outcome = await maybeSelfUpdate("block", "0.3.0", baseDeps({ log: (m) => logs.push(m) }));
    expect(outcome).toBe("updated-exit");
    expect(logs.join("\n")).toContain("0.3.0");
    expect(logs.join("\n")).toContain("updated to 0.3.0");
  });

  test("the root probe and install both sanitize the environment passed to spawnSync", async () => {
    const safeBin = join(sep, "safe", "bin");
    const projectBin = join(process.cwd(), "local-bin");
    const env = {
      PATH: [projectBin, "relative", join(sep, "another", "node_modules", ".bin"), safeBin].join(delimiter),
      NpM_cOnFiG_Registry: "https://registry.invalid",
      npm_CONFIG_script_shell: "/untrusted/shell",
      Node_Options: "--require /untrusted/node.js",
      nOdE_pAtH: "/untrusted/modules",
      KEEP: "needed",
    };
    const calls: Array<{ args: string[]; options: { env?: NodeJS.ProcessEnv; cwd: string } }> = [];
    const spawnSyncImpl = ((_cmd: string, args: string[], options: typeof calls[number]["options"]) => {
      calls.push({ args, options });
      return happyPathSpawn()(_cmd, args);
    }) as typeof spawnSync;
    const spawn = createRealSpawn({ spawnSyncImpl });
    expect(await maybeSelfUpdate("notice", "0.3.0", baseDeps({ spawn, env }))).toBe("updated-continue");
    expect(calls.map(({ args }) => args[1])).toEqual(["root", "install"]);
    for (const { options } of calls) {
      expect(options.cwd).toBe(homedir());
      const expectedEnv: NodeJS.ProcessEnv = { PATH: [dirname(FAKE_EXEC), safeBin].join(delimiter), KEEP: "needed" };
      if (win) expectedEnv.ComSpec = "C:\\Windows\\System32\\cmd.exe";
      expect(options.env).toEqual(expectedEnv);
    }
  });

  test("install spawns the running node on npm-cli.js: install -g free-pi-cli@<the exact server version>, bounded timeout, no sudo", async () => {
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    await maybeSelfUpdate("notice", "0.3.0", baseDeps({ spawn }));
    const install = calls.find((c) => c.args[1] === "install");
    expect(install?.cmd).toBe(FAKE_EXEC);
    expect(install?.args).toEqual([FAKE_NPM_CLI, "install", "-g", "free-pi-cli@0.3.0"]);
  });
});

describe("maybeSelfUpdate — only an exact server-reported version is installed", () => {
  test.each([[undefined], ["latest"], ["0.3.0-beta.1"], ["x.y.z"], ["1.2.3; rm -rf ~"], ["01.2.3"]])(
    "latest=%p -> no npm call at all (never the moving @latest tag, never a guessed version)",
    async (latest) => {
      const { spawn, calls } = spawnRecorder(happyPathSpawn());
      const outcome = await maybeSelfUpdate("block", latest, baseDeps({ spawn }));
      expect(outcome).toBe("blocked");
      expect(calls).toEqual([]);
    },
  );

  test("prints one short 'Updating Freepi to X…' line while the install runs", async () => {
    const logs: string[] = [];
    await maybeSelfUpdate("notice", "0.3.0", baseDeps({ log: (m) => logs.push(m) }));
    expect(logs[0]).toBe("Updating Freepi to 0.3.0…");
  });
});

describe("maybeSelfUpdate — never installs a version not strictly newer than the running CLI", () => {
  // The server advertises `latest` independently of its minimum, so it can
  // trail the running build; installing it would silently downgrade the
  // global copy (issue #1211 review).
  test.each([["0.3.0"], ["0.3.1"], ["0.4.0"]])(
    "advertised latest %p <= running 0.4.0 -> fallback, no npm call at all",
    async (latest) => {
      const { spawn, calls } = spawnRecorder(happyPathSpawn());
      const outcome = await maybeSelfUpdate("block", latest, baseDeps({ spawn, cliVersion: "0.4.0" }));
      expect(outcome).toBe("blocked");
      expect(calls).toEqual([]);
    },
  );

  test("the notice path also falls back with no npm call (equal versions)", async () => {
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    const outcome = await maybeSelfUpdate("notice", "0.3.0", baseDeps({ spawn, cliVersion: "0.3.0" }));
    expect(outcome).toBe("notice");
    expect(calls).toEqual([]);
  });

  test("required update with latest < running < min -> blocked, install never spawned", async () => {
    // The reviewed example: running 1.3.0, server requires 1.4.0, advertises
    // 1.2.0. "blocked" keeps the required-update relaunch/manual fallback.
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    const outcome = await maybeSelfUpdate("block", "1.2.0", baseDeps({ spawn, cliVersion: "1.3.0" }));
    expect(outcome).toBe("blocked");
    expect(calls).toEqual([]);
  });

  test("a strictly newer target still installs", async () => {
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    const outcome = await maybeSelfUpdate("block", "0.4.1", baseDeps({ spawn, cliVersion: "0.4.0" }));
    expect(outcome).toBe("updated-exit");
    expect(calls.some((c) => c.args[1] === "install")).toBe(true);
  });
});

describe("maybeSelfUpdate — a failed attempt is recorded and backs off for 24 h", () => {
  const failInstall = spawnRecorder((_cmd, args) =>
    args[1] === "root" ? { status: 0, stdout: `${NPM_ROOT_OK}\n` } : { status: 1, stdout: "EACCES" },
  );

  test("install failure writes a record; the same version is skipped with zero npm calls", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "fp-su-state-"));
    expect(await maybeSelfUpdate("block", "0.3.0", baseDeps({ spawn: failInstall.spawn, stateDir }))).toBe("blocked");
    expect(existsSync(selfUpdateFailurePath(stateDir))).toBe(true);

    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    // "backed-off" (not "blocked") so run.ts prints the manual-update message
    // instead of spawning the npx relaunch on every launch (issue #1211).
    expect(await maybeSelfUpdate("block", "0.3.0", baseDeps({ spawn, stateDir }))).toBe("backed-off");
    expect(calls).toEqual([]);
    // the same record also backs off the notice path
    expect(await maybeSelfUpdate("notice", "0.3.0", baseDeps({ spawn, stateDir }))).toBe("notice");
    expect(calls).toEqual([]);
  });

  test("a different version is still attempted", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "fp-su-state-"));
    recordSelfUpdateFailure(stateDir, "0.3.0", Date.now());
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    expect(await maybeSelfUpdate("block", "0.3.1", baseDeps({ spawn, stateDir }))).toBe("updated-exit");
    expect(calls.some((c) => c.args[1] === "install")).toBe(true);
  });

  test("a record older than 24 h is ignored", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "fp-su-state-"));
    recordSelfUpdateFailure(stateDir, "0.3.0", Date.now() - 25 * 60 * 60 * 1000);
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    expect(await maybeSelfUpdate("block", "0.3.0", baseDeps({ spawn, stateDir }))).toBe("updated-exit");
    expect(calls.some((c) => c.args[1] === "install")).toBe(true);
  });

  test("a corrupt or unreadable record is ignored", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "fp-su-state-"));
    writeFileSync(selfUpdateFailurePath(stateDir), "{not json");
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    expect(await maybeSelfUpdate("block", "0.3.0", baseDeps({ spawn, stateDir }))).toBe("updated-exit");
    expect(calls.some((c) => c.args[1] === "install")).toBe(true);
  });

  test("a successful install clears an earlier failure record", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "fp-su-state-"));
    recordSelfUpdateFailure(stateDir, "0.3.0", Date.now() - 25 * 60 * 60 * 1000);
    expect(await maybeSelfUpdate("block", "0.3.0", baseDeps({ stateDir }))).toBe("updated-exit");
    expect(existsSync(selfUpdateFailurePath(stateDir))).toBe(false);
  });

  test("an npm root -g failure is recorded too (the probe is part of the per-launch cost)", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "fp-su-state-"));
    const { spawn } = spawnRecorder(() => ({ status: 1, stdout: "" }));
    expect(await maybeSelfUpdate("block", "0.3.0", baseDeps({ spawn, stateDir }))).toBe("blocked");
    expect(existsSync(selfUpdateFailurePath(stateDir))).toBe(true);
  });

  test("not-a-global-install does NOT record (a stable layout is not a failed update)", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "fp-su-state-"));
    await maybeSelfUpdate(
      "notice",
      "0.3.0",
      baseDeps({ stateDir, cliRealpath: join(sep, "Users", "dev", "free-pi", "packages", "cli", "dist", "index.js") }),
    );
    expect(existsSync(selfUpdateFailurePath(stateDir))).toBe(false);
  });
});

describe("maybeSelfUpdate — every failure path falls back, never throws", () => {
  test("`npm root -g` spawn error -> fallback, install never attempted", async () => {
    const { spawn, calls } = spawnRecorder((_cmd, args) => {
      if (args[1] === "root") return { status: null, stdout: "", error: new Error("ENOENT") };
      return { status: 0, stdout: "" };
    });
    const outcome = await maybeSelfUpdate("notice", "0.3.0", baseDeps({ spawn }));
    expect(outcome).toBe("notice");
    expect(calls.some((c) => c.args[1] === "install")).toBe(false);
  });

  test("`npm root -g` nonzero exit -> fallback", async () => {
    const { spawn, calls } = spawnRecorder((_cmd, args) => {
      if (args[1] === "root") return { status: 1, stdout: "" };
      return { status: 0, stdout: "" };
    });
    const outcome = await maybeSelfUpdate("block", "0.3.0", baseDeps({ spawn }));
    expect(outcome).toBe("blocked");
    expect(calls.some((c) => c.args[1] === "install")).toBe(false);
  });

  test("`npm root -g` times out (null status, no exception) -> fallback", async () => {
    const { spawn, calls } = spawnRecorder((_cmd, args) => {
      if (args[1] === "root") return { status: null, stdout: "" };
      return { status: 0, stdout: "" };
    });
    const outcome = await maybeSelfUpdate("notice", "0.3.0", baseDeps({ spawn }));
    expect(outcome).toBe("notice");
    expect(calls.some((c) => c.args[1] === "install")).toBe(false);
  });

  test("install spawn error -> fallback (notice -> notice)", async () => {
    const { spawn } = spawnRecorder((_cmd, args) => {
      if (args[1] === "root") return { status: 0, stdout: `${NPM_ROOT_OK}\n` };
      return { status: null, stdout: "", error: new Error("network down") };
    });
    const outcome = await maybeSelfUpdate("notice", "0.3.0", baseDeps({ spawn }));
    expect(outcome).toBe("notice");
  });

  test("install nonzero exit -> fallback (block -> blocked)", async () => {
    const { spawn } = spawnRecorder((_cmd, args) => {
      if (args[1] === "root") return { status: 0, stdout: `${NPM_ROOT_OK}\n` };
      return { status: 1, stdout: "EACCES: permission denied" };
    });
    const outcome = await maybeSelfUpdate("block", "0.3.0", baseDeps({ spawn }));
    expect(outcome).toBe("blocked");
  });

  test("a throwing spawn/deps function never escapes maybeSelfUpdate as an exception", async () => {
    const throwingSpawn = (): SpawnResult => {
      throw new Error("boom, unexpected");
    };
    await expect(maybeSelfUpdate("notice", "0.3.0", baseDeps({ spawn: throwingSpawn }))).resolves.toBe("notice");
    await expect(maybeSelfUpdate("block", "0.3.0", baseDeps({ spawn: throwingSpawn }))).resolves.toBe("blocked");
  });

  test("a throwing autoUpdateEnabled() never escapes as an exception", async () => {
    const throwing = () => {
      throw new Error("config read exploded");
    };
    await expect(
      maybeSelfUpdate("notice", "0.3.0", baseDeps({ autoUpdateEnabled: throwing })),
    ).resolves.toBe("notice");
  });
});

describe("maybeSelfUpdate — never sudo, never re-exec", () => {
  test("no call ever uses sudo as the command", async () => {
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    await maybeSelfUpdate("block", "0.3.0", baseDeps({ spawn }));
    expect(calls.every((c) => c.cmd === FAKE_EXEC)).toBe(true);
  });
});

describe("maybeSelfUpdate — never resolves npm through PATH (Astra shim finding)", () => {
  test("every spawn targets the running node with an absolute npm-cli.js — a node_modules/.bin/npm shim on PATH is unreachable", async () => {
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    await maybeSelfUpdate("block", "0.3.0", baseDeps({ spawn }));
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) {
      expect(c.cmd).toBe(FAKE_EXEC);
      expect(c.cmd).not.toBe("npm");
      expect(c.args[0]).toBe(FAKE_NPM_CLI);
    }
  });

  test("npm-cli.js missing or broken beside node -> bounded fallback, nothing spawned", async () => {
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    const outcome = await maybeSelfUpdate("block", "0.3.0", baseDeps({ spawn, exists: () => false }));
    expect(outcome).toBe("blocked");
    expect(calls).toEqual([]);
  });
});

describe("startBackgroundSelfUpdate — non-blocking background staging", () => {
  function fakeAsyncSpawn(handler: (args: string[]) => { code: number | null; stdout?: string; error?: Error }) {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const spawnAsync = (cmd: string, args: string[]) => {
      calls.push({ cmd, args });
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; kill: () => boolean };
      child.stdout = new EventEmitter();
      child.kill = () => true;
      queueMicrotask(() => {
        const res = handler(args);
        if (res.stdout) child.stdout.emit("data", Buffer.from(res.stdout));
        if (res.error) child.emit("error", res.error);
        else child.emit("close", res.code);
      });
      return child;
    };
    return { spawnAsync, calls };
  }

  test("stages a newer global install asynchronously without logging or blocking", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "fp-bg-su-"));
    const { spawnAsync, calls } = fakeAsyncSpawn((args) =>
      args[1] === "root" ? { code: 0, stdout: `${NPM_ROOT_OK}\n` } : { code: 0 },
    );
    const status = await startBackgroundSelfUpdate("0.3.0", {
      env: {},
      autoUpdateEnabled: () => true,
      cliRealpath: CLI_REALPATH_GLOBAL,
      execPath: FAKE_EXEC,
      platform: process.platform,
      exists: () => true,
      cliVersion: "0.2.0",
      stateDir,
      spawnAsync: spawnAsync as never,
    });
    expect(status).toBe("updated");
    expect(calls.map((c) => c.args[1])).toEqual(["root", "install"]);
  });

  test("skips on npx or when backed off after a failure", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "fp-bg-skip-"));
    const { spawnAsync, calls } = fakeAsyncSpawn(() => ({ code: 1 }));
    expect(
      await startBackgroundSelfUpdate("0.3.0", {
        env: { npm_lifecycle_event: "npx" },
        autoUpdateEnabled: () => true,
        cliRealpath: CLI_REALPATH_GLOBAL,
        execPath: FAKE_EXEC,
        platform: process.platform,
        exists: () => true,
        cliVersion: "0.2.0",
        stateDir,
        spawnAsync: spawnAsync as never,
      }),
    ).toBe("skipped");
    expect(calls).toEqual([]);

    // First failure records backoff; second attempt skips with zero spawns.
    expect(
      await startBackgroundSelfUpdate("0.3.0", {
        env: {},
        autoUpdateEnabled: () => true,
        cliRealpath: CLI_REALPATH_GLOBAL,
        execPath: FAKE_EXEC,
        platform: process.platform,
        exists: () => true,
        cliVersion: "0.2.0",
        stateDir,
        spawnAsync: spawnAsync as never,
      }),
    ).toBe("failed");
    expect(calls.length).toBe(1);

    expect(
      await startBackgroundSelfUpdate("0.3.0", {
        env: {},
        autoUpdateEnabled: () => true,
        cliRealpath: CLI_REALPATH_GLOBAL,
        execPath: FAKE_EXEC,
        platform: process.platform,
        exists: () => true,
        cliVersion: "0.2.0",
        stateDir,
        spawnAsync: spawnAsync as never,
      }),
    ).toBe("skipped");
    expect(calls.length).toBe(1);
  });

  test("skips installing an older version when a newer release is already installed on disk", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "fp-bg-disk-"));
    const { spawnAsync, calls } = fakeAsyncSpawn((args) =>
      args[1] === "root" ? { code: 0, stdout: `${NPM_ROOT_OK}\n` } : { code: 0 },
    );
    const status = await startBackgroundSelfUpdate("0.3.0", {
      env: {},
      autoUpdateEnabled: () => true,
      cliRealpath: CLI_REALPATH_GLOBAL,
      execPath: FAKE_EXEC,
      platform: process.platform,
      exists: () => true,
      readFile: () => JSON.stringify({ version: "0.3.1" }),
      cliVersion: "0.2.0",
      stateDir,
      spawnAsync: spawnAsync as never,
    });
    expect(status).toBe("skipped");
    expect(calls.some((c) => c.args[1] === "install")).toBe(false);
  });

  test("passes windowsHide: true to background npm spawns", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "fp-bg-hide-"));
    const seenOpts: Array<{ windowsHide?: boolean }> = [];
    const spawnAsync = (_cmd: string, args: string[], opts: { windowsHide?: boolean }) => {
      seenOpts.push(opts);
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; kill: () => boolean };
      child.stdout = new EventEmitter();
      child.kill = () => true;
      queueMicrotask(() => {
        if (args[1] === "root") child.stdout.emit("data", Buffer.from(`${NPM_ROOT_OK}\n`));
        child.emit("close", 0);
      });
      return child;
    };
    const status = await startBackgroundSelfUpdate("0.3.0", {
      env: {},
      autoUpdateEnabled: () => true,
      cliRealpath: CLI_REALPATH_GLOBAL,
      execPath: FAKE_EXEC,
      platform: process.platform,
      exists: () => true,
      cliVersion: "0.2.0",
      stateDir,
      spawnAsync: spawnAsync as never,
    });
    expect(status).toBe("updated");
    expect(seenOpts).toHaveLength(2);
    expect(seenOpts.every((o) => o.windowsHide === true)).toBe(true);
  });

  test("win32 timeout kills process tree with taskkill /T /F /PID <pid> and windowsHide: true", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "fp-bg-win-to-"));
    const taskkillCalls: Array<{ cmd: string; args: string[]; opts: { stdio: string; windowsHide: boolean } }> = [];
    let directKillCount = 0;
    const spawnAsync = () => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; kill: () => boolean; pid: number };
      child.stdout = new EventEmitter();
      child.pid = 4242;
      child.kill = () => {
        directKillCount++;
        return true;
      };
      return child;
    };
    const status = await startBackgroundSelfUpdate("0.3.0", {
      env: {},
      autoUpdateEnabled: () => true,
      cliRealpath: "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\free-pi-cli\\dist\\index.js",
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      platform: "win32",
      exists: () => true,
      cliVersion: "0.2.0",
      stateDir,
      rootTimeoutMs: 15,
      spawnAsync: spawnAsync as never,
      spawnTaskkill: (cmd, args, opts) => {
        taskkillCalls.push({ cmd, args, opts });
        return { on: () => {}, unref: () => {} };
      },
    });
    expect(status).toBe("failed");
    expect(taskkillCalls).toEqual([
      { cmd: "taskkill", args: ["/T", "/F", "/PID", "4242"], opts: { stdio: "ignore", windowsHide: true } },
    ]);
    expect(directKillCount).toBe(0);
  });

  test("win32 timeout falls back to child.kill() when taskkill fails to spawn", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "fp-bg-win-fb-"));
    let directKillCount = 0;
    const spawnAsync = () => {
      const child = new EventEmitter() as EventEmitter & { stdout: EventEmitter; kill: () => boolean; pid: number };
      child.stdout = new EventEmitter();
      child.pid = 4243;
      child.kill = () => {
        directKillCount++;
        return true;
      };
      return child;
    };
    const status = await startBackgroundSelfUpdate("0.3.0", {
      env: {},
      autoUpdateEnabled: () => true,
      cliRealpath: "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules\\free-pi-cli\\dist\\index.js",
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      platform: "win32",
      exists: () => true,
      cliVersion: "0.2.0",
      stateDir,
      rootTimeoutMs: 15,
      spawnAsync: spawnAsync as never,
      spawnTaskkill: () => {
        throw new Error("ENOENT");
      },
    });
    expect(status).toBe("failed");
    expect(directKillCount).toBe(1);
  });
});

describe("isInsideGlobalRoot — Windows canonicalization and case-insensitivity", () => {
  test("win32 compares drive letters and paths case-insensitively", () => {
    expect(
      isInsideGlobalRoot(
        "c:\\users\\alice\\appdata\\roaming\\npm\\node_modules\\free-pi-cli\\dist\\index.js",
        "C:\\Users\\ALICE\\AppData\\Roaming\\npm\\node_modules",
        "win32",
      ),
    ).toBe(true);
  });

  test("win32 canonicalizes via realpath (e.g. 8.3 short paths / junctions) and falls back to win32.resolve", () => {
    const realpath = (p: string) => {
      if (p.includes("ALICE~1")) return p.replace("ALICE~1", "AliceLongName");
      throw new Error("ENOENT");
    };
    expect(
      isInsideGlobalRoot(
        "C:\\Users\\AliceLongName\\AppData\\Roaming\\npm\\node_modules\\free-pi-cli\\dist\\index.js",
        "c:\\users\\ALICE~1\\AppData\\Roaming\\npm\\node_modules",
        "win32",
        realpath,
      ),
    ).toBe(true);
  });

  test("win32 still rejects sibling directories sharing a prefix regardless of case", () => {
    expect(
      isInsideGlobalRoot(
        "c:\\users\\alice\\appdata\\roaming\\npm\\node_modules-evil\\free-pi-cli\\dist\\index.js",
        "C:\\Users\\Alice\\AppData\\Roaming\\npm\\node_modules",
        "win32",
      ),
    ).toBe(false);
  });

  test("maybeSelfUpdate and startBackgroundSelfUpdate accept case-mismatched win32 globalRoot", async () => {
    const winRoot = "C:\\Users\\ALICE\\AppData\\Roaming\\npm\\node_modules";
    const winCli = "c:\\users\\alice\\appdata\\roaming\\npm\\node_modules\\free-pi-cli\\dist\\index.js";
    const { spawn, calls } = spawnRecorder((_cmd, args) =>
      args[1] === "root" ? { status: 0, stdout: `${winRoot}\r\n` } : { status: 0, stdout: "" },
    );
    const outcome = await maybeSelfUpdate(
      "notice",
      "0.3.0",
      baseDeps({
        spawn,
        platform: "win32",
        execPath: "C:\\Program Files\\nodejs\\node.exe",
        exists: () => true,
        cliRealpath: winCli,
      }),
    );
    expect(outcome).toBe("updated-continue");
    expect(calls.some((c) => c.args[1] === "install")).toBe(true);
  });
});

describe("stale _npx cached installs — clean relaunch handoff on block/426", () => {
  test("isNpxCachePath detects POSIX and Windows _npx cache paths without false positives", () => {
    expect(isNpxCachePath("/Users/alice/.npm/_npx/deadbeef1234/node_modules/free-pi-cli/dist/index.js")).toBe(true);
    expect(isNpxCachePath("C:\\Users\\alice\\AppData\\Local\\npm-cache\\_npx\\deadbeef\\node_modules\\free-pi-cli\\dist\\index.js")).toBe(true);
    expect(isNpxCachePath("/opt/homebrew/lib/node_modules/free-pi-cli/dist/index.js")).toBe(false);
    expect(isNpxCachePath("/Users/alice/my_npx_project/dist/index.js")).toBe(false);
  });

  test("isNpxRun detects npm_command=exec and _npx paths even without npm_config_user_agent", () => {
    expect(isNpxRun({ npm_command: "exec" }, "/repo/dist/index.js")).toBe(true);
    expect(isNpxRun({}, "/Users/alice/.npm/_npx/abc/node_modules/free-pi-cli/dist/index.js")).toBe(true);
    expect(isNpxRun({}, "/opt/homebrew/lib/node_modules/free-pi-cli/dist/index.js")).toBe(false);
  });

  test("stale _npx cache on block returns 'blocked' immediately (bypassing 24h global backoff and npm root -g) so run.ts relaunches via npx", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "fp-su-npx-backoff-"));
    recordSelfUpdateFailure(stateDir, "0.6.43");
    const { spawn, calls } = spawnRecorder(happyPathSpawn());
    const outcome = await maybeSelfUpdate(
      "block",
      "0.6.43",
      baseDeps({
        spawn,
        stateDir,
        env: {},
        cliVersion: "0.6.16",
        cliRealpath: "/Users/alice/.npm/_npx/deadbeef/node_modules/free-pi-cli/dist/index.js",
      }),
    );
    expect(outcome).toBe("blocked");
    expect(calls).toEqual([]);
  });

  test("startBackgroundSelfUpdate skips stale _npx cache paths with zero npm spawns", async () => {
    let spawned = 0;
    const status = await startBackgroundSelfUpdate("0.6.43", {
      env: {},
      autoUpdateEnabled: () => true,
      cliRealpath: "C:\\Users\\alice\\AppData\\Local\\npm-cache\\_npx\\deadbeef\\node_modules\\free-pi-cli\\dist\\index.js",
      cliVersion: "0.6.16",
      execPath: FAKE_EXEC,
      exists: FAKE_NODE_LAYOUT,
      spawnAsync: () => {
        spawned++;
        throw new Error("should not spawn");
      },
    });
    expect(status).toBe("skipped");
    expect(spawned).toBe(0);
  });
});

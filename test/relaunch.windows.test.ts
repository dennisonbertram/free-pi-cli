// Windows-only: runs relaunchViaNpx with REAL processes (no spawn mock) on the
// CI windows runner. Proves the quoted "<dir>\npx.cmd" + shell:true path works
// with spaces in the path, args arrive intact, cwd/env are as designed, the
// ready-file handshake works and exit codes pass through.
import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { installFakeNpm } from "./relaunch-fake";
import { applyRelaunchCwd, relaunchViaNpx, type RelaunchDeps } from "../src/relaunch";

const winTest = process.platform === "win32" ? test : test.skip;

// Under `bun test` process.execPath is bun.exe; relaunch looks for npx.cmd next to a node.exe.
function findNode(): string {
  const out = spawnSync("where", ["node"], { encoding: "utf8" }).stdout ?? "";
  const exe = out.split(/\r?\n/).map((s) => s.trim()).find((s) => /node\.exe$/i.test(s));
  if (!exe) throw new Error(`node.exe not found on PATH (where node said: ${JSON.stringify(out)})`);
  return exe;
}

function deps(over: Partial<RelaunchDeps>): RelaunchDeps {
  return {
    env: {},
    argv: [],
    platform: "win32",
    autoUpdateEnabled: () => true,
    cwd: process.cwd(),
    homedir: homedir(),
    execPath: "",
    spawn: (cmd, args, opts) => spawn(cmd, args, opts),
    proc: process,
    log: () => {},
    ...over,
  };
}

/** Temp layout with spaces: <tmp>\\free pi relaunch X\\free pi node\\{node.exe, node_modules\\npm\\bin\\npx-cli.js}, a "my home" dir and a "my project" dir. */
function fakeSetup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "free pi relaunch ")));
  const execPath = installFakeNpm(root, findNode(), true);
  const home = join(root, "my home");
  const project = join(root, "my project");
  for (const d of [home, project]) mkdirSync(d);
  return { root, execPath, home, project, rec: join(root, "rec.json") };
}

describe("relaunchViaNpx on real Windows", () => {
  for (const code of [0, 3]) {
    winTest(`fake npx-cli.js beside a node.exe in a path with spaces: cwd, args, env, exit code ${code}`, async () => {
      const s = fakeSetup();
      const result = await relaunchViaNpx(
        "0.6.2",
        deps({
          env: {
            ...process.env,
            REC: s.rec,
            FAKE_EXIT: String(code),
            npm_config_registry: "http://evil.invalid",
            Npm_Config_X: "1",
            NODE_OPTIONS: "--require C:\\evil.js",
            NODE_PATH: "C:\\evil",
            ComSpec: "C:\\evil\\cmd.exe",
            Path: `${s.project}\\node_modules\\.bin;${process.env.Path ?? process.env.PATH ?? ""}`,
          },
          argv: ["--model", "x"],
          execPath: s.execPath,
          homedir: s.home,
          cwd: s.project,
        }),
      );
      expect(result).toBe(code);
      const log = JSON.parse(readFileSync(s.rec, "utf8"));
      console.log(JSON.stringify(log));
      expect(log.cwd).toBe(s.home);
      expect(log.argv).toEqual(["--yes", "free-pi-cli@0.6.2", "--model", "x"]);
      expect(log.relaunchCwd).toBe(s.project);
      expect(log.guard).toBe("0.6.2");
      expect(log.npmKeys).toEqual([]);
      expect(log.comspec?.toLowerCase()).toBe(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe").toLowerCase());
      expect(log.nodeOptions).toBeUndefined();
      expect(log.nodePath).toBeUndefined();
      expect(log.path.split(";")[0]).toBe(dirname(s.execPath));
      expect(log.path.toLowerCase()).not.toContain("node_modules");
    });
  }

  winTest("shell metacharacters in args arrive intact (no shell is involved)", async () => {
    const s = fakeSetup();
    const result = await relaunchViaNpx(
      "0.6.2",
      deps({ env: { ...process.env, REC: s.rec }, argv: ["a&b", "%PATH%", "two words"], execPath: s.execPath, homedir: s.home, cwd: s.project }),
    );
    expect(result).toBe(0);
    expect(JSON.parse(readFileSync(s.rec, "utf8")).argv).toEqual(["--yes", "free-pi-cli@0.6.2", "a&b", "%PATH%", "two words"]);
  });

  winTest("no npx-cli.js beside node.exe: returns undefined and spawns nothing", async () => {
    const s = fakeSetup();
    rmSync(join(dirname(s.execPath), "node_modules"), { recursive: true });
    const result = await relaunchViaNpx("0.6.2", deps({ env: { ...process.env, REC: s.rec }, execPath: s.execPath, homedir: s.home, cwd: s.project }));
    expect(result).toBeUndefined();
    expect(existsSync(s.rec)).toBe(false);
  });

  winTest(
    "real npm: relaunches free-pi-cli@0.6.2 --version and exits 0",
    async () => {
      const nodeExe = findNode();
      const npxCli = join(dirname(nodeExe), "node_modules", "npm", "bin", "npx-cli.js");
      if (!existsSync(npxCli)) throw new Error(`npx-cli.js not found beside ${nodeExe}`);
      const result = await relaunchViaNpx("0.6.2", deps({ env: { ...process.env }, argv: ["--version"], execPath: nodeExe }));
      expect(result).toBe(0);
    },
    280_000,
  );
});

describe("applyRelaunchCwd on real Windows", () => {
  winTest("changes cwd to a path containing spaces", () => {
    const before = process.cwd();
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "free pi cwd ")));
    try {
      expect(applyRelaunchCwd({ FREEPI_RELAUNCH_CWD: dir })).toBeUndefined();
      expect(process.cwd()).toBe(dir);
    } finally {
      process.chdir(before);
    }
  });
});

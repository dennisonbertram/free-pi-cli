import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, posix } from "node:path";
import { installFakeNpm } from "./relaunch-fake";
import { applyRelaunchCwd, relaunchViaNpx, type RelaunchDeps } from "../src/relaunch";

const NPM_ROOT = "/opt/node/lib/node_modules/npm";
const NPX_CLI = posix.join(NPM_ROOT, "bin", "npx-cli.js");
type SpawnOpts = Parameters<RelaunchDeps["spawn"]>[2];

interface Harness {
  deps: RelaunchDeps;
  logs: string[];
  calls: Array<{ cmd: string; args: string[]; opts: SpawnOpts }>;
  child: EventEmitter & { killed: Array<string | undefined>; kill: (s?: NodeJS.Signals) => void };
  signals: Map<string, () => void>;
}

/**
 * `behavior` runs when the fake child is spawned. By default the child "starts
 * the CLI" (touches the ready file the parent hands it) and exits with `code`.
 */
function harness(
  over: Partial<RelaunchDeps> = {},
  behavior: (h: Harness, opts: SpawnOpts) => void = (h, opts) => {
    const ready = opts.env.FREEPI_RELAUNCH_READY;
    if (ready) writeFileSync(ready, "");
    queueMicrotask(() => h.child.emit("exit", 0, null));
  },
): Harness {
  const logs: string[] = [];
  const calls: Harness["calls"] = [];
  const signals = new Map<string, () => void>();
  const child = Object.assign(new EventEmitter(), {
    killed: [] as Array<string | undefined>,
    kill(s?: NodeJS.Signals) {
      this.killed.push(s);
    },
  });
  const h: Harness = { logs, calls, child, signals } as Harness;
  h.deps = {
    env: { PATH: "/bin", HOME: "/h" },
    argv: ["--session", "abc"],
    platform: "darwin",
    cwd: "/proj",
    homedir: "/home/u",
    execPath: "/opt/node/bin/node",
    exists: () => true,
    autoUpdateEnabled: () => true,
    spawn: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      queueMicrotask(() => behavior(h, opts));
      return child as unknown as ReturnType<RelaunchDeps["spawn"]>;
    },
    proc: {
      on: (sig, cb) => void signals.set(sig, cb),
      off: (sig) => void signals.delete(sig),
    },
    log: (m) => logs.push(m),
    ...over,
  };
  return h;
}

describe("relaunchViaNpx", () => {
  test("re-executes via npx --yes free-pi-cli@<latest> with the original argv, inherited stdio and the loop-guard env", async () => {
    const h = harness();
    const code = await relaunchViaNpx("0.4.6", h.deps);
    expect(code).toBe(0);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]!.cmd).toBe("/opt/node/bin/node");
    expect(h.calls[0]!.opts.cwd).toBe("/home/u");
    expect(h.calls[0]!.opts.env.FREEPI_RELAUNCH_CWD).toBe("/proj");
    expect(h.calls[0]!.args).toEqual([NPX_CLI, "--yes", "free-pi-cli@0.4.6", "--session", "abc"]);
    expect(h.calls[0]!.opts.stdio).toBe("inherit");
    expect(h.calls[0]!.opts.shell).toBe(false);
    expect(h.calls[0]!.opts.env.FREEPI_AUTO_UPDATED).toBe("0.4.6");
    expect(h.calls[0]!.opts.env.HOME).toBe("/h"); // env otherwise preserved
    expect(h.logs).toEqual(["Updating Freepi to 0.4.6…"]);
  });

  test("extraEnv is passed to the child but cannot override the loop-guard or cwd", async () => {
    const h = harness({ extraEnv: { FREEPI_UPDATE_RESUME_ATTEMPTED: "1", FREEPI_AUTO_UPDATED: "nope", FREEPI_RELAUNCH_CWD: "/evil" } });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBe(0);
    expect(h.calls[0]!.opts.env.FREEPI_UPDATE_RESUME_ATTEMPTED).toBe("1");
    expect(h.calls[0]!.opts.env.FREEPI_AUTO_UPDATED).toBe("0.4.6");
    expect(h.calls[0]!.opts.env.FREEPI_RELAUNCH_CWD).toBe("/proj");
  });

  test.each([[undefined], ["latest"], ["1.0.0; rm -rf ~"], [""], ["1.0.0-beta.1"], ["01.2.3"], ["1.02.3"], ["1.2.03"], ["1.2"], ["1.2.3+x"]])("latest=%p (missing or not semver) -> no relaunch, never the 'latest' tag", async (v) => {
    const h = harness();
    expect(await relaunchViaNpx(v as string | undefined, h.deps)).toBeUndefined();
    expect(h.calls).toHaveLength(0);
    expect(h.logs).toEqual([]);
  });

  test.each([["0.0.0"], ["10.20.30"]])("accepts %s", async (v) => {
    const h = harness();
    expect(await relaunchViaNpx(v, h.deps)).toBe(0);
  });

  test("npx-cli.js next to node missing -> no relaunch (PATH is never searched)", async () => {
    const seen: string[] = [];
    const h = harness({ exists: (p) => (seen.push(p), false) });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBeUndefined();
    expect(seen).toEqual([NPX_CLI]);
    expect(h.calls).toHaveLength(0);
  });

  test("npx-cli.js missing under nvm node -> onSkip gets plain message with the nvm fix", async () => {
    const msgs: string[] = [];
    const execPath = "/Users/u/.nvm/versions/node/v24.15.0/bin/node";
    const h = harness({ exists: () => false, execPath, onSkip: (m) => msgs.push(m) });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBeUndefined();
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain(execPath);
    expect(msgs[0]).toContain("cd ~");
    expect(msgs[0]).toContain("reinstall Node 24.15.0 with nvm");
    expect(msgs[0]).not.toContain("--reinstall-packages-from");
    expect(msgs[0]).not.toContain("nvm alias");
    expect(msgs[0]).not.toContain("install-latest-npm");
    expect(msgs[0]).toContain("npm i -g free-pi-cli@latest");
  });

  test("npx-cli.js present but unhealthy -> onSkip gets the message", async () => {
    const msgs: string[] = [];
    const h = harness({ exists: (p) => p !== posix.join(NPM_ROOT, "package.json"), onSkip: (m) => msgs.push(m) });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBeUndefined();
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain("/opt/node/bin/node");
  });

  test("non-nvm node -> reinstall wording, no nvm command", async () => {
    const msgs: string[] = [];
    const h = harness({ exists: () => false, onSkip: (m) => msgs.push(m) });
    await relaunchViaNpx("0.4.6", h.deps);
    expect(msgs[0]).toContain("reinstall Node or npm");
    expect(msgs[0]).not.toContain("nvm");
    expect(msgs[0]).toContain("cd ~");
    expect(msgs[0]).toContain("npm i -g free-pi-cli@latest");
  });

  test("win32: broken npm message uses cd %USERPROFILE% instead of cd ~", async () => {
    const msgs: string[] = [];
    const h = harness({ platform: "win32", execPath: "C:\\Program Files\\nodejs\\node.exe", exists: () => false, onSkip: (m) => msgs.push(m) });
    await relaunchViaNpx("0.4.6", h.deps);
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toContain("cd %USERPROFILE%");
    expect(msgs[0]).not.toContain("cd ~");
  });

  test("FREEPI_NO_AUTO_UPDATE -> onSkip not called", async () => {
    const msgs: string[] = [];
    const h = harness({ exists: () => false, env: { PATH: "/bin", FREEPI_NO_AUTO_UPDATE: "1" }, onSkip: (m) => msgs.push(m) });
    await relaunchViaNpx("0.4.6", h.deps);
    expect(msgs).toEqual([]);
  });

  test("npx-cli.js present but npm package.json missing -> no spawn", async () => {
    const h = harness({ exists: (p) => p !== posix.join(NPM_ROOT, "package.json") });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBeUndefined();
    expect(h.calls).toHaveLength(0);
  });

  test("npx-cli.js present but npm lib/cli.js missing -> no spawn", async () => {
    const h = harness({ exists: (p) => p !== posix.join(NPM_ROOT, "lib", "cli.js") });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBeUndefined();
    expect(h.calls).toHaveLength(0);
  });

  test("child env drops every npm_* variable (any case), keeps FREEPI_* and the rest", async () => {
    const h = harness({
      env: { PATH: "/bin", npm_config_registry: "http://evil", NPM_CONFIG_USERCONFIG: "/x", Npm_lifecycle_event: "x", FREEPI_BASE_URL: "http://b", HOME: "/h", FREEPI_RELAUNCH_CWD: "/stale" },
    });
    await relaunchViaNpx("0.4.6", h.deps);
    const env = h.calls[0]!.opts.env;
    expect(Object.keys(env).filter((k) => k.toLowerCase().startsWith("npm_"))).toEqual([]);
    expect(env.FREEPI_BASE_URL).toBe("http://b");
    expect(env.HOME).toBe("/h");
    expect(env.PATH).toBe(["/opt/node/bin", "/bin"].join(posix.delimiter));
    expect(env.FREEPI_RELAUNCH_CWD).toBe("/proj");
  });

  test("child env drops NODE_OPTIONS/NODE_PATH and mixed-case npm_*; PATH starts with node's dir, minus project, relative, empty and node_modules/.bin entries", async () => {
    const path = ["/proj/bin", "/proj", "/proj/sub/x", "rel/bin", "", "/usr/bin", "/a/node_modules/.bin", "/projx/bin", "/opt/other"].join(posix.delimiter);
    const h = harness({
      env: { PATH: path, Node_Options: "--require /evil.js", NODE_PATH: "/evil", Npm_Config_X: "1", KEEP: "yes" },
    });
    await relaunchViaNpx("0.4.6", h.deps);
    const env = h.calls[0]!.opts.env;
    expect(Object.keys(env).sort()).toEqual(["FREEPI_AUTO_UPDATED", "FREEPI_RELAUNCH_CWD", "FREEPI_RELAUNCH_READY", "KEEP", "PATH"]);
    expect(env.PATH).toBe(["/opt/node/bin", "/usr/bin", "/projx/bin", "/opt/other"].join(posix.delimiter));
  });

  test.each([
    ["the home folder", "/home/u", ["/home/u/.local/bin", "/usr/bin"]],
    ["a filesystem root", "/", ["/usr/bin", "/bin"]],
  ])("project folder is %s -> the inside-project rule is skipped, other rules still apply", async (_n, project, keep) => {
    const path = [...keep, "/home/u/node_modules/.bin", "rel", ""].join(posix.delimiter);
    const h = harness({ cwd: project, env: { PATH: path } });
    await relaunchViaNpx("0.4.6", h.deps);
    expect(h.calls[0]!.opts.env.PATH).toBe(["/opt/node/bin", ...keep].join(posix.delimiter));
  });

  test("win32: ComSpec is forced to SystemRoot\\System32\\cmd.exe, keeping the key's case; fallback C:\\Windows", async () => {
    const h = harness({ platform: "win32", env: { Path: "C:\\x", comspec: "C:\\evil\\cmd.exe", SYSTEMROOT: "D:\\Win" } });
    await relaunchViaNpx("0.4.6", h.deps);
    const env = h.calls[0]!.opts.env;
    expect(env.comspec).toBe("D:\\Win\\System32\\cmd.exe");
    expect(Object.keys(env).filter((k) => k.toLowerCase() === "comspec")).toEqual(["comspec"]);
    const h2 = harness({ platform: "win32", env: { Path: "C:\\x", SystemRoot: "relative" } });
    await relaunchViaNpx("0.4.6", h2.deps);
    expect(h2.calls[0]!.opts.env.ComSpec).toBe("C:\\Windows\\System32\\cmd.exe");
  });

  test("non-win32 never gets a ComSpec", async () => {
    const h = harness({ env: { PATH: "/bin" } });
    await relaunchViaNpx("0.4.6", h.deps);
    expect(Object.keys(h.calls[0]!.opts.env).some((k) => k.toLowerCase() === "comspec")).toBe(false);
  });

  test.skipIf(process.platform === "win32")("PATH entries reaching the project through a symlink are dropped (/tmp vs /private/tmp style)", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "alias-")));
    const project = join(root, "repo");
    const alias = join(root, "alias");
    mkdirSync(join(project, "bin"), { recursive: true });
    symlinkSync(project, alias);
    const h = harness({ cwd: project, env: { PATH: [join(alias, "bin"), "/usr/bin"].join(posix.delimiter) } });
    await relaunchViaNpx("0.4.6", h.deps);
    expect(h.calls[0]!.opts.env.PATH).toBe(["/opt/node/bin", "/usr/bin"].join(posix.delimiter));
    // and the project given via the alias drops entries given by the real path
    const h2 = harness({ cwd: alias, env: { PATH: [join(project, "bin"), "/usr/bin"].join(posix.delimiter) } });
    await relaunchViaNpx("0.4.6", h2.deps);
    expect(h2.calls[0]!.opts.env.PATH).toBe(["/opt/node/bin", "/usr/bin"].join(posix.delimiter));
  });

  test("Debian: /usr/bin/node falls back to /usr/share/nodejs/npm/bin/npx-cli.js; other nodes do not", async () => {
    const distro = "/usr/share/nodejs/npm/bin/npx-cli.js";
    const distroOnly = (p: string) => p.startsWith("/usr/share/nodejs/npm/");
    const h = harness({ platform: "linux", execPath: "/usr/bin/node", exists: distroOnly });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBe(0);
    expect(h.calls[0]!.args[0]).toBe(distro);
    const hBroken = harness({ platform: "linux", execPath: "/usr/bin/node", exists: (p) => p === distro });
    expect(await relaunchViaNpx("0.4.6", hBroken.deps)).toBeUndefined();
    expect(hBroken.calls).toHaveLength(0);
    const h2 = harness({ platform: "linux", execPath: "/opt/node/bin/node", exists: distroOnly });
    expect(await relaunchViaNpx("0.4.6", h2.deps)).toBeUndefined();
    const h3 = harness({ platform: "win32", execPath: "/usr/bin/node", exists: distroOnly });
    expect(await relaunchViaNpx("0.4.6", h3.deps)).toBeUndefined();
  });

  test("win32: PATH is matched case-insensitively (key and project prefix) and keeps its key name", async () => {
    const h = harness({
      platform: "win32",
      cwd: "C:\\Work\\Proj",
      execPath: "C:\\Node\\node.exe",
      env: { Path: "c:\\work\\proj\\bin;C:\\Windows;C:\\x\\Node_Modules\\.Bin" },
    });
    await relaunchViaNpx("0.4.6", h.deps);
    const env = h.calls[0]!.opts.env;
    expect("PATH" in env).toBe(false);
    expect(env.Path).toBe("C:\\Node;C:\\Windows");
  });

  test("passes the child's exit code through", async () => {
    const h = harness({}, (hh, opts) => {
      writeFileSync(opts.env.FREEPI_RELAUNCH_READY!, "");
      hh.child.emit("exit", 7, null);
    });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBe(7);
  });

  test("a child killed by a signal exits 128+signal", async () => {
    const h = harness({}, (hh, opts) => {
      writeFileSync(opts.env.FREEPI_RELAUNCH_READY!, "");
      hh.child.emit("exit", null, "SIGTERM");
    });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBe(143);
  });

  test("POSIX: SIGINT is NOT forwarded (the terminal already signals the whole foreground group); SIGTERM and SIGHUP (as SIGTERM) are; all handlers removed after exit", async () => {
    const h = harness({}, (hh, opts) => {
      writeFileSync(opts.env.FREEPI_RELAUNCH_READY!, "");
      expect(h.signals.has("SIGINT")).toBe(true); // no-op so the parent survives until the child exits
      h.signals.get("SIGINT")?.();
      h.signals.get("SIGTERM")?.();
      h.signals.get("SIGHUP")?.();
      hh.child.emit("exit", 130, null);
    });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBe(130);
    expect(h.child.killed).toEqual(["SIGTERM", "SIGTERM"]); // SIGHUP is forwarded as SIGTERM (npm only forwards SIGTERM)
    expect(h.signals.size).toBe(0);
  });

  test("win32: installs a no-op SIGINT handler (no SIGTERM/SIGHUP) so Ctrl+C keeps parent alive for cleanup and exit code, then removes it", async () => {
    const h = harness({ platform: "win32" }, (hh, opts) => {
      writeFileSync(opts.env.FREEPI_RELAUNCH_READY!, "");
      expect([...h.signals.keys()]).toEqual(["SIGINT"]);
      h.signals.get("SIGINT")?.();
      hh.child.emit("exit", 0, null);
    });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBe(0);
    expect(h.child.killed).toEqual([]);
    expect(h.signals.size).toBe(0);
  });

  test("readyDir cleanup error (e.g. Windows Defender / indexer lock) does not crash exit", async () => {
    const h = harness({
      platform: "win32",
      rmDir: () => {
        throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      },
    });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBe(0);
  });

  test("Ctrl+C (SIGINT) before the CLI wrote the ready file -> 130, not a fallback", async () => {
    const h = harness({}, (hh) => hh.child.emit("exit", null, "SIGINT"));
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBe(130);
  });

  test("exit code 130 before the ready file -> 130, not a fallback", async () => {
    const h = harness({}, (hh) => hh.child.emit("exit", 130, null));
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBe(130);
  });

  test("SIGTERM before the ready file -> 143, not a fallback", async () => {
    const h = harness({}, (hh) => hh.child.emit("exit", null, "SIGTERM"));
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBe(143);
  });

  test("exit code 143 before the ready file -> 143, not a fallback", async () => {
    const h = harness({}, (hh) => hh.child.emit("exit", 143, null));
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBe(143);
  });

  test("loop guard: already relaunched (FREEPI_AUTO_UPDATED set) -> no spawn, caller falls back", async () => {
    const h = harness({ env: { PATH: "/bin", FREEPI_AUTO_UPDATED: "0.4.6" } });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBeUndefined();
    expect(h.calls).toHaveLength(0);
    expect(h.logs).toEqual([]);
  });

  test("FREEPI_NO_AUTO_UPDATE=1 -> no spawn", async () => {
    const h = harness({ env: { PATH: "/bin", FREEPI_NO_AUTO_UPDATE: "1" } });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBeUndefined();
    expect(h.calls).toHaveLength(0);
    expect(h.logs).toEqual([]);
  });

  test("auto-update turned off in the config file -> no spawn", async () => {
    const h = harness({ autoUpdateEnabled: () => false });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBeUndefined();
    expect(h.calls).toHaveLength(0);
  });

  test("spawn error (e.g. ENOENT, npx missing) -> undefined so the caller prints today's message", async () => {
    const h = harness({}, (hh) => hh.child.emit("error", Object.assign(new Error("spawn npx ENOENT"), { code: "ENOENT" })));
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBeUndefined();
    expect(h.signals.size).toBe(0);
  });

  test("spawn throwing synchronously -> undefined", async () => {
    const h = harness({
      spawn: () => {
        throw new Error("boom");
      },
    });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBeUndefined();
  });

  test("mkdtemp throwing (no writable tmpdir, full disk) -> undefined, no spawn; caller prints the manual update message", async () => {
    const h = harness({
      mkdtemp: () => {
        throw new Error("ENOSPC: no space left on device");
      },
    });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBeUndefined();
    expect(h.calls).toHaveLength(0);
  });

  test("npx exits non-zero before the CLI ever started (offline) -> undefined, caller prints today's message", async () => {
    const h = harness({}, (hh) => hh.child.emit("exit", 1, null)); // never touches the ready file
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBeUndefined();
  });

  test("non-zero exit AFTER the CLI started is the CLI's own exit code, not a fallback", async () => {
    const h = harness({}, (hh, opts) => {
      writeFileSync(opts.env.FREEPI_RELAUNCH_READY!, "");
      hh.child.emit("exit", 1, null);
    });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBe(1);
  });

  test("win32 spawns node directly on npx-cli.js beside it, no shell", async () => {
    const h = harness({ platform: "win32", execPath: "C:\\Node\\node.exe" });
    await relaunchViaNpx("0.4.6", h.deps);
    expect(h.calls[0]!.cmd).toBe("C:\\Node\\node.exe");
    expect(h.calls[0]!.opts.shell).toBe(false);
    expect(h.calls[0]!.args).toEqual(["C:\\Node\\node_modules\\npm\\bin\\npx-cli.js", "--yes", "free-pi-cli@0.4.6", "--session", "abc"]);
  });

  // No shell means no metacharacter interpretation, so no argument allowlist is needed.
  test.each([["a&calc"], ["%PATH%"], ['a"b'], ["two words"], [""]])("win32 passes odd arg %p through untouched", async (bad) => {
    const h = harness({ platform: "win32", argv: ["--session", bad] });
    expect(await relaunchViaNpx("0.4.6", h.deps)).toBe(0);
    expect(h.calls[0]!.args.slice(-2)).toEqual(["--session", bad]);
  });
});

describe("relaunchViaNpx with a real child process (posix)", () => {
  const realNode = () => Bun.which("node") ?? "";
  const posixTest = process.platform === "win32" ? test.skip : test;

  posixTest("real spawn of a fake npx-cli.js: argv, cwd, sanitized env, guard and exit code arrive", async () => {
    const { spawn } = await import("node:child_process");
    const node = realNode();
    if (!node) throw new Error("node not found on PATH");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "fake-npm-")));
    const execPath = installFakeNpm(root, node, false);
    const project = join(root, "project");
    const home = join(root, "home");
    for (const d of [project, home]) (await import("node:fs")).mkdirSync(d);
    const rec = join(root, "rec.json");
    const logs: string[] = [];
    const code = await relaunchViaNpx("9.9.9", {
      env: { ...process.env, REC: rec, FAKE_EXIT: "5", NODE_OPTIONS: "--require /evil.js", NODE_PATH: "/evil", npm_config_registry: "http://evil.invalid", PATH: `${project}/node_modules/.bin${delimiter}${process.env.PATH}` } as Record<string, string>,
      argv: ["--session", "s1"],
      platform: process.platform,
      cwd: project,
      homedir: home,
      execPath,
      autoUpdateEnabled: () => true,
      spawn: (cmd, args, opts) => spawn(cmd, args, opts),
      proc: process,
      log: (m) => logs.push(m),
    });
    expect(code).toBe(5);
    const r = JSON.parse(readFileSync(rec, "utf8"));
    expect(r.argv).toEqual(["--yes", "free-pi-cli@9.9.9", "--session", "s1"]);
    expect(r.cwd).toBe(home);
    expect(r.relaunchCwd).toBe(project);
    expect(r.guard).toBe("9.9.9");
    expect(r.nodeOptions).toBeUndefined();
    expect(r.nodePath).toBeUndefined();
    expect(r.npmKeys).toEqual([]);
    expect(r.path.split(delimiter)[0]).toBe(join(root, "prefix", "bin"));
    expect(r.path).not.toContain("node_modules");
    expect(logs).toEqual(["Updating Freepi to 9.9.9…"]);
  });

  posixTest("real child killed by SIGINT before it starts -> 130 and a SIGINT sent to the parent group does not kill the parent", async () => {
    const { spawn } = await import("node:child_process");
    const node = realNode();
    if (!node) throw new Error("node not found on PATH");
    const root = realpathSync(mkdtempSync(join(tmpdir(), "fake-npm-")));
    const execPath = installFakeNpm(root, node, false, `setTimeout(() => process.kill(process.pid, "SIGINT"), 150);\nsetTimeout(() => {}, 5000);\n`);
    const before = process.listenerCount("SIGINT");
    const pending = relaunchViaNpx("9.9.9", {
      env: { ...process.env } as Record<string, string>,
      argv: [],
      platform: process.platform,
      cwd: process.cwd(),
      homedir: root,
      execPath,
      autoUpdateEnabled: () => true,
      spawn: (cmd, args, opts) => spawn(cmd, args, opts),
      proc: process,
      log: () => {},
    });
    // Ctrl+C reaches the parent too; with the no-op handler it must survive.
    process.emit("SIGINT");
    expect(await pending).toBe(130);
    expect(process.listenerCount("SIGINT")).toBe(before);
  });

  posixTest("no npx-cli.js next to node -> undefined, not a crash", async () => {
    const { spawn } = await import("node:child_process");
    const code = await relaunchViaNpx("9.9.9", {
      env: { PATH: "/bin" },
      argv: [],
      platform: process.platform,
      cwd: process.cwd(),
      homedir: "/",
      execPath: "/nonexistent/bin/node",
      autoUpdateEnabled: () => true,
      spawn: (cmd, args, opts) => spawn(cmd, args, opts),
      proc: process,
      log: () => {},
    });
    expect(code).toBeUndefined();
  });
});

describe("applyRelaunchCwd", () => {
  test("chdirs to an existing directory and removes the variable", () => {
    const env: Record<string, string | undefined> = { FREEPI_RELAUNCH_CWD: "/proj" };
    const moved: string[] = [];
    applyRelaunchCwd(env, (d) => void moved.push(d), () => true);
    expect(moved).toEqual(["/proj"]);
    expect("FREEPI_RELAUNCH_CWD" in env).toBe(false);
  });
  test("ignores a non-directory (still removes the variable)", () => {
    const env: Record<string, string | undefined> = { FREEPI_RELAUNCH_CWD: "/etc/passwd" };
    const moved: string[] = [];
    applyRelaunchCwd(env, (d) => void moved.push(d), () => false);
    expect(moved).toEqual([]);
    expect("FREEPI_RELAUNCH_CWD" in env).toBe(false);
  });
  test("unset -> no chdir; real defaults work on a temp dir", () => {
    const moved: string[] = [];
    applyRelaunchCwd({}, (d) => void moved.push(d));
    expect(moved).toEqual([]);
    const before = process.cwd();
    const env: Record<string, string | undefined> = { FREEPI_RELAUNCH_CWD: tmpdir() };
    try {
      applyRelaunchCwd(env);
      expect(process.cwd()).toBe(realpathSync(tmpdir()));
    } finally {
      process.chdir(before);
    }
  });
  test("returns nothing on success and when the variable is unset", () => {
    expect(applyRelaunchCwd({ FREEPI_RELAUNCH_CWD: "/proj" }, () => {}, () => true)).toBeUndefined();
    expect(applyRelaunchCwd({})).toBeUndefined();
  });
  test("a directory that cannot be restored (not a dir, or chdir throws) -> error message, variable still removed", () => {
    const env: Record<string, string | undefined> = { FREEPI_RELAUNCH_CWD: "/gone" };
    expect(applyRelaunchCwd(env, () => {}, () => false)).toContain("/gone");
    expect("FREEPI_RELAUNCH_CWD" in env).toBe(false);
    const throws = () => {
      throw new Error("EACCES");
    };
    expect(applyRelaunchCwd({ FREEPI_RELAUNCH_CWD: "/locked" }, throws, () => true)).toContain("/locked");
  });
});

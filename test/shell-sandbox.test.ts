// Pure tests for the hive shell sandbox module (every OS): profile and argument
// builders, environment, secret-name patterns, launcher trust, project scan,
// capability probing, and the prepare/mark/take/finish state machine. The real
// OS-level effects are in shell-sandbox-attacks.test.ts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  buildBwrapArgs,
  buildMacProfile,
  checkLauncher,
  createShellSandbox,
  isHomeOrAbove,
  isSecretName,
  sandboxEnv,
  developerDir,
  opensslFiles,
  scanProject,
  SECRET_NAME_PATTERNS,
  toolchainRoots,
  sandboxCause,
} from "../src/shell-sandbox";

// The sandbox is unsupported on Windows, and these tests assert posix paths and use posix tools;
// only the "Windows reports unsupported" tests below run there.
const posixDescribe = process.platform === "win32" ? describe.skip : describe;

let root: string;
beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "shell-sandbox-unit-")));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
function dir(name = "d"): string {
  const p = join(root, `${name}-${n++}`);
  mkdirSync(p, { recursive: true });
  return p;
}

/** A stand-in launcher that passes the trust check on any OS (root-owned, single-linked). */
function trustedBinary(): string {
  for (const p of ["/bin/bash", "/bin/sh", "/usr/bin/true", "/bin/true"]) {
    if (existsSync(p) && checkLauncher(p) === null) return p;
  }
  throw new Error("no root-owned single-link binary on this machine for the launcher stand-in");
}

describe("on platforms without a sandbox", () => {
  test("windows has no sandbox", () => {
    const sb = createShellSandbox({ platform: "win32" });
    expect(sb.capability()).toEqual({ supported: false, reason: "Windows has no sandbox" });
  });

  test("an unknown platform has no sandbox", () => {
    expect(createShellSandbox({ platform: "freebsd" }).capability().supported).toBe(false);
  });

  test("prepare is not ready, with the capability reason, and mark('sandboxed') then throws", () => {
    const sb = createShellSandbox({ platform: "win32" });
    expect(sb.prepare("c1", tmpdir())).toEqual({ ready: false, reason: "Windows has no sandbox" });
    expect(() => sb.mark("c1", "sandboxed")).toThrow();
    expect(sb.take("c1")).toEqual({ mode: "none" });
  });
});

posixDescribe("secret-name patterns", () => {
  test("every pattern matches its own fixture name and no neighbour", () => {
    const fixtures: Record<string, string[]> = {
      "\\.env(\\..*)?": [".env", ".env.local", ".env.production"],
      "[^/]*\\.pem": ["server.pem"],
      "[^/]*\\.(key|p12|pfx)": ["server.key", "cert.p12", "cert.pfx"],
      "id_(rsa|dsa|ecdsa|ed25519)[^/]*": ["id_rsa", "id_rsa.backup", "id_ed25519", "id_ecdsa.pub"],
      "\\.netrc": [".netrc"],
      "\\.npmrc": [".npmrc"],
      "\\.git-credentials": [".git-credentials"],
      "\\.pypirc": [".pypirc"],
      "(secrets?|credentials)\\.json": ["secret.json", "secrets.json", "credentials.json"],
    };
    expect([...SECRET_NAME_PATTERNS].sort()).toEqual(Object.keys(fixtures).sort());
    for (const [pattern, names] of Object.entries(fixtures)) {
      const re = new RegExp(`^(?:${pattern})$`);
      for (const name of names) expect(re.test(name)).toBe(true);
    }
  });

  test("names that look close but are not secrets do not match", () => {
    for (const name of ["package.jsonx", "envfile", "environment.ts", "keyboard.ts", "pem.ts", "README.md", "notenv", "my.env"]) {
      expect(isSecretName(name)).toBe(false);
    }
  });

  test("the fixture names from the plan are secrets", () => {
    for (const name of ["server.pem", "server.key", "id_rsa.backup", ".env.local", ".env", ".npmrc"]) {
      expect(isSecretName(name)).toBe(true);
    }
  });

  test("a match needs the whole basename, not a suffix", () => {
    expect(isSecretName("x.env")).toBe(false);
    expect(isSecretName("pre.env.local.bak.txt")).toBe(false);
    expect(isSecretName("my_id_rsa")).toBe(false);
  });
});

posixDescribe("toolchainRoots", () => {
  test("returns only roots that exist and never expands to a parent", () => {
    const home = dir("home");
    mkdirSync(join(home, ".nvm", "versions", "node", "v1", "bin"), { recursive: true });
    mkdirSync(join(home, ".cargo", "bin"), { recursive: true });
    writeFileSync(join(home, ".cargo", "credentials.toml"), "x");
    const roots = toolchainRoots(home);
    expect(roots).toContain(join(home, ".nvm", "versions", "node"));
    expect(roots).toContain(join(home, ".cargo", "bin"));
    expect(roots).not.toContain(join(home, ".cargo"));
    expect(roots).not.toContain(join(home, ".cargo", "registry"));
    expect(roots).not.toContain(join(home, ".nvm"));
    expect(roots.every((r) => r.startsWith(home + "/"))).toBe(true);
  });

  test("an empty home yields no roots", () => {
    expect(toolchainRoots(dir("empty-home"))).toEqual([]);
  });
});

posixDescribe("sandboxEnv", () => {
  const scratch = "/scratch/freepi-hive-x";
  const project = "/work/project";
  const base: NodeJS.ProcessEnv = {
    PATH: `/work/project/node_modules/.bin:/usr/bin::.:relative/bin:/work/project:/bin`,
    LANG: "en_US.UTF-8",
    TERM: "xterm",
    USER: "dev",
    PI_PROVIDER: "free-pi",
    PI_MODEL: "deepseek",
    FREEPI_TOKEN: "tok-secret",
    FREEPI_API_URL: "https://x",
    PI_SESSION_FILE: "/home/dev/.pi/s.jsonl",
    PI_SESSION_ID: "abc",
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/x",
    BUN_OPTIONS: "--preload /home/dev/evil.ts",
    GITHUB_TOKEN: "ghp_x",
    HOME: "/home/dev",
    BASH_ENV: "/home/dev/.bashrc",
    LD_PRELOAD: "/x.so",
    DYLD_INSERT_LIBRARIES: "/x.dylib",
  };
  const env = sandboxEnv(base, { scratch, callId: "call_1", project });

  test("drops the token, session file, agent socket, user BUN_OPTIONS and everything not allowlisted", () => {
    for (const k of ["FREEPI_TOKEN", "FREEPI_API_URL", "PI_SESSION_FILE", "PI_SESSION_ID", "SSH_AUTH_SOCK", "DBUS_SESSION_BUS_ADDRESS", "GITHUB_TOKEN", "BASH_ENV", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES"]) {
      expect(env[k]).toBeUndefined();
    }
    expect(JSON.stringify(env)).not.toContain("tok-secret");
    expect(JSON.stringify(env)).not.toContain("evil.ts");
  });

  test("keeps the allowlisted names", () => {
    expect(env.LANG).toBe("en_US.UTF-8");
    expect(env.TERM).toBe("xterm");
    expect(env.USER).toBe("dev");
    expect(env.PI_PROVIDER).toBe("free-pi");
    expect(env.PI_MODEL).toBe("deepseek");
  });

  test("removes PATH entries under the project, empty entries and relative entries", () => {
    expect(env.PATH).toBe("/usr/bin:/bin");
  });

  test("points HOME and the temp variables at the scratch dir", () => {
    expect(env.HOME).toBe(`${scratch}/home`);
    expect(env.TMPDIR).toBe(`${scratch}/`); // trailing slash: bsdtar appends names without one
    expect(env.TMP).toBe(scratch);
    expect(env.TEMP).toBe(scratch);
    expect(env.npm_config_cache).toBe(`${scratch}/npm-cache`);
  });

  test("a developer dir becomes DEVELOPER_DIR and the first PATH entry's usr/bin", () => {
    const e = sandboxEnv(base, { scratch, callId: "c", project, developerDir: "/Applications/Xcode_16.4.app/Contents/Developer" });
    expect(e.DEVELOPER_DIR).toBe("/Applications/Xcode_16.4.app/Contents/Developer");
    expect(e.PATH?.split(":")[0]).toBe("/Applications/Xcode_16.4.app/Contents/Developer/usr/bin");
    expect(env.DEVELOPER_DIR).toBeUndefined(); // not set without one
  });

  test("sets the bun, git and call-marker values", () => {
    expect(env.BUN_OPTIONS).toBe("--no-env-file");
    expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
    expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(env.GIT_CONFIG_COUNT).toBe("1");
    expect(env.GIT_CONFIG_KEY_0).toBe("credential.helper");
    expect(env.GIT_CONFIG_VALUE_0).toBe("");
    expect(env.FREEPI_HIVE_CALL).toBe("call_1");
  });
});

posixDescribe("checkLauncher", () => {
  const ok = { isFile: () => true, uid: 0, nlink: 1, mode: 0o100755 };
  const pass = (over: Partial<typeof ok> = {}) => checkLauncher("/bin/sh", undefined, () => ({ ...ok, ...over }));

  test("accepts a root-owned, single-linked, non-writable regular file", () => {
    expect(pass()).toBeNull();
  });
  test("rejects a file owned by a user", () => {
    expect(pass({ uid: 501 })).toContain("owner");
  });
  test("rejects a group-writable file", () => {
    expect(pass({ mode: 0o100775 })).toContain("writable");
  });
  test("rejects a world-writable file", () => {
    expect(pass({ mode: 0o100757 })).toContain("writable");
  });
  test("rejects a multiply linked file", () => {
    expect(pass({ nlink: 2 })).toContain("link");
  });
  test("rejects a non-regular file", () => {
    expect(pass({ isFile: () => false })).toContain("regular");
  });
  test("rejects a missing file", () => {
    expect(checkLauncher(join(root, "nope"))).toContain("missing");
  });
  test("rejects a real file created by this user unless it is root-owned (not trustworthy)", () => {
    const f = join(dir(), "tool");
    writeFileSync(f, "#!/bin/sh\n", { mode: 0o755 });
    if (process.getuid?.() === 0) return; // root-created files are root-owned: nothing to assert
    expect(checkLauncher(f)).not.toBeNull();
  });
  test("rejects a launcher whose real path is under the project, even when it looks root-owned", () => {
    const project = dir("proj");
    const inside = join(project, "bwrap");
    writeFileSync(inside, "#!/bin/sh\n", { mode: 0o755 });
    expect(checkLauncher(inside, project, () => ({ ...ok }))).toContain("project");
    expect(checkLauncher(inside, undefined, () => ({ ...ok }))).toBeNull();
  });
  test("accepts a real system binary", () => {
    expect(checkLauncher(trustedBinary())).toBeNull();
  });
});

posixDescribe("scanProject", () => {
  test("finds sockets (also inside .git), multiply linked files, node_modules and secret names", async () => {
    const p = dir("scan");
    mkdirSync(join(p, ".git", "hooks"), { recursive: true });
    mkdirSync(join(p, "sub", "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(p, "node_modules", "top"), { recursive: true });
    writeFileSync(join(p, ".env"), "A=1");
    writeFileSync(join(p, "sub", "id_rsa.backup"), "k");
    writeFileSync(join(p, "node_modules", "top", ".npmrc"), "t");
    writeFileSync(join(p, "plain.txt"), "p");
    writeFileSync(join(root, "outside-file"), "o");
    linkSync(join(root, "outside-file"), join(p, "shared.txt"));
    // a multiply linked file inside node_modules is covered by its read-only rule, not listed
    linkSync(join(root, "outside-file"), join(p, "node_modules", "top", "linked.js"));
    const servers: ReturnType<typeof createServer>[] = [];
    for (const rel of ["host.sock", join(".git", "fsmonitor.sock")]) {
      const s = createServer();
      await new Promise<void>((r) => s.listen(join(p, rel), r));
      servers.push(s);
    }
    try {
      const scan = scanProject(p);
      expect(scan.overflow).toBe(false);
      expect(scan.sockets.sort()).toEqual([join(p, ".git", "fsmonitor.sock"), join(p, "host.sock")].sort());
      expect(scan.links).toEqual([join(p, "shared.txt")]);
      expect(scan.nodeModules.sort()).toEqual([join(p, "node_modules"), join(p, "sub", "node_modules")].sort());
      expect(scan.secretFiles.sort()).toEqual(
        [join(p, ".env"), join(p, "sub", "id_rsa.backup"), join(p, "node_modules", "top", ".npmrc")].sort(),
      );
    } finally {
      for (const s of servers) s.close();
    }
  });

  test("does not follow symlinks", () => {
    const p = dir("scan-links");
    const outside = dir("scan-outside");
    writeFileSync(join(outside, ".env"), "x");
    symlinkSync(outside, join(p, "link"));
    const scan = scanProject(p);
    expect(scan.secretFiles).toEqual([]);
    expect(scan.overflow).toBe(false);
  });

  test("reports overflow once the entry limit is exceeded", () => {
    const p = dir("scan-big");
    for (let i = 0; i < 30; i++) writeFileSync(join(p, `f${i}`), "x");
    expect(scanProject(p, 10).overflow).toBe(true);
    expect(scanProject(p, 1000).overflow).toBe(false);
  });
});

posixDescribe("developerDir", () => {
  const git = (p: string) => p.endsWith("/usr/bin/git");
  const noExec = () => ({ status: 1, stdout: "", stderr: "" });
  const xcode = "/Applications/Xcode_16.4.app/Contents/Developer";

  test("prefers DEVELOPER_DIR, then xcode-select -p, then Xcode.app, then the Command Line Tools", () => {
    const sel = (out: string) => () => ({ status: 0, stdout: out + "\n", stderr: "" });
    expect(developerDir({ env: { DEVELOPER_DIR: "/opt/dev" }, exec: sel(xcode), exists: git, realpath: (p) => p })).toBe("/opt/dev");
    expect(developerDir({ env: {}, exec: sel(xcode), exists: git, realpath: (p) => p })).toBe(xcode);
    expect(developerDir({ env: {}, exec: noExec, exists: git, realpath: (p) => p })).toBe("/Applications/Xcode.app/Contents/Developer");
    expect(developerDir({ env: {}, exec: noExec, exists: (p) => p.startsWith("/Library/Developer/CommandLineTools") && git(p), realpath: (p) => p })).toBe("/Library/Developer/CommandLineTools");
    expect(developerDir({ env: {}, exec: noExec, exists: () => false, realpath: (p) => p })).toBeNull();
  });

  test("skips a candidate without git, resolves symlinks, and ignores relative or odd output", () => {
    const sel = (out: string) => () => ({ status: 0, stdout: out, stderr: "" });
    expect(developerDir({ env: { DEVELOPER_DIR: "relative/dir" }, exec: sel(""), exists: git, realpath: (p) => p })).toBe("/Applications/Xcode.app/Contents/Developer");
    expect(developerDir({ env: {}, exec: sel("error: no tools\nmore"), exists: git, realpath: (p) => p })).toBe("/Applications/Xcode.app/Contents/Developer");
    expect(developerDir({ env: { DEVELOPER_DIR: "/link/dev" }, exec: noExec, exists: git, realpath: (p) => (p === "/link/dev" ? "/real/Xcode.app/Contents/Developer" : p) })).toBe("/real/Xcode.app/Contents/Developer");
    expect(developerDir({ env: { DEVELOPER_DIR: "/nogit" }, exec: noExec, exists: (p) => git(p) && !p.startsWith("/nogit"), realpath: (p) => p })).toBe("/Applications/Xcode.app/Contents/Developer");
  });
});

posixDescribe("opensslFiles", () => {
  test("finds only the public OpenSSL config and CA files of installed openssl formulae, under each Homebrew prefix", () => {
    const tree: Record<string, string[]> = {
      "/opt/homebrew/etc": ["openssl@3", "openssl@4", "ca-certificates", "gnupg", "openssl.bak", "wireguard"],
      "/usr/local/etc": [],
    };
    const present = new Set([
      "/opt/homebrew/etc/openssl@3/openssl.cnf",
      "/opt/homebrew/etc/openssl@3/ct_log_list.cnf",
      "/opt/homebrew/etc/openssl@3/cert.pem",
      "/opt/homebrew/etc/openssl@3/certs",
      "/opt/homebrew/etc/openssl@4/openssl.cnf",
      "/opt/homebrew/etc/ca-certificates/cert.pem",
      "/opt/homebrew/etc/gnupg/private.key",
    ]);
    const r = opensslFiles({ prefixes: ["/opt/homebrew", "/usr/local"], list: (d) => tree[d] ?? [], exists: (p) => present.has(p) });
    expect(r.files.sort()).toEqual([
      "/opt/homebrew/etc/ca-certificates/cert.pem",
      "/opt/homebrew/etc/openssl@3/cert.pem",
      "/opt/homebrew/etc/openssl@3/ct_log_list.cnf",
      "/opt/homebrew/etc/openssl@3/openssl.cnf",
      "/opt/homebrew/etc/openssl@4/openssl.cnf",
    ]);
    expect(r.dirs).toEqual(["/opt/homebrew/etc/openssl@3/certs"]);
    expect(JSON.stringify(r)).not.toContain("gnupg");
    expect(JSON.stringify(r)).not.toContain("wireguard");
  });
});

posixDescribe("macOS profile", () => {
  const input = {
    project: "/work/my.proj+x",
    scratch: "/scratch/freepi-hive-abc",
    roots: ["/home/u/.nvm/versions/node"],
    sockets: ['/work/my.proj+x/a "q".sock'],
    links: ["/work/my.proj+x/shared.txt"],
  };
  const profile = buildMacProfile(input);
  const lines = profile.split("\n");
  const at = (needle: string, from = 0) => lines.findIndex((l, i) => i >= from && l.includes(needle));

  test("allows project and scratch for read and write, and the given toolchain roots", () => {
    expect(profile).toContain('(allow file-read* (subpath "/work/my.proj+x")');
    expect(profile).toContain('(subpath "/scratch/freepi-hive-abc")');
    expect(profile).toContain('(subpath "/home/u/.nvm/versions/node")');
    expect(profile).toMatch(/\(allow file-write\* \(subpath "\/work\/my\.proj\+x"\) \(subpath "\/scratch\/freepi-hive-abc"\)\)/);
  });

  test("reads are default-deny: the deny comes before the allows", () => {
    const deny = at("(deny file-read*)");
    expect(deny).toBeGreaterThan(-1);
    expect(at("(allow file-read*", 0)).toBeGreaterThan(deny);
    expect(at("(deny file-write*)")).toBeGreaterThan(-1);
    expect(at("(deny network*)")).toBeGreaterThan(-1);
  });

  test("no allowed read subtree covers a place that holds other tools' secrets", () => {
    const allowed = [...profile.matchAll(/\(subpath "([^"]+)"\)/g)].map((m) => m[1]);
    const guarded = ["/opt", "/usr/local/etc", "/Library/Application Support", "/Users", "/Volumes", "/private/var/folders", "/private/tmp", "/private/var/tmp", "/private/etc", "/etc", "/var/root", "/private/var/root", "/private/var/db"];
    for (const g of guarded) {
      for (const a of allowed) {
        if (a === "/work/my.proj+x" || a === "/scratch/freepi-hive-abc" || a.startsWith("/home/u/")) continue;
        expect({ g, a, covers: g === a || g.startsWith(a + "/") }).toEqual({ g, a, covers: false });
      }
    }
  });

  test("has no xcrun_db exception and allows nothing under /private/var/folders", () => {
    expect(profile).not.toContain("xcrun_db");
    expect(profile).not.toContain("/private/var/folders");
  });

  test("writes allow only project, scratch and the /dev literals", () => {
    const writes = lines.filter((l) => l.startsWith("(allow file-write*"));
    expect(writes.join("\n")).toContain('(literal "/dev/null")');
    expect(writes.join("\n")).not.toMatch(/\(subpath "\/(usr|etc|private|Users|Library|System|opt|var|tmp)/);
  });

  test("mach-lookup is denied before any allow", () => {
    const deny = at("(deny mach-lookup)");
    expect(deny).toBeGreaterThan(-1);
    const firstAllow = at("(allow mach-lookup");
    expect(firstAllow).toBeGreaterThan(deny);
  });

  test("signals: deny, then allow only the same sandbox", () => {
    const deny = at("(deny signal)");
    expect(deny).toBeGreaterThan(-1);
    expect(at("(allow signal (target same-sandbox))")).toBeGreaterThan(deny);
  });

  test("masks each socket and each multiply linked file with a literal deny after the project allow", () => {
    const projectAllow = at('(allow file-read* (subpath "/work/my.proj+x")');
    const sock = at('(literal "/work/my.proj+x/a \\"q\\".sock")');
    const link = at('(deny file-write* (literal "/work/my.proj+x/shared.txt"))');
    expect(sock).toBeGreaterThan(projectAllow);
    expect(lines[sock]).toContain("file-read*");
    expect(lines[sock]).toContain("file-write*");
    expect(link).toBeGreaterThan(projectAllow);
  });

  test("secret-name and read-only-directory rules are anchored regexes on the escaped project path", () => {
    // raw SBPL regex literal: one backslash escapes, and the engine has no (?:...) group
    expect(profile).toContain('#"^/work/my\\.proj\\+x/(.*/)?(\\.env(\\..*)?)$"');
    expect(profile).toContain('#"^/work/my\\.proj\\+x/(.*/)?node_modules(/.*)?$"');
    expect(profile).toContain('#"^/work/my\\.proj\\+x/\\.git/hooks(/.*)?$"');
    expect(profile).toContain('#"^/work/my\\.proj\\+x/\\.git/config$"');
    expect(profile).not.toContain("(?:");
  });

  test("a quote in the project path cannot end the regex literal", () => {
    const p = buildMacProfile({ ...input, project: '/work/a"b', sockets: [], links: [] });
    expect(p).toContain('#"^/work/a.b/(.*/)?node_modules(/.*)?$"');
    const regexLines = p.split("\n").filter((l) => l.includes("(regex "));
    expect(regexLines.length).toBeGreaterThan(10);
    for (const l of regexLines) expect(l).toMatch(/\(regex #"[^"]*"\)\)$/); // exactly one closed literal per rule
  });

  test("a control character in a path is refused, not escaped", () => {
    expect(() => buildMacProfile({ ...input, sockets: ["/work/my.proj+x/a\nb.sock"] })).toThrow();
    expect(() => buildMacProfile({ ...input, project: "/work/a\nb" })).toThrow();
  });

  test("denies moving or removing every directory above a path-literal protection, up to the project root", () => {
    const p = buildMacProfile({
      project: "/work/p",
      scratch: "/scratch/s",
      roots: [],
      sockets: ["/work/p/s/x.sock"],
      links: ["/work/p/a/b/shared.txt"],
      nodeModules: ["/work/p/n/node_modules"],
    });
    const denied = new Set([...p.matchAll(/\(deny file-write-unlink (?:file-write-create )?\(literal "([^"]+)"\)\)/g)].map((m) => m[1]));
    for (const d of ["/work/p/a/b", "/work/p/a", "/work/p/s", "/work/p/n", "/work/p/n/node_modules", "/work/p/.git", "/work/p"]) expect(denied.has(d)).toBe(true);
    expect(denied.has("/work")).toBe(false); // outside the project is unwritable anyway
    expect(denied.has("/work/p/unrelated")).toBe(false);
    // later rules win: the unlink denies must come after the project write allow
    const lines = p.split("\n");
    const allow = lines.findIndex((l) => l.startsWith("(allow file-write* (subpath"));
    const first = lines.findIndex((l) => l.includes("file-write-unlink"));
    expect(first).toBeGreaterThan(allow);
  });

  test("shares only certificate files from /private/etc/ssl, never the directory", () => {
    expect(profile).not.toContain('(subpath "/private/etc/ssl")');
    expect(profile).toContain('(subpath "/private/etc/ssl/certs")');
    expect(profile).toContain('(literal "/private/etc/ssl/cert.pem")');
    expect(profile).toContain('(literal "/private/etc/ssl/openssl.cnf")');
  });

  test("reads the resolved developer dir and OpenSSL config files, not a hardcoded Xcode or Homebrew etc", () => {
    const xcode = "/Applications/Xcode_16.4.app/Contents/Developer";
    const p = buildMacProfile({ ...input, developerDir: xcode, files: ["/opt/homebrew/etc/openssl@3/openssl.cnf"] });
    expect(p).toContain(`(subpath "${xcode}")`);
    expect(p).toContain('(literal "/opt/homebrew/etc/openssl@3/openssl.cnf")');
    expect(p).toContain('(literal "/private/var/select/developer_dir")');
    expect(p).not.toContain('(subpath "/opt/homebrew/etc');
    // nothing about one particular Xcode install is baked in
    expect(profile).not.toContain("Xcode");
    expect(profile).not.toContain("CommandLineTools");
  });

  test("passes no toolchain root that was not given", () => {
    expect(profile).not.toContain(".cargo");
    expect(buildMacProfile({ ...input, roots: [] })).not.toContain("/home/u/");
  });
});

posixDescribe("bubblewrap arguments", () => {
  const present = new Set([
    "/usr/bin", "/usr/lib", "/usr/share", "/usr/local/bin", "/usr/local/lib", "/usr/local/etc", "/usr/local/var", "/usr",
    "/bin", "/lib", "/etc/ld.so.cache", "/etc/passwd", "/etc/ssl", "/etc/ssl/certs", "/etc/ssl/openssl.cnf", "/etc/ssl/private", "/etc/hosts",
  ]);
  const exists = (p: string) => present.has(p);
  const input = {
    project: "/work/project",
    cwd: "/work/project/sub",
    scratch: "/tmp/freepi-hive-abc",
    roots: ["/home/u/.nvm/versions/node"],
    sockets: ["/work/project/host.sock"],
    links: ["/work/project/shared.txt"],
    secretFiles: ["/work/project/.env", "/work/project/sub/server.pem"],
    nodeModules: ["/work/project/node_modules"],
    emptyFile: "/tmp/freepi-hive-abc/empty",
    exists,
  };
  const args = buildBwrapArgs(input);
  const joined = args.join(" ");
  const idx = (a: string[]) => args.findIndex((_, i) => a.every((x, j) => args[i + j] === x));

  test("unshares everything, dies with the parent, new session", () => {
    expect(args.slice(0, 3)).toEqual(["--unshare-all", "--die-with-parent", "--new-session"]);
  });

  test("never binds the whole filesystem", () => {
    expect(idx(["--ro-bind", "/", "/"])).toBe(-1);
    expect(idx(["--bind", "/", "/"])).toBe(-1);
    expect(joined).not.toMatch(/--(ro-)?bind \/(home|opt|srv|var|etc|run|root|mnt|Users) /);
  });

  test("binds only the system directories that exist, read-only", () => {
    expect(idx(["--ro-bind", "/usr/bin", "/usr/bin"])).toBeGreaterThan(-1);
    expect(idx(["--ro-bind", "/bin", "/bin"])).toBeGreaterThan(-1);
    expect(idx(["--ro-bind", "/lib", "/lib"])).toBeGreaterThan(-1);
    expect(joined).not.toContain("/lib64");
    expect(joined).not.toContain("/sbin");
  });

  test("takes only the needed /etc entries, and only those present", () => {
    for (const e of ["/etc/ld.so.cache", "/etc/passwd", "/etc/ssl/certs", "/etc/ssl/openssl.cnf", "/etc/hosts"]) expect(idx(["--ro-bind", e, e])).toBeGreaterThan(-1);
    expect(idx(["--ro-bind", "/etc", "/etc"])).toBe(-1);
    expect(joined).not.toContain("/etc/shadow");
    expect(joined).not.toContain("/etc/group");
  });

  test("binds exactly the given toolchain roots read-only, after the tmpfs mounts that could hide them", () => {
    const root = idx(["--ro-bind", "/home/u/.nvm/versions/node", "/home/u/.nvm/versions/node"]);
    expect(root).toBeGreaterThan(idx(["--tmpfs", "/tmp"]));
    expect(root).toBeGreaterThan(idx(["--tmpfs", "/run"]));
    expect(joined).not.toContain(".cargo");
  });

  test("binds the runtime parts of /usr, not /usr whole (no /usr/local/etc or /usr/local/var)", () => {
    expect(idx(["--ro-bind", "/usr", "/usr"])).toBe(-1);
    for (const d of ["/usr/bin", "/usr/lib", "/usr/share", "/usr/local/bin", "/usr/local/lib"]) expect(idx(["--ro-bind", d, d])).toBeGreaterThan(-1);
    expect(joined).not.toContain("/usr/local/etc");
    expect(joined).not.toContain("/usr/local/var");
  });

  test("shares certificates from /etc/ssl, never /etc/ssl/private or the whole directory", () => {
    expect(idx(["--ro-bind", "/etc/ssl", "/etc/ssl"])).toBe(-1);
    expect(joined).not.toContain("/etc/ssl/private");
    expect(idx(["--ro-bind", "/etc/ssl/certs", "/etc/ssl/certs"])).toBeGreaterThan(-1);
  });

  test("mounts directories first and masks last, so a directory bind cannot undo a mask", () => {
    const withGit = buildBwrapArgs({ ...input, exists: (p) => exists(p) || p === "/work/project/.git/hooks" || p === "/work/project/.git/config" });
    const at = (a: string[]) => withGit.findIndex((_, i) => a.every((x, j) => withGit[i + j] === x));
    const dirs = [
      at(["--ro-bind", "/work/project/node_modules", "/work/project/node_modules"]),
      at(["--ro-bind", "/work/project/.git/hooks", "/work/project/.git/hooks"]),
    ];
    const masks = [
      at(["--ro-bind", "/tmp/freepi-hive-abc/empty", "/work/project/host.sock"]),
      at(["--ro-bind", "/tmp/freepi-hive-abc/empty", "/work/project/.env"]),
      at(["--ro-bind", "/tmp/freepi-hive-abc/empty", "/work/project/sub/server.pem"]),
    ];
    expect(Math.min(...dirs)).toBeGreaterThan(at(["--bind", "/work/project", "/work/project"]));
    expect(Math.min(...masks)).toBeGreaterThan(Math.max(...dirs));
  });

  test("provides proc, dev and private tmpfs for /tmp and /run", () => {
    expect(idx(["--proc", "/proc"])).toBeGreaterThan(-1);
    expect(idx(["--dev", "/dev"])).toBeGreaterThan(-1);
    expect(idx(["--tmpfs", "/tmp"])).toBeGreaterThan(-1);
    expect(idx(["--tmpfs", "/run"])).toBeGreaterThan(-1);
  });

  test("binds the project and scratch read-write, scratch after the tmpfs", () => {
    expect(idx(["--bind", "/work/project", "/work/project"])).toBeGreaterThan(-1);
    const scratch = idx(["--bind", "/tmp/freepi-hive-abc", "/tmp/freepi-hive-abc"]);
    expect(scratch).toBeGreaterThan(idx(["--tmpfs", "/tmp"]));
  });

  test("masks sockets and secret files with the empty file, after the project bind", () => {
    const project = idx(["--bind", "/work/project", "/work/project"]);
    for (const f of ["/work/project/host.sock", "/work/project/.env", "/work/project/sub/server.pem"]) {
      const i = idx(["--ro-bind", "/tmp/freepi-hive-abc/empty", f]);
      expect(i).toBeGreaterThan(project);
    }
  });

  test("makes multiply linked files, node_modules, .git/hooks and .git/config read-only in place", () => {
    const project = idx(["--bind", "/work/project", "/work/project"]);
    for (const f of ["/work/project/shared.txt", "/work/project/node_modules"]) {
      expect(idx(["--ro-bind", f, f])).toBeGreaterThan(project);
    }
  });

  test("protects .git/hooks and .git/config only when present", () => {
    const withGit = buildBwrapArgs({ ...input, exists: (p) => exists(p) || p === "/work/project/.git/hooks" || p === "/work/project/.git/config" });
    const j = withGit.join(" ");
    expect(j).toContain("--ro-bind /work/project/.git/hooks /work/project/.git/hooks");
    expect(j).toContain("--ro-bind /work/project/.git/config /work/project/.git/config");
    expect(joined).not.toContain(".git/hooks");
  });

  test("ends with the working directory", () => {
    expect(args.slice(-2)).toEqual(["--chdir", "/work/project/sub"]);
  });
});

posixDescribe("createShellSandbox capability", () => {
  const ok = { status: 0, stdout: "", stderr: "" };

  test("darwin: supported when the probe runs, cached after the first call", () => {
    const calls: unknown[][] = [];
    const sb = createShellSandbox({
      platform: "darwin",
      launcher: { sandbox: trustedBinary(), shell: trustedBinary() },
      exec: (...a: unknown[]) => (calls.push(a), ok),
    });
    expect(sb.capability()).toEqual({ supported: true });
    expect(sb.capability()).toEqual({ supported: true });
    expect(calls).toHaveLength(1);
    expect(String(calls[0][0])).toBe(trustedBinary());
    expect((calls[0][1] as string[]).join(" ")).toContain("/usr/bin/true");
  });

  test("darwin: sandbox-exec that fails the probe is unavailable (cached failure)", () => {
    let n = 0;
    const sb = createShellSandbox({
      platform: "darwin",
      launcher: { sandbox: trustedBinary(), shell: trustedBinary() },
      exec: () => (n++, { status: 71, stdout: "", stderr: "sandbox_apply: Operation not permitted" }),
    });
    expect(sb.capability()).toEqual({ supported: false, reason: "sandbox-exec is unavailable" });
    sb.capability();
    expect(n).toBe(1);
  });

  test("darwin: a missing launcher is unavailable and never executed", () => {
    let n = 0;
    const sb = createShellSandbox({
      platform: "darwin",
      launcher: { sandbox: join(root, "no-such-sandbox-exec"), shell: trustedBinary() },
      exec: () => (n++, ok),
    });
    expect(sb.capability()).toEqual({ supported: false, reason: "sandbox-exec is unavailable" });
    expect(n).toBe(0);
  });

  test("linux: a missing bwrap is 'not installed'", () => {
    const sb = createShellSandbox({
      platform: "linux",
      launcher: { sandbox: join(root, "no-such-bwrap"), shell: trustedBinary() },
      exec: () => ok,
    });
    expect(sb.capability()).toEqual({ supported: false, reason: "bubblewrap is not installed" });
  });

  test("linux: bwrap that cannot create a sandbox reports its first stderr line", () => {
    const sb = createShellSandbox({
      platform: "linux",
      launcher: { sandbox: trustedBinary(), shell: trustedBinary() },
      exec: () => ({ status: 1, stdout: "", stderr: "bwrap: No permissions to create new namespace\nsecond line" }),
    });
    expect(sb.capability()).toEqual({
      supported: false,
      reason: "bubblewrap cannot create a sandbox here: bwrap: No permissions to create new namespace",
    });
  });

  test("linux: a working bwrap probe is supported and uses a minimal unshare-all call", () => {
    let seen: string[] = [];
    const sb = createShellSandbox({
      platform: "linux",
      launcher: { sandbox: trustedBinary(), shell: trustedBinary() },
      exec: (_f: string, a: string[]) => ((seen = a), ok),
    });
    expect(sb.capability()).toEqual({ supported: true });
    expect(seen).toContain("--unshare-all");
    expect(seen.join(" ")).not.toContain("--ro-bind / /");
    expect(seen.at(-1)).toBe("/bin/true");
  });

  test("an untrustworthy launcher is not supported", () => {
    const f = join(dir(), "bwrap");
    writeFileSync(f, "#!/bin/sh\n", { mode: 0o755 });
    if (process.getuid?.() === 0) return;
    const sb = createShellSandbox({ platform: "linux", launcher: { sandbox: f, shell: trustedBinary() }, exec: () => ok });
    const cap = sb.capability();
    expect(cap.supported).toBe(false);
    if (!cap.supported) expect(cap.reason).toBe("sandbox launcher is not trustworthy");
  });
});

posixDescribe("createShellSandbox prepare, mark, take, finish", () => {
  const ok = { status: 0, stdout: "", stderr: "" };
  function make(over: Record<string, unknown> = {}) {
    const home = dir("home");
    const sb = createShellSandbox({
      platform: "darwin",
      home,
      launcher: { sandbox: trustedBinary(), shell: trustedBinary() },
      exec: () => ok,
      ...over,
    } as never);
    return { sb, home };
  }

  test("prepare creates a private scratch dir with home/ and npm-cache/", () => {
    const { sb } = make();
    const project = dir("p");
    expect(sb.prepare("c1", project)).toEqual({ ready: true });
    sb.mark("c1", "sandboxed");
    const run = sb.take("c1");
    expect(run.mode).toBe("sandboxed");
    if (run.mode !== "sandboxed") return;
    const out = run.hook({ command: "echo hi", cwd: project, env: { PATH: "/usr/bin" } });
    const scratch = (out.env.TMPDIR as string).replace(/\/$/, "");
    expect(scratch.startsWith(join(realpathSync(tmpdir()), "freepi-hive-"))).toBe(true);
    expect(existsSync(join(scratch, "home"))).toBe(true);
    expect(existsSync(join(scratch, "npm-cache"))).toBe(true);
    run.finish();
  });

  test("the hook wraps the command in the launcher and rewrites the environment", () => {
    const { sb } = make();
    const project = dir("p");
    sb.prepare("c1", project);
    sb.mark("c1", "sandboxed");
    const run = sb.take("c1");
    if (run.mode !== "sandboxed") throw new Error("expected sandboxed");
    const out = run.hook({ command: "echo 'it\"s' && ls", cwd: project, env: { PATH: "/usr/bin", FREEPI_TOKEN: "tok" } });
    expect(out.command).toContain(`; exec ${trustedBinary()} -p `);
    expect(out.command.startsWith("exec 63>")).toBe(true); // descendant marker fd, opened outside the sandbox
    expect(out.command).toContain("/bin/bash -c ");
    expect(out.command).toContain(`'echo '\\''it"s'\\'' && ls'`);
    expect(out.env.FREEPI_TOKEN).toBeUndefined();
    expect(out.env.FREEPI_HIVE_CALL).toBe("c1");
    expect(out.cwd).toBe(project);
    expect(run.shell).toBe(trustedBinary());
    run.finish();
  });

  test("on linux the hook execs bwrap with the project bound and the command last", () => {
    const { sb } = make({ platform: "linux" });
    const project = dir("p");
    writeFileSync(join(project, ".env"), "A=1");
    sb.prepare("c1", project);
    sb.mark("c1", "sandboxed");
    const run = sb.take("c1");
    if (run.mode !== "sandboxed") throw new Error("expected sandboxed");
    const out = run.hook({ command: "true", cwd: project, env: { PATH: "/usr/bin" } });
    expect(out.command.startsWith(`exec ${trustedBinary()} --unshare-all `)).toBe(true); // no marker fd: the pid namespace does the cleanup
    expect(out.command).toContain(`--bind '${project}' '${project}'`);
    expect(out.command).toContain(`'${join(project, ".env")}'`);
    expect(out.command.endsWith("/bin/bash -c 'true'")).toBe(true);
    run.finish();
  });

  test("a symlinked project is resolved to its real path in the profile", () => {
    const { sb } = make();
    const real = dir("realproj");
    const alias = join(root, `alias-${n++}`);
    symlinkSync(real, alias);
    sb.prepare("c1", alias);
    sb.mark("c1", "sandboxed");
    const run = sb.take("c1");
    if (run.mode !== "sandboxed") throw new Error("expected sandboxed");
    const out = run.hook({ command: "true", cwd: alias, env: {} });
    expect(out.command).toContain(`(subpath "${real}")`);
    expect(out.command).not.toContain(alias);
    run.finish();
  });

  test("toolchain roots in the profile are only those that exist under the home", () => {
    const { sb, home } = make();
    mkdirSync(join(home, ".nvm", "versions", "node"), { recursive: true });
    const project = dir("p");
    sb.prepare("c1", project);
    sb.mark("c1", "sandboxed");
    const run = sb.take("c1");
    if (run.mode !== "sandboxed") throw new Error("expected sandboxed");
    const out = run.hook({ command: "true", cwd: project, env: {} });
    expect(out.command).toContain(join(home, ".nvm", "versions", "node"));
    expect(out.command).not.toContain(join(home, ".cargo"));
    run.finish();
  });

  test("mark and take round-trip once; a second take is none", () => {
    const { sb } = make();
    sb.prepare("c1", dir("p"));
    sb.mark("c1", "sandboxed");
    const first = sb.take("c1");
    expect(first.mode).toBe("sandboxed");
    expect(sb.take("c1")).toEqual({ mode: "none" });
    if (first.mode === "sandboxed") first.finish();
  });

  test("take without a decision is none", () => {
    const { sb } = make();
    expect(sb.take("never")).toEqual({ mode: "none" });
    sb.prepare("c1", dir("p"));
    expect(sb.take("c1")).toEqual({ mode: "none" });
    sb.discard("c1");
  });

  test("an unsandboxed mark returns unsandboxed once and removes the scratch dir", () => {
    const { sb } = make();
    sb.prepare("c1", dir("p"));
    const scratchesBefore = scratchDirs();
    sb.mark("c1", "unsandboxed");
    expect(scratchDirs().length).toBe(scratchesBefore.length - 1);
    expect(sb.take("c1")).toEqual({ mode: "unsandboxed" });
    expect(sb.take("c1")).toEqual({ mode: "none" });
  });

  test("marking sandboxed without a ready preparation throws", () => {
    const { sb } = make();
    expect(() => sb.mark("c1", "sandboxed")).toThrow();
  });

  test("discard removes the scratch dir and forgets the call", () => {
    const { sb } = make();
    sb.prepare("c1", dir("p"));
    const before = scratchDirs().length;
    sb.discard("c1");
    expect(scratchDirs().length).toBe(before - 1);
    expect(sb.take("c1")).toEqual({ mode: "none" });
    sb.discard("c1"); // idempotent
  });

  test("finish removes the scratch dir", () => {
    const { sb } = make();
    const project = dir("p");
    sb.prepare("c1", project);
    sb.mark("c1", "sandboxed");
    const run = sb.take("c1");
    if (run.mode !== "sandboxed") throw new Error("expected sandboxed");
    const out = run.hook({ command: "true", cwd: project, env: {} });
    const scratch = (out.env.TMPDIR as string).replace(/\/$/, "");
    expect(existsSync(scratch)).toBe(true);
    run.finish();
    expect(existsSync(scratch)).toBe(false);
    run.finish(); // idempotent
  });

  test("preparing the same call twice replaces the first scratch dir", () => {
    const { sb } = make();
    sb.prepare("c1", dir("p"));
    const before = scratchDirs().length;
    sb.prepare("c1", dir("p"));
    expect(scratchDirs().length).toBe(before);
    sb.discard("c1");
  });

  test("a project too large to scan is not ready, with the exact reason, and leaves no scratch behind", () => {
    const { sb } = make({ scanLimit: 5 });
    const project = dir("big");
    for (let i = 0; i < 20; i++) writeFileSync(join(project, `f${i}`), "x");
    const before = scratchDirs().length;
    expect(sb.prepare("c1", project)).toEqual({ ready: false, reason: "project too large to check for sockets and hard links" });
    expect(scratchDirs().length).toBe(before);
    expect(() => sb.mark("c1", "sandboxed")).toThrow();
  });

  test("the home folder, a folder above it, and / are refused as projects", () => {
    const { sb, home } = make();
    const reason = "the project is the home folder or a folder above it";
    expect(sb.prepare("c1", home)).toEqual({ ready: false, reason });
    expect(sb.prepare("c2", dirname(home))).toEqual({ ready: false, reason });
    expect(sb.prepare("c3", "/")).toEqual({ ready: false, reason });
  });

  test("the home check compares device and inode, so a differently-spelled home still refuses", () => {
    // Two spellings of one folder can resolve to different path strings while stat
    // reports one device and inode (seen on macOS for /Users). The injected stat
    // reproduces that; a path-text compare would call them different folders.
    const same = () => ({ dev: 1, ino: 7 });
    expect(isHomeOrAbove("/spelling-b/proj", "/spelling-a/home", same)).toBe(true);
    const inner = (p: string) => ({ dev: 1, ino: p === "/spelling-a/home/proj" ? 9 : 7 });
    expect(isHomeOrAbove("/spelling-a/home/proj", "/spelling-a/home", inner)).toBe(false);
  });

  test("a project inside the home folder is still prepared", () => {
    const { sb, home } = make();
    const project = join(home, "proj");
    mkdirSync(project);
    expect(sb.prepare("c1", project)).toEqual({ ready: true });
    sb.discard("c1");
  });

  test("a launcher that is user-owned is not ready", () => {
    if (process.getuid?.() === 0) return;
    const f = join(dir(), "launcher");
    writeFileSync(f, "#!/bin/sh\n", { mode: 0o755 });
    const sb = createShellSandbox({
      platform: "linux",
      home: dir("home"),
      launcher: { sandbox: f, shell: trustedBinary() },
      exec: () => ok,
    });
    const r = sb.prepare("c1", dir("p"));
    expect(r.ready).toBe(false);
  });

  test("a launcher whose real path is under the project is not ready", () => {
    const project = dir("proj");
    const inside = join(project, "bash");
    writeFileSync(inside, "#!/bin/sh\n", { mode: 0o755 });
    const sb = createShellSandbox({
      platform: "darwin",
      home: dir("home"),
      launcher: { sandbox: trustedBinary(), shell: inside },
      exec: () => ok,
      launcherStat: () => ({ isFile: () => true, uid: 0, nlink: 1, mode: 0o100755 }),
    } as never);
    expect(sb.prepare("c1", project)).toEqual({ ready: false, reason: "sandbox launcher is not trustworthy" });
  });

  test("a multiply linked or group-writable launcher is not ready (stat injected)", () => {
    const bad = (over: object) =>
      createShellSandbox({
        platform: "darwin",
        home: dir("home"),
        launcher: { sandbox: trustedBinary(), shell: trustedBinary() },
        exec: () => ok,
        launcherStat: () => ({ isFile: () => true, uid: 0, nlink: 1, mode: 0o100755, ...over }),
      } as never);
    const prepared = (over: object) => {
      const sb = bad(over);
      const r = sb.prepare("c1", dir("p"));
      sb.discard("c1");
      return r;
    };
    expect(prepared({})).toEqual({ ready: true });
    expect(prepared({ nlink: 2 })).toEqual({ ready: false, reason: "sandbox launcher is not trustworthy" });
    expect(prepared({ mode: 0o100775 })).toEqual({ ready: false, reason: "sandbox launcher is not trustworthy" });
    expect(prepared({ uid: 501 })).toEqual({ ready: false, reason: "sandbox launcher is not trustworthy" });
  });

  test("the hook rescans just before spawn: a socket and a hard link made after prepare() are masked", async () => {
    const { sb } = make({ platform: "linux" });
    const project = dir("p");
    sb.prepare("c1", project);
    sb.mark("c1", "sandboxed");
    const run = sb.take("c1");
    if (run.mode !== "sandboxed") throw new Error("expected sandboxed");
    const late = join(project, "late.sock");
    const server = createServer();
    await new Promise<void>((r) => server.listen(late, r));
    writeFileSync(join(root, "late-outside"), "o");
    linkSync(join(root, "late-outside"), join(project, "late-link"));
    try {
      const command = run.hook({ command: "true", cwd: project, env: {} }).command;
      expect(command).toContain(`'${late}'`);
      expect(command).toContain(`--ro-bind '${join(project, "late-link")}' '${join(project, "late-link")}'`);
    } finally {
      server.close();
      run.finish();
    }
  });

  test("the hook refuses to spawn when the project has grown too large to check since prepare()", () => {
    const { sb } = make({ scanLimit: 5 });
    const project = dir("p");
    writeFileSync(join(project, "a"), "x");
    expect(sb.prepare("c1", project)).toEqual({ ready: true });
    sb.mark("c1", "sandboxed");
    const run = sb.take("c1");
    if (run.mode !== "sandboxed") throw new Error("expected sandboxed");
    for (let i = 0; i < 20; i++) writeFileSync(join(project, `f${i}`), "x");
    expect(() => run.hook({ command: "true", cwd: project, env: {} })).toThrow("too large");
    run.finish();
  });

  test("the hook refuses a working directory outside the prepared project (fail closed)", () => {
    const { sb } = make();
    const project = dir("p");
    sb.prepare("c1", project);
    sb.mark("c1", "sandboxed");
    const run = sb.take("c1");
    if (run.mode !== "sandboxed") throw new Error("expected sandboxed");
    expect(() => run.hook({ command: "true", cwd: dir("elsewhere"), env: {} })).toThrow("outside the prepared project");
    expect(() => run.hook({ command: "true", cwd: join(project, "..", ".."), env: {} })).toThrow("outside the prepared project");
    expect(() => run.hook({ command: "true", cwd: project, env: {} })).not.toThrow();
    run.finish();
  });

  test("a subdirectory of the project is an allowed working directory", () => {
    const { sb } = make({ platform: "linux" });
    const project = dir("p");
    mkdirSync(join(project, "sub"));
    sb.prepare("c1", project);
    sb.mark("c1", "sandboxed");
    const run = sb.take("c1");
    if (run.mode !== "sandboxed") throw new Error("expected sandboxed");
    expect(run.hook({ command: "true", cwd: join(project, "sub"), env: {} }).command).toContain(`--chdir '${join(project, "sub")}'`);
    run.finish();
  });

  test("two calls in flight keep separate scratch dirs; finishing one leaves the other intact", () => {
    const { sb } = make();
    const project = dir("p");
    const runs = ["a", "b"].map((id) => {
      sb.prepare(id, project);
      sb.mark(id, "sandboxed");
      const run = sb.take(id);
      if (run.mode !== "sandboxed") throw new Error("expected sandboxed");
      return { run, scratch: (run.hook({ command: "true", cwd: project, env: {} }).env.TMPDIR as string).replace(/\/$/, "") };
    });
    expect(runs[0].scratch).not.toBe(runs[1].scratch);
    runs[0].run.finish();
    expect(existsSync(runs[0].scratch)).toBe(false);
    expect(existsSync(runs[1].scratch)).toBe(true);
    runs[1].run.finish();
  });

  test("a path the profile cannot express makes the call not ready, with no scratch left behind", () => {
    const { sb } = make();
    const project = dir("p");
    const odd = join(project, "bad\nname");
    writeFileSync(odd, "x");
    linkSync(odd, join(project, "alias")); // nlink 2: the newline name must be written into a literal rule
    const before = scratchDirs().length;
    const r = sb.prepare("c1", project);
    expect(r.ready).toBe(false);
    if (!r.ready) expect(r.reason).toMatch(/^Couldn't set up the command sandbox: .+\.$/);
    expect(scratchDirs().length).toBe(before);
  });

  test("a folder that cannot be listed makes the call not ready", () => {
    if (process.getuid?.() === 0) return; // root can list anything
    const { sb } = make();
    const project = dir("p");
    const closed = join(project, "closed");
    mkdirSync(closed);
    chmodSync(closed, 0o000);
    try {
      const r = sb.prepare("c1", project);
      expect(r.ready).toBe(false);
      if (!r.ready) expect(r.reason).toContain("cannot be read");
    } finally {
      chmodSync(closed, 0o700);
    }
  });

  test("the macOS profile never allows network traffic", () => {
    const { sb } = make();
    const project = dir("p");
    sb.prepare("c1", project);
    sb.mark("c1", "sandboxed");
    const run = sb.take("c1");
    if (run.mode !== "sandboxed") throw new Error("expected sandboxed");
    const command = run.hook({ command: "true", cwd: project, env: {} }).command;
    expect(command).toContain("(deny network*)");
    expect(command).not.toMatch(/\(allow network/);
    run.finish();
  });

  test("enabled is a plain flag that starts false", () => {
    const { sb } = make();
    expect(sb.enabled).toBe(false);
    sb.enabled = true;
    expect(sb.enabled).toBe(true);
  });
});

posixDescribe("macOS call-end cleanup (finish), with ps and lsof injected", () => {
  // Real children of this test stand in for survivors, so the kill is observable.
  const kids: ReturnType<typeof spawn>[] = [];
  afterAll(() => kids.forEach((k) => k.kill("SIGKILL")));
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const child = () => {
    const k = spawn("sleep", ["60"], { stdio: "ignore" });
    kids.push(k);
    return k;
  };
  const waitDead = async (pid: number) => {
    for (let i = 0; i < 60 && alive(pid); i++) await new Promise((r) => setTimeout(r, 25));
    return !alive(pid);
  };

  function sandboxWith(exec: (f: string, a: string[]) => { status: number; stdout: string; stderr: string }, python: string | null = null) {
    return createShellSandbox({
      python,
      platform: "darwin",
      home: dir("home"),
      launcher: { sandbox: trustedBinary(), shell: trustedBinary() },
      exec: ((f: string, a: string[]) => (f === trustedBinary() ? { status: 0, stdout: "", stderr: "" } : exec(f, a))) as never,
    });
  }

  test("kills exactly the pids lsof reports for the call marker, among young orphans of this user", async () => {
    const victim = child();
    const bystander = child();
    const uid = process.getuid?.() ?? 0;
    const calls: string[][] = [];
    let round = 0;
    const sb = sandboxWith((file, args) => {
      calls.push([file, ...args]);
      if (file === "/bin/ps" && args[0] === "-axo") {
        // victim and bystander both look like young orphans of this user; an old daemon and another user's process do not
        return round++ > 0
          ? { status: 0, stdout: "", stderr: "" }
          : { status: 0, stderr: "", stdout: `${victim.pid} 1 ${uid} 00:01\n${bystander.pid} 1 ${uid} 00:02\n999991 1 ${uid} 3-04:05:06\n999992 1 0 00:01\n999993 4242 ${uid} 00:01\n` };
      }
      if (file === "/usr/sbin/lsof") return { status: 0, stdout: `${victim.pid}\n`, stderr: "" };
      return { status: 0, stdout: "", stderr: "" }; // ps -E: no environment match
    });
    const project = dir("p");
    sb.prepare("c1", project);
    sb.mark("c1", "sandboxed");
    const run = sb.take("c1");
    if (run.mode !== "sandboxed") throw new Error("expected sandboxed");
    run.hook({ command: "true", cwd: project, env: {} });
    run.finish();
    expect(await waitDead(victim.pid as number)).toBe(true);
    expect(alive(bystander.pid as number)).toBe(true);
    const lsof = calls.find((c) => c[0] === "/usr/sbin/lsof") as string[];
    expect(lsof[lsof.indexOf("-p") + 1]).toBe(`${victim.pid},${bystander.pid}`); // old, foreign and non-orphan pids were not even checked
    expect(lsof.at(-1)).toMatch(/call\.fd$/);
  });

  test("with a python probe, kills the young processes whose sandbox is this call's, whatever fd or environment they kept", async () => {
    const victim = child();
    const bystander = child();
    const uid = process.getuid?.() ?? 0;
    const calls: string[][] = [];
    let round = 0;
    const sb = sandboxWith((file, args) => {
      calls.push([file, ...args]);
      if (file === "/bin/ps") return round++ > 0 ? { status: 0, stdout: "", stderr: "" } : { status: 0, stderr: "", stdout: `${victim.pid} 1 ${uid} 00:01\n${bystander.pid} 1 ${uid} 00:02\n77 5 ${uid} 00:01\n999991 1 ${uid} 3-04:05:06\n999992 1 0 00:01\n` };
      if (file === "/fake/python3") return { status: 0, stdout: `${victim.pid}\n`, stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    }, "/fake/python3");
    const project = dir("p");
    sb.prepare("c1", project);
    sb.mark("c1", "sandboxed");
    const run = sb.take("c1");
    if (run.mode !== "sandboxed") throw new Error("expected sandboxed");
    run.hook({ command: "true", cwd: project, env: {} });
    run.finish();
    expect(await waitDead(victim.pid as number)).toBe(true);
    expect(alive(bystander.pid as number)).toBe(true);
    const py = calls.find((c) => c[0] === "/fake/python3") as string[];
    expect(py.slice(-2)).toEqual([String(victim.pid), String(bystander.pid)]); // young orphans of this user; old, foreign and non-orphan ones are not probed
    expect(py.join(" ")).toMatch(/call\.fd/); // the allowed probe path lives in this call's scratch dir
    expect(py.join(" ")).toContain("/private/etc/hosts"); // the denied probe path
    expect(calls.some((c) => c[0] === "/usr/sbin/lsof")).toBe(false);
  });

  test("also kills a candidate whose environment carries the call marker (non-Apple binary that dropped the fd)", async () => {
    const victim = child();
    const uid = process.getuid?.() ?? 0;
    let round = 0;
    const sb = sandboxWith((file, args) => {
      if (file === "/bin/ps" && args[0] === "-axo") return round++ > 0 ? { status: 0, stdout: "", stderr: "" } : { status: 0, stderr: "", stdout: `${victim.pid} 1 ${uid} 00:01\n` };
      if (file === "/bin/ps") return { status: 0, stderr: "", stdout: `${victim.pid} node server.js PATH=/usr/bin FREEPI_HIVE_CALL=c2 HOME=/x\n` };
      return { status: 1, stdout: "", stderr: "" };
    });
    const project = dir("p");
    sb.prepare("c2", project);
    sb.mark("c2", "sandboxed");
    const run = sb.take("c2");
    if (run.mode !== "sandboxed") throw new Error("expected sandboxed");
    run.finish();
    expect(await waitDead(victim.pid as number)).toBe(true);
  });

  test("does not match another call's marker or a longer id", async () => {
    const other = child();
    const uid = process.getuid?.() ?? 0;
    let round = 0;
    const sb = sandboxWith((file, args) => {
      if (file === "/bin/ps" && args[0] === "-axo") return round++ > 0 ? { status: 0, stdout: "", stderr: "" } : { status: 0, stderr: "", stdout: `${other.pid} 1 ${uid} 00:01\n` };
      if (file === "/bin/ps") return { status: 0, stderr: "", stdout: `${other.pid} node FREEPI_HIVE_CALL=c3-longer FREEPI_HIVE_CALL=c30\n` };
      return { status: 1, stdout: "", stderr: "" };
    });
    const project = dir("p");
    sb.prepare("c3", project);
    sb.mark("c3", "sandboxed");
    const run = sb.take("c3");
    if (run.mode !== "sandboxed") throw new Error("expected sandboxed");
    run.finish();
    await new Promise((r) => setTimeout(r, 150));
    expect(alive(other.pid as number)).toBe(true);
  });

  test("never signals this process or its own output when ps lists it", () => {
    const uid = process.getuid?.() ?? 0;
    const sb = sandboxWith((file, args) => {
      if (file === "/bin/ps" && args[0] === "-axo") return { status: 0, stderr: "", stdout: `${process.pid} 1 ${uid} 00:01\n` };
      if (file === "/usr/sbin/lsof") return { status: 0, stdout: `${process.pid}\n`, stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    });
    const project = dir("p");
    sb.prepare("c4", project);
    sb.mark("c4", "sandboxed");
    const run = sb.take("c4");
    if (run.mode !== "sandboxed") throw new Error("expected sandboxed");
    run.finish(); // would kill the test runner if the self check were missing
    expect(alive(process.pid)).toBe(true);
  });

  test("linux has nothing to sweep: finish runs no ps or lsof", () => {
    const calls: string[] = [];
    const sb = createShellSandbox({
      platform: "linux",
      home: dir("home"),
      launcher: { sandbox: trustedBinary(), shell: trustedBinary() },
      exec: ((f: string) => (calls.push(f), { status: 0, stdout: "", stderr: "" })) as never,
    });
    const project = dir("p");
    sb.prepare("c5", project);
    sb.mark("c5", "sandboxed");
    const run = sb.take("c5");
    if (run.mode !== "sandboxed") throw new Error("expected sandboxed");
    run.finish();
    expect(calls.filter((c) => c === "/bin/ps" || c === "/usr/sbin/lsof")).toEqual([]);
  });
});

function scratchDirs(): string[] {
  const { readdirSync } = require("node:fs") as typeof import("node:fs");
  const base = realpathSync(tmpdir());
  return readdirSync(base).filter((f) => f.startsWith("freepi-hive-"));
}

describe("sandboxCause", () => {
  test("errno in words with syscall and path, else the first message line", () => {
    const e = Object.assign(new Error("EACCES: permission denied, mkdtemp x"), { code: "EACCES", syscall: "mkdtemp", path: "/tmp/x" });
    expect(sandboxCause(e)).toBe("permission denied (mkdtemp /tmp/x)");
    expect(sandboxCause(Object.assign(new Error("m"), { code: "EWEIRD" }))).toBe("EWEIRD");
    expect(sandboxCause(new Error("bad thing.\nmore"))).toBe("bad thing");
  });
});

// End-to-end subprocess test against a fresh production-style bundle of src/index.ts
// running under real Node (the exact runtime shipped to npm users). Builds into a
// gitignored temp dir under node_modules/.cache so ESM resolution matches the published
// package without mutating packages/cli/dist/, and also verifies scripts/check-cli-bundle.ts
// and split-chunk fast-path isolation.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HELP_TEXT, versionLine } from "../src/cli-text";
import { saveJwt } from "../src/credentials";
import { SIGNIN_NEEDS_TERMINAL_LINE } from "../src/run";

const PKG_DIR = join(import.meta.dir, "..");
const REPO_ROOT = join(PKG_DIR, "../..");
const BUILD_DIR = join(PKG_DIR, "node_modules", ".cache", `dist-artifact-test-${process.pid}-${Date.now()}`);
const DIST_ENTRY = join(BUILD_DIR, "index.js");

const tmpDirs: string[] = [BUILD_DIR];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

beforeAll(async () => {
  mkdirSync(BUILD_DIR, { recursive: true });
  const result = await Bun.build({
    entrypoints: [join(PKG_DIR, "src/index.ts")],
    outdir: BUILD_DIR,
    target: "node",
    splitting: true,
    external: ["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui", "@earendil-works/pi-ai"],
    naming: { chunk: "[name]-[hash].[ext]" },
    banner: "#!/usr/bin/env node",
  });
  if (!result.success) {
    throw new Error(`Bun.build failed: ${result.logs.map(String).join("\n")}`);
  }
  if (process.platform !== "win32") chmodSync(DIST_ENTRY, 0o755);
});

afterAll(() => {
  for (const dir of tmpDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
});

/** Clean child env: strips inherited FREEPI_* vars so parent env never leaks into subprocesses. */
function cleanEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  const base: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith("FREEPI_")) base[k] = v;
  }
  return { ...base, ...overrides };
}

/** Sets both HOME (POSIX) and USERPROFILE (Windows) so os.homedir() stays isolated on all platforms. */
function homeEnv(home: string, extra: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return cleanEnv({ HOME: home, USERPROFILE: home, ...extra });
}

async function runNode(entry: string, args: string[], env: Record<string, string | undefined> = {}, timeoutMs = 15_000) {
  const proc = Bun.spawn(["node", entry, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env,
  });
  const timer = setTimeout(() => {
    try {
      proc.kill();
    } catch {}
  }, timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, code };
  } finally {
    clearTimeout(timer);
  }
}

const runDist = (args: string[], env: Record<string, string | undefined> = cleanEnv()) =>
  runNode(DIST_ENTRY, args, env);

describe("built dist/index.js artifact under Node", () => {
  test("has node shebang, executable mode on POSIX, and passes check-cli-bundle.ts", () => {
    const head = readFileSync(DIST_ENTRY, "utf8").split("\n", 1)[0];
    expect(head).toBe("#!/usr/bin/env node");
    if (process.platform !== "win32") {
      expect(statSync(DIST_ENTRY).mode & 0o111).toBeGreaterThan(0);
    }
    const checkScript = join(REPO_ROOT, "scripts/check-cli-bundle.ts");
    // Only present in the private monorepo; the standalone public free-pi-cli mirror does not carry it.
    if (existsSync(checkScript)) {
      const check = Bun.spawnSync([process.execPath, checkScript, BUILD_DIR], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(check.exitCode).toBe(0);
    }
  });

  test("--version and -v print CLI_VERSION and exit 0", async () => {
    for (const flag of ["--version", "-v"]) {
      const res = await runDist([flag]);
      expect(res.stderr).toBe("");
      expect(res.code).toBe(0);
      expect(res.stdout.trim()).toBe(versionLine());
    }
  });

  test("--help, -h, and help print HELP_TEXT and exit 0", async () => {
    for (const flag of ["--help", "-h", "help"]) {
      const res = await runDist([flag]);
      expect(res.stderr).toBe("");
      expect(res.code).toBe(0);
      expect(res.stdout.trim()).toBe(HELP_TEXT);
    }
  });

  test("fast path works even when copied outside node_modules (never imports SDK/undici)", async () => {
    const isolated = tempDir("freepi-dist-isolated-");
    cpSync(BUILD_DIR, isolated, { recursive: true });
    const isolatedEntry = join(isolated, "index.js");
    for (const [flag, want] of [
      ["--version", versionLine()],
      ["--help", HELP_TEXT],
    ] as const) {
      const res = await runNode(isolatedEntry, [flag], cleanEnv());
      expect(res.stderr).toBe("");
      expect(res.code).toBe(0);
      expect(res.stdout.trim()).toBe(want);
    }
  });

  test("broken openai/index.mjs in dist install exits 1 with cache-clear recovery instead of raw stack trace", async () => {
    const broken = tempDir("freepi-dist-broken-");
    const distOut = join(broken, "dist");
    cpSync(BUILD_DIR, distOut, { recursive: true });
    for (const [rel, body] of [
      ["node_modules/@earendil-works/pi-coding-agent/package.json", "{}"],
      ["node_modules/@earendil-works/pi-coding-agent/dist/index.js", "export {};"],
      ["node_modules/@earendil-works/pi-tui/package.json", "{}"],
      ["node_modules/@earendil-works/pi-tui/dist/index.js", "export {};"],
      ["node_modules/@earendil-works/pi-ai/package.json", "{}"],
      ["node_modules/@earendil-works/pi-ai/dist/index.js", "export {};"],
      ["node_modules/@earendil-works/pi-ai/dist/api/openai-completions.js", "export {};"],
      ["node_modules/@earendil-works/pi-ai/dist/api/openai-responses.js", "export {};"],
      ["node_modules/openai/package.json", "{}"],
    ]) {
      const full = join(broken, ...rel.split("/"));
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, body);
    }
    const res = await runNode(join(distOut, "index.js"), ["--new"], cleanEnv({ npm_lifecycle_event: "npx" }));
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("missing openai/index.mjs");
    expect(res.stderr).toContain("npm cache clean --force");
    expect(res.stderr).toContain("npx --yes free-pi-cli@latest");
    expect(res.stderr).not.toContain("ERR_MODULE_NOT_FOUND");
  });

  test("unknown argument exits 2 with helpful message on stderr", async () => {
    const res = await runDist(["loguot"]);
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('unknown argument "loguot"');
    expect(res.stderr).toContain("Usage:");
  });

  test("mcp --help runs through the built bundle and exits 0", async () => {
    const home = tempDir("freepi-dist-mcp-");
    const res = await runDist(["mcp", "--help"], homeEnv(home));
    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/mcp/i);
  });

  test("logout calls POST /auth/logout-all on the issuer server and removes stored credentials", async () => {
    const home = tempDir("freepi-dist-logout-");
    const agentDir = join(home, ".free-pi", "agent");
    const credPath = join(agentDir, "credentials.json");
    const calls: Array<{ method: string; path: string; auth: string | null }> = [];
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        calls.push({ method: req.method, path: url.pathname, auth: req.headers.get("authorization") });
        if (req.method === "POST" && url.pathname === "/auth/logout-all") {
          return Response.json({ ok: true });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;
      await saveJwt(credPath, "dist-logout-jwt", { issuer: baseUrl });

      const res = await runDist(["logout"], homeEnv(home, { FREEPI_BASE_URL: baseUrl }));
      expect(res.stderr).toBe("");
      expect(res.code).toBe(0);
      expect(calls).toEqual([
        { method: "POST", path: "/auth/logout-all", auth: "Bearer dist-logout-jwt" },
      ]);
      expect(existsSync(credPath)).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("main.ts relaunch handshake: writes FREEPI_RELAUNCH_READY and enters run() across split chunks", async () => {
    const home = tempDir("freepi-dist-relaunch-");
    const targetCwd = tempDir("freepi-dist-cwd-");
    const readyFile = join(home, "relaunch.ready");
    const credPath = join(home, ".free-pi", "agent", "credentials.json");
    const server = Bun.serve({
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/client-version") {
          return Response.json({ min: "0.0.1", latest: "0.0.1", model: "deepseek-v4-flash" });
        }
        if (req.method === "GET" && url.pathname === "/me") {
          return new Response(null, { status: 401 });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const baseUrl = `http://127.0.0.1:${server.port}`;
      await saveJwt(credPath, "expired-jwt", { issuer: baseUrl });
      const res = await runDist(
        ["--new"],
        homeEnv(home, {
          FREEPI_BASE_URL: baseUrl,
          FREEPI_RELAUNCH_CWD: targetCwd,
          FREEPI_RELAUNCH_READY: readyFile,
        }),
      );
      expect(existsSync(readyFile)).toBe(true);
      expect(res.code).toBe(1);
      expect(res.stdout).toContain(SIGNIN_NEEDS_TERMINAL_LINE);
    } finally {
      server.stop(true);
    }
  });

  test("main.ts relaunch handshake: missing FREEPI_RELAUNCH_CWD exits 1 without creating ready file", async () => {
    const home = tempDir("freepi-dist-badcwd-");
    const readyFile = join(home, "relaunch.ready");
    const missingCwd = join(home, "does-not-exist-subdir");
    const res = await runDist(
      ["--new"],
      homeEnv(home, {
        FREEPI_RELAUNCH_CWD: missingCwd,
        FREEPI_RELAUNCH_READY: readyFile,
      }),
    );
    expect(res.code).toBe(1);
    expect(res.stderr).not.toBe("");
    expect(existsSync(readyFile)).toBe(false);
  });
});

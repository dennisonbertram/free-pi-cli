import { describe, expect, test } from "bun:test";
import { posix, win32 } from "node:path";
import { resolveNpmCliPath } from "../src/npm-cli";

const POSIX_EXEC = "/opt/node/bin/node";
const POSIX_NPM_ROOT = "/opt/node/lib/node_modules/npm";
const posixCli = (cli: string) => posix.join(POSIX_NPM_ROOT, "bin", cli);

describe("resolveNpmCliPath", () => {
  test.each(["npm-cli.js", "npx-cli.js"] as const)("posix: resolves %s inside the Node install that owns execPath", (cli) => {
    expect(resolveNpmCliPath(cli, { execPath: POSIX_EXEC, platform: "linux", exists: () => true })).toBe(
      posixCli(cli),
    );
  });

  test("win32: resolves under <node dir>\\node_modules\\npm\\bin, not via PATH", () => {
    expect(
      resolveNpmCliPath("npm-cli.js", { execPath: "C:/tools/node.exe", platform: "win32", exists: () => true }),
    ).toBe(win32.join("C:/tools", "node_modules", "npm", "bin", "npm-cli.js"));
  });

  test("the bundled cli missing -> undefined; only the bundled path is probed (PATH is never searched)", () => {
    const seen: string[] = [];
    expect(
      resolveNpmCliPath("npm-cli.js", { execPath: POSIX_EXEC, platform: "linux", exists: (p) => (seen.push(p), false) }),
    ).toBeUndefined();
    expect(seen).toEqual([posixCli("npm-cli.js")]);
  });

  test("cli present but the npm package root is broken (no package.json) -> undefined", () => {
    expect(
      resolveNpmCliPath("npm-cli.js", {
        execPath: POSIX_EXEC,
        platform: "linux",
        exists: (p) => p !== posix.join(POSIX_NPM_ROOT, "package.json"),
      }),
    ).toBeUndefined();
  });

  test("cli present but lib/cli.js missing -> undefined", () => {
    expect(
      resolveNpmCliPath("npm-cli.js", {
        execPath: POSIX_EXEC,
        platform: "linux",
        exists: (p) => p !== posix.join(POSIX_NPM_ROOT, "lib", "cli.js"),
      }),
    ).toBeUndefined();
  });

  test("Debian/Ubuntu: /usr/bin/node falls back to /usr/share/nodejs/npm/bin; other execPaths do not", () => {
    const distroOnly = (p: string) => p.startsWith("/usr/share/nodejs/npm/");
    expect(resolveNpmCliPath("npm-cli.js", { execPath: "/usr/bin/node", platform: "linux", exists: distroOnly })).toBe(
      "/usr/share/nodejs/npm/bin/npm-cli.js",
    );
    expect(resolveNpmCliPath("npm-cli.js", { execPath: POSIX_EXEC, platform: "linux", exists: distroOnly })).toBeUndefined();
    expect(resolveNpmCliPath("npm-cli.js", { execPath: "/usr/bin/node", platform: "win32", exists: distroOnly })).toBeUndefined();
  });

  test("win32 only probes the Windows bundled path, never the distro fallback", () => {
    const paths: string[] = [];
    expect(resolveNpmCliPath("npm-cli.js", {
      execPath: "C:\\node\\node.exe",
      platform: "win32",
      exists: (p) => (paths.push(p), false),
    })).toBeUndefined();
    expect(paths).toEqual(["C:\\node\\node_modules\\npm\\bin\\npm-cli.js"]);
  });

  test("the distro fallback still has to be a healthy npm", () => {
    const cliOnly = (p: string) => p === "/usr/share/nodejs/npm/bin/npm-cli.js";
    expect(resolveNpmCliPath("npm-cli.js", { execPath: "/usr/bin/node", platform: "linux", exists: cliOnly })).toBeUndefined();
  });
});

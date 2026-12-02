import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HELP_TEXT, versionLine } from "../src/cli-text";

// #1913: --version / --help must answer from the bin shim, without loading ./main, and only
// after the Node guard (0.2.3 import-order incident).
const shim = readFileSync(join(import.meta.dir, "../src/index.ts"), "utf8");

test("fast path sits after the Node guard and before the main import", () => {
  const guard = shim.indexOf("zstdSupportError(zlib");
  const fast = shim.indexOf('import("./cli-text")');
  const main = shim.indexOf('import("./main")');
  expect(guard).toBeGreaterThan(-1);
  expect(fast).toBeGreaterThan(guard);
  expect(main).toBeGreaterThan(fast);
  expect(shim).not.toMatch(/^import .*["']\.\/main["']/m);
});

test("shim prints the same text main() would", async () => {
  for (const [flag, want] of [["--version", versionLine()], ["--help", HELP_TEXT]] as const) {
    const p = Bun.spawn(["bun", join(import.meta.dir, "../src/index.ts"), flag], { stdout: "pipe" });
    expect((await new Response(p.stdout).text()).trim()).toBe(want);
    expect(await p.exited).toBe(0);
  }
});

test("fast path never loads the main chunk (fails if the fast path regresses)", async () => {
  const preload = join(import.meta.dir, "fixtures-main-load-marker.ts");
  for (const flag of ["--version", "-v", "--help", "-h", "help"]) {
    const p = Bun.spawn(["bun", "--preload", preload, join(import.meta.dir, "../src/index.ts"), flag], { stdout: "pipe", stderr: "pipe" });
    const [err, code] = [await new Response(p.stderr).text(), await p.exited];
    expect(err).not.toContain("MAIN_CHUNK_LOADED");
    expect(code).toBe(0);
  }
});

test("marker fires when main is loaded (guards the test itself)", async () => {
  const preload = join(import.meta.dir, "fixtures-main-load-marker.ts");
  const p = Bun.spawn(["bun", "--preload", preload, join(import.meta.dir, "../src/index.ts"), "--version", "x"], { stdout: "pipe", stderr: "pipe" });
  expect(await new Response(p.stderr).text()).toContain("MAIN_CHUNK_LOADED");
});

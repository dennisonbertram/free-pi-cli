import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// These cases replace node:fs or call process.exit. A child keeps both effects
// out of the suite. An early exit with status 0 must also fail the test.
export function runCliChild(file: "partial-media-read.ts" | "update-exit-handoff.ts", scenario: string, expectedExit = 0): unknown {
  const dir = mkdtempSync(join(tmpdir(), "freepi-cli-test-"));
  try {
    const child = Bun.spawnSync([process.execPath, "--no-env-file", join(import.meta.dir, file), scenario, dir], {
      cwd: dir,
      env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, SystemRoot: process.env.SystemRoot },
      timeout: 10_000,
      killSignal: "SIGKILL",
    });
    const result = child.stdout.toString().split("\n").find((line) => line.startsWith("result:"));
    if (!result || child.exitCode !== expectedExit || child.signalCode) {
      throw new Error(`${file} ${scenario} exited ${child.exitCode} (${child.signalCode ?? "no signal"})${result ? "" : " before completion"}\n${child.stderr}`);
    }
    return JSON.parse(result.slice("result:".length));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

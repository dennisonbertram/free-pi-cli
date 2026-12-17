// The real `spawn` dep for self-update.ts: sync + bounded timeout, never
// sudo. Extracted from index.ts (which runs main() on import, so nothing in
// it is unit-testable) as a test seam for the boundary that matters:
//
// self-update hands us the running Node (process.execPath) as `cmd` with
// npm's own npm-cli.js as argv[0] — resolved beside the binary, never a bare
// `npm` through PATH, where a project's node_modules/.bin/npm shim would win
// even with cwd set to HOME (Astra finding). Because the command is a real
// executable on every platform (not npm.cmd, a batch file Node refuses to
// spawn without a shell since CVE-2024-27980), no shell is needed anywhere:
// this file's old win32 shell:true path is gone, and so is the cmd.exe
// cwd-before-PATH resolution it exposed.
import { spawnSync } from "node:child_process";
import type { SelfUpdateSpawnOptions, SpawnResult } from "./self-update";

export interface RealSpawnIO {
  spawnSyncImpl: typeof spawnSync;
}

export function createRealSpawn(
  io: RealSpawnIO = { spawnSyncImpl: spawnSync },
): (cmd: string, args: string[], opts: SelfUpdateSpawnOptions) => SpawnResult {
  return (cmd, args, opts) => {
    const result = io.spawnSyncImpl(cmd, args, {
      ...opts,
      encoding: "utf8",
      shell: false,
      windowsHide: true,
    });
    return { status: result.status, stdout: result.stdout ?? "", error: result.error };
  };
}
